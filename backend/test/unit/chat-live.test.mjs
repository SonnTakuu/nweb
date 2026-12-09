// 聊天：SSE 实时通道、入站通知与回复转交、家庭助手桥（off / echo / http）、推送、配置（05-聊天.md）。STT 见 chat-stt.test.mjs。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SESSION_ICONS, ICON_COLORS } from '../../src/chat/session-meta.mjs';
import { readFileSync } from 'node:fs';
import { family, dm, say, sendVoice, clientId, openEvents, fakeHttp, fakeSender, fakeSub, PUSH_CONFIG, until, sleep, WEBM } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { parseChatConfig, CHAT_ENV_KEYS, DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { httpAssistant } from '../../src/chat/bridges.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';
import { createHub } from '../../src/chat/hub.mjs';

const NOTIFY_TOKEN = 'notify-token-0123456789abcdef';
const ASSIST_TOKEN = 'assist-token-0123456789abcdef';
const chatCfg = (over = {}) => ({
  ...DEFAULT_CHAT_CONFIG,
  ...over,
  assistant: { ...DEFAULT_CHAT_CONFIG.assistant, ...(over.assistant ?? {}) },
  stt: { ...DEFAULT_CHAT_CONFIG.stt, ...(over.stt ?? {}) },
});

let f;
let extra = [];
afterEach(async () => {
  for (const x of extra) await x.close?.();
  extra = [];
  if (f) { f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});

describe('SSE 实时通道', () => {
  test('ready → 新消息、已读、正在输入、会话变化、未读变化按顺序到达；id 递增；发送者自己的其他标签页也收到', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const evBob = await openEvents(f.nweb, f.b.bob);
    const evAlice = await openEvents(f.nweb, f.b.alice);
    assert.equal(evBob.status, 200);
    const ready = await evBob.next('ready');
    assert.ok(ready.data.connectionId);
    assert.equal(ready.id, null);
    await say(f.b.alice, d.id, 'hello');
    const m = await evBob.next('message.new');
    assert.equal(m.data.message.text, 'hello');
    assert.equal(m.data.message.mine, false);
    assert.equal((await evAlice.next('message.new')).data.message.mine, true);
    const u = await evBob.next('unread');
    assert.deepEqual([u.data.count, u.data.people.unread, u.data.agents.unread], [1, true, false]);
    await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/typing`);
    const t = await evBob.next('typing');
    assert.deepEqual([t.id, t.data.sender.id], [null, f.users.alice.id]);
    // 节流：马上再发一次不广播
    assert.equal((await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/typing`)).body.sent, false);
    await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/read`, { json: { seq: 1 } });
    const rd = await evAlice.next('read');
    assert.deepEqual(rd.data, { conversationId: d.id, userId: f.users.bob.id, seq: 1 });
    await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/mute`, { json: { muted: true } });
    assert.equal((await evBob.next('conversation.update')).data.conversation.muted, true);
    const ids = evBob.events.filter((e) => e.id).map((e) => Number(e.id.split('.')[1]));
    assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
    assert.equal(new Set(ids).size, ids.length);
    await evBob.close();
    await evAlice.close();
  });

  test('Last-Event-ID 续传：补发断线期间的事件；太旧 / 认不出 → resync；断开后连接被清理', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev1 = await openEvents(f.nweb, f.b.bob);
    await say(f.b.alice, d.id, 'one');
    const first = await ev1.next('message.new');
    await ev1.close();
    await until(() => f.nweb.app.hub.count(f.users.bob.id) === 0);
    await say(f.b.alice, d.id, 'two');
    await say(f.b.alice, d.id, 'three');
    const ev2 = await openEvents(f.nweb, f.b.bob, { lastEventId: first.id });
    const a = await ev2.next('message.new');
    const b = await ev2.next('message.new');
    assert.deepEqual([a.data.message.text, b.data.message.text], ['two', 'three']);
    assert.equal(ev2.ofType('resync').length, 0);
    await ev2.close();
    const ev3 = await openEvents(f.nweb, f.b.bob, { lastEventId: 'deadbeef.3' });
    assert.equal((await ev3.next('resync')).data.reason, 'restarted');
    await ev3.close();
    const ev4 = await openEvents(f.nweb, f.b.bob, { query: '?lastEventId=garbage' });
    await ev4.next('resync');
    await ev4.close();
    // 太旧：缓冲只留 3 条的通道
    const hub = createHub({ bufferSize: 3 });
    const c1 = hub.connect(7, {});
    for (let i = 0; i < 6; i++) hub.publish([7], 'x', { i });
    const c2 = hub.connect(7, { lastEventId: `${hub.bootId}.1` });
    const text = await readSome(c2.stream);
    assert.match(text, /event: resync\ndata: \{"reason":"too_old"\}/);
    const c3 = hub.connect(7, { lastEventId: `${hub.bootId}.4` });
    const t3 = await readSome(c3.stream);
    assert.deepEqual([...t3.matchAll(/"i":(\d)/g)].map((x) => Number(x[1])), [4, 5]);
    void c1;
    hub.stop();
  });

  test('每用户最多 5 条连接：第 6 条进来，最早的那条收到 replaced 并断开', async () => {
    f = await family();
    const list = [];
    for (let i = 0; i < 6; i++) { list.push(await openEvents(f.nweb, f.b.bob)); extra.push(list.at(-1)); }
    await list[0].next('replaced');
    await until(() => list[0].closed);
    assert.equal(f.nweb.app.hub.count(f.users.bob.id), 5);
  });

  test('停用 / 登出后推事件时断开（unauthorized）；心跳也会检查', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    await ev.next('ready');
    await f.b.boss.req('PATCH', `/api/admin/users/${f.users.bob.id}`, { json: { disabled: true } });
    await say(f.b.carol, (await dm(f.b.carol, f.users.alice.id)).id, 'x'); // 和 bob 无关
    f.nweb.app.hub.heartbeat();
    await ev.next('unauthorized');
    await until(() => ev.closed);
    assert.equal(f.nweb.app.hub.count(f.users.bob.id), 0);
    void d;
    // 登出：同样
    const ev2 = await openEvents(f.nweb, f.b.carol);
    await ev2.next('ready');
    await f.b.carol.req('POST', '/api/auth/signout');
    f.nweb.app.hub.heartbeat();
    await ev2.next('unauthorized');
  });

  test('presence：上报正在看某个会话且可见；别人的连接 id 不认', async () => {
    f = await family();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    extra.push(ev);
    const { connectionId } = (await ev.next('ready')).data;
    assert.equal((await f.b.bob.req('POST', '/api/chat/presence', { json: { connectionId, conversationId: d.id, visible: true } })).body.ok, true);
    assert.equal(f.nweb.app.hub.isViewing(f.users.bob.id, d.id), true);
    assert.equal((await f.b.alice.req('POST', '/api/chat/presence', { json: { connectionId, conversationId: d.id, visible: true } })).status, 404);
    await f.b.bob.req('POST', '/api/chat/presence', { json: { connectionId, conversationId: d.id, visible: false } });
    assert.equal(f.nweb.app.hub.isViewing(f.users.bob.id, d.id), false);
  });
});

