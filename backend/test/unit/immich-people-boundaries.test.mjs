import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

async function fixture(run, options = {}) {
  const t = await setupImmich(options);
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await run(t, dad);
    t.assertNoSecrets();
  } finally {
    await t.teardown();
  }
}

test('人物时间线的上游 400 映射 person_not_found', async () => {
  const options = { nwebOpts: { mediaFetch: async (url, opts) => {
    if (new URL(url).pathname.startsWith('/api/timeline/')) {
      return new Response('{}', { status: 400 });
    }
    return fetch(url, opts);
  } } };
  await fixture(async (t, dad) => {
    const p = t.im.addPerson(t.fam.dad);
    for (const path of ['/api/photos/timeline', '/api/photos/timeline/2026-11-01']) {
      const res = await dad.req('GET', `${path}?personId=${p.id}`);
      assert.equal(res.status, 404);
      assert.equal(res.body.error.code, 'person_not_found');
    }
  }, options);
});

test('服务器关闭人物和地图时接口及两个时间线入口均不可用', async () => {
  await fixture(async (t, dad) => {
    const person = t.im.addPerson(t.fam.dad);
    t.im.state.features.facialRecognition = false;
    t.im.state.features.map = false;
    await t.connect();
    for (const path of [
      '/api/photos/people', `/api/photos/people/${person.id}`,
      `/api/photos/people/${person.id}/thumb?v=x`,
      `/api/photos/${t.fam.dadFav.id}/faces`, '/api/photos/map/markers',
      `/api/photos/timeline?personId=${person.id}`,
      `/api/photos/timeline/2026-11-01?personId=${person.id}`,
      '/api/photos/timeline?bbox=139,35,140,36',
      '/api/photos/timeline/2026-11-01?bbox=139,35,140,36',
    ]) {
      const response = await dad.req('GET', path);
      assert.equal(response.status, 404, path);
      assert.equal(response.body.error.code, 'feature_unavailable', path);
    }
    assert.equal((await dad.req('GET', `/api/photos/${t.fam.dadFav.id}`)).body.people, null);
  });
});

test('人脸和地图缓存五分钟后更新，同参数命中不请求上游', async () => {
  let now = Date.now();
  await fixture(async (t, dad) => {
    const p = t.im.addPerson(t.fam.dad);
    t.im.addFace(t.fam.dadFav, { person: p });
    const path = `/api/photos/${t.fam.dadFav.id}/faces`;
    await dad.req('GET', path);
    await dad.req('GET', '/api/photos/map/markers');
    await dad.req('GET', path);
    await dad.req('GET', '/api/photos/map/markers');
    assert.equal(t.im.count('/faces'), 1);
    assert.equal(t.im.count('/map/markers'), 2);
    now += 300001;
    await dad.req('GET', path);
    await dad.req('GET', '/api/photos/map/markers');
    assert.equal(t.im.count('/faces'), 2);
    assert.equal(t.im.count('/map/markers'), 4);
  }, { nwebOpts: { now: () => now } });
});

test('bbox 保留获准伙伴照片且带 personId 时隐藏人物仍可查', async () => {
  await fixture(async (t, dad) => {
    await t.grantFamilyLibrary();
    const partner = t.im.addAsset(t.fam.mom, { latitude: 35.5, longitude: 139.5 });
    const bbox = await dad.req('GET', '/api/photos/timeline/2026-11-01?bbox=139,35,140,36&partners=1');
    assert.ok(bbox.body.items.some(item => item.id === partner.id));
    const person = t.im.addPerson(t.fam.dad, { isHidden: true, assets: [t.fam.dadFav] });
    const response = await dad.req('GET', `/api/photos/timeline?personId=${person.id}`);
    assert.equal(response.status, 200);
    assert.equal(response.body.total, 1);
    const other = t.im.addPerson(t.fam.mom);
    const forbidden = await dad.req('GET', `/api/photos/timeline?personId=${other.id}`);
    assert.equal(forbidden.body.error.code, 'person_not_found');
  });
});

test('人物后路分页有两百页上限，重复游标立即停止', async () => {
  let mode = 'loop';
  let calls = 0;
  const options = { nwebOpts: { mediaFetch: async (url, opts) => {
    if (new URL(url).pathname === '/api/search/metadata') {
      calls++;
      return Response.json({ assets: { items: [], nextCursor: mode === 'loop' ? 'same' : String(calls) } });
    }
    return fetch(url, opts);
  } } };
  await fixture(async (t, dad) => {
    t.im.state.timelineGone = true;
    const one = t.im.addPerson(t.fam.dad);
    const first = await dad.req('GET', `/api/photos/timeline?personId=${one.id}`);
    assert.equal(first.body.error.code, 'feature_unavailable');
    assert.equal(calls, 2);
    mode = 'endless';
    calls = 0;
    const two = t.im.addPerson(t.fam.dad);
    const second = await dad.req('GET', `/api/photos/timeline?personId=${two.id}`);
    assert.equal(second.body.error.code, 'feature_unavailable');
    assert.equal(calls, 200);
  }, options);
});

test('人物后路按多页取全并按月份及升序返回', async () => {
  let calls = 0;
  let assets;
  const options = { nwebOpts: { mediaFetch: async (url, opts) => {
    if (new URL(url).pathname === '/api/search/metadata') {
      const body = JSON.parse(opts.body);
      calls++;
      assert.ok(body.filter.personIds.any.length === 1);
      const page = body.cursor ? 1 : 0;
      return Response.json({ assets: { items: [assets[page]], nextCursor: page ? null : 'next' } });
    }
    return fetch(url, opts);
  } } };
  await fixture(async (t, dad) => {
    assets = [];
    for (const id of [t.fam.dadFav.id, t.fam.dadSep.id]) {
      const res = await fetch(`${t.im.url}/api/assets/${id}`, {
        headers: { 'x-api-key': t.im.issueKey(t.fam.dad, { permissions: ['all'] }).secret },
      });
      assets.push(await res.json());
    }
    const p = t.im.addPerson(t.fam.dad, { assets: [t.fam.dadFav, t.fam.dadSep] });
    t.im.state.timelineGone = true;
    const timeline = await dad.req('GET', `/api/photos/timeline?personId=${p.id}&order=asc`);
    assert.equal(timeline.status, 200);
    assert.equal(timeline.body.total, 2);
    assert.deepEqual(timeline.body.buckets.map(b => b.key), ['2026-09-01', '2026-11-01']);
    const bucket = await dad.req('GET', `/api/photos/timeline/2026-11-01?personId=${p.id}&order=asc`);
    assert.equal(bucket.body.items[0].id, t.fam.dadFav.id);
    assert.equal(typeof bucket.body.items[0].tzOffsetHours, 'number');
    assert.equal(calls, 2);
  }, options);
});
