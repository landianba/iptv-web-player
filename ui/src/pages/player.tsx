import { clsx } from "clsx";
import { AlertTriangle, ExternalLink, ListChecks, RefreshCw } from "lucide-react";
import {
  Activity,
  StrictMode,
  startTransition,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import { createRoot } from "react-dom/client";
import { CastPanel } from "../components/player/cast-panel";
import { CastPicker } from "../components/player/cast-picker";
import {
  ChannelList,
  nextScrollBehaviorRef as channelListNextScrollBehaviorRef,
} from "../components/player/channel-list";
import { EPGView, nextScrollBehaviorRef as epgViewNextScrollBehaviorRef } from "../components/player/epg-view";
import { createPlaybackClock } from "../components/player/playback-clock";
import { PlayerToast, usePlayerToast } from "../components/player/player-toast";
import { SettingsDropdown } from "../components/player/settings-dropdown";
import { SourceManagerButton, SourceManagerDialog, SourceOnboarding, SourceSwitcher } from "../components/player/source-manager";
import { VideoPlayer } from "../components/player/video-player";
import { Button, buttonVariants } from "../components/ui/button";
import { Card } from "../components/ui/card";
import { useCast } from "../hooks/use-cast";
import { useCurrentVideoProgram } from "../hooks/use-current-video-program";
import { useLocale } from "../hooks/use-locale";
import { usePersistedEnum } from "../hooks/use-persisted-enum";
import { usePlayerAppearance } from "../hooks/use-player-appearance";
import { usePlayerTranslation } from "../hooks/use-player-translation";
import { useTheme } from "../hooks/use-theme";
import { type CastSelection, castRange, findCastChannel, getCastSourcePath } from "../lib/cast";
import { copyTextToClipboard } from "../lib/clipboard";
import { isDocumentPictureInPictureSupported } from "../lib/document-picture-in-picture";
import { loadEPG } from "../lib/epg-loader";
import { type EPGChannelDescriptor, type EPGData, getAllChannelPrograms, getEPGChannelId } from "../lib/epg-parser";
import type { Locale } from "../lib/locale";
import { buildCatchupSegments, clampCatchupStartTime, parseM3U } from "../lib/m3u-parser";
import { getChannelLiveMediaUrl, getProgramMediaUrl } from "../lib/media-direct-link";
import { isLGWebOS } from "../lib/platform";
import { findDeepLinkChannel, syncChannelDeepLink } from "../lib/player-deep-link";
import { hasMirroredRightInset, isSplitLayout } from "../lib/player-layout";
import {
  getAutoDeinterlace,
  getLastChannelId,
  getLastSourceIndex,
  getPictureEnhancement,
  getSeamlessSwitch,
  getSidebarVisible,
  saveAutoDeinterlace,
  saveLastChannelId,
  saveLastSourceIndex,
  savePictureEnhancement,
  saveSeamlessSwitch,
  saveSidebarVisible,
} from "../lib/player-storage";
import { buildAppPath } from "../lib/url";
import { getPlaybackBackendKind, type PlayerSegment } from "../playback-engine";
import { mseToWallClock, NEAR_LIVE_EDGE_MS } from "../playback-engine/timeline/wall-clock";
import type { Channel, EPGProgram, M3UMetadata } from "../types/player";
import { PICTURE_IN_PICTURE_MODES, type PictureInPictureMode } from "../types/ui";

function getM3UIntegrationGuideUrl(locale: Locale) {
  return locale === "en"
    ? "https://rtp2httpd.com/en/guide/m3u-integration"
    : "https://rtp2httpd.com/guide/m3u-integration";
}

type LockableScreenOrientation = ScreenOrientation & {
  lock?: (orientation: "landscape") => Promise<void>;
};

async function lockScreenToLandscape(): Promise<boolean> {
  const orientation = screen.orientation as LockableScreenOrientation | undefined;
  if (!orientation?.lock) return false;

  try {
    await orientation.lock("landscape");
    return true;
  } catch {
    return false;
  }
}

function unlockScreenOrientation(): void {
  try {
    screen.orientation?.unlock();
  } catch {
    // The orientation may already have been unlocked when fullscreen ended.
  }
}

function PlayerPage() {
  const playbackBackendKind = getPlaybackBackendKind();
  const supportsMSEVideoProcessing = playbackBackendKind === "mse";
  const supportsSeamlessSwitch = !isLGWebOS();
  const supportsDocumentPictureInPicture = isDocumentPictureInPictureSupported();
  const { locale, setLocale } = useLocale("rtp2httpd-player-locale");
  const { theme, setTheme } = useTheme("rtp2httpd-player-theme");
  const { appearance, setAppearance } = usePlayerAppearance();
  const [pictureInPictureMode, setPictureInPictureMode] = usePersistedEnum<PictureInPictureMode>(
    "rtp2httpd-player-picture-in-picture-mode",
    "document",
    PICTURE_IN_PICTURE_MODES,
  );
  const t = usePlayerTranslation(locale);
  const { toast, showToast } = usePlayerToast();

  const [metadata, setMetadata] = useState<M3UMetadata | null>(null);
  const [epgData, setEpgData] = useState<EPGData>({});
  const [currentChannel, setCurrentChannel] = useState<Channel | null>(null);
  const [playMode, setPlayMode] = useState<"live" | "catchup">("live");
  const [playbackSegments, setPlaybackSegments] = useState<PlayerSegment[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRevealing, setIsRevealing] = useState(false);
  const [showSidebar, setShowSidebar] = useState(() => getSidebarVisible());
  const [showSourceManager, setShowSourceManager] = useState(false);
  const [selectedSidebarView, setSelectedSidebarView] = useState<"channels" | "epg">("channels");
  const [renderedSidebarView, setRenderedSidebarView] = useState<"channels" | "epg">("channels");
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [mirroredRightInset, setMirroredRightInset] = useState(hasMirroredRightInset);
  const [seamlessSwitch, setSeamlessSwitch] = useState(() => (supportsSeamlessSwitch ? getSeamlessSwitch() : false));
  const [autoDeinterlace, setAutoDeinterlace] = useState(() =>
    supportsMSEVideoProcessing ? getAutoDeinterlace() : false,
  );
  const [pictureEnhancement, setPictureEnhancement] = useState(() =>
    supportsMSEVideoProcessing ? getPictureEnhancement() : false,
  );
  const pageContainerRef = useRef<HTMLDivElement>(null);
  const isSimulatedFullscreenRef = useRef(false);

  // Track stream start time - the absolute time position when current stream started
  // For live mode: null (no seeking)
  // For catchup mode: the time user seeked to (start of catchup stream)
  const [streamStartTime, setStreamStartTime] = useState<Date>(() => new Date());
  /** Whether the latest seek targets the session live edge (vs catchup). */
  const [seekAtLiveEdge, setSeekAtLiveEdge] = useState(true);

  // Media clock: fed by the VideoPlayer, consumed by its controls and by the programme lookup.
  const [playbackClock] = useState(createPlaybackClock);

  // Track active source index for multi-source channels
  const [activeSourceIndex, setActiveSourceIndex] = useState(0);

  // Get the active source's URL and catchupSource
  const activeSource = currentChannel?.sources[activeSourceIndex] ?? currentChannel?.sources[0];

  // EPG channel ID for the current channel using fallback logic (tvgId -> tvgName -> name)
  const currentEpgChannelId = useMemo(
    () => (currentChannel ? getEPGChannelId(currentChannel, epgData) : null),
    [currentChannel, epgData],
  );
  const catchupPrograms = useMemo(
    () => (currentEpgChannelId ? getAllChannelPrograms(currentEpgChannelId, epgData) : []),
    [currentEpgChannelId, epgData],
  );
  // Seek/retry reads the latest EPG without rebuilding the catchup playlist when it first arrives.
  const catchupProgramsRef = useRef(catchupPrograms);
  catchupProgramsRef.current = catchupPrograms;

  // Track fullscreen state
  useEffect(() => {
    const handleFullscreenChange = () => {
      const isDocumentFullscreen = !!document.fullscreenElement;
      if (!isDocumentFullscreen && isSimulatedFullscreenRef.current) return;

      setIsFullscreen(isDocumentFullscreen);
      if (!isDocumentFullscreen) {
        unlockScreenOrientation();
        setShowSidebar(true);
      }
    };

    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => {
      document.removeEventListener("fullscreenchange", handleFullscreenChange);
    };
  }, []);

  // Track which physical edge is on the sidebar's right.
  useEffect(() => {
    const handleViewportChange = () => setMirroredRightInset(hasMirroredRightInset());

    window.addEventListener("resize", handleViewportChange);
    screen.orientation.addEventListener("change", handleViewportChange);
    return () => {
      window.removeEventListener("resize", handleViewportChange);
      screen.orientation.removeEventListener("change", handleViewportChange);
    };
  }, []);

  useEffect(() => {
    if (!activeSource) return;

    if (seekAtLiveEdge) {
      setPlayMode("live");
      setPlaybackSegments((prev) => {
        const next: PlayerSegment[] = [{ url: activeSource.url, duration: 0 }];
        if (prev.length === 1 && prev[0].url === next[0].url) {
          return prev;
        }
        return next;
      });
      return;
    }

    // Source supports catchup: use it
    if (activeSource.catchup && activeSource.catchupSource) {
      setPlaybackSegments(
        buildCatchupSegments(activeSource, streamStartTime, {
          overlapMs: playbackBackendKind === "native" ? 0 : undefined,
          programs: catchupProgramsRef.current,
        }),
      );
      setPlayMode("catchup");
      return;
    }

    // Source doesn't support catchup: try to find another source that does
    const fallbackIndex = currentChannel?.sources.findIndex(
      (s, i) => i !== activeSourceIndex && s.catchup && s.catchupSource,
    );
    if (fallbackIndex !== undefined && fallbackIndex !== -1) {
      setActiveSourceIndex(fallbackIndex);
      return;
    }

    // No source supports catchup, fall back to live
    setSeekAtLiveEdge(true);
    setStreamStartTime(new Date());
  }, [currentChannel, activeSource, activeSourceIndex, streamStartTime, seekAtLiveEdge, playbackBackendKind]);

  const resetCurrentVideoTime = useCallback(() => {
    playbackClock.reset();
  }, [playbackClock]);

  const handleVideoSeek = useCallback(
    (seekTime: Date, goingLive: boolean) => {
      resetCurrentVideoTime();
      setSeekAtLiveEdge(goingLive);
      if (goingLive) {
        setStreamStartTime(new Date());
      } else {
        setStreamStartTime(clampCatchupStartTime(seekTime));
      }
    },
    [resetCurrentVideoTime],
  );

  const [castWindow, setCastWindow] = useState("");
  const handleProgramSelect = useCallback(
    (programStart: Date, programEnd: Date) => {
      const goingLive = programEnd.getTime() >= Date.now() - NEAR_LIVE_EDGE_MS;
      if (!goingLive) setCastWindow(castRange(programStart, programEnd));
      handleVideoSeek(programStart, goingLive);
    },
    [handleVideoSeek],
  );

  const copyMediaLink = useCallback(
    async (url: string | null) => {
      if (!url) {
        showToast(t("copyMediaLinkUnavailable"), "error");
        return;
      }
      try {
        await copyTextToClipboard(url);
        showToast(t("mediaLinkCopied"));
      } catch {
        showToast(t("copyMediaLinkFailed"), "error");
      }
    },
    [showToast, t],
  );

  const handleChannelCopyLink = useCallback(
    (channel: Channel) => {
      const preferredIndex = channel.id === currentChannel?.id ? activeSourceIndex : getLastSourceIndex(channel.id);
      void copyMediaLink(getChannelLiveMediaUrl(channel, preferredIndex));
    },
    [activeSourceIndex, copyMediaLink, currentChannel],
  );

  const handleProgramCopyLink = useCallback(
    (program: EPGProgram) => {
      if (!currentChannel) {
        void copyMediaLink(null);
        return;
      }
      void copyMediaLink(getProgramMediaUrl(currentChannel, program, activeSourceIndex));
    },
    [activeSourceIndex, copyMediaLink, currentChannel],
  );

  const handleSourceChange = useCallback(
    (sourceIndex: number) => {
      if (playMode === "live") {
        setSeekAtLiveEdge(true);
        setStreamStartTime(new Date());
      } else {
        // Preserve current playback position when switching source in catchup mode
        setStreamStartTime(mseToWallClock(playbackClock.get(), streamStartTime));
      }
      resetCurrentVideoTime();
      setActiveSourceIndex(sourceIndex);
    },
    [playMode, playbackClock, resetCurrentVideoTime, streamStartTime],
  );

  const handlePlaybackStarted = useCallback(() => {
    if (currentChannel) {
      saveLastSourceIndex(currentChannel.id, activeSourceIndex);
    }
  }, [currentChannel, activeSourceIndex]);

  const selectChannel = useCallback(
    (channel: Channel) => {
      resetCurrentVideoTime();
      setCurrentChannel(channel);
      const lastSource = getLastSourceIndex(channel.id);
      setActiveSourceIndex(lastSource < channel.sources.length ? lastSource : 0);
      setSeekAtLiveEdge(true);
      setStreamStartTime(new Date());
    },
    [resetCurrentVideoTime],
  );

  // Follow the device when another viewer changed its channel
  const handleRemoteCastSource = useCallback(
    ({ source: sourcePath, catchup }: CastSelection) => {
      const match = metadata ? findCastChannel(metadata.channels, sourcePath) : null;
      if (!match) return false;
      selectChannel(match.channel);
      setActiveSourceIndex(match.sourceIndex);
      setCastWindow(catchup);
      if (catchup) {
        setSeekAtLiveEdge(false);
        setStreamStartTime(new Date(Number(catchup.split("-")[0]) * 1000));
      }
      return true;
    },
    [metadata, selectChannel],
  );

  // Programme at the current playback position (stream start + media clock)
  const currentVideoProgram = useCurrentVideoProgram(playbackClock, currentEpgChannelId, epgData, streamStartTime);

  const cast = useCast({
    catchup: seekAtLiveEdge ? "" : castWindow,
    onResume: (position) => handleVideoSeek(position, false),
    onHandoff: () => {
      if (seekAtLiveEdge) return "";
      const position = clampCatchupStartTime(mseToWallClock(playbackClock.get(), streamStartTime));
      const range = castRange(position, currentVideoProgram?.end);
      setCastWindow(range);
      resetCurrentVideoTime();
      setStreamStartTime(position);
      return range;
    },
    sourcePath: activeSource ? getCastSourcePath(activeSource.url) : null,
    ready: metadata !== null && currentChannel !== null,
    onRemoteSource: handleRemoteCastSource,
  });
  const isCasting = cast.target !== null;

  // Save last played channel when in live mode
  useEffect(() => {
    if (currentChannel && playMode === "live") {
      saveLastChannelId(currentChannel.id);
    }
  }, [currentChannel, playMode]);

  // Keep the address bar shareable: rewrite the URL to #<name> (or #<id> if the name is ambiguous).
  useEffect(() => {
    if (currentChannel && metadata) {
      syncChannelDeepLink(currentChannel, metadata.channels);
    }
  }, [currentChannel, metadata]);

  useEffect(() => {
    if (!metadata) return;

    const onHashChange = () => {
      const channel = findDeepLinkChannel(metadata.channels);
      if (channel && channel.id !== currentChannel?.id) {
        selectChannel(channel);
      }
    };

    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, [metadata, currentChannel, selectChannel]);

  const handleLocaleChange = useCallback(
    (nextLocale: Locale) => {
      startTransition(() => setLocale(nextLocale));
    },
    [setLocale],
  );

  const handleThemeChange = useCallback(
    (nextTheme: Parameters<typeof setTheme>[0]) => {
      startTransition(() => setTheme(nextTheme));
    },
    [setTheme],
  );

  const handleAppearanceChange = useCallback(
    (nextAppearance: Parameters<typeof setAppearance>[0]) => {
      startTransition(() => setAppearance(nextAppearance));
    },
    [setAppearance],
  );

  const handleSidebarViewChange = useCallback((view: "channels" | "epg") => {
    (view === "channels" ? channelListNextScrollBehaviorRef : epgViewNextScrollBehaviorRef).current = "instant";
    setSelectedSidebarView(view);
    startTransition(() => setRenderedSidebarView(view));
  }, []);

  const handleChannelNavigate = useCallback(
    (target: "prev" | "next") => {
      if (!metadata?.channels.length || !currentChannel) return;
      const currentIndex = metadata.channels.indexOf(currentChannel);
      let nextIndex = 0;

      if (target === "prev") {
        // Wrap around to last channel if at first channel
        nextIndex = currentIndex > 0 ? currentIndex - 1 : metadata.channels.length - 1;
      } else {
        // Wrap around to first channel if at last channel
        nextIndex = currentIndex < metadata.channels.length - 1 ? currentIndex + 1 : 0;
      }
      selectChannel(metadata.channels[nextIndex]);
    },
    [metadata, currentChannel, selectChannel],
  );

  const handleChannelNumberInput = useCallback(
    (channelNumber: string) => {
      const channel = metadata?.channels.find((candidate) => candidate.id === channelNumber);
      if (channel) {
        selectChannel(channel);
      }
    },
    [metadata, selectChannel],
  );

  // Neighbours of the current channel, so the player can preview the target of a
  // swipe-to-zap gesture. Wraps around exactly like handleChannelNavigate.
  const [prevChannel, nextChannel] = useMemo<[Channel | null, Channel | null]>(() => {
    const channels = metadata?.channels;
    if (!channels?.length || !currentChannel) return [null, null];
    const currentIndex = channels.indexOf(currentChannel);
    if (currentIndex < 0) return [null, null];
    return [
      channels[currentIndex > 0 ? currentIndex - 1 : channels.length - 1],
      channels[currentIndex < channels.length - 1 ? currentIndex + 1 : 0],
    ];
  }, [metadata, currentChannel]);

  const loadPlaylist = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);

      const response = await fetch(buildAppPath("/playlist.m3u"));
      if (!response.ok) {
        throw new Error("failedToLoadPlaylist");
      }

      const content = await response.text();
      const parsed = parseM3U(content);

      if (parsed.channels.length === 0) {
        throw new Error("emptyPlaylist");
      }

      setMetadata(parsed);

      const deepLinkChannel = findDeepLinkChannel(parsed.channels);
      const lastChannelId = getLastChannelId();
      const channelToSelect =
        deepLinkChannel ?? parsed.channels.find((channel) => channel.id === lastChannelId) ?? parsed.channels[0];
      selectChannel(channelToSelect);

      // The EPG (including gap-fill fallback programs) is produced entirely in the worker;
      // until it arrives the UI simply shows no EPG.
      const epgChannels: EPGChannelDescriptor[] = parsed.channels.map((channel) => ({
        tvgId: channel.tvgId,
        tvgName: channel.tvgName,
        name: channel.name,
        hasCatchup: channel.sources.some((s) => s.catchup && s.catchupSource),
      }));
      void loadEPG(parsed.tvgUrl?.replace(".gz", ""), epgChannels)
        .then((epg) => {
          startTransition(() => {
            setEpgData(epg);
          });
        })
        .catch((err) => {
          console.error("Failed to load EPG:", err);
        });

      // Trigger reveal animation
      setIsRevealing(true);
      window.setTimeout(() => {
        setIsLoading(false);
      }, 500); // Match animate-zoom-fade-out duration
    } catch (err) {
      setError(err instanceof Error ? err.message : "failedToLoadPlaylist");
      setIsLoading(false);
    }
  }, [selectChannel]);

  // Load playlist on mount
  useEffect(() => {
    loadPlaylist();
  }, [loadPlaylist]);

  const handleVideoError = useCallback((err: string) => {
    setError(err);
  }, []);

  // Handle fullscreen toggle
  const handleFullscreenToggle = useCallback(async (): Promise<boolean> => {
    const pageContainer = pageContainerRef.current;
    if (!pageContainer) return false;

    if (document.fullscreenElement) {
      try {
        await document.exitFullscreen();
        unlockScreenOrientation();
        setShowSidebar(true);
        return true;
      } catch {
        return false;
      }
    }

    if (isSimulatedFullscreenRef.current) {
      isSimulatedFullscreenRef.current = false;
      unlockScreenOrientation();
      setIsFullscreen(false);
      setShowSidebar(true);
      return true;
    }

    try {
      await pageContainer.requestFullscreen();
      await lockScreenToLandscape();
      setIsFullscreen(true);
      setShowSidebar(false);
      return true;
    } catch {
      if (await lockScreenToLandscape()) {
        isSimulatedFullscreenRef.current = true;
        setIsFullscreen(true);
        setShowSidebar(false);
        return true;
      }

      if (isSplitLayout()) {
        isSimulatedFullscreenRef.current = true;
        setIsFullscreen(true);
        setShowSidebar(false);
        return true;
      }

      return false;
    }
  }, []);

  // Show the guide while the TV plays, preserving the selected programme.
  const enterCastMode = useEffectEvent(() => {
    if (isFullscreen) void handleFullscreenToggle();
    else setShowSidebar(true);
  });
  useEffect(() => {
    if (isCasting) enterCastMode();
  }, [isCasting]);

  const handleSeamlessSwitchChange = useCallback(
    (enabled: boolean) => {
      if (!supportsSeamlessSwitch) return;
      setSeamlessSwitch(enabled);
      saveSeamlessSwitch(enabled);
    },
    [supportsSeamlessSwitch],
  );

  const handleAutoDeinterlaceChange = useCallback((enabled: boolean) => {
    setAutoDeinterlace(enabled);
    saveAutoDeinterlace(enabled);
  }, []);

  const handlePictureEnhancementChange = useCallback((enabled: boolean) => {
    setPictureEnhancement(enabled);
    savePictureEnhancement(enabled);
  }, []);

  const handleToggleSidebar = useCallback(() => {
    setShowSidebar((prev) => {
      const newState = !prev;
      saveSidebarVisible(newState);
      return newState;
    });
  }, []);

  const settingsSlot = useMemo(() => {
    return (
      <div className="flex shrink-0 items-center gap-0.5">
        <SourceManagerButton locale={locale} onClick={() => setShowSourceManager(true)} />
        <SettingsDropdown
          locale={locale}
          onLocaleChange={handleLocaleChange}
          theme={theme}
          onThemeChange={handleThemeChange}
          appearance={appearance}
          onAppearanceChange={handleAppearanceChange}
          pictureInPictureMode={pictureInPictureMode}
          onPictureInPictureModeChange={setPictureInPictureMode}
          showPictureInPictureMode={supportsDocumentPictureInPicture}
          seamlessSwitch={seamlessSwitch}
          onSeamlessSwitchChange={handleSeamlessSwitchChange}
          showSeamlessSwitch={supportsSeamlessSwitch}
          autoDeinterlace={autoDeinterlace}
          onAutoDeinterlaceChange={handleAutoDeinterlaceChange}
          pictureEnhancement={pictureEnhancement}
          onPictureEnhancementChange={handlePictureEnhancementChange}
          showVideoProcessing={supportsMSEVideoProcessing}
        />
      </div>
    );
  }, [
    locale,
    theme,
    appearance,
    pictureInPictureMode,
    seamlessSwitch,
    autoDeinterlace,
    pictureEnhancement,
    handleLocaleChange,
    handleThemeChange,
    handleAppearanceChange,
    setPictureInPictureMode,
    handleSeamlessSwitchChange,
    handleAutoDeinterlaceChange,
    handlePictureEnhancementChange,
    supportsSeamlessSwitch,
    supportsDocumentPictureInPicture,
    supportsMSEVideoProcessing,
  ]);

  const hasPlaylistLoadError = Boolean(error && !metadata);
  if (!hasPlaylistLoadError) {
    return (
      <div
        ref={pageContainerRef}
        className="player-performance-page-background player-performance-scope player-viewport-height relative flex flex-col bg-[radial-gradient(circle_at_92%_8%,rgba(var(--player-accent-rgb),0.15),transparent_28%),radial-gradient(circle_at_72%_92%,rgba(var(--player-accent-2-rgb),0.13),transparent_32%),linear-gradient(145deg,var(--player-bg-from),var(--player-bg-to))] dark:bg-[radial-gradient(circle_at_88%_10%,rgba(var(--player-accent-rgb),0.1),transparent_30%),radial-gradient(circle_at_70%_88%,rgba(var(--player-accent-2-rgb),0.12),transparent_34%),linear-gradient(145deg,var(--player-bg-dark-from),var(--player-bg-dark-to))]"
      >
        <title>{t("title")}</title>

        {/* Main Content */}
        <div className="flex flex-col split:flex-row flex-1 overflow-hidden">
          {/* Video Player - Stacked: fixed aspect ratio at top, Split: fills left side, Fullscreen: fills the page */}
          <div className={clsx("w-full sticky split:static split:flex-1 shrink-0", isFullscreen && "flex-1")}>
            {isCasting ? (
              <CastPanel
                cast={cast}
                catchupRange={seekAtLiveEdge ? "" : castWindow}
                program={currentVideoProgram}
                onSeek={(range) => {
                  if (range === castWindow) {
                    cast.restart();
                    return;
                  }
                  setCastWindow(range);
                  handleVideoSeek(new Date(Number(range.split("-")[0]) * 1000), false);
                }}
                onGoLive={() => handleVideoSeek(new Date(), true)}
                channel={currentChannel}
                locale={locale}
                activeSourceIndex={activeSourceIndex}
                onSourceChange={handleSourceChange}
                onChannelNavigate={handleChannelNavigate}
              />
            ) : (
              <VideoPlayer
                channel={currentChannel}
                segments={playbackSegments}
                playMode={playMode}
                onError={handleVideoError}
                locale={locale}
                currentProgram={currentVideoProgram}
                epgPrograms={catchupPrograms}
                catchupPrograms={catchupPrograms}
                onSeek={handleVideoSeek}
                onStreamStartTimeChange={setStreamStartTime}
                streamStartTime={streamStartTime}
                clock={playbackClock}
                onChannelNavigate={handleChannelNavigate}
                onChannelNumberInput={handleChannelNumberInput}
                prevChannel={prevChannel}
                nextChannel={nextChannel}
                showSidebar={showSidebar}
                onToggleSidebar={handleToggleSidebar}
                isFullscreen={isFullscreen}
                onFullscreenToggle={handleFullscreenToggle}
                seamlessSwitch={supportsSeamlessSwitch && seamlessSwitch}
                autoDeinterlace={autoDeinterlace}
                pictureEnhancement={pictureEnhancement}
                pictureInPictureMode={pictureInPictureMode}
                activeSourceIndex={activeSourceIndex}
                onSourceChange={handleSourceChange}
                onPlaybackStarted={handlePlaybackStarted}
                onCast={cast.enabled ? cast.openPicker : undefined}
              />
            )}
          </div>

          {/* Sidebar - Stacked: always visible (below video, hidden in fullscreen), Split: toggle-able side panel (visible in fullscreen).
              Its right inset adds to the split width, so the content keeps its size. */}
          <div
            className={clsx(
              "player-performance-panel-background w-full flex-1 flex-col overflow-hidden border-blue-950/10 border-t bg-white/68 pr-(--sidebar-inset-right) pl-[env(safe-area-inset-left)] shadow-[-14px_0_40px_rgba(var(--player-accent-deep-rgb),0.06)] dark:border-blue-100/10 dark:bg-[linear-gradient(160deg,rgba(var(--player-panel-dark-rgb),0.96),rgba(var(--player-panel-dark-2-rgb),0.92))] dark:shadow-[-18px_0_48px_rgba(1,7,24,0.28)] split:w-[calc(15rem_+_var(--sidebar-inset-right))] split:flex-initial split:border-t-0 split:border-l split:pt-[env(safe-area-inset-top)] split:pl-0 md:split:w-[calc(20rem_+_var(--sidebar-inset-right))]",
              mirroredRightInset
                ? "[--sidebar-inset-right:max(0px,env(safe-area-inset-right)_-_env(safe-area-inset-left))]"
                : "[--sidebar-inset-right:env(safe-area-inset-right)]",
              isFullscreen ? "hidden" : "flex",
              showSidebar ? "split:flex" : "split:hidden",
            )}
          >
            {/* Sidebar Tabs */}
            <div className="player-performance-panel-background flex shrink-0 items-center border-blue-950/10 border-b bg-white/44 shadow-[0_8px_24px_rgba(var(--player-accent-deep-rgb),0.045)] dark:border-blue-100/10 dark:bg-[linear-gradient(90deg,var(--player-panel-dark-rgb),var(--player-panel-dark-2-rgb))]">
              {(["channels", "epg"] as const).map((view) => (
                <button
                  type="button"
                  key={view}
                  onClick={() => handleSidebarViewChange(view)}
                  className={clsx(
                    "player-performance-motion min-w-0 flex-1 overflow-hidden text-ellipsis whitespace-nowrap border-b-2 px-3 py-2 text-center font-semibold text-xs leading-5 tracking-[0.01em] transition-[color,background-color,border-color,box-shadow] md:px-4 md:py-3 md:text-sm",
                    selectedSidebarView === view
                      ? "border-blue-500 bg-[linear-gradient(to_top,rgba(var(--player-accent-rgb),0.12),transparent)] text-blue-700 shadow-[inset_0_-1px_0_rgba(var(--player-accent-rgb),0.18)] dark:border-blue-300 dark:text-blue-200"
                      : "cursor-pointer border-transparent text-slate-500 hover:bg-blue-400/5 hover:text-blue-700 dark:text-slate-400 dark:hover:text-blue-100",
                  )}
                >
                  {view === "channels" ? `${t("channels")} (${metadata?.channels.length || 0})` : t("programGuide")}
                </button>
              ))}
            </div>

            {/* Source switcher bar (shown when more than one playlist source exists) */}
            <SourceSwitcher locale={locale} />

            {/* Sidebar Content */}
            <div className="flex-1 overflow-hidden">
              <Activity mode={renderedSidebarView === "channels" ? "visible" : "hidden"}>
                <ChannelList
                  channels={metadata?.channels}
                  groups={metadata?.groups}
                  currentChannel={currentChannel}
                  onChannelSelect={selectChannel}
                  onCopyMediaLink={handleChannelCopyLink}
                  locale={locale}
                  settingsSlot={settingsSlot}
                  epgData={epgData}
                />
              </Activity>
              <Activity mode={renderedSidebarView === "epg" ? "visible" : "hidden"}>
                {/* A guide can be hundreds of rows, so a channel change must not rebuild it while hidden.
                    Opening it is a transition: the rows render before the view is revealed. */}
                <EPGView
                  channelId={renderedSidebarView === "epg" ? currentEpgChannelId : null}
                  epgData={epgData}
                  onProgramSelect={handleProgramSelect}
                  onCopyMediaLink={handleProgramCopyLink}
                  locale={locale}
                  supportsCatchup={!!currentChannel?.sources.some((s) => s.catchup && s.catchupSource)}
                  currentPlayingProgram={currentVideoProgram}
                />
              </Activity>
            </div>
          </div>
        </div>

        {cast.isPickerOpen && <CastPicker cast={cast} locale={locale} />}

        <SourceManagerDialog
          open={showSourceManager}
          locale={locale}
          onClose={() => setShowSourceManager(false)}
          onSaved={() => window.location.reload()}
        />

        <PlayerToast toast={toast} />

        {/* Loading overlay shares the player viewport to avoid iOS standalone fixed-position gaps. */}
        {isLoading && (
          <div
            className={clsx(
              "player-performance-page-background player-performance-motion absolute inset-0 z-50 flex items-center justify-center bg-[radial-gradient(circle_at_center,rgba(var(--player-accent-rgb),0.16),transparent_28%),radial-gradient(circle_at_65%_60%,rgba(var(--player-accent-2-rgb),0.14),transparent_35%),linear-gradient(145deg,var(--player-bg-from),var(--player-bg-to))] pt-[max(1rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] dark:bg-[radial-gradient(circle_at_center,rgba(var(--player-accent-rgb),0.11),transparent_30%),radial-gradient(circle_at_65%_60%,rgba(var(--player-accent-2-rgb),0.12),transparent_38%),linear-gradient(145deg,var(--player-bg-dark-from),var(--player-bg-dark-to))]",
              isRevealing && "animate-zoom-fade-out",
            )}
          >
            <div className="text-center space-y-4">
              {/* Loading spinner */}
              <div className="player-performance-loading-spinner mx-auto h-12 w-12 animate-spin rounded-full border-4 border-blue-950/10 border-t-blue-500 border-r-indigo-500 shadow-[0_0_28px_rgba(var(--player-accent-rgb),0.22)] dark:border-blue-100/10 dark:border-t-blue-300 dark:border-r-indigo-400" />
            </div>
          </div>
        )}
      </div>
    );
  }

  const errorMessage = error ? t(error) : null;

  return (
    <SourceOnboarding
      locale={locale}
      errorMessage={errorMessage}
      onRetry={loadPlaylist}
      onSaved={() => window.location.reload()}
    />
  );
}

// Mount the app
createRoot(document.getElementById("root") as HTMLElement).render(
  <StrictMode>
    <PlayerPage />
  </StrictMode>,
);
