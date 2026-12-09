// 跨 App 聊天面（T-372，core connect v1 /chat ← src/connect-chat.mjs）：SDGs 凭宇点令牌读写 Home 的同一份聊天。
// 真服务（真 SQLite、真聊天服务和实时通道），令牌走完整的 OpenID 登录取得。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login } from './helpers.mjs';
import { sleep, say, dm } from './chat-helpers.mjs';
import { createOidcClient } from '#digitaq-core/oidc/client.mjs';

const CB = 'https://sora.test/api/auth/sso/callback';
const SCOPES = ['openid', 'profile', 'family:read', 'chat:read', 'chat:write'];
const PW = (n) => `${n}-password-1`;
const fakeAssistant = { name: 'fake', available: true, async send(req, emit) { emit({ type: 'final', text: '今晚要加班，早上提过一次' }); } };
const CHAT = '/api/connect/v1/chat';

let nweb, users, T, cookie, tok;
beforeEach(async () => {
  T = Date.now();
  nweb = makeNweb({ now: () => T, chatOpts: { mediationOpts: { sweepMs: 0 }, assistant: fakeAssistant }, oidcProvider: { enabled: true, brand: 'TYDD', clients: [{ clientId: 'sora', name: 'Sora', redirectUris: [CB], secret: 'sora-secret-for-tests-0001', firstParty: true }] } });
  users = {};
  for (const n of ['alice', 'bob', 'carol']) users[n] = await nweb.addUser({ username: n, password: PW(n), nickname: n[0].toUpperCase() + n.slice(1) });
  cookie = {};
  for (const n of Object.keys(users)) cookie[n] = await login(nweb, n, PW(n));
  tok = {};
  for (const n of Object.keys(users)) tok[n] = await accessToken(n, SCOPES);
});
afterEach(() => { nweb.app.chat.mediation?.stopTimer(); nweb.app.agentChannel?.close(); nweb.app.hub.stop(); nweb.cleanup(); });

