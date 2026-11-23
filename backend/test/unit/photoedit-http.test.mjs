import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setupImmich } from './immich-helpers.mjs';
const recipe={renderVersion:'synthetic-v1'};
const validators={validateSource:async()=>({ok:true,hdr:'sdr'}),validateOutput:async()=>({ok:true,hdr:'sdr',width:4032,height:3024,mime:'image/jpeg'})};
async function fixture(t){const f=await setupImmich({nwebOpts:{photoEdit:true,photoEditOpts:validators}});t.after(()=>f.teardown());await f.connect();f.dad=await f.bound('dad');f.mom=await f.bound('mom');f.asset=[...f.im.state.assets.values()].find(a=>a.ownerId===f.fam.dad.id&&a.visibility==='timeline'&&a.type==='IMAGE'&&!a.livePhotoVideoId);return f;}
test('HTTP save and old public post media use current logical identity without expanding partner write rights',async t=>{
 const f=await fixture(t),id=f.asset.id;
 const ctx=await f.dad.req('GET',`/api/photo-edit/photos/${id}`);assert.equal(ctx.status,200);assert.equal(ctx.body.revision,0);
 const other=await f.mom.req('POST',`/api/photo-edit/photos/${id}/operations`,{json:{operationId:randomUUID(),expectedRevision:0,action:'replace',recipe}});assert.equal(other.status,403);assert.equal(other.body.error.code,'not_owner');
 const op=randomUUID();assert.equal((await f.dad.req('POST',`/api/photo-edit/photos/${id}/operations`,{json:{operationId:op,expectedRevision:0,action:'replace',recipe}})).status,200);
 const res=await f.nweb.app.request(`/api/photo-edit/operations/${op}/output?filename=x.jpg`,{method:'PUT',headers:{cookie:f.dad.cookie,'content-length':'7','content-type':'image/jpeg'},body:'newfile'});assert.equal(res.status,200,await res.clone().text());
 const committed=await f.dad.req('POST',`/api/photo-edit/operations/${op}/commit`,{json:{}});assert.equal(committed.status,200);assert.equal(committed.body.state,'committed');
 const p=f.nweb.app.media.photoEdit.identities.find(f.im.url,id);assert.notEqual(p.currentAssetId,id);const detail=await f.dad.req('GET',`/api/photos/${id}`);assert.equal(detail.status,200);assert.equal(detail.body.id,id);assert.ok(detail.body.thumb.includes('-r1'));
 const bytes=await f.raw(f.dad,`/api/photos/${id}/image?size=original&v=old`);assert.equal(bytes.text,'newfile');assert.ok(bytes.res.headers.get('cache-control').includes('no-store'));
 const ref={provider:'immich',serverId:f.im.url,id,bindingUserId:f.fam.dad.id};
 const post=await f.nweb.app.media.photoRefs.fetchForPost(f.users.dad.id,ref,{size:'preview'});assert.equal(await post.text(),`preview:${p.currentAssetId}`);
 await f.grantFamilyLibrary();
 const partner=await f.mom.req('GET',`/api/photos/${id}`);assert.equal(partner.status,200);
 f.im.state.assets.get(p.currentAssetId).visibility='hidden';await assert.rejects(f.nweb.app.media.photoRefs.fetchForPost(f.users.dad.id,ref,{size:'preview'}),{code:'media_not_found'});f.im.state.assets.get(p.currentAssetId).visibility='timeline';
 f.im.state.partners.length=0;const revoked=await f.mom.req('GET',`/api/photos/${id}`);assert.notEqual(revoked.status,200);
 f.assertNoSecrets();
});
test('HTTP baseline is pinned, private and cannot be read by a second family session',async t=>{const f=await fixture(t),op=randomUUID();await f.dad.req('POST',`/api/photo-edit/photos/${f.asset.id}/operations`,{json:{operationId:op,expectedRevision:0,action:'replace',recipe}});const base=await f.raw(f.dad,`/api/photo-edit/operations/${op}/baseline`);assert.equal(base.res.status,200);assert.ok(base.res.headers.get('cache-control').includes('no-store'));assert.equal((await f.mom.req('GET',`/api/photo-edit/operations/${op}/baseline`)).status,404);});

test('opening a new web edit pins the displayed source even when native Immich changes it at the same revision', async t => {
 const f = await fixture(t), path = '/api/photo-edit/photos/' + f.asset.id;
 const {revision, baselineTag} = (await f.dad.req('GET', path)).body;
 const baseline = path + '/baseline?' + new URLSearchParams({revision, baselineTag});
 assert.equal((await f.raw(f.dad, baseline)).res.status, 200);
 assert.equal((await f.raw(f.mom, baseline)).res.status, 403);
 f.asset.edits = [{id: randomUUID(), action: 'mirror', parameters: {axis: 'horizontal'}}];
 assert.equal((await f.raw(f.dad, baseline)).res.status, 409);
 const response = await f.dad.req('POST', path + '/operations', {json: {
  action: 'replace', operationId: randomUUID(), expectedRevision: revision, baselineTag, recipe: {renderVersion: 'web-sdr-1'}
 }});
 assert.equal(response.status, 409);
 assert.equal(response.body.error.code, 'edit_conflict');
 assert.equal(f.asset.visibility, 'timeline');
});

