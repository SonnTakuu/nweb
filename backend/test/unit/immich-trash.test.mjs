import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {setupImmich} from './immich-helpers.mjs';

test('删除默认关闭；开启后混批跳过伙伴/动态引用/不可见，永远只进回收站',async()=>{
 const t=await setupImmich();try{
 const admin=await t.connect();const dad=await t.bound('dad'),F=t.fam;
 let r=await dad.req('DELETE','/api/photos',{json:{ids:[F.dadPlain.id]}});
 assert.equal(r.status,404);assert.equal(r.body.error.code,'feature_unavailable');
 r=await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:true}});
 assert.equal(r.status,200,JSON.stringify(r.body));
 const im=t.nweb.app.media.immich,v=im.viewer(t.users.dad.id);
 t.nweb.store.photoProtect.addRefs('immich',v.serverId,'post-test',[F.dadGps.id]);
 const missing=randomUUID();
 await dad.req('GET',`/api/photos/${F.dadPlain.id}`);
 const mom=await t.bound('mom');await t.grantFamilyLibrary();await mom.req('GET',`/api/photos/${F.dadPlain.id}`);
 r=await dad.req('DELETE','/api/photos',{json:{ids:[F.dadPlain.id,F.momA.id,F.dadGps.id,missing,F.dadPlain.id]}});
 assert.equal(r.status,200,JSON.stringify(r.body));
 assert.deepEqual(r.body,{trashed:[F.dadPlain.id],skipped:[{id:F.momA.id,reason:'not_owner'},{id:F.dadGps.id,reason:'used_in_post'},{id:missing,reason:'not_found'}]});
 assert.equal(F.dadPlain.isTrashed,true);assert.equal(F.dadGps.isTrashed,false);assert.equal(F.momA.isTrashed,false);
 assert.equal((await dad.req('GET',`/api/photos/${F.dadPlain.id}`)).status,404);
 assert.equal((await mom.req('GET',`/api/photos/${F.dadPlain.id}`)).status,404);
 const writes=t.im.state.requests.filter(r=>r.method==='DELETE' && r.path==='/assets');
 assert.equal(writes.length,1);assert.deepEqual(writes[0].body,{ids:[F.dadPlain.id],force:false});
 assert.equal((await dad.req('DELETE','/api/photos',{json:{ids:[F.dadGps.id],force:true}})).status,400);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('详情读取期间新增引用，提交删除前重查整个批次并保持跳过顺序',async()=>{
 const t=await setupImmich();try{
 const admin=await t.connect(),dad=await t.bound('dad'),F=t.fam;
 await t.grantFamilyLibrary();
 await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:true}});
 const im=t.nweb.app.media.immich,v=im.viewer(t.users.dad.id),src=v.src;
 const getItem=src.getItem.bind(src),missing=randomUUID(),deletable=t.im.addAsset(F.dad);
 let interleaved=false;
 src.getItem=async(...args)=>{
   const item=await getItem(...args);
   if(args[1]===F.dadGps.id){
     // 第一张已读完，第二张仍在 await：此时发布引用两张照片。
     t.nweb.store.photoProtect.addRefs('immich',v.serverId,'concurrent-post',[F.dadPlain.id,F.dadGps.id]);
     interleaved=true;
   }
   return item;
 };
 const r=await dad.req('DELETE','/api/photos',{json:{ids:[F.dadPlain.id,F.momA.id,F.dadGps.id,missing,deletable.id]}});
 assert.equal(interleaved,true);assert.equal(r.status,200,JSON.stringify(r.body));
 assert.deepEqual(r.body,{trashed:[deletable.id],skipped:[{id:F.dadPlain.id,reason:'used_in_post'},{id:F.momA.id,reason:'not_owner'},{id:F.dadGps.id,reason:'used_in_post'},{id:missing,reason:'not_found'}]});
 assert.equal(F.dadPlain.isTrashed,false);assert.equal(F.dadGps.isTrashed,false);
 const writes=t.im.state.requests.filter(r=>r.method==='DELETE' && r.path==='/assets');
 assert.deepEqual(writes.map(r=>r.body),[{ids:[deletable.id],force:false}]);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('真实发布已提交、保护钩子暂停时仍拒删引用照片',async()=>{
 const t=await setupImmich();let release,posting;
 try{
 const admin=await t.connect(),dad=await t.bound('dad'),F=t.fam;
 await t.grantFamilyLibrary();
 await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:true}});
 const im=t.nweb.app.media.immich,v=im.viewer(t.users.dad.id),id=F.dadPlain.id;
 const item=im.item.bind(im);let entered,held=false;
 const paused=new Promise(r=>entered=r),gate=new Promise(r=>release=r);
 im.item=async(...args)=>{
   if(args[1]===id && !held && t.nweb.db.prepare('SELECT COUNT(*) AS n FROM nweb_post_media_ref WHERE provider=? AND server_id=? AND item_id=?').get('immich',v.serverId,id).n){
     held=true;entered();await gate;
   }
   return item(...args);
 };
 const form=new FormData();form.append('content','concurrent publication');form.append('visibility','workspace');
 form.append('libraryMedia',JSON.stringify([{source:'library',provider:'immich',id,type:'photo'}]));
 posting=dad.req('POST','/api/posts',{form});
 let timer;try{await Promise.race([paused,new Promise((_,reject)=>timer=setTimeout(()=>reject(new Error('publication hook not reached')),4000))]);}finally{clearTimeout(timer);}
 assert.equal(t.nweb.db.prepare('SELECT COUNT(*) AS n FROM nweb_post_media_ref WHERE provider=? AND server_id=? AND item_id=?').get('immich',v.serverId,id).n,1);
 assert.equal(t.nweb.store.photoProtect.referencedBy('immich',v.serverId,[id]).has(id),false);
 const r=await dad.req('DELETE','/api/photos',{json:{ids:[id,F.dadGps.id,F.momA.id]}});
 release();const published=await posting;
 assert.equal(published.status,201,JSON.stringify(published.body));assert.equal(r.status,200);
 assert.deepEqual(r.body,{trashed:[F.dadGps.id],skipped:[{id,reason:'used_in_post'},{id:F.momA.id,reason:'not_owner'}]});
 assert.equal(F.dadPlain.isTrashed,false);assert.equal(F.dadGps.isTrashed,true);assert.equal(F.momA.isTrashed,false);
 const writes=t.im.state.requests.filter(r=>r.method==='DELETE' && r.path==='/assets');
 assert.deepEqual(writes.map(r=>r.body),[{ids:[F.dadGps.id],force:false}]);
 }finally{release?.();if(posting)await posting;t.assertNoSecrets();await t.teardown();}
});

