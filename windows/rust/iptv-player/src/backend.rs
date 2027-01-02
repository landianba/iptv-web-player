//! Rust 重构的 IPTV 桌面后端：
//!  - 多播放源（独立命名 / M3U / EPG / 缓存 / 切换 / 刷新）
//!  - 同源播放列表改写（RTSP 单播自动注入回看 playseek）
//!  - http/https 流代理（HLS 清单改写 + TS 透传）
//!  - rtsp/rtp/udp 转发到内置 tvgate 引擎（仅监听 127.0.0.1）
//! 全部接口与 1.2.0 前端保持兼容。

use crate::m3u::*;
use flate2::read::GzDecoder;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, Cursor, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tiny_http::{Header, Request, Response, StatusCode};
use url::Url;

#[cfg(windows)]
use std::os::windows::process::CommandExt;

pub const USER_AGENT: &str = if cfg!(target_os = "macos") {
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15 IPTVWebPlayer/1.4"
} else {
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36 IPTVWebPlayer/1.4"
};
const ALLOWED_REFRESH: [i64; 8] = [0, 15, 30, 60, 120, 360, 720, 1440];
const MAX_SOURCES: usize = 20;
#[cfg(target_os = "macos")]
static TVGATE_BYTES: &[u8] = include_bytes!("../assets/tvgate-macos");
#[cfg(not(target_os = "macos"))]
static TVGATE_BYTES: &[u8] = include_bytes!("../assets/tvgate.exe");

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

pub fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub fn short_error(s: &str) -> String {
    let t: String = s.chars().take(300).collect();
    if s.chars().count() > 300 { format!("{t}…") } else { t }
}

