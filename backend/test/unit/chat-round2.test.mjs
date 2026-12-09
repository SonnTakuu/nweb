// 聊天第二轮（05-聊天.md §17–§19）：列表两块（agents / people，虚拟单聊）、多个助手会话、资料页与建群、
// 助手使用权限、Agent 通道（长轮询、至少一次、文件范围、bot 发消息 / 编辑 / 删除 / typing / 已读 / 通知 / 建会话）。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { family, dm, say, upload, sendVoice, clientId, openEvents, until, sleep, realPng, WEBM } from './chat-helpers.mjs';
import { browser, PNG } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { createAgentChannel } from '../../src/chat/agent.mjs';
import { createAgentStore } from '../../src/store/chat-agent.mjs';
import { tempDb } from './helpers.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { silentWav } from '../../src/chat/voice.mjs';

const TOKEN = 'agent-token-0123456789abcdef';
const TOKEN2 = 'agent-token-second-0123456789';
const cfg = (assistant = {}, extra = {}) => ({ ...DEFAULT_CHAT_CONFIG, ...extra, assistant: { ...DEFAULT_CHAT_CONFIG.assistant, ...assistant } });
const channelCfg = (extra = {}) => cfg({ bridge: 'channel', agent: 'sora' }, { agentTokens: [TOKEN, TOKEN2], ...extra });

