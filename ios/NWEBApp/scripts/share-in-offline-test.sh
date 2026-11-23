#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ROOT=$(CDPATH= cd -- "$SCRIPT_DIR/.." && pwd)
OUT=$(mktemp "${TMPDIR:-/tmp}/nweb-share-in-test.XXXXXX")
CACHE=$(mktemp -d "${TMPDIR:-/tmp}/nweb-share-in-cache.XXXXXX")
trap 'rm -f "$OUT"; rm -rf "$CACHE"' EXIT INT TERM

swiftc -module-cache-path "$CACHE" "$ROOT/NWEBApp/Intents/IntentInboxDisk.swift" "$SCRIPT_DIR/share-in-offline-test.swift" -o "$OUT"
"$OUT"
node "$SCRIPT_DIR/share-in-consumer-test.mjs"
