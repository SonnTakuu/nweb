import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

test('协议开关关闭保留旧上传；开启后旧上传必须升级，配置仍可发现', async () => {
  const t = await setupImmich();
  try {
    await t.connect(); const dad = await t.bound('dad');
    const req = () => t.nweb.app.request('/api/photos/backup/assets', { method:'POST', headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','x-nweb-local-id':'L0'}, body:Buffer.from('x') });
    const old = await req(); assert.notEqual(old.status, 426);
    const legacy = await t.nweb.app.request('/api/photos/backup/assets', {method:'POST',headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','upload-complete':'?0'},body:Buffer.from('x')});
    assert.equal(legacy.status,201); const location = new URL(legacy.headers.get('location')).pathname;
    t.nweb.config.phoneSync = true;
    t.nweb.app.media.phoneSync={}; // isolated protocol fixture, no paired resources
    const config = await dad.req('GET', '/api/photos/backup/config');
    assert.deepEqual(config.body.phoneSync, { version:1, originalRequired:true, deviceRegistrationRequired:true });
    const res = await req(); assert.equal(res.status, 426); assert.equal(res.headers.get('x-nweb-error'), 'backup_upgrade_required');
    const patch = await t.nweb.app.request(location,{method:'PATCH',headers:{cookie:dad.cookie,'content-length':'1','upload-offset':'1','upload-complete':'?1','x-nweb-backup-protocol':'2'},body:Buffer.from('y')});
    assert.equal(patch.status,426); assert.equal(patch.headers.get('x-nweb-error'),'backup_upgrade_required');
    const hash = 'a'.repeat(40);
    t.im.addAsset(t.fam.dad, {checksum:Buffer.from(hash,'hex').toString('base64')});
    const check = await dad.req('POST', '/api/photos/backup/check', { json:{items:[{id:'x',sha1:hash}]} });
    assert.equal(check.status,200); assert.equal(check.body.results[0].verified,false);
    const missing = await t.nweb.app.request('/api/photos/backup/assets', { method:'POST', headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','x-nweb-backup-protocol':'2','x-nweb-local-id':'L1'}, body:Buffer.from('x') });
    assert.equal(missing.status,400); assert.equal(missing.headers.get('x-nweb-error'),'phone_metadata_required');
    const resumable = await t.nweb.app.request('/api/photos/backup/assets', { method:'POST', headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','upload-complete':'?0','x-nweb-backup-protocol':'2','x-nweb-local-id':'L1'}, body:Buffer.from('x') });
    assert.equal(resumable.status,400); assert.equal(resumable.headers.get('x-nweb-error'),'phone_metadata_required');
  } finally { await t.teardown(); }
});
