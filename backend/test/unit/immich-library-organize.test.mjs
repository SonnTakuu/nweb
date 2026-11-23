import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MediaError } from '../../src/media/service.mjs';
import { buildTagTree, createImmichLibraryOrganizer, retentionFromConfig } from '../../src/media/immich-library-organize.mjs';
import { createImmichSource, normAsset } from '../../src/media/immich.mjs';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';
const T = '44444444-4444-4444-8444-444444444444';
const group = () => ({ duplicateId: T, assets: [{ id: A, originalFileName: 'a.jpg', type: 'IMAGE', ownerId: 'me', originalPath: '/private/a.jpg', width: 100, height: 100, fileCreatedAt: '2026-11-01T00:00:00.000Z', isTrashed: false, visibility: 'timeline', exifInfo: {} }, { id: B, originalFileName: 'b.jpg', type: 'IMAGE', ownerId: 'me', originalPath: '/private/b.jpg', width: 100, height: 100, fileCreatedAt: '2026-11-01T00:00:00.000Z', isTrashed: false, visibility: 'timeline', exifInfo: {} }], suggestedKeepAssetIds: [A] });

function fixture({ trash = true, phoneSync = null } = {}) {
  const calls = [];
  const source = {
    listTags: async () => [{ id: T, name: '旅行', value: '旅行', parentId: null, color: '#0af' }],
    createTag: async (_cred, body) => ({ id: T, name: body.name, value: body.name, parentId: body.parentId }),
    updateTag: async (_cred, id, body) => ({ id, name: body.name, value: body.name, parentId: null }),
    deleteTag: async () => {},
    tagAssets: async (_cred, id, ids, remove) => ids.map((entry) => ({ id: entry, success: true, tagId: id, removed: remove })),
    listDuplicates: async () => [group()],
    resolveDuplicates: async (_cred, groups) => { calls.push({ method: 'resolve', body: { groups } }); return groups[0].trashAssetIds.map((id) => ({ id, success: true })); },
    emptyTrash: async () => { calls.push({ method: 'empty' }); return { count: 2 }; },
    serverConfig: async () => ({ trashDays: 30 }),
  };
  const immich = {
    call: async (fn) => fn(),
    features: () => ({ trash }),
    visibleItem: async (_viewer, id) => ({ id, ownerId: 'me', kind: 'photo', trashed: false }),
    clearCaches: () => calls.push({ method: 'clear' }),
    ERR: { featureUnavailable: () => new MediaError(404, 'feature_unavailable', 'trash disabled') },
  };
  const viewer = { userId: 1, me: 'me', serverId: 'server', cred: { apiKey: 'test' }, src: source };
  const media = phoneSync ? { phoneSync } : null;
  const store = { photoProtect: { referencedBy: () => new Map() }, mediaRefs: { referencedAmong: () => new Set() } };
  return { organizer: createImmichLibraryOrganizer({ immich, media, store }), calls, viewer };
}

test('本机替身：层级标签按 parentId 组成稳定树，服务器 30 天只读', () => {
  const tree = buildTagTree([
    { id: B, name: '子项', value: '根/子项', parentId: T },
    { id: T, name: '根', value: '根', parentId: null },
  ]);
  assert.equal(tree.tree.length, 1);
  assert.equal(tree.tree[0].children[0].id, B);
  assert.deepEqual(retentionFromConfig({ trashDays: 30 }), { known: true, days: 30, automatic: true, note: '自动清理由 Immich 服务器执行；NWEB 不在本地重复删除。' });
  assert.equal(retentionFromConfig({}).known, false);
  const projected = normAsset({ id: A, type: 'IMAGE', tags: [{ id: T, name: '工作/旅行' }, { id: C, name: '家庭/旅行' }], exifInfo: {} });
  assert.deepEqual(projected.tags, ['工作/旅行', '家庭/旅行']);
  assert.deepEqual(projected.tagIds, [T, C]);
  assert.equal(normAsset({ id: A, type: 'IMAGE', exifInfo: { rating: -1 } }).rating, null);
  assert.equal(normAsset({ id: A, type: 'IMAGE', exifInfo: { rating: 4 } }).rating, 4);
});

