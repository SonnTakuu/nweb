// 消息效果（0.6.5，05-聊天.md §24）：校验、各消息类型的允许矩阵、存储与原样返回、隐形墨水在摘要与推送里的占位、
// 撤回后为 null、通知不能带、Agent 通道往返（入站更新带 effect、bot 发消息带 effect 同样校验）、用户设置 chat.effects、迁移 v45。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, dm, say, upload, clientId, openEvents, fakeSender, fakeSub, PUSH_CONFIG, WEBM } from './chat-helpers.mjs';
import { browser, tempDb, PNG } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { checkEffect, effectOf, hiddenPreview, EFFECTS } from '../../src/chat/effects.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { PUSH_DICT } from '../../src/push-dict.mjs';
import { silentWav } from '../../src/chat/voice.mjs';

const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const NOTIFY_TOKEN = 'notify-token-0123456789abcdef';
const cfg = (assistant = {}, extra = {}) => ({ ...DEFAULT_CHAT_CONFIG, ...extra, assistant: { ...DEFAULT_CHAT_CONFIG.assistant, ...assistant } });
const channelCfg = (extra = {}) => cfg({ bridge: 'channel', agent: 'sora' }, { agentTokens: [AGENT_TOKEN], ...extra });

let f;
const extra = [];
afterEach(async () => {
  for (const x of extra.splice(0)) await x.close?.();
  if (f) { f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});

const sendMsg = (b, conv, json) => b.req('POST', `/api/chat/conversations/${conv}/messages`, { json: { clientId: clientId(), ...json } });
const agentReq = (method, path, { json, form } = {}) => browser(f.nweb, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } }).req(method, `/api/agent${path}`, { json, form });
const BUBBLE = (name) => ({ kind: 'bubble', name });
const SCREEN = (name) => ({ kind: 'screen', name });

describe('校验（纯函数）', () => {
  test('枚举：bubble 4 种、screen 8 种；形状不对 / 不认识 → bad_effect；类型不允许 → effect_not_allowed', () => {
    assert.deepEqual(EFFECTS.bubble, ['slam', 'loud', 'gentle', 'invisible']);
    assert.deepEqual(EFFECTS.screen, ['echo', 'spotlight', 'balloons', 'confetti', 'love', 'lasers', 'fireworks', 'celebration']);
    for (const kind of ['bubble', 'screen']) for (const name of EFFECTS[kind]) assert.deepEqual(checkEffect({ kind, name }, 'text'), { effect: { kind, name } });
    assert.deepEqual(checkEffect(undefined, 'text'), { effect: null });
    assert.deepEqual(checkEffect(null, 'file'), { effect: null });
    for (const bad of ['slam', 1, true, [], ['bubble', 'slam'], {}, { kind: 'bubble' }, { name: 'slam' }, { kind: 'bubble', name: 'Slam' }, { kind: 'Bubble', name: 'slam' },
      { kind: 'bubble', name: 'echo' }, { kind: 'screen', name: 'slam' }, { kind: 'sound', name: 'slam' }, { kind: 'bubble', name: 'slam', extra: 1 },
      { kind: 'bubble', name: null }, { kind: 'toString', name: 'slam' }, { kind: '__proto__', name: 'slam' }]) {
      assert.deepEqual(checkEffect(bad, 'text'), { error: 'bad_effect' }, JSON.stringify(bad));
    }
    // 允许矩阵
    const matrix = { text: [true, true], image: [true, false], voice: [true, false], file: [false, false], card: [false, false], system: [false, false] };
    for (const [kind, [bubble, screen]] of Object.entries(matrix)) {
      assert.equal(checkEffect(BUBBLE('slam'), kind).error ?? 'ok', bubble ? 'ok' : 'effect_not_allowed', `${kind} bubble`);
      assert.equal(checkEffect(SCREEN('confetti'), kind).error ?? 'ok', screen ? 'ok' : 'effect_not_allowed', `${kind} screen`);
    }
    // 摘要标记
    const row = (k, n, recalled = null) => ({ effect_kind: k, effect_name: n, recalled_ms: recalled });
    assert.deepEqual(hiddenPreview(row('bubble', 'invisible')), { kind: 'effect', name: 'invisible' });
    assert.equal(hiddenPreview(row('bubble', 'slam')), null);
    assert.equal(hiddenPreview(row('bubble', 'invisible', 5)), null);
    assert.equal(effectOf(row('bubble', 'invisible', 5)), null);
    assert.equal(effectOf(row(null, null)), null);
  });
});

