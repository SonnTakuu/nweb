import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

test('HTTP 替身：层级标签同名叶、打标/去标读回、重复项进回收站与清空确认', async () => {
  const t = await setupImmich();
  try {
    const admin = await t.connect();
    const enabled = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', allowTrash: true } });
    assert.equal(enabled.status, 200, JSON.stringify(enabled.body));
    const dad = await t.bound('dad');

    const createTag = (name, parentId = null) => dad.req('POST', '/api/photos/tags', { json: { name, ...(parentId ? { parentId } : {}) } });
    const work = await createTag('工作');
    const family = await createTag('家庭');
    assert.equal(work.status, 201, JSON.stringify(work.body));
    assert.equal(family.status, 201, JSON.stringify(family.body));
    const workTrip = await createTag('旅行', work.body.id);
    const familyTrip = await createTag('旅行', family.body.id);
    assert.equal(workTrip.status, 201, JSON.stringify(workTrip.body));
    assert.equal(familyTrip.status, 201, JSON.stringify(familyTrip.body));

    const tags = await dad.req('GET', '/api/photos/tags');
    assert.equal(tags.status, 200, JSON.stringify(tags.body));
    const leaves = tags.body.items.filter((tag) => tag.name === '旅行');
    assert.deepEqual(leaves.map((tag) => tag.value).sort(), ['家庭/旅行', '工作/旅行']);
    assert.notEqual(leaves[0].id, leaves[1].id);

    const target = t.fam.dadPlain.id;
    const addOne = await dad.req(`PUT`, `/api/photos/tags/${workTrip.body.id}/assets`, { json: { assetIds: [target] } });
    const addTwo = await dad.req(`PUT`, `/api/photos/tags/${familyTrip.body.id}/assets`, { json: { assetIds: [target] } });
    assert.deepEqual(addOne.body.map((row) => [row.id, row.success]), [[target, true]]);
    assert.deepEqual(addTwo.body.map((row) => [row.id, row.success]), [[target, true]]);
    const tagged = await dad.req('GET', `/api/photos/${target}`);
    assert.deepEqual(new Set(tagged.body.tagIds), new Set([workTrip.body.id, familyTrip.body.id]));
    assert.deepEqual(tagged.body.tags.sort(), ['旅行', '旅行']);

    const removeOne = await dad.req(`DELETE`, `/api/photos/tags/${workTrip.body.id}/assets`, { json: { assetIds: [target] } });
    assert.deepEqual(removeOne.body.map((row) => [row.id, row.success]), [[target, true]]);
    const untagged = await dad.req('GET', `/api/photos/${target}`);
    assert.deepEqual(untagged.body.tagIds, [familyTrip.body.id]);

    const first = t.im.addAsset(t.fam.dad, { fileCreatedAt: '2026-08-02T02:00:00.000Z' });
    const second = t.im.addAsset(t.fam.dad, { fileCreatedAt: '2026-08-01T02:00:00.000Z' });
    t.im.addDuplicateGroup(t.fam.dad, [first, second], [first.id]);
    const duplicates = await dad.req('GET', '/api/photos/duplicates');
    assert.equal(duplicates.status, 200, JSON.stringify(duplicates.body));
    assert.equal(duplicates.body.items.length, 1);
    assert.deepEqual(Object.keys(duplicates.body.items[0].assets[0]).sort(), ['h', 'id', 'kind', 'name', 'takenAt', 'w']);
    assert.equal('path' in duplicates.body.items[0].assets[0], false);

    const resolved = await dad.req('POST', '/api/photos/duplicates/resolve', { json: { groups: [{ duplicateId: duplicates.body.items[0].duplicateId, keepAssetIds: [first.id], trashAssetIds: [second.id] }] } });
    assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
    assert.deepEqual(resolved.body, [{ id: second.id, success: true }]);
    const trash = await dad.req('GET', '/api/photos/trash?limit=200');
    assert.equal(trash.status, 200, JSON.stringify(trash.body));
    assert.ok(trash.body.items.some((item) => item.id === second.id));

    t.im.resetRequests();
    const canceled = await dad.req('POST', '/api/photos/trash/empty', { json: { confirm: false } });
    assert.equal(canceled.status, 400, JSON.stringify(canceled.body));
    assert.equal(t.im.count('/trash/empty', 'POST'), 0, '取消确认不能写入 Immich');

    const emptied = await dad.req('POST', '/api/photos/trash/empty', { json: { confirm: true } });
    assert.equal(emptied.status, 200, JSON.stringify(emptied.body));
    assert.equal(emptied.body.emptied, true);
    assert.equal(emptied.body.count, 2);
    const empty = await dad.req('GET', '/api/photos/trash?limit=200');
    assert.equal(empty.status, 200, JSON.stringify(empty.body));
    assert.deepEqual(empty.body.items, []);
    t.assertNoSecrets();
  } finally {
    await t.teardown();
  }
});


