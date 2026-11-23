import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich, IM_PW } from './immich-helpers.mjs';
import { createPhotoAnalyzeQueue } from '../../src/photo-analyze/queue.mjs';

test('离线只探活，下轮恢复；并发、滚动额度、重启和 iOS 优先', async () => {
  let clock = Date.UTC(2026, 10, 20);
  const t = await setupImmich({ seed: false, nwebOpts: { now: () => clock } });
  try {
    const owner = t.im.addUser({ email: 'owner-a@example.invalid', password: IM_PW.dad, name: 'Owner A' });
    const other = t.im.addUser({ email: 'owner-b@example.invalid', password: IM_PW.mom, name: 'Owner B' });
    const attrs = { previewBytes: Buffer.from('synthetic-preview'), width: 2000, height: 1500 };
    const photos = [t.im.addAsset(owner, attrs), t.im.addAsset(owner, attrs), t.im.addAsset(owner, { ...attrs, visibility: 'archive' })];
    const native = t.im.addAsset(owner, attrs);
    t.im.addAsset(owner, { type: 'VIDEO' });
    t.im.addAsset(owner, { visibility: 'locked' });
    t.im.addAsset(owner, { isTrashed: true });
    t.im.addAsset(other, attrs);
    const admin = await t.connect();
    // The no-seed fixture creates its own neutral Immich accounts; bind the
    // same public identities used by the shared helper.
    await t.bound('dad');
    const userId = t.users.dad.id;
    const { store, app, db } = t.nweb;
    store.photoIntel.bindAsset({ userId, deviceId: '__backup__', localId: 'ios', assetId: native.id, intelState: 'sent' });
    const probes = [], requests = [];
    let online = false, active = 0, peak = 0;
    const bothEntered = Promise.withResolvers();
    const client = {
      async health() { probes.push(clock); if (!online) throw Error('offline'); },
      async analyze(bytes, meta) {
        active++; peak = Math.max(peak, active);
        const accepted = bytes.equals(attrs.previewBytes);
        requests.push([meta.localId, accepted]);
        if (requests.length === 2) bothEntered.resolve();
        if (requests.length === 1) {
          // 让首个请求等第二个进入；HTTP 预览图的完成顺序不影响并发断言。
          const timeout = setTimeout(() => bothEntered.resolve(), 5000);
          try { await bothEntered.promise; } finally { clearTimeout(timeout); }
        }
        active--;
        return { localId: meta.localId, aes: 0.3, rev: { aes: 1 } };
      },
    };
    const create = () => createPhotoAnalyzeQueue({ store, media: app.media, config: app.live.config, now: () => clock, analyzerFactory: () => client });
    let queue = create();
    await queue.scan();
    assert.equal(probes.length, 0);
    const config = { macAnalyzeEnabled: true, macAnalyzeUrl: 'https://mac.example', macAnalyzeConcurrency: 2, macAnalyzeHourlyLimit: 2 };
    assert.equal((await admin.req('PUT', '/api/admin/instance/photoai', { json: config })).status, 200);
    await Promise.all([queue.scan(), queue.scan()]);
    await queue.scan();
    assert.deepEqual([probes.length, requests.length], [1, 0]);
    online = true;
    clock += 300_000;
    await queue.scan();
    assert.deepEqual([peak, requests.length], [2, 2]);
    queue = create();
    clock += 3_599_999;
    await queue.scan();
    assert.equal(requests.length, 2);
    clock++;
    await queue.scan();
    assert.deepEqual(requests.map(([id]) => id).sort(), photos.map(a => 'asset:' + a.id).sort());
    assert.ok(requests.every(([, preview]) => preview));
    assert.equal(db.prepare("SELECT count(*) AS n FROM nweb_photo_intel WHERE src='mac'").get().n, 3);
    assert.equal(t.im.state.requests.filter(r => r.path.endsWith('/original')).length, 0);
  } finally { await t.teardown(); }
});
