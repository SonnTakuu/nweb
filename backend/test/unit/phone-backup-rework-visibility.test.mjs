import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

async function visiblePair(f, pair) {
 const timeline=await f.b.req('GET','/api/photos/timeline');assert.equal(timeline.status,200);
 const ids=[];
 for(const bucket of timeline.body.buckets){const r=await f.b.req('GET',`/api/photos/timeline/${bucket.key}`);assert.equal(r.status,200);ids.push(...r.body.items.map(x=>x.id));}
 return pair.filter(a=>ids.includes(a.id)).length;
}

test('protocol 2 ordinary photo is on timeline immediately without complete', async()=>{
 const f=await fixture();try{
  const photo=await f.upload(randomUUID());
  assert.equal(photo.status,'created');
  assert.equal(photo.asset.visibility,'timeline');
 }finally{await f.t.teardown();}
});

test('incomplete complete cannot hide a newly uploaded ordinary original',async()=>{
 const f=await fixture();try{
  const localId=randomUUID(),photo=await f.upload(localId);
  const r=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:{kind:'photo',hasAdjustments:true,resources:[photo.resource],currentUsesOriginalRoles:[]}}]});
  assert.equal(r.body.results[0].state,'incomplete');assert.equal(photo.asset.visibility,'timeline');
 }finally{await f.t.teardown();}
});

test('resumed ordinary upload is visible and duplicate preserves existing visibility', async()=>{
 const f=await fixture();try{
  const bytes=Buffer.from([255,216,255,224,...Buffer.from(randomUUID())]);
  const sha1=createHash('sha1').update(bytes).digest('hex'), localId=randomUUID();
  const headers={cookie:f.b.cookie,'content-type':'image/jpeg','content-length':'4','upload-complete':'?0','upload-length':String(bytes.length),'x-nweb-filename':'synthetic.jpg','x-nweb-backup-protocol':'2','x-nweb-phone-device':f.deviceId,'x-nweb-phone-epoch':'1','x-nweb-local-id':localId,'x-nweb-resource':'photo','x-nweb-version':'original','x-nweb-manifest-revision':'1','x-nweb-resource-bytes':String(bytes.length),'x-nweb-sha1':sha1};
  const start=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes.subarray(0,4)});
  assert.equal(start.status,201);
  const path=new URL(start.headers.get('location')).pathname;
  const end=await f.t.nweb.app.request(path,{method:'PATCH',headers:{cookie:f.b.cookie,'x-nweb-backup-protocol':'2','upload-offset':'4','upload-complete':'?1','content-length':String(bytes.length-4)},body:bytes.subarray(4)});
  assert.equal(end.status,201);const result=await end.json();
  const asset=f.t.im.state.assets.get(result.assetId);assert.equal(asset.visibility,'timeline');
  asset.visibility='hidden';
  const dup=await f.upload(randomUUID(),'original','photo',{bytes});
  assert.equal(dup.status,'duplicate');assert.equal(dup.asset.id,asset.id);assert.equal(asset.visibility,'hidden');
 }finally{await f.t.teardown();}
});

test('adjustments reusing the original do not hide the sole photo', async()=>{
 const f=await fixture();try{
  const localId=randomUUID(), original=await f.upload(localId);
  const manifest={kind:'photo',hasAdjustments:true,resources:[original.resource],currentUsesOriginalRoles:['photo']};
  const result=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest}]});
  assert.equal(result.body.results[0].state,'complete',JSON.stringify(result.body));
  assert.equal(original.asset.visibility,'timeline');
 }finally{await f.t.teardown();}
});

test('current-first pair remains one visible when complete is incomplete', async()=>{
 const f=await fixture();try{
  const localId=randomUUID(),current=await f.upload(localId,'current','photo');
  assert.equal(current.asset.visibility,'timeline');
  const original=await f.upload(localId,'original','photo');
  assert.equal(await visiblePair(f,[original.asset,current.asset]),1);
  const missing={version:'current',role:'video',sha1:'0'.repeat(40),bytes:123};
  const manifest={kind:'live',hasAdjustments:true,resources:[original.resource,current.resource,missing],currentUsesOriginalRoles:[]};
  const result=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest}]});
  assert.equal(result.body.results[0].state,'incomplete',JSON.stringify(result.body));
  assert.equal(await visiblePair(f,[original.asset,current.asset]),1);
  assert.ok(f.t.im.state.assets.has(original.asset.id));assert.ok(f.t.im.state.assets.has(current.asset.id));
 }finally{await f.t.teardown();}
});

test('adjusted photo has one visible asset before and after complete', async()=>{
 const f=await fixture();try{
  const localId=randomUUID();
  const original=await f.upload(localId,'original','photo');
  const current=await f.upload(localId,'current','photo');
  assert.equal(await visiblePair(f,[original.asset,current.asset]),1);
  const manifest={kind:'photo',hasAdjustments:true,resources:[original.resource,current.resource],currentUsesOriginalRoles:[]};
  const result=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest}]});
  assert.equal(result.body.results[0].state,'complete',JSON.stringify(result.body));
  assert.equal(original.asset.visibility,'timeline');
  assert.equal(current.asset.visibility,'timeline');
 }finally{await f.t.teardown();}
});

test('upstream pair never loses its last visible resource during current publish and complete',async()=>{
 const f=await fixture();try{
  const localId=randomUUID(),original=await f.upload(localId),before=new Set(f.t.im.state.assets.keys());
  const net=f.t.nweb.app.media.net,fetchImpl=net.fetchImpl,counts=[];
  const observe=()=>counts.push([...f.t.im.state.assets.values()].filter(a=>(a.id===original.asset.id||!before.has(a.id))&&a.visibility==='timeline').length);
  net.fetchImpl=async(url,options)=>{observe();const result=await fetchImpl(url,options);observe();return result;};
  const current=await f.upload(localId,'current');
  assert.equal(await visiblePair(f,[original.asset,current.asset]),1);
  const result=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:{kind:'photo',hasAdjustments:true,resources:[original.resource,current.resource],currentUsesOriginalRoles:[]}}]});
  assert.equal(result.body.results[0].state,'complete');
  assert.ok(counts.length>0);assert.ok(counts.every(n=>n>=1),JSON.stringify(counts));
  assert.equal(await visiblePair(f,[original.asset,current.asset]),1);
 }finally{await f.t.teardown();}
});