describe('发消息', () => {
  test('文字带 bubble / screen、图片 / 语音带 bubble：201，消息对象、列表、SSE 里原样返回；不带为 null', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    extra.push(ev);
    await ev.next('ready');
    let r = await say(f.b.alice, d.id, '生日快乐 🎉', { effect: SCREEN('fireworks') });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.message.effect, { kind: 'screen', name: 'fireworks' });
    const sse = await ev.next('message.new');
    assert.deepEqual(sse.data.message.effect, { kind: 'screen', name: 'fireworks' });
    r = await say(f.b.alice, d.id, '🎂', { effect: BUBBLE('slam') }); // 纯 emoji 也是文字
    assert.deepEqual(r.body.message.effect, BUBBLE('slam'));
    r = await say(f.b.alice, d.id, '普通消息');
    assert.equal(r.body.message.effect, null);
    r = await say(f.b.alice, d.id, '显式 null', { effect: null });
    assert.equal(r.body.message.effect, null);
    // 图片 + bubble
    const up = await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    r = await sendMsg(f.b.alice, d.id, { kind: 'image', fileId: up.body.file.id, effect: BUBBLE('gentle') });
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.message.effect, BUBBLE('gentle'));
    // 语音 + bubble
    const vup = await upload(f.b.alice, d.id, { bytes: WEBM(), name: 'v.webm', type: 'audio/webm', kind: 'voice' });
    r = await sendMsg(f.b.alice, d.id, { kind: 'voice', fileId: vup.body.file.id, voice: { durationMs: 2000 }, effect: BUBBLE('loud') });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.message.effect, BUBBLE('loud'));
    // 对方拉列表：同样的 effect
    const items = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages`)).body.items;
    assert.deepEqual(items.map((m) => m.effect), [SCREEN('fireworks'), BUBBLE('slam'), null, null, BUBBLE('gentle'), BUBBLE('loud')]);
    // 库里两列
    assert.deepEqual({ ...f.nweb.db.prepare(`SELECT effect_kind, effect_name FROM nweb_chat_msg WHERE uid = ?`).get(items[0].id) }, { effect_kind: 'screen', effect_name: 'fireworks' });
    // 编辑不改效果
    const edited = await f.b.alice.req('PATCH', `/api/chat/conversations/${d.id}/messages/${items[0].id}`, { json: { text: '生日快乐！🎉' } });
    assert.deepEqual(edited.body.message.effect, SCREEN('fireworks'));
    // 虚拟单聊的第一条（/dm/:userId/messages）也收 effect
    r = await f.b.carol.req('POST', `/api/chat/dm/${f.users.bob.id}/messages`, { json: { clientId: clientId(), kind: 'text', text: '嗨', effect: SCREEN('balloons') } });
    assert.deepEqual([r.status, r.body.message.effect], [201, SCREEN('balloons')]);
  });

  test('不认识的值 400 bad_effect；不允许的组合 400 effect_not_allowed（screen 用在图片 / 语音、文件带任何效果）；都不落库', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    for (const effect of [{ kind: 'bubble', name: 'shake' }, { kind: 'screen' }, 'invisible', [], { kind: 'screen', name: 'confetti', extra: true }]) {
      const r = await say(f.b.alice, d.id, 'x', { effect });
      assert.deepEqual([r.status, r.body.error.code], [400, 'bad_effect'], JSON.stringify(effect));
    }
    const img = await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    let r = await sendMsg(f.b.alice, d.id, { kind: 'image', fileId: img.body.file.id, effect: SCREEN('confetti') });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    const vup = await upload(f.b.alice, d.id, { bytes: WEBM(), name: 'v.webm', type: 'audio/webm', kind: 'voice' });
    r = await sendMsg(f.b.alice, d.id, { kind: 'voice', fileId: vup.body.file.id, voice: { durationMs: 2000 }, effect: SCREEN('love') });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    const file = await upload(f.b.alice, d.id, { bytes: new TextEncoder().encode('hello'), name: 'a.txt', type: 'text/plain', kind: 'file' });
    r = await sendMsg(f.b.alice, d.id, { kind: 'file', fileId: file.body.file.id, effect: BUBBLE('slam') });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    // 去掉效果就能发（文件没被占用）
    r = await sendMsg(f.b.alice, d.id, { kind: 'image', fileId: img.body.file.id, effect: BUBBLE('slam') });
    assert.equal(r.status, 201);
    r = await sendMsg(f.b.alice, d.id, { kind: 'file', fileId: file.body.file.id });
    assert.deepEqual([r.status, r.body.message.effect], [201, null]);
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages`)).body.items.length, 2);
  });

  test('撤回：effect 为 null（消息对象、SSE message.update、库里的列都清空）；对自己删除不影响别人', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    extra.push(ev);
    await ev.next('ready');
    const m = (await say(f.b.alice, d.id, '秘密', { effect: BUBBLE('invisible') })).body.message;
    await ev.next('message.new');
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${m.id}?for=all`)).status, 200);
    const upd = await ev.next('message.update');
    assert.deepEqual([upd.data.message.recalled, upd.data.message.effect, upd.data.message.text], [true, null, null]);
    const got = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages`)).body.items[0];
    assert.deepEqual([got.recalled, got.effect], [true, null]);
    assert.deepEqual({ ...f.nweb.db.prepare('SELECT effect_kind, effect_name FROM nweb_chat_msg WHERE uid = ?').get(m.id) }, { effect_kind: null, effect_name: null });
    // 撤回后的列表摘要：没有占位标记（就是「撤回了一条消息」）
    const row = (await f.b.bob.req('GET', '/api/chat/conversations?section=people')).body.items.find((c) => c.id === d.id);
    assert.deepEqual([row.lastMessage.recalled, row.lastMessage.preview], [true, null]);
  });

  test('通知不能带效果：入站接口 / Agent 通知给了 effect（哪怕是 null）就 400 effect_not_allowed；卡片里夹 effect = bad_card', async () => {
    f = await family({ chat: channelCfg({ notifyToken: NOTIFY_TOKEN }) });
    const anon = browser(f.nweb);
    const send = (json) => anon.req('POST', '/api/chat/notify', { json, headers: { authorization: `Bearer ${NOTIFY_TOKEN}` } });
    let r = await send({ to: 'all', card: { title: '备份完成' }, effect: SCREEN('confetti') });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    r = await send({ to: 'all', card: { title: '备份完成' }, effect: null });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    r = await send({ to: 'all', card: { title: '备份完成', effect: BUBBLE('slam') } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'bad_card']);
    r = await agentReq('POST', '/notify', { json: { userIds: 'all', card: { title: '提醒' }, effect: BUBBLE('loud') } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    // 不带 effect 照常
    r = await send({ to: 'all', card: { title: '备份完成' } });
    assert.equal(r.status, 201);
    const card = (await f.b.bob.req('GET', '/api/chat/conversations/notify/messages')).body.items[0];
    assert.deepEqual([card.kind, card.effect], ['card', null]);
    // 系统消息（建群）没有效果
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id] } })).body.conversation;
    const sys = (await f.b.alice.req('GET', `/api/chat/conversations/${g.id}/messages`)).body.items[0];
    assert.deepEqual([sys.kind, sys.effect], ['system', null]);
  });
});

