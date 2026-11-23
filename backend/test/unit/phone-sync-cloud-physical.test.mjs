import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

// Synthetic server only: temporarily remove the first asset to simulate a second
// independently created physical copy; this is not a claim about Immich dedup.
async function copyUpload(f, localId, resource, asset, options={}) {
 const map=f.t.im.state.assets; map.delete(asset.id);
 try{return await f.upload(localId,resource.version,resource.role,{...options,bytes:asset.originalBytes});}
 finally{map.set(asset.id,asset);}
}
const request=(f,localId,manifest,cloudId='physical-cloud')=>({deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest,cloudId}]});
async function done(f,req){return (await f.call('POST','/backups/complete',req)).body.results[0];}
async function deleteAndUndo(f,localId,generation,assets){
 const reported=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId,photoGeneration:generation}]));assert.equal(reported.body.created,1,JSON.stringify(reported.body));
 const page=(await f.call('GET','/pending')).body;
 const del=await f.call('POST','/decisions',{operationId:randomUUID(),snapshotId:page.snapshotId,action:'delete',selection:{items:page.groups[0].items.map(({id,version})=>({id,version}))}});
 assert.equal(del.body.results[0].state,'deleted',JSON.stringify(del.body));assert.ok(assets.every(a=>a.isTrashed));
 const undo=await f.call('POST',`/operations/${del.body.operationId}/undo`,{operationId:randomUUID()});assert.equal(undo.body.results[0].restored,true,JSON.stringify(undo.body));assert.ok(assets.every(a=>!a.isTrashed));
}
test('cloud expansion invalidates a previously opened delete snapshot',async()=>{
 const f=await fixture();try{
  const a=await f.bind();assert.equal((await done(f,request(f,a.localId,a.manifest))).state,'complete');
  await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId}]));
  const page=(await f.call('GET','/pending')).body;
  const localId=randomUUID(),copy=await copyUpload(f,localId,a.manifest.resources[0],a.asset);
  assert.equal((await done(f,request(f,localId,a.manifest))).state,'complete');
  const del=await f.call('POST','/decisions',{operationId:randomUUID(),snapshotId:page.snapshotId,action:'delete',selection:{items:page.groups[0].items.map(({id,version})=>({id,version}))}});
  assert.equal(del.status,409,JSON.stringify(del.body));assert.equal(del.body.error.code,'list_conflict');
  assert.equal(a.asset.isTrashed,false);assert.equal(copy.asset.isTrashed,false);
 }finally{await f.t.teardown();}
});

test('cloud equivalent physical photos share a group and delete and restore all copies',async()=>{
 const f=await fixture();try{
  const a=await f.bind(),ra=request(f,a.localId,a.manifest);assert.equal((await done(f,ra)).state,'complete');
  const old=(await f.call('POST','/safe-backup/check',ra)).body.results[0];assert.equal(old.safe,true);
  const localId=randomUUID(),copy=await copyUpload(f,localId,a.manifest.resources[0],a.asset),rb=request(f,localId,a.manifest);assert.notEqual(copy.asset.id,a.asset.id);
  const completed=await done(f,rb);assert.equal(completed.state,'complete',JSON.stringify(completed));assert.ok(completed.photoGeneration>1);
  const state=(await f.call('GET',`/devices/${f.deviceId}/state`)).body.items;assert.equal(state.find(x=>x.bindingId!==completed.bindingId).needsRebaseline,true);
  const check=(await f.call('POST','/safe-backup/check',rb)).body.results[0];assert.equal(check.safe,true,JSON.stringify(check));assert.equal(check.estimatedBytes,a.manifest.resources.reduce((n,r)=>n+r.bytes,0),'local estimate must not count equivalent remote copies');
  const stale=await f.call('POST','/local-actions',{actionId:randomUUID(),deviceId:f.deviceId,epoch:1,reason:'release',items:[{localId:a.localId,manifestRevision:1,checkId:old.checkId}]});assert.notEqual(stale.status,200,JSON.stringify(stale.body));
  await deleteAndUndo(f,localId,completed.photoGeneration,[a.asset,copy.asset]);
 }finally{await f.t.teardown();}
});

async function liveFirst(f){
 const localId=randomUUID(),photo=await f.upload(localId,'original','photo',{live:true}),video=await f.upload(localId,'original','video',{live:true});
 const manifest={kind:'live',hasAdjustments:false,resources:[photo.resource,video.resource],currentUsesOriginalRoles:['photo','video']};
 const result=await done(f,request(f,localId,manifest));assert.equal(result.state,'complete',JSON.stringify(result));return {localId,photo,video,manifest};
}
test('two physical Live pairs are all verified, deleted and restored',async()=>{
 const f=await fixture();try{
  const a=await liveFirst(f),localId=randomUUID();
  const photo=await copyUpload(f,localId,a.photo.resource,a.photo.asset,{live:true}),video=await copyUpload(f,localId,a.video.resource,a.video.asset,{live:true});
  const req=request(f,localId,a.manifest),result=await done(f,req);assert.equal(result.state,'complete',JSON.stringify(result));assert.equal(photo.asset.livePhotoVideoId,video.asset.id);
  assert.equal((await f.call('POST','/safe-backup/check',req)).body.results[0].safe,true);
  photo.asset.livePhotoVideoId=null;const unsafe=(await f.call('POST','/safe-backup/check',req)).body.results[0];assert.equal(unsafe.safe,false,JSON.stringify(unsafe));assert.ok(unsafe.reasons.includes('live_unpaired'));photo.asset.livePhotoVideoId=video.asset.id;
  await deleteAndUndo(f,localId,result.photoGeneration,[a.photo.asset,a.video.asset,photo.asset,video.asset]);
 }finally{await f.t.teardown();}
});
test('a shared Live half cannot be repurposed into a second physical pair',async()=>{
 const f=await fixture();try{
  const a=await liveFirst(f),localId=randomUUID(),photo=await copyUpload(f,localId,a.photo.resource,a.photo.asset,{live:true});
  const checked=await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localId,deviceId:f.deviceId,epoch:1,localId,manifestRevision:1,...a.video.resource}]}});assert.equal(checked.status,200);
  const req=request(f,localId,a.manifest),result=await done(f,req);assert.equal(result.state,'incomplete',JSON.stringify(result));assert.equal(photo.asset.livePhotoVideoId,null);assert.equal(a.photo.asset.livePhotoVideoId,a.video.asset.id);
  const safe=(await f.call('POST','/safe-backup/check',req)).body.results[0];assert.equal(safe.safe,false);
  const report=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId}]));assert.equal(report.body.created,0,JSON.stringify(report.body));assert.equal((await f.call('GET','/pending/summary')).body.count,0);
  assert.equal(a.photo.asset.isTrashed,false);assert.equal(a.video.asset.isTrashed,false);assert.equal(photo.asset.isTrashed,false);
 }finally{await f.t.teardown();}
});
