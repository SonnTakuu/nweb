import test from 'node:test';
import assert from 'node:assert/strict';
import { startImmichDouble, seedFamily } from './immich-double.mjs';

test('original abort remains attached after response headers and releases shared stream capacity',async()=>{
 const {createImmichPhotoEditAdapter}=await import('../../src/media/immich-photoedit.mjs');const ctl=new AbortController();let signal,running=0;
 const a=createImmichPhotoEditAdapter({baseUrl:'http://example.test',guard:{check:async()=>{}},streamLimiter:{acquire:async()=>{running++;},release:()=>running--},fetchImpl:async(url,opts)=>{signal=opts.signal;return new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array([1]));}}));}});
 const response=await a.original({apiKey:'synthetic-key'},'asset',true,{signal:ctl.signal});assert.equal(running,1);ctl.abort();assert.equal(signal.aborted,true);await response.body.cancel();assert.equal(running,0);
});

test('original header deadline is cleared after headers but client abort stays active', async () => {
 const {createImmichPhotoEditAdapter}=await import('../../src/media/immich-photoedit.mjs');
 const oldSet=globalThis.setTimeout, oldClear=globalThis.clearTimeout; let deadline, cleared=false, upstream;
 globalThis.setTimeout=(fn,ms)=>{ if(ms===30000){deadline=fn;return 987;} return oldSet(fn,ms); };
 globalThis.clearTimeout=(id)=>{if(id===987){cleared=true;return;} return oldClear(id);};
 try {
  const controller=new AbortController();
  const a=createImmichPhotoEditAdapter({baseUrl:'http://example.test',guard:{check:async()=>{}},fetchImpl:async(_url,o)=>{upstream=o.signal;return new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array([1]));}}));}});
  const r=await a.original({apiKey:'synthetic'},'asset',false,{signal:controller.signal});
  assert.equal(cleared,true); assert.equal(typeof deadline,'function'); assert.equal(upstream.aborted,false);
  controller.abort(); assert.equal(upstream.aborted,true); await r.body.cancel();
 } finally {globalThis.setTimeout=oldSet;globalThis.clearTimeout=oldClear;}
});

test('failure is sanitized, guarded and never retried', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  let guards = 0, calls = 0;
  const a = createImmichPhotoEditAdapter({ baseUrl: 'http://example.test', guard: { check: async () => { guards++; } }, fetchImpl: async () => { calls++; return new Response('private upstream data', { status: 500 }); } });
  await assert.rejects(a.update({ apiKey: 'secret' }, 'asset-id', {}), e => e.kind === 'upstream' && !String(e).includes('private upstream data') && !String(e).includes('secret'));
  assert.equal(calls, 1); assert.equal(guards, 1);
});

test('owned individual shared links can be listed and associations changed', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const link = im.addSharedLink(f.dad, { assets: [f.dadFav] });
    im.addSharedLink(f.mom, { assets: [f.momA] });
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    assert.deepEqual((await a.links(cred)).map(x => x.id), [link.id]);
    const added = await a.linkAssets(cred, link.id, [f.dadPlain.id], true);
    assert.deepEqual(added[0], { assetId: f.dadPlain.id, success: true });
    assert.ok((await a.links(cred))[0].assets.some(x => x.id === f.dadPlain.id));
    await a.linkAssets(cred, link.id, [f.dadPlain.id], false);
    assert.ok(!(await a.links(cred))[0].assets.some(x => x.id === f.dadPlain.id));
  } finally { await im.close(); }
});

test('update attributes and checksum check are owner scoped and read-only', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    await a.update(cred, f.dadFav.id, { description: 'changed', rating: 3, visibility: 'hidden' });
    const asset = await a.getAsset(cred, f.dadFav.id);
    assert.equal(asset.exifInfo.description, 'changed'); assert.equal(asset.exifInfo.rating, 3); assert.equal(asset.visibility, 'hidden');
    const size = im.state.assets.size;
    const result = await a.bulkCheck(cred, f.dadFav.checksum);
    assert.equal(result.action, 'reject'); assert.equal(result.assetId, f.dadFav.id); assert.equal(im.state.assets.size, size);
  } finally { await im.close(); }
});

