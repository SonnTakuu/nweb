// 定位：配置、提供方的请求构造与响应解析、多语言名称、分类归一、网格截断、去重排序、限速闸、熔断（纯函数和小部件）。
// 上游响应用 test/fixtures/geo/ 的夹具（按文档手写，未对真实服务验证）。

// 测试坐标均为公开地标附近的示例值（大阪站一带约 34.703,135.496），店名、地址为虚构；不对应任何真实用户的位置。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { parseGeoConfig, GeoConfigError, tileOrigins, DEFAULT_DAILY_CREDIT_CAP } from '../../src/geo/config.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';
import { overpassQuery, parseOverpass, photonSearchUrl, photonReverseUrl, parsePhoton, createOsmProvider } from '../../src/geo/providers/osm.mjs';
import { placesUrl, geocodeSearchUrl, geocodeReverseUrl, tileUrl, parseGeoapify, createGeoapifyProvider } from '../../src/geo/providers/geoapify.mjs';
import { osmCategory, geoapifyCategory, CATEGORIES, osmDropped } from '../../src/geo/category.mjs';
import { grid, normalizeQuery, finalize, distanceM, pickOsmName, roundTo, joinPlaceParts } from '../../src/geo/util.mjs';
import { createGate, createBreaker, GateError } from '../../src/geo/limits.mjs';
import { UpstreamError } from '../../src/geo/http.mjs';
import { GEO_FIX, fakeGeoUpstream } from './geo-double.mjs';

const KEY = 'testkey0123456789abcdef0123456789';

