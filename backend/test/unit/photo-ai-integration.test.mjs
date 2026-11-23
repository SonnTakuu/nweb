import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

const jpeg = Buffer.concat([Buffer.from([255,216,255,224]), Buffer.from('photo-ai-test')]);
async function preview(who, localId = 'local/L0/001') {
  const f = new FormData();
  f.append('deviceId', 'phone');
  f.append('localId', localId);
  f.append('takenAt', '2026-11-17T01:00:00+09:00');
  f.append('file', new File([jpeg], 'preview.jpg', { type: 'image/jpeg' }));
  const r = await who.req('POST', '/api/photos/preview', { form: f });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.attachmentId;
}
async function publish(who, attachmentId, localId = 'local/L0/001', visibility = 'workspace') {
  const f = new FormData();
  f.append('visibility', visibility);
  f.append('libraryMedia', JSON.stringify([{ source: 'library', pending: { deviceId: 'phone', localId }, previewAttachmentId: attachmentId }]));
  return who.req('POST', '/api/posts', { form: f });
}
async function upload(t, who, localId, extra = {}) {
  const res = await t.nweb.app.request('/api/photos/backup/assets', {
    method: 'POST', body: jpeg, headers: { cookie: who.cookie, 'content-type': 'image/jpeg',
      'content-length': String(jpeg.length), 'x-nweb-filename': 'original.jpg', 'x-nweb-local-id': localId,
      'x-nweb-resource': 'photo', 'x-nweb-priority': 'post', 'x-nweb-intel': 'pending', ...extra },
  });
  const data = await res.json();
  assert.ok([200,201].includes(res.status), JSON.stringify(data));
  return { data, res };
}

