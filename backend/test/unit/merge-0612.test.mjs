// 0.6.12 合并（docs/19-后端合并-0.6.12.md）：0.6.11 视频线的「动态里按引用附图库媒体」接上 Immich 照片来源（15-Immich接入-BI1交付说明.md §5）。
// 同一个 NWeb 同时连着 Emby 替身（视频）和 Immich 替身（照片），一条动态里既有 Emby 的引用也有 Immich 的引用：
//   发布时各记各的（emby → nweb_media_used；immich → 评分 5 + 保护名单 + 仍被引用）、取图各走各的（emby → 服务账号；immich → 发帖人的绑定，
//   引用钉住的服务器要和现在的一致）、删除拦截都是 409 used_in_post（emby 只增不减；immich 只看「现在仍被引用」）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { browser } from './helpers.mjs';

let t, emby, dad, mom, kid, F;

beforeEach(async () => {
  t = await setupImmich();
  const admin = await t.connect(); // 照片来源 = Immich
  dad = await t.bound('dad');
  mom = await t.bound('mom');
  await t.grantFamilyLibrary();
  kid = await t.login('kid'); // 两边都没绑定
  F = t.fam;
  // 视频仍是 Emby：电影库开成一栏，dad 绑定 Emby。
  emby = await startEmbyDouble();
  seedLibrary(emby);
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  emby.addUser({ name: 'dad', pw: 'emby-dad-secret-pw', libs: ['lib-movies'] });
  assert.equal((await admin.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies' }] } })).status, 200);
  assert.equal((await dad.req('PUT', '/api/emby/binding', { json: { username: 'dad', password: 'emby-dad-secret-pw' } })).status, 200);
});
afterEach(async () => {
  t.assertNoSecrets();
  try { await t.nweb.app.video.idle(); } catch {}
  await t.teardown();
  await emby?.close();
  emby = null;
});

const post = async (b, refs, extra = {}) => {
  const f = new FormData();
  f.append('visibility', extra.visibility ?? 'workspace');
  if (extra.content) f.append('content', extra.content);
  f.append('libraryMedia', JSON.stringify(refs));
  return b.req('POST', '/api/posts', { form: f });
};
const refRows = () => t.nweb.db.prepare('SELECT provider, item_id, server_id FROM nweb_post_media_ref ORDER BY position').all().map((r) => ({ ...r }));
const usedEmby = () => t.nweb.db.prepare('SELECT provider, item_id FROM nweb_media_used ORDER BY item_id').all().map((r) => `${r.provider}:${r.item_id}`);
const stillRef = () => t.nweb.db.prepare('SELECT asset_id, post_id FROM nweb_photo_post_ref ORDER BY asset_id').all().map((r) => `${r.asset_id}@${r.post_id}`);
const protectedIds = () => t.nweb.db.prepare('SELECT asset_id FROM nweb_photo_protect ORDER BY asset_id').all().map((r) => r.asset_id);
const guard = (id, provider) => { try { t.nweb.app.embeds.assertNotUsed(id, provider); return null; } catch (e) { return [e.status, e.code, e.extra?.posts ?? null]; } };

describe('0.6.12：Emby 引用和 Immich 引用在同一条动态里', () => {
  test('发布：照片没写 provider 时按现在的照片来源（Immich）；Emby 的记 nweb_media_used，Immich 的写评分 5、进保护名单、记「仍被引用」；引用表钉住 Immich 服务器', async () => {
    const r = await post(dad, [
      { source: 'library', id: F.dadPlain.id, type: 'photo', lat: 35.1, lng: 139.2 }, // provider 省略 → immich
      { source: 'library', provider: 'immich', id: F.momA.id, type: 'photo' },        // 伙伴共享来的
      { source: 'library', provider: 'emby', id: 'm-1', type: 'video' },
    ]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const p = r.body.post;
    assert.deepEqual(p.libraryMedia.map((m) => [m.provider, m.id, m.type]), [['immich', F.dadPlain.id, 'photo'], ['immich', F.momA.id, 'photo'], ['emby', 'm-1', 'video']]);
    assert.ok(p.libraryMedia.every((m) => !('serverId' in m) && !('server_id' in m)), '服务器标识（规范化后的 Immich 地址）不进给成员的响应');
    assert.deepEqual([p.libraryMedia[0].lat, p.libraryMedia[0].lng], [35.1, 139.2]);
    assert.ok(!('lat' in p.libraryMedia[1]), '没交位置就没有位置（不把 Immich 里的 GPS 自动带进动态）');
    assert.ok(!Number.isNaN(Date.parse(p.libraryMedia[1].takenAt)), '拍摄时间没交就用 Immich 的');

    const rows = refRows();
    const serverId = t.nweb.app.media.immich.immichConfig().serverId;
    assert.deepEqual(rows.map((x) => [x.provider, x.server_id]), [['immich', serverId], ['immich', serverId], ['emby', null]]);
    // Emby：只增不减的记号；Immich 的不进这张表
    assert.deepEqual(usedEmby(), ['emby:m-1']);
    // Immich：自己的写成 5，伙伴的写不了只靠名单；两张都「仍被这条动态引用」
    assert.equal(t.im.state.assets.get(F.dadPlain.id).exif.rating, 5);
    assert.equal(t.im.state.assets.get(F.momA.id).exif.rating, null);
    assert.deepEqual(protectedIds(), [F.dadPlain.id, F.momA.id].sort());
    assert.deepEqual(stillRef(), [`${F.dadPlain.id}@${p.id}`, `${F.momA.id}@${p.id}`].sort());

    // 发布前校验：上锁的、看不到的、没绑定 Immich 的人 → 和 0.6.11 同一个 400；不认识的提供方 → bad_provider
    for (const [who, ref] of [[dad, { source: 'library', id: F.dadLocked.id, type: 'photo' }], [dad, { source: 'library', id: F.strangerPhoto.id, type: 'photo' }],
      [dad, { source: 'library', id: F.dadPlain.id, type: 'video' }], [kid, { source: 'library', id: F.dadPlain.id, type: 'photo' }]]) {
      const bad = await post(who, [ref]);
      assert.deepEqual([bad.status, bad.body.error.code], [400, 'library_item_not_found']);
    }
    assert.equal((await post(dad, [{ source: 'library', provider: 'flickr', id: 'x', type: 'photo' }])).body.error.code, 'bad_provider');
    assert.equal(refRows().length, 3, '被拒的没有留下引用');
  });

  test('取图：Immich 的用发帖人的绑定取（看的人两边都没绑定也行，公开后访客也行）；Emby 的照旧走服务账号；换了 Immich 服务器旧引用不可用', async () => {
    const r = await post(dad, [{ source: 'library', provider: 'immich', id: F.momA.id, type: 'photo' }, { source: 'library', provider: 'immich', id: F.dadVideo.id, type: 'video' },
      { source: 'library', provider: 'emby', id: 'm-1', type: 'video' }]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = r.body.post.id;
    for (const who of [kid, mom]) {
      const [ph, vid, mv] = (await who.req('GET', `/api/posts/${id}`)).body.post.libraryMedia;
      const th = await t.raw(who, ph.thumbUrl);
      assert.deepEqual([th.res.status, th.text], [200, `preview:${F.momA.id}`], '缩略图默认要 640 宽：给预览图');
      assert.equal((await t.raw(who, `${ph.thumbUrl}&w=200`)).text, `thumbnail:${F.momA.id}`, '要的宽度 ≤ 320：给 Immich 的小缩略图');
      assert.equal((await t.raw(who, ph.url)).text, `preview:${F.momA.id}`, '最大就到预览图，不给原件');
      const vs = await t.raw(who, vid.url, { range: 'bytes=0-3' });
      assert.deepEqual([vs.res.status, vs.buf.length], [206, 4], 'Immich 的视频 Range 透传');
      const es = await t.raw(who, mv.url, { range: 'bytes=0-3' });
      assert.deepEqual([es.res.status, es.buf.length], [206, 4], 'Emby 的视频照旧');
    }
    // 公开后访客可看（同样用发帖人的绑定）
    assert.equal((await dad.req('PATCH', `/api/posts/${id}`, { json: { visibility: 'public' } })).status, 200);
    const pub = (await browser(t.nweb).req('GET', `/api/public/posts/${id}`)).body.post;
    const anon = await t.nweb.app.request(pub.libraryMedia[0].thumbUrl);
    assert.deepEqual([anon.status, Buffer.from(await anon.arrayBuffer()).toString()], [200, `preview:${F.momA.id}`]);
    const refId = r.body.post.libraryMedia[0].refId;
    t.nweb.db.prepare("UPDATE nweb_post_media_ref SET server_id = 'http://old-immich.test' WHERE id = ?").run(refId);
    const pinned = await kid.req('GET', `/api/posts/${id}/media/${refId}?thumbnail=true`);
    assert.deepEqual([pinned.status, pinned.body.error.code], [404, 'media_not_found'], '引用钉的服务器和现在的不一致 → 不可用');
    // 发帖人解绑 Immich：他发的 Immich 引用不可用，Emby 的不受影响
    assert.equal((await dad.req('DELETE', '/api/immich/binding')).status, 200);
    const unbound = await kid.req('GET', `/api/posts/${id}/media/${r.body.post.libraryMedia[1].refId}`);
    assert.equal(unbound.status, 404);
    assert.equal((await t.raw(kid, `/api/posts/${id}/media/${r.body.post.libraryMedia[2].refId}`, { range: 'bytes=0-3' })).res.status, 206);
  });

  test('删除拦截：两边都是 409 used_in_post；改动态去掉 Immich 引用 / 删动态后 Immich 的放行（评分和名单不撤），Emby 的记号不撤', async () => {
    const r = await post(dad, [{ source: 'library', provider: 'immich', id: F.dadPlain.id, type: 'photo' }, { source: 'library', provider: 'immich', id: F.momA.id, type: 'photo' },
      { source: 'library', provider: 'emby', id: 'm-1', type: 'video' }]);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const id = r.body.post.id;
    const im = guard(F.dadPlain.id, 'immich');
    assert.deepEqual(im.slice(0, 2), [409, 'used_in_post']);
    assert.equal(guard('m-1', 'emby')[1], 'used_in_post');
    const del = await dad.req('DELETE', '/api/videos/item/m-1');
    assert.deepEqual([del.status, del.body.error.code], [409, 'used_in_post'], 'Emby 条目的删除接口照旧拦');
    assert.deepEqual(im[2], [{ id }], 'Immich 的错误里带着是哪条动态（error.posts）');

    // 改动态：去掉伙伴那张 → 它不再「仍被引用」，可以删；自己那张还在
    const ed = await dad.req('PATCH', `/api/posts/${id}`, { json: { libraryMedia: [{ source: 'library', provider: 'immich', id: F.dadPlain.id, type: 'photo' }, { source: 'library', provider: 'emby', id: 'm-1', type: 'video' }] } });
    assert.equal(ed.status, 200, JSON.stringify(ed.body));
    assert.deepEqual(stillRef(), [`${F.dadPlain.id}@${id}`]);
    assert.equal(guard(F.momA.id, 'immich'), null);
    assert.equal(guard(F.dadPlain.id, 'immich')[1], 'used_in_post');

    // 删动态：Immich 的都放行；评分 5 和保护名单不撤（随机模式仍不抽）；Emby 的记号只增不减，仍拦
    assert.equal((await dad.req('DELETE', `/api/posts/${id}`)).status, 200);
    assert.deepEqual(stillRef(), []);
    assert.equal(guard(F.dadPlain.id, 'immich'), null);
    assert.equal(t.im.state.assets.get(F.dadPlain.id).exif.rating, 5);
    assert.deepEqual(protectedIds(), [F.dadPlain.id, F.momA.id].sort());
    assert.equal(guard('m-1', 'emby')[1], 'used_in_post');
    assert.deepEqual(usedEmby(), ['emby:m-1']);
    assert.equal(refRows().length, 0);
  });
});

describe('0.6.12：照片来源是 Emby 时 0.6.11 的行为不变', () => {
  test('照片来源切回 Emby 后：没写 provider 的照片按 Emby 算；provider:immich 的引用 → 400；已存的 Immich 引用取图 404', async () => {
    const r = await post(dad, [{ source: 'library', provider: 'immich', id: F.dadPlain.id, type: 'photo' }]);
    assert.equal(r.status, 201);
    const admin = await t.login('boss');
    const sw = await admin.req('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos' } });
    assert.equal(sw.status, 200, JSON.stringify(sw.body));
    assert.equal(t.nweb.app.embeds.defaultPhotoProvider(), 'emby');
    const bad = await post(dad, [{ source: 'library', provider: 'immich', id: F.dadPlain.id, type: 'photo' }]);
    assert.deepEqual([bad.status, bad.body.error.code], [400, 'library_item_not_found']);
    const old = r.body.post.libraryMedia[0];
    assert.equal((await kid.req('GET', `/api/posts/${r.body.post.id}/media/${old.refId}?thumbnail=true`)).status, 404);
  });
});