describe('配置（NWEB_GEO_*）', () => {
  test('默认 osm、回退对 osm 无意义、上限 2400、缓存落库、公共实例地址', () => {
    const g = parseGeoConfig({});
    assert.equal(g.provider, 'osm');
    assert.equal(g.fallback, 'off');
    assert.equal(g.dailyCreditCap, DEFAULT_DAILY_CREDIT_CAP);
    assert.equal(g.dailyCreditCap, 2400);
    assert.equal(g.cache, 'db');
    assert.equal(g.urls.overpass, 'https://overpass-api.de/api/interpreter');
    assert.equal(g.urls.photon, 'https://photon.komoot.io');
    assert.equal(g.geoapifyKey, null);
    assert.deepEqual(tileOrigins(g), ['https://tile.openstreetmap.org']);
  });
  test('geoapify：没有密钥拒绝启动；旧键名 NWEB_GEOAPIFY_KEY 不再认（0.6.3）；fallback 默认 osm；报错里不带值', () => {
    assert.throws(() => parseGeoConfig({ NWEB_GEO_PROVIDER: 'geoapify' }), GeoConfigError);
    const a = parseGeoConfig({ NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY });
    assert.throws(() => parseGeoConfig({ NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEOAPIFY_KEY: KEY }), GeoConfigError);
    const b = parseGeoConfig({ NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: KEY, NWEB_GEO_FALLBACK: 'off' });
    assert.equal(a.geoapifyKey, KEY);
    assert.equal(a.fallback, 'osm');
    assert.equal(b.geoapifyKey, KEY);
    assert.deepEqual(tileOrigins(b), []);
    try { parseGeoConfig({ NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: 'bad key with spaces!!' }); assert.fail(); } catch (err) {
      assert.ok(err instanceof GeoConfigError);
      assert.ok(!err.message.includes('bad key'));
    }
  });
  test('每日上限：旧键名 NWEB_GEOAPIFY_DAILY_LIMIT 不再认（0.6.3）；只能 0–3000 的整数（不能超过免费额度）', () => {
    assert.equal(parseGeoConfig({ NWEB_GEOAPIFY_DAILY_LIMIT: '100' }).dailyCreditCap, 2400);
    assert.equal(parseGeoConfig({ NWEB_GEO_DAILY_CREDIT_CAP: '100' }).dailyCreditCap, 100);
    assert.equal(parseGeoConfig({ NWEB_GEO_DAILY_CREDIT_CAP: '0' }).dailyCreditCap, 0);
    assert.equal(parseGeoConfig({ NWEB_GEO_DAILY_CREDIT_CAP: '3000' }).dailyCreditCap, 3000);
    for (const v of ['3001', '-1', '1.5', 'abc', '99999']) assert.throws(() => parseGeoConfig({ NWEB_GEO_DAILY_CREDIT_CAP: v }), GeoConfigError, v);
  });
  test('上游地址可覆盖（自建实例），不能带查询串 / 用户名 / 元数据地址；回环允许', () => {
    const g = parseGeoConfig({ NWEB_GEO_PHOTON_URL: 'http://127.0.0.1:2322/', NWEB_GEO_OVERPASS_URL: 'https://op.example.org/api/interpreter' });
    assert.equal(g.urls.photon, 'http://127.0.0.1:2322');
    assert.equal(g.urls.overpass, 'https://op.example.org/api/interpreter');
    for (const v of ['ftp://x', 'https://u:p@x.org', 'https://x.org/?a=1', 'http://169.254.169.254/', 'http://metadata.google.internal/', 'not a url']) {
      assert.throws(() => parseGeoConfig({ NWEB_GEO_PHOTON_URL: v }), GeoConfigError, v);
    }
  });
  test('其他键：取值不对就拒绝；loadConfig 里报 ConfigError', () => {
    assert.throws(() => parseGeoConfig({ NWEB_GEO_PROVIDER: 'google' }), GeoConfigError);
    assert.throws(() => parseGeoConfig({ NWEB_GEO_FALLBACK: 'nominatim' }), GeoConfigError);
    assert.throws(() => parseGeoConfig({ NWEB_GEO_CONTACT: 'not contact' }), GeoConfigError);
    assert.throws(() => parseGeoConfig({ NWEB_GEO_CACHE: 'redis' }), GeoConfigError);
    assert.equal(parseGeoConfig({ NWEB_GEO_CONTACT: 'ops@example.org' }).contact, 'ops@example.org');
    assert.equal(parseGeoConfig({ NWEB_GEO_PROVIDER: 'off' }).provider, 'off');
    assert.deepEqual(tileOrigins(parseGeoConfig({ NWEB_GEO_PROVIDER: 'off' })), []);
    const base = { NWEB_PORT: '8080', NWEB_PUBLIC_ORIGIN: 'https://x.test', NWEB_DB_PATH: '/tmp/x.db', NWEB_DATA_DIR: '/tmp', NWEB_SECRET_KEY: 'a'.repeat(64) };
    assert.equal(loadConfig(base).geo.provider, 'osm');
    try { loadConfig({ ...base, NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: '!!' + KEY }); assert.fail(); } catch (err) {
      assert.ok(err instanceof ConfigError);
      assert.ok(!err.message.includes(KEY));
    }
  });
});

