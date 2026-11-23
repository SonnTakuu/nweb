import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture } from './phone-sync-fixture.mjs';

async function pending(f, assets) {
  const report = await f.call('POST', '/changes/batches', f.batch(assets.map(a => ({kind:'deleted', localId:a.localId}))));
  assert.equal(report.status, 200, JSON.stringify(report.body));
  const page = await f.call('GET', '/pending');
  assert.equal(page.status, 200, JSON.stringify(page.body));
  return {snapshotId:page.body.snapshotId, selection:{items:page.body.groups.flatMap(g => g.items).map(({id,version}) => ({id,version}))}};
}

test('undo readback remains partial when one independently deleted asset was purged', async () => {
  const f = await fixture();
  try {
    const a = await f.bind(), b = await f.bind();
    const choice = await pending(f, [a,b]);
    const del = await f.call('POST','/decisions',{operationId:randomUUID(),action:'delete',...choice});
    assert.equal(del.body.state,'completed',JSON.stringify(del.body));
    f.t.im.state.assets.delete(a.asset.id); // synthetic administrator clears this item from upstream trash
    // The double reports missing as 400; simulate the unambiguous upstream 404 separately.
    const net=f.t.nweb.app.media.net, original=net.fetchImpl;
    net.fetchImpl=async (url,opts) => String(url).endsWith(`/assets/${a.asset.id}`)
      ? new Response('{}',{status:404,headers:{'content-type':'application/json'}})
      : (original??fetch)(url,opts);
    const undoId = randomUUID();
    const undo = await f.call('POST',`/operations/${del.body.operationId}/undo`,{operationId:undoId});
    assert.equal(undo.body.state,'partial',JSON.stringify(undo.body));
    assert.equal(undo.body.results.filter(r=>r.code==='asset_purged').length,1);
    assert.equal(b.asset.isTrashed,false);
    const read = await f.call('GET',`/operations/${undoId}`);
    assert.equal(read.body.state,'partial',JSON.stringify(read.body));
    assert.equal(read.body.results.filter(r=>r.code==='asset_purged').length,1);
  } finally { await f.t.teardown(); }
});

test('external trash withdraws pending without sending an upstream write', async () => {
  const f = await fixture();
  try {
    const a = await f.bind(); await pending(f,[a]);
    a.asset.isTrashed=true;
    const before=f.t.im.state.requests.length;
    const summary=await f.call('GET','/pending/summary');
    assert.equal(summary.status,200,JSON.stringify(summary.body)); assert.equal(summary.body.count,0);
    const writes=f.t.im.state.requests.slice(before).filter(r=>['PUT','PATCH','DELETE'].includes(r.method)||(r.method==='POST' && !r.path.startsWith('/search/')));
    assert.deepEqual(writes,[]);
  } finally { await f.t.teardown(); }
});

test('expired snapshot refuses a decision without upstream deletion', async () => {
  const f=await fixture();
  try {
    const a=await f.bind(), choice=await pending(f,[a]);
    // Only the fixture's isolated database is touched; avoid waiting 15 minutes.
    const db=f.t.nweb.db;
    const result=db.prepare("UPDATE nweb_phone_record SET data=json_set(data,'$.expires',0) WHERE kind='snapshot' AND id=?").run(choice.snapshotId);
    assert.equal(result.changes,1);
    const r=await f.call('POST','/decisions',{operationId:randomUUID(),action:'delete',...choice});
    assert.equal(r.status,409,JSON.stringify(r.body));
    assert.equal(r.body.error.code,'snapshot_expired');
    assert.equal(a.asset.isTrashed,false);
  } finally {await f.t.teardown();}
});

test('new favorite after confirmation requires fresh confirmation, never silently deletes', async () => {
  const f=await fixture();
  try {
    const a=await f.bind(undefined,{isFavorite:true}), b=await f.bind();
    const choice=await pending(f,[a,b]);
    const first=await f.call('POST','/decisions',{operationId:randomUUID(),action:'delete',...choice});
    assert.equal(first.body.error?.code,'confirmation_required',JSON.stringify(first.body));
    b.asset.isFavorite=true;
    const again=await f.call('POST','/decisions',{operationId:randomUUID(),action:'delete',...choice,acknowledgeProtection:true,confirmationVersion:first.body.error.confirmationVersion});
    assert.equal(again.status,409,JSON.stringify(again.body));
    assert.equal(again.body.error.code,'confirmation_required');
    assert.equal(a.asset.isTrashed,false); assert.equal(b.asset.isTrashed,false);
  } finally {await f.t.teardown();}
});
