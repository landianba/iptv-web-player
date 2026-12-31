//! IPTV Desktop Player (Rust + WebView2)
//! 用 Rust 重构 Windows 桌面播放器：去掉 Electron/Node 运行时与自解压壳，
//! 原生窗口 + WebView2 渲染现有播放器界面，Rust 线程直接提供后端服务与低延迟流代理。

#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]

mod backend;
mod m3u;

use backend::{append_log, Backend};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::atomic::Ordering;
use std::thread;
use std::time::{Duration, Instant};
use tao::dpi::{LogicalPosition, LogicalSize};
use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::window::{Fullscreen, Window, WindowBuilder, WindowId};
use tray_icon::menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use wry::{WebContext, WebView, WebViewBuilder};

const APP_TITLE: &str = concat!("IPTV 播放器 ", env!("CARGO_PKG_VERSION"));
const INIT_JS: &str = r#"(function () {
  try {
    var send = function (action) { try { window.ipc.postMessage(JSON.stringify({ action: action })); } catch (e) {} };
    window.__iptvSend = send;
    window.__iptvTogglePiP = async function () {
      var vids = Array.from(document.querySelectorAll('video'));
      var v = vids.find(function (x) { return !x.paused && !x.ended; }) || vids.find(function (x) { return x.readyState >= 2; }) || vids[0];
      if (!v) return 'no-video';
      try {
        if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return 'exit'; }
        if (!document.pictureInPictureEnabled || typeof v.requestPictureInPicture !== 'function') return 'unsupported';
        await v.requestPictureInPicture();
        return 'enter';
      } catch (err) { return 'error:' + (err && err.message ? err.message : String(err)); }
    };
    document.addEventListener('keydown', function (e) {
      var key = String(e.key || '').toLowerCase();
      var ctrl = e.ctrlKey || e.metaKey;
      var shift = e.shiftKey;
      var alt = e.altKey;
      if (key === 'f11' || (alt && key === 'enter')) { e.preventDefault(); send('fullscreen'); return; }
      if (key === 'escape') { send('escape'); return; }
      if (key === 'f12') { e.preventDefault(); send('devtools'); return; }
      if (key === 'f5' || (ctrl && !shift && key === 'r')) { e.preventDefault(); send('reload'); return; }
      if (ctrl && shift && key === 'n') { e.preventDefault(); send('new-window'); return; }
      if (ctrl && shift && key === 't') { e.preventDefault(); send('always-on-top'); return; }
      if (ctrl && shift && key === 'p') { e.preventDefault(); send('pip'); return; }
      if (ctrl && key === 'w') { e.preventDefault(); send('close'); return; }
      if (ctrl && !shift && key === 'q') { e.preventDefault(); send('quit'); return; }
      if (ctrl && (key === '=' || key === '+')) { e.preventDefault(); send('zoom-in'); return; }
      if (ctrl && key === '-') { e.preventDefault(); send('zoom-out'); return; }
      if (ctrl && key === '0') { e.preventDefault(); send('zoom-reset'); return; }
    }, true);
  } catch (e) {}
})();"#;

const PIP_SCRIPT: &str = r#"(async () => {
  const vids = Array.from(document.querySelectorAll('video'));
  const v = vids.find((x) => !x.paused && !x.ended) || vids.find((x) => x.readyState >= 2) || vids[0];
  if (!v) return 'no-video';
  try {
    if (document.pictureInPictureElement) { await document.exitPictureInPicture(); return 'exit'; }
    if (!document.pictureInPictureEnabled || typeof v.requestPictureInPicture !== 'function') return 'unsupported';
    await v.requestPictureInPicture();
    return 'enter';
  } catch (err) { return 'error:' + (err && err.message ? err.message : String(err)); }
})()"#;

