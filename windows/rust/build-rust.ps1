$ErrorActionPreference = 'Stop'

# 构建 Windows 桌面版（Rust + WebView2）
# 依赖：Rust GNU 工具链、w64devkit（windres/gcc）。
# 如 w64devkit 不在 PATH，请设置环境变量 IPTV_W64DEVKIT 指向其根目录。
$root = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$devkit = $env:IPTV_W64DEVKIT
$pathParts = @("$env:USERPROFILE\.cargo\bin")
if ($devkit) { $pathParts += (Join-Path $devkit 'bin') }
$env:Path = ($pathParts -join ';') + ';' + $env:Path

Set-Location (Join-Path $PSScriptRoot 'iptv-player')
cargo build --release

$dist = Join-Path $root 'dist'
New-Item -ItemType Directory -Path $dist -Force | Out-Null
Copy-Item 'target\release\IPTVPlayer.exe' (Join-Path $dist 'IPTVPlayer.exe') -Force
$f = Get-Item (Join-Path $dist 'IPTVPlayer.exe')
Write-Host ("Built {0} ({1:N0} bytes)" -f $f.FullName, $f.Length)
Get-FileHash $f.FullName -Algorithm SHA256 | Format-List