test('本机替身：标签操作和原生重复组输出不泄露路径/owner/locked', async () => {
  const { organizer, viewer } = fixture();
  const tags = await organizer.tags(viewer);
  assert.equal(tags.items[0].id, T);
  assert.deepEqual(await organizer.setTagAssets(viewer, T, [A]), [{ id: A, success: true, tagId: T, removed: false }]);
  const dup = await organizer.duplicates(viewer);
  assert.deepEqual(Object.keys(dup.items[0]), ['duplicateId', 'assets', 'suggestedKeepAssetIds']);
  assert.deepEqual(Object.keys(dup.items[0].assets[0]).sort(), ['h', 'id', 'kind', 'name', 'takenAt', 'w']);
  assert.equal('path' in dup.items[0].assets[0], false);
  assert.equal('owner' in dup.items[0].assets[0], false);
});

test('本机替身：重复项提交必须匹配当前原生组，清空/处理受 trash 闸门保护', async () => {
  const good = fixture();
  const result = await good.organizer.resolveDuplicates(good.viewer, { groups: [{ duplicateId: T, keepAssetIds: [A], trashAssetIds: [B] }] });
  assert.deepEqual(result, [{ id: B, success: true }]);
  assert.equal(good.calls.some((call) => call.method === 'resolve'), true);
  assert.deepEqual(await good.organizer.emptyTrash(good.viewer), { emptied: true, count: 2 });

  const stale = fixture();
  await assert.rejects(() => stale.organizer.resolveDuplicates(stale.viewer, { groups: [{ duplicateId: T, keepAssetIds: [A], trashAssetIds: [C] }] }), (error) => error.code === 'duplicate_group_changed');
  assert.equal(stale.calls.some((call) => call.method === 'resolve'), false);

  const disabled = fixture({ trash: false });
  await assert.rejects(() => disabled.organizer.emptyTrash(disabled.viewer), (error) => error.code === 'feature_unavailable');
});

test('本机替身：phoneSync 的待确认资源不会交给原生重复清理', async () => {
  const phoneSync = {
    scope: () => 'scope',
    pairs: { members: (_server, ids) => ids },
    assertIdle: () => {},
    pendingIds: () => new Set([B]),
    list: () => [],
  };
  const t = fixture({ phoneSync });
  await assert.rejects(() => t.organizer.resolveDuplicates(t.viewer, { groups: [{ duplicateId: T, keepAssetIds: [A], trashAssetIds: [B] }] }), (error) => error.code === 'operation_busy');
  assert.equal(t.calls.some((call) => call.method === 'resolve'), false);
});

test('本机 HTTP 替身：资料库整理只调用 v3.4.1 原生路径和请求体', async () => {
  const requests = [];
  const source = createImmichSource({
    baseUrl: 'http://immich.test',
    guard: { check: async () => {} },
    fetchImpl: async (url, init) => {
      const path = new URL(url).pathname.replace('/api', '');
      requests.push({ method: init.method, path, body: init.body ? JSON.parse(init.body) : null });
      const body = path === '/tags' && init.method === 'GET' ? [{ id: T, name: '旅行', value: '旅行' }]
        : path === '/tags/' + T + '/assets' ? [{ id: A, success: true }]
          : path === '/duplicates' ? [group()]
            : path === '/duplicates/resolve' ? [{ id: B, success: true }]
              : path === '/trash/empty' ? { count: 1 }
                : path === '/server/config' ? { trashDays: 30 } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
    },
  });
  const cred = { apiKey: 'key' };
  await source.listTags(cred);
  await source.tagAssets(cred, T, [A], false);
  await source.listDuplicates(cred);
  await source.resolveDuplicates(cred, [{ duplicateId: T, keepAssetIds: [A], trashAssetIds: [B] }]);
  await source.emptyTrash(cred);
  await source.serverConfig(cred);
  assert.deepEqual(requests.map((request) => [request.method, request.path]), [
    ['GET', '/tags'], ['PUT', '/tags/' + T + '/assets'], ['GET', '/duplicates'], ['POST', '/duplicates/resolve'], ['POST', '/trash/empty'], ['GET', '/server/config'],
  ]);
  assert.deepEqual(requests[1].body, { ids: [A] });
  assert.deepEqual(requests[3].body, { groups: [{ duplicateId: T, keepAssetIds: [A], trashAssetIds: [B] }] });
});


