import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { startImmichDouble } from './immich-double.mjs';
import { testGuard } from './immich-helpers.mjs';
import { createImmichPhotoEditAdapter } from '../../src/media/immich-photoedit.mjs';
import { createPhotoEditService } from '../../src/photoedit/service.mjs';

async function fixture(t) {
 const db = tempDb(); migrate(db.db); const im = await startImmichDouble();
 const jobs=[]; t.after(async () => { for(const [service,id] of jobs) { const deadline=Date.now()+20000; while(service.identities.get(id)?.payload.peopleState==='waiting' && Date.now()<deadline) await new Promise(r=>setTimeout(r,5)); assert.notEqual(service.identities.get(id)?.payload.peopleState,'waiting'); } await im.close(); db.cleanup(); });
 const owner = im.addUser({email:'a@example.test',password:'synthetic'}), asset=im.addAsset(owner), key=im.issueKey(owner);
 const adapter=createImmichPhotoEditAdapter({baseUrl:im.url,guard:testGuard()});
 const viewer={userId:1,serverId:'synthetic-server',me:owner.id,cred:{apiKey:key.secret},src:{photoEdit:adapter}};
 const store={users:{getById:()=>({disabled:false})}};
 const media={photosSource:()=> 'immich',immich:{viewer:()=>viewer,binding:{row:()=>({keyId:key.id,updatedAt:1})}}};
 const build=opts=>{const s=createPhotoEditService({db:db.db,store,media,config:{photoEdit:true,dataDir:db.dir},sessionValid:()=>true,peopleWait:async()=>{},peopleAttempts:3,...opts}); const commit=s.commit; s.commit=async(...args)=>{const result=await commit(...args); if(result.peopleState==='waiting')jobs.push([s,args[2]]); return result;}; return s;};
 return {im,owner,asset,viewer,store,media,db,build,service:build()};
}
async function waitPeople(s,id){const deadline=Date.now()+20000; do{const status=await s.status(1,'s',id);if(['done','failed'].includes(status.peopleState))return status;await new Promise(r=>setTimeout(r,5));}while(Date.now()<deadline);assert.fail('people migration did not finish within 20s');}
test('context reads raw physical asset and creates stable identity without exposing upstream fields',async t=>{
 const {asset,service}=await fixture(t); const result=await service.context(1,'session-hash',asset.id);
 const {baselineTag,...summary}=result;assert.match(baselineTag,/^[a-f0-9]{64}$/);
 assert.deepEqual(summary,{id:asset.id,revision:0,canReplace:true,canRevert:false,canRevertOriginal:false,kind:'image'});
});
test('drafts are idempotent, session-bound and safely cancellable',async t=>{
 const {asset,service}=await fixture(t); const body={operationId:randomUUID(),expectedRevision:0,action:'replace',recipe:{renderVersion:'v1'}};
 const draft=await service.open(1,'session-hash',asset.id,body);
 assert.deepEqual(draft,{operationId:body.operationId,state:'draft',revision:0,action:'replace'});
 assert.deepEqual(await service.open(1,'session-hash',asset.id,body),draft);
 await assert.rejects(service.open(1,'session-hash',asset.id,{...body,recipe:{renderVersion:'v2'}}),{code:'idempotency_conflict'});
 await assert.rejects(service.status(1,'other',body.operationId),{code:'edit_account_changed'});
 assert.equal((await service.cancel(1,'session-hash',body.operationId)).state,'cancelled');
});
test('upload and commit are closed and status is read-only when rendering is unavailable',async t=>{
 const {asset,service,im}=await fixture(t); const body={operationId:randomUUID(),expectedRevision:0,action:'replace',recipe:{renderVersion:'v1'}};
 await service.open(1,'session-hash',asset.id,body); im.resetRequests();
 await assert.rejects(service.upload(1,'session-hash',body.operationId,{}),{code:'render_validation_unavailable'});
 await assert.rejects(service.commit(1,'session-hash',body.operationId),{code:'render_validation_unavailable'});
 assert.equal((await service.status(1,'session-hash',body.operationId)).state,'draft');
 assert.equal(im.count('/assets','POST'),0);
});
test('verified output uploads hidden, commits metadata and O-A-B reverts A',async t=>{
 const f=await fixture(t);
 const { createImmichUploader }=await import('../../src/media/immich-upload.mjs');
 const service=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:4032,height:3024,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 async function replace(bytes){const operationId=randomUUID(),p=service.identities.find(f.viewer.serverId,f.asset.id); await service.open(1,'s',f.asset.id,{operationId,action:'replace',expectedRevision:p?.revision??0,recipe:{renderVersion:'test'}}); const u=await service.upload(1,'s',operationId,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'test.jpg'});assert.equal(u.state,'uploaded');assert.equal((await service.commit(1,'s',operationId)).state,'committed'); return service.identities.find(f.viewer.serverId,f.asset.id).currentAssetId;}
 const a=await replace(Buffer.from('synthetic-A')),b=await replace(Buffer.from('synthetic-B'));assert.notEqual(a,b);
 const id=randomUUID();await service.open(1,'s',f.asset.id,{operationId:id,action:'revert',expectedRevision:2});assert.equal((await service.commit(1,'s',id)).state,'committed'); const restored=service.identities.find(f.viewer.serverId,f.asset.id).currentAssetId;assert.equal(f.im.state.assets.get(restored).checksum,f.im.state.assets.get(a).checksum);
 assert.equal(restored,a);assert.notEqual(f.im.state.assets.get(b).isDeleted,true);assert.equal(f.im.state.assets.get(b).visibility,'hidden');assert.equal(f.im.state.assets.get(restored).visibility,'timeline');assert.notEqual(f.asset.isDeleted,true);assert.equal(f.asset.visibility,'hidden');
});

