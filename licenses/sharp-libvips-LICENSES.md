# sharp / libvips runtime notices (offline evidence)

Audit snapshot: 2026-11-20 JST. This file records the exact native package
that was available in the local offline backend install. It is not a claim
that every platform package in `backend/package-lock.json` has the same
native payload.

## Exact local package evidence

The exact package is identified by `backend/package-lock.json`; the offline
package metadata and payload were read through their package-relative files
(`package.json`, `README.md`, `versions.json`, and `lib/libvips-cpp.8.18.7.dylib`).
The temporary local install used for this audit is not part of the release and
is not needed to identify the package. It contains:

* `sharp` 0.35.5, Apache-2.0 (the package author field names Lovell Fuller);
* `@img/sharp-darwin-arm64` 0.35.5, Apache-2.0;
* `@img/sharp-libvips-darwin-arm64` 1.3.4, LGPL-3.0-or-later;
* `libvips-cpp.8.18.7.dylib`, a macOS arm64 dynamically linked library.

The package's `versions.json` identifies the native versions as follows:

```
aom 3.15.1                 archive 3.8.9             cairo 1.18.6
cgif 0.5.4                 exif 0.6.26               expat 2.8.5
ffi 3.8.0                  fontconfig 2.18.3         freetype 2.14.3
fribidi 1.0.17             glib 2.90.0                harfbuzz 14.5.0
heif 1.23.5                highway 1.4.0              imagequant 2.4.1
lcms 2.19.1                mozjpeg 0826579            pango 1.58.2
pixman 0.46.4              png 1.6.58                proxy-libintl 0.5
rsvg 2.63.2                tiff 4.7.2                 uhdr 2.0.2
vips 8.18.7                webp 1.6.0                xml2 2.15.4
zlib-ng 2.3.3
```

The package README is the inspected source for the following attribution and
license table. The names and expressions below are copied from that README;
they are not inferred from a library filename:

| Native library | License / attribution recorded by the package |
| --- | --- |
| aom | BSD-2-Clause and Alliance for Open Media Patent License 1.0 |
| cairo | MPL-1.1 |
| cgif | MIT |
| expat | MIT |
| fontconfig | fontconfig License (BSD-like) |
| freetype | FreeType License (BSD-like) |
| fribidi | LGPLv3 |
| glib | LGPLv3 |
| harfbuzz | MIT |
| highway | BSD-3-Clause |
| lcms | MIT |
| libarchive | BSD-2-Clause |
| libexif | LGPLv3 |
| libffi | MIT |
| libheif | LGPLv3 |
| libimagequant | BSD-2-Clause |
| libnsgif | MIT |
| libpng | libpng License |
| librsvg | LGPLv3 |
| libtiff | libtiff License (BSD-like) |
| libultrahdr | MIT |
| libvips | LGPLv3 |
| libwebp | New BSD License |
| mozjpeg | zlib, IJG, and BSD-3-Clause |
| pango | LGPLv3 |
| pixman | MIT |
| proxy-libintl | LGPLv3 |
| zlib-ng | zlib License |

The package README also says that its LGPLv3 use is via the “any later version”
clause of LGPL-2/LGPL-2.1. The complete LGPL-3.0 text available in this
payload is `licenses/LGPL-3.0.txt`. The standard Apache-2.0 text for the sharp
wrapper is already reproduced in `licenses/jassub-LICENSES.txt` (abslink
section) and `licenses/md-LICENSES.txt`; the package's own `sharp/LICENSE` was
also read locally.

The package metadata names the corresponding source project as
`lovell/sharp-libvips` and the sharp wrapper source as `lovell/sharp`. Those
source repositories and an exact source snapshot for this native package were
not downloaded in the offline audit. The package README/table is therefore a
confirmed package notice, while a source-complete redistribution remains
**待核**.

## Evidence boundary and release condition

This is macOS arm64 evidence only. The Dockerfile builds on
`node:22-bookworm-slim`; the Linux `@img/sharp-libvips-*` package and its
native contents were not present in the offline checkout. Do not substitute
the macOS versions or this table for the Linux image's exact files. A release
that ships `node_modules`, a Docker image, or another native sharp/libvips
object must preserve the package notices and provide the corresponding source
or valid source offer for the exact platform package.

The local package README does not carry individual full copyright files for
all 27 native libraries. Their exact per-library copyright/notice texts remain
**待核** for any object distribution; the package table above is the confirmed
offline attribution, not a substitute for those source notices.


## Linux (Docker image) packages, added 2026-11-22

The Docker image (`node:22-bookworm-slim`, glibc, run with `npm ci --omit=dev`) installs the Linux glibc native packages that `backend/package-lock.json` pins for `sharp` 0.35.5:

* `@img/sharp-linux-x64` / `@img/sharp-linux-arm64` 0.35.5 (Apache-2.0);
* `@img/sharp-libvips-linux-x64` / `@img/sharp-libvips-linux-arm64` 1.3.4 (LGPL-3.0-or-later), shipping `libvips-cpp.so.8.18.7`.

Read from the published npm tarballs of both architectures (https://registry.npmjs.org/@img/sharp-libvips-linux-x64/-/sharp-libvips-linux-x64-1.3.4.tgz and the arm64 one): the two `versions.json` files are identical to each other and to the macOS table above (vips 8.18.7, glib 2.90.0, libheif 1.23.5, freetype 2.14.3, fribidi 1.0.17, harfbuzz 14.5.0, cairo 1.18.6, pango 1.58.2, rsvg 2.63.2, webp 1.6.0, tiff 4.7.2, png 1.6.58, xml2 2.15.4, zlib-ng 2.3.3, uhdr 2.0.2, aom 3.15.1, lcms 2.19.1, ... ). Their `README.md` license table equals the one above plus one row the macOS table omitted: **libxml2 — MIT License**. The README states: "Use of libraries under the terms of the LGPLv3 is via the "any later version" clause of the LGPLv2 or LGPLv2.1." The packages carry no separate per-library license files; the README table is the only notice they ship.

Corresponding source and build recipe for these binaries: https://github.com/lovell/sharp-libvips (tag `v1.3.4`), which builds libvips and every dependency listed in `versions.json`; sharp itself: https://github.com/lovell/sharp (tag `v0.35.5`). LGPL relinking is possible because the image loads `libvips-cpp.so.8.18.7` as a separate shared object that can be replaced with a rebuild from that source.
