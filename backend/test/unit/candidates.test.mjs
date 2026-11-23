// T-056：候选卡存取、用户隔离、到期和通知偏好。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from './helpers.mjs';
import { CandidateStoreError } from '../../src/store/candidates.mjs';

let nweb;
let alice;
let bob;
let A;
let B;
let clock;

beforeEach(async () => {
  clock = { t: 1_800_000_000_000 };
  nweb = makeNweb({ now: () => clock.t });
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  bob = await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
});

afterEach(() => nweb.cleanup());

const candidate = (id, extra = {}) => ({
  id,
  title: `标题 ${id}`,
  draft: `草稿 ${id}`,
  imageUrl: `/api/candidate-images/${id}.png`,
  ...extra,
});

describe('候选卡', () => {
  test('写入只保留服务器字段，默认两天到期，列表最多两张且用户隔离', async () => {
    nweb.store.candidates.put(alice.id, candidate('shared'));
    nweb.store.candidates.put(alice.id, candidate('newer'));
    nweb.store.candidates.put(bob.id, candidate('shared', { title: 'Bob 的卡' }));

    const list = (await A.req('GET', '/api/candidates')).body.candidates;
    assert.equal(list.length, 2);
    assert.ok(list.every((x) => Object.keys(x).sort().join(',') === 'draft,expiresAt,id,imageUrl,title'));
    assert.equal(list.find((x) => x.id === 'shared').title, '标题 shared');
    assert.equal(list.find((x) => x.id === 'shared').expiresAt, clock.t + 2 * 24 * 60 * 60 * 1000);
    assert.deepEqual((await B.req('GET', '/api/candidates')).body.candidates.map((x) => x.title), ['Bob 的卡']);
  });

  test('到期不返回；不发和已发布都幂等且不再出现', async () => {
    nweb.store.candidates.put(alice.id, candidate('short', { expiresAt: clock.t + 100 }));
    nweb.store.candidates.put(alice.id, candidate('dismiss'));
    nweb.store.candidates.put(alice.id, candidate('publish'));
    clock.t += 101;
    assert.deepEqual((await A.req('GET', '/api/candidates')).body.candidates.map((x) => x.id).sort(), ['dismiss', 'publish']);

    // 过期卡仍可以迟到标记；同一 id 的第二次写入不会恢复已处理状态。
    assert.equal((await A.req('POST', '/api/candidates/short/mark', { json: { action: 'dismissed' } })).status, 200);
    assert.equal((await A.req('POST', '/api/candidates/dismiss/mark', { json: { action: 'dismissed' } })).status, 200);
    assert.equal((await A.req('POST', '/api/candidates/dismiss/mark', { json: { action: 'published' } })).status, 200);
    assert.equal((await A.req('POST', '/api/candidates/publish/mark', { json: { action: 'published' } })).status, 200);
    nweb.store.candidates.put(alice.id, candidate('dismiss', { title: '重试生成' }));
    assert.deepEqual((await A.req('GET', '/api/candidates')).body, { candidates: [] });
  });

  test('跨用户标记找不到；写入拒绝外链和超过两天的过期时间', async () => {
    nweb.store.candidates.put(bob.id, candidate('only-bob'));
    assert.equal((await A.req('POST', '/api/candidates/only-bob/mark', { json: { action: 'dismissed' } })).status, 404);
    assert.throws(() => nweb.store.candidates.put(alice.id, candidate('external', { imageUrl: 'https://example.test/x.png' })), CandidateStoreError);
    assert.throws(() => nweb.store.candidates.put(alice.id, candidate('too-long', { expiresAt: clock.t + 2 * 24 * 60 * 60 * 1000 + 1 })), CandidateStoreError);
  });
});

describe('候选相关通知偏好', () => {
  test('默认值、部分修改、时间窗口校验与用户隔离', async () => {
    const defaults = { health: true, sora: true, upload: true, startMinute: 1200, endMinute: 1440 };
    assert.deepEqual((await A.req('GET', '/api/settings/notifications')).body, defaults);
    assert.deepEqual((await A.req('PATCH', '/api/settings/notifications', { json: { health: false, startMinute: 60 } })).body,
      { ...defaults, health: false, startMinute: 60 });
    assert.equal((await A.req('PATCH', '/api/settings/notifications', { json: { endMinute: 30 } })).status, 400);
    assert.deepEqual((await A.req('GET', '/api/settings/notifications')).body, { ...defaults, health: false, startMinute: 60 });
    assert.equal((await A.req('PATCH', '/api/settings/notifications', { json: { upload: 'yes' } })).status, 400);
    assert.deepEqual((await B.req('GET', '/api/settings/notifications')).body, defaults);
  });
});

