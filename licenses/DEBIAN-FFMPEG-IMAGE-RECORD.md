# Docker image FFmpeg / libheif record

Evidence date: 2026-11-22. Sources: Debian source-package metadata (sources.debian.org), read online; the image itself was not rebuilt.

The NWEB `Dockerfile` installs these in its `media-runtime` stage on `node:22-bookworm-slim` (Debian 12 "bookworm"):

```dockerfile
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libheif-examples
```

## What the Debian bookworm archive provides (verified online)

| Package | Debian source package version (bookworm) | Source |
| --- | --- | --- |
| `ffmpeg` (also provides `ffprobe`) | `7:5.1.9-0+deb12u1` (FFmpeg 5.1.x) | https://sources.debian.org/src/ffmpeg/7%3A5.1.9-0%2Bdeb12u1/ |
| `libheif-examples` (source package `libheif`) | `1.15.1-1+deb12u1` | https://sources.debian.org/src/libheif/1.15.1-1%2Bdeb12u1/ |

The Dockerfile does not pin these versions. A rebuild picks up whatever bookworm (including security updates) contains at that time; the numbers above were the bookworm versions on the evidence date. After building an image, read the real ones with
`dpkg-query -W -f='${Package}\t${Version}\t${Architecture}\n' ffmpeg libheif-examples`.

## License of the Debian FFmpeg binaries: GPL, not LGPL

The package's own `debian/copyright` (copied unmodified to `licenses/Debian-ffmpeg-7-5.1.9-0+deb12u1-copyright.txt`) states that the default Debian packages are built using some GPL-licensed files, so **the binaries are licensed under GPL v2 or later**; the flavour linked against Apache-2.0 libraries is effectively GPL v3 or later. Debian builds with `--enable-gpl`; no non-free libraries (excerpt of the flags: `licenses/Debian-ffmpeg-7-5.1.9-0+deb12u1-configure-flags.txt`, from `debian/rules`).

This is unrelated to the iOS MPVKit FFmpeg (LGPL, see `MPVKit-BUILD-RECORD.md`) and to the Homebrew summary file.

## What this means for redistribution

* NWEB's own code only starts `ffmpeg`/`ffprobe`/`heif-convert` as separate processes (see `backend/src/video/ffmpeg.mjs`); it does not link them. They are separate programs shipped together in one image.
* A published **image** contains those GPL binaries. Whoever publishes an image must (a) keep `/usr/share/doc/ffmpeg/copyright` and `/usr/share/doc/libheif-examples/copyright` in it (the Debian packages do this) and (b) offer the corresponding source for the exact package version in the image. The source for the version above is the Debian source package `ffmpeg_5.1.9.orig.tar.xz` plus the Debian packaging, available from https://sources.debian.org/src/ffmpeg/7%3A5.1.9-0%2Bdeb12u1/ and `apt-get source ffmpeg=7:5.1.9-0+deb12u1` (Debian's source archive keeps it for the life of the release; https://snapshot.debian.org/ also keeps older versions).
* Publishing only this source repository (no image) does not distribute these binaries.

## Still open

* Per-architecture full build configuration of the binary actually in a published image: read `ffmpeg -buildconf` from that image.
* `libheif-examples` binary license text: read `/usr/share/doc/libheif-examples/copyright` from the image (the package is LGPL-3+ with some files under other terms; not copied here because it was not independently read).
