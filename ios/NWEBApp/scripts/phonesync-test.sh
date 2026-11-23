#!/bin/sh
# 跟随手机相册（docs/34）：纯逻辑单测（事件排序与去重、基线期间零条目、重新出现撤销、代际栅栏、分批分片、
# 释放的状态机与崩溃恢复、协议 2 的请求形状、426 处理、账本事务）。Mac 命令行跑，不要模拟器、不碰照片。
set -eu
HERE="$(cd "$(dirname "$0")/.." && pwd)"
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT
xcrun --sdk macosx swiftc -module-cache-path "$W/modules" -O -o "$W/phonesync-test" "$HERE/NWEBApp/PhoneSync/PhoneSyncCore.swift" "$HERE/NWEBApp/PhoneSync/PhoneSyncStore.swift" \
  "$HERE/scripts/phonesync-test/main.swift" -lsqlite3
"$W/phonesync-test"
