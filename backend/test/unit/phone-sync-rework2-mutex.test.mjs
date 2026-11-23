import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture,P} from './phone-sync-fixture.mjs';

async function prepared(f,unknown=false){
 const a=await f.bind(),actionId=randomUUID();
 const safe=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]});
 assert.equal(safe.body.results[0].safe,true);
 assert.equal((await f.call('POST','/local-actions',{actionId,deviceId:f.deviceId,epoch:1,reason:'release',items:[{localId:a.localId,manifestRevision:1,checkId:safe.body.results[0].checkId}]})).status,200);
 if(unknown)assert.equal((await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:1,results:[{localId:a.localId,outcome:'unknown'}]})).status,200);
 return {...a,actionId};
}
for(const unknown of [false,true])test(`epoch rebuild releases ${unknown?'unknown':'unreported'} mutex but preserves action tombstone`,async()=>{
 const f=await fixture();try{
  const a=await prepared(f,unknown);
  const del=()=>f.b.req('DELETE','/api/photos',{json:{ids:[a.asset.id]}});
  assert.equal((await del()).body.skipped[0].reason,'operation_busy');
  assert.equal((await f.call('PUT',`/devices/${f.deviceId}/state`,{epoch:2,permission:'full',syncState:'baselining'})).status,200);
  assert.deepEqual((await del()).body.trashed,[a.asset.id]);assert.equal(a.asset.isTrashed,true);
  const sync=f.t.nweb.app.media.phoneSync,action=sync.get(sync.scope(f.t.users.dad.id),'action',a.actionId);
  assert.equal(action.items[0].outcome,unknown?'unknown':null);assert.equal(action.items[0].mutexReleased,true);
  assert.equal((await f.call('POST',`/local-actions/${a.actionId}/result`,{resultId:randomUUID(),expectedVersion:unknown?2:1,results:[{localId:a.localId,outcome:'deleted'}]})).status,409);
 }finally{await f.t.teardown();}
});
for(const viaToken of [false,true])test(`device removal releases mutex via ${viaToken?'backup token revoke':'phone registration'}`,async()=>{
 const f=await fixture();try{
  const a=await prepared(f,true);
  const mom=await f.t.bound('mom');assert.equal((await mom.req('DELETE',P+`/devices/${f.deviceId}`)).status,404);
  if(viaToken){
   const token=await f.b.req('POST','/api/photos/backup/devices',{headers:{'x-nweb-backup-protocol':'2'},json:{deviceName:'Synthetic',phoneDeviceId:f.deviceId,phoneEpoch:1}});
   assert.equal(token.status,201,JSON.stringify(token.body));
   assert.equal((await f.b.req('DELETE',`/api/photos/backup/devices/${token.body.id}`)).status,204);
  }else assert.equal((await f.call('DELETE',`/devices/${f.deviceId}`)).status,200);
  assert.equal((await f.call('GET',`/devices/${f.deviceId}/state`)).status,404);
  assert.deepEqual((await f.b.req('DELETE','/api/photos',{json:{ids:[a.asset.id]}})).body.trashed,[a.asset.id]);
  assert.equal(a.asset.isTrashed,true);
 }finally{await f.t.teardown();}
});
test('old epoch token revoke does not remove the rebuilt device; removal revokes current tokens',async()=>{
 const f=await fixture();try{
  const create=epoch=>f.b.req('POST','/api/photos/backup/devices',{headers:{'x-nweb-backup-protocol':'2'},json:{deviceName:'Synthetic',phoneDeviceId:f.deviceId,phoneEpoch:epoch}});
  const old=await create(1);assert.equal(old.status,201);
  assert.equal((await f.call('PUT',`/devices/${f.deviceId}/state`,{epoch:2,permission:'full',syncState:'baselining'})).status,200);
  assert.equal((await f.b.req('DELETE',`/api/photos/backup/devices/${old.body.id}`)).status,204);
  assert.equal((await f.call('GET',`/devices/${f.deviceId}/state`)).body.epoch,2);
  const current=await create(2);assert.equal(current.status,201);
  assert.equal((await f.call('DELETE',`/devices/${f.deviceId}`)).status,200);
  assert.equal(f.t.nweb.app.store.backup.devices.get(current.body.id),undefined);
 }finally{await f.t.teardown();}
});
test('owner must echo current explicit warning confirmation to trash unresolved resource',async()=>{
 const f=await fixture();try{
  const a=await prepared(f),del=extra=>f.b.req('DELETE','/api/photos',{json:{ids:[a.asset.id],...extra}});
  const first=await del({});assert.equal(first.body.skipped[0].reason,'operation_busy');assert.match(first.body.skipped[0].message,/手机上那份可能已经被清掉/);
  const confirmation=first.body.skipped[0].phoneCleanupConfirmation;assert.match(confirmation,/^[0-9a-f]{64}$/);
  assert.equal((await del({phoneCleanupConfirmations:{[a.asset.id]:'0'.repeat(64)}})).body.skipped[0].reason,'operation_busy');assert.equal(a.asset.isTrashed,false);
  const result=await del({phoneCleanupConfirmations:{[a.asset.id]:confirmation}});assert.deepEqual(result.body.trashed,[a.asset.id]);assert.equal(a.asset.isTrashed,true);assert.ok(f.t.im.state.assets.has(a.asset.id));
 }finally{await f.t.teardown();}
});
