#!/bin/sh
# Offline command-line checks for the native video publish transport.
# No server, internet, simulator, device, or Xcode project is touched.
set -eu

HERE="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP_ROOT="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "$TMP_ROOT/nweb-video-publish-upload.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

SWIFTC="${SWIFTC:-swiftc}"
MODULE_CACHE="$WORK/module-cache"
mkdir -p "$MODULE_CACHE"

CLANG_MODULE_CACHE_PATH="$MODULE_CACHE" "$SWIFTC" -swift-version 5 -parse-as-library \
  -module-cache-path "$MODULE_CACHE" \
  "$HERE/NWEBApp/VideoPublish/VideoPublishUpload.swift" \
  "$HERE/scripts/video-publish-upload-unit-test.swift" \
  -o "$WORK/video-publish-upload-unit-test"

"$WORK/video-publish-upload-unit-test"
echo "PASS offline video-publish-upload self-test (temporary files cleaned)"
