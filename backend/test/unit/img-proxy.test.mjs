// 0.4.0：动态正文外部图片代理 GET /api/posts/img?u=（src/img-proxy.mjs）。每条防护一条或几条断言。
// 解析（resolve）和连接（connect）都注入假的：不真的出网，也能看到「连到了哪个地址、带了哪些头」。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import { makeNweb, browser, login, SHARP } from './helpers.mjs';
import { checkPublicIp, checkIp } from '../../src/media/net-guard.mjs';
import { parseImgProxyConfig, sniffImage, parseTarget, IMG_PROXY_DEFAULTS } from '../../src/img-proxy.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';

const PNG = await SHARP({ create: { width: 4, height: 3, channels: 3, background: '#123456' } }).png().toBuffer();
const JPEG = await SHARP({ create: { width: 4, height: 3, channels: 3, background: '#123456' } }).jpeg().toBuffer();
const WEBP = await SHARP({ create: { width: 4, height: 3, channels: 3, background: '#123456' } }).webp().toBuffer();
const GIF = await SHARP({ create: { width: 4, height: 3, channels: 3, background: '#123456' } }).gif().toBuffer();
const AVIF = await SHARP({ create: { width: 4, height: 3, channels: 3, background: '#123456' } }).avif().toBuffer();
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

// 一个上游响应：chunks 依次给出；stall = 给完 chunks 后一直不结束。
function resp(status, headers, chunks = [], { stall = false } = {}) {
  const r = { status, headers, destroyed: false };
  r.destroy = () => { r.destroyed = true; };
  r.body = (async function* () {
    for (const c of chunks) yield new Uint8Array(c);
    if (stall) await new Promise(() => {});
  })();
  return r;
}
const img = (bytes, type, extra = {}) => resp(200, { 'content-type': type, 'content-length': String(bytes.length), ...extra }, [bytes]);

// 假网络：dns 是 主机 → 地址列表（或函数，按第几次解析给不同结果）；sites 是 「主机+路径」→ 响应（或函数）。
function fakeNet({ dns = {}, sites = {} } = {}) {
  const calls = [];
  const resolve = async (host) => {
    calls.push({ type: 'dns', host });
    let a = dns[host];
    if (typeof a === 'function') a = a(calls.filter((c) => c.type === 'dns' && c.host === host).length);
    if (!a) throw new Error('ENOTFOUND');
    return a.map((address) => ({ address, family: isIP(address) }));
  };
  const connect = async (req) => {
    calls.push({ type: 'connect', ...req });
    const h = sites[`${req.host}${req.path}`];
    if (!h) return resp(404, {}, []);
    return typeof h === 'function' ? h(req) : h;
  };
  return { calls, resolve, connect, connects: () => calls.filter((c) => c.type === 'connect') };
}

const proxied = (u) => `/api/posts/img?u=${encodeURIComponent(u)}`;
let nweb;
afterEach(() => nweb?.cleanup());

async function setup({ net = fakeNet(), opts = {}, imgProxy } = {}) {
  nweb = makeNweb({ imgProxyOpts: { resolve: net.resolve, connect: net.connect, ...opts }, ...(imgProxy ? { imgProxy } : {}) });
  await nweb.addUser({ username: 'amy', password: 'amy-pass-1234' });
  await nweb.addUser({ username: 'ben', password: 'ben-pass-1234' });
  return { net, amy: await login(nweb, 'amy', 'amy-pass-1234'), ben: await login(nweb, 'ben', 'ben-pass-1234'), anon: browser(nweb) };
}
const proxyLogs = () => nweb.logs.map((l) => { try { return JSON.parse(l); } catch { return {}; } }).filter((l) => l.event === 'img_proxy');

