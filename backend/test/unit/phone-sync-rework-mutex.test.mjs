import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

for(const outcome of ['deleted','cancelled','failed'])test(`release blocks ordinary delete/cull until ${outcome} result`,async()=>{
 const f=await fixture();try{
  const a=await f.bind();const check=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]});
  assert.equal(check.body.results[0].safe,true);
  const actionId=randomUUID();assert.equal((await f.call('POST','/local-actions',{actionId,deviceId:f.deviceId,epoch:1,reason:'release',items:[{localId:a.localId,manifestRevision:1,checkId:check.body.results[0].checkId}]})).status,200);
  const blocked=async()=>{for(const [method,path]of [['DELETE','/api/photos'],['POST','/api/photos/cull']]){
   const r=await f.b.req(method,path,{json:{ids:[a.asset.id]}});assert.equal(r.status,200);assert.deepEqual(r.body.trashed,[]);assert.equal(r.body.skipped[0].reason,'operation_busy');assert.equal(r.body.skipped[0].messageKey,'photos.phoneSync.localActionBusy');assert.equal(a.asset.isTrashed,false);
  }};
  await blocked();
  const unknown=await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:1,results:[{localId:a.localId,outcome:'unknown'}]});assert.equal(unknown.body.state,'unknown');
  // Old creation time and a service restart must never expire an unresolved action.
  const sync=f.t.nweb.app.media.phoneSync,s=sync.scope(f.t.users.dad.id),row=sync.get(s,'action',actionId);row.createdAt='2000-01-01T00:00:00Z';sync.put(s,'action',actionId,row);f.t.nweb.reopen();await blocked();
  assert.equal((await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:2,results:[{localId:a.localId,outcome,...(outcome==='deleted'?{}:{present:true})}]})).status,200);
  const allowed=await f.b.req('DELETE','/api/photos',{json:{ids:[a.asset.id]}});assert.deepEqual(allowed.body.trashed,[a.asset.id]);assert.equal(a.asset.isTrashed,true);
 }finally{await f.t.teardown();}
});

test('mixed results protect only unresolved targets, not completed siblings',async()=>{
 const f=await fixture();try{
  const aa=[await f.bind(),await f.bind()];const actionId=randomUUID();
  assert.equal((await f.call('POST','/local-actions',{actionId,deviceId:f.deviceId,epoch:1,reason:'cull',items:aa.map(a=>({localId:a.localId,manifestRevision:1}))})).status,200);
  await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:1,results:[{localId:aa[0].localId,outcome:'deleted'},{localId:aa[1].localId,outcome:'unknown'}]});
  const r=await f.b.req('DELETE','/api/photos',{json:{ids:aa.map(a=>a.asset.id)}});assert.deepEqual(r.body.trashed,[aa[0].asset.id]);assert.equal(r.body.skipped[0].id,aa[1].asset.id);assert.equal(aa[1].asset.isTrashed,false);
 }finally{await f.t.teardown();}
});
