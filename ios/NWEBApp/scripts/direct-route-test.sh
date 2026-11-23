#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d "${TMPDIR:?}/direct-route.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT
for mode in production testing; do
  flags=""
  if [[ "$mode" == testing ]]; then flags="-DUPLOAD_ROUTE_TESTING"; fi
  xcrun swiftc -swift-version 5 -parse-as-library $flags NWEBApp/UploadRoute.swift scripts/direct-route-test.swift -o "$tmp/test"
  "$tmp/test"
done
