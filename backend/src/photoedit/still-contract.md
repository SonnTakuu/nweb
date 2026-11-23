# Still renderer contract (`still-ci-1`)

`still.mjs` exports:

- `renderStill({ input, output, recipe, signal })` → resolves to the output path.
- `renderStillReport(...)` → `{ output, report }`, with ImageIO read-back fields.
- `inspectStill(path)` → format, dimensions, byte count, `hasISOGainMap`, and `hasHDRGainMap`.
- `stillCapabilities()` / `getStillCapabilities()` → fail-closed runtime capability object.

The recipe accepts the existing editor semantics: `parameters` values for `exposure`, `highlights`, `shadows`, `contrast`, `saturation`, `warmth` (`-100..100`, or normalized `-1..1`) and `smooth`, `bright` (`0..100`), plus `crop: [x,y,width,height]` in normalized oriented coordinates, `rot: 0..3` quarter-turns counter-clockwise, and `flip: true` for a horizontal mirror.

On macOS 26+ the native helper uses ImageIO/Core Image/Vision. HDR inputs are positively identified by ImageIO auxiliary gain-map data or decoder-reported headroom. The gain map is reconstructed before the recipe, headroom is carried through each filter/geometry step, and output is rejected if ImageIO cannot read an HDR auxiliary layer. Vision beauty requests fail closed when no reliable face mask is available. RAW extensions are rejected before probing.

The render report includes the source headroom and, when Core Image can calculate them, HDR content statistics. Apple exposes headroom/average-light-level rather than a portable per-pixel super-white count; `superWhitePixels` is therefore explicitly `null` with reason `native_hdr_stats_only`, never an invented count.

On Linux the native operations use the Mac photo analyzer's configured URL and Bearer token. Each original and each rendered file is limited to 128 MiB. A disconnected Mac returns `mac_renderer_unavailable`. Ordinary SDR saves and supported Ultra HDR JPEG gain-map edits keep their existing local paths.


