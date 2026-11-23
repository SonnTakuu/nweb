// 动态里的位置（06-定位.md §6.4–6.7）：读写、payload 编码与 0.26.2 一致、附表、校验、隐藏坐标的可见性矩阵
// （作者 / 他人 / 管理员 / 匿名）、去掉位置、删除级联、评论不能带位置、位置功能关闭时的表现、用户设置。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login } from './helpers.mjs';
import { decodeProto } from '../../src/store/codec.mjs';

let nweb, A, B, M, anon;
beforeEach(async () => {
  nweb = makeNweb();
  await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  await nweb.addUser({ username: 'admin', password: 'admin-password-1', role: 'admin' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
  M = await login(nweb, 'admin', 'admin-password-1');
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());

// 梅田一带为公开地标坐标；店名、地址为虚构，不是任何用户的住址。
const UMEDA = { placeholder: '例示駅', latitude: 34.70483, longitude: 135.49836, source: 'osm', sourceId: 'osm:node/123456789', category: 'station', address: '例示市中央区例示街' };
async function mk(b, content, { visibility = 'public', location } = {}) {
  const form = new FormData();
  form.set('content', content);
  form.set('visibility', visibility);
  if (location !== undefined) form.set('location', typeof location === 'string' ? location : JSON.stringify(location));
  return b.req('POST', '/api/posts', { form });
}
const row = (uid) => nweb.db.prepare('SELECT m.id, m.payload, l.* FROM memo m LEFT JOIN nweb_memo_location l ON l.memo_id = m.id WHERE m.uid = ?').get(uid);

describe('读写与编码', () => {
  test('发帖带位置：payload.location 只写 0.26.2 的三个字段（protojson，字段顺序 property → location → tags）；附加信息进附表；返回形状', async () => {
    const r = await mk(A, '到了 #旅行', { location: UMEDA });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.post.location, { ...UMEDA, coordsHidden: false });
    const x = row(r.body.post.id);
    assert.equal(x.payload, '{"property":{},"location":{"placeholder":"例示駅","latitude":34.70483,"longitude":135.49836},"tags":["旅行"]}');
    assert.deepEqual(decodeProto('MemoPayload', x.payload).location, { placeholder: '例示駅', latitude: 34.70483, longitude: 135.49836 });
    assert.deepEqual([x.source, x.source_id, x.category, x.address, x.hide_coords], ['osm', 'osm:node/123456789', 'station', '例示市中央区例示街', 0]);
    // 列表里也一样
    const list = await B.req('GET', '/api/posts');
    assert.deepEqual(list.body.items[0].location, { ...UMEDA, coordsHidden: false });
  });
  test('清理与规整：坐标保留 6 位小数；device / photo 截到 3 位；source 不认识当 manual；sourceId 对不上清空；category 不认识当 other；控制字符去掉', async () => {
    let r = await mk(A, 'a', { location: { placeholder: ' 自家\u0007 ', latitude: 34.7025123456, longitude: 135.4959567891, source: 'device', sourceId: 'osm:node/1', category: 'castle' } });
    assert.deepEqual(r.body.post.location, { placeholder: '自家', latitude: 34.703, longitude: 135.496, category: 'other', address: '', source: 'device', sourceId: null, coordsHidden: false });
    r = await mk(A, 'b', { location: { placeholder: 'x', latitude: 34.7025123456, longitude: 135.4959567891, source: 'google', sourceId: 'geoapify:abc' } });
    assert.deepEqual([r.body.post.location.latitude, r.body.post.location.longitude, r.body.post.location.source, r.body.post.location.sourceId], [34.702512, 135.495957, 'manual', null]);
    r = await mk(A, 'c', { location: { placeholder: 'p', latitude: 1, longitude: 2, source: 'photo' } });
    assert.equal(r.body.post.location.source, 'photo');
    r = await mk(A, 'd', { location: { placeholder: 'g', latitude: 1, longitude: 2, source: 'geoapify', sourceId: 'geoapify:51abc' } });
    assert.equal(r.body.post.location.sourceId, 'geoapify:51abc');
    r = await mk(A, 'e', { location: '' }); // 空字符串 = 不带位置
    assert.equal(r.body.post.location, null);
    assert.equal(row(r.body.post.id).source, null);
  });
  test('校验：400 bad_location，什么都没写', async () => {
    const bad = [
      'not json', '[]', '"x"', '{}', { latitude: 1, longitude: 2 }, { placeholder: '  ', latitude: 1, longitude: 2 }, { placeholder: 'x'.repeat(201), latitude: 1, longitude: 2 },
      { placeholder: 'x', latitude: 91, longitude: 2 }, { placeholder: 'x', latitude: 1, longitude: -180.5 }, { placeholder: 'x', latitude: '1', longitude: 2 },
      { placeholder: 'x', latitude: 1, longitude: 2, extra: 1 }, { placeholder: 'x', latitude: 1, longitude: 2, hideCoords: 'yes' },
      { placeholder: 'x', latitude: 1, longitude: 2, address: 'a'.repeat(201) }, { placeholder: 'x', latitude: 1, longitude: 2, address: 5 },
    ];
    for (const loc of bad) {
      const r = await mk(A, 'x', { location: loc });
      assert.equal(r.status, 400, JSON.stringify(loc));
      assert.equal(r.body.error.code, 'bad_location', JSON.stringify(loc));
    }
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 0);
    const p = (await mk(A, 'ok')).body.post;
    const r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { location: { placeholder: 'x' } } });
    assert.equal(r.body.error.code, 'bad_location');
  });
  test('改：不带 location 不改；改正文保留位置；整体替换；null 去掉（payload 和附表都删）；改位置会更新 updated_ts；只有作者能改', async () => {
    const p = (await mk(A, 'v1', { location: UMEDA })).body.post;
    let r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'v2 #x' } });
    assert.deepEqual(r.body.post.location, { ...UMEDA, coordsHidden: false });
    assert.equal(row(p.id).payload, '{"property":{},"location":{"placeholder":"例示駅","latitude":34.70483,"longitude":135.49836},"tags":["x"]}');
    nweb.db.prepare('UPDATE memo SET updated_ts = 1 WHERE uid = ?').run(p.id);
    r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { location: { placeholder: '例示市駅', latitude: 34.7025, longitude: 135.4959, category: 'station' } } });
    assert.deepEqual(r.body.post.location, { placeholder: '例示市駅', latitude: 34.7025, longitude: 135.4959, category: 'station', address: '', source: 'manual', sourceId: null, coordsHidden: false });
    assert.ok(nweb.db.prepare('SELECT updated_ts FROM memo WHERE uid = ?').get(p.id).updated_ts > 1);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { location: null } })).status, 403);
    r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { location: null } });
    assert.equal(r.body.post.location, null);
    const x = row(p.id);
    assert.equal(x.payload, '{"property":{},"tags":["x"]}');
    assert.equal(x.source, null);
  });
  test('迁移来的旧位置（没有附表行）：source = legacy，坐标照常返回', async () => {
    const p = (await mk(A, 'old')).body.post;
    nweb.db.prepare(`UPDATE memo SET payload = '{"property":{},"location":{"placeholder":"例示府例示市中央区例示町3丁目, 日本","latitude":34.7,"longitude":135.49}}' WHERE uid = ?`).run(p.id);
    const r = await B.req('GET', `/api/posts/${p.id}`);
    assert.deepEqual(r.body.post.location, { placeholder: '例示府例示市中央区例示町3丁目, 日本', latitude: 34.7, longitude: 135.49, category: 'other', address: '', source: 'legacy', sourceId: null, coordsHidden: false });
  });
});

