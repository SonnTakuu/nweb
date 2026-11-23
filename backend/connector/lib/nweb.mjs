// 连接器 → NWEB（/api/work/connector/*，docs/18b）。令牌只放在 Authorization 头里；错误信息里不带令牌、不带响应正文。

export class NwebError extends Error {
  constructor(code, message, status = null) { super(message); this.code = code; this.status = status; } // code: unreachable | bad_token | need_full | too_large | rejected | server
}

export function createNweb({ baseUrl, token, fetchImpl = fetch, timeoutMs = 30_000, userAgent = 'nweb-work-connector' }) {
  const base = String(baseUrl).replace(/\/+$/, '');
  async function call(method, path, body) {
    let res;
    try {
      res = await fetchImpl(`${base}/api/work/connector${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'user-agent': userAgent, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      });
    } catch {
      throw new NwebError('unreachable', `连不上 NWEB（${method} ${path}）`);
    }
    const data = await res.json().catch(() => null);
    if (res.ok) return data ?? {};
    const code = res.status === 401 ? 'bad_token' : res.status === 404 ? 'rejected' : res.status === 409 && data?.error?.code === 'need_full' ? 'need_full'
      : res.status === 413 ? 'too_large' : res.status >= 500 || res.status === 429 ? 'server' : 'rejected';
    throw new NwebError(code, `NWEB 回 ${res.status}（${method} ${path}）`, res.status);
  }
  return {
    projects: () => call('GET', '/projects'),
    snapshot: (body) => call('PUT', '/snapshot', body),
    delta: (body) => call('POST', '/delta', body),
    heartbeat: (body) => call('POST', '/heartbeat', body),
  };
}