async function readSome(stream, ms = 50) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let out = '';
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await Promise.race([reader.read(), sleep(end - Date.now()).then(() => null)]);
    if (!r || r.done) break;
    out += dec.decode(r.value);
  }
  reader.releaseLock();
  return out;
}

describe('通知会话', () => {
  test('入站接口：没设令牌 = 404；令牌不对 401；发给全部 / 指定用户；clientId 去重；卡片校验；限速', async () => {
    f = await family();
    assert.equal((await browser(f.nweb).req('POST', '/api/chat/notify', { json: {} })).status, 404);
    f.nweb.app.hub.stop(); f.nweb.cleanup();
    f = await family({ chat: chatCfg({ notifyToken: NOTIFY_TOKEN }) });
    const anon = browser(f.nweb);
    const send = (json, token = NOTIFY_TOKEN) => anon.req('POST', '/api/chat/notify', { json, headers: { authorization: `Bearer ${token}` } });
    assert.equal((await send({ to: 'all', card: { title: 'x' } }, 'wrong-token-0123456789')).status, 401);
    assert.equal((await anon.req('POST', '/api/chat/notify', { json: { to: 'all', card: { title: 'x' } } })).status, 401);
    // 会话 Cookie 不算令牌
    assert.equal((await f.b.boss.req('POST', '/api/chat/notify', { json: { to: 'all', card: { title: 'x' } } })).status, 401);
    const card = { source: 'backup', title: '备份完成', body: '昨晚 3:00 的备份成功', action: { label: '查看', url: '/settings/' } };
    let r = await send({ to: 'all', card, clientId: 'backup-2026-11-12' });
    assert.equal(r.status, 201);
    assert.equal(r.body.delivered, 4);
    r = await send({ to: 'all', card, clientId: 'backup-2026-11-12' });
    assert.equal(r.body.delivered, 0);
    r = await send({ to: [f.users.bob.id, 9999], card: { title: '只给 bob' } });
    assert.deepEqual([r.body.delivered, r.body.skipped], [1, 1]);
    const items = (await f.b.bob.req('GET', '/api/chat/conversations/notify/messages')).body.items;
    assert.deepEqual(items.map((m) => [m.kind, m.sender.type, m.card.title]), [['card', 'system', '备份完成'], ['card', 'system', '只给 bob']]);
    assert.deepEqual(items[0].card, { source: 'backup', title: '备份完成', body: '昨晚 3:00 的备份成功', action: { url: '/settings/', label: '查看' } });
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations/notify/messages')).body.items.length, 1);
    for (const bad of [{ title: '' }, { title: 'x', action: { url: 'javascript:alert(1)' } }, { title: 'x', action: { url: 'http://evil.example' } }, { title: 'x', source: 'BAD SOURCE' }, { title: 'x', extra: 1 }]) {
      assert.equal((await send({ to: 'all', card: bad })).body.error.code, 'bad_card', JSON.stringify(bad));
    }
    // 限速：每来源每分钟 60 次（上面已经用了 10 次）
    let last;
    for (let i = 0; i < 55; i++) last = await send({ to: [f.users.bob.id], card: { title: `n${i}` } });
    assert.equal(last.status, 429);
    assert.ok(last.headers.get('retry-after'));
    // 日志不带卡片内容
    assert.ok(!f.nweb.logs.some((l) => l.includes('备份完成')));
  });

  test('用户在通知会话里回复：作为普通消息存下；助手没开时只存不转；注入的处理器拿到被回复的卡片', async () => {
    const seen = [];
    f = await family({ chatOpts: { notifyReplyHandler: (x) => { seen.push(x); return x.forwardToAssistant(); } } });
    f.nweb.app.chat.notifySystem([f.users.bob.id], { source: 'calendar', title: '明天 9 点体检' });
    const card = (await f.b.bob.req('GET', '/api/chat/conversations/notify/messages')).body.items[0];
    const r = await say(f.b.bob, 'notify', '改到下午吧', { replyTo: card.id });
    assert.equal(r.status, 201);
    await until(() => seen.length === 1);
    assert.deepEqual([seen[0].card.title, seen[0].card.id, seen[0].messageId], ['明天 9 点体检', card.id, r.body.message.id]);
    await sleep(20);
    const items = (await f.b.bob.req('GET', '/api/chat/conversations/notify/messages')).body.items;
    assert.equal(items.length, 2); // 助手没开：只存不转
  });

  test('默认处理器 + echo 助手：回复转给助手（带卡片上下文），助手的回复出现在通知会话里', async () => {
    f = await family({ chat: chatCfg({ assistant: { bridge: 'echo' } }) });
    f.nweb.app.chat.notifySystem([f.users.bob.id], { source: 'system', title: '水费到期' });
    const r = await say(f.b.bob, 'notify', '已经交了');
    assert.equal(r.status, 201);
    const reply = await until(async () => (await f.b.bob.req('GET', '/api/chat/conversations/notify/messages')).body.items.find((m) => m.sender.type === 'assistant'));
    assert.equal(reply.text, 'echo: 已经交了 (re: 水费到期)');
    assert.equal(reply.replyTo.id, r.body.message.id);
  });
});

