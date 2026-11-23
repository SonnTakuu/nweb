// 0.6.29 videofix 第四轮：推荐页按类型分行（替换「猜你现在想看」「为你推荐」两行）；「最新 · 库名」不放看过的。产品决定。
// 口味很清楚的一个人：最近 12 次观看 = 8 集综艺、3 集古装、1 部动画电影。
// 目录里有这几个类型，也有不相干的（科幻、纪录片）、很宽的「剧情」（大半条目都带）、没有类型的电影、一部全看完的古装剧、
// 喜欢的类型里已经看过的电影、看了一半的电影（只该在「继续观看」里）、一个家庭视频库（没有类型）。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const DAY = 86400_000;
const T = (min) => min * 60 * 10_000_000;
let emby, nweb, clock;
const b = {};

function seedTaste(e, { genres = true } = {}) {
  e.addLib({ id: 'lib-movies', name: '电影', type: 'movies' });
  e.addLib({ id: 'lib-tv', name: '剧集', type: 'tvshows' });
  e.addLib({ id: 'lib-home', name: '家里', type: 'homevideos' });
  const G = (list) => (genres ? { Genres: list } : {});
  const at = (d) => new Date(clock - d * DAY).toISOString();
  const series = (id, name, gs, eps) => {
    e.addItem({ Id: id, Name: name, Type: 'Series', IsFolder: true, ParentId: 'lib-tv', ...G(gs), DateCreated: at(100) });
    e.addItem({ Id: `${id}-s1`, Name: 'Season 1', Type: 'Season', IsFolder: true, ParentId: id, IndexNumber: 1, SeriesId: id, SeriesName: name });
    for (let n = 1; n <= eps; n++) {
      e.addItem({ Id: `${id}-e${n}`, Name: `${name} ${n}`, Type: 'Episode', MediaType: 'Video', ParentId: `${id}-s1`, SeasonId: `${id}-s1`, SeriesId: id, SeriesName: name,
        ParentIndexNumber: 1, IndexNumber: n, RunTimeTicks: T(45), Container: 'mp4', DateCreated: at(90 - n) });
    }
  };
  series('vs-1', '综艺甲', ['综艺'], 10); series('vs-2', '综艺乙', ['综艺'], 6); series('vs-3', '综艺丙', ['综艺'], 4); series('vs-4', '综艺丁', ['综艺'], 4);
  series('cs-1', '古装甲', ['古装', '剧情'], 5); series('cs-2', '古装乙', ['古装/剧情'], 5); series('cs-3', '古装丙', ['古装'], 3); series('cs-done', '古装完', ['古装'], 2);
  const movie = (id, gs, d = 50) => e.addItem({ Id: id, Name: id, Type: 'Movie', MediaType: 'Video', ParentId: 'lib-movies', ...G(gs), RunTimeTicks: T(100), Container: 'mp4', DateCreated: at(d), CommunityRating: 7 });
  for (let i = 1; i <= 4; i++) movie(`m-sf${i}`, ['科幻', '剧情'], 10 + i);
  for (let i = 1; i <= 3; i++) movie(`m-doc${i}`, ['纪录片', '剧情'], 20 + i);
  for (let i = 1; i <= 8; i++) movie(`m-dr${i}`, ['剧情'], 30 + i);
  movie('m-var1', ['综艺']); movie('m-cos1', ['古装']); movie('m-cos2', ['古装']);
  movie('m-ani', ['动画']); for (let i = 2; i <= 4; i++) movie(`m-ani${i}`, ['动画'], 40 + i);
  for (let i = 1; i <= 3; i++) movie(`m-nog${i}`, [], 5 + i);
  for (let i = 1; i <= 3; i++) e.addItem({ Id: `h-${i}`, Name: `VID_${i}.MOV`, Type: 'Video', MediaType: 'Video', ParentId: 'lib-home', RunTimeTicks: T(1), DateCreated: at(i) });
}

function played(user, id, daysAgo) {
  Object.assign(emby.ud(`eu-${user}`, id), { Played: true, PlayCount: 1, LastPlayedDate: new Date(clock - daysAgo * DAY).toISOString() });
}
function taste(user = 'alice') {
  for (let n = 1; n <= 5; n++) played(user, `vs-1-e${n}`, 6 - n);       // 8 集综艺
  for (let n = 1; n <= 3; n++) played(user, `vs-2-e${n}`, 4 - n);
  played(user, 'cs-1-e1', 3); played(user, 'cs-done-e1', 8); played(user, 'cs-done-e2', 7); // 3 集古装（古装完 = 全看完）
  played(user, 'm-ani', 2);                                              // 1 部动画
  played(user, 'm-var1', 40); played(user, 'm-cos1', 40);                // 喜欢的类型里早就看过的电影（不在 30 天里）
  played(user, 'h-1', 1);                                                 // 一个看过的家庭视频
  Object.assign(emby.ud(`eu-${user}`, 'm-sf1'), { PlaybackPositionTicks: T(30), LastPlayedDate: new Date(clock - DAY).toISOString() }); // 看了一半
}
const WATCHED = new Set(['vs-1-e1', 'vs-1-e2', 'vs-1-e3', 'vs-1-e4', 'vs-1-e5', 'vs-2-e1', 'vs-2-e2', 'vs-2-e3', 'cs-1-e1', 'cs-done', 'cs-done-e1', 'cs-done-e2', 'm-ani', 'm-var1', 'm-cos1', 'h-1']);

