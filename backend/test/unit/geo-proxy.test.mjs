// 定位接口（/api/geo/*、/api/admin/geo）：登录、参数校验、截断与缓存键、缓存命中（内存 / 落库 / 跨重启）、每用户额度、
// 回退链、熔断、超时、Geoapify 每日上限（跨重启、跨日）、瓦片配置与代理、功能开关、密钥和坐标不出现在响应与日志里。
// 上游全部是假的（geo-double.mjs），不请求任何真实服务。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, leaves } from './helpers.mjs';
import { fakeGeoUpstream, TILE_PNG } from './geo-double.mjs';
import { createApp } from '../../src/server.mjs';
import { parseGeoConfig } from '../../src/geo/config.mjs';
import { overpassQuery } from '../../src/geo/providers/osm.mjs';
import { readFileSync } from 'node:fs';
const PKG_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version; // 跟 package.json 走，发版改号不再改测试

const KEY = 'secretGeoKey0123456789abcdef00';
const FAST = {
  gates: { overpass: { minIntervalMs: 0 }, photon: { minIntervalMs: 0 }, geoapify: { minIntervalMs: 0 }, geoapifyAll: { minIntervalMs: 0, maxQueue: 1000 } },
  timeouts: { overpass: 150, photon: 150, geoapify: 150 },
};
const HERE = 'lat=34.70251&lng=135.49595';

async function setup({ env = {}, clock = null } = {}) {
  const up = fakeGeoUpstream();
  const t = { now: clock ?? Date.parse('2026-11-13T10:00:00Z') };
  const nweb = makeNweb({ geoEnv: env, geoFetch: up.fetch, geoOpts: FAST, now: () => t.now });
  await nweb.addUser({ username: 'boss', password: 'boss-pass-123', role: 'admin' });
  await nweb.addUser({ username: 'amy', password: 'amy-pass-1234' });
  await nweb.addUser({ username: 'ben', password: 'ben-pass-1234' });
  const admin = await login(nweb, 'boss', 'boss-pass-123');
  const amy = await login(nweb, 'amy', 'amy-pass-1234');
  const ben = await login(nweb, 'ben', 'ben-pass-1234');
  return { nweb, up, t, admin, amy, ben, anon: browser(nweb) };
}
const geoLogs = (nweb) => nweb.logs.map((l) => JSON.parse(l)).filter((l) => l.event === 'geo');
// 同一个库、同一份配置，换一个进程（模拟重启）。
function restart(nweb, fetch, now) {
  const app = createApp({ config: nweb.config, db: nweb.db, log: () => {}, geoFetch: fetch, geoOpts: FAST, now });
  return { app, req: async (b, path) => { const r = await app.request(path, { headers: { cookie: b.cookie } }); return { status: r.status, body: await r.json().catch(() => null) }; } };
}

