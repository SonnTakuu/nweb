// Android Ultra HDR JPEG support.
//
// This module deliberately has a small, strict surface.  It only accepts a
// JPEG for which sharp/libvips can read a gain map and a recognised ISO
// 21496-1 or Adobe XMP gain-map marker.  It never turns an HDR input into an
// ordinary SDR JPEG when the gain-map path is unavailable.  The caller gets a
// typed error instead, so an unsupported source cannot be silently downgraded.
//
// sharp 0.35.x has two different gain-map paths:
//   * keepGainMap() keeps the original HDR rendition and applies supported
//     geometry to both the base and map;
//   * withGainMap() expands to scRGB, lets ordinary colour operations run, and
//     rebuilds a JPEG gain map on output.
//
// The implementation uses only the public sharp API and returns buffers.  It
// does not write the source or output file; the photo-edit transaction owns
// staging and atomic file handling.  The file wrapper at the bottom performs
// that transaction explicitly for callers that already have path inputs.

import sharpModule from 'sharp';
import { mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

const sharpPackage = sharpModule?.default ?? sharpModule;

export const GAINMAP_MIME = 'image/jpeg';
export const GAINMAP_MAX_BYTES = 128 * 1024 * 1024;
export const GAINMAP_MAX_PIXELS = 100_000_000;

export const ISO_GAIN_MAP_MARKER = 'urn:iso:std:iso:ts:21496:-1';
export const XMP_CONTAINER_MARKER = 'http://ns.adobe.com/xap/1.0/';
export const XMP_GAIN_MAP_MARKER = 'http://ns.adobe.com/hdr-gain-map/1.0/';

const ISO_MARKERS = Object.freeze([
  ISO_GAIN_MAP_MARKER,
  // Some encoders put the standard name in a human-readable APP segment in
  // addition to the namespace URI.  Recognising it is harmless because a
  // usable map is still required below.
  'ISO/IEC 21496-1',
]);
// The APP1 XMP packet marker is the reliable container signal.  The gain-map
// namespace can also occur in an ISO-only packet's ancillary text, so it must
// not by itself make an ISO-only input look like a dual-metadata input.
const XMP_MARKERS = Object.freeze([XMP_CONTAINER_MARKER]);

const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const integer = (value) => Number.isSafeInteger(value);

function inputBuffer(input) {
  if (Buffer.isBuffer(input)) return Buffer.from(input);
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer) return Buffer.from(input);
  throw new GainMapError('invalid_input', 'gain-map input must be bytes');
}

function hasText(bytes, values) {
  return values.some((value) => bytes.includes(Buffer.from(value, 'ascii')));
}

function markerFlags(bytes) {
  return {
    iso: hasText(bytes, ISO_MARKERS),
    xmp: hasText(bytes, XMP_MARKERS),
  };
}

function unavailable(reason, message = reason) {
  return { ok: false, reason, message };
}

function requireSharp(sharp) {
  if (typeof sharp !== 'function') {
    throw new GainMapError('gainmap_renderer_unavailable', 'sharp gain-map renderer is unavailable');
  }
  return sharp;
}

function renderError(reason, message) {
  return new GainMapError(reason, message);
}

/**
 * Error returned for a rejected HDR operation.  `code` is stable enough for
 * the HTTP/service layer to map to a user-facing "HDR editing unavailable"
 * state without guessing from an error string.
 */
export class GainMapError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'GainMapError';
    this.code = code;
    this.status = 422;
  }
}

function baseReport(meta, markers, mapMeta) {
  const orientation = integer(meta.orientation) ? meta.orientation : 1;
  const displayWidth = orientation >= 5 && orientation <= 8 ? meta.height : meta.width;
  const displayHeight = orientation >= 5 && orientation <= 8 ? meta.width : meta.height;
  return {
    ok: true,
    hdr: 'hdr',
    mime: GAINMAP_MIME,
    format: 'jpeg',
    width: meta.width,
    height: meta.height,
    orientation,
    displayWidth,
    displayHeight,
    depth: 8,
    mapWidth: mapMeta.width,
    mapHeight: mapMeta.height,
    mapScale: {
      x: meta.width / mapMeta.width,
      y: meta.height / mapMeta.height,
    },
    metadata: markers,
    hasProfile: meta.hasProfile === true,
  };
}

