#!/bin/sh
# 用法：scripts/sim-diag.sh <UDID>   打印 App 写出的诊断数据（Documents/nweb-diag.json）
NWEB_BUNDLE_ID="${NWEB_BUNDLE_ID:-com.example.nweb}"   # set to your brand's bundle id
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
D="$(xcrun simctl get_app_container "$1" $NWEB_BUNDLE_ID data)/Documents"
cat "$D/nweb-diag.json" 2>/dev/null; echo; [ -f "$D/nweb-audio.log" ] && { echo "--- audio log"; tail -${2:-15} "$D/nweb-audio.log"; }