describe('登录与开关', () => {
  test('未登录一律 401（含瓦片）；/api/config 公开 geo 标志', async () => {
    const { nweb, anon } = await setup();
    try {
      for (const p of ['/api/geo/config', `/api/geo/nearby?${HERE}`, '/api/geo/search?q=x', `/api/geo/reverse?${HERE}`, '/api/geo/tiles/osm-bright/1/0/0.png']) {
        const r = await anon.req('GET', p);
        assert.equal(r.status, 401, p);
        assert.equal(r.body.error.code, 'unauthenticated');
      }
      assert.deepEqual((await anon.req('GET', '/api/config')).body.geo, { enabled: true, map: true });
    } finally { nweb.cleanup(); }
  });
  test('NWEB_GEO_PROVIDER=off：/api/geo/* 404，/api/config.geo 全 false；页面仍放开 geolocation、img-src 带 OSM（0.6.5：聊天的实时定位共享不依赖位置功能）', async () => {
    const { nweb, amy, anon } = await setup({ env: { NWEB_GEO_PROVIDER: 'off' } });
    try {
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).status, 404);
      assert.equal((await amy.req('GET', '/api/geo/config')).status, 404);
      assert.deepEqual((await anon.req('GET', '/api/config')).body.geo, { enabled: false, map: false });
      const page = await nweb.app.request('/');
      assert.match(page.headers.get('permissions-policy'), /geolocation=\(self\)/);
      assert.match(page.headers.get('content-security-policy'), /img-src [^;]*https:\/\/tile\.openstreetmap\.org/);
      // 实时定位共享的地图：位置功能关着也给 OSM 直连的瓦片模板
      assert.deepEqual((await anon.req('GET', '/api/config')).body.chat.liveLocationMap.tiles.url, 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');
    } finally { nweb.cleanup(); }
  });
  test('管理员关闭位置功能：接口 404、清空地点缓存；关地图：config.map=false；非管理员不能改；改回来恢复', async () => {
    const { nweb, admin, amy, anon } = await setup();
    try {
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).status, 200);
      assert.equal(nweb.store.geo.cacheCount(), 1);
      assert.equal((await amy.req('PUT', '/api/admin/geo', { json: { enabled: false } })).status, 403);
      let r = await admin.req('PUT', '/api/admin/geo', { json: { enabled: false } });
      assert.equal(r.status, 200);
      assert.equal(r.body.geo.enabled, false);
      assert.equal(nweb.store.geo.cacheCount(), 0);
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).status, 404);
      assert.deepEqual((await anon.req('GET', '/api/config')).body.geo, { enabled: false, map: false });
      assert.equal((await admin.req('PUT', '/api/admin/geo', { json: { enabled: 'no' } })).body.error.code, 'bad_setting');
      assert.equal((await admin.req('PUT', '/api/admin/geo', { json: { other: true } })).body.error.code, 'bad_setting');
      await admin.req('PUT', '/api/admin/geo', { json: { enabled: true, map: false } });
      assert.deepEqual((await anon.req('GET', '/api/config')).body.geo, { enabled: true, map: false });
      r = await amy.req('GET', '/api/geo/config');
      assert.equal(r.body.map, false);
      assert.equal(r.body.tiles, null);
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).status, 200);
      r = await admin.req('GET', '/api/admin/geo');
      assert.deepEqual([r.body.geo.provider, r.body.geo.fallback, r.body.geo.keySet, r.body.geo.map, r.body.geo.usage], ['osm', 'off', false, false, null]);
    } finally { nweb.cleanup(); }
  });
});

