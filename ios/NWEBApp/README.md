# NWEB iOS shell

This directory is the public iOS shell. It is a single Xcode target driven by
the shared `brands/<name>/brand.json` contract. The checked-in default is the
neutral `example` brand; no signing team, private host, or service credential
is part of this source tree.

For a simulator build, use `scripts/build-sim.sh`. Set `NWEB_BRAND` to a brand
directory or name and pass `release`, `canary`, `dev`, or `proto` as the first
argument. The script stages a temporary copy of the project and generates the
selected brand's four AppIcon sets from its PNG, so private brand directories
do not need public asset folders. Set `NWEB_SOURCE_PACKAGES` to a local SwiftPM
cache for an offline build. The build always sets `CODE_SIGNING_ALLOWED=NO`.

`serverUrl` must be HTTPS on the standard port 443; a non-default HTTPS port is
rejected explicitly. The optional `urlScheme` field enables private deep links.
The offline web fallback uses `NWEB_WEB_SRC` or `frontend/out/web` when present.

Private device builds can provide `Config/Local.xcconfig` in a private
checkout. The public project includes it only when present.

## Private overlay (maintainers' own builds)

Signing team, private brand files and brand icons are not in this repository.
Keep them in a private directory and set `NWEB_PRIVATE_DIR` to it:
`scripts/build.sh` and `scripts/build-sim.sh` then run `scripts/private-overlay.sh`,
which copies `private-ios/Config/Local.xcconfig` (see `Config/Local.xcconfig.example`:
`DEVELOPMENT_TEAM`, optional `NWEB_DIRECT_DOMAIN`), `private-ios/brands/**` (brand
xcconfigs and `brands/current.local.xcconfig`) and `private-brands/**/ios/*` icon sets
into the checkout. All copied files are git-ignored. Test scripts take the bundle id
from `NWEB_BUNDLE_ID` and look simulators up by name (`scripts/sim-udid.sh`).
