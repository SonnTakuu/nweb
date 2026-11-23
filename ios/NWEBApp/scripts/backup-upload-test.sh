#!/bin/sh
# Offline command-line checks for the upload/continuation helper.
# No server, network, simulator, device, or Xcode project is touched.
set -eu

HERE="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
TMP_ROOT="${TMPDIR:-/tmp}"
WORK="$(mktemp -d "$TMP_ROOT/nweb-backup-upload.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT INT TERM

SWIFTC="${SWIFTC:-swiftc}"
MODULE_CACHE="$WORK/module-cache"
mkdir -p "$MODULE_CACHE"

# Keep Swift/Clang caches in the disposable test directory; this matters on
# managed Macs where the default user cache is not writable by the sandbox.
CLANG_MODULE_CACHE_PATH="$MODULE_CACHE" "$SWIFTC" -swift-version 5 -parse-as-library \
  -module-cache-path "$MODULE_CACHE" \
  "$HERE/NWEBApp/Backup/BackupUpload.swift" \
  "$HERE/scripts/backup-upload-unit-test.swift" \
  -o "$WORK/backup-upload-unit-test"

"$WORK/backup-upload-unit-test"

CLANG_MODULE_CACHE_PATH="$MODULE_CACHE" "$SWIFTC" -swift-version 5 -parse-as-library \
  -module-cache-path "$MODULE_CACHE" \
  "$HERE/NWEBApp/PhoneSync/PhoneSyncCore.swift" \
  "$HERE/scripts/backup-protocol2-unit-test.swift" \
  -o "$WORK/backup-protocol2-unit-test"

"$WORK/backup-protocol2-unit-test"
echo "PASS offline backup-upload self-test (temporary files cleaned)"
