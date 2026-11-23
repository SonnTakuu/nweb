#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
OUT=${HEALTH_TEST_OUT:?Set HEALTH_TEST_OUT to a test output directory}
mkdir -p "$OUT"
WORK=$(mktemp -d "$OUT/health-store.XXXXXX")
trap 'rm -rf "$WORK"' EXIT HUP INT TERM
# Remove only imports and access restrictions from the synthetic copies.
python3 - "$ROOT" "$WORK" <<'PY'
import pathlib, re, sys
root, work = map(pathlib.Path, sys.argv[1:])
for name in ('HealthStore', 'HealthBridge'):
    text = (root / 'NWEBApp' / 'Health' / (name + '.swift')).read_text()
    text = re.sub(r'^import (UIKit|HealthKit)\s*$', '', text, flags=re.M)
    text = re.sub(r'\bprivate\(set\)\s*|\bprivate\s+', '', text)
    (work / (name + '.swift')).write_text('import Foundation\n' + text)
PY
xcrun swiftc -swift-version 5 "$ROOT/scripts/health-store-test.swift" \
    "$ROOT/NWEBApp/Health/HealthRules.swift" "$WORK/HealthStore.swift" \
    "$WORK/HealthBridge.swift" -o "$WORK/health-store-test"
HEALTH_STORE_TEST_DIR="$WORK" "$WORK/health-store-test" "$@"
