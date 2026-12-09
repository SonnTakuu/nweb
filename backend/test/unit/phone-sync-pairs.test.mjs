// Edited photos (original + current) after the PS2 simplification: uploads are visible at once, NWEB
// hides the other member of each pair with one local lookup, removal / trash act on both members.
// The first five tests are the CR2 review probes (B1, B2, B3, S1, S2) turned into assertions.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {fixture,P} from './phone-sync-fixture.mjs';

async function pair(f,{complete=true}={}){
 const localId=randomUUID(),o=await f.upload(localId,'original'),c=await f.upload(localId,'current');
 let done=null;
 if(complete)done=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest:{kind:'photo',hasAdjustments:true,resources:[o.resource,c.resource],currentUsesOriginalRoles:[]}}]});
 return {localId,o,c,complete:done};
}
async function shown(b,query=''){
 const tl=await b.req('GET','/api/photos/timeline'+query);assert.equal(tl.status,200,JSON.stringify(tl.body));const ids=[];
 for(const k of tl.body.buckets){const g=await b.req('GET',`/api/photos/timeline/${k.key}${query}`);assert.equal(g.body.items.length,k.count,'bucket count matches its rows');ids.push(...g.body.items.map(x=>x.id));}
 assert.equal(ids.length,tl.body.total);return ids;
}
const fresh=f=>{f.t.nweb.app.media.immich.clearCaches();f.t.im.resetRequests();};
const reqs=f=>f.t.im.state.requests;

test('B1: timeline reads batch native partner checks and recount only months with pairs',async()=>{
 const f=await fixture();try{
  const mom=await f.t.bound('mom');
  for(let i=0;i<180;i++)await f.bind();
  const measure=async(b,path)=>{fresh(f);const r=await b.req('GET',path);assert.equal(r.status,200);return {n:reqs(f).length,assetGets:reqs(f).filter(q=>/^\/assets\/[^/]+$/.test(q.path)).length,body:r.body};};
  const key=(await f.b.req('GET','/api/photos/timeline')).body.buckets[0].key;
  // Summaries need one request. Native partner sharing is only read when a month holds foreign photos; these months hold the viewer's own photos only.
  assert.deepEqual([(await measure(f.b,'/api/photos/timeline')).n,(await measure(f.b,`/api/photos/timeline/${key}`)).n,(await measure(mom,'/api/photos/timeline')).n],[1,1,1]);
  const before=(await f.b.req('GET','/api/photos/timeline')).body.total;
  const pairs=[];for(let i=0;i<20;i++)pairs.push(await pair(f));
  // 200 phone-backed photos incl. 20 pairs: one summary and one month recount; no partner check (only own photos).
  const summary=await measure(f.b,'/api/photos/timeline');
  assert.equal(summary.n,2);assert.equal(f.t.im.count('/partners'),0);assert.equal(summary.assetGets,0);assert.equal(summary.body.total,before+20);
  fresh(f);await f.b.req('GET','/api/photos/timeline');f.t.im.resetRequests();
  const bucket=await f.b.req('GET',`/api/photos/timeline/${key}`);assert.deepEqual(reqs(f).map(q=>q.path),[],'reuse the cached month; own photos need no native sharing recheck');
  const ids=new Set(bucket.body.items.map(x=>x.id));
  for(const p of pairs){assert.ok(ids.has(p.c.asset.id));assert.ok(!ids.has(p.o.asset.id));}
  const momSummary=await measure(mom,'/api/photos/timeline');assert.equal(momSummary.n,3);assert.equal(f.t.im.count('/partners'),1);assert.equal(momSummary.assetGets,0);
  fresh(f);const search=await f.b.req('POST','/api/photos/search',{json:{q:'synthetic',mode:'filename'}});assert.equal(search.status,200);assert.equal(reqs(f).length,1);
 }finally{await f.t.teardown();}
});

test('B2: a transient failure while checking an upload never hides it; the retry heals the receipt',async()=>{
 const f=await fixture();try{
  const net=f.t.nweb.app.media.net,real=net.fetchImpl;let failed=false;
  net.fetchImpl=async(url,o)=>{if(!failed&&String(url).endsWith('/original')){failed=true;throw new Error('simulated timeout');}return(real??fetch)(url,o);};
  const localId=randomUUID(),bytes=Buffer.from([255,216,255,224,...Buffer.from('strand-'+localId)]),sha1=createHash('sha1').update(bytes).digest('hex');
  await assert.rejects(f.upload(localId,'original','photo',{bytes}),/phone_verification_unavailable/);
  net.fetchImpl=real;
  const asset=[...f.t.im.state.assets.values()].find(a=>a.originalBytes?.equals?.(bytes));
  assert.equal(asset.visibility,'timeline');assert.ok((await shown(f.b)).includes(asset.id),'visible right after the failed check');
  const retry=await f.upload(localId,'original','photo',{bytes});assert.equal(retry.status,'duplicate');
  const manifest={kind:'photo',hasAdjustments:false,resources:[{version:'original',role:'photo',sha1,bytes:bytes.length}],currentUsesOriginalRoles:['photo']};
  const c=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId,manifestRevision:1,manifest}]});
  assert.equal(c.body.results[0].state,'complete',JSON.stringify(c.body));
  assert.ok((await shown(f.b)).includes(asset.id));
 }finally{await f.t.teardown();}
});

