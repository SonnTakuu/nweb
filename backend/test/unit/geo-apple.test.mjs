// Apple Maps Server API 提供方：配置解析、开发者令牌签名、访问令牌缓存与过期、401 重换、失败退回 Geoapify、nearby 不用苹果、苹果结果不落库。
// 上游全是假的（内存里的 fetch），不请求任何真实服务；响应形状来自对真实接口的实测（字段删减过）。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, verify } from 'node:crypto';
import { parseGeoConfig, GeoConfigError } from '../../src/geo/config.mjs';
import { createGeoService } from '../../src/geo/service.mjs';
import { GEO_FIX } from './geo-double.mjs';
import { makeNweb, login } from './helpers.mjs';

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const BODY = PEM.replace(/-----[A-Z ]+-----|\s/g, '');
const APPLE = { NWEB_GEO_APPLE_TEAM_ID: 'TEAM123456', NWEB_GEO_APPLE_KEY_ID: 'KEY1234567', NWEB_GEO_APPLE_PRIVATE_KEY: PEM };

const SEARCH = { results: [
  { id: 'I2E70EBFB908686DE', coordinate: { latitude: 34.9864524, longitude: 135.7584925 }, name: '京都駅', formattedAddressLines: ['京都府京都市下京区', '東塩小路町'],
    structuredAddress: { locality: '京都市', subLocality: '下京区' }, countryCode: 'JP', poiCategory: 'PublicTransport' },
  { id: 'I1', coordinate: { latitude: 35.0, longitude: 135.7 }, name: 'Kyoto Cafe', formattedAddressLines: ['1, A St', 'Kyoto'], countryCode: 'JP', poiCategory: 'Cafe' },
] };
const REVERSE = { results: [{ coordinate: { latitude: 35.0116336, longitude: 135.7681125 }, name: 'Kyoto City Hall', formattedAddressLines: ['Kyoto City Hall', '488, Kamihonnojimaecho'],
  structuredAddress: { locality: 'Kyoto', subLocality: 'Nakagyo' }, countryCode: 'JP' }] };
const AUTOCOMPLETE = { results: [{ id: 'I9D1BDE204F4AD0CA', displayLines: ['Kyoto Station', 'Higashishiokoji, Shimogyo, Kyoto'], location: { latitude: 34.98534, longitude: 135.75831 } }] };

// 假的苹果 + Geoapify。behavior.apple / behavior.token：'ok' | 状态码 | 'bad'；expiresInSeconds 可调。
function fake() {
  const calls = [];
  const t = { now: Date.parse('2026-11-22T00:00:00Z') };
  const behavior = { apple: 'ok', token: 'ok', expiresInSeconds: 1800 };
  let n = 0;
  async function fetch(url, init = {}) {
    const u = new URL(url);
    const auth = (init.headers ?? {}).authorization ?? '';
    calls.push({ host: u.host, path: u.pathname, search: u.search, auth });
    if (u.host === 'maps-api.apple.com') {
      if (u.pathname === '/v1/token') {
        if (behavior.token !== 'ok') return new Response('x', { status: behavior.token });
        return Response.json({ accessToken: `access-${++n}`, expiresInSeconds: behavior.expiresInSeconds });
      }
      if (typeof behavior.apple === 'number') return new Response('x', { status: behavior.apple });
      if (behavior.apple === '401-once') { behavior.apple = 'ok'; return new Response('x', { status: 401 }); }
      if (u.pathname === '/v1/search') return Response.json(behavior.empty ? { results: [] } : behavior.many ? { results: [...SEARCH.results, { ...SEARCH.results[1], id: 'I3', name: 'Other Cafe', coordinate: { latitude: 35.01, longitude: 135.71 } }] } : SEARCH);
      if (u.pathname === '/v1/searchAutocomplete') return Response.json(behavior.emptyAc ? { results: [] } : AUTOCOMPLETE);
      if (u.pathname === '/v1/reverseGeocode') return Response.json(REVERSE);
    }
    if (u.pathname === '/v1/geocode/search') return Response.json(GEO_FIX.geoapifySearch);
    if (u.pathname === '/v1/geocode/reverse') return Response.json(GEO_FIX.geoapifyReverse);
    if (u.pathname === '/v2/places') return Response.json(GEO_FIX.geoapifyPlaces);
    return new Response('nf', { status: 404 });
  }
  return { fetch, calls, t, behavior, apple: () => calls.filter((c) => c.host === 'maps-api.apple.com'), tokenCalls: () => calls.filter((c) => c.path === '/v1/token') };
}

