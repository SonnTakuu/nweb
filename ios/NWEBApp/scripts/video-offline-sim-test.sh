#!/bin/sh
# 视频离线（I5）的模拟器验证。只面向 iPhone 17 Pro 模拟器；配合 scripts/video-offline-test/fakeserver.py（本机假后端）。
# 为了不和别的线装在同一台模拟器上的 NWEB 打架，装的是一份「换了临时包名」的拷贝（<bundle id>.i5video）：
# 只改构建产物里的 Info.plist 并在本机重新做临时签名，不改工程、不碰签名设置。
# 用法：scripts/video-offline-sim-test.sh <命令>
#   media     用 ffmpeg 生成测试片（彩条＋正弦音，不是任何真实影片）
#   server    前台起假后端（Ctrl+C 结束）
#   build     用自己的派生数据目录（build-i5）构建
#   install   拷贝产物、换临时包名、装进模拟器
#   launch    （重新）启动，连假后端
#   push '<json>'   给测试页发一条桥命令，例如 '{"t":"video.offline.list"}'
#   diag      打印诊断数据里的 videoOffline 一节和最近日志
#   kill      直接结束 App 进程（模拟被系统回收；不是上划关掉）
#   uninstall 删掉临时包名的这份
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
CMD="${1:-launch}"; U="${NWEB_SIM:-$("$(dirname "$0")/sim-udid.sh")}"
PORT="${NWEB_I5_PORT:-9262}"; ORIGIN="http://127.0.0.1:$PORT"; BID=$NWEB_BUNDLE_ID.i5video
HERE="$(cd "$(dirname "$0")/.." && pwd)"
WORK="${NWEB_I5_WORK:-${TMPDIR:-/tmp}/nweb-i5}"; MEDIA="$WORK/media"; mkdir -p "$MEDIA"
APP="$HERE/build-i5/Build/Products/Debug-iphonesimulator/NWEBApp.app"
start() {
  xcrun simctl terminate "$U" $BID 2>/dev/null || true
  # -NWEBAppBound 0：本机假后端不在 App-Bound 名单里；-NWEBBackupTestCookie：本机地址的 Cookie 原生读不到，测试会话直接给（只在模拟器 Debug 构建里有效）
  xcrun simctl launch "$U" $BID -NWEBDevOrigin "$ORIGIN" -NWEBAppBound 0 -NWEBBackupTestCookie nweb_sid=fake-video -NWEBDiag 1 -NWEBVideoSmartEager "${EAGER:-1}" "$@"
}
case "$CMD" in
  media)
    gen() { ffmpeg -v error -y -f lavfi -i "testsrc2=size=1280x720:rate=30:duration=$2" -f lavfi -i "sine=frequency=$4:duration=$2" \
      -c:v libx264 -preset ultrafast -b:v $3 -maxrate $3 -bufsize $3 -c:a aac -b:a 128k -pix_fmt yuv420p -movflags +faststart "$MEDIA/$1"; }
    gen movie.mp4 60 22M 440; gen ep1.mp4 30 20M 500; gen ep2.mp4 30 20M 550; gen ep3.mp4 30 20M 600; gen ep4.mp4 30 20M 650; gen big.mp4 90 24M 700
    ffmpeg -v error -y -f lavfi -i "testsrc2=size=640x360:rate=30:duration=10" -c:v libx264 -preset ultrafast -pix_fmt yuv420p "$MEDIA/small.mkv"
    ffmpeg -v error -y -f lavfi -i "testsrc2=size=480x270:rate=1:duration=1" -frames:v 1 "$MEDIA/thumb.jpg"
    ls -la "$MEDIA" ;;
  server) exec python3 "$HERE/scripts/video-offline-test/fakeserver.py" "$MEDIA" "$PORT" ;;
  build)
    (cd "$HERE" && xcodebuild -project NWEBApp.xcodeproj -scheme NWEBApp -configuration Debug -sdk iphonesimulator \
      -destination "platform=iOS Simulator,id=$U" -derivedDataPath build-i5 NWEB_DEFAULT_CHANNEL=proto NWEB_CHANNEL_TITLE=Proto build 2>&1 | grep -E '\.swift:[0-9]+:[0-9]+: error|error:|\*\* BUILD') ;;
  install)
    rm -rf "$WORK/NWEBApp.app"; cp -R "$APP" "$WORK/NWEBApp.app"; A="$WORK/NWEBApp.app"
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $BID" "$A/Info.plist"
    /usr/libexec/PlistBuddy -c "Set :CFBundleDisplayName NWEB I5" "$A/Info.plist" 2>/dev/null || true
    i=0; while /usr/libexec/PlistBuddy -c "Print :BGTaskSchedulerPermittedIdentifiers:$i" "$A/Info.plist" >/dev/null 2>&1; do
      v="$(/usr/libexec/PlistBuddy -c "Print :BGTaskSchedulerPermittedIdentifiers:$i" "$A/Info.plist")"
      /usr/libexec/PlistBuddy -c "Set :BGTaskSchedulerPermittedIdentifiers:$i $BID.${v#$NWEB_BUNDLE_ID.}" "$A/Info.plist"; i=$((i+1)); done
    codesign --force --sign - --timestamp=none "$A" >/dev/null 2>&1
    xcrun simctl terminate "$U" $BID 2>/dev/null || true
    xcrun simctl install "$U" "$A"; echo "installed $BID" ;;
  launch) shift; start "$@" ;;
  push) curl -s -X POST "$ORIGIN/__push" -d "$2"; echo ;;
  kill) xcrun simctl spawn "$U" launchctl list | awk -v b="$BID" '$3 ~ b {print $1}' | while read pid; do [ "$pid" != "-" ] && kill -9 "$pid" && echo "killed $pid"; done ;;
  diag)
    D="$(xcrun simctl get_app_container "$U" $BID data)"
    python3 -c "
import json,sys
d=json.load(open(sys.argv[1]+'/Documents/nweb-diag.json')); v=d.get('videoOffline',{}); lg=v.pop('log',[])
print(json.dumps(v,ensure_ascii=False,indent=1)[:6000]); print('--- log'); print('\n'.join(lg[-30:]))" "$D" ;;
  uninstall) xcrun simctl uninstall "$U" $BID ;;
  *) echo "命令：media / server / build / install / launch / push / kill / diag / uninstall"; exit 2 ;;
esac
