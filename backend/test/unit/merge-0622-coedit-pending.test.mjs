// 0.6.24 合并：家人共编 × 待定照片的衔接（docs/19h-后端合并-0.6.24.md）。
// a 稳定身份：共编重写清单时，未变的照片（含待定的）保持原引用号和原待定记录；
// b 恢复旧版按「这张照片现在的状态」解析；c 家人也能用「先发小图、原图后补」往别人的动态里加照片。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

const jpeg = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.from('coedit-pending')]);
const DAY = 86400000;

async function preview(who, localId) {
  const f = new FormData();
  f.append('deviceId', 'phone');
  f.append('localId', localId);
  f.append('takenAt', '2026-11-17T01:00:00+09:00');
  f.append('file', new File([jpeg], 'preview.jpg', { type: 'image/jpeg' }));
  const r = await who.req('POST', '/api/photos/preview', { form: f });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.attachmentId;
}
const pendingRef = (localId, previewAttachmentId) => ({ source: 'library', pending: { deviceId: 'phone', localId }, previewAttachmentId });

async function publish(who, content, libraryMedia = []) {
  const f = new FormData();
  f.append('content', content);
  f.append('visibility', 'workspace');
  if (libraryMedia.length) f.append('libraryMedia', JSON.stringify(libraryMedia));
  const r = await who.req('POST', '/api/posts', { form: f });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.post;
}
async function upload(t, who, localId) {
  const res = await t.nweb.app.request('/api/photos/backup/assets', {
    method: 'POST', body: jpeg, headers: { cookie: who.cookie, 'content-type': 'image/jpeg',
      'content-length': String(jpeg.length), 'x-nweb-filename': 'original.jpg', 'x-nweb-local-id': localId,
      'x-nweb-resource': 'photo', 'x-nweb-priority': 'post', 'x-nweb-intel': 'pending' },
  });
  const data = await res.json();
  assert.ok([200, 201].includes(res.status), JSON.stringify(data));
  return data.assetId;
}
async function setup(opts) {
  const t = await setupImmich(opts);
  await t.connect();
  const dad = await t.bound('dad');
  const mom = await t.bound('mom');
  return { t, dad, mom, store: t.nweb.app.store, db: t.nweb.db };
}
const getPost = async (who, id) => (await who.req('GET', `/api/posts/${id}`)).body.post;
const rev = (store, id) => store.coedit.rev(id);
const pendingRow = (db, refId) => db.prepare('SELECT * FROM nweb_photo_pending_refs WHERE ref_id = ?').get(refId);

test('家人用待定小图加照片 → 原图到达 → 作者恢复旧版：用的是真照片，引用号不变', async () => {
  let clock = Date.now();
  const { t, dad, mom, store, db } = await setup({ nwebOpts: { now: () => clock } });
  try {
    const p = await publish(dad, 'trip');
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const att = await preview(mom, 'mom/1');
    const added = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [pendingRef('mom/1', att)], baseRev: rev(store, p.id) } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    const ref = added.body.post.libraryMedia[0];
    assert.equal(ref.provider, 'pending');
    assert.equal(ref.addedBy, t.users.mom.id);
    assert.equal(pendingRow(db, ref.refId).user_id, t.users.mom.id, '待定记录属于添加者');
    assert.equal((await t.raw(dad, ref.url)).res.status, 200, '作者能看到家人的小图');
    const withPending = rev(store, p.id);

    const assetId = await upload(t, mom, 'mom/1');
    const bound = (await getPost(dad, p.id)).libraryMedia[0];
    assert.deepEqual([bound.refId, bound.provider, bound.id, bound.addedBy], [ref.refId, 'immich', assetId, t.users.mom.id]);
    assert.ok(db.prepare('SELECT binding_user_id FROM nweb_post_media_ref WHERE id = ?').get(ref.refId).binding_user_id, '换正时钉住添加者的 Immich 账号');

    // 作者去掉这张，再过 8 天（v55 清理删了待定记录），然后恢复到「家人刚加了小图」那一版。
    assert.equal((await dad.req('DELETE', `/api/posts/${p.id}/media/${ref.refId}`, { json: { baseRev: rev(store, p.id) } })).status, 200);
    clock += 8 * DAY;
    t.nweb.app.backup.sweep();
    assert.equal(pendingRow(db, ref.refId), undefined);
    const restored = await dad.req('POST', `/api/posts/${p.id}/revisions/${withPending}/restore`, { json: { baseRev: rev(store, p.id) } });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    const back = restored.body.post.libraryMedia[0];
    assert.deepEqual([back.refId, back.provider, back.id], [ref.refId, 'immich', assetId]);
    assert.equal(restored.body.unavailableAttachments.length, 0);
    assert.equal((await t.raw(dad, back.url)).res.status, 200, '恢复后按添加者的绑定取到原件');
  } finally { await t.teardown(); }
});