describe('正常转发与响应头', () => {
  test('登录用户：取回原样字节；Content-Type 是嗅探出的类型；sandbox CSP、nosniff、私有缓存；/api/config 的 posts.imgProxy 为 true', async () => {
    const net = fakeNet({ dns: { 'img.example.com': ['93.184.216.34'] }, sites: { 'img.example.com/a/b.png?w=2': img(PNG, 'image/png; charset=binary') } });
    const { amy, anon } = await setup({ net });
    const r = await amy.req('GET', proxied('https://img.example.com/a/b.png?w=2#frag'));
    assert.equal(r.status, 200);
    assert.deepEqual(r.bytes, PNG);
    assert.equal(r.headers.get('content-type'), 'image/png');
    assert.equal(r.headers.get('content-length'), String(PNG.length));
    assert.equal(r.headers.get('content-security-policy'), "sandbox; default-src 'none'");
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('cache-control'), 'private, max-age=86400');
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(r.headers.get('set-cookie'), null);
    // 片段没发出去；查询串照发
    assert.equal(net.connects()[0].path, '/a/b.png?w=2');
    assert.equal((await anon.req('GET', '/api/config')).body.posts.imgProxy, true);
  });

  test('五种位图都收（jpeg / png / gif / webp / avif，image/jpg 这类别名也认）', async () => {
    const files = { 'a.jpg': [JPEG, 'image/jpg'], 'a.png': [PNG, 'image/png'], 'a.gif': [GIF, 'image/gif'], 'a.webp': [WEBP, 'image/webp'], 'a.avif': [AVIF, 'image/avif'] };
    const sites = Object.fromEntries(Object.entries(files).map(([n, [b, t]]) => [`img.example.com/${n}`, () => img(b, t)]));
    const { amy } = await setup({ net: fakeNet({ dns: { 'img.example.com': ['93.184.216.34'] }, sites }) });
    for (const [n, [b, t]] of Object.entries(files)) {
      const r = await amy.req('GET', proxied(`https://img.example.com/${n}`));
      assert.equal(r.status, 200, n);
      assert.deepEqual(r.bytes, b, n);
      assert.equal(r.headers.get('content-type'), t === 'image/jpg' ? 'image/jpeg' : t, n);
    }
  });

  test('不转发浏览器的 Cookie / Authorization / Referer / 其他头：上游只收到 User-Agent（通用标识）、Accept、Accept-Encoding: identity', async () => {
    const net = fakeNet({ dns: { 'img.example.com': ['93.184.216.34'] }, sites: { 'img.example.com/x.png': () => img(PNG, 'image/png') } });
    const { amy } = await setup({ net });
    const r = await amy.req('GET', proxied('https://img.example.com/x.png'), {
      headers: { authorization: 'Bearer secret-token', referer: 'https://nweb.test/posts/1', 'x-forwarded-for': '1.2.3.4', 'accept-language': 'zh' },
    });
    assert.equal(r.status, 200);
    const h = net.connects()[0].headers;
    assert.deepEqual(Object.keys(h).sort(), ['accept', 'accept-encoding', 'user-agent']);
    assert.match(h['user-agent'], /^NWeb\/\d+\.\d+\.\d+ \(image proxy\)$/);
    assert.equal(h['accept-encoding'], 'identity');
    assert.ok(!JSON.stringify(net.connects()).includes('nweb_sid'));
  });
});

