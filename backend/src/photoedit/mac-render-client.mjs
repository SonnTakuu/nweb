import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { normalizePhotoAiEndpoint, readPhotoAiToken } from '../photo-analyze/analyzer-client.mjs';

export const MAC_RENDER_MAX_BYTES = 128 * 1024 * 1024;
export const MAC_RENDER_OFFLINE_MESSAGE = 'HDR／人像编辑需要家里的 Mac 在线';

const MAX_ERROR_BYTES = 64 * 1024;

export class MacRenderError extends Error {
  constructor(code, message, details = {}) {
    super(message || code);
    this.name = 'MacRenderError';
    this.code = code;
    Object.assign(this, details);
  }
}

function fail(code, message, details) {
  throw new MacRenderError(code, message, details);
}

function checkSignal(signal) {
  if (signal?.aborted) fail('cancelled', '渲染已取消');
}

function extension(path) {
  return extname(String(path)).replace(/^\./u, '').toLowerCase();
}

async function readInput(path, signal) {
  checkSignal(signal);
  let source;
  try { source = await stat(path); } catch (error) { fail('invalid_input', '输入文件无法读取', { cause: error }); }
  if (!source.isFile()) fail('invalid_input', '输入文件不是普通文件');
  if (source.size > MAC_RENDER_MAX_BYTES) fail('edit_limit', '渲染输入超过 128MiB');
  let bytes;
  try { bytes = await readFile(path); } catch (error) { fail('invalid_input', '输入文件无法读取', { cause: error }); }
  checkSignal(signal);
  if (bytes.length > MAC_RENDER_MAX_BYTES) fail('edit_limit', '渲染输入超过 128MiB');
  return bytes;
}

function decodeBase64Url(value) {
  if (typeof value !== 'string' || !value || !/^[A-Za-z0-9_-]+={0,2}$/u.test(value)) return null;
  try { return Buffer.from(value, 'base64url'); } catch { return null; }
}

function parseReportHeader(value) {
  const bytes = decodeBase64Url(value);
  if (!bytes) fail('invalid_response', 'Mac 渲染服务返回了无效报告');
  try {
    const report = JSON.parse(bytes.toString('utf8'));
    if (!report || typeof report !== 'object' || Array.isArray(report)) throw new Error('not an object');
    return report;
  } catch (error) {
    fail('invalid_response', 'Mac 渲染服务返回了无效报告', { cause: error });
  }
}

async function responseBytes(response, maxBytes, signal) {
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > maxBytes) fail('edit_limit', 'Mac 渲染输出超过 128MiB');
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let size = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        checkSignal(signal);
        size += value.byteLength;
        if (size > maxBytes) fail('edit_limit', 'Mac 渲染输出超过 128MiB');
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return Buffer.concat(chunks, size);
  }
  if (typeof response.arrayBuffer === 'function') {
    const bytes = Buffer.from(await response.arrayBuffer());
    checkSignal(signal);
    if (bytes.length > maxBytes) fail('edit_limit', 'Mac 渲染输出超过 128MiB');
    return bytes;
  }
  return Buffer.alloc(0);
}

function parseErrorBody(bytes) {
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    if (value && typeof value === 'object') return value;
  } catch {}
  return null;
}

