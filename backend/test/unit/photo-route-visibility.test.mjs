import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

test('伙伴照片的直链先做 ACL，且不把跨账户内容放进长缓存或 304', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    await t.grantFamilyLibrary();
    const detail = await dad.req('GET', `/api/photos/${t.fam.momA.id}`);
    assert.equal(detail.status, 200, JSON.stringify(detail.body));

    const first = await t.raw(dad, detail.body.thumb);
    assert.equal(first.res.status, 200);
    assert.equal(first.res.headers.get('cache-control'), 'private, no-store');

    const second = await t.raw(dad, detail.body.thumb, { 'if-none-match': '"stale-shared-value"' });
    assert.equal(second.res.status, 200, '跨账户图片不能在 ACL 前命中 304');

    const hidden = await dad.req('GET', `/api/photos/${t.fam.strangerPhoto.id}/image?size=thumb`);
    assert.equal(hidden.status, 404);
    assert.equal(hidden.body.error.code, 'media_not_found');
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('回忆保留自己的照片，并只从已发布可见动态补家人照片，草稿不进入', async () => {
  const t = await setupImmich({ nwebOpts: { photoEdit: true } });
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const mom = await t.bound('mom');
    const takenAt = '2026-11-17T02:00:00.000Z';
    const momA = t.im.state.assets.get(t.fam.momA.id);
    const momB = t.im.state.assets.get(t.fam.momB.id);
    momA.fileCreatedAt = takenAt;
    momA.localDateTime = takenAt;
    momB.fileCreatedAt = takenAt;
    momB.localDateTime = takenAt;

    const publish = new FormData();
    publish.set('content', '已发布的家庭照片');
    publish.set('visibility', 'workspace');
    publish.set('libraryMedia', JSON.stringify([{ source: 'library', provider: 'immich', id: momA.id, type: 'photo' }]));
    assert.equal((await mom.req('POST', '/api/posts', { form: publish })).status, 201);

    const draft = new FormData();
    draft.set('content', '草稿照片');
    draft.set('visibility', 'private');
    draft.set('draft', 'true');
    draft.set('libraryMedia', JSON.stringify([{ source: 'library', provider: 'immich', id: momB.id, type: 'photo' }]));
    assert.equal((await mom.req('POST', '/api/posts', { form: draft })).status, 201);

    const memory = t.im.addMemory(t.fam.dad, {
      assets: [t.fam.dadPlain],
      data: { year: 2026 },
      memoryAt: takenAt,
    });
    const card = await dad.req('GET', `/api/photos/memories/${memory.id}`);
    assert.equal(card.status, 200, JSON.stringify(card.body));
    assert.equal(card.body.count, 2);
    const items = await dad.req('GET', `/api/photos/memories/${memory.id}/items?limit=10`);
    assert.equal(items.status, 200, JSON.stringify(items.body));
    assert.ok(items.body.items.some((item) => item.id === t.fam.dadPlain.id));
    assert.ok(items.body.items.some((item) => item.id === momA.id));
    assert.ok(!items.body.items.some((item) => item.id === momB.id));

    // A published dynamic remains the ACL entry point, but an edited logical
    // photo must still carry the logical revision in both memory URLs so a
    // browser cannot reuse its pre-edit response after a reload.
    t.nweb.app.media.photoEdit.identities.ensure(t.im.url, t.fam.mom.id, momA.id);
    t.nweb.db.prepare('UPDATE nweb_photo_edit_photo SET revision = 1 WHERE server_id = ? AND id = ?').run(t.im.url, momA.id);
    const revised = await dad.req('GET', `/api/photos/memories/${memory.id}/items?limit=10`);
    const edited = revised.body.items.find((item) => item.id === momA.id);
    assert.match(edited.thumb, /\/api\/posts\/[^/]+\/media\/[^?]+\?thumbnail=true&v=edit-r1$/);
    assert.match(edited.preview, /\/api\/posts\/[^/]+\/media\/[^?]+\?v=edit-r1$/);
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});