function service(env = {}, f = fake(), { dbStore = null } = {}) {
  const geo = parseGeoConfig({ NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: 'geoapify-test-key-0123', NWEB_GEO_CACHE: dbStore ? 'db' : 'memory', ...APPLE, ...env });
  let used = 0;
  const store = dbStore ?? {};
  store.instanceSettings ??= { get: () => undefined };
  store.geo ??= { usageGet: () => used, usageReserve: (_d, _p, u, cap) => (used + u > cap ? { ok: false } : (used += u, { ok: true })) };
  const s = createGeoService({ geo, store, fetch: f.fetch, now: () => f.t.now, log: () => {},
    gates: { apple: { minIntervalMs: 0 }, geoapify: { minIntervalMs: 0 }, geoapifyAll: { minIntervalMs: 0 } } });
  return { s, f };
}
const q = (s, kind = 'search', extra = {}) => s.query(kind, { q: '京都駅', lang: 'ja', lat: 35.0, lng: 135.7, radius: 300, ...extra });

describe('配置', () => {
  test('三项都空 → apple 为 null；PEM（含 \\n 转义）和纯 base64 都认', () => {
    assert.equal(parseGeoConfig({}).apple, null);
    for (const v of [PEM, PEM.replace(/\n/g, '\\n'), BODY]) {
      const c = parseGeoConfig({ ...APPLE, NWEB_GEO_APPLE_PRIVATE_KEY: v });
      assert.equal(c.apple.teamId, 'TEAM123456');
      assert.equal(c.apple.key.asymmetricKeyType, 'ec');
    }
  });
  test('缺一项或格式不对 → 拒绝启动，报错只带键名、不带私钥', () => {
    for (const bad of [{ NWEB_GEO_APPLE_PRIVATE_KEY: '' }, { NWEB_GEO_APPLE_TEAM_ID: 'x' }, { NWEB_GEO_APPLE_KEY_ID: '' }, { NWEB_GEO_APPLE_PRIVATE_KEY: 'AAAA' + BODY.slice(4) }]) {
      assert.throws(() => parseGeoConfig({ ...APPLE, ...bad }), (e) => e instanceof GeoConfigError && /NWEB_GEO_APPLE_/.test(e.message) && !e.message.includes(BODY.slice(10, 40)));
    }
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    assert.throws(() => parseGeoConfig({ ...APPLE, NWEB_GEO_APPLE_PRIVATE_KEY: p384 }), GeoConfigError);
  });
});