describe('osm 提供方', () => {
  test('Overpass 查询：06 §6.2 的写法（around、[name]、键名正则、timeout:8、out center tags 80）', () => {
    const q = overpassQuery({ lat: 34.703, lng: 135.496, radius: 380 });
    assert.equal(q, '[out:json][timeout:8];\nnwr(around:380,34.703,135.496)[name][~"^(amenity|shop|tourism|leisure|railway|public_transport|historic|office|craft|building)$"~"."];\nout center tags 80;');
  });
  test('Overpass 解析：日文界面、过滤停车场 / 只有 building / 站台 / 没名字的；way 用 center；分类；短地址', () => {
    const items = parseOverpass(GEO_FIX.overpass, 'ja');
    const ids = items.map((x) => x.id);
    assert.deepEqual(ids, ['osm:node/1001', 'osm:node/1002', 'osm:node/1004', 'osm:way/2005', 'osm:node/1008', 'osm:node/1009']);
    const cafe = items.find((x) => x.id === 'osm:node/1004');
    assert.deepEqual(cafe, { id: 'osm:node/1004', source: 'osm', name: '例示カフェ', nameLocal: null, names: { local: '例示カフェ', en: 'Example Cafe' },
      category: 'cafe', address: '例示市例示町一丁目', lat: 34.703, lng: 135.4962 });
    const shrine = items.find((x) => x.id === 'osm:way/2005');
    assert.equal(shrine.category, 'worship');
    assert.equal(shrine.lat, 34.7015);
    assert.equal(items.find((x) => x.id === 'osm:node/1001').category, 'station');
    assert.equal(items.find((x) => x.id === 'osm:node/1009').category, 'lodging');
  });
  test('多语言名称（06 §9.4）：en → name:en → name:ja-Latn → name；zh → name:zh-Hans → name:zh → name；不同时给当地名', () => {
    const en = parseOverpass(GEO_FIX.overpass, 'en');
    const zh = parseOverpass(GEO_FIX.overpass, 'zh');
    const st = (list) => list.find((x) => x.id === 'osm:node/1001');
    assert.equal(st(en).name, 'Example Station');
    assert.equal(st(en).nameLocal, '例示駅');
    assert.equal(st(zh).name, '例示站');
    assert.equal(st(zh).nameLocal, '例示駅');
    assert.equal(zh.find((x) => x.id === 'osm:node/1009').name, '例示町酒店');
    assert.equal(en.find((x) => x.id === 'osm:node/1009').name, 'ホテル例示町'); // 没有英文名 → 当地名
    assert.equal(en.find((x) => x.id === 'osm:node/1009').nameLocal, null);
    assert.equal(pickOsmName({ name: '例示町', 'name:ja-Latn': 'Umeda' }, 'en').name, 'Umeda');
    assert.equal(pickOsmName({ name: '例示町', 'name:ja': '例示町（ja）' }, 'ja').name, '例示町（ja）');
    assert.equal(en.find((x) => x.id === 'osm:node/1004').address, '例示市例示町一丁目'); // 0.5.0：日本地址按当地习惯，不看界面语言
  });
  test('Photon 地址：英文界面才传 lang=en；有位置时带 lat/lon/zoom/location_bias_scale；反查 limit=1', () => {
    const ja = new URL(photonSearchUrl('https://photon.komoot.io', { q: 'スタバ', lat: 34.703, lng: 135.496, lang: 'ja' }));
    assert.equal(ja.pathname, '/api');
    assert.deepEqual(Object.fromEntries(ja.searchParams), { q: 'スタバ', lat: '34.703', lon: '135.496', zoom: '14', location_bias_scale: '0.2', limit: '15' });
    const en = new URL(photonSearchUrl('https://photon.komoot.io', { q: 'x', lat: null, lng: null, lang: 'en' }));
    assert.deepEqual(Object.fromEntries(en.searchParams), { q: 'x', limit: '15', lang: 'en' });
    assert.equal(new URL(photonSearchUrl('https://p', { q: 'x', lang: 'zh' })).searchParams.has('lang'), false);
    const rv = new URL(photonReverseUrl('https://photon.komoot.io', { lat: 34.7026, lng: 135.4961, lang: 'ja' }));
    assert.deepEqual([rv.pathname, Object.fromEntries(rv.searchParams)], ['/reverse', { lat: '34.7026', lon: '135.4961', limit: '1' }]);
  });
  test('Photon 解析：id 由 osm_type/osm_id 组成；不认识的类型跳过；反查没名字时用区名，并给 area', () => {
    const items = parsePhoton(GEO_FIX.photonSearch, 'ja');
    assert.deepEqual(items.map((x) => x.id), ['osm:node/3001', 'osm:node/1004', 'osm:way/3003']);
    assert.deepEqual(items[1], { id: 'osm:node/1004', source: 'osm', name: '例示カフェ', nameLocal: null, names: {}, category: 'cafe', address: '例示市中央区例示街', lat: 34.703, lng: 135.4962 });
    const [rv] = parsePhoton(GEO_FIX.photonReverse, 'ja', { reverse: true });
    assert.equal(rv.name, '例示市中央区');
    assert.equal(rv.area, '例示市中央区');
    assert.equal(rv.address, '例示市中央区例示街');
    assert.equal(parsePhoton(GEO_FIX.photonReverse, 'en', { reverse: true })[0].area, '例示市中央区'); // 0.5.0 修正：以前是「中央区, 例示市」
    assert.deepEqual(parsePhoton(GEO_FIX.photonReverse, 'ja'), []); // 搜索时没名字的不要
  });
  test('请求：Overpass 用 POST 表单、带 UA；Photon 用 GET、带 UA；都不跟随重定向；429/406 归为 rate_limited', async () => {
    const up = fakeGeoUpstream();
    const p = createOsmProvider({ urls: parseGeoConfig({}).urls, fetch: up.fetch, userAgent: 'NWeb/9 (+ops@example.org)' });
    await p.nearby({ lat: 34.703, lng: 135.496, radius: 380, lang: 'ja' });
    await p.search({ q: 'スタバ', lat: 34.703, lng: 135.496, lang: 'ja' });
    const [o, s] = up.calls;
    assert.equal(o.method, 'POST');
    assert.equal(o.url.href, 'https://overpass-api.de/api/interpreter');
    assert.equal(new URLSearchParams(o.body).get('data'), overpassQuery({ lat: 34.703, lng: 135.496, radius: 380 }));
    assert.equal(o.headers['user-agent'], 'NWeb/9 (+ops@example.org)');
    assert.equal(o.redirect, 'manual');
    assert.equal(s.method, 'GET');
    assert.equal(s.url.host, 'photon.komoot.io');
    up.behavior.overpass = 406;
    await assert.rejects(p.nearby({ lat: 1, lng: 1, radius: 100, lang: 'ja' }), (e) => e instanceof UpstreamError && e.reason === 'rate_limited');
    up.behavior.photon = 302;
    await assert.rejects(p.search({ q: 'x', lang: 'ja' }), (e) => e.reason === 'upstream_error');
    up.behavior.photon = 'html';
    await assert.rejects(p.search({ q: 'x', lang: 'ja' }), (e) => e.reason === 'bad_response');
  });
});

