// 动态正文里外部图片的代理（0.4.0）：GET /api/posts/img?u=<https 地址>（路由在 routes/img-proxy.mjs）。
//
// 为什么要有：前端的 CSP 是 img-src 'self'（static.mjs），正文里 ![](https://别人的站/x.jpg) 显示不了；
// 放开 img-src https: 会让每个读者的浏览器直接去请求任意第三方（泄露读者 IP、Referer），所以改由 NWeb 代取。
//
// 这等于让 NWeb 替任何登录用户向任意地址发请求（0.5.0 起对访客关闭，路由层要求登录），防护（每条都有单测，test/unit/img-proxy.test.mjs）：
//   1. 只收 https，端口只能是 443，不能带用户名密码，地址最长 2048；片段（#…）不发出去。
//   2. 目标必须是公网地址：主机名是 IP 时直接查；是域名时**解析一次**，所有解析结果都要是公网（有一个不是就拒绝），
//      然后**固定用这次解析出的地址去连**（TLS 照样按主机名校验证书、发 SNI），防 DNS 重绑定。规则是 media/net-guard.mjs
//      的 checkPublicIp——注意它和媒体来源用的 checkIp 方向相反（那个允许私网，这里禁止）。localhost、云元数据主机名、
//      和 NWEB_PUBLIC_ORIGIN 同一个主机名的也拒绝。
//   3. 重定向自己跟，最多 3 次，每一跳都重新做 1、2 的检查（跳到 http、内网、元数据一律拒绝）。
//   4. 只转发图片：响应的 Content-Type 必须是 jpeg / png / gif / webp / avif 之一，**并且**文件头嗅探出的类型和它一致；
//      SVG 一律拒绝（能带脚本）。回给浏览器的 Content-Type 是嗅探出的类型。要求 identity 编码（不收压缩过的正文）。
//   5. 大小上限（默认 10 MiB）：Content-Length 超了直接拒绝；没有或说谎时流式计数，超了立即断开上游和下游。
//   6. 超时：等响应头 10 秒、整个请求 30 秒（默认），超了断开。
//   7. 不转发浏览器的任何请求头（Cookie、Authorization、Referer……）：只发 User-Agent（通用的 NWeb 标识）、Accept、Accept-Encoding。
//   8. 响应头：Content-Security-Policy: sandbox; default-src 'none'、X-Content-Type-Options: nosniff、
//      Cache-Control: private, max-age=86400、Cross-Origin-Resource-Policy: same-origin、Referrer-Policy: no-referrer。
//   9. 限速（进程内存，重启清零）：每个登录用户每分钟 300 张；每个目标主机（所有人合计）每分钟 600 张；
//      同时最多 16 个上游请求。超了 429 rate_limited（并发满了 503 img_busy）。
//  10. 日志一行 {event:'img_proxy', host, finalHost, status, code, reason, bytes, ms, redirects}：只记主机名，不记路径和查询串。
//  11. NWEB_IMG_PROXY=off 时整体关闭（接口 404，/api/config 的 posts.imgProxy 为 false）。

import https from 'node:https';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { checkPublicIp, METADATA_HOSTS } from './media/net-guard.mjs';
import { createLimiter } from './ratelimit.mjs';
import { AppError } from './errors.mjs';

export class ImgProxyConfigError extends Error {}

// NWEB_IMG_PROXY=on|off（默认 on）。
export function parseImgProxyConfig(env = {}) {
  const raw = env.NWEB_IMG_PROXY === undefined || env.NWEB_IMG_PROXY === '' ? 'on' : String(env.NWEB_IMG_PROXY).trim();
  if (raw !== 'on' && raw !== 'off') throw new ImgProxyConfigError('环境变量 NWEB_IMG_PROXY 只能是 on 或 off');
  return Object.freeze({ enabled: raw === 'on' });
}

