import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, PNG, tempDb } from './helpers.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';

async function setup() {
  const n = makeNweb();
  const owner = await n.addUser({ username: 'owner', password: 'owner-password' });
  const family = await n.addUser({ username: 'family', password: 'family-password' });
  const outsider = await n.addUser({ username: 'outsider', password: 'outsider-password' });
  return { n, owner, family, outsider, A: await login(n, owner.username, 'owner-password'), B: await login(n, family.username, 'family-password'), C: await login(n, outsider.username, 'outsider-password') };
}

function upload(n, userId, filename) {
  return n.store.attachments.create({ creatorId: userId, filename, type: 'image/png', bytes: PNG, storageType: 'DATABASE' }).uid;
}

test('草稿只给参与者看，参与者可直接取附件且停用后不能编辑', async () => {
  const { n, owner, family, outsider, A, B, C } = await setup();
  try {
    const id = upload(n, owner.id, 'draft.png');
    const form = new FormData();
    form.set('content', '只给参与者的草稿');
    form.set('visibility', 'private');
    form.set('draft', 'true');
    form.set('participants', JSON.stringify([family.id]));
    form.set('attachmentIds', JSON.stringify([id]));
    const created = await A.req('POST', '/api/posts', { form });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const p = created.body.post;
    assert.equal(p.draft, true);
    assert.deepEqual(p.participants.map((u) => u.id), [family.id]);
    assert.equal((await B.req('GET', `/api/posts/${p.id}`)).status, 200);
    assert.equal((await C.req('GET', `/api/posts/${p.id}`)).status, 404);
    const attachment = await B.req('GET', `/api/posts/att/${id}`);
    assert.equal(attachment.status, 200);
    assert.deepEqual([...attachment.bytes], [...PNG]);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '参与者改稿', baseRev: 1 } })).status, 200);
    n.setUser(family.id, { rowStatus: 'ARCHIVED' });
    assert.ok([401, 403].includes((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '停用后不应成功', baseRev: 2 } })).status));
    assert.equal((await C.req('GET', `/api/posts/${p.id}`)).status, 404);
    assert.equal((await A.req('DELETE', `/api/posts/${p.id}/participants/${family.id}`)).status, 200);
    assert.ok([401, 403].includes((await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '移出后不应成功', baseRev: 2 } })).status));
  } finally { n.cleanup(); }
});

test('multipart 发帖与 PATCH 都按 attachmentIds/mediaOrder 持久化图片顺序', async () => {
  const { n, owner, A } = await setup();
  try {
    const x = upload(n, owner.id, 'x.png');
    const y = upload(n, owner.id, 'y.png');
    const z = upload(n, owner.id, 'z.png');
    const form = new FormData();
    form.set('content', '顺序测试');
    form.set('attachmentIds', JSON.stringify([z, y, x]));
    form.set('mediaOrder', JSON.stringify([`o${z}`, `o${y}`, `o${x}`]));
    const created = await A.req('POST', '/api/posts', { form });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const p = created.body.post;
    assert.deepEqual(p.attachments.map((a) => a.id), [z, y, x]);
    assert.deepEqual(p.mediaOrder, [`o${z}`, `o${y}`, `o${x}`]);
    const changed = await A.req('PATCH', `/api/posts/${p.id}`, { json: {
      attachmentIds: [x, z, y], mediaOrder: [`o${x}`, `o${z}`, `o${y}`], baseRev: p.rev,
    } });
    assert.equal(changed.status, 200, JSON.stringify(changed.body));
    assert.deepEqual(changed.body.post.attachments.map((a) => a.id), [x, z, y]);
    assert.deepEqual(changed.body.post.mediaOrder, [`o${x}`, `o${z}`, `o${y}`]);
  } finally { n.cleanup(); }
});

test('GET participants includes enabled family candidates and mutation returns participants', async () => {
  const { n, owner, family, outsider, A } = await setup();
  try {
    const form = new FormData(); form.set('content', '参与者契约');
    const p = (await A.req('POST', '/api/posts', { form })).body.post;
    const listed = await A.req('GET', `/api/posts/${p.id}/participants`);
    assert.equal(listed.status, 200);
    assert.deepEqual(listed.body.participants, []);
    assert.deepEqual(new Set(listed.body.candidates.map((u) => u.id)), new Set([family.id, outsider.id]));
    const added = await A.req('POST', `/api/posts/${p.id}/participants`, { json: { userId: family.id } });
    assert.deepEqual(added.body.participants.map((u) => u.id), [family.id]);
    const removed = await A.req('DELETE', `/api/posts/${p.id}/participants/${family.id}`);
    assert.deepEqual(removed.body.participants, []);
  } finally { n.cleanup(); }
});

