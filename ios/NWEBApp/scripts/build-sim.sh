#!/bin/sh
# 用法：scripts/build-sim.sh [canary|dev|proto] [模拟器 UDID]
# 为模拟器构建指定通道的版本：默认通道、图标（AppIcon-<通道>）、主屏幕名称（NWEB Canary / Dev / Proto）都跟着通道走。
# 三个通道共用同一个 Bundle ID（<bundle id>），同一台模拟器上同时只装一个。
set -e
sh "$(dirname "$0")/private-overlay.sh"   # copies private team/brand/icons when NWEB_PRIVATE_DIR is set
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
CH="${1:-canary}"; UDID="${2:-$("$(dirname "$0")/sim-udid.sh")}"
case "$CH" in canary) T=Canary;; dev) T=Dev;; proto) T=Proto;; *) echo "通道只能是 canary / dev / proto"; exit 2;; esac
cd "$(dirname "$0")/.."
xcodebuild -project NWEBApp.xcodeproj -scheme NWEBApp -configuration Debug -sdk iphonesimulator \
  -destination "platform=iOS Simulator,id=$UDID" -derivedDataPath build \
  NWEB_DEFAULT_CHANNEL="$CH" NWEB_CHANNEL_TITLE="$T" build 2>&1 | grep -E '\.swift:[0-9]+:[0-9]+: error|error:|\*\* BUILD'
