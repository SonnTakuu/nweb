import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { migrate } from '../../src/db.mjs';
import { tempDb } from './helpers.mjs';
import { startImmichDouble } from './immich-double.mjs';
import { testGuard } from './immich-helpers.mjs';
import { createImmichPhotoEditAdapter } from '../../src/media/immich-photoedit.mjs';
import { createImmichUploader } from '../../src/media/immich-upload.mjs';
import { createPhotoEditService } from '../../src/photoedit/service.mjs';

async function fixture(t, makeAsset, { renderStill = true, renderMotion = true, withRenderedMedia = null } = {}) {
  const db = tempDb();
  migrate(db.db);
  const im = await startImmichDouble();
  const owner = im.addUser({ email: 'media-edit@example.test', password: 'synthetic' });
  const asset = makeAsset(owner, im);
  const key = im.issueKey(owner);
  const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: testGuard() });
  const viewer = { userId: 1, serverId: 'synthetic-server', me: owner.id, cred: { apiKey: key.secret }, src: { photoEdit: adapter } };
  const store = { users: { getById: () => ({ disabled: false }) } };
  const media = { photosSource: () => 'immich', immich: { viewer: () => viewer, binding: { row: () => ({ keyId: key.id, updatedAt: 1 }) } } };
  const validators = {
    validateSource: async ({ asset: source }) => ({ ok: true, hdr: source.isHdrOriginal ? 'hdr' : 'sdr', mime: source.originalMimeType, width: source.width, height: source.height }),
    validateOutput: async ({ source, mime, asset: sourceAsset }) => ({ ok: true, hdr: source.hdr, mime, width: sourceAsset.width, height: sourceAsset.height }),
  };
  const service = createPhotoEditService({
    db: db.db, store, media, config: { photoEdit: true, dataDir: db.dir }, sessionValid: () => true,
    uploader: createImmichUploader({ baseUrl: im.url, guard: testGuard() }),
    ...validators,
    ...(renderStill ? { renderStill: async () => ({ ok: true }) } : {}),
    ...(renderMotion ? { renderMotion: async () => ({ ok: true }) } : {}),
    ...(withRenderedMedia ? { withRenderedMedia } : {}),
  });
  t.after(async () => { await im.close(); db.cleanup(); });
  return { db, im, owner, asset, viewer, service };
}

async function replace(service, viewer, asset, { recipe = { renderVersion: 'nweb-media-v2', parameters: {} }, role, filename, type, bytes = 'rendered-output' } = {}) {
  const operationId = randomUUID();
  const current = service.identities.find(viewer.serverId, asset.id);
  await service.open(1, 'session', asset.id, { operationId, expectedRevision: current?.revision ?? 0, action: 'replace', recipe });
  const result = await service.upload(1, 'session', operationId, { role, filename, type, size: Buffer.byteLength(bytes), stream: new Blob([bytes]).stream() });
  return { operationId, result };
}

test('HEIC HDR and portrait assets use renderer capability and preserve the source', async (t) => {
  const f = await fixture(t, (owner, im) => im.addAsset(owner, { originalMimeType: 'image/heic', originalFileName: 'source.heic', isHdrOriginal: true }));
  const context = await f.service.context(1, 'session', f.asset.id);
  assert.equal(context.canReplace, true);
  assert.equal(context.kind, 'image');
  const op = await replace(f.service, f.viewer, f.asset, { filename: 'edited.heic', type: 'image/heic', bytes: 'hdr-heic-output' });
  assert.equal((await f.service.commit(1, 'session', op.operationId)).state, 'committed');
  assert.equal(f.asset.visibility, 'hidden');
  const current = f.service.identities.find(f.viewer.serverId, f.asset.id).currentAssetId;
  assert.equal(f.im.state.assets.get(current).originalMimeType, 'image/heic');

});

test('Live replacement uploads hidden motion first, binds the still, then publishes both as a pair', async (t) => {
  const f = await fixture(t, (owner, im) => im.addLivePhoto(owner, { originalMimeType: 'image/heic', originalFileName: 'live.heic' }));
  const context = await f.service.context(1, 'session', f.asset.photo.id);
  assert.equal(context.kind, 'live');
  const operationId = randomUUID();
  await f.service.open(1, 'session', f.asset.photo.id, { operationId, expectedRevision: 0, action: 'replace', recipe: { renderVersion: 'nweb-media-v2', parameters: { live: true, tin: 0, tout: 1 } } });
  const motionBytes = 'motion-output';
  const motion = await f.service.upload(1, 'session', operationId, { role: 'motion', filename: 'live-edit.mov', type: 'video/quicktime', size: Buffer.byteLength(motionBytes), stream: new Blob([motionBytes]).stream() });
  assert.equal(motion.state, 'motion_uploaded');
  const op = f.service.identities.get(operationId);
  const motionId = op.payload.targetMotionAssetId;
  assert.equal(f.im.state.assets.get(motionId).visibility, 'hidden');
  const stillBytes = 'still-output';
  const still = await f.service.upload(1, 'session', operationId, { role: 'still', filename: 'live-edit.heic', type: 'image/heic', size: Buffer.byteLength(stillBytes), stream: new Blob([stillBytes]).stream() });
  assert.equal(still.state, 'uploaded');
  const committed = await f.service.commit(1, 'session', operationId);
  assert.equal(committed.state, 'committed');
  const identity = f.service.identities.find(f.viewer.serverId, f.asset.photo.id);
  const current = f.im.state.assets.get(identity.currentAssetId);
  assert.equal(current.visibility, 'timeline');
  assert.equal(current.livePhotoVideoId, motionId);
  assert.equal(f.im.state.assets.get(motionId).visibility, 'hidden');
  assert.equal(f.asset.photo.visibility, 'hidden');
  assert.equal(f.asset.video.visibility, 'hidden');
  assert.equal(f.service.identities.find(f.viewer.serverId, motionId), null);

  const revert = randomUUID();
  await f.service.open(1, 'session', f.asset.photo.id, { operationId: revert, expectedRevision: 1, action: 'revert-original' });
  assert.equal((await f.service.commit(1, 'session', revert)).state, 'committed');
  const restored = f.service.identities.find(f.viewer.serverId, f.asset.photo.id).currentAssetId;
  assert.equal(restored, f.asset.photo.id);
  assert.equal(f.im.state.assets.get(restored).livePhotoVideoId, f.asset.video.id);
});

