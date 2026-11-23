// 共享 Sora 候选：一组真实共同草稿、参与者 ACL、重跑/并发去重与发布收卡。

import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from './helpers.mjs';

let nweb;
let alice;
let bob;
let child;
let outsider;
let A;
let B;
let C;
let O;
let clock;

beforeEach(async () => {
  clock = { t: 1_900_000_000_000 };
  nweb = makeNweb({ now: () => clock.t });
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  bob = await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  child = await nweb.addUser({ username: 'child', password: 'child-password-1' });
  outsider = await nweb.addUser({ username: 'outsider', password: 'outsider-password-1' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
  C = await login(nweb, 'child', 'child-password-1');
  O = await login(nweb, 'outsider', 'outsider-password-1');
});

afterEach(() => nweb.cleanup());

const shared = (extra = {}) => ({
  id: 'trip-card',
  groupId: 'trip-2026-11-20',
  title: '周末照片',
  draft: '这趟周末很适合记下来。',
  uploaderIds: [alice.id, bob.id],
  participantIds: [alice.id, bob.id, child.id],
  libraryMedia: [{ provider: 'immich', id: 'asset-a', type: 'photo', serverId: 'test' }],
  ...extra,
});

test('同组只有一份真实共同草稿；参与者能看照片，组外不能看候选或草稿', async () => {
  const first = nweb.store.candidates.put(alice.id, shared());
  assert.equal(first.notifyUserIds.join(','), [alice.id, bob.id].join(','));
  assert.ok(first.draftPostId);
  assert.equal(nweb.store.candidates.isSharedDraft(first.draftPostId), true);
  assert.equal(nweb.store.candidates.isSharedDraft('not-a-draft'), false);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 1);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_candidate WHERE group_id=?').get('trip-2026-11-20').n, 3);

  for (const [client, expected] of [[A, true], [B, true], [C, true], [O, false]]) {
    const result = await client.req('GET', '/api/candidates');
    assert.equal(result.status, 200);
    assert.equal(result.body.candidates.length > 0, expected);
  }
  const post = await C.req('GET', `/api/posts/${encodeURIComponent(first.draftPostId)}`);
  assert.equal(post.status, 200);
  assert.equal(post.body.post.draft, true);
  assert.equal(post.body.post.libraryMedia.length, 1);
  const card = (await C.req('GET', '/api/candidates')).body.candidates[0];
  assert.equal(card.draftPostId, first.draftPostId);
  assert.match(card.imageUrl, new RegExp(`/api/posts/${first.draftPostId}/media/.+thumbnail=true`));
  const hidden = await O.req('GET', `/api/posts/${encodeURIComponent(first.draftPostId)}`);
  assert.equal(hidden.status, 404);
});

test('重跑保留编辑正文、不过期、不重复通知；dismiss 只收起当前人的卡', async () => {
  const first = nweb.store.candidates.put(alice.id, shared());
  nweb.store.memos.update(first.draftPostId, { content: '家人改过的正文。' }, { editorId: alice.id, draft: true });
  const second = nweb.store.candidates.put(alice.id, shared({ draft: '生成器重跑的旧正文。' }));
  assert.equal(second.draft, '家人改过的正文。');
  assert.deepEqual(second.notifyUserIds, []);
  assert.equal(second.draftPostId, first.draftPostId);

  assert.equal((await B.req('POST', '/api/candidates/trip-card/mark', { json: { action: 'dismissed' } })).status, 200);
  assert.deepEqual((await B.req('GET', '/api/candidates')).body.candidates, []);
  assert.equal((await A.req('GET', '/api/candidates')).body.candidates.length, 1);
  const third = nweb.store.candidates.put(alice.id, shared());
  assert.deepEqual(third.notifyUserIds, []);
  assert.deepEqual((await B.req('GET', '/api/candidates')).body.candidates, []);
});

test('发布前 mark 不收卡；真实 draft=false 后任一参与者发布使全组卡幂等收起', async () => {
  const first = nweb.store.candidates.put(alice.id, shared());
  assert.equal((await A.req('POST', '/api/candidates/trip-card/mark', { json: { action: 'published' } })).status, 409);
  nweb.store.memos.update(first.draftPostId, { visibility: 'workspace' }, { editorId: alice.id, draft: false });
  assert.deepEqual((await A.req('GET', '/api/candidates')).body.candidates, []);
  assert.deepEqual((await B.req('GET', '/api/candidates')).body.candidates, []);
  assert.equal((await B.req('POST', '/api/candidates/trip-card/mark', { json: { action: 'published', postId: first.draftPostId } })).status, 200);
  assert.equal((await A.req('POST', '/api/candidates/trip-card/mark', { json: { action: 'published' } })).status, 200);
  assert.equal(nweb.db.prepare("SELECT count(*) AS n FROM nweb_candidate WHERE group_id=? AND state='published'").get('trip-2026-11-20').n, 3);
});

test('两次重跑在同一连接串行化，不会产生第二份草稿或第二组通知', () => {
  const first = nweb.store.candidates.put(alice.id, shared());
  const a = nweb.store.candidates.put(alice.id, shared());
  const b = nweb.store.candidates.put(alice.id, shared());
  assert.equal(a.draftPostId, first.draftPostId);
  assert.equal(b.draftPostId, first.draftPostId);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 1);
  assert.deepEqual(a.notifyUserIds, []);
  assert.deepEqual(b.notifyUserIds, []);
});

