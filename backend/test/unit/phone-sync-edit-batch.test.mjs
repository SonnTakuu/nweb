import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

// One editor-managed photo in a batch must only hold back that photo (docs/34 §3.1 per-item results).
test('an editor-managed photo in a backup batch is reported per item and does not fail the rest',async()=>{
 const f=await fixture();try{
  const a=await f.bind();assert.equal(a.complete.body.results[0].state,'complete');
  f.t.nweb.app.media.photoEdit={identities:{find:(_server,id)=>id===a.asset.id?{logicalPhotoId:'synthetic-edit'}:null}};
  const bLocal=randomUUID(),b=await f.upload(bLocal);
  const bManifest={kind:'photo',hasAdjustments:false,resources:[b.resource],currentUsesOriginalRoles:['photo']};
  const r=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest},{localId:bLocal,manifestRevision:1,manifest:bManifest}]});
  assert.equal(r.status,200,JSON.stringify(r.body));
  const [ra,rb]=r.body.results;
  assert.equal(ra.state,'incomplete');assert.deepEqual(ra.reasons,['version_group_not_ready']);
  assert.equal(rb.state,'complete',JSON.stringify(rb));
  // The other photo is bound, so a phone deletion now reaches the pending list.
  const applied=(await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:bLocal}]))).body;
  assert.equal(applied.created,1,JSON.stringify(applied));
  // Release check is per item too: the managed photo is not safe, the batch is not rejected.
  const safe=await f.call('POST','/safe-backup/check',{deviceId:f.deviceId,epoch:1,items:[{localId:a.localId,manifestRevision:1,manifest:a.manifest},{localId:bLocal,manifestRevision:1,manifest:bManifest}]});
  assert.equal(safe.status,200,JSON.stringify(safe.body));
  assert.equal(safe.body.results[0].safe,false);assert.deepEqual(safe.body.results[0].reasons,['version_group_not_ready']);
  assert.equal(safe.body.results[1].safe,true,JSON.stringify(safe.body.results[1]));
 }finally{await f.t.teardown();}
});

// Same batch with the server assembled as TYDD runs it: NWEB_PHOTO_EDIT and NWEB_PHONE_SYNC both on,
// and the photo taken over by the real editor identity store (what opening it in the editor does).
test('with photo edit really on, one editor-managed photo does not block the rest of complete',async()=>{
 const f=await fixture();try{
  f.t.nweb.config.photoEdit=true;f.t.nweb.reopen();
  const edit=f.t.nweb.app.media.photoEdit;assert.equal(typeof edit?.identities?.find,'function');
  const la=randomUUID(),lb=randomUUID(),a={localId:la,...await f.upload(la)},b={localId:lb,...await f.upload(lb)};
  const v=f.t.nweb.app.media.immich.viewer(f.t.users.dad.id);
  edit.identities.ensure(v.serverId,a.asset.ownerId,a.asset.id);
  const items=[a,b].map(x=>({localId:x.localId,manifestRevision:1,manifest:{kind:'photo',hasAdjustments:false,resources:[x.resource],currentUsesOriginalRoles:['photo']}}));
  const r=await f.call('POST','/backups/complete',{deviceId:f.deviceId,epoch:1,items});
  assert.equal(r.status,200,JSON.stringify(r.body));
  assert.deepEqual(r.body.results.map(x=>[x.state,x.reasons??[]]),[['incomplete',['version_group_not_ready']],['complete',[]]]);
 }finally{await f.t.teardown();}
});