describe('geoapify 提供方', () => {
  test('请求地址：Places 的 filter=circle:lng,lat,r 与 bias=proximity:lng,lat、limit=20；Geocoding 的 text / bias；瓦片 @2x', () => {
    const base = 'https://api.geoapify.com';
    const pl = new URL(placesUrl(base, KEY, { lat: 34.703, lng: 135.496, radius: 380, lang: 'ja' }));
    assert.equal(pl.pathname, '/v2/places');
    assert.equal(pl.searchParams.get('filter'), 'circle:135.496,34.703,380');
    assert.equal(pl.searchParams.get('bias'), 'proximity:135.496,34.703');
    assert.equal(pl.searchParams.get('limit'), '20');
    assert.equal(pl.searchParams.get('lang'), 'ja');
    assert.equal(pl.searchParams.get('apiKey'), KEY);
    assert.ok(pl.searchParams.get('categories').split(',').includes('catering'));
    const sr = new URL(geocodeSearchUrl(base, KEY, { q: 'スタバ', lat: 34.703, lng: 135.496, lang: 'zh' }));
    assert.deepEqual([sr.pathname, sr.searchParams.get('text'), sr.searchParams.get('bias'), sr.searchParams.get('lang')], ['/v1/geocode/search', 'スタバ', 'proximity:135.496,34.703', 'zh']);
    assert.equal(new URL(geocodeSearchUrl(base, KEY, { q: 'x', lat: null, lng: null, lang: 'en' })).searchParams.has('bias'), false);
    const rv = new URL(geocodeReverseUrl(base, KEY, { lat: 34.7026, lng: 135.4961, lang: 'ja' }));
    assert.deepEqual([rv.pathname, rv.searchParams.get('lat'), rv.searchParams.get('lon'), rv.searchParams.get('limit')], ['/v1/geocode/reverse', '34.7026', '135.4961', '1']);
    assert.equal(tileUrl('https://maps.geoapify.com', KEY, { style: 'dark-matter', z: 16, x: 57400, y: 26000, retina: true }),
      `https://maps.geoapify.com/v1/tile/dark-matter/16/57400/26000@2x.png?apiKey=${KEY}`);
  });
  test('解析：显示名由上游 lang 决定、当地名取 datasource.raw.name；分类归一；Places 没名字的去掉；反查给区名', () => {
    const items = parseGeoapify(GEO_FIX.geoapifyPlaces, 'en', { requireName: true });
    assert.equal(items.length, 2);
    assert.deepEqual(items[0], { id: 'geoapify:51a1b2c3d4e5f60718293a4b5c6d7e8f90', source: 'geoapify', name: 'Example Cafe', nameLocal: '例示カフェ',
      names: { local: '例示カフェ', en: 'Example Cafe' }, category: 'cafe', address: 'Shibata, Kita Ward, Example City', lat: 34.703, lng: 135.4962 });
    assert.equal(items[1].category, 'station');
    const [s] = parseGeoapify(GEO_FIX.geoapifySearch, 'ja');
    assert.deepEqual([s.name, s.category, s.address], ['例示カフェ茶屋', 'cafe', '例示市中央区']);
    const [r] = parseGeoapify(GEO_FIX.geoapifyReverse, 'ja', { reverse: true });
    assert.deepEqual([r.name, r.area, r.address], ['例示市中央区', '例示市中央区', '例示市中央区例示街']);
  });
  test('点数：地点请求 1 点（4 个 1/4 点）、瓦片 0.25 点；没有密钥不能建', () => {
    const up = fakeGeoUpstream();
    const p = createGeoapifyProvider({ urls: parseGeoConfig({}).urls, key: KEY, fetch: up.fetch, userAgent: 'NWeb/9' });
    assert.deepEqual(['nearby', 'search', 'reverse', 'tile'].map(p.costOf), [4, 4, 4, 1]);
    assert.throws(() => createGeoapifyProvider({ urls: {}, key: null, fetch: up.fetch, userAgent: 'x' }));
  });
});

