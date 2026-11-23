import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

async function pair(f){
 const a=await f.bind(),cloudId='synthetic-shared';
 assert.equal((await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest,cloudId}]})).body.results[0].state,'complete');
 const r=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'B',epoch:1,permission:'full',syncState:'baselining'}),deviceId=r.body.deviceId,localId=randomUUID();
 await f.call('PUT',`/devices/${deviceId}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()});
 assert.equal((await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localId,deviceId,epoch:1,localId,manifestRevision:1,...a.manifest.resources[0]}]}})).status,200);
 const c=await f.call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:a.manifest,cloudId}]});assert.equal(c.body.results[0].state,'complete',JSON.stringify(c.body));
 return {a,deviceId,localId,cloudId};
}

test('two devices with the same cloud identity fence a delayed deletion over real HTTP', async()=>{
 const f=await fixture();try{
  const a=await f.bind(); const cloudId='synthetic-cloud-identity';
  const complete=async(deviceId,localId,manifest)=>f.call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest,cloudId}]});
  assert.equal((await complete(f.deviceId,a.localId,a.manifest)).body.results[0].state,'complete');
  const invalid=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest,cloudId:{id:'bad'}}]});assert.equal(invalid.status,400);
  const arbitrary=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest,assetId:randomUUID()}]});assert.equal(arbitrary.status,400);
  const reg=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'B',epoch:1,permission:'full',syncState:'baselining'});assert.equal(reg.status,201);const devB=reg.body.deviceId;
  assert.equal((await f.call('PUT',`/devices/${devB}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()})).status,200);
  const localB=randomUUID();const resource=a.manifest.resources[0];
  const checked=await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localB,deviceId:devB,epoch:1,localId:localB,manifestRevision:1,...resource}]}});assert.equal(checked.status,200,JSON.stringify(checked.body));
  const completed=await complete(devB,localB,a.manifest);assert.equal(completed.body.results[0].state,'complete',JSON.stringify(completed.body));
  const first=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId}]));assert.equal(first.body.created,1,JSON.stringify(first.body));
  const present=await f.call('POST','/changes/batches',f.batch([{kind:'present',localId:localB}],{deviceId:devB}));assert.equal(present.body.withdrawn,1,JSON.stringify(present.body));
  const late=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',seq:2,localId:a.localId}]));assert.equal(late.body.ignored[0].reason,'stale_generation');
 }finally{await f.t.teardown();}
});

test('duplicate reports coalesce and keep persists across devices',async()=>{
 const f=await fixture();try{const {a,deviceId,localId}=await pair(f);
  const first=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId}]));assert.equal(first.body.created,1);
  const second=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId}],{deviceId}));assert.equal(second.body.created,0);assert.equal((await f.call('GET','/pending/summary')).body.count,1);
  const page=(await f.call('GET','/pending')).body;assert.equal(page.groups[0].items[0].reportedBy.length,2);
  const keep=await f.call('POST','/decisions',{operationId:randomUUID(),action:'keep',snapshotId:page.snapshotId,selection:{all:true}});assert.equal(keep.body.results[0].state,'kept');
  const state=(await f.call('GET',`/devices/${deviceId}/state`)).body.items[0];assert.equal(state.needsRebaseline,true);
  const ack=await f.call('PUT',`/devices/${deviceId}/state`,{epoch:1,permission:'full',syncState:'ready',generationAcks:[{bindingId:state.bindingId,expectedGeneration:state.photoGeneration}]});assert.equal(ack.status,200);
  const again=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',seq:2,localId,photoGeneration:state.photoGeneration}],{deviceId}));assert.equal(again.body.ignored[0].reason,'kept');assert.equal((await f.call('GET','/pending/summary')).body.count,0);
 }finally{await f.t.teardown();}
});

test('cross-device prepared and unknown actions suppress deletions; cancellation fences old reports',async()=>{
 const f=await fixture();try{const {a,deviceId,localId}=await pair(f),actionId=randomUUID();
  const action=await f.call('POST','/local-actions',{actionId,deviceId:f.deviceId,epoch:1,reason:'cull',items:[{localId:a.localId,manifestRevision:1}]});assert.equal(action.status,200);
  const report=async(seq)=>f.call('POST','/changes/batches',f.batch([{kind:'deleted',seq,photoGeneration:99,localId}],{deviceId}));
  assert.equal((await report(1)).body.ignored[0].reason,'local_action');
  assert.equal((await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:1,results:[{localId:a.localId,outcome:'unknown'}]})).body.state,'unknown');
  assert.equal((await report(2)).body.ignored[0].reason,'local_action');
  assert.equal((await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:2,results:[{localId:a.localId,outcome:'cancelled',present:true}]})).body.state,'cancelled');
  assert.equal((await report(3)).body.ignored[0].reason,'stale_generation');assert.equal((await f.call('GET','/pending/summary')).body.count,0);
 }finally{await f.t.teardown();}
});