describe('地址检查：只允许公网 https', () => {
  test('协议、用户名密码、端口、localhost、云元数据主机名、自己的主机名、单段主机名、各种内网 / 回环 / 链路本地 IP 写法：400 img_blocked，不解析也不连接', async () => {
    const net = fakeNet();
    const { amy } = await setup({ net });
    const bad = [
      'http://img.example.com/x.png', 'ftp://img.example.com/x.png', 'data:image/png;base64,AAAA', 'javascript:alert(1)',
      'https://user:pw@img.example.com/x.png', 'https://img.example.com:8443/x.png', 'https://img.example.com:80/x.png',
      'https://localhost/x.png', 'https://a.localhost/x.png', 'https://metadata.google.internal/x', 'https://nweb.test/api/posts/img?u=x', 'https://intranet/x.png',
      'https://127.0.0.1/x.png', 'https://127.1/x.png', 'https://2130706433/x.png', 'https://0x7f.0.0.1/x.png', 'https://0.0.0.0/x.png',
      'https://10.0.0.2/x.png', 'https://172.16.3.4/x.png', 'https://192.168.1.10/x.png', 'https://100.101.102.103/x.png',
      'https://169.254.169.254/latest/meta-data/', 'https://100.100.100.200/x', 'https://[::1]/x.png', 'https://[fe80::1]/x.png',
      'https://[fd00::1]/x.png', 'https://[fd00:ec2::254]/x', 'https://[::ffff:10.0.0.1]/x.png', 'https://[::ffff:127.0.0.1]/x.png', 'https://[64:ff9b::a00:1]/x.png',
      `https://img.example.com/${'a'.repeat(2100)}`, 'not a url',
    ];
    for (const u of bad) {
      const r = await amy.req('GET', proxied(u));
      assert.deepEqual([r.status, r.body?.error?.code], [400, 'img_blocked'], u);
    }
    assert.equal(net.calls.length, 0, '一个都不应该解析或连接');
    assert.equal((await amy.req('GET', '/api/posts/img')).body.error.code, 'bad_request');
  });

  test('公网 IP 直接写也行（不解析）；IPv6 公网地址也行', async () => {
    const net = fakeNet({ sites: { '93.184.216.34/x.png': () => img(PNG, 'image/png'), '2606:4700::1111/x.png': () => img(PNG, 'image/png') } });
    const { amy } = await setup({ net });
    assert.equal((await amy.req('GET', proxied('https://93.184.216.34/x.png'))).status, 200);
    assert.equal((await amy.req('GET', proxied('https://[2606:4700::1111]/x.png'))).status, 200);
    assert.equal(net.calls.filter((c) => c.type === 'dns').length, 0);
  });

  test('域名解析到内网 / 回环 / 元数据：拒绝且不连接；解析结果里只要有一个不是公网就拒绝', async () => {
    const net = fakeNet({ dns: {
      'evil.example.com': ['10.0.0.1'], 'loop.example.com': ['127.0.0.1'], 'meta.example.com': ['169.254.169.254'], 'v6.example.com': ['::1'],
      'ula.example.com': ['fd12::3'], 'mixed.example.com': ['93.184.216.34', '192.168.0.2'], 'mapped.example.com': ['::ffff:192.168.0.2'],
    } });
    const { amy } = await setup({ net });
    for (const h of ['evil', 'loop', 'meta', 'v6', 'ula', 'mixed', 'mapped']) {
      const r = await amy.req('GET', proxied(`https://${h}.example.com/x.png`));
      assert.deepEqual([r.status, r.body.error.code], [400, 'img_blocked'], h);
    }
    assert.equal(net.connects().length, 0);
    const nx = await amy.req('GET', proxied('https://nx.example.com/x.png'));
    assert.deepEqual([nx.status, nx.body.error.code], [502, 'img_upstream']);
  });

  test('防 DNS 重绑定：只解析一次，并固定连到这次解析出的地址（第二次解析会给内网地址也没用）', async () => {
    const net = fakeNet({
      dns: { 'rebind.example.com': (n) => (n === 1 ? ['93.184.216.34'] : ['127.0.0.1']) },
      sites: { 'rebind.example.com/x.png': () => img(PNG, 'image/png') },
    });
    const { amy } = await setup({ net });
    const r = await amy.req('GET', proxied('https://rebind.example.com/x.png'));
    assert.equal(r.status, 200);
    assert.equal(net.calls.filter((c) => c.type === 'dns').length, 1);
    const c = net.connects()[0];
    assert.deepEqual([c.host, c.address, c.family], ['rebind.example.com', '93.184.216.34', 4]); // 证书按主机名、连接按已校验的地址
  });
});

