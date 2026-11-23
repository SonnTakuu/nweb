// 实时定位共享（0.6.5，05-聊天.md §25）：权限矩阵（访客、非成员、管理员、已退群者、通知 / 助手会话）、不允许只看不共享
// （列表与 SSE 两条路）、上报节流与心跳、stale 与心跳超时、结束即清除（库里查不到坐标）、各种结束原因、SSE 事件、推送、
// 日志与 Agent 通道里没有坐标、实例开关（接口 404、/api/config、立即结束）、重启后扫描、迁移 v46。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, openEvents, fakeSender, fakeSub, PUSH_CONFIG, sleep } from './chat-helpers.mjs';
import { browser, tempDb } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG, parseChatConfig } from '../../src/chat/config.mjs';
import { checkLocation, LIVE_STALE_MS, LIVE_TIMEOUT_MS_DEFAULT } from '../../src/chat/live-location.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { ConfigError } from '../../src/config.mjs';

const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const channelCfg = () => ({ ...DEFAULT_CHAT_CONFIG, agentTokens: [AGENT_TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } });
// 坐标取自公开地标（大阪站约 34.7025,135.4961；大阪城约 34.6872,135.5258，均见维基百科词条坐标），不是任何人的住址。
// 好认的坐标：在日志、推送、库、Agent 通道里搜它们的数字。
const HOME = { latitude: 34.702512, longitude: 135.495951, accuracy: 12.5, heading: 90, speed: 1.25 };
const PARK = { latitude: 34.687315, longitude: 135.525894, accuracy: 30 };
const DIGITS = ['34.702512', '135.495951', '34.687315', '135.525894', '702512', '495951'];
const hasCoords = (text) => DIGITS.some((d) => String(text).includes(d));

let f;
let T;
const extra = [];
afterEach(async () => {
  for (const x of extra.splice(0)) await x.close?.();
  if (f) { f.nweb.app.chat.live.stopTimer(); f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});

async function setup(opts = {}) {
  T = Date.now();
  f = await family({ now: () => T, chatOpts: { liveOpts: { sweepMs: 0 } }, ...opts });
  const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id, f.users.carol.id], title: '家' } })).body.conversation;
  return g;
}
const L = (b, conv) => `/api/chat/conversations/${conv}/live-location`;
const startShare = (b, conv, json = {}) => b.req('POST', L(b, conv), { json });
const report = (b, conv, json) => b.req('PUT', `${L(b, conv)}/me`, { json });
const stopShare = (b, conv) => b.req('DELETE', `${L(b, conv)}/me`);
const listShares = (b, conv) => b.req('GET', L(b, conv));
const rows = () => f.nweb.db.prepare('SELECT * FROM nweb_chat_live_share').all();
const systemCodes = async (b, conv) => (await b.req('GET', `/api/chat/conversations/${conv}/messages?limit=100`)).body.items.filter((m) => m.kind === 'system').map((m) => [m.system.code, m.system.actorId, m.system.reason ?? null]);

describe('位置校验（纯函数）', () => {
  test('latitude / longitude / accuracy 必填且在范围内；heading / speed 可选；多余键、字符串、NaN 都拒绝；精度原样保存', () => {
    assert.deepEqual(checkLocation(HOME), { lat: 34.702512, lng: 135.495951, accuracy: 12.5, heading: 90, speed: 1.25 });
    assert.deepEqual(checkLocation(PARK), { lat: 34.687315, lng: 135.525894, accuracy: 30, heading: null, speed: null });
    for (const bad of [null, [], 'x', {}, { latitude: 91, longitude: 0, accuracy: 1 }, { latitude: 0, longitude: -181, accuracy: 1 }, { latitude: 0, longitude: 0 },
      { latitude: '34.7', longitude: 135, accuracy: 1 }, { latitude: Number.NaN, longitude: 0, accuracy: 1 }, { latitude: 0, longitude: 0, accuracy: -1 },
      { latitude: 0, longitude: 0, accuracy: 1, heading: 361 }, { latitude: 0, longitude: 0, accuracy: 1, speed: -2 }, { latitude: 0, longitude: 0, accuracy: 1, altitude: 3 }]) {
      assert.throws(() => checkLocation(bad), (e) => e.code === 'bad_location', JSON.stringify(bad));
    }
  });
  test('NWEB_CHAT_LIVE_TIMEOUT_SEC：默认 300 秒，60–3600 的整数，否则拒绝启动', () => {
    assert.equal(parseChatConfig({}).liveLocation.timeoutMs, LIVE_TIMEOUT_MS_DEFAULT);
    assert.equal(parseChatConfig({ NWEB_CHAT_LIVE_TIMEOUT_SEC: '120' }).liveLocation.timeoutMs, 120_000);
    for (const v of ['59', '3601', '1.5', 'x']) assert.throws(() => parseChatConfig({ NWEB_CHAT_LIVE_TIMEOUT_SEC: v }), ConfigError, v);
  });
});

