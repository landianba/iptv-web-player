#!/bin/bash
# 构建 macOS 版 IPTV 播放器（.app + .dmg）
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
PROJ="$HERE/iptv-player"
DIST="$ROOT/dist"
APP_NAME="IPTV播放器.app"
APP="$DIST/macos/$APP_NAME"
VERSION="1.4.3"
ARCH="${IPTV_ARCH:-arm64}"
DMG="$DIST/IPTVPlayer-macOS-${ARCH}-${VERSION}.dmg"

export PATH="$HOME/.cargo/bin:$PATH"
export CARGO_TARGET_DIR="$PROJ/target-macos"

echo "==> 1/5 编译 Rust release ($ARCH)"
cd "$PROJ"
cargo build --release

echo "==> 2/5 组装 .app"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$CARGO_TARGET_DIR/release/IPTVPlayer" "$APP/Contents/MacOS/IPTVPlayer"
chmod +x "$APP/Contents/MacOS/IPTVPlayer"
cp "$PROJ/macos/Info.plist" "$APP/Contents/Info.plist"
cp "$PROJ/assets/AppIcon.icns" "$APP/Contents/Resources/AppIcon.icns"
printf 'APPL????' > "$APP/Contents/PkgInfo"

echo "==> 3/5 ad-hoc 签名"
codesign --force --deep --sign - "$APP"
codesign --verify --deep --strict --verbose=2 "$APP"

echo "==> 4/5 制作 DMG"
STAGE="$(mktemp -d /tmp/iptv-dmg.XXXXXX)"
cp -R "$APP" "$STAGE/"
ln -s /Applications "$STAGE/Applications"
cp "$PROJ/macos/安装说明.txt" "$STAGE/安装说明.txt"
rm -f "$DMG"
hdiutil create -volname "IPTV 播放器" -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null
rm -rf "$STAGE"

echo "==> 5/5 校验"
hdiutil verify "$DMG" >/dev/null
ls -lh "$DMG"
shasum -a 256 "$DMG"
