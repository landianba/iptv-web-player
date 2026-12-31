export interface SourceEntryConfig {
  id: string;
  name: string;
  m3uUrl: string;
  epgUrl: string;
}

export interface M3uStatus {
  ok: boolean;
  error: string | null;
  updatedAt: number;
  channelCount: number;
  sourceCount: number;
  groupCount: number;
  catchupCount?: number;
  bytes: number;
  schemes?: Record<string, number> | null;
}

export interface EpgStatus {
  ok: boolean;
  error: string | null;
  updatedAt: number;
  bytes: number;
  gzipped: boolean;
  programCount: number;
  source: "override" | "m3u" | "none" | string;
  url: string;
}

export interface SourceStatus {
  m3u: M3uStatus;
  epg: EpgStatus;
  lastRefreshAt?: number;
  lastRefreshReason?: string;
}

export interface SourceEntry extends SourceEntryConfig {
  active: boolean;
  status: SourceStatus;
}

export interface SourcesState {
  ok: boolean;
  sources: SourceEntry[];
  activeSourceId: string;
  refreshMinutes: number;
  webPort: number;
  rtspCatchup?: boolean;
  accessUrls: string[];
  busy?: boolean;
  engine?: { running: boolean; port: number };
}

export interface SourceInput {
  name: string;
  m3uUrl: string;
  epgUrl: string;
}

export interface SourceActionResult {
  ok: boolean;
  note?: string;
  error?: string;
  state?: SourcesState;
  active?: boolean;
  sourceId?: string;
  portChanged?: boolean;
  newPort?: number;
  url?: string;
}

export const SOURCES_CHANGED_EVENT = "iptvwp:sources-changed";

export function notifySourcesChanged(): void {
  try {
    window.dispatchEvent(new Event(SOURCES_CHANGED_EVENT));
  } catch {}
}

async function parseJsonSafe(response: Response): Promise<Record<string, unknown>> {
  try {
    return (await response.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

async function requestAction(input: string, init?: RequestInit): Promise<SourceActionResult> {
  let response: Response;
  try {
    response = await fetch(input, { cache: "no-store", ...init });
  } catch {
    return { ok: false, error: "无法连接到播放器服务，请检查插件是否在运行" };
  }
  const data = await parseJsonSafe(response);
  if (!response.ok || data.ok === false) {
    return {
      ok: false,
      error: typeof data.error === "string" && data.error ? data.error : `HTTP ${response.status}`,
      state: Array.isArray(data.sources) ? (data as unknown as SourcesState) : undefined,
    };
  }
  return {
    ok: true,
    note: typeof data.note === "string" ? data.note : "",
    active: data.active === true,
    sourceId: typeof data.sourceId === "string" ? data.sourceId : undefined,
    state: Array.isArray(data.sources) ? (data as unknown as SourcesState) : undefined,
    portChanged: data.portChanged === true,
    newPort: typeof data.newPort === "number" ? data.newPort : undefined,
    url: typeof data.url === "string" ? data.url : undefined,
  };
}

export async function getSourcesState(): Promise<SourcesState> {
  const response = await fetch("/api/sources", { cache: "no-store" });
  const data = await parseJsonSafe(response);
  if (!response.ok || data.ok === false) {
    throw new Error(typeof data.error === "string" ? data.error : `HTTP ${response.status}`);
  }
  return data as unknown as SourcesState;
}

export function createSource(input: SourceInput): Promise<SourceActionResult> {
  return requestAction("/api/sources", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updateSource(id: string, input: SourceInput): Promise<SourceActionResult> {
  return requestAction(`/api/sources/${encodeURIComponent(id)}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function deleteSource(id: string): Promise<SourceActionResult> {
  return requestAction(`/api/sources/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function activateSource(id: string): Promise<SourceActionResult> {
  return requestAction(`/api/sources/${encodeURIComponent(id)}/activate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
}

export function refreshSource(id: string): Promise<SourceActionResult> {
  return requestAction(`/api/sources/${encodeURIComponent(id)}/refresh`, { method: "POST" });
}

export function saveSettings(input: {
  refreshMinutes?: number;
  webPort?: number;
  rtspCatchup?: boolean;
}): Promise<SourceActionResult> {
  return requestAction("/api/settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
}

export const REFRESH_OPTIONS = [0, 15, 30, 60, 120, 360, 720, 1440] as const;

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function formatTimestamp(ts: number): string {
  if (!ts) return "-";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
