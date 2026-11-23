import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { startImmichDouble, seedFamily } from './immich-double.mjs';
import { testGuard } from './immich-helpers.mjs';
import { createImmichPhotoEditAdapter } from '../../src/media/immich-photoedit.mjs';
import { createImmichUploader } from '../../src/media/immich-upload.mjs';
import { createPhotoEditService } from '../../src/photoedit/service.mjs';

const guard = { check: async () => {} };

const editorPermissions = [
  'asset.read', 'asset.view', 'asset.download', 'asset.upload', 'asset.delete', 'asset.edit.get', 'asset.copy',
  'sharedLink.read', 'sharedLink.update', 'stack.read', 'stack.create', 'stack.update', 'album.read',
];

async function serviceFixture(t, { permissions = ['all'] } = {}) {
  const db = tempDb();
  migrate(db.db);
  const im = await startImmichDouble();
  const owner = im.addUser({ email: 'photoedit-contract@example.test', password: 'synthetic' });
  const asset = im.addAsset(owner);
  const key = im.issueKey(owner, { permissions });
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: testGuard() });
  const viewer = { userId: 1, serverId: 'contract-server', me: owner.id, cred: { apiKey: key.secret }, src: { photoEdit: adapter } };
  const store = { users: { getById: () => ({ disabled: false }) } };
  const media = { photosSource: () => 'immich', immich: { viewer: () => viewer, binding: { row: () => ({ keyId: key.id, updatedAt: 1 }) } } };
  const jobs = [];
  const build = (opts = {}) => {
    const service = createPhotoEditService({
      db: db.db, store, media, config: { photoEdit: true, dataDir: db.dir }, sessionValid: () => true,
      peopleWait: async () => {}, peopleAttempts: 3, ...opts,
    });
    const commit = service.commit;
    service.commit = async (...args) => {
      const result = await commit(...args);
      if (result.peopleState === 'waiting') jobs.push([service, args[2]]);
      return result;
    };
    return service;
  };
  t.after(async () => {
    const deadline = Date.now() + 1500;
    while (jobs.some(([service, id]) => service.identities.get(id)?.payload.peopleState === 'waiting') && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await im.close();
    db.cleanup();
  });
  return { db, im, owner, asset, key, viewer, media, build };
}

const validators = {
  validateSource: async () => ({ ok: true, hdr: 'sdr' }),
  validateOutput: async () => ({ ok: true, hdr: 'sdr', width: 4032, height: 3024, mime: 'image/jpeg' }),
};

async function stage(service, fixture, bytes, photoId = fixture.asset.id) {
  const operationId = randomUUID();
  const photo = service.identities.find(fixture.viewer.serverId, photoId);
  await service.open(1, 'photoedit-session', photoId, {
    operationId, expectedRevision: photo?.revision ?? 0, action: 'replace', recipe: { renderVersion: 'contract-regression-v1' },
  });
  await service.upload(1, 'photoedit-session', operationId, {
    stream: new Blob([bytes]).stream(), size: bytes.length, type: 'image/jpeg', filename: 'edited.jpg',
  });
  return operationId;
}

test('v3.4.1 metadata update accepts a null rating but requires a numeric GPS pair', async (t) => {
  const im = await startImmichDouble();
  t.after(() => im.close());
  const family = seedFamily(im);
  const cred = { apiKey: im.issueKey(family.dad).secret };
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard });

  await assert.rejects(
    adapter.update(cred, family.dadPlain.id, { rating: null, latitude: null, longitude: null }),
    (error) => error.kind === 'bad_request' && error.status === 400,
  );
  await adapter.update(cred, family.dadPlain.id, { rating: null });
  await assert.rejects(adapter.update(cred, family.dadPlain.id, { latitude: 35.68 }), { kind: 'bad_request' });
  await assert.rejects(adapter.update(cred, family.dadPlain.id, { latitude: 35.68, longitude: null }), { kind: 'bad_request' });
  await assert.rejects(adapter.update(cred, family.dadPlain.id, { latitude: 90.01, longitude: 0 }), { kind: 'bad_request' });
  await assert.rejects(adapter.update(cred, family.dadPlain.id, { latitude: 0, longitude: -180.01 }), { kind: 'bad_request' });

  await adapter.update(cred, family.dadPlain.id, { latitude: 35.68, longitude: 139.76, rating: null });
  const detail = await adapter.getAsset(cred, family.dadPlain.id);
  assert.equal(detail.exifInfo.latitude, 35.68);
  assert.equal(detail.exifInfo.longitude, 139.76);
  assert.equal(detail.exifInfo.rating, null);
});