export const IMG_PROXY_DEFAULTS = Object.freeze({
  maxBytes: 10 * 1024 * 1024,
  headerTimeoutMs: 10_000,
  totalTimeoutMs: 30_000,
  maxRedirects: 3,
  maxUrlLength: 2048,
  perUserPerMin: 300,
  perHostPerMin: 600,
  maxConcurrent: 16,
});

// 声明的 Content-Type → 规范类型。SVG 不在里面。
const DECLARED = new Map([
  ['image/jpeg', 'image/jpeg'], ['image/jpg', 'image/jpeg'], ['image/pjpeg', 'image/jpeg'],
  ['image/png', 'image/png'], ['image/apng', 'image/png'],
  ['image/gif', 'image/gif'], ['image/webp', 'image/webp'], ['image/avif', 'image/avif'],
]);
const SNIFF_BYTES = 32;

// 文件头嗅探：返回规范类型或 null。
export function sniffImage(b) {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x)) return 'image/png';
  const ascii = (from, to) => String.fromCharCode(...b.subarray(from, to));
  if (b.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (b.length >= 12 && ascii(4, 8) === 'ftyp' && ['avif', 'avis'].includes(ascii(8, 12))) return 'image/avif';
  return null;
}

class Rejected extends AppError {
  constructor(status, code, reason, message, headers) {
    super(status, code, message, headers);
    this.reason = reason;
  }
}
const blocked = (reason) => new Rejected(400, 'img_blocked', reason, '这个图片地址不允许代取（只收公网的 https 地址）');
const upstream = (reason) => new Rejected(502, 'img_upstream', reason, '取不到这张图片');

// 只看写法（不解析）。返回 { url: URL, host }；不合格抛 img_blocked。
export function parseTarget(text, { selfHosts = [], maxUrlLength = IMG_PROXY_DEFAULTS.maxUrlLength } = {}) {
  if (typeof text !== 'string' || !text || text.length > maxUrlLength) throw blocked('syntax');
  let url;
  try { url = new URL(text); } catch { throw blocked('syntax'); }
  if (url.protocol !== 'https:') throw blocked('protocol');
  if (url.username || url.password) throw blocked('credentials');
  if (url.port && url.port !== '443') throw blocked('port');
  url.hash = '';
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw blocked('syntax');
  if (host === 'localhost' || host.endsWith('.localhost')) throw blocked('loopback');
  if (METADATA_HOSTS.has(host)) throw blocked('metadata');
  if (selfHosts.includes(host)) throw blocked('self');
  if (isIP(host)) {
    const why = checkPublicIp(host);
    if (why) throw blocked(why);
  } else if (!host.includes('.')) {
    throw blocked('single_label'); // 「intranet」这类单段主机名只可能是内网
  }
  return { url, host };
}

// 默认的解析：一次拿全部地址。
async function defaultResolve(host) {
  return dnsLookup(host, { all: true, verbatim: true });
}

// 默认的连接：node:https，固定连到已校验的地址（lookup 被替换成只回这个地址），证书和 SNI 照样按主机名。
// 返回 { status, headers（小写键）, body: 异步可迭代的 Uint8Array, destroy() }。
export function httpsConnect({ host, address, family, path, headers, signal }) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      host, port: 443, path, method: 'GET', headers, agent: false, signal,
      servername: isIP(host) ? undefined : host,
      lookup: (_h, opts, cb) => (opts && opts.all ? cb(null, [{ address, family }]) : cb(null, address, family)),
    });
    req.on('response', (res) => resolve({ status: res.statusCode, headers: res.headers, body: res, destroy: () => res.destroy() }));
    req.on('error', reject);
    req.end();
  });
}

