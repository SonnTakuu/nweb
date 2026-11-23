// 对着真实地点服务跑的定位测试（默认跳过）。由运维在能出外网的机器上手动执行，用来核对 06-定位.md「实现说明」里标「未验证」的点：
//
//   NWEB_GEO_LIVE=1 NWEB_GEO_CONTACT=<邮箱或网址> npm run test:live -- test/live/geo.test.mjs
//     osm：Overpass 附近 1 次、Photon 搜索 1 次、Photon 反查 1 次（相邻两次至少隔 1.5 秒；OSM 瓦片不请求——它由浏览器直连）
//   另加 NWEB_GEO_LIVE_GEOAPIFY=1 NWEB_GEO_GEOAPIFY_KEY=<从保险库注入>：
//     geoapify：Places 1 次、Geocoding 搜索 1 次、反查 1 次、瓦片 1 张（约 3.25 点，远低于每日上限）
//
// 没设 NWEB_GEO_LIVE=1 或没设 NWEB_GEO_CONTACT（OSM 系要求能识别、能联系到的 User-Agent）时整组跳过。
// 每个上游只发上面这几个请求，串行执行。只打印结果条数、前几个名称和分类、是否降级，不打印密钥。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from '../unit/helpers.mjs';

const E = process.env;
const skipOsm = !(E.NWEB_GEO_LIVE === '1' && E.NWEB_GEO_CONTACT);
const skipGeoapify = skipOsm || !(E.NWEB_GEO_LIVE_GEOAPIFY === '1' && E.NWEB_GEO_GEOAPIFY_KEY);
if (skipOsm) console.log('需要显式开启：NWEB_GEO_LIVE=1 且设置 NWEB_GEO_CONTACT（本组已跳过）');
else if (skipGeoapify) console.log('Geoapify 部分需要 NWEB_GEO_LIVE_GEOAPIFY=1 和 NWEB_GEO_GEOAPIFY_KEY（这部分已跳过）');

const HERE = 'lat=34.70251&lng=135.49595'; // 例示市・例示町附近
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const summary = (b) => ({ degraded: b.degraded, reason: b.reason, provider: b.provider, n: b.items?.length, top: b.items?.slice(0, 5).map((x) => `${x.name}[${x.category}] ${x.distance ?? '-'}m`) });

let osm, geo, uo, ug;

before(async () => {
  if (skipOsm) return;
  osm = makeNweb({ geoEnv: { NWEB_GEO_PROVIDER: 'osm', NWEB_GEO_CONTACT: E.NWEB_GEO_CONTACT, NWEB_GEO_CACHE: 'memory' }, geoFetch: globalThis.fetch });
  await osm.addUser({ username: 'live', password: 'live-geo-pass-1' });
  uo = await login(osm, 'live', 'live-geo-pass-1');
  if (skipGeoapify) return;
  geo = makeNweb({ geoEnv: { NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_FALLBACK: 'off', NWEB_GEO_GEOAPIFY_KEY: E.NWEB_GEO_GEOAPIFY_KEY, NWEB_GEO_CONTACT: E.NWEB_GEO_CONTACT, NWEB_GEO_CACHE: 'memory', NWEB_GEO_DAILY_CREDIT_CAP: '20' }, geoFetch: globalThis.fetch });
  await geo.addUser({ username: 'live', password: 'live-geo-pass-1' });
  ug = await login(geo, 'live', 'live-geo-pass-1');
});
after(() => { osm?.cleanup(); geo?.cleanup(); });

test('osm：Overpass 附近、Photon 搜索、Photon 反查（各 1 次）', { skip: skipOsm }, async () => {
  const n = await uo.req('GET', `/api/geo/nearby?${HERE}&radius=300&lang=ja`);
  console.log('Overpass 附近', JSON.stringify(summary(n.body)));
  assert.equal(n.status, 200);
  assert.equal(n.body.degraded, false);
  await pause(1500);
  const s = await uo.req('GET', `/api/geo/search?q=${encodeURIComponent('例示駅')}&${HERE}&lang=ja`);
  console.log('Photon 搜索', JSON.stringify(summary(s.body)));
  assert.equal(s.body.degraded, false);
  await pause(1500);
  const r = await uo.req('GET', `/api/geo/reverse?${HERE}&lang=ja`);
  console.log('Photon 反查', JSON.stringify({ ...summary(r.body), area: r.body.items?.[0]?.area }));
  assert.equal(r.body.degraded, false);
});

test('geoapify：Places、搜索、反查、瓦片（各 1 次）', { skip: skipGeoapify }, async () => {
  const n = await ug.req('GET', `/api/geo/nearby?${HERE}&radius=300&lang=ja`);
  console.log('Geoapify 附近', JSON.stringify(summary(n.body)));
  assert.equal(n.body.degraded, false);
  await pause(400);
  const s = await ug.req('GET', `/api/geo/search?q=${encodeURIComponent('例示駅')}&${HERE}&lang=zh`);
  console.log('Geoapify 搜索', JSON.stringify(summary(s.body)));
  await pause(400);
  const r = await ug.req('GET', `/api/geo/reverse?${HERE}&lang=en`);
  console.log('Geoapify 反查', JSON.stringify({ ...summary(r.body), area: r.body.items?.[0]?.area }));
  await pause(400);
  const t = await ug.req('GET', '/api/geo/tiles/osm-bright/16/57469/26017%402x.png');
  console.log('Geoapify 瓦片', t.status, t.headers.get('content-type'), t.bytes.length, '字节');
  assert.equal(t.status, 200);
  assert.ok(!(geo.transcript.join('\n') + geo.logs.join('\n')).includes(E.NWEB_GEO_GEOAPIFY_KEY));
});