#[derive(Debug, Clone)]
enum UserEvent {
    Ipc(String),
    Menu(String),
    TrayShow,
    Wake,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct WindowState {
    width: f64,
    height: f64,
    x: Option<f64>,
    y: Option<f64>,
    maximized: bool,
    always_on_top: bool,
    tray_on_close: bool,
    zoom: f64,
}

impl Default for WindowState {
    fn default() -> Self {
        Self { width: 1440.0, height: 900.0, x: None, y: None, maximized: false, always_on_top: false, tray_on_close: false, zoom: 1.0 }
    }
}

fn load_window_state(path: &PathBuf) -> WindowState {
    let mut st: WindowState = fs::read_to_string(path).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    if !(0.5..=3.0).contains(&st.zoom) { st.zoom = 1.0; }
    st.width = st.width.clamp(1024.0, 3840.0);
    st.height = st.height.clamp(640.0, 2160.0);
    st
}

fn save_window_state(path: &PathBuf, app: &App) {
    let Some(entry) = app.Windows.iter().find(|w| w.is_main) else { return; };
    let mut st = app.state.clone();
    let win = &entry.window;
    let scale = win.scale_factor();
    if win.fullscreen().is_none() {
        st.maximized = win.is_maximized();
        if !win.is_maximized() && !win.is_minimized() {
            let size = win.inner_size().to_logical::<f64>(scale);
            st.width = size.width;
            st.height = size.height;
            if let Ok(pos) = win.outer_position() {
                let p = pos.to_logical::<f64>(scale);
                st.x = Some(p.x);
                st.y = Some(p.y);
            }
        }
    }
    if let Ok(text) = serde_json::to_string_pretty(&st) {
        let _ = fs::write(path, text);
    }
}

fn data_dir() -> PathBuf {
    if let Ok(v) = std::env::var("IPTVWP_VAR") {
        if !v.trim().is_empty() { return PathBuf::from(v); }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                return PathBuf::from(home).join("Library").join("Application Support").join("IPTVWebPlayer");
            }
        }
    }
    if let Ok(v) = std::env::var("LOCALAPPDATA") {
        if !v.trim().is_empty() { return PathBuf::from(v).join("IPTVWebPlayer"); }
    }
    PathBuf::from("IPTVWebPlayer")
}

fn is_app_url(url: &str) -> bool {
    if let Ok(u) = url::Url::parse(url) {
        if u.scheme() == "http" || u.scheme() == "https" {
            return matches!(u.host_str(), Some("127.0.0.1") | Some("localhost") | Some("[::1]"));
        }
    }
    url.starts_with("file://")
}

fn open_external(url: &str) {
    if !(url.starts_with("http://") || url.starts_with("https://")) { return; }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("cmd.exe")
            .args(["/c", "start", "", url])
            .creation_flags(0x08000000)
            .spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(url).spawn();
    }
}

fn open_folder(path: &PathBuf) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("explorer.exe").arg(path).creation_flags(0x08000000).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(path).spawn();
    }
}

struct WinEntry {
    window: Window,
    webview: WebView,
    is_main: bool,
}

struct App {
    Windows: Vec<WinEntry>,
    main_id: WindowId,
    active_id: Option<WindowId>,
    state: WindowState,
    state_path: PathBuf,
    data_dir: PathBuf,
    app_url: String,
    backend: Backend,
    last_save: Instant,
    proxy: EventLoopProxy<UserEvent>,
    tray: Option<TrayIcon>,
    tray_top: Option<CheckMenuItem>,
    tray_close: Option<CheckMenuItem>,
    mac_menu: Option<Menu>,
    closing: bool,
}

impl App {
    fn active_index(&self) -> usize {
        if let Some(id) = self.active_id {
            if let Some(i) = self.Windows.iter().position(|w| w.window.id() == id) { return i; }
        }
        self.Windows.iter().position(|w| w.window.id() == self.main_id).unwrap_or(0)
    }

    fn desktop_log(&self, msg: &str) {
        append_log(&self.data_dir, &format!("[desktop] {msg}"));
    }

    fn show_main_window(&mut self) {
        if let Some(entry) = self.Windows.iter().find(|w| w.is_main) {
            entry.window.set_visible(true);
            entry.window.set_minimized(false);
            entry.window.set_focus();
            self.active_id = Some(entry.window.id());
        }
    }

    fn hide_main_window(&mut self) {
        if let Some(entry) = self.Windows.iter().find(|w| w.is_main) {
            entry.window.set_visible(false);
        }
    }

    fn toggle_show_main(&mut self) {
        let visible = self.Windows.iter().find(|w| w.is_main).map(|w| w.window.is_visible()).unwrap_or(false);
        let minimized = self.Windows.iter().find(|w| w.is_main).map(|w| w.window.is_minimized()).unwrap_or(false);
        if visible && !minimized { self.hide_main_window(); } else { self.show_main_window(); }
    }

    fn sync_tray_checks(&mut self) {
        if let Some(item) = &self.tray_top {
            item.set_checked(self.Windows.iter().find(|w| w.is_main).map(|w| w.window.is_always_on_top()).unwrap_or(self.state.always_on_top));
        }
        if let Some(item) = &self.tray_close {
            item.set_checked(self.state.tray_on_close);
        }
    }