describe('分类归一（12 种）', () => {
  test('OSM 标签', () => {
    const cases = [
      [{ amenity: 'restaurant' }, 'food'], [{ amenity: 'cafe' }, 'cafe'], [{ amenity: 'pub' }, 'bar'], [{ shop: 'convenience' }, 'shop'],
      [{ railway: 'station' }, 'station'], [{ public_transport: 'station', train: 'yes' }, 'station'], [{ amenity: 'bus_station' }, 'transit'],
      [{ railway: 'tram_stop' }, 'transit'], [{ leisure: 'park' }, 'park'], [{ tourism: 'museum' }, 'sight'], [{ historic: 'castle' }, 'sight'],
      [{ amenity: 'place_of_worship', religion: 'buddhist' }, 'worship'], [{ building: 'shrine' }, 'worship'], [{ tourism: 'hotel' }, 'lodging'],
      [{ amenity: 'school' }, 'public'], [{ amenity: 'hospital' }, 'public'], [{ office: 'company' }, 'other'], [{}, 'other'],
    ];
    for (const [tags, cat] of cases) assert.equal(osmCategory(tags), cat, JSON.stringify(tags));
    for (const c of cases.map((x) => x[1])) assert.ok(CATEGORIES.includes(c));
    assert.equal(CATEGORIES.length, 12);
    assert.ok(osmDropped({ amenity: 'vending_machine', name: 'x' }));
    assert.ok(osmDropped({ building: 'yes', name: 'x' }));
    assert.ok(!osmDropped({ building: 'yes', shop: 'books', name: 'x' }));
  });
  test('Geoapify categories', () => {
    const cases = [
      [['catering', 'catering.restaurant'], 'food'], [['catering.cafe'], 'cafe'], [['catering.bar'], 'bar'], [['commercial.supermarket'], 'shop'],
      [['public_transport.train'], 'station'], [['public_transport.bus'], 'transit'], [['leisure.park'], 'park'], [['tourism.sights'], 'sight'],
      [['religion.place_of_worship.buddhism'], 'worship'], [['accommodation.hotel'], 'lodging'], [['education.school'], 'public'], [['office'], 'other'], [null, 'other'],
    ];
    for (const [cats, cat] of cases) assert.equal(geoapifyCategory(cats), cat, JSON.stringify(cats));
  });
});