test('albums, individual shares, rating, favorite, GPS and RAW stack siblings follow replacement',async t=>{
 const f=await fixture(t);const owner=f.owner;
 const raw=f.im.addAsset(owner,{originalFileName:'image.DNG'}),other=f.im.addAsset(owner);f.asset.isFavorite=true;f.asset.exif.rating=5;f.asset.exif.latitude=35;f.asset.exif.longitude=139;
 const album=f.im.addAlbum(owner,{name:'shared',assets:[f.asset]}),link=f.im.addSharedLink(owner,{assets:[f.asset]});await f.viewer.src.photoEdit.createStack(f.viewer.cred,[f.asset.id,raw.id,other.id]);
 const {createImmichUploader}=await import('../../src/media/immich-upload.mjs');const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:4032,height:3024,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 const id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v1'}});await s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'x.jpg'});assert.equal((await s.commit(1,'s',id)).state,'committed');
 const target=s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId,a=f.im.state.assets.get(target);assert.deepEqual(album.assetIds.sort(),[f.asset.id,target].sort());assert.deepEqual(link.assetIds.sort(),[f.asset.id,target].sort());assert.equal(f.asset.visibility,'hidden');assert.equal(a.exif.rating,5);assert.equal(a.isFavorite,true);assert.equal(a.exif.latitude,35);assert.equal(a.exif.longitude,139);
 const stack=await f.viewer.src.photoEdit.getStack(f.viewer.cred,a.stackId);assert.equal(stack.primaryAssetId,target);assert.deepEqual(stack.assets.map(x=>x.id).sort(),[target,raw.id,other.id].sort());assert.equal(raw.originalFileName,'image.DNG');
});

