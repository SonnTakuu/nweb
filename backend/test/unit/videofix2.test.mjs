// 0.6.29 videofix 第二轮：产品决定 报的四件事（真 iPhone、原生 App、Canary）。
// 1. 照片（来源是 Emby）默认要最新在前：Emby 的 PremiereDate 为空（家庭视频常见）时整体排到最后，「最新在前」被打乱。
// 2. 照片库里的视频在 iPhone 上放不了：直通流在 Emby 没给视频类型时退成 application/octet-stream + attachment，
//    地址没有扩展名，iOS 的播放器认不出格式（桌面浏览器会自己嗅探）。这里用「严格客户端」的要求检查直通和 HLS。
// 3. 视频库：混合 / 家庭视频默认平铺（海报墙 / 方块），文件夹是可选视图；排序可换；第一页给总数。
// 4. 「猜你现在想看」：先给看到一半的（继续观看、追剧的下一集），不给看过的电影和看完的剧；看完一部几分钟内就反映。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble, seedLibrary } from './emby-double.mjs';
import { seedRecoLibrary } from './reco-fixtures.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const PW = { boss: 'admin-nweb-password', alice: 'alice-nweb-password' };
const DAY = 86400_000;
let emby, nweb, b, clock, aliceId;

async function setup({ seed, photos, videos = [] }) {
  clock = Date.now();
  emby = await startEmbyDouble();
  seed(emby);
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  emby.addUser({ name: 'alice', pw: 'emby-alice-secret-pw' });
  emby.addUser({ name: 'alicetv', pw: 'emby-alicetv-secret-pw' });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), now: () => clock });
  await nweb.addUser({ username: 'boss', password: PW.boss, role: 'admin' });
  await nweb.addUser({ username: 'alice', password: PW.alice });
  b = {};
  for (const u of ['boss', 'alice']) {
    b[u] = browser(nweb);
    const r = await b[u].req('POST', '/api/auth/signin', { json: { username: u, password: PW[u] } });
    assert.equal(r.status, 200);
    if (u === 'alice') aliceId = r.body.user?.id ?? r.body.id;
  }
  assert.equal((await b.boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  if (photos) assert.equal((await b.boss.req('PUT', '/api/admin/media/photos', { json: { libraryId: photos } })).status, 200);
  if (videos.length) assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: videos.map((id) => ({ id })) } })).status, 200);
  assert.equal((await b.alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'emby-alice-secret-pw' } })).status, 200);
}

afterEach(async () => {
  try { await nweb?.app.reco.flush(); } catch {}
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close();
});

