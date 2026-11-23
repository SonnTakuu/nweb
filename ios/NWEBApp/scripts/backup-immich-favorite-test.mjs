// Run with node --experimental-test-module-mocks scripts/backup-immich-favorite-test.mjs.
// The production service builds a real multipart body. Only its transport is replaced.
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { createImmichUploader } from '../../../src/nweb-backend/app-107/src/media/immich-upload.mjs';

const uploaderModule = new URL('../../../src/nweb-backend/app-107/src/media/immich-upload.mjs', import.meta.url);
const received = [];
async function inMemoryUpload(url, { headers, body }) {
  assert.equal(new URL(url).pathname, '/api/assets');
  const form = await new Response(body, { headers }).formData();
  received.push(form.get('isFavorite'));
  return { status: 201, text: JSON.stringify({ id: '11111111-1111-4111-8111-111111111111', status: 'created' }) };
}
mock.module(uploaderModule.href, { exports: {
  createImmichUploader: options => createImmichUploader({ ...options, requestImpl: inMemoryUpload }),
} });
const { createBackupService } = await import('../../../src/nweb-backend/app-107/src/media/backup-service.mjs');
const service = createBackupService({
  config: { dataDir: '/unused' },
  store: { users: { getById: () => ({ disabled: false }) }, backup: {} },
  media: {
    immich: {
      immichConfig: () => ({ url: 'https://fixture.invalid' }), active: () => true,
      viewer: () => ({ userId: 1, me: 'fixture', cred: { apiKey: 'fixture' }, src: { me: () => ({ quota: null }) } }),
    },
    net: { guard: { check() {} }, fetchImpl: async () => Response.json({ image: ['.jpg'] }) },
  },
});
for (const flag of ['1', '0']) {
  const headers = { 'x-nweb-favorite': flag, 'x-nweb-filename': 'photo.jpg', 'content-type': 'image/jpeg' };
  const r = await service.uploadDirect({ userId: 1, via: 'session' }, {
    get: name => headers[name], body: new Blob(['fixture']).stream(), length: 7,
  });
  assert.equal(r.status, 201);
}
assert.deepEqual(received, ['true', null]);
console.log('PASS X-NWEB-Favorite → Immich multipart isFavorite (on/off), in memory');