test('unknown uploads persist intent and never replay across reconstructed services',async t=>{
 const f=await fixture(t);let calls=0;const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:{upload:async()=>{calls++;throw new Error('lost response');}}};const s=f.build(opts),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v1'}});await assert.rejects(s.upload(1,'s',id,{stream:new Blob(['unknown']).stream(),size:7,type:'image/jpeg',filename:'a.jpg'}));
 const again=f.build(opts);assert.equal((await again.status(1,'s',id)).state,'unknown');await assert.rejects(again.upload(1,'s',id,{}),{code:'result_unknown'});await assert.rejects(again.cancel(1,'s',id),{code:'cancel_not_safe'});assert.equal(calls,1);
});
for(const [name,change,code] of [['RAW',a=>a.originalFileName='x.DNG','raw_not_supported'],['Live',a=>a.livePhotoVideoId='paired','paired_media_not_ready']])test(`${name} fails closed without touching the original`,async t=>{const f=await fixture(t);if(name==='people'){const p=f.im.addPerson(f.owner,{assets:[f.asset]});f.im.addFace(f.asset,{personId:p.id});}else change(f.asset);await assert.rejects(f.service.open(1,'s',f.asset.id,{operationId:randomUUID(),expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}}),{code});assert.equal(f.asset.visibility,'timeline');});
test('disabled user and binding/session generation cannot take over existing operations',async t=>{
 const f=await fixture(t),id=randomUUID();await f.service.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});f.store.users.getById=()=>({disabled:true});await assert.rejects(f.service.status(1,'s',id),{code:'edit_account_changed'});f.store.users.getById=()=>({disabled:false});f.media.immich.binding.row=()=>({keyId:'changed',updatedAt:2});await assert.rejects(f.service.status(1,'s',id),{code:'edit_account_changed'});
});
test('two service instances cannot stage or upload the same operation twice',async t=>{
 const f=await fixture(t);let entered,release;const gate=new Promise(r=>release=r),at=new Promise(r=>entered=r);let checks=0;
 const {createImmichUploader}=await import('../../src/media/immich-upload.mjs');const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>{checks++;entered();await gate;return{ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'};},uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})};const a=f.build(opts),b=f.build(opts),id=randomUUID();await a.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});const input=()=>({stream:new Blob(['race']).stream(),size:4,type:'image/jpeg',filename:'a.jpg'});const one=a.upload(1,'s',id,input());await at;try{await assert.rejects(b.upload(1,'s',id,input()),e=>['result_unknown','edit_busy'].includes(e.code));}finally{release();}assert.equal((await one).state,'uploaded');assert.equal(checks,1);assert.equal(f.im.state.requests.filter(r=>r.path==='/assets'&&r.method==='POST').length,1);
});
for(const [caseName,input,expected] of [['oversized',{size:128*1024*1024+1},'edit_limit'],['mismatched-length',{size:99},'invalid_output'],['HDR-loss',{},'invalid_output']])test(`output guard rejects ${caseName} before remote upload`,async t=>{
 const f=await fixture(t),s=f.build({validateSource:async()=>({ok:true,hdr:'hdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'})}),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await assert.rejects(s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg',...input}),{code:expected});assert.equal(f.im.state.requests.filter(r=>r.path==='/assets'&&r.method==='POST').length,0);assert.equal(f.asset.visibility,'timeline');
});
test('association enumeration refuses overflow instead of truncating or publishing',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'});f.viewer.src.photoEdit.albums=async()=>Array.from({length:10001},(_,i)=>({id:String(i)}));await assert.rejects(s.commit(1,'s',id),{code:'edit_limit'});assert.equal(s.identities.find(f.viewer.serverId,f.asset.id).revision,0);assert.equal(f.asset.visibility,'timeline');
});
test('source changes and revision conflicts cannot overwrite an external edit',async t=>{
 const f=await fixture(t),id=randomUUID();await assert.rejects(f.service.open(1,'s',f.asset.id,{operationId:id,expectedRevision:1,action:'replace',recipe:{renderVersion:'v'}}),{code:'edit_conflict'});await f.service.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});f.asset.exif.description='changed elsewhere';const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr'})});await assert.rejects(s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'}),{code:'edit_conflict'});
});
test('cleanup preserves an external association added after the pointer switch',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs'),s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'});const switchCurrent=s.identities.switchCurrent;let external;s.identities.switchCurrent=(...args)=>{const p=switchCurrent(...args);external=f.im.addAlbum(f.owner,{name:'added concurrently',assets:[f.asset]});return p;};const result=await s.commit(1,'s',id);assert.equal(result.state,'cleanup_needed');assert.equal(result.code,'relations_changed');assert.deepEqual(external.assetIds,[f.asset.id]);assert.equal(f.asset.visibility,'timeline');
});
test('account revoked during relation reads causes no subsequent remote mutation',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs'),s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'});const links=f.viewer.src.photoEdit.links;f.viewer.src.photoEdit.links=async(...args)=>{const r=await links(...args);f.store.users.getById=()=>({disabled:true});return r;};f.im.resetRequests();await assert.rejects(s.commit(1,'s',id),{code:'edit_account_changed'});assert.equal(f.im.state.requests.filter(r=>['PUT','DELETE'].includes(r.method)).length,0);assert.equal(f.asset.visibility,'timeline');
});
for(const failure of ['rejected','read-failed'])test(`known commit ${failure} frees photo and quota; owner abandons from a new session`,async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs'),{SourceError}=await import('../../src/media/source.mjs');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['known']).stream(),size:5,type:'image/jpeg',filename:'a.jpg'});
 const originalGet=f.viewer.src.photoEdit.getAsset,originalCopy=f.viewer.src.photoEdit.copy;f.viewer.src.photoEdit.copy=failure==='rejected'?async()=>{throw new SourceError('bad_request',400);}:async(...args)=>{await originalCopy(...args);f.viewer.src.photoEdit.getAsset=async()=>{throw new SourceError('upstream',500);};};await assert.rejects(s.commit(1,'s',id));assert.equal(s.identities.get(id).state,'failed');f.viewer.src.photoEdit.getAsset=originalGet;
 const next=randomUUID();await s.open(1,'new-session',f.asset.id,{operationId:next,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});assert.equal((await s.abandon(1,'newer-session',next)).state,'abandoned');assert.equal(s.identities.active().length,0);assert.equal(f.asset.visibility,'timeline');
});
test('three edits preserve retained original and previous; both revert modes and re-edit keep original',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 async function go(action,bytes){const id=randomUUID(),p=s.identities.find(f.viewer.serverId,f.asset.id);await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:p?.revision??0,action,...(action==='replace'?{recipe:{renderVersion:'v'}}:{})});if(bytes)await s.upload(1,'s',id,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'a.jpg'});const r=await s.commit(1,'s',id);assert.equal(r.state,'committed');return s.identities.find(f.viewer.serverId,f.asset.id);}
 await go('replace','one');await go('replace','two');let p=await go('replace','three');assert.ok(p.original);assert.ok(p.previous);assert.equal(p.original.snapshot.id,f.asset.id);assert.equal(p.original.assetId,f.asset.id);assert.notEqual(p.original.assetId,p.previous.assetId);for(const d of [p.original,p.previous])assert.deepEqual(Object.keys(d).sort(),['assetId','checksum','snapshot']);
 const previous=p.previous;p=await go('revert');assert.equal(p.currentAssetId,previous.assetId);assert.equal(f.im.state.assets.get(p.currentAssetId).checksum,previous.checksum);
 p=await go('revert-original');assert.equal(f.im.state.assets.get(p.currentAssetId).checksum,p.original.checksum);assert.equal(p.currentAssetId,f.asset.id);const original=p.original;p=await go('replace','four');assert.deepEqual(p.original,original);
});
test('abandon and admin pending require a valid session',async t=>{
 const f=await fixture(t),s=f.build({sessionValid:(_u,session)=>session==='valid'}),id=randomUUID();
 f.store.users.getById=()=>({disabled:false,role:'admin'});
 await s.open(1,'valid',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await assert.rejects(s.abandon(1,'revoked',id),{code:'edit_account_changed'});
 await assert.rejects(s.pending(1,'revoked'),{code:'forbidden'});
 assert.equal((await s.pending(1,'valid')).operations.length,1);
});
test('commit does not download the original for an archive',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'});
 let downloads=0;f.viewer.src.photoEdit.original=async()=>{downloads++;throw new Error('unexpected original download');};
 assert.equal((await s.commit(1,'s',id)).state,'committed');assert.equal(downloads,0);assert.equal(f.asset.visibility,'hidden');
});
test('rejects nonnumeric face transform data before persistence',async t=>{
 const f=await fixture(t),id=randomUUID();
 await assert.rejects(f.service.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v',faceTransform:{sourceWidth:'secret',sourceHeight:1,targetWidth:1,targetHeight:1,matrix:[1,0,0,1,0,0]}}}),{code:'bad_request'});
 assert.equal(f.service.identities.get(id),null);
});
test('client transform alone cannot authorize face reassignment during commit',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');let assigns=0;
 const face=(id,person)=>({id,person,imageWidth:100,imageHeight:100,boundingBoxX1:10,boundingBoxY1:10,boundingBoxX2:30,boundingBoxY2:30});
 f.viewer.src.photoEdit.getFaces=async(_cred,id)=>id===f.asset.id?[face('source',{id:'person',name:'Name'})]:[face('target',null)];
 f.viewer.src.photoEdit.reassignFace=async()=>{assigns++;};
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:100,height:100,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v',faceTransform:{sourceWidth:100,sourceHeight:100,targetWidth:100,targetHeight:100,matrix:[1,0,0,1,0,0]}}});
 await s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'});
 const result=await s.commit(1,'s',id);assert.equal(result.state,'committed');const status=await waitPeople(s,id);assert.equal(status.peopleState,'failed');assert.equal(status.unmigratedPeople,1);assert.equal(assigns,0);
});
test('local output validation exception before upload releases quota',async t=>{
 const f=await fixture(t),s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>{throw Error('local validator failed');}}),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await assert.rejects(s.upload(1,'s',id,{stream:new Blob(['new']).stream(),size:3,type:'image/jpeg',filename:'a.jpg'}),/local validator failed/);
 assert.equal(s.identities.get(id).state,'failed');
 await s.open(1,'s',f.asset.id,{operationId:randomUUID(),expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
});
test('native edits remain on the retained original and revert without reupload',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');f.asset.edits=[{action:'rotate',parameters:{angle:90}}];f.asset.editedBytes=Buffer.from('visible-native');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['fresh']).stream(),size:5,type:'image/jpeg',filename:'x.jpg'});assert.equal((await s.commit(1,'s',id)).state,'committed');const p=s.identities.find(f.viewer.serverId,f.asset.id);assert.equal(p.original.checksum,f.asset.checksum);assert.equal(p.previous.assetId,f.asset.id);assert.deepEqual(f.asset.edits,[{action:'rotate',parameters:{angle:90}}]);assert.deepEqual(f.asset.editedBytes,Buffer.from('visible-native'));assert.notEqual(f.asset.isDeleted,true);const revert=randomUUID();await s.open(1,'s',f.asset.id,{operationId:revert,expectedRevision:1,action:'revert-original'});assert.equal((await s.commit(1,'s',revert)).state,'committed');assert.equal(s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId,f.asset.id);assert.deepEqual(f.asset.edits,[{action:'rotate',parameters:{angle:90}}]);assert.equal(f.im.state.requests.filter(r=>r.method==='POST'&&r.path==='/assets').length,1);
});
for(const mode of ['matched','cropped','failed'])test(`named people ${mode}: save succeeds; matched supports three consecutive edits`,async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');f.asset.width=100;f.asset.height=100;const person=f.im.addPerson(f.owner,{name:'Named',assets:[f.asset]});f.im.addFace(f.asset,{person,boundingBoxX1:10,boundingBoxY1:10,boundingBoxX2:30,boundingBoxY2:30});
 const transform={sourceWidth:100,sourceHeight:100,targetWidth:100,targetHeight:100,matrix:[1,0,0,1,mode==='cropped'?-40:0,0]};const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:100,height:100,mime:'image/jpeg',faceTransform:transform}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 if(mode==='failed')f.viewer.src.photoEdit.reassignFace=async()=>{throw Error('synthetic migration failure');};
 for(let i=0;i<(mode==='matched'?3:1);i++){const id=randomUUID(),bytes=`named-${mode}-${i}`;assert.equal((await s.context(1,'s',f.asset.id)).canReplace,true);await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:i,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'x.jpg'});const target=f.im.state.assets.get(s.identities.get(id).payload.targetAssetId);target.width=100;target.height=100;const clustered=f.im.addPerson(f.owner,{name:''});const face=f.im.addFace(target,{person:clustered,boundingBoxX1:10,boundingBoxY1:10,boundingBoxX2:30,boundingBoxY2:30});const result=await s.commit(1,'s',id);assert.equal(result.state,'committed');const status=await waitPeople(s,id);if(mode==='matched'){assert.equal(status.peopleState,'done');assert.equal(status.unmigratedPeople,undefined);assert.equal(face.personId,person.id);}else{assert.equal(status.peopleState,'failed');assert.equal(status.unmigratedPeople,1);assert.equal(status.warning,'有 1 个人物标记没能带过来');}}
});
for(const failure of ['known','leave','restart','disabled','unbound'])test(`M1 ${failure} releases editing while original and previous assets survive`,async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs'),{SourceError}=await import('../../src/media/source.mjs');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 async function stage(bytes){const id=randomUUID(),p=s.identities.find(f.viewer.serverId,f.asset.id);await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:p?.revision??0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'x.jpg'});return id;}
 await s.commit(1,'s',await stage('archive-A'));await s.commit(1,'s',await stage('archive-B'));const before=s.identities.find(f.viewer.serverId,f.asset.id),id=await stage('pending-C'),copy=f.viewer.src.photoEdit.copy;
 if(failure==='leave')assert.equal((await s.abandon(1,'new-session',id)).state,'abandoned');
 else if(failure==='restart'){const op=s.identities.get(id);op.state='preparing';op.payload.bootId='previous-boot';op.payload.processId=process.pid;op.payload.step='metadata_and_relations';s.identities.save(op);const {recoverPhotoEdits}=await import('../../src/photoedit/recovery.mjs');const requests=f.im.state.requests.length;await recoverPhotoEdits({identities:s.identities,dataDir:f.db.dir,bootId:'next-boot'});assert.equal(s.identities.get(id).state,'unknown');assert.equal(f.im.state.requests.length,requests);await s.abandon(1,'new-session',id);}
 else {f.viewer.src.photoEdit.copy=async(...args)=>{if(failure==='known')throw new SourceError('bad_request',400);await copy(...args);if(failure==='disabled')f.store.users.getById=()=>({disabled:true});else f.media.immich.binding.row=()=>({keyId:f.media.immich.binding.keyId??'changed-key',updatedAt:2});};await assert.rejects(s.commit(1,'s',id));assert.equal(s.identities.get(id).state,'failed');f.store.users.getById=()=>({disabled:false});f.viewer.src.photoEdit.copy=copy;}
 const after=s.identities.find(f.viewer.serverId,f.asset.id);assert.equal(after.currentAssetId,before.currentAssetId);assert.deepEqual(after.original,before.original);assert.deepEqual(after.previous,before.previous);for(const descriptor of [after.original,after.previous]){assert.deepEqual(Object.keys(descriptor).sort(),['assetId','checksum','snapshot']);const retained=f.im.state.assets.get(descriptor.assetId);assert.ok(retained);assert.notEqual(retained.isDeleted,true);assert.equal(retained.checksum,descriptor.checksum);assert.equal(retained.visibility,'hidden');}
 const next=randomUUID();await s.open(1,'new-session',f.asset.id,{operationId:next,expectedRevision:2,action:'replace',recipe:{renderVersion:'v'}});await s.cancel(1,'new-session',next);
});
test('client recipe is not persisted as untrusted arbitrary data',async t=>{
 const {asset,service,db}=await fixture(t); const body={operationId:randomUUID(),expectedRevision:0,action:'replace',recipe:{renderVersion:'v1',unsafe:'sensitive-synthetic-value'}};
 await service.open(1,'session-hash',asset.id,body);
 assert.ok(!db.db.prepare('select payload_json from nweb_photo_edit_operation where id=?').get(body.operationId).payload_json.includes('sensitive-synthetic-value'));
});