describe('权限', () => {
  test('访客 401；非成员、管理员（不在会话里）、已退群者一律 404；通知 / 助手会话 400 live_location_unsupported；位置只有共享者本人能报', async () => {
    const g = await setup();
    const anon = browser(f.nweb);
    for (const [m, p, json] of [['GET', L(null, g.id)], ['POST', L(null, g.id), {}], ['PUT', `${L(null, g.id)}/me`, HOME], ['DELETE', `${L(null, g.id)}/me`]]) {
      assert.equal((await anon.req(m, p, { json })).status, 401, `${m} ${p}`);
      assert.equal((await f.b.boss.req(m, p, { json })).status, 404, `管理员 ${m} ${p}`);
    }
    assert.equal((await startShare(f.b.alice, g.id, { location: HOME })).status, 201);
    // 管理员不在会话里：看不到（也没有任何管理员接口能看）
    assert.equal((await listShares(f.b.boss, g.id)).status, 404);
    // carol 退群：之后 404
    assert.equal((await f.b.carol.req('POST', `/api/chat/conversations/${g.id}/leave`)).status, 200);
    assert.equal((await listShares(f.b.carol, g.id)).status, 404);
    assert.equal((await startShare(f.b.carol, g.id)).status, 404);
    // bob 是成员但没在共享：报位置 404 not_sharing（只有共享者本人能报自己的）
    assert.equal((await report(f.b.bob, g.id, PARK)).body.error.code, 'not_sharing');
    // 通知会话、助手会话不行
    assert.equal((await startShare(f.b.alice, 'notify')).body.error.code, 'live_location_unsupported');
    assert.equal((await startShare(f.b.alice, 'notify')).status, 400);
    // 请求体：只能给 location
    assert.equal((await startShare(f.b.bob, g.id, { duration: '1h' })).body.error.code, 'bad_request');
    assert.equal((await startShare(f.b.bob, g.id, { location: { latitude: 200, longitude: 0, accuracy: 1 } })).body.error.code, 'bad_location');
    assert.equal(rows().length, 1);
  });
});

