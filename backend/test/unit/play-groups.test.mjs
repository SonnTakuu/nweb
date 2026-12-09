// T-119 播放小组：建组、选人面板（孩子看不到的片在「现在加不了」）、共用进度（每集最新、看完不回退、不到 30 秒不算、
// 跨季接下一集）、首页「继续观看」的小组卡、并入在 Emby（电视）上看的、管理员开关、移人 / 解散、不在小组的人行为不变。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble } from './emby-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

const T = (sec) => sec * 10_000_000;
let emby, nweb, clock;
const b = {};
const uid = {};

function seed(e) {
  e.addLib({ id: 'lib-tv', name: '剧集', type: 'tvshows' });
  e.addLib({ id: 'lib-mixed', name: '混合', type: 'mixed' });
  e.addItem({ Id: 'sr', Name: '小城故事', Type: 'Series', IsFolder: true, ParentId: 'lib-tv', DateCreated: '2026-01-01T00:00:00Z' });
  for (const s of [1, 2]) {
    e.addItem({ Id: `sr-s${s}`, Name: `Season ${s}`, Type: 'Season', IsFolder: true, ParentId: 'sr', IndexNumber: s, SeriesId: 'sr', SeriesName: '小城故事' });
    for (let n = 1; n <= (s === 1 ? 3 : 2); n++) {
      e.addItem({ Id: `sr-s${s}e${n}`, Name: `第${n}集`, Type: 'Episode', MediaType: 'Video', ParentId: `sr-s${s}`, SeasonId: `sr-s${s}`, SeriesId: 'sr', SeriesName: '小城故事',
        ParentIndexNumber: s, IndexNumber: n, RunTimeTicks: T(600), Container: 'mp4', DateCreated: '2026-01-02T00:00:00Z' });
    }
  }
  e.addItem({ Id: 'mv', Name: '冰雪', Type: 'Movie', MediaType: 'Video', ParentId: 'lib-mixed', RunTimeTicks: T(5400), Container: 'mp4', DateCreated: '2026-01-03T00:00:00Z' });
}