/**
 * Inspect an Android Ultra HDR JPEG without changing it.
 *
 * A report with `ok:false` is returned for an unsupported source.  This is
 * useful for a validator; the editing function below turns the same report
 * into a GainMapError and therefore cannot silently fall back to SDR.
 */
export async function inspectGainMap(input, {
  sharp,
  maxBytes = GAINMAP_MAX_BYTES,
  maxPixels = GAINMAP_MAX_PIXELS,
} = {}) {
  let bytes;
  try {
    bytes = inputBuffer(input);
  } catch (error) {
    return unavailable(error.code ?? 'invalid_input', error.message);
  }
  if (bytes.length < 4 || bytes.length > maxBytes) {
    return unavailable(bytes.length > maxBytes ? 'edit_limit' : 'invalid_source', 'invalid or oversized JPEG');
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return unavailable('unsupported_format', 'Android Ultra HDR editing accepts JPEG only');
  }
  if (typeof sharp !== 'function') return unavailable('gainmap_renderer_unavailable', 'sharp is unavailable');

  const flags = markerFlags(bytes);
  let meta;
  try {
    meta = await sharp(bytes, { limitInputPixels: maxPixels, failOn: 'warning' }).metadata();
  } catch {
    return unavailable('invalid_source', 'JPEG metadata could not be read');
  }
  if (meta.format !== 'jpeg' || !integer(meta.width) || !integer(meta.height) || meta.width < 1 || meta.height < 1) {
    return unavailable('unsupported_format', 'Android Ultra HDR editing accepts JPEG only');
  }
  if (meta.width * meta.height > maxPixels) return unavailable('too_many_pixels', 'image exceeds the HDR pixel limit');
  if (!meta.gainMap?.image || !Buffer.isBuffer(meta.gainMap.image) || meta.gainMap.image.length < 4) {
    return unavailable('gainmap_missing', 'JPEG has no readable gain map');
  }
  // A map without either standard marker is not a format we can claim to
  // understand, even if an implementation happens to expose a blob.
  if (!flags.iso && !flags.xmp) {
    return unavailable('gainmap_metadata_missing', 'JPEG gain-map metadata is not ISO or XMP');
  }
  if (meta.hasAlpha === true || (meta.channels !== undefined && meta.channels < 3) || meta.depth !== undefined && meta.depth !== 'uchar') {
    return unavailable('unsupported_format', 'only 8-bit opaque JPEG gain-map renditions are supported');
  }

  let mapMeta;
  try {
    mapMeta = await sharp(Buffer.from(meta.gainMap.image), { limitInputPixels: maxPixels, failOn: 'warning' }).metadata();
  } catch {
    return unavailable('gainmap_invalid', 'embedded gain map is not a readable JPEG');
  }
  if (mapMeta.format !== 'jpeg' || !integer(mapMeta.width) || !integer(mapMeta.height) || mapMeta.width < 1 || mapMeta.height < 1) {
    return unavailable('gainmap_invalid', 'embedded gain map is not a JPEG image');
  }
  if (mapMeta.hasAlpha === true || (mapMeta.channels !== undefined && mapMeta.channels < 1) || mapMeta.depth !== undefined && mapMeta.depth !== 'uchar') {
    return unavailable('gainmap_invalid', 'embedded gain map must be an 8-bit JPEG');
  }
  return baseReport(meta, flags, mapMeta);
}

function positiveDimension(value, name) {
  if (!integer(value) || value < 1) throw renderError('invalid_geometry', `${name} must be a positive integer`);
  return value;
}