test('HTTP photo edit keeps a delayed Immich thumbnail readable through the real image route', async t => {
 const f = await fixture(t);
 const id = f.asset.id;
 const output = Buffer.from('delayed-output');
 f.im.state.thumbnailDelayMs = 60_000;
 const operationId = randomUUID();
 const opened = await f.dad.req('POST', `/api/photo-edit/photos/${id}/operations`, {
  json: { operationId, expectedRevision: 0, action: 'replace', recipe },
 });
 assert.equal(opened.status, 200, JSON.stringify(opened.body));
 const uploaded = await f.nweb.app.request(`/api/photo-edit/operations/${operationId}/output?filename=delayed.jpg`, {
  method: 'PUT',
  headers: { cookie: f.dad.cookie, 'content-length': String(output.length), 'content-type': 'image/jpeg' },
  body: output,
 });
 assert.equal(uploaded.status, 200, await uploaded.clone().text());
 const committed = await f.dad.req('POST', `/api/photo-edit/operations/${operationId}/commit`, { json: {} });
 assert.equal(committed.status, 200, JSON.stringify(committed.body));
 assert.equal(committed.body.state, 'committed');

 const identity = f.nweb.app.media.photoEdit.identities.find(f.im.url, id);
 const candidate = f.im.state.assets.get(identity.currentAssetId);
 assert.notEqual(identity.currentAssetId, id);
 assert.ok(candidate.thumbnailReadyAt > Date.now());
 const thumbnailJobs = f.im.state.requests.filter((request) => request.path === '/assets/jobs' && request.body?.name === 'regenerate-thumbnail');
 assert.equal(thumbnailJobs.length, 1);
 assert.deepEqual(thumbnailJobs[0].body, { assetIds: [candidate.id], name: 'regenerate-thumbnail' });
 for (const size of ['thumb', 'preview']) {
  const delayed = await f.raw(f.dad, `/api/photos/${id}/image?size=${size}`);
  assert.equal(delayed.res.status, 200, size);
  assert.equal(delayed.res.headers.get('x-nweb-photo-processing'), '1', size);
  assert.equal(delayed.res.headers.get('etag'), null, size);
  assert.equal(delayed.res.headers.get('cache-control'), 'private, no-store', size);
  assert.deepEqual(delayed.buf, output, size);
  const stale = await f.raw(f.dad, `/api/photos/${id}/image?size=${size}`, { 'if-none-match': `"${id}-r1-${size}"` });
  assert.equal(stale.res.status, 200, `${size} processing must not become 304`);
  assert.equal(stale.res.headers.get('etag'), null, size);
  assert.equal(stale.res.headers.get('x-nweb-photo-processing'), '1', size);
 }
 const currentBytes = await f.raw(f.dad, `/api/photos/${id}/image?size=original`);
 assert.equal(currentBytes.res.status, 200);
 assert.deepEqual(currentBytes.buf, output, 'edited original stays readable while generated previews are pending');
 const partnerPending = await f.raw(f.mom, `/api/photos/${id}/image?size=preview`);
 assert.equal(partnerPending.res.status, 200);
 assert.equal(partnerPending.res.headers.get('x-nweb-photo-processing'), '1');
 assert.deepEqual(partnerPending.buf, output, 'a reader without ownership gets only the current edited asset');
 f.im.state.partners = f.im.state.partners.filter((pair) => !(pair.sharedById === f.fam.dad.id && pair.sharedWithId === f.fam.mom.id));
 const partnerRevoked = await f.raw(f.mom, `/api/photos/${id}/image?size=preview`);
 assert.equal(partnerRevoked.res.status, 404, 'revoked reader cannot use the processing fallback');

 // The fixture releases only this physical candidate, matching a delayed
 // Immich job completing after the browser has already shown the local output.
 candidate.thumbnailReadyAt = 0;
 for (const [size, expected] of [['thumb', `thumbnail:${candidate.id}`], ['preview', `preview:${candidate.id}`]]) {
  const ready = await f.raw(f.dad, `/api/photos/${id}/image?size=${size}`);
  assert.equal(ready.res.status, 200, size);
  assert.equal(ready.res.headers.get('x-nweb-photo-processing'), null, size);
  assert.equal(ready.text, expected, size);
   const etag = ready.res.headers.get('etag');
   assert.equal(etag, `"${id}-r1-${size}"`);
   const notModified = await f.raw(f.dad, `/api/photos/${id}/image?size=${size}`, { 'if-none-match': etag });
   assert.equal(notModified.res.status, 304, size);
   assert.equal(notModified.res.headers.get('etag'), etag, size);
 }
});

