/**
 * Shared Live Portrait contract and native renderer adapter.
 *
 * Static output is intentionally delegated to the existing Vision/Core Image
 * still renderer.  The native executable in liveportrait-render.swift owns
 * video-frame masks and Apple Live Photo packaging.  Keeping this module as a
 * small adapter lets the service pass the exact same beauty values to both
 * halves without persisting face data or introducing a resident worker.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildMotionFilter, normalizeMotionRecipe } from './motion.mjs';
import { configuredMacRenderClient } from './mac-render-client.mjs';

export const LIVE_PORTRAIT_RENDER_VERSION = 'liveportrait-avf-v1';
export const LIVE_PORTRAIT_MASK_VERSION = 'vision-landmarks-temporal-v1';
export const LIVE_PORTRAIT_MAX_FACES = 5;

export class LivePortraitError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'LivePortraitError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

const fail = (code, message, details) => { throw new LivePortraitError(code, message, details); };
const finite = (value, fallback = null) => {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
};
const asObject = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};

function intensity(value, name) {
  if (value === undefined || value === null || value === '') return 0;
  const number = finite(value);
  if (number === null || number < 0 || number > 100) fail('bad_recipe', `${name} must be between 0 and 100`);
  // The native still renderer accepts both the editor's 0..100 values and a
  // native caller's 0..1 value.  Keep that convention, but expose one stable
  // 0..1 value to the video and still adapters.
  return number <= 1 ? number : number / 100;
}

function firstValue(recipe, beauty, names) {
  for (const name of names) if (recipe[name] !== undefined) return recipe[name];
  for (const name of names) if (beauty[name] !== undefined) return beauty[name];
  return undefined;
}

function dimensions(value, name) {
  const object = asObject(value);
  const width = finite(object.displayWidth ?? object.width);
  const height = finite(object.displayHeight ?? object.height);
  if (width === null || height === null || width <= 0 || height <= 0) fail('portrait_pair_invalid', `${name} dimensions are unavailable`);
  return { width, height };
}

function identifier(value) {
  if (typeof value !== 'string') fail('bad_request', 'assetIdentifier is required');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || /[\u0000-\u001f]/u.test(trimmed) || /[.\u0000]+$/u.test(trimmed)) {
    fail('bad_request', 'assetIdentifier must be a non-empty identifier without control or trailing padding characters');
  }
  return trimmed;
}

function stillTime(value, fallback = null) {
  if (value === null || value === undefined) return fallback;
  const number = finite(value);
  if (number === null || number < 0) fail('bad_recipe', 'stillPhotoTime must be a non-negative finite number');
  return number;
}

/**
 * Normalize the two approved portrait controls and the shared Live geometry.
 * The returned recipe contains only strengths and algorithm/version metadata;
 * no face boxes, landmarks, or masks are stored in it.
 */
export function normalizeLivePortraitRecipe(recipe = {}, { photoProbe = null, videoProbe = null } = {}) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) fail('bad_recipe', 'recipe must be an object');
  const beauty = asObject(recipe.beauty);
  const smooth = intensity(firstValue(recipe, beauty, ['smooth', 'skinSmoothing']), 'skinSmoothing');
  const bright = intensity(firstValue(recipe, beauty, ['bright', 'skinBrightening']), 'skinBrightening');
  const photoDimensions = photoProbe ? dimensions(photoProbe, 'photo') : null;
  const videoDimensions = videoProbe ? dimensions(videoProbe?.video ?? videoProbe, 'video') : null;
  const still = stillTime(recipe.stillPhotoTime, finite(videoProbe?.stillPhotoTime));
  if (still !== null && finite(videoProbe?.durationSec) !== null && still > videoProbe.durationSec + 1e-6) {
    fail('bad_recipe', 'stillPhotoTime is after the motion duration');
  }
  return {
    ...recipe,
    renderVersion: typeof recipe.renderVersion === 'string' && recipe.renderVersion.trim() ? recipe.renderVersion.trim() : LIVE_PORTRAIT_RENDER_VERSION,
    live: recipe.live !== false,
    smooth: smooth * 100,
    bright: bright * 100,
    skinSmoothing: smooth * 100,
    skinBrightening: bright * 100,
    beauty: {
      smooth,
      bright,
      mask: LIVE_PORTRAIT_MASK_VERSION,
      requireReliableMask: true,
      maxFaces: LIVE_PORTRAIT_MAX_FACES,
      temporal: 'iou-exponential-v1',
    },
    stillPhotoTime: still,
    ...(photoDimensions || videoDimensions ? {
      sync: {
        coordinateSpace: 'display-normalized',
        photoDimensions,
        videoDimensions,
        beauty: { smooth, bright },
      },
    } : {}),
  };
}