let f;
const extra = [];
afterEach(async () => {
  for (const x of extra.splice(0)) await x.close?.();
  if (f) { f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});

const agentReq = (method, path, { json, form, token = TOKEN, headers = {} } = {}) => {
  const b = browser(f.nweb, { headers: { authorization: `Bearer ${token}`, ...headers } });
  return b.req(method, `/api/agent${path}`, { json, form });
};
const poll = (q = '') => agentReq('GET', `/updates${q}`);

describe('列表：agents / people 两块', () => {
  test('agents：通知会话固定最前，之后是多个助手会话（最近活动倒序）；新建、改名、自动标题、上限；别名 assistant 已删（0.6.3）', async () => {
    f = await family({ chat: cfg({ bridge: 'echo', maxConversations: 3 }) });
    let r = await f.b.alice.req('GET', '/api/chat/conversations?section=agents');
    assert.deepEqual(r.body.items.map((c) => c.type), ['notify']);
    const c1 = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const c2 = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant', title: '旅行计划' } })).body.conversation;
    assert.deepEqual([c1.type, c1.title, c2.title], ['assistant', null, '旅行计划']);
    await say(f.b.alice, c1.id, '  帮我  查一下\n明天例示市的天气，顺便看看要不要带伞和外套  ');
    const titled = (await f.b.alice.req('GET', `/api/chat/conversations/${c1.id}`)).body.conversation.title;
    assert.equal(titled, '帮我 查一下 明天例示市的天气，顺便看看要不要带…'); // 前 24 个字 + …
    await say(f.b.alice, c1.id, '第二条不改标题');
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${c1.id}`)).body.conversation.title, titled);
    r = await f.b.alice.req('GET', '/api/chat/conversations?section=agents');
    assert.deepEqual(r.body.items.map((c) => c.id), [r.body.items[0].id, c1.id, c2.id]);
    assert.equal(r.body.items[0].type, 'notify');
    // 别名 assistant 0.6.3 起删掉了
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations/assistant')).status, 404);
    // 改名（助手会话也能改）
    assert.equal((await f.b.alice.req('PATCH', `/api/chat/conversations/${c2.id}`, { json: { title: '日本旅行' } })).body.conversation.title, '日本旅行');
    // 上限 3
    await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } });
    assert.equal((await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.error.code, 'assistant_limit');
    // 分页
    const p1 = (await f.b.alice.req('GET', '/api/chat/conversations?section=agents&limit=1')).body;
    const p2 = (await f.b.alice.req('GET', `/api/chat/conversations?section=agents&limit=1&cursor=${p1.nextCursor}`)).body;
    assert.equal(p1.items.length, 2); // 通知 + 1
    assert.equal(p2.items.length, 1);
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?section=x')).status, 400);
    // 别人看不到
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${c1.id}`)).status, 404);
  });

  test('删除助手会话 = 真删（消息、文件、索引）；别的会话不受影响', async () => {
    f = await family({ chat: cfg({ bridge: 'echo' }) });
    const a = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const b = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    await say(f.b.alice, a.id, '要删的话 unique-word');
    await say(f.b.alice, b.id, '留下的话');
    const up = await upload(f.b.alice, a.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    await f.b.alice.req('POST', `/api/chat/conversations/${a.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } });
    const file = join(f.nweb.dataDir, f.nweb.app.chatStore.getFile(up.body.file.id).reference);
    await until(async () => (await f.b.alice.req('GET', `/api/chat/conversations/${a.id}/messages`)).body.items.filter((m) => m.sender.type === 'assistant').length >= 2);
    const r = await f.b.alice.req('DELETE', `/api/chat/conversations/${a.id}`);
    assert.deepEqual(r.body, { ok: true, purged: true });
    const convId = f.nweb.db.prepare('SELECT id FROM nweb_chat_conv WHERE uid = ?').get(a.id);
    assert.equal(convId, undefined);
    assert.equal(f.nweb.db.prepare(`SELECT count(*) AS n FROM nweb_chat_msg WHERE body LIKE '%unique-word%'`).get().n, 0);
    assert.ok(!existsSync(file));
    assert.equal((await f.b.alice.req('GET', '/api/chat/search?q=unique-word')).body.messages.items.length, 0);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${a.id}`)).status, 404);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${b.id}/messages`)).body.items[0].text, '留下的话');
  });

  test('people：所有启用的其他用户各一行（虚拟单聊）+ 群聊；有消息的按活动在前，没消息的按名字在后；停用：有会话的保留并标记，没有的不显示', async () => {
    f = await family();
    const { alice, bob, carol, boss } = f.users;
    let r = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body;
    assert.deepEqual(r.items.map((x) => [x.virtual, x.peerUserId, x.hasMessages]), [[true, bob.id, false], [true, boss.id, false], [true, carol.id, false]]);
    assert.equal(r.items[0].id, null);
    assert.equal(r.items[0].peer.displayName, 'Bob'); // 按显示名：bob < boss < carol
    // carol 发来一条 → carol 那行变真实会话、排到最前
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    const s1 = await f.b.carol.req('POST', `/api/chat/dm/${alice.id}/messages`, { json: { clientId: clientId(), kind: 'text', text: '在吗' } });
    assert.equal(s1.status, 201);
    const upd = await ev.next('conversation.update');
    assert.equal(upd.data.conversation.peerUserId, carol.id);
    const g = (await f.b.bob.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [alice.id, carol.id], title: '家' } })).body.conversation;
    r = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body;
    assert.deepEqual(r.items.map((x) => x.id ?? `v${x.peerUserId}`), [g.id, s1.body.message.conversationId, `v${bob.id}`, `v${boss.id}`]);
    assert.deepEqual(r.items.map((x) => x.hasMessages), [true, true, false, false]);
    // 分页：每页 1 条，跨两段不重不漏
    const seen = [];
    let cursor = null;
    for (let i = 0; i < 10; i++) {
      const page = (await f.b.alice.req('GET', `/api/chat/conversations?section=people&limit=1${cursor ? `&cursor=${cursor}` : ''}`)).body;
      seen.push(...page.items.map((x) => x.id ?? `v${x.peerUserId}`));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    assert.deepEqual(seen, r.items.map((x) => x.id ?? `v${x.peerUserId}`));
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?section=people&cursor=zz')).body.error.code, 'bad_cursor');
    // 停用：bob 没会话 → 不显示；carol 有会话 → 保留并标记
    f.nweb.setUser(bob.id, { rowStatus: 'ARCHIVED' });
    f.nweb.setUser(carol.id, { rowStatus: 'ARCHIVED' });
    r = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body;
    assert.ok(!r.items.some((x) => x.peerUserId === bob.id));
    const cRow = r.items.find((x) => x.peerUserId === carol.id);
    assert.deepEqual([cRow.peer.disabled, cRow.can.send], [true, false]);
    // 未读汇总分两块
    const u = (await f.b.alice.req('GET', '/api/chat/unread')).body;
    assert.deepEqual([u.people.unread, u.agents.unread], [true, false]);
  });

  test('GET /dm/:userId：没有会话时返回虚拟视图（不落库）；首条消息才建；双方同时发第一条只建一个；自己 / 不存在 404', async () => {
    f = await family();
    const { alice, bob } = f.users;
    const v = (await f.b.alice.req('GET', `/api/chat/dm/${bob.id}`)).body.conversation;
    assert.deepEqual([v.id, v.virtual, v.peerUserId, v.can.send], [null, true, bob.id, true]);
    assert.equal(f.nweb.db.prepare(`SELECT count(*) AS n FROM nweb_chat_conv WHERE type = 'dm'`).get().n, 0);
    const rs = await Promise.all([
      f.b.alice.req('POST', `/api/chat/dm/${bob.id}/messages`, { json: { clientId: clientId(), kind: 'text', text: 'hi' } }),
      f.b.bob.req('POST', `/api/chat/dm/${alice.id}/messages`, { json: { clientId: clientId(), kind: 'text', text: 'yo' } }),
    ]);
    assert.ok(rs.every((x) => x.status === 201));
    assert.equal(rs[0].body.message.conversationId, rs[1].body.message.conversationId);
    assert.equal(f.nweb.db.prepare(`SELECT count(*) AS n FROM nweb_chat_conv WHERE type = 'dm'`).get().n, 1);
    const real = (await f.b.alice.req('GET', `/api/chat/dm/${bob.id}`)).body.conversation;
    assert.deepEqual([real.id, real.virtual, real.hasMessages], [rs[0].body.message.conversationId, false, true]);
    // 幂等：同一 clientId 重发不重复
    const id = clientId();
    const a = await f.b.alice.req('POST', `/api/chat/dm/${bob.id}/messages`, { json: { clientId: id, kind: 'text', text: 'once' } });
    const b = await f.b.alice.req('POST', `/api/chat/dm/${bob.id}/messages`, { json: { clientId: id, kind: 'text', text: 'once' } });
    assert.deepEqual([a.status, b.status, a.body.message.id], [201, 200, b.body.message.id]);
    // 虚拟单聊里传图片：先建会话
    const form = new FormData();
    form.set('kind', 'image');
    form.set('file', new File([PNG], 'x.png', { type: 'image/png' }));
    assert.equal((await f.b.alice.req('POST', `/api/chat/dm/${f.users.carol.id}/files`, { form })).status, 201);
    for (const target of [alice.id, 9999]) assert.equal((await f.b.alice.req('GET', `/api/chat/dm/${target}`)).status, 404);
    assert.equal((await f.b.alice.req('GET', '/api/chat/dm/abc')).status, 404);
  });

  test('资料页与建群：对方信息、角色、共同的群；从单聊加人 = 新建群聊（原单聊不变）；群资料的成员、改名、加人、移人、退出都在', async () => {
    f = await family();
    const { alice, bob, carol, boss } = f.users;
    const d = await dm(f.b.alice, bob.id);
    await say(f.b.alice, d.id, 'hi');
    let p = (await f.b.alice.req('GET', `/api/chat/users/${boss.id}/profile`)).body;
    assert.deepEqual([p.user.displayName, p.user.role, p.user.isAdmin, p.user.disabled, p.dm.conversationId, p.commonGroups], ['Boss', 'admin', true, false, null, []]);
    p = (await f.b.alice.req('GET', `/api/chat/users/${bob.id}/profile`)).body;
    assert.equal(p.dm.conversationId, d.id);
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [bob.id, carol.id] } })).body.conversation;
    assert.equal(g.memberCount, 3);
    assert.deepEqual((await f.b.alice.req('GET', `/api/chat/users/${bob.id}/profile`)).body.commonGroups.map((x) => [x.id, x.memberCount]), [[g.id, 3]]);
    // 原单聊不变
    const dd = (await f.b.alice.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation;
    assert.deepEqual([dd.type, dd.memberCount], ['dm', 2]);
    assert.equal((await f.b.alice.req('GET', '/api/chat/users/9999/profile')).status, 404);
    // 群资料：全部成员、can
    const gd = (await f.b.alice.req('GET', `/api/chat/conversations/${g.id}`)).body.conversation;
    assert.deepEqual([gd.members.length, gd.can.rename, gd.can.addMembers, gd.can.removeMembers, gd.can.leave], [3, true, true, true, true]);
    void alice;
  });

  test('管理员加 / 停用用户：其他人收到 people.update（停用的人的连接被断开）', async () => {
    f = await family();
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    const evBob = await openEvents(f.nweb, f.b.bob);
    await evBob.next('ready');
    const r = await f.b.boss.req('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'dave', displayName: '戴夫', password: 'dave-password-1' } });
    assert.equal(r.status, 201);
    const a = await ev.next('people.update');
    assert.deepEqual([a.data.action, a.data.user.displayName], ['added', '戴夫']);
    await f.b.boss.req('PATCH', `/api/admin/users/${f.users.bob.id}`, { json: { disabled: true } });
    const d = await ev.next('people.update');
    assert.deepEqual([d.data.action, d.data.user.id, d.data.user.disabled], ['disabled', f.users.bob.id, true]);
    await evBob.next('unauthorized');
    await f.b.boss.req('PATCH', `/api/admin/users/${f.users.bob.id}`, { json: { disabled: false } });
    assert.equal((await ev.next('people.update')).data.action, 'updated');
  });

  test('迁移 v41：第一轮的那个助手会话保留为第一个，之后能再建', async () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version !== 41));
      t.db.exec(`INSERT INTO user (username, role, password_hash) VALUES ('a', 'USER', 'x');
        INSERT INTO nweb_chat_conv (uid, type, unique_key, last_seq, created_ms, updated_ms) VALUES ('old', 'assistant', 'assistant:1', 0, 1, 1);
        INSERT INTO nweb_chat_member (conv_id, user_id, role, joined_ms, activity_ms) VALUES (1, 1, 'owner', 1, 1);`);
      assert.equal(migrate(t.db), MIGRATIONS.at(-1).version);
      const row = t.db.prepare(`SELECT unique_key, creator_id FROM nweb_chat_conv WHERE uid = 'old'`).get();
      assert.deepEqual([row.unique_key, row.creator_id], [null, 1]);
      t.db.exec(`INSERT INTO nweb_chat_conv (uid, type, creator_id, last_seq, created_ms, updated_ms) VALUES ('new', 'assistant', 1, 0, 2, 2)`);
      assert.equal(t.db.prepare(`SELECT count(*) AS n FROM nweb_chat_conv WHERE type = 'assistant' AND creator_id = 1`).get().n, 2);
    } finally { t.cleanup(); }
  });
});

describe('助手使用权限', () => {
  test('默认 all；admins：普通用户看不到、建不了、用不了助手会话，通知回复只存不转；管理员能用；指定名单；管理员接口校验', async () => {
    f = await family({ chat: cfg({ bridge: 'echo' }) });
    const { alice, bob } = f.users;
    assert.deepEqual((await f.b.boss.req('GET', '/api/admin/chat/assistant')).body, { allow: 'all' });
    assert.equal((await f.b.alice.req('GET', '/api/admin/chat/assistant')).status, 403);
    const old = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    assert.equal((await f.b.alice.req('GET', '/api/chat/me')).body.assistant.allowed, true);
    assert.equal((await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } })).body.allow, 'admins');
    assert.equal((await f.b.alice.req('GET', '/api/chat/me')).body.assistant.allowed, false);
    assert.deepEqual((await f.b.alice.req('GET', '/api/chat/conversations?section=agents')).body.items.map((c) => c.type), ['notify']);
    assert.ok(!(await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items.some((c) => c.type === 'assistant'));
    for (const [m, p, json] of [['POST', '/api/chat/conversations', { type: 'assistant' }], ['GET', `/api/chat/conversations/${old.id}`],
      ['POST', `/api/chat/conversations/${old.id}/messages`, { clientId: clientId(), kind: 'text', text: 'x' }]]) {
      assert.equal((await f.b.alice.req(m, p, json ? { json } : {})).body.error.code, 'assistant_forbidden', `${m} ${p}`);
    }
    // 通知回复：alice 只存不转；boss 转给助手
    f.nweb.app.chat.notifySystem('all', { title: '停电通知' });
    await say(f.b.alice, 'notify', '知道了');
    await say(f.b.boss, 'notify', '知道了');
    await until(async () => (await f.b.boss.req('GET', '/api/chat/conversations/notify/messages')).body.items.some((m) => m.sender.type === 'assistant'));
    await sleep(30);
    assert.ok(!(await f.b.alice.req('GET', '/api/chat/conversations/notify/messages')).body.items.some((m) => m.sender.type === 'assistant'));
    // 指定名单
    await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: [bob.id] } });
    assert.equal((await f.b.bob.req('GET', '/api/chat/me')).body.assistant.allowed, true);
    assert.equal((await f.b.boss.req('GET', '/api/chat/me')).body.assistant.allowed, false);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${old.id}`)).status, 403);
    for (const bad of ['everyone', [0], ['1'], { a: 1 }]) assert.equal((await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: bad } })).body.error.code, 'bad_setting');
    assert.equal((await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'all', x: 1 } })).status, 400);
    void alice;
  });
});