function normaliseGeometry(geometry = {}) {
  if (!geometry || typeof geometry !== 'object' || Array.isArray(geometry)) {
    throw renderError('invalid_geometry', 'geometry must be an object');
  }
  const allowed = new Set(['crop', 'resize', 'rotate', 'flip', 'flop', 'autoOrient']);
  for (const key of Object.keys(geometry)) if (!allowed.has(key)) throw renderError('unsupported_geometry', `geometry operation is not supported: ${key}`);

  const out = {};
  if (geometry.crop !== undefined) {
    const crop = geometry.crop;
    if (!crop || typeof crop !== 'object' || Array.isArray(crop)) throw renderError('invalid_geometry', 'crop must be an object');
    out.crop = {
      width: positiveDimension(crop.width, 'crop.width'),
      height: positiveDimension(crop.height, 'crop.height'),
    };
    // left/top are allowed to be zero even though dimensions are positive.
    if (!integer(crop.left ?? 0) || (crop.left ?? 0) < 0 || !integer(crop.top ?? 0) || (crop.top ?? 0) < 0) {
      throw renderError('invalid_geometry', 'crop offsets must be non-negative integers');
    }
    out.crop.left = crop.left ?? 0;
    out.crop.top = crop.top ?? 0;
  }
  if (geometry.resize !== undefined) {
    const resize = geometry.resize;
    if (!resize || typeof resize !== 'object' || Array.isArray(resize)) throw renderError('invalid_geometry', 'resize must be an object');
    if (resize.width === undefined && resize.height === undefined) throw renderError('invalid_geometry', 'resize needs width or height');
    out.resize = {};
    if (resize.width !== undefined) out.resize.width = positiveDimension(resize.width, 'resize.width');
    if (resize.height !== undefined) out.resize.height = positiveDimension(resize.height, 'resize.height');
  }
  if (geometry.rotate !== undefined) {
    if (![0, 90, 180, 270].includes(geometry.rotate)) throw renderError('unsupported_geometry', 'only 90-degree rotations are supported');
    out.rotate = geometry.rotate;
  }
  for (const name of ['flip', 'flop']) {
    if (geometry[name] !== undefined && typeof geometry[name] !== 'boolean') throw renderError('invalid_geometry', `${name} must be boolean`);
    if (geometry[name]) out[name] = true;
  }
  if (geometry.autoOrient !== undefined && typeof geometry.autoOrient !== 'boolean') throw renderError('invalid_geometry', 'autoOrient must be boolean');
  out.autoOrient = geometry.autoOrient !== false;
  return out;
}

function normaliseAdjustments(adjustments = {}) {
  if (!adjustments || typeof adjustments !== 'object' || Array.isArray(adjustments)) {
    throw renderError('invalid_adjustments', 'adjustments must be an object');
  }
  const allowed = new Set(['exposure', 'contrast', 'saturation', 'temperature', 'highlights', 'shadows']);
  for (const key of Object.keys(adjustments)) if (!allowed.has(key)) throw renderError('unsupported_adjustment', `adjustment is not supported: ${key}`);
  const out = {};
  for (const key of Object.keys(adjustments)) {
    const value = adjustments[key];
    if (!finite(value)) throw renderError('invalid_adjustments', `${key} must be finite`);
    if (value !== 0) out[key] = value;
  }
  // Sharp/libvips does not expose a verified HDR tone-curve operation for
  // highlights/shadows in this path.  Do not approximate those controls with
  // gamma or an SDR-only filter: reject them explicitly.
  if (out.highlights !== undefined || out.shadows !== undefined) {
    throw renderError('unsupported_adjustment', 'highlights and shadows require a verified HDR tone-curve renderer');
  }
  if (out.exposure !== undefined && (out.exposure < -8 || out.exposure > 8)) throw renderError('invalid_adjustments', 'exposure is outside the supported range');
  if (out.contrast !== undefined && (out.contrast < 0 || out.contrast > 4)) throw renderError('invalid_adjustments', 'contrast is outside the supported range');
  if (out.saturation !== undefined && (out.saturation < 0 || out.saturation > 4)) throw renderError('invalid_adjustments', 'saturation is outside the supported range');
  if (out.temperature !== undefined && (out.temperature < -1 || out.temperature > 1)) throw renderError('invalid_adjustments', 'temperature is outside the supported range');
  return out;
}

function hasAdjustments(adjustments) {
  return Object.keys(adjustments).length > 0;
}

function applyAdjustments(image, adjustments) {
  let current = image;
  if (adjustments.exposure !== undefined) current = current.linear(2 ** adjustments.exposure, 0);
  if (adjustments.contrast !== undefined) {
    const contrast = adjustments.contrast;
    current = current.linear(contrast, (1 - contrast) * 0.5);
  }
  if (adjustments.saturation !== undefined) current = current.modulate({ saturation: adjustments.saturation });
  if (adjustments.temperature !== undefined) {
    const temperature = adjustments.temperature;
    // A small, explicit neutral-axis matrix.  The public recipe uses -1..1;
    // no claim is made that this is an Apple camera temperature algorithm.
    const red = 1 + temperature * 0.08;
    const blue = 1 - temperature * 0.08;
    current = current.recomb([[red, 0, 0], [0, 1, 0], [0, 0, blue]]);
  }
  return current;
}