pub fn append_log(var_dir: &Path, line: &str) {
    let full = format!("{} {}", iso_now(), line);
    #[cfg(debug_assertions)]
    println!("{full}");
    let _ = fs::create_dir_all(var_dir);
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(var_dir.join("app.log")) {
        let _ = writeln!(f, "{full}");
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceCfg {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub m3u_url: String,
    #[serde(default)]
    pub epg_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    #[serde(default)]
    pub sources: Vec<SourceCfg>,
    #[serde(default)]
    pub active_source_id: String,
    #[serde(default = "default_refresh")]
    pub refresh_minutes: i64,
    #[serde(default)]
    pub web_port: i64,
    #[serde(default = "default_true")]
    pub rtsp_catchup: bool,
}

fn default_refresh() -> i64 { 120 }
fn default_true() -> bool { true }

impl Default for Config {
    fn default() -> Self {
        Self { sources: Vec::new(), active_source_id: String::new(), refresh_minutes: 120, web_port: 0, rtsp_catchup: true }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct M3uStatus {
    pub ok: bool,
    pub error: Option<String>,
    pub updated_at: u64,
    pub channel_count: i64,
    pub group_count: i64,
    pub source_count: i64,
    pub catchup_count: i64,
    pub bytes: i64,
    pub schemes: Option<Schemes>,
    #[serde(default)]
    pub sample: String,
}

impl Default for M3uStatus {
    fn default() -> Self {
        Self {
            ok: false, error: None, updated_at: 0, channel_count: 0, group_count: 0,
            source_count: 0, catchup_count: 0, bytes: 0, schemes: None, sample: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpgStatus {
    pub ok: bool,
    pub error: Option<String>,
    pub updated_at: u64,
    pub bytes: i64,
    pub gzipped: bool,
    pub program_count: i64,
    pub source: String,
    pub url: String,
}

impl Default for EpgStatus {
    fn default() -> Self {
        Self {
            ok: false, error: None, updated_at: 0, bytes: 0, gzipped: false,
            program_count: 0, source: "none".to_string(), url: String::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SourceStatus {
    #[serde(default)]
    pub m3u: M3uStatus,
    #[serde(default)]
    pub epg: EpgStatus,
    #[serde(default)]
    pub last_refresh_at: u64,
    #[serde(default)]
    pub last_refresh_reason: String,
}

pub struct AppState {
    pub config: Config,
    pub statuses: HashMap<String, SourceStatus>,
}

struct Engine {
    port: u16,
    bin: PathBuf,
    conf: PathBuf,
    log: PathBuf,
    var_dir: PathBuf,
    child: Mutex<Option<Child>>,
    ready: AtomicBool,
    stopping: AtomicBool,
    starting: Mutex<()>,
}

impl Engine {
    fn running(&self) -> bool {
        let mut g = lock(&self.child);
        match g.as_mut() {
            Some(c) => match c.try_wait() {
                Ok(None) => true,
                _ => { *g = None; self.ready.store(false, Ordering::Relaxed); false }
            },
            None => false,
        }
    }

    fn write_config(&self) {
        let _ = fs::create_dir_all(&self.var_dir);
        let text = format!(
            "# 由 IPTV 桌面播放器（Rust）自动生成，请勿手动修改\nserver:\n  port: {}\nweb:\n  enabled: false\nlog:\n  enabled: false\nmulticast:\n  mcast_rejoin_interval: 60s\nplayer:\n  enabled: false\n",
            self.port
        );
        let _ = fs::write(&self.conf, text);
    }

    fn start(self: &Arc<Self>) {
        if self.stopping.load(Ordering::Relaxed) { return; }
        let _start_guard = lock(&self.starting);
        {
            let mut g = lock(&self.child);
            if let Some(c) = g.as_mut() {
                if matches!(c.try_wait(), Ok(None)) { return; }
                *g = None;
            }
        }
        if !self.bin.exists() { return; }
        self.write_config();
        let _ = fs::create_dir_all(&self.var_dir);
        let log = fs::OpenOptions::new().create(true).append(true).open(&self.log);
        let mut cmd = Command::new(&self.bin);
        cmd.arg("-config").arg(&self.conf).current_dir(&self.var_dir)
            .stdin(Stdio::null());
        if let Ok(f) = log {
            if let Ok(f2) = f.try_clone() {
                cmd.stdout(Stdio::from(f)).stderr(Stdio::from(f2));
            }
        }
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        match cmd.spawn() {
            Ok(child) => {
                let pid = child.id();
                let _ = fs::write(self.var_dir.join("engine.pid"), pid.to_string());
                #[cfg(target_os = "macos")]
                {
                    // 看门狗：应用异常退出（Dock 退出/崩溃）时自动结束内置引擎，避免遗留孤儿进程
                    let parent_pid = std::process::id();
                    let script = format!(
                        "while kill -0 {parent_pid} 2>/dev/null && kill -0 {pid} 2>/dev/null; do sleep 1; done; kill -9 {pid} 2>/dev/null; exit 0"
                    );
                    let _ = Command::new("/bin/sh")
                        .arg("-c").arg(script)
                        .stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null())
                        .spawn();
                }
                *lock(&self.child) = Some(child);
                self.ready.store(false, Ordering::Relaxed);
            }
            Err(e) => {
                append_log(&self.var_dir, &format!("引擎启动失败: {e}"));
            }
        }
    }

    fn stop(&self) {
        self.stopping.store(true, Ordering::Relaxed);
        let mut g = lock(&self.child);
        if let Some(mut c) = g.take() {
            #[cfg(windows)]
            let pid = c.id();
            let _ = c.kill();
            #[cfg(windows)]
            {
                let _ = Command::new("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"])
                    .creation_flags(0x08000000).output();
            }
        }
        self.ready.store(false, Ordering::Relaxed);
        let _ = fs::remove_file(self.var_dir.join("engine.pid"));
    }

    fn wait_ready(self: &Arc<Self>, timeout: Duration) -> bool {
        if self.ready.load(Ordering::Relaxed) && self.running() { return true; }
        let deadline = Instant::now() + timeout;
        let mut started = false;
        while Instant::now() < deadline {
            if !self.running() {
                if !started { self.start(); started = true; }
                thread::sleep(Duration::from_millis(30));
                continue;
            }
            match TcpStream::connect_timeout(&([127, 0, 0, 1], self.port).into(), Duration::from_millis(120)) {
                Ok(_) => {
                    self.ready.store(true, Ordering::Relaxed);
                    return true;
                }
                Err(_) => thread::sleep(Duration::from_millis(30)),
            }
        }
        false
    }
}

#[derive(Clone)]
pub struct Backend {
    pub inner: Arc<Inner>,
    pub port: u16,
}

pub struct Inner {
    pub var_dir: PathBuf,
    pub sources_dir: PathBuf,
    pub state: Mutex<AppState>,
    pub engine: Arc<Engine>,
    pub current_port: AtomicU16,
    pub busy: AtomicUsize,
    pub op_lock: Mutex<()>,
    pub download: reqwest::blocking::Client,
    pub stream: reqwest::blocking::Client,
    pub epg_cache: Mutex<Option<(String, u64, Arc<Vec<u8>>)>>,
    pub started: Instant,
    pub stop_flag: Mutex<Arc<AtomicBool>>,
    pub shutting_down: AtomicBool,
    pub asset_dir: Option<PathBuf>,
}

struct BusyGuard<'a>(&'a AtomicUsize);
impl Drop for BusyGuard<'_> {
    fn drop(&mut self) { self.0.fetch_sub(1, Ordering::SeqCst); }
}

#[derive(Debug)]
pub struct ApiError {
    pub status: u16,
    pub message: String,
}
impl ApiError {
    fn new(status: u16, msg: impl Into<String>) -> Self { Self { status, message: msg.into() } }
}

fn find_free_port(start: u16) -> u16 {
    for p in start..=start.saturating_add(100).min(65535) {
        if TcpListener::bind(("0.0.0.0", p)).is_ok() {
            return p;
        }
    }
    start
}

fn port_is_free(port: u16) -> bool {
    TcpListener::bind(("0.0.0.0", port)).is_ok()
}

fn gen_source_id(used: &HashSet<String>) -> String {
    for i in 0..50 {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
        let id = format!("s{:x}{:x}", now_ms(), nanos ^ (i * 2654435761u32) as u32);
        if !used.contains(&id) && id.len() <= 40 { return id; }
    }
    format!("s{:x}", now_ms())
}

fn source_name_from_url(url: &str) -> String {
    Url::parse(url).ok().and_then(|u| u.host_str().map(|h| h.chars().take(40).collect()))
        .filter(|s: &String| !s.is_empty()).unwrap_or_else(|| "播放源".to_string())
}

fn clean_name(name: &str, fallback_url: &str) -> String {
    let collapsed = name.trim().split_whitespace().collect::<Vec<_>>().join(" ");
    let s: String = collapsed.chars().take(40).collect();
    if s.is_empty() { source_name_from_url(fallback_url) } else { s }
}

fn valid_source_id(id: &str) -> bool {
    (4..=40).contains(&id.len()) && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn normalize_config(v: &Value) -> Config {
    let mut cfg = Config::default();
    let mut used: HashSet<String> = HashSet::new();
    if let Some(arr) = v.get("sources").and_then(|x| x.as_array()) {
        for raw in arr {
            let m3u = raw.get("m3uUrl").and_then(|x| x.as_str()).unwrap_or("").trim();
            if m3u.is_empty() { continue; }
            let mut id = raw.get("id").and_then(|x| x.as_str()).unwrap_or("").to_string();
            if !valid_source_id(&id) || used.contains(&id) { id = gen_source_id(&used); }
            used.insert(id.clone());
            let name = clean_name(raw.get("name").and_then(|x| x.as_str()).unwrap_or(""), m3u);
            let epg = raw.get("epgUrl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            cfg.sources.push(SourceCfg { id, name, m3u_url: m3u.to_string(), epg_url: epg });
            if cfg.sources.len() >= MAX_SOURCES { break; }
        }
        if let Some(a) = v.get("activeSourceId").and_then(|x| x.as_str()) {
            if cfg.sources.iter().any(|s| s.id == a) { cfg.active_source_id = a.to_string(); }
        }
    } else if let Some(m3u) = v.get("m3uUrl").and_then(|x| x.as_str()) {
        let m3u = m3u.trim();
        if !m3u.is_empty() {
            let id = gen_source_id(&used);
            let name = clean_name(v.get("name").and_then(|x| x.as_str()).unwrap_or("默认播放源"), m3u);
            let epg = v.get("epgUrl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
            cfg.sources.push(SourceCfg { id: id.clone(), name, m3u_url: m3u.to_string(), epg_url: epg });
            cfg.active_source_id = id;
        }
    }
    if cfg.active_source_id.is_empty() {
        if let Some(first) = cfg.sources.first() { cfg.active_source_id = first.id.clone(); }
    }
    if !cfg.sources.iter().any(|s| s.id == cfg.active_source_id) { cfg.active_source_id.clear(); }
    if let Some(rm) = v.get("refreshMinutes").and_then(|x| x.as_i64()) {
        cfg.refresh_minutes = if ALLOWED_REFRESH.contains(&rm) { rm } else { 120 };
    }
    if let Some(wp) = v.get("webPort").and_then(|x| x.as_i64()) {
        cfg.web_port = if (1024..=65535).contains(&wp) { wp } else { 0 };
    }
    cfg.rtsp_catchup = v.get("rtspCatchup").and_then(|x| x.as_bool()).unwrap_or(true);
    cfg
}

fn load_config(var_dir: &Path) -> (Config, bool) {
    let path = var_dir.join("config.json");
    let saved = fs::read_to_string(&path).ok().and_then(|s| serde_json::from_str::<Value>(&s).ok());
    match saved {
        Some(v) => {
            let needs_migrate = !v.get("sources").map(|x| x.is_array()).unwrap_or(false);
            let cfg = normalize_config(&v);
            (cfg, needs_migrate)
        }
        None => (Config::default(), false),
    }
}

fn load_statuses(var_dir: &Path, config: &Config) -> HashMap<String, SourceStatus> {
    let mut out: HashMap<String, SourceStatus> = HashMap::new();
    if let Ok(s) = fs::read_to_string(var_dir.join("status.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&s) {
            if let Some(obj) = v.get("sources").and_then(|x| x.as_object()) {
                for (id, st) in obj {
                    if let Ok(parsed) = serde_json::from_value::<SourceStatus>(st.clone()) {
                        out.insert(id.clone(), parsed);
                    }
                }
            } else if v.get("m3u").is_some() && config.sources.len() == 1 {
                let mut st = SourceStatus::default();
                if let Ok(m) = serde_json::from_value::<M3uStatus>(v.get("m3u").cloned().unwrap_or(Value::Null)) { st.m3u = m; }
                if let Ok(e) = serde_json::from_value::<EpgStatus>(v.get("epg").cloned().unwrap_or(Value::Null)) { st.epg = e; }
                st.last_refresh_at = v.get("lastRefreshAt").and_then(|x| x.as_u64()).unwrap_or(0);
                st.last_refresh_reason = v.get("lastRefreshReason").and_then(|x| x.as_str()).unwrap_or("").to_string();
                out.insert(config.sources[0].id.clone(), st);
            }
        }
    }
    let valid: HashSet<&String> = config.sources.iter().map(|s| &s.id).collect();
    out.retain(|id, _| valid.contains(id));
    for s in &config.sources { out.entry(s.id.clone()).or_default(); }
    for s in &config.sources {
        let raw = var_dir.join("sources").join(&s.id).join("source.m3u");
        if let Some(st) = out.get_mut(&s.id) {
            if st.m3u.ok && !raw.exists() { st.m3u.ok = false; st.m3u.error = None; }
        }
    }
    out
}

fn write_config(inner: &Inner) -> Result<(), String> {
    let cfg = { lock(&inner.state).config.clone() };
    let value = serde_json::to_value(&cfg).map_err(|e| e.to_string())?;
    let text = format!("{}\n", serde_json::to_string_pretty(&value).map_err(|e| e.to_string())?);
    write_file_atomic(&inner.var_dir.join("config.json"), text.as_bytes()).map_err(|e| e.to_string())
}

fn persist_status(inner: &Inner) {
    let statuses = { lock(&inner.state).statuses.clone() };
    let payload = json!({ "sources": statuses, "savedAt": now_ms() });
    if let Ok(text) = serde_json::to_string_pretty(&payload) {
        let _ = write_file_atomic(&inner.var_dir.join("status.json"), format!("{text}\n").as_bytes());
    }
}

fn write_file_atomic(path: &Path, data: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() { fs::create_dir_all(parent)?; }
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    fs::write(&tmp, data)?;
    match fs::rename(&tmp, path) {
        Ok(_) => Ok(()),
        Err(_) => {
            let _ = fs::remove_file(path);
            fs::rename(&tmp, path)
        }
    }
}

fn source_dir(inner: &Inner, id: &str) -> PathBuf {
    inner.sources_dir.join(id)
}

fn get_status(inner: &Inner, id: &str) -> SourceStatus {
    lock(&inner.state).statuses.get(id).cloned().unwrap_or_default()
}

fn public_state(backend: &Backend) -> Value {
    let inner = &backend.inner;
    let (cfg, statuses) = {
        let st = lock(&inner.state);
        (st.config.clone(), st.statuses.clone())
    };
    let port = inner.current_port.load(Ordering::Relaxed);
    let sources: Vec<Value> = cfg.sources.iter().map(|s| {
        let st = statuses.get(&s.id).cloned().unwrap_or_default();
        json!({
            "id": s.id,
            "name": s.name,
            "m3uUrl": s.m3u_url,
            "epgUrl": s.epg_url,
            "active": s.id == cfg.active_source_id,
            "status": { "m3u": st.m3u, "epg": st.epg, "lastRefreshAt": st.last_refresh_at, "lastRefreshReason": st.last_refresh_reason }
        })
    }).collect();
    json!({
        "sources": sources,
        "activeSourceId": cfg.active_source_id,
        "refreshMinutes": cfg.refresh_minutes,
        "webPort": port,
        "rtspCatchup": cfg.rtsp_catchup,
        "accessUrls": access_urls(port),
        "busy": inner.busy.load(Ordering::Relaxed) > 0,
        "engine": { "running": inner.engine.running(), "port": inner.engine.port }
    })
}

fn state_with_ok(backend: &Backend) -> Value {
    let mut v = public_state(backend);
    if let Some(obj) = v.as_object_mut() { obj.insert("ok".into(), Value::Bool(true)); }
    v
}

fn access_urls(port: u16) -> Vec<String> {
    let mut urls: Vec<String> = Vec::new();
    static RE_VIRTUAL: std::sync::LazyLock<Regex> = std::sync::LazyLock::new(|| {
        Regex::new(r"(?i)^(docker|br-|veth|virbr|vnet|vethernet|wsl|vmware|virtualbox)").unwrap()
    });
    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for it in ifaces {
            if RE_VIRTUAL.is_match(&it.name) { continue; }
            if let if_addrs::IfAddr::V4(v4) = it.addr {
                if v4.ip.is_loopback() || v4.ip.is_link_local() { continue; }
                let s = format!("http://{}:{}/", v4.ip, port);
                if !urls.contains(&s) { urls.push(s); }
            }
        }
    }
    let score = |u: &str| if u.contains("://192.168.") { 0 } else if u.contains("://10.") { 1 } else if u.contains("://172.") { 2 } else { 3 };
    urls.sort_by_key(|u| score(u));
    let local = format!("http://127.0.0.1:{port}/");
    if !urls.contains(&local) { urls.push(local); }
    urls.truncate(6);
    urls
}

fn extract_engine_binary(var_dir: &Path) -> PathBuf {
    if let Ok(p) = std::env::var("IPTVWP_BIN") {
        if !p.trim().is_empty() { return PathBuf::from(p); }
    }
    let engine_name = if cfg!(target_os = "macos") { "tvgate" } else { "tvgate.exe" };
    let dest = var_dir.join("bin").join(engine_name);
    let same = fs::metadata(&dest).map(|m| m.len() == TVGATE_BYTES.len() as u64).unwrap_or(false);
    if !same {
        if let Some(parent) = dest.parent() { let _ = fs::create_dir_all(parent); }
        let tmp = dest.with_extension("tmp");
        if fs::write(&tmp, TVGATE_BYTES).is_ok() {
            if fs::rename(&tmp, &dest).is_err() {
                let _ = fs::remove_file(&dest);
                let _ = fs::rename(&tmp, &dest);
            }
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(0o755));
    }
    dest
}

impl Backend {
    pub fn start(var_dir: PathBuf, web_port_override: Option<u16>, engine_port_override: Option<u16>) -> Result<Backend, String> {
        fs::create_dir_all(&var_dir).map_err(|e| format!("创建数据目录失败：{e}"))?;
        let sources_dir = var_dir.join("sources");
        let _ = fs::create_dir_all(&sources_dir);

        let (config, migrate) = load_config(&var_dir);
        let statuses = load_statuses(&var_dir, &config);

        let engine_bin = extract_engine_binary(&var_dir);
        let engine_port = engine_port_override.unwrap_or_else(|| find_free_port(15141));
        let engine = Arc::new(Engine {
            port: engine_port,
            bin: engine_bin,
            conf: var_dir.join("tvgate.yaml"),
            log: var_dir.join("engine.log"),
            var_dir: var_dir.clone(),
            child: Mutex::new(None),
            ready: AtomicBool::new(false),
            stopping: AtomicBool::new(false),
            starting: Mutex::new(()),
        });

        let download = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(125))
            .redirect(reqwest::redirect::Policy::limited(10))
            .danger_accept_invalid_certs(true)
            .user_agent(USER_AGENT)
            .build().map_err(|e| format!("HTTP 客户端初始化失败：{e}"))?;
        let stream = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(8))
            .pool_max_idle_per_host(64)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .http1_only()
            .redirect(reqwest::redirect::Policy::limited(8))
            .danger_accept_invalid_certs(true)
            .user_agent(USER_AGENT)
            .build().map_err(|e| format!("流代理客户端初始化失败：{e}"))?;

        // 选择网页服务端口
        let want_port = web_port_override.unwrap_or_else(|| if config.web_port >= 1024 { config.web_port as u16 } else { 5140 });
        let mut listen_port = want_port;
        let mut bound: Option<tiny_http::Server> = None;
        for p in want_port..=want_port.saturating_add(100).min(65535) {
            match tiny_http::Server::http(("0.0.0.0", p)) {
                Ok(s) => { listen_port = p; bound = Some(s); break; }
                Err(_) => continue,
            }
        }
        let server = bound.ok_or_else(|| format!("无法监听端口 {want_port}"))?;

        let mut config = config;
        if listen_port != want_port && web_port_override.is_none() {
            config.web_port = listen_port as i64;
        }
        let inner = Arc::new(Inner {
            var_dir: var_dir.clone(),
            sources_dir,
            state: Mutex::new(AppState { config, statuses }),
            engine: engine.clone(),
            current_port: AtomicU16::new(listen_port),
            busy: AtomicUsize::new(0),
            op_lock: Mutex::new(()),
            download,
            stream,
            epg_cache: Mutex::new(None),
            started: Instant::now(),
            stop_flag: Mutex::new(Arc::new(AtomicBool::new(false))),
            shutting_down: AtomicBool::new(false),
            asset_dir: std::env::var("IPTVWP_WWW").ok().filter(|s| !s.trim().is_empty()).map(PathBuf::from),
        });
        let backend = Backend { inner, port: listen_port };

        if migrate || listen_port != want_port {
            let _ = write_config(&backend.inner);
        }
        append_log(&var_dir, &format!(
            "IPTV player (Rust) starting on http://0.0.0.0:{listen_port} (engine 127.0.0.1:{engine_port}, var {}, sources {})",
            var_dir.display(), lock(&backend.inner.state).config.sources.len()
        ));

        let stop = Arc::new(AtomicBool::new(false));
        *lock(&backend.inner.stop_flag) = stop.clone();
        spawn_server(server, backend.clone(), stop);

        // 启动引擎并监控
        engine.start();
        {
            let eng = engine.clone();
            let var = var_dir.clone();
            let b = backend.clone();
            thread::spawn(move || {
                if eng.wait_ready(Duration::from_millis(4500)) {
                    append_log(&var, &format!("内置流媒体引擎已就绪：127.0.0.1:{}", eng.port));
                } else {
                    append_log(&var, "内置流媒体引擎尚未就绪，RTSP/组播频道可能暂时无法播放");
                }
                // 监控引擎退出并自动重启
                loop {
                    thread::sleep(Duration::from_millis(1500));
                    if b.inner.shutting_down.load(Ordering::Relaxed) { break; }
                    if eng.running() {
                        if !eng.ready.load(Ordering::Relaxed) {
                            // 端口可能在运行中变得可用
                            if TcpStream::connect_timeout(&([127, 0, 0, 1], eng.port).into(), Duration::from_millis(80)).is_ok() {
                                eng.ready.store(true, Ordering::Relaxed);
                            }
                        }
                    } else if !eng.stopping.load(Ordering::Relaxed) {
                        eng.ready.store(false, Ordering::Relaxed);
                        append_log(&var, "检测到内置引擎退出，正在重新启动...");
                        eng.start();
                        let _ = eng.wait_ready(Duration::from_millis(3500));
                    }
                }
            });
        }

        // 启动后后台刷新当前源（缓存优先，不阻塞启动）
        {
            let b = backend.clone();
            thread::spawn(move || {
                let src = {
                    let st = lock(&b.inner.state);
                    st.config.sources.iter().find(|s| s.id == st.config.active_source_id).cloned()
                };
                if let Some(src) = src {
                    b.with_busy(|| {
                        let _g = lock(&b.inner.op_lock);
                        if let Err(e) = refresh_one_source(&b, &src, "startup", false) {
                            append_log(&b.inner.var_dir, &format!("startup refresh failed: {}", e.message));
                        }
                    });
                }
            });
        }

        // 自动刷新定时器
        {
            let b = backend.clone();
            thread::spawn(move || loop {
                thread::sleep(Duration::from_secs(15));
                if b.inner.shutting_down.load(Ordering::Relaxed) { break; }
                if b.inner.busy.load(Ordering::Relaxed) > 0 { continue; }
                let due_src = {
                    let st = lock(&b.inner.state);
                    let minutes = st.config.refresh_minutes;
                    if minutes <= 0 || st.config.sources.is_empty() { None } else {
                        let now = now_ms();
                        st.config.sources.iter().find(|s| {
                            let ss = st.statuses.get(&s.id).cloned().unwrap_or_default();
                            let last = if ss.m3u.ok { ss.m3u.updated_at } else { ss.last_refresh_at };
                            now.saturating_sub(last) >= (minutes as u64) * 60 * 1000
                        }).cloned()
                    }
                };
                if let Some(src) = due_src {
                    b.with_busy(|| {
                        let _g = lock(&b.inner.op_lock);
                        let still = lock(&b.inner.state).config.sources.iter().any(|s| s.id == src.id);
                        if still {
                            if let Err(e) = refresh_one_source(&b, &src, "auto", false) {
                                append_log(&b.inner.var_dir, &format!("auto refresh failed: {}", e.message));
                            }
                        }
                    });
                }
            });
        }

        Ok(backend)
    }

    fn with_busy<R, F: FnOnce() -> R>(&self, f: F) -> R {
        self.inner.busy.fetch_add(1, Ordering::SeqCst);
        let _g = BusyGuard(&self.inner.busy);
        f()
    }

    pub fn url(&self) -> String {
        format!("http://127.0.0.1:{}/", self.inner.current_port.load(Ordering::Relaxed))
    }

    pub fn access_url(&self) -> String {
        let port = self.inner.current_port.load(Ordering::Relaxed);
        access_urls(port).into_iter().next().unwrap_or_else(|| self.url())
    }

    pub fn current_port(&self) -> u16 {
        self.inner.current_port.load(Ordering::Relaxed)
    }

    pub fn shutdown(&self) {
        self.inner.shutting_down.store(true, Ordering::Relaxed);
        self.inner.engine.stop();
        let stop = lock(&self.inner.stop_flag).clone();
        stop.store(true, Ordering::Relaxed);
        // unblock 旧监听
        let port = self.inner.current_port.load(Ordering::Relaxed);
        let _ = port;
    }
}

fn spawn_server(server: tiny_http::Server, backend: Backend, stop: Arc<AtomicBool>) {
    thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            match server.recv_timeout(Duration::from_millis(150)) {
                Ok(Some(req)) => {
                    let b = backend.clone();
                    thread::spawn(move || {
                        handle_request(b, req);
                    });
                }
                Ok(None) => {}
                Err(_) => {
                    if stop.load(Ordering::Relaxed) { break; }
                    thread::sleep(Duration::from_millis(20));
                }
            }
        }
    });
}

/* ------------------------------------------------------------------ */
/* 源刷新                                                              */
/* ------------------------------------------------------------------ */

struct RefreshOutcome {
    ok: bool,
    epg_error: Option<String>,
    m3u_error: Option<String>,
}

fn download_bytes(client: &reqwest::blocking::Client, url: &str, timeout: Duration, max_bytes: usize) -> Result<(Vec<u8>, String), String> {
    let resp = client.get(url)
        .timeout(timeout)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "*/*")
        .header("Accept-Encoding", "identity")
        .header("Connection", "close")
        .send().map_err(|e| {
            if e.is_timeout() { format!("请求超时（{} 秒）", timeout.as_secs()) }
            else { format!("连接失败：{}", short_error(&e.to_string())) }
        })?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("HTTP {} {}", status.as_u16(), status.canonical_reason().unwrap_or("")));
    }
    let final_url = resp.url().to_string();
    let mut buf: Vec<u8> = Vec::new();
    let mut limited = resp.take(max_bytes as u64 + 1);
    limited.read_to_end(&mut buf).map_err(|e| format!("读取响应失败：{}", short_error(&e.to_string())))?;
    if buf.len() > max_bytes {
        return Err(format!("内容超过大小限制（{} MB）", max_bytes / 1024 / 1024));
    }
    Ok((buf, final_url))
}

