import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImmichSource } from '../../src/media/immich.mjs';

const person = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const person2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const asset = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const face = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

test('Immich 3.4.1 people and face writes use native stable paths', async () => {
  const requests = [];
  const source = createImmichSource({
    baseUrl: 'http://immich.synthetic',
    guard: { check: async () => {} },
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), method: options.method, body: options.body });
      return Response.json({}, { status: 200 });
    },
  });
  const cred = { apiKey: 'synthetic-key' };
  const data = [{ assetId: asset, personId: person2 }];
  await source.mergePeople(cred, [person, person2]);
  await source.reassignFaces(cred, person, data);
  await source.reassignFace(cred, person, face);
  await source.createFace(cred, { assetId: asset, personId: person, userId: person, x: 1, y: 2, width: 3, height: 4, imageWidth: 100, imageHeight: 80 });
  await source.deleteFace(cred, face, false);
  assert.deepEqual(requests.map((request) => [request.method, new URL(request.url).pathname]), [
    ['POST', '/api/people/merge'],
    ['PUT', `/api/people/${person}/reassign`],
    ['PUT', `/api/faces/${person}`],
    ['POST', '/api/faces'],
    ['DELETE', `/api/faces/${face}`],
  ]);
  assert.deepEqual(JSON.parse(requests[0].body), { ids: [person, person2] });
  assert.deepEqual(JSON.parse(requests[1].body), { data });
  assert.deepEqual(JSON.parse(requests[2].body), { id: face });
  assert.deepEqual(JSON.parse(requests[4].body), { force: false });
});



