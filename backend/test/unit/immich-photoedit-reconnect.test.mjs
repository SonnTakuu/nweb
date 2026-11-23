import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setupImmich, IM_PW } from './immich-helpers.mjs';
import { KEY_PERMISSIONS_REQUIRED } from '../../src/media/immich.mjs';

const recipe = { renderVersion: 'synthetic-reconnect-v1' };
const validators = {
  validateSource: async () => ({ ok: true, hdr: 'sdr' }),
  validateOutput: async () => ({ ok: true, hdr: 'sdr', width: 4032, height: 3024, mime: 'image/jpeg' }),
};

const bindingRow = (f, userId) => f.nweb.db.prepare('SELECT * FROM nweb_immich_binding WHERE user_id = ?').get(userId);

test('a new normal login key includes the photo editor permissions before editing is enabled', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  // The first create request contains a future permission that this server
  // rejects. The compatibility retry must still retain profile-image and
  // editor permissions supported by the current server.
  f.im.state.unknownPermissions.add('session.lock');
  f.im.resetRequests();
  await f.bound('dad');
  const [key] = f.im.state.keys.values();
  for (const permission of ['asset.edit.get', 'asset.copy', 'sharedLink.read', 'sharedLink.update', 'stack.read', 'stack.create', 'stack.update', 'userProfileImage.update']) {
    assert.ok(key.permissions.includes(permission), permission);
  }
  assert.ok(f.im.state.requests.filter((request) => request.path === '/api-keys')
    .some((request) => request.body.permissions.includes('userProfileImage.update')));
});

test('photo-edit reconnect replaces an insufficient login key without changing identity data', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true, photoEditOpts: validators } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  const asset = [...f.im.state.assets.values()].find((item) => item.ownerId === f.fam.dad.id && item.visibility === 'timeline' && item.type === 'IMAGE' && !item.livePhotoVideoId);
  const contextPath = `/api/photo-edit/photos/${asset.id}`;

  const firstContext = await dad.req('GET', contextPath);
  assert.equal(firstContext.status, 200, JSON.stringify(firstContext.body));
  const identityBefore = f.nweb.app.media.photoEdit.identities.find(f.im.url, asset.id);
  const rowBefore = bindingRow(f, f.users.dad.id);
  const oldKey = [...f.im.state.keys.values()].find((key) => key.id === rowBefore.key_id);
  assert.ok(oldKey);

  // Simulate a key issued before editor permissions were requested. The
  // physical key is left intact; the service must honor the persisted ACL.
  f.nweb.db.prepare('UPDATE nweb_immich_binding SET key_perms_json = ? WHERE user_id = ?')
    .run(JSON.stringify(KEY_PERMISSIONS_REQUIRED), f.users.dad.id);
  const blocked = await dad.req('GET', contextPath);
  assert.deepEqual([blocked.status, blocked.body.canReplace, blocked.body.replaceReason], [200, false, 'immich_key_insufficient']);

  const rebound = await dad.req('PUT', '/api/immich/binding', {
    json: { email: 'owner-a@example.invalid', password: IM_PW.dad, reconnect: true },
  });
  assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
  const rowAfter = bindingRow(f, f.users.dad.id);
  assert.equal(rowAfter.server_id, rowBefore.server_id);
  assert.equal(rowAfter.immich_user_id, rowBefore.immich_user_id);
  assert.equal(rowAfter.created_at, rowBefore.created_at);
  assert.notEqual(rowAfter.key_id, rowBefore.key_id);
  assert.equal(f.im.state.keys.has(oldKey.secret), false, 'old NWEB key is revoked only after replacement succeeds');

  const identityAfterReconnect = f.nweb.app.media.photoEdit.identities.find(f.im.url, asset.id);
  assert.deepEqual(identityAfterReconnect, identityBefore, 'reconnect does not clear the photo-edit identity row');
  const op = randomUUID();
  const opened = await dad.req('POST', `${contextPath}/operations`, {
    json: { operationId: op, expectedRevision: 0, action: 'replace', recipe },
  });
  assert.equal(opened.status, 200, JSON.stringify(opened.body));
  const upload = await f.nweb.app.request(`/api/photo-edit/operations/${op}/output?filename=reconnected.jpg`, {
    method: 'PUT',
    headers: { cookie: dad.cookie, 'content-length': '12', 'content-type': 'image/jpeg' },
    body: 'reconnected!',
  });
  assert.equal(upload.status, 200, await upload.clone().text());
  const committed = await dad.req('POST', `/api/photo-edit/operations/${op}/commit`, { json: {} });
  assert.equal(committed.status, 200, JSON.stringify(committed.body));
  assert.equal(committed.body.state, 'committed');
  const identityAfterEdit = f.nweb.app.media.photoEdit.identities.find(f.im.url, asset.id);
  assert.equal(identityAfterEdit.id, identityBefore.id);
  assert.equal(identityAfterEdit.serverId, identityBefore.serverId);
  assert.equal(identityAfterEdit.ownerId, identityBefore.ownerId);
  assert.equal(identityAfterEdit.revision, 1);
  assert.notEqual(identityAfterEdit.currentAssetId, identityBefore.currentAssetId);
  f.assertNoSecrets();
});