fn refresh_one_source(backend: &Backend, src: &SourceCfg, reason: &str, require_success: bool) -> Result<RefreshOutcome, ApiError> {
    let inner = &backend.inner;
    let dir = source_dir(inner, &src.id);
    if fs::create_dir_all(&dir).is_err() {
        return Err(ApiError::new(422, "无法创建播放源缓存目录"));
    }
    let raw_file = dir.join("source.m3u");
    let prev = get_status(inner, &src.id);
    let mut out = prev.clone();
    out.last_refresh_at = now_ms();
    out.last_refresh_reason = reason.to_string();

    // 1. 下载并解析 M3U
    let (m3u_bytes, m3u_text, parsed, final_url) = match download_bytes(&inner.download, &src.m3u_url, Duration::from_secs(30), 32 * 1024 * 1024) {
        Ok((buf, final_url)) => {
            let text = decode_m3u_bytes(&buf);
            let parsed = analyze_m3u(&text, &final_url);
            if parsed.channel_count == 0 || parsed.source_count == 0 {
                let msg = "M3U 中没有找到有效的频道条目（#EXTINF + 播放地址）".to_string();
                append_log(&inner.var_dir, &format!("refresh m3u failed [{}]: {msg}", src.id));
                if require_success || !raw_file.exists() {
                    return Err(ApiError::new(422, format!("M3U 获取失败：{msg}")));
                }
                out.m3u.ok = false;
                out.m3u.error = Some(format!("M3U 更新失败：{msg}"));
                lock(&inner.state).statuses.insert(src.id.clone(), out);
                persist_status(inner);
                return Ok(RefreshOutcome { ok: false, epg_error: None, m3u_error: Some(msg) });
            }
            (buf.len(), text, parsed, final_url)
        }
        Err(e) => {
            append_log(&inner.var_dir, &format!("refresh m3u failed [{}]: {e}", src.id));
            if require_success || !raw_file.exists() {
                return Err(ApiError::new(422, format!("M3U 获取失败：{e}")));
            }
            out.m3u.ok = false;
            out.m3u.error = Some(format!("M3U 更新失败：{e}"));
            lock(&inner.state).statuses.insert(src.id.clone(), out);
            persist_status(inner);
            return Ok(RefreshOutcome { ok: false, epg_error: None, m3u_error: Some(e) });
        }
    };
    let _ = final_url;
    let injected = {
        let rtsp = { lock(&inner.state).config.rtsp_catchup };
        if rtsp { count_rtsp_catchup_injections(&m3u_text) } else { 0 }
    };
    out.m3u = M3uStatus {
        ok: true,
        error: None,
        updated_at: now_ms(),
        channel_count: parsed.channel_count,
        source_count: parsed.source_count,
        group_count: parsed.group_count,
        catchup_count: parsed.catchup_count + injected,
        schemes: Some(parsed.schemes),
        bytes: m3u_bytes as i64,
        sample: parsed.sample,
    };

    // 2. 下载并校验 EPG
    let epg_url = if !src.epg_url.trim().is_empty() { src.epg_url.trim().to_string() } else { parsed.tvg_url.trim().to_string() };
    let epg_source = if !src.epg_url.trim().is_empty() { "override" } else if !parsed.tvg_url.trim().is_empty() { "m3u" } else { "none" };
    let epg_xml_path = dir.join("epg.xml");
    let epg_gz_path = dir.join("epg.xml.gz");
    let mut epg_error: Option<String> = None;
    if !epg_url.is_empty() {
        if is_http_url(&epg_url) {
            match download_bytes(&inner.download, &epg_url, Duration::from_secs(120), 256 * 1024 * 1024) {
                Ok((buf, _)) => {
                    if buf.is_empty() {
                        epg_error = Some("返回内容为空".to_string());
                    } else {
                        let is_gz = buf.len() >= 2 && buf[0] == 0x1f && buf[1] == 0x8b;
                        let xml_buf: Result<Vec<u8>, String> = if is_gz {
                            let mut dec = GzDecoder::new(&buf[..]);
                            let mut xml = Vec::new();
                            match dec.read_to_end(&mut xml) {
                                Ok(_) => Ok(xml),
                                Err(_) => Err("GZIP 内容解压失败".to_string()),
                            }
                        } else { Ok(buf.clone()) };
                        match xml_buf {
                            Err(msg) => { epg_error = Some(msg); }
                            Ok(xml) => {
                                let head_len = xml.len().min(65536);
                                let head = String::from_utf8_lossy(&xml[..head_len]).to_lowercase();
                                if !(head.contains("<tv>") || head.contains("<tv ") || head.contains("<tv\n") || head.contains("<tv\r")) {
                                    epg_error = Some("内容不是有效的 XMLTV（缺少 <tv> 根节点）".to_string());
                                } else {
                                    let program_count = count_occurrences(&xml, "<programme");
                                    let target = if is_gz { &epg_gz_path } else { &epg_xml_path };
                                    let other = if is_gz { &epg_xml_path } else { &epg_gz_path };
                                    if let Err(e) = write_file_atomic(target, &buf) {
                                        epg_error = Some(format!("写入 EPG 缓存失败：{e}"));
                                    } else {
                                        let _ = fs::remove_file(other);
                                        out.epg = EpgStatus {
                                            ok: true, error: None, updated_at: now_ms(), bytes: buf.len() as i64,
                                            gzipped: is_gz, program_count, source: epg_source.to_string(), url: epg_url.clone(),
                                        };
                                    }
                                }
                            }
                        }
                    }
                }
                Err(e) => { epg_error = Some(e); }
            }
        } else {
            epg_error = Some("EPG 地址仅支持 http:// 或 https://".to_string());
        }
        if let Some(err) = &epg_error {
            append_log(&inner.var_dir, &format!("refresh epg failed [{}]: {err}", src.id));
            out.epg.ok = false;
            out.epg.error = Some(format!("EPG 获取失败：{err}"));
            out.epg.source = epg_source.to_string();
            out.epg.url = epg_url.clone();
        }
    } else {
        out.epg = EpgStatus { ok: true, error: None, updated_at: prev.epg.updated_at, bytes: 0, gzipped: false, program_count: 0, source: "none".to_string(), url: String::new() };
    }

    // 3. 写入原始 M3U
    if let Err(e) = write_file_atomic(&raw_file, m3u_text.as_bytes()) {
        return Err(ApiError::new(500, format!("写入播放列表缓存失败：{e}")));
    }
    lock(&inner.state).statuses.insert(src.id.clone(), out.clone());
    persist_status(inner);
    append_log(&inner.var_dir, &format!(
        "refresh ok [{}] ({reason}): channels={} groups={} catchup={}{} epg={}{}",
        src.id, parsed.channel_count, parsed.group_count, out.m3u.catchup_count,
        if injected > 0 { format!("(+{injected} rtsp)") } else { String::new() },
        if out.epg.ok && out.epg.source != "none" { "yes" } else { "none" },
        epg_error.as_ref().map(|e| format!(" epgError={e}")).unwrap_or_default()
    ));
    Ok(RefreshOutcome { ok: true, epg_error, m3u_error: None })
}

