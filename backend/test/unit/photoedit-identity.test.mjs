import test from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { createStore } from '../../src/store/index.mjs';
import { createPhotoEditStore } from '../../src/photoedit/store.mjs';
import { installPhotoIdentityState, wrapPhotoIdentitySource } from '../../src/photoedit/identity.mjs';
test('normal reads resolve any direct alias, dedupe hidden baselines, carry revision and recheck owner',async()=>{
 const records=new Map(['O','A','B'].map(x=>[x,{id:'O',ownerId:'dad',currentAssetId:'B',revision:2}]));
 const identities={find:(_,id)=>records.get(id)??null};const calls=[];
 const src={getItem:async(c,id)=>{calls.push(id);return{id,ownerId:'dad',images:{primary:'tag'},visibility:'timeline'};},timelineBucket:async()=>[{id:'A'},{id:'B'},{id:'other'}],fetchOriginal:async(...args)=>{calls.push(args);return 'bytes';}};
 const w=wrapPhotoIdentitySource(src,identities,'s');const it=await w.getItem({},'A');assert.equal(it.id,'O');assert.equal(it.images.primary,'edit-r2');assert.deepEqual(calls,['B']);
 assert.deepEqual((await w.timelineBucket()).map(x=>x.id),['O','other']);await w.fetchOriginal({},'O',{});assert.equal(calls[1][1],'B');assert.equal(calls[1][3].edited,true);
});
test('published references protect aliases while rating targets only current version',async()=>{
 const t=tempDb();try{migrate(t.db);const ids=createPhotoEditStore(t.db),store=createStore({db:t.db,dataDir:t.dir});ids.ensure('s','owner','O');ids.reserve({id:'op',userId:1,serverId:'s',ownerId:'owner',photoId:'O',state:'draft',payload:{}});ids.switchCurrent('op',0,'A');installPhotoIdentityState(store,ids);
 store.photoProtect.add('immich','s',[{assetId:'A',ratingUserId:1}],{postId:'post',byUserId:1});store.photoProtect.addRefs('immich','s','post',['O']);assert.deepEqual([...store.photoProtect.among('immich','s',['O','A'])],['O','A']);assert.deepEqual(store.photoProtect.referencedBy('immich','s',['A']).get('A'),['post']);
 const calls=[];const src=wrapPhotoIdentitySource({updateAssets:async(c,targets,patch)=>calls.push({targets,patch})},ids,'s');await src.updateAssets({},['O'],{rating:5});assert.deepEqual(calls[0].targets,['A']);
 }finally{t.cleanup();}
});

test('successful trash clears archived versions but keeps identity for restore',async()=>{
 const t=tempDb();try{migrate(t.db);const ids=createPhotoEditStore(t.db);ids.ensure('s','owner','O');ids.reserve({id:'op',userId:1,serverId:'s',ownerId:'owner',photoId:'O',state:'draft',payload:{sourceArchive:{file:'archive'}}});ids.switchCurrent('op',0,'A');
 const op=ids.get('op');op.state='committed';ids.save(op);const removed=[];const w=wrapPhotoIdentitySource({trashAssets:async()=>{}},ids,'s',async(server,photo)=>removed.push([server,photo]));await w.trashAssets({},['O']);assert.deepEqual(removed,[['s','O']]);assert.equal(ids.find('s','O').original,undefined);assert.equal(ids.find('s','O').previous,undefined);assert.equal(ids.find('s','O').currentAssetId,'A');
 }finally{t.cleanup();}
});

test('failed upstream trash preserves archives',async()=>{
 const t=tempDb();try{migrate(t.db);const ids=createPhotoEditStore(t.db);ids.ensure('s','owner','O');ids.reserve({id:'op',userId:1,serverId:'s',ownerId:'owner',photoId:'O',state:'draft',payload:{sourceArchive:{file:'archive'}}});ids.switchCurrent('op',0,'A');let removed=false;const w=wrapPhotoIdentitySource({trashAssets:async()=>{throw Error('failed');}},ids,'s',async()=>{removed=true;});await assert.rejects(w.trashAssets({},['O']));assert.equal(removed,false);assert.ok(ids.find('s','O').original);}finally{t.cleanup();}
});
