import type { PlayerConfig } from "../config";
import { PlayerErrors } from "../errors";
import { inferSourceMode, type SourceMode } from "../source-mode";
import { containsTime, forwardBufferAhead } from "../timeline/time-ranges";
import { type LiveSessionAnchor, lagBehindLiveEdge } from "../timeline/wall-clock";
import type { MSEPlaybackController, PlayerSegment } from "../types";
import Log from "../utils/logger";
import type { WorkerCommand, WorkerEvent } from "../worker/messages";
import TransmuxWorker from "../worker/transmux-worker.ts?worker&inline";
import { setupLiveSync } from "./live-sync";
import { createMediaSourceController, type MediaSourceController, type TrackInitSegment } from "./media-source";

/** Forward buffer watermarks for HLS VOD/EVENT: pause fetching when far ahead of playback. */
const VOD_FORWARD_BUFFER_PAUSE = 30;
const BACKPRESSURE_RESUME_BUFFER_AHEAD = 15;
const LIVE_STATE_TOLERANCE = 3;
/** Forward buffer (s) at which live media is delivered in larger batches, and below which it no longer is. */
const LIVE_BATCHING_ENABLE_BUFFER = 1;
const LIVE_BATCHING_DISABLE_BUFFER = 0.5;
const TAG = "MSEPlaybackController";
/** The playhead must be frozen this long (while playing) before the gap watchdog intervenes. */
const GAP_STALL_DETECT_MS = 500;
const GAP_WATCHDOG_INTERVAL_MS = 250;
/** Browsers stop slightly before a range end (about one frame); treat that as "at the end". */
const GAP_RANGE_END_TOLERANCE = 0.25;
/** Land slightly inside the next range so the element does not stall on its boundary. */
const GAP_JUMP_OFFSET = 0.01;