/* ------------------------------------------------------------------ */
/* HTTP 响应辅助                                                        */
/* ------------------------------------------------------------------ */

fn respond_raw(req: Request, status: u16, content_type: &str, body: Vec<u8>, cache: &str) -> bool {
    let len = body.len();
    let headers = vec![
        Header::from_bytes("Content-Type", content_type.as_bytes()).unwrap(),
        Header::from_bytes("Cache-Control", cache.as_bytes()).unwrap(),
    ];
    let resp = Response::new(StatusCode(status), headers, Cursor::new(body), Some(len), None)
        .with_chunked_threshold(usize::MAX);
    req.respond(resp).is_ok()
}

fn respond_json(req: Request, status: u16, value: &Value) -> bool {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{\"ok\":false,\"error\":\"json\"}".to_vec());
    respond_raw(req, status, "application/json; charset=utf-8", body, "no-store")
}

fn respond_text(req: Request, status: u16, text: &str) -> bool {
    respond_raw(req, status, "text/plain; charset=utf-8", text.as_bytes().to_vec(), "no-store")
}

fn respond_ok_json(req: Request, value: Value) -> bool {
    respond_json(req, 200, &value)
}

fn reason_phrase(code: u16) -> &'static str {
    match code {
        200 => "OK", 201 => "Created", 204 => "No Content", 206 => "Partial Content",
        302 => "Found", 304 => "Not Modified", 400 => "Bad Request", 401 => "Unauthorized",
        403 => "Forbidden", 404 => "Not Found", 405 => "Method Not Allowed", 500 => "Internal Server Error",
        502 => "Bad Gateway", 503 => "Service Unavailable", _ => "OK",
    }
}

/// 低延迟流式输出：手动写 HTTP 响应头 + chunked 分块，每次写入立即 flush，客户端断开可被立刻感知。
struct ChunkedWriter {
    w: Box<dyn Write + Send + 'static>,
}

impl ChunkedWriter {
    fn begin(req: Request, status: u16, headers: &[(String, String)]) -> io::Result<Self> {
        let mut w = req.into_writer();
        let mut head = String::new();
        head.push_str(&format!("HTTP/1.1 {status} {}\r\n", reason_phrase(status)));
        head.push_str("Transfer-Encoding: chunked\r\n");
        head.push_str("Connection: close\r\n");
        head.push_str("X-Content-Type-Options: nosniff\r\n");
        for (k, v) in headers {
            if k.eq_ignore_ascii_case("content-length") || k.eq_ignore_ascii_case("transfer-encoding")
                || k.eq_ignore_ascii_case("connection") || k.eq_ignore_ascii_case("keep-alive")
                || v.contains('\r') || v.contains('\n') || k.contains('\r') || k.contains('\n') {
                continue;
            }
            head.push_str(&format!("{k}: {v}\r\n"));
        }
        head.push_str("\r\n");
        w.write_all(head.as_bytes())?;
        w.flush()?;
        Ok(Self { w })
    }

    fn write_chunk(&mut self, data: &[u8]) -> io::Result<()> {
        if data.is_empty() { return Ok(()); }
        self.w.write_all(format!("{:x}\r\n", data.len()).as_bytes())?;
        self.w.write_all(data)?;
        self.w.write_all(b"\r\n")?;
        self.w.flush()
    }

    fn finish(mut self) {
        let _ = self.w.write_all(b"0\r\n\r\n");
        let _ = self.w.flush();
    }
}

fn header_value(req: &Request, name: &str) -> Option<String> {
    req.headers().iter().find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name)).map(|h| h.value.as_str().to_string())
}

fn read_json_body(req: &mut Request) -> Option<Value> {
    let mut buf = Vec::new();
    let mut limited = req.as_reader().take(64 * 1024 + 1);
    if limited.read_to_end(&mut buf).is_err() { return None; }
    if buf.len() > 64 * 1024 { return None; }
    if buf.is_empty() { return Some(json!({})); }
    match serde_json::from_slice::<Value>(&buf) {
        Ok(v) if v.is_object() => Some(v),
        _ => None,
    }
}

fn validate_source_input(body: &Value) -> Result<(String, String, String), String> {
    let name = clean_name(body.get("name").and_then(|x| x.as_str()).unwrap_or(""), body.get("m3uUrl").and_then(|x| x.as_str()).unwrap_or(""));
    let m3u = body.get("m3uUrl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    let epg = body.get("epgUrl").and_then(|x| x.as_str()).unwrap_or("").trim().to_string();
    if m3u.is_empty() { return Err("请填写 M3U 播放地址".into()); }
    if !is_http_url(&m3u) { return Err("M3U 地址必须是 http:// 或 https:// 开头的订阅链接".into()); }
    if !epg.is_empty() && !is_http_url(&epg) { return Err("EPG 地址必须是 http:// 或 https:// 开头的链接".into()); }
    Ok((name, m3u, epg))
}

const URLENCODE_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
    .remove(b'-').remove(b'_').remove(b'.').remove(b'~');
fn urlencode_component(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, URLENCODE_SET).to_string()
}

/* ------------------------------------------------------------------ */
/* 流代理                                                              */
/* ------------------------------------------------------------------ */