test('共编重写清单时待定不丢：同一引用号、同一条待定记录，原图到了照样换正', async () => {
  const { t, dad, mom, store, db } = await setup();
  try {
    const att = await preview(dad, 'dad/1');
    const p = await publish(dad, 'dinner', [pendingRef('dad/1', att)]);
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const refId = p.libraryMedia[0].refId;
    const created = pendingRow(db, refId);
    assert.ok(created);
    // 家人加一张自己的 Immich 照片（整组重写）。
    const add = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [{ source: 'library', id: t.fam.momA.id, type: 'photo' }] } });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    // 作者改文字，并把拿到的清单原样交回（整组替换）。
    const cur = await getPost(dad, p.id);
    const echo = cur.libraryMedia.map((m) => (m.pending ? { source: 'library', refId: m.refId, pending: m.pending, previewAttachmentId: m.previewAttachmentId }
      : { source: 'library', refId: m.refId, id: m.id, type: m.type }));
    const patched = await dad.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'dinner!', libraryMedia: echo, baseRev: rev(store, p.id) } });
    assert.equal(patched.status, 200, JSON.stringify(patched.body));
    const after = patched.body.post.libraryMedia;
    assert.equal(after.length, 2);
    assert.deepEqual([after[0].refId, after[0].provider], [refId, 'pending']);
    assert.equal(after[1].addedBy, t.users.mom.id, '家人加的照片仍记在家人名下');
    assert.deepEqual({ ...pendingRow(db, refId) }, { ...created }, '待定记录没有被关掉重建');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_pending_refs').get().n, 1);
    const assetId = await upload(t, dad, 'dad/1');
    const final = (await getPost(dad, p.id)).libraryMedia[0];
    assert.deepEqual([final.refId, final.provider, final.id], [refId, 'immich', assetId]);
  } finally { await t.teardown(); }
});

test('添加者撤回待定：待定作废、小图可删、原图到了不挂回；作者恢复旧版时显示已不可用', async () => {
  const { t, dad, mom, store, db } = await setup();
  try {
    const p = await publish(dad, 'park');
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const att = await preview(mom, 'mom/2');
    const added = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [pendingRef('mom/2', att)] } });
    const refId = added.body.post.libraryMedia[0].refId;
    const target = rev(store, p.id);
    assert.equal((await mom.req('DELETE', `/api/posts/${p.id}/media/${refId}`)).status, 200);
    const row = pendingRow(db, refId);
    assert.ok(row.bound_at !== null && row.asset_id === null, '待定已作废');
    assert.equal(store.photoPending.usedPreview(att), false);
    await upload(t, mom, 'mom/2');
    assert.equal((await getPost(dad, p.id)).libraryMedia, undefined, '原图到了也不挂回');
    const restored = await dad.req('POST', `/api/posts/${p.id}/revisions/${target}/restore`, { json: { baseRev: rev(store, p.id) } });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.skippedWithdrawnCount, undefined);
    assert.deepEqual(restored.body.post.unavailableAttachments.map((u) => [u.refId, u.source, u.message]), [[refId, 'library', '已不可用']]);
    assert.equal(restored.body.post.libraryMedia, undefined);
    assert.equal((await mom.req('DELETE', `/api/attachments/${att}`)).status, 200, '作废后的小图添加者自己能删');
  } finally { await t.teardown(); }
});

test('作者去掉了还在等原件的照片，再恢复旧版：显示「已不可用」，不挂回坏掉的待定引用', async () => {
  const { t, dad, mom, store } = await setup();
  try {
    const p = await publish(dad, 'beach');
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const att = await preview(mom, 'mom/3');
    const added = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [pendingRef('mom/3', att)] } });
    const refId = added.body.post.libraryMedia[0].refId;
    const target = rev(store, p.id);
    assert.equal((await dad.req('DELETE', `/api/posts/${p.id}/media/${refId}`)).status, 200);
    const restored = await dad.req('POST', `/api/posts/${p.id}/revisions/${target}/restore`, { json: { baseRev: rev(store, p.id) } });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.equal(restored.body.skippedWithdrawnCount, undefined);
    assert.equal(restored.body.post.libraryMedia, undefined);
    assert.deepEqual(restored.body.post.unavailableAttachments.map((u) => [u.refId, u.source, u.message]), [[refId, 'library', '已不可用']]);
    // 作者撤回自己「去掉」那次修改：同样按现在的状态解析。
    const removedRev = target + 1;
    const undo = await dad.req('POST', `/api/posts/${p.id}/revisions/${removedRev}/undo`, { json: { baseRev: rev(store, p.id) } });
    assert.ok([200, 409].includes(undo.status), JSON.stringify(undo.body));
    assert.equal((await getPost(dad, p.id)).libraryMedia, undefined);
  } finally { await t.teardown(); }
});

