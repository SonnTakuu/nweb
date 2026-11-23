import { readFileSync } from 'node:fs';

export class AnalyzerError extends Error {
  constructor(code, status = 0) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function normalizePhotoAiEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new AnalyzerError('bad_url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new AnalyzerError('bad_url');
  }
  return url.href.replace(/\/+$/, '');
}

export function readPhotoAiToken({ token, file } = {}) {
  if (file) {
    try { token = readFileSync(file, 'utf8'); } catch { throw new AnalyzerError('token_unavailable'); }
  }
  const bearer = token?.trim();
  if (!bearer || !/^[\x21-\x7e]{16,512}$/.test(bearer)) throw new AnalyzerError('token_unavailable');
  return bearer;
}

const fields = ['localId', 'resource', 'takenAt', 'w', 'h', 'burst', 'burstPick', 'subtypes', 'favorite',
  'rev', 'dev', 'aes', 'utility', 'utilityLike', 'fp', 'fpDim', 'fpEnc', 'ph', 'sharp',
  'faces', 'faceCount', 'humans', 'backs', 'labels', 'ms', 'errors'];

async function readResult(response, maxBytes, localId) {
  const reader = response.body?.getReader();
  if (!reader) throw new AnalyzerError('bad_response');
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new AnalyzerError('bad_response');
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  let item;
  try { item = JSON.parse(Buffer.concat(chunks, total).toString('utf8')); }
  catch { throw new AnalyzerError('bad_response'); }
  if (!item || item.localId !== localId || item.resource !== 'photo' || fields.some(k => !Object.hasOwn(item, k)) ||
      (item.aes === null && !item.fp)) throw new AnalyzerError('bad_response');
  return item;
}

export function createPhotoAnalyzerClient({ url, env = process.env, token = env.NWEB_PHOTO_AI_MAC_TOKEN,
  tokenFile = env.NWEB_PHOTO_AI_MAC_TOKEN_FILE, fetchImpl = fetch, timeoutMs = 180_000, maxResponseBytes = 40_000 } = {}) {
  const base = normalizePhotoAiEndpoint(url);
  const bearer = readPhotoAiToken({ token, file: tokenFile });
  async function request(path, options, consume, timeout) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeout);
    try {
      const response = await fetchImpl(base + path, {
        ...options, headers: { ...options.headers, authorization: 'Bearer ' + bearer, accept: 'application/json' },
        redirect: 'manual', signal: controller.signal,
      });
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) throw new AnalyzerError('unauthorized', response.status);
        if (response.status >= 500 || [408,429].includes(response.status)) throw new AnalyzerError('unavailable', response.status);
        throw new AnalyzerError('invalid', response.status);
      }
      return await consume(response);
    } catch (err) {
      if (err instanceof AnalyzerError) throw err;
      throw new AnalyzerError('unavailable');
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  function analyze(bytes, { contentType, localId, takenAt, w, h, fav, subtypes, lat, lng }) {
    const headers = { 'content-type': contentType || 'application/octet-stream', 'x-nweb-local-id': localId };
    if (takenAt) headers['x-nweb-taken-at'] = takenAt;
    if (Number.isInteger(w) && Number.isInteger(h) && w > 0 && h > 0) {
      headers['x-nweb-width'] = String(w);
      headers['x-nweb-height'] = String(h);
    }
    if (Number.isFinite(lat) && Number.isFinite(lng)) {
      headers['x-nweb-lat'] = String(lat);
      headers['x-nweb-lng'] = String(lng);
    }
    if (typeof fav === 'boolean') headers['x-nweb-favorite'] = String(fav);
    if (subtypes?.length) headers['x-nweb-subtypes'] = subtypes.join(',');
    return request('/v1/analyze', { method: 'POST', headers, body: bytes }, res => readResult(res, maxResponseBytes, localId), timeoutMs);
  }
  const health = () => request('/healthz', { method: 'GET' }, () => true, Math.min(timeoutMs, 10_000));
  return { analyze, health };
}
