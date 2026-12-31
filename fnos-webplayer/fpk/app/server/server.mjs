#!/usr/bin/env node
/**
 * IPTV 网页播放器 — fnOS 后端
 *
 * 职责：
 *  1. 管理多路播放源（每路可独立命名、各自带 M3U / EPG / 缓存），负责下载、校验、缓存
 *  2. 生成 rtp2httpd 配置并托管其进程（数据面：组播/RTSP/HTTP 转 HTTP、EPG 缓存、回看）
 *  3. 提供静态网页播放器与 /api/* 管理接口，其余请求反向代理到 rtp2httpd
 *  4. 支持网页内修改访问端口并即时生效（重启后沿用）
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const APP_VERSION = "1.3.0";
const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = process.env.IPTVWP_APP || path.resolve(SERVER_DIR, "..");
const WWW_DIR = process.env.IPTVWP_WWW || path.join(APP_ROOT, "www");
const ENGINE_BIN = process.env.IPTVWP_BIN || path.join(APP_ROOT, "bin", "rtp2httpd");
const VAR_DIR = process.env.IPTVWP_VAR || path.join(APP_ROOT, "var");
let WEB_PORT = Number.parseInt(process.env.IPTVWP_PORT || process.env.port || "5140", 10) || 5140;
const ENGINE_PORT = Number.parseInt(process.env.IPTVWP_ENGINE_PORT || "15140", 10) || 15140;
const ENGINE_HOST = "127.0.0.1";

const SOURCES_DIR = path.join(VAR_DIR, "sources");
const CONFIG_PATH = path.join(VAR_DIR, "config.json");
const STATUS_PATH = path.join(VAR_DIR, "status.json");
const CONF_PATH = path.join(VAR_DIR, "rtp2httpd.conf");
const ACTIVE_M3U = path.join(SOURCES_DIR, "merged.m3u");
const ENGINE_PID_PATH = path.join(VAR_DIR, "engine.pid");
const ENGINE_LOG = path.join(VAR_DIR, "engine.log");
const WEB_PORT_FILE = path.join(VAR_DIR, "web.port");

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 IPTVWebPlayer/1.1";
const DEFAULT_CONFIG = { sources: [], activeSourceId: "", refreshMinutes: 120, webPort: 0, rtspCatchup: true };
const ALLOWED_REFRESH = [0, 15, 30, 60, 120, 360, 720, 1440];
const MAX_SOURCES = 20;
const SOURCE_ID_RE = /^[a-z0-9_-]{4,40}$/i;

/** 复用的长连接，避免 https 流每个分片都重新握手造成卡顿 */
const hpHttpAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 32, maxFreeSockets: 16 });
const hpHttpsAgent = new https.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 32, maxFreeSockets: 16 });
const engineAgent = new http.Agent({ keepAlive: true, keepAliveMsecs: 10000, maxSockets: 128, maxFreeSockets: 32 });