// 一页一页翻完，返回所有 id（顺带检查没有重复、游标能走到头）
async function walk(path, limit) {
  const out = [];
  let cursor = null;
  for (let i = 0; i < 50; i++) {
    const r = await b.alice.req('GET', `${path}${path.includes('?') ? '&' : '?'}limit=${limit}${cursor ? `&cursor=${cursor}` : ''}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    out.push(...r.body.items.map((x) => x.id));
    cursor = r.body.nextCursor;
    if (!cursor) break;
  }
  assert.equal(new Set(out).size, out.length, `有重复：${out}`);
  return out;
}

// 家庭照片库：照片都有拍摄时间；视频有的没有（PremiereDate 为空，只有文件日期 DateCreated）
function seedHomeMedia(emby) {
  emby.addLib({ id: 'lib-home', name: '家里', type: 'homevideos' });
  emby.addItem({ Id: 'f-trip', Name: 'trip', Type: 'Folder', IsFolder: true, ParentId: 'lib-home', ImageTags: {} });
  const at = (s) => `${s}T10:00:00.0000000Z`;
  const add = (Id, Type, taken, created, parent = 'lib-home') => emby.addItem({
    Id, Name: `${Id}.${Type === 'Photo' ? 'HEIC' : 'MOV'}`, Type, MediaType: Type, ParentId: parent, PremiereDate: taken ? at(taken) : null, DateCreated: at(created),
    ...(Type === 'Video' ? { RunTimeTicks: 600_000_000, Container: 'mov', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080, Index: 0 }] } : { Width: 4032, Height: 3024 }),
  });
  add('p1', 'Photo', '2024-01-01', '2025-09-01');
  add('p2', 'Photo', '2024-02-01', '2025-09-01');
  add('v2', 'Video', null, '2024-02-15');      // 没有拍摄时间
  add('v3', 'Video', '2024-03-10', '2025-09-01');
  add('p3', 'Photo', '2024-03-01', '2025-09-01', 'f-trip');
  add('p4', 'Photo', '2024-04-01', '2025-09-01');
  add('p5', 'Photo', '2024-05-01', '2025-09-01');
  add('v1', 'Video', null, '2024-06-01');      // 最新，但没有拍摄时间
}
const NEWEST_FIRST = ['v1', 'p5', 'p4', 'v3', 'p3', 'v2', 'p2', 'p1'];

describe('1. 照片（Emby）默认最新在前', () => {
  test('时间线：没有拍摄时间的视频按文件日期插在正确的位置；每页 3 条翻完不重不漏；order=asc 反过来', async () => {
    await setup({ seed: seedHomeMedia, photos: 'lib-home' });
    assert.deepEqual(await walk('/api/photos', 3), NEWEST_FIRST);
    assert.deepEqual(await walk('/api/photos', 100), NEWEST_FIRST);
    assert.deepEqual(await walk('/api/photos?order=asc', 3), [...NEWEST_FIRST].reverse());
    assert.deepEqual(await walk('/api/photos?kind=video', 1), ['v1', 'v3', 'v2']);
    assert.equal((await b.alice.req('GET', '/api/photos?order=new')).status, 400);
  });
  test('相册（文件夹）里也是：本层条目最新在前；封面是最新的', async () => {
    await setup({ seed: seedHomeMedia, photos: 'lib-home' });
    const root = await b.alice.req('GET', '/api/photos/folders?limit=2');
    if (process.env.DBG) console.log(JSON.stringify(root.body), JSON.stringify(emby.state.requests.slice(-3)));
    assert.deepEqual(root.body.items.map((x) => x.id), ['v1', 'p5']);
    assert.deepEqual(await walk('/api/photos/folders', 2), NEWEST_FIRST.filter((id) => id !== 'p3'));
  });
});

describe('2. 照片库里的视频：iOS 播放器需要的东西', () => {
  test('直通：Range → 206 + 正确的 Content-Range；Emby 没给视频类型时也按容器给 video/quicktime，不当附件；HEAD 也行', async () => {
    await setup({ seed: seedHomeMedia, photos: 'lib-home' });
    emby.state.streamType = null; // Emby 这次没带 Content-Type
    const d = (await b.alice.req('GET', '/api/photos/v1')).body;
    assert.equal(d.video.container, 'mov');
    const r = await b.alice.req('GET', d.video.playback.direct, { headers: { range: 'bytes=0-1' } });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), 'bytes 0-1/1000');
    assert.equal(r.headers.get('content-type'), 'video/quicktime');
    assert.equal(r.headers.get('content-disposition'), null);
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    emby.state.streamType = 'application/octet-stream';
    const r2 = await b.alice.req('GET', d.video.playback.direct, { headers: { range: 'bytes=10-' } });
    assert.equal(r2.status, 206);
    assert.equal(r2.headers.get('content-type'), 'video/quicktime');
    assert.equal(r2.headers.get('content-range'), 'bytes 10-999/1000');
    const h = await b.alice.req('HEAD', d.video.playback.direct, { headers: { range: 'bytes=0-1' } });
    assert.ok([200, 206].includes(h.status), String(h.status));
    assert.equal(h.headers.get('content-type'), 'video/quicktime');
  });
  test('HLS：主列表是合法的 m3u8、地址都指回 NWEB 自己、没有令牌；分片能取', async () => {
    await setup({ seed: seedHomeMedia, photos: 'lib-home' });
    const d = (await b.alice.req('GET', '/api/photos/v1')).body;
    const m = await b.alice.req('GET', `${d.video.playback.hls}?quality=orig`);
    assert.equal(m.status, 200);
    assert.match(m.headers.get('content-type'), /mpegurl/i);
    const text = m.bytes.toString('utf8');
    assert.ok(text.startsWith('#EXTM3U'), text);
    // 相对地址按播放列表自己的地址解析（AVPlayer 也是这样）：解析后都要在 /api/photos/v1/hls/ 下面，同源，不带令牌
    const abs = (u, at) => { const x = new URL(u, `https://nweb.test${at}`); return x.origin === 'https://nweb.test' ? x.pathname + x.search : null; };
    const masterAt = '/api/photos/v1/hls/master.m3u8';
    const uris = text.split('\n').filter((l) => l && !l.startsWith('#')).map((u) => abs(u, masterAt));
    assert.ok(uris.length && uris.every((u) => u && u.startsWith('/api/photos/v1/hls/') && !/api_key/i.test(u)), text);
    const sub = await b.alice.req('GET', uris[0]);
    assert.equal(sub.status, 200);
    const subText = sub.bytes.toString('utf8');
    const segs = subText.split('\n').filter((l) => l && !l.startsWith('#')).map((u) => abs(u, uris[0].split('?')[0]));
    assert.ok(segs.every((u) => u && u.startsWith('/api/photos/v1/hls/') && !/api_key/i.test(u)), subText);
    const seg = await b.alice.req('GET', segs.find((u) => /\.ts(\?|$)/.test(u)));
    assert.equal(seg.status, 200);
    assert.equal(seg.headers.get('content-type'), 'video/mp2t');
  });
  test('没有登录会话（原生播放器没拿到 Cookie 时就是这样）：401，不会悄悄给别的身份的流', async () => {
    await setup({ seed: seedHomeMedia, photos: 'lib-home' });
    const anon = browser(nweb);
    assert.equal((await anon.req('GET', '/api/photos/v1/stream?mode=direct', { headers: { range: 'bytes=0-1' } })).status, 401);
  });
});

