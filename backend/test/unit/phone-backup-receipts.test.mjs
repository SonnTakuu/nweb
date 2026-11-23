import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setupImmich } from './immich-helpers.mjs';

test('回执仅在真实上游所有权、指纹和大小均证实后记录', async () => {
  const t = await setupImmich();
  try {
    await t.connect(); const dad = await t.bound('dad');
    const { createPhoneReceipts } = await import('../../src/phone-sync/receipts.mjs');
    const { db, store, app, config } = t.nweb; config.phoneSync = true;
    app.media.phoneSync={}; // isolated receipts fixture
    db.exec('CREATE TABLE IF NOT EXISTS nweb_phone_device(scope TEXT,id TEXT PRIMARY KEY,installation_id TEXT,epoch INTEGER,permission TEXT,sync_state TEXT,data TEXT)');
    const receipts = createPhoneReceipts({ db, store, media:app.media, config });
    const uid = t.users.dad.id, deviceId = randomUUID(), scope = receipts.scope(uid);
    db.prepare('INSERT INTO nweb_phone_device VALUES(?,?,?,?,?,?,?)').run(scope,deviceId,randomUUID(),1,'full','ready','{}');
    const bytes = Buffer.alloc(3145728, 7);
    const sha1 = createHash('sha1').update(bytes).digest('hex');
    const asset = t.im.addAsset(t.fam.dad, { originalBytes:bytes, checksum: Buffer.from(sha1,'hex').toString('base64') });
    const meta = { deviceId, epoch:1, localId:'local-1', revision:1, version:'original', role:'photo', sha1, bytes:3145728 };
    app.media.phoneSync = { receipts };
    const issued = await dad.req('POST','/api/photos/backup/devices',{headers:{'x-nweb-backup-protocol':'2'},json:{deviceName:'test',phoneDeviceId:deviceId,phoneEpoch:1}});
    assert.equal(issued.status,201);
    receipts.token(uid,issued.body.id,deviceId,1);
    const checked = await dad.req('POST','/api/photos/backup/check',{ headers:{'x-nweb-backup-protocol':'2'}, json:{items:[{id:'asset-check',...meta,manifestRevision:meta.revision}]} });
    assert.equal(checked.status,200); assert.equal(checked.body.results[0].verified,true); assert.ok(checked.body.results[0].receiptId);
    const uploadHeaders = {cookie:dad.cookie,'content-type':'image/jpeg','content-length':'10','upload-complete':'?0','upload-length':String(bytes.length),'x-nweb-backup-protocol':'2','x-nweb-phone-device':deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':'resumable-secret-id','x-nweb-resource':'photo','x-nweb-version':'original','x-nweb-manifest-revision':'1','x-nweb-resource-bytes':String(bytes.length),'x-nweb-sha1':sha1};
    const start = await app.request('/api/photos/backup/assets',{method:'POST',headers:uploadHeaders,body:bytes.subarray(0,10)});
    assert.equal(start.status,201);
    const uploadPath = new URL(start.headers.get('location')).pathname;
    assert.ok(!JSON.stringify(db.prepare('SELECT * FROM nweb_backup_upload').all()).includes('resumable-secret-id'));
    const changed = await app.request(uploadPath,{method:'PATCH',headers:{cookie:dad.cookie,'x-nweb-backup-protocol':'2','x-nweb-version':'current','upload-offset':'10','upload-complete':'?1','content-length':String(bytes.length-10)},body:bytes.subarray(10)});
    assert.equal(changed.status,400);
    const part = await app.request(uploadPath,{method:'PATCH',headers:{cookie:dad.cookie,'x-nweb-backup-protocol':'2','upload-offset':'10','upload-complete':'?1','content-length':String(bytes.length-10)},body:bytes.subarray(10)});
    assert.equal(part.status,200);
    assert.equal((await receipts.resolve(uid,deviceId,1,'resumable-secret-id',1,{resources:[{version:'original',role:'photo',sha1,bytes:bytes.length}]})).resources.length,1);
    const good = await receipts.record(uid, meta, asset.id, 'duplicate');
    assert.ok(good?.receiptId);
    const manifest = { resources:[{version:'original',role:'photo',sha1,bytes:3145728}] };
    const found = await receipts.resolve(uid,deviceId,1,'local-1',1,manifest);
    assert.equal(found.resources[0].assetId, asset.id);
    const wrongSizeAsset = t.im.addAsset(t.fam.dad, { originalBytes:Buffer.from('tiny'), checksum:Buffer.from(sha1,'hex').toString('base64') });
    const badSize = await receipts.record(uid,{...meta,localId:'wrong-size'},wrongSizeAsset.id,'duplicate');
    assert.equal(badSize.verified,false);
    const bad = await receipts.record(uid, {...meta,localId:'other',bytes:1}, asset.id, 'duplicate');
    assert.ok(!bad?.receiptId);
  } finally { await t.teardown(); }
});
