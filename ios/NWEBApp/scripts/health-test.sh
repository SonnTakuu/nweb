#!/bin/sh
# 只跑合成数据；sim参数只使用卡指定的iPhone 17 Pro，不安装App、不写HealthKit。
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
OUT=${HEALTH_TEST_OUT:?Set HEALTH_TEST_OUT to a test log directory}
mkdir -p "$OUT"
cleanup() {
    rm -f "$OUT/health-rules-mac" "$OUT/health-sleep-mac" "$OUT/health-rules-sim" "$OUT/health-sleep-sim"
}
trap cleanup EXIT
for part in rules sleep; do
    case "$part" in
        rules) SOURCE=HealthRules.swift ;;
        sleep) SOURCE=HealthSleep.swift ;;
    esac
    xcrun swiftc "$ROOT/NWEBApp/Health/$SOURCE" "$ROOT/scripts/health-$part-test.swift" -o "$OUT/health-$part-mac"
    "$OUT/health-$part-mac" > "$OUT/$part-mac.log"
    if [ "${1:-}" = sim ]; then
        xcrun --sdk iphonesimulator swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
            -target arm64-apple-ios26.0-simulator "$ROOT/NWEBApp/Health/$SOURCE" \
            "$ROOT/scripts/health-$part-test.swift" -o "$OUT/health-$part-sim"
        xcrun simctl spawn "$("$(dirname "$0")/sim-udid.sh")" "$OUT/health-$part-sim" > "$OUT/$part-sim.log" 2>&1
    fi
    printf '%s passed\n' "$part"
done
