// 出站请求（第四批）：webhook 投递、SSO 身份提供方（发现、令牌、用户信息、JWKS）共用的带地址守卫的 HTTP 客户端。
//
// 防护（每条有单测，test/unit/batch4-outbound.test.mjs）：
//   1. 协议：默认只收 https；NWEB_OUTBOUND_HTTP=on 时也收 http（家里内网自用）。不能带用户名密码；地址最长 2048。片段不发出去。
//   2. 主机名：localhost / *.localhost、云元数据主机名（metadata.google.internal 等）、和 NWEB_PUBLIC_ORIGIN 同一个主机名一律拒绝。
//   3. 地址：主机名是 IP 就直接查；是域名就**解析一次、所有结果都要合格**（有一个不合格就拒绝），然后**固定用这次解析出的地址去连**
//      （TLS 照样按主机名校验证书、发 SNI），防 DNS 重绑定。合格的标准看 allowPrivate：
//        - false（默认）：只许公网（media/net-guard.mjs 的 checkPublicIp：私网、CGNAT、链路本地、保留段、唯一本地 IPv6 都不行）；
//        - true（管理员打开了「允许指向内网」）：私网可以，但回环、0.0.0.0、链路本地 / 云元数据（169.254/16、fe80::/10、
//          fd00:ec2::254、100.100.100.200）、组播仍然不行（checkIp）。单段主机名（docker 里的 `authentik`）只在这时允许。
//   4. 不跟随重定向：3xx 原样交给调用方（webhook 当失败，IdP 当错误）。
//   5. 超时（整个请求，默认 10 秒）、响应大小上限（默认 1 MiB，超了立即断开）。
//   6. 不带浏览器的任何头；调用方给什么发什么，外加通用的 User-Agent。
//   7. 不记日志：日志由调用方记，而且只记主机名（不记路径、查询串、请求体、响应体）。
// 单测注入 resolve（假 DNS）和 connect（不出网的假连接）。

import http from 'node:http';
import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkIp, checkPublicIp, METADATA_HOSTS } from './media/net-guard.mjs';

export const OUTBOUND_DEFAULTS = Object.freeze({ timeoutMs: 10_000, maxBytes: 1024 * 1024, maxUrlLength: 2048 });

// notSent（0.6.3）：确定请求还没送到对面（DNS 解析失败、建立连接就被拒 / 不可达）——对面肯定没开始处理，调用方可以放心再试。
// 连接建立之后才断（ECONNRESET、EPIPE 等）、超时、读到一半断开都不算：对面可能已经在处理了。
export class OutboundError extends Error {
  constructor(reason, status = null, { notSent = false } = {}) {
    super(`出站请求被拒绝或失败：${reason}`);
    this.reason = reason;
    this.status = status;
    this.notSent = notSent;
  }
}
const NOT_SENT_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN']);

export const judgeIp = (ip, allowPrivate) => (allowPrivate ? checkIp(ip) : checkPublicIp(ip));

// 只看写法（不解析）。→ { url: URL, host, port }；不合格抛 OutboundError。
export function parseOutboundUrl(text, { allowHttp = false, selfHosts = [], allowPrivate = false, maxUrlLength = OUTBOUND_DEFAULTS.maxUrlLength } = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > maxUrlLength) throw new OutboundError('syntax');
  let url;
  try { url = new URL(text.trim()); } catch { throw new OutboundError('syntax'); }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) throw new OutboundError('protocol');
  if (url.username || url.password) throw new OutboundError('credentials');
  url.hash = '';
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new OutboundError('syntax');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new OutboundError('loopback');
  if (METADATA_HOSTS.has(host)) throw new OutboundError('metadata');
  if (selfHosts.map((h) => String(h).toLowerCase()).includes(host)) throw new OutboundError('self');
  if (isIP(host)) {
    const why = judgeIp(host, allowPrivate);
    if (why) throw new OutboundError(why);
  } else if (!host.includes('.') && !allowPrivate) {
    throw new OutboundError('single_label');
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  return { url, host, port };
}

async function defaultResolve(host) {
  return dnsLookup(host, { all: true, verbatim: true });
}

