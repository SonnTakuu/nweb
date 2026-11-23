// 视频推荐（R1，16-视频推荐-设计.md）：NWeb（真代码）↔ Emby 替身（带 TMDB 风格元数据的影库，见 reco-fixtures.mjs）。
// 观看记录从播放器原有的进度上报汇总；从 Emby 补记录；推荐 / 相似 / 离线片单；不感兴趣；每人的开关；Sora 的读写口；管理员只见汇总。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble } from './emby-double.mjs';
import { seedRecoLibrary } from './reco-fixtures.mjs';
import { makeNweb, browser, leaves } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { localTime } from '../../src/reco/model.mjs';

const PW = { boss: 'admin-nweb-password', alice: 'alice-nweb-password', bob: 'bob-nweb-password', carol: 'carol-nweb-password' };
const TOKEN = 'sora-agent-token-0123456789abcdef';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15';
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
const DAY = 86400_000;

let emby, nweb, clock, b, ids;

async function setup({ agent = false } = {}) {
  clock = Date.now();
  emby = await startEmbyDouble();
  seedRecoLibrary(emby, { now: clock });
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-secret-pw', admin: true });
  emby.addUser({ name: 'alice', pw: 'emby-alice-secret-pw', libs: ['lib-movies', 'lib-tv'] });
  emby.addUser({ name: 'bob', pw: 'emby-bob-secret-pw', libs: ['lib-movies', 'lib-tv'] });
  nweb = makeNweb({
    media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), now: () => clock,
    ...(agent ? { chat: { ...DEFAULT_CHAT_CONFIG, agentTokens: [TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } } } : {}),
  });
  await nweb.addUser({ username: 'boss', password: PW.boss, role: 'admin' });
  for (const u of ['alice', 'bob', 'carol']) await nweb.addUser({ username: u, password: PW[u] });
  b = {};
  ids = {};
  for (const u of ['boss', 'alice', 'bob', 'carol']) {
    b[u] = browser(nweb);
    const r = await b[u].req('POST', '/api/auth/signin', { json: { username: u, password: PW[u] } });
    assert.equal(r.status, 200);
    ids[u] = r.body.user?.id ?? r.body.id;
  }
  assert.equal((await b.boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-secret-pw' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-movies', 'lib-tv', 'lib-secret'].map((id) => ({ id })) } })).status, 200);
  assert.equal((await b.alice.req('PUT', '/api/emby/binding', { json: { username: 'alice', password: 'emby-alice-secret-pw' } })).status, 200);
  assert.equal((await b.bob.req('PUT', '/api/emby/binding', { json: { username: 'bob', password: 'emby-bob-secret-pw' } })).status, 200);
  assert.equal((await b.boss.req('PUT', '/api/admin/instance/reco', { json: { recoTimeZone: 'Asia/Tokyo' } })).status, 200);
}

afterEach(async () => {
  try { await nweb?.app.reco.flush(); } catch {}
  nweb?.app.hub.stop();
  nweb?.cleanup();
  await emby?.close();
});