describe('家庭助手桥', () => {
  test('echo：文字往返；语音 → 语音 + 文字（内置静音 WAV）；SSE 有正在输入和增量', async () => {
    f = await family({ chat: chatCfg({ assistant: { bridge: 'echo' } }) });
    assert.equal((await browser(f.nweb).req('GET', '/api/config')).body.chat.assistant.available, true);
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    const aid = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation.id; // 0.6.3：别名 assistant 删掉了
    await say(f.b.alice, aid, '你好');
    const typing = await ev.next('typing');
    assert.equal(typing.data.sender.type, 'assistant');
    assert.equal((await ev.next('assistant.delta')).data.text, 'echo:');
    let m;
    do m = await ev.next('message.new'); while (m.data.message.sender.type !== 'assistant');
    assert.equal(m.data.message.text, 'echo: 你好');
    const v = await sendVoice(f.b.alice, aid, { durationMs: 1500 });
    assert.equal(v.status, 201);
    const vr = await until(async () => (await f.b.alice.req('GET', `/api/chat/conversations/${aid}/messages`)).body.items.filter((x) => x.sender.type === 'assistant')[1]);
    assert.equal(vr.kind, 'voice');
    assert.equal(vr.voice.mime, 'audio/wav');
    assert.ok(!('transcript' in vr.voice)); // 0.6.3 删掉 voice.transcript（只用消息上的 transcript）
    assert.equal(vr.voice.heard, false);
    const audio = await f.b.alice.req('GET', vr.voice.url);
    assert.equal(Buffer.from(audio.bytes).toString('latin1', 8, 12), 'WAVE');
  });

  test('http 同步：带 agent、用户、会话、消息，Bearer 令牌；语音给签名地址（改签名 / 过期取不到）', async () => {
    let voiceFetch = null;
    const svc = await fakeHttp(async (req, res) => {
      if (req.json?.message?.voice) {
        const u = new URL(req.json.message.voice.url);
        voiceFetch = { path: u.pathname + u.search, ok: null };
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ reply: { text: `sora 收到：${req.json.message.text ?? '语音'}` } }));
    });
    extra.push(svc);
    f = await family({ chat: chatCfg({ assistant: { bridge: 'http', url: svc.url, token: ASSIST_TOKEN, agent: 'sora', timeoutMs: 5000 } }) });
    const aid = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation.id; // 0.6.3：别名 assistant 删掉了
    await say(f.b.alice, aid, '明天天气');
    const reply = await until(async () => (await f.b.alice.req('GET', `/api/chat/conversations/${aid}/messages`)).body.items.find((x) => x.sender.type === 'assistant'));
    assert.equal(reply.text, 'sora 收到：明天天气');
    const req = svc.requests[0];
    assert.equal(req.headers.authorization, `Bearer ${ASSIST_TOKEN}`);
    assert.equal(req.json.agent, 'sora');
    assert.deepEqual([req.json.user.id, req.json.user.username, req.json.user.lang], [f.users.alice.id, 'alice', 'en']);
    assert.equal(req.json.message.kind, 'text');
    assert.equal(req.json.callback.url, 'https://nweb.test/api/chat/assistant/reply');
    assert.equal(req.headers['x-nweb-request-id'], req.json.requestId);
    // 语音：签名地址
    await sendVoice(f.b.alice, aid);
    await until(() => voiceFetch);
    const ok = await browser(f.nweb).req('GET', voiceFetch.path);
    assert.equal(ok.status, 200);
    assert.equal([...ok.bytes.subarray(0, 4)].join(','), '26,69,223,163');
    assert.equal((await browser(f.nweb).req('GET', voiceFetch.path.replace(/sig=(.)/, (_, ch) => `sig=${ch === 'A' ? 'B' : 'A'}`))).status, 404); // 一定改掉一个字符
    assert.equal((await browser(f.nweb).req('GET', voiceFetch.path.replace(/exp=\d+/, 'exp=1'))).status, 404);
    // 日志不带消息内容和令牌
    assert.ok(!f.nweb.logs.some((l) => l.includes('明天天气') || l.includes(ASSIST_TOKEN)));
  });

  test('http 异步：202 后经回调送回（令牌、未知请求、重复回复、流式增量）', async () => {
    const svc = await fakeHttp(async (req, res) => { res.writeHead(202); res.end(); });
    extra.push(svc);
    f = await family({ chat: chatCfg({ assistant: { bridge: 'http', url: svc.url, token: ASSIST_TOKEN, agent: 'sora', timeoutMs: 5000 } }) });
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    const aid = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation.id; // 0.6.3：别名 assistant 删掉了
    await say(f.b.alice, aid, '讲个笑话');
    await until(() => svc.requests.length === 1);
    const { requestId } = svc.requests[0].json;
    const anon = browser(f.nweb);
    const cb = (json, token = ASSIST_TOKEN) => anon.req('POST', '/api/chat/assistant/reply', { json, headers: { authorization: `Bearer ${token}` } });
    assert.equal((await cb({ requestId, text: 'x' }, 'bad-token-0123456789abc')).status, 401);
    assert.equal((await cb({ requestId: 'nope', text: 'x' })).body.error.code, 'unknown_request');
    assert.equal((await cb({ requestId, text: '从前有', final: false })).body.final, false);
    assert.equal((await ev.next('assistant.delta')).data.text, '从前有');
    const done = await cb({ requestId, text: '从前有座山。' });
    assert.equal(done.body.final, true);
    assert.equal((await cb({ requestId, text: 'again' })).body.error.code, 'already_replied');
    const items = (await f.b.alice.req('GET', `/api/chat/conversations/${aid}/messages`)).body.items;
    assert.deepEqual(items.map((m) => [m.sender.type, m.text]), [['user', '讲个笑话'], ['assistant', '从前有座山。']]);
  });

  test('超时、对方出错 → 会话里落一条「助手暂时没有回应」；超时后迟到的回复（宽限期内）仍然收下；503 重试一次后成功', async () => {
    let mode = 'hang';
    let calls = 0;
    const svc = await fakeHttp(async (req, res) => {
      calls++;
      if (mode === 'hang') return; // 不回
      if (mode === '500') { res.writeHead(500); res.end(); return; }
      if (mode === 'flaky' && calls % 2 === 1) { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ reply: { text: 'ok' } }));
    });
    extra.push(svc);
    const cfg = chatCfg({ assistant: { bridge: 'http', url: svc.url, token: ASSIST_TOKEN, agent: 'sora', timeoutMs: 2000 } });
    f = await family({ chat: cfg, chatOpts: { assistant: httpAssistant({ url: svc.url, token: ASSIST_TOKEN, agent: 'sora', timeoutMs: 2000, retryDelayMs: 10 }) } });
    const aid = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation.id; // 0.6.3：别名 assistant 删掉了
    const list = async () => (await f.b.alice.req('GET', `/api/chat/conversations/${aid}/messages`)).body.items;
    await say(f.b.alice, aid, 'hello?');
    const sys = await until(async () => (await list()).find((m) => m.kind === 'system'), { timeout: 20000 });
    assert.equal(sys.system.code, 'assistant_no_response');
    // 迟到的回调
    const { requestId } = svc.requests[0].json;
    const late = await browser(f.nweb).req('POST', '/api/chat/assistant/reply', { json: { requestId, text: '刚才走神了' }, headers: { authorization: `Bearer ${ASSIST_TOKEN}` } });
    assert.equal(late.status, 200);
    assert.ok((await list()).some((m) => m.text === '刚才走神了'));
    mode = '500';
    await say(f.b.alice, aid, 'again');
    await until(async () => (await list()).filter((m) => m.kind === 'system').length === 2, { timeout: 20000 });
    mode = 'flaky'; calls = 0;
    await say(f.b.alice, aid, 'third');
    await until(async () => (await list()).some((m) => m.text === 'ok'), { timeout: 20000 });
    assert.equal(calls, 2);
    assert.equal((await list()).filter((m) => m.kind === 'system').length, 2);
  });

  test('off：回调接口关闭（404），语音签名地址也取不到别的文件', async () => {
    f = await family();
    assert.equal((await browser(f.nweb).req('POST', '/api/chat/assistant/reply', { json: { requestId: 'x' }, headers: { authorization: `Bearer ${ASSIST_TOKEN}` } })).status, 404);
    assert.equal((await browser(f.nweb).req('GET', '/api/chat/assistant/voice/abc?exp=99999999999&sig=x')).status, 404);
  });
});