const HP_PASS_HEADERS: [&str; 7] = ["content-type", "content-range", "accept-ranges", "last-modified", "etag", "cache-control", "content-length"];
const HOP_BY_HOP: [&str; 8] = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];

fn stream_upstream(mut req: Request, mut upstream: reqwest::blocking::Response, default_ct: &str, pass_all: bool) {
    let status = upstream.status().as_u16();
    let is_head = req.method().as_str().eq_ignore_ascii_case("HEAD");
    let mut headers: Vec<(String, String)> = Vec::new();
    let mut has_ct = false;
    for (name, value) in upstream.headers().iter() {
        let n = name.as_str().to_lowercase();
        if pass_all {
            if HOP_BY_HOP.contains(&n.as_str()) || n == "content-length" { continue; }
            if let Ok(v) = value.to_str() {
                if n == "content-type" { has_ct = true; }
                headers.push((n, v.to_string()));
            }
        } else if HP_PASS_HEADERS.contains(&n.as_str()) && n != "content-length" {
            if let Ok(v) = value.to_str() {
                if n == "content-type" { has_ct = true; }
                headers.push((n, v.to_string()));
            }
        }
    }
    if !has_ct {
        headers.push(("content-type".into(), default_ct.to_string()));
    }
    headers.push(("cache-control".into(), "no-cache".into()));

    if is_head {
        let mut hdrs = Vec::new();
        for (k, v) in &headers {
            if let Ok(h) = Header::from_bytes(k.as_bytes(), v.as_bytes()) { hdrs.push(h); }
        }
        let _ = req.respond(Response::new(StatusCode(status), hdrs, Cursor::new(Vec::<u8>::new()), Some(0), None).with_chunked_threshold(usize::MAX));
        return;
    }

    let mut writer = match ChunkedWriter::begin(req, status, &headers) {
        Ok(w) => w,
        Err(_) => return,
    };
    let mut buf = [0u8; 32768];
    loop {
        match upstream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if writer.write_chunk(&buf[..n]).is_err() {
                    // 客户端已断开（例如切台/关闭播放），立即结束并释放上游连接
                    break;
                }
            }
            Err(_) => break,
        }
    }
    writer.finish();
}

fn proxy_http_stream(mut req: Request, backend: Backend, target: String) {
    if !is_http_url(&target) {
        respond_text(req, 400, "无效的代理地址");
        return;
    }
    let range = header_value(&req, "range");
    let mut rb = backend.inner.stream.get(&target)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "*/*")
        .header("Accept-Encoding", "identity");
    if let Some(r) = range.as_deref() {
        if !r.is_empty() { rb = rb.header("Range", r); }
    }
    let res = rb.send();
    let res = match res {
        Ok(r) => r,
        Err(e) => {
            respond_text(req, 502, &format!("上游请求失败：{}", short_error(&e.to_string())));
            return;
        }
    };
    let status = res.status().as_u16();
    let final_url = res.url().to_string();
    let ct = res.headers().get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
    if (200..300).contains(&status) && is_hls_response(&ct, &final_url) {
        let mut body: Vec<u8> = Vec::new();
        let mut limited = res.take(8 * 1024 * 1024 + 1);
        if limited.read_to_end(&mut body).is_err() || body.len() > 8 * 1024 * 1024 {
            respond_text(req, 502, "播放列表过大");
            return;
        }
        let text = String::from_utf8_lossy(&body);
        let rewritten = rewrite_hls_manifest(&text, &final_url);
        let _ = respond_raw(req, 200, "application/vnd.apple.mpegurl; charset=utf-8", rewritten.into_bytes(), "no-cache");
        return;
    }
    stream_upstream(req, res, "application/octet-stream", false);
}

fn build_engine_path(target: &Url, playseek: Option<&str>, original_query: Option<&str>) -> Option<String> {
    let scheme = target.scheme().to_lowercase();
    match scheme.as_str() {
        "rtsp" => {
            let host = match target.port() {
                Some(p) => format!("{}:{}", target.host_str().unwrap_or(""), p),
                None => target.host_str().unwrap_or("").to_string(),
            };
            if host.is_empty() { return None; }
            let mut query = target.query().unwrap_or("").to_string();
            if let Some(seek) = playseek {
                if !seek.is_empty() {
                    if !query.is_empty() { query.push('&'); }
                    query.push_str("playseek=");
                    query.push_str(&urlencode_component(seek));
                }
            }
            Some(format!("/rtsp/{}{}{}", host, target.path(), if query.is_empty() { String::new() } else { format!("?{query}") }))
        }
        "rtp" | "udp" => {
            let raw = target.as_str();
            let mut addr = raw.splitn(2, "://").nth(1).unwrap_or("").to_string();
            if let Some(stripped) = addr.strip_prefix('@') { addr = stripped.to_string(); }
            // 保留原始请求中的 query（例如 playseek）
            let q = original_query.map(|s| if s.is_empty() { String::new() } else { format!("?{s}") }).unwrap_or_default();
            Some(format!("/{scheme}/{addr}{q}"))
        }
        _ => None,
    }
}

fn proxy_to_engine_stream(mut req: Request, backend: Backend, engine_path: String) {
    let eng = backend.inner.engine.clone();
    if !eng.ready.load(Ordering::Relaxed) || !eng.running() {
        eng.wait_ready(Duration::from_millis(4000));
    }
    if !eng.ready.load(Ordering::Relaxed) {
        respond_text(req, 502, "内置流媒体引擎暂不可用：尚未就绪");
        return;
    }
    let url = format!("http://127.0.0.1:{}{}", eng.port, engine_path);
    let range = header_value(&req, "range");
    let mut rb = backend.inner.stream.get(&url)
        .header("User-Agent", USER_AGENT)
        .header("Accept", "*/*")
        .header("Accept-Encoding", "identity");
    if let Some(r) = range.as_deref() {
        if !r.is_empty() { rb = rb.header("Range", r); }
    }
    let res = rb.send();
    match res {
        Ok(r) => stream_upstream(req, r, "video/mp2t", true),
        Err(e) => {
            respond_text(req, 502, &format!("内置流媒体引擎暂不可用：{}", short_error(&e.to_string())));
        }
    }
}

fn handle_stream(req: Request, backend: Backend, token: &str, playseek: Option<&str>, original_query: Option<&str>) {
    let raw = decode_b64url(token);
    let target = match Url::parse(&raw) {
        Ok(u) => u,
        Err(_) => { respond_text(req, 400, "无效的播放地址"); return; }
    };
    let scheme = target.scheme().to_lowercase();
    if scheme == "http" || scheme == "https" {
        let mut final_url = target.to_string();
        if let Some(seek) = playseek {
            if !seek.is_empty() {
                final_url.push(if final_url.contains('?') { '&' } else { '?' });
                final_url.push_str("playseek=");
                final_url.push_str(&urlencode_component(seek));
            }
        }
        proxy_http_stream(req, backend, final_url);
        return;
    }
    if scheme == "rtsp" || scheme == "rtp" || scheme == "udp" {
        match build_engine_path(&target, playseek, original_query) {
            Some(p) => proxy_to_engine_stream(req, backend, p),
            None => { respond_text(req, 400, "无效的播放地址"); }
        }
        return;
    }
    respond_text(req, 400, &format!("不支持的播放协议：{scheme}"));
}

/* ------------------------------------------------------------------ */
/* 静态资源 / EPG / 播放列表                                           */
/* ------------------------------------------------------------------ */

fn mime_for(rel: &str) -> &'static str {
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "svg" => "image/svg+xml",
        "ico" => "image/x-icon",
        "webmanifest" => "application/manifest+json; charset=utf-8",
        "txt" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn serve_static(mut req: Request, backend: &Backend, pathname: &str) -> bool {
    let rel = if pathname == "/" || pathname == "/player" || pathname == "/player/" || pathname == "/player.html" || pathname == "/index.html" {
        "player.html".to_string()
    } else {
        let raw = pathname.trim_start_matches('/');
        match percent_encoding::percent_decode_str(raw).decode_utf8() {
            Ok(s) => s.into_owned(),
            Err(_) => { respond_text(req, 400, "Bad Request"); return true; }
        }
    };
    if rel.contains("..") || rel.starts_with('/') || rel.contains('\\') {
        respond_text(req, 403, "Forbidden");
        return true;
    }
    let data: Option<Vec<u8>> = if let Some(dir) = &backend.inner.asset_dir {
        let p = dir.join(&rel);
        if p.is_file() { fs::read(&p).ok() } else { None }
    } else {
        static WWW: include_dir::Dir<'static> = include_dir::include_dir!("$CARGO_MANIFEST_DIR/assets/www");
        WWW.get_file(&rel).map(|f| f.contents().to_vec())
    };
    let Some(body) = data else { respond_text(req, 404, "Not Found"); return true; };
    let cache = if rel.starts_with("assets/") && rel.len() > 30 && rel.matches('.').count() >= 2 {
        "public, max-age=31536000, immutable"
    } else if rel.ends_with(".html") { "no-cache" } else { "public, max-age=3600" };
    let ct = mime_for(&rel);
    let is_head = req.method().as_str().eq_ignore_ascii_case("HEAD");
    let headers = vec![
        Header::from_bytes("Content-Type", ct.as_bytes()).unwrap(),
        Header::from_bytes("Cache-Control", cache.as_bytes()).unwrap(),
    ];
    let len = body.len();
    let payload = if is_head { Vec::new() } else { body };
    let resp = Response::new(StatusCode(200), headers, Cursor::new(payload), Some(len), None).with_chunked_threshold(usize::MAX);
    let _ = req.respond(resp);
    true
}

fn serve_active_epg(req: Request, backend: &Backend) {
    let inner = &backend.inner;
    let (active_id, epg_updated) = {
        let st = lock(&inner.state);
        match st.config.sources.iter().find(|s| s.id == st.config.active_source_id) {
            Some(s) => {
                let ss = st.statuses.get(&s.id).cloned().unwrap_or_default();
                (s.id.clone(), ss.epg.updated_at)
            }
            None => { respond_text(req, 404, "尚未配置播放源"); return; }
        }
    };
    {
        let cache = lock(&inner.epg_cache);
        if let Some((id, ts, data)) = cache.as_ref() {
            if *id == active_id && *ts == epg_updated {
                let _ = respond_raw(req, 200, "application/xml; charset=utf-8", data.as_ref().clone(), "no-cache");
                return;
            }
        }
    }
    let dir = source_dir(inner, &active_id);
    let gz = dir.join("epg.xml.gz");
    let xml = dir.join("epg.xml");
    let body = if xml.exists() {
        fs::read(&xml).ok()
    } else if gz.exists() {
        fs::read(&gz).ok().and_then(|raw| {
            let mut dec = GzDecoder::new(&raw[..]);
            let mut out = Vec::new();
            dec.read_to_end(&mut out).ok().map(|_| out)
        })
    } else { None };
    match body {
        Some(bytes) => {
            *lock(&inner.epg_cache) = Some((active_id, epg_updated, Arc::new(bytes.clone())));
            let _ = respond_raw(req, 200, "application/xml; charset=utf-8", bytes, "no-cache");
        }
        None => { let _ = respond_text(req, 404, "暂无 EPG 数据"); }
    }
}

