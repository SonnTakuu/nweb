#!/bin/sh
# 混音实验（只跑模拟器）：探针 App 在后台放声，再让 NWEB 播视频，看探针有没有被打断。
# 用法：scripts/mix-test.sh <UDID>
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
U="$1"; HERE="$(cd "$(dirname "$0")/.." && pwd)"
PROBE="$HERE/../AudioProbe/build/AudioProbe.app"
xcrun simctl install "$U" "$PROBE"
WEBJS="var v=document.createElement('video');v.src='/sample.mp4';v.loop=true;v.playsInline=true;v.style.cssText='position:fixed;left:8px;top:120px;width:220px;z-index:99999';document.body.appendChild(v);v.play()"
NATJS="NWEB_NATIVE_CALL('video.play',{url:'/sample.mp4',title:'Sample',id:'mixtest'})"
run() { # 名字 混音 脚本
  xcrun simctl terminate "$U" $NWEB_BUNDLE_ID 2>/dev/null; xcrun simctl terminate "$U" $NWEB_BUNDLE_ID.audioprobe 2>/dev/null
  PD="$(xcrun simctl get_app_container "$U" $NWEB_BUNDLE_ID.audioprobe data)/Documents"; ND="$(xcrun simctl get_app_container "$U" $NWEB_BUNDLE_ID data 2>/dev/null)/Documents"
  : > "$PD/probe.log"; [ -d "$ND" ] && : > "$ND/nweb-audio.log"
  xcrun simctl launch "$U" $NWEB_BUNDLE_ID.audioprobe >/dev/null; sleep 4
  printf '%s' "$3" > "$ND/nweb-eval.js"; chmod 600 "$ND/nweb-eval.js"
  xcrun simctl launch "$U" $NWEB_BUNDLE_ID -NWEBChannel proto -NWEBDiag 1 -NWEBMix "$2" >/dev/null; sleep 16
  [ -n "$4" ] && xcrun simctl io "$U" screenshot "$4" >/dev/null 2>&1
  echo "===== $1 (mix=$2)"; echo "--- probe"; cat "$PD/probe.log"
  echo "--- nweb"; cat "$ND/nweb-audio.log" | cut -c1-150
  python3 -c "
import json,sys
d=json.load(open('$ND/nweb-diag.json')); print('diag audio',d['audio']); print('videos',d.get('page',{}).get('videos'))"
}
OUT="${2:-/tmp}"
run "网页 video" 1 "$WEBJS" "$OUT/mix-web-mix1.png"
run "网页 video" 0 "$WEBJS" ""
run "原生播放器" 1 "$NATJS" "$OUT/mix-native-mix1.png"
run "原生播放器" 0 "$NATJS" ""
xcrun simctl terminate "$U" $NWEB_BUNDLE_ID.audioprobe 2>/dev/null