describe('Agent 通道', () => {
  test('鉴权：没配置 404；令牌不对 / 没带 / 会话 Cookie 都 401；多个令牌都能用；令牌不进日志', async () => {
    f = await family({ chat: cfg({ bridge: 'echo' }) });
    assert.equal((await agentReq('GET', '/me')).status, 404);
    f.nweb.app.hub.stop(); f.nweb.cleanup();
    f = await family({ chat: channelCfg() });
    assert.equal((await agentReq('GET', '/me', { token: 'wrong-token-0123456789abc' })).status, 401);
    assert.equal((await browser(f.nweb).req('GET', '/api/agent/me')).status, 401);
    assert.equal((await f.b.boss.req('GET', '/api/agent/me')).status, 401);
    const me = await agentReq('GET', '/me', { token: TOKEN2 });
    assert.equal(me.status, 200);
    assert.equal(me.body.bot.id, 'sora');
    assert.equal(me.body.limits.textMaxChars, 4000);
    assert.ok(!f.nweb.logs.some((l) => l.includes(TOKEN) || l.includes(TOKEN2)));
    // 用户侧：channel 下助手总是「可用」，online 反映适配器
    const cm = (await f.b.alice.req('GET', '/api/chat/me')).body.assistant;
    assert.deepEqual([cm.mode, cm.available, cm.online], ['channel', true, false]); // /me 不算「在线」，只有取更新才算
  });

  test('长轮询：挂起、被新消息唤醒、超时返回空；cursor 确认与重发（至少一次）；cursor 太大 400；新连接顶替旧连接；重启不丢', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    let r = await poll('?timeout=0');
    assert.deepEqual(r.body.updates.map((u) => u.type), ['conversation_created']);
    const c0 = r.body.cursor;
    // 挂起 → 用户发消息唤醒
    const pending = poll(`?cursor=${c0}&timeout=5`);
    await sleep(50);
    const t0 = Date.now();
    await say(f.b.alice, conv.id, '你好 sora');
    r = await pending;
    assert.ok(Date.now() - t0 < 1000);
    assert.equal(r.body.updates.length, 1);
    const u = r.body.updates[0];
    assert.deepEqual([u.type, u.conversation.id, u.conversation.kind, u.from.id, u.from.username, u.message.type, u.message.text, u.context.via],
      ['message', conv.id, 'assistant', f.users.alice.id, 'alice', 'text', '你好 sora', 'assistant']);
    assert.ok(u.update_id > c0);
    // 没确认（还用旧 cursor）→ 照样再发
    r = await poll(`?cursor=${c0}&timeout=0`);
    assert.deepEqual(r.body.updates.map((x) => x.update_id), [u.update_id]);
    // 确认后不再发；超时返回空
    const t1 = Date.now();
    r = await poll(`?cursor=${u.update_id}&timeout=1`);
    assert.deepEqual([r.body.updates.length, r.body.cursor], [0, u.update_id]);
    assert.ok(Date.now() - t1 >= 900);
    assert.equal((await poll(`?cursor=${u.update_id + 100}`)).body.error.code, 'bad_cursor');
    // 顶替
    const first = poll(`?cursor=${u.update_id}&timeout=10`);
    await sleep(50);
    const second = poll(`?cursor=${u.update_id}&timeout=1`);
    assert.equal((await first).body.closed, 'superseded');
    assert.equal((await second).body.updates.length, 0);
    // 重启不丢：另起一个通道对象读同一个库
    await say(f.b.alice, conv.id, '重启前');
    const again = createAgentChannel({ agentStore: createAgentStore({ db: f.nweb.db }), bot: 'sora' });
    const rr = await again.poll(u.update_id, 0);
    assert.equal(rr.updates[0].message.text, '重启前');
  });

  test('离线排队与 online：没有适配器时消息照常保存、排队；/api/chat/me 的 online', async () => {
    f = await family({ chat: channelCfg(), chatOpts: { agentOpts: { onlineMs: 200 } } });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    assert.equal((await f.b.alice.req('GET', '/api/chat/me')).body.assistant.online, false);
    assert.equal((await say(f.b.alice, conv.id, 'a')).status, 201);
    assert.equal((await say(f.b.alice, conv.id, 'b')).status, 201);
    assert.equal(f.nweb.app.agentChannel.pending(), 3);
    const r = await poll('?timeout=0');
    assert.deepEqual(r.body.updates.filter((x) => x.type === 'message').map((x) => x.message.text), ['a', 'b']);
    assert.equal((await f.b.alice.req('GET', '/api/chat/me')).body.assistant.online, true);
    await sleep(250);
    assert.equal((await f.b.alice.req('GET', '/api/chat/me')).body.assistant.online, false);
  });

  test('更新内容不含文件字节；文件下载只限 bot 的会话（Range）；多张图 = 多条更新', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const png = await realPng();
    for (let i = 0; i < 2; i++) {
      const up = await upload(f.b.alice, conv.id, { bytes: png, name: `p${i}.png`, type: 'image/png', kind: 'image' });
      await f.b.alice.req('POST', `/api/chat/conversations/${conv.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } });
    }
    await sendVoice(f.b.alice, conv.id, { durationMs: 2500 });
    const r = await poll('?timeout=0');
    const msgs = r.body.updates.filter((x) => x.type === 'message');
    assert.equal(msgs.length, 3);
    assert.ok(JSON.stringify(r.body).length < 4000);
    const att = msgs[0].message.attachment;
    assert.deepEqual([att.mime, att.width, att.height, msgs[2].message.attachment.durationSec], ['image/png', 900, 600, 2.5]);
    const got = await agentReq('GET', `/files/${att.id}`);
    assert.deepEqual([got.status, got.bytes.length], [200, png.length]);
    const part = await agentReq('GET', `/files/${att.id}`, { headers: { range: 'bytes=0-7' } });
    assert.equal(part.status, 206);
    // 单聊里的文件：bot 取不到
    const d = await dm(f.b.alice, f.users.bob.id);
    const up = await upload(f.b.alice, d.id, { bytes: PNG, name: 'x.png', type: 'image/png', kind: 'image' });
    await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } });
    assert.equal((await agentReq('GET', `/files/${up.body.file.id}`)).status, 404);
  });

  test('bot 发消息：文字（幂等、过长）、图片、语音 + 转写；编辑（不受 15 分钟限制，每秒 1 次）、删除；typing；已读；推送走 chat.assistant', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const um = (await say(f.b.alice, conv.id, '讲个笑话')).body.message;
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    assert.equal((await agentReq('POST', '/typing', { json: { conversationId: conv.id, state: 'typing' } })).status, 200);
    const ty = await ev.next('typing');
    assert.deepEqual([ty.data.sender.type, ty.data.state, ty.id], ['assistant', 'typing', null]);
    const cid = clientId();
    const m1 = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'text', text: '从前', replyToMessageId: um.id, clientId: cid } });
    const m1b = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'text', text: '从前', clientId: cid } });
    assert.deepEqual([m1.status, m1b.status, m1.body.message.id], [201, 200, m1b.body.message.id]);
    assert.equal((await ev.next('message.new')).data.message.sender.type, 'assistant');
    // 流式编辑：第二次立刻改 → 429；1 秒后可以；超过 15 分钟限制也不管
    assert.equal((await agentReq('PATCH', `/messages/${m1.body.message.id}`, { json: { text: '从前有座山' } })).status, 200);
    assert.equal((await agentReq('PATCH', `/messages/${m1.body.message.id}`, { json: { text: 'x' } })).status, 429);
    await sleep(1050);
    assert.equal((await agentReq('PATCH', `/messages/${m1.body.message.id}`, { json: { text: '从前有座山，山里有座庙。' } })).status, 200);
    const seen = (await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.find((x) => x.id === m1.body.message.id);
    assert.deepEqual([seen.text, seen.replyTo.id], ['从前有座山，山里有座庙。', um.id]);
    assert.equal((await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'text', text: 'x'.repeat(4001), clientId: clientId() } })).body.error.code, 'message_too_long');
    // 图片 + 说明
    let form = new FormData();
    form.set('conversationId', conv.id); form.set('kind', 'image'); form.set('file', new File([PNG], 'r.png', { type: 'image/png' }));
    const up = await agentReq('POST', '/files', { form });
    assert.equal(up.status, 201);
    const im = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'image', fileId: up.body.file.id, caption: '给你看图', clientId: clientId() } });
    assert.equal(im.status, 201);
    const userImg = (await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.find((x) => x.id === im.body.message.id);
    assert.deepEqual([userImg.kind, userImg.text, userImg.file.mime], ['image', '给你看图', 'image/png']);
    assert.equal((await f.b.alice.req('GET', userImg.file.url)).status, 200);
    // 语音 + 转写
    form = new FormData();
    const wav = silentWav(800);
    form.set('conversationId', conv.id); form.set('kind', 'voice'); form.set('file', new File([wav.bytes], 'v.wav', { type: 'audio/wav' }));
    const vu = await agentReq('POST', '/files', { form });
    const vm = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: vu.body.file.id, durationSec: 0.8, waveform: [1, 2, 3], transcript: '这是一段语音', clientId: clientId() } });
    const uv = (await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.find((x) => x.id === vm.body.message.id);
    assert.deepEqual([uv.kind, uv.voice.mime, uv.voice.durationMs, uv.voice.heard], ['voice', 'audio/wav', 800, false]);
    assert.deepEqual({ ...f.nweb.db.prepare('SELECT transcript, stt_state FROM nweb_chat_msg WHERE uid = ?').get(uv.id) }, { transcript: '这是一段语音', stt_state: 'done' });
    // 已听 → voice_heard 更新
    await f.b.alice.req('PUT', `/api/chat/conversations/${conv.id}/messages/${vm.body.message.id}/heard`);
    // 已读：bot 把位置前移 → 用户自己的消息显示已读
    const rd = await agentReq('POST', '/read', { json: { conversationId: conv.id, seq: um.seq } });
    assert.equal(rd.body.agentReadSeq, um.seq);
    assert.equal((await ev.next('read')).data.agent, true);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.find((x) => x.id === um.id).status, 'read');
    // 删除（撤回）
    assert.equal((await agentReq('DELETE', `/messages/${im.body.message.id}`)).body.ok, true);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.find((x) => x.id === im.body.message.id).recalled, true);
    // 不能改、删用户的消息；不能往单聊里发
    assert.equal((await agentReq('PATCH', `/messages/${um.id}`, { json: { text: 'x' } })).status, 404);
    const d = await dm(f.b.alice, f.users.bob.id);
    assert.equal((await agentReq('POST', '/messages', { json: { conversationId: d.id, type: 'text', text: 'x', clientId: clientId() } })).status, 404);
    const ups = (await poll('?timeout=0')).body.updates.map((x) => x.type);
    assert.ok(ups.includes('voice_heard'));
  });

  test('用户的编辑 / 撤回 / 删除会话 → message_edited / message_deleted / conversation_deleted；通知会话的回复带卡片；主动通知与新建会话（上限）', async () => {
    f = await family({ chat: cfg({ bridge: 'channel', agent: 'sora', maxConversations: 2 }, { agentTokens: [TOKEN, TOKEN2] }) });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const m = (await say(f.b.alice, conv.id, 'v1')).body.message;
    await f.b.alice.req('PATCH', `/api/chat/conversations/${conv.id}/messages/${m.id}`, { json: { text: 'v2' } });
    await f.b.alice.req('DELETE', `/api/chat/conversations/${conv.id}/messages/${m.id}?for=all`);
    f.nweb.app.chat.notifySystem([f.users.alice.id], { source: 'backup', title: '备份失败', body: '磁盘满了' });
    const card = (await f.b.alice.req('GET', '/api/chat/conversations/notify/messages')).body.items[0];
    const reply = (await say(f.b.alice, 'notify', '帮我清理一下', { replyTo: card.id })).body.message;
    await f.b.alice.req('DELETE', `/api/chat/conversations/${conv.id}`);
    const ups = (await poll('?timeout=0')).body.updates;
    assert.deepEqual(ups.map((u) => u.type), ['conversation_created', 'message', 'message_edited', 'message_deleted', 'message', 'conversation_deleted']);
    assert.equal(ups[2].message.text, 'v2');
    const n = ups[4];
    assert.deepEqual([n.conversation.kind, n.context.via, n.context.card.title, n.message.replyTo.card.body, n.message.id], ['notify', 'notify', '备份失败', '磁盘满了', reply.id]);
    // bot 在通知会话里回话
    assert.equal((await agentReq('POST', '/messages', { json: { conversationId: n.conversation.id, type: 'text', text: '已清理', replyToMessageId: reply.id, clientId: clientId() } })).status, 201);
    assert.ok((await f.b.alice.req('GET', '/api/chat/conversations/notify/messages')).body.items.some((x) => x.sender.type === 'assistant' && x.text === '已清理'));
    // 主动通知
    const nt = await agentReq('POST', '/notify', { json: { userIds: [f.users.bob.id], card: { source: 'sora', title: '提醒：明天体检' } } });
    assert.deepEqual([nt.status, nt.body.delivered], [201, 1]);
    // 主动新建会话（上限 2）
    const c1 = await agentReq('POST', '/conversations', { json: { userId: f.users.bob.id, title: '体检准备' } });
    assert.equal(c1.status, 201);
    assert.equal((await agentReq('GET', `/conversations/${c1.body.conversation.id}`)).body.user.id, f.users.bob.id);
    await agentReq('POST', '/conversations', { json: { userId: f.users.bob.id } });
    assert.equal((await agentReq('POST', '/conversations', { json: { userId: f.users.bob.id } })).body.error.code, 'assistant_limit');
    assert.equal((await agentReq('GET', `/users/${f.users.bob.id}`)).body.user.displayName, 'Bob');
  });

  test('未授权的用户不产生更新；bot 也不能往他们的会话里发', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    await poll('?timeout=0').then((r) => poll(`?cursor=${r.body.cursor}&timeout=0`));
    await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } });
    assert.equal((await say(f.b.alice, conv.id, 'x')).body.error.code, 'assistant_forbidden');
    f.nweb.app.chat.notifySystem([f.users.alice.id], { title: 't' });
    await say(f.b.alice, 'notify', 'reply');
    assert.equal(f.nweb.app.agentChannel.pending(), 0);
    assert.equal((await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'text', text: 'x', clientId: clientId() } })).status, 404);
    assert.equal((await agentReq('POST', '/conversations', { json: { userId: f.users.alice.id } })).body.error.code, 'assistant_forbidden');
    void WEBM;
  });
});

describe('配置（第二轮）', () => {
  test('channel 桥要 NWEB_ASSISTANT_AGENT 和 NWEB_AGENT_TOKEN；令牌可多个、每个至少 16 位；助手会话上限 1–500；报错不带值', async () => {
    const { loadConfig, ConfigError } = await import('../../src/config.mjs');
    const BASE = { NWEB_PORT: '1', NWEB_PUBLIC_ORIGIN: 'https://x.example', NWEB_DB_PATH: '/x.db', NWEB_DATA_DIR: '/x', NWEB_SECRET_KEY: 'a'.repeat(64) };
    const c = loadConfig({ ...BASE, NWEB_ASSISTANT_BRIDGE: 'channel', NWEB_ASSISTANT_AGENT: 'sora', NWEB_AGENT_TOKEN: ` ${TOKEN} , ${TOKEN2} `, NWEB_ASSISTANT_MAX_CONVERSATIONS: '7' }).chat;
    assert.deepEqual([c.assistant.bridge, c.assistant.agent, [...c.agentTokens], c.assistant.maxConversations], ['channel', 'sora', [TOKEN, TOKEN2], 7]);
    assert.equal(loadConfig(BASE).chat.assistant.maxConversations, 50);
    const secret = 'secret-value-should-not-leak-0123';
    for (const env of [
      { NWEB_ASSISTANT_BRIDGE: 'channel', NWEB_AGENT_TOKEN: TOKEN },
      { NWEB_ASSISTANT_BRIDGE: 'channel', NWEB_ASSISTANT_AGENT: 'sora' },
      { NWEB_ASSISTANT_BRIDGE: 'channel', NWEB_ASSISTANT_AGENT: 'sora', NWEB_AGENT_TOKEN: `${secret},short` },
      { NWEB_ASSISTANT_BRIDGE: 'hermes' },
      { NWEB_ASSISTANT_MAX_CONVERSATIONS: '0' },
    ]) assert.throws(() => loadConfig({ ...BASE, ...env }), (err) => err instanceof ConfigError && !err.message.includes(secret), JSON.stringify(env));
  });
});