export function createMSEPlaybackController(video: HTMLVideoElement, config: PlayerConfig): MSEPlaybackController {
  let mse: MediaSourceController | null = null;
  let worker: Worker | null = null;
  let workerInitialized = false;
  let destroyLiveSync: (() => void) | null = null;
  let mseGeneration = 0;
  /** MSE generation whose media error has already been reported (one report per session). */
  let mseErrorReportedGen = -1;
  let liveSyncEnabled = config.liveSync;
  /** Live edge assuming continuous playback since session start. */
  let liveSessionAnchor: LiveSessionAnchor | null = null;
  let sourceMode: SourceMode = "static-ts-list";
  let hlsLive: boolean | null = null;
  let lastLiveState: boolean | null = null;

  let hlsVodThrottleEnabled = false;
  let watermarkPaused = false;
  let liveBatching = false;
  let bufferFullPaused = false;
  let suspended = false;
  let reuseSessionPending = false;
  let reusePlayRequested = false;
  let deferredPlay: { promise: Promise<void>; resolve: () => void; reject: (reason?: unknown) => void } | null = null;

  // Init segments are batched and flushed together when the first media arrives.
  // Each worker message is delivered in its own event-loop task; appending the
  // video init segment and yielding lets the UA finish parsing it and lock the
  // SourceBuffer set before the audio init arrives — addSourceBuffer then throws
  // QuotaExceededError ("reached the limit") and the stream plays without sound.
  // Flushing both inits in one task creates all SourceBuffers before any init
  // segment parse can complete (the append algorithm runs as a queued task).
  let pendingInits: TrackInitSegment[] = [];

  function releaseDeferredPlay(): void {
    const pending = deferredPlay;
    deferredPlay = null;
    if (!pending) return;
    try {
      const played = video.play();
      played.then(
        () => pending.resolve(),
        (error) => pending.reject(error),
      );
    } catch (error) {
      pending.reject(error);
    }
  }

  function rejectDeferredPlay(): void {
    const pending = deferredPlay;
    deferredPlay = null;
    pending?.reject(new DOMException("The play() request was interrupted by a new load request.", "AbortError"));
  }

  function recreateMse(): void {
    const previous = mse;
    mse = null;
    previous?.destroy();
    initMSE();
    applyLiveSync();
  }

  function flushPendingInits(): void {
    if (pendingInits.length === 0) return;
    const inits = pendingInits;
    pendingInits = [];
    let releaseAfterAppend = false;
    if (reuseSessionPending) {
      reuseSessionPending = false;
      const canReuse = Boolean(mse?.canReuseInits(inits));
      const reused = Boolean(canReuse && mse?.beginReusedSession());
      if (!reused) {
        Log.v(TAG, "MSE reuse skipped (codec/container changed); rebuilding MediaSource");
        recreateMse();
        releaseAfterAppend = true;
      }
      reusePlayRequested = false;
    }
    for (const init of inits) {
      mse?.appendInit(init);
    }
    if (releaseAfterAppend) {
      // 复用被放弃并重建 MediaSource 时，原来的 play() 因 video.load() 被中止，改为重建后重新发起。
      releaseDeferredPlay();
    }
  }

  function postCommand(command: WorkerCommand): void {
    worker?.postMessage(command);
  }

  function ensureWorker(): Worker {
    if (!worker) {
      worker = new TransmuxWorker();
      worker.onmessage = handleWorkerMessage;
    }
    return worker;
  }

  function handleWorkerMessage(e: MessageEvent<WorkerEvent>): void {
    const msg = e.data;
    // Discard stale messages from a previous load generation
    if (msg.gen !== mseGeneration) return;
    // Other messages can arrive between two init segments; flushing on them would
    // split the batched init appends (see comment above pendingInits)
    if (msg.type === "media-segment" || msg.type === "complete") {
      flushPendingInits();
    }
    switch (msg.type) {
      case "init-segment":
        pendingInits.push(msg);
        break;
      case "media-info":
        impl.onMediaInfo?.(msg.info);
        break;
      case "media-segment":
        mse?.appendMedia(msg.track, msg.data, msg.timestampOffset);
        break;
      case "error":
        impl.onError?.({
          category: msg.category,
          detail: msg.detail,
          info: msg.info,
          code: msg.code,
          url: msg.url,
          track: msg.track,
          codec: msg.codec,
        });
        break;
      case "complete":
        mse?.endOfStream();
        break;
      case "hls-info":
        sourceMode = "hls";
        hlsLive = msg.live;
        updateLiveState();
        if (msg.live) {
          mse?.setDuration(Infinity);
        } else {
          mse?.setDuration(msg.totalDuration);
          hlsVodThrottleEnabled = true;
          updateFetchBackpressure();
        }
        break;
    }
  }

  function getLastBufferedRange(): { start: number; end: number } | null {
    const buffered = video.buffered;
    if (buffered.length === 0) {
      return null;
    }

    const lastRange = buffered.length - 1;
    return { start: buffered.start(lastRange), end: buffered.end(lastRange) };
  }

  function getContinuousLiveTsGoLiveTarget(): number | null {
    const range = getLastBufferedRange();
    if (!range) {
      return null;
    }

    const target = range.end - config.liveSyncTargetLatency;

    if (target < range.start || target > range.end) {
      return null;
    }
    return target;
  }

  function isContinuousLiveTsLive(): boolean {
    const range = getLastBufferedRange();
    if (!range) {
      return true;
    }

    const target = Math.max(range.start, range.end - config.liveSyncTargetLatency);
    return video.currentTime >= target - LIVE_STATE_TOLERANCE && video.currentTime <= range.end + LIVE_STATE_TOLERANCE;
  }

  /** Seconds behind the source-mode live edge; live-sync keeps this near the target latency. */
  function getLiveEdgeLatency(): number | null {
    if (sourceMode === "continuous-live-ts") {
      const range = getLastBufferedRange();
      return range ? range.end - video.currentTime : null;
    }
    if (sourceMode === "hls") {
      if (hlsLive === false || !liveSessionAnchor) {
        return null;
      }
      return lagBehindLiveEdge(liveSessionAnchor, video.currentTime);
    }
    return null;
  }

  function computeLiveState(): boolean {
    if (sourceMode === "continuous-live-ts") {
      return isContinuousLiveTsLive();
    }
    if (sourceMode === "hls") {
      if (hlsLive === false) {
        return false;
      }
      if (!liveSessionAnchor) {
        return true;
      }
      return lagBehindLiveEdge(liveSessionAnchor, video.currentTime) < LIVE_STATE_TOLERANCE;
    }
    return false;
  }

  function updateLiveState(): void {
    const next = computeLiveState();
    if (next === lastLiveState) {
      return;
    }
    lastLiveState = next;
    impl.onLiveStateChange?.(next);
  }

  function pauseWorkerForBackpressure(kind: "watermark" | "buffer-full"): void {
    if (kind === "watermark") {
      watermarkPaused = true;
    } else {
      bufferFullPaused = true;
    }
    postCommand({ type: "pause" });
  }

  function resumeWorkerFromBackpressure(): void {
    watermarkPaused = false;
    bufferFullPaused = false;
    postCommand({ type: "resume" });
  }

  function updateFetchBackpressure(): void {
    const ahead = forwardBufferAhead(video);

    if (watermarkPaused || bufferFullPaused) {
      if (ahead < BACKPRESSURE_RESUME_BUFFER_AHEAD) {
        resumeWorkerFromBackpressure();
      }
      return;
    }

    if (hlsVodThrottleEnabled && ahead > VOD_FORWARD_BUFFER_PAUSE) {
      pauseWorkerForBackpressure("watermark");
    }
  }

  /** Batching saves work, but holds media back that a thin live buffer needs. */
  function updateLiveBatching(): void {
    if (sourceMode !== "continuous-live-ts") return;
    const ahead = forwardBufferAhead(video);
    const enabled = ahead >= (liveBatching ? LIVE_BATCHING_DISABLE_BUFFER : LIVE_BATCHING_ENABLE_BUFFER);
    if (enabled === liveBatching) return;
    liveBatching = enabled;
    postCommand({ type: "set-media-batching", enabled });
  }

  /** Seek within existing MSE buffer without reloading the stream. */
  function bufferSeek(seconds: number): boolean {
    if (!containsTime(video.buffered, seconds)) {
      return false;
    }
    video.currentTime = seconds;
    // The worker may have paused because the buffer was full.
    updateFetchBackpressure();
    updateLiveState();
    return true;
  }

  function seekTo(seconds: number): void {
    if (!bufferSeek(seconds)) {
      impl.onSeekNeeded?.(seconds);
    }
  }

  function goLiveTo(targetMseSeconds: number): void {
    if (sourceMode !== "continuous-live-ts") {
      seekTo(targetMseSeconds);
      return;
    }
    const bufferedTarget = getContinuousLiveTsGoLiveTarget();
    if (bufferedTarget === null || !bufferSeek(bufferedTarget)) {
      // Use the session target for the fallback so the outer handler treats it as a live-edge reload.
      impl.onSeekNeeded?.(targetMseSeconds);
    }
  }

  function resetFetchBackpressure(): void {
    hlsVodThrottleEnabled = false;
    watermarkPaused = false;
    bufferFullPaused = false;
    // The worker also starts every live stream without batching.
    liveBatching = false;
  }

  function loadInWorker(segments: PlayerSegment[]): void {
    ensureWorker();
    if (workerInitialized) {
      postCommand({ type: "load-segments", segments, gen: mseGeneration });
    } else {
      postCommand({ type: "init", segments, config, gen: mseGeneration });
      workerInitialized = true;
    }
  }

  /** Create (or recreate) MSE and attach to video element. */
  function initMSE(): void {
    mse = createMediaSourceController(video, config);
    reuseSessionPending = false;
    reusePlayRequested = false;
    if (sourceMode === "continuous-live-ts") {
      mse.setDuration(Infinity);
    }

    // 不再等 sourceopen 才通知 Worker：拉流/解复用与 MediaSource 打开并行进行，
    // 先把 init/media 排入 MediaSourceController 的待追加队列，sourceopen 后立即冲刷。
    mse.open(() => {});

    mse.onBufferFull = () => {
      pauseWorkerForBackpressure("buffer-full");
    };

    mse.onBufferAvailable = () => {
      updateFetchBackpressure();
    };

    mse.onBufferUpdated = () => {
      updateFetchBackpressure();
      updateLiveState();
    };

    mse.onStartStreaming = () => {
      if (watermarkPaused || bufferFullPaused) {
        updateFetchBackpressure();
        return;
      }
      postCommand({ type: "resume" });
    };

    // The worker is not paused when streaming ends: the MSE layer already defers
    // appends while ManagedMediaSource streaming=false.

    mse.onSourceClose = () => {
      // 已停止（隐藏槽位）的 MediaSource 被系统回收时无需报错，下次切回会新建 MSE。
      if (suspended) return;
      // The UA killed the media pipeline (e.g. iOS reclaiming resources in
      // background). Stop fetching — this session cannot be revived.
      postCommand({ type: "pause" });
      if (document.visibilityState === "visible") {
        // Unexpected closure while visible: surface as an error so the app retries
        impl.onError?.({
          category: "media",
          detail: PlayerErrors.MEDIA_SOURCE_CLOSED,
          info: "MediaSource was closed unexpectedly",
        });
      }
      // When hidden, stay quiet: retrying in background would fail repeatedly and
      // exhaust the app's retry budget. The app reloads the stream on foreground.
    };

    mse.onReuseReady = () => {
      releaseDeferredPlay();
    };

    mse.onError = (info) => {
      if (info.name === "NotSupportedError" && info.track) {
        impl.onError?.({
          category: "media",
          detail: PlayerErrors.CODEC_UNSUPPORTED,
          info: info.msg,
          code: info.code,
          track: info.track,
          codec: info.codec,
        });
        return;
      }
      mseErrorReportedGen = mseGeneration;
      impl.onError?.({
        category: "media",
        detail: PlayerErrors.MEDIA_MSE_ERROR,
        info: info.msg,
      });
    };
  }

  function applyLiveSync(): void {
    if (liveSyncEnabled) {
      destroyLiveSync ??= setupLiveSync(video, config, getLiveEdgeLatency);
    } else {
      destroyLiveSync?.();
      destroyLiveSync = null;
    }
  }

  const onVideoPlay = () => {
    if (reuseSessionPending) reusePlayRequested = true;
    updateLiveState();
  };
  const onVideoTimeUpdate = () => {
    updateFetchBackpressure();
    updateLiveBatching();
    updateLiveState();
  };
  video.addEventListener("play", onVideoPlay);
  video.addEventListener("timeupdate", onVideoTimeUpdate);

  // A fatal decode error stops the media pipeline, but unless a later append
  // fails nothing reports it: playback would freeze with video.error set.
  const onVideoError = () => {
    const mediaError = video.error;
    if (!mse || mediaError?.code !== MediaError.MEDIA_ERR_DECODE) return;
    if (mseErrorReportedGen === mseGeneration) return;
    mseErrorReportedGen = mseGeneration;
    impl.onError?.({
      category: "media",
      detail: PlayerErrors.MEDIA_MSE_ERROR,
      info: `HTMLMediaElement.error: ${mediaError.message || `code=${mediaError.code}`}`,
      code: mediaError.code,
    });
  };
  video.addEventListener("error", onVideoError);

  // Buffer-hole watchdog: MSE never plays across a gap between buffered ranges,
  // it waits there forever without raising an error. Skip the hole once the
  // playhead has stopped at the end of a range and more media is buffered after it.
  let lastPlayheadTime = -1;
  let lastPlayheadMoveAt = 0;
  function checkBufferHole(): void {
    const now = performance.now();
    const currentTime = video.currentTime;
    if (video.paused || video.seeking || video.ended || video.playbackRate === 0 || currentTime !== lastPlayheadTime) {
      lastPlayheadTime = currentTime;
      lastPlayheadMoveAt = now;
      return;
    }
    if (now - lastPlayheadMoveAt < GAP_STALL_DETECT_MS || video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) {
      return;
    }
    const buffered = video.buffered;
    for (let i = 0; i < buffered.length; i++) {
      const start = buffered.start(i);
      const end = buffered.end(i);
      if (currentTime >= start && currentTime < end - GAP_RANGE_END_TOLERANCE) {
        return; // stalled with media ahead in the same range: not a buffer hole
      }
      if (start > currentTime) {
        Log.w(TAG, `Skipping ${Math.round((start - currentTime) * 1000)}ms buffer hole at ${currentTime.toFixed(3)}s`);
        lastPlayheadMoveAt = now;
        video.currentTime = start + GAP_JUMP_OFFSET;
        return;
      }
    }
  }
  let bufferHoleTimer: ReturnType<typeof setInterval> | undefined;

  const impl: MSEPlaybackController = {
    onError: null,
    onSeekNeeded: null,
    onLiveStateChange: null,
    onMediaInfo: null,

    play() {
      if (deferredPlay) return deferredPlay.promise;
      if (reuseSessionPending) {
        let resolve!: () => void;
        let reject!: (reason?: unknown) => void;
        const promise = new Promise<void>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        deferredPlay = { promise, resolve, reject };
        return promise;
      }
      return video.play();
    },

    loadSegments(segments: PlayerSegment[], options) {
      mseGeneration++;
      pendingInits = [];
      rejectDeferredPlay();
      sourceMode = inferSourceMode(segments);
      hlsLive = null;
      resetFetchBackpressure();
      updateLiveState();
      suspended = false;

      let reuse = false;
      if (options?.reuseMse && mse?.isReusable()) {
        reuse = true;
        reuseSessionPending = true;
        reusePlayRequested = false;
        if (sourceMode === "continuous-live-ts") {
          mse.setDuration(Infinity);
        }
        applyLiveSync();
      }

      if (!reuse) {
        const previousMse = mse;
        mse = null;
        previousMse?.destroy();
        initMSE();
        applyLiveSync();
      }
      // 拉流 Worker 立即启动，与新建/复用 MediaSource 并行，缩短首帧等待。
      loadInWorker(segments);
      bufferHoleTimer ??= setInterval(checkBufferHole, GAP_WATCHDOG_INTERVAL_MS);
    },

    setLiveSync(enabled: boolean) {
      liveSyncEnabled = enabled;
      applyLiveSync();
    },

    seek: seekTo,
    goLive: goLiveTo,

    setLiveSessionAnchor(anchor: LiveSessionAnchor) {
      liveSessionAnchor = anchor;
      updateLiveState();
    },

    suspend() {
      clearInterval(bufferHoleTimer);
      bufferHoleTimer = undefined;
      mseGeneration++;
      resetFetchBackpressure();
      pendingInits = [];
      reuseSessionPending = false;
      reusePlayRequested = false;
      sourceMode = "static-ts-list";
      hlsLive = null;
      updateLiveState();
      suspended = true;
      try {
        video.pause();
      } catch {
        // ignore
      }
      postCommand({ type: "reset" });
      workerInitialized = false;
      // 保留 MediaSource / SourceBuffer（解码器）供下次无缝切台复用，只清除旧缓冲。
      rejectDeferredPlay();
      mse?.suspendSession();
      destroyLiveSync?.();
      destroyLiveSync = null;
    },

    destroy() {
      rejectDeferredPlay();
      impl.suspend();
      mse?.destroy();
      mse = null;
      video.removeEventListener("play", onVideoPlay);
      video.removeEventListener("timeupdate", onVideoTimeUpdate);
      video.removeEventListener("error", onVideoError);
      worker?.terminate();
      worker = null;
    },
  };

  // 控制器创建时就预热转封装 Worker（隐藏槽位预创建时可提前完成 Worker 编译）。
  ensureWorker();
  return impl;
}