test('B3: removing an edited photo from a shared album removes it for the other family member',async()=>{
 const f=await fixture();try{
  const {im,fam}=f.t;const localId=randomUUID(),o=await f.upload(localId);
  const album=im.addAlbum(fam.dad,{name:'shared with mom',assets:[o.asset],users:[{userId:fam.mom.id,role:'viewer'}]});
  im.state.partners=im.state.partners.filter(p=>!(p.sharedById===fam.dad.id&&p.sharedWithId===fam.mom.id));
  const c=await f.upload(localId,'current');
  await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
  assert.deepEqual([...album.assetIds].sort(),[o.asset.id,c.asset.id].sort());
  const mom=await f.t.bound('mom');
  await f.t.grantFamilyLibrary();
  assert.deepEqual(await shown(mom,`?albumId=${album.id}`),[c.asset.id]);
  assert.deepEqual(await shown(f.b,`?albumId=${album.id}`),[c.asset.id]);
  const rm=await f.b.req('DELETE',`/api/photos/albums/${album.id}/items`,{json:{ids:[c.asset.id]}});
  assert.deepEqual(rm.body,{removed:[c.asset.id]});
  assert.deepEqual(album.assetIds,[]);
  assert.deepEqual(await shown(mom,`?albumId=${album.id}`),[]);
  assert.equal((await mom.req('GET',`/api/photos/albums/${album.id}`)).body.count,0);
  // Adding stays exactly what was asked: the original is never added to an album for the person.
  const add=await f.b.req('PUT',`/api/photos/albums/${album.id}/items`,{json:{ids:[c.asset.id]}});
  assert.deepEqual(add.body.added,[c.asset.id]);assert.deepEqual(album.assetIds,[c.asset.id]);
 }finally{await f.t.teardown();}
});

test('S1: during a long complete, the summary and an unrelated ordinary delete answer at once (no 409)',async()=>{
 const f=await fixture();try{
  const items=[];for(let i=0;i<60;i++){const localId=randomUUID(),u=await f.upload(localId);items.push({localId,manifestRevision:1,manifest:{kind:'photo',hasAdjustments:false,resources:[u.resource],currentUsesOriginalRoles:['photo']}});}
  const plain=f.t.fam.dadPlain;
  const long=f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items});
  await new Promise(r=>setTimeout(r,20));
  const summary=await f.call('GET','/pending/summary');
  const del=await f.b.req('DELETE','/api/photos',{json:{ids:[plain.id]}});
  const done=await long;
  assert.equal(summary.status,200,JSON.stringify(summary.body));
  assert.equal(del.status,200);assert.deepEqual(del.body.trashed,[plain.id]);
  assert.equal(done.status,200);assert.equal(done.body.results.filter(r=>r.state==='complete').length,60);
 }finally{await f.t.teardown();}
});