test('confirmed action requires B absence and explicit restoration before releasing suppression',async()=>{
 const f=await fixture();try{const {a,deviceId,localId}=await pair(f),actionId=randomUUID();
  assert.equal((await f.call('POST','/local-actions',{actionId,deviceId:f.deviceId,epoch:1,reason:'cull',items:[{localId:a.localId,manifestRevision:1}]})).status,200);
  assert.equal((await f.call('POST',`/local-actions/${actionId}/result`,{resultId:randomUUID(),expectedVersion:1,results:[{localId:a.localId,outcome:'deleted'}]})).body.state,'confirmed');
  const send=(seq,kind,extra={})=>f.call('POST','/changes/batches',f.batch([{kind,seq,localId,photoGeneration:99,...extra}],{deviceId}));
  await send(1,'present');assert.equal((await send(2,'deleted')).body.ignored[0].reason,'local_action');
  await send(3,'present',{restoredFromActionId:actionId,absenceSeq:2});
  assert.equal((await send(4,'deleted')).body.ignored[0].reason,'stale_generation');
 }finally{await f.t.teardown();}
});

test('without cloud identity identical bytes remain separate; cloud identity alone cannot merge different originals',async()=>{
 const f=await fixture();try{
  const a=await f.bind(),b=await f.bind(undefined,{asset:a.asset});
  const r=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId},{kind:'deleted',localId:b.localId}]));assert.equal(r.body.created,2,JSON.stringify(r.body));
  const c=await f.bind(),d=await f.bind();
  for(const x of [c,d]){const done=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:x.localId,manifestRevision:1,manifest:x.manifest,cloudId:'same-id-distinct-content'}]});assert.equal(done.body.results[0].state,'complete',JSON.stringify(done.body));}
  const next=await f.call('POST','/changes/batches',f.batch([{kind:'deleted',seq:3,localId:c.localId},{kind:'deleted',seq:4,localId:d.localId}]));assert.equal(next.body.created,2,JSON.stringify(next.body));
 }finally{await f.t.teardown();}
});

test('a divergent manifest cannot replace a shared backup',async()=>{
 const f=await fixture();try{const {a,deviceId,localId,cloudId}=await pair(f),changed={...a.manifest,hasAdjustments:true};
  const result=await f.call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision:2,manifest:changed,cloudId}]});assert.equal(result.body.results[0].state,'incomplete',JSON.stringify(result.body));assert.ok(result.body.results[0].reasons.includes('manifest_conflict'));
  const safe=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]});assert.equal(safe.body.results[0].safe,true,JSON.stringify(safe.body));
 }finally{await f.t.teardown();}
});

test('another device cannot clear a stale backup after conflicting manifest',async()=>{
 const f=await fixture();try{const a=await f.bind(),cloudId='stale-cloud';
  await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest,cloudId}]});
  const changed={...a.manifest,hasAdjustments:true};
  await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:2,manifest:changed,cloudId}]});
  const before=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]});assert.equal(before.body.results[0].safe,false,JSON.stringify(before.body));
  const reg=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'B',epoch:1,permission:'full',syncState:'baselining'}),deviceId=reg.body.deviceId,localId=randomUUID();
  await f.call('PUT',`/devices/${deviceId}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()});
  await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localId,deviceId,epoch:1,localId,manifestRevision:1,...a.manifest.resources[0]}]}});
  await f.call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:a.manifest,cloudId}]});
  const after=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest}]});assert.equal(after.body.results[0].safe,false,JSON.stringify(after.body));
 }finally{await f.t.teardown();}
});

test('shared cloud backup uses each device revision for safe check and release',async()=>{
 const f=await fixture();try{
  const a=await f.bind(), cloudId='same-cloud';
  assert.equal((await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest,cloudId}]})).body.results[0].state,'complete');
  const reg=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'B',epoch:1,permission:'full',syncState:'baselining'}), deviceId=reg.body.deviceId,localId=randomUUID(),manifestRevision=7;
  await f.call('PUT',`/devices/${deviceId}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()});
  const receipt=await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localId,deviceId,epoch:1,localId,manifestRevision,...a.manifest.resources[0]}]}});assert.equal(receipt.status,200);
  const complete=await f.call('POST','/backups/complete',{deviceId,epoch:1,items:[{localId,manifestRevision,manifest:a.manifest,cloudId}]});assert.equal(complete.body.results[0].state,'complete',JSON.stringify(complete.body));
  const check=await f.call('POST','/safe-backup/check',{deviceId,epoch:1,items:[{localId,manifestRevision,manifest:a.manifest}]});assert.equal(check.body.results[0].safe,true,JSON.stringify(check.body));assert.equal(check.body.results[0].manifestRevision,manifestRevision);
  const action=await f.call('POST','/local-actions',{actionId:randomUUID(),deviceId,epoch:1,reason:'release',items:[{localId,manifestRevision,checkId:check.body.results[0].checkId}]});assert.equal(action.status,200,JSON.stringify(action.body));
 }finally{await f.t.teardown();}
});