/* ------------------------------------------------------------------ */
/* 通用工具                                                            */
/* ------------------------------------------------------------------ */

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function isHttpUrl(value) {
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

async function readJson(file, fallback) {
  try {
    const raw = await fsp.readFile(file, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeFileAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, data);
  await fsp.rename(tmp, file);
}

async function writeJsonAtomic(file, obj) {
  await writeFileAtomic(file, `${JSON.stringify(obj, null, 2)}\n`);
}

function genSourceId() {
  return `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function sourceNameFromUrl(url) {
  try {
    return new URL(url).hostname.slice(0, 40) || "播放源";
  } catch {
    return "播放源";
  }
}

function cleanName(name, fallbackUrl) {
  const s = typeof name === "string" ? name.trim().replace(/\s+/g, " ").slice(0, 40) : "";
  return s || sourceNameFromUrl(fallbackUrl);
}

function normalizeSource(input, usedIds) {
  let id = typeof input?.id === "string" && SOURCE_ID_RE.test(input.id) ? input.id : genSourceId();
  while (usedIds && usedIds.has(id)) id = genSourceId();
  if (usedIds) usedIds.add(id);
  return {
    id,
    name: cleanName(input?.name, input?.m3uUrl),
    m3uUrl: typeof input?.m3uUrl === "string" ? input.m3uUrl.trim() : "",
    epgUrl: typeof input?.epgUrl === "string" ? input.epgUrl.trim() : "",
  };
}

function normalizeConfig(input) {
  const cfg = { ...DEFAULT_CONFIG, sources: [] };
  const usedIds = new Set();
  if (Array.isArray(input?.sources)) {
    for (const raw of input.sources) {
      if (!raw || typeof raw.m3uUrl !== "string" || !raw.m3uUrl.trim()) continue;
      cfg.sources.push(normalizeSource(raw, usedIds));
      if (cfg.sources.length >= MAX_SOURCES) break;
    }
    if (typeof input.activeSourceId === "string" && cfg.sources.some((s) => s.id === input.activeSourceId)) {
      cfg.activeSourceId = input.activeSourceId;
    }
  } else if (typeof input?.m3uUrl === "string" && input.m3uUrl.trim()) {
    // 兼容 v1 单源配置
    const src = normalizeSource({ name: input.name || "默认播放源", m3uUrl: input.m3uUrl, epgUrl: input.epgUrl || "" }, usedIds);
    cfg.sources.push(src);
    cfg.activeSourceId = src.id;
  }
  if (!cfg.activeSourceId && cfg.sources.length) cfg.activeSourceId = cfg.sources[0].id;
  if (!cfg.sources.some((s) => s.id === cfg.activeSourceId)) cfg.activeSourceId = "";
  if (Number.isFinite(Number(input?.refreshMinutes))) {
    const n = Number(input.refreshMinutes);
    cfg.refreshMinutes = ALLOWED_REFRESH.includes(n) ? n : 120;
  }
  const wp = Number(input?.webPort);
  cfg.webPort = Number.isInteger(wp) && wp >= 1024 && wp <= 65535 ? wp : 0;
  // RTSP 单播自动回看（playseek）：默认开启，已有源无 catchup 属性时自动注入
  cfg.rtspCatchup = input?.rtspCatchup !== false;
  return cfg;
}

function sourceDir(id) {
  if (!SOURCE_ID_RE.test(id)) throw new Error("无效的播放源 ID");
  return path.join(SOURCES_DIR, id);
}

function sourceMergedPath(id) {
  return path.join(sourceDir(id), "merged.m3u");
}

function decodeM3uBuffer(buf) {
  let start = 0;
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) start = 3;
  const view = buf.subarray(start);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    try {
      return new TextDecoder("gb18030").decode(view);
    } catch {
      return view.toString("utf8");
    }
  }
}

function countOccurrences(buf, needle) {
  let count = 0;
  let idx = 0;
  const n = Buffer.from(needle);
  while ((idx = buf.indexOf(n, idx)) !== -1) {
    count += 1;
    idx += n.length;
  }
  return count;
}

/** 带超时与大小限制的下载，返回原始字节（不自动解压）。 */
function downloadBuffer(url, { timeoutMs = 30000, maxBytes = 32 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };

    const timer = setTimeout(() => {
      try {
        req.destroy();
      } catch {}
      fail(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    let req;
    const go = (target, redirects = 0) => {
      let parsed;
      try {
        parsed = new URL(target);
      } catch {
        fail(new Error("地址格式无效"));
        return;
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        fail(new Error(`不支持的协议：${parsed.protocol}`));
        return;
      }
      const mod = parsed.protocol === "https:" ? https : http;
      req = mod.request(
        parsed,
        {
          method: "GET",
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "*/*",
            "Accept-Encoding": "identity",
            Connection: "close",
          },
        },
        (res) => {
          const status = res.statusCode || 0;
          if (status >= 300 && status < 400 && res.headers.location) {
            res.resume();
            if (redirects >= 5) {
              fail(new Error("重定向次数过多"));
              return;
            }
            let next;
            try {
              next = new URL(res.headers.location, parsed).href;
            } catch {
              fail(new Error("重定向地址无效"));
              return;
            }
            go(next, redirects + 1);
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            fail(new Error(`HTTP ${status} ${res.statusMessage || ""}`.trim()));
            return;
          }
          const chunks = [];
          let total = 0;
          res.on("data", (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
              res.destroy();
              fail(new Error(`内容超过大小限制（${Math.round(maxBytes / 1024 / 1024)} MB）`));
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            done({
              buffer: Buffer.concat(chunks),
              finalUrl: parsed.href,
              status,
              contentType: String(res.headers["content-type"] || ""),
            });
          });
          res.on("error", (err) => fail(new Error(`读取响应失败：${err.message}`)));
        },
      );
      req.on("error", (err) => fail(new Error(`连接失败：${err.message}`)));
      req.end();
    };
    go(url);
  });
}

/* ------------------------------------------------------------------ */
/* M3U / EPG 处理                                                      */
/* ------------------------------------------------------------------ */

function extractHeaderTvgUrl(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const header = lines.find((l) => l.trim().toUpperCase().startsWith("#EXTM3U"));
  if (!header) return "";
  const m = header.match(/\s(?:x-tvg-url|url-tvg)\s*=\s*(?:"([^"]*)"|'([^']*)')/i);
  if (!m) return "";
  const raw = (m[1] ?? m[2] ?? "").trim();
  if (!raw) return "";
  // 部分列表会以逗号/竖线罗列多个 EPG 地址，取第一个可用地址
  const first = raw.split(/[|,]/).map((s) => s.trim()).find(Boolean) || "";
  if (!first) return "";
  try {
    return new URL(first, baseUrl || undefined).href;
  } catch {
    return first;
  }
}

function analyzeM3u(text, baseUrl) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let channelCount = 0;
  let sourceCount = 0;
  const groups = new Set();
  const schemes = { http: 0, https: 0, rtp: 0, rtsp: 0, udp: 0, other: 0 };
  let catchupCount = 0;
  let inEntry = false;
  let entryHasCatchup = false;
  let sample = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF")) {
      if (inEntry && entryHasCatchup) catchupCount += 1;
      channelCount += 1;
      inEntry = true;
      entryHasCatchup = /catchup\s*=|catchup-source\s*=/i.test(line);
      if (!sample) {
        const comma = line.lastIndexOf(",");
        const name = comma >= 0 ? line.slice(comma + 1).trim() : "";
        if (name && name.length <= 60) sample = name;
      }
      for (const gm of line.matchAll(/group-title\s*=\s*"([^"]*)"/gi)) {
        for (const g of gm[1].split(";")) {
          const name = g.trim();
          if (name) groups.add(name);
        }
      }
    } else if (!line.startsWith("#")) {
      sourceCount += 1;
      const lower = line.toLowerCase();
      if (lower.startsWith("http://")) schemes.http += 1;
      else if (lower.startsWith("https://")) schemes.https += 1;
      else if (lower.startsWith("rtp://")) schemes.rtp += 1;
      else if (lower.startsWith("rtsp://")) schemes.rtsp += 1;
      else if (lower.startsWith("udp://") || lower.startsWith("rtp://@")) schemes.udp += 1;
      else schemes.other += 1;
    }
  }
  if (inEntry && entryHasCatchup) catchupCount += 1;

  return {
    channelCount,
    sourceCount,
    groupCount: groups.size,
    catchupCount,
    schemes,
    tvgUrl: extractHeaderTvgUrl(text, baseUrl),
    sample,
  };
}

/**
 * HTTPS 流地址代理前缀。
 * rtp2httpd 只会接管 http://、rtp://、udp://、rtsp:// 源，https:// 源会被原样输出；
 * 而播放器会把播放列表里的绝对 URL 转成站内相对路径，导致 https 源 404。
 * 因此生成 merged.m3u 时把 https 源重写为 /_hp/<base64url>，由本服务代理转拉，
 * 同时解决浏览器跨域（CORS）与 HLS 分片地址改写问题。
 */
const HP_PREFIX = "/_hp/";

function encodeHpUrl(url) {
  return HP_PREFIX + Buffer.from(url, "utf8").toString("base64url");
}

function decodeHpToken(token) {
  try {
    return Buffer.from(token, "base64url").toString("utf8");
  } catch {
    return "";
  }
}

function splitUrlLabel(line) {
  const idx = line.lastIndexOf("$");
  if (idx > 0 && !line.slice(idx).includes("/")) {
    return { url: line.slice(0, idx), label: line.slice(idx) };
  }
  return { url: line, label: "" };
}

function rewriteCatchupSourceAttr(line) {
  return line.replace(/(catchup-source\s*=\s*)(["'])(https?:\/\/[^"']+)\2/gi, (match, pre, quote, url) => {
    if (!/^https:\/\//i.test(url)) return match;
    return `${pre}${quote}${encodeHpUrl(url)}${quote}`;
  });
}

function rewriteStreamLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return line;
  const { url, label } = splitUrlLabel(trimmed);
  if (/^https:\/\//i.test(url)) {
    return encodeHpUrl(url) + label;
  }
  return line;
}

/**
 * 重写 M3U：移除原有的 x-tvg-url / url-tvg，写入本地 EPG 的 file:// 地址；
 * 同时把 https:// 流与 https:// 回看模板改写为同源 /_hp/ 代理地址。
 * rtp2httpd 解析本地 M3U 时允许 file:// 的 EPG 地址，且不受 http_fetch 20MB 限制。
 */
function rewriteMergedM3u(text, epgAbsPath, options = {}) {
  const rtspCatchup = options.rtspCatchup !== false;
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  let idx = rawLines.findIndex((l) => l.trim() !== "");
  if (idx < 0) return { text: "", injectedCatchup: 0 };
  if (!rawLines[idx].trim().toUpperCase().startsWith("#EXTM3U")) {
    rawLines.unshift("#EXTM3U");
    idx = 0;
  }
  let header = rawLines[idx].trim();
  header = header.replace(/\s+(?:x-tvg-url|url-tvg)\s*=\s*(?:"[^"]*"|'[^']*')/gi, "");
  header = rewriteCatchupSourceAttr(header);
  const headerHasCatchup = /catchup\s*=|catchup-source\s*=/i.test(header);
  if (epgAbsPath) {
    const abs = epgAbsPath.replace(/\\/g, "/");
    header += ` x-tvg-url="file://${abs}"`;
  }
  const out = rawLines.map((line, i) => {
    if (i === idx) return header;
    if (line.trim().startsWith("#")) return rewriteCatchupSourceAttr(line);
    return rewriteStreamLine(line);
  });

  // 为未声明回看的 RTSP 单播频道自动注入 playseek 回看模板（浙江电信等单播 RTSP 支持）：
  // catchup="append" 让 rtp2httpd 把后缀拼在原始流地址后，占位符由前端按节目起止时间填充。
  let injectedCatchup = 0;
  if (rtspCatchup && !headerHasCatchup) {
    let extinfIdx = -1;
    let extinfHasCatchup = false;
    for (let i = 0; i < out.length; i++) {
      const trimmed = out[i].trim();
      if (!trimmed) continue;
      if (trimmed.startsWith("#EXTINF")) {
        extinfIdx = i;
        extinfHasCatchup = /catchup\s*=|catchup-source\s*=/i.test(trimmed);
        continue;
      }
      if (trimmed.startsWith("#")) continue;
      if (extinfIdx >= 0) {
        const { url } = splitUrlLabel(trimmed);
        if (!extinfHasCatchup && /^rtsp:\/\//i.test(url)) {
          // 属性必须插在最后一个逗号（频道名）之前，否则会被当成频道名的一部分
          const extinfLine = out[extinfIdx].trimEnd();
          const commaIdx = extinfLine.lastIndexOf(",");
          const attrs = ' catchup="append" catchup-source="&playseek=${(b)yyyyMMddHHmmss}-${(e)yyyyMMddHHmmss}"';
          out[extinfIdx] =
            commaIdx >= 0 ? extinfLine.slice(0, commaIdx) + attrs + extinfLine.slice(commaIdx) : extinfLine + attrs;
          injectedCatchup += 1;
        }
      }
      extinfIdx = -1;
      extinfHasCatchup = false;
    }
  }
  return { text: `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`, injectedCatchup };
}

/* ------------------------------------------------------------------ */
/* 运行时状态                                                          */
/* ------------------------------------------------------------------ */

function defaultM3uStatus() {
  return {
    ok: false,
    error: null,
    updatedAt: 0,
    channelCount: 0,
    groupCount: 0,
    sourceCount: 0,
    catchupCount: 0,
    bytes: 0,
    schemes: null,
    sample: "",
  };
}

function defaultEpgStatus() {
  return { ok: false, error: null, updatedAt: 0, bytes: 0, gzipped: false, programCount: 0, source: "none", url: "" };
}

let config = { ...DEFAULT_CONFIG, sources: [] };
let sourceStates = {}; // id -> { m3u, epg, lastRefreshAt, lastRefreshReason }
let lastAutoRefreshAt = 0;
let engine = null;
let stopping = false;
let pendingOps = 0;
let queue = Promise.resolve();

function getState(id) {
  if (!sourceStates[id]) {
    sourceStates[id] = { m3u: defaultM3uStatus(), epg: defaultEpgStatus(), lastRefreshAt: 0, lastRefreshReason: "" };
  }
  const st = sourceStates[id];
  st.m3u = { ...defaultM3uStatus(), ...(st.m3u || {}) };
  st.epg = { ...defaultEpgStatus(), ...(st.epg || {}) };
  return st;
}

function activeSource() {
  return config.sources.find((s) => s.id === config.activeSourceId) || null;
}

/** 串行执行刷新/切换/保存等会改动数据文件的操作 */
function exclusive(task) {
  pendingOps += 1;
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run.finally(() => {
    pendingOps -= 1;
  });
}

function accessUrls() {
  const urls = [];
  try {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      // 过滤容器网桥 / 虚拟网卡，只保留真实可达的局域网地址
      if (/^(docker|br-|veth|virbr|vnet)/i.test(name)) continue;
      for (const item of list || []) {
        if (item.family === "IPv4" && !item.internal && item.address && !item.address.startsWith("169.254.")) {
          urls.push(`http://${item.address}:${WEB_PORT}/`);
        }
      }
    }
  } catch {}
  urls.sort((a, b) => {
    const score = (u) => (u.includes("://192.168.") ? 0 : u.includes("://10.") ? 1 : u.includes("://172.") ? 2 : 3);
    return score(a) - score(b);
  });
  if (!urls.length) urls.push(`http://127.0.0.1:${WEB_PORT}/`);
  return urls.slice(0, 6);
}