test('v66 迁移保留启用的旧协作者，但不复活已关闭共编', () => {
  const seed = (globalOff) => {
    const t = tempDb();
    migrate(t.db, MIGRATIONS.filter((m) => m.version <= 62));
    t.db.exec(`INSERT INTO user (id, username, role, row_status, password_hash) VALUES (1, 'owner', 'USER', 'NORMAL', 'x'), (2, 'family', 'USER', 'NORMAL', 'x');
      INSERT INTO memo (uid, creator_id, content) VALUES ('p1', 1, 'one'), ('p2', 1, 'two'), ('p3', 1, 'three');
      INSERT INTO nweb_post_coedit (post_uid, enabled, contributors_json) VALUES ('p1', 1, '[2]'), ('p2', 0, '[2]'), ('p3', 1, '[2]');`);
    if (globalOff) t.db.prepare("INSERT INTO nweb_instance_setting (key, value_json, updated_at, updated_by) VALUES ('posts.coedit.enabled', 'false', 1, 1)").run();
    return t;
  };
  const t = seed(false);
  const g = seed(true);
  try {
    migrate(t.db);
    const rows = t.db.prepare('SELECT post_uid, participants_json FROM nweb_post_coedit ORDER BY post_uid').all().map((x) => ({ ...x }));
    assert.deepEqual(rows, [
      { post_uid: 'p1', participants_json: '[2]' },
      { post_uid: 'p2', participants_json: '[]' },
      { post_uid: 'p3', participants_json: '[2]' },
    ]);
    migrate(g.db);
    assert.deepEqual(g.db.prepare('SELECT post_uid, participants_json FROM nweb_post_coedit ORDER BY post_uid').all().map((x) => ({ ...x })), [
      { post_uid: 'p1', participants_json: '[]' },
      { post_uid: 'p2', participants_json: '[]' },
      { post_uid: 'p3', participants_json: '[]' },
    ]);
  } finally { t.cleanup(); g.cleanup(); }
});

test('参与者的过期私密基版冲突不回传旧正文', async () => {
  const { n, owner, family, A, B } = await setup();
  try {
    const form = new FormData(); form.set('content', '旧私密内容'); form.set('visibility', 'private'); form.set('participants', JSON.stringify([family.id]));
    const p = (await A.req('POST', '/api/posts', { form })).body.post;
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '现在共享', visibility: 'workspace', baseRev: 1 } });
    const conflict = await B.req('PATCH', `/api/posts/${p.id}`, { json: { content: '改写', baseRev: 1 } });
    assert.equal(conflict.status, 409, JSON.stringify(conflict.body));
    assert.ok(!JSON.stringify(conflict.body).includes('旧私密内容'));
    void owner;
  } finally { n.cleanup(); }
});

test('参与者可以用 PATCH 重排已有及新增媒体，旁观者读到新顺序，归档后不能加图', async () => {
  const { n, owner, family, A, B, C } = await setup();
  try {
    const x = upload(n, owner.id, 'x.png');
    const y = upload(n, owner.id, 'y.png');
    const z = upload(n, owner.id, 'z.png');
    const form = new FormData();
    form.set('content', '可共同编辑的顺序测试');
    form.set('visibility', 'workspace');
    form.set('participants', JSON.stringify([family.id]));
    form.set('attachmentIds', JSON.stringify([x, y, z]));
    const p = (await A.req('POST', '/api/posts', { form })).body.post;
    const firstOrder = [`o${x}`, `o${y}`, `o${z}`];
    const reordered = [`o${z}`, `o${x}`, `o${y}`];
    const moved = await B.req('PATCH', `/api/posts/${p.id}`, { json: { baseRev: p.rev, mediaOrder: reordered } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    assert.deepEqual(moved.body.post.mediaOrder, reordered);
    assert.deepEqual((await A.req('GET', `/api/posts/${p.id}`)).body.post.mediaOrder, reordered);
    assert.deepEqual((await C.req('GET', `/api/posts/${p.id}`)).body.post.mediaOrder, reordered);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { baseRev: p.rev, mediaOrder: reordered } })).status, 409);
    assert.equal((await B.req('PATCH', `/api/posts/${p.id}`, { json: { baseRev: moved.body.post.rev, mediaOrder: firstOrder.slice(0, 2) } })).status, 400);

    const extra = upload(n, family.id, 'family.png');
    const added = await B.req('POST', `/api/posts/${p.id}/media`, { json: { baseRev: moved.body.post.rev, add: [{ source: 'attachment', id: extra }] } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const mixed = [`o${extra}`, `o${y}`, `o${z}`, `o${x}`];
    const mixedSaved = await B.req('PATCH', `/api/posts/${p.id}`, { json: { baseRev: added.body.post.rev, mediaOrder: mixed } });
    assert.equal(mixedSaved.status, 200, JSON.stringify(mixedSaved.body));
    assert.deepEqual((await C.req('GET', `/api/posts/${p.id}`)).body.post.mediaOrder, mixed);

    assert.equal((await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } })).status, 200);
    assert.equal((await B.req('POST', `/api/posts/${p.id}/media`, { json: { baseRev: mixedSaved.body.post.rev, add: [{ source: 'attachment', id: upload(n, family.id, 'blocked.png') }] } })).status, 404);
  } finally { n.cleanup(); }
});