/**
 * Build the recipe handed to both renderers.  This does not call either
 * renderer and therefore remains safe for a browser preview or a dry run.
 */
export function buildLivePortraitRecipe(recipe = {}, probes = {}) {
  const normalized = normalizeLivePortraitRecipe(recipe, probes);
  if (normalized.live === false) fail('live_disabled', 'Live Portrait requires the paired motion member');
  if (probes.photoProbe && probes.videoProbe) {
    const photo = normalized.sync.photoDimensions;
    const video = normalized.sync.videoDimensions;
    if (!photo || !video) fail('portrait_pair_invalid', 'photo/video dimensions are unavailable');
  }
  return normalized;
}

export function portraitRecipeForStill(recipe = {}) {
  const normalized = normalizeLivePortraitRecipe(recipe);
  return {
    ...normalized,
    parameters: {
      ...asObject(recipe.parameters),
      skinSmoothing: normalized.skinSmoothing,
      skinBrightening: normalized.skinBrightening,
      smooth: normalized.skinSmoothing,
      bright: normalized.skinBrightening,
    },
  };
}

export function portraitRecipeForVideo(recipe = {}, { requirePortraitMask = true } = {}) {
  const normalized = normalizeLivePortraitRecipe(recipe);
  if (requirePortraitMask && !normalized.beauty.smooth && !normalized.beauty.bright) fail('portrait_control_required', 'a portrait control must be enabled');
  return normalized;
}

/**
 * Validate a mask produced by an approved Vision/landmark analyser before it
 * is handed to another renderer.  The native renderer currently creates its
 * mask internally, but this contract keeps a future Mac/iOS handoff honest:
 * an absent or non-reliable mask is an explicit failure, never a whole-frame
 * blur.
 */
export function assertReliablePortraitMask(mask, { width = null, height = null, expectedFaces = null } = {}) {
  if (!mask || mask.reliable !== true || mask.coordinateSpace !== 'normalized' ||
      mask.algorithm !== 'vision-face-landmarks-v1') {
    fail('portrait_mask_unavailable', 'a reliable Vision face mask is required');
  }
  const actualWidth = finite(mask.width, width);
  const actualHeight = finite(mask.height, height);
  if (actualWidth === null || actualHeight === null || actualWidth <= 0 || actualHeight <= 0) {
    fail('portrait_mask_unavailable', 'mask dimensions are unavailable');
  }
  if (!Array.isArray(mask.faces) || mask.faces.length < 1 || mask.faces.length > LIVE_PORTRAIT_MAX_FACES) {
    fail('portrait_mask_unavailable', 'mask face count is not reliable');
  }
  if (expectedFaces !== null && mask.faces.length !== expectedFaces) fail('portrait_mask_unavailable', 'mask face count changed');
  for (const face of mask.faces) {
    const box = face?.box;
    if (!Array.isArray(box) || box.length !== 4 || !box.every(value => Number.isFinite(value)) ||
        box[0] < 0 || box[1] < 0 || box[2] <= box[0] || box[3] <= box[1] || box[2] > 1 || box[3] > 1) {
      fail('portrait_mask_unavailable', 'mask contains an invalid face box');
    }
    if (!Array.isArray(face.contour) || face.contour.length < 3 || !face.contour.every(point => Array.isArray(point) && point.length === 2 && point.every(value => Number.isFinite(value) && value >= 0 && value <= 1))) {
      fail('portrait_mask_unavailable', 'mask has no reliable face contour');
    }
    if (!Array.isArray(face.protectedRegions) || face.protectedRegions.length < 1) {
      fail('portrait_mask_unavailable', 'mask does not protect eyes and mouth');
    }
  }
  return { ...mask, width: actualWidth, height: actualHeight };
}

function spawnProcess(spawnImpl, bin, args, { signal } = {}) {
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
    child.stdout?.on('data', chunk => { stdout += chunk.toString(); });
    child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-100_000); });
    const done = (code, error = null) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.('abort', abort);
      if (error) reject(error); else resolve({ code: code ?? -1, stdout, stderr });
    };
    child.once('error', error => done(-1, error));
    child.once('close', code => done(code));
  });
}

async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

function parseNativeOutput(result) {
  const lines = result.stdout.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  let parsed = null;
  try { parsed = JSON.parse(lines.at(-1) ?? ''); } catch {}
  if (result.code !== 0 || !parsed?.ok) {
    const error = parsed?.error;
    throw new LivePortraitError(error?.code ?? 'native_renderer_failed', error?.message ?? (result.stderr.trim().slice(-1200) || 'native Live Portrait renderer failed'), error);
  }
  return parsed.report ?? {};
}