function publicState() {
  return {
    sources: config.sources.map((s) => {
      const st = getState(s.id);
      return {
        id: s.id,
        name: s.name,
        m3uUrl: s.m3uUrl,
        epgUrl: s.epgUrl,
        active: s.id === config.activeSourceId,
        status: { m3u: st.m3u, epg: st.epg, lastRefreshAt: st.lastRefreshAt, lastRefreshReason: st.lastRefreshReason },
      };
    }),
    activeSourceId: config.activeSourceId,
    refreshMinutes: config.refreshMinutes,
    webPort: WEB_PORT,
    rtspCatchup: config.rtspCatchup !== false,
    accessUrls: accessUrls(),
    busy: pendingOps > 0,
    engine: { running: Boolean(engine && engine.exitCode === null), port: ENGINE_PORT },
  };
}

async function persistStatus() {
  try {
    await writeJsonAtomic(STATUS_PATH, { sources: sourceStates, savedAt: Date.now() });
  } catch (err) {
    log("persist status failed:", err.message);
  }
}

async function writeConfig() {
  await writeJsonAtomic(CONFIG_PATH, {
    sources: config.sources,
    activeSourceId: config.activeSourceId,
    refreshMinutes: config.refreshMinutes,
    webPort: config.webPort,
    rtspCatchup: config.rtspCatchup !== false,
  });
}

async function writeWebPortFile(port) {
  try {
    await writeFileAtomic(WEB_PORT_FILE, String(port));
  } catch (err) {
    log("write web.port failed:", err.message);
  }
}

/* ------------------------------------------------------------------ */
/* rtp2httpd 引擎管理                                                  */
/* ------------------------------------------------------------------ */

function engineConfigText() {
  return [
    "# 由 IPTV 网页播放器自动生成，请勿手动修改",
    "[global]",
    "verbosity = 2",
    "maxclients = 50",
    "workers = 1",
    "external-m3u = file://" + ACTIVE_M3U.replace(/\\/g, "/"),
    "external-m3u-update-interval = 0",
    "player-page-path = /player",
    "status-page-path = /status",
    "udp-rcvbuf-size = 2097152",
    "buffer-pool-max-size = 32768",
    "mcast-rejoin-interval = 60",
    "",
    "[bind]",
    `${ENGINE_HOST} ${ENGINE_PORT}`,
    "",
  ].join("\n");
}

async function writeEngineConfig() {
  await fsp.mkdir(VAR_DIR, { recursive: true });
  await writeFileAtomic(CONF_PATH, engineConfigText());
}

function startEngine() {
  if (stopping) return;
  if (engine && engine.exitCode === null) return;
  if (!fs.existsSync(ENGINE_BIN)) {
    log("engine binary missing:", ENGINE_BIN);
    return;
  }
  try {
    fs.accessSync(ENGINE_BIN, fs.constants.X_OK);
  } catch {
    try {
      fs.chmodSync(ENGINE_BIN, 0o755);
    } catch {}
  }
  let fd;
  try {
    fd = fs.openSync(ENGINE_LOG, "a");
  } catch {
    fd = "ignore";
  }
  log("starting engine:", ENGINE_BIN, "config:", CONF_PATH);
  const child = spawn(ENGINE_BIN, ["-c", CONF_PATH], {
    cwd: VAR_DIR,
    stdio: ["ignore", fd, fd],
    env: { ...process.env },
  });
  engine = child;
  try {
    if (typeof fd === "number") fs.closeSync(fd);
  } catch {}
  if (child.pid) {
    try {
      fs.writeFileSync(ENGINE_PID_PATH, String(child.pid));
    } catch {}
  }
  child.on("error", (err) => log("engine spawn error:", err.message));
  child.on("exit", (code, signal) => {
    log("engine exited:", code, signal);
    if (engine === child) engine = null;
    if (!stopping) {
      setTimeout(() => startEngine(), 1500);
    }
  });
}

function stopEngine() {
  const child = engine;
  engine = null;
  if (!child || child.exitCode !== null) return;
  try {
    child.kill("SIGTERM");
  } catch {}
  setTimeout(() => {
    try {
      if (child.exitCode === null) child.kill("SIGKILL");
    } catch {}
  }, 2500).unref();
}

function reloadEngine() {
  if (!engine || engine.exitCode !== null) {
    startEngine();
    return;
  }
  try {
    process.kill(engine.pid, "SIGHUP");
    log("engine SIGHUP sent pid", engine.pid);
  } catch (err) {
    log("engine SIGHUP failed:", err.message);
  }
}

function engineGet(pathname, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    const req = http.request(
      { host: ENGINE_HOST, port: ENGINE_PORT, path: pathname, method: "GET", timeout: timeoutMs, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => finish({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      finish({ status: 0, body: "" });
    });
    req.on("error", () => finish({ status: 0, body: "" }));
    req.end();
  });
}