describe('重定向', () => {
  test('最多 3 次、每一跳重新检查（相对地址也行）；第 4 次 502；跳到 http / 内网主机名 / 内网 IP / 解析到内网的域名一律拒绝', async () => {
    const hop = (to) => () => resp(302, { location: to });
    const net = fakeNet({
      dns: { 'a.example.com': ['93.184.216.34'], 'b.example.com': ['93.184.216.35'], 'inner.example.com': ['10.1.1.1'] },
      sites: {
        'a.example.com/1': hop('https://b.example.com/2'), 'b.example.com/2': hop('/3'), 'b.example.com/3': hop('https://a.example.com/final.png'),
        'a.example.com/final.png': () => img(PNG, 'image/png'),
        'a.example.com/four': hop('https://a.example.com/1'),
        'a.example.com/to-http': hop('http://a.example.com/final.png'), 'a.example.com/to-local': hop('https://localhost/x.png'),
        'a.example.com/to-ip': hop('https://192.168.0.1/x.png'), 'a.example.com/to-inner': hop('https://inner.example.com/x.png'),
        'a.example.com/to-meta': hop('https://169.254.169.254/latest/'), 'a.example.com/no-loc': () => resp(301, {}),
      },
    });
    const { amy } = await setup({ net });
    const ok = await amy.req('GET', proxied('https://a.example.com/1'));
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.bytes, PNG);
    assert.deepEqual(net.connects().map((c) => `${c.host}${c.path}`), ['a.example.com/1', 'b.example.com/2', 'b.example.com/3', 'a.example.com/final.png']);
    assert.equal(net.calls.filter((c) => c.type === 'dns').length, 4, '每一跳都重新解析、重新检查');
    const four = await amy.req('GET', proxied('https://a.example.com/four'));
    assert.deepEqual([four.status, four.body.error.code], [502, 'img_upstream']);
    for (const p of ['to-http', 'to-local', 'to-ip', 'to-inner', 'to-meta']) {
      const before = net.connects().length;
      const r = await amy.req('GET', proxied(`https://a.example.com/${p}`));
      assert.deepEqual([r.status, r.body.error.code], [400, 'img_blocked'], p);
      assert.equal(net.connects().length, before + 1, `${p}：只连了第一跳`);
    }
    assert.equal(net.connects().filter((c) => c.host === 'inner.example.com' || c.address === '10.1.1.1').length, 0);
    assert.equal((await amy.req('GET', proxied('https://a.example.com/no-loc'))).status, 502);
    assert.equal(proxyLogs().find((l) => l.redirects === 3 && l.code === 'ok').finalHost, 'a.example.com');
  });
});

describe('只转发图片', () => {
  test('SVG（不管声明还是内容）、HTML、类型和文件头对不上、没有类型、压缩编码：拒绝', async () => {
    const H = 'img.example.com';
    const net = fakeNet({ dns: { [H]: ['93.184.216.34'] }, sites: {
      [`${H}/svg`]: () => img(SVG, 'image/svg+xml'),
      [`${H}/svg-as-png`]: () => img(SVG, 'image/png'),
      [`${H}/html`]: () => img(Buffer.from('<html><script>1</script></html>'), 'text/html'),
      [`${H}/html-as-png`]: () => img(Buffer.from('<html><script>1</script></html>'), 'image/png'),
      [`${H}/jpeg-as-png`]: () => img(JPEG, 'image/png'),
      [`${H}/none`]: () => resp(200, {}, [PNG]),
      [`${H}/octet`]: () => img(PNG, 'application/octet-stream'),
      [`${H}/gzip`]: () => img(PNG, 'image/png', { 'content-encoding': 'gzip' }),
      [`${H}/bmp`]: () => img(Buffer.from('BM' + 'x'.repeat(60)), 'image/bmp'),
    } });
    const { amy } = await setup({ net });
    const want = { svg: 415, 'svg-as-png': 415, html: 415, 'html-as-png': 415, 'jpeg-as-png': 415, none: 415, octet: 415, gzip: 502, bmp: 415 };
    for (const [p, status] of Object.entries(want)) {
      const r = await amy.req('GET', proxied(`https://${H}/${p}`));
      assert.equal(r.status, status, p);
      assert.match(r.headers.get('content-type'), /^application\/json/, p);
      assert.ok(!r.bytes.includes(Buffer.from('<script>')), p);
    }
    assert.equal(proxyLogs().find((l) => l.reason === 'type_mismatch')?.code, 'img_not_image');
    assert.equal(proxyLogs().find((l) => l.reason === 'svg')?.code, 'img_not_image');
  });

  test('嗅探与写法检查的纯函数', () => {
    assert.equal(sniffImage(PNG), 'image/png');
    assert.equal(sniffImage(JPEG), 'image/jpeg');
    assert.equal(sniffImage(GIF), 'image/gif');
    assert.equal(sniffImage(WEBP), 'image/webp');
    assert.equal(sniffImage(AVIF), 'image/avif');
    assert.equal(sniffImage(SVG), null);
    assert.equal(sniffImage(Buffer.alloc(0)), null);
    assert.equal(parseTarget('https://Img.Example.COM./x').host, 'img.example.com');
    assert.equal(parseTarget('https://img.example.com:443/x').url.port, '');
  });
});

