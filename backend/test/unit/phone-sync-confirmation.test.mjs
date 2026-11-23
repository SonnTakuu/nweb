import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';

async function pending(f, assets) {
  assert.equal((await f.call('POST','/changes/batches',f.batch(assets.map(a=>({kind:'deleted',localId:a.localId}))))).status,200);
  const page=await f.call('GET','/pending');
  assert.equal(page.status,200);
  return {operationId:randomUUID(),action:'delete',snapshotId:page.body.snapshotId,selection:{items:page.body.groups.flatMap(g=>g.items).map(({id,version})=>({id,version}))}};
}
const deletes=f=>f.t.im.state.requests.filter(q=>q.method==='DELETE'&&q.path==='/assets').length;
function challenge(r,f,assets,n=0) {
  assert.equal(r.status,409,JSON.stringify(r.body));
  assert.equal(r.body.error.code,'confirmation_required');
  assert.match(r.body.error.confirmationVersion,/^[0-9a-f-]{36}$/);
  assert.equal(deletes(f),n,'unconfirmed request must not DELETE');
  for(const a of assets) assert.equal(a.asset.isTrashed,false);
  return r.body.error.confirmationVersion;
}

test('missing and invalid JSON confirmation values require confirmation without DELETE',async t=>{
  const f=await fixture();
  try {
    const a=await f.bind(undefined,{isFavorite:true}), req=await pending(f,[a]);
    const cases=[['missing',undefined],['null',null],['false',false],['true',true],['zero',0],['number',42],['object',{}],['array',[]],['token array',[randomUUID()]],['empty',''],['malformed','not-a-token'],['unknown UUID',randomUUID()]];
    for(const [name,value] of cases) await t.test(name,async()=>{
      challenge(await f.call('POST','/decisions',{...req,acknowledgeProtection:true,...(value===undefined?{}:{confirmationVersion:value})}),f,[a]);
    });
    f.t.assertNoSecrets();
  } finally {await f.t.teardown();}
});

test('valid confirmation needs acknowledgement; expired confirmation renews; valid replay deletes once',async()=>{
  const f=await fixture();
  try {
    const a=await f.bind(undefined,{isFavorite:true}), req=await pending(f,[a]);
    const token=challenge(await f.call('POST','/decisions',req),f,[a]);
    challenge(await f.call('POST','/decisions',{...req,confirmationVersion:token}),f,[a]);
    assert.equal(f.t.nweb.db.prepare("UPDATE nweb_phone_record SET data=json_set(data,'$.expires',0) WHERE kind='confirmation' AND id=?").run(token).changes,1);
    const expired={...req,acknowledgeProtection:true,confirmationVersion:token};
    const fresh=challenge(await f.call('POST','/decisions',expired),f,[a]);
    assert.notEqual(fresh,token);
    const confirmed={...expired,confirmationVersion:fresh};
    const ok=await f.call('POST','/decisions',confirmed);
    assert.equal(ok.status,200,JSON.stringify(ok.body));
    assert.equal(ok.body.results[0].state,'deleted');
    assert.equal(a.asset.isTrashed,true);
    assert.equal(deletes(f),1);
    const replay=await f.call('POST','/decisions',confirmed);
    assert.equal(replay.status,200);
    assert.deepEqual(replay.body,ok.body);
    assert.equal(deletes(f),1);
    f.t.assertNoSecrets();
  } finally {await f.t.teardown();}
});

for(const kind of ['favorite','rating5','reference','reference identity']) test(`${kind} protection change invalidates confirmation without DELETE`,async()=>{
  const f=await fixture();
  try {
    const a=await f.bind(undefined,{isFavorite:true}), b=await f.bind();
    const addRef=post=>f.t.nweb.app.media.photoRefs.onPostReferences(post,f.t.users.dad.id,{added:[{source:'library',id:b.asset.id,type:'photo'}]});
    if(kind==='reference identity') await addRef('synthetic-post-1');
    const req=await pending(f,[a,b]);
    const token=challenge(await f.call('POST','/decisions',req),f,[a,b]);
    if(kind==='favorite') b.asset.isFavorite=true;
    else if(kind==='rating5') b.asset.exif.rating=5;
    else await addRef('synthetic-post-2');
    const r=await f.call('POST','/decisions',{...req,acknowledgeProtection:true,confirmationVersion:token});
    const fresh=challenge(r,f,[a,b]);
    assert.notEqual(fresh,token);
    assert.ok(r.body.error.items.some(x=>x.protection[kind==='favorite'?'favorite':kind==='rating5'?'rating5':'byPost']));
    assert.equal((await f.call('GET','/pending/summary')).body.count,2);
    f.t.assertNoSecrets();
  } finally {await f.t.teardown();}
});

test('confirmation cannot cross viewer or rebound library scope',async()=>{
  const f=await fixture();
  try {
    const a=await f.bind(undefined,{isFavorite:true}), req=await pending(f,[a]);
    const token=challenge(await f.call('POST','/decisions',req),f,[a]);
    const confirmed={...req,acknowledgeProtection:true,confirmationVersion:token};
    const mom=await f.t.bound('mom');
    const other=await mom.req('POST','/api/photos/phone-sync/decisions',{json:confirmed});
    assert.equal(other.status,404,JSON.stringify(other.body));
    assert.equal(other.body.error.code,'not_found');
    assert.equal(deletes(f),0);
    const {IM_PW}=await import('./immich-helpers.mjs');
    assert.equal((await f.b.req('PUT','/api/immich/binding',{json:{email:'owner-b@example.invalid',password:IM_PW.mom}})).status,200);
    const rebound=await f.call('POST','/decisions',confirmed);
    assert.equal(rebound.status,404,JSON.stringify(rebound.body));
    assert.equal(rebound.body.error.code,'not_found');
    assert.equal(deletes(f),0);
    assert.equal(a.asset.isTrashed,false);
    f.t.assertNoSecrets();
  } finally {await f.t.teardown();}
});
