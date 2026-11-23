# JASSUB 2.5.23 WebAssembly: corresponding source and replacement

The files under `frontend/vendor/md/assets/jassub-2.5.23/` come from the npm package `jassub@2.5.23` (published 2026-10-19; https://www.npmjs.com/package/jassub/v/2.5.23, repository https://github.com/ThaUnknown/jassub). The two `.wasm` files are used unmodified.

## Source revision (evidence date 2026-11-22)

The repository has no tag for 2.5.23 and the npm metadata has no `gitHead`. The revision below is the commit whose `package.json` says `"version": "2.5.23"` and which precedes the npm publication time: **`482a2fed6c8976550f09383e90d92b6ac3360fc9`** (2026-10-19 13:29 UTC, "fix: colorSpace mangling"). This match is by version and time, not by a published pointer; treat it as the best-evidence source revision.

Submodules at that revision (`lib/`, from the repository tree):

| Submodule | URL (from `.gitmodules`) | Pinned commit |
| --- | --- | --- |
| libass | https://github.com/libass/libass.git | `fbe73bf18bd98e3ba14ce6d5e4bd1ba202a25ef4` |
| fribidi | https://github.com/fribidi/fribidi.git | `68162babff4f39c4e2dc164a5e825af93bda9983` (meson `version: '1.0.16'`) |
| freetype | https://gitlab.freedesktop.org/freetype/freetype.git | `0a0221a1347e2f1e07c395263540026e9a0aa7c7` |
| harfbuzz | https://github.com/harfbuzz/harfbuzz.git | `30485ee8c3d43c553afb9d78b9924cb71c8d2f19` |
| brotli | https://github.com/google/brotli.git | `028fb5a23661f123017c060daa546b55cf4bde29` |

Build: the repository's `Makefile` / `Dockerfile` (`run-docker-build.sh`) with Emscripten; its `Makefile_licence` extracts the per-project copyright notices into the package's license file (the text kept in `licenses/jassub-LICENSES.txt`).

## FriBidi (LGPL-2.1-or-later) notice

FriBidi, at the commit above, `lib/fribidi.c` header: "Authors: Behdad Esfahbod, 2001, 2002, 2004; Dov Grobgeld, 1999, 2000. Copyright (C) 2004 Sharif FarsiWeb, Inc; Copyright (C) 2001,2002 Behdad Esfahbod; Copyright (C) 1999,2000 Dov Grobgeld", licensed under the GNU Lesser General Public License version 2.1 or later. The full license text is `licenses/LGPL-2.1.txt`. FriBidi is statically linked into `jassub-worker*.wasm`.

## How to replace the LGPL component

`jassub-worker.wasm` and `jassub-worker-modern.wasm` are separate files served next to the page script. A recipient can rebuild them from the source revision above with a modified FriBidi and place them at the same paths (the page script loads them by URL), then rebuild the web bundle with `frontend/build.py`.