const fetchImpl = (url, init = {}) => { const u = new URL(url); return nweb.app.request(u.pathname + u.search, { ...init, signal: undefined }); };
async function accessToken(name, scopes) {
  const c = createOidcClient({ issuer: 'https://nweb.test', clientId: 'sora', clientSecret: 'sora-secret-for-tests-0001', redirectUri: CB, scopes, fetchImpl });
  const b = browser(nweb);
  const s = await c.start();
  const u = new URL(s.url);
  let r = await b.req('GET', u.pathname + u.search);
  const html = r.bytes.toString();
  const f = Object.fromEntries([...html.matchAll(/name="(rid|csrf)" value="([^"]+)"/g)].map((m) => [m[1], m[2]]));
  r = await b.req('POST', '/oauth/login', { form: new URLSearchParams({ ...f, username: name, password: PW(name) }), headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  r = await b.req('GET', r.headers.get('location'));
  assert.equal(r.status, 302);
  const back = new URL(r.headers.get('location'));
  return (await c.callback({ state: back.searchParams.get('state'), cookieState: s.state, code: back.searchParams.get('code') })).tokens.accessToken;
}
const api = (name, path, { method = 'GET', json, token = tok[name] } = {}) => nweb.app.request(CHAT + path, {
  method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(json ? { 'content-type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined,
});
const j = async (res) => res.json();
const cid = () => `c-${Math.random().toString(36).slice(2, 12)}`;
// alice 和 bob 在人物图里各建自己的节点，再连伴侣线（和 Home 的家人关系页同一条路）。
async function makeSpouses() {
  const node = async (n) => (await cookie[n].req('POST', '/api/people-graph/persons', { json: { userId: users[n].id } })).body.node.id;
  const a = await node('alice'), b = await node('bob');
  const r = await cookie.alice.req('POST', '/api/people-graph/edges', { json: { kind: 'partner', fromId: a, toId: b, dateKind: 'met', date: '2010-02-01' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
}

test('无令牌 401；令牌没带 chat 范围 403', async () => {
  for (const p of ['/spouse', '/assistant', '/conversations/x/messages', '/events']) assert.equal((await api('alice', p, { token: null })).status, 401, p);
  assert.equal((await api('alice', '/conversations/x/messages', { method: 'POST', token: null, json: { text: 'x' } })).status, 401);
  const noChat = await accessToken('alice', ['openid', 'profile', 'family:read']);
  const r = await api('alice', '/assistant', { token: noChat });
  assert.equal(r.status, 403);
  assert.equal((await j(r)).error.code, 'token_scope');
});

test('妻子没设 404 spouse_unset；设了之后 spouse、assistant 都取得到，成员是令牌 sub', async () => {
  const none = await api('alice', '/spouse');
  assert.equal(none.status, 404);
  assert.equal((await j(none)).error.code, 'spouse_unset');
  await makeSpouses();
  const sp = (await j(await api('alice', '/spouse'))).conversation;
  assert.equal(sp.type, 'dm');
  assert.deepEqual(sp.members.map((m) => m.sub).sort(), [String(users.alice.id), String(users.bob.id)].sort());
  assert.equal(sp.id, sp.uid);
  const as = (await j(await api('alice', '/assistant'))).conversation;
  assert.equal(as.type, 'assistant');
  assert.equal((await j(await api('alice', '/assistant'))).conversation.id, as.id, '再取是同一条，不重复建');
  // Home 里的同一条：用 Home 会话看得到同一个会话 id
  assert.equal((await cookie.alice.req('GET', `/api/chat/conversations/${sp.id}`)).status, 200);
  // 反方向：bob 取到的是同一条单聊
  assert.equal((await j(await api('bob', '/spouse'))).conversation.id, sp.id);
});

test('只开两条会话：别的 cid 一律 403（和别人的单聊、第二条助手会话）', async () => {
  await makeSpouses();
  await j(await api('alice', '/assistant')); // 主助手会话先建好
  const carolDm = await dm(cookie.alice, users.carol.id);
  const second = (await cookie.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
  const ok = (await j(await api('alice', '/spouse'))).conversation.id;
  for (const id of [carolDm.id, second.id]) {
    for (const [p, method, json] of [['/messages', 'GET'], ['/messages', 'POST', { text: 'x', clientId: cid() }], ['/read', 'PUT', { seq: 1 }], ['/mediation', 'GET'], ['/mediation', 'PUT', { enabled: true }], ['/mediation/batch', 'GET'], ['/mediation/revise', 'POST', { note: 'x' }], ['/mediation/answer', 'POST', { text: 'x' }], ['/mediation/cancel', 'POST']]) {
      const r = await api('alice', `/conversations/${id}${p}`, { method, json });
      assert.equal(r.status, 403, `${method} ${id}${p}`);
      assert.equal((await j(r)).error.code, 'chat_forbidden');
    }
  }
  assert.equal((await api('alice', `/conversations/${ok}/messages`)).status, 200);
  assert.equal((await api('alice', '/events?cid=' + carolDm.id)).status, 403);
  // 自己不在的会话（carol 和 bob 之间的）也是 403，不是 404（不暴露有没有）
  const other = await dm(cookie.bob, users.carol.id);
  assert.equal((await api('alice', `/conversations/${other.id}/messages`)).status, 403);
});

test('发消息 clientId 幂等；Home 里只有一条；对方的未读和已读位置同步', async () => {
  await makeSpouses();
  const conv = (await j(await api('alice', '/spouse'))).conversation;
  const id = cid();
  const a = await api('alice', `/conversations/${conv.id}/messages`, { method: 'POST', json: { text: '到家了', clientId: id } });
  assert.equal(a.status, 201);
  const m1 = (await j(a)).message;
  assert.equal(m1.senderSub, String(users.alice.id));
  assert.equal(m1.body, '到家了');
  const b = await api('alice', `/conversations/${conv.id}/messages`, { method: 'POST', json: { text: '到家了', clientId: id } });
  assert.equal(b.status, 200);
  assert.equal((await j(b)).message.id, m1.id);
  const list = (await j(await api('bob', `/conversations/${conv.id}/messages`))).items;
  assert.deepEqual(list.map((m) => m.body), ['到家了']);
  const home = (await cookie.bob.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items;
  assert.deepEqual(home.map((m) => m.id), [m1.id], 'Home 和 connect 是同一份');
  // bob 未读 1 → 标已读 → 0；alice 那边的已读位置跟着走
  assert.equal((await j(await api('bob', '/spouse'))).conversation.unread, 1);
  assert.equal((await cookie.bob.req('GET', '/api/chat/unread')).body.count, 1);
  const rd = await api('bob', `/conversations/${conv.id}/read`, { method: 'PUT', json: { seq: m1.seq } });
  assert.equal(rd.status, 200);
  assert.equal((await j(await api('bob', '/spouse'))).conversation.unread, 0);
  assert.equal((await cookie.bob.req('GET', '/api/chat/unread')).body.count, 0, 'Home 里也清零');
  assert.equal((await j(await api('alice', '/spouse'))).conversation.peerReadSeq, m1.seq);
  assert.equal((await j(await api('alice', `/conversations/${conv.id}/messages`))).items[0].status, 'read');
  // 反过来 Home 里发、connect 读
  await say(cookie.bob, conv.id, '好的');
  assert.deepEqual((await j(await api('alice', `/conversations/${conv.id}/messages`))).items.map((m) => m.body), ['到家了', '好的']);
  assert.equal((await j(await api('alice', '/spouse'))).conversation.unread, 1);
});

test('events：收到 message.new；只有这两条会话的事件；unread 换成合计；presence', async () => {
  await makeSpouses();
  const conv = (await j(await api('alice', '/spouse'))).conversation;
  const carolDm = await dm(cookie.alice, users.carol.id);
  const res = await api('alice', '/events');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  (async () => { for (;;) { const { value, done } = await reader.read().catch(() => ({ done: true })); if (done) return; text += dec.decode(value, { stream: true }); } })();
  const until = async (re, ms = 3000) => { for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(20)) if (re.test(text)) return true; return false; };
  assert.ok(await until(/event: ready/));
  const connectionId = JSON.parse(/event: ready\ndata: (.*)/.exec(text)[1]).connectionId;
  // 先来一条别人（carol）发给 alice 的 → 不能出现；再来 bob 发的 → 出现
  await say(cookie.carol, (await dm(cookie.carol, users.alice.id)).id, '偷看测试');
  await say(cookie.bob, conv.id, '路上小心');
  assert.ok(await until(/event: message\.new\ndata: .*路上小心/));
  assert.match(text, /event: message\.new\ndata: \{"conversationId":"[^"]+","message":\{"id":"[^"]+","seq":1,"senderSub":"/, '事件里的消息和 REST 同一个形状');
  assert.ok(await until(/event: conversation\.update\ndata: \{"conversation":\{"id":"[^"]+","uid":/), 'conversation.update 里的会话也是对外形状');
  assert.ok(await until(/event: unread\ndata: \{"count":1\}/), text);
  assert.doesNotMatch(text, /偷看测试/);
  assert.doesNotMatch(text, new RegExp(carolDm.id));
  assert.doesNotMatch(text, /people\.update/);
  // presence：连接号对得上 200，对不上 404；别的会话 403
  const pr = (conversationId, id = connectionId) => api('alice', '/presence', { method: 'POST', json: { connectionId: id, conversationId, visible: true, active: true } });
  assert.equal((await pr(conv.id)).status, 200);
  assert.equal((await pr(conv.id, 'nope')).status, 404);
  assert.equal((await pr(carolDm.id)).status, 403);
  assert.equal(nweb.app.hub.isViewing(users.alice.id, conv.id), true);
  await reader.cancel();
});

test('中间人（connect 镜像）：开关→发消息进批→满两分钟整理→确认；确认后发送者未读 0、对方 1，原话可点开', async () => {
  await makeSpouses();
  const conv = (await j(await api('alice', '/spouse'))).conversation;
  const on = await api('alice', `/conversations/${conv.id}/mediation`, { method: 'PUT', json: { enabled: true } });
  assert.equal(on.status, 200);
  assert.equal((await j(on)).enabled, true);
  assert.equal((await j(await api('bob', `/conversations/${conv.id}/mediation`))).enabled, true, '两人共用一个开关');
  for (const t of ['我今晚要加班', '早上跟你提过一次']) {
    const r = await api('alice', `/conversations/${conv.id}/messages`, { method: 'POST', json: { text: t, clientId: cid() } });
    assert.equal(r.status, 201);
    assert.equal((await j(r)).mediation.state, 'collecting');
  }
  assert.deepEqual((await j(await api('bob', `/conversations/${conv.id}/messages`))).items.filter((m) => m.senderType === 'user'), [], '确认前对方看不到');
  assert.equal((await j(await api('alice', `/conversations/${conv.id}/mediation/batch`))).batch.state, 'collecting');
  T += 120_000;
  nweb.app.chat.mediation.sweep();
  await sleep(50);
  const batch = (await j(await api('alice', `/conversations/${conv.id}/mediation/batch`))).batch;
  assert.equal(batch.state, 'confirming');
  assert.deepEqual(batch.original, ['我今晚要加班', '早上跟你提过一次']);
  const conf = await api('alice', `/conversations/${conv.id}/mediation/confirm`, { method: 'POST', json: {} });
  assert.equal(conf.status, 200);
  assert.equal((await j(await api('alice', '/spouse'))).conversation.unread, 0, '确认后发送者未读 0');
  assert.equal((await j(await api('bob', '/spouse'))).conversation.unread, 1, '对方未读 1');
  const relay = (await j(await api('bob', `/conversations/${conv.id}/messages`))).items.find((m) => m.mediation);
  assert.equal(relay.senderType, 'assistant');
  assert.deepEqual(relay.mediation.original, ['我今晚要加班', '早上跟你提过一次']);
  // 急事直发：不进批
  const urgent = await api('alice', `/conversations/${conv.id}/messages`, { method: 'POST', json: { text: '快回电话', clientId: cid(), urgent: true } });
  assert.equal(urgent.status, 201);
  assert.equal((await j(urgent)).message.body, '快回电话');
  // 再说一句进新的一批，放弃它
  assert.equal((await api('alice', `/conversations/${conv.id}/messages`, { method: 'POST', json: { text: '算了', clientId: cid() } })).status, 201);
  assert.equal((await api('alice', `/conversations/${conv.id}/mediation/cancel`, { method: 'POST' })).status, 200);
  assert.equal((await j(await api('alice', `/conversations/${conv.id}/mediation/batch`))).batch, null);
});

test('中间人（connect 镜像）：revise 回 summarizing 再出稿；answer 在非 asking 409；系统消息带 system:{code,actorId(sub)}', async () => {
  await makeSpouses();
  const conv = (await j(await api('alice', '/spouse'))).conversation;
  await api('alice', `/conversations/${conv.id}/mediation`, { method: 'PUT', json: { enabled: true } });
  const sys = (await j(await api('bob', `/conversations/${conv.id}/messages`))).items.find((m) => m.kind === 'system');
  assert.deepEqual(sys.system, { code: 'mediation_on', actorId: String(users.alice.id) }, '开启提示带 code 与 actor 的 sub');
  await api('alice', `/conversations/${conv.id}/messages`, { method: 'POST', json: { text: '我今晚要加班', clientId: cid() } });
  T += 120_000; nweb.app.chat.mediation.sweep(); await sleep(50);
  assert.equal((await j(await api('alice', `/conversations/${conv.id}/mediation/batch`))).batch.state, 'confirming');
  assert.equal((await api('alice', `/conversations/${conv.id}/mediation/answer`, { method: 'POST', json: { text: 'x' } })).status, 409);
  assert.equal((await api('alice', `/conversations/${conv.id}/mediation/revise`, { method: 'POST', json: {} })).status, 400);
  const rev = await api('alice', `/conversations/${conv.id}/mediation/revise`, { method: 'POST', json: { note: '别提加班' } });
  assert.equal(rev.status, 200);
  assert.equal((await j(rev)).mediation.state, 'summarizing');
  await sleep(50);
  const b = (await j(await api('alice', `/conversations/${conv.id}/mediation/batch`))).batch;
  assert.equal(b.state, 'confirming');
  assert.deepEqual(b.notes, ['别提加班']);
});

test('没开 OIDC 提供方时 /api/connect/v1/chat 不存在', async () => {
  const off = makeNweb();
  try { assert.equal((await off.app.request(CHAT + '/spouse')).status, 404); } finally { off.cleanup(); }
});
