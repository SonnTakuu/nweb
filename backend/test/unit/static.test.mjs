// 由后端直接提供前端页面（NWEB_WEB_DIR）：首页、静态文件、缓存头、安全头、路径模式的回退、路径穿越；
// 以及 NWEB_TRUST_PROXY 配错时的一次性警告。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { makeNweb, browser } from './helpers.mjs';
import { Hono } from 'hono';
import { safeSegments, cacheControlFor, pageCsp, createStaticHandler, permissionsPolicy, nviewPermissionsPolicy } from '../../src/static.mjs';
import { loadConfig, parseNviewFrameSrc, NVIEW_FRAME_SRC_DEFAULT, ConfigError } from '../../src/config.mjs';
// 默认配置（NWEB_GEO_PROVIDER 不设 = osm）：img-src 多一个 OSM 瓦片来源（06-定位.md §4.5）。
const PAGE_CSP = pageCsp({ imgOrigins: ['https://tile.openstreetmap.org'] });
// NView 外壳（0.6.4）：多一条 frame-src（默认 'self' https:），能用 iframe 装别的内网站点
const NVIEW_CSP = pageCsp({ imgOrigins: ['https://tile.openstreetmap.org'], frameAncestors: "'none'", frameSrc: ["'self'", 'https:'] });
const NVIEW_INDEX = '<!doctype html><title>NView</title><iframe src="/"></iframe><script src="shell.js"></script>';

const INDEX = '<!doctype html><title>NWeb</title><script>window.x=1</script>';
let dir, web, nweb;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'nweb-web-'));
  web = join(dir, 'web');
  mkdirSync(join(web, 'assets'), { recursive: true });
  mkdirSync(join(web, 'sub'));
  writeFileSync(join(web, 'index.html'), INDEX);
  writeFileSync(join(web, 'assets', 'app.3f9a1c2e.js'), 'console.log(1)');
  writeFileSync(join(web, 'assets', 'app-B7xQ2k9Z.css'), 'body{}');
  writeFileSync(join(web, 'style.css'), 'a{}');
  writeFileSync(join(web, 'sw.js'), 'self.addEventListener("fetch",()=>{})');
  writeFileSync(join(web, 'manifest.webmanifest'), '{"name":"NWeb"}');
  writeFileSync(join(web, 'sub', 'index.html'), '<p>sub</p>');
  mkdirSync(join(web, 'nview', 'devices'), { recursive: true });
  writeFileSync(join(web, 'nview', 'index.html'), NVIEW_INDEX);
  writeFileSync(join(web, 'nview', 'shell.js'), 'console.log("nview")');
  writeFileSync(join(web, 'nview', 'devices', 'index.html'), '<p>devices</p>');
  writeFileSync(join(web, '.env'), 'NWEB_SECRET_KEY=top-secret-in-web-dir');
  writeFileSync(join(dir, 'outside.txt'), 'OUTSIDE-SECRET');
  symlinkSync(join(dir, 'outside.txt'), join(web, 'link.txt'));
  nweb = makeNweb({ webDir: web });
});
after(() => { nweb.cleanup(); rmSync(dir, { recursive: true, force: true }); });

const get = (path, headers = {}, method = 'GET') => nweb.app.request(path, { method, headers });