describe('令牌', () => {
  test('开发者令牌：ES256、kid、iss=Team ID、scope=server_api、exp 在 iat 之后，签名能用公钥验过；访问令牌用于后续请求', async () => {
    const { s, f } = service();
    await q(s);
    const [tok, srch] = f.apple();
    assert.equal(tok.path, '/v1/token');
    const [h, p, sig] = tok.auth.replace('Bearer ', '').split('.');
    const head = JSON.parse(Buffer.from(h, 'base64url'));
    const pay = JSON.parse(Buffer.from(p, 'base64url'));
    assert.deepEqual(head, { alg: 'ES256', kid: 'KEY1234567', typ: 'JWT' });
    assert.equal(pay.iss, 'TEAM123456');
    assert.equal(pay.scope, 'server_api');
    assert.equal(pay.iat, Math.floor(f.t.now / 1000));
    assert.ok(pay.exp > pay.iat);
    assert.ok(verify('sha256', Buffer.from(`${h}.${p}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')));
    assert.equal(srch.auth, 'Bearer access-1');
  });
  test('访问令牌缓存到过期前：多次搜索只换一次；过期前 60 秒起换新的', async () => {
    const f = fake(); f.behavior.expiresInSeconds = 600;
    const { s } = service({}, f);
    for (const w of ['a', 'b', 'c']) await q(s, 'search', { q: w });
    assert.equal(f.tokenCalls().length, 1);
    f.t.now += 538 * 1000; // 538 < 600-60
    await q(s, 'search', { q: 'd' });
    assert.equal(f.tokenCalls().length, 1);
    f.t.now += 3 * 1000;   // 过了 540 秒
    await q(s, 'search', { q: 'e' });
    assert.equal(f.tokenCalls().length, 2);
    assert.equal(f.apple().at(-1).auth, 'Bearer access-2');
  });
  test('并发请求共用一次换令牌', async () => {
    const { s, f } = service();
    await Promise.all(['a', 'b', 'c'].map((w) => q(s, 'search', { q: w })));
    assert.equal(f.tokenCalls().length, 1);
  });
  test('搜索中途收到 401（令牌被提前作废）：丢缓存、换新令牌、重试一次成功', async () => {
    const { s, f } = service();
    await q(s, 'search', { q: 'a' });
    f.behavior.apple = '401-once';
    const r = await q(s, 'search', { q: 'b' });
    assert.equal(r.provider, 'apple');
    assert.equal(r.degraded, false);
    assert.equal(f.tokenCalls().length, 2);
  });
});

describe('搜索、反查、自动补全', () => {
  test('搜索：苹果在最前，结果统一成 NWeb 的形状（日文站名、英文小店、坐标、分类、短地址）', async () => {
    const { s, f } = service();
    const r = await q(s);
    assert.equal(r.provider, 'apple');
    assert.equal(r.degraded, false);
    assert.equal(r.attribution, 'Apple Maps');
    const [st, cafe] = r.items; // 苹果只给 2 条（<3），后面补了自动补全的 1 条
    assert.equal(r.items.length, 3);
    assert.deepEqual([st.id, st.source, st.name, st.category, st.address], ['apple:I2E70EBFB908686DE', 'apple', '京都駅', 'station', '京都府京都市下京区東塩小路町']);
    assert.deepEqual([cafe.name, cafe.category, cafe.address], ['Kyoto Cafe', 'cafe', '1, A St, Kyoto']);
    assert.ok(Number.isFinite(st.distance));
    const url = new URL('https://x' + f.apple()[1].search, 'https://x');
    assert.equal(f.apple()[1].path, '/v1/search');
    assert.equal(url.searchParams.get('q'), '京都駅');
    assert.equal(url.searchParams.get('lang'), 'ja-JP');
    assert.equal(url.searchParams.get('searchLocation'), '35,135.7');
    assert.equal(url.searchParams.get('resultTypeFilter'), 'Poi');
    assert.deepEqual(f.apple().map((c) => c.path), ['/v1/token', '/v1/search', '/v1/searchAutocomplete']);
  });
  test('Poi 搜索有 3 条以上就不再调自动补全（一次搜索一次调用）', async () => {
    const f = fake(); f.behavior.many = true;
    const { s } = service({}, f);
    const r = await q(s);
    assert.equal(r.items.length, 3);
    assert.deepEqual(f.apple().map((c) => c.path), ['/v1/token', '/v1/search']);
  });
  test('没有国家代码的日文地址也按东亚拼法（不加逗号）', async () => {
    const f = fake(); f.behavior.many = true;
    const orig = f.fetch;
    f.fetch = async (url, init) => { const r = await orig(url, init); if (!String(url).includes('/v1/search?')) return r; const j = await r.json(); delete j.results[0].countryCode; j.results[0].formattedAddressLines = ['〒600-8002', '京都府京都市下京区']; return Response.json(j); };
    const { s } = service({}, f);
    assert.equal((await q(s)).items.find((i) => i.name === '京都駅').address, '〒600-8002京都府京都市下京区');
  });
  test('搜索没结果 → 自动补全；两者都没有 → 不限类型再搜一次（区名、地址）', async () => {
    const f = fake(); f.behavior.empty = true;
    const { s } = service({}, f);
    const r = await q(s, 'search', { q: 'kyoto sta', lang: 'en' });
    assert.deepEqual(f.apple().map((c) => c.path), ['/v1/token', '/v1/search', '/v1/searchAutocomplete']);
    assert.deepEqual([r.items[0].id, r.items[0].name, r.items[0].address], ['apple:I9D1BDE204F4AD0CA', 'Kyoto Station', 'Higashishiokoji, Shimogyo, Kyoto']);
    // 自动补全也空 → 第三次不限类型的搜索
    const g = fake(); g.behavior.empty = true; g.behavior.emptyAc = true;
    const { s: s2 } = service({}, g);
    await q(s2, 'search', { q: '京都市中京区' });
    const paths = g.apple().map((c) => c.path + (new URL('https://x' + c.search).searchParams.get('resultTypeFilter') ? '?poi' : ''));
    assert.deepEqual(paths, ['/v1/token', '/v1/search?poi', '/v1/searchAutocomplete', '/v1/search']);
  });
  test('反查：一条，带区名，没有 id 时用坐标生成字母数字 id', async () => {
    const { s, f } = service();
    const r = await s.query('reverse', { lat: 35.0116, lng: 135.7681, lang: 'en' });
    assert.equal(r.provider, 'apple');
    assert.equal(r.items.length, 1);
    assert.match(r.items[0].id, /^apple:[A-Za-z0-9]+$/);
    assert.equal(r.items[0].area, 'Nakagyo, Kyoto');
    assert.equal(new URL('https://x' + f.apple()[1].search).searchParams.get('loc'), '35.0116,135.7681');
  });
  test('附近：苹果没有这个接口，不调苹果，走原来的 Geoapify', async () => {
    const { s, f } = service();
    const r = await s.query('nearby', { lat: 35.0, lng: 135.7, radius: 300, lang: 'ja' });
    assert.equal(r.provider, 'geoapify');
    assert.equal(r.degraded, false);
    assert.equal(f.apple().length, 0);
  });
});

describe('失败退回', () => {
  test('苹果搜索 500 → 退回 Geoapify，degraded=true；换令牌失败（401）同样退回，且不反复重试', async () => {
    const f = fake(); f.behavior.apple = 500;
    const { s } = service({}, f);
    const r = await q(s);
    assert.equal(r.provider, 'geoapify');
    assert.equal(r.degraded, true);
    const g = fake(); g.behavior.token = 401;
    const { s: s2 } = service({}, g);
    const r2 = await q(s2);
    assert.equal(r2.provider, 'geoapify');
    assert.equal(g.tokenCalls().length, 1);
  });
  test('苹果 429：熔断 30 秒不再调苹果，过后再试', async () => {
    const f = fake(); f.behavior.apple = 429;
    const { s } = service({}, f);
    await q(s, 'search', { q: 'a' });
    const n = f.apple().length;
    const r = await q(s, 'search', { q: 'b' });
    assert.equal(r.provider, 'geoapify');
    assert.equal(f.apple().length, n);
    f.behavior.apple = 'ok'; f.t.now += 31_000;
    assert.equal((await q(s, 'search', { q: 'c' })).provider, 'apple');
  });
  test('没配苹果（置空）→ 完全不碰苹果，直接 Geoapify，degraded=false', async () => {
    const { s, f } = service({ NWEB_GEO_APPLE_TEAM_ID: '', NWEB_GEO_APPLE_KEY_ID: '', NWEB_GEO_APPLE_PRIVATE_KEY: '' });
    const r = await q(s);
    assert.equal(r.provider, 'geoapify');
    assert.equal(r.degraded, false);
    assert.equal(f.apple().length, 0);
  });
  test('只配苹果、没有 Geoapify（provider=osm）：苹果失败时落到 osm 链', async () => {
    const f = fake(); f.behavior.apple = 500;
    const { s } = service({ NWEB_GEO_PROVIDER: 'osm', NWEB_GEO_GEOAPIFY_KEY: '' }, f);
    const r = await q(s);
    assert.equal(r.degraded, true);
    assert.notEqual(r.provider, 'apple');
  });
  test('NWEB_GEO_PROVIDER=off：不创建苹果', async () => {
    const { s, f } = service({ NWEB_GEO_PROVIDER: 'off' });
    const r = await q(s);
    assert.equal(r.provider, null);
    assert.equal(f.calls.length, 0);
  });
});

describe('缓存与隐私', () => {
  test('苹果结果只放内存、不写库；同一个搜索第二次不再调苹果', async () => {
    const puts = [];
    const { s, f } = service({ NWEB_GEO_CACHE: 'db' }, fake(), { dbStore: { geo: {
      usageGet: () => 0, usageReserve: () => ({ ok: true }), cacheGet: () => null, cachePut: (...a) => puts.push(a), cacheClear() {},
    } } });
    await q(s); await q(s);
    assert.equal(f.apple().filter((c) => c.path === '/v1/search').length, 1);
    assert.equal(puts.length, 0);
  });
  test('日志和错误里没有私钥、令牌', async () => {
    const logs = [];
    const f = fake(); f.behavior.apple = 500;
    const geo = parseGeoConfig({ NWEB_GEO_PROVIDER: 'osm', ...APPLE });
    const s = createGeoService({ geo, store: { instanceSettings: { get: () => undefined }, geo: {} }, fetch: f.fetch, now: () => f.t.now, log: (l) => logs.push(l), gates: { apple: { minIntervalMs: 0 } } });
    await q(s);
    const all = logs.join('\n');
    assert.ok(!all.includes(BODY.slice(10, 40)) && !all.includes('access-1') && !all.includes('京都駅'));
  });
});

describe('管理员改定位设置', () => {
  test('管理员在设置里覆盖了定位（改提供方等）后，环境变量配的苹果仍然生效；恢复后也在', async () => {
    const nweb = makeNweb({ geoEnv: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: 'geoapify-test-key-0123', ...APPLE } });
    try {
      await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
      const M = await login(nweb, 'boss', 'boss-password-1');
      assert.equal(nweb.config.geo.apple.teamId, 'TEAM123456');
      assert.equal((await M.req('PUT', '/api/admin/instance/geo', { json: { geoContact: 'ops@example.com' } })).status, 200);
      assert.equal(nweb.config.geo.contact, 'ops@example.com');
      assert.equal(nweb.config.geo.apple.keyId, 'KEY1234567');
      await M.req('DELETE', '/api/admin/instance/geo/geoContact');
      assert.equal(nweb.config.geo.apple.keyId, 'KEY1234567');
    } finally { nweb.cleanup(); }
  });
});
