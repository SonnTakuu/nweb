import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { createPhotoIntel } from '../../src/store/photo-intel.mjs';

test('v55 记录按用户和设备隔离的原件映射', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.equal(migrate(db), MIGRATIONS.at(-1).version); // v55 是本测试所用的照片映射迁移
    const intel = createPhotoIntel(db, { now: () => 100000 });
    assert.deepEqual(intel.bindAsset({ userId: 1, deviceId: 'd', localId: 'l', assetId: 'a', priority: 'post' }),
      { userId: 1, deviceId: 'd', localId: 'l', assetId: 'a', priority: 'post', serverId: null });
    assert.equal(intel.getAsset({ userId: 2, deviceId: 'd', localId: 'l' }), null);
    assert.equal(intel.getAsset({ userId: 1, deviceId: 'd', localId: 'l' }).assetId, 'a');
    assert.throws(() => intel.bindAsset({ userId: 1, deviceId: 'd', localId: 'l', assetId: 'b', priority: 'invalid' }));
  } finally { db.close(); }
});

