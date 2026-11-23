#!/bin/sh
set -eu

HERE="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/nweb-photo-native.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

SWIFTC="${SWIFTC:-swiftc}"
MODULE_CACHE="$WORK/module-cache"
mkdir -p "$MODULE_CACHE"
CLANG_MODULE_CACHE_PATH="$MODULE_CACHE" "$SWIFTC" -swift-version 5 -parse-as-library \
  -module-cache-path "$MODULE_CACHE" \
  "$HERE/NWEBApp/Photos/PhotoNativeContract.swift" \
  "$HERE/scripts/photo-native-contract-test.swift" \
  -o "$WORK/photo-native-contract-test"

"$WORK/photo-native-contract-test"
node "$HERE/scripts/photo-native-web-test.mjs"
echo "PASS offline photo-native contract self-test (temporary files cleaned)"
