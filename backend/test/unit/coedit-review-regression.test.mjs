import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, post, PNG } from './helpers.mjs';
import { setupImmich } from './immich-helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

async function setup(opts = {}) {
  const n = makeNweb(opts);
  const a = await n.addUser({ username: 'owner', password: 'owner-password' });
  const b = await n.addUser({ username: 'family', password: 'family-password', role: 'admin' });
  return { n, a, b, A: await login(n, 'owner', 'owner-password'), B: await login(n, 'family', 'family-password') };
}
const upload = (n, id) => n.store.attachments.create({ creatorId: id, filename: 'p.png', type: 'image/png', bytes: PNG, template: 'assets/{uuid}_{filename}', storageType: 'DATABASE' }).uid;
const add = (client, id, ids) => client.req('POST', `/api/posts/${id}/media`, { json: { add: ids.map((id) => ({ source: 'attachment', id })) } });

test('公开含家人照片不需要额外确认', async () => {
  const { n, b, A, B } = await setup();
  try {
    const p = (await post(A, '文字')).body.post;
    authorizeParticipants(n, p.id, b);
    await add(B, p.id, [upload(n, b.id)]);
    const r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'public', baseRev: 2 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.post.visibility, 'public');
  } finally { n.cleanup(); }
});

test('公开家人图库照片无需额外确认', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), mom = await t.bound('mom');
    const p = (await post(dad, '文字')).body.post;
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const added = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'library', provider: 'immich', id: t.fam.momA.id, type: 'photo' }] } });
    assert.equal(added.status, 200);
    const result = await dad.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'public', baseRev: 2 } });
    assert.equal(result.status, 200);
    assert.equal(result.body.post.visibility, 'public');
  } finally { await t.teardown(); }
});

test('站内固定窗口累计真实差量并重置已读，地点和开关不通知', async () => {
  let clock = 1700000000000;
  const { n, b, A, B } = await setup({ now: () => clock });
  try {
    const p = (await post(A, '文字')).body.post;
    authorizeParticipants(n, p.id, b);
    await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '新文字', baseRev: 1 } });
    n.db.prepare("UPDATE inbox SET status = 'ARCHIVED'").run();
    clock += 1000;
    await add(B, p.id, [upload(n, b.id), upload(n, b.id)]);
    await add(B, p.id, [upload(n, b.id)]);
    const row = n.db.prepare("SELECT i.status, a.payload FROM inbox i JOIN activity a ON a.id = json_extract(i.message, '$.activityId') WHERE a.type = 'MEMO_COEDIT'").get();
    assert.equal(row.status, 'UNREAD');
    const summary = JSON.parse(row.payload).memoCoedit.summary;
    assert.match(summary, /改了文字/);
    assert.match(summary, /加了 3 张照片/);
    const count = () => n.db.prepare("SELECT count(*) AS n FROM activity WHERE type = 'MEMO_COEDIT'").get().n;
    const before = count();
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { location: null, baseRev: 4 } });
    const removed = await A.req('DELETE', `/api/posts/${p.id}/participants/${b.id}`, { json: { baseRev: n.store.coedit.rev(p.id) } });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal(count(), before);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '关闭期间', baseRev: n.store.coedit.rev(p.id) } })).status, 403);
    const added = await A.req('POST', `/api/posts/${p.id}/participants`, { json: { userId: b.id, baseRev: n.store.coedit.rev(p.id) } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    clock += 599000;
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '后续', baseRev: n.store.coedit.rev(p.id) } })).status, 200);
    assert.equal(count(), before + 1);
  } finally { n.cleanup(); }
});

test('管理员共编者有撤回自己的能力', async () => {
  const { n, b, A, B } = await setup();
  try {
    const p = (await post(A, '文字')).body.post;
    authorizeParticipants(n, p.id, b);
    await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '管理员修改', baseRev: 1 } });
    assert.equal((await B.req('GET', `/api/posts/${p.id}`)).body.post.can.revert, true);
  } finally { n.cleanup(); }
});

test('重复加入同一照片不推送', async () => {
  const { n, b, A, B } = await setup();
  try {
    const events = [];
    Object.defineProperty(n.app.push, 'enabled', { value: true });
    n.app.push.postCreated = async () => {};
    n.app.push.postCoedited = async (event) => { events.push(event.summary); };
    n.app.push.background = (fn) => fn();
    const p = (await post(A, '文字')).body.post;
    authorizeParticipants(n, p.id, b);
    const id = upload(n, b.id);
    assert.equal((await add(B, p.id, [id])).status, 200);
    assert.equal((await add(B, p.id, [id])).status, 200);
    assert.deepEqual(events, ['加了 1 张照片']);
  } finally { n.cleanup(); }
});

test('照片保存后的推送差量不被异步期间的新版本覆盖', async () => {
  const { n, b, A, B } = await setup();
  try {
    const events = [];
    Object.defineProperty(n.app.push, 'enabled', { value: true });
    n.app.push.postCreated = async () => {};
    n.app.push.postCoedited = async (event) => { events.push(event.summary); };
    n.app.push.background = (fn) => fn();
    const p = (await post(A, '文字')).body.post;
    authorizeParticipants(n, p.id, b);
    n.app.embeds.assetsUsedInPost = async () => {
      n.store.memos.update(p.id, { content: '并发修改' }, { editorId: b.id });
    };
    assert.equal((await add(B, p.id, [upload(n, b.id)])).status, 200);
    assert.deepEqual(events, ['加了 1 张照片']);
  } finally { n.cleanup(); }
});

test('PATCH 推送实际正文及照片差量，无差量不推送', async () => {
  const { n, a, A } = await setup();
  try {
    const events = [];
    Object.defineProperty(n.app.push, 'enabled', { value: true });
    n.app.push.postCreated = async () => {};
    n.app.push.postCoedited = async (event) => { events.push(event.summary); };
    n.app.push.background = (fn) => fn();
    const p = (await post(A, '文字')).body.post;
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { location: null } });
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '文字' } });
    assert.deepEqual(events, []);
    const id = upload(n, a.id);
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '新文字', attachmentIds: [id] } })).status, 200);
    assert.deepEqual(events, ['改了文字，加了 1 张照片']);
    assert.equal(n.store.coedit.getRevision(p.id, 4).summary, events[0]);
  } finally { n.cleanup(); }
});
