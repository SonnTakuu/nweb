import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './phone-sync-fixture.mjs';
import { openDb, migrate, MIGRATIONS } from '../../src/db.mjs';

async function live(f) {
  const localId = randomUUID();
  const photo = await f.upload(localId, 'original', 'photo', {live:true});
  const video = await f.upload(localId, 'original', 'video', {live:true});
  const manifest = {kind:'live', hasAdjustments:false, resources:[photo.resource,video.resource], currentUsesOriginalRoles:['photo','video']};
  const request = {deviceId:f.deviceId, epoch:1, items:[{localId, manifestRevision:1, manifest}]};
  const complete = await f.call('POST','/backups/complete',request);
  assert.equal(complete.body.results[0].state,'complete',JSON.stringify(complete.body));
  return {localId,photo,video,request};
}
async function pending(f, localId) {
  const r = await f.call('POST','/changes/batches',f.batch([{kind:'deleted',localId}]));
  assert.equal(r.status,200,JSON.stringify(r.body));
  const page = await f.call('GET','/pending');
  assert.equal(page.status,200,JSON.stringify(page.body));
  return {snapshotId:page.body.snapshotId,selection:{items:page.body.groups.flatMap(g=>g.items).map(({id,version})=>({id,version}))}};
}

test('snapshot permits 10000 and rejects 10001 with a usable boundary', async () => {
  const f=await fixture();
  try {
    const a=await f.bind(); await pending(f,a.localId);
    const db=f.t.nweb.db;
    const row=db.prepare("SELECT scope,data FROM nweb_phone_record WHERE kind='item'").get();
    const item=JSON.parse(row.data);
    // Internal boundary construction only: this is not 10000 real uploads/events.
    // All synthetic items reference the same existing empty-resource fixture photo so
    // snapshot refresh does not issue 10000 network requests; NWEB HTTP is real.
    const photo=db.prepare("SELECT data FROM nweb_phone_record WHERE scope=? AND kind='photo' AND id=?").get(row.scope,item.photoKey);
    const p=JSON.parse(photo.data); p.resources=[];
    db.prepare("UPDATE nweb_phone_record SET data=? WHERE scope=? AND kind='photo' AND id=?").run(JSON.stringify(p),row.scope,item.photoKey);
    const insert=db.prepare("INSERT INTO nweb_phone_record VALUES(?,'item',?,?)");
    db.exec('BEGIN');
    for(let i=1;i<=10000;i++){const id=randomUUID();insert.run(row.scope,id,JSON.stringify({...item,id,firstReportedAt:new Date(Date.UTC(2026,0,1,0,0,0,i)).toISOString()}));}
    db.exec('COMMIT');
    const last=db.prepare("SELECT id FROM nweb_phone_record WHERE scope=? AND kind='item' AND id<>? LIMIT 1").get(row.scope,item.id).id;
    db.prepare("DELETE FROM nweb_phone_record WHERE scope=? AND kind='item' AND id=?").run(row.scope,last);
    const exact=await f.call('GET','/pending?limit=1');
    assert.equal(exact.status,200,JSON.stringify(exact.body)); assert.equal(exact.body.total,10000); assert.ok(exact.body.nextCursor);
    const id=randomUUID(); insert.run(row.scope,id,JSON.stringify({...item,id}));
    const over=await f.call('GET','/pending?limit=1');
    assert.equal(over.status,413,JSON.stringify(over.body)); assert.equal(over.body.error.code,'snapshot_limit');
    const boundary=over.body.error.suggestedEndKey; assert.ok(boundary);
    const narrowed=await f.call('GET',`/pending?limit=1&afterKey=${encodeURIComponent(boundary)}`);
    assert.equal(narrowed.status,200,JSON.stringify(narrowed.body)); assert.equal(narrowed.body.total,10000);
  } finally { await f.t.teardown(); }
});

