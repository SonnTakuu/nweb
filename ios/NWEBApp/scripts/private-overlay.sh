#!/bin/sh
# Copies the private (uncommitted) iOS overlay into this checkout: signing team, private brand
# files and brand icons. Does nothing unless NWEB_PRIVATE_DIR points at the private directory
# (the one holding private-ios/ and private-brands/). Public builds use the example brand.
set -e
[ -n "$NWEB_PRIVATE_DIR" ] || exit 0
APP="$(cd "$(dirname "$0")/.." && pwd)"
P="$NWEB_PRIVATE_DIR"
[ -f "$P/private-ios/Config/Local.xcconfig" ] && cp "$P/private-ios/Config/Local.xcconfig" "$APP/Config/Local.xcconfig"
[ -d "$P/private-ios/brands" ] && cp -R "$P/private-ios/brands/." "$APP/brands/"
for c in canary dev proto; do
  src="$P/private-brands/nweb/ios/AppIcon-$c.appiconset"
  if [ -d "$src" ]; then mkdir -p "$APP/NWEBApp/Assets.xcassets/AppIcon-$c.appiconset"; cp -R "$src/." "$APP/NWEBApp/Assets.xcassets/AppIcon-$c.appiconset/"; fi
done
src="$P/private-brands/developer/ios/developer.xcassets"
if [ -d "$src" ]; then mkdir -p "$APP/NWEBApp/Brands/developer.xcassets"; cp -R "$src/." "$APP/NWEBApp/Brands/developer.xcassets/"; fi
exit 0
