#!/bin/sh
# 照片智能（I7）的模拟器验证。只用 iPhone 17 Pro（或 NWEB_SIM=iPad Pro 13 的 UDID）；配合 scripts/photoai-test/fakeserver.py。
# 装的是「换了临时包名」的拷贝（<bundle id>.i7photoai），不和别的线装的 NWEB 打架：只改构建产物里的 Info.plist、本机临时签名，
# 不改工程、不碰签名设置。测试照片是 mkmedia.swift 用系统自带图片做的变体（不是真人照片）。
# 用法：scripts/photoai-sim-test.sh <命令>
#   build | install | media（生成并放进模拟器相册）| server（前台起假后端）| launch | push '<json>' | logs [n] | state | diag | kill | uninstall
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
CMD="${1:-launch}"; U="${NWEB_SIM:-$("$(dirname "$0")/sim-udid.sh")}"
PORT="${NWEB_I7_PORT:-9287}"; ORIGIN="http://127.0.0.1:$PORT"; BID=$NWEB_BUNDLE_ID.i7photoai
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${NWEB_I7_WORK:-${TMPDIR:-/tmp}/nweb-i7}"; mkdir -p "$WORK"
APP="$HERE/build-i7/Build/Products/Debug-iphonesimulator/NWEBApp.app"
# 不用 simctl terminate：在这台 Mac（Xcode 27.2）上它会卡住，并把这台模拟器之后的 launch / listapps 全堵住（11-17 实测两台都这样）。
# 改成直接结束这个包在主机上的进程（只匹配这台模拟器、这个包的安装路径，不会碰别的线装的 NWEB）。
stop() {
  P="$(timeout 20 xcrun simctl get_app_container "$U" $BID app 2>/dev/null || true)"
  [ -n "$P" ] && pkill -9 -f "$P/NWEBApp" 2>/dev/null && echo "stopped $BID" || true
}
case "$CMD" in
  build)
    (cd "$HERE" && xcodebuild -project NWEBApp.xcodeproj -scheme NWEBApp -configuration Debug -sdk iphonesimulator \
      -destination "platform=iOS Simulator,id=$U" -derivedDataPath build-i7 NWEB_DEFAULT_CHANNEL=proto NWEB_CHANNEL_TITLE=Proto build 2>&1 | grep -E '\.swift:[0-9]+:[0-9]+: error|error:|\*\* BUILD') ;;
  install)
    rm -rf "$WORK/NWEBApp.app"; cp -R "$APP" "$WORK/NWEBApp.app"; A="$WORK/NWEBApp.app"
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $BID" "$A/Info.plist"
    /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName NWEB I7" "$A/Info.plist" 2>/dev/null || true
    i=0; while /usr/libexec/PlistBuddy -c "Print :BGTaskSchedulerPermittedIdentifiers:$i" "$A/Info.plist" >/dev/null 2>&1; do
      v="$(/usr/libexec/PlistBuddy -c "Print :BGTaskSchedulerPermittedIdentifiers:$i" "$A/Info.plist")"
      /usr/libexec/PlistBuddy -c "Set :BGTaskSchedulerPermittedIdentifiers:$i $BID.${v#$NWEB_BUNDLE_ID.}" "$A/Info.plist"; i=$((i+1)); done
    codesign --force --sign - --timestamp=none "$A" >/dev/null 2>&1
    stop
    xcrun simctl install "$U" "$A"
    xcrun simctl privacy "$U" grant photos $BID
    echo "installed $BID (photos: granted)" ;;
  media)
    swiftc -O -o "$WORK/mkmedia" "$HERE/scripts/photoai-test/mkmedia.swift"
    "$WORK/mkmedia" "$WORK/media"
    xcrun simctl addmedia "$U" $(ls "$WORK/media"/*.jpg | sort)
    echo "added to simulator photo library" ;;
  server) exec python3 "$HERE/scripts/photoai-test/fakeserver.py" "$PORT" "$WORK/fake" ;;
  launch)
    shift
    stop; sleep 1
    # -NWEBAppBound 0：本机假后端不在 App-Bound 名单里；-NWEBBackupTestCookie：本机地址的 Cookie 原生读不到，测试直接给（只在模拟器 Debug 构建里有效）
    xcrun simctl launch "$U" $BID -NWEBDevOrigin "$ORIGIN" -NWEBAppBound 0 -NWEBBackupTestCookie nweb_sid=fake-i7 -NWEBDiag 1 -NWEBPhotoAIAuto 0 "$@" ;;
  push) curl -s -X POST "$ORIGIN/__push" -d "$2"; echo ;;
  logs) curl -s "$ORIGIN/__logs" | tail -n "${2:-20}" ;;
  state) curl -s "$ORIGIN/__state" ;;
  diag)
    D="$(xcrun simctl get_app_container "$U" $BID data)"
    python3 -c "
import json,sys
d=json.load(open(sys.argv[1]+'/Documents/nweb-diag.json')); v=d.get('photoAI',{}); lg=v.pop('log',[])
print(json.dumps(v,ensure_ascii=False,indent=1)[:5000]); print('--- log'); print('\n'.join(lg[-30:]))" "$D" ;;
  kill) stop ;;
  uninstall) xcrun simctl uninstall "$U" $BID ;;
  *) echo "命令：build / install / media / server / launch / push / logs / state / diag / kill / uninstall"; exit 2 ;;
esac