    fn handle_menu(&mut self, id: &str, target: &EventLoopWindowTarget<UserEvent>, web_ctx: &mut WebContext, control_flow: &mut ControlFlow) {
        match id {
            "tray-show" => self.toggle_show_main(),
            "tray-new" => {
                self.show_main_window();
                match create_window(target, &self.proxy.clone(), &self.app_url.clone(), false, &self.state, web_ctx) {
                    Ok(entry) => {
                        self.active_id = Some(entry.window.id());
                        self.Windows.push(entry);
                    }
                    Err(e) => self.desktop_log(&format!("tray new window failed: {e}")),
                }
            }
            "tray-fullscreen" => {
                self.show_main_window();
                self.active_id = Some(self.main_id);
                self.toggle_fullscreen();
            }
            "tray-top" => {
                let i = self.active_index();
                if let Some(entry) = self.Windows.get(i) {
                    if entry.is_main || self.active_id.is_none() { self.active_id = Some(self.main_id); }
                }
                self.toggle_always_on_top();
                // 同步主窗口置顶状态到菜单勾选与持久化状态
                if let Some(entry) = self.Windows.iter().find(|w| w.is_main) {
                    self.state.always_on_top = entry.window.is_always_on_top();
                }
                self.sync_tray_checks();
            }
            "tray-pip" => {
                self.show_main_window();
                self.active_id = Some(self.main_id);
                self.toggle_pip();
            }
            "tray-copy" => {
                let url = self.backend.access_url();
                set_clipboard(&url);
                self.desktop_log(&format!("copied local url: {url}"));
            }
            "tray-browser" => open_external(&self.app_url),
            "tray-data" => open_folder(&self.data_dir),
            "tray-close" => {
                self.state.tray_on_close = !self.state.tray_on_close;
                self.sync_tray_checks();
                self.desktop_log(&format!("trayOnClose: {}", self.state.tray_on_close));
            }
            "tray-quit" => self.cleanup_and_exit(control_flow, "tray-quit"),
            "menu-reload" => self.reload(),
            _ => {}
        }
    }
    fn cleanup_and_exit(&mut self, control_flow: &mut ControlFlow, reason: &str) {
        if self.closing { *control_flow = ControlFlow::Exit; return; }
        self.closing = true;
        self.desktop_log(&format!("closing: {reason}"));
        save_window_state(&self.state_path, self);
        self.backend.shutdown();
        *control_flow = ControlFlow::Exit;
    }

    fn toggle_fullscreen(&mut self) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            let win = &entry.window;
            let entering = win.fullscreen().is_none();
            if entering {
                win.set_fullscreen(Some(Fullscreen::Borderless(None)));
            } else {
                win.set_fullscreen(None);
            }
            self.desktop_log(&format!("fullscreen: {}", if entering { "enter" } else { "exit" }));
            if !entering { self.last_save = Instant::now() - Duration::from_secs(2); }
        }
    }

    fn exit_fullscreen(&mut self) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            if entry.window.fullscreen().is_some() {
                entry.window.set_fullscreen(None);
                self.desktop_log("fullscreen: exit (Esc)");
                self.last_save = Instant::now() - Duration::from_secs(2);
            }
        }
    }

    fn toggle_always_on_top(&mut self) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            let next = !entry.window.is_always_on_top();
            entry.window.set_always_on_top(next);
            if entry.is_main { self.state.always_on_top = next; }
            self.desktop_log(&format!("alwaysOnTop: {next}"));
        }
        self.sync_tray_checks();
    }

    fn toggle_pip(&mut self) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            let _ = entry.webview.evaluate_script(PIP_SCRIPT);
            self.desktop_log("pictureInPicture: requested");
        }
    }

    fn reload(&mut self) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            let _ = entry.webview.reload();
            self.desktop_log("reload");
        }
    }

    fn devtools(&mut self) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            entry.webview.open_devtools();
            self.desktop_log("devtools opened");
        }
    }

    fn adjust_zoom(&mut self, delta: Option<f64>) {
        let next = match delta {
            Some(d) => ((self.state.zoom + d) * 10.0).round() / 10.0,
            None => 1.0,
        };
        let next = next.clamp(0.5, 3.0);
        self.state.zoom = next;
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            let _ = entry.webview.zoom(next);
            self.desktop_log(&format!("zoom: {next}"));
        }
    }

    fn close_active_window(&mut self, control_flow: &mut ControlFlow) {
        let i = self.active_index();
        if let Some(entry) = self.Windows.get(i) {
            if entry.is_main {
                self.request_close_main(control_flow);
            } else {
                let mut e = self.Windows.remove(i);
                e.window.set_visible(false);
                drop(e.webview);
                drop(e.window);
            }
        }
    }

    fn request_close_main(&mut self, control_flow: &mut ControlFlow) {
        if self.tray.is_some() && self.state.tray_on_close {
            self.hide_main_window();
            self.desktop_log("minimized to tray on close");
            save_window_state(&self.state_path, self);
        } else {
            self.cleanup_and_exit(control_flow, "window-close");
        }
    }

    fn handle_ipc(&mut self, raw: &str, target: &EventLoopWindowTarget<UserEvent>, web_ctx: &mut WebContext, control_flow: &mut ControlFlow) {
        let v: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
        let action = v.get("action").and_then(|x| x.as_str()).unwrap_or("");
        match action {
            "fullscreen" => self.toggle_fullscreen(),
            "escape" => self.exit_fullscreen(),
            "always-on-top" => self.toggle_always_on_top(),
            "pip" => self.toggle_pip(),
            "reload" => self.reload(),
            "devtools" => self.devtools(),
            "zoom-in" => self.adjust_zoom(Some(0.1)),
            "zoom-out" => self.adjust_zoom(Some(-0.1)),
            "zoom-reset" => self.adjust_zoom(None),
            "new-window" => {
                match create_window(target, &self.proxy.clone(), &self.app_url.clone(), false, &self.state, web_ctx) {
                    Ok(entry) => {
                        self.active_id = Some(entry.window.id());
                        self.Windows.push(entry);
                        self.desktop_log(&format!("new window opened, total={}", self.Windows.len()));
                    }
                    Err(e) => self.desktop_log(&format!("new window failed: {e}")),
                }
            }
            "close" => self.close_active_window(control_flow),
            "open-data-dir" => open_folder(&self.data_dir),
            "copy-local" => {
                let text = self.app_url.clone();
                set_clipboard(&text);
            }
            "quit" => self.cleanup_and_exit(control_flow, "ipc-quit"),
            _ => {}
        }
    }
}

