// 前端静态文件（NWEB_WEB_DIR，默认 ./web；镜像里是 /app/web）。一个容器就是一个完整的 NWeb。
//
// 规则（04 说明文档「合并与部署补充」§B）：
// - 只处理 GET / HEAD；/api/* 不经过这里（server.mjs 里 API 路由和 /api/* 的 404 在前面）。
// - GET / 和目录 → 其中的 index.html；其余按路径找文件。
// - 找不到文件：路径最后一段带「静态资源扩展名」（.js .css .png …）→ 404 纯文本（免得把 HTML 当脚本返回，前端排错更容易）；
//   其余路径回退到 index.html（前端是哈希路由，回退只是保险）。
// - 路径穿越：解码后含 NUL、反斜杠、`..` 段、以点开头的段（.env、.git 等）一律 404；解析出的真实路径（跟随符号链接后）必须仍在目录里。
// - 缓存：index.html、sw.js、manifest 不缓存或每次验证；文件名带哈希（app.3f9a1c2e.js、app-3F9a_1c2E.js）或带 ?v= 的资源一年 immutable；
//   其余资源 no-cache（每次用 ETag 验证，命中 304）。
// - 头：X-Content-Type-Options: nosniff、保守的 CSP（允许内联脚本和样式，单文件前端能跑）、X-Frame-Options、Referrer-Policy 等。
// - 目录不存在：GET / 返回一句纯文本说明（200），不崩溃；其他路径 404。
// - 第四批：htmlMeta(pathname) 返回要注入的 <head> 片段（公开动态的分享页元信息，feeds.mjs）时，把它插进 index.html 的 <head> 开头、
//   并去掉原有的 <title>（片段里自带）；返回 null 时字节原样。index.html 的内容按 mtime + 大小缓存在内存里，注入不再读盘。
//   注入后的 ETag 带上片段的哈希；Cache-Control 仍是 no-cache（每次验证）。robots() 返回值不为 null 时加 X-Robots-Tag。
//   只注入根目录的 index.html（主应用）；子目录里的 index.html（如 NView）原样交出。
// - 嵌入（0.6.3）：主应用的页面 frame-ancestors 'self' + X-Frame-Options: SAMEORIGIN——只允许同源页面用 iframe 装（NView 装 /），
//   不允许跨源嵌入。NView 外壳自己不需要被嵌入：frame-ancestors 'none' + DENY。
// - NView 跨源装载（0.6.4）：/nview/ 的响应（页面、资源、308、404）另加 frame-src（NWEB_NVIEW_FRAME_SRC，默认 'self' https:），
//   能用 iframe 装其它内网站点；Permissions-Policy 允许把麦克风、定位、全屏、画中画、剪贴板写入委托给装载的 iframe
//   （iframe 还要自己带 allow="…"）。主应用不加 frame-src（仍退回 default-src 'self'），Permissions-Policy 不变。
//   已知限制：主应用只许同源嵌入，所以别的站点上的 NView 装不了本站——有意不放开。
// - NView（0.6.3，Example WebApp Preview 外壳，独立静态页）：放在 NWEB_WEB_DIR/nview/。
//   /nview → 308 /nview/（保留查询串）；/nview/ → nview/index.html；/nview/<文件> → 同目录资源；子目录不带斜杠也 308 补上。
//   /nview/ 下找不到的一律 404（不回退到主应用的 index.html，也不注入分享页元信息）；nview/ 目录不存在时 /nview、/nview/ 都是 404。

import { createReadStream } from 'node:fs';
import { stat, realpath, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { join, sep, extname, basename } from 'node:path';
import { brandManifest, renderBrandPage } from './runtime-web.mjs';
import { NVIEW_FRAME_SRC_DEFAULT } from './config.mjs';

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
});

// 缺这些扩展名的文件时回 404，不回退到 index.html。
const ASSET_EXT = new Set(Object.keys(MIME).filter((e) => !['.html', '.htm'].includes(e)));

