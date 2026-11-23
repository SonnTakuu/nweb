# MPVKit linkage and relink record

Audit snapshot: 2026-11-20 JST. Evidence was read from the checked-in NWEB
project, the local SwiftPM cache, and the read-only `NWEB-canary-b2` archive.
The exact package revision remains in
`ios/NWEBApp/NWEBApp.xcodeproj/project.xcworkspace/xcshareddata/swiftpm/Package.resolved`.

The corresponding source inputs are separated here: the MPVKit checkout and
its build scripts are available in the local SwiftPM checkout; the build
script's mpv and FFmpeg source entry points are the mpv-player/mpv and
FFmpeg/FFmpeg repositories at the versions named by the package; and the
dependent build repositories are named by the package's `Package.swift`.
Those downloaded source trees are not present in this public source checkout.

## Product and license selection

The checked-in Xcode project requests the `MPVKit` product. `Package.swift`
maps that product to `_MPVKit` → `Libmpv` and `_FFmpeg`; the separate
`MPVKit-GPL` product maps to `_MPVKit-GPL` → `Libmpv-GPL` and `_FFmpeg-GPL`.
The NWEB project does not name the `-GPL` product or any `*-GPL` framework.
The local MPVKit README and LICENSE identify the selected bundle as LGPL v3;
the GPL path is an explicit opt-in.

## What the actual iOS artifacts show

The iOS-arm64 slices in the local SwiftPM artifact cache are Mach-O fat files
whose slice type is `current ar archive random library`, not a dynamic library.
`size` lists object members such as `audio_aframe.c.o`, `aacdec.o`,
`fribidi.c.o`, and `record.o`. The local FFmpeg build script also specifies
`--disable-shared --enable-static --enable-version3`.

The inspected b2 app archive has the corresponding media code in the 30 MB
`NWEBApp` executable: its strings include the mpv 0.41.0 source paths and
FFmpeg/libass/FriBidi/HarfBuzz/etc. symbols and messages. `dyld_info` lists
only Apple system frameworks and system libraries; it has no
`@rpath/Lib*.framework` load commands. This is the evidence that the player
code is statically linked into the app executable.

The archive also contains files under `NWEBApp.app/Frameworks/` named
`Libmpv`, `Libav*`, `Libass`, and the other package targets. Each is a roughly
52 KB `MH_DYLIB` file with no code-bearing text and zero symbols, and none is
listed as an app load dependency. They are embedded dynamic stubs/copy
artifacts, not the replaceable player implementation. Replacing only those
files is therefore not a valid relink path.

This distinction is material: an iOS release carrying the current archive
needs the LGPL notice, corresponding source or a valid written offer for the
static MPVKit/FFmpeg build, and a way to rebuild/relink the application.

## Source and rebuild route

The checked-out MPVKit repository contains build scripts and the `libmpv`
patch, but not the downloaded mpv/FFmpeg/dependency source trees. Its scripts
fetch the versioned source trees, apply the package patch, and build static
XCFramework slices. The default non-GPL route is:

```sh
cd /path/to/MPVKit
make build platform=ios
```

The MPVKit Makefile exposes `make build enable-gpl`; that route is not the
route used by NWEB and must not be substituted. The build script records the
non-GPL defaults `-Dgpl=false` for mpv and no `--enable-gpl` for FFmpeg; the
GPL route adds `-Dgpl=true` and `--enable-gpl`.

To relink a replacement NWEB app, a distributor must obtain the exact
corresponding source for the pinned MPVKit revision, mpv 0.41.0, FFmpeg
n9.0.2, and every dependent XCFramework listed in MPVKit's `Package.swift`;
rebuild the non-GPL static XCFrameworks with the same platform/configuration;
point a local Package.swift at those local XCFrameworks (the MPVKit README
documents the `.binaryTarget(path:)` form); and rebuild/sign NWEBApp. The
ordinary NWEB Swift source and project are already the application source, but
the downloaded native source trees are not present in this public checkout.

For the server image, the corresponding source is the Debian `ffmpeg` source
package from the exact Bookworm package snapshot used by the image; that
snapshot is not pinned by the Dockerfile and is separately recorded as
**待核** in `licenses/DEBIAN-FFMPEG-IMAGE-RECORD.md`. The sharp/libvips source
entry points are `lovell/sharp` and `lovell/sharp-libvips`; the exact native
source snapshot is likewise **待核** in
`licenses/sharp-libvips-LICENSES.md`.

## Limits of the offline proof

The selected product and static-vs-dynamic linkage are directly verified. The
artifact itself does not retain the original FFmpeg configure log, so the
exact optional codec configuration and every native dependency's copyright
text remain **待核**. The candidate expressions in
`THIRD_PARTY_NOTICES` are deliberately not promoted to exact binary licenses.
The source/relink route above is a reproducible route from the local build
scripts, not proof that all corresponding source archives are currently held
offline.

Rebuild status: the static archive and archive linkage claims above were
verified locally. The MPVKit replacement build was not rerun in this offline
audit, no substitute XCFramework was produced, and no server image was
rebuilt; those are documented rebuild routes, not completed rebuilds.