test('candidate trash is one-id soft delete, feature-gated, and visible to duplicate preflight', async (t) => {
  const im = await startImmichDouble();
  t.after(() => im.close());
  const family = seedFamily(im);
  const key = im.issueKey(family.dad, { permissions: ['asset.read', 'asset.upload', 'asset.delete'] });
  const cred = { apiKey: key.secret };
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard });

  await adapter.trashCandidate(cred, family.dadPlain.id);
  assert.equal(family.dadPlain.isTrashed, true);
  assert.notEqual(family.dadPlain.isDeleted, true);
  const trashRequest = im.state.requests.at(-1);
  assert.deepEqual([trashRequest.method, trashRequest.path, trashRequest.body], [
    'DELETE', '/assets', { ids: [family.dadPlain.id], force: false },
  ]);

  const duplicate = await adapter.bulkCheck(cred, family.dadPlain.checksum);
  assert.deepEqual(duplicate, {
    id: 'photoedit', action: 'reject', reason: 'duplicate', assetId: family.dadPlain.id, isTrashed: true,
  });

  await adapter.restoreCandidate(cred, family.dadPlain.id);
  assert.equal(family.dadPlain.isTrashed, false);
  assert.deepEqual(im.state.requests.at(-1).body, { ids: [family.dadPlain.id] });
});

test('candidate trash and restore enforce asset.delete without touching the original', async (t) => {
  const im = await startImmichDouble();
  t.after(() => im.close());
  const family = seedFamily(im);
  const key = im.issueKey(family.dad, { permissions: ['asset.read', 'asset.upload'] });
  const cred = { apiKey: key.secret };
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard });
  const before = Buffer.from(family.dadPlain.originalBytes);

  await assert.rejects(adapter.trashCandidate(cred, family.dadPlain.id), (error) => error.kind === 'forbidden' && error.status === 403);
  await assert.rejects(adapter.restoreCandidate(cred, family.dadPlain.id), (error) => error.kind === 'forbidden' && error.status === 403);
  assert.equal(family.dadPlain.isTrashed, false);
  assert.deepEqual(family.dadPlain.originalBytes, before);

  im.state.features.trash = false;
  await assert.rejects(adapter.trashCandidate(cred, family.dadPlain.id), { kind: 'trash_disabled' });
  assert.equal(family.dadPlain.isTrashed, false);
});

test('an uploaded asset can be read before EXIF processing finishes without a synthetic 409', async (t) => {
  const im = await startImmichDouble();
  t.after(() => im.close());
  const family = seedFamily(im);
  const key = im.issueKey(family.dad);
  const cred = { apiKey: key.secret };
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard });
  const candidate = im.addAsset(family.dad, { originalFileName: 'processing.jpg', originalBytes: Buffer.from('processing') });
  let reads = 0;
  im.state.assetDtoHook = (asset) => asset.id === candidate.id && reads++ < 2 ? 'pending' : null;

  const first = await adapter.getAsset(cred, candidate.id);
  assert.equal(first.exifInfo, undefined);
  const second = await adapter.getAsset(cred, candidate.id);
  assert.equal(second.exifInfo, undefined);
  const ready = await adapter.getAsset(cred, candidate.id);
  assert.equal(ready.exifInfo.description, '');
  assert.equal(im.state.requests.filter((request) => request.path === `/assets/${candidate.id}`).length, 3);
});