test('original requires an explicit edited boolean and forwards range', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    f.dadFav.editedBytes = Buffer.from('edited-content');
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    await assert.rejects(a.original(cred, f.dadFav.id, undefined, {}));
    assert.equal(await (await a.original(cred, f.dadFav.id, true, { headers: { range: 'bytes=0-5' } })).text(), 'edited');
    assert.equal(im.state.requests.at(-1).query.edited, 'true');
    assert.equal(await (await a.original(cred, f.dadFav.id, false, {})).text(), f.dadFav.originalBytes.toString());
    assert.equal(im.state.requests.at(-1).query.edited, 'false');
  } finally { await im.close(); }
});

test('thumbnail regeneration requeues a visible candidate with the official job shape', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const candidate = im.addAsset(f.dad, { visibility: 'hidden', thumbnailReadyAt: Number.POSITIVE_INFINITY });
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    await a.regenerateThumbnail(cred, candidate.id);
    assert.equal(candidate.thumbnailReadyAt, Number.POSITIVE_INFINITY, 'hidden generation is skipped');
    candidate.visibility = 'timeline';
    await a.regenerateThumbnail(cred, candidate.id);
    assert.equal(im.state.requests.at(-1).path, '/assets/jobs');
    assert.deepEqual(im.state.requests.at(-1).body, { assetIds: [candidate.id], name: 'regenerate-thumbnail' });
    assert.equal(candidate.thumbnailReadyAt, 0);
  } finally { await im.close(); }
});

test('album association list is filtered and writable', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    assert.deepEqual((await a.albums(cred, f.dadPlain.id)).map(x => x.id), []);
    await a.albumAssets(cred, f.album.id, [f.dadPlain.id], true);
    assert.deepEqual((await a.albums(cred, f.dadPlain.id)).map(x => x.id), [f.album.id]);
    await a.albumAssets(cred, f.album.id, [f.dadPlain.id], false);
    assert.equal((await a.albums(cred, f.dadPlain.id)).length, 0);
  } finally { await im.close(); }
});

test('double copy defaults copy sidecar and stack, explicit false leaves them alone',async t=>{
 const {createImmichPhotoEditAdapter}=await import('../../src/media/immich-photoedit.mjs'),im=await startImmichDouble();t.after(()=>im.close());const f=seedFamily(im),cred={apiKey:im.issueKey(f.dad).secret},a=createImmichPhotoEditAdapter({baseUrl:im.url,guard:{check:async()=>{}}});
 const source=im.addAsset(f.dad),sibling=im.addAsset(f.dad),target=im.addAsset(f.dad),untouched=im.addAsset(f.dad);source.sidecar={description:'synthetic'};await a.createStack(cred,[source.id,sibling.id]);
 await a.copy(cred,source.id,target.id);assert.equal(target.stackId,source.stackId);assert.deepEqual(target.sidecar,source.sidecar);
 await a.copy(cred,source.id,untouched.id,{stack:false,sidecar:false});assert.ok(!untouched.stackId);assert.equal(untouched.sidecar,undefined);
});
test('copy uses explicit flags and preserves stack choice', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    await a.copy(cred, f.dadGps.id, f.dadPlain.id);
    assert.deepEqual(im.state.requests.at(-1).body, { sourceId: f.dadGps.id, targetId: f.dadPlain.id, albums: true, sharedLinks: true, favorite: true, stack: true, sidecar: true });
    assert.ok(f.album.assetIds.includes(f.dadPlain.id));
  } finally { await im.close(); }
});

test('edits are replaced and deleted, respecting read and write ownership', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im);
    const dad = { apiKey: im.issueKey(f.dad).secret };
    const mom = { apiKey: im.issueKey(f.mom).secret };
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    assert.deepEqual(await a.getEdits(dad, f.dadFav.id), { assetId: f.dadFav.id, edits: [] });
    const edits = [{ action: 'rotate', parameters: { angle: 90 } }];
    assert.equal((await a.putEdits(dad, f.dadFav.id, edits)).edits[0].action, 'rotate');
    assert.equal((await a.getEdits(mom, f.dadFav.id)).edits[0].parameters.angle, 90);
    await assert.rejects(a.deleteEdits(mom, f.dadFav.id));
    await a.deleteEdits(dad, f.dadFav.id);
    assert.deepEqual((await a.getEdits(dad, f.dadFav.id)).edits, []);
  } finally { await im.close(); }
});