test('Live group sharing just its photo half cannot be deleted', async () => {
  const f=await fixture();
  try {
    const a=await live(f);
    const shared=await f.bind(randomUUID(),{asset:a.photo.asset});
    assert.equal(shared.complete.body.results[0].state,'complete',JSON.stringify(shared.complete.body));
    const choice=await pending(f,a.localId);
    const before=f.t.im.state.requests.length;
    const r=await f.call('POST','/decisions',{operationId:randomUUID(),action:'delete',...choice});
    assert.equal(r.status,409,JSON.stringify(r.body)); assert.equal(r.body.error.code,'shared_resource_conflict');
    assert.equal(a.photo.asset.isTrashed,false); assert.equal(a.video.asset.isTrashed,false);
    assert.equal(f.t.im.state.requests.slice(before).filter(q=>q.method==='DELETE').length,0);
    assert.equal((await f.call('GET','/pending/summary')).body.count,1);
  } finally {await f.t.teardown();}
});

for(const role of ['photo','video']) for(const corruption of ['fingerprint','missing size']) {
  test(`Live ${role} ${corruption} is independently unsafe`,async()=>{
    const f=await fixture();
    try {
      const a=await live(f), asset=a[role].asset;
      assert.equal((await f.call('POST','/safe-backup/check',a.request)).body.results[0].safe,true);
      if(corruption==='fingerprint') asset.checksum=Buffer.alloc(20,7).toString('base64');
      else delete asset.exif.fileSizeInByte;
      const r=await f.call('POST','/safe-backup/check',a.request);
      assert.equal(r.status,200,JSON.stringify(r.body)); assert.equal(r.body.results[0].safe,false,JSON.stringify(r.body));
      assert.ok(r.body.results[0].reasons.includes('original_mismatch'),JSON.stringify(r.body));
    } finally {await f.t.teardown();}
  });
}

test('v60 database upgrades to v61 twice without losing prior data',()=>{
  const db=openDb(':memory:');
  try {
    migrate(db,MIGRATIONS.filter(m=>m.version<61));
    db.prepare("INSERT INTO nweb_meta(key,value) VALUES('acceptance-v60','preserve')").run();
    assert.equal(migrate(db),MIGRATIONS.at(-1).version);
    const schema=db.prepare("SELECT name,sql FROM sqlite_master WHERE name LIKE 'nweb_phone_%' ORDER BY name").all();
    assert.ok(schema.length>0);
    assert.equal(migrate(db),MIGRATIONS.at(-1).version);
    assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_master WHERE name LIKE 'nweb_phone_%' ORDER BY name").all(),schema);
    assert.equal(db.prepare("SELECT value FROM nweb_meta WHERE key='acceptance-v60'").get().value,'preserve');
    assert.equal(db.prepare("SELECT count(*) n FROM nweb_meta WHERE key='migration:61'").get().n,1);
  } finally {db.close();}
});

test('upstream 400 is not purged: unknown operation and pending item remain',async()=>{
  const f=await fixture();
  try {
    const a=await f.bind(), choice=await pending(f,a.localId);
    const net=f.t.nweb.app.media.net, original=net.fetchImpl; let deletes=0, badReads=0;
    net.fetchImpl=async(url,opts)=>{
      if(opts.method==='DELETE' && String(url).endsWith('/api/assets')) {deletes++; throw new Error('synthetic uncertain write');}
      if(String(url).endsWith(`/api/assets/${a.asset.id}`) && deletes>0){badReads++;return new Response('{}',{status:400,headers:{'content-type':'application/json'}});}
      return (original??fetch)(url,opts);
    };
    const opId=randomUUID();
    const result=await f.call('POST','/decisions',{operationId:opId,action:'delete',...choice});
    assert.equal(result.body.state,'unknown',JSON.stringify(result.body));
    const read=await f.call('GET',`/operations/${opId}`);
    assert.equal(read.body.state,'unknown',JSON.stringify(read.body)); assert.equal(read.body.results[0].state,'unknown');
    assert.notEqual(read.body.results[0].code,'asset_purged'); assert.ok(badReads>0); assert.equal(deletes,1);
    const summary=await f.call('GET','/pending/summary');
    assert.equal(summary.status,502,JSON.stringify(summary.body)); assert.equal(summary.body.error.code,'immich_unavailable');
    net.fetchImpl=original;
    assert.equal((await f.call('GET','/pending/summary')).body.count,1);
    assert.equal(a.asset.isTrashed,false);
  } finally {await f.t.teardown();}
});