describe('附近 / 搜索 / 反查', () => {
  test('附近：坐标先截到网格（3 位小数）、半径加网格余量后再发上游；距离按精确坐标算；结果去重排序；形状', async () => {
    const { nweb, up, amy } = await setup();
    try {
      const r = await amy.req('GET', `/api/geo/nearby?${HERE}&radius=300&lang=ja`);
      assert.equal(r.status, 200);
      assert.deepEqual(Object.keys(r.body).sort(), ['attribution', 'degraded', 'items', 'provider']);
      assert.equal(r.body.degraded, false);
      assert.equal(r.body.provider, 'osm');
      assert.equal(r.body.attribution, '© OpenStreetMap contributors');
      assert.deepEqual(r.body.items.map((x) => x.name), ['例示カフェ', 'ホテル例示町', '例示駅', '露天神社']);
      assert.deepEqual(Object.keys(r.body.items[0]).sort(), ['address', 'category', 'distance', 'id', 'lat', 'lng', 'name', 'nameLocal', 'names', 'source']);
      assert.ok(Math.abs(r.body.items[0].distance - 59) <= 2);
      assert.equal(up.count('overpass'), 1);
      const body = new URLSearchParams(up.calls[0].body).get('data');
      assert.equal(body, overpassQuery({ lat: 34.703, lng: 135.496, radius: 380 }));
      assert.ok(!up.calls[0].body.includes('70251') && !up.calls[0].body.includes('49595'));
    } finally { nweb.cleanup(); }
  });
  test('缓存：同一网格、同语言、同半径命中（不再请求上游，距离照新坐标重算）；换语言、换半径不命中；落库后跨重启命中；memory 模式重启不命中', async () => {
    const { nweb, up, amy, t } = await setup();
    try {
      const a = await amy.req('GET', `/api/geo/nearby?${HERE}&lang=ja`);
      const b = await amy.req('GET', '/api/geo/nearby?lat=34.70269&lng=135.49640&lang=ja');
      assert.equal(up.count('overpass'), 1);
      assert.notEqual(a.body.items[0].distance, b.body.items[0].distance);
      assert.deepEqual(geoLogs(nweb).map((l) => l.cache), [false, true]);
      await amy.req('GET', `/api/geo/nearby?${HERE}&lang=en`);
      await amy.req('GET', `/api/geo/nearby?${HERE}&lang=ja&radius=500`);
      assert.equal(up.count('overpass'), 3);
      await amy.req('GET', `/api/geo/nearby?${HERE}&lang=ja&radius=320`); // 按 50 取整 = 300，命中
      assert.equal(up.count('overpass'), 3);
      const up2 = fakeGeoUpstream();
      const other = restart(nweb, up2.fetch, () => t.now);
      const c = await other.req(amy, `/api/geo/nearby?${HERE}&lang=ja`);
      assert.equal(c.status, 200);
      assert.equal(c.body.items.length, 4);
      assert.equal(up2.calls.length, 0);
      // 7 天后过期
      t.now += 7 * 86400_000 + 1000;
      await restart(nweb, up2.fetch, () => t.now).req(amy, `/api/geo/nearby?${HERE}&lang=ja`);
      assert.equal(up2.count('overpass'), 1);
      // 库里不存明文坐标和搜索词
      await amy.req('GET', `/api/geo/search?q=${encodeURIComponent('スタバ例示町')}&${HERE}`);
      const dump = JSON.stringify(nweb.db.prepare('SELECT key_hash, kind FROM nweb_geo_cache').all());
      assert.ok(!dump.includes('スタバ') && !dump.includes('34.70'));
    } finally { nweb.cleanup(); }
    const m = await setup({ env: { NWEB_GEO_CACHE: 'memory' } });
    try {
      await m.amy.req('GET', `/api/geo/nearby?${HERE}`);
      assert.equal(m.nweb.store.geo.cacheCount(), 0);
      const up2 = fakeGeoUpstream();
      await restart(m.nweb, up2.fetch, () => m.t.now).req(m.amy, `/api/geo/nearby?${HERE}`);
      assert.equal(up2.count('overpass'), 1);
    } finally { m.nweb.cleanup(); }
  });
  test('参数校验：400 bad_request', async () => {
    const { nweb, up, amy } = await setup();
    try {
      const bad = ['/api/geo/nearby', '/api/geo/nearby?lat=34.7', '/api/geo/nearby?lat=91&lng=1', '/api/geo/nearby?lat=1&lng=-181', '/api/geo/nearby?lat=abc&lng=1',
        '/api/geo/nearby?lat=1e2&lng=1', `/api/geo/nearby?${HERE}&radius=49`, `/api/geo/nearby?${HERE}&radius=1001`, `/api/geo/nearby?${HERE}&radius=3.5`,
        `/api/geo/nearby?${HERE}&lang=fr`, '/api/geo/search', '/api/geo/search?q=%20%20', `/api/geo/search?q=${'あ'.repeat(101)}`, '/api/geo/search?q=a%01b',
        '/api/geo/search?q=x&lat=34.7', '/api/geo/reverse?lat=1'];
      for (const p of bad) {
        const r = await amy.req('GET', p);
        assert.equal(r.status, 400, p);
        assert.equal(r.body.error.code, 'bad_request', p);
      }
      assert.equal(up.calls.length, 0);
      assert.equal((await amy.req('GET', `/api/geo/search?q=${'あ'.repeat(100)}`)).status, 200);
    } finally { nweb.cleanup(); }
  });
  test('lang 不给就用该用户的界面语言', async () => {
    const { nweb, amy } = await setup();
    try {
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).body.items.find((x) => x.id === 'osm:node/1001').name, 'Example Station');
      await amy.req('PUT', '/api/settings', { json: { lang: 'zh' } });
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).body.items.find((x) => x.id === 'osm:node/1001').name, '例示站');
    } finally { nweb.cleanup(); }
  });
  test('搜索：Photon 收到网格坐标和原样的搜索词；前缀命中优先；不带位置时 distance 为 null；反查截到 4 位、给区名', async () => {
    const { nweb, up, amy } = await setup();
    try {
      const r = await amy.req('GET', `/api/geo/search?q=${encodeURIComponent('例示カフェ')}&${HERE}&lang=ja`);
      assert.deepEqual(r.body.items.map((x) => x.id), ['osm:node/1004', 'osm:way/3003', 'osm:node/3001']);
      const s = up.calls.at(-1).url;
      assert.deepEqual([s.pathname, s.searchParams.get('q'), s.searchParams.get('lat'), s.searchParams.get('lon')], ['/api', '例示カフェ', '34.703', '135.496']);
      const n = await amy.req('GET', `/api/geo/search?q=${encodeURIComponent('例示カフェ')}`);
      assert.ok(n.body.items.every((x) => x.distance === null));
      assert.equal(up.calls.at(-1).url.searchParams.has('lat'), false);
      const rv = await amy.req('GET', `/api/geo/reverse?${HERE}&lang=ja`);
      assert.equal(rv.body.items.length, 1);
      assert.equal(rv.body.items[0].area, '例示市中央区');
      const u = up.calls.at(-1).url;
      assert.deepEqual([u.pathname, u.searchParams.get('lat'), u.searchParams.get('lon')], ['/reverse', '34.7025', '135.496']);
    } finally { nweb.cleanup(); }
  });
  test('每用户额度：每分钟 30 次（缓存命中也算），第 31 次 429 + Retry-After；别人不受影响；一分钟后恢复', async () => {
    const { nweb, up, amy, ben, t } = await setup();
    try {
      for (let i = 0; i < 30; i++) assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).status, 200);
      const r = await amy.req('GET', `/api/geo/nearby?${HERE}`);
      assert.equal(r.status, 429);
      assert.equal(r.body.error.code, 'rate_limited');
      assert.ok(Number(r.headers.get('retry-after')) >= 1);
      assert.equal((await amy.req('GET', '/api/geo/config')).status, 200); // config 不算
      assert.equal((await ben.req('GET', `/api/geo/nearby?${HERE}`)).status, 200);
      assert.equal(up.count('overpass'), 1);
      t.now += 61_000;
      assert.equal((await amy.req('GET', `/api/geo/nearby?${HERE}`)).status, 200);
    } finally { nweb.cleanup(); }
  });
});

