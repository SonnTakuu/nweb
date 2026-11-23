import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createImmichPhotoEditAdapter } from '../../src/media/immich-photoedit.mjs';

const cred = { apiKey: 'test-key' };
function harness(create = createImmichPhotoEditAdapter) {
  const calls = [];
  const adapter = create({ baseUrl: 'https://immich.invalid/api', guard: { check: async () => {} }, fetchImpl: async (url, options) => {
    calls.push({ url, method: options.method, body: options.body && JSON.parse(options.body) });
    return new Response(JSON.stringify([{ id: 'result' }]), { status: 200 });
  } });
  return { adapter, calls };
}

test('memories, memory assets, and face jobs use official request shapes without deletion', async () => {
  const { adapter, calls } = harness();
  assert.equal(adapter.retire, undefined);
  assert.deepEqual(await adapter.memories(cred), [{ id: 'result' }]);
  assert.deepEqual(await adapter.memoryAssets(cred, 'memory-1', ['asset-1']), [{ id: 'result' }]);
  await adapter.detectFaces(cred, 'asset-1');
  assert.deepEqual(calls, [
    { url: 'https://immich.invalid/api/memories', method: 'GET', body: undefined },
    { url: 'https://immich.invalid/api/memories/memory-1/assets', method: 'PUT', body: { ids: ['asset-1'] } },
    { url: 'https://immich.invalid/api/assets/jobs', method: 'POST', body: { assetIds: ['asset-1'], name: 'refresh-faces' } },
  ]);
  assert.throws(() => adapter.detectFaces(cred, '../bad'));
  assert.throws(() => adapter.memoryAssets(cred, '../bad', []));
  assert.equal(calls.length, 3);
});

test('internal JSON gate blocks asset deletion and empty trash before fetch', async () => {
  // Expose the private function only in an in-memory test copy, preserving production exports.
  const file = new URL('../../src/media/immich-photoedit.mjs', import.meta.url);
  let source = await readFile(file, 'utf8');
  source = source.replace(/from '(\.\/[^']+)'/g, (_, path) => `from '${new URL(path, file).href}'`);
  source = source.replace('  return {\n    async links', '  return {\n    testJson: json,\n    async links');
  const { createImmichPhotoEditAdapter: create } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const { adapter, calls } = harness(create);
  assert.equal(typeof adapter.testJson, 'function');
  for (const [method, path, body] of [
    ['DELETE', '/assets', { ids: ['asset-1'] }],
    ['delete', '/assets/?test=1', { ids: ['asset-1'], force: true }],
    ['POST', '/trash/empty', undefined],
    ['POST', '/trash/empty/?test=1', undefined],
  ]) await assert.rejects(adapter.testJson(cred, method, path, body));
  assert.deepEqual(calls, []);
  await adapter.testJson(cred, 'DELETE', '/albums/album-1/assets', { ids: ['asset-1'] });
  assert.equal(calls.length, 1);
});
