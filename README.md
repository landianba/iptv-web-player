# IPTV Web Player

基于 [rtp2httpd](https://github.com/stackia/rtp2httpd) 3.19.0 的 Web UI / 流媒体内核与 [tvgate](https://github.com/qist/tvgate) 引擎构建的 IPTV 播放器，包含：

- **飞牛 fnOS 插件版（网页播放器）**：浏览器打开即用，可在界面中导入并管理多个 M3U 播放源与 EPG 节目单地址
- **Windows 桌面版**：Rust + WebView2 单文件 `.exe`，不依赖浏览器
- **macOS 桌面版**：Rust + WKWebView，支持 Apple Silicon

> **仓库说明（空壳源码库）**：本仓库只包含程序源码、构建脚本与必要的前端/引擎资源，**不包含任何真实播放链接、M3U 订阅地址、EPG 地址、频道数据、账号密码、服务器配置或打包产物**。首次安装/启动时播放源为空，请在播放器的「播放源」管理界面中填入你自己的合法源地址。

## 功能特性

- 多播放源管理：每个 M3U 源可独立命名（如「电信 IPTV」「移动 IPTV」），在播放界面顶部随时切换
- M3U 自动解析频道、分组与 `tvg-id` / `tvg-logo`；支持 http/https、HLS、rtp/udp 组播、rtsp 单播
- EPG 节目单导入（XMLTV / gzip）：支持频道匹配、时间线、当前/后续节目
- 电信单播 RTSP 自动注入 `playseek` 回看（`catchup="append"`），节目单已播节目可点击回看，支持进度控制与返回直播
- 内置 6 套主题配色，播放界面与设置界面可切换
- 播放优化：低延迟流代理、HLS 清单/分片改写、Worker 预热、MSE 会话复用与时间线接续、4K 快速切台
- 音频兼容：MP2 通过 WASM 转 FLAC；同一频道存在 AC-3 与 MP2 音轨时优先选可解码音轨
- 服务设置：在网页「播放源」管理页可设置访问端口、刷新间隔、回看开关，并可修改源名称与地址
- 飞牛插件 / Windows / macOS 共用同一套 Rust 后端与前端

## 目录结构

```text
.
├── ui/                              # 前端源码（Vite + React + TypeScript）
│   ├── src/                         # 播放器、节目单、主题、MSE 播放引擎
│   ├── public/                      # 静态图标
│   ├── player.html / status.html
│   └── vite.config.ts
├── fnos-webplayer/
│   └── fpk/                         # 飞牛 fnOS 插件源码
│       ├── manifest
│       ├── cmd/                     # 启停、安装/卸载/升级回调脚本
│       ├── config/                  # 权限配置
│       ├── i18n/                    # 中英文案与更新日志
│       ├── wizard/                  # 安装向导（M3U/EPG 均可留空）
│       └── app/
│           ├── server/server.mjs    # 本地服务：多源管理、缓存、引擎代理
│           ├── www/                 # 构建后的前端静态资源
│           └── bin/rtp2httpd        # 流媒体引擎（Linux x86_64）
├── windows/
│   └── rust/
│       ├── build-rust.ps1           # Windows 构建脚本
│       ├── build-macos.sh           # macOS 构建脚本
│       └── iptv-player/             # Rust 桌面播放器（Rust + WebView2/WKWebView）
│           ├── src/{main,backend,m3u}.rs
│           ├── assets/              # 图标、tvgate 引擎、前端 dist
│           ├── macos/               # Info.plist 与安装说明
│           └── app.rc               # Windows 图标与版本资源
├── third_party/                     # tvgate 许可证与第三方声明
└── LICENSE                          # GPL-2.0（沿用上游 rtp2httpd）
```

## 构建与使用

### 1. 前端

需要 Node.js 20+：

```bash
cd ui
npm ci
npm run build
```

构建产物在 `ui/dist/`。修改前端后可将其同步到桌面端与飞牛插件：

```bash
# Linux / macOS
rm -rf ../windows/rust/iptv-player/assets/www/*
cp -r dist/* ../windows/rust/iptv-player/assets/www/
rm -rf ../fnos-webplayer/fpk/app/www/*
cp -r dist/* ../fnos-webplayer/fpk/app/www/
```

```powershell
# Windows PowerShell
Get-ChildItem -LiteralPath "..\windows\rust\iptv-player\assets\www" -Force | Remove-Item -Recurse -Force
Copy-Item -Path "dist\*" -Destination "..\windows\rust\iptv-player\assets\www" -Recurse -Force
Get-ChildItem -LiteralPath "..\fnos-webplayer\fpk\app\www" -Force | Remove-Item -Recurse -Force
Copy-Item -Path "dist\*" -Destination "..\fnos-webplayer\fpk\app\www" -Recurse -Force
```

### 2. 飞牛 fnOS 插件

在装有 `fnpack` 的飞牛环境（或 Linux 构建机）中执行：

```bash
cd fnos-webplayer/fpk
fnpack build --nosign -d .
```

生成的 `iptv-webplayer.fpk` 可通过应用中心手动安装。安装向导中的 **M3U 播放列表地址**、**EPG 节目单地址** 均可留空；安装后访问插件的服务端口（默认 `5140`），在播放器右上角「播放源」中新增自己的源并命名，保存即可开始使用。

- 插件数据目录由 fnOS 分配（通常为 `/vol2/@appdata/iptv-webplayer/`），包含 `config.json`、各源的缓存文件与日志
- 如需查看服务状态：`http://<服务器地址>:<端口>/api/health`

### 3. Windows 桌面版

依赖：Rust GNU 工具链（`x86_64-pc-windows-gnu`）、w64devkit（提供 `windres` / `gcc`）以及 WebView2 运行库（Windows 11 通常已自带）。

需将 w64devkit 加入 `PATH`，或设置环境变量 `IPTV_W64DEVKIT` 指向 w64devkit 目录（其 `bin` 子目录包含 `windres.exe`）：

```powershell
$env:IPTV_W64DEVKIT = "C:\path\to\w64devkit"
cd windows\rust
.\build-rust.ps1
```

脚本会在 `windows/rust/iptv-player/target/release/IPTVPlayer.exe` 生成可执行文件并复制到根目录 `dist/IPTVPlayer.exe`。首次运行会在 `%LOCALAPPDATA%\IPTVWebPlayer` 生成空白数据目录（`config.json`、`sources/` 等），可通过环境变量 `IPTVWP_VAR` 指定其他数据目录。

### 4. macOS 桌面版

需要 macOS、Xcode Command Line Tools（`codesign`、`hdiutil`）和 Rust 工具链：

```bash
cd windows/rust
bash build-macos.sh
```

输出 `.app` 与 `.dmg` 到根目录 `dist/`。未做 Apple 公证（ad-hoc 签名），首次打开需在「应用程序」中右键 →「打开」。

## 播放源与数据

- 播放源配置与缓存只保存在运行时的数据目录中，不会写入代码仓库
- 添加 M3U 地址后，程序会拉取并解析频道；如 M3U 文件头未声明 EPG，可直接在源设置中填写自己的 EPG 地址
- 请仅使用你有权访问的合法直播源与 EPG 服务

## 版本

- 桌面播放器：`1.5.0`
- 飞牛插件：`1.5.0`

### 1.5.0 要点

- 同步上游 rtp2httpd 3.19.0 引擎与 Web UI 修复
- 回看改为单路连续流，减少跨节目切换与重连卡顿
- 直播切台、进入回看、回看切节目、手动/自动返回直播均支持双槽位无缝切换
- 回看卡顿看门狗、连续流失败自动回退分段回看、追到直播边缘自动切回直播
- 修复回看模式下的“返回直播”按钮与直播状态标识
- Windows 桌面版修复图标与版本资源嵌入（构建时强制使用 windres 编译 app.rc）

### 1.4.3 / fnOS 1.3.0 要点

- 修复 MSE 复用路径异常
- 复用时间线改为承接当前播放位置 + 显式微 seek 对齐，减少 4K 切台停顿
- 隐藏槽位预热提前到 200ms，保留 Worker 预热与解码器复用
- 新增版本号显示（文件属性、窗口标题、`/api/health`、设置界面）

## 第三方与许可

- 本项目沿用上游 [rtp2httpd](https://github.com/stackia/rtp2httpd) 的 **GPL-2.0** 许可证（见 `LICENSE`）
- 内置/附带的 tvgate 引擎遵循其 **MIT + No Capture License（MITNC-1.1）**，许可证与第三方声明见 `third_party/`
- 前端依赖与其许可证见 `ui/package-lock.json` 及各依赖包

## 免责声明

本项目仅提供播放器程序与工具，不提供、不托管任何直播源、回看源或 EPG 数据。使用者应自行确保所添加的源地址与内容符合当地法律法规及服务条款。
