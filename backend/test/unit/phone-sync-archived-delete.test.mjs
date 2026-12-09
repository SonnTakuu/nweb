import {test} from 'node:test';import assert from 'node:assert/strict';import {randomUUID} from 'node:crypto';import {fixture} from './phone-sync-fixture.mjs';
// T-386: server-archived photo, later deleted on the phone; the instance has the old allowTrash=false setting
// (the real cause of the "相册同步请求未完成" error was 403 trash_disabled). Delete must move it to the server trash.
async function pending(f,a){await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId:a.localId}]));const page=await f.call('GET','/pending');return {snapshotId:page.body.snapshotId,selection:{items:page.body.groups.flatMap(g=>g.items).map(({id,version})=>({id,version}))}};}
test('archived on server + deleted on phone + allowTrash=false: delete decision trashes it',async()=>{const f=await fixture();try{const a=await f.bind();
 const admin=await f.t.login('boss');await admin.req('PUT','/api/admin/media/photos',{json:{source:'immich',allowTrash:false}});
 assert.equal((await f.b.req('PUT','/api/photos/'+a.asset.id+'/archive',{json:{archived:true}})).status,200);assert.equal(a.asset.visibility,'archive');
 const page=await pending(f,a);const r=await f.call('POST','/decisions',{operationId:randomUUID(),action:'delete',...page});
 assert.equal(r.status,200,JSON.stringify(r.body));assert.equal(r.body.state,'completed');assert.equal(a.asset.isTrashed,true);}finally{await f.t.teardown();}});
