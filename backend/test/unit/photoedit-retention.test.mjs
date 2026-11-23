import test from 'node:test';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { startImmichDouble } from './immich-double.mjs';
import { testGuard, setupImmich } from './immich-helpers.mjs';
import { createImmichPhotoEditAdapter } from '../../src/media/immich-photoedit.mjs';
import { createPhotoEditService } from '../../src/photoedit/service.mjs';

async function fixture(t) {
 const db = tempDb(); migrate(db.db); const im = await startImmichDouble();
 const jobs=[]; t.after(async () => { for(const [service,id] of jobs) { const deadline=Date.now()+1000; while(service.identities.get(id)?.payload.peopleState==='waiting' && Date.now()<deadline) await new Promise(r=>setTimeout(r,5)); assert.notEqual(service.identities.get(id)?.payload.peopleState,'waiting'); } await im.close(); db.cleanup(); });
 const owner = im.addUser({email:'a@example.test',password:'synthetic'}), asset=im.addAsset(owner), key=im.issueKey(owner);
 const adapter=createImmichPhotoEditAdapter({baseUrl:im.url,guard:testGuard()});
 const viewer={userId:1,serverId:'synthetic-server',me:owner.id,cred:{apiKey:key.secret},src:{photoEdit:adapter}};
 const store={users:{getById:()=>({disabled:false})}};
 const media={photosSource:()=> 'immich',immich:{viewer:()=>viewer,binding:{row:()=>({keyId:key.id,updatedAt:1})}}};
 const build=opts=>{const s=createPhotoEditService({db:db.db,store,media,config:{photoEdit:true,dataDir:db.dir},sessionValid:()=>true,peopleWait:async()=>{},peopleAttempts:3,...opts}); const commit=s.commit; s.commit=async(...args)=>{const result=await commit(...args); if(result.peopleState==='waiting')jobs.push([s,args[2]]); return result;}; return s;};
 return {im,owner,asset,viewer,store,media,db,build,service:build()};
}
async function waitPeople(s,id){const deadline=Date.now()+1000; do{const status=await s.status(1,'s',id);if(['done','failed'].includes(status.peopleState))return status;await new Promise(r=>setTimeout(r,5));}while(Date.now()<deadline);assert.fail('people migration did not finish within 1s');}

import { createImmichUploader } from '../../src/media/immich-upload.mjs';
import { createImmichSource } from '../../src/media/immich.mjs';
import { wrapPhotoIdentitySource } from '../../src/photoedit/identity.mjs';
const transform={sourceWidth:100,sourceHeight:100,targetWidth:100,targetHeight:100,matrix:[1,0,0,1,0,0]};
const options=f=>({validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:100,height:100,mime:'image/jpeg',faceTransform:transform}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()}),peopleAttempts:3,peopleWait:async()=>{}});
async function stage(f,s,bytes='new'){const operationId=randomUUID(),p=s.identities.find(f.viewer.serverId,f.asset.id);await s.open(1,'s',f.asset.id,{operationId,expectedRevision:p?.revision??0,action:'replace',recipe:{renderVersion:'test'}});await s.upload(1,'s',operationId,{stream:new Blob([bytes]).stream(),size:bytes.length,type:'image/jpeg',filename:bytes+'.jpg'});return operationId;}
async function settled(s,id){for(let n=0;n<100;n++){const r=await s.status(1,'s',id);if(r.peopleState!=='waiting')return r;await new Promise(r=>setTimeout(r,5));}throw Error('people did not settle');}
async function edit(f,s,bytes){const id=await stage(f,s,bytes),r=await s.commit(1,'s',id);await settled(s,id);return r;}
async function revert(f,s,action){const operationId=randomUUID();await s.open(1,'s',f.asset.id,{operationId,expectedRevision:s.identities.find(f.viewer.serverId,f.asset.id).revision,action});return s.commit(1,'s',operationId);}
const current=(f,s)=>s.identities.find(f.viewer.serverId,f.asset.id).currentAssetId;
const noDelete=f=>assert.equal(f.im.state.requests.filter(r=>r.method==='DELETE').length,0);