test('stack primary replacement merges all existing members over HTTP', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    const old = await a.createStack(cred, [f.dadFav.id, f.dadGps.id, f.dadPlain.id]);
    assert.equal(old.primaryAssetId, f.dadFav.id);
    await assert.rejects(a.removeStackAsset(cred, old.id, f.dadFav.id), e => e.kind === 'bad_request');
    const merged = await a.createStack(cred, [f.dadSep.id, f.dadFav.id]);
    assert.notEqual(merged.id, old.id);
    assert.equal(merged.primaryAssetId, f.dadSep.id);
    assert.deepEqual(new Set(merged.assets.map(x => x.id)), new Set([f.dadSep.id, f.dadFav.id, f.dadGps.id, f.dadPlain.id]));
    assert.equal(merged.assets[0].id, f.dadSep.id);
    await a.removeStackAsset(cred, merged.id, f.dadFav.id);
    const result = await a.getStack(cred, merged.id);
    assert.equal(result.primaryAssetId, f.dadSep.id);
    assert.deepEqual(new Set(result.assets.map(x => x.id)), new Set([f.dadSep.id, f.dadGps.id, f.dadPlain.id]));
    assert.equal((await a.getAsset(cred, f.dadFav.id)).stack, null);
    assert.equal((await a.getAsset(cred, f.dadGps.id)).stack.primaryAssetId, f.dadSep.id);
    const post = im.state.requests.filter(r => r.path === '/stacks' && r.method === 'POST').at(-1);
    assert.deepEqual(post.body, { assetIds: [f.dadSep.id, f.dadFav.id] });
  } finally { await im.close(); }
});

test('stack nonprimary replacement retains original primary and validates updates', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im), cred = { apiKey: im.issueKey(f.dad).secret };
    const a = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    const original = await a.createStack(cred, [f.dadFav.id, f.dadGps.id, f.dadPlain.id]);
    const merged = await a.createStack(cred, [f.dadFav.id, f.dadSep.id]);
    await a.removeStackAsset(cred, merged.id, f.dadGps.id);
    let result = await a.getStack(cred, merged.id);
    assert.equal(result.primaryAssetId, f.dadFav.id);
    assert.deepEqual(new Set(result.assets.map(x => x.id)), new Set([f.dadFav.id, f.dadPlain.id, f.dadSep.id]));
    await assert.rejects(a.updateStack(cred, merged.id, f.dadGps.id), e => e.kind === 'bad_request');
    result = await a.updateStack(cred, merged.id, f.dadSep.id);
    assert.equal(result.primaryAssetId, f.dadSep.id);
    assert.equal(result.assets[0].id, f.dadSep.id);
    assert.deepEqual(im.state.requests.at(-1).body, { primaryAssetId: f.dadSep.id });
    await assert.rejects(a.getStack(cred, original.id), e => e.kind === 'bad_request');
  } finally { await im.close(); }
});

test('asset detail returns the raw Immich DTO', async () => {
  const { createImmichPhotoEditAdapter } = await import('../../src/media/immich-photoedit.mjs');
  const im = await startImmichDouble();
  try {
    const f = seedFamily(im);
    const cred = { apiKey: im.issueKey(f.dad).secret, userId: f.dad.id };
    const adapter = createImmichPhotoEditAdapter({ baseUrl: im.url, guard: { check: async () => {} } });
    const asset = await adapter.getAsset(cred, f.dadFav.id);
    assert.equal(asset.id, f.dadFav.id);
    assert.equal(asset.ownerId, f.dad.id);
    assert.equal(asset.isFavorite, true);
    assert.equal(asset.exifInfo.description, '');
  } finally { await im.close(); }
});
