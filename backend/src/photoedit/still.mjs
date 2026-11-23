import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { configuredMacRenderClient } from './mac-render-client.mjs';

const execFileAsync = promisify(execFile);
const SWIFT_SOURCE = new URL('./still-render.swift', import.meta.url);
const RAW_EXTENSIONS = new Set(['.dng', '.cr2', '.cr3', '.nef', '.nrw', '.arw', '.srf', '.sr2', '.raf', '.orf', '.rw2', '.pef', '.srw', '.raw', '.3fr', '.erf', '.kdc', '.mos', '.mrw', '.x3f']);
// The complete recipe must restore HDR headroom after Core Image filters;
// Apple's setter used for that is available on macOS 26+. Older ImageIO/HDR
// APIs exist, but this worker disables the route instead of silently writing
// an SDR result after a multi-filter edit.
const NATIVE_MIN_MACOS = 26;

export const STILL_RENDER_CONTRACT = Object.freeze({
  apiVersion: 'still-ci-1',
  renderStill: 'renderStill({input, output, recipe}) -> output path',
  inputs: ['public.jpeg', 'public.heic', 'public.heif', 'public.png'],
  outputs: ['.heic', '.heif', '.jpg', '.jpeg', '.png'],
  hdr: 'HDR input must produce a verified HDR output with a gain-map or native HDR branch; no SDR fallback',
  raw: 'RAW is rejected with raw_not_supported; an embedded preview never replaces RAW',
  recipe: {
    parameters: ['exposure', 'highlights', 'shadows', 'contrast', 'saturation', 'warmth', 'smooth', 'bright'],
    geometry: 'crop [x,y,width,height] normalized to oriented pixels; rot 0..3 is quarter-turns CCW; flip is horizontal mirror',
    beauty: 'smooth/bright are 0..100 and require Vision face/landmark mask; no-face is an error',
  },
});

export class StillRenderError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'StillRenderError';
    this.code = code;
    Object.assign(this, details);
  }
}

let binaryPromise;
let capabilityPromise;

function assertPath(value, name) {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) {
    throw new StillRenderError('bad_request', `${name} must be a non-empty path`);
  }
  return resolve(value);
}

function rejectRaw(path) {
  if (RAW_EXTENSIONS.has(extname(path).toLowerCase())) {
    throw new StillRenderError('raw_not_supported', 'RAW 专门编辑未启用');
  }
}

async function sourceHash() {
  const source = await readFile(SWIFT_SOURCE);
  return createHash('sha256').update(source).digest('hex').slice(0, 24);
}

async function compileNative() {
  if (process.platform !== 'darwin') {
    throw new StillRenderError('renderer_unavailable', 'Apple ImageIO/Core Image/Vision 仅在 macOS 提供');
  }
  const hash = await sourceHash();
  const buildDir = join(tmpdir(), 'nweb-photoedit-still', hash);
  const binary = join(buildDir, 'still-render');
  const cache = join(buildDir, 'module-cache');
  try {
    const st = await stat(binary);
    if (st.isFile()) return binary;
  } catch {}
  await mkdir(cache, { recursive: true, mode: 0o700 });
  try {
    await execFileAsync('xcrun', [
      '--sdk', 'macosx', 'swiftc', '-module-cache-path', cache, SWIFT_SOURCE.pathname,
      '-O', '-framework', 'CoreGraphics',
      '-framework', 'CoreImage', '-framework', 'ImageIO', '-framework', 'Vision',
      '-o', binary,
    ], {
      env: { ...process.env, CLANG_MODULE_CACHE_PATH: cache },
      maxBuffer: 512 * 1024,
    });
  } catch (error) {
    throw new StillRenderError('renderer_unavailable', 'Swift 原生照片渲染器编译失败', { cause: error });
  }
  return binary;
}

async function nativeBinary() {
  binaryPromise ??= compileNative().catch((error) => {
    binaryPromise = undefined;
    throw error;
  });
  return binaryPromise;
}

async function nativeRequest(operation, payload = {}) {
  const binary = await nativeBinary();
  const input = JSON.stringify({ op: operation, ...payload });
  let result;
  try {
    result = await new Promise((resolveResult, rejectResult) => {
      const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      const stdout = [];
      const stderr = [];
      child.stdout.on('data', (chunk) => stdout.push(chunk));
      child.stderr.on('data', (chunk) => stderr.push(chunk));
      child.once('error', rejectResult);
      child.once('close', (code, signal) => resolveResult({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
      }));
      child.stdin.end(input);
    });
  } catch (error) {
    throw new StillRenderError('renderer_unavailable', '原生渲染器未能启动', { cause: error });
  }
  const line = `${result.stdout ?? ''}`.trim().split('\n').filter(Boolean).pop();
  let parsed;
  try { parsed = line ? JSON.parse(line) : null; } catch {
    throw new StillRenderError('renderer_unavailable', '原生渲染器返回了无效结果');
  }
  if (result.code !== 0 || !parsed?.ok) {
    throw new StillRenderError(parsed?.error?.code ?? 'render_failed', parsed?.error?.message ?? '原生渲染失败', { native: parsed });
  }
  return parsed.report ?? {};
}