describe('隐形墨水：摘要与推送', () => {
  test('会话列表 lastMessage：snippet 为 null + preview {kind:effect, name:invisible}；其它效果不影响；引用摘要同样藏起来；SSE conversation 里一致', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const row = async () => (await f.b.bob.req('GET', '/api/chat/conversations?section=people')).body.items.find((c) => c.id === d.id);
    await say(f.b.alice, d.id, '大声说', { effect: BUBBLE('loud') });
    let r = await row();
    assert.deepEqual([r.lastMessage.snippet, r.lastMessage.preview], ['大声说', null]);
    const inv = (await say(f.b.alice, d.id, '惊喜在冰箱里', { effect: BUBBLE('invisible') })).body.message;
    r = await row();
    assert.deepEqual([r.lastMessage.kind, r.lastMessage.snippet, r.lastMessage.preview], ['text', null, { kind: 'effect', name: 'invisible' }]);
    assert.ok(!JSON.stringify(r).includes('冰箱'));
    // 发送者自己的列表也一样（摘要不区分是谁看）
    const mine = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items.find((c) => c.id === d.id);
    assert.deepEqual([mine.lastMessage.snippet, mine.lastMessage.preview], [null, { kind: 'effect', name: 'invisible' }]);
    // 会话详情
    const det = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation;
    assert.deepEqual(det.lastMessage.preview, { kind: 'effect', name: 'invisible' });
    // 消息本身：原文照给（前端据 effect 盖住），effect 原样
    const msg = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages`)).body.items.find((m) => m.id === inv.id);
    assert.deepEqual([msg.text, msg.effect], ['惊喜在冰箱里', BUBBLE('invisible')]);
    // 引用摘要：藏原文
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    await ev.next('ready');
    const rep = (await say(f.b.bob, d.id, '是什么？', { replyTo: inv.id })).body.message;
    assert.deepEqual([rep.replyTo.snippet, rep.replyTo.preview, rep.replyTo.available], [null, { kind: 'effect', name: 'invisible' }, true]);
    const loud = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages`)).body.items[0];
    const rep2 = (await say(f.b.bob, d.id, '收到', { replyTo: loud.id })).body.message;
    assert.deepEqual([rep2.replyTo.snippet, rep2.replyTo.preview], ['大声说', null]);
    // 隐形墨水的图片：摘要本来就没有文字，preview 照样标出来
    const up = await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    await sendMsg(f.b.alice, d.id, { kind: 'image', fileId: up.body.file.id, effect: BUBBLE('invisible') });
    r = await row();
    assert.deepEqual([r.lastMessage.kind, r.lastMessage.snippet, r.lastMessage.preview], ['image', null, { kind: 'effect', name: 'invisible' }]);
    // SSE 的 conversation.update / message.new 也不漏
    const seen = ev.events.filter((e) => e.type === 'conversation.update').map((e) => e.data.conversation.lastMessage);
    for (const lm of seen) if (lm?.id === inv.id) assert.equal(lm.snippet, null);
  });

  test('推送正文：隐形墨水 → 按接收者语言的服务端占位，不带原文（文字、语音转写都不带）；其它效果照常是原文', async () => {
    const sender = fakeSender();
    f = await family({ push: PUSH_CONFIG, pushSend: sender.send });
    for (const who of ['alice', 'bob', 'carol']) assert.equal((await f.b[who].req('POST', '/api/push/subscribe', { json: fakeSub() })).status, 201);
    await f.b.carol.req('PUT', '/api/settings', { json: { lang: 'zh' } });
    const settle = () => f.nweb.app.push.idle();
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id, f.users.carol.id], title: '家' } })).body.conversation;
    await settle();
    sender.calls.length = 0;
    await say(f.b.alice, g.id, '密码是 1234', { effect: BUBBLE('invisible') });
    await settle();
    assert.equal(sender.calls.length, 2);
    const bodies = sender.calls.map((c) => c.payload.body).sort();
    assert.deepEqual(bodies, [PUSH_DICT.zh.invisible, PUSH_DICT.en.invisible].sort());
    assert.deepEqual([PUSH_DICT.en.invisible, PUSH_DICT.zh.invisible, PUSH_DICT.ja.invisible], ['Sent with Invisible Ink', '（隐形墨水消息）', '（見えないインクのメッセージ）']);
    assert.ok(!JSON.stringify(sender.calls).includes('1234'));
    assert.equal(sender.calls[0].payload.title, 'Alice · 家');
    // 隐形墨水的语音：不用转写当正文
    sender.calls.length = 0;
    const vup = await upload(f.b.alice, g.id, { bytes: WEBM(), name: 'v.webm', type: 'audio/webm', kind: 'voice' });
    await sendMsg(f.b.alice, g.id, { kind: 'voice', fileId: vup.body.file.id, voice: { durationMs: 2000 }, effect: BUBBLE('invisible') });
    await settle();
    assert.ok(sender.calls.every((c) => c.payload.body === PUSH_DICT.en.invisible || c.payload.body === PUSH_DICT.zh.invisible));
    // 其它效果：正文是原文
    sender.calls.length = 0;
    await say(f.b.alice, g.id, '生日快乐', { effect: SCREEN('confetti') });
    await settle();
    assert.deepEqual(sender.calls.map((c) => c.payload.body), ['生日快乐', '生日快乐']);
    // 关了预览：通用句（本来就不带内容）
    await f.b.bob.req('PUT', '/api/settings', { json: { 'push.preview': false } });
    sender.calls.length = 0;
    await say(f.b.alice, g.id, '又一个秘密', { effect: BUBBLE('invisible') });
    await settle();
    const bobCall = sender.calls.find((c) => c.payload.body === 'New message from Alice');
    assert.ok(bobCall);
  });
});