fn serve_playlist(req: Request, backend: &Backend) {
    let inner = &backend.inner;
    let (active_id, rtsp_catchup) = {
        let st = lock(&inner.state);
        (st.config.active_source_id.clone(), st.config.rtsp_catchup)
    };
    if active_id.is_empty() { respond_text(req, 404, "尚未配置播放源"); return; }
    let dir = source_dir(inner, &active_id);
    let raw_path = dir.join("source.m3u");
    let raw = match fs::read_to_string(&raw_path) {
        Ok(t) => t,
        Err(_) => { respond_text(req, 404, "尚未配置播放源"); return; }
    };
    let epg_rel = if dir.join("epg.xml.gz").exists() { Some("epg.xml.gz") } else if dir.join("epg.xml").exists() { Some("epg.xml") } else { None };
    let body = build_windows_playlist(&raw, epg_rel, rtsp_catchup);
    let _ = respond_raw(req, 200, "application/vnd.apple.mpegurl; charset=utf-8", body.into_bytes(), "no-store");
}

fn serve_status_page(req: Request, backend: &Backend) {
    let st = public_state(backend);
    let sources = st.get("sources").and_then(|x| x.as_array()).cloned().unwrap_or_default();
    let mut rows = String::new();
    for s in &sources {
        let name = s.get("name").and_then(|x| x.as_str()).unwrap_or("");
        let active = s.get("active").and_then(|x| x.as_bool()).unwrap_or(false);
        let ch = s.pointer("/status/m3u/channelCount").and_then(|x| x.as_i64()).unwrap_or(0);
        let epg = s.pointer("/status/epg/programCount").and_then(|x| x.as_i64()).unwrap_or(0);
        let url = s.get("m3uUrl").and_then(|x| x.as_str()).unwrap_or("");
        rows.push_str(&format!("<tr><td>{}{}</td><td>{}</td><td>{}</td><td>{}</td></tr>",
            html_escape(name), if active { "（当前）" } else { "" }, ch, epg, html_escape(url)));
    }
    if rows.is_empty() { rows.push_str("<tr><td colspan=\"4\">尚未添加播放源</td></tr>"); }
    let port = backend.current_port();
    let eng_running = backend.inner.engine.running();
    let html = format!(r#"<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>IPTV 播放器 · 状态</title><style>
body{{margin:0;font-family:system-ui,"Microsoft YaHei",sans-serif;background:#0b1220;color:#e5edf8;padding:28px}}
h1{{font-size:22px;margin:0 0 6px}}p{{color:#9fb0c7;margin:6px 0 18px}}
.card{{background:#131e31;border:1px solid #24344f;border-radius:14px;padding:18px;max-width:920px;margin-bottom:16px}}
table{{width:100%;border-collapse:collapse;font-size:14px}}td,th{{padding:9px 8px;border-bottom:1px solid #24344f;text-align:left;word-break:break-all}}
a.btn{{display:inline-block;background:#0891b2;color:white;text-decoration:none;padding:9px 16px;border-radius:10px;font-size:14px}}
.k{{color:#7dd3fc}}</style></head><body>
<div class="card"><h1>IPTV 桌面播放器 · 状态</h1><p><a class="btn" href="/">返回播放器</a></p>
<p>服务端口：<span class="k">{port}</span> · 内置流媒体引擎：<span class="k">{eng}</span>（127.0.0.1:{ep}） · Rust 原生版 1.5.0 · 数据目录：<span class="k">{var}</span></p></div>
<div class="card"><table><thead><tr><th>播放源</th><th>频道</th><th>EPG</th><th>M3U 地址</th></tr></thead><tbody>{rows}</tbody></table></div>
</body></html>"#, port = port, eng = if eng_running { "运行中" } else { "未运行" }, ep = backend.inner.engine.port, var = html_escape(&backend.inner.var_dir.display().to_string()));
    let _ = respond_raw(req, 200, "text/html; charset=utf-8", html.into_bytes(), "no-cache");
}

fn html_escape(s: &str) -> String {
    s.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;")
}

/* ------------------------------------------------------------------ */
/* API                                                                 */
/* ------------------------------------------------------------------ */

fn api_activate_source(backend: &Backend, id: &str, refresh: bool) -> Result<Value, ApiError> {
    let src = {
        let st = lock(&backend.inner.state);
        st.config.sources.iter().find(|s| s.id == id).cloned()
    }.ok_or_else(|| ApiError::new(404, "播放源不存在"))?;
    let raw_file = source_dir(&backend.inner, id).join("source.m3u");
    let ss = get_status(&backend.inner, id);
    let has_cache = raw_file.exists() && ss.m3u.ok;
    if refresh || !has_cache {
        let r = refresh_one_source(backend, &src, "activate", !raw_file.exists())?;
        if !r.ok && !raw_file.exists() {
            return Err(ApiError::new(422, r.m3u_error.unwrap_or_else(|| "播放源获取失败".into())));
        }
    }
    let changed = {
        let mut st = lock(&backend.inner.state);
        let changed = st.config.active_source_id != id;
        st.config.active_source_id = id.to_string();
        changed
    };
    if changed { write_config(&backend.inner).map_err(|e| ApiError::new(500, e))?; }
    let ss2 = get_status(&backend.inner, id);
    let epg_err = if !ss2.epg.ok { ss2.epg.error.clone().unwrap_or_default() } else { String::new() };
    let note = if epg_err.is_empty() { format!("已切换到「{}」", src.name) } else { format!("已切换到「{}」，但 EPG 暂未获取成功：{epg_err}", src.name) };
    let mut state = state_with_ok(backend);
    if let Some(o) = state.as_object_mut() {
        o.insert("sourceId".into(), json!(id));
        o.insert("active".into(), json!(true));
        o.insert("note".into(), json!(note));
    }
    Ok(state)
}

fn handle_api(mut req: Request, backend: Backend, pathname: &str) -> bool {
    let method = req.method().as_str().to_uppercase();
    let inner = backend.inner.clone();

    if pathname == "/api/health" && method == "GET" {
        let body = json!({
            "ok": true, "service": "iptv-webplayer", "platform": std::env::consts::OS, "version": "1.5.0",
            "pid": std::process::id(), "port": inner.current_port.load(Ordering::Relaxed),
            "uptime": inner.started.elapsed().as_secs(),
            "engine": { "running": inner.engine.running(), "port": inner.engine.port }
        });
        respond_json(req, 200, &body);
        return true;
    }

    if pathname == "/api/sources" && method == "GET" {
        respond_ok_json(req, state_with_ok(&backend));
        return true;
    }

    if pathname == "/api/sources" && method == "POST" {
        let Some(body) = read_json_body(&mut req) else { respond_json(req, 400, &json!({"ok": false, "error": "请求格式错误"})); return true; };
        let (name, m3u, epg) = match validate_source_input(&body) {
            Ok(v) => v, Err(e) => { respond_json(req, 422, &json!({"ok": false, "error": e})); return true; }
        };
        let activate = body.get("activate").and_then(|x| x.as_bool()).unwrap_or(true);
        let result = backend.with_busy(|| -> Result<Value, ApiError> {
            let _g = lock(&inner.op_lock);
            let (used, count, active_empty) = {
                let st = lock(&inner.state);
                (st.config.sources.iter().map(|s| s.id.clone()).collect::<HashSet<_>>(), st.config.sources.len(), st.config.active_source_id.is_empty())
            };
            if count >= MAX_SOURCES { return Err(ApiError::new(422, format!("最多添加 {MAX_SOURCES} 个播放源"))); }
            let id = gen_source_id(&used);
            let src = SourceCfg { id: id.clone(), name: clean_name(&name, &m3u), m3u_url: m3u, epg_url: epg };
            let r = refresh_one_source(&backend, &src, "save", true)?;
            let mut activated = false;
            {
                let mut st = lock(&inner.state);
                st.config.sources.push(src.clone());
                if activate || active_empty { st.config.active_source_id = id.clone(); activated = true; }
            }
            write_config(&inner).map_err(|e| ApiError::new(500, e))?;
            let ss = get_status(&inner, &id);
            let epg_err = r.epg_error.or_else(|| if !ss.epg.ok { ss.epg.error.clone() } else { None }).unwrap_or_default();
            let mut state = state_with_ok(&backend);
            if let Some(o) = state.as_object_mut() {
                o.insert("sourceId".into(), json!(id));
                o.insert("active".into(), json!(activated));
                o.insert("note".into(), json!(if epg_err.is_empty() { String::new() } else { format!("播放源已保存，但 EPG 暂未获取成功：{epg_err}") }));
            }
            Ok(state)
        });
        match result {
            Ok(v) => { respond_ok_json(req, v); }
            Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
        }
        return true;
    }

    // /api/sources/<id>[/activate|/refresh]
    if let Some(rest) = pathname.strip_prefix("/api/sources/") {
        let (id, action) = match rest.split_once('/') {
            Some((id, act)) => (id, act),
            None => (rest, ""),
        };
        let id = percent_encoding::percent_decode_str(id).decode_utf8().map(|s| s.into_owned()).unwrap_or_default();
        if id.len() < 4 || id.len() > 40 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            respond_json(req, 404, &json!({"ok": false, "error": "接口不存在"}));
            return true;
        }
        let exists = { lock(&inner.state).config.sources.iter().any(|s| s.id == id) };

        if action.is_empty() && method == "PUT" {
            let Some(body) = read_json_body(&mut req) else { respond_json(req, 400, &json!({"ok": false, "error": "请求格式错误"})); return true; };
            let (name, m3u, epg) = match validate_source_input(&body) {
                Ok(v) => v, Err(e) => { respond_json(req, 422, &json!({"ok": false, "error": e})); return true; }
            };
            if !exists { respond_json(req, 404, &json!({"ok": false, "error": "播放源不存在"})); return true; }
            let result = backend.with_busy(|| -> Result<Value, ApiError> {
                let _g = lock(&inner.op_lock);
                let old = { lock(&inner.state).config.sources.iter().find(|s| s.id == id).cloned() }.unwrap();
                let candidate = SourceCfg { id: id.clone(), name: if name.is_empty() { old.name.clone() } else { name.clone() }, m3u_url: m3u, epg_url: epg };
                let unchanged = candidate.m3u_url == old.m3u_url && candidate.epg_url == old.epg_url;
                let ss = get_status(&inner, &id);
                let raw_path = source_dir(&inner, &id).join("source.m3u");
                let mut epg_err = String::new();
                if !(unchanged && ss.m3u.ok && raw_path.exists()) {
                    let r = refresh_one_source(&backend, &candidate, "save", true)?;
                    epg_err = r.epg_error.unwrap_or_default();
                }
                {
                    let mut st = lock(&inner.state);
                    if let Some(slot) = st.config.sources.iter_mut().find(|s| s.id == id) { *slot = candidate; }
                }
                write_config(&inner).map_err(|e| ApiError::new(500, e))?;
                let ss2 = get_status(&inner, &id);
                if epg_err.is_empty() && !ss2.epg.ok { epg_err = ss2.epg.error.clone().unwrap_or_default(); }
                let active = { lock(&inner.state).config.active_source_id == id };
                let mut state = state_with_ok(&backend);
                if let Some(o) = state.as_object_mut() {
                    o.insert("sourceId".into(), json!(id));
                    o.insert("active".into(), json!(active));
                    o.insert("note".into(), json!(if epg_err.is_empty() { String::new() } else { format!("播放源已保存，但 EPG 暂未获取成功：{epg_err}") }));
                }
                Ok(state)
            });
            match result {
                Ok(v) => { respond_ok_json(req, v); }
                Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
            }
            return true;
        }

        if action.is_empty() && method == "DELETE" {
            if !exists { respond_json(req, 404, &json!({"ok": false, "error": "播放源不存在"})); return true; }
            let result = backend.with_busy(|| -> Result<Value, ApiError> {
                let _g = lock(&inner.op_lock);
                let removed = {
                    let mut st = lock(&inner.state);
                    match st.config.sources.iter().position(|s| s.id == id) {
                        Some(idx) => st.config.sources.remove(idx),
                        None => return Err(ApiError::new(404, "播放源不存在")),
                    }
                };
                lock(&inner.state).statuses.remove(&removed.id);
                let _ = fs::remove_dir_all(source_dir(&inner, &removed.id));
                let active_now = { lock(&inner.state).config.active_source_id == removed.id };
                let mut switched_to = String::new();
                if active_now {
                    let next = { lock(&inner.state).config.sources.first().cloned() };
                    {
                        let mut st = lock(&inner.state);
                        st.config.active_source_id.clear();
                    }
                    if let Some(next_src) = next {
                        if api_activate_source(&backend, &next_src.id, false).is_ok() { switched_to = next_src.id.clone(); }
                    }
                }
                write_config(&inner).map_err(|e| ApiError::new(500, e))?;
                persist_status(&inner);
                let active_id = { lock(&inner.state).config.active_source_id.clone() };
                let mut state = state_with_ok(&backend);
                if let Some(o) = state.as_object_mut() { o.insert("activeSourceId".into(), json!(active_id)); o.insert("switchedTo".into(), json!(switched_to)); }
                Ok(state)
            });
            match result {
                Ok(v) => { respond_ok_json(req, v); }
                Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
            }
            return true;
        }

        if action == "activate" && method == "POST" {
            let _ = read_json_body(&mut req);
            if !exists { respond_json(req, 404, &json!({"ok": false, "error": "播放源不存在"})); return true; }
            let result = backend.with_busy(|| {
                let _g = lock(&inner.op_lock);
                api_activate_source(&backend, &id, false)
            });
            match result {
                Ok(v) => { respond_ok_json(req, v); }
                Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
            }
            return true;
        }

        if action == "refresh" && method == "POST" {
            if !exists { respond_json(req, 404, &json!({"ok": false, "error": "播放源不存在"})); return true; }
            let result = backend.with_busy(|| -> Result<Value, ApiError> {
                let _g = lock(&inner.op_lock);
                let src = { lock(&inner.state).config.sources.iter().find(|s| s.id == id).cloned() }.ok_or_else(|| ApiError::new(404, "播放源不存在"))?;
                let r = refresh_one_source(&backend, &src, "manual", false)?;
                let ss = get_status(&inner, &id);
                if !r.ok {
                    let mut state = public_state(&backend);
                    if let Some(o) = state.as_object_mut() {
                        o.insert("ok".into(), json!(false));
                        o.insert("error".into(), json!(r.m3u_error.unwrap_or_else(|| ss.m3u.error.clone().unwrap_or_else(|| "刷新失败".into()))));
                    }
                    return Ok(state);
                }
                let epg_err = r.epg_error.or_else(|| if !ss.epg.ok { ss.epg.error.clone() } else { None }).unwrap_or_default();
                let mut state = state_with_ok(&backend);
                if let Some(o) = state.as_object_mut() {
                    o.insert("sourceId".into(), json!(id));
                    o.insert("note".into(), json!(if epg_err.is_empty() { "源已刷新".to_string() } else { format!("播放列表已更新，但 EPG 暂未获取成功：{epg_err}") }));
                }
                Ok(state)
            });
            match result {
                Ok(v) => {
                    let ok = v.get("ok").and_then(|x| x.as_bool()).unwrap_or(true);
                    respond_json(req, if ok { 200 } else { 422 }, &v);
                }
                Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
            }
            return true;
        }

        respond_json(req, 405, &json!({"ok": false, "error": "不支持的请求方法"}));
        return true;
    }

    if pathname == "/api/settings" && method == "POST" {
        let Some(body) = read_json_body(&mut req) else { respond_json(req, 400, &json!({"ok": false, "error": "请求格式错误"})); return true; };
        let (cur_refresh, cur_rtsp, cur_web) = {
            let st = lock(&inner.state);
            (st.config.refresh_minutes, st.config.rtsp_catchup, inner.current_port.load(Ordering::Relaxed))
        };
        let next_refresh = match body.get("refreshMinutes") {
            None => cur_refresh,
            Some(v) => v.as_i64().or_else(|| v.as_str().and_then(|s| s.trim().parse().ok())).unwrap_or(999999),
        };
        if !ALLOWED_REFRESH.contains(&next_refresh) {
            respond_json(req, 422, &json!({"ok": false, "error": "自动刷新间隔无效"}));
            return true;
        }
        let next_rtsp = body.get("rtspCatchup").and_then(|x| x.as_bool()).unwrap_or(cur_rtsp);
        let rtsp_changed = next_rtsp != cur_rtsp;

        let mut new_port = cur_web;
        if let Some(wp) = body.get("webPort") {
            let s = match wp { Value::Null => String::new(), Value::String(s) => s.trim().to_string(), other => other.to_string() };
            if !s.is_empty() {
                match s.parse::<u16>() {
                    Ok(p) if (1024..=65535).contains(&p) => new_port = p,
                    _ => { respond_json(req, 422, &json!({"ok": false, "error": "端口必须是 1024-65535 之间的整数"})); return true; }
                }
            }
        }

        // 校验端口
        if new_port != cur_web {
            if new_port == inner.engine.port {
                respond_json(req, 422, &json!({"ok": false, "error": format!("端口 {new_port} 被内部引擎占用，请换一个")}));
                return true;
            }
            if !port_is_free(new_port) {
                respond_json(req, 422, &json!({"ok": false, "error": format!("端口 {new_port} 已被其他程序占用")}));
                return true;
            }
        }

        if rtsp_changed {
            backend.with_busy(|| {
                let _g = lock(&inner.op_lock);
                {
                    let mut st = lock(&inner.state);
                    st.config.rtsp_catchup = next_rtsp;
                }
                let sources = { lock(&inner.state).config.sources.clone() };
                for src in &sources {
                    if let Err(e) = refresh_one_source(&backend, src, "settings", false) {
                        append_log(&inner.var_dir, &format!("refresh after settings change failed [{}]: {}", src.id, e.message));
                    }
                }
            });
        }

        if new_port != cur_web {
            let old_port = cur_web;
            {
                let mut st = lock(&inner.state);
                st.config.refresh_minutes = next_refresh;
                st.config.web_port = new_port as i64;
                st.config.rtsp_catchup = next_rtsp;
            }
            if let Err(e) = write_config(&inner) {
                respond_json(req, 500, &json!({"ok": false, "error": e}));
                return true;
            }
            let host = header_value(&req, "host").map(|h| h.split(':').next().unwrap_or("127.0.0.1").to_string()).unwrap_or_else(|| "127.0.0.1".into());
            let mut payload = state_with_ok(&backend);
            if let Some(o) = payload.as_object_mut() {
                o.insert("portChanged".into(), json!(true));
                o.insert("newPort".into(), json!(new_port));
                o.insert("oldPort".into(), json!(old_port));
                o.insert("url".into(), json!(format!("http://{host}:{new_port}/")));
                o.insert("note".into(), json!(format!("端口已从 {old_port} 改为 {new_port}，正在跳转到新地址...")));
            }
            respond_ok_json(req, payload);
            // 延迟切换监听
            let b = backend.clone();
            thread::spawn(move || {
                thread::sleep(Duration::from_millis(350));
                let new_server = match tiny_http::Server::http(("0.0.0.0", new_port)) {
                    Ok(s) => s,
                    Err(e) => {
                        append_log(&b.inner.var_dir, &format!("rebind failed, keeping old port {old_port}: {e}"));
                        let mut st = lock(&b.inner.state);
                        st.config.web_port = old_port as i64;
                        drop(st);
                        let _ = write_config(&b.inner);
                        return;
                    }
                };
                let new_stop = Arc::new(AtomicBool::new(false));
                {
                    let mut sf = lock(&b.inner.stop_flag);
                    (*sf).store(true, Ordering::Relaxed);
                    *sf = new_stop.clone();
                }
                b.inner.current_port.store(new_port, Ordering::Relaxed);
                spawn_server(new_server, b.clone(), new_stop);
                append_log(&b.inner.var_dir, &format!("web port changed: {old_port} -> {new_port}"));
            });
            return true;
        }

        {
            let mut st = lock(&inner.state);
            st.config.refresh_minutes = next_refresh;
            st.config.rtsp_catchup = next_rtsp;
        }
        if let Err(e) = write_config(&inner) {
            respond_json(req, 500, &json!({"ok": false, "error": e}));
            return true;
        }
        let mut payload = state_with_ok(&backend);
        if let Some(o) = payload.as_object_mut() {
            o.insert("portChanged".into(), json!(false));
            o.insert("note".into(), json!("服务设置已保存"));
        }
        respond_ok_json(req, payload);
        return true;
    }

    // ---- 旧版单源兼容接口 ----
    if pathname == "/api/source" && method == "GET" {
        let (cfg, active, ss) = {
            let st = lock(&inner.state);
            let active = st.config.sources.iter().find(|s| s.id == st.config.active_source_id).cloned();
            let ss = active.as_ref().and_then(|s| st.statuses.get(&s.id).cloned()).unwrap_or_default();
            (st.config.clone(), active, ss)
        };
        let state = state_with_ok(&backend);
        let body = json!({
            "ok": true,
            "config": {
                "m3uUrl": active.as_ref().map(|s| s.m3u_url.clone()).unwrap_or_default(),
                "epgUrl": active.as_ref().map(|s| s.epg_url.clone()).unwrap_or_default(),
                "refreshMinutes": cfg.refresh_minutes, "webPort": inner.current_port.load(Ordering::Relaxed),
                "activeSourceId": cfg.active_source_id, "sources": cfg.sources
            },
            "m3u": ss.m3u, "epg": ss.epg, "lastRefreshAt": ss.last_refresh_at, "lastRefreshReason": ss.last_refresh_reason,
            "busy": state.get("busy"), "engine": state.get("engine"),
            "sources": state.get("sources"), "activeSourceId": state.get("activeSourceId"), "accessUrls": state.get("accessUrls")
        });
        respond_json(req, 200, &body);
        return true;
    }
    if pathname == "/api/source" && method == "POST" {
        let Some(body) = read_json_body(&mut req) else { respond_json(req, 400, &json!({"ok": false, "error": "请求格式错误"})); return true; };
        let (name, m3u, epg) = match validate_source_input(&body) {
            Ok(v) => v, Err(e) => { respond_json(req, 422, &json!({"ok": false, "error": e})); return true; }
        };
        let result = backend.with_busy(|| -> Result<Value, ApiError> {
            let _g = lock(&inner.op_lock);
            let active = {
                let st = lock(&inner.state);
                st.config.sources.iter().find(|s| s.id == st.config.active_source_id).cloned()
            };
            if let Some(old) = active {
                let src = SourceCfg { id: old.id.clone(), name: if name.is_empty() { old.name.clone() } else { name.clone() }, m3u_url: m3u, epg_url: epg };
                let r = refresh_one_source(&backend, &src, "save", true)?;
                {
                    let mut st = lock(&inner.state);
                    if let Some(slot) = st.config.sources.iter_mut().find(|s| s.id == old.id) { *slot = src; }
                }
                write_config(&inner).map_err(|e| ApiError::new(500, e))?;
                let mut state = state_with_ok(&backend);
                if let Some(o) = state.as_object_mut() { o.insert("note".into(), json!(r.epg_error.map(|e| format!("配置已保存，但 EPG 暂未获取成功：{e}")).unwrap_or_default())); }
                Ok(state)
            } else {
                let used: HashSet<String> = lock(&inner.state).config.sources.iter().map(|s| s.id.clone()).collect();
                let id = gen_source_id(&used);
                let src = SourceCfg { id: id.clone(), name: clean_name(if name.is_empty() { "默认播放源" } else { &name }, &m3u), m3u_url: m3u, epg_url: epg };
                let r = refresh_one_source(&backend, &src, "save", true)?;
                {
                    let mut st = lock(&inner.state);
                    st.config.sources.push(src);
                    st.config.active_source_id = id;
                }
                write_config(&inner).map_err(|e| ApiError::new(500, e))?;
                let mut state = state_with_ok(&backend);
                if let Some(o) = state.as_object_mut() { o.insert("note".into(), json!(r.epg_error.map(|e| format!("配置已保存，但 EPG 暂未获取成功：{e}")).unwrap_or_default())); }
                Ok(state)
            }
        });
        match result {
            Ok(v) => { respond_ok_json(req, v); }
            Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
        }
        return true;
    }
    if pathname == "/api/refresh" && method == "POST" {
        let active = {
            let st = lock(&inner.state);
            st.config.sources.iter().find(|s| s.id == st.config.active_source_id).cloned()
        };
        let Some(src) = active else { respond_json(req, 422, &json!({"ok": false, "error": "尚未配置 M3U 地址"})); return true; };
        let result = backend.with_busy(|| -> Result<Value, ApiError> {
            let _g = lock(&inner.op_lock);
            let r = refresh_one_source(&backend, &src, "manual", false)?;
            let ss = get_status(&inner, &src.id);
            if !r.ok {
                let mut state = public_state(&backend);
                if let Some(o) = state.as_object_mut() {
                    o.insert("ok".into(), json!(false));
                    o.insert("error".into(), json!(r.m3u_error.unwrap_or_else(|| ss.m3u.error.clone().unwrap_or_else(|| "刷新失败".into()))));
                }
                return Ok(state);
            }
            let epg_err = r.epg_error.or_else(|| if !ss.epg.ok { ss.epg.error.clone() } else { None }).unwrap_or_default();
            let mut state = state_with_ok(&backend);
            if let Some(o) = state.as_object_mut() {
                o.insert("note".into(), json!(if epg_err.is_empty() { "源已刷新".to_string() } else { format!("播放列表已更新，但 EPG 暂未获取成功：{epg_err}") }));
            }
            Ok(state)
        });
        match result {
            Ok(v) => {
                let ok = v.get("ok").and_then(|x| x.as_bool()).unwrap_or(true);
                respond_json(req, if ok { 200 } else { 422 }, &v);
            }
            Err(e) => { respond_json(req, e.status, &json!({"ok": false, "error": e.message})); }
        }
        return true;
    }

    respond_json(req, 404, &json!({"ok": false, "error": "接口不存在"}));
    true
}

/* ------------------------------------------------------------------ */
/* 请求入口                                                            */
/* ------------------------------------------------------------------ */

fn handle_request(backend: Backend, mut req: Request) {
    let raw_url = req.url().to_string();
    let parsed_url = Url::parse(&format!("http://localhost{raw_url}")).ok();
    let pathname = parsed_url.as_ref().map(|u| u.path().to_string()).unwrap_or_else(|| raw_url.split('?').next().unwrap_or("/").to_string());
    let query = parsed_url.as_ref().and_then(|u| u.query()).unwrap_or("").to_string();
    let method = req.method().as_str().to_uppercase();

    if pathname.starts_with("/api/") {
        handle_api(req, backend, &pathname);
        return;
    }
    handle_non_api(req, backend, &pathname, &query, &method);
}

fn handle_non_api(mut req: Request, backend: Backend, pathname: &str, query: &str, method: &str) {
    if method != "GET" && method != "HEAD" {
        let headers = vec![Header::from_bytes("Allow", "GET, HEAD".as_bytes()).unwrap()];
        let _ = req.respond(Response::new(StatusCode(405), headers, Cursor::new(Vec::<u8>::new()), Some(0), None));
        return;
    }
    if pathname == "/player.webmanifest" || pathname == "/manifest.webmanifest" {
        let manifest = json!({
            "name": "IPTV 网页播放器", "short_name": "网页播放器",
            "description": "多源 IPTV 网页直播播放器（Windows 桌面版）",
            "start_url": "/", "scope": "/", "display": "standalone",
            "background_color": "#050b18", "theme_color": "#0891b2",
            "icons": [
                {"src": "/assets/icon-192.png", "sizes": "192x192", "type": "image/png", "purpose": "any"},
                {"src": "/assets/icon-512.png", "sizes": "512x512", "type": "image/png", "purpose": "any"}
            ]
        });
        let _ = respond_raw(req, 200, "application/manifest+json; charset=utf-8", manifest.to_string().into_bytes(), "no-cache");
        return;
    }
    if pathname == "/favicon.ico" {
        let headers = vec![Header::from_bytes("Location", "/assets/icon-192.png".as_bytes()).unwrap()];
        let _ = req.respond(Response::new(StatusCode(302), headers, Cursor::new(Vec::<u8>::new()), Some(0), None));
        return;
    }
    if pathname == "/status" || pathname == "/status/" || pathname == "/status.html" {
        serve_status_page(req, &backend);
        return;
    }
    let query_pairs: Vec<(String, String)> = parsed_query_pairs(query);
    let playseek = query_pairs.iter().find(|(k, _)| k == "playseek").map(|(_, v)| v.clone());

    if let Some(token_raw) = pathname.strip_prefix(HP_PREFIX) {
        let token = percent_encoding::percent_decode_str(token_raw).decode_utf8().map(|s| s.into_owned()).unwrap_or_else(|_| token_raw.to_string());
        let mut target = decode_b64url(&token);
        if let Some(seek) = &playseek {
            if !seek.is_empty() && is_http_url(&target) {
                target.push(if target.contains('?') { '&' } else { '?' });
                target.push_str("playseek=");
                target.push_str(&urlencode_component(seek));
            }
        }
        proxy_http_stream(req, backend, target);
        return;
    }
    if let Some(token_raw) = pathname.strip_prefix(STREAM_PREFIX) {
        let token = percent_encoding::percent_decode_str(token_raw).decode_utf8().map(|s| s.into_owned()).unwrap_or_else(|_| token_raw.to_string());
        handle_stream(req, backend, &token, playseek.as_deref(), if query.is_empty() { None } else { Some(query) });
        return;
    }
    if pathname == "/playlist.m3u" {
        serve_playlist(req, &backend);
        return;
    }
    if pathname == "/epg.xml" || pathname == "/epg.xml.gz" {
        serve_active_epg(req, &backend);
        return;
    }
    serve_static(req, &backend, pathname);
}

fn parsed_query_pairs(query: &str) -> Vec<(String, String)> {
    url::form_urlencoded::parse(query.as_bytes()).into_owned().collect()
}

/// 已知 API 路径判断（避免 Request 被提前移动后无法继续使用）
pub fn is_known_api(method: &str, pathname: &str) -> bool {
    let m = method.to_uppercase();
    if pathname == "/api/health" || pathname == "/api/source" || pathname == "/api/refresh" {
        return true;
    }
    if pathname == "/api/sources" || pathname == "/api/settings" {
        return true;
    }
    if pathname.starts_with("/api/sources/") {
        let rest = &pathname["/api/sources/".len()..];
        let (id, action) = match rest.split_once('/') { Some((a, b)) => (a, b), None => (rest, "") };
        if id.len() >= 4 && id.len() <= 40 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            if action.is_empty() && (m == "PUT" || m == "DELETE") { return true; }
            if (action == "activate" || action == "refresh") && m == "POST" { return true; }
        }
    }
    false
}