async function probeCapabilities(options) {
  const base = {
    contract: STILL_RENDER_CONTRACT, platform: process.platform, enabled: false,
    renderer: options.remote || process.platform !== 'darwin' ? 'apple-imageio-coreimage-vision-remote' : 'apple-imageio-coreimage-vision',
    raw: { supported: false, reason: 'raw_not_supported' },
    hdr: { input: false, output: false, reason: 'renderer_unavailable' },
    vision: { available: false, faceMask: false },
    minimumOS: NATIVE_MIN_MACOS,
  };
  try {
    const remote = configuredMacRenderClient(options);
    const report = remote ? await remote.stillProbe({ signal: options.signal }) : await nativeRequest('probe');
    const enabled = report.coreImage === true && report.vision === true && report.headroomSetter === true;
    return {
      ...base, enabled, reason: enabled ? undefined : 'coreimage_render_backend_unavailable',
      hdr: { input: enabled, output: enabled && report.heif10Writer === true, reason: enabled ? undefined : 'coreimage_headroom_backend_unavailable' },
      vision: { available: report.vision === true, faceMask: enabled && report.vision === true }, nativeProbe: report,
    };
  } catch (error) {
    return { ...base, reason: error.code ?? 'renderer_unavailable', error: error.message };
  }
}

export async function stillCapabilities(options = {}) {
  if (process.platform !== 'darwin' || options.remote) return probeCapabilities(options);
  if (options.refresh) capabilityPromise = undefined;
  capabilityPromise ??= probeCapabilities(options);
  return capabilityPromise;
}

export function normalizeStillRecipe(recipe = {}) {
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) {
    throw new StillRenderError('bad_request', 'recipe must be an object');
  }
  const renderVersion = typeof recipe.renderVersion === 'string' && recipe.renderVersion.length > 0
    ? recipe.renderVersion : STILL_RENDER_CONTRACT.apiVersion;
  const parameters = recipe.parameters && typeof recipe.parameters === 'object' && !Array.isArray(recipe.parameters)
    ? { ...recipe.parameters }
    : recipe.parameters;
  const geometry = recipe.geometry && typeof recipe.geometry === 'object' ? { ...recipe.geometry } : {};
  if (Array.isArray(recipe.crop)) geometry.crop = [...recipe.crop];
  if (Number.isFinite(recipe.rot)) geometry.rot = recipe.rot;
  if (typeof recipe.flip === 'boolean') geometry.flip = recipe.flip;
  return {
    renderVersion,
    ...(parameters === undefined ? {} : { parameters }),
    ...(Object.keys(geometry).length ? { geometry } : {}),
  };
}

async function renderStillInternal({ input, output, recipe = {}, signal, ...options } = {}) {
  const inputPath = assertPath(input, 'input');
  const outputPath = assertPath(output, 'output');
  rejectRaw(inputPath);
  if (inputPath === outputPath) throw new StillRenderError('bad_request', 'input and output must differ');
  const remote = configuredMacRenderClient(options);
  const capabilities = await stillCapabilities({ ...options, remote, signal });
  if (!capabilities.enabled) throw new StillRenderError(capabilities.reason ?? 'renderer_unavailable', capabilities.error ?? capabilities.reason);
  if (signal?.aborted) throw new StillRenderError('cancelled', '渲染已取消');
  if (remote) {
    try {
      const report = await remote.stillRender({ input: inputPath, output: outputPath, recipe: normalizeStillRecipe(recipe), signal });
      return { output: outputPath, report };
    } catch (error) {
      throw new StillRenderError(error.code, error.message, { cause: error });
    }
  }
  await mkdir(dirname(outputPath), { recursive: true });
  const suffix = extname(outputPath).toLowerCase() || '.heic';
  const tempPath = join(dirname(outputPath), `.${outputPath.split('/').pop()}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp${suffix}`);
  try {
    const report = await nativeRequest('render', { input: inputPath, output: tempPath, recipe: normalizeStillRecipe(recipe) });
    if (signal?.aborted) throw new StillRenderError('cancelled', '渲染已取消');
    await rename(tempPath, outputPath);
    return { output: outputPath, report };
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw error;
  }
}

export async function renderStill(args) {
  return (await renderStillInternal(args)).output;
}

export async function renderStillReport(args) {
  return renderStillInternal(args);
}

export async function inspectStill(path, options = {}) {
  const input = assertPath(path, 'path');
  rejectRaw(input);
  const remote = configuredMacRenderClient(options);
  if (remote) return remote.stillInspect(input, { signal: options.signal });
  const capabilities = await stillCapabilities();
  if (!capabilities.enabled) throw new StillRenderError('renderer_unavailable', capabilities.reason ?? '原生渲染器不可用');
  return nativeRequest('inspect', { input });
}

export async function createSyntheticStillFixture(output) {
  if (process.platform !== 'darwin') throw new StillRenderError('renderer_unavailable', '合成 HDR fixture 仅在 macOS 原生路径生成');
  const outputPath = assertPath(output, 'output');
  await mkdir(dirname(outputPath), { recursive: true });
  return nativeRequest('synthetic-hdr', { output: outputPath });
}

export const getStillCapabilities = stillCapabilities;