describe('失败、回退、熔断', () => {
  test('osm 上游失败：200 {items:[], degraded:true, reason}；连续 3 次后熔断（不再请求），60 秒后再试', async () => {
    const { nweb, up, amy, t } = await setup();
    try {
      up.behavior.overpass = 500;
      for (let i = 0; i < 3; i++) {
        const r = await amy.req('GET', `/api/geo/nearby?lat=34.7${i}&lng=135.5`);
        assert.equal(r.status, 200);
        assert.deepEqual([r.body.items, r.body.degraded, r.body.reason, r.body.provider], [[], true, 'upstream_error', null]);
      }
      assert.equal(up.count('overpass'), 3);
      const open = await amy.req('GET', '/api/geo/nearby?lat=34.75&lng=135.5');
      assert.equal(open.body.reason, 'circuit_open');
      assert.equal(up.count('overpass'), 3);
      assert.equal(nweb.store.geo.cacheCount(), 0); // 失败不缓存
      up.behavior.overpass = 'ok';
      t.now += 61_000;
      const back = await amy.req('GET', '/api/geo/nearby?lat=34.75&lng=135.5');
      assert.equal(back.body.degraded, false);
      assert.equal(up.count('overpass'), 4);
    } finally { nweb.cleanup(); }
  });
  test('Overpass 回 429：立即暂停 30 秒；Photon 超时：reason=timeout', async () => {
    const { nweb, up, amy, t } = await setup();
    try {
      up.behavior.overpass = 429;
      assert.equal((await amy.req('GET', '/api/geo/nearby?lat=34.71&lng=135.5')).body.reason, 'rate_limited');
      assert.equal((await amy.req('GET', '/api/geo/nearby?lat=34.72&lng=135.5')).body.reason, 'circuit_open');
      assert.equal(up.count('overpass'), 1);
      t.now += 31_000;
      up.behavior.overpass = 'ok';
      assert.equal((await amy.req('GET', '/api/geo/nearby?lat=34.72&lng=135.5')).body.degraded, false);
      up.behavior.photon = 'hang';
      const r = await amy.req('GET', '/api/geo/search?q=x');
      assert.deepEqual([r.body.degraded, r.body.reason], [true, 'timeout']);
    } finally { nweb.cleanup(); }
  });
  test('geoapify 主 → osm 回退：Geoapify 失败时用 osm 的结果，degraded=true；fallback=off 时只有空结果', async () => {
    const { nweb, up, amy } = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY } });
    try {
      let r = await amy.req('GET', `/api/geo/nearby?${HERE}&lang=en`);
      assert.deepEqual([r.body.provider, r.body.degraded, r.body.attribution], ['geoapify', false, '© OpenStreetMap contributors · Powered by Geoapify']);
      assert.equal(r.body.items[0].id, 'geoapify:51a1b2c3d4e5f60718293a4b5c6d7e8f90');
      up.behavior.geoapify = 503;
      r = await amy.req('GET', '/api/geo/nearby?lat=34.71&lng=135.5&lang=en');
      assert.deepEqual([r.body.provider, r.body.degraded, r.body.reason], ['osm', true, 'upstream_error']);
      assert.equal(geoLogs(nweb).at(-1).fallback, true);
    } finally { nweb.cleanup(); }
    const o = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY, NWEB_GEO_FALLBACK: 'off' } });
    try {
      o.up.behavior.geoapify = 500;
      const r = await o.amy.req('GET', `/api/geo/nearby?${HERE}`);
      assert.deepEqual([r.body.items, r.body.degraded, r.body.provider], [[], true, null]);
      assert.equal(o.up.count('overpass'), 0);
    } finally { o.nweb.cleanup(); }
  });
  test('Geoapify 每日硬上限：到了就不再请求 Geoapify、回退 osm；计数落库、跨重启有效；UTC 第二天清零；管理员能看到用量', async () => {
    const { nweb, up, amy, admin, t } = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY, NWEB_GEO_DAILY_CREDIT_CAP: '2' } });
    try {
      assert.equal((await amy.req('GET', '/api/geo/nearby?lat=34.71&lng=135.5')).body.provider, 'geoapify');
      assert.equal((await amy.req('GET', '/api/geo/search?q=x')).body.provider, 'geoapify');
      const r = await amy.req('GET', '/api/geo/nearby?lat=34.72&lng=135.5');
      assert.deepEqual([r.body.provider, r.body.degraded, r.body.reason], ['osm', true, 'quota_exceeded']);
      assert.equal(up.count('geoapify'), 2);
      const st = (await admin.req('GET', '/api/admin/geo')).body.geo;
      assert.deepEqual(st.usage, { day: '2026-11-13', usedCredits: 2, capCredits: 2, freeCredits: 3000 });
      assert.equal(st.keySet, true);
      assert.ok(!JSON.stringify(st).includes(KEY));
      // 重启：计数还在
      const up2 = fakeGeoUpstream();
      const other = restart(nweb, up2.fetch, () => t.now);
      assert.equal((await other.req(amy, '/api/geo/nearby?lat=34.73&lng=135.5')).body.provider, 'osm');
      assert.equal(up2.count('geoapify'), 0);
      // UTC 第二天
      t.now = Date.parse('2026-11-14T00:00:01Z');
      assert.equal((await amy.req('GET', '/api/geo/nearby?lat=34.74&lng=135.5')).body.provider, 'geoapify');
    } finally { nweb.cleanup(); }
  });
});