test('successful replacement never retires its retained source',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');let retireCalls=0;f.viewer.src.photoEdit.retire=async()=>{retireCalls++;throw Error('unexpected retire');};
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',id,{stream:new Blob(['retire']).stream(),size:6,type:'image/jpeg',filename:'a.jpg'});
 assert.equal((await s.commit(1,'s',id)).state,'committed');
 assert.equal(retireCalls,0);assert.equal(f.im.state.requests.filter(r=>r.method==='DELETE'&&r.path==='/assets').length,0);assert.equal(f.asset.visibility,'hidden');assert.notEqual(f.asset.isDeleted,true);
});

test('lost hiding response is read back and cleanup retries safely',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');let calls=0;const update=f.viewer.src.photoEdit.update;
 f.viewer.src.photoEdit.update=async(...args)=>{if(args[1]===f.asset.id&&args[2].visibility==='hidden'){calls++;await update(...args);throw Error('response lost');}return update(...args);};
 const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})},s=f.build(opts),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['lost']).stream(),size:4,type:'image/jpeg',filename:'a.jpg'});
 assert.equal((await s.commit(1,'s',id)).state,'cleanup_needed');assert.equal(f.asset.visibility,'hidden');assert.equal((await f.build(opts).commit(1,'s',id)).state,'committed');assert.equal(calls,1);assert.notEqual(f.asset.isDeleted,true);assert.equal(f.im.state.requests.filter(r=>r.method==='DELETE'&&r.path==='/assets').length,0);
});