// 保守的 CSP：前端目前是单文件（内联 <script>/<style>），所以 script-src / style-src 带 'unsafe-inline'。
// 收紧方向见 04 说明文档：前端脚本拆成外部文件后去掉 script-src 的 'unsafe-inline'（或改用 nonce / hash）。
// imgOrigins：地图瓦片的来源（06-定位.md §4.5：osm 模式浏览器直连 https://tile.openstreetmap.org；geoapify 模式经 /api/geo/tiles，同源）。
// frameAncestors：主应用 'self'（只许同源嵌入，NView 用 iframe 装 /）；NView 外壳 'none'。
// frameSrc（0.6.4）：来源数组 = 加一条 frame-src（只有 NView 外壳给）；null = 不写（主应用：iframe 退回 default-src 'self'）。
export const pageCsp = ({ imgOrigins = [], frameAncestors = "'self'", frameSrc = null } = {}) => [
  "default-src 'self'",
  // 'wasm-unsafe-eval'（SB1）：带样式字幕的渲染器是 WebAssembly（libass），没有它浏览器拒绝编译 wasm。它只放开 wasm，不放开 eval()。
  "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  `img-src 'self' data: blob: nweb-offline:${imgOrigins.map((o) => ` ${o}`).join('')}`,
  "media-src 'self' blob: nweb-offline:",
  "font-src 'self' data:",
  "connect-src 'self' nweb-offline:",
  "worker-src 'self'",
  "manifest-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  ...(frameSrc ? [`frame-src ${frameSrc.join(' ')}`] : []),
  `frame-ancestors ${frameAncestors}`,
].join('; ');
export const PAGE_CSP = pageCsp();

// 页面的安全头。Referrer-Policy 保持 same-origin：OSM 瓦片要的 Referer 由前端在瓦片 <img> 上单独设
// referrerpolicy="strict-origin-when-cross-origin"（元素上的属性优先于页面策略，/api/geo/config 的 tiles.referrerPolicy 给出这个值）。
// geolocation：位置功能可用（NWEB_GEO_PROVIDER 不是 off）时允许本站调用 navigator.geolocation（geolocation=(self)），否则禁止。
// Permissions-Policy（0.6.0 逐项核对，理由见 04 说明文档 §22.18）：
//   camera=()               没有拍照功能，禁用
//   microphone=(self)       聊天语音条要录音（以前是 ()，真实模式下录不了——前端报的阻塞问题）
//   geolocation=(self)|()   动态定位启用时本站可用，否则禁用
//   payment=()              没有支付
//   autoplay / fullscreen / picture-in-picture=(self)  视频播放、全屏、系统画中画要用；浏览器默认本来就是 self，这里写明，防止以后被误禁
//   screen-wake-lock、web-share 没有写：前端现在没用到（默认 self，用到时也不会被挡）
export const permissionsPolicy = ({ geolocation = false } = {}) => [
  'camera=()', 'microphone=(self)', `geolocation=${geolocation ? '(self)' : '()'}`, 'payment=()',
  'autoplay=(self)', 'fullscreen=(self)', 'picture-in-picture=(self)',
].join(', ');

