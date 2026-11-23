import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, post, browser, PNG } from './helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

let n, a, b, A, B;
beforeEach(async () => {
  n = makeNweb();
  a = await n.addUser({ username: 'alice', password: 'alice-password-1' });
  b = await n.addUser({ username: 'bob', password: 'bob-password-1' });
  A = await login(n, 'alice', 'alice-password-1');
  B = await login(n, 'bob', 'bob-password-1');
});
afterEach(() => n.cleanup());

const upload = (who) => n.store.attachments.create({ creatorId: who.id, filename: 'p.png', type: 'image/png', bytes: PNG, template: 'assets/{uuid}_{filename}', storageType: 'DATABASE' }).uid;
const add = (client, id, att, opts = {}) => client.req('POST', `/api/posts/${id}/media`, { json: { add: [{ source: 'attachment', id: att }], ...opts } });

test('新建动态的 multipart participants 按用户 id 落库并立即授予共同编辑权', async () => {
  const f = new FormData();
  f.set('content', '带参与者的新动态');
  f.set('visibility', 'workspace');
  f.set('participants', JSON.stringify([b.id]));
  const created = await A.req('POST', '/api/posts', { form: f });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const p = created.body.post;
  assert.deepEqual(p.participants.map((user) => user.id), [b.id]);
  assert.deepEqual(n.store.coedit.config(p.id).participants, [b.id]);
  assert.equal((await B.req('GET', `/api/posts/${p.id}`)).status, 200);
  assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '参与者已可编辑', baseRev: p.rev } })).status, 200);
});

test('家人媒体增减合并、可去掉作者照片、恢复附件且不抢别人的附件', async () => {
  const x = upload(a), y = upload(b), z = upload(b);
  const p = (await post(A, '文字', { attachmentIds: [x] })).body.post;
  authorizeParticipants(n, p.id, b);
  const first = await add(B, p.id, y, { baseRev: 1 });
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.post.attachments.find((m) => m.id === y).addedBy, b.id);
  assert.equal((await add(B, p.id, z, { baseRev: 1 })).status, 200);
  assert.equal((await B.req('DELETE', `/api/posts/${p.id}/media/${x}`)).status, 200);
  assert.equal((await B.req('DELETE', `/api/posts/${p.id}/media/${y}`, { json: { baseRev: 1 } })).status, 200);
  const current = (await A.req('GET', `/api/posts/${p.id}`)).body.post;
  assert.deepEqual(new Set(current.attachments.map((m) => m.id)), new Set([z]));
  const restored = await A.req('POST', `/api/posts/${p.id}/revisions/3/restore`, { json: { baseRev: current.rev } });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.deepEqual(new Set(restored.body.post.attachments.map((m) => m.id)), new Set([x, y, z]));
  assert.equal(restored.body.skippedWithdrawnCount, undefined);
  const foreign = upload(a);
  assert.equal((await add(B, p.id, foreign)).status, 400);
});

test('公开加图无需确认；私密、归档、移除参与者和非家人拒绝', async () => {
  const y = upload(b);
  const pub = (await post(A, '公开', { visibility: 'public' })).body.post;
  authorizeParticipants(n, pub.id, b);
  assert.equal((await add(B, pub.id, y)).status, 200);
  const priv = (await post(A, '私密', { visibility: 'private' })).body.post;
  assert.equal((await add(B, priv.id, upload(b))).status, 404);
  const removed = await A.req('DELETE', `/api/posts/${pub.id}/participants/${b.id}`, { json: { baseRev: n.store.coedit.info(pub.id).rev } });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal((await add(B, pub.id, upload(b), { confirmPublic: true })).status, 403);
  n.setUser(b.id, { role: 'GUEST' });
  assert.equal((await B.req('PATCH', `/api/posts/${pub.id}`, { json: { content: '越权', baseRev: 1 } })).status, 403);
  assert.equal((await browser(n).req('POST', `/api/posts/${pub.id}/media`, { json: { add: [] } })).status, 401);
  n.setUser(b.id, { role: 'USER' });
  await A.req('PUT', `/api/posts/${pub.id}/archive`, { json: { archived: true } });
  assert.equal((await add(B, pub.id, upload(b), { confirmPublic: true })).status, 404);
});