// N1 regression: a successful edit must retain its source asset in Immich.
test('N1 replacement preserves original asset and never deletes it',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})}),id=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',id,{stream:new Blob(['n1-regression']).stream(),size:13,type:'image/jpeg',filename:'n1.jpg'});
 assert.equal((await s.commit(1,'s',id)).state,'committed');
 assert.equal(f.im.state.requests.filter(r=>r.method==='DELETE'&&r.path==='/assets').length,0);
 assert.notEqual(f.asset.isDeleted,true);
 assert.equal(f.asset.visibility,'hidden');
});

// N3 regression: revert must expose the same physical asset, not an upload.
test('N3 revert original reuses original id and file metadata',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 f.asset.originalFileName='camera-original.png';
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 const edit=randomUUID();await s.open(1,'s',f.asset.id,{operationId:edit,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',edit,{stream:new Blob(['n3-regression']).stream(),size:13,type:'image/jpeg',filename:'edit.jpg'});
 await s.commit(1,'s',edit);
 const revert=randomUUID();await s.open(1,'s',f.asset.id,{operationId:revert,expectedRevision:1,action:'revert-original'});
 await s.commit(1,'s',revert);
 const current=s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId;
 assert.equal(current,f.asset.id);
 assert.equal(f.im.state.assets.get(current).originalFileName,'camera-original.png');
 assert.equal(f.im.state.requests.filter(r=>r.method==='POST'&&r.path==='/assets').length,1);
});

test('same photo reuses a hidden finished output after revert, while another photo cannot claim it',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})};
 const s=f.build(opts),bytes=Buffer.from('repeatable-edit');
 const edit=randomUUID();await s.open(1,'s',f.asset.id,{operationId:edit,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',edit,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'edit.jpg'});
 assert.equal((await s.commit(1,'s',edit)).state,'committed');
 const firstTarget=s.identities.get(edit).payload.targetAssetId;
 const revert=randomUUID();await s.open(1,'s',f.asset.id,{operationId:revert,expectedRevision:1,action:'revert-original'});
 assert.equal((await s.commit(1,'s',revert)).state,'committed');
 assert.equal(s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId,f.asset.id);
 assert.equal(f.im.state.assets.get(firstTarget).visibility,'hidden');

 const other=f.im.addAsset(f.owner),foreign=randomUUID();
 await s.open(1,'s',other.id,{operationId:foreign,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await assert.rejects(s.upload(1,'s',foreign,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'foreign.jpg'}),{code:'duplicate_output'});
 assert.equal(f.im.state.assets.get(firstTarget).visibility,'hidden');

 const uploadsBefore=f.im.state.requests.filter(r=>r.method==='POST'&&r.path==='/assets').length;
 const repeat=randomUUID();await s.open(1,'s',f.asset.id,{operationId:repeat,expectedRevision:2,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',repeat,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'repeat.jpg'});
 assert.equal(s.identities.get(repeat).payload.targetAssetId,firstTarget);
 assert.equal(f.im.state.requests.filter(r=>r.method==='POST'&&r.path==='/assets').length,uploadsBefore);
 assert.equal((await s.commit(1,'s',repeat)).state,'committed');
 assert.equal(s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId,firstTarget);
 assert.equal(f.im.state.assets.get(firstTarget).visibility,'timeline');
});

test('same-photo reuse excludes the original and current assets',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 const s=f.build({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})});
 const originalBytes=Buffer.from(f.asset.originalBytes),editBytes=Buffer.from('protected-current');
 const edit=randomUUID();await s.open(1,'s',f.asset.id,{operationId:edit,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',edit,{stream:new Blob([editBytes]).stream(),size:editBytes.length,type:'image/jpeg',filename:'edit.jpg'});
 assert.equal((await s.commit(1,'s',edit)).state,'committed');
 assert.equal(f.asset.visibility,'hidden');

 const originalAttempt=randomUUID();await s.open(1,'s',f.asset.id,{operationId:originalAttempt,expectedRevision:1,action:'replace',recipe:{renderVersion:'v'}});
 await assert.rejects(s.upload(1,'s',originalAttempt,{stream:new Blob([originalBytes]).stream(),size:originalBytes.length,type:'image/jpeg',filename:'original.jpg'}),{code:'duplicate_output'});
 assert.equal(f.asset.isTrashed,false);
 assert.equal(f.asset.visibility,'hidden');

 const current=s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId,currentAttempt=randomUUID();
 await s.open(1,'s',f.asset.id,{operationId:currentAttempt,expectedRevision:1,action:'replace',recipe:{renderVersion:'v'}});
 await assert.rejects(s.upload(1,'s',currentAttempt,{stream:new Blob([editBytes]).stream(),size:editBytes.length,type:'image/jpeg',filename:'current.jpg'}),{code:'duplicate_output'});
 assert.equal(f.im.state.assets.get(current).isTrashed,false);
 assert.equal(f.im.state.assets.get(current).visibility,'timeline');
});

test('reused hidden output stays available after commit failure and can be retried',async t=>{
 const f=await fixture(t),{createImmichUploader}=await import('../../src/media/immich-upload.mjs'),{SourceError}=await import('../../src/media/source.mjs');
 const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})};
 const s=f.build(opts),bytes=Buffer.from('reused-failure');
 const edit=randomUUID();await s.open(1,'s',f.asset.id,{operationId:edit,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',edit,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'edit.jpg'});
 assert.equal((await s.commit(1,'s',edit)).state,'committed');
 const prior=s.identities.get(edit).payload.targetAssetId;
 const revert=randomUUID();await s.open(1,'s',f.asset.id,{operationId:revert,expectedRevision:1,action:'revert-original'});
 assert.equal((await s.commit(1,'s',revert)).state,'committed');
 assert.equal(f.im.state.assets.get(prior).visibility,'hidden');

 const repeat=randomUUID();await s.open(1,'s',f.asset.id,{operationId:repeat,expectedRevision:2,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',repeat,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'repeat.jpg'});
 assert.equal(s.identities.get(repeat).payload.targetAssetId,prior);
 assert.equal(s.identities.get(repeat).payload.reusedCandidate,true);
 const copy=f.viewer.src.photoEdit.copy;f.viewer.src.photoEdit.copy=async()=>{throw new SourceError('bad_request',400);};
 try{await assert.rejects(s.commit(1,'s',repeat),{code:'photo_edit_metadata_invalid'});}finally{f.viewer.src.photoEdit.copy=copy;}
 assert.equal(f.im.state.assets.get(prior).visibility,'hidden');
 assert.equal(f.im.state.assets.get(prior).isTrashed,false);
 assert.equal(f.im.state.requests.filter(r=>r.method==='DELETE'&&r.path==='/assets').length,0);
 assert.equal(s.identities.pending().some(op=>op.id===repeat),false);

 const retry=randomUUID();await s.open(1,'s',f.asset.id,{operationId:retry,expectedRevision:2,action:'replace',recipe:{renderVersion:'v'}});
 await s.upload(1,'s',retry,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:'retry.jpg'});
 assert.equal(s.identities.get(retry).payload.targetAssetId,prior);
 assert.equal((await s.commit(1,'s',retry)).state,'committed');
 assert.equal(f.im.state.assets.get(prior).visibility,'timeline');
});
