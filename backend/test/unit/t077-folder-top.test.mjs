// T-077：照片「文件夹」视图的顶层：合并 / 分开 / 跟随 Emby（LibraryOptions.MergeTopLevelFolders）。只改我们这边的显示。

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

let emby, nweb, boss, alice;

async function setup({ mergeTop } = {}) {
  emby = await startEmbyDouble();
  emby.addLib({ id: 'lib-home', name: '家里', type: 'homevideos', locations: ['/media/a', '/media/b'], mergeTop });
  const at = (d) => `2024-01-0${d}T10:00:00.0000000Z`;
  emby.addItem({ Id: 'fa1', Name: 'trip-a', Type: 'Folder', IsFolder: true, ParentId: 'lib-home', Path: '/media/a/trip-a', ImageTags: {} });
  emby.addItem({ Id: 'fb1', Name: 'trip-b', Type: 'Folder', IsFolder: true, ParentId: 'lib-home', Path: '/media/b/trip-b', ImageTags: {} });
  emby.addItem({ Id: 'ra', Name: 'x.jpg', Type: 'Photo', MediaType: 'Photo', ParentId: 'lib-home', Path: '/media/a/x.jpg', PremiereDate: at(1) });
  emby.addItem({ Id: 'rb', Name: 'y.jpg', Type: 'Photo', MediaType: 'Photo', ParentId: 'lib-home', Path: '/media/b/y.jpg', PremiereDate: at(2) });
  emby.addItem({ Id: 'pa', Name: 'p.jpg', Type: 'Photo', MediaType: 'Photo', ParentId: 'fa1', Path: '/media/a/trip-a/p.jpg', PremiereDate: at(3) });
  emby.addItem({ Id: 'pb', Name: 'q.jpg', Type: 'Photo', MediaType: 'Photo', ParentId: 'fb1', Path: '/media/b/trip-b/q.jpg', PremiereDate: at(4) });
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  emby.addUser({ name: 'alice', pw: 'emby-alice-secret-pw' });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }) });
  await nweb.addUser({ username: 'boss', password: 'admin-nweb-password', role: 'admin' });
  await nweb.addUser({ username: 'alice', password: 'alice-nweb-password' });
  boss = browser(nweb); alice = browser(nweb);
  await boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'admin-nweb-password' } });
  await alice.req('POST', '/api/auth/signin', { json: { username: 'alice', password: 'alice-nweb-password' } });
  assert.equal((await boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home' } })).status, 200);
  assert.equal((await alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'emby-alice-secret-pw' } })).status, 200);
}
afterEach(async () => { nweb?.app.hub.stop(); nweb?.cleanup(); await emby?.close(); });

const ids = (r) => r.body.items.map((x) => x.id).sort();
const names = (r) => r.body.folders.map((f) => f.name).sort();

test('默认（跟随 Emby；Emby 没给选项＝合并）：两个路径的内容并成一层；管理员设置里是 auto', async () => {
  await setup();
  const root = await alice.req('GET', '/api/photos/folders');
  assert.deepEqual(names(root), ['trip-a', 'trip-b']);
  assert.deepEqual(ids(root), ['ra', 'rb']);
  assert.equal((await boss.req('GET', '/api/admin/media')).body.photos.folderTop, 'auto');
});

test('分开：每个路径是一个顶层文件夹，点进去才是它自己的内容；子层照常；换回合并立即生效；非法值 400', async () => {
  await setup();
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home', folderTop: 'sideways' } })).status, 400);
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home', folderTop: 'split' } })).status, 200);
  assert.equal((await boss.req('GET', '/api/admin/media')).body.photos.folderTop, 'split');
  const root = await alice.req('GET', '/api/photos/folders');
  assert.deepEqual(names(root), ['a', 'b']);
  assert.deepEqual(root.body.items, []);
  assert.equal(root.body.nextCursor, null);
  const a = await alice.req('GET', '/api/photos/folders?path=a');
  assert.deepEqual(names(a), ['trip-a']);
  assert.deepEqual(ids(a), ['ra']);
  assert.equal(a.body.parent, '');
  assert.equal(a.body.folders[0].path, 'a/trip-a');
  const b = await alice.req('GET', '/api/photos/folders?path=b');
  assert.deepEqual([names(b), ids(b)], [['trip-b'], ['rb']]);
  const deep = await alice.req('GET', `/api/photos/folders?path=${encodeURIComponent('b/trip-b')}`);
  assert.deepEqual(ids(deep), ['pb']);
  assert.equal((await alice.req('GET', '/api/photos/folders?path=nope')).status, 404);
  // 只改了我们这边的显示：设回合并，顶层照旧并成一层；再设一次库（不带 folderTop）不会把选择冲掉
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home', public: false } })).status, 200);
  assert.equal((await boss.req('GET', '/api/admin/media')).body.photos.folderTop, 'split');
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home', folderTop: 'merged' } })).status, 200);
  assert.deepEqual(names(await alice.req('GET', '/api/photos/folders')), ['trip-a', 'trip-b']);
});

test('跟随 Emby：库上「合并顶级文件夹」关着就分开显示，开着就合并；管理员选的优先，并带回 Emby 当前的值', async () => {
  await setup({ mergeTop: false });
  assert.deepEqual(names(await alice.req('GET', '/api/photos/folders')), ['a', 'b']);
  const view = (await boss.req('GET', '/api/admin/media')).body.photos;
  assert.deepEqual([view.folderTop, view.embyMergeTop], ['auto', false]);
  assert.equal((await boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-home', folderTop: 'merged' } })).status, 200);
  assert.deepEqual(names(await alice.req('GET', '/api/photos/folders')), ['trip-a', 'trip-b']);
});

test('跟随 Emby：开着就合并', async () => {
  await setup({ mergeTop: true });
  assert.deepEqual(names(await alice.req('GET', '/api/photos/folders')), ['trip-a', 'trip-b']);
});
