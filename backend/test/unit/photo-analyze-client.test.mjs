import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhotoAnalyzerClient, AnalyzerError } from '../../src/photo-analyze/analyzer-client.mjs';

const token = 'synthetic-token-123456';
const vision = (extra = {}) => ({
  localId: 'asset:synthetic', resource: 'photo', takenAt: '2026-11-20T10:00:00Z', w: 4032, h: 3024,
  burst: null, burstPick: null, subtypes: [], favorite: false, rev: { aes: 1, fp: 2 }, dev: 'ane',
  aes: 0.5, utility: false, utilityLike: false, fp: 'AAAA', fpDim: 2, fpEnc: 'f16le', ph: null, sharp: 1,
  faces: [], faceCount: 0, humans: 0, backs: 0, labels: [], ms: 1, errors: {}, ...extra,
});

test('Mac client sends raw image, iOS metadata headers, health probe, and no redirects', async () => {
  const calls = [];
  const client = createPhotoAnalyzerClient({ url: 'http://mac.test:18114/', token, fetchImpl: async (url, init) => {
    calls.push({ url, init, body: init.body === undefined ? null : Buffer.from(init.body) });
    return url.endsWith('/healthz') ? new Response('{}', { status: 200 }) : new Response(JSON.stringify(vision()), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  await client.health();
  const result = await client.analyze(Buffer.from('synthetic-image'), {
    localId: 'asset:synthetic', takenAt: '2026-11-20T10:00:00Z', contentType: 'image/jpeg',
    w: 4032, h: 3024, fav: true, subtypes: ['hdr'], lat: 35.1, lng: 139.2,
  });
  assert.deepEqual(result.rev, { aes: 1, fp: 2 });
  assert.equal(calls[0].url, 'http://mac.test:18114/healthz');
  assert.equal(calls[1].url, 'http://mac.test:18114/v1/analyze');
  assert.equal(calls[1].init.redirect, 'manual');
  assert.equal(calls[1].init.headers.authorization, `Bearer ${token}`);
  assert.equal(calls[1].init.headers['x-nweb-local-id'], 'asset:synthetic');
  assert.equal(calls[1].init.headers['x-nweb-width'], '4032');
  assert.equal(calls[1].init.headers['x-nweb-height'], '3024');
  assert.equal(calls[1].init.headers['x-nweb-favorite'], 'true');
  assert.equal(calls[1].init.headers['x-nweb-subtypes'], 'hdr');
  assert.equal(calls[1].init.headers['x-nweb-taken-at'], '2026-11-20T10:00:00Z');
  assert.deepEqual(calls[1].body, Buffer.from('synthetic-image'));
});

test('Mac client rejects empty, incomplete, and double-core-failure JSON', async () => {
  for (const response of [new Response('{}', { status: 200 }), new Response(JSON.stringify({ aes: 0.1 }), { status: 200 }), new Response(JSON.stringify(vision({ aes: null, fp: null, errors: { aes: 'x', fp: 'y' } })), { status: 200 })]) {
    const client = createPhotoAnalyzerClient({ url: 'http://mac.test', token, fetchImpl: async () => response });
    await assert.rejects(client.analyze(Buffer.from('x'), { localId: 'asset:x' }), (err) => err instanceof AnalyzerError && err.code === 'bad_response');
  }
});

test('Mac client maps non-success responses without retrying', async () => {
  let calls = 0;
  const client = createPhotoAnalyzerClient({ url: 'http://mac.test', token, fetchImpl: async () => { calls++; return new Response('bad', { status: 400 }); } });
  await assert.rejects(client.analyze(Buffer.from('x'), { localId: 'asset:x' }), { code: 'invalid', status: 400 });
  assert.equal(calls, 1);
});