describe('3. 视频库的视图', () => {
  test('混合库默认：影片和剧集平铺（竖版海报、年份、剧集还剩几集没看），第一页给总数；文件夹是 view=folders', async () => {
    await setup({ seed: seedLibrary, videos: ['lib-mixed', 'lib-movies'] });
    emby.ud('eu-alice', 'e-1').Played = true;
    const r = await b.alice.req('GET', '/api/videos/library/lib-mixed');
    assert.equal(r.status, 200);
    assert.equal(r.body.view, 'all');
    assert.deepEqual(r.body.items.map((x) => [x.id, x.kind]).sort(), [['x-movie', 'movie'], ['x-series', 'series'], ['x-video', 'video']]);
    assert.equal(r.body.total, 3);
    const mv = r.body.items.find((x) => x.id === 'x-movie');
    assert.equal(mv.poster, '/api/videos/item/x-movie/image/Primary?v=t-x-movie');
    for (const k of ['year', 'played', 'aspect', 'unplayedCount', 'addedAt']) assert.ok(k in mv, k);
    assert.equal((await b.alice.req('GET', '/api/videos/library/lib-mixed?view=folders')).body.view, 'folders');
    const p2 = await b.alice.req('GET', '/api/videos/library/lib-mixed?limit=2');
    assert.equal(p2.body.items.length, 2);
    const p2b = await b.alice.req('GET', `/api/videos/library/lib-mixed?limit=2&cursor=${p2.body.nextCursor}`);
    assert.equal(p2b.body.total, null, '翻页时不再数');
    assert.equal(new Set([...p2.body.items, ...p2b.body.items].map((x) => x.id)).size, 3);
  });
  test('剧集的「还剩几集」来自当前账号的观看记录', async () => {
    await setup({ seed: seedLibrary, videos: ['lib-tv'] });
    emby.ud('eu-alice', 'e-1').Played = true;
    const s = (await b.alice.req('GET', '/api/videos/library/lib-tv')).body.items.find((x) => x.id === 's-1');
    assert.equal(s.unplayedCount, 2);
    assert.equal(s.played, false);
  });
  test('家庭视频默认：所有视频平铺、按拍摄时间最新在前（没有拍摄时间的用文件日期），可换排序；文件夹是 view=folders', async () => {
    await setup({ seed: seedHomeMedia, videos: ['lib-home'] });
    const r = await b.alice.req('GET', '/api/videos/library/lib-home');
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.view, r.body.sort, r.body.order], ['all', 'date', 'desc']);
    assert.deepEqual(r.body.items.map((x) => x.id), ['v1', 'v3', 'v2']);
    assert.equal(r.body.total, 3);
    assert.ok(r.body.items.every((x) => x.thumb && x.durationSec === 60 && x.takenAt));
    assert.deepEqual(await walk('/api/videos/library/lib-home', 1), ['v1', 'v3', 'v2']);
    assert.deepEqual(await walk('/api/videos/library/lib-home?order=asc', 2), ['v2', 'v3', 'v1']);
    assert.deepEqual((await b.alice.req('GET', '/api/videos/library/lib-home?sort=name')).body.items.map((x) => x.id), ['v1', 'v2', 'v3']);
    const f = await b.alice.req('GET', '/api/videos/library/lib-home?view=folders');
    assert.deepEqual(f.body.items.map((x) => x.kind).sort(), ['folder', 'video', 'video', 'video']);
  });
});