function applyGeometry(image, geometry) {
  let current = image;
  if (geometry.autoOrient) current = current.autoOrient();
  // peMap/peFxSo maps target -> source as rotation followed by an optional
  // source-space mirror.  The equivalent forward image operations are mirror
  // first, then the quarter-turn.  This matters for the combined rot+flip
  // case; doing them in the other order produces a different diagonal map.
  if (geometry.flip) current = current.flip();
  if (geometry.flop) current = current.flop();
  if (geometry.rotate) current = current.rotate(geometry.rotate);
  // The editor's peMap/crop rectangle is expressed in the displayed,
  // already-rotated image.  Apply the same order here so crop dimensions are
  // independent of the source aspect ratio and both JPEG layers see the same
  // map coordinates.
  if (geometry.crop) current = current.extract(geometry.crop);
  if (geometry.resize) current = current.resize(geometry.resize);
  return current;
}

async function readLinear(input, { sharp, maxPixels = GAINMAP_MAX_PIXELS } = {}) {
  requireSharp(sharp);
  const bytes = inputBuffer(input);
  const pipeline = sharp(bytes, { limitInputPixels: maxPixels, failOn: 'warning' });
  if (typeof pipeline.withGainMap !== 'function') throw renderError('gainmap_renderer_unavailable', 'sharp does not expose withGainMap()');
  try {
    const result = await pipeline.withGainMap().raw({ depth: 'float' }).toBuffer({ resolveWithObject: true });
    const info = result.info;
    if (!info || !integer(info.width) || !integer(info.height) || info.channels < 3 || info.depth !== 'float') {
      throw renderError('render_decode_failed', 'HDR output did not decode as float pixels');
    }
    const pixels = new Float32Array(result.data.buffer, result.data.byteOffset, Math.floor(result.data.byteLength / 4));
    let min = Infinity;
    let max = -Infinity;
    let nonFinite = 0;
    let aboveSdr = 0;
    for (let i = 0; i < pixels.length; i++) {
      const value = pixels[i];
      if (!Number.isFinite(value)) nonFinite++;
      else {
        min = Math.min(min, value);
        max = Math.max(max, value);
        if (value > 1) aboveSdr++;
      }
    }
    if (nonFinite > 0 || !finite(min) || !finite(max)) throw renderError('render_decode_failed', 'HDR output contains non-finite pixels');
    return { data: pixels, info, min, max, aboveSdr, nonFinite };
  } catch (error) {
    if (error instanceof GainMapError) throw error;
    throw renderError('render_decode_failed', `HDR output could not be decoded: ${error.message}`);
  }
}

/**
 * Read back the float HDR rendition from a gain-map JPEG.  This is a real
 * libvips gain-map decode, not a second SDR decode or a metadata-only check.
 */
export async function readGainMapLinear(input, options = {}) {
  const report = await inspectGainMap(input, options);
  if (!report.ok) throw new GainMapError(report.reason, report.message);
  return readLinear(input, options);
}

/**
 * Validate a rendered JPEG and, by default, decode its HDR pixels again.
 */
export async function validateGainMapOutput({
  bytes,
  sharp,
  maxBytes = GAINMAP_MAX_BYTES,
  maxPixels = GAINMAP_MAX_PIXELS,
  expectedWidth,
  expectedHeight,
  verifyLinear = true,
} = {}) {
  const report = await inspectGainMap(bytes, { sharp, maxBytes, maxPixels });
  if (!report.ok) return report;
  if (expectedWidth !== undefined && report.width !== expectedWidth || expectedHeight !== undefined && report.height !== expectedHeight) {
    return unavailable('invalid_output', 'rendered HDR dimensions do not match the requested geometry');
  }
  if (!verifyLinear) return report;
  try {
    const verification = await readLinear(bytes, { sharp, maxPixels });
    return {
      ...report,
      verification: {
        width: verification.info.width,
        height: verification.info.height,
        channels: verification.info.channels,
        min: verification.min,
        max: verification.max,
        aboveSdr: verification.aboveSdr,
        nonFinite: verification.nonFinite,
      },
    };
  } catch (error) {
    return unavailable(error.code ?? 'render_decode_failed', error.message);
  }
}