async function commitOutput(path, bytes, signal) {
  checkSignal(signal);
  if (!bytes?.length) fail('invalid_output', 'Mac 渲染服务没有返回输出');
  const output = resolve(path);
  const parent = dirname(output);
  await mkdir(parent, { recursive: true });
  const tempDir = await mkdtemp(join(parent, '.mac-render-'));
  const temp = join(tempDir, basename(output));
  let committed = false;
  try {
    await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    checkSignal(signal);
    await rename(temp, output);
    committed = true;
  } catch (error) {
    if (error instanceof MacRenderError) throw error;
    throw new MacRenderError('output_unavailable', 'Mac 渲染输出无法写入本地文件', { cause: error });
  } finally {
    if (!committed) await rm(temp, { force: true }).catch(() => {});
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

function mappedReport(report, output) {
  const value = report && typeof report === 'object' ? { ...report } : {};
  if (output) value.output = resolve(output);
  return value;
}

/**
 * Client for the Mac-native render endpoint shared with the photo analyzer.
 * The endpoint never receives a filesystem path: input bytes are sent with an
 * explicit Content-Length, and output bytes are committed to the caller's
 * local staging path only after the response report has been decoded.
 */
export function configuredMacRenderClient({ remote, remoteConfig, env = process.env, fetchImpl = fetch } = {}) {
  if (remote) return remote;
  if (process.platform === 'darwin') return null;
  const url = remoteConfig ? (remoteConfig.macAnalyzeUrl ?? remoteConfig.url) : env.NWEB_PHOTO_AI_MAC_URL;
  return createMacRenderClient({ url, env, fetchImpl });
}

export function createMacRenderClient({
  url,
  env = process.env,
  token = env.NWEB_PHOTO_AI_MAC_TOKEN,
  tokenFile = env.NWEB_PHOTO_AI_MAC_TOKEN_FILE,
  fetchImpl = fetch,
  timeoutMs = 15 * 60_000,
  maxBytes = MAC_RENDER_MAX_BYTES,
} = {}) {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) maxBytes = MAC_RENDER_MAX_BYTES;
  maxBytes = Math.min(maxBytes, MAC_RENDER_MAX_BYTES);
  let base;
  let bearer;
  try {
    base = normalizePhotoAiEndpoint(url);
    bearer = readPhotoAiToken({ token, file: tokenFile });
  } catch (error) {
    fail('mac_renderer_unavailable', MAC_RENDER_OFFLINE_MESSAGE, { cause: error });
  }
  if (typeof fetchImpl !== 'function') fail('mac_renderer_unavailable', MAC_RENDER_OFFLINE_MESSAGE);

  async function request(kind, options, body, { output = null, signal } = {}) {
    checkSignal(signal);
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body ?? '');
    if (bytes.length > maxBytes) fail('edit_limit', '渲染输入超过 128MiB');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const headers = {
      authorization: `Bearer ${bearer}`,
      accept: 'application/json, application/octet-stream',
      'content-type': 'application/octet-stream',
      'content-length': String(bytes.length),
      'x-render-options': Buffer.from(JSON.stringify(options), 'utf8').toString('base64url'),
    };
    let response;
    try {
      response = await fetchImpl(`${base}/v1/render/${kind}`, {
        method: 'POST', headers, body: bytes, redirect: 'manual', signal: requestSignal,
      });
      const reportHeader = response.headers?.get?.('x-render-report');
      let responseBody;
      try {
        responseBody = await responseBytes(response, response.ok ? maxBytes : MAX_ERROR_BYTES, requestSignal);
      } catch (error) {
        if (error instanceof MacRenderError && error.code === 'cancelled' && controller.signal.aborted && !signal?.aborted) {
          throw new MacRenderError('mac_renderer_timeout', 'Mac 渲染服务响应超时', { cause: error });
        }
        if (error instanceof MacRenderError) throw error;
        if (signal?.aborted) throw new MacRenderError('cancelled', '渲染已取消', { cause: error });
        throw new MacRenderError('mac_renderer_unavailable', MAC_RENDER_OFFLINE_MESSAGE, { cause: error });
      }
      if (!response.ok) {
        const payload = parseErrorBody(responseBody);
        const proxyFailure = response.status === 502 || response.status === 503;
        const code = proxyFailure ? 'mac_renderer_unavailable'
          : typeof payload?.error === 'string' && /^[a-z][a-z0-9_-]{2,96}$/u.test(payload.error)
            ? payload.error : response.status >= 500 ? 'mac_renderer_unavailable' : 'render_failed';
        const detail = proxyFailure ? MAC_RENDER_OFFLINE_MESSAGE
          : typeof payload?.detail === 'string' && payload.detail ? payload.detail : `Mac 渲染服务返回 HTTP ${response.status}`;
        throw new MacRenderError(code, detail, { status: response.status, native: payload });
      }
      let report;
      if (reportHeader) {
        if (output && /application\/json/iu.test(String(response.headers?.get?.('content-type') ?? ''))) {
          fail('invalid_response', 'Mac 渲染输出不是二进制媒体');
        }
        report = parseReportHeader(reportHeader);
      } else if (output) {
        fail('invalid_response', 'Mac 渲染输出缺少 X-Render-Report');
      } else if (responseBody.length) {
        report = parseErrorBody(responseBody);
        if (!report || typeof report !== 'object' || Array.isArray(report)) fail('invalid_response', 'Mac 渲染服务返回了无效报告');
      } else {
        report = {};
      }
      if (output) {
        await commitOutput(output, responseBody, requestSignal);
        return mappedReport(report, output);
      }
      return report;
    } catch (error) {
      if (error instanceof MacRenderError) throw error;
      if (signal?.aborted) throw new MacRenderError('cancelled', '渲染已取消', { cause: error });
      if (controller.signal.aborted) throw new MacRenderError('mac_renderer_timeout', 'Mac 渲染服务响应超时', { cause: error });
      throw new MacRenderError('mac_renderer_unavailable', MAC_RENDER_OFFLINE_MESSAGE, { cause: error });
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(kind, op, { input = null, output = null, inputExt = '', outputExt = '', recipe, signal, ...extra } = {}) {
    const body = input ? await readInput(input, signal) : Buffer.alloc(0);
    const options = { op, ...(inputExt ? { inputExt: String(inputExt).replace(/^\./u, '').toLowerCase() } : {}),
      ...(outputExt ? { outputExt: String(outputExt).replace(/^\./u, '').toLowerCase() } : {}),
      ...(recipe === undefined ? {} : { recipe }), ...extra };
    return request(kind, options, body, { output, signal });
  }

  const stillProbe = ({ signal } = {}) => run('still', 'probe', { signal });
  const stillInspect = (input, { signal } = {}) => run('still', 'inspect', { input, inputExt: extension(input), signal });
  const stillRender = ({ input, output, recipe = {}, signal } = {}) => run('still', 'render', {
    input, output, inputExt: extension(input), outputExt: extension(output), recipe, signal,
  });
  const motionInspect = (input, { signal } = {}) => run('motion', 'inspect', { input, inputExt: extension(input), signal });
  const motionRenderVideo = ({ input, output, recipe = {}, assetIdentifier = null, stillPhotoTime = null, requirePortraitMask = false, signal } = {}) => run('motion', 'render-video', {
    input, output, inputExt: extension(input), outputExt: extension(output), recipe, assetIdentifier, stillPhotoTime, requirePortraitMask, signal,
  });
  const motionRenderCodecFallback = ({ input, output, recipe = {}, assetIdentifier = null, stillPhotoTime = null, signal } = {}) => run('motion', 'render-codec-fallback', {
    input, output, inputExt: extension(input), outputExt: extension(output), recipe, assetIdentifier, stillPhotoTime, signal,
  });
  const motionRenderRaw = ({ input, output, width, height, recipe = {}, signal } = {}) => run('motion', 'render-raw', {
    input, output, inputExt: extension(input), outputExt: extension(output), width, height, recipe, signal,
  });
  const motionStamp = ({ input, output, assetIdentifier, stillPhotoTime = null, signal } = {}) => run('motion', 'stamp-motion', {
    input, output, inputExt: extension(input), outputExt: extension(output), assetIdentifier, stillPhotoTime, signal,
  });
  const stillStamp = ({ input, output, assetIdentifier, signal } = {}) => run('motion', 'stamp-still', {
    input, output, inputExt: extension(input), outputExt: extension(output), assetIdentifier, signal,
  });

  return {
    maxBytes,
    stillProbe,
    stillInspect,
    stillRender,
    stillStamp,
    motionInspect,
    motionRenderVideo,
    motionRenderCodecFallback,
    motionRenderRaw,
    motionStamp,
  };
}