test('HTTP trash/restore keeps revision state explicit when archive versions are cleared', async t => {
 const f = await fixture(t);
 const id = f.asset.id;
 const output = Buffer.from('trash-restore-output');
 const operationId = randomUUID();
 const opened = await f.dad.req('POST', `/api/photo-edit/photos/${id}/operations`, {
  json: { operationId, expectedRevision: 0, action: 'replace', recipe },
 });
 assert.equal(opened.status, 200, JSON.stringify(opened.body));
 const uploaded = await f.nweb.app.request(`/api/photo-edit/operations/${operationId}/output?filename=trash-restore.jpg`, {
  method: 'PUT',
  headers: { cookie: f.dad.cookie, 'content-length': String(output.length), 'content-type': 'image/jpeg' },
  body: output,
 });
 assert.equal(uploaded.status, 200, await uploaded.clone().text());
 const committed = await f.dad.req('POST', `/api/photo-edit/operations/${operationId}/commit`, { json: {} });
 assert.equal(committed.status, 200, JSON.stringify(committed.body));
 const identity = f.nweb.app.media.photoEdit.identities.find(f.im.url, id);
 const candidateId = identity.currentAssetId;
 const before = await f.dad.req('GET', `/api/photo-edit/photos/${id}`);
 assert.deepEqual([before.status, before.body.revision, before.body.canRevertOriginal], [200, 1, true]);

 const admin = await f.login('boss');
 const trashSetting = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', allowTrash: true } });
 assert.equal(trashSetting.status, 200, JSON.stringify(trashSetting.body));
 const trashed = await f.dad.req('DELETE', '/api/photos', { json: { ids: [id] } });
 assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
 assert.deepEqual(trashed.body.trashed, [id]);
 assert.equal(f.im.state.assets.get(candidateId).isTrashed, true);
 const restored = await f.dad.req('POST', '/api/photos/trash/restore', { json: { ids: [id] } });
 assert.equal(restored.status, 200, JSON.stringify(restored.body));
 assert.deepEqual(restored.body.restored, [id]);
 assert.equal(f.im.state.assets.get(candidateId).isTrashed, false);

 const after = await f.dad.req('GET', `/api/photo-edit/photos/${id}`);
 assert.equal(after.status, 200, JSON.stringify(after.body));
 assert.equal(after.body.revision, 1);
 assert.equal(after.body.canRevertOriginal, false);
 assert.equal(after.body.revertOriginalReason, 'revert_original_removed');
 const revert = await f.dad.req('POST', `/api/photo-edit/photos/${id}/operations`, {
  json: { operationId: randomUUID(), expectedRevision: 1, action: 'revert-original' },
 });
 assert.equal(revert.status, 409, JSON.stringify(revert.body));
 assert.equal(revert.body.error.code, 'revert_original_missing');
});

test('HTTP normal save advertises original revert and returns the original bytes', async t => {
 const f = await fixture(t);
 const id = f.asset.id;
 const originalBytes = Buffer.from(f.asset.originalBytes);
 const output = Buffer.from('normal-save-output');
 const operationId = randomUUID();
 const opened = await f.dad.req('POST', `/api/photo-edit/photos/${id}/operations`, {
  json: { operationId, expectedRevision: 0, action: 'replace', recipe },
 });
 assert.equal(opened.status, 200, JSON.stringify(opened.body));
 const uploaded = await f.nweb.app.request(`/api/photo-edit/operations/${operationId}/output?filename=normal-save.jpg`, {
  method: 'PUT',
  headers: { cookie: f.dad.cookie, 'content-length': String(output.length), 'content-type': 'image/jpeg' },
  body: output,
 });
 assert.equal(uploaded.status, 200, await uploaded.clone().text());
 const committed = await f.dad.req('POST', `/api/photo-edit/operations/${operationId}/commit`, { json: {} });
 assert.equal(committed.status, 200, JSON.stringify(committed.body));
 const context = await f.dad.req('GET', `/api/photo-edit/photos/${id}`);
 assert.deepEqual([context.status, context.body.revision, context.body.canRevertOriginal], [200, 1, true]);
 const identityBefore = f.nweb.app.media.photoEdit.identities.find(f.im.url, id);
 assert.notEqual(identityBefore.currentAssetId, id);

 const revertId = randomUUID();
 const revertOpened = await f.dad.req('POST', `/api/photo-edit/photos/${id}/operations`, {
  json: { operationId: revertId, expectedRevision: 1, action: 'revert-original' },
 });
 assert.equal(revertOpened.status, 200, JSON.stringify(revertOpened.body));
 const reverted = await f.dad.req('POST', `/api/photo-edit/operations/${revertId}/commit`, { json: {} });
 assert.equal(reverted.status, 200, JSON.stringify(reverted.body));
 assert.equal(reverted.body.state, 'committed');
 const identityAfter = f.nweb.app.media.photoEdit.identities.find(f.im.url, id);
 assert.equal(identityAfter.currentAssetId, id);
 const afterContext = await f.dad.req('GET', `/api/photo-edit/photos/${id}`);
 assert.equal(afterContext.body.canRevertOriginal, false);
 assert.equal(Object.hasOwn(afterContext.body, 'revertOriginalReason'), false);
 const restored = await f.raw(f.dad, `/api/photos/${id}/image?size=original`);
 assert.equal(restored.res.status, 200);
 assert.deepEqual(restored.buf, originalBytes);
});