describe('不允许只看不共享', () => {
  test('没在共享的成员：列表只有名单与人数（location 全是 null，locked:true），SSE 只收到 share.start / share.end（不含坐标），收不到 share.update；开始共享后立即能拿到；自己结束后再拿不到', async () => {
    const g = await setup();
    const evBob = await openEvents(f.nweb, f.b.bob);
    const evAlice = await openEvents(f.nweb, f.b.alice);
    extra.push(evBob, evAlice);
    await evBob.next('ready'); await evAlice.next('ready');
    // alice 开始（带初始位置）
    const st = await startShare(f.b.alice, g.id, { location: HOME });
    assert.equal(st.status, 201);
    assert.deepEqual([st.body.created, st.body.share.mine, st.body.share.location.latitude, st.body.share.stale], [true, true, HOME.latitude, false]);
    assert.ok(st.body.share.startedAt && st.body.share.updatedAt);
    assert.equal(st.body.share.expiresAt, undefined); // 没有时长
    const s1 = await evBob.next('share.start');
    assert.deepEqual([s1.data.conversationId, s1.data.share.user.id, s1.data.share.location, s1.data.share.mine], [g.id, f.users.alice.id, null, false]);
    assert.equal(s1.id, null); // 瞬时事件：不进续传缓冲
    // bob 没在共享：列表锁着
    let r = await listShares(f.b.bob, g.id);
    assert.deepEqual([r.body.locked, r.body.sharing, r.body.count, r.body.items.length, r.body.items[0].user.id, r.body.items[0].location], [true, false, 1, 1, f.users.alice.id, null]);
    assert.ok(!hasCoords(JSON.stringify(r.body)));
    // alice 更新位置：bob 收不到 share.update
    T += 3000;
    assert.equal((await report(f.b.alice, g.id, PARK)).status, 200);
    await sleep(50);
    assert.ok(!evBob.events.some((e) => e.type === 'share.update'));
    assert.ok(!evBob.events.some((e) => hasCoords(JSON.stringify(e.data))), 'bob 的 SSE 里没有任何坐标');
    // alice 自己的其他标签页收得到（第一条是开始时带的初始位置）
    assert.equal((await evAlice.next('share.update')).data.share.location.latitude, HOME.latitude);
    assert.equal((await evAlice.next('share.update')).data.share.location.latitude, PARK.latitude);
    // 会话对象里的指示
    const conv = (await f.b.bob.req('GET', `/api/chat/conversations/${g.id}`)).body.conversation;
    assert.deepEqual(conv.liveLocation, { count: 1, mine: false });
    // bob 开始共享 → 立即能拿到 alice 的位置
    assert.equal((await startShare(f.b.bob, g.id)).status, 201);
    r = await listShares(f.b.bob, g.id);
    assert.deepEqual([r.body.locked, r.body.count], [false, 2]);
    assert.deepEqual(r.body.items.find((x) => x.user.id === f.users.alice.id).location.latitude, PARK.latitude);
    assert.equal(r.body.items.find((x) => x.mine).location, null); // bob 还没报过位置
    assert.deepEqual((await f.b.bob.req('GET', `/api/chat/conversations/${g.id}`)).body.conversation.liveLocation, { count: 2, mine: true });
    // alice 再报：bob 现在收得到 share.update（带坐标）
    T += 3000;
    await report(f.b.alice, g.id, HOME);
    const u = await evBob.next('share.update');
    assert.deepEqual([u.data.share.user.id, u.data.share.location.latitude, u.data.share.location.accuracy], [f.users.alice.id, HOME.latitude, HOME.accuracy]);
    // carol（没共享）的列表仍然锁着
    assert.equal((await listShares(f.b.carol, g.id)).body.locked, true);
    // bob 停止 → 立即拿不到
    assert.deepEqual((await stopShare(f.b.bob, g.id)).body, { ok: true, ended: true });
    const n = evBob.events.filter((e) => e.type === 'share.update').length;
    T += 3000;
    await report(f.b.alice, g.id, PARK);
    await sleep(50);
    assert.equal(evBob.events.filter((e) => e.type === 'share.update').length, n, '自己结束后不再收到别人的位置');
    r = await listShares(f.b.bob, g.id);
    assert.deepEqual([r.body.locked, r.body.items[0].location], [true, null]);
    const end = evAlice.events.find((e) => e.type === 'share.end');
    assert.deepEqual([end.data.userId, end.data.reason, end.data.share], [f.users.bob.id, 'stopped', undefined]);
  });
});