/**
 * Render a verified Android Ultra HDR JPEG edit.  The return value always
 * contains a newly allocated `bytes` buffer; the input buffer is untouched.
 */
export async function renderGainMapJpeg(input, {
  sharp,
  geometry = {},
  adjustments = {},
  quality = 95,
  mode = 'auto',
  maxBytes = GAINMAP_MAX_BYTES,
  maxPixels = GAINMAP_MAX_PIXELS,
  verify = true,
  expectedWidth,
  expectedHeight,
} = {}) {
  requireSharp(sharp);
  if (!integer(quality) || quality < 1 || quality > 100) throw renderError('invalid_output', 'JPEG quality must be an integer from 1 to 100');
  if (!['auto', 'keep', 'rebuild'].includes(mode)) throw renderError('invalid_output', 'gain-map mode must be auto, keep, or rebuild');

  const source = await inspectGainMap(input, { sharp, maxBytes, maxPixels });
  if (!source.ok) throw new GainMapError(source.reason, source.message);
  const normalGeometry = normaliseGeometry(geometry);
  const normalAdjustments = normaliseAdjustments(adjustments);
  const rebuilding = mode === 'rebuild' || (mode === 'auto' && hasAdjustments(normalAdjustments));
  if (mode === 'keep' && hasAdjustments(normalAdjustments)) throw renderError('unsupported_adjustment', 'keep mode cannot apply colour adjustments');

  const bytes = inputBuffer(input);
  let image;
  try {
    image = sharp(bytes, { limitInputPixels: maxPixels, failOn: 'warning' });
    if (rebuilding) {
      if (typeof image.withGainMap !== 'function') throw renderError('gainmap_renderer_unavailable', 'sharp does not expose withGainMap()');
      image = image.withGainMap();
      image = applyAdjustments(image, normalAdjustments);
    } else {
      if (typeof image.keepGainMap !== 'function') throw renderError('gainmap_renderer_unavailable', 'sharp does not expose keepGainMap()');
      image = image.keepGainMap();
    }
    image = applyGeometry(image, normalGeometry);
    const output = await image.jpeg({ quality }).toBuffer();
    const result = await validateGainMapOutput({
      bytes: output,
      sharp,
      maxBytes,
      maxPixels,
      expectedWidth,
      expectedHeight,
      verifyLinear: verify,
    });
    if (!result.ok) throw new GainMapError(result.reason, result.message);
    return { bytes: Buffer.from(output), mode: rebuilding ? 'rebuild' : 'keep', source, output: result };
  } catch (error) {
    if (error instanceof GainMapError) throw error;
    // Sharp's own message is useful to logs but not to the service contract.
    throw renderError('unsupported_operation', error.message);
  }
}

const PHOTO_PARAMETER_NAMES = Object.freeze([
  // This is the established compact colour/beauty array.  Geometry fields
  // remain named fields because booleans and crop arrays cannot be represented
  // by the transaction's numeric-only array envelope.
  'auto', 'exp', 'hi', 'sh', 'con', 'sat', 'warm', 'vivid', 'brightness', 'black',
  'vibrance', 'tint', 'sharp', 'vignette', 'smooth', 'bright',
]);
const PHOTO_PARAMETER_ALIASES = Object.freeze({
  exposure: 'exp', highlights: 'hi', shadows: 'sh', contrast: 'con', saturation: 'sat',
  warmth: 'warm', temperature: 'warm', skinSmoothing: 'smooth', skinBrightening: 'bright',
});

function objectValue(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function finiteNumber(value, fallback = null) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function recipeFlat(recipe) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) throw renderError('invalid_recipe', 'recipe must be an object');
  const parameters = recipe.parameters;
  let nested = {};
  if (Array.isArray(parameters)) {
    for (let index = 0; index < PHOTO_PARAMETER_NAMES.length && index < parameters.length; index++) {
      const value = parameters[index];
      if (value !== undefined) nested[PHOTO_PARAMETER_NAMES[index]] = value;
    }
  } else if (parameters && typeof parameters === 'object') {
    nested = { ...parameters };
  }
  // The persisted service envelope may contain geometry beside parameters;
  // nested parameters win for the editor's established flat-field contract.
  return { ...recipe, ...nested };
}

