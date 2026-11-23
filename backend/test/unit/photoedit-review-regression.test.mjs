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
 t.after(async () => { await im.close(); db.cleanup(); });
 const owner = im.addUser({email:'a@example.test',password:'synthetic'}), asset=im.addAsset(owner), key=im.issueKey(owner);
 const adapter=createImmichPhotoEditAdapter({baseUrl:im.url,guard:testGuard()});
 const viewer={userId:1,serverId:'synthetic-server',me:owner.id,cred:{apiKey:key.secret},src:{photoEdit:adapter}};
 const store={users:{getById:()=>({disabled:false})}};
 const media={photosSource:()=> 'immich',immich:{viewer:()=>viewer,binding:{row:()=>({keyId:key.id,updatedAt:1})}}};
 return {im,owner,asset,viewer,store,media,db,build:opts=>createPhotoEditService({db:db.db,store,media,config:{photoEdit:true,dataDir:db.dir},sessionValid:()=>true,...opts}),service:createPhotoEditService({db:db.db,store,media,config:{photoEdit:true,dataDir:db.dir},sessionValid:()=>true})};
}

test('stale cleanup cannot resurrect abandonment',async t=>{
 const f=await fixture(t),s=f.service,id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});
 const stale=s.identities.get(id);stale.state='cleanup_needed';s.identities.save(stale);const delayed=s.identities.get(id);await s.abandon(1,'new-session',id);assert.equal(s.identities.get(id).state,'abandoned');delayed.payload.code='cleanup_failed';assert.throws(()=>s.identities.save(delayed));assert.equal(s.identities.get(id).state,'abandoned');
});
test('rating targets current asset only',async t=>{
 const f=await fixture(t), ids=f.service.identities;ids.ensure(f.viewer.serverId,f.owner.id,f.asset.id);ids.reserve({id:randomUUID(),userId:1,serverId:f.viewer.serverId,ownerId:f.owner.id,photoId:f.asset.id,state:'draft',payload:{}});const op=ids.active()[0];ids.switchCurrent(op.id,0,'new-id');
 const {wrapPhotoIdentitySource}=await import('../../src/photoedit/identity.mjs');let seen;const w=wrapPhotoIdentitySource({updateAssets:async(_c,targets)=>{seen=targets;return targets.map(id=>({id,success:true}));},getItem:async(_c,id)=>({id,ownerId:f.owner.id})},ids,f.viewer.serverId);await w.updateAsset({},f.asset.id,{rating:5});assert.deepEqual(seen,['new-id']);
});

test('abandon rejected while another service is retiring',async t=>{
 const f=await fixture(t);const {createImmichUploader}=await import('../../src/media/immich-upload.mjs');
 let entered,release;const reached=new Promise(r=>entered=r),gate=new Promise(r=>release=r),update=f.viewer.src.photoEdit.update;f.viewer.src.photoEdit.update=async(...args)=>{if(args[1]===f.asset.id&&args[2].visibility==='hidden'){entered();await gate;}return update(...args);};
 const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})};const a=f.build(opts),b=f.build(opts),id=randomUUID();await a.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await a.upload(1,'s',id,{stream:new Blob(['race-real']).stream(),size:9,type:'image/jpeg',filename:'x.jpg'});const work=a.commit(1,'s',id);await reached;try{await assert.rejects(b.abandon(1,'new-session',id));}finally{release();}const result=await work;assert.equal(result.state,'committed');assert.equal(a.identities.get(id).state,'committed');
});

test('trash rejected while retirement is in progress',async t=>{
 const f=await fixture(t);const {createImmichUploader}=await import('../../src/media/immich-upload.mjs');const {wrapPhotoIdentitySource}=await import('../../src/photoedit/identity.mjs');const {createPhotoVersionVault}=await import('../../src/photoedit/vault.mjs');
 let entered,release;const reached=new Promise(r=>entered=r),gate=new Promise(r=>release=r),update=f.viewer.src.photoEdit.update;f.viewer.src.photoEdit.update=async(...args)=>{if(args[1]===f.asset.id&&args[2].visibility==='hidden'){entered();await gate;}return update(...args);};const opts={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:1,height:1,mime:'image/jpeg'}),uploader:createImmichUploader({baseUrl:f.im.url,guard:testGuard()})};const s=f.build(opts),id=randomUUID();await s.open(1,'s',f.asset.id,{operationId:id,expectedRevision:0,action:'replace',recipe:{renderVersion:'v'}});await s.upload(1,'s',id,{stream:new Blob(['trash-race']).stream(),size:10,type:'image/jpeg',filename:'x.jpg'});const work=s.commit(1,'s',id);await reached;const vault=createPhotoVersionVault({dataDir:f.db.dir});const w=wrapPhotoIdentitySource({trashAssets:async(_cred,ids)=>{for(const assetId of ids)f.im.state.assets.get(assetId).isTrashed=true;}},s.identities,f.viewer.serverId,(server,photo)=>vault.removePhoto(server,photo));try{await assert.rejects(w.trashAssets(f.viewer.cred,[f.asset.id]));}finally{release();}const result=await work;const photo=s.identities.find(f.viewer.serverId,f.asset.id);assert.equal(result.state,'committed');assert.ok(photo.original);assert.notEqual(f.asset.isDeleted,true);assert.equal(f.asset.visibility,'hidden');
});


test('a claimed deletion blocks a new edit until released',async t=>{
 const f=await fixture(t), ids=f.service.identities, photo=ids.ensure(f.viewer.serverId,f.owner.id,f.asset.id);ids.claimDeletion(f.viewer.serverId,photo.id,'delete-token');
 const make=()=>ids.reserve({id:randomUUID(),userId:1,serverId:f.viewer.serverId,ownerId:f.owner.id,photoId:photo.id,state:'draft',payload:{}});
 assert.throws(make,{code:'edit_busy'});ids.releaseDeletion(f.viewer.serverId,photo.id,'delete-token');assert.equal(make().state,'draft');
});