test('作者删动态：家人的待定一并作废，换正对照删掉，小图 7 天后清理', async () => {
  let clock = Date.now();
  const { t, dad, mom, db } = await setup({ nwebOpts: { now: () => clock } });
  try {
    const p = await publish(dad, 'zoo');
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const a1 = await preview(mom, 'mom/4');
    const a2 = await preview(mom, 'mom/5');
    const added = await mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [pendingRef('mom/4', a1), pendingRef('mom/5', a2)] } });
    assert.equal(added.status, 200, JSON.stringify(added.body));
    await upload(t, mom, 'mom/4');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_post_ref_bound').get().n, 1);
    assert.equal((await dad.req('DELETE', `/api/posts/${p.id}`)).status, 200);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_pending_refs WHERE bound_at IS NULL').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_post_ref_bound').get().n, 0);
    assert.equal((await mom.req('GET', '/api/photos/pending')).body.items.length, 0);
    assert.equal((await upload(t, mom, 'mom/5')) !== undefined, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_post_media_ref').get().n, 0, '原图到了也不会复活引用');
    clock += 8 * DAY;
    t.nweb.app.backup.sweep();
    assert.equal(t.nweb.app.store.attachments.get(a1), null);
    assert.equal(t.nweb.app.store.attachments.get(a2), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_pending_refs').get().n, 0);
  } finally { await t.teardown(); }
});

test('两人同时编辑含待定照片的动态：并发加照片和改文字都不丢待定；作者整组保存期间原图换正不被退回', async () => {
  const { t, dad, mom, store, db } = await setup();
  try {
    const dadAtt = await preview(dad, 'dad/2');
    const p = await publish(dad, 'party', [pendingRef('dad/2', dadAtt)]);
    authorizeParticipants(t.nweb, p.id, t.users.mom);
    const dadRef = p.libraryMedia[0].refId;
    const momAtt = await preview(mom, 'mom/6');
    const base = rev(store, p.id);
    const [momAdd, dadEdit] = await Promise.all([
      mom.req('POST', `/api/posts/${p.id}/media`, { json: { add: [pendingRef('mom/6', momAtt)], baseRev: base } }),
      dad.req('PATCH', `/api/posts/${p.id}`, { json: { content: 'party!', baseRev: base } }),
    ]);
    assert.equal(momAdd.status, 200, JSON.stringify(momAdd.body));
    assert.equal(dadEdit.status, 200, JSON.stringify(dadEdit.body));
    let cur = await getPost(dad, p.id);
    assert.equal(cur.content, 'party!');
    assert.deepEqual(cur.libraryMedia.map((m) => m.provider), ['pending', 'pending']);
    const momRef = cur.libraryMedia[1].refId;
    assert.equal(pendingRow(db, dadRef).user_id, t.users.dad.id);
    assert.equal(pendingRow(db, momRef).user_id, t.users.mom.id);

    // 作者整组保存（加一张自己的 Immich 照片要问 Immich，有等待）；等待期间家人的原图到了。
    const photoRefs = t.nweb.app.media.photoRefs;
    const resolve = photoRefs.resolveReferences;
    let release; let entered;
    const gate = new Promise((r) => { release = r; });
    const reached = new Promise((r) => { entered = r; });
    photoRefs.resolveReferences = async (...args) => { entered(); await gate; return resolve(...args); };
    const echo = cur.libraryMedia.map((m) => ({ source: 'library', refId: m.refId, pending: m.pending, previewAttachmentId: m.previewAttachmentId }));
    const saving = dad.req('PATCH', `/api/posts/${p.id}`, { json: { libraryMedia: [...echo, { source: 'library', id: t.fam.dadPlain.id, type: 'photo' }], baseRev: rev(store, p.id) } });
    await reached;
    photoRefs.resolveReferences = resolve;
    const momAsset = await upload(t, mom, 'mom/6');
    release();
    const saved = await saving;
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    cur = await getPost(dad, p.id);
    assert.deepEqual(cur.libraryMedia.map((m) => [m.refId, m.provider]), [[dadRef, 'pending'], [momRef, 'immich'], [cur.libraryMedia[2].refId, 'immich']]);
    assert.equal(cur.libraryMedia[1].id, momAsset, '家人的原图没有被退回成待定');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_pending_refs').get().n, 2, '没有多出待定记录');
  } finally { await t.teardown(); }
});
