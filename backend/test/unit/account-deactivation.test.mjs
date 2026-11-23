import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setupImmich } from './immich-helpers.mjs';
import { authorizeParticipants } from './coedit-fixtures.mjs';

const jpeg = Buffer.concat([Buffer.from([255, 216, 255, 224]), Buffer.from('deactivation-original')]);

async function upload(t, who, { path = '/api/photos/backup/assets', method = 'POST', bytes = jpeg, headers = {} } = {}) {
  return t.nweb.app.request(path, { method, body: bytes, headers: {
    ...(who.bearer ? { authorization: `Bearer ${who.bearer}` } : { cookie: who.cookie }),
    'content-type': 'image/jpeg', 'content-length': String(bytes.length),
    'x-nweb-filename': 'original.jpg', 'x-nweb-local-id': 'pending/1',
    'x-nweb-resource': 'photo', 'x-nweb-priority': 'post', 'x-nweb-intel': 'pending', ...headers,
  } });
}

async function setup(opts) {
  const t = await setupImmich(opts);
  const admin = await t.connect();
  const dad = await t.bound('dad');
  const mom = await t.bound('mom');
  const r = await mom.req('POST', '/api/photos/backup/devices', { json: { deviceName: 'phone' } });
  assert.equal(r.status, 201);
  const device = { bearer: r.body.token, id: r.body.id };
  t.nweb.secrets.add(device.bearer);
  return { t, admin, dad, mom, device };
}

