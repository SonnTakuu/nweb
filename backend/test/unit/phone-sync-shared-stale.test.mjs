import {fixture} from './phone-sync-fixture.mjs';
import {randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {test} from 'node:test';
test('shared prior edit invalidates only its own old release checks and cannot replay clear stale',async()=>{
const f=await fixture();try {
 const a=await f.bind(), cloudId='synthetic-shared';
 const complete=(deviceId,localId,rev,manifest)=>f.call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision:rev,manifest,cloudId}]});
 assert.equal((await complete(f.deviceId,a.localId,1,a.manifest)).body.results[0].state,'complete');
 const reg=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'B',epoch:1,permission:'full',syncState:'baselining'}), deviceId=reg.body.deviceId,localId=randomUUID();
 await f.call('PUT',`/devices/${deviceId}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()});
 assert.equal((await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localId,deviceId,epoch:1,localId,manifestRevision:1,...a.manifest.resources[0]}]}})).status,200);
 assert.equal((await complete(deviceId,localId,1,a.manifest)).body.results[0].state,'complete');
 const req={deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]};
 const check=(await f.call('POST','/safe-backup/check',req)).body.results[0];assert.equal(check.safe,true);
 await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:a.localId,deviceId:f.deviceId,epoch:1,localId:a.localId,manifestRevision:2,...a.manifest.resources[0]}]}});
 const current=await f.upload(a.localId,'current','photo',{revision:2});
 const manifest={kind:'photo',hasAdjustments:true,resources:[a.manifest.resources[0],current.resource],currentUsesOriginalRoles:[]};
 const changed=await complete(f.deviceId,a.localId,2,manifest);
 const after=await f.call('POST','/safe-backup/check',req);
 const release=await f.call('POST','/local-actions',{actionId:randomUUID(),deviceId:f.deviceId,epoch:1,reason:'release',items:[{localId:a.localId,manifestRevision:1,checkId:check.checkId}]});
 assert.equal(changed.body.results[0].state,'incomplete');
 assert.equal(after.body.results[0].safe,false);
 assert.equal(release.status,409);assert.equal(release.body.error.code,'backup_changed');
 assert.equal((await complete(f.deviceId,a.localId,1,a.manifest)).body.results[0].state,'incomplete');
 assert.equal((await f.call('POST','/safe-backup/check',req)).body.results[0].safe,false);
 const other=await f.call('POST','/safe-backup/check',{deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:a.manifest}]});
 assert.equal(other.body.results[0].safe,true,JSON.stringify(other.body));
 assert.equal(a.asset.isTrashed,false);assert.equal(current.asset.isTrashed,false);
}finally{await f.t.teardown();}

});