async function waitEngineReady({ needPlaylist = true, needEpg = false, timeoutMs = 8000, matchText = "" } = {}) {
  const started = Date.now();
  const deadline = started + timeoutMs;
  let playlistOk = !needPlaylist;
  let epgOk = !needEpg;
  while (Date.now() < deadline) {
    if (!playlistOk) {
      const r = await engineGet("/playlist.m3u", 1500);
      if (r.status === 200 && r.body.includes("#EXTINF")) {
        if (!matchText || r.body.includes(matchText) || Date.now() - started > 1800) playlistOk = true;
      }
    }
    if (!epgOk && playlistOk) {
      const r = await engineGet("/epg.xml", 1500);
      if (r.status === 200) epgOk = true;
    }
    if (playlistOk && epgOk) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return playlistOk && epgOk;
}

/* ------------------------------------------------------------------ */
/* 源刷新                                                              */
/* ------------------------------------------------------------------ */

function errorText(err) {
  const msg = err && err.message ? err.message : String(err);
  return msg.length > 300 ? msg.slice(0, 300) + "…" : msg;
}

function httpError(statusCode, message) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * 下载并缓存单个播放源（M3U + EPG + merged.m3u）。
 * - requireSuccess=true 时，M3U 获取失败直接抛出 422（用于保存新配置，失败不落盘）
 * - 若该源是当前生效源，写入 merged.m3u 并 SIGHUP 重载引擎、等待就绪
 */
async function refreshOneSource(src, { reason = "manual", requireSuccess = false } = {}) {
  const dir = sourceDir(src.id);
  await fsp.mkdir(dir, { recursive: true });
  const state = getState(src.id);
  const out = {
    m3u: { ...state.m3u },
    epg: { ...state.epg },
    lastRefreshAt: Date.now(),
    lastRefreshReason: reason,
  };
  const mergedFile = path.join(dir, "merged.m3u");

  // ---- 1. 下载并解析 M3U ----
  let m3uText = "";
  let parsed = null;
  let m3uBytes = 0;
  try {
    const res = await downloadBuffer(src.m3uUrl, { timeoutMs: 30000, maxBytes: 32 * 1024 * 1024 });
    m3uBytes = res.buffer.length;
    m3uText = decodeM3uBuffer(res.buffer);
    parsed = analyzeM3u(m3uText, res.finalUrl);
    if (parsed.channelCount === 0 || parsed.sourceCount === 0) {
      throw new Error("M3U 中没有找到有效的频道条目（#EXTINF + 播放地址）");
    }
  } catch (err) {
    const e = errorText(err);
    log(`refresh m3u failed [${src.id}]:`, e);
    if (requireSuccess || !fs.existsSync(mergedFile)) {
      throw httpError(422, `M3U 获取失败：${e}`);
    }
    out.m3u = { ...out.m3u, ok: false, error: `M3U 更新失败：${e}` };
    sourceStates[src.id] = out;
    await persistStatus();
    return { ok: false, m3uError: out.m3u.error };
  }

  out.m3u = {
    ok: true,
    error: null,
    updatedAt: Date.now(),
    channelCount: parsed.channelCount,
    sourceCount: parsed.sourceCount,
    groupCount: parsed.groupCount,
    catchupCount: parsed.catchupCount,
    schemes: parsed.schemes,
    bytes: m3uBytes,
    sample: parsed.sample,
  };

  // ---- 2. 下载并校验 EPG ----
  const epgUrl = (src.epgUrl || parsed.tvgUrl || "").trim();
  const epgSource = src.epgUrl ? "override" : parsed.tvgUrl ? "m3u" : "none";
  const epgXml = path.join(dir, "epg.xml");
  const epgGz = path.join(dir, "epg.xml.gz");
  let epgRel = fs.existsSync(epgGz) ? "epg.xml.gz" : fs.existsSync(epgXml) ? "epg.xml" : null;
  let epgError = null;

  if (epgUrl && isHttpUrl(epgUrl)) {
    try {
      const res = await downloadBuffer(epgUrl, { timeoutMs: 120000, maxBytes: 256 * 1024 * 1024 });
      if (!res.buffer.length) throw new Error("返回内容为空");
      const isGz = res.buffer.length >= 2 && res.buffer[0] === 0x1f && res.buffer[1] === 0x8b;
      let xmlBuf;
      if (isGz) {
        try {
          xmlBuf = zlib.gunzipSync(res.buffer);
        } catch {
          throw new Error("GZIP 内容解压失败");
        }
      } else {
        xmlBuf = res.buffer;
      }
      const head = xmlBuf.subarray(0, 65536).toString("latin1").toLowerCase();
      if (!/<tv[\s>]/.test(head) && !head.includes("<tv")) {
        throw new Error("内容不是有效的 XMLTV（缺少 <tv> 根节点）");
      }
      const programCount = countOccurrences(xmlBuf, "<programme");
      const targetPath = isGz ? epgGz : epgXml;
      const otherPath = isGz ? epgXml : epgGz;
      await writeFileAtomic(targetPath, res.buffer);
      try {
        await fsp.unlink(otherPath);
      } catch {}
      epgRel = isGz ? "epg.xml.gz" : "epg.xml";
      out.epg = {
        ok: true,
        error: null,
        updatedAt: Date.now(),
        bytes: res.buffer.length,
        gzipped: isGz,
        programCount,
        source: epgSource,
        url: epgUrl,
      };
    } catch (err) {
      epgError = errorText(err);
      log(`refresh epg failed [${src.id}]:`, epgError);
      out.epg = {
        ...out.epg,
        ok: false,
        error: `EPG 获取失败：${epgError}`,
        source: epgSource,
        url: epgUrl,
      };
    }
  } else if (epgUrl && !isHttpUrl(epgUrl)) {
    epgError = "EPG 地址仅支持 http:// 或 https://";
    out.epg = { ...out.epg, ok: false, error: epgError, source: epgSource, url: epgUrl };
  } else {
    out.epg = {
      ok: true,
      error: null,
      updatedAt: out.epg.updatedAt || 0,
      bytes: 0,
      gzipped: false,
      programCount: 0,
      source: "none",
      url: "",
    };
  }

  // ---- 3. 写入该源自己的 merged.m3u（本地 file:// EPG） ----
  const epgAbs = epgRel ? path.join(dir, epgRel) : null;
  const { text: merged, injectedCatchup } = rewriteMergedM3u(m3uText, epgAbs, {
    rtspCatchup: config.rtspCatchup !== false,
  });
  if (injectedCatchup > 0) out.m3u.catchupCount = (parsed.catchupCount || 0) + injectedCatchup;
  await writeFileAtomic(mergedFile, merged);

  sourceStates[src.id] = out;
  await persistStatus();
  log(
    `refresh ok [${src.id}] (${reason}): channels=${parsed.channelCount} groups=${parsed.groupCount} catchup=${out.m3u.catchupCount || 0}${injectedCatchup ? `(+${injectedCatchup} rtsp)` : ""} epg=${epgRel || "none"}${epgError ? " epgError=" + epgError : ""}`,
  );

  // ---- 4. 若是当前生效源，同步到引擎并等待就绪 ----
  if (config.activeSourceId === src.id) {
    await writeFileAtomic(ACTIVE_M3U, merged);
    reloadEngine();
    await waitEngineReady({
      needPlaylist: true,
      needEpg: Boolean(epgAbs) && out.epg.ok !== false,
      timeoutMs: 6000,
      matchText: parsed.sample || "",
    });
  }
  return { ok: true, epgError };
}

/** 将指定源切换为当前生效源：必要时先刷新，然后复制 merged.m3u、重载引擎并等待就绪。必须在 exclusive 中调用。 */
async function activateSourceLocked(src, { refresh = false } = {}) {
  const mergedFile = sourceMergedPath(src.id);
  const state = getState(src.id);
  const hasCache = fs.existsSync(mergedFile) && state.m3u?.ok;
  if (refresh || !hasCache) {
    const r = await refreshOneSource(src, { reason: "activate", requireSuccess: !fs.existsSync(mergedFile) });
    if (!r.ok && !fs.existsSync(mergedFile)) throw httpError(422, r.m3uError || "播放源获取失败");
  }
  const changed = config.activeSourceId !== src.id;
  config.activeSourceId = src.id;
  if (changed) await writeConfig();
  const merged = await fsp.readFile(mergedFile);
  await writeFileAtomic(ACTIVE_M3U, merged);
  reloadEngine();
  const st = getState(src.id);
  const hasEpg = Boolean(st.epg?.ok && st.epg.source !== "none");
  await waitEngineReady({ needPlaylist: true, needEpg: hasEpg, timeoutMs: 6000, matchText: st.m3u?.sample || "" });
  return { changed, status: publicState() };
}

/** 清空生效源（无任何源或删除了最后/生效源） */
async function clearActiveLocked() {
  config.activeSourceId = "";
  await writeConfig();
  try {
    await fsp.unlink(ACTIVE_M3U);
  } catch {}
  reloadEngine();
}

/* ------------------------------------------------------------------ */
/* 自动刷新定时器                                                      */
/* ------------------------------------------------------------------ */

setInterval(() => {
  if (stopping || pendingOps > 0) return;
  const minutes = Number(config.refreshMinutes) || 0;
  if (minutes <= 0 || !config.sources.length) return;
  const now = Date.now();
  const due = config.sources.find((src) => {
    const st = getState(src.id);
    const last = st.m3u?.ok ? st.m3u.updatedAt : st.lastRefreshAt || 0;
    return now - last >= minutes * 60 * 1000;
  });
  if (!due) return;
  lastAutoRefreshAt = now;
  const srcSnapshot = { ...due };
  exclusive(async () => {
    if (!config.sources.some((s) => s.id === srcSnapshot.id)) return;
    const cur = config.sources.find((s) => s.id === srcSnapshot.id);
    try {
      await refreshOneSource(cur, { reason: "auto" });
    } catch (err) {
      const st = getState(cur.id);
      st.m3u = { ...st.m3u, ok: false, error: errorText(err) };
      st.lastRefreshAt = Date.now();
      await persistStatus();
      log("auto refresh failed:", errorText(err));
    }
  }).catch((err) => log("auto refresh failed:", errorText(err)));
}, 15 * 1000).unref();

/* ------------------------------------------------------------------ */
/* HTTP 服务                                                          */
/* ------------------------------------------------------------------ */

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(code, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function readRequestBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > limit) {
        reject(new Error("请求体过大"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readJsonBody(req) {
  try {
    const raw = await readRequestBody(req);
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return null;
  }
}

function validateSourceInput(body) {
  const name = typeof body.name === "string" ? body.name.trim().replace(/\s+/g, " ").slice(0, 40) : "";
  const m3uUrl = typeof body.m3uUrl === "string" ? body.m3uUrl.trim() : "";
  const epgUrl = typeof body.epgUrl === "string" ? body.epgUrl.trim() : "";
  if (!m3uUrl) return { error: "请填写 M3U 播放地址" };
  if (!isHttpUrl(m3uUrl)) return { error: "M3U 地址必须是 http:// 或 https:// 开头的订阅链接" };
  if (epgUrl && !isHttpUrl(epgUrl)) return { error: "EPG 地址必须是 http:// 或 https:// 开头的链接" };
  return { name, m3uUrl, epgUrl };
}

async function serveStatic(req, res, pathname) {
  let rel;
  if (pathname === "/" || pathname === "/player" || pathname === "/player/" || pathname === "/player.html" || pathname === "/index.html") {
    rel = "player.html";
  } else {
    rel = decodeURIComponent(pathname.replace(/^\/+/, ""));
  }
  const filePath = path.normalize(path.join(WWW_DIR, rel));
  if (!filePath.startsWith(WWW_DIR + path.sep) && filePath !== WWW_DIR) {
    res.writeHead(403);
    res.end("Forbidden");
    return true;
  }
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = path.extname(filePath).toLowerCase();
  const isHashedAsset = rel.startsWith("assets" + path.sep) && /\.[A-Za-z0-9_-]{8,}\./.test(path.basename(filePath));
  const headers = {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": stat.size,
    "Cache-Control": isHashedAsset ? "public, max-age=31536000, immutable" : ext === ".html" ? "no-cache" : "public, max-age=3600",
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return true;
  }
  fs.createReadStream(filePath).pipe(res);
  return true;
}

function handleWebmanifest(req, res) {
  const manifest = {
    name: "IPTV 网页播放器",
    short_name: "网页播放器",
    description: "基于 rtp2httpd 的网页直播播放器",
    start_url: "/",
    scope: "/",
    display: "standalone",
    background_color: "#050b18",
    theme_color: "#0891b2",
    icons: [
      { src: "/assets/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
      { src: "/assets/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
    ],
  };
  const body = Buffer.from(JSON.stringify(manifest));
  const headers = {
    "Content-Type": "application/manifest+json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-cache",
  };
  // player.html 以 crossorigin="use-credentials" 加载 manifest，需要回显 Origin
  const origin = req.headers.origin;
  if (origin) {
    headers["Access-Control-Allow-Origin"] = origin;
    headers["Access-Control-Allow-Credentials"] = "true";
    headers.Vary = "Origin";
  }
  res.writeHead(200, headers);
  res.end(body);
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "0.0.0.0", exclusive: true }, () => {
      probe.close(() => resolve(true));
    });
  });
}

async function handleApi(req, res, pathname) {
  if (pathname === "/api/health") {
    sendJson(res, 200, { ok: true, service: "iptv-webplayer", version: APP_VERSION, pid: process.pid, port: WEB_PORT, uptime: Math.round(process.uptime()) });
    return true;
  }

  // ---- 新版多源接口 ----
  if (pathname === "/api/sources" && req.method === "GET") {
    sendJson(res, 200, { ok: true, ...publicState() });
    return true;
  }

  if (pathname === "/api/sources" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: "请求格式错误" }), true;
    const v = validateSourceInput(body);
    if (v.error) return sendJson(res, 422, { ok: false, error: v.error }), true;
    if (config.sources.length >= MAX_SOURCES) {
      return sendJson(res, 422, { ok: false, error: `最多添加 ${MAX_SOURCES} 个播放源` }), true;
    }
    const activate = body.activate !== false;
    try {
      const result = await exclusive(async () => {
        const used = new Set(config.sources.map((s) => s.id));
        const src = normalizeSource({ name: v.name, m3uUrl: v.m3uUrl, epgUrl: v.epgUrl }, used);
        const r = await refreshOneSource(src, { reason: "save", requireSuccess: true });
        config.sources.push(src);
        let activated = false;
        if (activate || !config.activeSourceId) {
          config.activeSourceId = src.id;
          const merged = await fsp.readFile(sourceMergedPath(src.id));
          await writeFileAtomic(ACTIVE_M3U, merged);
          reloadEngine();
          const st = getState(src.id);
          await waitEngineReady({
            needPlaylist: true,
            needEpg: Boolean(st.epg?.ok && st.epg.source !== "none"),
            timeoutMs: 6000,
            matchText: st.m3u?.sample || "",
          });
          activated = true;
        }
        await writeConfig();
        const epgErr = r.epgError || (getState(src.id).epg?.ok === false ? getState(src.id).epg.error : "");
        return {
          ok: true,
          sourceId: src.id,
          active: activated,
          note: epgErr ? `播放源已保存，但 EPG 暂未获取成功：${epgErr}` : "",
          ...publicState(),
        };
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err) });
    }
    return true;
  }

  const srcMatch = pathname.match(/^\/api\/sources\/([a-zA-Z0-9_-]{4,40})(?:\/(activate|refresh))?$/);
  if (srcMatch) {
    const id = srcMatch[1];
    const action = srcMatch[2] || "";
    const idx = config.sources.findIndex((s) => s.id === id);

    if (!action && req.method === "PUT") {
      const body = await readJsonBody(req);
      if (!body) return sendJson(res, 400, { ok: false, error: "请求格式错误" }), true;
      const v = validateSourceInput(body);
      if (v.error) return sendJson(res, 422, { ok: false, error: v.error }), true;
      if (idx < 0) return sendJson(res, 404, { ok: false, error: "播放源不存在" }), true;
      try {
        const result = await exclusive(async () => {
          const old = config.sources[idx];
          const candidate = { ...old, name: v.name || old.name, m3uUrl: v.m3uUrl, epgUrl: v.epgUrl };
          const urlUnchanged = candidate.m3uUrl === old.m3uUrl && candidate.epgUrl === old.epgUrl;
          const state = getState(id);
          let epgErr = "";
          if (!(urlUnchanged && state.m3u?.ok && fs.existsSync(sourceMergedPath(id)))) {
            const r = await refreshOneSource(candidate, { reason: "save", requireSuccess: true });
            epgErr = r.epgError || "";
          }
          config.sources[idx] = candidate;
          const isActive = config.activeSourceId === id;
          if (isActive) {
            // 确保生效中的 merged 已更新（refreshOneSource 仅在 active 时写；若跳过了刷新则无需动）
            if (!urlUnchanged) {
              await writeFileAtomic(ACTIVE_M3U, await fsp.readFile(sourceMergedPath(id)));
              reloadEngine();
              const st = getState(id);
              await waitEngineReady({
                needPlaylist: true,
                needEpg: Boolean(st.epg?.ok && st.epg.source !== "none"),
                timeoutMs: 6000,
                matchText: st.m3u?.sample || "",
              });
            }
          }
          await writeConfig();
          const epgErrorText = epgErr || (getState(id).epg?.ok === false ? getState(id).epg.error : "");
          return {
            ok: true,
            sourceId: id,
            active: isActive,
            note: epgErrorText ? `播放源已保存，但 EPG 暂未获取成功：${epgErrorText}` : "",
            ...publicState(),
          };
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err) });
      }
      return true;
    }

    if (!action && req.method === "DELETE") {
      if (idx < 0) return sendJson(res, 404, { ok: false, error: "播放源不存在" }), true;
      try {
        const result = await exclusive(async () => {
          const [removed] = config.sources.splice(idx, 1);
          delete sourceStates[removed.id];
          await fsp.rm(sourceDir(removed.id), { recursive: true, force: true }).catch(() => {});
          let activatedId = "";
          if (config.activeSourceId === removed.id) {
            config.activeSourceId = "";
            const next = config.sources[0] || null;
            if (next) {
              try {
                const r = await activateSourceLocked(next, { refresh: false });
                activatedId = next.id;
              } catch (err) {
                log("activate next source after delete failed:", errorText(err));
                config.activeSourceId = "";
              }
            }
            if (!config.activeSourceId) await clearActiveLocked();
          }
          await writeConfig();
          await persistStatus();
          return { ok: true, activeSourceId: config.activeSourceId, switchedTo: activatedId, ...publicState() };
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err) });
      }
      return true;
    }

    if (action === "activate" && req.method === "POST") {
      if (idx < 0) return sendJson(res, 404, { ok: false, error: "播放源不存在" }), true;
      const body = (await readJsonBody(req)) || {};
      try {
        const result = await exclusive(async () => {
          const src = config.sources[idx];
          const r = await activateSourceLocked(src, { refresh: body.refresh === true });
          const st = getState(src.id);
          const epgErr = st.epg?.ok === false ? st.epg.error : "";
          return {
            ok: true,
            sourceId: src.id,
            active: true,
            note: epgErr ? `已切换到「${src.name}」，但 EPG 暂未获取成功：${epgErr}` : `已切换到「${src.name}」`,
            ...r.status,
          };
        });
        sendJson(res, 200, result);
      } catch (err) {
        sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err) });
      }
      return true;
    }

    if (action === "refresh" && req.method === "POST") {
      if (idx < 0) return sendJson(res, 404, { ok: false, error: "播放源不存在" }), true;
      try {
        const result = await exclusive(async () => {
          const src = config.sources[idx];
          const r = await refreshOneSource(src, { reason: "manual" });
          if (r.ok === false) {
            const st = getState(src.id);
            return { ok: false, error: r.m3uError || st.m3u.error || "刷新失败", ...publicState() };
          }
          const st = getState(src.id);
          const epgErr = r.epgError || (st.epg?.ok === false ? st.epg.error : "");
          return {
            ok: true,
            sourceId: src.id,
            note: epgErr ? `播放列表已更新，但 EPG 暂未获取成功：${epgErr}` : "源已刷新",
            ...publicState(),
          };
        });
        sendJson(res, result.ok ? 200 : 422, result);
      } catch (err) {
        sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err), ...publicState() });
      }
      return true;
    }
    sendJson(res, 405, { ok: false, error: "不支持的请求方法" });
    return true;
  }

  if (pathname === "/api/settings" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: "请求格式错误" }), true;
    const nextRefresh = body.refreshMinutes === undefined ? config.refreshMinutes : Number(body.refreshMinutes);
    if (!ALLOWED_REFRESH.includes(nextRefresh)) {
      return sendJson(res, 422, { ok: false, error: "自动刷新间隔无效" }), true;
    }
    const nextRtspCatchup = typeof body.rtspCatchup === "boolean" ? body.rtspCatchup : config.rtspCatchup !== false;
    const rtspCatchupChanged = nextRtspCatchup !== (config.rtspCatchup !== false);
    if (rtspCatchupChanged) {
      config.rtspCatchup = nextRtspCatchup;
      await exclusive(async () => {
        for (const src of config.sources) {
          try {
            await refreshOneSource(src, { reason: "settings" });
          } catch (err) {
            log(`refresh after settings change failed [${src.id}]:`, errorText(err));
          }
        }
      });
    }
    let newPort = WEB_PORT;
    if (body.webPort !== undefined && body.webPort !== null && String(body.webPort).trim() !== "") {
      const parsed = Number(body.webPort);
      if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
        return sendJson(res, 422, { ok: false, error: "端口必须是 1024-65535 之间的整数" }), true;
      }
      newPort = parsed;
    }
    if (newPort !== WEB_PORT) {
      if (newPort === ENGINE_PORT) return sendJson(res, 422, { ok: false, error: `端口 ${newPort} 被内部引擎占用，请换一个` }), true;
      if (!(await isPortFree(newPort))) return sendJson(res, 422, { ok: false, error: `端口 ${newPort} 已被其他程序占用` }), true;
      const oldPort = WEB_PORT;
      config.refreshMinutes = nextRefresh;
      config.webPort = newPort;
      await writeConfig();
      await writeWebPortFile(newPort);
      const payload = {
        ok: true,
        portChanged: true,
        newPort,
        oldPort,
        url: `http://${req.headers.host ? String(req.headers.host).split(":")[0] : "127.0.0.1"}:${newPort}/`,
        note: `端口已从 ${oldPort} 改为 ${newPort}，正在跳转到新地址...`,
        ...publicState(),
      };
      res.once("finish", () => {
        setTimeout(() => void rebindWebPort(newPort, oldPort), 300);
      });
      sendJson(res, 200, payload);
      return true;
    }
    config.refreshMinutes = nextRefresh;
    await writeConfig();
    sendJson(res, 200, { ok: true, portChanged: false, note: "服务设置已保存", ...publicState() });
    return true;
  }

  // ---- 旧版单源兼容接口 ----
  if (pathname === "/api/source" && req.method === "GET") {
    const active = activeSource();
    const st = active ? getState(active.id) : { m3u: defaultM3uStatus(), epg: defaultEpgStatus(), lastRefreshAt: 0, lastRefreshReason: "" };
    const state = publicState();
    sendJson(res, 200, {
      ok: true,
      config: {
        m3uUrl: active?.m3uUrl || "",
        epgUrl: active?.epgUrl || "",
        refreshMinutes: config.refreshMinutes,
        webPort: WEB_PORT,
        activeSourceId: config.activeSourceId,
        sources: config.sources,
      },
      m3u: st.m3u,
      epg: st.epg,
      lastRefreshAt: st.lastRefreshAt,
      lastRefreshReason: st.lastRefreshReason,
      busy: state.busy,
      engine: state.engine,
      sources: state.sources,
      activeSourceId: state.activeSourceId,
      accessUrls: state.accessUrls,
    });
    return true;
  }
  if (pathname === "/api/source" && req.method === "POST") {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { ok: false, error: "请求格式错误" }), true;
    const v = validateSourceInput(body);
    if (v.error) return sendJson(res, 422, { ok: false, error: v.error }), true;
    try {
      const result = await exclusive(async () => {
        const active = activeSource();
        let src;
        if (active) {
          src = { ...active, name: v.name || active.name, m3uUrl: v.m3uUrl, epgUrl: v.epgUrl };
          const r = await refreshOneSource(src, { reason: "save", requireSuccess: true });
          Object.assign(active, src);
          await writeConfig();
          return { ok: true, note: r.epgError ? `配置已保存，但 EPG 暂未获取成功：${r.epgError}` : "", ...publicState() };
        }
        const used = new Set(config.sources.map((s) => s.id));
        src = normalizeSource({ name: v.name || "默认播放源", m3uUrl: v.m3uUrl, epgUrl: v.epgUrl }, used);
        const r = await refreshOneSource(src, { reason: "save", requireSuccess: true });
        config.sources.push(src);
        config.activeSourceId = src.id;
        await writeConfig();
        await writeFileAtomic(ACTIVE_M3U, await fsp.readFile(sourceMergedPath(src.id)));
        reloadEngine();
        const st = getState(src.id);
        await waitEngineReady({ needPlaylist: true, needEpg: Boolean(st.epg?.ok && st.epg.source !== "none"), timeoutMs: 6000, matchText: st.m3u?.sample || "" });
        return { ok: true, note: r.epgError ? `配置已保存，但 EPG 暂未获取成功：${r.epgError}` : "", ...publicState() };
      });
      sendJson(res, 200, result);
    } catch (err) {
      sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err) });
    }
    return true;
  }
  if (pathname === "/api/refresh" && req.method === "POST") {
    const active = activeSource();
    if (!active) {
      sendJson(res, 422, { ok: false, error: "尚未配置 M3U 地址" });
      return true;
    }
    try {
      const result = await exclusive(async () => {
        const r = await refreshOneSource(active, { reason: "manual" });
        if (r.ok === false) {
          return { ok: false, error: r.m3uError || getState(active.id).m3u.error || "刷新失败", ...publicState() };
        }
        const st = getState(active.id);
        const epgErr = r.epgError || (st.epg?.ok === false ? st.epg.error : "");
        return { ok: true, note: epgErr ? `播放列表已更新，但 EPG 暂未获取成功：${epgErr}` : "源已刷新", ...publicState() };
      });
      sendJson(res, result.ok ? 200 : 422, result);
    } catch (err) {
      sendJson(res, err.statusCode || 422, { ok: false, error: errorText(err), ...publicState() });
    }
    return true;
  }
  return false;
}

const HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"]);
const REQ_HOP_BY_HOP = new Set(["connection", "keep-alive", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade"]);

function proxyToEngine(req, res) {
  const headers = { ...req.headers };
  for (const h of Object.keys(headers)) {
    const lower = h.toLowerCase();
    if (lower === "accept-encoding" || REQ_HOP_BY_HOP.has(lower)) delete headers[h]; // 让引擎返回原始内容（EPG gzip 头由引擎自己决定）
  }
  // 保留原始 Host，rtp2httpd 据此生成 playlist.m3u 中的外部地址
  headers.host = req.headers.host || `127.0.0.1:${WEB_PORT}`;
  const proxyReq = http.request(
    {
      host: ENGINE_HOST,
      port: ENGINE_PORT,
      method: req.method,
      path: req.url,
      headers,
      agent: engineAgent,
    },
    (proxyRes) => {
      const outHeaders = {};
      for (const [k, v] of Object.entries(proxyRes.headers)) {
        if (HOP_BY_HOP.has(k.toLowerCase())) continue;
        outHeaders[k] = v;
      }
      res.writeHead(proxyRes.statusCode || 502, outHeaders);
      res.flushHeaders?.();
      proxyRes.pipe(res);
      proxyRes.on("error", () => {
        try {
          res.destroy();
        } catch {}
      });
    },
  );
  proxyReq.on("socket", (socket) => socket.setNoDelay(true));
  proxyReq.on("error", (err) => {
    if (!res.headersSent) {
      const body = `rtp2httpd 引擎暂不可用：${err.message}`;
      res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(body);
    } else {
      try {
        res.destroy();
      } catch {}
    }
  });
  req.on("aborted", () => {
    try {
      proxyReq.destroy();
    } catch {}
  });
  res.on("close", () => {
    if (!res.writableFinished) {
      try {
        proxyReq.destroy();
      } catch {}
    }
  });
  req.pipe(proxyReq);
}

/* ------------------------------------------------------------------ */
/* HTTPS 流代理（/_hp/<base64url>）：解决 https 源与跨域/分片改写        */
/* ------------------------------------------------------------------ */

function rewriteHlsUri(uri, baseUrl) {
  const trimmed = String(uri || "").trim();
  if (!trimmed) return uri;
  if (/^(data:|skd:|sky:|file:)/i.test(trimmed)) return uri;
  try {
    const abs = new URL(trimmed, baseUrl).href;
    if (/^https?:\/\//i.test(abs)) return encodeHpUrl(abs);
  } catch {}
  return uri;
}

function rewriteHlsManifest(text, baseUrl) {
  return text
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith("#")) {
        return line.replace(/URI="([^"]+)"/gi, (_m, uri) => `URI="${rewriteHlsUri(uri, baseUrl)}"`);
      }
      return rewriteHlsUri(trimmed, baseUrl);
    })
    .join("\n");
}