describe('可见性', () => {
  test('仅显示地名（hideCoords）：作者看得到坐标；他人、管理员、匿名都拿不到坐标和 sourceId；名称、地址、分类照常', async () => {
    const pub = (await mk(A, 'hidden', { location: { ...UMEDA, hideCoords: true } })).body.post;
    const ws = (await mk(A, 'ws', { visibility: 'workspace', location: { ...UMEDA, hideCoords: true } })).body.post;
    const hidden = { placeholder: '例示駅', latitude: null, longitude: null, category: 'station', address: '例示市中央区例示街', source: 'osm', sourceId: null, coordsHidden: true };
    assert.deepEqual(pub.location, { ...UMEDA, coordsHidden: true }); // 作者（发帖响应）
    assert.deepEqual((await A.req('GET', `/api/posts/${pub.id}`)).body.post.location, { ...UMEDA, coordsHidden: true });
    assert.deepEqual((await B.req('GET', `/api/posts/${pub.id}`)).body.post.location, hidden);
    assert.deepEqual((await M.req('GET', `/api/posts/${pub.id}`)).body.post.location, hidden);
    assert.deepEqual((await anon.req('GET', `/api/public/posts/${pub.id}`)).body.post.location, hidden);
    assert.deepEqual((await anon.req('GET', '/api/public/posts')).body.items[0].location, hidden);
    assert.deepEqual((await B.req('GET', '/api/posts')).body.items.map((p) => p.location.latitude), [null, null]);
    assert.deepEqual((await M.req('GET', `/api/posts/${ws.id}`)).body.post.location, hidden);
    assert.equal((await anon.req('GET', `/api/public/posts/${ws.id}`)).status, 404);
    // 他人的响应里哪儿都没有坐标
    const all = JSON.stringify([(await B.req('GET', '/api/posts')).body, (await anon.req('GET', '/api/public/posts')).body]);
    assert.ok(!all.includes('34.70483') && !all.includes('135.49836') && !all.includes('123456789'));
  });
  test('没隐藏：公开动态的位置匿名可见（含坐标）；看不到动态就看不到位置', async () => {
    const pub = (await mk(A, 'pub', { location: UMEDA })).body.post;
    const priv = (await mk(A, 'priv', { visibility: 'private', location: UMEDA })).body.post;
    assert.deepEqual((await anon.req('GET', `/api/public/posts/${pub.id}`)).body.post.location, { ...UMEDA, coordsHidden: false });
    assert.deepEqual((await B.req('GET', `/api/posts/${pub.id}`)).body.post.location, { ...UMEDA, coordsHidden: false });
    assert.equal((await B.req('GET', `/api/posts/${priv.id}`)).status, 404);
    assert.equal((await M.req('GET', `/api/posts/${priv.id}`)).status, 404);
    // 切换为隐藏
    await A.req('PATCH', `/api/posts/${pub.id}`, { json: { location: { ...UMEDA, hideCoords: true } } });
    assert.equal((await anon.req('GET', `/api/public/posts/${pub.id}`)).body.post.location.latitude, null);
    assert.equal(row(pub.id).hide_coords, 1);
    // payload 里坐标照存（保持 Memos 兼容，作者自己还能看地图）
    assert.equal(decodeProto('MemoPayload', row(pub.id).payload).location.latitude, 34.70483);
  });
});