function recipeOff(flat) {
  return { ...objectValue(flat.off), ...objectValue(objectValue(flat.color).off), ...objectValue(objectValue(flat.colour).off) };
}

function recipeControl(flat, off, short, ...long) {
  const names = [short, ...long];
  if (names.some((name) => off[name] === true || off[name] === 1 || off[name] === '1')) return 0;
  for (const name of names) {
    if (flat[name] !== undefined) return finiteNumber(flat[name], 0);
  }
  for (const container of [flat.color, flat.colour, flat.adjustments]) {
    const object = objectValue(container);
    for (const name of names) if (object[name] !== undefined) return finiteNumber(object[name], 0);
  }
  return 0;
}

function recipeCrop(flat) {
  const geometry = objectValue(flat.geometry);
  const value = flat.crop ?? geometry.crop;
  if (value === undefined || value === null) return { x: 0, y: 0, width: 1, height: 1 };
  const values = Array.isArray(value) ? value : [
    objectValue(value).x ?? objectValue(value).left ?? 0,
    objectValue(value).y ?? objectValue(value).top ?? 0,
    objectValue(value).width ?? objectValue(value).w ?? 1,
    objectValue(value).height ?? objectValue(value).h ?? 1,
  ];
  if (values.length !== 4) throw renderError('invalid_recipe', 'crop must be [x, y, width, height]');
  const [x, y, width, height] = values.map((item) => finiteNumber(item));
  if (![x, y, width, height].every((item) => item !== null) || x < 0 || y < 0 || width <= 0 || height <= 0 || x + width > 1 + 1e-6 || y + height > 1 + 1e-6) {
    throw renderError('invalid_recipe', 'crop must stay inside the displayed frame');
  }
  return { x: Math.max(0, Math.min(1, x)), y: Math.max(0, Math.min(1, y)), width: Math.max(1e-6, Math.min(1, width)), height: Math.max(1e-6, Math.min(1, height)) };
}

function recipeQuarterTurns(flat, off) {
  if (off.rot === true || off.rot === 1 || off.rot === '1') return 0;
  if (flat.rot !== undefined) {
    const quarter = finiteNumber(flat.rot);
    if (!Number.isInteger(quarter) || ![0, 1, 2, 3].includes(quarter)) throw renderError('invalid_recipe', 'rot must be 0, 1, 2 or 3');
    return quarter;
  }
  const geometry = objectValue(flat.geometry);
  const candidate = flat.rotate ?? flat.rotation ?? geometry.rotate;
  if (candidate === undefined) return 0;
  const value = finiteNumber(candidate);
  if (value === null || ![0, 90, 180, 270].includes(((value % 360) + 360) % 360)) throw renderError('invalid_recipe', 'rotate must be one of 0, 90, 180 or 270 degrees');
  return (((value % 360) + 360) % 360) / 90;
}

function assertInactive(flat, off, name, ...aliases) {
  if (recipeControl(flat, off, name, ...aliases) !== 0) throw renderError('unsupported_adjustment', `${name} is not supported by the verified HDR JPEG renderer`);
}

