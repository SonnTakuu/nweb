import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPhotoRefs } from '../../src/media/photo-refs.mjs';
import { makeNweb } from './helpers.mjs';

test('评分待重试保留原始绑定，换账号后不写到新账号', async () => {
  const n = makeNweb();
  let me = 'original';
  const writes = [];
  const im = {
    active: () => true, immichConfig: () => ({ serverId: 'srv' }),
    viewer: () => ({ serverId: 'srv', me, cred: {}, src: { updateAssets: async () => { writes.push(me); throw new Error('offline'); } } }),
    item: async () => ({ id: 'photo', ownerId: me, rating: 1 }), call: (f) => f(), dropItem() {},
  };
  try {
    const refs = createPhotoRefs({ store: n.store, media: { photosSource: () => 'immich', immich: im } });
    await refs.onPostReferences('p', 2, { added: [{ provider: 'immich', serverId: 'srv', id: 'photo', addedBy: 2, bindingUserId: me }] });
    assert.equal(n.store.photoProtect.pendingRatings('immich', 'srv')[0].bindingUserId, 'original');
    me = 'replacement';
    await refs.retryPendingRatings();
    assert.deepEqual(writes, ['original']);
  } finally { n.cleanup(); }
});

test('共编引用取图、评分、保护名单使用添加者绑定；换账号拒绝', async () => {
  const calls = [];
  let me = 'bob-immich';
  const protect = { add: (...args) => calls.push(['protect', ...args]), addRefs() {}, removeRefs() {}, markRating() {} };
  const im = {
    active: () => true, immichConfig: () => ({ serverId: 'srv' }),
    viewer: (id) => { calls.push(['viewer', id]); return { serverId: 'srv', me, cred: {}, src: { updateAssets: async () => calls.push(['rating']) } }; },
    item: async () => ({ id: 'photo', kind: 'photo', ownerId: me, rating: 1 }),
    image: async () => 'image', call: (fn) => fn(), dropItem() {}, ERR: { notFound: () => new Error('unavailable') },
  };
  const refs = createPhotoRefs({ store: { photoProtect: protect }, media: { photosSource: () => 'immich', immich: im } });
  const ref = { provider: 'immich', serverId: 'srv', id: 'photo', type: 'photo', addedBy: 2, bindingUserId: me };
  assert.equal(await refs.fetchForPost(1, ref), 'image');
  assert.equal(calls[0][1], 2);
  calls.length = 0;
  await refs.onPostReferences('post', 1, { added: [ref] });
  assert.ok(calls.some((c) => c[0] === 'viewer' && c[1] === 2));
  assert.equal(calls.find((c) => c[0] === 'protect')[4].byUserId, 2);
  me = 'another-account';
  await assert.rejects(refs.fetchForPost(1, ref), /unavailable/);
});