describe('静态页面', () => {
  test('GET / 返回 index.html：不缓存（每次验证）、nosniff、保守 CSP 允许内联脚本、其他安全头', async () => {
    const r = await get('/');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), INDEX);
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('content-security-policy'), PAGE_CSP);
    assert.match(PAGE_CSP, /script-src 'self' 'unsafe-inline'/);
    // 0.6.3：主应用只许同源嵌入（NView 用 iframe 装 /），不许跨源嵌入
    assert.match(PAGE_CSP, /frame-ancestors 'self'(;|$)/);
    assert.doesNotMatch(PAGE_CSP, /frame-ancestors[^;]*(\*|https?:)/);
    assert.match(PAGE_CSP, /object-src 'none'/);
    assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.equal(r.headers.get('referrer-policy'), 'same-origin');
    assert.ok(r.headers.get('etag'));
  });

  test('主应用的各种页面（首页、回退、子目录、静态资源、404）都是 frame-ancestors \'self\' + SAMEORIGIN', async () => {
    for (const p of ['/', '/index.html', '/photos/deep/path', '/sub/', '/style.css', '/missing.js']) {
      const r = await get(p);
      assert.equal(r.headers.get('content-security-policy'), PAGE_CSP, p);
      assert.equal(r.headers.get('x-frame-options'), 'SAMEORIGIN', p);
    }
  });

  test('NView（0.6.3）：/nview → 308 /nview/；/nview/ 交出 nview/index.html 与同目录资源；找不到 404 不回退主应用；外壳本身不许被嵌入', async () => {
    let r = await get('/nview');
    assert.equal(r.status, 308);
    assert.equal(r.headers.get('location'), '/nview/');
    r = await get('/nview?d=iphone&x=1');
    assert.deepEqual([r.status, r.headers.get('location')], [308, '/nview/?d=iphone&x=1']);
    r = await get('/nview/');
    assert.equal(r.status, 200);
    assert.equal(await r.text(), NVIEW_INDEX);
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    assert.equal(r.headers.get('content-security-policy'), NVIEW_CSP);
    assert.equal(r.headers.get('x-frame-options'), 'DENY');
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal((await get('/nview/index.html')).status, 200);
    r = await get('/nview/shell.js');
    assert.deepEqual([r.status, await r.text(), r.headers.get('content-type')], [200, 'console.log("nview")', 'text/javascript; charset=utf-8']);
    assert.equal((await get('/nview/', {}, 'HEAD')).status, 200);
    // 子目录：不带斜杠补上，带斜杠交出它的 index.html
    assert.deepEqual([(r = await get('/nview/devices')).status, r.headers.get('location')], [308, '/nview/devices/']);
    assert.equal(await (await get('/nview/devices/')).text(), '<p>devices</p>');
    // 找不到：一律 404 纯文本（不回退到主应用 index.html），也不许嵌入
    for (const p of ['/nview/nope', '/nview/a/b/c', '/nview/missing.js', '/nview/.env', '/nview/devices/missing.css']) {
      r = await get(p);
      assert.equal(r.status, 404, p);
      const body = await r.text();
      assert.ok(!body.includes('window.x=1'), p);
      assert.equal(r.headers.get('x-frame-options'), 'DENY', p);
    }
    // 主应用不受影响；/nviewer 这类不是 nview 目录
    assert.equal(await (await get('/nviewer/x')).text(), INDEX);
  });

  test('NView 跨源装载（0.6.4）：/nview/ 的 frame-src 默认 \'self\' https:、委托五项权限给 iframe；主应用不加 frame-src、权限策略不变；外壳仍不许被嵌入', async () => {
    const main = await get('/');
    assert.doesNotMatch(main.headers.get('content-security-policy'), /frame-src/);
    assert.equal(main.headers.get('permissions-policy'), permissionsPolicy({ geolocation: true }));
    assert.equal(main.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.match(main.headers.get('content-security-policy'), /frame-ancestors 'self'(;|$)/);
    const NVIEW_PP = 'camera=(), microphone=*, geolocation=*, payment=(), autoplay=(self), fullscreen=*, picture-in-picture=*, clipboard-write=*';
    // 页面、资源、308、404 都是同一套 NView 头
    for (const p of ['/nview/', '/nview/shell.js', '/nview', '/nview/nope', '/nview/devices']) {
      const r = await get(p);
      const csp = r.headers.get('content-security-policy');
      assert.equal(csp, NVIEW_CSP, p);
      assert.match(csp, /(^|; )frame-src 'self' https:(;|$)/, p);
      assert.match(csp, /frame-ancestors 'none'(;|$)/, p);
      assert.equal(r.headers.get('x-frame-options'), 'DENY', p);
      assert.equal(r.headers.get('permissions-policy'), NVIEW_PP, p);
    }
    // 其余安全头两边一样
    const nv = await get('/nview/');
    for (const h of ['x-content-type-options', 'referrer-policy', 'cross-origin-opener-policy']) assert.equal(nv.headers.get(h), main.headers.get(h), h);
  });

  test('NView：NWEB_NVIEW_FRAME_SRC 收窄 frame-src；全是完整来源时权限只委托给 self 和这些来源，有通配 / 整个协议时是 *', async () => {
    const n2 = makeNweb({ webDir: web, nviewFrameSrc: parseNviewFrameSrc("'self' https://canary.example.test, http://10.0.0.2:5173") });
    try {
      const r = await n2.app.request('/nview/');
      assert.match(r.headers.get('content-security-policy'), /(^|; )frame-src 'self' https:\/\/canary\.example\.test http:\/\/10\.0\.0\.2:5173(;|$)/);
      assert.doesNotMatch(r.headers.get('content-security-policy'), /frame-src[^;]*https:(\s|;|$)/);
      const pp = r.headers.get('permissions-policy');
      for (const f of ['microphone', 'geolocation', 'fullscreen', 'picture-in-picture', 'clipboard-write']) {
        assert.ok(pp.includes(`${f}=(self "https://canary.example.test" "http://10.0.0.2:5173")`), f);
      }
      assert.match(pp, /camera=\(\)/);
      assert.match(pp, /payment=\(\)/);
      // 主应用不受影响
      assert.doesNotMatch((await n2.app.request('/')).headers.get('content-security-policy'), /frame-src/);
    } finally { n2.cleanup(); }
    assert.match(nviewPermissionsPolicy({ frameSrc: ["'self'", 'https://*.dev.example.test'] }), /microphone=\*/);
    assert.match(nviewPermissionsPolicy({ frameSrc: ['https://a.example.test'] }), /microphone=\(self "https:\/\/a\.example\.test"\)/);
  });

  test('NWEB_NVIEW_FRAME_SRC 的写法：不写 = \'self\' https:；收 \'self\'、https:、http:、完整来源（可 *. 子域、端口）；拒绝 *、\'none\'、带路径、别的协议', () => {
    assert.deepEqual(parseNviewFrameSrc(undefined), NVIEW_FRAME_SRC_DEFAULT);
    assert.deepEqual(parseNviewFrameSrc('  '), ["'self'", 'https:']);
    assert.deepEqual(parseNviewFrameSrc("'self',https://A.example.test/ https://*.dev.example.test:8443 https://a.example.test"), ["'self'", 'https://a.example.test', 'https://*.dev.example.test:8443']);
    assert.deepEqual(parseNviewFrameSrc('http:'), ['http:']);
    for (const bad of ['*', "'none'", 'https://a.example.test/path', 'https://a.example.test?x=1', 'ftp://a.example.test', 'a.example.test', 'https://a.example.test:0', "'unsafe-inline'"]) {
      assert.throws(() => parseNviewFrameSrc(bad), ConfigError, bad);
    }
    const env = { NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb.test', NWEB_DB_PATH: '/data/nweb.db', NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: randomBytes(32).toString('base64') };
    assert.deepEqual(loadConfig(env).nviewFrameSrc, ["'self'", 'https:']);
    assert.deepEqual(loadConfig({ ...env, NWEB_NVIEW_FRAME_SRC: "'self' https://x.example.test" }).nviewFrameSrc, ["'self'", 'https://x.example.test']);
    assert.throws(() => loadConfig({ ...env, NWEB_NVIEW_FRAME_SRC: '*' }), (e) => e instanceof ConfigError && e.message.includes('NWEB_NVIEW_FRAME_SRC'));
  });

  test('NView 不套用分享页元信息注入；主应用的根 index.html 照常注入', async () => {
    const app = new Hono();
    app.all('*', createStaticHandler({ webDir: web, htmlMeta: () => '<meta property="og:title" content="分享">' }));
    const nv = await (await app.request('/nview/')).text();
    assert.equal(nv, NVIEW_INDEX);
    const sub = await (await app.request('/sub/')).text();
    assert.equal(sub, '<p>sub</p>', '子目录的 index.html 也不注入');
    const main = await (await app.request('/p/abc')).text();
    assert.match(main, /og:title/);
    assert.doesNotMatch(main, /<title>NWeb<\/title>/);
    assert.match(await (await app.request('/')).text(), /og:title/);
  });

  test('NView：nview/ 目录不存在时 /nview、/nview/、/nview/x 都是 404（不回退到主应用）', async () => {
    const d2 = mkdtempSync(join(tmpdir(), 'nweb-web2-'));
    try {
      writeFileSync(join(d2, 'index.html'), INDEX);
      writeFileSync(join(d2, 'nview'), 'not a dir');
      const app = new Hono();
      app.all('*', createStaticHandler({ webDir: d2 }));
      for (const p of ['/nview', '/nview/', '/nview/index.html', '/nview/x']) {
        const r = await app.request(p);
        assert.equal(r.status, 404, p);
        assert.ok(!(await r.text()).includes('window.x=1'), p);
      }
      assert.equal((await app.request('/')).status, 200);
    } finally { rmSync(d2, { recursive: true, force: true }); }
  });

  test('缓存：带哈希的文件名或 ?v= 长缓存 immutable；普通文件 no-cache；ETag 命中 304；HEAD 不带正文', async () => {
    for (const p of ['/assets/app.3f9a1c2e.js', '/assets/app-B7xQ2k9Z.css', '/style.css?v=12']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers.get('cache-control'), 'public, max-age=31536000, immutable', p);
      assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    }
    assert.equal((await get('/assets/app.3f9a1c2e.js')).headers.get('content-type'), 'text/javascript; charset=utf-8');
    const plain = await get('/style.css');
    assert.equal(plain.headers.get('cache-control'), 'no-cache');
    assert.equal(plain.headers.get('content-type'), 'text/css; charset=utf-8');
    const again = await get('/style.css', { 'if-none-match': plain.headers.get('etag') });
    assert.equal(again.status, 304);
    assert.equal((await again.arrayBuffer()).byteLength, 0);
    const head = await get('/style.css', {}, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('content-length'), '3');
    assert.equal(cacheControlFor('app.js'), 'no-cache');
    assert.equal(cacheControlFor('index.html', { versioned: true }), 'no-cache');
  });

  test('PWA：sw.js 不缓存并带 Service-Worker-Allowed；manifest.webmanifest 类型正确、每次验证', async () => {
    const sw = await get('/sw.js');
    assert.equal(sw.status, 200);
    assert.equal(sw.headers.get('cache-control'), 'no-store');
    assert.equal(sw.headers.get('service-worker-allowed'), '/');
    assert.equal(sw.headers.get('content-type'), 'text/javascript; charset=utf-8');
    const m = await get('/manifest.webmanifest');
    assert.equal(m.headers.get('content-type'), 'application/manifest+json; charset=utf-8');
    assert.equal(m.headers.get('cache-control'), 'no-cache');
  });

  test('路径模式回退：/<slug>/ 下的深层路径、带点号的片段、末尾斜杠都回到 index.html；目录回它自己的 index.html', async () => {
    for (const p of ['/cinema/', '/cinema', '/cinema/lib/123', '/cinema/lib/123/', '/cinema/lib/My.Movie.2020', '/posts/latest/~p/abc',
      '/cinema/item/a.b.c/', '/photos/folders/2024/%E6%97%85%E8%A1%8C', '/settings/', '/x?y=1#z']) {
      const r = await get(p);
      assert.equal(r.status, 200, p);
      assert.equal(await r.text(), INDEX, p);
      assert.equal(r.headers.get('cache-control'), 'no-cache', p);
    }
    assert.equal(await (await get('/sub/')).text(), '<p>sub</p>');
  });

  test('缺失的静态资源（.js/.css/.png…）回 404 纯文本，不回 index.html；/api/* 的 404 仍是 JSON；非 GET/HEAD 404', async () => {
    for (const p of ['/assets/app.deadbeef.js', '/cinema/missing.css', '/favicon.ico']) {
      const r = await get(p);
      assert.equal(r.status, 404, p);
      assert.match(r.headers.get('content-type'), /^text\/plain/);
    }
    for (const p of ['/api/nope', '/api/cinema/lib/x', '/api']) {
      const r = await browser(nweb).req('GET', p);
      assert.equal(r.status, 404, p);
      assert.equal(r.body.error.code, 'not_found', p);
    }
    assert.equal((await get('/', {}, 'POST')).status, 404);
  });

  test('路径穿越：编码的 ..、反斜杠、NUL、点开头的段、指到目录外的符号链接一律 404，不泄露内容', async () => {
    for (const p of ['/%2e%2e/outside.txt', '/..%2Foutside.txt', '/sub/%2e%2e/%2e%2e/outside.txt', '/..%5coutside.txt', '/a%00b',
      '/.env', '/sub/.env', '/%2eenv', '/link.txt', '/%E0%A4%A']) {
      const r = await get(p);
      const body = await r.text();
      assert.equal(r.status, 404, p);
      assert.ok(!body.includes('OUTSIDE-SECRET') && !body.includes('top-secret'), p);
    }
    assert.equal(safeSegments('/a/../b'), null);
    assert.equal(safeSegments('/a%2f..%2fb'), null);
    assert.deepEqual(safeSegments('/a//b/'), ['a', 'b']);
  });

  test('目录不存在：/ 返回一句纯文本说明（不崩溃），其他路径 404；目录后来放进来也能生效', async () => {
    const later = join(dir, 'later');
    const n = makeNweb({ webDir: later });
    try {
      const r = await n.app.request('/');
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /^text\/plain/);
      assert.match(await r.text(), /NWEB_WEB_DIR/);
      assert.equal((await n.app.request('/cinema/x')).status, 404);
      mkdirSync(later);
      writeFileSync(join(later, 'index.html'), INDEX);
      assert.equal(await (await n.app.request('/')).text(), INDEX);
    } finally {
      n.cleanup();
    }
  });
});

