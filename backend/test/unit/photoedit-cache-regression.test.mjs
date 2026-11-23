import test from 'node:test';
import assert from 'node:assert/strict';
import { wrapPhotoIdentitySource } from '../../src/photoedit/identity.mjs';
import { setupImmich } from './immich-helpers.mjs';

test('unedited and edited preview preserve thumbnail requests; only edited full uses original', async () => {
 const calls=[]; const records={zero:{id:'zero',currentAssetId:'zero',revision:0},old:{id:'old',currentAssetId:'new',revision:1}};
 const src={fetchImage:async(...a)=>calls.push(['image',...a]),fetchOriginal:async(...a)=>calls.push(['original',...a])};
 const w=wrapPhotoIdentitySource(src,{find:(_,id)=>records[id]},'s');
 await w.fetchImage('c','zero',{size:'preview'},'req');
 await w.fetchImage('c','old',{size:'preview'},'req');
 await w.fetchImage('c','old',{size:'fullsize'},'req');
 assert.deepEqual(calls,[['image','c','zero',{size:'preview'},'req'],['image','c','new',{size:'preview',edited:true},'req'],['original','c','new','req',{edited:true}]]);
});

test('unedited original retains original upstream call',async()=>{
 const calls=[];const w=wrapPhotoIdentitySource({fetchOriginal:async(...args)=>calls.push(args)},{find:()=>({id:'x',currentAssetId:'x',revision:0})},'s');
 await w.fetchOriginal('c','x','req');assert.deepEqual(calls,[['c','x','req']]);
});

test('memories resolve old assets to current identity without duplicates',async()=>{
 const p={id:'old',currentAssetId:'new',revision:1,ownerId:'dad'};
 const src={searchMemories:async()=>[{id:'memory',ownerId:'dad',assets:[{id:'old',ownerId:'dad'},{id:'new',ownerId:'dad'},{id:'other',ownerId:'dad'}]}],getItem:async(_c,id)=>({id,ownerId:'dad',images:{primary:'tag'}})};
 const w=wrapPhotoIdentitySource(src,{find:(_s,id)=>['old','new'].includes(id)?p:null},'s');
 const [m]=await w.searchMemories('c',{});
 assert.deepEqual(m.assets.map(x=>x.id),['old','other']);assert.equal(m.assets[0].images.primary,'edit-r1');
});

test('editing API keys include people migration permissions without losing existing permissions',async()=>{
 let options;const w=wrapPhotoIdentitySource({createApiKey:async(_auth,opts)=>{options=opts;}},{find:()=>null},'s');
 await w.createApiKey('auth',{permissions:['asset.read'],name:'n'});
 for(const permission of ['asset.read','face.read','face.update','person.update','person.create'])assert.ok(options.permissions.includes(permission),permission);
 assert.equal(options.name,'n');
});

test('revision zero image route retains original complete response and cache headers',async t=>{
 const f=await setupImmich({nwebOpts:{photoEdit:true}});t.after(()=>f.teardown());await f.connect();const b=await f.bound('dad');
 const a=[...f.im.state.assets.values()].find(x=>x.ownerId===f.fam.dad.id&&x.visibility==='timeline'&&x.type==='IMAGE'&&!x.livePhotoVideoId);
 const path=`/api/photos/${a.id}/image?size=preview&v=tag`;
 const detailBefore=await b.req('GET',`/api/photos/${a.id}`);
 const before=await f.raw(b,path);assert.equal(before.res.status,200);
 f.nweb.app.media.photoEdit.identities.ensure(f.im.url,f.fam.dad.id,a.id);
 const detailAfter=await b.req('GET',`/api/photos/${a.id}`);assert.deepEqual(detailAfter.body,detailBefore.body);
 const after=await f.raw(b,path);
 assert.equal(after.res.status,before.res.status);assert.deepEqual([...after.res.headers],[...before.res.headers]);assert.deepEqual(after.buf,before.buf);
});