describe('瓦片', () => {
  test('osm 模式：config 给 OSM 直连地址、署名、Referer 策略、深色用 CSS 反色；没有代理（404）；CSP img-src 放行 OSM 瓦片', async () => {
    const { nweb, amy } = await setup();
    try {
      const r = await amy.req('GET', '/api/geo/config');
      assert.deepEqual(r.body, {
        enabled: true, provider: 'osm', fallback: 'off', map: true, tileProvider: 'osm',
        tiles: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', styles: { light: 'osm', dark: 'css-invert' }, retina: false, maxZoom: 19, referrerPolicy: 'strict-origin-when-cross-origin' },
        attribution: '© OpenStreetMap contributors',
      });
      assert.equal((await amy.req('GET', '/api/geo/tiles/osm-bright/1/0/0.png')).status, 404);
      const page = await nweb.app.request('/');
      assert.match(page.headers.get('content-security-policy'), /img-src 'self' data: blob: nweb-offline: https:\/\/tile\.openstreetmap\.org;/);
      assert.match(page.headers.get('permissions-policy'), /geolocation=\(self\)/);
      assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    } finally { nweb.cleanup(); }
  });
  test('geoapify 模式：代理转发、缓存头、计 0.25 点；参数校验；访问日志不记 z/x/y；额度用完 503 且 config 换成 OSM 直连；上游不是图片 503', async () => {
    const { nweb, up, amy, admin } = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY, NWEB_GEO_DAILY_CREDIT_CAP: '1', NWEB_GEO_CONTACT: 'ops@example.org' } });
    try {
      let cfg = (await amy.req('GET', '/api/geo/config')).body;
      assert.equal(cfg.tileProvider, 'geoapify');
      assert.deepEqual(cfg.tiles, { url: '/api/geo/tiles/{style}/{z}/{x}/{y}{r}.png', styles: { light: 'osm-bright', dark: 'dark-matter' }, retina: true, maxZoom: 19, referrerPolicy: null });
      assert.equal(cfg.attribution, '© OpenStreetMap contributors · Powered by Geoapify · © OpenMapTiles');
      const r = await amy.req('GET', '/api/geo/tiles/dark-matter/16/57400/26000@2x.png');
      assert.equal(r.status, 200);
      assert.deepEqual(r.bytes, TILE_PNG);
      assert.equal(r.headers.get('content-type'), 'image/png');
      assert.equal(r.headers.get('cache-control'), 'private, max-age=604800');
      const call = up.calls.at(-1);
      assert.equal(call.url.pathname, '/v1/tile/dark-matter/16/57400/26000@2x.png');
      assert.equal(call.url.searchParams.get('apiKey'), KEY);
      assert.equal(call.headers['user-agent'], `NWeb/${PKG_VERSION} (+ops@example.org)`);
      assert.equal((await admin.req('GET', '/api/admin/geo')).body.geo.usage.usedCredits, 0.25);
      for (const p of ['satellite/1/0/0.png', 'osm-bright/20/0/0.png', 'osm-bright/2/4/0.png', 'osm-bright/2/0/4.png', 'osm-bright/2/0/x.png', 'osm-bright/2/0/1@3x.png']) {
        assert.equal((await amy.req('GET', `/api/geo/tiles/${p}`)).status, 400, p);
      }
      const access = nweb.logs.map((l) => JSON.parse(l)).filter((l) => l.path?.startsWith('/api/geo/tiles'));
      assert.ok(access.length >= 1 && access.every((l) => l.path === '/api/geo/tiles/…'));
      for (let i = 0; i < 3; i++) assert.equal((await amy.req('GET', `/api/geo/tiles/osm-bright/3/${i}/0.png`)).status, 200);
      const over = await amy.req('GET', '/api/geo/tiles/osm-bright/3/5/0.png');
      assert.deepEqual([over.status, over.body.error.code, over.headers.get('x-nweb-geo-reason')], [503, 'tiles_unavailable', 'quota_exceeded']);
      assert.equal(up.count('tiles'), 4);
      cfg = (await amy.req('GET', '/api/geo/config')).body;
      assert.deepEqual([cfg.tileProvider, cfg.tiles.url], ['osm', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png']);
    } finally { nweb.cleanup(); }
    const h = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY, NWEB_GEO_FALLBACK: 'off' } });
    try {
      h.up.behavior.tiles = 'html';
      const r = await h.amy.req('GET', '/api/geo/tiles/osm-bright/1/0/0.png');
      assert.deepEqual([r.status, r.headers.get('x-nweb-geo-reason')], [503, 'bad_response']);
      const page = await h.nweb.app.request('/');
      assert.doesNotMatch(page.headers.get('content-security-policy'), /openstreetmap/); // 不回退 osm 时不放行 OSM 瓦片
      await h.admin.req('PUT', '/api/admin/geo', { json: { map: false } });
      assert.equal((await h.amy.req('GET', '/api/geo/tiles/osm-bright/1/0/0.png')).status, 404);
      assert.equal((await h.amy.req('GET', '/api/geo/config')).body.map, false);
    } finally { h.nweb.cleanup(); }
  });
  test('瓦片每用户每分钟 600 张', async () => {
    const { nweb, amy } = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY } });
    try {
      for (let i = 0; i < 600; i++) await amy.req('GET', '/api/geo/tiles/positron/1/0/0.png');
      const r = await amy.req('GET', '/api/geo/tiles/positron/1/0/0.png');
      assert.equal(r.status, 429);
    } finally { nweb.cleanup(); }
  });
});