fn create_window(
    target: &EventLoopWindowTarget<UserEvent>,
    proxy: &EventLoopProxy<UserEvent>,
    app_url: &str,
    is_main: bool,
    state: &WindowState,
    web_ctx: &mut WebContext,
) -> Result<WinEntry, String> {
    let mut wb = WindowBuilder::new()
        .with_title(APP_TITLE)
        .with_min_inner_size(LogicalSize::new(1024.0, 640.0));
    if is_main {
        wb = wb.with_inner_size(LogicalSize::new(state.width, state.height));
        if let (Some(x), Some(y)) = (state.x, state.y) {
            if (-10000.0..=10000.0).contains(&x) && (-10000.0..=10000.0).contains(&y) {
                wb = wb.with_position(LogicalPosition::new(x, y));
            }
        }
        if state.maximized { wb = wb.with_maximized(true); }
        if state.always_on_top { wb = wb.with_always_on_top(true); }
    } else {
        wb = wb.with_inner_size(LogicalSize::new(1280.0, 800.0));
    }
    let window = wb.build(target).map_err(|e| e.to_string())?;

    let p = proxy.clone();
    let webview = WebViewBuilder::new_with_web_context(web_ctx)
        .with_url(app_url)
        .with_background_color((5, 11, 24, 255))
        .with_devtools(true)
        .with_autoplay(true)
        .with_initialization_script(INIT_JS)
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = p.send_event(UserEvent::Ipc(req.body().clone()));
        })
        .with_navigation_handler(|url: String| {
            if is_app_url(&url) { true } else { open_external(&url); false }
        })
        .build(&window)
        .map_err(|e| e.to_string())?;
    if is_main && (state.zoom - 1.0).abs() > 0.001 {
        let _ = webview.zoom(state.zoom);
    }
    Ok(WinEntry { window, webview, is_main })
}
/* ---- Windows FFI: 单实例互斥量 / 剪贴板 ---- */
#[cfg(windows)]
mod winffi {
    use std::ffi::c_void;
    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateMutexW(lpMutexAttributes: *mut c_void, bInitialOwner: i32, lpName: *const u16) -> *mut c_void;
        pub fn GetLastError() -> u32;
        pub fn GlobalAlloc(uFlags: u32, dwBytes: usize) -> *mut c_void;
        pub fn GlobalLock(hMem: *mut c_void) -> *mut c_void;
        pub fn GlobalUnlock(hMem: *mut c_void) -> i32;
        pub fn CloseHandle(hObject: *mut c_void) -> i32;
    }
    #[link(name = "user32")]
    extern "system" {
        pub fn OpenClipboard(hWndNewOwner: *mut c_void) -> i32;
        pub fn EmptyClipboard() -> i32;
        pub fn SetClipboardData(uFormat: u32, hMem: *mut c_void) -> *mut c_void;
        pub fn CloseClipboard() -> i32;
        pub fn FindWindowW(lpClassName: *const u16, lpWindowName: *const u16) -> *mut c_void;
        pub fn ShowWindow(hWnd: *mut c_void, nCmdShow: i32) -> i32;
        pub fn SetForegroundWindow(hWnd: *mut c_void) -> i32;
    }
}