// 语音转文字：0.6.2 起改成 OpenAI 兼容接口 + 自动转写队列，单测在 chat-stt.test.mjs。

describe('推送', () => {
  async function withPush(opts = {}) {
    const sender = fakeSender();
    f = await family({ push: PUSH_CONFIG, pushSend: sender.send, ...opts });
    for (const who of ['alice', 'bob', 'carol']) assert.equal((await f.b[who].req('POST', '/api/push/subscribe', { json: fakeSub() })).status, 201);
    return sender;
  }
  const settle = async () => { await f.nweb.app.push.idle(); };

  test('成员消息 chat.member：发给其他成员（不发自己）；url、tag；群聊标题带群名；静音的不推；关了预览不带内容', async () => {
    const sender = await withPush();
    const d = await dm(f.b.alice, f.users.bob.id);
    await say(f.b.alice, d.id, '在吗');
    await settle();
    assert.equal(sender.calls.length, 1);
    const p = sender.calls[0].payload;
    assert.deepEqual([p.kind, p.title, p.body, p.url, p.tag], ['chat.member', 'Alice', '在吗', `/chat/list/~c/${d.id}`, `chat:${d.id}`]);
    // 群聊
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id, f.users.carol.id], title: '周末' } })).body.conversation;
    sender.calls.length = 0;
    await say(f.b.alice, g.id, '去哪');
    await settle();
    assert.equal(sender.calls.length, 2);
    assert.equal(sender.calls[0].payload.title, 'Alice · 周末');
    // 静音
    await f.b.bob.req('PUT', `/api/chat/conversations/${g.id}/mute`, { json: { muted: true } });
    sender.calls.length = 0;
    await say(f.b.alice, g.id, '还去吗');
    await settle();
    assert.equal(sender.calls.length, 1);
    // 关预览
    await f.b.carol.req('PUT', '/api/settings', { json: { 'push.preview': false } });
    sender.calls.length = 0;
    await say(f.b.alice, g.id, '秘密内容');
    await settle();
    assert.equal(sender.calls[0].payload.body, 'New message from Alice');
    assert.ok(!JSON.stringify(sender.calls).includes('秘密内容'));
    assert.ok(!JSON.stringify(sender.calls).includes('周末'));
    // 关掉成员消息这一项
    await f.b.carol.req('PUT', '/api/settings', { json: { 'push.chat.member': false } });
    sender.calls.length = 0;
    await say(f.b.alice, g.id, 'x');
    await settle();
    assert.equal(sender.calls.length, 0);
    // 图片、语音：正文是按接收者语言的占位
    await f.b.bob.req('PUT', '/api/settings', { json: { lang: 'zh' } });
    sender.calls.length = 0;
    await sendVoice(f.b.alice, d.id);
    await settle();
    assert.equal(sender.calls[0].payload.body, '[语音]');
  });

  test('正开着这个会话且页面可见：不推；不可见了照推', async () => {
    const sender = await withPush();
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    extra.push(ev);
    const { connectionId } = (await ev.next('ready')).data;
    await f.b.bob.req('POST', '/api/chat/presence', { json: { connectionId, conversationId: d.id, visible: true } });
    await say(f.b.alice, d.id, 'a');
    await settle();
    assert.equal(sender.calls.length, 0);
    await f.b.bob.req('POST', '/api/chat/presence', { json: { connectionId, conversationId: d.id, visible: false } });
    await say(f.b.alice, d.id, 'b');
    await settle();
    assert.equal(sender.calls.length, 1);
    // 连接断了：照推
    await f.b.bob.req('POST', '/api/chat/presence', { json: { connectionId, conversationId: d.id, visible: true } });
    await ev.close();
    await until(() => f.nweb.app.hub.count(f.users.bob.id) === 0);
    await say(f.b.alice, d.id, 'c');
    await settle();
    assert.equal(sender.calls.length, 2);
  });

  test('通知 chat.notify（通知静音时不推）；助手回复 chat.assistant（发送者名 = 助手名）；停用的人不推', async () => {
    const sender = await withPush({ chat: chatCfg({ assistant: { bridge: 'echo' } }) });
    f.nweb.app.chat.notifySystem([f.users.bob.id, f.users.carol.id], { source: 'system', title: '停水通知' });
    await settle();
    assert.deepEqual(sender.calls.map((c) => [c.payload.kind, c.payload.body]), [['chat.notify', '停水通知'], ['chat.notify', '停水通知']]);
    await f.b.bob.req('PUT', '/api/chat/conversations/notify/mute', { json: { muted: true } });
    assert.equal((await f.b.bob.req('GET', '/api/settings')).body.settings['chat.notify_mute'], true);
    sender.calls.length = 0;
    f.nweb.app.chat.notifySystem('all', { title: '第二条' });
    await settle();
    assert.equal(sender.calls.length, 2); // alice、carol（bob 静音了；boss 没订阅）
    sender.calls.length = 0;
    const aid = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation.id; // 0.6.3：别名 assistant 删掉了
    await say(f.b.alice, aid, 'hi');
    await until(() => sender.calls.length === 1);
    assert.deepEqual([sender.calls[0].payload.kind, sender.calls[0].payload.title, sender.calls[0].payload.body], ['chat.assistant', 'Home Assistant', 'echo: hi']);
    // 停用
    const d = await dm(f.b.alice, f.users.carol.id);
    f.nweb.setUser(f.users.carol.id, { rowStatus: 'ARCHIVED' });
    sender.calls.length = 0;
    f.nweb.app.chat.notifySystem([f.users.carol.id], { title: 'x' });
    await settle();
    assert.equal(sender.calls.length, 0);
    void d;
  });
});

