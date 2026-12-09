#!/bin/sh
# 用法：scripts/sim-run.sh <UDID> [启动参数…]   例：scripts/sim-run.sh <UDID> -NWEBChannel proto -NWEBPath "/?dqdiag=1" -NWEBDiag 1
# 只面向模拟器：安装刚构建的 .app（未签名）并启动。
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
UDID="$1"; shift
# 与 build-sim.sh 使用同一通道；非默认构建请设置 NWEB_SIM_CHANNEL。
CH="${NWEB_SIM_CHANNEL:-canary}"
SAFE_ROOT="$(python3 "$(dirname "$0")/check-build-root.py" "sim-$CH")"
APP="$SAFE_ROOT/sim-$CH/Build/Products/Debug-iphonesimulator/NWEBApp.app"
[ -f "$APP/Info.plist" ] || { echo "找不到构建产物：$APP" >&2; exit 1; }
xcrun simctl terminate "$UDID" $NWEB_BUNDLE_ID 2>/dev/null || true
xcrun simctl install "$UDID" "$APP"
xcrun simctl launch "$UDID" $NWEB_BUNDLE_ID "$@"