async function setup() {
  clock = Date.now();
  emby = await startEmbyDouble();
  seed(emby);
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  for (const u of ['alice', 'bob', 'carol']) emby.addUser({ name: u, pw: `emby-${u}-secret-pw` });
  emby.addUser({ name: 'kid', pw: 'emby-kid-secret-pw', libs: ['lib-tv'] });
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), now: () => clock });
  await nweb.addUser({ username: 'boss', password: 'admin-nweb-password', role: 'admin' });
  b.boss = browser(nweb);
  await b.boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'admin-nweb-password' } });
  assert.equal((await b.boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-tv', 'lib-mixed'].map((id) => ({ id })) } })).status, 200);
  for (const u of ['alice', 'bob', 'carol', 'kid']) {
    const made = await nweb.addUser({ username: u, password: `${u}-nweb-password` });
    uid[u] = made?.id ?? nweb.store.users.getAuth(u).id;
    b[u] = browser(nweb);
    assert.equal((await b[u].req('POST', '/api/auth/signin', { json: { username: u, password: `${u}-nweb-password` } })).status, 200);
    assert.equal((await b[u].req('PUT', '/api/emby/binding', { json: { username: u, password: `emby-${u}-secret-pw` } })).status, 200);
  }
}
const setSwitch = async (on) => assert.equal((await b.boss.req('PUT', '/api/admin/instance/nweb', { json: { playGroups: on } })).status, 200);
const ud = (u, id) => emby.ud(`eu-${u}`, id);
// 一次「播放」：开始 → 每 10 秒报一次进度 → 最后暂停或结束。sec 为真实播了多少秒（时钟跟着走）。
async function play(u, id, { from = 0, sec = 40, ended = false, paused = true } = {}) {
  let pos = from;
  assert.equal((await b[u].req('POST', `/api/videos/item/${id}/progress`, { json: { positionSec: pos } })).status, 200);
  for (let t = 0; t < sec; t += 10) {
    clock += 10_000; pos += 10;
    await b[u].req('POST', `/api/videos/item/${id}/progress`, { json: { positionSec: pos } });
  }
  const body = ended ? { positionSec: 600, ended: true } : { positionSec: pos, paused };
  const r = await b[u].req('POST', `/api/videos/item/${id}/progress`, { json: body });
  assert.equal(r.status, 200);
  return pos;
}

afterEach(async () => {
  try { await nweb?.app.reco.flush(); } catch {}
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close?.();
});

describe('T-119 播放小组', () => {
  test('开关：默认关（没有品牌开关）→ 接口 404；管理员打开后可用；关掉后不再同步', async () => {
    await setup();
    assert.equal((await b.alice.req('GET', '/api/videos/item/sr/group')).status, 404);
    await setSwitch(true);
    const g = await b.alice.req('GET', '/api/videos/item/sr-s1e2/group');
    assert.equal(g.status, 200);
    assert.equal(g.body.titleId, 'sr');
    assert.equal(g.body.group, null);
    assert.equal((await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob] } })).status, 200);
    await setSwitch(false);
    assert.equal((await b.alice.req('GET', '/api/videos/item/sr/group')).status, 404);
    await play('alice', 'sr-s1e1', { sec: 60 });
    assert.equal(ud('bob', 'sr-s1e1').PlaybackPositionTicks, 0, '关着时不同步给 bob');
    await setSwitch(true);
    const again = await b.alice.req('GET', '/api/videos/item/sr/group');
    assert.equal(again.body.group.members.length, 2, '再打开时小组还在');
  });

  test('选人面板：孩子看不到的电影在「现在加不了」（no_access），服务端也拒绝加；看得到的剧可以加', async () => {
    await setup();
    await setSwitch(true);
    const c = await b.alice.req('GET', '/api/videos/item/mv/group/candidates');
    assert.equal(c.status, 200);
    const kid = c.body.items.find((x) => x.id === uid.kid);
    assert.equal(kid.reason, 'no_access');
    assert.equal(c.body.items.find((x) => x.id === uid.bob).reason, null);
    assert.equal(c.body.items.some((x) => x.username === 'boss'), true, '管理员没绑 Emby → not_bound');
    assert.equal(c.body.items.find((x) => x.username === 'boss').reason, 'not_bound');
    const bad = await b.alice.req('POST', '/api/videos/item/mv/group', { json: { add: [uid.kid] } });
    assert.equal(bad.status, 409);
    assert.equal(bad.body.code ?? bad.body.error?.code, 'cannot_add_no_access');
    assert.equal(ud('kid', 'mv').PlaybackPositionTicks, 0, '孩子的记录没被写');
    const ok = await b.alice.req('GET', '/api/videos/item/sr/group/candidates');
    assert.equal(ok.body.items.find((x) => x.id === uid.kid).reason, null);
  });

  test('共用进度：A 建组加 B（B 收到通知）→ A 播第 1 季末集停下 → B 的记录与首页小组卡一致；A 看完 → B 首页接第 2 季第 1 集', async () => {
    await setup();
    await setSwitch(true);
    const made = await b.alice.req('POST', '/api/videos/item/sr-s1e3/group', { json: { add: [uid.bob] } });
    assert.equal(made.status, 200);
    assert.deepEqual(made.body.group.members.map((m) => m.id).sort(), [uid.alice, uid.bob].sort());
    const inbox = await b.bob.req('GET', '/api/inbox');
    const note = (inbox.body.items ?? inbox.body.notifications ?? []).find((n) => n.system?.kind === 'playgroup_added');
    assert.ok(note, 'bob 的收件箱有「被加进小组」');
    assert.match(note.system.title, /小城故事/);

    const pos = await play('alice', 'sr-s1e3', { from: 300, sec: 40 });
    assert.equal(ud('bob', 'sr-s1e3').PlaybackPositionTicks, T(pos), 'bob 的 Emby 记录写成 A 的位置');
    assert.equal(ud('alice', 'sr-s1e3').PlaybackPositionTicks, T(pos));
    const home = await b.bob.req('GET', '/api/videos/home');
    const card = home.body.resume.find((x) => x.group);
    assert.ok(card, 'bob 首页继续观看有小组卡');
    assert.equal(card.id, 'sr-s1e3');
    assert.equal(card.positionSec, pos);
    assert.equal(card.group.members, 2);
    assert.equal(card.group.by.id, uid.alice);
    assert.equal(home.body.resume.filter((x) => x.seriesId === 'sr').length, 1, '同一部剧只一张');

    await play('alice', 'sr-s1e3', { from: pos, sec: 40, ended: true });
    assert.equal(ud('bob', 'sr-s1e3').Played, true, '看完同步给 bob');
    const home2 = await b.bob.req('GET', '/api/videos/home');
    const next = home2.body.resume.find((x) => x.group);
    assert.equal(next.id, 'sr-s2e1', '跨季接下一集');
    assert.equal(next.positionSec, 0);
    const series = await b.bob.req('GET', '/api/videos/series/sr');
    assert.equal(series.body.group.target.itemId, 'sr-s2e1');
    assert.equal(series.body.seasons[0].episodes[2].played, true);
  });

  test('规则：不到 30 秒不算；看完的不被改回没看；每集各留最新；正在播的人那一集不被写', async () => {
    await setup();
    await setSwitch(true);
    await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob] } });
    await play('alice', 'sr-s1e1', { sec: 40, ended: true });
    assert.equal(ud('bob', 'sr-s1e1').Played, true);
    // 不到 30 秒
    await play('bob', 'sr-s1e2', { sec: 20 });
    assert.equal(ud('alice', 'sr-s1e2').PlaybackPositionTicks, 0, '20 秒不算');
    let g = (await b.alice.req('GET', '/api/videos/item/sr/group')).body.group;
    assert.equal(g.last.itemId, 'sr-s1e1');
    // 倒回去重看第 1 集到 100 秒：进度跟过去，但「已看完」不回退
    await play('bob', 'sr-s1e1', { sec: 40, from: 60 });
    assert.equal(ud('alice', 'sr-s1e1').Played, true, '已看完不被改回没看');
    assert.equal(ud('alice', 'sr-s1e1').PlaybackPositionTicks, T(100));
    g = (await b.alice.req('GET', '/api/videos/item/sr/group')).body.group;
    assert.equal(g.last.itemId, 'sr-s1e1');
    assert.equal(g.last.by.id, uid.bob);
    // bob 正在播第 2 集（没暂停）时，alice 播完第 2 集：bob 那一集不被写
    await b.bob.req('POST', '/api/videos/item/sr-s1e2/progress', { json: { positionSec: 5 } });
    clock += 10_000;
    await b.bob.req('POST', '/api/videos/item/sr-s1e2/progress', { json: { positionSec: 15 } });
    const before = { ...ud('bob', 'sr-s1e2') };
    await play('alice', 'sr-s1e2', { sec: 40, from: 100, paused: true });
    assert.equal(ud('bob', 'sr-s1e2').PlaybackPositionTicks, before.PlaybackPositionTicks, '正在播的不被打断');
  });

  test('在 Emby（电视）上看的：成员下次打开时并进小组，并写给其他人', async () => {
    await setup();
    await setSwitch(true);
    await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob] } });
    clock += 60_000;
    // bob 在电视上用 Emby 看第 2 季第 2 集到 4 分钟（直接是 Emby 自己的记录）
    Object.assign(ud('bob', 'sr-s2e2'), { PlaybackPositionTicks: T(240), LastPlayedDate: new Date(clock + 120_000).toISOString() });
    clock += 180_000;
    const g = (await b.alice.req('GET', '/api/videos/item/sr/group')).body.group;
    assert.equal(g.last.itemId, 'sr-s2e2');
    assert.equal(g.last.by.id, uid.bob);
    assert.equal(g.target.itemId, 'sr-s2e2');
    assert.equal(ud('alice', 'sr-s2e2').PlaybackPositionTicks, T(240), '并进后写给 alice');
  });

  test('关掉功能后：剧详情的「继续播放」和首页「继续观看」取同一来源（自己的进度），同一集同一时间；打开后照旧用小组进度', async () => {
    await setup();
    await setSwitch(true);
    await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob] } });
    await play('alice', 'sr-s1e3', { sec: 40, ended: true });
    const pos = await play('alice', 'sr-s2e1', { from: 200, sec: 40 });
    assert.equal(ud('bob', 'sr-s2e1').PlaybackPositionTicks, T(pos), '小组进度已写进 bob 自己的记录');
    const on = await b.bob.req('GET', '/api/videos/series/sr');
    assert.equal(on.body.group.target.itemId, 'sr-s2e1', '打开时用小组进度');
    assert.equal(on.body.resume, undefined, '打开且在小组里时不另给自己的进度');

    await setSwitch(false);
    const home = await b.bob.req('GET', '/api/videos/home');
    const card = home.body.resume.find((x) => x.seriesId === 'sr');
    assert.ok(card, 'bob 首页继续观看有这部剧');
    assert.equal(card.group, undefined, '关掉后不是小组卡');
    const series = await b.bob.req('GET', '/api/videos/series/sr');
    assert.equal(series.status, 200);
    assert.equal(series.body.group, undefined);
    assert.equal(series.body.seasons[0].episodes[0].played, false, 'bob 第 1 季第 1 集没看过（原来按钮会落到这里）');
    assert.deepEqual(series.body.resume, { itemId: card.id, season: card.season, episode: card.episode, positionSec: card.positionSec }, '剧详情和首页同一集同一时间');
    assert.equal(series.body.resume.itemId, 'sr-s2e1');
    assert.equal(series.body.resume.positionSec, pos);

    // carol 从没看过：没有 resume，前端照旧取本季第一集
    const fresh = await b.carol.req('GET', '/api/videos/series/sr');
    assert.equal(fresh.body.resume, undefined);
  });

  test('自己进度≠小组进度时：开播位置（条目详情）取小组进度，和首页小组卡、剧详情按钮写的同一处；关掉后回到自己的', async () => {
    await setup();
    await setSwitch(true);
    await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob] } });
    await play('alice', 'sr-s1e3', { sec: 40, ended: true });
    const pos = await play('alice', 'sr-s2e1', { from: 200, sec: 40 });
    // bob 自己往后多看了 20 秒（不到 30 秒，不记进小组）：他自己的 Emby 记录比小组靠后
    const own = await play('bob', 'sr-s2e1', { from: pos, sec: 20 });
    assert.equal(ud('bob', 'sr-s2e1').PlaybackPositionTicks, T(own));
    assert.ok(own > pos);
    const series = (await b.bob.req('GET', '/api/videos/series/sr')).body;
    assert.equal(series.group.target.itemId, 'sr-s2e1');
    assert.equal(series.group.target.positionSec, pos, '剧详情按钮写小组进度');
    const card = (await b.bob.req('GET', '/api/videos/home')).body.resume.find((x) => x.group);
    assert.equal(card.positionSec, pos, '首页小组卡写小组进度');
    const item = (await b.bob.req('GET', '/api/videos/item/sr-s2e1')).body;
    assert.equal(item.positionSec, pos, '点下去从小组进度开播，不是自己的');
    assert.equal(item.played, false);
    // 看完一集 → 小组指向下一集开头；bob 自己在下一集有零碎进度，也从开头开
    await play('alice', 'sr-s2e1', { from: pos, sec: 40, ended: true });
    await play('bob', 'sr-s2e2', { from: 100, sec: 20 });
    assert.equal(ud('bob', 'sr-s2e2').PlaybackPositionTicks, T(120));
    const tg = (await b.bob.req('GET', '/api/videos/series/sr')).body.group.target;
    assert.deepEqual([tg.itemId, tg.positionSec], ['sr-s2e2', 0]);
    assert.equal((await b.bob.req('GET', '/api/videos/item/sr-s2e2')).body.positionSec, 0, '下一集从开头');
    // 关掉功能：按自己的进度（不动）
    await setSwitch(false);
    assert.equal((await b.bob.req('GET', '/api/videos/item/sr-s2e2')).body.positionSec, 120);
  });

  test('重启后：NWEB 自己报给 Emby 的进度仍认得出（存在库里），不当成电视上看的并进小组；真从别的设备看的照常并', async () => {
    await setup();
    await setSwitch(true);
    await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob] } });
    await play('alice', 'sr-s1e3', { sec: 40, ended: true });
    const pos = await play('alice', 'sr-s2e1', { from: 200, sec: 40 });
    // bob 在 NWEB 里自己往后多看了 20 秒（不到 30 秒，不记进小组）：他自己的 Emby 记录比小组靠后。
    clock += 10_000;
    const own = await play('bob', 'sr-s2e1', { from: pos, sec: 20 });
    assert.ok(own > pos);
    // 替身 Emby 用真实时钟记 LastPlayedDate；改成 NWEB 上报那一刻（真 Emby 与 NWEB 同一时钟）。
    Object.assign(ud('bob', 'sr-s2e1'), { LastPlayedDate: new Date(clock).toISOString() });
    // 同类：bob 在 NWEB 里把小组还没有的一集拖到片尾（不到 30 秒；Emby 按 90% 记成看完）。
    clock += 10_000;
    await play('bob', 'sr-s1e1', { from: 560, sec: 20 });
    Object.assign(ud('bob', 'sr-s1e1'), { Played: true, PlaybackPositionTicks: 0, LastPlayedDate: new Date(clock).toISOString() });
    assert.ok(nweb.db.prepare('SELECT at FROM nweb_play_group_own_report WHERE user_id = ? AND item_id = ?').get(uid.bob, 'sr-s2e1'), '自己报的记在库里');
    // 模拟容器重启：清掉内存（重新建 app），库保留。
    clock += 60_000;
    nweb.reopen();
    const g = (await b.alice.req('GET', '/api/videos/item/sr/group')).body.group;
    assert.equal(g.last.itemId, 'sr-s2e1');
    assert.equal(g.last.by.id, uid.alice, '小组进度还是 alice 的，没被 bob 自己报的那条顶掉');
    assert.equal(g.target.positionSec, pos, '小组进度不变');
    assert.equal((await b.bob.req('GET', '/api/videos/item/sr-s2e1')).body.positionSec, pos, 'bob 开播位置仍是小组进度');
    assert.ok(!nweb.store.playGroups.episodes(nweb.store.playGroups.forUser(uid.alice, 'sr').id).some((e) => e.itemId === 'sr-s1e1'), '自己拖到片尾的那集没并进小组');
    // 之后 bob 真在电视上看第 2 季第 1 集到 7 分钟：照常并进小组。
    clock += 60_000;
    Object.assign(ud('bob', 'sr-s2e1'), { PlaybackPositionTicks: T(420), LastPlayedDate: new Date(clock).toISOString() });
    clock += 30_000;
    const g2 = (await b.alice.req('GET', '/api/videos/item/sr/group')).body.group;
    assert.equal(g2.last.by.id, uid.bob, '电视上看的并进来');
    assert.equal(g2.target.positionSec, 420);
    assert.equal(ud('alice', 'sr-s2e1').PlaybackPositionTicks, T(420), '并进后写给 alice');
    // 解散时这组各集上的记号清掉
    assert.equal((await b.bob.req('DELETE', `/api/videos/item/sr/group/members/${uid.bob}`)).body.dissolved, true);
    assert.equal(nweb.db.prepare(`SELECT COUNT(*) AS n FROM nweb_play_group_own_report WHERE item_id IN ('sr-s1e3', 'sr-s2e1')`).get().n, 0);
  });

  test('移人与解散；不在小组的人进度行为不变', async () => {
    await setup();
    await setSwitch(true);
    await b.alice.req('POST', '/api/videos/item/sr/group', { json: { add: [uid.bob, uid.kid] } });
    const r1 = await b.alice.req('DELETE', `/api/videos/item/sr/group/members/${uid.kid}`);
    assert.equal(r1.status, 200);
    assert.equal(r1.body.group.members.length, 2);
    const kidInbox = await b.kid.req('GET', '/api/inbox');
    assert.ok((kidInbox.body.items ?? []).some((n) => n.system?.kind === 'playgroup_removed'));
    const r2 = await b.bob.req('DELETE', `/api/videos/item/sr/group/members/${uid.bob}`);
    assert.equal(r2.body.dissolved, true);
    assert.equal(r2.body.group, null);
    // carol 从没进过小组：进度照旧只记在她自己名下
    const writes = emby.state.requests.length;
    await play('carol', 'sr-s1e1', { sec: 40 });
    assert.equal(ud('carol', 'sr-s1e1').PlaybackPositionTicks, T(40));
    assert.equal(ud('alice', 'sr-s1e1').PlaybackPositionTicks, 0);
    assert.ok(!emby.state.requests.slice(writes).some((q) => /\/UserData$/.test(q.path)), '没有替别人写记录');
  });
});