test('家人不能更改受限字段，正文并发返回两边内容；允许媒体并发后的正文保存', async () => {
  const p = (await post(A, '初始')).body.post;
  authorizeParticipants(n, p.id, b);
  for (const body of [{ visibility: 'public' }, { displayTime: 100 }, { location: null }, { attachmentIds: [] }, { libraryMedia: [] }, { relations: [] }]) {
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { ...body, baseRev: 1 } })).status, 403);
  }
  assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '缺版本' } })).status, 400);
  await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '乙', baseRev: 1 } });
  const conflict = await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '甲', baseRev: 1 } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.error.code, 'post_conflict');
  assert.equal(conflict.body.error.currentContent, '乙');
  assert.equal(conflict.body.error.submittedContent, '甲');
  const q = (await post(A, '第二条')).body.post;
  authorizeParticipants(n, q.id, b);
  await add(B, q.id, upload(b), { baseRev: 1 });
  assert.equal((await B.req('PATCH', `/api/posts/${q.id}`, { json: { content: '可以合并', baseRev: 1 } })).status, 200);
});

test('家人撤回仅自己差量，不撤其他人的媒体和文字', async () => {
  const p = (await post(A, '初始')).body.post;
  authorizeParticipants(n, p.id, b);
  const y = upload(b), x = upload(a);
  await add(B, p.id, y);
  await add(A, p.id, x);
  const undo = await B.req('POST', `/api/posts/${p.id}/revisions/2/undo`, { json: { baseRev: 3 } });
  assert.equal(undo.status, 200, JSON.stringify(undo.body));
  assert.deepEqual(undo.body.post.attachments.map((m) => m.id), [x]);
  assert.equal((await B.req('POST', `/api/posts/${p.id}/revisions/3/undo`, { json: { baseRev: 4 } })).status, 403);
  assert.equal((await B.req('POST', `/api/posts/${p.id}/revisions/1/restore`, { json: { baseRev: 4 } })).status, 403);
});

test('站内通知10分钟合并，编辑者排除自己，删除级联版本和通知', async () => {
  const p = (await post(A, '初始')).body.post;
  authorizeParticipants(n, p.id, b);
  await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '乙1', baseRev: 1 } });
  await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '乙2', baseRev: 2 } });
  const inbox = (await A.req('GET', '/api/inbox')).body.items;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'coedit');
  assert.equal(inbox[0].postId, p.id);
  assert.equal((await B.req('GET', '/api/inbox')).body.items.length, 0);
  await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '甲', baseRev: 3 } });
  assert.equal((await B.req('GET', '/api/inbox')).body.items.length, 1);
  await A.req('DELETE', `/api/posts/${p.id}`);
  assert.equal(n.store.coedit.rev(p.id), 0);
  assert.equal((await B.req('GET', '/api/inbox')).body.items.length, 0);
});

test('历史用到的普通附件不能销毁或移到别帖，匿名不泄漏 addedBy', async () => {
  const y = upload(b);
  const p = (await post(A, '公开', { visibility: 'public' })).body.post;
  authorizeParticipants(n, p.id, b);
  await add(B, p.id, y, { confirmPublic: true });
  const pub = (await browser(n).req('GET', `/api/public/posts/${p.id}`)).body.post;
  assert.equal(Object.hasOwn(pub.attachments[0], 'addedBy'), false);
  await B.req('DELETE', `/api/posts/${p.id}/media/${y}`);
  assert.equal((await post(B, '另帖', { attachmentIds: [y] })).status, 201);
  assert.equal((await B.req('DELETE', `/api/attachments/${y}`)).status, 200);
  const restored = await A.req('POST', `/api/posts/${p.id}/revisions/2/restore`, { json: { baseRev: 3, confirmPublic: true } });
  assert.equal(restored.status, 200);
});

test('撤回不能抹掉作者后来恢复同一张照片的意图', async () => {
  const p = (await post(A, '初版')).body.post;
  authorizeParticipants(n, p.id, b);
  const y = upload(b);
  await add(B, p.id, y);
  await A.req('DELETE', `/api/posts/${p.id}/media/${y}`);
  await A.req('POST', `/api/posts/${p.id}/revisions/2/restore`, { json: { baseRev: 3 } });
  const undo = await B.req('POST', `/api/posts/${p.id}/revisions/2/undo`, { json: { baseRev: 4 } });
  assert.equal(undo.status, 409);
  assert.equal((await A.req('GET', `/api/posts/${p.id}`)).body.post.attachments.length, 1);
});

