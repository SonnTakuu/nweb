import test from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { parsePhotoEdit } from '../../src/photoedit/config.mjs';
test('photo editing defaults off, only explicit on enables it',()=>{assert.equal(parsePhotoEdit({}),false);assert.equal(parsePhotoEdit({NWEB_PHOTO_EDIT:'off'}),false);assert.equal(parsePhotoEdit({NWEB_PHOTO_EDIT:'on'}),true);assert.throws(()=>parsePhotoEdit({NWEB_PHOTO_EDIT:'true'}));});
test('off mounts no edit service, every edit method 404 and old detail has no extra fields',async t=>{
 const f=await setupImmich();t.after(()=>f.teardown());await f.connect();const b=await f.bound('dad');
 assert.equal(f.nweb.app.media.photoEdit,undefined);
 for(const method of ['GET','POST','PUT','DELETE']){const r=await b.req(method,'/api/photo-edit/photos/any');assert.equal(r.status,404);}
 const asset=[...f.im.state.assets.values()].find(a=>a.ownerId===f.fam.dad.id&&a.visibility==='timeline'&&a.type==='IMAGE'&&!a.livePhotoVideoId);
 const before=await b.req('GET',`/api/photos/${asset.id}`);assert.equal(before.status,200);assert.equal('revision' in before.body,false);assert.equal('logicalPhotoId' in before.body,false);
 assert.equal(f.nweb.db.prepare('SELECT count(*) n FROM nweb_photo_edit_operation').get().n,0);
});
