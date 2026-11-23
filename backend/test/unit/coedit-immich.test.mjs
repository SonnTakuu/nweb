import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { post, browser } from './helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

const library = (id) => ({ source: 'library', provider: 'immich', id, type: 'photo' });

test('真实路由经替身：共编引用归属、稳定号、取图、评分、匿名白名单、作者替换与恢复', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), mom = await t.bound('mom');
    const p = (await post(dad, '京都', { visibility: 'public' })).body.post;
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const added = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [library(t.fam.momA.id)], baseRev: 1, confirmPublic: true } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const ref = added.body.post.libraryMedia[0];
    assert.equal(ref.addedBy, t.users.mom.id);
    assert.equal(t.im.state.assets.get(t.fam.momA.id).exif.rating, 5);
    assert.equal((await t.raw(dad, ref.thumbUrl)).res.status, 200);
    const row = t.nweb.store.mediaRefs.get(ref.refId);
    assert.equal(row.added_by, t.users.mom.id);
    assert.ok(row.binding_user_id);
    const patch = await dad.req('PATCH', `/api/posts/${p.id}`, { json: { libraryMedia: [{ ...library(ref.id), refId: ref.refId, addedBy: t.users.dad.id }], baseRev: 2 } });
    assert.equal(patch.status, 200, JSON.stringify(patch.body));
    assert.equal(patch.body.post.libraryMedia[0].refId, ref.refId);
    assert.equal(patch.body.post.libraryMedia[0].addedBy, t.users.mom.id);
    assert.equal(t.nweb.store.mediaRefs.get(ref.refId).binding_user_id, row.binding_user_id);
    assert.equal(t.nweb.store.mediaRefs.get(ref.refId).added_by, row.added_by);
    const anon = (await browser(t.nweb).req('GET', `/api/public/posts/${p.id}`)).body.post;
    assert.equal(Object.hasOwn(anon.libraryMedia[0], 'addedBy'), false);
    const history = await dad.req('GET', `/api/posts/${p.id}/revisions`);
    assert.ok(!JSON.stringify(history.body).includes(row.binding_user_id));
    await mom.req('DELETE', `/api/posts/${p.id}/media/${ref.refId}`, { json: { baseRev: 1 } });
    assert.equal(t.nweb.store.photoProtect.referencedBy('immich', row.server_id, [ref.id]).size, 0);
    const restore = await dad.req('POST', `/api/posts/${p.id}/revisions/2/restore`, { json: { baseRev: 4 } });
    assert.equal(restore.status, 200, JSON.stringify(restore.body));
    assert.equal(restore.body.skippedWithdrawnCount, undefined);
    assert.equal(restore.body.post.libraryMedia[0].refId, ref.refId);
    await mom.req('DELETE', '/api/immich/binding');
    assert.equal((await t.raw(dad, ref.thumbUrl)).res.status, 404);
    assert.equal((await dad.req('GET', `/api/posts/${p.id}`)).status, 200);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('保护钩子完成顺序颠倒后仍以当前引用为准，不复活已去掉的引用', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), mom = await t.bound('mom');
    const p = (await post(dad, '初版')).body.post;
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const refs = t.nweb.app.media.photoRefs;
    const original = refs.assetsUsedInPost;
    let release, entered;
    const waiting = new Promise((r) => { entered = r; });
    const gate = new Promise((r) => { release = r; });
    refs.assetsUsedInPost = async (...args) => { entered(); await gate; return original(...args); };
    const adding = mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [library(t.fam.momA.id)] } });
    await waiting;
    const current = t.nweb.store.memos.get(p.id).libraryMedia[0];
    assert.throws(() => refs.assertNotUsed(current.id, 'immich'), (e) => e.code === 'used_in_post', '提交后即使评分钩子没结束也必须保护');
    const removed = await mom.req('DELETE', `/api/posts/${p.id}/media/${current.refId}`);
    assert.equal(removed.status, 200);
    release();
    assert.equal((await adding).status, 200);
    const row = t.nweb.store.coedit.getRevision(p.id, 2).media.libraryMedia[0];
    assert.equal(t.nweb.store.photoProtect.referencedBy('immich', row.serverId, [row.id]).size, 0);
    assert.equal(t.nweb.store.memos.get(p.id).libraryMedia, undefined);
  } finally { await t.teardown(); }
});

test('在图库校验await期间并发加图/正文修改/关闭共编：不丢已提交修改', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad'), mom = await t.bound('mom');
    const p = (await post(dad, '原始')).body.post;
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const refs = t.nweb.app.media.photoRefs;
    const original = refs.resolveReferences;
    let release, entered;
    const waiting = new Promise((r) => { entered = r; });
    const gate = new Promise((r) => { release = r; });
    refs.resolveReferences = async (...args) => { const found = await original(...args); entered(); await gate; return found; };
    const request = mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [library(t.fam.momA.id)], baseRev: 1 } });
    await waiting;
    await dad.req('PATCH', `/api/posts/${p.id}`, { json: { content: '并发正文', baseRev: 1 } });
    release();
    const saved = await request;
    assert.equal(saved.status, 200);
    assert.equal(saved.body.post.content, '并发正文');
    assert.equal(saved.body.post.libraryMedia.length, 1);
    // 另一次等待中作者移除参与者，校验回来不能提交。
    let release2, entered2;
    const waiting2 = new Promise((r) => { entered2 = r; });
    const gate2 = new Promise((r) => { release2 = r; });
    refs.resolveReferences = async (...args) => { const found = await original(...args); entered2(); await gate2; return found; };
    const req2 = mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [library(t.fam.momB.id)] } });
    await waiting2;
    const removed = await dad.req('DELETE', `/api/posts/${p.id}/participants/${t.users.mom.id}`, { json: { baseRev: t.nweb.store.coedit.rev(p.id) } });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    release2();
    assert.equal((await req2).status, 403);
  } finally { await t.teardown(); }
});