test('a soft-deleted candidate remains the duplicate for the same checksum', async (t) => {
  const im = await startImmichDouble();
  t.after(() => im.close());
  const family = seedFamily(im);
  const bytes = Buffer.from('same-edit-output');
  const candidate = im.addAsset(family.dad, {
    originalFileName: 'candidate.jpg',
    originalBytes: bytes,
    checksum: createHash('sha1').update(bytes).digest('base64'),
  });
  const key = im.issueKey(family.dad, { permissions: ['asset.read', 'asset.upload', 'asset.delete'] });
  const cred = { apiKey: key.secret };
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard });

  await adapter.trashCandidate(cred, candidate.id);
  const result = await adapter.bulkCheck(cred, candidate.checksum);
  assert.equal(result.action, 'reject');
  assert.equal(result.assetId, candidate.id);
  assert.equal(result.isTrashed, true);
});

test('replacement omits null GPS fields while retaining a null rating', async (t) => {
  const f = await serviceFixture(t);
  const service = f.build({
    ...validators,
    uploader: createImmichUploader({ baseUrl: f.im.url, guard: testGuard() }),
  });
  const operationId = await stage(service, f, Buffer.from('metadata-contract'));
  const result = await service.commit(1, 'photoedit-session', operationId);
  assert.equal(result.state, 'committed');

  const targetId = service.identities.get(operationId).payload.targetAssetId;
  const update = f.im.state.requests.find((request) => request.method === 'PUT' && request.path === `/assets/${targetId}` && Object.hasOwn(request.body ?? {}, 'dateTimeOriginal'));
  assert.equal(update.body.rating, null);
  assert.equal(Object.hasOwn(update.body, 'latitude'), false);
  assert.equal(Object.hasOwn(update.body, 'longitude'), false);
  assert.equal(f.asset.visibility, 'hidden');
  assert.equal(f.asset.isTrashed, false);
  assert.equal(f.im.state.assets.get(targetId).visibility, 'timeline');
});

test('metadata read-back tolerates a short EXIF processing delay without a 502', async (t) => {
  const f = await serviceFixture(t);
  f.im.state.assetProcessingDelayMs = 100;
  const service = f.build({
    ...validators,
    uploader: createImmichUploader({ baseUrl: f.im.url, guard: testGuard() }),
  });
  const operationId = await stage(service, f, Buffer.from('metadata-delay'));
  const result = await service.commit(1, 'photoedit-session', operationId);
  assert.equal(result.state, 'committed');
  assert.equal(service.identities.get(operationId).state, 'committed');
});

test('persistent EXIF processing leaves the operation failed and trashes only the candidate', async (t) => {
  const f = await serviceFixture(t);
  const originalBytes = Buffer.from(f.asset.originalBytes);
  const service = f.build({
    ...validators,
    uploader: createImmichUploader({ baseUrl: f.im.url, guard: testGuard() }),
  });
  const operationId = await stage(service, f, Buffer.from('processing-timeout'));
  const candidateId = service.identities.get(operationId).payload.targetAssetId;
  f.im.state.assetDtoHook = (asset) => asset.id === candidateId ? 'pending' : null;

  await assert.rejects(service.commit(1, 'photoedit-session', operationId), { code: 'photo_edit_metadata_processing' });
  const operation = service.identities.get(operationId);
  assert.equal(operation.state, 'failed');
  assert.equal(operation.payload.candidateTrashed, true);
  assert.equal(f.im.state.assets.get(candidateId).isTrashed, true);
  assert.equal(f.asset.visibility, 'timeline');
  assert.deepEqual(f.asset.originalBytes, originalBytes);
});

test('metadata permission failure soft-deletes only the candidate and preserves the original bytes', async (t) => {
  const f = await serviceFixture(t, { permissions: editorPermissions });
  const originalBytes = Buffer.from(f.asset.originalBytes);
  const service = f.build({
    ...validators,
    uploader: createImmichUploader({ baseUrl: f.im.url, guard: testGuard() }),
  });
  const operationId = await stage(service, f, Buffer.from('permission-failure'));
  await assert.rejects(service.commit(1, 'photoedit-session', operationId), (error) => error.code === 'photo_edit_permission_denied');

  const operation = service.identities.get(operationId);
  const candidate = f.im.state.assets.get(operation.payload.targetAssetId);
  assert.equal(operation.state, 'failed');
  assert.equal(operation.payload.candidateTrashed, true);
  assert.equal(candidate.isTrashed, true);
  assert.notEqual(candidate.isDeleted, true);
  assert.equal(f.asset.visibility, 'timeline');
  assert.equal(f.asset.isTrashed, false);
  assert.deepEqual(f.asset.originalBytes, originalBytes);
  assert.deepEqual(
    f.im.state.requests.filter((request) => request.method === 'DELETE' && request.path === '/assets').map((request) => request.body),
    [{ ids: [candidate.id], force: false }],
  );
});