describe('Agent 通道', () => {
  test('入站：用户发给助手的消息更新带 effect（没有为 null）；编辑后的更新、历史里也带；给 bot 的是原文', async () => {
    f = await family({ chat: channelCfg() });
    const a = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const m1 = (await say(f.b.alice, a.id, '今天好开心', { effect: SCREEN('celebration') })).body.message;
    await say(f.b.alice, a.id, '没有效果');
    const up = await upload(f.b.alice, a.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    await sendMsg(f.b.alice, a.id, { kind: 'image', fileId: up.body.file.id, effect: BUBBLE('invisible') });
    await f.b.alice.req('PATCH', `/api/chat/conversations/${a.id}/messages/${m1.id}`, { json: { text: '今天超开心' } });
    const r = await agentReq('GET', '/updates?timeout=0');
    const msgs = r.body.updates.filter((u) => u.type === 'message').map((u) => u.message);
    assert.deepEqual(msgs.map((m) => [m.type, m.effect]), [['text', SCREEN('celebration')], ['text', null], ['image', BUBBLE('invisible')]]);
    // 给 bot 的是原文（隐形墨水只影响给人看的摘要）
    assert.equal(msgs[0].text, '今天好开心');
    const edited = r.body.updates.find((u) => u.type === 'message_edited');
    assert.deepEqual([edited.message.text, edited.message.effect], ['今天超开心', SCREEN('celebration')]);
    const hist = (await agentReq('GET', `/conversations/${a.id}/messages`)).body.messages;
    assert.deepEqual(hist.filter((m) => m.sender.type === 'user').map((m) => m.effect), [SCREEN('celebration'), null, BUBBLE('invisible')]);
  });

  test('出站：bot 发文字 / 图片 / 语音可带 effect（同一套校验与允许矩阵）；用户端原样看到；幂等重试回原来那条', async () => {
    f = await family({ chat: channelCfg() });
    const a = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    await ev.next('ready');
    let r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'text', text: '恭喜！', clientId: 'upd1-0001', effect: SCREEN('confetti') } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual(r.body.message.effect, SCREEN('confetti'));
    const sse = await ev.next('message.new');
    assert.deepEqual([sse.data.message.sender.type, sse.data.message.effect], ['assistant', SCREEN('confetti')]);
    r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'text', text: '恭喜！', clientId: 'upd1-0001', effect: SCREEN('love') } });
    assert.deepEqual([r.status, r.body.message.effect], [200, SCREEN('confetti')]);
    // 校验
    for (const [effect, code] of [[{ kind: 'bubble', name: 'nope' }, 'bad_effect'], [{ kind: 'screen', name: 'confetti', x: 1 }, 'bad_effect'], ['slam', 'bad_effect']]) {
      r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'text', text: 'x', clientId: `bad-${code}-${Math.random().toString(36).slice(2, 8)}`, effect } });
      assert.deepEqual([r.status, r.body.error.code], [400, code], JSON.stringify(effect));
    }
    const upForm = (bytes, name, type, kind) => { const fd = new FormData(); fd.set('conversationId', a.id); fd.set('kind', kind); fd.set('file', new File([bytes], name, { type })); return fd; };
    const img = (await agentReq('POST', '/files', { form: upForm(PNG, 'p.png', 'image/png', 'image') })).body.file;
    r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'image', fileId: img.id, clientId: 'upd2-0001', effect: SCREEN('lasers') } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'image', fileId: img.id, clientId: 'upd2-0002', effect: BUBBLE('gentle') } });
    assert.deepEqual([r.status, r.body.message.effect], [201, BUBBLE('gentle')]);
    const doc = (await agentReq('POST', '/files', { form: upForm(new TextEncoder().encode('hi'), 'a.txt', 'text/plain', 'file') })).body.file;
    r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'file', fileId: doc.id, clientId: 'upd3-0001', effect: BUBBLE('slam') } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    const wavUp = await agentReq('POST', '/files', { form: upForm(silentWav(600).bytes, 'r.wav', 'audio/wav', 'voice') });
    assert.equal(wavUp.status, 201, JSON.stringify(wavUp.body));
    const wav = wavUp.body.file;
    r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'voice', fileId: wav.id, clientId: 'upd4-0001', effect: SCREEN('echo') } });
    assert.deepEqual([r.status, r.body.error.code], [400, 'effect_not_allowed']);
    r = await agentReq('POST', '/messages', { json: { conversationId: a.id, type: 'voice', fileId: wav.id, clientId: 'upd4-0002', effect: BUBBLE('invisible') } });
    assert.deepEqual([r.status, r.body.message.effect], [201, BUBBLE('invisible')], JSON.stringify(r.body));
    const items = (await f.b.alice.req('GET', `/api/chat/conversations/${a.id}/messages`)).body.items;
    assert.deepEqual(items.map((m) => [m.kind, m.effect]), [['text', SCREEN('confetti')], ['image', BUBBLE('gentle')], ['voice', BUBBLE('invisible')]]);
    // bot 撤回：effect null
    await agentReq('DELETE', `/messages/${items[0].id}`);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${a.id}/messages`)).body.items[0].effect, null);
  });
});

describe('用户设置与迁移', () => {
  test('chat.effects：bool、默认开、登记进 schema（chat 组）；非布尔 400', async () => {
    f = await family();
    assert.equal((await f.b.alice.req('GET', '/api/settings')).body.settings['chat.effects'], true);
    assert.equal((await f.b.alice.req('PUT', '/api/settings', { json: { 'chat.effects': false } })).body.settings['chat.effects'], false);
    assert.equal((await f.b.bob.req('GET', '/api/settings')).body.settings['chat.effects'], true);
    const bad = await f.b.alice.req('PUT', '/api/settings', { json: { 'chat.effects': 'off' } });
    assert.equal(bad.status, 400);
    const item = (await f.b.alice.req('GET', '/api/settings/schema')).body.items.find((x) => x.key === 'chat.effects');
    assert.deepEqual([item.type, item.group, item.default, item.labelKey, item.helpKey], ['bool', 'chat', true, 'settings.user.chat.effects.label', 'settings.user.chat.effects.help']);
    // 关掉不影响收发：后端照样存、照样给 effect
    const d = await dm(f.b.bob, f.users.alice.id);
    const m = (await say(f.b.bob, d.id, 'boom', { effect: BUBBLE('slam') })).body.message;
    const got = (await f.b.alice.req('GET', `/api/chat/conversations/${d.id}/messages`)).body.items.find((x) => x.id === m.id);
    assert.deepEqual(got.effect, BUBBLE('slam'));
  });

  test('迁移 v45：只加 effect_kind / effect_name 两列，旧消息为 NULL（消息对象里 effect = null）', () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 44));
      t.db.exec(`INSERT INTO nweb_chat_conv (uid, type, last_seq, created_ms, updated_ms) VALUES ('c1', 'group', 1, 1, 1);
        INSERT INTO nweb_chat_msg (uid, conv_id, seq, sender_type, kind, body, created_ms) VALUES ('m1', 1, 1, 'user', 'text', 'hi', 7);`);
      const before = t.db.prepare('PRAGMA table_info(nweb_chat_msg)').all().map((c) => c.name);
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 45)), 45);
      const after = t.db.prepare('PRAGMA table_info(nweb_chat_msg)').all().map((c) => c.name);
      assert.deepEqual(after, [...before, 'effect_kind', 'effect_name']);
      const row = t.db.prepare('SELECT effect_kind, effect_name, recalled_ms FROM nweb_chat_msg').get();
      assert.deepEqual({ ...row }, { effect_kind: null, effect_name: null, recalled_ms: null });
      assert.equal(effectOf(row), null);
    } finally {
      t.cleanup();
    }
  });
});