async function setup({ genres = true } = {}) {
  clock = Date.now();
  emby = await startEmbyDouble();
  seedTaste(emby, { genres });
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  for (const u of ['alice', 'bob']) emby.addUser({ name: u, pw: `emby-${u}-secret-pw` });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), now: () => clock });
  await nweb.addUser({ username: 'boss', password: 'admin-nweb-password', role: 'admin' });
  b.boss = browser(nweb);
  await b.boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'admin-nweb-password' } });
  assert.equal((await b.boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-movies', 'lib-tv', 'lib-home'].map((id) => ({ id })) } })).status, 200);
  for (const u of ['alice', 'bob']) {
    await nweb.addUser({ username: u, password: `${u}-nweb-password` });
    b[u] = browser(nweb);
    assert.equal((await b[u].req('POST', '/api/auth/signin', { json: { username: u, password: `${u}-nweb-password` } })).status, 200);
    assert.equal((await b[u].req('PUT', '/api/emby/binding', { json: { username: u, password: `emby-${u}-secret-pw` } })).status, 200);
  }
}

afterEach(async () => {
  try { await nweb?.app.reco.flush(); } catch {}
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close();
});

const rows = async (who = 'alice') => {
  const r = await b[who].req('GET', '/api/videos/reco?surface=home');
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.items, undefined, 'home 只给 rows');
  return r.body.rows;
};
const seriesOf = (id) => emby.state.items.get(id)?.SeriesId;
const isWatched = (x) => WATCHED.has(x.id) || WATCHED.has(x.seriesId ?? '') || (x.kind === 'series' && x.id === 'cs-done');

describe('4. 推荐页按类型分行', () => {
  test('行和顺序：综艺、古装、动画（看得越多越靠前）；「剧情」太宽不成行；每行只有没看过的；行与行不重复；不含看了一半的和家庭视频', async () => {
    await setup();
    taste();
    const R = await rows();
    assert.deepEqual(R.map((r) => [r.key, r.kind, r.title]), [['genre:综艺', 'genre', '综艺'], ['genre:古装', 'genre', '古装'], ['genre:动画', 'genre', '动画']]);
    const all = R.flatMap((r) => r.items);
    assert.deepEqual(all.filter(isWatched).map((x) => x.id), [], '有看过的');
    assert.equal(new Set(all.map((x) => x.id)).size, all.length, '行与行之间重复了');
    assert.ok(!all.some((x) => x.id === 'm-sf1'), '看了一半的只在「继续观看」');
    assert.ok(!all.some((x) => x.id.startsWith('h-') || x.id.startsWith('m-nog')), '没有类型的不进类型行');
    // 在追的综艺给下一集；剧本身不重复出现
    const variety = R[0].items.map((x) => x.id);
    assert.ok(variety.includes('vs-1-e6') && variety.includes('vs-2-e4'), variety.join(' '));
    assert.ok(!variety.includes('vs-1') && !variety.includes('vs-2'));
    assert.ok(R.every((r) => r.items.length >= 3 && r.items.length <= 20));
    assert.ok(R[1].items.every((x) => !seriesOf(x.id) || seriesOf(x.id) !== 'cs-done'));
  });

  test('稳定：连着打开两次（第二次绕过 10 分钟的结果缓存）行和顺序完全一样', async () => {
    await setup();
    taste();
    const a = await rows();
    clock += 11 * 60_000;
    const c = await rows();
    const shape = (R) => R.map((r) => [r.key, r.items.map((x) => x.id)]);
    assert.deepEqual(shape(c), shape(a));
  });

  test('看得太少（最近只看过 1 个）→ 只有一行「为你推荐」，不是空的', async () => {
    await setup();
    played('bob', 'm-ani', 1);
    const R = await rows('bob');
    assert.deepEqual(R.map((r) => r.key), ['fallback']);
    assert.equal(R[0].title, null);
    assert.ok(R[0].items.length > 0);
  });

  test('条目都没有类型 → 只有一行「为你推荐」', async () => {
    await setup({ genres: false });
    taste();
    const R = await rows();
    assert.deepEqual(R.map((r) => r.key), ['fallback']);
    assert.ok(R[0].items.length > 0);
    assert.deepEqual(R[0].items.filter(isWatched).map((x) => x.id), []);
  });

  test('「猜你现在想看」取消了：surface=now 是 400', async () => {
    await setup();
    assert.equal((await b.alice.req('GET', '/api/videos/reco?surface=now')).status, 400);
  });
});

describe('4. 「最新 · 库名」不放看过的', () => {
  test('电影、剧集、家庭视频各一行：看过的电影、看过的单集、看过的家庭视频都不在；看了一半的留着；仍按最新在前', async () => {
    await setup();
    taste();
    const h = (await b.alice.req('GET', '/api/videos/home')).body;
    assert.equal(h.layout, 'rows');
    const row = (id) => h.latest.find((x) => x.libraryId === id).items.map((x) => x.id);
    const movies = row('lib-movies');
    assert.ok(movies.length > 0);
    for (const id of ['m-ani', 'm-var1', 'm-cos1']) assert.ok(!movies.includes(id), id);
    assert.ok(movies.includes('m-sf1'), '看了一半的留着');
    const tv = row('lib-tv');
    assert.deepEqual(tv.filter((id) => WATCHED.has(id)), []);
    assert.ok(tv.length > 0);
    assert.deepEqual(row('lib-home'), ['h-2', 'h-3']);
  });
});
