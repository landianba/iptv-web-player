import { clsx } from "clsx";
import {
  AlertTriangle,
  CalendarClock,
  Check,
  ChevronDown,
  Circle,
  CircleCheck,
  Info,
  ListPlus,
  LoaderCircle,
  Pencil,
  Plus,
  RadioTower,
  RefreshCw,
  Save,
  Server,
  Trash2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { Locale } from "../../lib/locale";
import {
  activateSource,
  createSource,
  deleteSource,
  formatTimestamp,
  getSourcesState,
  notifySourcesChanged,
  REFRESH_OPTIONS,
  refreshSource,
  saveSettings,
  SOURCES_CHANGED_EVENT,
  type SourceEntry,
  type SourcesState,
  updateSource,
} from "../../lib/source-api";

type SourceText = {
  dialogTitle: string;
  dialogSubtitle: string;
  onboardingEyebrow: string;
  onboardingTitle: string;
  onboardingDesc: string;
  playlistError: string;
  nameLabel: string;
  namePlaceholder: string;
  nameRequired: string;
  m3uLabel: string;
  m3uPlaceholder: string;
  m3uRequired: string;
  invalidM3u: string;
  epgLabel: string;
  epgPlaceholder: string;
  epgHint: string;
  invalidEpg: string;
  sourceListTitle: string;
  addSource: string;
  addTitle: string;
  editTitle: string;
  edit: string;
  saveNew: string;
  saveEdit: string;
  saving: string;
  cancel: string;
  useThis: string;
  switching: string;
  activeBadge: string;
  refreshNow: string;
  refreshing: string;
  delete: string;
  deleted: string;
  confirmDelete: string;
  refreshLabel: string;
  refreshOff: string;
  refreshEveryMinutes: string;
  refreshEveryHours: string;
  statusChannels: string;
  statusGroups: string;
  statusPrograms: string;
  updated: string;
  epgStatus: string;
  epgFromNone: string;
  epgPending: string;
  tipSchemes: string;
  saved: string;
  savedReloading: string;
  switchedReloading: string;
  refreshed: string;
  refreshedReloading: string;
  retry: string;
  retryHint: string;
  endpointLabel: string;
  close: string;
  open: string;
  currentSource: string;
  switchSource: string;
  switchFailed: string;
  settingsTitle: string;
  portLabel: string;
  portHint: string;
  portInvalid: string;
  accessUrlsLabel: string;
  saveSettings: string;
  settingsSaved: string;
  portChangedReload: string;
  nameHint: string;
  placeholderNameExample: string;
  rtspCatchupLabel: string;
  rtspCatchupHint: string;
  statusCatchup: string;
  versionLabel: string;
};

const TEXT: Record<Locale, SourceText> = {
  en: {
    dialogTitle: "Playlist Sources",
    dialogSubtitle: "Add multiple M3U sources with their own names and switch freely",
    onboardingEyebrow: "First-time setup",
    onboardingTitle: "Import your IPTV playlist",
    onboardingDesc:
      "Name your source (for example “Telecom IPTV” or “Mobile IPTV”), paste its M3U subscription URL and optionally an EPG URL. You can add more sources later and switch between them in the player.",
    playlistError: "Playlist is not ready yet",
    nameLabel: "Source name",
    namePlaceholder: "e.g. Telecom IPTV / Mobile IPTV",
    nameRequired: "Please enter a name for this source",
    m3uLabel: "M3U playlist URL",
    m3uPlaceholder: "https://example.com/playlist.m3u",
    m3uRequired: "Please enter an M3U playlist URL",
    invalidM3u: "M3U URL must start with http:// or https://",
    epgLabel: "EPG guide URL (optional)",
    epgPlaceholder: "https://example.com/epg.xml.gz",
    epgHint: "Leave empty to use the EPG address declared inside the M3U (x-tvg-url / url-tvg).",
    invalidEpg: "EPG URL must start with http:// or https://",
    sourceListTitle: "Playlist sources",
    addSource: "Add source",
    addTitle: "Add a playlist source",
    editTitle: "Edit playlist source",
    edit: "Edit",
    saveNew: "Save and load",
    saveEdit: "Save changes",
    saving: "Loading playlist...",
    cancel: "Cancel",
    useThis: "Use this source",
    switching: "Switching...",
    activeBadge: "Active",
    refreshNow: "Refresh",
    refreshing: "Refreshing...",
    delete: "Delete",
    deleted: "Source deleted",
    confirmDelete: "Delete source “{name}”? Its cached playlist and EPG will be removed.",
    refreshLabel: "Auto refresh",
    refreshOff: "Off",
    refreshEveryMinutes: "Every {n} minutes",
    refreshEveryHours: "Every {n} hours",
    statusChannels: "channels",
    statusGroups: "groups",
    statusPrograms: "programmes",
    updated: "Updated",
    epgStatus: "EPG",
    epgFromNone: "Not configured",
    epgPending: "EPG has not been fetched yet",
    tipSchemes: "http(s), rtp, rtsp and multicast sources are supported. Multicast / RTSP streams are converted to HTTP by the built-in rtp2httpd engine.",
    saved: "Source saved",
    savedReloading: "Saved, reloading player...",
    switchedReloading: "Switched, reloading player...",
    refreshed: "Source refreshed",
    refreshedReloading: "Refreshed, reloading player...",
    retry: "Retry loading playlist",
    retryHint: "Playlist endpoint",
    endpointLabel: "/playlist.m3u",
    close: "Close",
    open: "Sources",
    currentSource: "Source",
    switchSource: "Switch playlist source",
    switchFailed: "Failed to switch source",
    settingsTitle: "Service & port",
    portLabel: "Web access port",
    portHint: "Changing the port takes effect immediately and this page will jump to the new address. The fnOS desktop icon keeps the port used at install time.",
    portInvalid: "Port must be an integer between 1024 and 65535",
    accessUrlsLabel: "Access addresses",
    saveSettings: "Save settings",
    settingsSaved: "Settings saved",
    portChangedReload: "Port changed to {port}, redirecting to the new address...",
    nameHint: "Shown in the player's source switcher",
    placeholderNameExample: "",
    rtspCatchupLabel: "RTSP unicast catch-up (playseek)",
    rtspCatchupHint:
      "Automatically adds catch-up (playseek) to RTSP channels that do not declare one, so past programmes in the EPG can be replayed. Telecom unicast RTSP usually supports it.",
    statusCatchup: "catch-up",
    versionLabel: "Version",
  },
  "zh-Hans": {
    dialogTitle: "播放源管理",
    dialogSubtitle: "添加多个 M3U 播放源并独立命名，播放时随时切换",
    onboardingEyebrow: "首次使用",
    onboardingTitle: "导入你的 IPTV 播放列表",
    onboardingDesc:
      "给播放源起个名字（例如「电信IPTV」「移动IPTV」），粘贴对应的 M3U 订阅地址，EPG 地址可选。之后还可以添加更多播放源，并在播放界面随时切换。",
    playlistError: "播放列表暂未就绪",
    nameLabel: "名称",
    namePlaceholder: "如：电信IPTV / 移动IPTV",
    nameRequired: "请填写名称，例如：电信IPTV",
    m3uLabel: "M3U 播放地址",
    m3uPlaceholder: "https://example.com/playlist.m3u",
    m3uRequired: "请填写 M3U 播放地址",
    invalidM3u: "M3U 地址必须是 http:// 或 https:// 开头的订阅链接",
    epgLabel: "EPG 节目单地址（可选）",
    epgPlaceholder: "https://example.com/epg.xml.gz",
    epgHint: "留空则使用 M3U 文件头中声明的 EPG 地址（x-tvg-url / url-tvg）；填写后将覆盖 M3U 内置地址。",
    invalidEpg: "EPG 地址必须是 http:// 或 https:// 开头的链接",
    sourceListTitle: "播放源列表",
    addSource: "添加播放源",
    addTitle: "添加播放源",
    editTitle: "编辑播放源",
    edit: "编辑",
    saveNew: "保存并加载",
    saveEdit: "保存修改",
    saving: "正在获取播放列表...",
    cancel: "取消",
    useThis: "设为当前",
    switching: "正在切换...",
    activeBadge: "当前使用",
    refreshNow: "刷新",
    refreshing: "正在刷新...",
    delete: "删除",
    deleted: "播放源已删除",
    confirmDelete: "确定删除播放源「{name}」吗？它的缓存文件也会一并清除。",
    refreshLabel: "自动刷新",
    refreshOff: "不自动刷新",
    refreshEveryMinutes: "每 {n} 分钟",
    refreshEveryHours: "每 {n} 小时",
    statusChannels: "个频道",
    statusGroups: "个分组",
    statusPrograms: "条节目",
    updated: "更新于",
    epgStatus: "EPG",
    epgFromNone: "未配置",
    epgPending: "EPG 尚未获取成功",
    tipSchemes: "支持 http/https 单播、rtp/udp 组播与 rtsp 源：组播和 RTSP 由内置 rtp2httpd 引擎实时转换为 HTTP 流。",
    saved: "播放源已保存",
    savedReloading: "已保存，正在重新加载播放器...",
    switchedReloading: "已切换，正在重新加载播放器...",
    refreshed: "源已刷新",
    refreshedReloading: "源已刷新，正在重新加载播放器...",
    retry: "重新加载播放列表",
    retryHint: "播放列表地址",
    endpointLabel: "/playlist.m3u",
    close: "关闭",
    open: "播放源",
    currentSource: "当前播放源",
    switchSource: "切换播放源",
    switchFailed: "切换播放源失败",
    settingsTitle: "服务与端口",
    portLabel: "网页访问端口",
    portHint: "修改后立即生效，本页会自动跳转到新地址；飞牛桌面图标仍指向安装时设置的端口。",
    portInvalid: "端口必须是 1024-65535 之间的整数",
    accessUrlsLabel: "访问地址",
    saveSettings: "保存服务设置",
    settingsSaved: "服务设置已保存",
    portChangedReload: "端口已改为 {port}，正在跳转到新地址...",
    nameHint: "显示在播放界面的播放源切换条中",
    placeholderNameExample: "",
    rtspCatchupLabel: "RTSP 单播自动回看（playseek）",
    rtspCatchupHint:
      "为未声明回看地址的 RTSP 频道自动追加 playseek 回看参数，节目单中已播节目可直接点击回看；电信单播 RTSP 一般均支持。",
    statusCatchup: "个支持回看",
    versionLabel: "版本",
  },
  "zh-Hant": {
    dialogTitle: "播放來源管理",
    dialogSubtitle: "新增多個 M3U 播放來源並獨立命名，播放時隨時切換",
    onboardingEyebrow: "首次使用",
    onboardingTitle: "匯入你的 IPTV 播放清單",
    onboardingDesc:
      "替播放來源取個名字（例如「電信IPTV」「移動IPTV」），貼上對應的 M3U 訂閱地址，EPG 地址選填。之後還可以新增更多來源，並在播放介面隨時切換。",
    playlistError: "播放清單尚未準備好",
    nameLabel: "名稱",
    namePlaceholder: "如：電信IPTV / 移動IPTV",
    nameRequired: "請填寫名稱，例如：電信IPTV",
    m3uLabel: "M3U 播放地址",
    m3uPlaceholder: "https://example.com/playlist.m3u",
    m3uRequired: "請填寫 M3U 播放地址",
    invalidM3u: "M3U 地址必須是 http:// 或 https:// 開頭的訂閱連結",
    epgLabel: "EPG 節目表地址（選填）",
    epgPlaceholder: "https://example.com/epg.xml.gz",
    epgHint: "留空則使用 M3U 檔頭中宣告的 EPG 地址（x-tvg-url / url-tvg）；填寫後將覆蓋 M3U 內建地址。",
    invalidEpg: "EPG 地址必須是 http:// 或 https:// 開頭的連結",
    sourceListTitle: "播放來源列表",
    addSource: "新增播放來源",
    addTitle: "新增播放來源",
    editTitle: "編輯播放來源",
    edit: "編輯",
    saveNew: "儲存並載入",
    saveEdit: "儲存修改",
    saving: "正在取得播放清單...",
    cancel: "取消",
    useThis: "設為目前",
    switching: "正在切換...",
    activeBadge: "目前使用",
    refreshNow: "重新整理",
    refreshing: "正在重新整理...",
    delete: "刪除",
    deleted: "播放來源已刪除",
    confirmDelete: "確定刪除播放來源「{name}」嗎？它的快取檔案也會一併清除。",
    refreshLabel: "自動重新整理",
    refreshOff: "不自動重新整理",
    refreshEveryMinutes: "每 {n} 分鐘",
    refreshEveryHours: "每 {n} 小時",
    statusChannels: "個頻道",
    statusGroups: "個分組",
    statusPrograms: "條節目",
    updated: "更新於",
    epgStatus: "EPG",
    epgFromNone: "未設定",
    epgPending: "EPG 尚未取得成功",
    tipSchemes: "支援 http/https 單播、rtp/udp 組播與 rtsp 來源：組播和 RTSP 由內建 rtp2httpd 引擎即時轉換為 HTTP 串流。",
    saved: "播放來源已儲存",
    savedReloading: "已儲存，正在重新載入播放器...",
    switchedReloading: "已切換，正在重新載入播放器...",
    refreshed: "來源已重新整理",
    refreshedReloading: "來源已重新整理，正在重新載入播放器...",
    retry: "重新載入播放清單",
    retryHint: "播放清單地址",
    endpointLabel: "/playlist.m3u",
    close: "關閉",
    open: "播放源",
    currentSource: "目前播放來源",
    switchSource: "切換播放來源",
    switchFailed: "切換播放來源失敗",
    settingsTitle: "服務與連接埠",
    portLabel: "網頁存取連接埠",
    portHint: "修改後立即生效，本頁會自動跳轉到新地址；飛牛桌面圖示仍指向安裝時設定的連接埠。",
    portInvalid: "連接埠必須是 1024-65535 之間的整數",
    accessUrlsLabel: "存取地址",
    saveSettings: "儲存服務設定",
    settingsSaved: "服務設定已儲存",
    portChangedReload: "連接埠已改為 {port}，正在跳轉到新地址...",
    nameHint: "顯示在播放介面的播放來源切換列中",
    placeholderNameExample: "",
    rtspCatchupLabel: "RTSP 單播自動回看（playseek）",
    rtspCatchupHint:
      "為未宣告回看地址的 RTSP 頻道自動附加 playseek 回看參數，節目表中已播節目可直接點擊回看；電信單播 RTSP 一般均支援。",
    statusCatchup: "個支援回看",
    versionLabel: "版本",
  },
};

function refreshLabelFor(text: SourceText, minutes: number): string {
  if (!minutes) return text.refreshOff;
  if (minutes < 60) return text.refreshEveryMinutes.replace("{n}", String(minutes));
  return text.refreshEveryHours.replace("{n}", String(Math.round(minutes / 60)));
}

const INPUT_CLASS =
  "h-10 w-full min-w-0 rounded-xl border border-blue-900/10 bg-white/80 px-3 text-slate-800 text-sm shadow-none transition placeholder:text-slate-400 focus:border-blue-400/60 focus:outline-none focus:ring-2 focus:ring-blue-400/20 dark:border-blue-100/10 dark:bg-slate-900/80 dark:text-blue-50 dark:placeholder:text-slate-500";
const LABEL_CLASS = "mb-1.5 block font-semibold text-slate-600 text-xs dark:text-blue-50/70";
const PRIMARY_BUTTON_CLASS =
  "inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl bg-[linear-gradient(135deg,#0e7490,rgb(var(--player-accent-2-rgb)))] px-4 py-2.5 font-semibold text-sm text-white shadow-[0_10px_28px_rgba(var(--player-accent-strong-rgb),0.24)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60";
const SECONDARY_BUTTON_CLASS =
  "inline-flex cursor-pointer items-center justify-center gap-2 rounded-xl border border-blue-900/12 bg-white/60 px-4 py-2.5 font-semibold text-blue-800 text-sm shadow-sm transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-60 dark:border-blue-100/15 dark:bg-slate-950/35 dark:text-blue-100 dark:hover:bg-blue-300/10";
const MINI_BUTTON_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-lg border border-blue-900/10 bg-white/70 px-2 py-1 font-medium text-[11px] text-slate-700 transition hover:bg-blue-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-blue-100/15 dark:bg-slate-950/40 dark:text-slate-200 dark:hover:bg-blue-300/10";
const MINI_DANGER_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-lg border border-rose-400/25 bg-rose-50/60 px-2 py-1 font-medium text-[11px] text-rose-600 transition hover:bg-rose-100/70 disabled:cursor-not-allowed disabled:opacity-50 dark:border-rose-300/20 dark:bg-rose-400/10 dark:text-rose-300 dark:hover:bg-rose-400/15";
const MINI_PRIMARY_CLASS =
  "inline-flex cursor-pointer items-center gap-1 rounded-lg bg-[linear-gradient(135deg,#0e7490,rgb(var(--player-accent-2-rgb)))] px-2 py-1 font-semibold text-[11px] text-white shadow-[0_6px_16px_rgba(var(--player-accent-strong-rgb),0.22)] transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-60";

type Feedback = { kind: "ok" | "err"; text: string };

function FeedbackBox({ feedback }: { feedback: Feedback | null }) {
  if (!feedback) return null;
  return (
    <div
      role="status"
      className={clsx(
        "flex items-start gap-2 rounded-xl border px-3 py-2.5 text-xs leading-5",
        feedback.kind === "ok"
          ? "border-emerald-400/30 bg-emerald-50/70 text-emerald-700 dark:border-emerald-300/20 dark:bg-emerald-400/10 dark:text-emerald-200"
          : "border-rose-400/30 bg-rose-50/70 text-rose-700 dark:border-rose-300/20 dark:bg-rose-400/10 dark:text-rose-200",
      )}
    >
      {feedback.kind === "ok" ? (
        <CircleCheck className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      ) : (
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
      )}
      <span className="min-w-0 break-words">{feedback.text}</span>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 播放界面顶部的播放源切换条                                           */
/* ------------------------------------------------------------------ */

export function SourceSwitcher({ locale }: { locale: Locale }) {
  const tx = TEXT[locale];
  const [state, setState] = useState<SourcesState | null>(null);
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");
  const rootRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    try {
      setState(await getSourcesState());
    } catch {
      // 后端暂不可用时隐藏切换条
    }
  }, []);

  useEffect(() => {
    void load();
    const onChange = () => void load();
    window.addEventListener(SOURCES_CHANGED_EVENT, onChange);
    return () => window.removeEventListener(SOURCES_CHANGED_EVENT, onChange);
  }, [load]);

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  if (!state || state.sources.length < 2) return null;
  const active = state.sources.find((src) => src.active) || state.sources[0];

  const handleSwitch = async (id: string) => {
    if (busyId) return;
    if (id === active?.id) {
      setOpen(false);
      return;
    }
    setBusyId(id);
    setError("");
    const res = await activateSource(id);
    if (res.ok) {
      notifySourcesChanged();
      // 去掉地址栏里的频道 hash，整页按新播放源重新加载
      window.location.href = window.location.pathname;
      return;
    }
    setError(res.error || tx.switchFailed);
    if (res.state) setState(res.state);
    setBusyId("");
  };

  return (
    <div
      ref={rootRef}
      className="relative z-30 shrink-0 border-blue-950/10 border-b bg-white/45 px-2.5 py-1.5 dark:border-blue-100/10 dark:bg-slate-900/40"
    >
      <div className="flex items-center gap-1.5">
        <RadioTower className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-300" aria-hidden="true" />
        <span className="shrink-0 text-[11px] text-muted-foreground">{tx.currentSource}</span>
        <button
          type="button"
          onClick={() => {
            setError("");
            setOpen((v) => !v);
          }}
          aria-haspopup="listbox"
          aria-expanded={open}
          aria-label={tx.switchSource}
          title={tx.switchSource}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 rounded-lg px-1.5 py-0.5 text-left font-semibold text-blue-700 text-xs transition hover:bg-blue-400/10 dark:text-blue-200"
        >
          <span className="truncate">{busyId ? tx.switching : active?.name}</span>
          <ChevronDown
            className={clsx("h-3.5 w-3.5 shrink-0 transition", open && "rotate-180")}
            aria-hidden="true"
          />
        </button>
      </div>
      {open && (
        <div
          role="listbox"
          aria-label={tx.switchSource}
          className="absolute top-full right-2 left-2 z-50 mt-1 max-h-72 overflow-y-auto rounded-2xl border border-blue-900/12 bg-white/98 p-1.5 shadow-[0_18px_45px_rgba(var(--player-accent-deep-rgb),0.22)] dark:border-blue-100/15 dark:bg-[linear-gradient(145deg,rgba(var(--player-panel-dark-rgb),0.98),rgba(var(--player-panel-dark-2-rgb),0.96))]"
        >
          {state.sources.map((src) => {
            const isActive = src.active;
            const isBusy = busyId === src.id;
            const count = src.status?.m3u?.ok ? src.status.m3u.channelCount : null;
            return (
              <button
                key={src.id}
                type="button"
                role="option"
                aria-selected={isActive}
                disabled={busyId !== ""}
                onClick={() => void handleSwitch(src.id)}
                className={clsx(
                  "flex w-full cursor-pointer items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs transition disabled:cursor-not-allowed disabled:opacity-60",
                  isActive
                    ? "bg-blue-500/12 font-semibold text-blue-700 dark:text-blue-200"
                    : "text-slate-700 hover:bg-blue-400/10 dark:text-slate-200",
                )}
              >
                {isBusy ? (
                  <LoaderCircle className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
                ) : isActive ? (
                  <Check className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                ) : (
                  <Circle className="h-3.5 w-3.5 shrink-0 opacity-40" aria-hidden="true" />
                )}
                <span className="min-w-0 flex-1 truncate">{src.name}</span>
                {count !== null && (
                  <span className="shrink-0 text-[10px] text-muted-foreground">
                    {count} {tx.statusChannels}
                  </span>
                )}
              </button>
            );
          })}
          {error && <div className="px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-300">{error}</div>}
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 播放源 / 服务设置面板                                                */
/* ------------------------------------------------------------------ */

interface SourcePanelProps {
  locale: Locale;
  mode: "onboarding" | "dialog";
  onReload: () => void;
}

function SourcePanel({ locale, mode, onReload }: SourcePanelProps) {
  const tx = TEXT[locale];
  const [state, setState] = useState<SourcesState | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(mode === "onboarding");
  const [name, setName] = useState("");
  const [m3uUrl, setM3uUrl] = useState("");
  const [epgUrl, setEpgUrl] = useState("");
  const [busy, setBusy] = useState("");
  const [formFeedback, setFormFeedback] = useState<Feedback | null>(null);
  const [listFeedback, setListFeedback] = useState<Feedback | null>(null);
  const [settingsFeedback, setSettingsFeedback] = useState<Feedback | null>(null);
  const [refreshMinutes, setRefreshMinutes] = useState(120);
  const [webPort, setWebPort] = useState("5140");
  const [rtspCatchup, setRtspCatchup] = useState(true);
  const [appVersion, setAppVersion] = useState("");
  const settingsEditedRef = useRef(false);

  const reload = useCallback(async (syncSettings = true) => {
    try {
      const next = await getSourcesState();
      setState(next);
      if (syncSettings && !settingsEditedRef.current) {
        setRefreshMinutes(Number(next.refreshMinutes) || 0);
        setWebPort(String(next.webPort || ""));
        setRtspCatchup(next.rtspCatchup !== false);
      }
      return next;
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/health", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { version?: string } | null) => {
        if (!cancelled && data?.version) setAppVersion(String(data.version));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setM3uUrl("");
    setEpgUrl("");
  };

  const startAdd = () => {
    resetForm();
    setFormFeedback(null);
    setFormOpen(true);
  };

  const startEdit = (src: SourceEntry) => {
    setEditingId(src.id);
    setName(src.name);
    setM3uUrl(src.m3uUrl);
    setEpgUrl(src.epgUrl);
    setFormFeedback(null);
    setFormOpen(true);
  };

  const closeForm = () => {
    resetForm();
    setFormFeedback(null);
    setFormOpen(false);
  };

  const handleSubmitSource = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (busy) return;
      const n = name.trim();
      const m = m3uUrl.trim();
      const ep = epgUrl.trim();
      if (!n) return setFormFeedback({ kind: "err", text: tx.nameRequired });
      if (!m) return setFormFeedback({ kind: "err", text: tx.m3uRequired });
      if (!/^https?:\/\//i.test(m)) return setFormFeedback({ kind: "err", text: tx.invalidM3u });
      if (ep && !/^https?:\/\//i.test(ep)) return setFormFeedback({ kind: "err", text: tx.invalidEpg });

      setBusy("save");
      setFormFeedback(null);
      const result = editingId
        ? await updateSource(editingId, { name: n, m3uUrl: m, epgUrl: ep })
        : await createSource({ name: n, m3uUrl: m, epgUrl: ep });
      if (!result.ok) {
        setFormFeedback({ kind: "err", text: result.error || "保存失败" });
        if (result.state) setState(result.state);
        setBusy("");
        return;
      }
      notifySourcesChanged();
      if (result.state) setState(result.state);
      const reloadNow =
        mode === "onboarding" || result.active === true || Boolean(editingId && state?.activeSourceId === editingId);
      setBusy("");
      if (reloadNow) {
        setFormFeedback({ kind: "ok", text: tx.savedReloading });
        window.setTimeout(() => onReload(), 350);
        return;
      }
      resetForm();
      setFormOpen(false);
      setFormFeedback(null);
      setListFeedback({ kind: "ok", text: result.note || tx.saved });
      void reload(false);
    },
    [busy, editingId, epgUrl, m3uUrl, mode, name, onReload, reload, state?.activeSourceId, tx],
  );

  const handleActivate = useCallback(
    async (src: SourceEntry) => {
      if (busy) return;
      setBusy(`activate:${src.id}`);
      setListFeedback(null);
      const res = await activateSource(src.id);
      if (res.ok) {
        notifySourcesChanged();
        if (res.state) setState(res.state);
        setListFeedback({ kind: "ok", text: res.note || tx.switchedReloading });
        window.setTimeout(() => onReload(), 350);
        return;
      }
      setListFeedback({ kind: "err", text: res.error || tx.switchFailed });
      if (res.state) setState(res.state);
      setBusy("");
    },
    [busy, onReload, tx.switchFailed, tx.switchedReloading],
  );

  const handleRefresh = useCallback(
    async (src: SourceEntry) => {
      if (busy) return;
      setBusy(`refresh:${src.id}`);
      setListFeedback(null);
      const res = await refreshSource(src.id);
      if (res.state) setState(res.state);
      notifySourcesChanged();
      if (!res.ok) {
        setListFeedback({ kind: "err", text: res.error || "刷新失败" });
        setBusy("");
        return;
      }
      if (src.active) {
        setListFeedback({ kind: "ok", text: res.note || tx.refreshedReloading });
        window.setTimeout(() => onReload(), 350);
        return;
      }
      setListFeedback({ kind: "ok", text: res.note || tx.refreshed });
      setBusy("");
      void reload(false);
    },
    [busy, onReload, reload, tx.refreshed, tx.refreshedReloading],
  );

  const handleDelete = useCallback(
    async (src: SourceEntry) => {
      if (busy) return;
      if (!window.confirm(tx.confirmDelete.replace("{name}", src.name))) return;
      setBusy(`delete:${src.id}`);
      setListFeedback(null);
      const res = await deleteSource(src.id);
      notifySourcesChanged();
      if (!res.ok) {
        setListFeedback({ kind: "err", text: res.error || "删除失败" });
        setBusy("");
        return;
      }
      if (res.state) setState(res.state);
      if (editingId === src.id) {
        resetForm();
        setFormOpen(mode === "onboarding");
      }
      if (src.active) {
        // 删除的是当前生效源：服务端已自动切到下一个源（或清空），刷新页面
        window.setTimeout(() => onReload(), 250);
        return;
      }
      setListFeedback({ kind: "ok", text: tx.deleted });
      setBusy("");
      void reload(false);
    },
    [busy, editingId, mode, onReload, reload, tx.confirmDelete, tx.deleted],
  );

  const handleSubmitSettings = useCallback(
    async (event: React.FormEvent) => {
      event.preventDefault();
      if (busy) return;
      const portNum = Number(webPort);
      if (!Number.isInteger(portNum) || portNum < 1024 || portNum > 65535) {
        setSettingsFeedback({ kind: "err", text: tx.portInvalid });
        return;
      }
      setBusy("settings");
      setSettingsFeedback(null);
      const res = await saveSettings({ refreshMinutes, webPort: portNum, rtspCatchup });
      if (!res.ok) {
        setSettingsFeedback({ kind: "err", text: res.error || "保存失败" });
        setBusy("");
        return;
      }
      if (res.state) setState(res.state);
      settingsEditedRef.current = false;
      setBusy("");
      if (res.portChanged && res.newPort) {
        setSettingsFeedback({ kind: "ok", text: tx.portChangedReload.replace("{port}", String(res.newPort)) });
        const target = `${window.location.protocol}//${window.location.hostname}:${res.newPort}/`;
        window.setTimeout(() => {
          window.location.href = target;
        }, 1200);
        return;
      }
      setSettingsFeedback({ kind: "ok", text: res.note || tx.settingsSaved });
    },
    [busy, refreshMinutes, rtspCatchup, tx.portChangedReload, tx.portInvalid, tx.settingsSaved, webPort],
  );

  const hasSources = Boolean(state?.sources.length);
  const showForm = mode === "onboarding" || formOpen || !hasSources;

  return (
    <div className="space-y-5">
      {/* 已有播放源列表 */}
      {state && hasSources && (
        <div className="space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="font-semibold text-blue-700 text-xs dark:text-blue-200">
              {tx.sourceListTitle} ({state.sources.length})
            </div>
            {!showForm && (
              <button type="button" onClick={startAdd} disabled={busy !== ""} className={MINI_PRIMARY_CLASS}>
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                {tx.addSource}
              </button>
            )}
          </div>

          {state.sources.map((src) => {
            const m3u = src.status?.m3u;
            const epg = src.status?.epg;
            const activateBusy = busy === `activate:${src.id}`;
            const refreshBusy = busy === `refresh:${src.id}`;
            const deleteBusy = busy === `delete:${src.id}`;
            const epgLine =
              epg?.ok && epg.source !== "none"
                ? `${tx.epgStatus} · ${epg.programCount} ${tx.statusPrograms}${epg.updatedAt ? ` · ${tx.updated} ${formatTimestamp(epg.updatedAt)}` : ""}`
                : epg?.ok
                  ? `${tx.epgStatus} · ${tx.epgFromNone}`
                  : `${tx.epgStatus} · ${epg?.error || tx.epgPending}`;
            const epgGood = Boolean(epg?.ok && epg.source !== "none");
            return (
              <div
                key={src.id}
                className={clsx(
                  "rounded-2xl border p-3 transition",
                  src.active
                    ? "border-blue-400/40 bg-blue-50/60 ring-1 ring-blue-400/20 dark:border-blue-300/25 dark:bg-blue-400/8 dark:ring-blue-300/15"
                    : "border-blue-900/10 bg-white/55 dark:border-blue-100/10 dark:bg-slate-950/30",
                )}
              >
                <div className="flex items-start gap-2">
                  <div
                    className={clsx(
                      "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
                      src.active
                        ? "border-blue-500 bg-blue-500 text-white"
                        : "border-blue-900/20 text-transparent dark:border-blue-100/25",
                    )}
                    aria-hidden="true"
                  >
                    <Check className="h-3 w-3" />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="break-all font-semibold text-foreground text-sm">{src.name}</span>
                      {src.active && (
                        <span className="shrink-0 rounded-full bg-[linear-gradient(135deg,#0e7490,rgb(var(--player-accent-2-rgb)))] px-1.5 py-0.5 font-semibold text-[10px] text-white">
                          {tx.activeBadge}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 break-all font-mono text-[11px] text-muted-foreground" title={src.m3uUrl}>
                      {src.m3uUrl}
                    </div>
                    <div className="mt-1.5 space-y-0.5 text-[11px] leading-4">
                      {m3u?.ok ? (
                        <div className="text-muted-foreground">
                          {m3u.channelCount} {tx.statusChannels} · {m3u.groupCount} {tx.statusGroups}
                          {Number(m3u.catchupCount) > 0 ? ` · ${m3u.catchupCount} ${tx.statusCatchup}` : ""}
                          {m3u.updatedAt ? ` · ${tx.updated} ${formatTimestamp(m3u.updatedAt)}` : ""}
                        </div>
                      ) : (
                        <div className="break-words text-amber-700 dark:text-amber-300">{m3u?.error || tx.epgPending}</div>
                      )}
                      <div
                        className={clsx(
                          "break-words",
                          epgGood ? "text-muted-foreground" : epg?.ok ? "text-muted-foreground" : "text-amber-700 dark:text-amber-300",
                        )}
                      >
                        {epgLine}
                      </div>
                    </div>
                  </div>
                </div>
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  {!src.active && (
                    <button
                      type="button"
                      onClick={() => void handleActivate(src)}
                      disabled={busy !== ""}
                      className={MINI_PRIMARY_CLASS}
                    >
                      {activateBusy ? (
                        <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                      ) : (
                        <RadioTower className="h-3.5 w-3.5" aria-hidden="true" />
                      )}
                      {activateBusy ? tx.switching : tx.useThis}
                    </button>
                  )}
                  <button type="button" onClick={() => startEdit(src)} disabled={busy !== ""} className={MINI_BUTTON_CLASS}>
                    <Pencil className="h-3.5 w-3.5" aria-hidden="true" />
                    {tx.edit}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleRefresh(src)}
                    disabled={busy !== ""}
                    className={MINI_BUTTON_CLASS}
                  >
                    <RefreshCw className={clsx("h-3.5 w-3.5", refreshBusy && "animate-spin")} aria-hidden="true" />
                    {refreshBusy ? tx.refreshing : tx.refreshNow}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(src)}
                    disabled={busy !== ""}
                    className={MINI_DANGER_CLASS}
                  >
                    {deleteBusy ? (
                      <LoaderCircle className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                    ) : (
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                    )}
                    {tx.delete}
                  </button>
                </div>
              </div>
            );
          })}
          <FeedbackBox feedback={listFeedback} />
        </div>
      )}

      {/* 添加 / 编辑表单 */}
      {showForm && (
        <form
          className={clsx(
            "space-y-4",
            mode === "dialog" && hasSources && "rounded-2xl border border-blue-900/10 bg-blue-50/35 p-3.5 dark:border-blue-100/10 dark:bg-blue-300/5",
          )}
          onSubmit={handleSubmitSource}
        >
          {mode === "dialog" && hasSources && (
            <div className="font-semibold text-blue-700 text-xs dark:text-blue-200">
              {editingId ? tx.editTitle : tx.addTitle}
            </div>
          )}
          <div>
            <label htmlFor="source-name" className={LABEL_CLASS}>
              {tx.nameLabel}
            </label>
            <input
              id="source-name"
              type="text"
              autoComplete="off"
              spellCheck={false}
              maxLength={40}
              value={name}
              placeholder={tx.namePlaceholder}
              onChange={(event) => setName(event.target.value)}
              className={INPUT_CLASS}
            />
            <p className="mt-1.5 text-muted-foreground text-xs leading-5">{tx.nameHint}</p>
          </div>
          <div>
            <label htmlFor="source-m3u-url" className={LABEL_CLASS}>
              {tx.m3uLabel}
            </label>
            <input
              id="source-m3u-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={m3uUrl}
              placeholder={tx.m3uPlaceholder}
              onChange={(event) => setM3uUrl(event.target.value)}
              className={INPUT_CLASS}
            />
          </div>
          <div>
            <label htmlFor="source-epg-url" className={LABEL_CLASS}>
              {tx.epgLabel}
            </label>
            <input
              id="source-epg-url"
              type="url"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              value={epgUrl}
              placeholder={tx.epgPlaceholder}
              onChange={(event) => setEpgUrl(event.target.value)}
              className={INPUT_CLASS}
            />
            <p className="mt-1.5 text-muted-foreground text-xs leading-5">{tx.epgHint}</p>
          </div>

          <FeedbackBox feedback={formFeedback} />

          <div className="flex flex-wrap items-center gap-2.5">
            <button type="submit" disabled={busy !== ""} className={PRIMARY_BUTTON_CLASS}>
              {busy === "save" ? (
                <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="h-4 w-4" aria-hidden="true" />
              )}
              {busy === "save" ? tx.saving : editingId ? tx.saveEdit : tx.saveNew}
            </button>
            {mode === "dialog" && hasSources && (
              <button type="button" onClick={closeForm} disabled={busy !== ""} className={SECONDARY_BUTTON_CLASS}>
                <X className="h-4 w-4" aria-hidden="true" />
                {tx.cancel}
              </button>
            )}
          </div>
        </form>
      )}

      {/* 服务设置（端口 / 自动刷新 / 访问地址） */}
      {mode === "dialog" && state && (
        <form
          className="space-y-3 rounded-2xl border border-blue-900/10 bg-blue-50/35 p-3.5 dark:border-blue-100/10 dark:bg-blue-300/5"
          onSubmit={handleSubmitSettings}
        >
          <div className="flex items-center gap-1.5 font-semibold text-blue-700 text-xs dark:text-blue-200">
            <Server className="h-3.5 w-3.5" aria-hidden="true" />
            {tx.settingsTitle}
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="settings-refresh" className={LABEL_CLASS}>
                <span className="inline-flex items-center gap-1.5">
                  <CalendarClock className="h-3.5 w-3.5" aria-hidden="true" />
                  {tx.refreshLabel}
                </span>
              </label>
              <select
                id="settings-refresh"
                value={refreshMinutes}
                onChange={(event) => {
                  settingsEditedRef.current = true;
                  setRefreshMinutes(Number(event.target.value));
                }}
                className={clsx(INPUT_CLASS, "cursor-pointer")}
              >
                {REFRESH_OPTIONS.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {refreshLabelFor(tx, minutes)}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="settings-port" className={LABEL_CLASS}>
                {tx.portLabel}
              </label>
              <input
                id="settings-port"
                type="number"
                inputMode="numeric"
                min={1024}
                max={65535}
                value={webPort}
                onChange={(event) => {
                  settingsEditedRef.current = true;
                  setWebPort(event.target.value);
                }}
                className={INPUT_CLASS}
              />
            </div>
          </div>
          <p className="text-muted-foreground text-xs leading-5">{tx.portHint}</p>
          <label htmlFor="settings-rtsp-catchup" className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-blue-900/10 bg-white/55 px-3 py-2.5 dark:border-blue-100/10 dark:bg-slate-950/30">
            <input
              id="settings-rtsp-catchup"
              type="checkbox"
              checked={rtspCatchup}
              onChange={(event) => {
                settingsEditedRef.current = true;
                setRtspCatchup(event.target.checked);
              }}
              className="mt-0.5 size-4 shrink-0 cursor-pointer accent-blue-600"
            />
            <span className="min-w-0">
              <span className="block font-medium text-foreground text-xs">{tx.rtspCatchupLabel}</span>
              <span className="mt-0.5 block text-muted-foreground text-[11px] leading-4">{tx.rtspCatchupHint}</span>
            </span>
          </label>
          {state.accessUrls?.length > 0 && (
            <div>
              <div className={LABEL_CLASS}>{tx.accessUrlsLabel}</div>
              <div className="flex flex-wrap gap-1.5">
                {state.accessUrls.map((u) => (
                  <a
                    key={u}
                    href={u}
                    target="_blank"
                    rel="noreferrer"
                    className="rounded-lg border border-blue-900/10 bg-white/70 px-2 py-1 font-mono text-[11px] text-blue-700 transition hover:bg-blue-50 dark:border-blue-100/15 dark:bg-slate-950/40 dark:text-blue-200"
                  >
                    {u}
                  </a>
                ))}
              </div>
            </div>
          )}
          <FeedbackBox feedback={settingsFeedback} />
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="submit" disabled={busy !== ""} className={SECONDARY_BUTTON_CLASS}>
              {busy === "settings" ? (
                <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Save className="h-4 w-4" aria-hidden="true" />
              )}
              {busy === "settings" ? tx.saving : tx.saveSettings}
            </button>
            {appVersion && (
              <span className="text-muted-foreground text-[11px]" data-app-version={appVersion}>
                {tx.versionLabel} <span className="font-mono font-medium text-foreground/80">v{appVersion}</span>
              </span>
            )}
          </div>
        </form>
      )}

      <p className="flex items-start gap-1.5 text-muted-foreground text-xs leading-5">
        <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
        <span>{tx.tipSchemes}</span>
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* 弹窗、按钮与首次引导页                                                */
/* ------------------------------------------------------------------ */

interface SourceManagerDialogProps {
  open: boolean;
  locale: Locale;
  onClose: () => void;
  onSaved: () => void;
}

export function SourceManagerDialog({ open, locale, onClose, onSaved }: SourceManagerDialogProps) {
  const tx = TEXT[locale];

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-950/55 p-3 backdrop-blur-sm sm:p-6"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={tx.dialogTitle}
        className="max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-3xl border border-blue-900/10 bg-white/95 p-5 shadow-[0_28px_80px_rgba(2,6,23,0.4)] sm:p-7 dark:border-blue-100/12 dark:bg-[linear-gradient(145deg,rgba(var(--player-panel-dark-rgb),0.98),rgba(var(--player-panel-dark-2-rgb),0.96))]"
      >
        <div className="mb-4 flex items-start justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl border border-blue-300/25 bg-[linear-gradient(145deg,rgba(14,116,144,0.16),rgba(67,56,202,0.14))] text-blue-600 dark:text-blue-300">
              <RadioTower className="h-5 w-5" aria-hidden="true" />
            </div>
            <div className="min-w-0">
              <div className="font-semibold text-base text-foreground leading-tight">{tx.dialogTitle}</div>
              <div className="mt-0.5 text-muted-foreground text-xs">{tx.dialogSubtitle}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={tx.close}
            title={tx.close}
            className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-xl text-slate-500 transition hover:bg-blue-400/10 hover:text-blue-700 dark:text-slate-400 dark:hover:text-blue-200"
          >
            <X className="h-4.5 w-4.5" aria-hidden="true" />
          </button>
        </div>
        <SourcePanel locale={locale} mode="dialog" onReload={onSaved} />
      </div>
    </div>
  );
}

interface SourceManagerButtonProps {
  locale: Locale;
  onClick: () => void;
}

export function SourceManagerButton({ locale, onClick }: SourceManagerButtonProps) {
  const tx = TEXT[locale];
  return (
    <button
      type="button"
      onClick={onClick}
      title={tx.open}
      aria-label={tx.open}
      className="player-performance-effect player-performance-motion flex size-8 cursor-pointer items-center justify-center rounded-xl border border-transparent p-0 text-slate-500 transition-[color,background-color,border-color,box-shadow,transform] motion-reduce:transition-none hover:border-blue-400/20 hover:bg-blue-400/10 hover:text-blue-700 hover:shadow-[0_0_18px_rgba(var(--player-accent-rgb),0.1)] motion-safe:active:scale-95 dark:text-slate-400 dark:hover:text-blue-200 md:size-9"
    >
      <RadioTower className="h-5 w-5" />
    </button>
  );
}

interface SourceOnboardingProps {
  locale: Locale;
  errorMessage: string | null;
  onRetry: () => void;
  onSaved: () => void;
}

export function SourceOnboarding({ locale, errorMessage, onRetry, onSaved }: SourceOnboardingProps) {
  const tx = TEXT[locale];
  return (
    <div className="player-performance-page-background player-performance-scope player-viewport-height overflow-y-auto bg-[radial-gradient(circle_at_18%_14%,rgba(var(--player-accent-rgb),0.16),transparent_28%),radial-gradient(circle_at_84%_82%,rgba(var(--player-accent-2-rgb),0.16),transparent_32%),linear-gradient(145deg,var(--player-bg-from),var(--player-bg-to))] dark:bg-[radial-gradient(circle_at_18%_14%,rgba(var(--player-accent-rgb),0.1),transparent_30%),radial-gradient(circle_at_84%_82%,rgba(var(--player-accent-2-rgb),0.13),transparent_34%),linear-gradient(145deg,var(--player-bg-dark-from),var(--player-bg-dark-to))]">
      <div className="mx-auto flex min-h-full w-[calc(100%-1.5rem)] max-w-3xl items-center py-6 sm:w-[calc(100%-3rem)] sm:py-10">
        <div className="w-full overflow-hidden rounded-3xl border border-blue-900/10 bg-white/86 p-5 shadow-[0_28px_80px_rgba(var(--player-accent-deep-rgb),0.16),inset_0_1px_0_rgba(255,255,255,0.85)] backdrop-blur sm:p-8 dark:border-blue-100/12 dark:bg-[linear-gradient(145deg,rgba(var(--player-panel-dark-rgb),0.92),rgba(var(--player-panel-dark-2-rgb),0.86))] dark:shadow-[0_30px_90px_rgba(1,7,24,0.62),inset_0_1px_0_rgba(255,255,255,0.08)]">
          <div className="mb-5 flex items-center gap-3">
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl border border-blue-300/25 bg-[linear-gradient(145deg,rgba(14,116,144,0.18),rgba(67,56,202,0.16))] text-blue-600 shadow-[0_12px_28px_rgba(var(--player-accent-strong-rgb),0.14)] dark:text-blue-300">
              <ListPlus className="h-6 w-6" aria-hidden="true" />
            </div>
            <div>
              <div className="font-semibold text-blue-700 text-xs dark:text-blue-200">{tx.onboardingEyebrow}</div>
              <h1 className="mt-0.5 font-semibold text-foreground text-xl leading-tight tracking-tight sm:text-2xl">
                {tx.onboardingTitle}
              </h1>
            </div>
          </div>
          <p className="mb-5 max-w-2xl text-pretty break-words text-muted-foreground text-sm leading-6">
            {tx.onboardingDesc}
          </p>

          {errorMessage && (
            <div className="mb-5 flex items-start gap-2 rounded-2xl border border-amber-400/30 bg-amber-50/70 px-3.5 py-2.5 text-amber-800 text-xs leading-5 dark:border-amber-300/20 dark:bg-amber-400/10 dark:text-amber-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 break-words">
                {tx.playlistError}：{errorMessage}
              </span>
            </div>
          )}

          <SourcePanel locale={locale} mode="onboarding" onReload={onSaved} />

          <div className="mt-5 flex flex-wrap items-center gap-2.5 border-blue-900/10 border-t pt-4 dark:border-blue-100/10">
            <button type="button" onClick={onRetry} className={SECONDARY_BUTTON_CLASS}>
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {tx.retry}
            </button>
            <span className="break-all font-mono text-muted-foreground text-xs">
              {tx.retryHint}: {tx.endpointLabel}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