describe('大小与超时', () => {
  test('Content-Length 超上限：413，不读正文；没有 Content-Length 时流式计数，超了立即断开上游和下游', async () => {
    const H = 'img.example.com';
    const big = resp(200, { 'content-type': 'image/png', 'content-length': String(IMG_PROXY_DEFAULTS.maxBytes + 1) }, [PNG]);
    const chunk = Buffer.alloc(400, 1);
    const stream = resp(200, { 'content-type': 'image/png' }, [PNG.subarray(0, 40), chunk, chunk, chunk, chunk]);
    const net = fakeNet({ dns: { [H]: ['93.184.216.34'] }, sites: { [`${H}/big`]: () => big, [`${H}/stream`]: () => stream } });
    const { amy } = await setup({ net });
    const r = await amy.req('GET', proxied(`https://${H}/big`));
    assert.deepEqual([r.status, r.body.error.code], [413, 'img_too_large']);
    assert.equal(big.destroyed, true);
    nweb.app.imgProxy.limits.maxBytes = 1000; // 调小上限测流式
    const res = await nweb.app.request(proxied(`https://${H}/stream`), { headers: { cookie: amy.cookie } });
    assert.equal(res.status, 200); // 头已经发出去了
    let got = 0;
    await assert.rejects(async () => { for await (const c of res.body) got += c.length; });
    assert.ok(got <= 1000, `下游最多收到上限内的字节，实际 ${got}`);
    assert.equal(stream.destroyed, true);
    assert.equal(proxyLogs().at(-1).code, 'img_too_large');
    assert.equal(nweb.app.imgProxy.active(), 0, '并发名额已释放');
  });

  test('等响应头超时：504 img_timeout；正文卡住：整体超时后断开', async () => {
    const H = 'img.example.com';
    const stall = resp(200, { 'content-type': 'image/png' }, [PNG.subarray(0, 40)], { stall: true });
    const net = fakeNet({ dns: { [H]: ['93.184.216.34'] }, sites: {
      [`${H}/hang`]: (req) => new Promise((_, rej) => req.signal.addEventListener('abort', () => rej(new Error('aborted')))),
      [`${H}/stall`]: () => stall,
    } });
    const { amy } = await setup({ net, opts: { headerTimeoutMs: 50, totalTimeoutMs: 200 } });
    const t0 = Date.now();
    const r = await amy.req('GET', proxied(`https://${H}/hang`));
    assert.deepEqual([r.status, r.body.error.code], [504, 'img_timeout']);
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(net.connects()[0].signal.aborted, true, '超时后取消了上游请求');
    const res = await nweb.app.request(proxied(`https://${H}/stall`), { headers: { cookie: amy.cookie } });
    assert.equal(res.status, 200);
    await assert.rejects(async () => { for await (const c of res.body) void c; });
    assert.equal(stall.destroyed, true);
    assert.equal(proxyLogs().at(-1).reason, 'body_timeout');
  });

  test('上游不是 200（404、500、206）、连不上：502 img_upstream', async () => {
    const H = 'img.example.com';
    const net = fakeNet({ dns: { [H]: ['93.184.216.34'] }, sites: {
      [`${H}/500`]: () => resp(500, { 'content-type': 'image/png' }, [PNG]),
      [`${H}/206`]: () => resp(206, { 'content-type': 'image/png' }, [PNG]),
      [`${H}/err`]: () => { throw new Error('ECONNREFUSED'); },
    } });
    const { amy } = await setup({ net });
    for (const p of ['404', '500', '206', 'err']) {
      const r = await amy.req('GET', proxied(`https://${H}/${p}`));
      assert.deepEqual([r.status, r.body.error.code], [502, 'img_upstream'], p);
    }
  });
});