test('权威引用保护按provider、server_id、item_id隔离',async()=>{
 const t=await setupImmich();try{
 const admin=await t.connect(),dad=await t.bound('dad'),F=t.fam;
 await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:true}});
 const v=t.nweb.app.media.immich.viewer(t.users.dad.id);
 const post=t.nweb.store.memos.create({creatorId:t.users.dad.id,content:'scoped refs',visibility:'workspace',libraryMedia:[
   {provider:'immich',serverId:v.serverId+'-other',id:F.dadPlain.id,type:'photo'},
   {provider:'emby',serverId:v.serverId,id:F.dadGps.id,type:'photo'},
   {provider:'immich',serverId:v.serverId,id:randomUUID(),type:'photo'},
 ]});
 assert.ok(post.id);
 const r=await dad.req('DELETE','/api/photos',{json:{ids:[F.dadPlain.id,F.dadGps.id]}});
 assert.equal(r.status,200);assert.deepEqual(r.body,{trashed:[F.dadPlain.id,F.dadGps.id],skipped:[]});
 assert.deepEqual(t.im.state.requests.filter(r=>r.method==='DELETE' && r.path==='/assets').map(r=>r.body),[{ids:[F.dadPlain.id,F.dadGps.id],force:false}]);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('缺删除权限的粘贴Key不能删，can也不显示删除',async()=>{
 const t=await setupImmich();try{
 const admin=await t.connect();const dad=await t.bound('dad'),F=t.fam;
 const perms=t.nweb.store.immichBindings.get(t.users.dad.id).keyPerms.filter(p=>p !== 'asset.delete');
 const key=t.im.issueKey(F.dad,{permissions:perms});
 assert.equal((await dad.req('PUT','/api/immich/binding',{json:{apiKey:key.secret}})).status,200);
 await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:true}});
 assert.equal((await dad.req('GET',`/api/photos/${F.dadPlain.id}`)).body.can.delete,false);
 const r=await dad.req('DELETE','/api/photos',{json:{ids:[F.dadPlain.id]}});
 assert.equal(r.status,400);assert.equal(r.body.error.code,'immich_key_insufficient');assert.deepEqual(r.body.error.missing,['asset.delete']);
 assert.equal(t.im.count('/assets','DELETE'),0);assert.equal(F.dadPlain.isTrashed,false);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('归档支持混合批次，伙伴不改，未知跳过，详情和时间线及时失效',async()=>{
 const t=await setupImmich();try{
 await t.connect();const dad=await t.bound('dad'), F=t.fam;
 await t.grantFamilyLibrary();
 await dad.req('GET',`/api/photos/${F.dadPlain.id}`);
 const gone=randomUUID();
 const r=await dad.req('PUT','/api/photos/batch',{json:{ids:[F.dadPlain.id,F.momA.id,gone],archived:true,read:true,fav:true}});
 assert.equal(r.status,200,JSON.stringify(r.body));assert.deepEqual(r.body,{updated:[F.dadPlain.id],skipped:[{id:F.momA.id,reason:'not_owner'},{id:gone,reason:'not_found'}]});
 assert.equal(F.dadPlain.visibility,'archive');assert.equal(F.momA.visibility,'timeline');
 assert.equal((await dad.req('GET',`/api/photos/${F.dadPlain.id}`)).body.archived,true);
 assert.equal((await dad.req('GET',`/api/photos/${F.dadPlain.id}`)).body.can.archive,true);
 const back=await dad.req('PUT','/api/photos/batch',{json:{ids:[F.dadPlain.id],archived:false}});assert.equal(back.status,200);assert.equal(F.dadPlain.visibility,'timeline');
 }finally{t.assertNoSecrets();await t.teardown();}
});
