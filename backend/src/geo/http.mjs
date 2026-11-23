// 调上游的 HTTP 帮手：超时、不跟随重定向、大小上限、错误归类。错误里绝不带地址（地址里可能有 Geoapify 的密钥）。

export const MAX_JSON_BYTES = 2 * 1024 * 1024;

export class UpstreamError extends Error {
  // reason：timeout | rate_limited（429 / Overpass 的 406）| upstream_error（其他非 2xx、网络错误、重定向）| bad_response（不是 JSON、太大）
  constructor(reason, status = null) {
    super(`upstream ${reason}${status ? ` ${status}` : ''}`);
    this.reason = reason;
    this.status = status;
  }
}

// 超时用自己的计时器 + AbortController（AbortSignal.timeout 的计时器不占住事件循环，测试里会出现「挂起却没人等」）。
function deadline(timeoutMs) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new DOMException('upstream timeout', 'TimeoutError')), timeoutMs);
  return { signal: ac.signal, done: () => clearTimeout(timer) };
}

async function send(fetchImpl, url, { method, headers, body, rateLimitStatuses }, signal) {
  let res;
  try {
    res = await fetchImpl(url, { method, headers, body, redirect: 'manual', signal });
  } catch (err) {
    if (signal.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new UpstreamError('timeout');
    throw new UpstreamError('upstream_error');
  }
  if (rateLimitStatuses.includes(res.status)) { res.body?.cancel?.().catch(() => {}); throw new UpstreamError('rate_limited', res.status); }
  if (res.status < 200 || res.status >= 300) { res.body?.cancel?.().catch(() => {}); throw new UpstreamError('upstream_error', res.status); }
  return res;
}

// 发请求并返回 Response（只在 2xx 时）。timeoutMs 内没拿到响应头 → timeout（之后的正文由调用方流式转发，不再计时）。
export async function upstreamFetch(fetchImpl, url, { method = 'GET', headers = {}, body, timeoutMs = 5000, rateLimitStatuses = [429] } = {}) {
  const d = deadline(timeoutMs);
  try {
    return await send(fetchImpl, url, { method, headers, body, rateLimitStatuses }, d.signal);
  } finally { d.done(); }
}

// 发请求并解析 JSON；超时覆盖「拿到响应头 + 读完正文」。
export async function upstreamJson(fetchImpl, url, { method = 'GET', headers = {}, body, timeoutMs = 5000, rateLimitStatuses = [429] } = {}) {
  const d = deadline(timeoutMs);
  try {
    const res = await send(fetchImpl, url, { method, headers, body, rateLimitStatuses }, d.signal);
    let text;
    try {
      text = new TextDecoder().decode(await readCapped(res, MAX_JSON_BYTES));
    } catch (err) {
      if (err instanceof UpstreamError) throw err;
      throw new UpstreamError(d.signal.aborted ? 'timeout' : 'upstream_error');
    }
    try { return JSON.parse(text); } catch { throw new UpstreamError('bad_response'); }
  } finally { d.done(); }
}

async function readCapped(res, max) {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.length;
    if (n > max) { reader.cancel().catch(() => {}); throw new UpstreamError('bad_response'); }
    chunks.push(value);
  }
  const out = new Uint8Array(n);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

// 上游 User-Agent（06 §4.1：Overpass、Photon 要求能识别应用；Nominatim 式的「联系方式」放括号里）。
export const userAgentOf = (version, contact) => (contact ? `NWeb/${version} (+${contact})` : `NWeb/${version}`);
