import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { createImmichSource } from '../../src/media/immich.mjs';

test('旧时间线和网格保留具体中文错误并补 field', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    for (const path of ['/api/photos/timeline', '/api/photos']) {
      for (const [field, message] of [
        ['kind', 'kind 只能是 all、photo 或 video'],
        ['order', 'order 只能是 desc 或 asc'],
        ['fav', 'fav 只能是 1 或 0'],
        ['partners', 'partners 只能是 1 或 0']
      ]) {
        const r = await dad.req('GET', `${path}?${field}=bad`);
        assert.equal(r.status, 400);
        assert.deepEqual(r.body.error, { code: 'bad_request', message, field });
      }
    }
    const r = await dad.req('GET', '/api/photos/timeline/bad');
    assert.equal(r.status, 400);
    assert.deepEqual(r.body.error, { code: 'bad_request', message: '桶的写法是那个月的第一天，例如 2026-11-01', field: 'key' });
  } finally {
    await t.teardown();
  }
});

test('地图接受常见带时区 ISO 时间并统一为 UTC，等价筛选复用缓存', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const dates = [
      '2024-02-29T00:00Z',
      '2024-02-29T00:00:00Z',
      '2024-02-29T00:00:00.000Z',
      '2024-02-29T09:00+09:00',
      '2024-02-28T19:00:00-05:00'
    ];
    const count = () => t.im.state.requests.filter(r => r.path === '/map/markers').length;
    const before = count();
    for (const date of dates) {
      const query = new URLSearchParams({ takenAfter: date, takenBefore: date });
      const r = await dad.req('GET', `/api/photos/map/markers?${query}`);
      assert.equal(r.status, 200, date);
    }
    const requests = t.im.state.requests.filter(r => r.path === '/map/markers');
    assert.equal(count() - before, 1);
    assert.equal(requests.at(-1).query.fileCreatedAfter, '2024-02-29T00:00:00.000Z');
    assert.equal(requests.at(-1).query.fileCreatedBefore, '2024-02-29T00:00:00.000Z');
    for (const date of ['2024-02-30T00:00Z', '2024-02-29T24:00Z', '2024-02-29T00:60Z', '2024-02-29T00:00+24:00', '2024-02-29T00:00+09:60']) {
      const r = await dad.req('GET', `/api/photos/map/markers?${new URLSearchParams({ takenBefore: date })}`);
      assert.equal(r.status, 400, date);
      assert.equal(r.body.error.field, 'takenBefore');
    }
    const r = await dad.req('GET', `/api/photos/map/markers?${new URLSearchParams({ takenAfter: '2024-02-29T01:00Z', takenBefore: '2024-02-29T09:00+09:00' })}`);
    assert.equal(r.status, 400);
    assert.equal(r.body.error.field, 'takenBefore');
  } finally {
    await t.teardown();
  }
});

test('人物上游空响应仍返回空列表和零计数', async () => {
  const t = await setupImmich({ nwebOpts: {
    mediaFetch: async (url, opts) => new URL(url).pathname === '/api/people'
      ? Response.json(null) : fetch(url, opts)
  } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const r = await dad.req('GET', '/api/photos/people');
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { items: [], total: 0, hidden: 0, nextCursor: null });
  } finally {
    await t.teardown();
  }
});

test('faces 适配器拒绝非法 id 且不请求上游', async () => {
  let calls = 0;
  const source = createImmichSource({ baseUrl: 'http://immich.test', guard: { check: async () => {} }, fetchImpl: async () => {
    calls++;
    return Response.json([]);
  } });
  for (const id of ['', 'bad/id', undefined]) {
    await assert.rejects(source.faces({ apiKey: 'test-only-key' }, id), { kind: 'not_found' });
  }
  assert.equal(calls, 0);
});