describe('网格、规范化、去重排序', () => {
  test('网格：3 位小数（约 100 m）、反查 4 位；-0 变 0', () => {
    assert.deepEqual(grid(34.70251, 135.49595), { lat: 34.703, lng: 135.496 });
    assert.deepEqual(grid(34.70251, 135.49595, 4), { lat: 34.7025, lng: 135.496 });
    assert.equal(Object.is(roundTo(-0.0001, 3), 0), true);
    assert.equal(normalizeQuery('  ＳＴＡＲ  bucks '), 'star bucks');
    assert.ok(Math.abs(distanceM(34.70251, 135.49595, 34.7030, 135.4962) - 59) <= 2);
  });
  test('finalize：按精确坐标算距离、过滤半径、同名同类近处的只留最近的、按距离排、截断', () => {
    const items = parseOverpass(GEO_FIX.overpass, 'ja');
    const out = finalize(items, { lat: 34.70251, lng: 135.49595, radius: 300, limit: 30 });
    assert.deepEqual(out.map((x) => x.id), ['osm:node/1004', 'osm:node/1009', 'osm:node/1001', 'osm:way/2005']);
    assert.ok(out.every((x, i) => i === 0 || x.distance >= out[i - 1].distance));
    assert.equal(finalize(items, { lat: 34.70251, lng: 135.49595, radius: 300, limit: 2 }).length, 2);
    const noPos = finalize(items, { limit: 30 });
    assert.ok(noPos.every((x) => x.distance === null));
  });
  test('搜索排序：名称前缀命中的在前，再按距离', () => {
    const items = parsePhoton(GEO_FIX.photonSearch, 'ja');
    const out = finalize(items, { lat: 34.70251, lng: 135.49595, limit: 15, query: '例示カフェ' });
    assert.deepEqual(out.map((x) => x.id), ['osm:node/1004', 'osm:way/3003', 'osm:node/3001']);
  });
});

describe('限速闸、熔断', () => {
  test('串行 + 最小间隔：两次开始至少隔 minIntervalMs；并发不超过 1', async () => {
    const g = createGate({ concurrency: 1, minIntervalMs: 60, maxQueue: 5, queueTimeoutMs: 2000 });
    const starts = [];
    let active = 0;
    let maxActive = 0;
    const job = () => g.run(async () => {
      active++; maxActive = Math.max(maxActive, active); starts.push(Date.now());
      await new Promise((r) => setTimeout(r, 5));
      active--;
    });
    await Promise.all([job(), job(), job()]);
    assert.equal(maxActive, 1);
    assert.ok(starts[1] - starts[0] >= 55 && starts[2] - starts[1] >= 55, JSON.stringify(starts));
  });
  test('排队满了 busy；排队超时 queue_timeout', async () => {
    const g = createGate({ concurrency: 1, minIntervalMs: 0, maxQueue: 1, queueTimeoutMs: 50 });
    let release;
    const first = g.run(() => new Promise((r) => { release = r; }));
    const second = g.run(() => 1);
    await assert.rejects(g.run(() => 1), (e) => e instanceof GateError && e.reason === 'busy');
    await assert.rejects(second, (e) => e instanceof GateError && e.reason === 'queue_timeout');
    release();
    await first;
  });
  test('熔断：连续失败 3 次打开，到时放行，再失败立即重开，成功关闭；trip 立即打开', () => {
    let t = 0;
    const b = createBreaker({ threshold: 3, openMs: 1000, now: () => t });
    b.failure(); b.failure();
    assert.ok(b.allow());
    b.failure();
    assert.ok(!b.allow());
    t = 1000;
    assert.ok(b.allow());
    b.failure();
    assert.ok(!b.allow());
    t = 2000;
    b.success();
    assert.ok(b.allow());
    b.trip(500);
    assert.ok(!b.allow());
    t = 2500;
    assert.ok(b.allow());
  });
});

