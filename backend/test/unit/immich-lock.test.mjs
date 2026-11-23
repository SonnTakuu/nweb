// 上锁文件夹专项：原生 Immich session token + NWeb session 隔离。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich, IM_PW } from './immich-helpers.mjs';

async function fixture(t) {
  const f = await setupImmich();
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  return { ...f, dad };
}

const root = '/api/photos/locked';

test('locked folder requires native bearer re-auth, keeps PIN state per NWeb session, and never uses API key unlock', async (t) => {
  const x = await fixture(t);
  const { im } = x;
  const before = im.state.requests.length;
  let r = await x.dad.req('GET', root + '/status');
  assert.equal(r.status, 200);
  assert.deepEqual([r.body.pinConfigured, r.body.needsPassword, r.body.unlocked], [null, true, false]);
  assert.equal(im.state.requests.slice(before).some((q) => q.path === '/auth/status' && q.auth === 'key'), false);

  r = await x.dad.req('POST', root + '/pin', { json: { pinCode: '123456' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(im.state.pinCodes.get(x.fam.dad.id), '123456');

  // A PIN cannot be sent to Immich with the bound API key.  The first unlock
  // must create a short-lived upstream session with the bound account.
  r = await x.dad.req('POST', root + '/unlock', { json: { pinCode: '123456' } });
  assert.equal(r.body.error.code, 'locked_reauth_required');
  r = await x.dad.req('POST', root + '/unlock', { json: { pinCode: '123456', password: 'wrong' } });
  assert.equal(r.body.error.code, 'locked_reauth_failed');
  r = await x.dad.req('POST', root + '/unlock', { json: { pinCode: '123456', password: IM_PW.dad } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const lockRequests = im.state.requests.slice(before).filter((q) => q.path.startsWith('/auth/session/'));
  assert.ok(lockRequests.some((q) => q.path === '/auth/session/unlock' && q.auth === 'session'));
  assert.equal(lockRequests.some((q) => q.path === '/auth/session/unlock' && q.auth === 'key'), false);
  assert.equal(im.state.requests.slice(before).some((q) => q.path === '/auth/status' && q.auth === 'key'), false);

  r = await x.dad.req('GET', root);
  assert.equal(r.status, 200);
  assert.ok(r.body.buckets.some((b) => b.key === '2026-09-01'));
  r = await x.dad.req('GET', root + '/2026-09-01');
  assert.deepEqual(r.body.items.map((it) => [it.id, it.visibility]), [[x.fam.dadLocked.id, 'locked']]);
  const image = await x.raw(x.dad, `${root}/item/${x.fam.dadLocked.id}/image?size=thumb`);
  assert.equal(image.res.status, 200);
  assert.equal(image.res.headers.get('cache-control'), 'private, no-store');

  // Ordinary timeline/detail/image paths remain blind to a locked asset.
  assert.equal((await x.dad.req('GET', `/api/photos/${x.fam.dadLocked.id}`)).status, 404);
  assert.equal((await x.raw(x.dad, `/api/photos/${x.fam.dadLocked.id}/image?size=thumb`)).res.status, 404);

  // Manual lock keeps the short-lived upstream login session. PIN alone is
  // enough to unlock again in the same NWeb session.
  assert.equal((await x.dad.req('POST', root + '/lock')).status, 200);
  assert.equal((await x.dad.req('GET', root)).body.error.code, 'locked_session_required');
  r = await x.dad.req('POST', root + '/unlock', { json: { pinCode: '123456' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // A second browser session for the same NWeb user is not elevated.
  const other = await x.login('dad');
  r = await other.req('GET', root + '/status');
  assert.deepEqual([r.body.pinConfigured, r.body.needsPassword, r.body.unlocked], [null, true, false]);
  r = await other.req('GET', root);
  assert.equal(r.body.error.code, 'locked_session_required');
});

test('首次密码验证能区分已有 PIN 与未设置 PIN，且状态查询只用 bearer session', async (t) => {
  const x = await fixture(t);
  const before = x.im.state.requests.length;
  let r = await x.dad.req('POST', root + '/unlock', { json: { password: IM_PW.dad } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual([r.body.pinConfigured, r.body.needsPassword, r.body.unlocked], [false, false, false]);
  r = await x.dad.req('POST', root + '/pin', { json: { pinCode: '654321' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(x.im.state.pinCodes.get(x.fam.dad.id), '654321');

  const other = await x.login('dad');
  r = await other.req('POST', root + '/unlock', { json: { password: IM_PW.dad } });
  assert.deepEqual([r.status, r.body.pinConfigured, r.body.needsPassword, r.body.unlocked], [200, true, false, false]);
  r = await other.req('POST', root + '/unlock', { json: { pinCode: '654321' } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sessionStatus = x.im.state.requests.slice(before).filter((q) => q.path === '/auth/status');
  assert.ok(sessionStatus.length > 0);
  assert.ok(sessionStatus.every((q) => q.auth === 'session'));
});

test('move in/out uses native visibility and locked video playback stays session-gated', async (t) => {
  const x = await fixture(t);
  const video = x.im.addAsset(x.fam.dad, { type: 'VIDEO', visibility: 'locked', fileCreatedAt: '2026-08-01T02:00:00.000Z' });
  let r = await x.dad.req('POST', root + '/pin', { json: { pinCode: '654321' } });
  assert.equal(r.status, 200);
  r = await x.dad.req('POST', root + '/unlock', { json: { pinCode: '654321', password: IM_PW.dad } });
  assert.equal(r.status, 200, JSON.stringify(r.body));

  // Moving into the folder is owner-only and does not expose the asset.
  r = await x.dad.req('PUT', root + '/assets', { json: { ids: [x.fam.dadPlain.id], locked: true } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.updated, [x.fam.dadPlain.id]);
  assert.equal((await x.dad.req('GET', `/api/photos/timeline/2026-11-01`)).body.items.some((it) => it.id === x.fam.dadPlain.id), false);

  r = await x.dad.req('POST', root + '/unlock', { json: { pinCode: '654321', password: IM_PW.dad } });
  assert.equal(r.status, 200);
  r = await x.dad.req('GET', root + '/2026-08-01');
  assert.equal(r.body.items[0].kind, 'video');
  const stream = await x.raw(x.dad, `${root}/item/${video.id}/stream`);
  assert.equal(stream.res.status, 200);
  assert.ok(stream.buf.length > 0);

  r = await x.dad.req('PUT', root + '/assets', { json: { ids: [video.id], locked: false } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(r.body.updated, [video.id]);
  assert.equal((await x.dad.req('GET', root + '/2026-08-01')).body.items.length, 0);
});

test('forgotten PIN can be reset with the Immich password, then setup again', async (t) => {
  const x = await fixture(t);
  assert.equal((await x.dad.req('POST', root + '/pin', { json: { pinCode: '123456' } })).status, 200);
  let r = await x.dad.req('DELETE', root + '/pin', { json: { password: IM_PW.dad } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  r = await x.dad.req('GET', root + '/status');
  assert.deepEqual([r.body.pinConfigured, r.body.needsPassword, r.body.unlocked], [null, true, false]);
  assert.equal((await x.dad.req('POST', root + '/unlock', { json: { pinCode: '123456', password: IM_PW.dad } })).body.error.code, 'locked_pin_required');
  assert.equal((await x.dad.req('POST', root + '/pin', { json: { pinCode: '654321' } })).status, 200);
});