function parseRate(value) {
  const [a, b] = String(value ?? '').split('/').map(Number);
  return Number.isFinite(a) && Number.isFinite(b) && b !== 0 ? a / b : null;
}

async function ffprobeMotion(ffprobePath, input, spawnImpl, signal) {
  const result = await spawnProcess(spawnImpl, ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', input], { signal });
  if (result.code !== 0) fail('portrait_fallback_probe_failed', result.stderr.trim().slice(-1200) || 'ffprobe failed');
  try { return JSON.parse(result.stdout); } catch { fail('portrait_fallback_probe_failed', 'ffprobe returned invalid JSON'); }
}

function motionRotation(stream) {
  const side = (stream?.side_data_list ?? []).find(item => /display matrix/i.test(String(item?.side_data_type ?? '')));
  const value = finite(side?.rotation, finite(stream?.tags?.rotate, 0));
  return ((Math.round((value ?? 0) / 90) % 4) + 4) % 4;
}

function sourceIsSdr(stream) {
  const transfer = String(stream?.color_transfer ?? '').toLowerCase();
  const primaries = String(stream?.color_primaries ?? '').toLowerCase();
  const space = String(stream?.color_space ?? '').toLowerCase();
  const depth = finite(stream?.bits_per_raw_sample, /(10|12|p010|p012|yuv.*p1[02])/i.test(String(stream?.pix_fmt ?? '')) ? 10 : 8);
  const knownTransfer = !transfer || ['bt709', 'bt470bg', 'smpte170m', 'iec61966-2-1'].includes(transfer);
  const knownPrimaries = !primaries || primaries.includes('709') || primaries.includes('601') || primaries.includes('470');
  const knownSpace = !space || space.includes('709') || space.includes('601') || space.includes('470');
  return depth <= 8 && knownTransfer && knownPrimaries && knownSpace && !primaries.includes('2020') && !space.includes('2020');
}

function recipeTrimForFallback(recipe) {
  const start = Math.max(0, finite(recipe.tin ?? recipe.startSec ?? recipe.start, 0));
  const endRaw = recipe.tout ?? recipe.endSec ?? recipe.end;
  const end = endRaw === undefined || endRaw === null ? null : finite(endRaw);
  if (end !== null && (!Number.isFinite(end) || end <= start)) fail('bad_recipe', 'trim end must be after trim start');
  return { start, end, duration: end === null ? null : end - start };
}



function nativeCodecUnavailable(error) {
  if (error?.code !== 'render_failed') return false;
  const message = String(error?.message ?? '').toLowerCase();
  return message.includes('cannot encode') || message.includes('cannot decode') || message.includes('encoder required') || message.includes('decoder required') || message.includes('operation could not be completed') || message.includes('-16364') || message.includes('failed to append media sample');
}

/**
 * SDR fallback: FFmpeg owns demux/decode/encode and audio, while Swift only
 * receives packed BGRA frames for Vision tracking and Core Image beauty.  It
 * is intentionally bounded and rejects HDR, unknown geometry and extra data
 * tracks rather than silently producing an incompatible Live movie.
 */
async function renderFfmpegVisionMovie({ input, output, recipe, assetIdentifier, stillPhotoTime, worker, ffmpegPath, ffprobePath, spawnImpl, signal }) {
  const probe = await ffprobeMotion(ffprobePath, input, spawnImpl, signal);
  const video = (probe.streams ?? []).find(stream => stream.codec_type === 'video');
  if (!video || !sourceIsSdr(video)) fail('portrait_fallback_sdr_only', 'FFmpeg Vision fallback only accepts confirmed 8-bit SDR video');
  const duration = finite(probe.format?.duration, finite(video.duration));
  if (duration === null || duration <= 0 || duration > 10) fail('portrait_fallback_limit', 'FFmpeg Vision fallback is limited to SDR clips up to 10 seconds');
  const dataTracks = (probe.streams ?? []).filter(stream => stream.codec_type === 'data');
  if (dataTracks.some(stream => String(stream.codec_tag_string ?? '').toLowerCase() !== 'mebx') || dataTracks.length > 1) {
    fail('portrait_fallback_metadata_unsupported', 'the source has a timed data track other than the Apple still-image-time track');
  }
  const sourceWidth = Number(video.width), sourceHeight = Number(video.height);
  const rotated = motionRotation(video) % 2 === 1;
  const width = rotated ? sourceHeight : sourceWidth;
  const height = rotated ? sourceWidth : sourceHeight;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 2 || height < 2 || width % 2 || height % 2 || width * height > 1920 * 1080) {
    fail('portrait_fallback_geometry_unsupported', 'source dimensions are outside the bounded SDR fallback');
  }
  const trim = recipeTrimForFallback(recipe);
  const fps = parseRate(video.r_frame_rate) ?? parseRate(video.avg_frame_rate);
  if (!fps || fps <= 0 || fps > 120) fail('portrait_fallback_probe_failed', 'video frame rate is unavailable');
  const stage = await mkdtemp(join(tmpdir(), '.liveportrait-ffmpeg-'));
  const rawInput = join(stage, 'input.bgra');
  const rawOutput = join(stage, 'output.bgra');
  const encoded = join(stage, 'encoded.mov');
  try {
    const decodeArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', input];
    if (trim.start > 0) decodeArgs.push('-ss', String(trim.start));
    if (trim.duration !== null) decodeArgs.push('-t', String(trim.duration));
    decodeArgs.push('-map', '0:v:0', '-an', '-sn', '-dn', '-fps_mode', 'passthrough', '-pix_fmt', 'bgra', '-f', 'rawvideo', '-y', rawInput);
    const decoded = await spawnProcess(spawnImpl, ffmpegPath, decodeArgs, { signal });
    if (decoded.code !== 0) fail('portrait_fallback_decode_failed', decoded.stderr.trim().slice(-1200) || 'ffmpeg decode failed');
    const rawBytes = (await stat(rawInput)).size;
    const bytesPerFrame = width * height * 4;
    if (!rawBytes || rawBytes % bytesPerFrame !== 0) fail('portrait_fallback_decode_failed', 'decoded BGRA frame size does not match the source dimensions');
    const frameCount = rawBytes / bytesPerFrame;
    if (frameCount < 1 || frameCount > Math.ceil(10 * fps + 2)) fail('portrait_fallback_limit', 'decoded frame count exceeds the bounded fallback');
    const rawReport = await worker.renderRawFrames({ input: rawInput, output: rawOutput, width, height, recipe, renderVersion: LIVE_PORTRAIT_RENDER_VERSION, signal });
    if (rawReport.faceMask !== LIVE_PORTRAIT_MASK_VERSION || rawReport.frames !== frameCount) fail('portrait_output_not_verified', 'Vision raw-frame processing was not verified');
    const encodeArgs = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-f', 'rawvideo', '-pix_fmt', 'bgra', '-s', `${width}x${height}`, '-r', String(fps), '-i', rawOutput];
    if ((probe.streams ?? []).some(stream => stream.codec_type === 'audio')) {
      if (trim.start > 0) encodeArgs.push('-ss', String(trim.start));
      if (trim.duration !== null) encodeArgs.push('-t', String(trim.duration));
      encodeArgs.push('-i', input, '-map', '0:v:0', '-map', '1:a?', '-c:a', 'copy');
    } else {
      encodeArgs.push('-map', '0:v:0');
    }
    // BGRA frames are already display-oriented. Apply PE geometry after the
    // Vision mask so the same face and crop are used for both Live resources.
    const transform = normalizeMotionRecipe({crop:recipe.crop,rot:recipe.rot,flip:recipe.flip});
    const geometry = buildMotionFilter({probe:{hdr:'sdr',video:{width,height,orientation:0}},recipe:transform});
    encodeArgs.push('-vf',geometry.filter);
    encodeArgs.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-color_range', String(video.color_range ?? 'tv'), '-avoid_negative_ts', 'disabled', '-movflags', '+faststart', '-shortest', '-y', encoded);
    const encodedResult = await spawnProcess(spawnImpl, ffmpegPath, encodeArgs, { signal });
    if (encodedResult.code !== 0) fail('portrait_fallback_encode_failed', encodedResult.stderr.trim().slice(-1200) || 'ffmpeg encode failed');
    return await worker.stampMotion({ input: encoded, output, assetIdentifier, stillPhotoTime, signal });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

/**
 * Native AVFoundation/Core Image renderer.  Compilation is lazy and uses a
 * temporary directory; no daemon, launch agent, or persistent service is
 * created.  Production may pass a prebuilt executable to avoid the compile.
 */
export function createLivePortraitRenderer({
  executablePath = null,
  swiftcPath = 'swiftc',
  sourcePath = fileURLToPath(new URL('./liveportrait-render.swift', import.meta.url)),
  spawnImpl = nodeSpawn,
  log = () => {},
  remote = null,
  remoteConfig = null,
  env = process.env,
  fetchImpl = fetch,
} = {}) {
  const remoteMode = Boolean(remote) || process.platform !== 'darwin';
  let executable = executablePath;
  let buildDirectory = null;
  let building = null;

  async function ensureExecutable() {
    if (executable) return executable;
    if (building) return building;
    building = (async () => {
      buildDirectory = await mkdtemp(join(tmpdir(), 'nweb-liveportrait-'));
      const output = join(buildDirectory, 'liveportrait-render');
      const cache = join(buildDirectory, 'module-cache');
      const result = await spawnProcess(spawnImpl, swiftcPath, ['-module-cache-path', cache, sourcePath, '-o', output]);
      if (result.code !== 0) fail('native_renderer_unavailable', `swiftc failed: ${result.stderr.trim().slice(-1600)}`);
      executable = output;
      return output;
    })();
    try { return await building; } finally { building = null; }
  }

  async function call(operation, payload, { signal } = {}) {
    if (remoteMode) {
      remote ??= configuredMacRenderClient({ remoteConfig, env, fetchImpl });
      let report;
      switch (operation) {
        case 'render-video': report = await remote.motionRenderVideo({ ...payload, signal }); break;
        case 'render-codec-fallback': report = await remote.motionRenderCodecFallback({ ...payload, signal }); break;
        case 'render-raw': report = await remote.motionRenderRaw({ ...payload, signal }); break;
        case 'inspect': report = await remote.motionInspect(payload.input, { signal }); break;
        case 'stamp-still': report = await remote.stillStamp({ ...payload, signal }); break;
        case 'stamp-motion': report = await remote.motionStamp({ ...payload, signal }); break;
        case 'package-live': {
          const still = await remote.stillStamp({ input: payload.stillInput, output: payload.stillOutput,
            assetIdentifier: payload.assetIdentifier, signal });
          const motion = await remote.motionStamp({ input: payload.motionInput, output: payload.motionOutput,
            assetIdentifier: payload.assetIdentifier, stillPhotoTime: payload.stillPhotoTime, signal });
          const stillVerified = still.verified === true && still.hdrPreserved === true && still.assetIdentifier === payload.assetIdentifier;
          report = { ...motion, stillOutput: payload.stillOutput, motionOutput: payload.motionOutput,
            stillVerified, roundTripVerified: stillVerified && motion.roundTripVerified === true && motion.stillPhotoTime === payload.stillPhotoTime };
          break;
        }
        default: fail('bad_request', `unsupported remote Live Portrait operation: ${operation}`);
      }
      log({ operation, report });
      return report;
    }
    const path = await ensureExecutable();
    const result = await new Promise((resolve, reject) => {
      let child;
      try { child = spawnImpl(path, [], { stdio: ['pipe', 'pipe', 'pipe'] }); } catch (error) { reject(error); return; }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const abort = () => { try { child.kill('SIGTERM'); } catch {} };
      if (signal) {
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      }
      child.stdout?.on('data', chunk => { stdout += chunk.toString(); });
      child.stderr?.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-100_000); });
      const done = (code, error = null) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.('abort', abort);
        if (error) reject(error); else resolve({ code: code ?? -1, stdout, stderr });
      };
      child.once('error', error => done(-1, error));
      child.once('close', code => done(code));
      child.stdin?.end(JSON.stringify({ op: operation, ...payload }) + '\n');
    });
    const report = parseNativeOutput(result);
    log({ operation, report });
    return report;
  }

  return {
    isRemote: remoteMode,
    async executable() {
      if (remoteMode) return null;
      return ensureExecutable();
    },
    async renderVideo({ input, output, recipe = {}, overwrite = false, assetIdentifier = null, stillPhotoTime = null, requirePortraitMask = null, signal } = {}) {
      if (typeof input !== 'string' || typeof output !== 'string' || !input.trim() || !output.trim()) fail('bad_request', 'input and output paths are required');
      if (input === output) fail('same_path', 'Live Portrait renderer will not overwrite the input path');
      if (!overwrite && await exists(output)) fail('output_exists', `output already exists: ${output}`);
      const needMask = requirePortraitMask === null ? Boolean(normalizeLivePortraitRecipe(recipe).beauty.smooth || normalizeLivePortraitRecipe(recipe).beauty.bright) : requirePortraitMask === true;
      const normalized = portraitRecipeForVideo(recipe, { requirePortraitMask: needMask });
      const metadata = assetIdentifier == null ? {} : { assetIdentifier: identifier(assetIdentifier), stillPhotoTime: stillTime(stillPhotoTime) };
      if (assetIdentifier != null && metadata.stillPhotoTime === null) fail('live_metadata_not_verified', 'stillPhotoTime is required when writing a Live movie identifier');
      try {
        const report = await call('render-video', { input, output, recipe: normalized, requirePortraitMask: needMask, renderVersion: normalized.renderVersion, ...metadata }, { signal });
        const expectedMask = needMask ? LIVE_PORTRAIT_MASK_VERSION : 'not-required';
        if (report.output !== output || !Number.isInteger(report.frames) || report.frames < 1 || report.faceMask !== expectedMask) {
          fail('portrait_output_not_verified', 'native video output did not report a verified face mask');
        }
        if (assetIdentifier != null && (report.contentIdentifierWritten !== true || report.stillImageTimeTrackWritten !== true)) {
          fail('live_metadata_not_verified', 'native Live movie metadata was not written and verified');
        }
        return { output, ...report, recipe: normalized };
      } catch (error) {
        await rm(output, { force: true }).catch(() => {});
        throw error;
      }
    },
    async renderRawFrames({ input, output, width, height, recipe = {}, signal } = {}) {
      if (![input, output].every(value => typeof value === 'string' && value.trim()) || !Number.isInteger(width) || !Number.isInteger(height)) fail('bad_request', 'raw frame paths and dimensions are required');
      try {
        const normalized = portraitRecipeForVideo(recipe);
        const report = await call('render-raw', { input, output, width, height, recipe: normalized, renderVersion: normalized.renderVersion }, { signal });
        if (report.output !== output || !Number.isInteger(report.frames) || report.frames < 1 || report.faceMask !== LIVE_PORTRAIT_MASK_VERSION) {
          fail('portrait_output_not_verified', 'native raw-frame output did not report a verified face mask');
        }
        return report;
      } catch (error) {
        await rm(output, { force: true }).catch(() => {});
        throw error;
      }
    },
    async renderCodecFallback({ input, output, recipe = {}, assetIdentifier = null, stillPhotoTime = null, signal } = {}) {
      if (![input, output].every(value => typeof value === 'string' && value.trim())) fail('bad_request', 'input and output paths are required');
      if (input === output) fail('same_path', 'Live Portrait renderer will not overwrite the input path');
      const normalized = portraitRecipeForVideo(recipe);
      const id = assetIdentifier == null ? null : identifier(assetIdentifier);
      const time = stillTime(stillPhotoTime);
      try {
        const report = await call('render-codec-fallback', {
          input, output, recipe: normalized, assetIdentifier: id, stillPhotoTime: time,
          renderVersion: normalized.renderVersion,
        }, { signal });
        if (report.output !== output || !Number.isInteger(report.frames) || report.frames < 1 || report.faceMask !== LIVE_PORTRAIT_MASK_VERSION) {
          fail('portrait_output_not_verified', 'codec fallback did not report a verified face mask');
        }
        if (id != null && (report.contentIdentifierWritten !== true || report.stillImageTimeTrackWritten !== true)) {
          fail('live_metadata_not_verified', 'codec fallback did not verify Live movie metadata');
        }
        return { output, ...report, recipe: normalized };
      } catch (error) {
        await rm(output, { force: true }).catch(() => {});
        throw error;
      }
    },
    async packageLivePhoto({ stillInput, motionInput, stillOutput, motionOutput, assetIdentifier, stillPhotoTime = null, overwrite = false, signal } = {}) {
      if (![stillInput, motionInput, stillOutput, motionOutput].every(value => typeof value === 'string' && value.trim())) fail('bad_request', 'Live Photo paths are required');
      if (stillInput === stillOutput || motionInput === motionOutput) fail('same_path', 'Live Photo packaging will not overwrite an input');
      if (!overwrite && (await exists(stillOutput) || await exists(motionOutput))) fail('output_exists', 'Live Photo output already exists');
      const id = identifier(assetIdentifier);
      const time = stillTime(stillPhotoTime);
      if (time === null) fail('live_metadata_not_verified', 'stillPhotoTime is required for Live Photo packaging');
      try {
        const report = await call('package-live', { stillInput, motionInput, stillOutput, motionOutput, assetIdentifier: id, stillPhotoTime: time }, { signal });
        if (report.assetIdentifier !== id || report.roundTripVerified !== true || report.contentIdentifierWritten !== true || report.stillImageTimeTrackWritten !== true) {
          fail('live_metadata_not_verified', 'Apple Live Photo metadata roundtrip was not verified');
        }
        return { stillOutput, motionOutput, assetIdentifier: id, stillPhotoTime: time, ...report };
      } catch (error) {
        await rm(stillOutput, { force: true }).catch(() => {});
        await rm(motionOutput, { force: true }).catch(() => {});
        throw error;
      }
    },
    async inspect(path, { signal } = {}) {
      if (typeof path !== 'string' || !path.trim()) fail('bad_request', 'input path is required');
      return call('inspect', { input: path }, { signal });
    },
    async stampStill({ input, output, assetIdentifier, overwrite = false, signal } = {}) {
      if (typeof input !== 'string' || typeof output !== 'string' || !input.trim() || !output.trim()) fail('bad_request', 'still input and output paths are required');
      if (input === output) fail('same_path', 'still identifier stamping will not overwrite the input path');
      if (!overwrite && await exists(output)) fail('output_exists', `output already exists: ${output}`);
      const id = identifier(assetIdentifier);
      try {
        const report = await call('stamp-still', { input, output, assetIdentifier: id }, { signal });
        if (report.output !== output || report.assetIdentifier !== id || report.verified !== true || report.hdrPreserved !== true) {
          fail('still_metadata_not_verified', 'still asset identifier or HDR payload was not verified');
        }
        return { output, assetIdentifier: id, ...report };
      } catch (error) {
        await rm(output, { force: true }).catch(() => {});
        throw error;
      }
    },
    async stampMotion({ input, output, assetIdentifier, stillPhotoTime, overwrite = false, signal } = {}) {
      if (typeof input !== 'string' || typeof output !== 'string' || !input.trim() || !output.trim()) fail('bad_request', 'motion input and output paths are required');
      if (input === output) fail('same_path', 'motion metadata stamping will not overwrite the input path');
      if (!overwrite && await exists(output)) fail('output_exists', `motion output already exists: ${output}`);
      const id = identifier(assetIdentifier);
      const time = stillTime(stillPhotoTime);
      if (time === null) fail('live_metadata_not_verified', 'stillPhotoTime is required when stamping a Live movie');
      try {
        const report = await call('stamp-motion', { input, output, assetIdentifier: id, stillPhotoTime: time }, { signal });
        if (report.output !== output || report.assetIdentifier !== id || report.roundTripVerified !== true || report.contentIdentifierWritten !== true || report.stillImageTimeTrackWritten !== true) {
          fail('live_metadata_not_verified', 'motion metadata roundtrip was not verified');
        }
        return { output, assetIdentifier: id, stillPhotoTime: time, ...report };
      } catch (error) {
        await rm(output, { force: true }).catch(() => {});
        throw error;
      }
    },
    async close() {
      if (buildDirectory) {
        const directory = buildDirectory;
        buildDirectory = null;
        executable = executablePath;
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

function resolveLiveMovieTime(sourceTime, recipe = {}) {
  const explicit = stillTime(recipe.stillPhotoTime);
  const start = Math.max(0, finite(recipe.tin ?? recipe.startSec ?? recipe.start, 0));
  const endRaw = recipe.tout ?? recipe.endSec ?? recipe.end;
  const end = endRaw === undefined || endRaw === null ? null : stillTime(endRaw);
  let absolute = explicit;
  if (recipe.stillPhotoTimeRelative === true) {
    if (absolute === null) fail('live_metadata_missing', 'stillPhotoTime is required when stillPhotoTimeRelative is true');
    if (end !== null && absolute > end - start + 1e-6) fail('still_photo_time_outside_trim', 'relative stillPhotoTime is outside the selected video range');
    return absolute;
  }
  if (absolute === null) absolute = sourceTime;
  if (absolute === null) fail('live_metadata_missing', 'source MOV has no verified still-image-time track');
  if (absolute < start - 1e-6 || (end !== null && absolute > end + 1e-6)) {
    fail('still_photo_time_outside_trim', 'the Live Photo still moment is outside the selected video range');
  }
  return Math.max(0, absolute - start);
}

/**
 * Render one Live movie role and rewrite its Apple pairing metadata.  The
 * source must already be a real Live movie (native content identifier plus a
 * still-image-time track) unless the caller explicitly opts into a
 * separately-verified import path.  Missing fields never fall back to zero.
 */
export async function renderLiveMovieFile({
  input,
  output,
  recipe = {},
  assetIdentifier = null,
  renderer = null,
  motionRenderer = null,
  allowMissingMetadata = false,
  requirePortraitMask = null,
  signal,
  ...options
} = {}) {
  if (typeof input !== 'string' || typeof output !== 'string' || !input.trim() || !output.trim()) fail('bad_request', 'input and output paths are required');
  const worker = renderer ?? createLivePortraitRenderer(options);
  const source = await worker.inspect(input, { signal });
  const sourceIdentifier = typeof source.contentIdentifier === 'string' && source.contentIdentifier.trim() ? source.contentIdentifier.trim() : null;
  const sourceTime = typeof source.stillPhotoTime === 'number' && Number.isFinite(source.stillPhotoTime) ? source.stillPhotoTime : null;
  if ((!sourceIdentifier || sourceTime === null) && !allowMissingMetadata) {
    fail('live_metadata_missing', 'source MOV lacks a verified Apple content identifier or still-image-time track');
  }
  const targetIdentifier = assetIdentifier == null ? sourceIdentifier : identifier(assetIdentifier);
  if (!targetIdentifier) fail('live_metadata_missing', 'a verified source identifier or explicit assetIdentifier is required');
  const targetTime = resolveLiveMovieTime(sourceTime, recipe);
  const normalized = normalizeLivePortraitRecipe(recipe);
  const needMask = requirePortraitMask === null ? Boolean(normalized.beauty.smooth || normalized.beauty.bright) : requirePortraitMask === true;
  let report;
  if (!needMask && typeof motionRenderer === 'function') {
    const stage = await mkdtemp(join(tmpdir(), '.liveportrait-motion-'));
    const staged = join(stage, `motion${extname(output) || '.mov'}`);
    try {
      await motionRenderer({ input, output: staged, recipe, overwrite: true, signal });
      report = await worker.stampMotion({ input: staged, output, assetIdentifier: targetIdentifier, stillPhotoTime: targetTime, signal });
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } else {
    try {
      report = await worker.renderVideo({ input, output, recipe, assetIdentifier: targetIdentifier, stillPhotoTime: targetTime, requirePortraitMask: needMask, signal });
    } catch (error) {
      if (!needMask || !nativeCodecUnavailable(error)) throw error;
      const normalizedFallback = normalizeLivePortraitRecipe(recipe);
      if (worker.isRemote && typeof worker.renderCodecFallback === 'function') {
        // Keep the compressed source movie on the wire.  The Mac worker owns
        // the original FFmpeg + Vision fallback so a short, high-bitrate MOV
        // cannot expand into an over-limit BGRA file inside this container.
        report = await worker.renderCodecFallback({
          input, output, recipe: normalizedFallback, assetIdentifier: targetIdentifier,
          stillPhotoTime: targetTime, signal,
        });
      } else if (process.platform === 'darwin') {
        report = await renderFfmpegVisionMovie({
          input,
          output,
          recipe: normalizedFallback,
          assetIdentifier: targetIdentifier,
          stillPhotoTime: targetTime,
          worker,
          ffmpegPath: options.ffmpegPath ?? 'ffmpeg',
          ffprobePath: options.ffprobePath ?? 'ffprobe',
          spawnImpl: options.spawnImpl ?? nodeSpawn,
          signal,
        });
      } else {
        fail('mac_renderer_unavailable', 'HDR／人像编辑需要家里的 Mac 在线');
      }
    }
  }
  return {
    ...report,
    sourceAssetIdentifier: sourceIdentifier,
    sourceStillPhotoTime: sourceTime,
    assetIdentifier: targetIdentifier,
    stillPhotoTime: targetTime,
  };
}

/**
 * Stamp the new operation UUID into the still member while preserving and
 * rechecking any HDR/gain-map auxiliary payload.  The native writer refuses
 * success if ImageIO drops that payload during metadata rewrite.
 */
export async function stampLiveStillFile({ input, output, assetIdentifier, renderer = null, signal, ...options } = {}) {
  if (typeof input !== 'string' || typeof output !== 'string' || !input.trim() || !output.trim()) fail('bad_request', 'still input and output paths are required');
  const worker = renderer ?? createLivePortraitRenderer(options);
  return worker.stampStill({ input, output, assetIdentifier, signal });
}

/**
 * Render the still and motion members with one recipe, then package them as a
 * verified Apple Live Photo.  The still renderer is injected by the existing
 * Vision/CI renderer owner; this function never invents a face mask itself.
 */
export async function renderLivePortrait({
  photoInput,
  videoInput,
  photoOutput,
  videoOutput,
  recipe = {},
  photoProbe = null,
  videoProbe = null,
  stillRenderer,
  renderer = null,
  assetIdentifier,
  signal,
  ...options
} = {}) {
  if (![photoInput, videoInput, photoOutput, videoOutput].every(value => typeof value === 'string' && value.trim())) fail('bad_request', 'paired photo/video paths are required');
  if (typeof stillRenderer !== 'function') fail('still_renderer_required', 'the existing Vision/CI still renderer must be supplied');
  const paired = buildLivePortraitRecipe(recipe, { photoProbe, videoProbe });
  const worker = renderer ?? createLivePortraitRenderer(options);
  const stage = await mkdtemp(join(tmpdir(), '.liveportrait-'));
  const stillStage = join(stage, `still${extname(photoOutput) || '.jpg'}`);
  const motionStage = join(stage, `motion${extname(videoOutput) || '.mov'}`);
  try {
    await stillRenderer({ input: photoInput, output: stillStage, recipe: portraitRecipeForStill(paired), signal });
    await worker.renderVideo({ input: videoInput, output: motionStage, recipe: paired, overwrite: true, signal });
    if (paired.stillPhotoTime === null) fail('live_metadata_missing', 'a verified stillPhotoTime is required for Live Photo packaging');
    return await worker.packageLivePhoto({
      stillInput: stillStage,
      motionInput: motionStage,
      stillOutput: photoOutput,
      motionOutput: videoOutput,
      assetIdentifier,
      stillPhotoTime: paired.stillPhotoTime,
      overwrite: false,
      signal,
    });
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}