describe('上报、心跳、超时', () => {
  test('节流：同一共享 3 秒内第二次 429 + Retry-After；心跳 {} 只刷新 updatedAt（location.at 不变）；share.update 合并下发', async () => {
    const g = await setup();
    await startShare(f.b.alice, g.id, { location: HOME });
    await startShare(f.b.bob, g.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    extra.push(ev);
    await ev.next('ready');
    let r = await report(f.b.alice, g.id, PARK);
    assert.deepEqual([r.status, r.body.error.code], [429, 'rate_limited']);
    T += 2999;
    assert.equal((await report(f.b.alice, g.id, PARK)).status, 429);
    T += 1;
    r = await report(f.b.alice, g.id, PARK);
    assert.equal(r.status, 200);
    const at = r.body.share.location.at;
    T += 5000;
    r = await report(f.b.alice, g.id, {});
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.share.location.at, r.body.share.location.latitude], [at, PARK.latitude]);
    assert.equal(r.body.share.updatedAt, new Date(T).toISOString());
    // 合并：3 秒内的第二次变化（已经在共享时再点开 = 刷新）只排一条，到时发最新的
    await ev.next('share.update');
    await ev.next('share.update');
    T += 2900;
    await startShare(f.b.alice, g.id);
    await startShare(f.b.alice, g.id);
    const before = ev.events.filter((e) => e.type === 'share.update').length;
    await sleep(250);
    assert.equal(ev.events.filter((e) => e.type === 'share.update').length, before + 1);
    // 已经在共享时再开：200，同一条
    const again = await startShare(f.b.alice, g.id);
    assert.deepEqual([again.status, again.body.created], [200, false]);
    assert.equal(rows().length, 2);
  });

  test('60 秒没收到 → stale；5 分钟 → 服务端结束并清除位置（库里查不到坐标），系统消息 reason=timeout，之后上报 404；重启后启动时扫一遍', async () => {
    const g = await setup();
    const t0 = T;
    await startShare(f.b.alice, g.id, { location: HOME });
    await startShare(f.b.bob, g.id, { location: PARK });
    T += LIVE_STALE_MS + 1;
    let items = (await listShares(f.b.bob, g.id)).body.items;
    assert.deepEqual(items.map((x) => x.stale), [true, true]);
    T += 3000;
    await report(f.b.bob, g.id, {}); // bob 心跳
    items = (await listShares(f.b.bob, g.id)).body.items;
    assert.deepEqual(items.map((x) => [x.user.id, x.stale]), [[f.users.alice.id, true], [f.users.bob.id, false]]);
    // 到 5 分钟：alice 超时
    T = t0 + LIVE_TIMEOUT_MS_DEFAULT + 1;
    assert.equal(f.nweb.app.chat.live.sweep(), 1);
    assert.deepEqual(rows().map((r) => r.user_id), [f.users.bob.id]);
    assert.ok(!JSON.stringify(rows()).includes('34.702512'), 'alice 的坐标已经删了');
    assert.equal((await report(f.b.alice, g.id, HOME)).body.error.code, 'not_sharing');
    assert.deepEqual((await systemCodes(f.b.carol, g.id)).filter((x) => x[0].startsWith('live_')),
      [['live_location_started', f.users.alice.id, null], ['live_location_started', f.users.bob.id, null], ['live_location_ended', f.users.alice.id, 'timeout']]);
    // 系统消息、会话摘要里没有坐标
    const all = JSON.stringify(f.nweb.db.prepare('SELECT body, card, meta FROM nweb_chat_msg').all());
    assert.ok(!hasCoords(all), '消息表里没有坐标');
    const lm = (await f.b.carol.req('GET', '/api/chat/conversations?section=people')).body.items.find((c) => c.id === g.id).lastMessage;
    assert.deepEqual([lm.kind, lm.system.code, lm.system.reason], ['system', 'live_location_ended', 'timeout']);
    // 重启：bob 的也过期了 → 启动时扫掉
    T += LIVE_TIMEOUT_MS_DEFAULT + 1;
    f.nweb.app.chat.live.stopTimer();
    f.nweb.app.hub.stop();
    f.nweb.reopen();
    assert.equal(rows().length, 0);
    assert.equal(f.nweb.db.prepare('SELECT count(*) AS n FROM nweb_chat_live_share WHERE lat IS NOT NULL').get().n, 0);
  });
});