test('a same-photo revision may restore its recorded trashed candidate, but another photo cannot claim it', async (t) => {
  const f = await serviceFixture(t, { permissions: editorPermissions });
  const service = f.build({
    ...validators,
    uploader: createImmichUploader({ baseUrl: f.im.url, guard: testGuard() }),
  });
  const bytes = Buffer.from('reusable-output');
  const failedId = await stage(service, f, bytes);
  await assert.rejects(service.commit(1, 'photoedit-session', failedId), { code: 'photo_edit_permission_denied' });
  const candidateId = service.identities.get(failedId).payload.targetAssetId;
  assert.equal(f.im.state.assets.get(candidateId).isTrashed, true);

  const other = f.im.addAsset(f.owner, { originalFileName: 'other.jpg' });
  const otherId = randomUUID();
  await service.open(1, 'photoedit-session', other.id, {
    operationId: otherId, expectedRevision: 0, action: 'replace', recipe: { renderVersion: 'contract-regression-v1' },
  });
  await assert.rejects(service.upload(1, 'photoedit-session', otherId, {
    stream: new Blob([bytes]).stream(), size: bytes.length, type: 'image/jpeg', filename: 'edited-again.jpg',
  }), { code: 'duplicate_output' });
  assert.equal(f.im.state.assets.get(candidateId).isTrashed, true);

  const beforeUploads = f.im.state.requests.filter((request) => request.method === 'POST' && request.path === '/assets').length;
  f.key.permissions = ['all'];
  const retryId = await stage(service, f, bytes);
  const retry = service.identities.get(retryId);
  assert.equal(retry.payload.targetAssetId, candidateId);
  assert.equal(f.im.state.assets.get(candidateId).isTrashed, false);
  assert.equal(f.im.state.requests.filter((request) => request.method === 'POST' && request.path === '/assets').length, beforeUploads);
  assert.equal((await service.commit(1, 'photoedit-session', retryId)).state, 'committed');
});

test('cleanup refusal keeps a verified hidden candidate reusable without deleting the original', async (t) => {
  const f = await serviceFixture(t, { permissions: editorPermissions });
  f.im.state.features.trash = false;
  const originalBytes = Buffer.from(f.asset.originalBytes);
  const service = f.build({
    ...validators,
    uploader: createImmichUploader({ baseUrl: f.im.url, guard: testGuard() }),
  });
  const bytes = Buffer.from('cleanup-refused-output');
  const failedId = await stage(service, f, bytes);
  await assert.rejects(service.commit(1, 'photoedit-session', failedId), { code: 'photo_edit_candidate_cleanup_failed' });

  const failed = service.identities.get(failedId);
  const candidateId = failed.payload.targetAssetId;
  const candidate = f.im.state.assets.get(candidateId);
  assert.equal(failed.state, 'failed');
  assert.equal(failed.payload.trashRejected, true);
  assert.equal(candidate.visibility, 'hidden');
  assert.equal(candidate.isTrashed, false);
  assert.notEqual(candidate.isDeleted, true);
  assert.equal(f.asset.visibility, 'timeline');
  assert.deepEqual(f.asset.originalBytes, originalBytes);
  assert.equal(f.im.state.requests.filter((request) => request.method === 'DELETE' && request.path === '/assets').length, 0);

  f.key.permissions = ['all'];
  f.im.state.features.trash = true;
  const uploadsBefore = f.im.state.requests.filter((request) => request.method === 'POST' && request.path === '/assets').length;
  const retryId = await stage(service, f, bytes);
  const retry = service.identities.get(retryId);
  assert.equal(retry.payload.targetAssetId, candidateId);
  assert.equal(f.im.state.requests.filter((request) => request.method === 'POST' && request.path === '/assets').length, uploadsBefore);
  assert.equal((await service.commit(1, 'photoedit-session', retryId)).state, 'committed');
});