describe('登录、访客与限速', () => {
  test('0.5.0：访客一律 401（不出网、不占名额、不分是否带 u）；登录用户按人每分钟 M 张，各自独立；超了 429 + Retry-After', async () => {
    const H = 'img.example.com';
    const net = fakeNet({ dns: { [H]: ['93.184.216.34'] }, sites: { [`${H}/x.png`]: () => img(PNG, 'image/png') } });
    const { amy, ben, anon } = await setup({ net, opts: { perUserPerMin: 5 } });
    for (const path of [proxied(`https://${H}/x.png`), '/api/posts/img', proxied('http://10.0.0.1/x.png')]) {
      const r = await anon.req('GET', path);
      assert.deepEqual([r.status, r.body.error.code], [401, 'unauthenticated'], path);
    }
    // 停用的账号：会话立即失效，同样 401
    const gone = await nweb.addUser({ username: 'gone', password: 'gone-pass-1234' });
    const g = await login(nweb, 'gone', 'gone-pass-1234');
    nweb.setUser(gone.id, { rowStatus: 'ARCHIVED' });
    assert.equal((await g.req('GET', proxied(`https://${H}/x.png`))).status, 401);
    assert.equal(net.calls.length, 0, '访客的请求不出网');
    for (let i = 0; i < 5; i++) assert.equal((await amy.req('GET', proxied(`https://${H}/x.png`))).status, 200, `amy 第 ${i + 1} 张`);
    const lim = await amy.req('GET', proxied(`https://${H}/x.png`));
    assert.deepEqual([lim.status, lim.body.error.code], [429, 'rate_limited']);
    assert.ok(Number(lim.headers.get('retry-after')) > 0);
    assert.equal((await ben.req('GET', proxied(`https://${H}/x.png`))).status, 200, '别人不受影响');
    assert.equal(proxyLogs().length, 7, '访客的请求不记代理日志（没进代理）');
    assert.ok(proxyLogs().every((l) => !('anon' in l)));
  });

  test('按来源主机限速：同一个目标主机所有人合计每分钟 K 张，别的主机不受影响；被拒的地址不占名额', async () => {
    const net = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'], 'b.example.com': ['93.184.216.35'] },
      sites: { 'a.example.com/x.png': () => img(PNG, 'image/png'), 'b.example.com/x.png': () => img(PNG, 'image/png') } });
    const { amy, ben } = await setup({ net, opts: { perHostPerMin: 4 } });
    for (let i = 0; i < 10; i++) await amy.req('GET', proxied('http://a.example.com/x.png')); // 被拒的不算
    for (const b of [amy, ben, amy, ben]) assert.equal((await b.req('GET', proxied('https://a.example.com/x.png'))).status, 200);
    assert.equal((await amy.req('GET', proxied('https://a.example.com/x.png'))).status, 429);
    assert.equal((await ben.req('GET', proxied('https://a.example.com/x.png'))).status, 429);
    assert.equal((await ben.req('GET', proxied('https://b.example.com/x.png'))).status, 200);
  });

  test('同时进行的上游请求有上限：满了 503 img_busy', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const net = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'] }, sites: { 'a.example.com/slow.png': async () => { await gate; return img(PNG, 'image/png'); } } });
    const { amy, ben } = await setup({ net, opts: { maxConcurrent: 1 } });
    const first = amy.req('GET', proxied('https://a.example.com/slow.png'));
    await new Promise((r) => setTimeout(r, 20));
    const busy = await ben.req('GET', proxied('https://a.example.com/slow.png'));
    assert.deepEqual([busy.status, busy.body.error.code], [503, 'img_busy']);
    release();
    assert.equal((await first).status, 200);
    assert.equal((await ben.req('GET', proxied('https://a.example.com/slow.png'))).status, 200);
  });
});

