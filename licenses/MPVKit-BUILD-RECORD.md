# MPVKit / FFmpeg build record (iOS player)

Evidence date: 2026-11-22. Read online from the MPVKit repository at the exact revision pinned by
`ios/NWEBApp/NWEBApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`:
`https://github.com/mpvkit/MPVKit.git`, version `1.1.0-n9.0.2`, revision `98c3453e252922e3136422da3fbb2e341ed9edc8`.
Files read: `Package.swift`, `Sources/BuildScripts/XCFrameworkBuild/main.swift`, `base.swift`, `Sources/BuildScripts/patch/libmpv`.
The binary XCFrameworks were not rebuilt here; "as built" below means "as the build scripts at this revision specify".

The project requests the `MPVKit` product (non-GPL). The `MPVKit-GPL` product and every `*-GPL` framework are not referenced.

## FFmpeg configure options (non-GPL build, from `main.swift`)

Version `n9.0.2` (https://github.com/FFmpeg/FFmpeg, tag `n9.0.2`). Options include:
`--disable-shared --enable-static --enable-pic --enable-cross-compile --enable-version3 --enable-runtime-cpudetect --enable-network --enable-libxml2 --disable-bzlib --disable-iconv --disable-devices`,
explicit allow-lists for muxers, encoders, demuxers, decoders, parsers, filters (`--disable-muxers --enable-muxer=...` etc.),
plus the external libraries gmp, gnutls, freetype, harfbuzz, fribidi, libass, MoltenVK (Vulkan), lcms2, libplacebo, libdav1d, libuavs3d.
`--enable-gpl` is added only when the GPL build is requested (`enableGPL`), and `--enable-nonfree` appears nowhere in the scripts.
`--enable-version3` makes FFmpeg LGPL v3 or later (FFmpeg `LICENSE.md`: https://github.com/FFmpeg/FFmpeg/blob/n9.0.2/LICENSE.md).
The complete option list is the `ffmpegConfiguers` array in `main.swift` at the revision above.

## mpv

`libmpv` `v0.41.0` (https://github.com/mpv-player/mpv/tree/v0.41.0), built with the MPVKit patch `Sources/BuildScripts/patch/libmpv`.
mpv's own statement (https://github.com/mpv-player/mpv/blob/v0.41.0/Copyright): GPLv2+ by default; LGPLv2.1+ if built without GPL-only files (`-Dgpl=false`), and it adds that the switch "does not in itself create a LGPLv2.1+ license grant". The LGPL claim for this bundle therefore rests on MPVKit's statement (`licenses/MPVKit-README.md`) plus the build scripts; it is not independently verified from the binary.

## Components, pinned versions, source, license (license = upstream's own license file)

| Component | Version in MPVKit scripts | Source repository | License (upstream file) |
| --- | --- | --- | --- |
| mpv | v0.41.0 | https://github.com/mpv-player/mpv | GPL-2.0+ / LGPL-2.1+ (see above) |
| FFmpeg | n9.0.2 | https://github.com/FFmpeg/FFmpeg | LGPL-2.1+; LGPL-3.0+ with `--enable-version3` |
| OpenSSL (Libcrypto/Libssl) | 3.3.5 | https://github.com/openssl/openssl (tag openssl-3.3.5) | Apache-2.0 (`LICENSE.txt`) |
| GnuTLS | 3.8.11 | https://github.com/gnutls/gnutls | library LGPL-2.1+ (`README.md` "Licensing"; `COPYING.LESSERv2`) |
| Nettle | 3.10 (`nettle_3.10_release_20240616`) | https://git.lysator.liu.se/nettle/nettle | LGPL-3.0+ or GPL-2.0+ (file headers, e.g. `nettle-types.h`) |
| GMP | v6.2.1 | https://github.com/alisw/GMP | LGPL-3.0+ or GPL-2.0+ (`README`, `gmp-h.in`) |
| libass | 0.17.5 | https://github.com/libass/libass | ISC (`COPYING`) |
| libunibreak | libunibreak_6_1 | https://github.com/adah1972/libunibreak | zlib (`LICENCE`) |
| FreeType | VER-2-14-3 | https://github.com/freetype/freetype | FreeType License (FTL) or GPL-2.0 (`LICENSE.TXT`; we use FTL) |
| FriBidi | v1.0.16 | https://github.com/fribidi/fribidi | LGPL-2.1+ (`COPYING`, source headers) |
| HarfBuzz | 14.2.0 | https://github.com/harfbuzz/harfbuzz | "Old MIT" (`COPYING`) |
| libdav1d | 1.5.3 | https://github.com/videolan/dav1d | BSD-2-Clause (`COPYING`) |
| libplacebo | 7.360.1 | https://github.com/haasn/libplacebo | LGPL-2.1+ (`LICENSE`) |
| libshaderc | 2025.5.0 | https://github.com/google/shaderc | Apache-2.0 (`LICENSE`) |
| MoltenVK | 1.4.2 | https://github.com/KhronosGroup/MoltenVK | Apache-2.0 (`LICENSE`) |
| lcms2 | 2.17.0 | https://github.com/mm2/Little-CMS | MIT (`LICENSE`) |
| libdovi | 3.3.2 | https://github.com/quietvoid/dovi_tool (libdovi) | MIT (`LICENSE`) |
| libuavs3d | 1.2.1-fix | https://github.com/uavs3/uavs3d | BSD-3-Clause (`COPYING`) |
| uchardet | 0.0.8 | https://gitlab.freedesktop.org/uchardet/uchardet | MPL-1.1 (`COPYING`; the project is tri-licensed MPL-1.1 / GPL-2.0+ / LGPL-2.1+) |
| libbluray | 1.4.0 | https://code.videolan.org/videolan/libbluray | LGPL-2.1 (`COPYING`) |

The MPVKit scripts download each dependency's source at the tag above and publish build wrappers in the `mpvkit/*-build` repositories (`openssl-build`, `gnutls-build`, `libass-build`, `libplacebo-build`, `libdav1d-build`, `libdovi-build`, `lcms2-build`, `libshaderc-build`, `moltenvk-build`, `libuchardet-build`, `libbluray-build`, `libuavs3d-build`) at the release tags listed in `Package.swift`.
Copyright holder lines are in each project's own repository (linked above); they are not reproduced here except where a notice file in this directory already carries them.

Not verified: the exact upstream source location of libdovi (listed under its dovi_tool repository, where the library lives) and libshaderc/libuavs3d build wrappers; that every dependency's license has no additional file-level exceptions (e.g. mpv's list of GPL-only and differently-licensed files, libplacebo bundled third-party code); the exact FreeType/HarfBuzz source revision behind each tag was not diffed.

## Source offer and relinking

See `MPVKit-LINKAGE-AND-RELINK.md`. For a distributed iOS app the corresponding source is: this repository (app source), plus the repositories and tags in the table above, plus MPVKit at the pinned revision (build scripts, patch). Rebuild: `make build platform=ios` in the MPVKit checkout, then rebuild the app against the resulting XCFrameworks. The app is statically linked, so replacing frameworks inside an installed app is not a relink path.