describe('0.5.0：区名与短地址的拼法按地址所在地区（日本 / 中国 / 韩国 / 美国 / 欧洲）', () => {
  const photon = (props) => ({ features: [{ geometry: { coordinates: [1, 2] }, properties: { osm_type: 'N', osm_id: 9, ...props } }] });
  const geoapify = (props) => ({ features: [{ properties: { lat: 2, lon: 1, place_id: 'abc123', ...props } }] });
  test('日本：大→小、无分隔（中、日、英界面都一样；不看界面语言）', () => {
    for (const lang of ['ja', 'zh', 'en']) {
      const [rv] = parsePhoton(photon({ countrycode: 'JP', city: '例示市', district: '中央区', street: '例示街' }), lang, { reverse: true });
      assert.equal(rv.area, '例示市中央区', lang);
      assert.equal(rv.name, '例示市中央区');
      assert.equal(rv.address, '例示市中央区例示街');
      const [g] = parseGeoapify(geoapify({ country_code: 'jp', city: '例示市', district: '中央区', street: '例示街', name: '例示町' }), lang, { reverse: true });
      assert.deepEqual([g.area, g.address], ['例示市中央区', '例示市中央区例示街'], lang);
    }
    // OSM 标签（Overpass）：addr:country 也认
    assert.equal(parseOverpass({ elements: [{ type: 'node', id: 7, lat: 2, lon: 1, tags: { name: '店', amenity: 'cafe', 'addr:country': 'JP', 'addr:city': '例示市', 'addr:quarter': '例示町', 'addr:neighbourhood': '一丁目' } }] }, 'en')[0].address, '例示市例示町一丁目');
  });
  test('中国：大→小、无分隔；韩国：大→小、空格分隔（当地习惯）', () => {
    const [cn] = parsePhoton(photon({ countrycode: 'CN', city: '上海市', district: '浦东新区', street: '世纪大道' }), 'en', { reverse: true });
    assert.deepEqual([cn.area, cn.address], ['上海市浦东新区', '上海市浦东新区世纪大道']);
    const [kr] = parsePhoton(photon({ countrycode: 'KR', city: '서울특별시', district: '강남구' }), 'zh', { reverse: true });
    assert.equal(kr.area, '서울특별시 강남구');
  });
  test('东亚地址但上游给的是拉丁字母名（英文界面）：按英文习惯「小, 大」', () => {
    const [rv] = parsePhoton(photon({ countrycode: 'JP', city: 'Example City', district: 'Kita Ward' }), 'en', { reverse: true });
    assert.equal(rv.area, 'Kita Ward, Example City');
  });
  test('美国、欧洲：小→大、逗号分隔（中、日界面也一样；以前中日界面会拼成「San FranciscoMission District」）', () => {
    for (const lang of ['en', 'zh', 'ja']) {
      const [us] = parsePhoton(photon({ countrycode: 'US', city: 'San Francisco', district: 'Mission District', street: 'Valencia Street' }), lang, { reverse: true });
      assert.deepEqual([us.area, us.address], ['Mission District, San Francisco', 'Valencia Street, Mission District, San Francisco'], lang);
      const [fr] = parseGeoapify(geoapify({ country_code: 'fr', city: 'Paris', suburb: 'Le Marais', name: 'Café' }), lang, { reverse: true });
      assert.equal(fr.area, 'Le Marais, Paris', lang);
    }
    // 欧洲地址的当地名带重音字母：仍按「小, 大」
    assert.equal(joinPlaceParts(['München', 'Altstadt-Lehel'], 'DE'), 'Altstadt-Lehel, München');
  });
  test('没有国家代码时按文字判断；去重；空部件', () => {
    assert.equal(joinPlaceParts(['例示市', '中央区']), '例示市中央区');
    assert.equal(joinPlaceParts(['Berlin', 'Mitte']), 'Mitte, Berlin');
    assert.equal(joinPlaceParts(['例示市', '例示市', '中央区'], 'jp'), '例示市中央区');
    assert.equal(joinPlaceParts([], 'JP'), '');
  });
});
