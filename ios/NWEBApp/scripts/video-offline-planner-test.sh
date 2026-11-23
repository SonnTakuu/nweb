#!/bin/sh
# 智能缓存装箱规则的单元测试（不需要模拟器）：把 SmartPlanner.swift 和测试一起编译成 Mac 命令行程序运行。
set -e
export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
HERE="$(cd "$(dirname "$0")/.." && pwd)"; OUT="${TMPDIR:-/tmp}/nweb-planner-test"
mkdir -p "$OUT"; cp "$HERE/scripts/video-offline-test/planner-test.swift" "$OUT/main.swift"
xcrun swiftc -o "$OUT/planner" "$HERE/NWEBApp/VideoOffline/SmartPlanner.swift" "$OUT/main.swift"
"$OUT/planner"
