import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

async function setup() {
  const t = await setupImmich();
  await t.connect();
  const dad = await t.bound('dad');
  return { t, dad };
}

test('读取本人相册列表', async () => {
  const {t,dad} = await setup();
  try {
    const r = await dad.req('GET', '/api/photos/albums');
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].id, t.fam.album.id);
    assert.equal(r.body.items[0].role, 'owner');
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('建改删相册，不删除照片', async () => {
  const {t,dad} = await setup();
  try {
    const created = await dad.req('POST','/api/photos/albums',{json:{name:'旅途',description:'回忆',ids:[t.fam.dadPlain.id]}});
    assert.equal(created.status,201,JSON.stringify(created.body));
    assert.equal(created.body.count,1);
    const path = `/api/photos/albums/${created.body.id}`;
    const edit = await dad.req('PATCH',path,{json:{name:'旅行',order:'asc'}});
    assert.equal(edit.status,200); assert.equal(edit.body.name,'旅行'); assert.equal(edit.body.order,'asc');
    assert.equal((await dad.req('GET',path)).body.name,'旅行');
    assert.deepEqual((await dad.req('DELETE',path)).body,{id:created.body.id,deleted:true});
    assert.ok(t.im.state.assets.has(t.fam.dadPlain.id));
    assert.equal((await dad.req('GET',path)).status,404);
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('批量加入和移除照片，重复及不可见项目安全跳过', async () => {
  const {t,dad} = await setup();
  try {
    const p = `/api/photos/albums/${t.fam.album.id}/items`;
    const a = t.fam.dadPlain.id, duplicate=t.fam.dadGps.id, invisible=t.fam.strangerPhoto.id;
    const r=await dad.req('PUT',p,{json:{ids:[a,duplicate,invisible]}});
    assert.equal(r.status,200,JSON.stringify(r.body));
    assert.deepEqual(r.body,{added:[a],skipped:[{id:duplicate,reason:'duplicate'},{id:invisible,reason:'not_found'}]});
    const del=await dad.req('DELETE',p,{json:{ids:[a,duplicate]}});
    assert.deepEqual(del.body,{removed:[a,duplicate]});
    assert.ok(t.im.state.assets.has(a));
    assert.equal((await dad.req('PUT',p,{json:{ids:[]}})).status,400);
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('共享角色、搜索范围及越权', async () => {
  const {t,dad} = await setup();
  try {
    const F=t.fam;
    const edit=t.im.addAlbum(F.mom,{name:'Family Editor',users:[{userId:F.dad.id,role:'editor'}]});
    const view=t.im.addAlbum(F.mom,{name:'Family Viewer',users:[{userId:F.dad.id,role:'viewer'}]});
    const hidden=t.im.addAlbum(F.stranger,{name:'Secret'});
    let r=await dad.req('GET','/api/photos/albums?scope=shared&q=family');
    assert.equal(r.status,200); assert.deepEqual(r.body.items.map(x=>x.role).sort(),['editor','viewer']);
    assert.deepEqual(r.body.items[0].owner,{id:F.mom.id,name:'Owner B'});
    assert.equal((await dad.req('GET','/api/photos/albums?scope=mine')).body.items.length,1);
    assert.equal((await dad.req('GET',`/api/photos/albums/${hidden.id}`)).body.error.code,'album_not_found');
    assert.equal((await dad.req('PATCH',`/api/photos/albums/${edit.id}`,{json:{name:'no'}})).body.error.code,'album_forbidden');
    assert.equal((await dad.req('DELETE',`/api/photos/albums/${edit.id}`)).status,403);
    assert.equal((await dad.req('PUT',`/api/photos/albums/${view.id}/items`,{json:{ids:[F.dadPlain.id]}})).status,403);
    assert.equal((await dad.req('PUT',`/api/photos/albums/${edit.id}/items`,{json:{ids:[F.dadPlain.id]}})).status,200);
    assert.equal((await dad.req('GET','/api/photos/albums?scope=bad')).status,400);
    assert.equal((await t.nweb.app.request('/api/photos/albums')).status,401);
  } finally {t.assertNoSecrets(); await t.teardown();}
});

test('shared包含本人共享和他人共享但不含本人私有，mine仍按主人筛选',async()=>{
 const {t,dad}=await setup();try{
 const F=t.fam;
 const ownShared=t.im.addAlbum(F.dad,{name:'Scope own shared',users:[{userId:F.mom.id,role:'viewer'}]});
 const otherShared=t.im.addAlbum(F.mom,{name:'Scope other shared',users:[{userId:F.dad.id,role:'viewer'}]});
 const ownPrivate=t.im.addAlbum(F.dad,{name:'Scope own private'});
 const list=async scope=>{
   const r=await dad.req('GET',`/api/photos/albums?scope=${scope}&q=scope`);
   assert.equal(r.status,200,JSON.stringify(r.body));return r.body.items;
 };
 const all=await list('all');
 assert.equal(all.find(a=>a.id===ownShared.id).shared,true);
 assert.equal(all.find(a=>a.id===otherShared.id).shared,true);
 assert.equal(all.find(a=>a.id===ownPrivate.id).shared,false);
 assert.deepEqual((await list('shared')).map(a=>a.id).sort(),[ownShared.id,otherShared.id].sort());
 assert.deepEqual((await list('mine')).map(a=>a.id).sort(),[ownShared.id,ownPrivate.id].sort());
 assert.equal(all.length,3);
 }finally{t.assertNoSecrets();await t.teardown();}
});

test('错误标识不向上游提交，且相册错误不泄露内部信息', async () => {
 const {t,dad}=await setup();
 try {
   t.im.resetRequests();
   const r=await dad.req('GET','/api/photos/albums/not-a-uuid');
   assert.equal(r.status,404); assert.equal(r.body.error.code,'album_not_found');
   assert.equal(t.im.count('/albums'),0);
   const add=await dad.req('PUT',`/api/photos/albums/${t.fam.album.id}/items`,{json:{ids:['not-a-uuid']}});
   assert.equal(add.status,400);
 } finally { t.assertNoSecrets(); await t.teardown(); }
});

test('共享相册计数、封面和日期跟随照片列表；只共享动态不移除原生相册授权', async () => {
  const { t, dad } = await setup();
  try {
    await t.bound('mom');
    // 通过相册提供候选，单独验证 NWEB 档位，不叠加原生时间线授权。
    t.im.state.partners = [];
    await t.grantFamilyLibrary();
    const album = t.im.addAlbum(t.fam.mom, {
      name: '家庭相册', assets: [t.fam.momA, t.fam.momB],
      users: [{ userId: t.fam.dad.id, role: 'viewer' }],
    });
    const detail = async () => (await dad.req('GET', `/api/photos/albums/${album.id}`)).body;
    const listing = async () => {
      const buckets = (await dad.req('GET', `/api/photos/timeline?albumId=${album.id}`)).body;
      const items = [];
      for (const bucket of buckets.buckets) {
        const page = await dad.req('GET', `/api/photos/timeline/${bucket.key}?albumId=${album.id}`);
        items.push(...page.body.items);
      }
      return { buckets, items };
    };
    let d = await detail();
    let l = await listing();
    assert.equal(d.count, 2);
    assert.equal(d.count, l.items.length);
    assert.equal(d.startAt, '2026-11-09T02:00:00.000Z');
    assert.equal(d.endAt, '2026-11-10T02:00:00.000Z');
    assert.ok(d.cover && l.items.some((item) => item.id === d.cover.id));

    const switched = await dad.req('PUT', `/api/settings/family-sharing/${t.users.mom.id}`, { json: { level: 'posts' } });
    assert.equal(switched.status, 200, JSON.stringify(switched.body));
    d = await detail();
    l = await listing();
    assert.equal(d.count, 2);
    assert.equal(d.count, l.items.length);
    assert.ok(d.cover && l.items.some((item) => item.id === d.cover.id));
    assert.equal(d.startAt, '2026-11-09T02:00:00.000Z');
    assert.equal(d.endAt, '2026-11-10T02:00:00.000Z');
  } finally { t.assertNoSecrets(); await t.teardown(); }
});

for (const role of ['editor', 'viewer']) {
  test(`无原生伙伴时共享相册 ${role} 仍可在只共享动态下读相册和照片`, async () => {
    const { t, dad } = await setup();
    try {
      await t.bound('mom');
      await t.grantFamilyLibrary({ level: 'posts' });
      // This is deliberately an album-only grant: the recipient has no
      // shared-with partner row at all.
      t.im.state.partners = [];
      const photos = [t.fam.momA, t.fam.momB, t.fam.momArchived];
      // Include a stack and an archived photo, all explicitly in the shared album.
      t.fam.momA.stackId = t.fam.momB.stackId = t.fam.momA.id;
      t.fam.momA.stackPrimary = true;
      while (photos.length < 259) photos.push(t.im.addAsset(t.fam.mom));
      const album = t.im.addAlbum(t.fam.mom, {
        name: 'Japan trip',
        assets: photos,
        users: [{ userId: t.fam.dad.id, role }],
      });
      const unrelated = t.im.addAsset(t.fam.mom, {
        fileCreatedAt: '2026-11-08T02:00:00.000Z',
        originalFileName: `private-${role}.jpg`,
      });

      const listed = await dad.req('GET', '/api/photos/albums?scope=shared&q=Japan');
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.deepEqual(listed.body.items.map((item) => ({ name: item.name, count: item.count, role: item.role })), [
        { name: 'Japan trip', count: 259, role },
      ]);

      const detail = await dad.req('GET', `/api/photos/albums/${album.id}`);
      assert.equal(detail.status, 200, JSON.stringify(detail.body));
      assert.equal(detail.body.count, 259);
      assert.deepEqual(detail.body.cover && detail.body.cover.id, t.fam.momA.id);

      const timeline = await dad.req('GET', `/api/photos/timeline?albumId=${album.id}`);
      assert.equal(timeline.status, 200, JSON.stringify(timeline.body));
      assert.equal(timeline.body.total, 259);
      const contents = [];
      for (const bucket of timeline.body.buckets) {
        const page = await dad.req('GET', `/api/photos/timeline/${bucket.key}?albumId=${album.id}`);
        assert.equal(page.status, 200, JSON.stringify(page.body));
        contents.push(...page.body.items.map((item) => item.id));
      }
      assert.deepEqual(contents.sort(), photos.map(photo => photo.id).sort());

      const photo = await dad.req('GET', `/api/photos/${t.fam.momA.id}`);
      assert.equal(photo.status, 200, JSON.stringify(photo.body));
      assert.equal(photo.body.owner.id, t.fam.mom.id);
      const thumb = await t.raw(dad, `/api/photos/${t.fam.momA.id}/image?size=thumb`);
      assert.equal(thumb.res.status, 200);
      assert.equal(thumb.text, `thumbnail:${t.fam.momA.id}`);

      for (const id of [unrelated.id, t.fam.strangerPhoto.id]) {
        assert.equal((await dad.req('GET', `/api/photos/${id}`)).status, 404, id);
        assert.equal((await t.raw(dad, `/api/photos/${id}/image?size=thumb`)).res.status, 404, id);
      }

      // Revoking the native album membership must close both metadata and
      // byte reads even if the service had cached the preceding item.
      album.users = [];
      assert.equal((await dad.req('GET', `/api/photos/${t.fam.momA.id}`)).status, 404);
      assert.equal((await t.raw(dad, `/api/photos/${t.fam.momA.id}/image?size=thumb`)).res.status, 404);
      assert.notEqual((await dad.req('GET', `/api/photos/timeline?albumId=${album.id}`)).status, 200);
      assert.equal((await dad.req('GET', `/api/photos/albums/${album.id}`)).status, 404);
    } finally {
      t.assertNoSecrets();
      await t.teardown();
    }
  });
}

test('相册详情只有张数和空资产数组时使用原生相册时间线桶，不逐张读取资产', async () => {
  const { t, dad } = await setup();
  try {
    await t.bound('mom');
    await t.grantFamilyLibrary({ level: 'posts' });
    t.im.state.partners = [];
    t.im.state.albumDetailsIncludeAssets = false;
    const album = t.im.addAlbum(t.fam.mom, {
      name: 'Japan trip buckets',
      assets: [t.fam.momA, t.fam.momB],
      users: [{ userId: t.fam.dad.id, role: 'viewer' }],
    });
    t.im.resetRequests();
    const detail = await dad.req('GET', `/api/photos/albums/${album.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.equal(detail.body.count, 2);
    assert.equal(t.im.state.requests.filter((request) => /^\/assets\//.test(request.path)).length, 0);
    assert.equal(t.im.state.requests.filter((request) => request.path === '/timeline/bucket').length, 1);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('edited logical revision stays versioned across album, timeline, search, memory and detail collections', async () => {
  const t = await setupImmich({ nwebOpts: { photoEdit: true } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const original = t.fam.dadGps;
    const candidate = t.im.addAsset(t.fam.dad, {
      originalFileName: 'revision-collection.jpg',
      fileCreatedAt: original.fileCreatedAt,
      visibility: 'timeline',
      originalBytes: Buffer.from('edited-collection'),
    });
    original.visibility = 'hidden';
    const identities = t.nweb.app.media.photoEdit.identities;
    identities.ensure(t.im.url, t.fam.dad.id, original.id);
    t.nweb.db.prepare('INSERT INTO nweb_photo_edit_alias VALUES (?,?,?,?)').run(t.im.url, candidate.id, original.id, t.fam.dad.id);
    t.nweb.db.prepare('UPDATE nweb_photo_edit_photo SET current_asset_id = ?, revision = 1 WHERE server_id = ? AND id = ?')
      .run(candidate.id, t.im.url, original.id);

    // The native album still stores the old physical thumbnailAssetId. The
    // current candidate is also a member, as it is after a real edit commit.
    const album = t.im.addAlbum(t.fam.dad, { name: 'Revision collection', assets: [original, candidate] });
    album.coverId = original.id;
    const expected = `/api/photos/${original.id}/image?size=thumb&v=edit-r1`;

    // Rebuild the NWeb app and use a fresh session: the first album shelf
    // request must derive the cover URL from persisted identity state, not a
    // warmed client-side detail response.
    t.nweb.reopen();
    const freshDad = await t.login('dad');
    const listed = await freshDad.req('GET', '/api/photos/albums?q=Revision%20collection');
    assert.equal(listed.status, 200, JSON.stringify(listed.body));
    assert.equal(listed.body.items[0].cover.id, original.id);
    assert.equal(listed.body.items[0].cover.thumb, expected);
    const detail = await dad.req('GET', `/api/photos/albums/${album.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));
    assert.deepEqual(detail.body.cover, { id: original.id, thumb: expected });

    const timeline = await dad.req('GET', `/api/photos/timeline/2026-11-01?albumId=${album.id}`);
    const albumItem = timeline.body.items.find((item) => item.id === original.id);
    assert.equal(albumItem.thumb, expected);

    const search = await dad.req('POST', '/api/photos/search', {
      json: { q: 'revision-collection', mode: 'filename', limit: 20 },
    });
    assert.equal(search.status, 200, JSON.stringify(search.body));
    assert.equal(search.body.items.find((item) => item.id === original.id).thumb, expected);

    const memory = t.im.addMemory(t.fam.dad, { assets: [original, candidate] });
    const memoryItems = await dad.req('GET', `/api/photos/memories/${memory.id}/items?limit=20`);
    assert.equal(memoryItems.status, 200, JSON.stringify(memoryItems.body));
    assert.equal(memoryItems.body.items.find((item) => item.id === original.id).thumb, expected);

    const photo = await dad.req('GET', `/api/photos/${original.id}`);
    assert.equal(photo.status, 200, JSON.stringify(photo.body));
    assert.equal(photo.body.thumb, expected);
    assert.equal(photo.body.preview, `/api/photos/${original.id}/image?size=preview&v=edit-r1`);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});