export function createImgProxy({
  enabled: enabledOpt = true, resolve = defaultResolve, connect = httpsConnect, selfHosts = [], userAgent = 'NWeb', log = () => {}, now = () => Date.now(),
  ...opts
} = {}) {
  const o = { ...IMG_PROXY_DEFAULTS, ...opts };
  const self = selfHosts.map((h) => String(h).toLowerCase());
  const byUser = createLimiter({ max: o.perUserPerMin, windowMs: 60_000, now });
  const byHost = createLimiter({ max: o.perHostPerMin, windowMs: 60_000, now });
  let active = 0;

  const limited = (wait) => new Rejected(429, 'rate_limited', 'rate_limited', '请求太频繁了，请稍后再试', { 'retry-after': String(Math.ceil(wait / 1000)) });

  // 解析并校验：所有地址都得是公网，固定用第一个。
  async function pin(host) {
    if (isIP(host)) return { address: host, family: isIP(host) };
    let list;
    try { list = await resolve(host); } catch { throw upstream('dns'); }
    list = Array.isArray(list) ? list : [list];
    if (!list.length) throw upstream('dns');
    for (const a of list) {
      const why = checkPublicIp(a.address);
      if (why) throw blocked(`dns_${why}`);
    }
    return { address: list[0].address, family: list[0].family ?? isIP(list[0].address) };
  }

  // 主入口。who = { userId }（必须已登录）。返回 { type, length, body: ReadableStream }；失败抛 AppError（带 reason 给日志）。
  async function fetchImage(text, who) {
    const started = now();
    const rec = { host: null, finalHost: null, status: null, code: 'ok', reason: null, bytes: 0, redirects: 0 };
    const done = () => log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'img_proxy', ...rec, ms: now() - started }));
    let release = null;
    try {
      let target = parseTarget(text, { selfHosts: self, maxUrlLength: o.maxUrlLength });
      rec.host = target.host;
      // 限速：先按人（登录用户 id；调用方保证已登录），再按目标主机。
      if (!who?.userId) throw new AppError(401, 'unauthenticated', '请先登录');
      const [lim, key] = [byUser, `u:${who.userId}`];
      let wait = lim.blocked(key);
      if (wait) throw limited(wait);
      wait = byHost.blocked(target.host);
      if (wait) throw limited(wait);
      lim.hit(key);
      byHost.hit(target.host);
      if (active >= o.maxConcurrent) throw new Rejected(503, 'img_busy', 'busy', '图片代理正忙，请稍后再试', { 'retry-after': '1' });
      active++;
      release = () => { active--; release = null; };

      const deadline = started + o.totalTimeoutMs;
      const ac = new AbortController();
      const timeoutAfter = (ms, reason) => {
        let t;
        const p = new Promise((_, rej) => { t = setTimeout(() => { ac.abort(); rej(new Rejected(504, 'img_timeout', reason, '图片地址响应太慢')); }, Math.max(0, ms)); });
        return { p, clear: () => clearTimeout(t) };
      };

      let res;
      for (;;) {
        const { address, family } = await pin(target.host);
        const t = timeoutAfter(Math.min(o.headerTimeoutMs, deadline - now()), 'header_timeout');
        try {
          res = await Promise.race([
            connect({
              host: target.host, address, family, path: `${target.url.pathname}${target.url.search}`, signal: ac.signal,
              headers: { 'user-agent': userAgent, accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9', 'accept-encoding': 'identity' },
            }),
            t.p,
          ]);
        } catch (err) {
          if (err instanceof AppError) throw err;
          throw upstream('connect');
        } finally { t.clear(); }
        rec.status = res.status;
        if ([301, 302, 303, 307, 308].includes(res.status)) {
          res.destroy?.();
          const loc = res.headers?.location;
          if (!loc) throw upstream('redirect_without_location');
          if (rec.redirects >= o.maxRedirects) throw upstream('too_many_redirects');
          rec.redirects++;
          let next;
          try { next = new URL(String(loc), target.url).href; } catch { throw blocked('redirect_syntax'); }
          try { target = parseTarget(next, { selfHosts: self, maxUrlLength: o.maxUrlLength }); } catch (err) { if (err.reason) err.reason = `redirect_${err.reason}`; throw err; }
          rec.finalHost = target.host;
          continue;
        }
        break;
      }
      if (res.status !== 200) { res.destroy?.(); throw upstream(`status_${res.status}`); }
      const h = res.headers ?? {};
      const declaredRaw = String(h['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      if (declaredRaw.includes('svg')) { res.destroy?.(); throw new Rejected(415, 'img_not_image', 'svg', '只代取位图（不收 SVG）'); }
      const declared = DECLARED.get(declaredRaw);
      if (!declared) { res.destroy?.(); throw new Rejected(415, 'img_not_image', 'content_type', '对方返回的不是支持的图片类型'); }
      const enc = String(h['content-encoding'] ?? 'identity').trim().toLowerCase();
      if (enc && enc !== 'identity') { res.destroy?.(); throw upstream('encoding'); }
      let length = null;
      if (h['content-length'] !== undefined) {
        const n = Number(h['content-length']);
        if (Number.isSafeInteger(n) && n >= 0) length = n;
      }
      if (length !== null && length > o.maxBytes) { res.destroy?.(); throw new Rejected(413, 'img_too_large', 'content_length', '图片太大了'); }

      // 先读够文件头再决定（要嗅探），之后边读边转发、边计数。
      const it = res.body[Symbol.asyncIterator]();
      const readNext = async () => {
        const t = timeoutAfter(deadline - now(), 'body_timeout');
        try { return await Promise.race([it.next(), t.p]); } finally { t.clear(); }
      };
      const head = [];
      let headLen = 0;
      let ended = false;
      while (headLen < SNIFF_BYTES) {
        let step;
        try { step = await readNext(); } catch (err) { res.destroy?.(); if (err instanceof AppError) throw err; throw upstream('read'); }
        if (step.done) { ended = true; break; }
        const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value);
        head.push(chunk);
        headLen += chunk.length;
        if (headLen > o.maxBytes) { res.destroy?.(); throw new Rejected(413, 'img_too_large', 'stream', '图片太大了'); }
      }
      const headBuf = Buffer.concat(head);
      const sniffed = sniffImage(headBuf);
      if (!sniffed || sniffed !== declared) { res.destroy?.(); throw new Rejected(415, 'img_not_image', sniffed ? 'type_mismatch' : 'sniff', '对方返回的不是支持的图片类型'); }
      rec.bytes = headBuf.length;

      const fin = () => { if (release) { release(); done(); } };
      const body = new ReadableStream({
        start(controller) {
          if (headBuf.length) controller.enqueue(new Uint8Array(headBuf));
          if (ended) { controller.close(); fin(); }
        },
        async pull(controller) {
          let step;
          try { step = await readNext(); } catch (err) {
            rec.code = err instanceof AppError ? err.code : 'img_upstream';
            rec.reason = err.reason ?? 'read';
            res.destroy?.();
            controller.error(new Error('upstream'));
            fin();
            return;
          }
          if (step.done) { controller.close(); fin(); return; }
          const chunk = step.value instanceof Uint8Array ? step.value : new Uint8Array(step.value);
          rec.bytes += chunk.length;
          if (rec.bytes > o.maxBytes) {
            rec.code = 'img_too_large';
            rec.reason = 'stream';
            res.destroy?.();
            controller.error(new Error('too large'));
            fin();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() { res.destroy?.(); rec.reason = rec.reason ?? 'client_cancel'; fin(); },
      });
      return { type: sniffed, length, body };
    } catch (err) {
      rec.code = err instanceof AppError ? err.code : 'internal';
      rec.reason = err.reason ?? null;
      if (release) release();
      done();
      throw err;
    }
  }

  // enabled：布尔或函数（0.6.6：实例设置 imgProxy 运行中可改）
  return { get enabled() { return typeof enabledOpt === 'function' ? enabledOpt() === true : enabledOpt === true; }, fetchImage, limits: o, active: () => active };
}