describe('隐私：密钥、坐标、搜索词', () => {
  test('Geoapify 密钥不出现在任何响应和日志里（含失败）；geo 日志只有提供方、结果数、耗时、缓存、回退、原因', async () => {
    const { nweb, up, amy, admin } = await setup({ env: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY, NWEB_GEO_CONTACT: 'https://nweb.example.org' } });
    try {
      await amy.req('GET', `/api/geo/nearby?${HERE}`);
      await amy.req('GET', `/api/geo/search?q=${encodeURIComponent('秘密の店')}&${HERE}`);
      await amy.req('GET', `/api/geo/reverse?${HERE}`);
      await amy.req('GET', '/api/geo/tiles/osm-bright/1/0/0.png');
      up.behavior.geoapify = 500;
      up.behavior.tiles = 401;
      await amy.req('GET', '/api/geo/nearby?lat=35.1&lng=136.2');
      await amy.req('GET', '/api/geo/tiles/osm-bright/1/1/0.png');
      await amy.req('GET', '/api/geo/config');
      await admin.req('GET', '/api/admin/geo');
      const all = nweb.transcript.join('\n') + nweb.logs.join('\n');
      assert.ok(!all.includes(KEY));
      for (const l of geoLogs(nweb)) {
        assert.deepEqual(Object.keys(l).filter((k) => !['time', 'event', 'kind', 'provider', 'count', 'ms', 'cache', 'fallback', 'reason', 'ok'].includes(k)), []);
      }
      // 逐行解析、逐个值查（time 除外）：访问日志的 time 是真实时钟的 ISO 串（「…:35.1xxZ」），整段搜「35.1」会被它误伤
      const values = nweb.logs.flatMap((l) => { try { return leaves(JSON.parse(l), { skipKeys: ['time'], numbers: true }).strings; } catch { return [l]; } });
      for (const s of ['34.70', '135.49', '35.1', '136.2', '秘密', '%E7%A7%98']) assert.ok(!values.some((v) => v.includes(s)), s);
      assert.ok(up.calls.every((c) => c.headers['user-agent'] === `NWeb/${PKG_VERSION} (+https://nweb.example.org)`));
    } finally { nweb.cleanup(); }
  });
});