static mutEX_HANDLE: std::sync::atomic::AtomicPtr<std::ffi::c_void> = std::sync::atomic::AtomicPtr::new(std::ptr::null_mut());

#[cfg(target_os = "macos")]
static MAC_SINGLE_LISTENER: std::sync::Mutex<Option<std::os::unix::net::UnixListener>> = std::sync::Mutex::new(None);
#[cfg(target_os = "macos")]
const MAC_SINGLE_SOCK: &str = "/tmp/IPTVWebPlayerRustSingleInstanceV1.sock";

fn single_instance_guard() -> bool {
    #[cfg(windows)]
    {
        if std::env::var("IPTVWP_SINGLE_INSTANCE").ok().as_deref() == Some("0") { return true; }
        let name: Vec<u16> = "Local\\IPTVWebPlayerRustSingleInstanceV1".encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let h = winffi::CreateMutexW(std::ptr::null_mut(), 0, name.as_ptr());
            if h.is_null() { return true; }
            if winffi::GetLastError() == 183 {
                winffi::CloseHandle(h);
                // 尝试把已有主窗口带到前台
                let title: Vec<u16> = format!("{APP_TITLE}").encode_utf16().chain(std::iter::once(0)).collect();
                let hwnd = winffi::FindWindowW(std::ptr::null(), title.as_ptr());
                if !hwnd.is_null() {
                    winffi::ShowWindow(hwnd, 9);
                    winffi::SetForegroundWindow(hwnd);
                }
                return false;
            }
            mutEX_HANDLE.store(h, Ordering::SeqCst);
        }
    }
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        use std::os::unix::net::{UnixListener, UnixStream};
        if std::env::var("IPTVWP_SINGLE_INSTANCE").ok().as_deref() == Some("0") { return true; }
        let sock = std::env::var("IPTVWP_SINGLE_SOCK").unwrap_or_else(|_| MAC_SINGLE_SOCK.to_string());
        match UnixListener::bind(&sock) {
            Ok(listener) => {
                *MAC_SINGLE_LISTENER.lock().unwrap_or_else(|e| e.into_inner()) = Some(listener);
                return true;
            }
            Err(_) => {
                if let Ok(mut s) = UnixStream::connect(&sock) {
                    let _ = s.write_all(b"show");
                    return false;
                }
                // 残留 socket：清理后重新监听
                let _ = std::fs::remove_file(&sock);
                if let Ok(listener) = UnixListener::bind(&sock) {
                    *MAC_SINGLE_LISTENER.lock().unwrap_or_else(|e| e.into_inner()) = Some(listener);
                }
                return true;
            }
        }
    }
    true
}

#[allow(dead_code)]
fn set_clipboard(text: &str) {
    #[cfg(windows)]
    unsafe {
        if winffi::OpenClipboard(std::ptr::null_mut()) == 0 { return; }
        winffi::EmptyClipboard();
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * 2;
        let h = winffi::GlobalAlloc(0x0002, bytes);
        if !h.is_null() {
            let p = winffi::GlobalLock(h);
            if !p.is_null() {
                std::ptr::copy_nonoverlapping(wide.as_ptr() as *const u8, p as *mut u8, bytes);
                winffi::GlobalUnlock(h);
                winffi::SetClipboardData(13, h);
            }
        }
        winffi::CloseClipboard();
    }
    #[cfg(target_os = "macos")]
    {
        use std::io::Write;
        if let Ok(mut child) = std::process::Command::new("pbcopy")
            .stdin(std::process::Stdio::piped())
            .spawn()
        {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
            let _ = child.wait();
        }
    }
}

fn load_tray_icon() -> Option<Icon> {
    let bytes: &[u8] = include_bytes!("../assets/tray.png");
    let mut decoder = png::Decoder::new(std::io::Cursor::new(bytes));
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let mut buf = vec![0u8; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut buf).ok()?;
    if info.color_type != png::ColorType::Rgba {
        return None;
    }
    let rgba = buf[..info.buffer_size()].to_vec();
    Icon::from_rgba(rgba, info.width, info.height).ok()
}