// NView 外壳页的 Permissions-Policy（0.6.4）：在主应用的基础上，把麦克风、定位、全屏、画中画、剪贴板写入委托给它装载的 iframe。
// 委托名单跟 frame-src 走：frame-src 里全是 'self' 和完整来源 → (self "来源" …)；有 https: / http: 或 *. 子域通配 → *
// （Permissions-Policy 的名单不能写整个协议；能装进来的仍只有 frame-src 放行的，iframe 还要自己带 allow="…" 才拿得到）。
// camera、payment 仍禁用；autoplay 仍 (self)。
export const NVIEW_DELEGATED = Object.freeze(['microphone', 'geolocation', 'fullscreen', 'picture-in-picture', 'clipboard-write']);
export function nviewPermissionsPolicy({ frameSrc = NVIEW_FRAME_SRC_DEFAULT } = {}) {
  const exact = frameSrc.every((x) => x === "'self'" || (/^https?:\/\//.test(x) && !x.includes('*')));
  const allow = exact ? `(${['self', ...frameSrc.filter((x) => x !== "'self'").map((x) => `"${x}"`)].join(' ')})` : '*';
  const d = Object.fromEntries(NVIEW_DELEGATED.map((f) => [f, allow]));
  return [
    'camera=()', `microphone=${d.microphone}`, `geolocation=${d.geolocation}`, 'payment=()',
    'autoplay=(self)', `fullscreen=${d.fullscreen}`, `picture-in-picture=${d['picture-in-picture']}`, `clipboard-write=${d['clipboard-write']}`,
  ].join(', ');
}

// embeddable：true = 主应用（同源可嵌入：frame-ancestors 'self'、X-Frame-Options: SAMEORIGIN）；false = 不许任何嵌入（NView 外壳）。
export function securityHeaders({ imgOrigins = [], geolocation = false, embeddable = true } = {}) {
  return Object.freeze({
    'x-content-type-options': 'nosniff',
    'content-security-policy': pageCsp({ imgOrigins, frameAncestors: embeddable ? "'self'" : "'none'" }),
    'x-frame-options': embeddable ? 'SAMEORIGIN' : 'DENY',
    'referrer-policy': 'same-origin',
    'cross-origin-opener-policy': 'same-origin',
    'permissions-policy': permissionsPolicy({ geolocation }),
  });
}

// NView 外壳（/nview/…）的安全头：不许被嵌入（frame-ancestors 'none' + DENY），能装 frameSrc 里的来源，委托上面那五项权限。其余同主应用。
export function nviewSecurityHeaders({ imgOrigins = [], geolocation = false, frameSrc = NVIEW_FRAME_SRC_DEFAULT } = {}) {
  return Object.freeze({
    ...securityHeaders({ imgOrigins, geolocation, embeddable: false }),
    'content-security-policy': pageCsp({ imgOrigins, frameAncestors: "'none'", frameSrc }),
    'permissions-policy': nviewPermissionsPolicy({ frameSrc }),
  });
}

const LONG = 'public, max-age=31536000, immutable';
const REVALIDATE = 'no-cache';
// 文件名里的内容哈希：. 或 - 后面 8 位以上的十六进制，或构建工具常见的 8 位以上 base64url（必须同时有字母和数字）。
const HASHED = /[.-](?:[0-9a-f]{8,}|(?=[A-Za-z0-9_]*\d)(?=[A-Za-z0-9_]*[A-Za-z])[A-Za-z0-9_]{8,})\.[a-z0-9]+$/;

// 请求路径 → 相对路径的段列表；不安全时返回 null。导出给单测。
export function safeSegments(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\')) return null;
  const segs = decoded.split('/').filter((s) => s !== '');
  for (const s of segs) {
    if (s === '..' || s === '.' || s.startsWith('.')) return null;
  }
  return segs;
}

export function cacheControlFor(name, { versioned = false } = {}) {
  const lower = name.toLowerCase();
  if (lower === 'sw.js' || lower === 'service-worker.js') return 'no-store';
  if (lower === 'index.html' || lower.endsWith('.html') || lower.endsWith('.webmanifest') || lower === 'manifest.json') return REVALIDATE;
  if (versioned || HASHED.test(name)) return LONG;
  return REVALIDATE;
}

const etagOf = (st) => `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;

export const NO_WEB_DIR_TEXT = 'NWeb 后端已运行，但没有找到前端文件目录（NWEB_WEB_DIR）。请把前端文件放进该目录后刷新。\n';

// 把片段插进 HTML 的 <head> 开头（没有 <head> 就放在 <!doctype …> 之后、或最前面），去掉原有的第一个 <title>…</title>。
export function injectHead(html, snippet) {
  let out = html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, '');
  const head = /<head\b[^>]*>/i.exec(out);
  if (head) return out.slice(0, head.index + head[0].length) + '\n' + snippet + '\n' + out.slice(head.index + head[0].length);
  const doctype = /^\s*<!doctype[^>]*>/i.exec(out);
  if (doctype) return out.slice(0, doctype[0].length) + '\n' + snippet + '\n' + out.slice(doctype[0].length);
  return snippet + '\n' + out;
}

export const NVIEW_DIR = 'nview';

export function createStaticHandler({ webDir, imgOrigins = [], geolocation = false, htmlMeta = null, robots = null, nviewFrameSrc = NVIEW_FRAME_SRC_DEFAULT, brand = null, brandFiles = null }) {
  const SECURITY_HEADERS = securityHeaders({ imgOrigins, geolocation });
  const NVIEW_HEADERS = nviewSecurityHeaders({ imgOrigins, geolocation, frameSrc: nviewFrameSrc });
  const text = (status, body, extra = {}, sec = SECURITY_HEADERS) => new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...sec, ...extra },
  });
  // 308 到补上斜杠的地址（保留查询串）。
  const slash = (c) => {
    const u = new URL(c.req.url);
    return new Response(null, { status: 308, headers: { location: `${u.pathname}/${u.search}`, 'cache-control': 'no-store', ...NVIEW_HEADERS } });
  };
  let rootReal = null; // 目录的真实路径；第一次请求时解析，目录后来才放进来也能用

  async function root() {
    if (rootReal) return rootReal;
    try {
      const r = await realpath(webDir);
      if ((await stat(r)).isDirectory()) rootReal = r;
    } catch {}
    return rootReal;
  }

  // 相对段 → { path, st, dir } | null（不存在、跑出目录、不是普通文件）。dir：请求的是目录（交出的是其中的 index.html）。
  async function resolveFile(base, segs) {
    let p = join(base, ...segs);
    let dir = false;
    try {
      let st = await stat(p);
      if (st.isDirectory()) { dir = true; p = join(p, 'index.html'); st = await stat(p); }
      if (!st.isFile()) return null;
      const real = await realpath(p);
      if (real !== base && !real.startsWith(base + sep)) return null; // 符号链接指到目录外
      return { path: real, st, dir };
    } catch {
      return null;
    }
  }

  // 目录真实存在（跟随符号链接后仍在 base 里）？
  async function isDir(base, segs) {
    try {
      const real = await realpath(join(base, ...segs));
      return (real === base || real.startsWith(base + sep)) && (await stat(real)).isDirectory();
    } catch {
      return false;
    }
  }

  const brandCacheKey = brand ? JSON.stringify(brand) : '';
  let indexCache = null;
  async function cachedIndex(file) {
    const key = `${file.path}:${file.st.size}:${file.st.mtimeMs}`;
    if (indexCache?.key === key) return indexCache;
    const source = await readFile(file.path, 'utf8');
    // A custom static document at NWEB_WEB_DIR remains byte-for-byte intact.
    const text = brand && source.includes('data-nweb-brand-theme') ? renderBrandPage(source, brand) : source;
    indexCache = { key, text, body: Buffer.from(text) };
    return indexCache;
  }

  // inject：只有主应用的根 index.html 才注入分享页元信息；sec：这次用的安全头。
  async function send(c, file, name, { inject = false, sec = SECURITY_HEADERS } = {}) {
    const ext = extname(name).toLowerCase();
    const versioned = c.req.query('v') !== undefined;
    const robotsValue = robots ? robots() : null;
    const headers = {
      'content-type': MIME[ext] ?? 'application/octet-stream',
      'cache-control': cacheControlFor(name, { versioned }),
      etag: etagOf(file.st),
      'last-modified': file.st.mtime.toUTCString(),
      ...sec,
      ...(robotsValue && (ext === '.html' || ext === '.htm') ? { 'x-robots-tag': robotsValue } : {}),
    };
    const snippet = inject && htmlMeta ? htmlMeta(c.req.path) : null;
    if (snippet || (brand && inject)) {
      const index = await cachedIndex(file);
      const body = snippet ? Buffer.from(injectHead(index.text, snippet)) : index.body;
      headers.etag = `W/"${file.st.size.toString(16)}-${Math.floor(file.st.mtimeMs).toString(16)}-${createHash('sha256').update((snippet || '') + brandCacheKey).digest('hex').slice(0, 16)}"`;
      const inm0 = c.req.header('if-none-match');
      if (inm0 && inm0.split(',').map((x) => x.trim()).includes(headers.etag)) return new Response(null, { status: 304, headers });
      headers['content-length'] = String(body.length);
      return new Response(c.req.method === 'HEAD' ? null : body, { status: 200, headers });
    }
    const lower = name.toLowerCase();
    if (lower === 'sw.js' || lower === 'service-worker.js') {
      headers['service-worker-allowed'] = '/';
      if (brand && sec === SECURITY_HEADERS) {
        const source = await readFile(file.path, 'utf8');
        const body = Buffer.from(source.replace('d.title : "NWEB";', () => 'd.title : ' + JSON.stringify(brand.name) + ';'));
        headers.etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
        headers['content-length'] = String(body.length);
        return new Response(c.req.method === 'HEAD' ? null : body, { headers });
      }
    }
    const inm = c.req.header('if-none-match');
    if (inm && inm.split(',').map((s) => s.trim()).includes(headers.etag)) {
      return new Response(null, { status: 304, headers });
    }
    headers['content-length'] = String(file.st.size);
    if (c.req.method === 'HEAD') return new Response(null, { status: 200, headers });
    return new Response(Readable.toWeb(createReadStream(file.path)), { status: 200, headers });
  }

  // NView 外壳（/nview、/nview/…）：独立静态页，不回退、不注入、不许被嵌入。
  async function serveNview(c, base, segs) {
    const notFound = () => text(404, 'Not Found\n', {}, NVIEW_HEADERS);
    if (!(await isDir(base, [NVIEW_DIR]))) return notFound();
    const file = await resolveFile(base, segs);
    if (!file) return notFound();
    if (file.dir && !c.req.path.endsWith('/')) return slash(c); // 目录不带斜杠：补上，页面里的相对地址才对
    return send(c, file, basename(file.path), { sec: NVIEW_HEADERS });
  }

  return async function serveWeb(c) {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return text(404, 'Not Found\n');
    const base = await root();
    const segs = safeSegments(c.req.path);
    if (!base) return c.req.path === '/' ? text(200, NO_WEB_DIR_TEXT) : text(404, 'Not Found\n');
    if (segs === null) return text(404, 'Not Found\n', {}, c.req.path.startsWith(`/${NVIEW_DIR}/`) ? NVIEW_HEADERS : SECURITY_HEADERS);
    const iconName = segs.length === 1 ? segs[0] : segs.length === 2 && segs[0] === NVIEW_DIR ? segs[1] : null;
    const icon = brandFiles?.get(iconName);
    if (icon || (brand && segs.length === 1 && segs[0] === 'manifest.webmanifest')) {
      const content = icon || Buffer.from(brandManifest(brand));
      const headers = segs[0] === NVIEW_DIR ? NVIEW_HEADERS : SECURITY_HEADERS;
      return new Response(c.req.method === 'HEAD' ? null : content, { headers: {
        ...headers, 'content-type': MIME[extname(iconName)], 'content-length': String(content.length), 'cache-control': 'no-store',
      } });
    }
    if (segs[0] === NVIEW_DIR) return serveNview(c, base, segs);
    const file = await resolveFile(base, segs);
    if (file) return send(c, file, basename(file.path), { inject: segs.length === 0 || (segs.length === 1 && segs[0] === 'index.html') });
    const last = segs.at(-1) ?? '';
    if (ASSET_EXT.has(extname(last).toLowerCase())) return text(404, 'Not Found\n');
    // 回退：前端自己的路由（哈希路由时用不到，只是保险）。分享页（/…/~p/<id> 这类）走这里，注入元信息。
    const index = await resolveFile(base, ['index.html']);
    if (index) return send(c, index, 'index.html', { inject: true });
    return c.req.path === '/' ? text(200, NO_WEB_DIR_TEXT) : text(404, 'Not Found\n');
  };
}