test('pending HTTP: preview ACL, wrong owner, original binding, rating/protect, cleanup after seven days', async () => {
  let clock = Date.now();
  const t = await setupImmich({ nwebOpts: { now: () => clock } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const mom = await t.bound('mom');
    const localId = 'local/L0/001';
    const att = await preview(dad);
    assert.equal((await publish(mom, att)).status, 400);
    const post = await publish(dad, att, localId, 'private');
    assert.equal(post.status, 201, JSON.stringify(post.body));
    const p = post.body.post;
    assert.deepEqual(p.libraryMedia[0].pending, { deviceId: 'phone', localId });
    const url = p.libraryMedia[0].url;
    assert.equal((await t.raw(dad, url)).res.status, 200);
    assert.equal((await t.raw(mom, url)).res.status, 404);
    assert.equal((await dad.req('DELETE', `/api/attachments/${att}`)).status, 409);
    await upload(t, mom, localId);
    assert.equal((await dad.req('GET', `/api/posts/${p.id}`)).body.post.libraryMedia[0].provider, 'pending');
    const { data } = await upload(t, dad, localId);
    const updated = (await dad.req('GET', `/api/posts/${p.id}`)).body.post;
    assert.equal(updated.libraryMedia[0].id, data.assetId);
    assert.equal(updated.libraryMedia[0].provider, 'immich');
    assert.ok(t.nweb.app.store.photoProtect.pendingRatings('immich', t.nweb.app.media.photoRefs.current().serverId).length > 0);
    await t.nweb.app.media.photoRefs.retryPendingRatings();
    assert.equal(t.im.state.assets.get(data.assetId).exif.rating, 5);
    assert.ok(t.nweb.db.prepare('SELECT 1 FROM nweb_photo_protect WHERE asset_id=?').get(data.assetId));
    assert.equal((await t.raw(dad, updated.libraryMedia[0].url)).res.status, 200);
    const intel = await dad.req('POST', '/api/photos/intel', { json: { v:1, deviceId:'phone', src:'ios', examPx:1024,
      items:[{localId, resource:'photo', takenAt:'2026-11-17T01:00:00+09:00', w:4032,h:3024,burstPick:'auto',rev:{aes:1},aes:0.5,utility:false,fp:'AAAA',fpDim:2,fpEnc:'f16le',ph:'0123456789abcdef',labels:[['outdoor',0.8]],humans:1,backs:0,faces:[]}] } });
    assert.equal(intel.status, 200, JSON.stringify(intel.body));
    assert.deepEqual(intel.body.bound, [{localId,assetId:data.assetId}]);
    assert.equal(intel.body.rejected.length, 0);
    clock += 7 * 86400000 - 1000;
    t.nweb.app.backup.sweep();
    assert.ok(t.nweb.app.store.attachments.get(att));
    clock += 2000;
    t.nweb.app.backup.sweep();
    assert.equal(t.nweb.app.store.attachments.get(att), null);
    assert.equal(t.nweb.db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_pending_refs').get().n, 0);
  } finally { await t.teardown(); }
});

test('original first, pending edits/deletion, 30-day overdue paging and native card summary', async () => {
  let clock = Date.now();
  const t = await setupImmich({ nwebOpts: { now: () => clock } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const mom = await t.bound('mom');
    const { data } = await upload(t, dad, 'early');
    t.im.state.assets.get(data.assetId).exif.latitude = 35;
    t.im.state.assets.get(data.assetId).exif.longitude = 139;
    const att = await preview(dad, 'early');
    const p = await publish(dad, att, 'early');
    assert.equal(p.status, 201, JSON.stringify(p.body));
    assert.equal(p.body.post.libraryMedia[0].id, data.assetId);
    assert.equal(p.body.post.libraryMedia[0].lat, undefined);
    assert.equal(p.body.post.libraryMedia[0].lng, undefined);
    const lateAtt = await preview(dad, 'late');
    const late = await publish(dad, lateAtt, 'late');
    assert.equal(late.status, 201, JSON.stringify(late.body));
    clock += 30 * 86400000;
    assert.equal((await dad.req('GET', '/api/photos/pending?limit=201')).status, 400);
    const overdue = await dad.req('GET', '/api/photos/pending?limit=1');
    assert.equal(overdue.body.items[0].postId, late.body.post.id);
    assert.equal((await mom.req('GET', '/api/photos/pending')).body.items.length, 0);
    t.nweb.app.backup.sweep();
    const reminders = t.nweb.app.store.inbox.page(t.users.dad.id).items.filter(item => item.system?.kind === 'photo_pending_overdue');
    assert.equal(reminders.length, 1);
    assert.equal(reminders[0].system.ref, late.body.post.id);
    t.nweb.app.backup.sweep();
    assert.equal(t.nweb.app.store.inbox.page(t.users.dad.id).items.filter(item => item.system?.kind === 'photo_pending_overdue').length, 1);
    assert.equal((await dad.req('DELETE', `/api/posts/${late.body.post.id}`)).status, 200);
    assert.equal((await dad.req('GET', '/api/photos/pending')).body.items.length, 0);
    clock += 7 * 86400000;
    t.nweb.app.backup.sweep();
    assert.equal(t.nweb.app.store.attachments.get(lateAtt), null);
    const summary = { deviceId:'phone',cards:[{id:'cull-day',kind:'cull',eventId:'cull-day',start:'2026-11-17T01:00:00Z',end:'2026-11-17T02:00:00Z',localIds:['a'],status:'new',version:1}] };
    assert.equal((await dad.req('POST', '/api/photos/cards/sync', {json:summary})).status, 200);
    assert.equal((await dad.req('GET', '/api/photos/cards')).body.cards.length, 1);
    assert.equal((await mom.req('GET', '/api/photos/cards')).body.cards.length, 0);
    assert.equal((await dad.req('GET', '/api/photos/cards?limit=201')).status, 400);
    const invalid = await dad.req('POST', '/api/photos/intel', {json:{deviceId:'phone',items:Array(201).fill({localId:'a'})}});
    assert.equal(invalid.status, 400);
  } finally { await t.teardown(); }
});


test('trash HTTP: cull uses soft delete, list and restore selected assets only', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const admin = await t.login('boss');
    await admin.req('PUT', '/api/admin/media/photos', {json:{source:'immich',allowTrash:true}});
    const id = t.fam.dadPlain.id;
    const cull = await dad.req('POST', '/api/photos/cull', { json: { ids: [id, t.fam.momA.id] } });
    assert.equal(cull.status, 200, JSON.stringify(cull.body));
    assert.deepEqual(cull.body.trashed, [id]);
    assert.equal(t.im.state.assets.get(id).isTrashed, true);
    const list = await dad.req('GET', '/api/photos/trash');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.ok(list.body.items.some((it) => it.id === id));
    const restored = await dad.req('POST', '/api/photos/trash/restore', { json: { ids: [id, t.fam.momA.id] } });
    assert.equal(restored.status, 200, JSON.stringify(restored.body));
    assert.deepEqual(restored.body.restored, [id]);
    assert.equal(t.im.state.assets.get(id).isTrashed, false);
  } finally { await t.teardown(); }
});


test('deleting a post during pending rating callback never resurrects its reference', async () => {
  const t = await setupImmich();
  let release;
  let uploading;
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const att = await preview(dad,'race');
    const posted = await publish(dad,att,'race');
    assert.equal(posted.status,201);
    await upload(t,dad,'race');
    const im = t.nweb.app.media.immich;
    const original = im.call.bind(im);
    let entered;
    const gate = new Promise(r=>{release=r;});
    const reached = new Promise(r=>{entered=r;});
    im.call = async (...args) => {
      entered();
      await gate;
      return original(...args);
    };
    uploading = t.nweb.app.media.photoRefs.retryPendingRatings();
    let timeout;
    try {
      await Promise.race([reached,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('callback not reached')),3000);})]);
    } finally {clearTimeout(timeout);}
    assert.equal((await dad.req('DELETE',`/api/posts/${posted.body.post.id}`)).status,200);
    release();
    await uploading;
    assert.equal(t.nweb.db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_post_ref').get().n,0);
    assert.equal(t.nweb.db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_protect').get().n,1);
  } finally {release?.(); if(uploading)await uploading; await t.teardown();}
});