fn build_macos_menu() -> Option<Menu> {
    #[cfg(target_os = "macos")]
    {
        use tray_icon::menu::{AboutMetadata, PredefinedMenuItem, Submenu};
        let app_m = Submenu::with_items(APP_TITLE, true, &[
            &PredefinedMenuItem::about(Some("关于 IPTV 播放器"), Some(AboutMetadata {
                name: Some(APP_TITLE.into()),
                version: Some("1.4.3".into()),
                short_version: Some("1.4.3".into()),
                copyright: Some("IPTV Web Player 1.4.3".into()),
                ..Default::default()
            })),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::services(None),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::hide(Some("隐藏 IPTV 播放器")),
            &PredefinedMenuItem::hide_others(Some("隐藏其他")),
            &PredefinedMenuItem::show_all(Some("全部显示")),
            &PredefinedMenuItem::separator(),
            &MenuItem::with_id("tray-quit", "退出 IPTV 播放器", true, Some("CmdOrCtrl+Q".parse().ok()?)),
        ]).ok()?;
        let play_m = Submenu::with_items("播放", true, &[
            &MenuItem::with_id("tray-show", "显示 / 隐藏窗口", true, None),
            &MenuItem::with_id("tray-new", "新建窗口", true, None),
            &MenuItem::with_id("tray-fullscreen", "切换全屏", true, None),
            &MenuItem::with_id("tray-pip", "画中画", true, None),
            &MenuItem::with_id("tray-top", "窗口置顶", true, None),
            &PredefinedMenuItem::separator(),
            &MenuItem::with_id("menu-reload", "刷新页面", true, Some("CmdOrCtrl+R".parse().ok()?)),
            &PredefinedMenuItem::separator(),
            &MenuItem::with_id("tray-copy", "复制局域网访问地址", true, None),
            &MenuItem::with_id("tray-browser", "在浏览器中打开", true, None),
            &MenuItem::with_id("tray-data", "打开数据目录", true, None),
        ]).ok()?;
        let edit_m = Submenu::with_items("编辑", true, &[
            &PredefinedMenuItem::undo(Some("撤销")),
            &PredefinedMenuItem::redo(Some("重做")),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::cut(Some("剪切")),
            &PredefinedMenuItem::copy(Some("拷贝")),
            &PredefinedMenuItem::paste(Some("粘贴")),
            &PredefinedMenuItem::delete(Some("删除")),
            &PredefinedMenuItem::select_all(Some("全选")),
        ]).ok()?;
        let win_m = Submenu::with_items("窗口", true, &[
            &PredefinedMenuItem::minimize(Some("最小化")),
            &PredefinedMenuItem::maximize(Some("缩放")),
            &PredefinedMenuItem::separator(),
            &PredefinedMenuItem::close_window(Some("关闭窗口")),
        ]).ok()?;
        let menu = Menu::new();
        menu.append_items(&[&app_m, &play_m, &edit_m, &win_m]).ok()?;
        menu.init_for_nsapp();
        Some(menu)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

fn build_tray(
    proxy: EventLoopProxy<UserEvent>,
    state: &WindowState,
) -> (Option<TrayIcon>, Option<CheckMenuItem>, Option<CheckMenuItem>) {
    let menu = Menu::new();
    let show = MenuItem::with_id("tray-show", "显示 / 隐藏窗口", true, None);
    let new_win = MenuItem::with_id("tray-new", "新建窗口", true, None);
    let fs = MenuItem::with_id("tray-fullscreen", "切换全屏", true, None);
    let top = CheckMenuItem::with_id("tray-top", "窗口置顶", true, state.always_on_top, None);
    let pip = MenuItem::with_id("tray-pip", "画中画", true, None);
    let copy = MenuItem::with_id("tray-copy", "复制局域网访问地址", true, None);
    let browser = MenuItem::with_id("tray-browser", "在浏览器中打开", true, None);
    let data = MenuItem::with_id("tray-data", "打开数据目录", true, None);
    let close = CheckMenuItem::with_id("tray-close", "关闭时最小化到托盘", true, state.tray_on_close, None);
    let quit = MenuItem::with_id("tray-quit", "退出", true, None);
    let sep1 = PredefinedMenuItem::separator();
    let sep2 = PredefinedMenuItem::separator();
    let sep3 = PredefinedMenuItem::separator();
    let _ = menu.append(&show);
    let _ = menu.append(&new_win);
    let _ = menu.append(&fs);
    let _ = menu.append(&top);
    let _ = menu.append(&pip);
    let _ = menu.append(&sep1);
    let _ = menu.append(&copy);
    let _ = menu.append(&browser);
    let _ = menu.append(&data);
    let _ = menu.append(&sep2);
    let _ = menu.append(&close);
    let _ = menu.append(&sep3);
    let _ = menu.append(&quit);

    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(std::sync::Arc::new(move |e: MenuEvent| {
        let id = e.id.0.clone();
        let _ = menu_proxy.send_event(UserEvent::Menu(id));
    })));
    TrayIconEvent::set_event_handler(Some(move |e: TrayIconEvent| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            let _ = proxy.send_event(UserEvent::TrayShow);
        }
    }));

    let mut builder = TrayIconBuilder::new()
        .with_id("iptv-main-tray")
        .with_tooltip("IPTV 播放器")
        .with_menu(Box::new(menu))
        .with_menu_on_left_click(false);
    if let Some(icon) = load_tray_icon() {
        builder = builder.with_icon(icon);
    }
    let tray = builder.build().ok();
    (tray, Some(top), Some(close))
}
fn main() {
    let args: Vec<String> = std::env::args().collect();
    let headless = args.iter().any(|a| a == "--headless");
    let var_dir = data_dir();
    let _ = fs::create_dir_all(&var_dir);

    // 记录 panic 到日志
    {
        let var = var_dir.clone();
        std::panic::set_hook(Box::new(move |info| {
            append_log(&var, &format!("PANIC: {info}"));
        }));
    }

    // 单实例检查必须早于后端启动：避免重复启动的第二个实例抢占下一个端口、改写配置或额外启动引擎
    if !headless && !single_instance_guard() {
        append_log(&var_dir, "[desktop] another instance is already running, focusing existing window");
        return;
    }

    let port_override = std::env::var("IPTVWP_PORT").ok().and_then(|s| s.trim().parse::<u16>().ok());
    let engine_override = std::env::var("IPTVWP_ENGINE_PORT").ok().and_then(|s| s.trim().parse::<u16>().ok());
    let backend = match Backend::start(var_dir.clone(), port_override, engine_override) {
        Ok(b) => b,
        Err(e) => {
            append_log(&var_dir, &format!("backend start failed: {e}"));
            return;
        }
    };
    let app_url = backend.url();
    append_log(&var_dir, &format!("[desktop] backend ready: {app_url}, rust pid={}", std::process::id()));

    if headless {
        append_log(&var_dir, &format!("[headless] listening on {app_url}"));
        loop { thread::sleep(Duration::from_secs(3600)); }
    }


    let state_path = var_dir.join("desktop-state.json");
    let state = load_window_state(&state_path);

    let event_loop: EventLoop<UserEvent> = EventLoopBuilder::with_user_event().build();
    let proxy = event_loop.create_proxy();
    #[cfg(target_os = "macos")]
    {
        if let Some(listener) = MAC_SINGLE_LISTENER.lock().unwrap_or_else(|e| e.into_inner()).take() {
            let wake_proxy = proxy.clone();
            thread::spawn(move || {
                use std::io::{Read, Write};
                for conn in listener.incoming() {
                    if let Ok(mut s) = conn {
                        let mut buf = [0u8; 16];
                        let _ = s.read(&mut buf);
                        let _ = s.write_all(b"ok");
                        let _ = wake_proxy.send_event(UserEvent::Wake);
                    }
                }
            });
        }
    }
    // 托盘移到事件循环 NewEvents(Init) 后再创建：macOS 必须在 applicationDidFinishLaunching 之后创建状态栏项
    let tray = None;
    let tray_top = None;
    let tray_close = None;
    let mut web_ctx = WebContext::new(Some(var_dir.join("webview2")));

    let webview_builder_proxy = proxy.clone();
    let url_for_main = app_url.clone();

    let window = {
        let mut wb = WindowBuilder::new()
            .with_title(APP_TITLE)
            .with_min_inner_size(LogicalSize::new(1024.0, 640.0))
            .with_inner_size(LogicalSize::new(state.width, state.height));
        if let (Some(x), Some(y)) = (state.x, state.y) {
            if (-10000.0..=10000.0).contains(&x) && (-10000.0..=10000.0).contains(&y) {
                wb = wb.with_position(LogicalPosition::new(x, y));
            }
        }
        if state.maximized { wb = wb.with_maximized(true); }
        if state.always_on_top { wb = wb.with_always_on_top(true); }
        wb.build(&event_loop).expect("create main window")
    };

    let init_script = INIT_JS.to_string();
    let webview = WebViewBuilder::new_with_web_context(&mut web_ctx)
        .with_url(&url_for_main)
        .with_background_color((5, 11, 24, 255))
        .with_devtools(true)
        .with_autoplay(true)
        .with_initialization_script(&init_script)
        .with_ipc_handler(move |req: wry::http::Request<String>| {
            let _ = webview_builder_proxy.send_event(UserEvent::Ipc(req.body().clone()));
        })
        .with_navigation_handler(|url: String| {
            if is_app_url(&url) { true } else { open_external(&url); false }
        })
        .build(&window)
        .expect("create main webview");
    if (state.zoom - 1.0).abs() > 0.001 { let _ = webview.zoom(state.zoom); }

    let main_id = window.id();
    let mut app = App {
        Windows: vec![WinEntry { window, webview, is_main: true }],
        main_id,
        active_id: Some(main_id),
        state,
        state_path,
        data_dir: var_dir.clone(),
        app_url,
        backend,
        last_save: Instant::now(),
        proxy,
        tray,
        tray_top,
        tray_close,
        mac_menu: None,
        closing: false,
    };
    let mut web_ctx_opt = Some(web_ctx);

    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        match event {
            Event::NewEvents(StartCause::Init) => {
                if app.tray.is_none() {
                    let p = app.proxy.clone();
                    let st = app.state.clone();
                    let (tray, tray_top, tray_close) = build_tray(p, &st);
                    app.tray = tray;
                    app.tray_top = tray_top;
                    app.tray_close = tray_close;
                    app.desktop_log(&format!("tray initialized (present={})", app.tray.is_some()));
                }
                if app.mac_menu.is_none() {
                    app.mac_menu = build_macos_menu();
                    app.desktop_log(&format!("mac menu initialized (present={})", app.mac_menu.is_some()));
                }
            }
            Event::UserEvent(UserEvent::Ipc(payload)) => {
                app.handle_ipc(&payload, target, web_ctx_opt.as_mut().unwrap(), control_flow);
            }
            Event::UserEvent(UserEvent::Menu(id)) => {
                app.handle_menu(&id, target, web_ctx_opt.as_mut().unwrap(), control_flow);
            }
            Event::UserEvent(UserEvent::TrayShow) => {
                app.toggle_show_main();
            }
            Event::UserEvent(UserEvent::Wake) => {
                app.show_main_window();
                app.active_id = Some(app.main_id);
            }
            Event::WindowEvent { window_id, event, .. } => {
                match event {
                    WindowEvent::CloseRequested => {
                        if app.closing { *control_flow = ControlFlow::Exit; return; }
                        if window_id == app.main_id {
                            app.active_id = Some(window_id);
                            app.request_close_main(control_flow);
                        } else {
                            if let Some(pos) = app.Windows.iter().position(|w| w.window.id() == window_id) {
                                let mut e = app.Windows.remove(pos);
                                e.window.set_visible(false);
                                drop(e.webview);
                                drop(e.window);
                                app.active_id = app.Windows.last().map(|w| w.window.id());
                            }
                            if app.Windows.is_empty() { app.cleanup_and_exit(control_flow, "all-windows-closed"); }
                        }
                    }
                    WindowEvent::Destroyed => {
                        if app.Windows.is_empty() { app.cleanup_and_exit(control_flow, "destroyed"); }
                    }
                    WindowEvent::Focused(true) => {
                        app.active_id = Some(window_id);
                    }
                    WindowEvent::Resized(_) | WindowEvent::Moved(_) => {
                        if window_id == app.main_id && app.last_save.elapsed() > Duration::from_millis(450) {
                            app.last_save = Instant::now();
                            save_window_state(&app.state_path, &app);
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    });
}

/* ---- 静态链接 WebView2LoaderStatic.lib（MSVC CRT 兼容桩，仅 Windows） ---- */
#[cfg(windows)]
mod win_msvc_stubs {
    #[no_mangle]
    pub static mut __security_cookie: u64 = 0x00002B99_2DDF_A232;
    #[no_mangle]
    pub extern "C" fn __security_check_cookie(_cookie: u64) {}
    #[no_mangle]
    pub static mut _Init_thread_epoch: i64 = i64::MAX;
    #[no_mangle]
    pub extern "C" fn _Init_thread_header(_guard: *mut u8) {}
    #[no_mangle]
    pub extern "C" fn _Init_thread_footer(_guard: *mut u8) {}
    extern "C" { fn malloc(size: usize) -> *mut u8; fn free(ptr: *mut u8); }
    #[no_mangle]
    #[export_name = "?nothrow@std@@3Unothrow_t@1@B"]
    pub static STD_NOTHROW: u8 = 0;
    #[no_mangle]
    #[export_name = "??2@YAPEAX_KAEBUnothrow_t@std@@@Z"]
    pub extern "C" fn msvc_new_nothrow(size: usize, _tag: *const u8) -> *mut u8 { unsafe { malloc(size) } }
    #[no_mangle]
    #[export_name = "??3@YAXPEAX_K@Z"]
    pub extern "C" fn msvc_delete(ptr: *mut u8, _size: usize) { unsafe { free(ptr) } }
}