const eid = (name) => `eu-${name}`;
// 按播放器的方式上报进度：每 step 秒报一次（时钟同步前进），最后一次带 ended；看完后像 Emby 一样标「已看」并记最后播放时间
async function play(who, itemId, { from = 0, to, step = 600, ended = true, ua = MAC, tz, screen, playMethod } = {}) {
  const marks = [];
  for (let pos = from; pos < to; pos += step) marks.push(pos);
  marks.push(to);
  for (let i = 0; i < marks.length; i++) {
    const pos = marks[i];
    const last = i === marks.length - 1;
    const json = { positionSec: pos, ...(ended && last ? { ended: true } : {}), ...(tz !== undefined ? { tzOffsetMin: tz } : {}), ...(screen ? { screen } : {}), ...(playMethod ? { playMethod } : {}) };
    const r = await b[who].req('POST', `/api/videos/item/${itemId}/progress`, { json, headers: { 'user-agent': ua } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    if (!last) clock += (marks[i + 1] - pos) * 1000;
  }
  await nweb.app.reco.flush();
  const d = emby.ud(eid(who), itemId);
  if (ended) d.Played = true;
  d.PlayCount = (d.PlayCount ?? 0) + 1;
  d.LastPlayedDate = new Date(clock).toISOString();
  nweb.app.media.clearCaches();
  clock += 3600_000;
}
const events = (who) => nweb.app.reco._store.events(ids[who]);
const reco = async (who, q = '') => {
  const r = await b[who].req('GET', `/api/videos/reco${q}`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // 第四轮起 surface=home 给的是按类型分的几行（rows）：这里摊平成一列，看「出现没有」
  if (r.body.rows) r.body.items = r.body.rows.flatMap((x) => x.items);
  return r.body;
};

describe('记录观看（从播放器原有的进度上报汇总，前端不用改）', () => {
  test('看完一部：一行记录（看了多久、完成度、设备、本地几点）；只点开看一眼不算；关掉「用我的记录」后不再记', async () => {
    await setup();
    await play('alice', 'rm-03', { to: 117 * 60, ua: IPHONE, tz: -540 });
    const [e] = events('alice');
    assert.equal(e.itemId, 'rm-03');
    assert.equal(e.source, 'nweb');
    assert.equal(e.completion, 1);
    assert.equal(e.watchedSec, 117 * 60);
    assert.equal(e.device, 'phone');
    assert.equal(e.hour, new Date(e.startedAt + 540 * 60_000).getUTCHours());
    // 只看了 10 秒
    await play('alice', 'rm-04', { to: 10, step: 10, ended: false });
    assert.equal(events('alice').length, 1);
    // 看了一半就走开：30 分钟没有上报后收尾，完成度按看到的最远位置
    await play('alice', 'rm-05', { to: 56 * 60, step: 600, ended: false });
    clock += 31 * 60_000;
    await b.alice.req('POST', '/api/videos/item/rm-06/progress', { json: { positionSec: 0 } }); // 下一次上报时顺手收尾
    await nweb.app.reco.flush();
    const half = events('alice').find((x) => x.itemId === 'rm-05');
    assert.ok(half && half.completion > 0.45 && half.completion < 0.55, JSON.stringify(half));
    assert.equal(half.hour, localTime(half.startedAt, 'Asia/Tokyo').hour, '没报 tzOffsetMin 时用管理员设的时区');
    // 关掉
    assert.deepEqual((await b.alice.req('PUT', '/api/videos/reco/prefs', { json: { history: false } })).body, { history: false, family: false, sora: false });
    await play('alice', 'rm-07', { to: 88 * 60 });
    assert.equal(events('alice').some((x) => x.itemId === 'rm-07'), false);
    assert.equal((await b.alice.req('PUT', '/api/videos/reco/prefs', { json: { history: 'no' } })).status, 400);
  });

  test('0.6.15：iOS 外壳的原生播放器报 playMethod:"native"：每次上报都 200、照样汇总成一次观看（以前 400，一条都记不上）', async () => {
    await setup();
    await play('alice', 'rm-03', { to: 117 * 60, ua: IPHONE, playMethod: 'native' });
    const [e] = events('alice');
    assert.equal(e?.itemId, 'rm-03');
    assert.equal(e.completion, 1);
    assert.equal(e.watchedSec, 117 * 60);
    assert.equal(e.device, 'phone');
    const bad = await b.alice.req('POST', '/api/videos/item/rm-04/progress', { json: { positionSec: 1, playMethod: 'airplay' } });
    assert.equal(bad.status, 400, '不认识的仍然拒绝');
  });
});

describe('推荐', () => {
  test('为你推荐：照口味（导演、类型、合集）排；看过的、看不到的库不出现；追的剧给下一集；继续观看不进「为你推荐」、进「猜你现在想看」', async () => {
    await setup();
    await play('alice', 'rm-01', { to: 128 * 60 });            // Aiko Mori 的科幻
    await play('alice', 'rm-03', { to: 117 * 60 });            // Aiko Mori 的科幻
    await play('alice', 'rs-1-s1e1', { to: 48 * 60 });         // Station Zero 第一集
    await play('alice', 'rm-08', { to: 40 * 60, ended: false }); // 犯罪片看了三分之一
    emby.ud(eid('alice'), 'rm-08').PlaybackPositionTicks = 40 * 60 * 10_000_000;
    const home = await reco('alice', '?surface=home');
    const list = home.items.map((x) => x.id);
    assert.ok(!list.includes('rm-01') && !list.includes('rm-03'), '看过的不推');
    assert.ok(!list.includes('rm-secret'), '看不到的库不推');
    assert.ok(!list.includes('rm-08'), '继续观看不进为你推荐');
    const up = home.items.find((x) => x.id === 'rs-1-s1e2');
    assert.ok(up, '追的剧给下一集');
    assert.deepEqual(up.reasons[0], { code: 'next_up', params: { series: 'Station Zero', season: 1, episode: 2 } });
    assert.ok(!list.includes('rs-1'), '剧本身不再和下一集重复出现');
    const sequel = home.items.find((x) => x.id === 'rm-02');
    assert.ok(sequel, '同导演同合集的续集');
    assert.ok(list.indexOf('rm-02') < list.indexOf('rm-12'), '口味对上的排在纪录片前');
    assert.ok(['collection', 'director', 'similar', 'recent_genre', 'genre', 'actor'].includes(sequel.reasons[0].code), JSON.stringify(sequel.reasons));
    for (const x of home.items) { assert.ok(x.reasons.length >= 1 && x.reasons.length <= 2); assert.ok(x.thumb || x.poster); }
    // 「猜你现在想看」第四轮已取消：看了一半的只在视频首页的「继续观看」里（/api/videos/home 的 resume）
    assert.equal((await b.alice.req('GET', '/api/videos/reco?surface=now')).status, 400);
    // 推荐里的条目可以直接取图（越权缓存已记下）
    assert.equal((await b.alice.req('GET', sequel.poster)).status, 200);
  });

  test('不感兴趣：条目 / 整部剧都不再出现；撤销后回来；看不到的条目 404', async () => {
    await setup();
    await play('alice', 'rm-01', { to: 128 * 60 });
    const before = (await reco('alice')).items.map((x) => x.id);
    assert.ok(before.includes('rm-02'));
    assert.equal((await b.alice.req('POST', '/api/videos/reco/feedback', { json: { itemId: 'rm-02', action: 'not_interested' } })).status, 200);
    assert.ok(!(await reco('alice')).items.some((x) => x.id === 'rm-02'));
    await b.alice.req('POST', '/api/videos/reco/feedback', { json: { itemId: 'rm-02', action: 'undo' } });
    assert.ok((await reco('alice')).items.some((x) => x.id === 'rm-02'));
    await play('alice', 'rs-1-s1e1', { to: 48 * 60 });
    assert.ok((await reco('alice')).items.some((x) => x.id === 'rs-1-s1e2'));
    assert.deepEqual((await b.alice.req('POST', '/api/videos/reco/feedback', { json: { itemId: 'rs-1-s1e2', action: 'not_interested', scope: 'series' } })).body.target, 'rs-1');
    const after = (await reco('alice')).items.map((x) => x.id);
    assert.ok(!after.some((id) => id.startsWith('rs-1')), '整部剧都不出现');
    assert.equal((await b.alice.req('POST', '/api/videos/reco/feedback', { json: { itemId: 'rm-secret', action: 'not_interested' } })).status, 404);
    assert.equal((await b.alice.req('POST', '/api/videos/reco/feedback', { json: { itemId: 'rm-02', action: 'meh' } })).status, 400);
  });

  test('从 Emby 补记录（电视上看的）：只补一次、不和 NWEB 自己的记录重复；清空记录后不把清空前的补回来', async () => {
    await setup();
    await play('alice', 'rm-10', { to: 101 * 60 });                // NWEB 里看的（Emby 也记了最后播放时间）
    const d = emby.ud(eid('alice'), 'rm-11');                         // 只在电视上看过
    Object.assign(d, { Played: true, LastPlayedDate: new Date(clock - 3 * DAY).toISOString(), PlayCount: 1 });
    await reco('alice');
    const ev = events('alice');
    assert.deepEqual(ev.filter((x) => x.source === 'emby').map((x) => x.itemId), ['rm-11']);
    assert.equal(ev.filter((x) => x.itemId === 'rm-10').length, 1, '不重复');
    clock += 7 * 3600_000;
    await b.alice.req('GET', '/api/videos/reco?surface=home');
    assert.equal(events('alice').length, 2, '再补一次也不重复');
    assert.equal((await b.alice.req('DELETE', '/api/videos/reco/history')).body.deleted, 2);
    clock += 7 * 3600_000;
    await b.alice.req('GET', '/api/videos/reco?surface=home');
    assert.equal(events('alice').length, 0, '清空前在 Emby 里的观看不补回来');
  });

  // 「分时段」那条测的是「猜你现在想看」（时段权重 ×3），这一行第四轮已取消（产品决定），测试一并删掉。

  test('更多类似：同合集排第一（理由 same_collection）；不含自己、看不到的库', async () => {
    await setup();
    const r = await b.alice.req('GET', '/api/videos/reco/similar/rm-01');
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].id, 'rm-02');
    assert.deepEqual(r.body.items[0].reasons[0], { code: 'same_collection', params: { name: 'Starfall Harbor Collection' } });
    const list = r.body.items.map((x) => x.id);
    assert.ok(!list.includes('rm-01') && !list.includes('rm-secret'));
    assert.equal((await b.alice.req('GET', '/api/videos/reco/similar/rm-secret')).status, 404);
  });

  test('离线 / 智能缓存片单：追的剧打包接下来三集（概率递减）、文件大小取 Emby 的真实值、不超预算', async () => {
    await setup();
    await play('alice', 'rs-1-s1e1', { to: 48 * 60 });
    const r = await b.alice.req('GET', '/api/videos/reco/offline?budgetMb=5000');
    assert.equal(r.status, 200);
    const eps = r.body.entries.filter((x) => x.seriesId === 'rs-1');
    assert.deepEqual(eps.map((x) => x.id), ['rs-1-s1e2', 'rs-1-s1e3', 'rs-1-s1e4']);
    assert.ok(eps[0].p >= eps[1].p && eps[1].p >= eps[2].p);
    assert.deepEqual(eps.map((x) => [x.sizeBytes, x.sizeEstimated, x.bundle.index]), [[600 * 1024 * 1024, false, 0], [600 * 1024 * 1024, false, 1], [600 * 1024 * 1024, false, 2]]);
    assert.ok(r.body.usedBytes <= r.body.budgetBytes);
    assert.equal(r.body.usedBytes, r.body.entries.reduce((a, x) => a + x.sizeBytes, 0));
    const small = (await b.alice.req('GET', '/api/videos/reco/offline?budgetMb=1300')).body;
    assert.ok(small.entries.every((x) => x.sizeBytes <= 1300 * 1024 * 1024), '4 GB 的电影放不下就跳过');
    assert.ok(small.usedBytes <= small.budgetBytes);
    assert.equal((await b.alice.req('GET', '/api/videos/reco/offline?budgetMb=50')).status, 400);
  });

  test('参考家里人：两人都打开时，对方最近看完的片子进来（只给人数，不给是谁）；一方关掉就没有', async () => {
    await setup();
    await play('bob', 'rm-15', { to: 162 * 60 });
    const has = async () => (await reco('alice')).items.find((x) => x.id === 'rm-15' && x.source === 'family');
    await b.alice.req('PUT', '/api/videos/reco/prefs', { json: { family: true } });
    assert.equal(await has(), undefined, 'bob 没打开');
    await b.bob.req('PUT', '/api/videos/reco/prefs', { json: { family: true } });
    const hit = await has();
    assert.ok(hit);
    assert.deepEqual(hit.reasons.find((r) => r.code === 'family'), { code: 'family', params: { count: 1 } });
    assert.ok(!leaves(hit).strings.includes('bob'));
  });
});

describe('Sora 的读写口与隐私', () => {
  const agent = (method, path, json, token = TOKEN) => browser(nweb, { headers: { authorization: `Bearer ${token}` } }).req(method, `/api/agent/reco${path}`, { json });
  test('要管理员开放 + 本人打开（默认都关）；读概况、挑片、临时倾向；每次都记审计，本人看得到；本人关掉后挑片清空', async () => {
    await setup({ agent: true });
    await play('alice', 'rm-01', { to: 128 * 60 });
    assert.equal((await agent('GET', '/members')).status, 404, '管理员没开放');
    assert.equal((await b.boss.req('PUT', '/api/admin/instance/reco', { json: { recoSoraAccess: true } })).status, 200);
    assert.deepEqual((await agent('GET', '/members')).body, { members: [] });
    assert.equal((await agent('GET', `/${ids.alice}/profile`)).status, 403, '本人没打开');
    await b.alice.req('PUT', '/api/videos/reco/prefs', { json: { sora: true } });
    assert.equal((await agent('GET', '/members', undefined, 'wrong-token-0123456789')).status, 401);
    assert.deepEqual((await agent('GET', '/members')).body.members.map((m) => m.username), ['alice']);
    const prof = await agent('GET', `/${ids.alice}/profile`);
    assert.equal(prof.status, 200);
    assert.equal(prof.body.recent[0].title, 'Starfall Harbor');
    assert.ok(prof.body.profile.directors.some((d) => d.name === 'Aiko Mori'));
    assert.equal((await agent('GET', `/${ids.bob}/profile`)).status, 403, 'bob 没打开');
    // 挑片：带理由和期限；看不到的不能挑
    const pick = await agent('POST', `/${ids.alice}/picks`, { itemId: 'rm-10', reason: '今晚适合看点温暖的', ttlHours: 24 });
    assert.equal(pick.status, 200);
    assert.equal((await agent('POST', `/${ids.alice}/picks`, { itemId: 'rm-secret', reason: 'x' })).status, 404);
    assert.equal((await agent('POST', `/${ids.alice}/picks`, { itemId: 'rm-10', reason: 'x', ttlHours: 500 })).status, 400);
    const row = await reco('alice', '?surface=sora');
    assert.deepEqual(row.items.map((x) => [x.id, x.reasons[0]]), [['rm-10', { code: 'sora', params: { text: '今晚适合看点温暖的' } }]]);
    // 临时倾向：想看轻松的喜剧，100 分钟以内
    const sig = await agent('POST', `/${ids.alice}/signals`, { text: '想看点轻松的', genres: ['Comedy'], maxMinutes: 100, ttlHours: 3 });
    assert.equal(sig.status, 200);
    const dbg = (await b.alice.req('GET', '/api/videos/reco/debug?itemId=rm-07')).body;
    assert.ok(dbg.item.parts.signal > 0, JSON.stringify(dbg.item));
    clock += 4 * 3600_000;
    assert.equal((await b.alice.req('GET', '/api/videos/reco/debug?itemId=rm-07')).body.item.parts.signal, 0, '过期');
    // 审计
    const audit = (await b.alice.req('GET', '/api/videos/reco/audit')).body.entries.map((x) => x.action);
    for (const a of ['read_profile', 'add_pick', 'add_signal']) assert.ok(audit.includes(a), a);
    // 本人关掉
    await b.alice.req('PUT', '/api/videos/reco/prefs', { json: { sora: false } });
    assert.equal((await agent('GET', `/${ids.alice}/profile`)).status, 403);
    assert.deepEqual((await reco('alice', '?surface=sora')).items, []);
  });

  test('每人只看到自己的；管理员只有汇总；关掉推荐后 404 且不再记；时区写错 400；不泄露 Emby 密码和令牌', async () => {
    await setup();
    await play('alice', 'rm-01', { to: 128 * 60 });
    const bobDbg = (await b.bob.req('GET', '/api/videos/reco/debug')).body;
    assert.equal(bobDbg.events, 0);
    assert.equal((await b.alice.req('GET', '/api/admin/reco/health')).status, 403);
    const h = (await b.boss.req('GET', '/api/admin/reco/health')).body;
    assert.equal(h.events.total, 1);
    const { strings } = leaves(h, { numbers: true });
    assert.ok(!strings.some((s) => /rm-|alice|bob/.test(s)), JSON.stringify(h));
    const unbound = await b.carol.req('GET', '/api/videos/reco');
    assert.deepEqual([unbound.status, unbound.body.error?.code ?? unbound.body.code], [403, 'emby_not_bound'], '没绑定 Emby');
    assert.equal((await b.boss.req('PUT', '/api/admin/instance/reco', { json: { recoTimeZone: 'Mars/Base' } })).status, 400);
    assert.equal((await b.boss.req('PUT', '/api/admin/instance/reco', { json: { recoEnabled: false } })).status, 200);
    const off = await b.alice.req('GET', '/api/videos/reco');
    assert.deepEqual([off.status, off.body.error?.code ?? off.body.code], [404, 'reco_disabled']);
    await play('alice', 'rm-02', { to: 134 * 60 });
    assert.equal(events('alice').length, 1);
    for (const s of emby.state.secrets) assert.ok(!nweb.transcript.some((t) => t.includes(s)), '泄露了 Emby 密码或令牌');
  });
});