function isHlsResponse(contentType, urlLike) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("mpegurl") || ct.includes("x-mpegurl") || ct.includes("vnd.apple.mpegurl")) return true;
  try {
    const u = new URL(urlLike);
    if (/\.m3u8?$/i.test(u.pathname)) return true;
  } catch {}
  return false;
}

const HP_PASS_HEADERS = [
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "last-modified",
  "etag",
  "cache-control",
];

function handleHpProxy(req, res, token) {
  const target = decodeHpToken(token);
  if (!isHttpUrl(target)) {
    res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("无效的代理地址");
    return;
  }
  const requestUpstream = (targetUrl, redirects) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("无效的代理地址");
      return;
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("不支持的协议");
      return;
    }
    const isHttps = parsed.protocol === "https:";
    const mod = isHttps ? https : http;
    const headers = {
      "User-Agent": USER_AGENT,
      Accept: "*/*",
      "Accept-Encoding": "identity",
      Connection: "keep-alive",
    };
    if (req.headers.range) headers.Range = req.headers.range;
    const upReq = mod.request(
      parsed,
      { method: req.method === "HEAD" ? "HEAD" : "GET", headers, agent: isHttps ? hpHttpsAgent : hpHttpAgent },
      (upRes) => {
        clearTimeout(headerTimer);
        const status = upRes.statusCode || 0;
        if (status >= 300 && status < 400 && upRes.headers.location && redirects < 6) {
          upRes.resume();
          let next;
          try {
            next = new URL(upRes.headers.location, parsed).href;
          } catch {
            if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
            res.end("重定向地址无效");
            return;
          }
          requestUpstream(next, redirects + 1);
          return;
        }
        const contentType = String(upRes.headers["content-type"] || "");
        const shouldRewrite = status >= 200 && status < 300 && isHlsResponse(contentType, parsed.href);
        if (shouldRewrite) {
          const chunks = [];
          let total = 0;
          upRes.on("data", (chunk) => {
            total += chunk.length;
            if (total > 8 * 1024 * 1024) {
              upRes.destroy();
              if (!res.headersSent) {
                res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
                res.end("播放列表过大");
              }
              return;
            }
            chunks.push(chunk);
          });
          upRes.on("end", () => {
            if (res.headersSent) return;
            try {
              const text = Buffer.concat(chunks).toString("utf8");
              const body = Buffer.from(rewriteHlsManifest(text, parsed.href), "utf8");
              res.writeHead(200, {
                "Content-Type": "application/vnd.apple.mpegurl; charset=utf-8",
                "Content-Length": body.length,
                "Cache-Control": "no-cache",
              });
              res.end(req.method === "HEAD" ? undefined : body);
            } catch (err) {
              res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
              res.end(`播放列表处理失败：${err.message}`);
            }
          });
          upRes.on("error", () => {
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
              res.end("上游读取失败");
            } else {
              try {
                res.destroy();
              } catch {}
            }
          });
          return;
        }

        const outHeaders = {};
        for (const key of HP_PASS_HEADERS) {
          if (upRes.headers[key] !== undefined) outHeaders[key] = upRes.headers[key];
        }
        if (!outHeaders["content-type"]) outHeaders["content-type"] = "application/octet-stream";
        res.writeHead(status || 502, outHeaders);
        res.flushHeaders?.();
        if (req.method === "HEAD") {
          upRes.resume();
          res.end();
          return;
        }
        upRes.pipe(res);
        upRes.on("error", () => {
          try {
            res.destroy();
          } catch {}
        });
      },
    );
    // 仅限制等待响应头的时间，响应开始后不再设置空闲超时，避免长连接流被误杀
    const headerTimer = setTimeout(() => {
      upReq.destroy(new Error("上游响应超时"));
    }, 20000);
    upReq.on("socket", (socket) => socket.setNoDelay(true));
    upReq.on("error", (err) => {
      clearTimeout(headerTimer);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`上游请求失败：${err.message}`);
      } else {
        try {
          res.destroy();
        } catch {}
      }
    });
    res.on("close", () => {
      clearTimeout(headerTimer);
      if (!res.writableFinished) {
        try {
          upReq.destroy();
        } catch {}
      }
    });
    upReq.end();
  };
  requestUpstream(target, 0);
}

