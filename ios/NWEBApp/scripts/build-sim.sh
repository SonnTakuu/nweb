#!/bin/sh
# 用法：scripts/build-sim.sh [canary|dev|proto] [模拟器 UDID]
# 为模拟器构建指定通道的版本：默认通道、图标（AppIcon-<通道>）、主屏幕名称（NWEB Canary / Dev / Proto）都跟着通道走。
# 三个通道共用同一个 Bundle ID（<bundle id>），同一台模拟器上同时只装一个。
# 给测试站出包：export NWEB_HOST_RELEASE=<测试站主机>（不带 https://）。没另外设 NWEB_HOST_CANARY / DEV / PROTO 时，
#   这三格也取同一个主机，App 绑定域（WKAppBoundDomains）的主机格全指向测试站；另外设了的照设的用。
#   NWEB_BUNDLE_ID、NWEB_WEB_SRC 设了也照传。不设 NWEB_HOST_RELEASE 时和以前一样。
# 构建日志写在 $NWEB_DD_ROOT/sim-<通道>/build-sim.last；末尾打印包里读回的 WKAppBoundDomains。只出模拟器测试包；正式版出包不走这个脚本。
set -e
set -o pipefail
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)"
SAFE_ROOT="$(python3 "$SCRIPT_DIR/check-build-root.py" "sim-${1:-canary}")"
sh "$(dirname "$0")/kit-native.sh" >/dev/null   # 共用原生包取到 ios/.kit-native（按 ios/KIT_NATIVE_PIN）
sh "$(dirname "$0")/private-overlay.sh"   # copies private team/brand/icons when NWEB_PRIVATE_DIR is set
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
CH="${1:-canary}"; UDID="${2:-$("$(dirname "$0")/sim-udid.sh")}"
case "$CH" in canary) T=Canary;; dev) T=Dev;; proto) T=Proto;; *) echo "通道只能是 canary / dev / proto"; exit 2;; esac
cd "$(dirname "$0")/.."
OUT="$SAFE_ROOT/sim-$CH"; LOG="$OUT/build-sim.last"
set -- NWEB_DEFAULT_CHANNEL="$CH" NWEB_CHANNEL_TITLE="$T"
if [ -n "$NWEB_HOST_RELEASE" ]; then
  set -- "$@" NWEB_HOST_RELEASE="$NWEB_HOST_RELEASE" \
    NWEB_HOST_CANARY="${NWEB_HOST_CANARY:-$NWEB_HOST_RELEASE}" \
    NWEB_HOST_DEV="${NWEB_HOST_DEV:-$NWEB_HOST_RELEASE}" \
    NWEB_HOST_PROTO="${NWEB_HOST_PROTO:-$NWEB_HOST_RELEASE}"
fi
if [ -n "$NWEB_BUNDLE_ID" ]; then set -- "$@" NWEB_BUNDLE_ID="$NWEB_BUNDLE_ID"; fi
if [ -n "$NWEB_WEB_SRC" ]; then set -- "$@" NWEB_WEB_SRC="$NWEB_WEB_SRC"; fi
mkdir -p "$OUT"
xcodebuild -project NWEBApp.xcodeproj -scheme NWEBApp -configuration Debug -sdk iphonesimulator \
  -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath "$OUT" \
  "$@" build 2>&1 | grep -E '\.swift:[0-9]+:[0-9]+: error|error:|\*\* BUILD' | tee "$LOG"
grep -q '\*\* BUILD SUCCEEDED' "$LOG" || { echo "构建失败（日志：$LOG）" >&2; exit 1; }
APP=$(ls -d "$OUT"/Build/Products/Debug-iphonesimulator/*.app | head -1)
echo "bound domains: $(plutil -extract WKAppBoundDomains json -o - "$APP/Info.plist")"
