#!/bin/sh
# 照片备份引擎（驱动 A）的模拟器验证。只面向模拟器；配合 scripts/backup-fakeserver.py 起的本机假后端。
# 为了不碰别的线正在用的模拟器，第一次运行时新建一台临时的「iPhone 17 Pro」（名字 N1 backup test），之后都用它；
# 装的就是 Xcode 原样构建、原样签名的产物（含上传扩展），不改包名、不重新签名。
# 用法：scripts/backup-sim-test.sh [命令]
#   install   新建 / 启动临时模拟器 → 构建 → 安装 → 授予相册权限 → 放入合成照片和视频 → 启动（连本机假后端）
#   media     再放 3 张新照片 + 1 段新视频（测「只传新的」）
#   launch    重新启动（-NWEBBackupNow 1：启动 6 秒后跑一轮）
#   diag      打印诊断数据里的 backup 一节和最近日志
#   delete    删掉临时模拟器
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
CMD="${1:-install}"
PORT="${NWEB_BACKUP_FAKE_PORT:-9161}"; ORIGIN="http://127.0.0.1:$PORT"
BID=$NWEB_BUNDLE_ID
HERE="$(cd "$(dirname "$0")/.." && pwd)"; APP="$HERE/build/Build/Products/Debug-iphonesimulator/NWEBApp.app"
MEDIA=/tmp/nweb-backup-media; mkdir -p "$MEDIA"
SIMF=/tmp/nweb-n1-sim
dev() {
  if [ -s $SIMF ] && xcrun simctl list devices | grep -q "$(cat $SIMF)"; then cat $SIMF; return; fi
  RT="$(xcrun simctl list runtimes | grep -o 'com.apple.CoreSimulator.SimRuntime.iOS-27-[0-9-]*' | tail -1)"
  xcrun simctl create "N1 backup test" com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro "$RT" | tee $SIMF
}
U="$(dev)"; xcrun simctl boot "$U" 2>/dev/null || true
# -NWEBAppBound 0：本机假后端不在 App-Bound 域名单里；测试时关掉导航限制，不改产物。
# 同样因为不在名单里，原生读不到它的 Cookie：用 -NWEBBackupTestCookie 把假会话直接交给引擎（只在模拟器 Debug 构建里生效）
start() { xcrun simctl terminate "$U" $BID 2>/dev/null || true; xcrun simctl launch "$U" $BID -NWEBDevOrigin "$ORIGIN" -NWEBAppBound 0 -NWEBBackupTestCookie nweb_session=fake-backup-session -NWEBDiag 1 "$@"; }
mkmedia() {   # 合成图片 / 视频（纯色＋编号，不是任何真人照片）
  python3 - "$MEDIA" "$1" <<'PY'
import sys, random
from PIL import Image, ImageDraw
d, tag = sys.argv[1], sys.argv[2]
for i in range(3):
    im = Image.new('RGB', (1200, 900), tuple(random.randint(0, 255) for _ in range(3)))
    ImageDraw.Draw(im).text((40, 40), f'NWEB backup test {tag}-{i}', fill=(255, 255, 255))
    im.save(f'{d}/test-{tag}-{i}.jpg', quality=90)
PY
  ffmpeg -v error -y -f lavfi -i "testsrc2=size=640x360:rate=30:duration=3" -c:v libx264 -pix_fmt yuv420p "$MEDIA/test-$1.mp4"
}
case "$CMD" in
  install)
    (cd "$HERE" && xcodebuild -project NWEBApp.xcodeproj -scheme NWEBApp -configuration Debug -sdk iphonesimulator \
      -destination "platform=iOS Simulator,id=$U" -derivedDataPath build NWEB_DEFAULT_CHANNEL=proto NWEB_CHANNEL_TITLE=Proto build 2>&1 | grep -E 'error:|\*\* BUILD')
    xcrun simctl terminate "$U" $BID 2>/dev/null || true
    xcrun simctl install "$U" "$APP"
    xcrun simctl privacy "$U" grant photos $BID
    mkmedia a; xcrun simctl addmedia "$U" "$MEDIA"/test-a-*.jpg "$MEDIA/test-a.mp4"
    start ;;
  media) mkmedia "b$(date +%s)"; xcrun simctl addmedia "$U" $(ls -t "$MEDIA"/test-b*.jpg | head -3) "$(ls -t "$MEDIA"/test-b*.mp4 | head -1)" ;;
  launch) start -NWEBBackupNow 1 ;;
  diag)
    D="$(xcrun simctl get_app_container "$U" $BID data)"
    python3 -c "
import json,sys
d=json.load(open(sys.argv[1]+'/Documents/nweb-diag.json')); b=d.get('backup',{}); lg=b.pop('log',[])
print(json.dumps(b,ensure_ascii=False,indent=1)[:4000]); print('--- log'); print('\n'.join(lg[-25:]))" "$D" ;;
  delete) xcrun simctl shutdown "$U" 2>/dev/null || true; xcrun simctl delete "$U"; rm -f $SIMF ;;
  *) echo "命令只能是 install / media / launch / diag / delete"; exit 2 ;;
esac
