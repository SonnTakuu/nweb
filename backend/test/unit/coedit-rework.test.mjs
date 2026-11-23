import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, post, PNG, browser } from './helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

const attachment = (n, id) => n.store.attachments.create({ creatorId: id, filename: 'p.png', type: 'image/png', bytes: PNG, storageType: 'DATABASE' }).uid;

async function setup() {
  const n = makeNweb();
  const owner = await n.addUser({ username: 'owner', password: 'owner-password' });
  const family = await n.addUser({ username: 'family', password: 'family-password' });
  const A = await login(n, 'owner', 'owner-password');
  const B = await login(n, 'family', 'family-password');
  return { n, owner, family, A, B };
}

test('恢复时照旧版恢复家人自己撤回的附件', async () => {
  const { n, family, A, B } = await setup();
  try {
    const p = (await post(A, 'first')).body.post;
    authorizeParticipants(n, p.id, family);
    const id = attachment(n, family.id);
    await B.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id }] } });
    const target = n.store.coedit.rev(p.id);
    await B.req('DELETE', `/api/posts/${p.id}/media/${id}`);
    const restored = await A.req('POST', `/api/posts/${p.id}/revisions/${target}/restore`, { json: { baseRev: n.store.coedit.rev(p.id) } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.skippedWithdrawnCount, undefined);
    assert.equal(restored.body.message, undefined);
    assert.equal(n.store.coedit.getRevision(p.id, n.store.coedit.rev(p.id)).summary, `恢复到第 ${target} 版`);
    assert.equal(restored.body.post.attachments[0].id, id);
  } finally { n.cleanup(); }
});

test('很久以前的版本可恢复且逐版读取次数有界，家人撤回后重新加入仍可恢复', async () => {
  const { n, family, A, B } = await setup();
  try {
    const p = (await post(A, 'first')).body.post;
    authorizeParticipants(n, p.id, family);
    const id = attachment(n, family.id);
    const add = () => B.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id }] } });
    assert.equal((await add()).status, 200);
    const target = n.store.coedit.rev(p.id);
    assert.equal((await B.req('DELETE', `/api/posts/${p.id}/media/${id}`)).status, 200);
    assert.equal((await add()).status, 200);
    assert.equal((await A.req('DELETE', `/api/posts/${p.id}/media/${id}`)).status, 200);
    const latest = n.store.coedit.rev(p.id);
    n.db.prepare(`WITH RECURSIVE numbers(n) AS (
      SELECT ? + 1 UNION ALL SELECT n + 1 FROM numbers WHERE n < 10000
    )
    INSERT INTO nweb_post_revisions
      SELECT post_uid, n, editor_id, at, content, media_json, summary, visibility
      FROM nweb_post_revisions, numbers WHERE post_uid = ? AND rev = ?`).run(latest, p.id, latest);
    const original = n.store.coedit.getRevision;
    let calls = 0;
    n.store.coedit.getRevision = (...args) => {
      if (++calls > 30) throw new Error('unbounded revision reads');
      return original(...args);
    };
    const restored = await A.req('POST', `/api/posts/${p.id}/revisions/${target}/restore`, { json: { baseRev: 10000 } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.skippedWithdrawnCount, undefined);
    assert.equal(restored.body.post.attachments[0].id, id);
    assert.ok(calls <= 30);
  } finally { n.cleanup(); }
});

test('恢复时报告已删除或被其他动态使用的附件', async () => {
  const { n, owner, A } = await setup();
  try {
    const missing = attachment(n, owner.id);
    const reused = attachment(n, owner.id);
    const p = (await post(A, 'first', { attachmentIds: [missing, reused] })).body.post;
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { attachmentIds: [] } });
    await A.req('DELETE', `/api/attachments/${missing}`);
    const second = (await post(A, 'second', { attachmentIds: [reused] })).body.post;
    const restored = await A.req('POST', `/api/posts/${p.id}/revisions/1/restore`, { json: { baseRev: n.store.coedit.rev(p.id) } });
    assert.equal(restored.status, 200);
    assert.deepEqual(restored.body.unavailableAttachments, [missing, reused].map((id) => ({ id, addedBy: owner.id, unavailable: true, message: '已不可用' })));
    assert.equal(n.store.attachments.get(reused).memo_id, n.store.memos.get(second.id)._row.id);
  } finally { n.cleanup(); }
});

