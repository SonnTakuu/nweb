#!/bin/sh
# 照片智能（I7）：规则单测＋ Mac 上的体检耗时。不要模拟器、不用真人照片（只用系统自带图片做的变体）。
set -e
HERE="$(cd "$(dirname "$0")/.." && pwd)"; W="${TMPDIR:-/tmp}/nweb-i7"; mkdir -p "$W"
swiftc -O -o "$W/mkmedia" "$HERE/scripts/photoai-test/mkmedia.swift"
"$W/mkmedia" "$W/media" >/dev/null
cp "$HERE/scripts/photoai-test/rules-test.swift" "$W/main.swift"   # 多文件编译时顶层代码只能在 main.swift
swiftc -O -o "$W/rules-test" "$HERE/NWEBApp/PhotoAI/PhotoExam.swift" "$HERE/NWEBApp/PhotoAI/PhotoGrouping.swift" "$W/main.swift"
"$W/rules-test" "$W/media"