test('不同归组键但命中同一来源照片时复用旧草稿；新成员补授权，手动移除者不复权', async () => {
  const first = nweb.store.candidates.put(alice.id, shared({ id: 'trip-a', groupId: 'trip-a', participantIds: [alice.id, bob.id], uploaderIds: [alice.id, bob.id] }));
  nweb.store.coedit.setParticipants(first.draftPostId, [alice.id]);
  const second = nweb.store.candidates.put(alice.id, shared({
    id: 'trip-b', groupId: 'trip-b', participantIds: [alice.id, bob.id, child.id], uploaderIds: [alice.id, child.id],
  }));
  assert.equal(second.draftPostId, first.draftPostId);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 1);
  assert.deepEqual(second.notifyUserIds, [child.id]);
  assert.equal((await C.req('GET', '/api/candidates')).body.candidates.length, 1);
  assert.deepEqual((await B.req('GET', '/api/candidates')).body.candidates, []);
  assert.deepEqual((await nweb.store.candidates.put(alice.id, shared({ id: 'trip-b', groupId: 'trip-b' }))).notifyUserIds, []);
});

test('不发后的同组重跑不抛错，也不挡住不同照片的新组', async () => {
  const first = nweb.store.candidates.put(alice.id, shared({ id: 'old', groupId: 'old' }));
  assert.equal((await B.req('POST', '/api/candidates/old/mark', { json: { action: 'dismissed' } })).status, 200);
  assert.doesNotThrow(() => nweb.store.candidates.put(alice.id, shared({ id: 'old', groupId: 'old' })));
  assert.doesNotThrow(() => nweb.store.candidates.put(bob.id, shared({ id: 'old', groupId: 'old' })));
  const next = nweb.store.candidates.put(alice.id, shared({
    id: 'new', groupId: 'new', libraryMedia: [{ provider: 'immich', id: 'asset-b', type: 'photo', serverId: 'test' }],
  }));
  assert.notEqual(next.draftPostId, first.draftPostId);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 2);
});

test('手工后来加进旧草稿的照片不成为跨组复用锚点', () => {
  const first = nweb.store.candidates.put(alice.id, shared({ id: 'rev1', groupId: 'rev1' }));
  nweb.store.memos.update(first.draftPostId, {
    libraryMedia: [
      { provider: 'immich', id: 'asset-a', type: 'photo', serverId: 'test' },
      { provider: 'immich', id: 'asset-later', type: 'photo', serverId: 'test' },
    ],
  }, { editorId: alice.id, draft: true });
  const second = nweb.store.candidates.put(alice.id, shared({
    id: 'later-group', groupId: 'later-group', libraryMedia: [{ provider: 'immich', id: 'asset-later', type: 'photo', serverId: 'test' }],
  }));
  assert.notEqual(second.draftPostId, first.draftPostId);
  assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM memo').get().n, 2);
});

test('被摄者随后补传照片时，只给这位新上传者领取一次通知', () => {
  nweb.store.candidates.put(alice.id, shared());
  const later = shared({ uploaderIds: [alice.id, bob.id, child.id] });
  assert.deepEqual(nweb.store.candidates.put(alice.id, later).notifyUserIds, [child.id]);
  assert.deepEqual(nweb.store.candidates.put(alice.id, later).notifyUserIds, []);
});

test('满额成员次日可领自己的 48 小时卡；中途撤回的草稿权限不会恢复', () => {
  const put = (id, members, kind) => nweb.store.candidates.put(alice.id, shared({
    id, groupId: id, kind, uploaderIds: [alice.id], participantIds: members,
    libraryMedia: [{ provider: 'immich', id: 'photo-' + id, type: 'photo', serverId: 'test' }],
  }));
  // 当天升级前已经领过的两张共享卡也计入名额。
  put('before-1', [alice.id, bob.id]);
  put('before-2', [alice.id, bob.id]);
  const first = put('later', [alice.id, bob.id, child.id], 'outing');
  assert.equal(first.cards, 1);
  assert.equal(nweb.store.candidates.list(child.id)[0].draftPostId, first.draftPostId);
  assert.deepEqual(first.notifyUserIds, []);
  nweb.store.coedit.setParticipants(first.draftPostId, [alice.id, child.id]);

  clock.t += 86400000;
  const second = put('later', [alice.id, bob.id, child.id], 'outing');
  assert.equal(second.created, false);
  assert.equal(second.cards, 1);
  assert.deepEqual(second.notifyUserIds, [alice.id]);
  assert.equal(nweb.store.candidates.get(alice.id, second.id).expiresAt, clock.t + 2 * 86400000);
  assert.equal(nweb.store.candidates.get(bob.id, second.id), null);
  assert.deepEqual(nweb.store.coedit.config(first.draftPostId).participants, [alice.id, child.id]);
});

test('不发会同时收起本人另一张同类卡，深链和列表都遵循静默期', () => {
  const put = (id, kind) => nweb.store.candidates.put(alice.id, shared({
    id, groupId: id, kind, libraryMedia: [{ provider: 'immich', id, type: 'photo', serverId: 'test' }],
  }));
  put('meal-first', 'meal');
  clock.t++;
  put('meal-second', 'meal');
  assert.deepEqual(nweb.store.candidates.list(alice.id).map(card => card.id), ['meal-first', 'meal-second']);
  nweb.store.candidates.mark(alice.id, 'meal-first', 'dismissed');
  assert.deepEqual(nweb.store.candidates.list(alice.id), []);
  assert.equal(nweb.store.candidates.get(alice.id, 'meal-second'), null);
  assert.equal(nweb.store.candidates.list(bob.id).length, 2);
  clock.t += 86400000;
  assert.equal(put('trip-next', 'trip').cards, 3);
  assert.equal(put('meal-next', 'meal').cards, 2);
  assert.equal(nweb.store.candidates.get(alice.id, 'meal-next'), null);
});