describe('NWEB_TRUST_PROXY 配错的警告', () => {
  test('没开但请求带 X-Forwarded-For：警告一次；开了但请求没带：警告一次；健康检查不算；不记地址', async () => {
    const off = makeNweb();
    const on = makeNweb({ trustProxy: true });
    try {
      await off.app.request('/api/health', { headers: { 'x-forwarded-for': '203.0.113.9' } });
      assert.equal(off.logs.filter((l) => l.includes('警告')).length, 0);
      await off.app.request('/api/config', { headers: { 'x-forwarded-for': '203.0.113.9' } });
      await off.app.request('/api/config', { headers: { 'x-forwarded-for': '203.0.113.9' } });
      const w = off.logs.filter((l) => l.includes('警告'));
      assert.equal(w.length, 1);
      assert.match(w[0], /NWEB_TRUST_PROXY=on/);
      assert.ok(!w[0].includes('203.0.113.9'));
      await on.app.request('/api/config', { headers: { 'x-forwarded-for': '203.0.113.9' } });
      assert.equal(on.logs.filter((l) => l.includes('警告')).length, 0);
      await on.app.request('/api/config');
      await on.app.request('/api/config');
      assert.equal(on.logs.filter((l) => l.includes('警告')).length, 1);
    } finally {
      off.cleanup();
      on.cleanup();
    }
  });
});
