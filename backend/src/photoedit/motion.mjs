/**
 * Motion (video / Live Photo movie) renderer for the photo editor.
 *
 * The browser editor's recipe is intentionally small: tin/tout, rot, flip,
 * crop and the six colour controls.  This module accepts that recipe and the
 * equivalent named fields used by the media worker.  It does not silently
 * turn HDR into SDR, drop an audio/data stream, or move a Live Photo's still
 * image time when the new time cannot be proven.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtemp, rename, rm, stat } from 'node:fs/promises';
import { dirname, extname, join } from 'node:path';
import { tmpdir } from 'node:os';

export const MOTION_RENDER_VERSION = 'motion-ffmpeg-v1';

const EPSILON = 1e-6;
const DOLBY_SIDECAR = /dovi|dolby vision|rpu/i;
const SUPPORTED_ENCODERS = Object.freeze({ sdr: 'libx264', hdr: 'libx265' });
const MOTION_PROTOCOL_WHITELIST = 'file,pipe';
const MOTION_FORMAT_WHITELIST = 'mov,matroska,webm,avi,mpegts,mpeg,ogg';

export class MotionError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'MotionError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const fail = (code, message, details) => { throw new MotionError(code, message, details); };

function finite(value, fallback = null) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function integer(value, fallback = null) {
  const n = finite(value, fallback);
  return n !== null && Number.isInteger(n) ? n : fallback;
}

function clamp(value, low, high) {
  return Math.max(low, Math.min(high, value));
}

function roundEven(value, { min = 2, max = Number.POSITIVE_INFINITY } = {}) {
  let n = Math.round(value);
  n -= n % 2;
  return clamp(n, min, max - (max % 2));
}

function seconds(value, name) {
  const n = finite(value);
  if (n === null || n < -EPSILON) fail('bad_recipe', `${name} must be a non-negative finite number`);
  return Math.max(0, n);
}

function ratio(value, name) {
  const n = finite(value);
  if (n === null || n < -EPSILON || n > 1 + EPSILON) fail('bad_recipe', `${name} must be between 0 and 1`);
  return clamp(n, 0, 1);
}

function control(value, name) {
  const n = finite(value, 0);
  if (n === null || n < -100 - EPSILON || n > 100 + EPSILON) fail('bad_recipe', `${name} must be between -100 and 100`);
  return clamp(n, -100, 100);
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normaliseDegrees(value) {
  const n = integer(value);
  if (n === null || ![0, 90, 180, 270].includes(((n % 360) + 360) % 360)) return null;
  return ((n % 360) + 360) % 360;
}

function recipeRotation(recipe) {
  // PE1 uses rot = number of counter-clockwise quarter turns.
  if (recipe.rot !== undefined) {
    const quarter = integer(recipe.rot);
    if (quarter === null || ![0, 1, 2, 3].includes(quarter)) fail('bad_recipe', 'rot must be 0, 1, 2 or 3');
    return quarter * 90;
  }
  const candidate = recipe.rotate ?? recipe.rotation ?? asObject(recipe.geometry).rotate;
  if (candidate === undefined) return 0;
  const degrees = normaliseDegrees(candidate);
  if (degrees === null) fail('bad_recipe', 'rotate must be one of 0, 90, 180 or 270 degrees');
  return degrees;
}

function recipeCrop(recipe) {
  const value = recipe.crop ?? asObject(recipe.geometry).crop;
  if (value === undefined || value === null) return { x: 0, y: 0, width: 1, height: 1 };
  if (Array.isArray(value)) {
    if (value.length !== 4) fail('bad_recipe', 'crop must be [x, y, width, height]');
    return { x: ratio(value[0], 'crop.x'), y: ratio(value[1], 'crop.y'), width: ratio(value[2], 'crop.width'), height: ratio(value[3], 'crop.height') };
  }
  const object = asObject(value);
  return {
    x: ratio(object.x ?? object.left ?? 0, 'crop.x'),
    y: ratio(object.y ?? object.top ?? 0, 'crop.y'),
    width: ratio(object.width ?? object.w ?? 1, 'crop.width'),
    height: ratio(object.height ?? object.h ?? 1, 'crop.height'),
  };
}

function recipeTrim(recipe) {
  const trim = asObject(recipe.trim);
  const startValue = recipe.tin ?? recipe.startSec ?? recipe.start ?? trim.startSec ?? trim.start ?? 0;
  const endValue = recipe.tout ?? recipe.endSec ?? recipe.end ?? trim.endSec ?? trim.end ?? null;
  return { startSec: seconds(startValue, 'trim start'), endSec: endValue === null || endValue === undefined ? null : seconds(endValue, 'trim end') };
}

function recipeColour(recipe) {
  const colour = { ...asObject(recipe.color), ...asObject(recipe.colour), ...asObject(recipe.adjustments) };
  const off = { ...asObject(recipe.off), ...asObject(colour.off) };
  const read = (short, ...long) => {
    for (const key of [short, ...long]) if (recipe[key] !== undefined) return recipe[key];
    for (const key of [short, ...long]) if (colour[key] !== undefined) return colour[key];
    return 0;
  };
  const values = {
    auto: clamp(finite(read('auto', 'automatic'), 0), 0, 100),
    exp: control(read('exp', 'exposure'), 'exposure'),
    hi: control(read('hi', 'highlights'), 'highlights'),
    sh: control(read('sh', 'shadows'), 'shadows'),
    con: control(read('con', 'contrast'), 'contrast'),
    sat: control(read('sat', 'saturation'), 'saturation'),
    warm: control(read('warm', 'temperature', 'colourTemperature'), 'temperature'),
    off,
  };
  // PE1's auto value is a deterministic strength, not a per-frame analyser.
  // Applying a bounded, fixed curve keeps the recipe useful for video and
  // avoids introducing a frame-to-frame exposure pump.
  if (values.auto > 0 && !off.auto) {
    values.exp += values.auto * 0.12;
    values.con += values.auto * 0.08;
    values.sat += values.auto * 0.05;
  }
  return values;
}

function colourIsIdentity(colour) {
  return ['exp', 'hi', 'sh', 'con', 'sat', 'warm'].every((key) => Math.abs(colour[key]) < EPSILON) && colour.auto < EPSILON;
}

function cropIsIdentity(crop) {
  return Math.abs(crop.x) < EPSILON && Math.abs(crop.y) < EPSILON && Math.abs(crop.width - 1) < EPSILON && Math.abs(crop.height - 1) < EPSILON;
}

function sourceOrientation(video) {
  const matrix = (video?.side_data_list ?? []).find((item) => /display matrix/i.test(String(item?.side_data_type ?? '')));
  const value = finite(matrix?.rotation, finite(video?.tags?.rotate, 0));
  if (value === null) return 0;
  const normalised = Math.round(value / 90) * 90;
  return ((normalised % 360) + 360) % 360;
}

function streamBitDepth(video) {
  const raw = integer(video?.bits_per_raw_sample);
  if (raw) return raw;
  const pixel = String(video?.pix_fmt ?? '').toLowerCase();
  if (/(12le|12be|p012|yuv444p12)/.test(pixel)) return 12;
  if (/(10le|10be|p010|yuv420p10|yuv422p10|yuv444p10)/.test(pixel)) return 10;
  return 8;
}

function hasDolbyVision(video) {
  return (video?.side_data_list ?? video?.sideData ?? []).some((item) => DOLBY_SIDECAR.test(String(item?.side_data_type ?? item?.sideDataType ?? '')) || item?.dv_profile != null || item?.dvProfile != null);
}

function sideDataType(sideData) {
  return String(sideData?.side_data_type ?? sideData?.sideDataType ?? '').toLowerCase();
}

function rationalParts(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return [value, 1];
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const text = String(value ?? '');
  const match = /^(\-?\d+(?:\.\d+)?)\s*\/\s*(\d+(?:\.\d+)?)$/.exec(text);
  if (match) return [Number(match[1]), Number(match[2])];
  const n = Number(text);
  return Number.isFinite(n) ? [n, 1] : null;
}

function rationalEqual(a, b, tolerance = 1e-7) {
  const left = rationalParts(a);
  const right = rationalParts(b);
  return left !== null && right !== null && Math.abs(left[0] / left[1] - right[0] / right[1]) <= tolerance;
}

function x265Coordinate(value) {
  const parts = rationalParts(value);
  if (!parts || parts[1] === 0) return null;
  return Math.round(parts[0] * 50000 / parts[1]);
}

function x265Luminance(value) {
  const parts = rationalParts(value);
  if (!parts || parts[1] === 0) return null;
  return Math.round(parts[0] * 10000 / parts[1]);
}

function masteringDisplayFromSideData(sideData) {
  const type = sideDataType(sideData);
  if (!type.includes('mastering display')) return null;
  const fields = {
    redX: sideData.red_x, redY: sideData.red_y,
    greenX: sideData.green_x, greenY: sideData.green_y,
    blueX: sideData.blue_x, blueY: sideData.blue_y,
    whitePointX: sideData.white_point_x, whitePointY: sideData.white_point_y,
    maxLuminance: sideData.max_luminance, minLuminance: sideData.min_luminance,
  };
  if (Object.values(fields).some((value) => rationalParts(value) === null)) return { valid: false, fields };
  const encoded = {
    redX: x265Coordinate(fields.redX), redY: x265Coordinate(fields.redY),
    greenX: x265Coordinate(fields.greenX), greenY: x265Coordinate(fields.greenY),
    blueX: x265Coordinate(fields.blueX), blueY: x265Coordinate(fields.blueY),
    whitePointX: x265Coordinate(fields.whitePointX), whitePointY: x265Coordinate(fields.whitePointY),
    maxLuminance: x265Luminance(fields.maxLuminance), minLuminance: x265Luminance(fields.minLuminance),
  };
  if (Object.values(encoded).some((value) => !Number.isInteger(value) || value < 0)) return { valid: false, fields };
  return { valid: true, ...encoded };
}

function contentLightLevelFromSideData(sideData) {
  const type = sideDataType(sideData);
  if (!type.includes('content light level')) return null;
  const maxCLL = integer(sideData.max_content ?? sideData.maxContent ?? sideData.max_cll ?? sideData.maxCLL);
  const maxFALL = integer(sideData.max_average ?? sideData.maxAverage ?? sideData.max_fall ?? sideData.maxFALL);
  if (!Number.isInteger(maxCLL) || !Number.isInteger(maxFALL) || maxCLL < 0 || maxFALL < 0) return { valid: false };
  return { valid: true, maxCLL, maxFALL };
}

function dynamicHdrType(sideData) {
  const type = sideDataType(sideData);
  if (DOLBY_SIDECAR.test(type) || /dolby vision|dovi configuration/.test(type)) return 'dolby-vision';
  if (/hdr10\+|hdr10 plus|smpte.?2094.?40|dynamic hdr/.test(type)) return 'hdr10-plus';
  return null;
}

function sameMasteringDisplay(left, right) {
  if (!left || !right || left.valid !== right.valid) return false;
  if (!left.valid) return JSON.stringify(left.fields) === JSON.stringify(right.fields);
  return ['redX', 'redY', 'greenX', 'greenY', 'blueX', 'blueY', 'whitePointX', 'whitePointY', 'maxLuminance', 'minLuminance'].every((key) => left[key] === right[key]);
}

function sameContentLightLevel(left, right) {
  return Boolean(left && right && left.valid === right.valid && (!left.valid || (left.maxCLL === right.maxCLL && left.maxFALL === right.maxFALL)));
}

function collectHdrMetadata(raw, video) {
  const sideData = [
    ...(video?.side_data_list ?? []),
    ...(Array.isArray(raw?.frames) ? raw.frames.flatMap((frame) => frame?.side_data_list ?? []) : []),
  ];
  let masteringDisplay = null;
  let contentLightLevel = null;
  let inconsistent = false;
  const dynamicTypes = new Set();
  for (const side of sideData) {
    const dynamic = dynamicHdrType(side);
    if (dynamic) dynamicTypes.add(dynamic);
    const mastering = masteringDisplayFromSideData(side);
    if (mastering) {
      if (!masteringDisplay) masteringDisplay = mastering;
      else if (!sameMasteringDisplay(masteringDisplay, mastering)) inconsistent = true;
    }
    const content = contentLightLevelFromSideData(side);
    if (content) {
      if (!contentLightLevel) contentLightLevel = content;
      else if (!sameContentLightLevel(contentLightLevel, content)) inconsistent = true;
    }
  }
  return {
    scanComplete: raw?.frameScanComplete === true || Array.isArray(raw?.frames),
    frameCount: Array.isArray(raw?.frames) ? raw.frames.length : 0,
    masteringDisplay,
    contentLightLevel,
    dynamicTypes: [...dynamicTypes],
    dynamic: dynamicTypes.size > 0,
    inconsistent,
  };
}

function x265HdrParams(metadata) {
  const params = [];
  if (metadata?.masteringDisplay) {
    const display = metadata.masteringDisplay;
    if (!display.valid) fail('hdr_metadata_unconfirmed', 'HDR mastering display metadata is present but malformed');
    params.push(`master-display=G(${display.greenX},${display.greenY})B(${display.blueX},${display.blueY})R(${display.redX},${display.redY})WP(${display.whitePointX},${display.whitePointY})L(${display.maxLuminance},${display.minLuminance})`);
  }
  if (metadata?.contentLightLevel) {
    if (!metadata.contentLightLevel.valid) fail('hdr_metadata_unconfirmed', 'HDR content light level metadata is present but malformed');
    params.push(`max-cll=${metadata.contentLightLevel.maxCLL},${metadata.contentLightLevel.maxFALL}`);
  }
  return params;
}

export function classifyMotionHdr(videoOrProbe) {
  const video = videoOrProbe?.video ?? videoOrProbe;
  if (!video) return 'unknown';
  if (hasDolbyVision(video)) return 'dolby-vision';
  const transfer = String(video.color_transfer ?? video.colorTransfer ?? '').toLowerCase();
  const primaries = String(video.color_primaries ?? video.colorPrimaries ?? '').toLowerCase();
  const space = String(video.color_space ?? video.colorSpace ?? '').toLowerCase();
  const depth = video.bitDepth ?? streamBitDepth(video);
  if (transfer === 'arib-std-b67' || transfer === 'hlg') return 'hlg';
  if (transfer === 'smpte2084' || transfer === 'pq') return 'pq';
  if (depth >= 10 && (primaries.includes('2020') || space.includes('2020'))) return 'unknown-hdr';
  return 'sdr';
}

function rate(text) {
  const [a, b] = String(text ?? '').split('/').map(Number);
  if (!Number.isFinite(a) || !Number.isFinite(b) || b === 0) return null;
  return a / b;
}

function stillPhotoTimeFromProbe(probe) {
  const keys = new Set([
    'still-image-time', 'still_image_time', 'com.apple.quicktime.still-image-time',
    'com.apple.quicktime.still_image_time', 'photo-time', 'photo_time',
  ]);
  const sources = [probe?.format?.tags, ...(probe?.streams ?? []).map((stream) => stream?.tags)];
  for (const tags of sources) {
    for (const [key, value] of Object.entries(tags ?? {})) {
      const normalised = key.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
      if (keys.has(key.toLowerCase()) || keys.has(normalised)) {
        const number = finite(value);
        if (number !== null) return number;
      }
    }
  }
  return null;
}

export function parseMotionProbe(raw) {
  const streams = Array.isArray(raw?.streams) ? raw.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video' && stream.disposition?.attached_pic !== 1) ?? null;
  const format = raw?.format ?? {};
  const audio = streams.filter((stream) => stream.codec_type === 'audio');
  const data = streams.filter((stream) => stream.codec_type === 'data');
  const subtitles = streams.filter((stream) => stream.codec_type === 'subtitle');
  const durationSec = finite(format.duration, finite(video?.duration));
  const fps = rate(video?.avg_frame_rate) ?? rate(video?.r_frame_rate);
  const result = {
    raw,
    durationSec,
    formatName: String(format.format_name ?? ''),
    formatTags: { ...(format.tags ?? {}) },
    video: video ? {
      index: video.index,
      codec: String(video.codec_name ?? ''),
      codecTag: String(video.codec_tag_string ?? ''),
      profile: String(video.profile ?? ''),
      width: integer(video.width),
      height: integer(video.height),
      displayWidth: sourceOrientation(video) % 180 ? integer(video.height) : integer(video.width),
      displayHeight: sourceOrientation(video) % 180 ? integer(video.width) : integer(video.height),
      fps,
      pixFmt: String(video.pix_fmt ?? ''),
      bitDepth: streamBitDepth(video),
      colorRange: video.color_range ?? null,
      colorSpace: video.color_space ?? null,
      colorTransfer: video.color_transfer ?? null,
      colorPrimaries: video.color_primaries ?? null,
      sampleAspectRatio: video.sample_aspect_ratio ?? null,
      orientation: sourceOrientation(video),
      tags: { ...(video.tags ?? {}) },
      sideData: Array.isArray(video.side_data_list) ? video.side_data_list : [],
      raw: video,
    } : null,
    audio: audio.map((stream) => ({
      index: stream.index,
      codec: String(stream.codec_name ?? ''),
      channels: integer(stream.channels, 2),
      sampleRate: integer(stream.sample_rate),
      layout: stream.channel_layout ?? null,
      tags: { ...(stream.tags ?? {}) },
      raw: stream,
    })),
    data: data.map((stream) => ({ index: stream.index, codec: String(stream.codec_name ?? stream.codec_tag_string ?? ''), raw: stream })),
    subtitles: subtitles.map((stream) => ({ index: stream.index, codec: String(stream.codec_name ?? ''), raw: stream })),
    hdr: classifyMotionHdr(video),
    hdrMetadata: collectHdrMetadata(raw, video),
    stillPhotoTime: stillPhotoTimeFromProbe(raw),
  };
  result.isVfr = Boolean(video && fps && rate(video.r_frame_rate) && Math.abs(fps - rate(video.r_frame_rate)) > 0.001);
  return result;
}

export function normalizeMotionRecipe(recipe = {}, probe = null) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) fail('bad_recipe', 'recipe must be an object');
  const crop = recipeCrop(recipe);
  if (crop.width <= EPSILON || crop.height <= EPSILON || crop.x + crop.width > 1 + EPSILON || crop.y + crop.height > 1 + EPSILON) {
    fail('bad_recipe', 'crop must stay inside the displayed frame');
  }
  const trim = recipeTrim(recipe);
  const colour = recipeColour(recipe);
  const geometry = asObject(recipe.geometry);
  const mirror = recipe.flip ?? recipe.mirror ?? geometry.flip ?? false;
  if (typeof mirror !== 'boolean' && mirror !== 'horizontal' && mirror !== 'vertical') fail('bad_recipe', 'flip/mirror must be boolean or horizontal/vertical');
  const mute = recipe.mute === true || asObject(recipe.audio).mute === true;
  const durationSec = finite(probe?.durationSec);
  if (durationSec !== null) {
    if (trim.startSec > durationSec + EPSILON) fail('bad_recipe', 'trim start is after the source duration');
    if (trim.endSec !== null && trim.endSec > durationSec + EPSILON) fail('bad_recipe', 'trim end is after the source duration');
  }
  if (trim.endSec !== null && trim.endSec <= trim.startSec + EPSILON) fail('bad_recipe', 'trim end must be after trim start');
  const outputStillTime = recipe.stillPhotoTime === null || recipe.stillPhotoTime === undefined ? null : seconds(recipe.stillPhotoTime, 'stillPhotoTime');
  // These are renderer invariants, not user-facing knobs.  Refuse a recipe
  // that tries to turn them off so a caller cannot accidentally ship a
  // visually plausible but metadata-damaged asset.
  if (recipe.allowDolbyVisionReencode === true) fail('unsupported_combination', 'Dolby Vision re-encoding cannot be enabled by a client recipe');
  if (recipe.preserveMetadata === false) fail('unsupported_combination', 'motion rendering always preserves container metadata');
  if (recipe.preserveData === false) fail('unsupported_combination', 'motion rendering always preserves timed metadata streams');
  const normalised = {
    renderVersion: typeof recipe.renderVersion === 'string' && recipe.renderVersion.trim() ? recipe.renderVersion.trim() : MOTION_RENDER_VERSION,
    trim,
    crop,
    rotate: recipeRotation(recipe),
    mirror,
    colour,
    mute,
    stillPhotoTime: outputStillTime,
    stillPhotoTimeRelative: recipe.stillPhotoTimeRelative === true,
    live: recipe.live !== false,
    codec: recipe.codec ?? recipe.videoCodec ?? 'auto',
    hardware: recipe.hardware === true,
    quality: recipe.quality ?? 'balanced',
    preserveData: true,
    preserveMetadata: true,
    sourceOrientation: finite(probe?.video?.orientation, 0) ?? 0,
  };
  if (!['auto', 'h264', 'hevc'].includes(normalised.codec)) fail('bad_recipe', 'codec must be auto, h264 or hevc');
  if (!['fast', 'balanced', 'high'].includes(normalised.quality)) fail('bad_recipe', 'quality must be fast, balanced or high');
  for (const [name, value] of [['smooth', recipe.smooth ?? asObject(recipe.beauty).smooth ?? 0], ['bright', recipe.bright ?? asObject(recipe.beauty).bright ?? 0]]) {
    if (Math.abs(control(value, name)) > EPSILON) fail('unsupported_combination', `${name} is a photo-only adjustment and cannot be applied to video`);
  }
  return normalised;
}

export function motionRecipeIsIdentity(recipe, probe = null) {
  const normalised = normalizeMotionRecipe(recipe, probe);
  return normalised.trim.startSec < EPSILON && normalised.trim.endSec === null && normalised.rotate === 0 && normalised.mirror === false &&
    cropIsIdentity(normalised.crop) && colourIsIdentity(normalised.colour) && !normalised.mute && normalised.stillPhotoTime === null;
}

// PE1's rot=1/90 means a left (counter-clockwise) turn.  Keep this separate
// from the source display-matrix bake: a file's `rotate` tag describes how a
// player should display the stored pixels, while the editor recipe describes
// what the user asked to do to that displayed frame.
function recipeRotationFilter(degrees) {
  if (degrees === 90) return 'transpose=cclock';
  if (degrees === 180) return 'hflip,vflip';
  if (degrees === 270) return 'transpose=clock';
  return null;
}

function displayRotationFilter(degrees) {
  // ffprobe's display matrix rotation is the counter-clockwise transform a
  // player applies to the stored pixels (the inverse of the recipe's intent).
  if (degrees === 90) return 'transpose=cclock';
  if (degrees === 180) return 'hflip,vflip';
  if (degrees === 270) return 'transpose=clock';
  return null;
}

function colourFilters(colour) {
  const filters = [];
  const brightness = clamp(colour.exp / 100 * 0.5, -0.5, 0.5);
  const contrast = clamp(1 + colour.con / 100, 0.1, 4);
  const saturation = clamp(1 + colour.sat / 100, 0, 4);
  if (Math.abs(brightness) > EPSILON || Math.abs(contrast - 1) > EPSILON || Math.abs(saturation - 1) > EPSILON) {
    filters.push(`eq=brightness=${brightness.toFixed(6)}:contrast=${contrast.toFixed(6)}:saturation=${saturation.toFixed(6)}`);
  }
  const shadow = colour.sh / 100 * 0.25;
  const highlight = colour.hi / 100 * 0.25;
  const warm = colour.warm / 100 * 0.2;
  if (Math.abs(shadow) > EPSILON || Math.abs(highlight) > EPSILON || Math.abs(warm) > EPSILON) {
    const shadowRed = clamp(shadow + warm, -1, 1);
    const shadowBlue = clamp(shadow - warm, -1, 1);
    const midRed = clamp(warm * 0.6, -1, 1);
    const midBlue = clamp(-warm * 0.6, -1, 1);
    const highRed = clamp(highlight + warm, -1, 1);
    const highBlue = clamp(highlight - warm, -1, 1);
    filters.push(`colorbalance=rs=${shadowRed.toFixed(6)}:gs=${shadow.toFixed(6)}:bs=${shadowBlue.toFixed(6)}:rm=${midRed.toFixed(6)}:gm=0:bm=${midBlue.toFixed(6)}:rh=${highRed.toFixed(6)}:gh=${highlight.toFixed(6)}:bh=${highBlue.toFixed(6)}`);
  }
  return filters;
}

function expectedGeometry(probe, recipe) {
  const source = probe.video;
  let width = source.displayWidth ?? source.width;
  let height = source.displayHeight ?? source.height;
  if (recipe.rotate % 180) [width, height] = [height, width];
  const crop = recipe.crop;
  const x = roundEven(crop.x * width, { min: 0, max: width });
  const y = roundEven(crop.y * height, { min: 0, max: height });
  const right = roundEven((crop.x + crop.width) * width, { min: 2, max: width });
  const bottom = roundEven((crop.y + crop.height) * height, { min: 2, max: height });
  const cropWidth = Math.max(2, right - x - ((right - x) % 2));
  const cropHeight = Math.max(2, bottom - y - ((bottom - y) % 2));
  return { width: cropIsIdentity(crop) ? width : cropWidth, height: cropIsIdentity(crop) ? height : cropHeight, crop: { x, y, width: cropWidth, height: cropHeight } };
}

function trimOutputDuration(probe, recipe) {
  if (probe.durationSec === null) return null;
  return Math.max(0, (recipe.trim.endSec ?? probe.durationSec) - recipe.trim.startSec);
}

function sourceStillTime(probe, recipe) {
  const input = probe.stillPhotoTime;
  if (input === null && recipe.stillPhotoTime === null) return null;
  let absolute = recipe.stillPhotoTime;
  if (absolute === null) absolute = input;
  if (absolute === null) return null;
  if (recipe.stillPhotoTimeRelative) return absolute;
  if (recipe.trim.startSec > absolute + EPSILON || (recipe.trim.endSec !== null && absolute > recipe.trim.endSec + EPSILON)) {
    fail('still_photo_time_outside_trim', 'the Live Photo still moment is outside the selected video range; choose a new still moment explicitly');
  }
  return Math.max(0, absolute - recipe.trim.startSec);
}

function hasVisualChange(recipe) {
  return recipe.rotate !== 0 || recipe.mirror !== false || !cropIsIdentity(recipe.crop) || !colourIsIdentity(recipe.colour);
}

function isNoOp(recipe) {
  return recipe.trim.startSec < EPSILON && recipe.trim.endSec === null && !hasVisualChange(recipe) && !recipe.mute && recipe.stillPhotoTime === null;
}

export function validateMotionRecipe(recipe, probe) {
  if (!probe?.video) fail('input_not_video', 'motion rendering requires a video stream');
  const normalised = normalizeMotionRecipe(recipe, probe);
  const hdr = probe.hdr;
  const hdrMetadata = probe.hdrMetadata ?? { scanComplete: false, masteringDisplay: null, contentLightLevel: null, dynamic: false, dynamicTypes: [], inconsistent: false };
  const changed = !isNoOp(normalised);
  if (hdr === 'unknown-hdr' && changed) fail('hdr_unconfirmed', 'HDR transfer metadata is incomplete or contradictory; refusing to render over the source');
  if (hdr === 'pq' && changed && (!hdrMetadata.scanComplete || hdrMetadata.frameCount < 1)) fail('hdr_metadata_unconfirmed', 'PQ/HDR10 metadata was not fully scanned; refusing to render over the source');
  if (changed && (hdrMetadata.masteringDisplay?.valid === false || hdrMetadata.contentLightLevel?.valid === false)) fail('hdr_metadata_unconfirmed', 'HDR10 mastering display or content light metadata is malformed');
  if (hdrMetadata.inconsistent) fail('hdr_metadata_inconsistent', 'HDR mastering display or content light metadata changes across the scanned frames');
  if (hdrMetadata.dynamic && changed) fail('dynamic_hdr_reencode_unsupported', `dynamic HDR metadata (${hdrMetadata.dynamicTypes.join(', ')}) cannot be safely rewritten by this renderer`);
  if (hdr === 'dolby-vision' && changed) {
    fail('dolby_vision_reencode_unsupported', 'Dolby Vision edits require a verified Apple/FFmpeg metadata path; no SDR or plain HEVC fallback is allowed');
  }
  if (probe.data.length && changed && hdr === 'dolby-vision') fail('dolby_vision_data_unsupported', 'Dolby Vision timed metadata cannot be safely rewritten by this renderer');
  sourceStillTime(probe, normalised);
  return normalised;
}

function quoteNumber(n) {
  return Number(n).toFixed(6).replace(/0+$/, '').replace(/\.$/, '') || '0';
}

export function buildMotionFilter({ probe, recipe, inputOriented = false }) {
  const expected = expectedGeometry(probe, recipe);
  const filters = [];
  const sourceRotation = probe.video.orientation ?? 0;
  const sourceTransform = displayRotationFilter(sourceRotation);
  if (!inputOriented && sourceTransform) filters.push(sourceTransform);
  const recipeTransform = recipeRotationFilter(recipe.rotate);
  if (recipe.mirror === true || recipe.mirror === 'horizontal') filters.push('hflip');
  if (recipe.mirror === 'vertical') filters.push('vflip');
  if (recipeTransform) filters.push(recipeTransform);
  if (!cropIsIdentity(recipe.crop)) filters.push(`crop=${expected.crop.width}:${expected.crop.height}:${expected.crop.x}:${expected.crop.y}`);
  filters.push(...colourFilters(recipe.colour));
  filters.push('setsar=1');
  const hdr = probe.hdr !== 'sdr';
  filters.push(`format=${hdr ? 'yuv420p10le' : 'yuv420p'}`);
  return { filter: filters.join(','), expected };
}

function buildAudioFilter({ probe, recipe }) {
  const needsTrim = recipe.trim.startSec > EPSILON || recipe.trim.endSec !== null;
  const needsMute = recipe.mute;
  if (!probe.audio.length || (!needsTrim && !needsMute)) return { filter: null, labels: [] };
  const labels = [];
  const parts = [];
  for (let i = 0; i < probe.audio.length; i += 1) {
    const chain = [];
    if (needsTrim) chain.push(`atrim=start=${quoteNumber(recipe.trim.startSec)}${recipe.trim.endSec === null ? '' : `:end=${quoteNumber(recipe.trim.endSec)}`}`, 'asetpts=PTS-STARTPTS');
    if (needsMute) chain.push('volume=0');
    const label = `motion_a${i}`;
    parts.push(`[0:a:${i}]${chain.join(',')}[${label}]`);
    labels.push(label);
  }
  return { filter: parts.join(';'), labels };
}

function outputExtension(output) {
  return extname(output).toLowerCase();
}

function assertLocalPath(value, name) {
  if (typeof value !== 'string' || !value.trim()) fail('bad_request', `${name} must be a local path`);
  const path = value.trim();
  // Motion accepts paths, never ffmpeg protocol URLs or concat/list inputs.
  // The protocol and demuxer whitelists below are defence in depth for the
  // spawned process; rejecting here gives callers a stable error code.
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || /[\r\n]/.test(path)) fail('unsafe_input', `${name} must be a local filesystem path`);
  return path;
}

function encoderFor(probe, recipe, capabilities = null) {
  const hdr = probe.hdr !== 'sdr';
  if (recipe.codec === 'h264' && hdr) fail('hdr_codec_mismatch', 'HDR output cannot use H.264 without an explicit SDR conversion');
  if (recipe.codec === 'h264') return 'libx264';
  if (recipe.codec === 'hevc') return 'libx265';
  if (hdr) {
    const metadata = probe.hdrMetadata;
    if (probe.hdr === 'pq' && (metadata?.masteringDisplay || metadata?.contentLightLevel)) return 'libx265';
    if (capabilities?.encoders?.hevc_videotoolbox && recipe.hardware === true) return 'hevc_videotoolbox';
    return SUPPORTED_ENCODERS.hdr;
  }
  return SUPPORTED_ENCODERS.sdr;
}

function qualityArgs(recipe, encoder, hdr, probe) {
  if (encoder === 'hevc_videotoolbox') {
    const bitrate = recipe.quality === 'high' ? '30M' : recipe.quality === 'fast' ? '12M' : '20M';
    return ['-b:v', bitrate, '-tag:v', 'hvc1', '-allow_sw', '1'];
  }
  if (encoder === 'libx265') {
    const x265 = ['repeat-headers=1'];
    if (hdr && probe?.hdr === 'pq') x265.push(...x265HdrParams(probe.hdrMetadata));
    return ['-preset', recipe.quality === 'fast' ? 'veryfast' : recipe.quality === 'high' ? 'slow' : 'medium', '-crf', recipe.quality === 'high' ? '16' : recipe.quality === 'fast' ? '23' : '18', '-profile:v', 'main10', '-tag:v', 'hvc1', '-x265-params', x265.join(':')];
  }
  return ['-preset', recipe.quality === 'fast' ? 'veryfast' : recipe.quality === 'high' ? 'slow' : 'medium', '-crf', recipe.quality === 'high' ? '16' : recipe.quality === 'fast' ? '23' : '18', '-profile:v', 'high'];
}

function metadataArgs(probe, recipe, stillTime, filtered) {
  const args = [];
  args.push('-map_metadata', '0');
  if (filtered) {
    // We bake the input display matrix into pixels before applying the recipe.
    args.push('-metadata:s:v:0', 'rotate=0');
  }
  if (stillTime !== null) args.push('-metadata', `com.apple.quicktime.still-image-time=${quoteNumber(stillTime)}`);
  if (probe.video?.colorRange) args.push('-color_range', String(probe.video.colorRange));
  if (probe.video?.colorSpace && probe.hdr !== 'sdr') args.push('-colorspace', String(probe.video.colorSpace));
  if (probe.video?.colorTransfer && probe.hdr !== 'sdr') args.push('-color_trc', String(probe.video.colorTransfer));
  if (probe.video?.colorPrimaries && probe.hdr !== 'sdr') args.push('-color_primaries', String(probe.video.colorPrimaries));
  return args;
}

export function buildMotionArgs({ input, output, probe, recipe, capabilities = null }) {
  input = assertLocalPath(input, 'input');
  output = assertLocalPath(output, 'output');
  const normalised = validateMotionRecipe(recipe, probe);
  const stillTime = sourceStillTime(probe, normalised);
  if (isNoOp(normalised)) {
    const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-copy_unknown', '-protocol_whitelist', MOTION_PROTOCOL_WHITELIST, '-format_whitelist', MOTION_FORMAT_WHITELIST, '-i', input, '-map', '0', '-c', 'copy'];
    args.push(...metadataArgs(probe, normalised, stillTime, false), '-movflags', '+faststart', '-y', output);
    return { args, mode: 'copy', expected: { durationSec: probe.durationSec, width: probe.video.displayWidth ?? probe.video.width, height: probe.video.displayHeight ?? probe.video.height }, stillPhotoTime: stillTime };
  }
  // FFmpeg applies its input display matrix before the filter graph. This
  // also works with the Debian bookworm FFmpeg 5.1 build installed in the Docker image.
  const visual = buildMotionFilter({ probe, recipe: normalised, inputOriented: true });
  const audio = buildAudioFilter({ probe, recipe: normalised });
  const filterParts = [`[0:v:0]${normalised.trim.startSec > EPSILON || normalised.trim.endSec !== null ? `trim=start=${quoteNumber(normalised.trim.startSec)}${normalised.trim.endSec === null ? '' : `:end=${quoteNumber(normalised.trim.endSec)}`},setpts=PTS-STARTPTS,` : ''}${visual.filter}[motion_v]`];
  if (audio.filter) filterParts.push(audio.filter);
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-copy_unknown', '-protocol_whitelist', MOTION_PROTOCOL_WHITELIST, '-format_whitelist', MOTION_FORMAT_WHITELIST, '-i', input, '-filter_complex', filterParts.join(';'), '-map', '[motion_v]'];
  if (audio.labels.length) for (const label of audio.labels) args.push('-map', `[${label}]`);
  else args.push('-map', '0:a?');
  if (probe.data.length) args.push('-map', '0:d?');
  if (probe.subtitles.length) args.push('-map', '0:s?');
  const encoder = encoderFor(probe, normalised, capabilities);
  args.push('-c:v', encoder, ...qualityArgs(normalised, encoder, probe.hdr !== 'sdr', probe));
  if (audio.labels.length) {
    args.push('-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-c:a', 'copy');
  }
  if (probe.data.length) args.push('-c:d', 'copy');
  if (probe.subtitles.length) args.push('-c:s', 'copy');
  args.push(...metadataArgs(probe, normalised, stillTime, true));
  // MOV/MP4 edit lists preserve presentation time despite negative decoding
  // timestamps from B-frames. Shifting every track moves the Live photo moment.
  args.push('-fps_mode', 'passthrough', '-avoid_negative_ts', 'disabled');
  if (['.mp4', '.m4v', '.mov'].includes(outputExtension(output))) args.push('-movflags', '+faststart');
  args.push('-y', output);
  return { args, mode: 'encode', expected: { durationSec: trimOutputDuration(probe, normalised), width: visual.expected.width, height: visual.expected.height }, stillPhotoTime: stillTime, encoder };
}

function spawnProcess(spawnImpl, bin, args, { signal, onStdout } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try { child = spawnImpl(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) { reject(error); return; }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const abort = () => { try { child.kill('SIGTERM'); } catch {} };
    if (signal) {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); onStdout?.(chunk.toString()); });
    child.stderr?.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-100_000); });
    const done = (code, error = null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', abort);
      if (error) reject(error); else resolve({ code: code ?? -1, stdout, stderr });
    };
    child.once('error', (error) => done(-1, error));
    child.once('close', (code) => done(code));
  });
}

async function probePath(ffprobePath, path, { spawnImpl, signal } = {}) {
  path = assertLocalPath(path, 'input');
  const baseArgs = ['-v', 'error', '-protocol_whitelist', MOTION_PROTOCOL_WHITELIST, '-format_whitelist', MOTION_FORMAT_WHITELIST, '-print_format', 'json', '-show_format', '-show_streams', path];
  const result = await spawnProcess(spawnImpl, ffprobePath, baseArgs, { signal });
  if (result.code !== 0) fail('probe_failed', `ffprobe failed for ${path}: ${result.stderr.trim().slice(-800)}`);
  let raw;
  try { raw = JSON.parse(result.stdout); } catch { fail('probe_failed', `ffprobe returned invalid JSON for ${path}`); }
  // Keep the stream probe small (audio streams must stay visible), then scan
  // only video-frame side data for HDR SEI.  This avoids duplicating every
  // audio frame in a long recording while still checking the complete video
  // stream for dynamic metadata.
  const frameArgs = ['-v', 'error', '-protocol_whitelist', MOTION_PROTOCOL_WHITELIST, '-format_whitelist', MOTION_FORMAT_WHITELIST, '-print_format', 'json', '-select_streams', 'v:0', '-show_frames', '-show_entries', 'frame=side_data_list', path];
  const frames = await spawnProcess(spawnImpl, ffprobePath, frameArgs, { signal });
  if (frames.code !== 0) fail('probe_failed', `ffprobe HDR frame scan failed for ${path}: ${frames.stderr.trim().slice(-800)}`);
  try {
    const frameJson = JSON.parse(frames.stdout);
    raw.frames = Array.isArray(frameJson.frames) ? frameJson.frames : [];
    raw.frameScanComplete = true;
  } catch { fail('probe_failed', `ffprobe HDR frame scan returned invalid JSON for ${path}`); }
  return parseMotionProbe(raw);
}

async function binaryAvailable(spawnImpl, bin) {
  try {
    const result = await spawnProcess(spawnImpl, bin, ['-version']);
    return result.code === 0;
  } catch { return false; }
}

async function encoderAvailable(spawnImpl, ffmpegPath, name) {
  try {
    const result = await spawnProcess(spawnImpl, ffmpegPath, ['-hide_banner', '-encoders']);
    return result.code === 0 && new RegExp(`\\b${name.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\b`).test(result.stdout);
  } catch { return false; }
}

export const MOTION_CAPABILITIES = Object.freeze({
  renderer: true,
  recipe: MOTION_RENDER_VERSION,
  trim: { accurate: true, copyOnlyWhenExplicit: true },
  geometry: { crop: true, rotate: [0, 90, 180, 270], mirror: ['horizontal', 'vertical'] },
  colour: { exposure: true, highlights: true, shadows: true, contrast: true, saturation: true, temperature: true },
  audio: { preserveTracks: true, mute: true, trim: true },
  orientation: { bakeDisplayMatrix: true, preserveOnCopy: true },
  hdr: { sdr: true, hlg: true, pq: true, masteringDisplay: true, contentLightLevel: true, dynamicCopyVerify: true, dolbyVisionCopy: true, dynamicReencode: false, dolbyVisionReencode: false },
  live: { pairedRecipe: true, normalizedGeometry: true, stillPhotoTime: true, keyPhotoReselectRequired: true },
  failClosed: ['unknown-hdr', 'hdr-metadata-unconfirmed', 'dynamic-hdr-reencode-unsupported', 'dolby-vision-reencode-unsupported', 'still-photo-time-outside-trim', 'timed-metadata-not-preserved'],
});

export async function getMotionCapabilities({ ffmpegPath = 'ffmpeg', ffprobePath = 'ffprobe', spawnImpl = nodeSpawn } = {}) {
  const [ffmpeg, ffprobe, hevcVideoToolbox, libx264, libx265] = await Promise.all([
    binaryAvailable(spawnImpl, ffmpegPath), binaryAvailable(spawnImpl, ffprobePath),
    encoderAvailable(spawnImpl, ffmpegPath, 'hevc_videotoolbox'), encoderAvailable(spawnImpl, ffmpegPath, 'libx264'), encoderAvailable(spawnImpl, ffmpegPath, 'libx265'),
  ]);
  return { ...MOTION_CAPABILITIES, ffmpeg, ffprobe, encoders: { hevc_videotoolbox: hevcVideoToolbox, libx264, libx265 }, usable: ffmpeg && ffprobe && (libx264 || libx265) };
}

export const motionCapabilities = getMotionCapabilities;

function outputExists(path) {
  return stat(path).then(() => true, () => false);
}

async function tempOutput(output) {
  const dir = dirname(output);
  const base = await mkdtemp(join(dir, '.motion-'));
  return join(base, `render${extname(output) || '.mp4'}`);
}

async function verifyOutput({ inputProbe, outputProbe, plan, recipe }) {
  if (!outputProbe.video) fail('output_invalid', 'rendered output has no video stream');
  if (inputProbe.audio.length !== outputProbe.audio.length) fail('audio_track_lost', 'rendered output changed the number of audio tracks');
  const expected = plan.expected;
  if (expected.width && expected.height && (outputProbe.video.width !== expected.width || outputProbe.video.height !== expected.height)) {
    fail('geometry_not_verified', `rendered dimensions ${outputProbe.video.width}x${outputProbe.video.height} do not match expected ${expected.width}x${expected.height}`);
  }
  if (expected.durationSec !== null && outputProbe.durationSec !== null) {
    const tolerance = Math.max(0.15, 2 / (outputProbe.video.fps || inputProbe.video.fps || 30));
    if (Math.abs(outputProbe.durationSec - expected.durationSec) > tolerance) fail('duration_not_verified', `rendered duration ${outputProbe.durationSec.toFixed(3)} does not match expected ${expected.durationSec.toFixed(3)}`);
  }
  if (inputProbe.hdr !== 'sdr' && outputProbe.hdr !== inputProbe.hdr) fail('hdr_metadata_lost', `source HDR ${inputProbe.hdr} was rendered as ${outputProbe.hdr}`);
  const sourceHdrMetadata = inputProbe.hdrMetadata;
  const outputHdrMetadata = outputProbe.hdrMetadata;
  if (sourceHdrMetadata?.dynamic) {
    for (const type of sourceHdrMetadata.dynamicTypes) if (!outputHdrMetadata?.dynamicTypes?.includes(type)) fail('dynamic_hdr_metadata_lost', `output is missing dynamic HDR metadata: ${type}`);
  }
  if (sourceHdrMetadata?.masteringDisplay) {
    if (!sameMasteringDisplay(sourceHdrMetadata.masteringDisplay, outputHdrMetadata?.masteringDisplay)) fail('hdr_mastering_display_lost', 'output mastering display metadata does not match the source');
  }
  if (sourceHdrMetadata?.contentLightLevel) {
    if (!sameContentLightLevel(sourceHdrMetadata.contentLightLevel, outputHdrMetadata?.contentLightLevel)) fail('hdr_content_light_lost', 'output content light level metadata does not match the source');
  }
  if (plan.mode === 'encode' && outputProbe.video.orientation !== 0) fail('orientation_not_verified', 'rendered display orientation was not baked into pixels');
  if (inputProbe.data.length && outputProbe.data.length < inputProbe.data.length) fail('timed_metadata_lost', 'one or more timed metadata streams were not preserved');
  if (plan.stillPhotoTime !== null) {
    if (outputProbe.stillPhotoTime === null) fail('still_photo_time_not_verified', 'rendered output does not expose a verified still image time');
    if (Math.abs(outputProbe.stillPhotoTime - plan.stillPhotoTime) > 0.02) fail('still_photo_time_not_verified', 'rendered still image time does not match the trimmed time');
  }
}

export function createMotionRenderer({ ffmpegPath = 'ffmpeg', ffprobePath = 'ffprobe', spawnImpl = nodeSpawn, log = () => {}, capabilities = null } = {}) {
  let cachedCapabilities = capabilities;
  return {
    async capabilities() {
      cachedCapabilities ??= await getMotionCapabilities({ ffmpegPath, ffprobePath, spawnImpl });
      return cachedCapabilities;
    },
    async probe(path, options = {}) { return probePath(ffprobePath, path, { spawnImpl, ...options }); },
    async render({ input, output, recipe = {}, overwrite = false, signal, onProgress } = {}) {
      input = assertLocalPath(input, 'input');
      output = assertLocalPath(output, 'output');
      if (input === output) fail('same_path', 'motion renderer will not overwrite the input path');
      if (!overwrite && await outputExists(output)) fail('output_exists', `output already exists: ${output}`);
      const inputProbe = await probePath(ffprobePath, input, { spawnImpl, signal });
      const normalised = validateMotionRecipe(recipe, inputProbe);
      const caps = cachedCapabilities ?? await this.capabilities();
      if (!caps.ffmpeg || !caps.ffprobe) fail('missing_tool', 'ffmpeg and ffprobe are required for motion rendering');
      if (normalised.codec === 'h264' && !caps.encoders?.libx264) fail('missing_encoder', 'libx264 is unavailable');
      const requiresX265Metadata = inputProbe.hdr === 'pq' && (inputProbe.hdrMetadata?.masteringDisplay || inputProbe.hdrMetadata?.contentLightLevel);
      if (requiresX265Metadata && !caps.encoders?.libx265) fail('missing_encoder', 'libx265 is required to carry HDR10 mastering/content-light metadata');
      if ((normalised.codec === 'hevc' || (normalised.codec === 'auto' && inputProbe.hdr !== 'sdr')) && !caps.encoders?.libx265 && !(normalised.hardware && caps.encoders?.hevc_videotoolbox)) fail('missing_encoder', 'an HDR-capable HEVC encoder is unavailable');
      const plan = buildMotionArgs({ input, output, probe: inputProbe, recipe: normalised, capabilities: caps });
      const temporary = await tempOutput(output);
      try {
        const duration = plan.expected.durationSec ?? inputProbe.durationSec ?? 1;
        const result = await spawnProcess(spawnImpl, ffmpegPath, plan.args.map((arg) => arg === output ? temporary : arg), {
          signal,
          onStdout(chunk) {
            const match = /out_time_(?:us|ms)=(\d+)/.exec(String(chunk));
            if (match && duration > 0) onProgress?.(clamp(Number(match[1]) / 1e6 / duration, 0, 1));
          },
        });
        if (result.code !== 0) fail('render_failed', `ffmpeg failed: ${result.stderr.trim().slice(-1200)}`);
        const outputProbe = await probePath(ffprobePath, temporary, { spawnImpl, signal });
        await verifyOutput({ inputProbe, outputProbe, plan, recipe: normalised });
        await rename(temporary, output);
        onProgress?.(1);
        log({ input, output, recipe: normalised.renderVersion, mode: plan.mode, hdr: outputProbe.hdr });
        return output;
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        if (error instanceof MotionError) throw error;
        throw new MotionError('render_failed', error?.message ?? String(error));
      } finally {
        await rm(dirname(temporary), { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

export async function renderMotion(options = {}) {
  const renderer = options.renderer ?? createMotionRenderer(options);
  return renderer.render(options);
}

export function buildLiveMotionRecipe(recipe, { photoProbe = null, videoProbe = null } = {}) {
  if (!videoProbe?.video) fail('input_not_video', 'Live motion rendering requires a paired video stream');
  if (videoProbe.stillPhotoTime === null && recipe?.stillPhotoTime == null) {
    fail('still_photo_time_unavailable', 'the paired Live movie has no verified still image time; provide an explicit stillPhotoTime before rendering');
  }
  const normalised = normalizeMotionRecipe(recipe, videoProbe);
  if (normalised.live === false) fail('live_disabled', 'the recipe disables the Live movie; do not render a paired video');
  const photo = photoProbe?.video ?? photoProbe;
  if (photo && (photo.width ?? photo.displayWidth) <= 0) fail('live_photo_invalid', 'paired still photo dimensions are unavailable');
  return {
    ...normalised,
    livePair: true,
    sync: {
      coordinateSpace: 'display-normalized',
      crop: { ...normalised.crop },
      rotate: normalised.rotate,
      mirror: normalised.mirror,
      colour: { ...normalised.colour },
      photoDimensions: photo ? { width: photo.displayWidth ?? photo.width, height: photo.displayHeight ?? photo.height } : null,
      videoDimensions: { width: videoProbe.video.displayWidth ?? videoProbe.video.width, height: videoProbe.video.displayHeight ?? videoProbe.video.height },
    },
  };
}

export async function renderLiveMotion({ photoInput, videoInput, photoProbe = null, videoOutput, recipe = {}, renderer = null, ...options } = {}) {
  if (typeof videoInput !== 'string' || typeof videoOutput !== 'string') fail('bad_request', 'photoInput, videoInput and videoOutput paths are required for Live rendering');
  const worker = renderer ?? createMotionRenderer(options);
  const videoReport = await worker.probe(videoInput);
  const stillReport = photoProbe ?? (photoInput ? await worker.probe(photoInput).catch(() => null) : null);
  const pairedRecipe = buildLiveMotionRecipe(recipe, { photoProbe: stillReport, videoProbe: videoReport });
  const output = await worker.render({ input: videoInput, output: videoOutput, recipe: pairedRecipe, ...options });
  return { photo: photoInput ?? null, video: output, recipe: pairedRecipe };
}

export const renderPairedMotion = renderLiveMotion;

// Keep both spellings available to the media worker while the shared recipe
// contract is adopted.  They point at the same validator; there is no second
// implementation with subtly different HDR or timestamp rules.
export const normaliseMotionRecipe = normalizeMotionRecipe;
export const parseProbe = parseMotionProbe;