const server = http.createServer(async (req, res) => {
  try {
    const urlObj = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    const pathname = urlObj.pathname;

    if (pathname.startsWith("/api/")) {
      const handled = await handleApi(req, res, pathname);
      if (handled) return;
      sendJson(res, 404, { ok: false, error: "接口不存在" });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { Allow: "GET, HEAD" });
      res.end();
      return;
    }

    if (pathname === "/player.webmanifest" || pathname === "/manifest.webmanifest") {
      handleWebmanifest(req, res);
      return;
    }
    if (pathname === "/favicon.ico") {
      res.writeHead(302, { Location: "/assets/icon-192.png" });
      res.end();
      return;
    }

    // HTTPS 流 / HLS 分片同源代理
    if (pathname.startsWith(HP_PREFIX)) {
      handleHpProxy(req, res, decodeURIComponent(pathname.slice(HP_PREFIX.length)));
      return;
    }

    // 静态资源（播放器页面与构建产物）
    const served = await serveStatic(req, res, pathname);
    if (served) return;

    // 首次打开时，如果正在刷新/切换播放源，先等待完成再返回 playlist.m3u
    if (pathname === "/playlist.m3u" && pendingOps > 0) {
      await queue.catch(() => {});
    }

    proxyToEngine(req, res);
  } catch (err) {
    log("request error:", err && err.stack ? err.stack : err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Internal Server Error");
    } else {
      try {
        res.destroy();
      } catch {}
    }
  }
});
server.on("connection", (socket) => socket.setNoDelay(true));
server.keepAliveTimeout = 65000;
server.headersTimeout = 70000;
server.on("clientError", (err, socket) => {
  try {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  } catch {}
});
server.on("error", (err) => log("server error:", err && err.message ? err.message : err));