test('known memories survive three edits and both original-ID reverts despite upstream cleanup',async t=>{
 const f=await fixture(t),s=f.build(options(f));f.im.state.simulateMemoryCleanup=true;
 const memories=[f.im.addMemory(f.owner,{assets:[f.asset]}),f.im.addMemory(f.owner,{assets:[f.asset]})];
 for(const action of ['one','two','three','revert','revert-original']){
  const r=action.startsWith('revert')?await revert(f,s,action):await edit(f,s,action);
  assert.equal(r.state,'committed');assert.equal(r.unmigratedMemories,0);assert.equal(r.memoryCheckIncomplete,true);
  for(const m of memories)assert.deepEqual(m.assetIds,[current(f,s)]);
 }
 assert.equal(current(f,s),f.asset.id);assert.equal(s.identities.aliases(f.viewer.serverId,f.asset.id).length,4);
 for(const a of f.im.state.assets.values()){assert.notEqual(a.isDeleted,true);assert.notEqual(a.isTrashed,true);}
 noDelete(f);
});
for(const mode of ['known-failure','search-omission','known-success-unknown'])test('memory warning separates '+mode,async t=>{
 const f=await fixture(t),s=f.build(options(f));f.im.state.simulateMemoryCleanup=true;const m=f.im.addMemory(f.owner,{assets:[f.asset]});
 if(mode==='known-failure')f.im.state.memoryResponses.add={status:403,body:{}};
 if(mode==='search-omission')f.asset.hiddenPerson=true;
 const r=await edit(f,s,'warning');assert.equal(r.state,'committed');assert.equal(r.memoryCheckIncomplete,true);assert.ok(r.memoryWarnings.includes('部分回忆无法完整检查，可能未带过来'));
 assert.equal(r.unmigratedMemories,mode==='known-failure'?1:0);
 if(mode==='known-failure')assert.ok(r.memoryWarnings.includes('有 1 个已发现的回忆没能带过来'));
 assert.deepEqual(m.assetIds,mode==='known-success-unknown'?[current(f,s)]:[]);noDelete(f);
});
test('memory list survives known failure and service reconstruction',async t=>{
 const f=await fixture(t),opts=options(f),s=f.build(opts);f.im.state.simulateMemoryCleanup=true;const m=f.im.addMemory(f.owner,{assets:[f.asset]});const id=await stage(f,s),candidateId=s.identities.get(id).payload.targetAssetId,copy=f.viewer.src.photoEdit.copy;
 f.viewer.src.photoEdit.copy=async()=>{throw Error('failure before publish');};await assert.rejects(s.commit(1,'s',id));
 assert.deepEqual(s.identities.memoryIds(f.viewer.serverId,f.asset.id),[m.id]);
 f.viewer.src.photoEdit.copy=copy;f.im.state.memoryResponses.list={body:[]};const next=f.build(opts);await edit(f,next,'next');assert.deepEqual(m.assetIds,[current(f,next)]);
 const deletes=f.im.state.requests.filter(r=>r.method==='DELETE'&&r.path==='/assets');assert.equal(deletes.length,1);assert.deepEqual(deletes[0].body,{ids:[candidateId],force:false});assert.equal(f.im.state.assets.get(candidateId).isTrashed,true);assert.notEqual(f.asset.isTrashed,true);assert.notEqual(f.asset.isDeleted,true);
});
test('ordinary deletion expands all retained versions and sends force false only',async t=>{
 const f=await fixture(t),s=f.build(options(f));await edit(f,s,'first');await edit(f,s,'second');
 const source=createImmichSource({baseUrl:f.im.url,guard:testGuard()});const wrapped=wrapPhotoIdentitySource(source,s.identities,f.viewer.serverId);noDelete(f);await wrapped.trashAssets(f.viewer.cred,[f.asset.id]);
 const req=f.im.state.requests.find(r=>r.method==='DELETE'&&r.path==='/assets');assert.equal(req.body.force,false);assert.deepEqual([...req.body.ids].sort(),s.identities.aliases(f.viewer.serverId,f.asset.id).sort());for(const a of f.im.state.assets.values())assert.equal(a.isTrashed,true);
});
for(const timing of ['immediate','delayed','never'])test('post-publish people '+timing,async t=>{
 const f=await fixture(t);f.asset.width=100;f.asset.height=100;const person=f.im.addPerson(f.owner,{name:'Named',assets:[f.asset]});f.im.addFace(f.asset,{person,boundingBoxX1:10,boundingBoxY1:10,boundingBoxX2:30,boundingBoxY2:30});
 let waits=0,face;const unnamed=f.im.addPerson(f.owner,{name:''});let target;
 const add=()=>{face=f.im.addFace(target,{person:unnamed,boundingBoxX1:10,boundingBoxY1:10,boundingBoxX2:30,boundingBoxY2:30});};
 const s=f.build({...options(f),peopleWait:async()=>{waits++;if(timing==='delayed'&&waits===1)add();}}),id=await stage(f,s,timing);
 target=f.im.state.assets.get(s.identities.get(id).payload.targetAssetId);target.width=100;target.height=100;if(timing==='immediate')add();
 const result=await s.commit(1,'s',id);assert.equal(result.state,'committed');assert.equal(result.peopleState,'waiting');assert.equal(waits,0);assert.equal(f.asset.visibility,'hidden');
 const end=await settled(s,id);assert.equal(end.peopleState,timing==='never'?'failed':'done');assert.equal(end.unmigratedPeople,timing==='never'?1:undefined);
 if(timing!=='never')assert.equal(face.personId,person.id);else{assert.equal(end.warning,'有 1 个人物标记没能带过来');add();await s.retryPeople(1,'s',id);assert.equal((await settled(s,id)).peopleState,'done');}
 assert.equal(f.im.state.requests.filter(r=>r.path==='/assets/jobs'&&r.body?.name==='refresh-faces').length,timing==='immediate'?0:1);noDelete(f);
});

