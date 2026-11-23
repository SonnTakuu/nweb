import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

for(const live of [false,true])test(`edited ${live?'Live':'photo'} preserves existing and concurrent original memory relations`,async()=>{
 const f=await fixture();try{
  const localId=randomUUID(),original=await f.upload(localId,'original','photo',{live});
  const im=f.t.im,owner=f.t.fam.dad;
  const existing=im.addMemory(owner,{assets:[original.asset]});
  const current=await f.upload(localId,'current','photo',{live});
  const resources=[original.resource,current.resource];
  if(live){resources.push((await f.upload(localId,'original','video',{live})).resource,(await f.upload(localId,'current','video',{live})).resource);}
  const net=f.t.nweb.app.media.net,fetchImpl=net.fetchImpl;
  let concurrent;
  net.fetchImpl=async(url,options={})=>{
   concurrent??=im.addMemory(owner,{assets:[original.asset]});
   const response=await fetchImpl(url,options);
   // Fixed v3.4.1 MemoryRepository.cleanup predicate, during every await.
   for(const memory of im.state.memories.values())memory.assetIds=memory.assetIds.filter(id=>im.state.assets.get(id)?.visibility==='timeline');
   assert.equal(original.asset.visibility,'timeline');
   assert.deepEqual(existing.assetIds,[original.asset.id]);
   assert.deepEqual(concurrent.assetIds,[original.asset.id]);
   return response;
  };
  const result=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:{kind:live?'live':'photo',hasAdjustments:true,resources,currentUsesOriginalRoles:[]}}]});
  assert.equal(result.body.results[0].state,'complete',JSON.stringify(result.body));
  assert.ok(concurrent);assert.equal(current.asset.visibility,'timeline');
  assert.ok(im.state.assets.has(original.asset.id)&&im.state.assets.has(current.asset.id));
  const timeline=await f.b.req('GET','/api/photos/timeline');
  const items=[];for(const bucket of timeline.body.buckets)items.push(...(await f.b.req('GET',`/api/photos/timeline/${bucket.key}`)).body.items);
  assert.deepEqual(items.filter(x=>[original.asset.id,current.asset.id].includes(x.id)).map(x=>x.id),[current.asset.id]);
 }finally{await f.t.teardown();}
});