test('S2: a second device re-identifying either version, or sending its own current, never shows two',async()=>{
 const f=await fixture();try{
  const p=await pair(f,{complete:false});
  const count=async()=>(await shown(f.b)).filter(id=>[p.o.asset.id,p.c.asset.id].includes(id)||id===extra?.asset.id);
  let extra=null;
  assert.deepEqual(await count(),[p.c.asset.id]);
  const reg=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'B',epoch:1,permission:'full',syncState:'baselining'});
  const devB=reg.body.deviceId,localB=randomUUID();
  await f.call('PUT',`/devices/${devB}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()});
  const check=(version,r)=>f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localB,sha1:r.sha1,deviceId:devB,epoch:1,localId:localB,manifestRevision:1,version,role:'photo',bytes:r.bytes}]}});
  assert.equal((await check('original',p.o.resource)).body.results[0].verified,true);
  assert.deepEqual(await count(),[p.c.asset.id]);
  assert.equal((await check('current',p.c.resource)).body.results[0].verified,true);
  assert.deepEqual(await count(),[p.c.asset.id]);
  // Device C exports a byte-different current of the same original: the newest current is the one shown.
  const regC=await f.call('POST','/devices',{installationId:randomUUID(),deviceName:'C',epoch:1,permission:'full',syncState:'baselining'});
  const devC=regC.body.deviceId,localC=randomUUID();
  await f.call('PUT',`/devices/${devC}/state`,{epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:new Date().toISOString()});
  await f.b.req('POST','/api/photos/backup/check',{headers:{'x-nweb-backup-protocol':'2'},json:{items:[{id:localC,sha1:p.o.resource.sha1,deviceId:devC,epoch:1,localId:localC,manifestRevision:1,version:'original',role:'photo',bytes:p.o.resource.bytes}]}});
  const bytes=Buffer.from([255,216,255,224,...Buffer.from('device C current')]);
  const headers={cookie:f.b.cookie,'content-type':'image/jpeg','content-length':String(bytes.length),'x-nweb-filename':'c.jpg','x-nweb-backup-protocol':'2','x-nweb-phone-device':devC,'x-nweb-phone-epoch':'1','x-nweb-local-id':localC,'x-nweb-resource':'photo','x-nweb-version':'current','x-nweb-manifest-revision':'1','x-nweb-resource-bytes':String(bytes.length),'x-nweb-sha1':createHash('sha1').update(bytes).digest('hex')};
  const up=await f.t.nweb.app.request('/api/photos/backup/assets',{method:'POST',headers,body:bytes});assert.equal(up.status,201);
  extra={asset:f.t.im.state.assets.get((await up.json()).assetId)};
  assert.deepEqual(await count(),[extra.asset.id]);
 }finally{await f.t.teardown();}
});

test('the original shows again once the current is trashed alone, and the pair restores as one',async()=>{
 const f=await fixture();try{
  const p=await pair(f,{complete:false});const v=f.t.nweb.app.media.immich.viewer(f.t.users.dad.id);
  p.o.asset.isFavorite=true;  // cull keeps favourites: only the current goes to the trash
  const cull=await f.t.nweb.app.media.immich.trash(v,[p.c.asset.id],{cull:true});
  assert.deepEqual(cull.trashed,[p.c.asset.id]);assert.equal(p.o.asset.isTrashed,false);assert.equal(p.c.asset.isTrashed,true);
  const ids=await shown(f.b);assert.ok(ids.includes(p.o.asset.id));assert.ok(!ids.includes(p.c.asset.id));
  // An ordinary delete of a pair trashes both versions (force:false), and restoring one restores both.
  const q=await pair(f);
  const del=await f.b.req('DELETE','/api/photos',{json:{ids:[q.c.asset.id]}});
  assert.deepEqual(del.body,{trashed:[q.c.asset.id],skipped:[]});assert.equal(q.o.asset.isTrashed,true);assert.equal(q.c.asset.isTrashed,true);
  assert.ok(f.t.im.state.assets.has(q.o.asset.id)&&f.t.im.state.assets.has(q.c.asset.id));
  const trash=await f.b.req('GET','/api/photos/trash');
  assert.ok(trash.body.items.some(x=>x.id===q.c.asset.id));assert.ok(!trash.body.items.some(x=>x.id===q.o.asset.id));
  const back=await f.b.req('POST','/api/photos/trash/restore',{json:{ids:[q.c.asset.id]}});
  assert.deepEqual(back.body.restored,[q.c.asset.id]);assert.equal(q.o.asset.isTrashed,false);
  const after=await shown(f.b);assert.ok(after.includes(q.c.asset.id));assert.ok(!after.includes(q.o.asset.id));
 }finally{await f.t.teardown();}
});

test('go back to the original and to the edited version again; nothing is deleted; only the owner may',async()=>{
 const f=await fixture();try{
  const p=await pair(f);const has=async()=>{const ids=await shown(f.b);return [ids.includes(p.o.asset.id),ids.includes(p.c.asset.id)];};
  assert.deepEqual(await has(),[false,true]);
  const r1=await f.call('PUT',`/pairs/${p.c.asset.id}`,{show:'original'});assert.equal(r1.status,200,JSON.stringify(r1.body));
  assert.deepEqual(r1.body,{originalId:p.o.asset.id,currentId:null,shows:'original'});
  assert.deepEqual(await has(),[true,false]);
  assert.ok(!p.o.asset.isTrashed&&!p.c.asset.isTrashed&&f.t.im.state.assets.has(p.c.asset.id));
  const r2=await f.call('PUT',`/pairs/${p.o.asset.id}`,{show:'current'});assert.deepEqual(r2.body,{originalId:p.o.asset.id,currentId:p.c.asset.id,shows:'current'});
  assert.deepEqual(await has(),[false,true]);
  assert.equal((await f.call('PUT',`/pairs/${p.c.asset.id}`,{show:'other'})).status,400);
  assert.equal((await f.call('PUT',`/pairs/${randomUUID()}`,{show:'original'})).status,404);
  const mom=await f.t.bound('mom');
  assert.equal((await mom.req('PUT',P+`/pairs/${p.c.asset.id}`,{json:{show:'original'}})).status,404);
 }finally{await f.t.teardown();}
});

test('album best-effort add: skips view-only albums at once and gives up after three failed tries',async()=>{
 const f=await fixture();try{
  const {im,fam}=f.t,pairs=f.t.nweb.app.media.phoneSync.pairs;
  const localId=randomUUID(),o=await f.upload(localId);
  const viewOnly=im.addAlbum(fam.mom,{name:'mom album',assets:[o.asset],users:[{userId:fam.dad.id,role:'viewer'}]});
  const mine=im.addAlbum(fam.dad,{name:'dad album',assets:[o.asset]});
  const c=await f.upload(localId,'current');
  const src=f.t.nweb.app.media.immich.sourceFor(f.t.nweb.app.media.immich.immichConfig().url),realAdd=src.albumAssets;let adds=0;
  src.albumAssets=async(cred,id,ids,remove)=>{if(!remove){adds++;if(id===mine.id)throw new Error('synthetic upstream failure');}return realAdd(cred,id,ids,remove);};
  const lists=()=>reqs(f).filter(q=>q.method==='GET'&&q.path==='/albums').length;
  f.t.im.resetRequests();
  for(let i=0;i<5;i++)await pairs.syncAlbums();
  assert.equal(adds,3,'only the writable album, three tries');assert.equal(lists(),3);
  assert.deepEqual(viewOnly.assetIds,[o.asset.id]);assert.deepEqual(mine.assetIds,[o.asset.id]);
  src.albumAssets=realAdd;
  // A view-only album alone: nothing is attempted and the pair is never looked at again.
  const l2=randomUUID(),o2=await f.upload(l2);im.addAlbum(fam.mom,{name:'mom only',assets:[o2.asset],users:[{userId:fam.dad.id,role:'viewer'}]});
  await f.upload(l2,'current');adds=0;f.t.im.resetRequests();
  await pairs.syncAlbums();await pairs.syncAlbums();
  assert.equal(lists(),1);assert.equal(reqs(f).filter(q=>q.method==='PUT'&&/\/albums\/.+\/assets/.test(q.path)).length,0);
  assert.ok(c.asset);
 }finally{await f.t.teardown();}
});

test('every listing drops the hidden member: search, memories, trash list; detail by id still works',async()=>{
 const f=await fixture();try{
  const p=await pair(f);const {im,fam}=f.t;
  const search=await f.b.req('POST','/api/photos/search',{json:{q:'synthetic',mode:'filename'}});
  const found=search.body.items.map(x=>x.id);assert.ok(found.includes(p.c.asset.id));assert.ok(!found.includes(p.o.asset.id));
  const memory=im.addMemory(fam.dad,{assets:[p.o.asset,p.c.asset,fam.dadPlain]});
  const items=await f.b.req('GET',`/api/photos/memories/${memory.id}/items`);
  assert.deepEqual(items.body.items.map(x=>x.id).sort(),[p.c.asset.id,fam.dadPlain.id].sort());
  const list=await f.b.req('GET','/api/photos/memories');assert.equal(list.body.items.find(x=>x.id===memory.id).count,2);
  assert.equal((await f.b.req('GET',`/api/photos/${p.o.asset.id}`)).status,200);
 }finally{await f.t.teardown();}
});

test('switch off: the bare phone-sync path is 404 before authentication, and no pair table is consulted',async()=>{
 const f=await fixture();try{
  f.t.nweb.config.phoneSync=false;f.t.nweb.reopen();
  for(const path of [P,P+'/','/api/photos/phone-sync/pairs/x']){const r=await f.t.nweb.app.request(path);assert.equal(r.status,404);assert.equal((await r.json()).error.code,'feature_unavailable');}
  assert.equal(f.t.nweb.app.media.phoneSync,undefined);
 }finally{await f.t.teardown();}
});

// F1: a side is dropped only when its shown partner is in the same result. CR2 PS2 review N1 a-d.
const albumIds=async(who,id)=>shown(who,`?albumId=${id}`);
test('N1a: an album the phone owner is not in, holding only the original, keeps showing it',async()=>{
 const f=await fixture();try{
  const {im,fam}=f.t;const localId=randomUUID(),o=await f.upload(localId);
  const album=im.addAlbum(fam.mom,{name:'mom own album',assets:[o.asset]});const mom=await f.t.bound('mom');
  await f.t.grantFamilyLibrary();
  assert.deepEqual(await albumIds(mom,album.id),[o.asset.id]);
  const c=await f.upload(localId,'current');for(let i=0;i<4;i++)await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
  assert.deepEqual(album.assetIds,[o.asset.id]);
  assert.deepEqual(await albumIds(mom,album.id),[o.asset.id]);
  const ids=await shown(f.b);assert.ok(ids.includes(c.asset.id)&&!ids.includes(o.asset.id),'the main timeline still shows one');
 }finally{await f.t.teardown();}
});
test('N1b: album sync giving up after three failures never hides the photo in that album',async()=>{
 const f=await fixture();try{
  const {im,fam}=f.t;const localId=randomUUID(),o=await f.upload(localId);
  const album=im.addAlbum(fam.dad,{name:'dad shared',assets:[o.asset],users:[{userId:fam.mom.id,role:'viewer'}]});
  await f.upload(localId,'current');const mom=await f.t.bound('mom');
  await f.t.grantFamilyLibrary();
  const v=f.t.nweb.app.media.immich.viewer(f.t.users.dad.id),real=v.src.albumAssets;let fails=0;
  v.src.albumAssets=async()=>{fails++;throw new Error('simulated 503');};
  for(let i=0;i<3;i++)await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
  v.src.albumAssets=real;for(let i=0;i<3;i++)await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
  assert.equal(fails,3);assert.deepEqual(album.assetIds,[o.asset.id]);
  assert.deepEqual(await albumIds(f.b,album.id),[o.asset.id]);assert.deepEqual(await albumIds(mom,album.id),[o.asset.id]);
 }finally{await f.t.teardown();}
});
test('N1c: the current trashed or purged outside NWEB leaves the original visible',async()=>{
 const f=await fixture();try{
  const localId=randomUUID(),o=await f.upload(localId),c=await f.upload(localId,'current');
  const pick=async()=>(await shown(f.b)).filter(id=>id===o.asset.id||id===c.asset.id);
  assert.deepEqual(await pick(),[c.asset.id]);
  c.asset.isTrashed=true;c.asset.trashedAt=new Date().toISOString();f.t.nweb.app.media.immich.clearCaches();
  assert.deepEqual(await pick(),[o.asset.id]);
  f.t.im.state.assets.delete(c.asset.id);f.t.nweb.app.media.immich.clearCaches();
  assert.deepEqual(await pick(),[o.asset.id]);
 }finally{await f.t.teardown();}
});
test('N1d: an older family photo that becomes a pair original stays visible wherever the new current is absent',async()=>{
 const f=await fixture();try{
  const {im,fam}=f.t;const local0=randomUUID(),x=await f.upload(local0);
  await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:local0,manifestRevision:1,manifest:{kind:'photo',hasAdjustments:false,resources:[x.resource],currentUsesOriginalRoles:['photo']}}]});
  const album=im.addAlbum(fam.mom,{name:'mom album with X',assets:[x.asset]});const mom=await f.t.bound('mom');
  await f.t.grantFamilyLibrary();
  assert.deepEqual(await albumIds(mom,album.id),[x.asset.id]);
  const o=await f.upload(local0,'original','photo',{bytes:x.asset.originalBytes,revision:2}),c=await f.upload(local0,'current','photo',{revision:2});
  assert.equal(o.asset.id,x.asset.id);assert.equal(o.status,'duplicate');
  for(let i=0;i<4;i++)await f.t.nweb.app.media.phoneSync.pairs.syncAlbums();
  assert.deepEqual(await albumIds(mom,album.id),[x.asset.id]);
  const ids=await shown(f.b);assert.ok(ids.includes(c.asset.id)&&!ids.includes(x.asset.id),'next to the current, the current stands in for it');
 }finally{await f.t.teardown();}
});
test('a pair whose two sides fall in different months shows both (two is accepted, zero never)',async()=>{
 const f=await fixture();try{
  const localId=randomUUID(),o=await f.upload(localId),c=await f.upload(localId,'current');
  o.asset.fileCreatedAt='2025-03-10T02:00:00.000Z';o.asset.localDateTime='2025-03-10T02:00:00.000Z';f.t.nweb.app.media.immich.clearCaches();
  const ids=await shown(f.b);
  assert.ok(ids.includes(o.asset.id),'original shown in its own month');assert.ok(ids.includes(c.asset.id),'current shown in its month');
 }finally{await f.t.teardown();}
});
