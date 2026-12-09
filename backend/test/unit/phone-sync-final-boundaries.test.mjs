import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture,P} from './phone-sync-fixture.mjs';

test('another signed-in owner cannot address device batch snapshot operation or action IDs',async()=>{
 const f=await fixture();try{
  const a=await f.bind(),batch=f.batch([{kind:'deleted',localId:a.localId}]);await f.call('POST','/changes/batches',batch);
  const page=(await f.call('GET','/pending')).body;
  const selection={items:page.groups[0].items.map(({id,version})=>({id,version}))};
  const op=await f.call('POST','/decisions',{operationId:randomUUID(),snapshotId:page.snapshotId,action:'keep',selection});
  const actionId=randomUUID();await f.call('POST','/local-actions',{actionId,deviceId:f.deviceId,epoch:1,reason:'cull',items:[{localId:a.localId,manifestRevision:1}]});
  const other=await f.t.bound('mom');
  for(const path of [`/devices/${f.deviceId}/state`,`/changes/batches/${batch.batchId}?deviceId=${f.deviceId}&epoch=1`,`/operations/${op.body.operationId}`,`/local-actions/${actionId}`]){
   const r=await other.req('GET',P+path);assert.equal(r.status,404,path+JSON.stringify(r.body));assert.equal(r.body.error.code,'not_found');
  }
  const r=await other.req('POST',P+'/decisions',{json:{operationId:randomUUID(),snapshotId:page.snapshotId,action:'delete',selection}});assert.equal(r.status,404,JSON.stringify(r.body));
  assert.equal(a.asset.isTrashed,false);
 }finally{await f.t.teardown();}
});

test('a freshly changed current representation invalidates earlier release check',async()=>{
 const f=await fixture();try{
  const a=await f.bind(),req={deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]};
  const check=(await f.call('POST','/safe-backup/check',req)).body.results[0];assert.equal(check.safe,true);
  const original=a.manifest.resources[0];
  // New main-app revision rechecks original and adds current, not a standalone photo.
  await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:a.localId,deviceId:f.deviceId,epoch:1,localId:a.localId,manifestRevision:2,...original}]}});
  const current=await f.upload(a.localId,'current','photo',{revision:2});
  const manifest={kind:'photo',hasAdjustments:true,resources:[original,current.resource],currentUsesOriginalRoles:[]};
  const updated=(await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:2,manifest}]})).body;
  assert.equal(updated.results[0].state,'incomplete',JSON.stringify(updated)); // automatic edit following is step two
  const stale=(await f.call('POST','/safe-backup/check',req)).body.results[0];assert.equal(stale.safe,false);assert.ok(stale.reasons.includes('local_changed'));
  const r=await f.call('POST','/local-actions',{actionId:randomUUID(),deviceId:f.deviceId,epoch:1,reason:'release',items:[{localId:a.localId,manifestRevision:1,checkId:check.checkId}]});
  assert.equal(r.status,409,JSON.stringify(r.body));assert.equal(r.body.error.code,'backup_changed');
  assert.equal(a.asset.isTrashed,false);assert.equal(current.asset.isTrashed,false);
 }finally{await f.t.teardown();}
});

test('photo-edit managed resources reject both safe release and confirmed deletion until integration',async()=>{
 const f=await fixture();try{
  const a=await f.bind();await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId}]));
  const page=(await f.call('GET','/pending')).body;
  f.t.nweb.app.media.photoEdit={identities:{find:(_server,id)=>id===a.asset.id?{logicalPhotoId:'synthetic-edit'}:null}};
  const safe=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]});
  assert.equal(safe.status,200,JSON.stringify(safe.body));assert.equal(safe.body.results[0].safe,false);assert.deepEqual(safe.body.results[0].reasons,['version_group_not_ready']);
  const del=await f.call('POST','/decisions',{operationId:randomUUID(),snapshotId:page.snapshotId,action:'delete',selection:{items:page.groups[0].items.map(({id,version})=>({id,version}))}});
  assert.equal(del.status,409,JSON.stringify(del.body));assert.equal(del.body.error.code,'version_group_not_ready');assert.equal(a.asset.isTrashed,false);
 }finally{await f.t.teardown();}
});