describe('结束的各种原因', () => {
  test('本人停止 / 被移出 / 退群 / 对自己删除会话 / 账号停用：立即删行，系统消息带 reason；share.end 不含坐标', async () => {
    const g = await setup();
    const d = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: f.users.bob.id } })).body.conversation;
    for (const who of ['alice', 'bob', 'carol']) assert.equal((await startShare(f.b[who], g.id, { location: HOME })).status, 201);
    assert.equal((await startShare(f.b.bob, d.id, { location: PARK })).status, 201);
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    await ev.next('ready');
    // carol 被群主移出
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${g.id}/members/${f.users.carol.id}`)).status, 200);
    // alice 对自己删除群（隐藏）
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${g.id}`)).status, 200);
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items.some((c) => c.id === g.id), false, '结束共享的系统消息不让会话重新出现');
    // bob 退群
    assert.equal((await f.b.bob.req('POST', `/api/chat/conversations/${g.id}/leave`)).status, 200);
    // bob 在单聊里被停用
    assert.equal((await f.b.boss.req('PATCH', `/api/admin/users/${f.users.bob.id}`, { json: { disabled: true } })).status, 200);
    assert.equal(rows().length, 0);
    const reasons = (await systemCodes(f.b.alice, d.id)).filter((x) => x[0] === 'live_location_ended');
    assert.deepEqual(reasons, [['live_location_ended', f.users.bob.id, 'disabled']]);
    const ends = ev.events.filter((e) => e.type === 'share.end').map((e) => [e.data.userId, e.data.reason]);
    assert.deepEqual(ends.slice(0, 2), [[f.users.carol.id, 'removed'], [f.users.alice.id, 'hidden']]);
    assert.ok(ev.events.filter((e) => e.type === 'share.end').every((e) => !hasCoords(JSON.stringify(e.data))));
    // 群里已经没有当初的成员能看全部系统消息了：直接查库里的系统消息卡片（只有 actorId / reason，没有坐标）
    const cards = f.nweb.db.prepare(`SELECT card FROM nweb_chat_msg WHERE kind = 'system' AND card LIKE '%live_location_ended%'`).all().map((r) => JSON.parse(r.card));
    assert.deepEqual(cards.map((c) => [c.actorId, c.reason]), [[f.users.carol.id, 'removed'], [f.users.alice.id, 'hidden'], [f.users.bob.id, 'left'], [f.users.bob.id, 'disabled']]);
  });
});

describe('推送、日志、Agent 通道', () => {
  test('开始共享：按普通消息规则推「开始共享实时位置」（三语、不含坐标）；位置更新不推', async () => {
    const sender = fakeSender();
    const g = await setup({ push: PUSH_CONFIG, pushSend: sender.send });
    for (const who of ['alice', 'bob', 'carol']) assert.equal((await f.b[who].req('POST', '/api/push/subscribe', { json: fakeSub() })).status, 201);
    await f.b.carol.req('PUT', '/api/settings', { json: { lang: 'zh' } });
    await f.b.carol.req('PUT', `/api/chat/conversations/${g.id}/mute`, { json: { muted: false } });
    await f.nweb.app.push.idle();
    sender.calls.length = 0;
    await startShare(f.b.alice, g.id, { location: HOME });
    await f.nweb.app.push.idle();
    assert.deepEqual(sender.calls.map((c) => [c.payload.kind, c.payload.title, c.payload.body]).sort(), [
      ['chat.member', 'Alice · 家', 'Started sharing live location'], ['chat.member', 'Alice · 家', '开始共享实时位置'],
    ].sort());
    sender.calls.length = 0;
    T += 3000;
    await report(f.b.alice, g.id, PARK);
    await stopShare(f.b.alice, g.id);
    await f.nweb.app.push.idle();
    assert.equal(sender.calls.length, 0);
    // 静音的不推
    await f.b.bob.req('PUT', `/api/chat/conversations/${g.id}/mute`, { json: { muted: true } });
    await startShare(f.b.alice, g.id);
    await f.nweb.app.push.idle();
    assert.equal(sender.calls.length, 1);
  });

  test('日志、Agent 通道、搜索、会话摘要里都没有坐标', async () => {
    const g = await setup({ chat: channelCfg() });
    const a = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    assert.equal((await startShare(f.b.alice, a.id, { location: HOME })).body.error.code, 'live_location_unsupported');
    await say(f.b.alice, a.id, '你好');
    await startShare(f.b.alice, g.id, { location: HOME });
    await startShare(f.b.bob, g.id, { location: PARK });
    T += 3000;
    await report(f.b.alice, g.id, PARK);
    await stopShare(f.b.alice, g.id);
    const agent = browser(f.nweb, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } });
    const upd = await agent.req('GET', '/api/agent/updates?timeout=0');
    assert.equal(upd.status, 200);
    assert.ok(!hasCoords(JSON.stringify(upd.body)));
    assert.ok(!JSON.stringify(upd.body).includes('live_location'), 'bot 碰不到群聊，连系统消息也不会有');
    assert.equal((await agent.req('GET', `/api/agent/conversations/${g.id}/messages`)).status, 404);
    assert.ok(!f.nweb.logs.some(hasCoords), '日志里没有坐标');
    assert.ok(f.nweb.logs.some((l) => l.includes('chat_live_start')));
    const s = await f.b.bob.req('GET', '/api/chat/search?q=34.70');
    assert.equal(s.body.messages.items.length, 0);
    const conv = (await f.b.bob.req('GET', '/api/chat/conversations?section=people')).body.items.find((c) => c.id === g.id);
    assert.ok(!hasCoords(JSON.stringify(conv)));
  });
});