function normalisePhotoRecipe(recipe, source) {
  const flat = recipeFlat(recipe);
  const off = recipeOff(flat);
  const crop = recipeCrop(flat);
  const quarter = recipeQuarterTurns(flat, off);
  const geometry = objectValue(flat.geometry);
  const flipValue = off.flip ? false : flat.flip ?? geometry.flip ?? false;
  const mirrorValue = off.mirror ? null : flat.mirror ?? geometry.mirror ?? null;
  if (typeof flipValue !== 'boolean') throw renderError('invalid_recipe', 'flip must be boolean');
  if (mirrorValue !== null && mirrorValue !== 'horizontal' && mirrorValue !== 'vertical') throw renderError('invalid_recipe', 'mirror must be horizontal or vertical');

  const sourceWidth = source.displayWidth ?? source.width;
  const sourceHeight = source.displayHeight ?? source.height;
  const rotatedWidth = quarter % 2 ? sourceHeight : sourceWidth;
  const rotatedHeight = quarter % 2 ? sourceWidth : sourceHeight;
  const left = Math.max(0, Math.min(rotatedWidth - 1, Math.round(rotatedWidth * crop.x)));
  const top = Math.max(0, Math.min(rotatedHeight - 1, Math.round(rotatedHeight * crop.y)));
  const width = Math.max(1, Math.min(rotatedWidth - left, Math.round(rotatedWidth * crop.width)));
  const height = Math.max(1, Math.min(rotatedHeight - top, Math.round(rotatedHeight * crop.height)));
  const expectedWidth = width;
  const expectedHeight = height;

  const controls = {
    auto: recipeControl(flat, off, 'auto', 'automatic'),
    exp: recipeControl(flat, off, 'exp', 'exposure'),
    hi: recipeControl(flat, off, 'hi', 'highlights'),
    sh: recipeControl(flat, off, 'sh', 'shadows'),
    con: recipeControl(flat, off, 'con', 'contrast'),
    sat: recipeControl(flat, off, 'sat', 'saturation'),
    warm: recipeControl(flat, off, 'warm', 'warmth', 'temperature'),
  };
  for (const [name, value] of Object.entries(controls)) {
    if (!finite(value) || value < -100 || value > 100) throw renderError('invalid_recipe', `${name} must be between -100 and 100`);
  }
  // The verified Sharp path does not have the browser's extra shader controls.
  // A non-zero value must stop the transaction rather than disappear.
  for (const [name, aliases] of Object.entries({
    vivid: [], brightness: [], black: [], vibrance: [], tint: [], sharp: [], vignette: [],
    smooth: ['skinSmoothing'], bright: ['skinBrightening'], straighten: [],
  })) assertInactive(flat, off, name, ...aliases);
  const filter = off.filter ? 'none' : String(flat.filter ?? objectValue(flat.adjustments).filter ?? 'none');
  if (filter !== 'none') throw renderError('unsupported_adjustment', 'filters require a verified HDR renderer');
  if (Math.abs(controls.hi) > 1e-6 || Math.abs(controls.sh) > 1e-6) {
    throw renderError('unsupported_adjustment', 'highlights and shadows require a verified HDR tone-curve renderer');
  }
  if (Math.abs(controls.auto) > 1e-6) {
    // Match the existing motion renderer's bounded, deterministic auto curve.
    controls.exp += controls.auto * 0.12;
    controls.con += controls.auto * 0.08;
    controls.sat += controls.auto * 0.05;
  }
  if (Math.abs(finiteNumber(flat.tin, 0)) > 1e-6 || flat.tout !== undefined && flat.tout !== null) {
    throw renderError('unsupported_combination', 'trim fields do not apply to a still JPEG');
  }

  const adjustments = {};
  const exposure = controls.exp / 100 * 2;
  const contrast = 1 + controls.con / 100 * 0.55;
  const saturation = 1 + controls.sat / 100;
  const temperature = controls.warm / 100;
  if (Math.abs(exposure) > 1e-9) adjustments.exposure = exposure;
  if (Math.abs(contrast - 1) > 1e-9) adjustments.contrast = contrast;
  if (Math.abs(saturation - 1) > 1e-9) adjustments.saturation = saturation;
  if (Math.abs(temperature) > 1e-9) adjustments.temperature = temperature;

  return {
    geometry: {
      crop: { left, top, width, height },
      // PE1 rot=1 is the left/CCW turn (the UI uses rotate-ccw).  sharp's
      // positive 90-degree angle is clockwise, hence the equivalent 270.
      rotate: quarter === 0 ? 0 : (4 - quarter) * 90,
      flip: mirrorValue === 'vertical',
      flop: flipValue || mirrorValue === 'horizontal',
    },
    adjustments,
    expectedWidth,
    expectedHeight,
  };
}

function checkAbort(signal) {
  if (signal?.aborted) throw renderError('render_cancelled', 'HDR render was cancelled');
}