// ---- 4. 猜你现在想看 ----
const eid = (n) => `eu-${n}`;
function played(user, id, daysAgo) {
  Object.assign(emby.ud(eid(user), id), { Played: true, PlayCount: 1, LastPlayedDate: new Date(clock - daysAgo * DAY).toISOString() });
}
// 两部在追的剧（最近看过几集、下一集没看）、三部看过的电影、一部全看完的剧、一部看到一半的电影、其余没碰过
function watching() {
  played('alice', 'rs-1-s1e1', 3); played('alice', 'rs-1-s1e2', 1);
  for (const e of [1, 2, 3]) played('alice', `rs-2-s1e${e}`, 2 - e * 0.1);
  for (const id of ['rm-01', 'rm-03', 'rm-10']) played('alice', id, 5);
  for (const e of [1, 2, 3, 4, 5]) played('alice', `rs-3-s1e${e}`, 20);
  Object.assign(emby.ud(eid('alice'), 'rm-08'), { PlaybackPositionTicks: 40 * 60 * 10_000_000, LastPlayedDate: new Date(clock - 0.5 * DAY).toISOString() });
}
const now = async () => {
  const r = await b.alice.req('GET', '/api/videos/reco?surface=home&limit=50');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body.rows.flatMap((x) => x.items); // 第四轮：推荐页按类型分行，这里摊平
};
const bad = (items) => items.filter((x) => ['rm-01', 'rm-03', 'rm-10'].includes(x.id) || x.id === 'rs-3' || x.seriesId === 'rs-3').map((x) => x.id);
// 按播放器的方式在 NWEB 里看完一集 / 一部（Emby 那边不一定跟着标「已看」）。时钟每次只走 1 分钟（像拖着看完），
// 好让推荐的目录缓存（30 分钟）还在——要测的正是「缓存还在时也要立刻反映」。
async function playInNweb(id, minutes) {
  for (let pos = 0; pos <= minutes * 60; pos += 600) {
    const last = pos + 600 > minutes * 60;
    assert.equal((await b.alice.req('POST', `/api/videos/item/${id}/progress`, { json: { positionSec: last ? minutes * 60 : pos, ...(last ? { ended: true } : {}) } })).status, 200);
    clock += 60_000;
  }
  await nweb.app.reco.flush();
}

describe('4. 猜你现在想看', () => {
  test('打头的是看到一半的：继续观看 + 两部在追的剧的下一集；看过的电影、看完的剧不出现', async () => {
    await setup({ seed: (e) => seedRecoLibrary(e, { now: Date.now() }), videos: ['lib-movies', 'lib-tv'] });
    watching();
    const items = await now();
    assert.deepEqual(bad(items), []);
    // 第四轮：看了一半的（rm-08）只在「继续观看」；追剧的下一集在类型行里
    const ids = items.map((x) => x.id);
    assert.ok(!ids.includes('rm-08'), ids.join(' '));
    assert.ok(ids.includes('rs-1-s1e3') && ids.includes('rs-2-s1e4'), ids.join(' '));
  });

  test('几分钟内就反映：在 NWEB 里看完一部电影，下一次打开就不再推它（不等半小时的目录缓存）', async () => {
    await setup({ seed: (e) => seedRecoLibrary(e, { now: Date.now() }), videos: ['lib-movies', 'lib-tv'] });
    watching();
    const before = (await now()).map((x) => x.id);
    const target = before.find((id) => id.startsWith('rm-') && id !== 'rm-08');
    assert.ok(target, before.join(' '));
    await playInNweb(target, 90);
    played('alice', target, 0); // Emby 也标了已看
    clock += 60_000;
    assert.ok(!(await now()).some((x) => x.id === target), `${target} 刚看完还在推`);
  });

  test('在 NWEB 里看完了剧的下一集、Emby 还没跟上：给再下一集，不给刚看完的那集；整部剧看完就不再出现', async () => {
    await setup({ seed: (e) => seedRecoLibrary(e, { now: Date.now() }), videos: ['lib-movies', 'lib-tv'] });
    watching();
    assert.ok((await now()).some((x) => x.id === 'rs-2-s1e4'));
    await playInNweb('rs-2-s1e4', 24); // Emby 的 UserData 没变（比如上报「结束」失败了）
    const after = await now();
    assert.ok(!after.some((x) => x.id === 'rs-2-s1e4'), '刚看完的那集还在');
    assert.ok(after.some((x) => x.id === 'rs-2-s1e5'), after.map((x) => x.id).join(' '));
    await playInNweb('rs-2-s1e5', 24);
    await playInNweb('rs-2-s1e6', 24);
    const done = await now();
    assert.ok(!done.some((x) => x.id === 'rs-2' || x.seriesId === 'rs-2'), done.map((x) => x.id).join(' '));
  });

  test('换绑到另一个 Emby 账号后马上按新账号的观看记录补（不等 6 小时）', async () => {
    await setup({ seed: (e) => seedRecoLibrary(e, { now: Date.now() }), videos: ['lib-movies', 'lib-tv'] });
    await now(); // 用 alice 补过一次
    played('alicetv', 'rm-05', 1);
    assert.equal((await b.alice.req('PUT', '/api/emby/binding', { json: { username: 'alicetv', password: 'emby-alicetv-secret-pw' } })).status, 200);
    const items = await now();
    assert.ok(!items.some((x) => x.id === 'rm-05'));
    assert.ok(nweb.app.reco._store.events(aliceId).some((e) => e.itemId === 'rm-05' && e.source === 'emby'));
  });
});