function startListen(port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "0.0.0.0");
  });
}

/** 关闭旧监听并在新端口重新监听；失败则回退旧端口与旧配置 */
async function rebindWebPort(newPort, oldPort) {
  try {
    try {
      server.closeAllConnections?.();
    } catch {}
    await new Promise((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
    try {
      await startListen(newPort);
      WEB_PORT = newPort;
      await writeWebPortFile(newPort);
      log(`web port changed: ${oldPort} -> ${newPort}`);
    } catch (err) {
      log("rebind failed, restoring old port:", errorText(err));
      WEB_PORT = oldPort;
      config.webPort = oldPort;
      await writeConfig().catch(() => {});
      await writeWebPortFile(oldPort);
      try {
        await startListen(oldPort);
        log(`restored web port: ${oldPort}`);
      } catch (err2) {
        log("restore listen failed:", errorText(err2));
      }
    }
  } catch (err) {
    log("rebindWebPort error:", errorText(err));
  }
}

/* ------------------------------------------------------------------ */
/* 启动与退出                                                          */
/* ------------------------------------------------------------------ */

async function exists(p) {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

function pruneSourceStates() {
  const valid = new Set(config.sources.map((s) => s.id));
  for (const id of Object.keys(sourceStates)) {
    if (!valid.has(id)) delete sourceStates[id];
  }
  for (const s of config.sources) getState(s.id);
}

/** 启动时保证生效源的 merged.m3u 与配置一致 */
async function syncActiveMergedOnStartup() {
  const active = activeSource();
  if (!active) {
    try {
      await fsp.unlink(ACTIVE_M3U);
    } catch {}
    return false;
  }
  const file = sourceMergedPath(active.id);
  if (await exists(file)) {
    await writeFileAtomic(ACTIVE_M3U, await fsp.readFile(file));
    return true;
  }
  // 兼容 v1 遗留的 sources/merged.m3u（没有分源目录时直接沿用）
  if (await exists(ACTIVE_M3U)) return true;
  try {
    await fsp.unlink(ACTIVE_M3U);
  } catch {}
  return false;
}

async function main() {
  await fsp.mkdir(SOURCES_DIR, { recursive: true });

  const savedConfig = await readJson(CONFIG_PATH, null);
  if (savedConfig) {
    config = normalizeConfig(savedConfig);
    // v1 单源配置迁移后立刻写回 v2，保证源 ID 与缓存目录在重启后保持稳定
    if (!Array.isArray(savedConfig.sources)) {
      try {
        await writeConfig();
      } catch (err) {
        log("persist migrated config failed:", err.message);
      }
    }
  }
  if (config.webPort) WEB_PORT = config.webPort;

  const savedStatus = await readJson(STATUS_PATH, null);
  if (savedStatus && savedStatus.sources && typeof savedStatus.sources === "object") {
    sourceStates = savedStatus.sources;
  } else if (savedStatus?.m3u && config.sources.length === 1) {
    // 兼容 v1 状态文件
    sourceStates[config.sources[0].id] = {
      m3u: { ...defaultM3uStatus(), ...savedStatus.m3u },
      epg: { ...defaultEpgStatus(), ...savedStatus.epg },
      lastRefreshAt: savedStatus.lastRefreshAt || 0,
      lastRefreshReason: savedStatus.lastRefreshReason || "",
    };
  }
  pruneSourceStates();
  // 同步历史状态（仅在有对应缓存文件时保留 ok）
  for (const s of config.sources) {
    const st = getState(s.id);
    if (st.m3u?.ok && !(await exists(sourceMergedPath(s.id)))) {
      st.m3u = { ...st.m3u, ok: false, error: null };
    }
  }

  await writeEngineConfig();
  const hasActiveMerged = await syncActiveMergedOnStartup();
  startEngine();

  await startListen(WEB_PORT);
  await writeWebPortFile(WEB_PORT);
  log(`IPTV web player listening on http://0.0.0.0:${WEB_PORT} (engine ${ENGINE_HOST}:${ENGINE_PORT}, var ${VAR_DIR}, sources ${config.sources.length})`);
  if (config.activeSourceId) log(`active source: ${activeSource()?.name || "?"} (${config.activeSourceId}) cfg.webPort=${config.webPort}`);

  // 启动后后台刷新当前生效源（若已有缓存则失败也保留旧缓存；无缓存则尝试拉取）
  const active = activeSource();
  if (active) {
    const srcSnapshot = { ...active };
    exclusive(async () => {
      if (!config.sources.some((s) => s.id === srcSnapshot.id)) return;
      const cur = config.sources.find((s) => s.id === srcSnapshot.id);
      try {
        await refreshOneSource(cur, { reason: "startup", requireSuccess: false });
      } catch (err) {
        const st = getState(cur.id);
        st.m3u = { ...st.m3u, ok: false, error: errorText(err) };
        st.lastRefreshAt = Date.now();
        await persistStatus();
        log("startup refresh failed:", errorText(err));
      }
    }).catch((err) => log("startup refresh failed:", errorText(err)));
  }
  void hasActiveMerged;
}

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  log("shutting down, signal:", signal);
  stopEngine();
  try {
    server.closeAllConnections?.();
    server.close();
  } catch {}
  setTimeout(() => process.exit(0), 300).unref();
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("uncaughtException", (err) => log("uncaughtException:", err && err.stack ? err.stack : err));
process.on("unhandledRejection", (err) => log("unhandledRejection:", err && err.stack ? err.stack : err));

main().catch((err) => {
  log("fatal:", err && err.stack ? err.stack : err);
  process.exit(1);
});