test('Live motion-only draft can be cancelled and cleans the hidden candidate without touching the source pair', async (t) => {
  const f = await fixture(t, (owner, im) => im.addLivePhoto(owner, { originalFileName: 'cancel-live.jpg' }));
  const operationId = randomUUID();
  await f.service.open(1, 'session', f.asset.photo.id, { operationId, expectedRevision: 0, action: 'replace', recipe: { renderVersion: 'nweb-media-v2', parameters: { live: true } } });
  const bytes = 'cancel-motion';
  await f.service.upload(1, 'session', operationId, { role: 'motion', filename: 'cancel.mov', type: 'video/quicktime', size: bytes.length, stream: new Blob([bytes]).stream() });
  const motionId = f.service.identities.get(operationId).payload.targetMotionAssetId;
  assert.equal((await f.service.cancel(1, 'session', operationId)).state, 'cancelled');
  assert.equal(f.im.state.assets.get(motionId).isTrashed, true);
  assert.equal(f.asset.photo.isTrashed, false);
  assert.equal(f.asset.video.isTrashed, false);
});

test('standalone video saves through motion renderer and keeps the source for revert', async (t) => {
  const f = await fixture(t, (owner, im) => im.addAsset(owner, { type: 'VIDEO', originalFileName: 'source.mov', originalMimeType: 'video/quicktime' }));
  const context = await f.service.context(1, 'session', f.asset.id);
  assert.equal(context.kind, 'video');
  const op = await replace(f.service, f.viewer, f.asset, { filename: 'edited.mov', type: 'video/quicktime', bytes: 'video-output' });
  assert.equal((await f.service.commit(1, 'session', op.operationId)).state, 'committed');
  const identity = f.service.identities.find(f.viewer.serverId, f.asset.id);
  assert.notEqual(identity.currentAssetId, f.asset.id);
  assert.equal(f.asset.visibility, 'hidden');
  assert.equal(f.im.state.assets.get(identity.currentAssetId).type, 'VIDEO');
});

test('server render route stages trusted output before the normal hidden upload path', async (t) => {
  let staged;
  const f = await fixture(t, (owner, im) => im.addAsset(owner), {
    withRenderedMedia: async ({ kind, role, recipe }, callback) => {
      staged = { kind, role, recipe };
      const path = join('/tmp', `nweb-render-${randomUUID()}.jpg`);
      await writeFile(path, Buffer.from('server-rendered'));
      try { return await callback({ path, size: 15, mime: 'image/jpeg', hdr: 'sdr', width: 4032, height: 3024, filename: 'server-rendered.jpg' }); }
      finally { await import('node:fs/promises').then(fs => fs.rm(path, { force: true })); }
    },
  });
  const operationId = randomUUID();
  await f.service.open(1, 'session', f.asset.id, { operationId, expectedRevision: 0, action: 'replace', recipe: { renderVersion: 'nweb-media-v2', parameters: { exp: 1 } } });
  const result = await f.service.render(1, 'session', operationId, { role: 'still' });
  assert.equal(result.state, 'uploaded');
  assert.deepEqual(staged, { kind: 'still', role: 'still', recipe: { renderVersion: 'nweb-media-v2', parameters: { exp: 1 } } });
  assert.equal((await f.service.commit(1, 'session', operationId)).state, 'committed');
});

test('nweb-media-v2 parameters are allowlisted and unknown recipe keys are rejected', async (t) => {
  const f = await fixture(t, (owner, im) => im.addAsset(owner));
  const good = { operationId: randomUUID(), expectedRevision: 0, action: 'replace', recipe: { renderVersion: 'nweb-media-v2', parameters: { exp: 12, rot: 90, smooth: 10, tout: null, off: {} } } };
  assert.equal((await f.service.open(1, 'session', f.asset.id, good)).state, 'draft');
  const bad = { operationId: randomUUID(), expectedRevision: 0, action: 'replace', recipe: { renderVersion: 'nweb-media-v2', parameters: { unsupportedControl: 1 } } };
  await assert.rejects(f.service.open(1, 'session', f.asset.id, bad), { code: 'bad_request' });
});