describe('配置', () => {
  const BASE = { NWEB_PORT: '1', NWEB_PUBLIC_ORIGIN: 'https://x.example', NWEB_DB_PATH: '/x.db', NWEB_DATA_DIR: '/x', NWEB_SECRET_KEY: 'a'.repeat(64) };
  test('parseChatConfig：默认全关；http 桥要地址、令牌、agent；令牌太短拒绝；报错不带值', () => {
    const c = loadConfig(BASE).chat;
    assert.deepEqual([c.assistant.bridge, c.notifyToken, c.stt.bridge, c.tts.bridge, c.assistant.timeoutMs], ['off', null, 'off', 'off', 60_000]);
    assert.equal(loadConfig({ ...BASE, NWEB_ASSISTANT_BRIDGE: 'echo' }).chat.assistant.bridge, 'echo');
    const ok = loadConfig({ ...BASE, NWEB_ASSISTANT_BRIDGE: 'http', NWEB_ASSISTANT_AGENT: 'sora', NWEB_ASSISTANT_URL: 'http://hermes:8080/nweb', NWEB_ASSISTANT_TOKEN: ASSIST_TOKEN, NWEB_ASSISTANT_NAME: 'en:Sora|zh:小空' }).chat;
    assert.deepEqual([ok.assistant.agent, ok.assistant.url, ok.assistant.names.zh, ok.assistant.names.ja], ['sora', 'http://hermes:8080/nweb', '小空', 'Sora']);
    const secret = 'super-secret-value-should-not-leak';
    for (const env of [
      { NWEB_ASSISTANT_BRIDGE: 'magic' },
      { NWEB_ASSISTANT_BRIDGE: 'http', NWEB_ASSISTANT_AGENT: 'sora', NWEB_ASSISTANT_TOKEN: ASSIST_TOKEN },
      { NWEB_ASSISTANT_BRIDGE: 'http', NWEB_ASSISTANT_URL: 'http://h/', NWEB_ASSISTANT_TOKEN: ASSIST_TOKEN },
      { NWEB_ASSISTANT_BRIDGE: 'http', NWEB_ASSISTANT_AGENT: 'sora', NWEB_ASSISTANT_URL: `ftp://${secret}`, NWEB_ASSISTANT_TOKEN: ASSIST_TOKEN },
      { NWEB_NOTIFY_TOKEN: 'short' },
      { NWEB_NOTIFY_TOKEN: `${secret} with space` },
      { NWEB_ASSISTANT_TIMEOUT_SEC: '1' },
    ]) {
      assert.throws(() => loadConfig({ ...BASE, ...env }), (err) => err instanceof ConfigError && !err.message.includes(secret), JSON.stringify(env));
    }
    assert.equal(parseChatConfig({ NWEB_NOTIFY_TOKEN: NOTIFY_TOKEN }).notifyToken, NOTIFY_TOKEN);
  });

  test('.env.example 列了聊天的全部键；/api/config 不带任何令牌和地址', async () => {
    const example = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
    for (const k of CHAT_ENV_KEYS) assert.match(example, new RegExp(`^${k}=`, 'm'), k);
    const svc = await fakeHttp(async (req, res) => { res.writeHead(202); res.end(); });
    extra.push(svc);
    f = await family({ chat: chatCfg({ notifyToken: NOTIFY_TOKEN, assistant: { bridge: 'http', url: svc.url, token: ASSIST_TOKEN, agent: 'sora', names: { en: 'Sora', zh: 'Sora', ja: 'Sora' } } }) });
    const r = await browser(f.nweb).req('GET', '/api/config');
    assert.deepEqual(r.body.chat.assistant, { icons: SESSION_ICONS, iconColors: ICON_COLORS, enabled: true, available: true, name: { en: 'Sora', zh: 'Sora', ja: 'Sora' }, avatarUrl: '', intro: { en: '', zh: '', ja: '' }, mode: 'http' });
    assert.equal(r.body.chat.notifyInbound, true);
    const text = JSON.stringify(r.body);
    for (const s of [NOTIFY_TOKEN, ASSIST_TOKEN, svc.url, 'sora"']) assert.ok(!text.includes(s), s);
  });
});
