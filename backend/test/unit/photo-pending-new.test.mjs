import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { statements, PHOTO_PENDING_COEDIT_MIGRATION } from '../../src/store/photo-pending-schema.mjs';
// 0.6.24：手写的最小表结构补上 v54（共编）加的两列和 v56 的对照表。
const V54_V56 = `ALTER TABLE nweb_post_media_ref ADD COLUMN added_by INTEGER; ALTER TABLE nweb_post_media_ref ADD COLUMN binding_user_id TEXT; ${PHOTO_PENDING_COEDIT_MIGRATION.statements.join(';')}`;
import { createPhotoPending } from '../../src/store/photo-pending.mjs';

test('pending references bind only for the same user and device', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec('CREATE TABLE memo (id INTEGER PRIMARY KEY, uid TEXT, creator_id INTEGER); CREATE TABLE nweb_post_media_ref (id TEXT PRIMARY KEY, memo_id INTEGER, provider TEXT, item_id TEXT, server_id TEXT, type TEXT);');
    for (const s of statements) db.exec(s);
    db.exec("INSERT INTO memo VALUES (1, 'post', 1); INSERT INTO nweb_post_media_ref VALUES ('r', 1, 'pending', 'preview', NULL, 'photo')");
    db.exec(V54_V56);
    const calls = [];
    const pending = createPhotoPending({ db, attachments: { get: () => ({creator_id: 1, type: 'image/jpeg', memo_id: null, size: 10}) }, onPostReferences: async (...args) => calls.push(args) });
    pending.insertInTx({ refId: 'r', userId: 1, deviceId: 'd', localId: 'l', previewAttachmentId: 'preview' });
    await pending.bindAsset({ userId: 2, deviceId: 'd', localId: 'l', assetId: 'asset', serverId: 'server' });
    await pending.bindAsset({ userId: 1, deviceId: 'wrong', localId: 'l', assetId: 'asset', serverId: 'server' });
    assert.equal(db.prepare('SELECT provider FROM nweb_post_media_ref').get().provider, 'pending');
    await pending.bindAsset({ userId: 1, deviceId: 'd', localId: 'l', assetId: 'asset', serverId: 'server' });
    assert.deepEqual({ ...db.prepare('SELECT provider, item_id, server_id FROM nweb_post_media_ref').get() }, { provider: 'immich', item_id: 'asset', server_id: 'server' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'post');
  } finally { db.close(); }
});
