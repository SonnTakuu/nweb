// 线 2 长尾：实时刷新（轮询时间线）、共享相册通知、管理员页、Immich 会话、同步状态。NWeb 真代码 ↔ Immich 替身。
import test from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

async function world() {
  const t = await setupImmich();
  await t.connect();
  const dad = await t.bound('dad');
  const mom = await t.bound('mom');
  const tail = t.nweb.app.immichTail;
  const published = [];
  t.nweb.app.hub.publish = (ids, type, data) => published.push({ ids, type, data });
  return { t, dad, mom, tail, published };
}
const unread = async (b) => (await b.req('GET', '/api/inbox?status=unread')).body.items;

test('时间线：别处上传 / 删除后检测到变化并经 SSE 通知，没变不吵', async () => {
  const { t, dad, tail, published } = await world();
  try {
    const uid = t.users.dad.id;
    assert.equal(await tail.checkTimeline(uid), false, '第一次只建基线');
    assert.equal(await tail.checkTimeline(uid), false);
    t.im.addAsset(t.fam.dad, { fileCreatedAt: '2026-11-20T02:00:00.000Z' });
    assert.equal(await tail.checkTimeline(uid), true);
    assert.deepEqual(published.at(-1), { ids: [uid], type: 'photos.changed', data: { reason: 'timeline' } });
    assert.equal(await tail.checkTimeline(uid), false);
    t.im.state.assets.delete(t.fam.dadPlain.id);
    assert.equal(await tail.checkTimeline(uid), true);
    const sync = (await dad.req('GET', '/api/immich/sync')).body;
    assert.equal(sync.server.connected, true);
    assert.ok(sync.events.some((e) => e.kind === 'timeline'));
    assert.ok(sync.watch.lastChangeAt);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('共享相册：邀请和别人加的新照片进收件箱，自己加的不吵，开关关掉就不写', async () => {
  const { t, dad, mom, tail } = await world();
  try {
    const momId = t.users.mom.id; const dadId = t.users.dad.id;
    const pushed = [];
    t.nweb.app.push.notify = async (userId, kind, event) => { pushed.push({ userId, kind, text: event.text, tag: event.tag }); return { status: 'sent' }; };
    const shared = t.im.addAlbum(t.fam.dad, { name: 'Family', assets: [t.fam.dadFav], users: [{ userId: t.fam.mom.id, role: 'editor' }] });
    await tail.checkAlbums(momId); // 基线：已有的共享相册不算邀请
    assert.equal((await unread(mom)).length, 0);
    // 邀请
    const trip = t.im.addAlbum(t.fam.dad, { name: 'Kyoto', assets: [t.fam.dadGps], users: [{ userId: t.fam.mom.id, role: 'viewer' }] });
    await tail.checkAlbums(momId);
    let items = await unread(mom);
    assert.equal(items.length, 1);
    assert.equal(items[0].type, 'system');
    assert.equal(items[0].system.kind, 'album_invite');
    assert.equal(items[0].system.title, 'Kyoto');
    assert.equal(items[0].system.ref, trip.id);
    assert.deepEqual(pushed, [{ userId: momId, kind: 'photos.album.invite', text: 'Kyoto', tag: `album:${trip.id}` }]);
    // 爸爸往相册加一张自己的 → 妈妈收到「新照片」
    shared.assetIds.push(t.fam.dadPlain.id);
    await tail.checkAlbums(momId);
    items = await unread(mom);
    assert.equal(items[0].system.kind, 'album_photos');
    assert.equal(items[0].system.ref, `${shared.id}#1`);
    assert.equal(pushed.at(-1).kind, 'photos.album.new');
    // 妈妈自己往相册加照片：妈妈不收通知
    shared.assetIds.push(t.fam.momA.id);
    await tail.checkAlbums(momId);
    assert.equal((await unread(mom)).length, 2);
    // 爸爸那边：基线后妈妈的照片 = 新照片
    await tail.checkAlbums(dadId); // 基线（含妈妈那张）
    shared.assetIds.push(t.fam.momB.id);
    await tail.checkAlbums(dadId);
    assert.equal((await unread(dad)).filter((x) => x.system?.kind === 'album_photos').length, 1);
    // 分项关掉
    const off = await mom.req('PUT', '/api/settings', { json: { 'push.photos.album.new': false } });
    assert.equal(off.status, 200, JSON.stringify(off.body));
    shared.assetIds.push(t.fam.dadVideo.id);
    await tail.checkAlbums(momId);
    assert.equal((await unread(mom)).length, 2, '关掉后不再写收件箱');
    assert.equal(pushed.filter((p) => p.userId === momId).length, 2, '关掉后不再推送');
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('管理员页：Immich 管理员看到队列 / 用户 / 外部库并能操作；普通成员得「需要 Immich 管理员」', async () => {
  const { t, dad, tail } = await world();
  try {
    const admin = t.im.addUser({ email: 'boss@immich.test', password: 'immich-boss-secret-pw', name: 'Boss', isAdmin: true });
    const boss = await t.login('boss');
    const bind = await boss.req('PUT', '/api/immich/binding', { json: { email: 'boss@immich.test', password: 'immich-boss-secret-pw' } });
    assert.equal(bind.status, 200, JSON.stringify(bind.body));
    const o = (await boss.req('GET', '/api/immich/admin')).body;
    assert.equal(o.queues.state, 'ok', JSON.stringify(o));
    assert.deepEqual(o.queues.items.map((q) => q.name), ['backgroundTask', 'thumbnailGeneration', 'smartSearch']);
    assert.equal(o.queues.items[2].paused, true);
    assert.equal(o.users.state, 'ok');
    assert.ok(o.users.items.some((u) => u.admin));
    assert.equal(o.libraries.state, 'ok');
    // 暂停 / 继续 / 重跑 / 扫描
    assert.equal((await boss.req('PUT', '/api/immich/admin/queues/thumbnailGeneration', { json: { command: 'pause' } })).status, 200);
    assert.equal(t.im.state.queues[1].isPaused, true);
    assert.equal((await boss.req('PUT', '/api/immich/admin/queues/thumbnailGeneration', { json: { command: 'resume' } })).status, 200);
    assert.equal(t.im.state.queues[1].isPaused, false);
    assert.equal((await boss.req('PUT', '/api/immich/admin/queues/smartSearch', { json: { command: 'rerun' } })).status, 200);
    assert.deepEqual(t.im.state.adminCalls.at(-1), { method: 'PUT', path: '/jobs/smartSearch', body: { command: 'start', force: true } });
    assert.equal((await boss.req('PUT', '/api/immich/admin/queues/smartSearch', { json: { command: 'nuke' } })).status, 400);
    const nope = await boss.req('PUT', '/api/immich/admin/queues/backgroundTask', { json: { command: 'pause' } });
    assert.equal(nope.status, 409);
    assert.equal(nope.body.error.code, 'immich_error');
    assert.equal((await boss.req('POST', `/api/immich/admin/libraries/${t.im.state.libraries[0].id}/scan`)).status, 200);
    // NWEB 管理员，但 Immich 账号不是管理员：显示「需要 Immich 管理员」，不是报错
    // （写操作：403 immich_admin_required）
    const dadAdmin = t.nweb.setUser(t.users.dad.id, { role: 'ADMIN' });
    const o2 = await dad.req('GET', '/api/immich/admin');
    assert.equal(o2.status, 200, JSON.stringify(o2.body));
    assert.equal(o2.body.queues.state, 'admin');
    assert.equal(o2.body.users.state, 'admin');
    // 不是 NWEB 管理员：403
    const mom = await t.login('mom');
    assert.equal((await mom.req('GET', '/api/immich/admin')).status, 403);
    t.assertNoSecrets();
  } finally { await t.teardown(); }
});

test('Immich 会话：列出和撤销；Key 缺 session 权限时回缺哪项', async () => {
  const { t, dad } = await world();
  try {
    const l = (await dad.req('GET', '/api/immich/sessions')).body;
    assert.equal(l.state, 'ok', JSON.stringify(l));
    assert.equal(l.items[0].os, 'iOS 26');
    const del = await dad.req('DELETE', `/api/immich/sessions/${l.items[0].id}`);
    assert.equal(del.status, 200);
    assert.deepEqual((await dad.req('GET', '/api/immich/sessions')).body.items, []);
    assert.equal((await dad.req('DELETE', '/api/immich/sessions/not%20valid')).status, 400);
    // 把这个成员的 Key 权限改窄：回 key + missing
    const row = t.nweb.db.prepare('SELECT key_perms_json FROM nweb_immich_binding WHERE user_id = ?').get(t.users.dad.id);
    const narrowed = JSON.parse(row.key_perms_json).filter((p) => p !== 'session.read');
    t.nweb.db.prepare('UPDATE nweb_immich_binding SET key_perms_json = ? WHERE user_id = ?').run(JSON.stringify(narrowed), t.users.dad.id);
    for (const k of t.im.state.keys.values()) k.permissions = k.permissions.filter((p) => p !== 'session.read');
    const l2 = (await dad.req('GET', '/api/immich/sessions')).body;
    assert.equal(l2.state, 'key');
    assert.deepEqual(l2.missing, ['session.read']);
  } finally { await t.teardown(); }
});

test('角标字段：已归档、360° 全景为 true 才带，普通条目形状不变', async () => {
  const { t } = await world();
  try {
    const im = t.nweb.app.media.immich;
    const v = im.viewer(t.users.dad.id);
    const base = { kind: 'photo', ratio: 1, fav: false, takenAt: '2026-11-01T00:00:00.000Z', tzOffsetHours: 0, thumbhash: null, ownerId: v.me };
    const [plain, arch, pano] = await im.gridItems(v, [{ id: 'a1', ...base, visibility: 'timeline' }, { id: 'a2', ...base, visibility: 'archive' }, { id: 'a3', ...base, visibility: 'timeline', projectionType: 'EQUIRECTANGULAR' }]);
    assert.equal('archived' in plain || 'pano' in plain, false);
    assert.equal(arch.archived, true);
    assert.equal(pano.pano, true);
  } finally { await t.teardown(); }
});