test('photo-edit reconnect rejects a changed account and keeps the old binding', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  const before = bindingRow(f, f.users.dad.id);
  const oldKey = [...f.im.state.keys.values()].find((key) => key.id === before.key_id);
  f.im.resetRequests();

  const rejected = await dad.req('PUT', '/api/immich/binding', {
    json: { email: 'stranger@else.test', password: IM_PW.stranger, reconnect: true },
  });
  assert.equal(rejected.status, 409, JSON.stringify(rejected.body));
  assert.equal(rejected.body.error.code, 'account_changed');
  const after = bindingRow(f, f.users.dad.id);
  assert.deepEqual(after, before, 'a rejected reconnect does not rewrite the row');
  assert.ok(f.im.state.keys.has(oldKey.secret), 'a rejected reconnect does not revoke the old key');
  assert.deepEqual(f.im.state.requests.filter((request) => request.path === '/api-keys').map((request) => request.method), []);
  assert.equal(f.im.state.sessions.size, 0, 'temporary wrong-account login is logged out');
  f.assertNoSecrets();
});

test('reconnect also accepts a pasted key for the same Immich account', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  const before = bindingRow(f, f.users.dad.id);
  const oldKey = [...f.im.state.keys.values()].find((key) => key.id === before.key_id);
  const replacement = f.im.issueKey(f.fam.dad, { permissions: ['all'] });
  const rebound = await dad.req('PUT', '/api/immich/binding', {
    json: { apiKey: replacement.secret, reconnect: true },
  });
  assert.equal(rebound.status, 200, JSON.stringify(rebound.body));
  const after = bindingRow(f, f.users.dad.id);
  assert.equal(after.server_id, before.server_id);
  assert.equal(after.immich_user_id, before.immich_user_id);
  assert.equal(after.key_id, replacement.id);
  assert.equal(f.im.state.keys.has(oldKey.secret), false);
  assert.equal(f.im.state.keys.has(replacement.secret), true);
  f.assertNoSecrets();
});

test('reconnect never takes over a key that still lacks editor permissions', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  const before = bindingRow(f, f.users.dad.id);
  const oldKey = [...f.im.state.keys.values()].find((key) => key.id === before.key_id);
  f.nweb.db.prepare('UPDATE nweb_immich_binding SET key_perms_json = ? WHERE user_id = ?')
    .run(JSON.stringify(KEY_PERMISSIONS_REQUIRED), f.users.dad.id);
  const weakBinding = bindingRow(f, f.users.dad.id);
  f.im.state.unknownPermissions.add('asset.edit.get');
  const rejected = await dad.req('PUT', '/api/immich/binding', {
    json: { email: 'owner-a@example.invalid', password: IM_PW.dad, reconnect: true },
  });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.equal(rejected.body.error.code, 'immich_key_insufficient');
  assert.deepEqual(rejected.body.error.missing, ['asset.edit.get', 'asset.copy', 'asset.delete', 'sharedLink.read', 'sharedLink.update', 'stack.read', 'stack.create', 'stack.update']);
  assert.deepEqual(bindingRow(f, f.users.dad.id), weakBinding, 'weak reconnect leaves the old binding intact');
  assert.equal(f.im.state.keys.size, 1, 'the newly created weak key is collected');
  assert.equal(f.im.state.keys.has(oldKey.secret), true);
  assert.equal(f.im.state.sessions.size, 0);
  f.assertNoSecrets();
});

test('pasted reconnect also requires all editor permissions without revoking user-owned keys', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  const before = bindingRow(f, f.users.dad.id);
  const oldKey = [...f.im.state.keys.values()].find((key) => key.id === before.key_id);
  const weak = f.im.issueKey(f.fam.dad, { permissions: [...KEY_PERMISSIONS_REQUIRED] });
  const rejected = await dad.req('PUT', '/api/immich/binding', {
    json: { apiKey: weak.secret, reconnect: true },
  });
  assert.equal(rejected.status, 400, JSON.stringify(rejected.body));
  assert.equal(rejected.body.error.code, 'immich_key_insufficient');
  assert.deepEqual(bindingRow(f, f.users.dad.id), before);
  assert.equal(f.im.state.keys.has(oldKey.secret), true);
  assert.equal(f.im.state.keys.has(weak.secret), true, 'a pasted key remains user-owned after rejection');
  f.assertNoSecrets();
});

test('editor-enabled binding falls back cleanly on an older Immich permission set', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  f.im.state.unknownPermissions.add('asset.edit.get');
  const dad = await f.login('dad');
  const result = await dad.req('PUT', '/api/immich/binding', {
    json: { email: 'owner-a@example.invalid', password: IM_PW.dad },
  });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const key = [...f.im.state.keys.values()][0];
  assert.ok(key.permissions.includes('asset.read'));
  assert.equal(key.permissions.includes('asset.edit.get'), false);
  assert.equal(key.permissions.includes('asset.copy'), false);
  assert.equal(key.permissions.includes('userProfileImage.update'), false);
  assert.equal(f.im.state.sessions.size, 0);
  f.assertNoSecrets();
});


test('an unrelated unsupported permission still allows an editor-capable reconnect', async (t) => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  const dad = await f.bound('dad');
  f.im.resetRequests();
  f.im.state.unknownPermissions.add('session.lock');
  const response = await dad.req('PUT', '/api/immich/binding', {
    json: { email: 'owner-a@example.invalid', password: IM_PW.dad, reconnect: true },
  });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const context = await dad.req('GET', '/api/photo-edit/photos/' + f.fam.dadPlain.id);
  assert.equal(context.body.canReplace, true);
  assert.equal(f.im.state.keys.size, 1);
  assert.ok(f.im.state.requests.filter((request) => request.path === '/api-keys')
    .some((request) => request.body.permissions.includes('userProfileImage.update')));
  const row = bindingRow(f, f.users.dad.id);
  const key = [...f.im.state.keys.values()].find((candidate) => candidate.id === row.key_id);
  assert.ok(key.permissions.includes('userProfileImage.update'));
});