test('NWEB filename and smart searches explicitly request timeline, not upstream not-locked default',async t=>{
 const f=await setupImmich();t.after(()=>f.teardown());await f.connect();const dad=await f.bound('dad');
 const visible=f.im.addAsset(f.fam.dad,{originalFileName:'unique-search.jpg'}),hidden=f.im.addAsset(f.fam.dad,{originalFileName:'unique-search.jpg',visibility:'hidden'});
 for(const mode of ['filename','smart']){f.im.resetRequests();const r=await dad.req('POST','/api/photos/search',{json:{q:'unique-search',mode,limit:100}});assert.equal(r.status,200);assert.ok(r.body.items.some(x=>x.id===visible.id));assert.ok(!r.body.items.some(x=>x.id===hidden.id));const req=f.im.state.requests.findLast(x=>x.path===(mode==='smart'?'/search/smart':'/search/metadata'));const visibility=req.body.filter?.visibility??req.body.visibility;assert.ok(visibility?.eq==='timeline'||visibility?.in?.includes('timeline'));assert.ok(!visibility?.in?.includes('hidden'));}
});
test('committed people status and explicit retry allow same-owner new session but not a changed binding',async t=>{
 const f=await fixture(t),s=f.build(options(f)),id=await stage(f,s,'session');await s.commit(1,'s',id);await settled(s,id);
 let op=s.identities.get(id);op.payload.peopleState='failed';s.identities.save(op);
 assert.equal((await s.status(1,'new-session',id)).state,'committed');assert.equal((await s.retryPeople(1,'new-session',id)).peopleState,'waiting');
 for(let n=0;n<100;n++){if((await s.status(1,'new-session',id)).peopleState!=='waiting')break;await new Promise(r=>setTimeout(r,5));}
 f.media.immich.binding.row=()=>({keyId:'other',updatedAt:2});await assert.rejects(s.retryPeople(1,'new-session',id),{code:'edit_account_changed'});noDelete(f);
});
test('missing source faces cannot erase known named-person failure count or claim done',async t=>{
 const f=await fixture(t),s=f.build(options(f));const person=f.im.addPerson(f.owner,{name:'Named',assets:[f.asset]});f.im.addFace(f.asset,{person});const id=await stage(f,s,'missing-faces'),get=f.viewer.src.photoEdit.getFaces;
 f.viewer.src.photoEdit.getFaces=async(c,asset)=>asset===f.asset.id?[]:get(c,asset);await s.commit(1,'s',id);const r=await settled(s,id);assert.equal(r.peopleState,'failed');assert.equal(r.unmigratedPeople,1);assert.ok(r.peopleWarning);noDelete(f);
});

test('people restart marks interrupted work for manual retry without any remote writes',async t=>{
 const f=await fixture(t),s=f.build(options(f));const id=await stage(f,s,'restart');await s.commit(1,'s',id);await settled(s,id);
 const op=s.identities.get(id);op.payload.peopleState='waiting';op.payload.peopleBootId='dead-boot';op.payload.sourceSnapshot.namedPeople=1;s.identities.save(op);
 const requests=f.im.state.requests.length;const next=f.build(options(f)),result=await next.status(1,'s',id);assert.equal(result.peopleState,'failed');assert.equal(result.unmigratedPeople,1);assert.equal(f.im.state.requests.length,requests);assert.equal(result.state,'committed');noDelete(f);
});
test('restoring both versions preserves their names, extensions, capture dates and native metadata',async t=>{
 const f=await fixture(t),s=f.build(options(f));f.asset.originalFileName='camera.png';const capture=f.asset.fileCreatedAt;f.asset.exif.description='original description';await edit(f,s,'version-A');const a=current(f,s);await edit(f,s,'version-B');await revert(f,s,'revert');assert.equal(current(f,s),a);assert.equal(f.im.state.assets.get(a).originalFileName,'version-A.jpg');f.im.state.assets.get(a).exif.description='changed current description';await revert(f,s,'revert-original');assert.equal(current(f,s),f.asset.id);assert.equal(f.asset.originalFileName,'camera.png');assert.equal(f.asset.fileCreatedAt,capture);assert.equal(f.asset.exif.description,'original description');assert.equal(f.im.state.requests.filter(r=>r.path==='/assets'&&r.method==='POST').length,2);noDelete(f);
});

test('abandoned unpublished output is retained hidden in admin list without deletion even when trash disabled',async t=>{
 const f=await fixture(t),s=f.build(options(f));f.im.state.features.trash=false;const id=await stage(f,s);await s.abandon(1,'s',id);f.store.users.getById=()=>({disabled:false,role:'admin'});const row=(await s.pending(1,'s')).operations.find(o=>o.operationId===id);assert.ok(row);assert.equal(f.im.state.assets.get(row.targetAssetId).visibility,'hidden');noDelete(f);
});