// 默认连接：固定连到已校验的地址（lookup 只回这个地址），https 时证书和 SNI 按主机名。
// → { status, headers（小写键）, body: 异步可迭代, destroy() }
export function nodeConnect({ protocol, host, address, family, port, path, method, headers, body, signal }) {
  const mod = protocol === 'http:' ? http : https;
  return new Promise((resolve, reject) => {
    const req = mod.request({
      host, port, path, method, headers, agent: false, signal,
      ...(protocol === 'https:' ? { servername: isIP(host) ? undefined : host } : {}),
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
    });
    req.on('response', (res) => resolve({ status: res.statusCode, headers: res.headers, body: res, destroy: () => res.destroy() }));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

// allowHttp：布尔，或返回布尔的函数（0.6.6：实例设置 outboundHttp 运行中可改，传函数就每次现读）。
export function createOutbound({ resolve = defaultResolve, connect = nodeConnect, selfHosts = [], allowHttp: allowHttpOpt = false, userAgent = 'NWeb', now = () => Date.now() } = {}) {
  const allowHttpNow = () => (typeof allowHttpOpt === 'function' ? allowHttpOpt() === true : allowHttpOpt === true);
  const self = selfHosts.map((h) => String(h).toLowerCase());

  // 解析并校验：所有地址都要合格，固定用第一个。
  async function pin(host, allowPrivate) {
    if (isIP(host)) return { address: host, family: isIP(host) };
    let list;
    try { list = await resolve(host); } catch { throw new OutboundError('dns', null, { notSent: true }); }
    list = Array.isArray(list) ? list : [list];
    if (!list.length) throw new OutboundError('dns', null, { notSent: true });
    for (const a of list) {
      const why = judgeIp(a.address, allowPrivate);
      if (why) throw new OutboundError(`dns_${why}`);
    }
    return { address: list[0].address, family: list[0].family ?? isIP(list[0].address) };
  }

  // 保存配置时用：写法 + 解析都合格就返回 { host }，否则抛 OutboundError（不连接）。
  async function check(text, { allowPrivate = false } = {}) {
    const t = parseOutboundUrl(text, { allowHttp: allowHttpNow(), selfHosts: self, allowPrivate });
    await pin(t.host, allowPrivate);
    return { host: t.host, url: t.url };
  }

  // 发一个请求。body：Buffer | string | null。→ { status, headers, body: Buffer, ms, host }；失败抛 OutboundError。
  async function request(text, { method = 'GET', headers = {}, body = null, allowPrivate = false, timeoutMs = OUTBOUND_DEFAULTS.timeoutMs, maxBytes = OUTBOUND_DEFAULTS.maxBytes } = {}) {
    const started = now();
    const t = parseOutboundUrl(text, { allowHttp: allowHttpNow(), selfHosts: self, allowPrivate });
    const ac = new AbortController();
    let timer;
    const timeout = new Promise((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new OutboundError('timeout')); }, timeoutMs); });
    let res = null;
    try {
      const pinning = pin(t.host, allowPrivate);
      pinning.catch(() => {}); // 超时赢了之后它再失败，不算未处理的 rejection
      const { address, family } = await Promise.race([pinning, timeout]);
      const buf = body === null || body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      const h = { 'user-agent': userAgent, ...headers, ...(buf ? { 'content-length': String(buf.length) } : {}) };
      try {
        const conn = Promise.resolve().then(() => connect({ protocol: t.url.protocol, host: t.host, address, family, port: t.port, path: `${t.url.pathname}${t.url.search}`, method, headers: h, body: buf, signal: ac.signal }));
        conn.catch(() => {});
        res = await Promise.race([conn, timeout]);
      } catch (err) {
        if (err instanceof OutboundError) throw err;
        throw new OutboundError('connect', null, { notSent: NOT_SENT_CODES.has(err?.code) });
      }
      const chunks = [];
      let size = 0;
      const read = (async () => {
        for await (const chunk of res.body ?? []) {
          const b = chunk instanceof Uint8Array ? chunk : Buffer.from(chunk);
          size += b.length;
          if (size > maxBytes) { res.destroy?.(); throw new OutboundError('too_large', res.status); }
          chunks.push(b);
        }
      })();
      read.catch(() => {});
      try { await Promise.race([read, timeout]); } catch (err) {
        res.destroy?.();
        if (err instanceof OutboundError) throw err;
        throw new OutboundError('read', res.status);
      }
      return { status: res.status, headers: res.headers ?? {}, body: Buffer.concat(chunks), ms: now() - started, host: t.host };
    } finally {
      clearTimeout(timer);
    }
  }

  return { request, check, parse: (text, o = {}) => parseOutboundUrl(text, { allowHttp: allowHttpNow(), selfHosts: self, ...o }), get allowHttp() { return allowHttpNow(); } };
}