async function disable(admin, id, disabled = true) {
  const r = await admin.req('PATCH', `/api/admin/users/${id}`, { json: { disabled } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
}

async function pendingPost(t, dad, mom) {
  const f = new FormData();
  f.append('deviceId', 'phone'); f.append('localId', 'pending/1');
  f.append('file', new File([jpeg], 'preview.jpg', { type: 'image/jpeg' }));
  const preview = await mom.req('POST', '/api/photos/preview', { form: f });
  assert.equal(preview.status, 201);
  const post = new FormData(); post.append('content', 'family'); post.append('visibility', 'workspace');
  const p = await dad.req('POST', '/api/posts', { form: post });
  assert.equal(p.status, 201);
  authorizeParticipants(t.nweb, p.body.post.id, t.users.mom);
  const added = await mom.req('POST', `/api/posts/${p.body.post.id}/media`, { json: { add: [
    { source: 'library', pending: { deviceId: 'phone', localId: 'pending/1' }, previewAttachmentId: preview.body.attachmentId },
  ] } });
  assert.equal(added.status, 200, JSON.stringify(added.body));
  return added.body.post;
}

test('账号删除后补原图和智能上报拒绝；既有清理周期作废遗留续传', async () => {
  const { t, mom, device } = await setup();
  try {
    const partial = await upload(t, device, { bytes: jpeg.subarray(0, 5), headers: { 'upload-complete': '?0' } });
    const path = new URL(partial.headers.get('location')).pathname;
    const id = path.split('/').at(-1);
    t.nweb.db.prepare('DELETE FROM user WHERE id=?').run(t.users.mom.id);
    for (const who of [mom, device]) {
      await unauthenticated(await upload(t, who));
      await unauthenticated(await upload(t, who, { path, method: 'PATCH' }));
      const headers = who.bearer ? { authorization: `Bearer ${who.bearer}` } : { cookie: who.cookie };
      for (const endpoint of ['/api/photos/intel', '/api/photos/cards/sync']) {
        await unauthenticated(await t.nweb.app.request(endpoint, { method: 'POST', headers, body: '{}' }));
      }
    }
    t.nweb.app.backup.sweep();
    assert.equal(t.nweb.store.backup.uploads.get(id), undefined);
    assert.equal(existsSync(join(t.nweb.app.backup.tmpDir, `${id}.part`)), false);
  } finally { await t.teardown(); }
});

test('收片段期间停用：在途请求不再进入换正，恢复后也不能继续该会话', async () => {
  const { t, admin, device } = await setup();
  try {
    let started;
    const receiving = new Promise((resolve) => { started = resolve; });
    let path;
    const body = new ReadableStream({ pull() { started(); }, cancel() {} });
    const response = t.nweb.app.fetch(new Request('https://nweb.test/api/photos/backup/assets', {
      method: 'POST', body, duplex: 'half', headers: {
        authorization: `Bearer ${device.bearer}`, 'content-type': 'image/jpeg', 'content-length': String(jpeg.length),
        'x-nweb-filename': 'original.jpg', 'x-nweb-local-id': 'pending/1', 'upload-complete': '?1',
      },
    }), { outgoing: { req: { httpVersion: '1.1' }, _writeRaw(head) { path = new URL(/\r\nlocation: (\S+)\r\n/.exec(head)[1]).pathname; } } });
    await receiving;
    // 104 先发出，随后 receive() 才装好读流；等待服务确实在接收。
    while (!path || t.nweb.app.backup.activeCount === 0) await new Promise((r) => setImmediate(r));
    await disable(admin, t.users.mom.id);
    await unauthenticated(await response);
    assert.equal(t.im.state.uploads.length, 0);
    await disable(admin, t.users.mom.id, false);
    const enabled = await t.login('mom');
    const old = await upload(t, enabled, { path, method: 'PATCH' });
    assert.equal(old.status, 404);
  } finally { await t.teardown(); }
});

for (const resumable of [false, true]) {
  test(`预检期间停用又恢复：旧${resumable ? '续传' : '直传'}请求仍拒绝`, async () => {
    let entered, resume;
    const waiting = new Promise((r) => { entered = r; });
    const gate = new Promise((r) => { resume = r; });
    const { t, admin, mom } = await setup({ nwebOpts: { mediaFetch: async (url, opts) => {
      const r = await fetch(url, opts);
      if (String(url).includes('/server/media-types')) { entered(); await gate; }
      return r;
    } } });
    try {
      const request = upload(t, mom, { headers: resumable ? { 'upload-complete': '?0' } : {} });
      await waiting;
      await disable(admin, t.users.mom.id);
      await disable(admin, t.users.mom.id, false);
      resume();
      await unauthenticated(await request);
      assert.equal(t.nweb.store.backup.uploads.countOpen(t.users.mom.id), 0);
      assert.equal(t.im.state.uploads.length, 0);
    } finally { resume(); await t.teardown(); }
  });
}

test('直传正在向上游送流时停用：取消原请求且不换正', async () => {
  const { t, admin, mom } = await setup();
  let resume;
  const gate = new Promise((r) => { resume = r; });
  try {
    const p = await pendingPost(t, (await t.login('dad')), mom);
    let entered;
    const waiting = new Promise((r) => { entered = r; });
    const body = new ReadableStream({ async pull(c) { entered(); await gate; c.enqueue(jpeg); c.close(); } }, { highWaterMark: 0 });
    const response = t.nweb.app.request('/api/photos/backup/assets', { method: 'POST', body, duplex: 'half', headers: {
      cookie: mom.cookie, 'content-type': 'image/jpeg', 'content-length': String(jpeg.length),
      'x-nweb-filename': 'original.jpg', 'x-nweb-local-id': 'pending/1',
    } });
    await waiting;
    await disable(admin, t.users.mom.id);
    resume();
    await unauthenticated(await response);
    assert.equal(t.nweb.db.prepare('SELECT bound_at FROM nweb_photo_pending_refs WHERE ref_id=?').get(p.libraryMedia[0].refId).bound_at, null);
    assert.equal(t.im.state.uploads.length, 0);
  } finally { resume(); await t.teardown(); }
});

for (const endpoint of ['/api/photos/intel', '/api/photos/cards/sync']) {
  for (const via of ['session', 'device']) {
    test(`读体期间停用：${via} ${endpoint} 拒绝写入`, async () => {
      const { t, admin, mom, device } = await setup();
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      try {
        let entered;
        const reading = new Promise((resolve) => { entered = resolve; });
        const payload = endpoint.endsWith('/intel')
          ? { deviceId: 'phone', items: [{ localId: 'race-intel', aes: 0.5 }] }
          : { deviceId: 'phone', cards: [{ id: 'race-card', eventId: 'race-card', kind: 'cull', start: 1, end: 2, localIds: ['a'], status: 'new', version: 1 }] };
        payload.deviceId = via === 'device' ? device.id : 'phone';
        const body = new ReadableStream({ async pull(c) {
          entered();
          await gate;
          c.enqueue(Buffer.from(JSON.stringify(payload)));
          c.close();
        } }, { highWaterMark: 0 });
        const response = t.nweb.app.request(endpoint, { method: 'POST', body, duplex: 'half', headers: {
          'content-type': 'application/json',
          ...(via === 'device' ? { authorization: `Bearer ${device.bearer}` } : { cookie: mom.cookie }),
        } });
        await reading;
        await disable(admin, t.users.mom.id);
        release();
        await unauthenticated(await response);
        assert.equal(t.nweb.store.photoIntel.getIntel(t.users.mom.id, payload.deviceId, 'race-intel'), null);
        assert.deepEqual(t.nweb.store.photoIntel.listCards(t.users.mom.id), []);
      } finally { release(); await t.teardown(); }
    });
  }
}

const unauthenticated = async (r) => {
  assert.equal(r.status, 401);
  assert.equal((await r.json()).error.code, 'unauthenticated');
};

test('停用后拒绝补原图、体检和卡片；待定小图和已上传照片不变，恢复可新上传但旧续传作废', async () => {
  const { t, admin, dad, mom, device } = await setup();
  try {
    const p = await pendingPost(t, dad, mom);
    const completed = await upload(t, mom, { headers: { 'x-nweb-local-id': 'completed/1' } });
    assert.equal(completed.status, 201);
    const assetId = (await completed.json()).assetId;
    const partial = await upload(t, device, { bytes: jpeg.subarray(0, 5), headers: { 'upload-complete': '?0' } });
    assert.equal(partial.status, 201);
    const path = new URL(partial.headers.get('location')).pathname;
    const id = path.split('/').at(-1);
    const file = join(t.nweb.app.backup.tmpDir, `${id}.part`);
    assert.ok(existsSync(file));
    await disable(admin, t.users.mom.id);
    for (const who of [mom, device]) {
      await unauthenticated(await upload(t, who));
      await unauthenticated(await upload(t, who, { path, method: 'PATCH', headers: { 'upload-offset': '5', 'upload-complete': '?1' } }));
      const headers = who.bearer ? { authorization: `Bearer ${who.bearer}` } : { cookie: who.cookie };
      for (const endpoint of ['/api/photos/intel', '/api/photos/cards/sync']) {
        await unauthenticated(await t.nweb.app.request(endpoint, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: '{}' }));
      }
    }
    assert.equal(t.nweb.store.backup.uploads.get(id), undefined);
    assert.equal(existsSync(file), false);
    const current = await dad.req('GET', `/api/posts/${p.id}`);
    assert.deepEqual(current.body.post.libraryMedia, p.libraryMedia);
    assert.equal((await t.raw(dad, p.libraryMedia[0].url)).res.status, 200);
    assert.ok(t.im.state.assets.has(assetId));
    assert.equal(t.nweb.db.prepare('SELECT bound_at FROM nweb_photo_pending_refs WHERE ref_id=?').get(p.libraryMedia[0].refId).bound_at, null);
    await disable(admin, t.users.mom.id, false);
    const enabled = await t.login('mom');
    const stale = await upload(t, enabled, { path, method: 'PATCH', headers: { 'upload-offset': '5', 'upload-complete': '?1' } });
    assert.equal(stale.status, 404);
    assert.equal((await stale.json()).error.code, 'upload_not_found');
    assert.equal((await dad.req('GET', `/api/posts/${p.id}`)).body.post.libraryMedia[0].provider, 'pending');
    assert.equal((await upload(t, enabled, { bytes: Buffer.concat([jpeg, Buffer.from('new')]), headers: { 'x-nweb-local-id': 'new/1' } })).status, 201);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});