describe('开关、日志、规则方向', () => {
  test('NWEB_IMG_PROXY=off：接口 404、/api/config 的 posts.imgProxy 为 false；值不对启动报错', async () => {
    const net = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'] }, sites: { 'a.example.com/x.png': () => img(PNG, 'image/png') } });
    const { amy, anon } = await setup({ net, imgProxy: parseImgProxyConfig({ NWEB_IMG_PROXY: 'off' }) });
    assert.deepEqual([(await amy.req('GET', proxied('https://a.example.com/x.png'))).status, net.calls.length], [404, 0]);
    assert.equal((await anon.req('GET', '/api/config')).body.posts.imgProxy, false);
    assert.equal(parseImgProxyConfig({}).enabled, true);
    assert.equal(parseImgProxyConfig({ NWEB_IMG_PROXY: 'on' }).enabled, true);
    const base = { NWEB_PORT: '8080', NWEB_PUBLIC_ORIGIN: 'https://nweb.test', NWEB_DB_PATH: '/tmp/x.db', NWEB_DATA_DIR: '/tmp', NWEB_SECRET_KEY: Buffer.alloc(32, 1).toString('base64') };
    assert.throws(() => loadConfig({ ...base, NWEB_IMG_PROXY: 'yes' }), (e) => e instanceof ConfigError && /NWEB_IMG_PROXY/.test(e.message) && !e.message.includes('yes'));
    assert.equal(loadConfig({ ...base, NWEB_IMG_PROXY: 'off' }).imgProxy.enabled, false);
  });

  test('日志只记主机名：不记路径、查询串（访问日志也不带查询串）', async () => {
    const net = fakeNet({ dns: { 'a.example.com': ['93.184.216.34'] }, sites: { 'a.example.com/private-path/x.png?token=abcdef123': () => img(PNG, 'image/png') } });
    const { amy } = await setup({ net });
    assert.equal((await amy.req('GET', proxied('https://a.example.com/private-path/x.png?token=abcdef123'))).status, 200);
    const l = proxyLogs().at(-1);
    assert.deepEqual(Object.keys(l).sort(), ['bytes', 'code', 'event', 'finalHost', 'host', 'ms', 'reason', 'redirects', 'status', 'time']);
    assert.deepEqual([l.host, l.status, l.code, l.bytes], ['a.example.com', 200, 'ok', PNG.length]);
    assert.ok(!nweb.logs.some((x) => x.includes('private-path') || x.includes('abcdef123') || x.includes('token')));
  });

  test('规则方向：外部图片用 checkPublicIp（禁止私网），媒体来源的 checkIp 仍允许私网——两者不能混用', () => {
    for (const ip of ['10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', 'fd00::1', '::ffff:192.168.1.1']) {
      assert.equal(checkIp(ip), null, `媒体来源允许 ${ip}`);
      assert.ok(checkPublicIp(ip), `外部图片拒绝 ${ip}`);
    }
    for (const ip of ['127.0.0.1', '169.254.169.254', '::1', 'fe80::1', '0.0.0.0', '224.0.0.1']) {
      assert.ok(checkIp(ip) && checkPublicIp(ip), `两边都拒绝 ${ip}`);
    }
    for (const ip of ['198.18.0.1', '192.0.2.1', '203.0.113.5', '240.0.0.1', '2001:db8::1', '2002:c0a8::1', '2001::1', '64:ff9b::808:808', '::7f00:1']) {
      assert.ok(checkPublicIp(ip), `外部图片拒绝保留段 ${ip}`);
    }
    for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(checkPublicIp(ip), null, `公网 ${ip}`);
  });
});