test('作者增删参与者后，编辑权限随授权集合即时生效', async () => {
  const p = (await post(A, '初版')).body.post;
  const baseRev = n.store.coedit.info(p.id).rev;
  const listed = await A.req('GET', `/api/posts/${p.id}/participants`);
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  assert.deepEqual(listed.body.participants, []);
  assert.ok(listed.body.candidates.some((candidate) => candidate.id === b.id));
  assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '未授权', baseRev } })).status, 403);

  const added = await A.req('POST', `/api/posts/${p.id}/participants`, { json: { userId: b.id, baseRev } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  assert.ok(added.body.participants.some((participant) => participant.id === b.id));
  assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '已授权', baseRev } })).status, 200);

  const removed = await A.req('DELETE', `/api/posts/${p.id}/participants/${b.id}`, { json: { baseRev: n.store.coedit.info(p.id).rev } });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.deepEqual(removed.body.participants, []);
  assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '再次越权', baseRev: n.store.coedit.info(p.id).rev } })).status, 403);
});

test('管理员共编可撤回自己的修改', async () => {
  const m = await n.addUser({ username: 'manager', password: 'manager-password', role: 'admin' });
  const M = await login(n, m.username, 'manager-password');
  const p = (await post(A, '初版')).body.post;
  authorizeParticipants(n, p.id, m);
  const edited = await M.req('PATCH', `/api/posts/${p.id}`, { json: { content: '管理员修改', baseRev: 1 } });
  assert.equal(edited.status, 200);
  assert.equal(edited.body.post.can.revert, true);
  assert.equal((await M.req('POST', `/api/posts/${p.id}/revisions/2/undo`, { json: { baseRev: 2 } })).status, 200);
});

test('旧版整体替换不能覆盖家人已加照片；请求体慢到达仍以基版保护', async () => {
  const p = (await post(A, '初版')).body.post;
  authorizeParticipants(n, p.id, b);
  let controller;
  const body = new ReadableStream({ start(c) { controller = c; } });
  const pending = n.app.request(`/api/posts/${p.id}`, { method: 'PATCH', headers: { cookie: A.cookie, 'content-type': 'application/json' }, body, duplex: 'half' });
  const y = upload(b);
  await add(B, p.id, y, { baseRev: 1 });
  controller.enqueue(new TextEncoder().encode(JSON.stringify({ attachmentIds: [], baseRev: 1 })));
  controller.close();
  const response = await pending;
  assert.equal(response.status, 409);
  assert.equal((await A.req('GET', `/api/posts/${p.id}`)).body.post.attachments[0].id, y);
});

test('历史私密正文不因当前动态改为家族可见而泄漏，也不能借baseRev冲突读出', async () => {
  const p = (await post(A, '旧的私密正文', { visibility: 'private' })).body.post;
  authorizeParticipants(n, p.id, b);
  await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '现在分享', visibility: 'workspace', baseRev: 1 } });
  const history = await B.req('GET', `/api/posts/${p.id}/revisions`);
  assert.equal(history.status, 200);
  assert.equal(history.body.items.length, 1);
  assert.ok(!JSON.stringify(history.body).includes('旧的私密正文'));
  const attempt = await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '改写', baseRev: 1 } });
  assert.ok([400, 409].includes(attempt.status));
  assert.ok(!JSON.stringify(attempt.body).includes('旧的私密正文'));
  assert.equal((await A.req('GET', `/api/posts/${p.id}/revisions`)).body.items.length, 2);
});

test('作者PATCH和恢复公开加照片均无需确认', async () => {
  const p = (await post(A, '公开', { visibility: 'public' })).body.post;
  const x = upload(a);
  const missing = await A.req('PATCH', `/api/posts/${p.id}`, { json: { attachmentIds: [x], baseRev: 1 } });
  assert.equal(missing.status, 200);
  assert.equal(n.store.coedit.rev(p.id), 2);
  await A.req('DELETE', `/api/posts/${p.id}/media/${x}`);
  const restored = await A.req('POST', `/api/posts/${p.id}/revisions/2/restore`, { json: { baseRev: 3 } });
  assert.equal(restored.status, 200);
});

test('家人修改正文，原作者不变，版本保存和作者恢复', async () => {
  const p = (await post(A, '京都')).body.post;
  authorizeParticipants(n, p.id, b);
  assert.equal(p.rev, 1);
  const changed = await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '一起去京都', baseRev: 1 } });
  assert.equal(changed.status, 200, JSON.stringify(changed.body));
  assert.equal(changed.body.post.authorId, a.id);
  assert.equal(changed.body.post.rev, 2);
  assert.equal(changed.body.post.contributors[0].id, b.id);
  const versions = await A.req('GET', `/api/posts/${p.id}/revisions`);
  assert.equal(versions.body.items.length, 2);
  const restored = await A.req('POST', `/api/posts/${p.id}/revisions/1/restore`, { json: { baseRev: 2 } });
  assert.equal(restored.status, 200, JSON.stringify(restored.body));
  assert.equal(restored.body.post.content, '京都');
  assert.equal(restored.body.post.rev, 3);
});
