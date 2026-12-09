import {test} from 'node:test';
import assert from 'node:assert/strict';
import {fixture} from './phone-sync-fixture.mjs';

// docs/34 §211: trash / cull of a group the editor manages is skipped per item, never a whole-request 409.
for(const mode of ['delete','cull'])test(`${mode}: an editor-managed photo is skipped per item and the rest still goes to trash`,async()=>{
 const f=await fixture();try{
  const a=await f.bind(),b=await f.bind();
  f.t.nweb.app.media.photoEdit={identities:{find:(_server,id)=>id===a.asset.id?{logicalPhotoId:'synthetic-edit'}:null}};
  const v=f.t.nweb.app.media.immich.viewer(f.t.users.dad.id);
  const r=mode==='delete'
   ?await f.b.req('DELETE','/api/photos',{json:{ids:[a.asset.id,b.asset.id]}})
   :{status:200,body:await f.t.nweb.app.media.immich.trash(v,[a.asset.id,b.asset.id],{cull:true})};
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.deepEqual(r.body.trashed,[b.asset.id]);
  assert.deepEqual(r.body.skipped,[{id:a.asset.id,reason:'version_group_not_ready'}]);
  assert.equal(a.asset.isTrashed,false);assert.equal(b.asset.isTrashed,true);
 }finally{await f.t.teardown();}
});