/**
 * Render a recipe directly from a source path to an output path.
 *
 * `recipe` is the editor's peR0 flat object, or the same object wrapped in
 * `recipe.parameters` (including the compact parameter array).  `crop` is
 * [x, y, width, height] in the displayed, rotated image, as used by peMap;
 * `rot` is the editor's left/CCW quarter-turn count 0..3 and `flip` is the
 * editor's horizontal mirror.  The output is staged and renamed atomically only after
 * Sharp has re-read its gain map and float HDR pixels.
 */
export async function renderGainMapFile({ input, output, recipe = {}, signal } = {}) {
  if (typeof input !== 'string' || typeof output !== 'string' || !input || !output) throw renderError('invalid_path', 'input and output paths are required');
  const inputPath = resolve(input);
  const outputPath = resolve(output);
  if (inputPath === outputPath) throw renderError('invalid_path', 'input and output must be different paths');
  checkAbort(signal);

  let sourceBytes;
  try {
    const sourceStat = await stat(inputPath);
    if (!sourceStat.isFile()) throw renderError('invalid_input', 'input is not a regular file');
    sourceBytes = await readFile(inputPath);
    // If an existing output is an alias of the input, reject it before any
    // staging work.  A missing output is the normal case.
    try {
      if ((await realpath(outputPath)) === await realpath(inputPath)) throw renderError('invalid_path', 'output resolves to the input file');
    } catch (error) {
      if (error instanceof GainMapError) throw error;
    }
  } catch (error) {
    if (error instanceof GainMapError) throw error;
    throw renderError('invalid_input', `input could not be read: ${error.message}`);
  }
  checkAbort(signal);

  const source = await inspectGainMap(sourceBytes, { sharp: sharpPackage });
  if (!source.ok) throw new GainMapError(source.reason, source.message);
  const normalised = normalisePhotoRecipe(recipe, source);
  checkAbort(signal);
  const rendered = await renderGainMapJpeg(sourceBytes, {
    sharp: sharpPackage,
    geometry: normalised.geometry,
    adjustments: normalised.adjustments,
    expectedWidth: normalised.expectedWidth,
    expectedHeight: normalised.expectedHeight,
    verify: true,
  });
  // Sharp/libvips 8.18's UHDR writer canonicalizes the validated JPEG to its
  // ISO 21496-1 representation (including when the source was XMP-only) and
  // emits a valid ICC profile.  We deliberately accept that conversion only
  // after the output gain map and float HDR pixels have been read back above;
  // an XMP-only input can therefore never silently become SDR.
  checkAbort(signal);

  const parent = dirname(outputPath);
  let tempDir;
  let tempPath;
  let committed = false;
  try {
    tempDir = await mkdtemp(join(parent, `.${basename(outputPath)}.gainmap-`));
    tempPath = join(tempDir, basename(outputPath));
    await writeFile(tempPath, rendered.bytes, { flag: 'wx', mode: 0o600 });
    checkAbort(signal);
    await rename(tempPath, outputPath);
    committed = true;
  } catch (error) {
    if (error instanceof GainMapError) throw error;
    throw renderError('output_unavailable', `output could not be committed: ${error.message}`);
  } finally {
    if (!committed && tempPath) await rm(tempPath, { force: true }).catch(() => {});
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
  return { ok: true, mime: GAINMAP_MIME, width: normalised.expectedWidth, height: normalised.expectedHeight, hdr: 'hdr', path: output };
}

/**
 * Dependency-injected facade for the photo-edit service and tests.
 */
export function createGainMapRenderer({ sharp, maxBytes = GAINMAP_MAX_BYTES, maxPixels = GAINMAP_MAX_PIXELS } = {}) {
  return {
    inspect: (input) => inspectGainMap(input, { sharp, maxBytes, maxPixels }),
    render: (input, options = {}) => renderGainMapJpeg(input, { ...options, sharp, maxBytes, maxPixels }),
    validateOutput: (options = {}) => validateGainMapOutput({ ...options, sharp, maxBytes, maxPixels }),
    readLinear: (input) => readGainMapLinear(input, { sharp, maxBytes, maxPixels }),
  };
}

// Descriptive aliases keep the module easy to consume from validators that
// call the operation "detect" or "render" rather than "inspect" or the
// format-specific function name.  They are the same strict implementations.
export const detectGainMap = inspectGainMap;
export const renderGainMap = renderGainMapJpeg;



