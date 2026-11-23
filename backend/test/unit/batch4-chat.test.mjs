// 0.6.0：前端接真接口后报回的聊天问题（协调者并入第四批）与页面的 Permissions-Policy。

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, dm, say, openEvents } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { permissionsPolicy, securityHeaders } from '../../src/static.mjs';

const cfg = { ...DEFAULT_CHAT_CONFIG, assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'echo' } };
let f;
afterEach(() => f?.nweb.cleanup());

test('Permissions-Policy：麦克风给本站（语音条）、摄像头 / 支付禁用、定位跟着开关、自动播放 / 全屏 / 画中画写明给本站', async () => {
  assert.equal(permissionsPolicy({ geolocation: false }), 'camera=(), microphone=(self), geolocation=(), payment=(), autoplay=(self), fullscreen=(self), picture-in-picture=(self)');
  assert.match(securityHeaders({ geolocation: true })['permissions-policy'], /geolocation=\(self\)/);
  f = await family();
  const page = await f.nweb.app.request('/');
  assert.match(page.headers.get('permissions-policy'), /microphone=\(self\)/);
  assert.doesNotMatch(page.headers.get('permissions-policy'), /microphone=\(\)/);
});

test('SSE 心跳：注释行之外还有具名事件 ping（不带 id、不进补发）', async () => {
  f = await family();
  const ev = await openEvents(f.nweb, f.b.alice);
  await ev.next('ready');
  const before = ev.pings;
  f.nweb.app.hub.heartbeat();
  const p = await ev.next('ping');
  assert.equal(p.id, null);
  assert.deepEqual(p.data, {});
  assert.equal(ev.pings, before + 1, '注释行心跳照旧');
  // 补发不含 ping：断线重连带 Last-Event-ID 时只补真正的事件
  const d = await dm(f.b.bob, f.users.alice.id);
  await say(f.b.bob, d.id, 'hi');
  const m = await ev.next('message.new');
  const ev2 = await openEvents(f.nweb, f.b.alice, { lastEventId: m.id });
  await ev2.next('ready');
  assert.ok(!ev2.events.some((e) => e.type === 'ping'));
});

test('会话列表的 lastMessage：系统消息带 system:{code, actorId, userIds, title}（与对话里同形）', async () => {
  f = await family();
  const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id, f.users.carol.id], title: '周末' } })).body.conversation;
  await f.b.bob.req('POST', `/api/chat/conversations/${g.id}/leave`);
  const row = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items.find((x) => x.id === g.id);
  assert.equal(row.lastMessage.kind, 'system');
  assert.deepEqual(row.lastMessage.system, { code: 'member_left', actorId: f.users.bob.id, userIds: [f.users.bob.id], title: null });
  const inConv = (await f.b.alice.req('GET', `/api/chat/conversations/${g.id}/messages`)).body.items.at(-1).system;
  assert.deepEqual(row.lastMessage.system, inConv);
});

test('/api/chat/search 的会话名也匹配助手会话的标题（只搜自己的；没有助手权限时不搜）', async () => {
  f = await family({ chat: cfg });
  const a = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant', title: '京都旅行计划' } })).body.conversation;
  await f.b.bob.req('POST', '/api/chat/conversations', { json: { type: 'assistant', title: '京都美食' } });
  const r = await f.b.alice.req('GET', `/api/chat/search?q=${encodeURIComponent('京都')}`);
  assert.deepEqual(r.body.conversations.map((c) => c.id), [a.id]);
  assert.equal((await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } })).body.allow, 'admins');
  const r2 = await f.b.alice.req('GET', `/api/chat/search?q=${encodeURIComponent('京都')}`);
  assert.deepEqual(r2.body.conversations, [], '没有助手权限时不搜助手会话');
});

test('section=agents|people 支持 unread=1：只给有未读（含标为未读）的行，虚拟单聊永远不算；旧的 filter=unread 已删（0.6.4，不带 section = 400）', async () => {
  f = await family({ chat: cfg });
  const d = await dm(f.b.bob, f.users.alice.id);
  await say(f.b.bob, d.id, '在吗');
  const quiet = await dm(f.b.carol, f.users.alice.id);
  await say(f.b.alice, quiet.id, '我先说');
  let r = await f.b.alice.req('GET', '/api/chat/conversations?section=people&unread=1');
  assert.deepEqual(r.body.items.map((x) => x.id), [d.id]);
  assert.ok(r.body.items.every((x) => !x.virtual && x.unread));
  assert.equal(r.body.nextCursor, null);
  const all = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items;
  assert.ok(all.some((x) => x.virtual), '不带 unread 时虚拟行照常');
  await f.b.alice.req('PUT', `/api/chat/conversations/${quiet.id}/unread`);
  r = await f.b.alice.req('GET', '/api/chat/conversations?section=people&unread=1');
  assert.deepEqual(new Set(r.body.items.map((x) => x.id)), new Set([d.id, quiet.id]));
  const ag = await f.b.alice.req('GET', '/api/chat/conversations?section=agents&unread=1');
  assert.deepEqual(ag.body.items, [], '通知会话和助手会话都没有未读');
  assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?section=agents')).body.items[0].type, 'notify');
  assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?filter=unread')).status, 400);
  assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?section=people&unread=2')).status, 400);
  void browser;
});