describe('评论、删除、开关、设置', () => {
  test('评论不能带位置：400 bad_location；评论的形状里没有 location', async () => {
    const p = (await mk(A, 'p')).body.post;
    const form = new FormData();
    form.set('content', 'c');
    form.set('location', JSON.stringify(UMEDA));
    assert.equal((await B.req('POST', `/api/posts/${p.id}/comments`, { form })).body.error.code, 'bad_location');
    const f2 = new FormData();
    f2.set('content', 'c');
    const c = await B.req('POST', `/api/posts/${p.id}/comments`, { form: f2 });
    assert.equal(c.status, 201);
    assert.equal('location' in c.body.comment, false);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}/comments/${c.body.comment.id}`, { json: { location: null } })).body.error.code, 'bad_request');
  });
  test('删除动态时附表行一起删', async () => {
    const p = (await mk(A, 'p', { location: UMEDA })).body.post;
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_memo_location').get().n, 1);
    assert.equal((await M.req('DELETE', `/api/posts/${p.id}`)).status, 200);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_memo_location').get().n, 0);
  });
  test('位置功能关闭：不能新加或改位置（400 location_disabled）；能去掉；已有位置照常返回', async () => {
    const p = (await mk(A, 'p', { location: UMEDA })).body.post;
    const q = (await mk(A, 'q', { location: UMEDA })).body.post;
    await M.req('PUT', '/api/admin/geo', { json: { enabled: false } });
    assert.equal((await mk(A, 'x', { location: UMEDA })).body.error.code, 'location_disabled');
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { location: UMEDA } })).body.error.code, 'location_disabled');
    assert.deepEqual((await B.req('GET', `/api/posts/${p.id}`)).body.post.location, { ...UMEDA, coordsHidden: false });
    assert.equal((await A.req('PATCH', `/api/posts/${q.id}`, { json: { location: null } })).body.post.location, null);
    assert.equal((await mk(A, '没位置的照常发')).status, 201);
  });
  test('位置功能 env 为 off 时同样拒绝新加', async () => {
    const off = makeNweb({ geoEnv: { NWEB_GEO_PROVIDER: 'off' } });
    try {
      await off.addUser({ username: 'zed', password: 'zed-password-1' });
      const z = await login(off, 'zed', 'zed-password-1');
      const form = new FormData();
      form.set('content', 'x');
      form.set('location', JSON.stringify(UMEDA));
      assert.equal((await z.req('POST', '/api/posts', { form })).body.error.code, 'location_disabled');
    } finally { off.cleanup(); }
  });
  test('用户设置：location_suggest 默认关、location_map_app 默认 auto；只认合法值', async () => {
    let s = (await A.req('GET', '/api/settings')).body.settings;
    assert.deepEqual([s.location_suggest, s.location_map_app], [false, 'auto']);
    assert.equal((await A.req('PUT', '/api/settings', { json: { location_suggest: true, location_map_app: 'apple' } })).status, 200);
    assert.equal((await A.req('PUT', '/api/settings', { json: { location_map_app: 'bing' } })).body.error.code, 'bad_setting');
    assert.equal((await A.req('PUT', '/api/settings', { json: { location_suggest: 'yes' } })).body.error.code, 'bad_setting');
    s = (await A.req('GET', '/api/settings')).body.settings;
    assert.deepEqual([s.location_suggest, s.location_map_app], [true, 'apple']);
  });
});
