import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

test('人物列表可翻过 only 空页，数量和头像不泄露路径', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.addPerson(t.fam.dad, { name: 'visible' });
    const hidden = t.im.addPerson(t.fam.dad, { name: 'hidden', isHidden: true, assets: [t.fam.dadFav] });
    const first = await dad.req('GET', '/api/photos/people?hidden=only&limit=1');
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.items, []);
    assert.ok(first.body.nextCursor);
    assert.ok(!Buffer.from(first.body.nextCursor.split('.')[0], 'base64url').toString().includes(t.im.url));
    const second = await dad.req('GET', `/api/photos/people?hidden=only&limit=1&cursor=${first.body.nextCursor}`);
    assert.equal(second.body.items[0].id, hidden.id);
    assert.equal(second.body.items[0].count, 1);
    assert.ok(!JSON.stringify(second.body).includes('thumbnailPath'));
    assert.equal(second.body.nextCursor, null);
  } finally { await t.teardown(); }
});

test('人物详情与修改校验生日并返回新名字', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { name: 'before' });
    const detail = await dad.req('GET', `/api/photos/people/${p.id}`);
    assert.equal(detail.body.name, 'before');
    const invalid = await dad.req('PATCH', `/api/photos/people/${p.id}`, { json: { birthDate: '2026-02-30' } });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.error.field, 'birthDate');
    const changed = await dad.req('PATCH', `/api/photos/people/${p.id}`, { json: { name: ' after ', birthDate: '1900-01-01' } });
    assert.equal(changed.body.name, 'after');
    assert.equal(changed.body.birthDate, '1900-01-01');
  } finally { await t.teardown(); }
});

test('人脸归一化、隐藏过滤，伙伴照片不请求人脸', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const p = t.im.addPerson(t.fam.dad, { name: 'baby' });
    const hidden = t.im.addPerson(t.fam.dad, { isHidden: true });
    t.im.addFace(t.fam.dadFav, { person: p, imageWidth: 100, imageHeight: 200, boundingBoxX1: 25, boundingBoxX2: 90, boundingBoxY1: 50, boundingBoxY2: 300 });
    t.im.addFace(t.fam.dadFav, { person: hidden });
    const result = await dad.req('GET', `/api/photos/${t.fam.dadFav.id}/faces`);
    assert.equal(result.status, 200);
    assert.equal(result.body.faces.length, 1);
    assert.deepEqual(result.body.faces[0].box, { x1: 0.25, y1: 0.25, x2: 0.9, y2: 1 });
    t.im.resetRequests();
    const partner = await dad.req('GET', `/api/photos/${t.fam.momA.id}/faces`);
    assert.deepEqual(partner.body.faces, []);
    assert.equal(t.im.count('/faces'), 0);
  } finally { await t.teardown(); }
});

test('地图丢弃非法坐标并缓存弱 ETag', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    t.im.state.mapMarkersOverride = [{ id: 'one', lat: 35.123456, lon: 139.765432 }, { id: 'bad', lat: 91, lon: 0 }];
    const r = await dad.req('GET', '/api/photos/map/markers');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { items: [{ id: 'one', ownerId: t.fam.dad.id, lat: 35.12346, lng: 139.76543, city: null, state: null, country: null }], total: 1, truncated: false, owners: [{ id: t.fam.dad.id, name: 'dad', mine: true }] });
    const again = await dad.req('GET', '/api/photos/map/markers', { headers: { 'if-none-match': r.headers.get('etag') } });
    assert.equal(again.status, 304);
    assert.equal(t.im.count('/map/markers'), 2);
  } finally { await t.teardown(); }
});

test('人物时间线保留人物和类型筛选，并按请求并入伙伴', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { assets: [t.fam.dadFav, t.fam.dadVideo] });
    const r = await dad.req('GET', `/api/photos/timeline?personId=${p.id}&kind=video&partners=1`);
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 1);
    const bucket = await dad.req('GET', `/api/photos/timeline/2026-11-01?personId=${p.id}&kind=video&partners=1`);
    assert.deepEqual(bucket.body.items.map(x => x.id), [t.fam.dadVideo.id]);
    assert.ok(t.im.state.requests.filter(x => x.path.startsWith('/timeline/')).every(x => x.query.withPartners === 'true'));
  } finally { await t.teardown(); }
});

test('人物时间线后路使用 metadata filter，bbox 后路拒绝', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, { assets: [t.fam.dadFav] });
    t.im.state.timelineGone = true;
    const r = await dad.req('GET', `/api/photos/timeline?personId=${p.id}`);
    assert.equal(r.status, 200);
    assert.equal(r.body.total, 1);
    const search = t.im.state.requests.find(x => x.path === '/search/metadata');
    assert.deepEqual(search.body.filter.personIds.any, [p.id]);
    assert.equal((await dad.req('GET', '/api/photos/timeline?bbox=130,30,140,40')).status, 404);
  } finally { await t.teardown(); }
});

test('人物头像可按版本 304', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const p = t.im.addPerson(t.fam.dad, {});
    const detail = await dad.req('GET', `/api/photos/people/${p.id}`);
    const first = await t.raw(dad, detail.body.thumb);
    assert.equal(first.res.status, 200);
    assert.match(first.res.headers.get('content-type'), /^image\//);
    t.im.resetRequests();
    const second = await t.raw(dad, detail.body.thumb, { 'if-none-match': first.res.headers.get('etag') });
    assert.equal(second.res.status, 304);
    assert.equal(t.im.count('/people'), 0);
  } finally { await t.teardown(); }
});

test('照片详情的人物过滤隐藏且伙伴为 null', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const p = t.im.addPerson(t.fam.dad, { name: 'baby', assets: [t.fam.dadFav] });
    t.im.addPerson(t.fam.dad, { isHidden: true, assets: [t.fam.dadFav] });
    const own = await dad.req('GET', `/api/photos/${t.fam.dadFav.id}`);
    assert.deepEqual(own.body.people.map(x => x.id), [p.id]);
    const other = await dad.req('GET', `/api/photos/${t.fam.momA.id}`);
    assert.equal(other.body.people, null);
  } finally { await t.teardown(); }
});

test('地图响应支持 gzip', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const res = await t.raw(dad, '/api/photos/map/markers', { 'accept-encoding': 'gzip' });
    assert.equal(res.res.headers.get('content-encoding'), 'gzip');
  } finally { await t.teardown(); }
});

test('人物和地图能力按成员的绑定权限开启', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const f = (await dad.req('GET', '/api/media/config')).body.photos.features;
    assert.deepEqual([f.people, f.peopleEdit, f.faces, f.map], [true, true, true, true]);
  } finally { await t.teardown(); }
});