describe('实例开关与配置', () => {
  test('关掉 nweb.chatLiveLocation：进行中的立即结束并清除（reason=turned_off）；接口 404；/api/config.chat.liveLocation=false、liveLocationMap=null；会话指示归零；打开后恢复', async () => {
    const g = await setup();
    let cfg = (await browser(f.nweb).req('GET', '/api/config')).body.chat;
    assert.deepEqual([cfg.liveLocation, cfg.liveLocationMap.tileProvider, cfg.liveLocationMap.tiles.url], [true, 'osm', 'https://tile.openstreetmap.org/{z}/{x}/{y}.png']);
    await startShare(f.b.alice, g.id, { location: HOME });
    assert.equal((await f.b.alice.req('PUT', '/api/admin/instance/nweb', { json: { chatLiveLocation: false } })).status, 403);
    assert.equal((await f.b.boss.req('PUT', '/api/admin/instance/nweb', { json: { chatLiveLocation: false } })).status, 200);
    assert.equal(rows().length, 0);
    const ended = (await systemCodes(f.b.bob, g.id)).find((x) => x[0] === 'live_location_ended');
    assert.deepEqual(ended, ['live_location_ended', f.users.alice.id, 'turned_off']);
    for (const [m, p, json] of [['GET', L(null, g.id)], ['POST', L(null, g.id), {}], ['PUT', `${L(null, g.id)}/me`, HOME], ['DELETE', `${L(null, g.id)}/me`]]) {
      assert.equal((await f.b.alice.req(m, p, { json })).status, 404, `${m} ${p}`);
    }
    cfg = (await browser(f.nweb).req('GET', '/api/config')).body.chat;
    assert.deepEqual([cfg.liveLocation, cfg.liveLocationMap], [false, null]);
    assert.deepEqual((await f.b.alice.req('GET', `/api/chat/conversations/${g.id}`)).body.conversation.liveLocation, { count: 0, mine: false });
    assert.equal((await f.b.boss.req('PUT', '/api/admin/instance/nweb', { json: { chatLiveLocation: true } })).status, 200);
    assert.equal((await startShare(f.b.alice, g.id)).status, 201);
  });

  test('迁移 v46：只加 nweb_chat_live_share 表（只有最新位置的列，没有轨迹表）', () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 45));
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 46)), 46);
      const cols = t.db.prepare('PRAGMA table_info(nweb_chat_live_share)').all().map((c) => c.name);
      assert.deepEqual(cols, ['id', 'uid', 'conv_id', 'user_id', 'started_ms', 'seen_ms', 'lat', 'lng', 'accuracy', 'heading', 'speed', 'located_ms']);
      assert.deepEqual(t.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'nweb_chat_live%'`).all().map((r) => r.name), ['nweb_chat_live_share']);
    } finally {
      t.cleanup();
    }
  });
});