test('纯照片原件删除后恢复、读取及再次恢复保留不可用标记，匿名隐藏身份', async () => {
  const { n, owner, A } = await setup();
  try {
    const id = attachment(n, owner.id);
    const p = (await post(A, '', { attachmentIds: [id], visibility: 'public' })).body.post;
    assert.equal((await A.req('DELETE', `/api/attachments/${id}`)).status, 200);
    assert.equal(n.store.attachments.get(id), null);
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'new' } })).status, 200);
    const restore = () => A.req('POST', `/api/posts/${p.id}/revisions/1/restore`, { json: { baseRev: n.store.coedit.rev(p.id) } });
    const first = await restore();
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const marker = { id, addedBy: owner.id, unavailable: true, message: '已不可用' };
    assert.equal(first.body.post.content, '');
    assert.deepEqual(first.body.post.unavailableAttachments, [marker]);
    const savedRev = n.store.coedit.rev(p.id);
    const read = await A.req('GET', `/api/posts/${p.id}`);
    assert.deepEqual(read.body.post.unavailableAttachments, [marker]);
    const anon = await browser(n).req('GET', `/api/public/posts/${p.id}`);
    assert.equal(anon.status, 200);
    assert.deepEqual(anon.body.post.unavailableAttachments, [{ id, unavailable: true, message: '已不可用' }]);
    assert.equal((await browser(n).req('GET', `/api/public/att/${id}`)).status, 404);
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'again' } })).status, 200);
    const repeat = await A.req('POST', `/api/posts/${p.id}/revisions/${savedRev}/restore`, { json: { baseRev: n.store.coedit.rev(p.id) } });
    assert.equal(repeat.status, 200, JSON.stringify(repeat.body));
    assert.equal(repeat.body.post.content, '');
    assert.deepEqual(repeat.body.post.unavailableAttachments, [marker]);
    assert.equal(n.store.attachments.get(id), null);
  } finally { n.cleanup(); }
});

test('全部照片由家人撤回时仍恢复旧版照片，空动态创建仍被拒绝', async () => {
  const { n, family, A, B } = await setup();
  try {
    assert.equal((await post(A, '')).status, 400);
    const p = (await post(A, 'first')).body.post;
    authorizeParticipants(n, p.id, family);
    const id = attachment(n, family.id);
    assert.equal((await B.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id }] } })).status, 200);
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '', baseRev: n.store.coedit.rev(p.id) } })).status, 200);
    const target = n.store.coedit.rev(p.id);
    assert.equal((await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'later', baseRev: target } })).status, 200);
    assert.equal((await B.req('DELETE', `/api/posts/${p.id}/media/${id}`)).status, 200);
    const result = await A.req('POST', `/api/posts/${p.id}/revisions/${target}/restore`, { json: { baseRev: n.store.coedit.rev(p.id) } });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.skippedWithdrawnCount, undefined);
    assert.equal(result.body.post.content, '');
    assert.deepEqual(result.body.post.attachments.map((a) => a.id), [id]);
    assert.deepEqual(result.body.unavailableAttachments, []);
  } finally { n.cleanup(); }
});

test('不可用标记与实际附件合计仍以二十项为上限', async () => {
  const { n, owner, A } = await setup();
  try {
    const ids = Array.from({ length: 20 }, () => attachment(n, owner.id));
    const p = (await post(A, 'first', { attachmentIds: ids })).body.post;
    for (const id of ids) assert.equal((await A.req('DELETE', `/api/attachments/${id}`)).status, 200);
    const restored = await A.req('POST', `/api/posts/${p.id}/revisions/1/restore`, { json: { baseRev: 1 } });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.unavailableAttachments.length, 20);
    const extra = attachment(n, owner.id);
    const add = await A.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'attachment', id: extra }] } });
    assert.equal(add.body.error?.code, 'too_many_files');
    const patch = await A.req('PATCH', `/api/posts/${p.id}`, { json: { attachmentIds: [extra] } });
    assert.equal(patch.body.error?.code, 'too_many_files');
    assert.equal(n.store.coedit.rev(p.id), 2);
  } finally { n.cleanup(); }
});

test('管理员可撤回自己的修改但不能撤回他人的修改', async () => {
  const { n, A } = await setup();
  try {
    const manager = await n.addUser({ username: 'manager', password: 'manager-password', role: 'admin' });
    const M = await login(n, 'manager', 'manager-password');
    const p = (await post(A, 'first')).body.post;
    authorizeParticipants(n, p.id, manager);
    await M.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'manager', baseRev: 1 } });
    const revision = n.store.coedit.rev(p.id);
    const denied = await M.req('POST', `/api/posts/${p.id}/revisions/1/undo`, { json: { baseRev: revision } });
    assert.notEqual(denied.status, 200);
    const result = await M.req('POST', `/api/posts/${p.id}/revisions/${revision}/undo`, { json: { baseRev: revision } });
    assert.equal(result.status, 200);
    assert.equal(result.body.post.content, 'first');
  } finally { n.cleanup(); }
});

test('解绑后历史附件可跨帖复用', async () => {
  const { n, owner, A } = await setup();
  try {
    const id = attachment(n, owner.id);
    const first = (await post(A, 'first', { attachmentIds: [id] })).body.post;
    await A.req('PATCH', `/api/posts/${first.id}`, { json: { attachmentIds: [] } });
    const second = await post(A, 'second', { attachmentIds: [id] });
    assert.equal(second.status, 201);
  } finally { n.cleanup(); }
});
