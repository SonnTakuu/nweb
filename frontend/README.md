# Public frontend build

This tree is the buildable NWEB frontend. Run it from this directory:

```sh
python3 build.py
NWEB_CHANNEL=proto python3 build.py
```

The default channel is `release`. With no `NWEB_BRAND`, the build is a neutral NWEB bundle: it does not read or embed `brands/example`, and generates a small neutral icon in memory. A branded build sets `NWEB_BRAND` to a directory containing the public `brand.json`; the contracted PNG is the only brand icon input. The build uses local Pillow (MIT-CMU license, not bundled in the runtime payload; the license text is carried by the root notices) to generate the PWA sizes, favicon, and SVG wrapper in `out/`; generated output is intentionally not part of the export manifest.

The public brand fields are `name`, optional `shortName`, `themeColor`, `theme`, `loginText`, and boolean `features`. `theme` selects the built-in initial appearance theme (a persisted administrator `appearance.theme` setting takes precedence). The supported feature keys are `photos`, `videos`, `posts`, `chat`, `board`, `editor`, `photoEdit`, and `phoneSync`. An explicit `NWEB_EDITOR`, `NWEB_PHONESYNC`, or `NWEB_PHOTOEDIT` value overrides the corresponding brand feature for a verification build.

Neutral bundles keep the feature code required for a server-selected brand, including phone-sync and photo-edit code. When the server returns a public `brand` object from `/api/config`, the frontend applies its name, short name, color, login text, icon URL, navigation, and feature gates; `/manifest.webmanifest` remains a stable same-origin URL whose response/icon set is served by the backend. A server that needs the title, meta theme, and splash text correct on the first HTML response may preload the same object as `window.__NWEB_BRAND__` before the frontend script; the subsequent `/api/config` value remains authoritative. A build with `NWEB_BRAND` is locked to that brand for iOS offline use.
