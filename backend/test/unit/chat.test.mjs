// 聊天：会话、消息、已读、静音、删除、编辑撤回、附件与语音、搜索、权限（05-聊天.md）。
// 实时（SSE）、通知、助手、推送在 chat-live.test.mjs。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { family, dm, say, upload, sendVoice, clientId, WEBM, M4A, OGG, realPng } from './chat-helpers.mjs';
import { PNG, browser, SHARP } from './helpers.mjs';
import { EDIT_WINDOW_MS, RECALL_WINDOW_MS } from '../../src/chat/service.mjs';
import { checkVoiceMeta, sniffVoice, silentWav } from '../../src/chat/voice.mjs';

let f;
let clock;
beforeEach(async () => {
  clock = { t: Date.now() };
  f = await family({ now: () => clock.t });
});
afterEach(() => { f.nweb.app.hub.stop(); f.nweb.cleanup(); });

const msgs = async (b, cid, q = '') => (await b.req('GET', `/api/chat/conversations/${cid}/messages${q}`)).body;

describe('会话', () => {
  test('访客不能用；每人自动有通知会话（惰性创建、并发不重复）；别名 assistant 已删（0.6.3，404）', async () => {
    assert.equal((await browser(f.nweb).req('GET', '/api/chat/conversations?section=agents')).status, 401);
    assert.equal((await browser(f.nweb).req('GET', '/api/chat/events')).status, 401);
    const [a1, a2] = await Promise.all([f.b.alice.req('GET', '/api/chat/conversations?section=agents'), f.b.alice.req('GET', '/api/chat/conversations?section=agents')]);
    assert.deepEqual(a1.body.items.map((c) => c.type).sort(), ['notify']); // 第二轮：助手会话不再自动建
    assert.deepEqual(a2.body.items.map((c) => c.id).sort(), a1.body.items.map((c) => c.id).sort());
    const n = await f.b.alice.req('GET', '/api/chat/conversations/notify');
    assert.equal(n.body.conversation.type, 'notify');
    assert.equal(n.body.conversation.memberCount, 1);
    // 助手桥 off：显示为不可用，发消息 503
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations/assistant')).status, 404);
    const a = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    assert.equal(a.available, false);
    assert.equal((await say(f.b.alice, a.id, 'hi')).body.error.code, 'assistant_unavailable');
    assert.equal(f.nweb.db.prepare(`SELECT count(*) AS n FROM nweb_chat_conv WHERE type IN ('notify','assistant')`).get().n, 2);
    // bob 的是另外两个
    const bobs = (await f.b.bob.req('GET', '/api/chat/conversations?section=agents')).body.items.map((c) => c.id);
    assert.equal(bobs.filter((x) => a1.body.items.some((c) => c.id === x)).length, 0);
  });

  test('单聊在两人之间唯一：两边同时创建 10 次只有一个；不能和自己、停用的人单聊', async () => {
    const { alice, bob, carol } = f.users;
    const rs = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? f.b.alice : f.b.bob).req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: i % 2 ? bob.id : alice.id } })));
    assert.equal(new Set(rs.map((r) => r.body.conversation.id)).size, 1);
    assert.equal(rs.filter((r) => r.status === 201).length, 1);
    assert.equal(f.nweb.db.prepare(`SELECT count(*) AS n FROM nweb_chat_conv WHERE type = 'dm'`).get().n, 1);
    const c = rs[0].body.conversation;
    assert.equal(c.type, 'dm');
    assert.equal(c.memberCount, 2);
    assert.equal((await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: alice.id } })).body.error.code, 'bad_members');
    assert.equal((await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: 9999 } })).body.error.code, 'bad_members');
    f.nweb.setUser(carol.id, { rowStatus: 'ARCHIVED' });
    assert.equal((await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: carol.id } })).body.error.code, 'bad_members');
  });

  test('群聊：任何成员能改名、加人；只有群主能移人；退出；群主走了最早加入的接任；新成员看不到入群前的消息', async () => {
    const { alice, bob, carol, boss } = f.users;
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [bob.id], title: ' 家里 ' } })).body.conversation;
    assert.equal(g.title, '家里');
    assert.equal(g.role, 'owner');
    await say(f.b.alice, g.id, '入群前的话');
    // bob 不是群主：能改名、能加人
    assert.equal((await f.b.bob.req('PATCH', `/api/chat/conversations/${g.id}`, { json: { title: '一家人' } })).body.conversation.title, '一家人');
    assert.equal((await f.b.bob.req('POST', `/api/chat/conversations/${g.id}/members`, { json: { userIds: [carol.id] } })).body.added[0], carol.id);
    // carol 只看得到入群之后的（系统消息：改名不算，加人那条算）
    const seen = await msgs(f.b.carol, g.id);
    assert.ok(seen.items.every((m) => m.text !== '入群前的话'));
    assert.deepEqual(seen.items.map((m) => m.system?.code), ['members_added']);
    // 移人只有群主
    const r = await f.b.bob.req('DELETE', `/api/chat/conversations/${g.id}/members/${carol.id}`);
    assert.equal(r.status, 403);
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${g.id}/members/${carol.id}`)).body.ok, true);
    assert.equal((await f.b.carol.req('GET', `/api/chat/conversations/${g.id}/messages`)).status, 404);
    assert.equal((await say(f.b.carol, g.id, 'x')).status, 404);
    // 群主退出：bob 接任
    assert.equal((await f.b.alice.req('POST', `/api/chat/conversations/${g.id}/leave`)).body.ok, true);
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${g.id}`)).body.conversation.role, 'owner');
    // 加回来的人同样从现在开始看
    await f.b.bob.req('POST', `/api/chat/conversations/${g.id}/members`, { json: { userIds: [alice.id, boss.id] } });
    assert.ok((await msgs(f.b.alice, g.id)).items.every((m) => m.kind === 'system'));
    // 单聊不能改名、加人
    const d = await dm(f.b.alice, bob.id);
    assert.equal((await f.b.alice.req('PATCH', `/api/chat/conversations/${d.id}`, { json: { title: 'x' } })).body.error.code, 'not_group');
    assert.equal((await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/members`, { json: { userIds: [carol.id] } })).body.error.code, 'not_group');
  });

  test('列表：最近活动倒序、游标分页、未读、最后一条摘要、头像摘要；section 必填（0.6.4 删了 filter=…）', async () => {
    const { bob, carol } = f.users;
    await f.b.alice.req('GET', '/api/chat/conversations?section=agents'); // 先把通知会话建出来（最近活动 = 创建时间）
    const d1 = await dm(f.b.alice, bob.id);
    const d2 = await dm(f.b.alice, carol.id);
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [bob.id, carol.id], title: 'G' } })).body.conversation;
    clock.t += 1000; await say(f.b.bob, d1.id, 'from bob');
    clock.t += 1000; await say(f.b.carol, d2.id, 'from carol');
    clock.t += 1000; await say(f.b.alice, g.id, 'to group');
    const all = (await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body;
    assert.deepEqual(all.items.slice(0, 3).map((c) => c.id), [g.id, d2.id, d1.id]);
    assert.equal(all.items[1].peer.displayName, 'Carol');
    assert.equal(all.items[1].lastMessage.snippet, 'from carol');
    assert.equal(all.items[0].members.length, 2);
    const key = (c) => c.id ?? `v${c.peerUserId}`;
    const p1 = (await f.b.alice.req('GET', '/api/chat/conversations?section=people&limit=2')).body;
    const p2 = (await f.b.alice.req('GET', `/api/chat/conversations?section=people&limit=2&cursor=${p1.nextCursor}`)).body;
    assert.deepEqual([...p1.items, ...p2.items].map(key), all.items.map(key));
    assert.deepEqual((await f.b.alice.req('GET', '/api/chat/conversations?section=people&unread=1')).body.items.map((c) => c.id).sort(), [d1.id, d2.id].sort());
    assert.deepEqual((await f.b.alice.req('GET', '/api/chat/conversations?section=agents')).body.items.map((c) => c.type), ['notify']);
    // 第一轮不带 section 的列表（filter=…）已删：不带 section 一律 400
    for (const q of ['', '?filter=all', '?filter=member', '?filter=unread', '?section=x']) {
      const r = await f.b.alice.req('GET', `/api/chat/conversations${q}`);
      assert.deepEqual([r.status, r.body.error.code], [400, 'bad_request'], q);
    }
    assert.equal((await f.b.alice.req('GET', '/api/chat/conversations?section=people&cursor=zz')).body.error.code, 'bad_cursor');
  });
});

describe('消息', () => {
  test('seq 单调：两个人并发各发 20 条，seq 1…40 不重不漏', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const rs = await Promise.all(Array.from({ length: 40 }, (_, i) => say(i % 2 ? f.b.alice : f.b.bob, d.id, `m${i}`)));
    assert.ok(rs.every((r) => r.status === 201));
    const seqs = rs.map((r) => r.body.message.seq).sort((a, b) => a - b);
    assert.deepEqual(seqs, Array.from({ length: 40 }, (_, i) => i + 1));
  });

  test('幂等发送：同一个 clientId 重试只有一条（201 → 200），换会话用同一个 clientId 409；clientId 必填', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const id = clientId();
    const [r1, r2] = await Promise.all([say(f.b.alice, d.id, 'once', { clientId: id }), say(f.b.alice, d.id, 'once', { clientId: id })]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 201]);
    assert.equal(r1.body.message.id, r2.body.message.id);
    assert.equal(r1.body.message.clientId, id);
    assert.equal((await msgs(f.b.bob, d.id)).items.length, 1);
    const d2 = await dm(f.b.alice, f.users.carol.id);
    assert.equal((await say(f.b.alice, d2.id, 'x', { clientId: id })).body.error.code, 'client_id_reused');
    assert.equal((await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { kind: 'text', text: 'x' } })).body.error.code, 'bad_client_id');
    // 带文件的重试：第一次已经绑定了文件，第二次照样回第一条
    const up = await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    const img = { clientId: clientId(), kind: 'image', fileId: up.body.file.id };
    const i1 = await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: img });
    const i2 = await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: img });
    assert.deepEqual([i1.status, i2.status], [201, 200]);
    assert.equal(i1.body.message.id, i2.body.message.id);
  });

  test('内容校验：空、过长、多余字段、未知类型；不能用别人的文件', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    assert.equal((await say(f.b.alice, d.id, '   ')).body.error.code, 'empty_message');
    assert.equal((await say(f.b.alice, d.id, 'x'.repeat(4001))).body.error.code, 'message_too_long');
    assert.equal((await say(f.b.alice, d.id, '好'.repeat(4000))).status, 201);
    assert.equal((await say(f.b.alice, d.id, 'x', { kind: 'card' })).status, 400);
    const up = await upload(f.b.bob, d.id, { bytes: PNG, name: 'b.png', type: 'image/png', kind: 'image' });
    assert.equal((await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } })).body.error.code, 'bad_file');
  });

  test('双向分页：最新一页、before 往前、after 往后', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    for (let i = 1; i <= 75; i++) f.nweb.app.chatStore.insertMessage(f.nweb.app.chatStore.getConv(d.id).id, { senderType: 'user', senderId: f.users.alice.id, kind: 'text', body: `m${i}` });
    const last = await msgs(f.b.bob, d.id);
    assert.equal(last.items.length, 30);
    assert.deepEqual([last.items[0].seq, last.items.at(-1).seq], [46, 75]);
    assert.equal(last.hasMoreBefore, true);
    assert.equal(last.hasMoreAfter, false);
    const older = await msgs(f.b.bob, d.id, '?before=46&limit=40');
    assert.deepEqual([older.items[0].seq, older.items.at(-1).seq, older.hasMoreBefore, older.hasMoreAfter], [6, 45, true, true]);
    const newer = await msgs(f.b.bob, d.id, '?after=70');
    assert.deepEqual(newer.items.map((m) => m.seq), [71, 72, 73, 74, 75]);
    assert.equal(newer.hasMoreAfter, false);
    assert.equal(newer.hasMoreBefore, true);
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages?before=1&after=2`)).status, 400);
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${d.id}/messages?before=-1`)).status, 400);
  });

  test('已读：未读数（封顶 99 + more）、单聊的已送达 / 已读、群聊只有已送达、标为未读、已读不后退', async () => {
    const { alice, bob, carol } = f.users;
    const d = await dm(f.b.alice, bob.id);
    const cs = f.nweb.app.chatStore;
    const convId = cs.getConv(d.id).id;
    for (let i = 0; i < 105; i++) cs.insertMessage(convId, { senderType: 'user', senderId: alice.id, kind: 'text', body: `x${i}` });
    let c = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation;
    assert.deepEqual([c.unread, c.unreadCount, c.more], [true, 99, true]);
    assert.deepEqual((await f.b.bob.req('GET', '/api/chat/unread')).body, { count: 1, more: false, agents: { count: 0, more: false, unread: false }, people: { count: 1, more: false, unread: true } });
    // 发送者看到的状态
    let mine = (await msgs(f.b.alice, d.id)).items.at(-1);
    assert.equal(mine.status, 'delivered');
    assert.equal((await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/read`, { json: { seq: 100 } })).body.readSeq, 100);
    const page = (await msgs(f.b.alice, d.id)).items;
    assert.equal(page.find((m) => m.seq === 100).status, 'read');
    assert.equal(page.find((m) => m.seq === 101).status, 'delivered');
    c = (await f.b.bob.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation;
    assert.deepEqual([c.unreadCount, c.more], [5, false]);
    // 不后退、不超过 last_seq
    assert.equal((await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/read`, { json: { seq: 3 } })).body.readSeq, 100);
    assert.equal((await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/read`, { json: { seq: 9999 } })).body.readSeq, 105);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation.peerReadSeq, 105);
    // 标为未读
    c = (await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/unread`)).body.conversation;
    assert.deepEqual([c.unread, c.unreadCount, c.markedUnread], [true, 0, true]);
    assert.deepEqual((await f.b.bob.req('GET', '/api/chat/conversations?section=people&unread=1')).body.items.map((x) => x.id), [d.id]);
    await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/read`, { json: { seq: 105 } });
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation.unread, false);
    // 群聊：只有 delivered
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [bob.id, carol.id] } })).body.conversation;
    await say(f.b.alice, g.id, 'hi all');
    await f.b.bob.req('PUT', `/api/chat/conversations/${g.id}/read`, { json: { seq: 99 } });
    mine = (await msgs(f.b.alice, g.id)).items.at(-1);
    assert.equal(mine.status, 'delivered');
    // 系统消息不算未读
    assert.equal((await f.b.carol.req('GET', `/api/chat/conversations/${g.id}`)).body.conversation.unreadCount, 1);
  });

  test('对自己删除会话：消失、旧消息看不见；对方再发一条就重新出现、只看得到新的；对方不受影响', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    await say(f.b.alice, d.id, 'old');
    assert.equal((await f.b.bob.req('DELETE', `/api/chat/conversations/${d.id}`)).body.ok, true);
    assert.ok(!(await f.b.bob.req('GET', '/api/chat/conversations?section=people')).body.items.some((c) => c.id === d.id && c.hasMessages));
    assert.equal((await msgs(f.b.bob, d.id)).items.length, 0);
    assert.equal((await msgs(f.b.alice, d.id)).items.length, 1);
    await say(f.b.alice, d.id, 'new');
    const c = (await f.b.bob.req('GET', '/api/chat/conversations?section=people')).body.items.find((x) => x.id === d.id && x.hasMessages);
    assert.ok(c);
    assert.equal(c.unreadCount, 1);
    assert.deepEqual((await msgs(f.b.bob, d.id)).items.map((m) => m.text), ['new']);
    // 自己重新打开单聊（新建）也会出现
    await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}`);
    assert.equal((await dm(f.b.alice, f.users.bob.id)).id, d.id);
    assert.ok((await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items.some((x) => x.id === d.id));
  });

  test('批量：标已读、静音、删除；别人的会话算 skipped', async () => {
    const d1 = await dm(f.b.alice, f.users.bob.id);
    const d2 = await dm(f.b.alice, f.users.carol.id);
    await say(f.b.bob, d1.id, 'a');
    await say(f.b.carol, d2.id, 'b');
    const other = await dm(f.b.bob, f.users.carol.id);
    let r = await f.b.alice.req('POST', '/api/chat/conversations/batch', { json: { ids: [d1.id, d2.id, other.id], action: 'read' } });
    assert.deepEqual(r.body, { updated: 2, skipped: [other.id] });
    assert.equal((await f.b.alice.req('GET', '/api/chat/unread')).body.count, 0);
    r = await f.b.alice.req('POST', '/api/chat/conversations/batch', { json: { ids: [d1.id, 'notify'], action: 'mute' } });
    assert.equal(r.body.updated, 2);
    const list = [...(await f.b.alice.req('GET', '/api/chat/conversations?section=agents')).body.items, ...(await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items];
    assert.equal(list.find((c) => c.id === d1.id).muted, true);
    assert.equal(list.find((c) => c.type === 'notify').muted, true);
    assert.equal((await f.b.alice.req('GET', '/api/settings')).body.settings['chat.notify_mute'], true);
    r = await f.b.alice.req('POST', '/api/chat/conversations/batch', { json: { ids: [d1.id, d2.id], action: 'delete' } });
    assert.equal(r.body.updated, 2);
    assert.deepEqual((await f.b.alice.req('GET', '/api/chat/conversations?section=people')).body.items.filter((c) => c.hasMessages), []);
    assert.equal((await f.b.alice.req('POST', '/api/chat/conversations/batch', { json: { ids: [d1.id], action: 'explode' } })).status, 400);
  });

  test('编辑：只能改自己的文字消息、15 分钟内、最多 5 次；撤回：自己的、2 分钟内；对自己删除：任何消息', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const m = (await say(f.b.alice, d.id, 'v0')).body.message;
    assert.equal(m.can.edit, true);
    assert.equal((await f.b.bob.req('PATCH', `/api/chat/conversations/${d.id}/messages/${m.id}`, { json: { text: 'hack' } })).status, 403);
    for (let i = 1; i <= 5; i++) assert.equal((await f.b.alice.req('PATCH', `/api/chat/conversations/${d.id}/messages/${m.id}`, { json: { text: `v${i}` } })).body.message.editCount, i);
    assert.equal((await f.b.alice.req('PATCH', `/api/chat/conversations/${d.id}/messages/${m.id}`, { json: { text: 'v6' } })).body.error.code, 'edit_limit');
    const seen = (await msgs(f.b.bob, d.id)).items[0];
    assert.equal(seen.text, 'v5');
    assert.ok(seen.editedAt);
    const m2 = (await say(f.b.alice, d.id, 'later')).body.message;
    clock.t += EDIT_WINDOW_MS + 1;
    assert.equal((await f.b.alice.req('PATCH', `/api/chat/conversations/${d.id}/messages/${m2.id}`, { json: { text: 'x' } })).body.error.code, 'edit_window_passed');
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${m2.id}?for=all`)).body.error.code, 'recall_window_passed');
    // 撤回（带图片：文件一起删）
    const up = await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    const im = (await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } })).body.message;
    assert.equal((await f.b.bob.req('GET', im.file.url)).status, 200);
    assert.equal((await f.b.bob.req('DELETE', `/api/chat/conversations/${d.id}/messages/${im.id}?for=all`)).status, 403);
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${im.id}?for=all`)).body.ok, true);
    const rec = (await msgs(f.b.bob, d.id)).items.find((x) => x.id === im.id);
    assert.deepEqual([rec.recalled, rec.file, rec.text], [true, null, null]);
    assert.equal((await f.b.bob.req('GET', im.file.url)).status, 404);
    assert.equal(readdirSync(join(f.nweb.dataDir, 'chat'), { recursive: true }).filter((x) => /\.png$/.test(x)).length, 0);
    clock.t += RECALL_WINDOW_MS + 1;
    // 对自己删除：bob 删 alice 的消息，只影响 bob
    assert.equal((await f.b.bob.req('DELETE', `/api/chat/conversations/${d.id}/messages/${m.id}`)).body.ok, true);
    assert.ok(!(await msgs(f.b.bob, d.id)).items.some((x) => x.id === m.id));
    assert.ok((await msgs(f.b.alice, d.id)).items.some((x) => x.id === m.id));
    assert.equal((await f.b.bob.req('PATCH', `/api/chat/conversations/${d.id}/messages/${m.id}`, { json: { text: 'x' } })).status, 404);
  });

  test('回复引用：显示被回复消息的摘要；被撤回后显示撤回；看不到的消息不能回复', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const m = (await say(f.b.alice, d.id, '晚饭吃什么')).body.message;
    const r = (await say(f.b.bob, d.id, '火锅', { replyTo: m.id })).body.message;
    assert.deepEqual([r.replyTo.id, r.replyTo.snippet, r.replyTo.sender.id], [m.id, '晚饭吃什么', f.users.alice.id]);
    await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${m.id}?for=all`);
    const again = (await msgs(f.b.bob, d.id)).items.find((x) => x.id === r.id);
    assert.deepEqual([again.replyTo.recalled, again.replyTo.snippet], [true, null]);
    const other = await dm(f.b.carol, f.users.bob.id);
    const cm = (await say(f.b.carol, other.id, 'secret')).body.message;
    assert.equal((await say(f.b.alice, d.id, 'x', { replyTo: cm.id })).status, 404);
  });
});

describe('附件与语音', () => {
  test('图片：只有会话成员能取（管理员也不行）；没发出去的只有上传者；Range；缩略图；类型和大小限制', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const png = await realPng();
    const up = await upload(f.b.alice, d.id, { bytes: png, name: '../../x.png', type: 'image/png', kind: 'image' });
    assert.equal(up.status, 201);
    assert.deepEqual([up.body.file.kind, up.body.file.mime, up.body.file.width, up.body.file.height, up.body.file.filename], ['image', 'image/png', 900, 600, 'x.png']);
    const url = up.body.file.url;
    assert.equal((await f.b.alice.req('GET', url)).status, 200);
    assert.equal((await f.b.bob.req('GET', url)).status, 404); // 还没发出去
    await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } });
    const got = await f.b.bob.req('GET', url);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get('cache-control'), 'private, max-age=3600');
    assert.equal(got.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(got.bytes.length, png.length);
    const part = await f.b.bob.req('GET', url, { headers: { range: 'bytes=0-9' } });
    assert.deepEqual([part.status, part.bytes.length, part.headers.get('content-range')], [206, 10, `bytes 0-9/${png.length}`]);
    assert.equal((await f.b.bob.req('GET', url, { headers: { range: 'bytes=999999-' } })).status, 416);
    const th = await f.b.bob.req('GET', `${url}?thumbnail=true`);
    assert.equal(th.headers.get('x-nweb-thumbnail'), 'generated');
    // A truncated PNG keeps its image signature but cannot be decoded into a preview.
    const truncated = await upload(f.b.alice, d.id, { bytes: png.subarray(0, 8), name: 'partial.png', type: 'image/png', kind: 'image' });
    assert.equal(truncated.status, 201);
    const unavailable = await f.b.alice.req('GET', truncated.body.file.url + '?thumbnail=true');
    assert.equal(unavailable.status, 415);
    assert.equal(unavailable.headers.get('x-nweb-thumbnail'), 'unavailable');
    assert.equal(unavailable.bytes.length, 0);
    assert.ok(th.bytes.length < png.length);
    for (const who of ['carol', 'boss']) assert.equal((await f.b[who].req('GET', url)).status, 404);
    assert.equal((await browser(f.nweb).req('GET', url)).status, 401);
    // 类型：说是图片、其实是 PDF；HTML 一律不收；不在会话里不能传
    assert.equal((await upload(f.b.alice, d.id, { bytes: new TextEncoder().encode('%PDF-1.4\n'), name: 'a.png', type: 'image/png', kind: 'image' })).body.error.code, 'bad_file_type');
    assert.equal((await upload(f.b.alice, d.id, { bytes: new TextEncoder().encode('<html><script>1</script>'), name: 'a.html', type: 'text/html', kind: 'file' })).body.error.code, 'bad_file_type');
    assert.equal((await upload(f.b.carol, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' })).status, 404);
    // 文件：PDF 收，按下载
    const pdf = await upload(f.b.alice, d.id, { bytes: new TextEncoder().encode('%PDF-1.4\nhello'), name: '报告.pdf', type: 'application/pdf', kind: 'file' });
    assert.equal(pdf.body.file.mime, 'application/pdf');
  });

  test('0.4.0 合并：聊天图片 / 文件复用主干的上传处理，原件一字节不改（EXIF、GPS、方向全保留）；宽高按显示方向；缩略图自己转正且不带元数据', async () => {
    const { createHash } = await import('node:crypto');
    const sha = (b) => createHash('sha256').update(b).digest('hex');
    const jpeg = await SHARP({ create: { width: 1200, height: 800, channels: 3, background: '#c81e1e' } }).jpeg()
      .withExif({ IFD0: { Copyright: 'secret-owner' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '34/1 41/1 0/1' } })
      .withMetadata({ orientation: 6 }).toBuffer();
    const d = await dm(f.b.alice, f.users.bob.id);
    const up = await upload(f.b.alice, d.id, { bytes: jpeg, name: 'gps.jpg', type: 'image/jpeg', kind: 'image' });
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.deepEqual([up.body.file.width, up.body.file.height, up.body.file.size], [800, 1200, jpeg.length]); // 方向 6：显示宽高对调
    await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'image', fileId: up.body.file.id } });
    const got = await f.b.bob.req('GET', up.body.file.url);
    assert.equal(sha(got.bytes), sha(jpeg), '聊天图片的原件被改了');
    const m = await SHARP(got.bytes).metadata();
    assert.equal(m.orientation, 6, '原图不转正');
    assert.ok(got.bytes.includes(Buffer.from('secret-owner')));
    assert.ok(m.exif.includes(Buffer.from([0x88, 0x25])) || m.exif.includes(Buffer.from([0x25, 0x88])), 'GPS 要保留');
    // 当文件（kind=file）发同一张图也一样
    const asFile = await upload(f.b.alice, d.id, { bytes: jpeg, name: 'gps.jpg', type: 'image/jpeg', kind: 'file' });
    await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'file', fileId: asFile.body.file.id } });
    assert.equal(sha((await f.b.bob.req('GET', asFile.body.file.url)).bytes), sha(jpeg));
    // 落盘的文件本身也一字节不差
    const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));
    const onDisk = walk(join(f.nweb.config.dataDir, 'chat')).filter((p) => p.includes(up.body.file.id));
    assert.equal(onDisk.length, 1);
    assert.equal(sha(readFileSync(onDisk[0])), sha(jpeg));
    const th = await f.b.bob.req('GET', `${up.body.file.url}?thumbnail=true`);
    const tm = await SHARP(th.bytes).metadata();
    assert.deepEqual([th.headers.get('x-nweb-thumbnail'), tm.width, tm.height, tm.exif, tm.orientation], ['generated', 400, 600, undefined, undefined]);
  });

  test('语音：三种容器都收；类型嗅探；时长和大小要对得上；波形校验；已听状态（每人一份，发送者看到对方已播放）', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    for (const [bytes, mime] of [[WEBM(), 'audio/webm'], [M4A(), 'audio/mp4'], [OGG(), 'audio/ogg']]) {
      const r = await sendVoice(f.b.alice, d.id, { bytes });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.body.message.voice.mime, mime);
    }
    assert.equal((await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.webm', type: 'audio/webm', kind: 'voice' })).body.error.code, 'bad_file_type');
    assert.equal((await upload(f.b.alice, d.id, { bytes: new Uint8Array(8 * 1024 * 1024 + 1), name: 'a.webm', type: 'audio/webm', kind: 'voice' })).status, 413);
    assert.equal((await sendVoice(f.b.alice, d.id, { durationMs: 301_000 })).body.error.code, 'bad_voice_duration');
    assert.equal((await sendVoice(f.b.alice, d.id, { bytes: WEBM(500), durationMs: 120_000 })).body.error.code, 'bad_voice_duration');
    assert.equal((await sendVoice(f.b.alice, d.id, { bytes: WEBM(300_000), durationMs: 1000 })).body.error.code, 'bad_voice_duration');
    assert.equal((await sendVoice(f.b.alice, d.id, { waveform: [1, 2, 300] })).body.error.code, 'bad_waveform');
    const v = (await sendVoice(f.b.alice, d.id, { durationMs: 3200, waveform: [10, 20, 30] })).body.message;
    assert.deepEqual([v.voice.durationMs, v.voice.waveform, v.voice.heard, v.voice.playedByPeer], [3200, [10, 20, 30], true, false]);
    let bobView = (await msgs(f.b.bob, d.id)).items.find((m) => m.id === v.id);
    assert.equal(bobView.voice.heard, false);
    assert.equal(bobView.can.transcribe, false); // STT 没开
    const audio = await f.b.bob.req('GET', bobView.voice.url, { headers: { range: 'bytes=0-3' } });
    assert.deepEqual([audio.status, audio.headers.get('content-type'), [...audio.bytes]], [206, 'audio/webm', [0x1a, 0x45, 0xdf, 0xa3]]);
    assert.equal((await f.b.carol.req('GET', bobView.voice.url)).status, 404);
    assert.equal((await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/messages/${v.id}/heard`)).body.heard, true);
    assert.equal((await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/messages/${v.id}/heard`)).status, 200); // 幂等
    bobView = (await msgs(f.b.bob, d.id)).items.find((m) => m.id === v.id);
    assert.equal(bobView.voice.heard, true);
    assert.equal((await msgs(f.b.alice, d.id)).items.find((m) => m.id === v.id).voice.playedByPeer, true);
    const t = (await say(f.b.alice, d.id, 'txt')).body.message;
    assert.equal((await f.b.bob.req('PUT', `/api/chat/conversations/${d.id}/messages/${t.id}/heard`)).body.error.code, 'not_voice');
    // 转文字：没配置 STT → stt_unavailable
    assert.equal((await f.b.bob.req('POST', `/api/chat/messages/${v.id}/transcribe`)).body.error.code, 'stt_unavailable');
  });

  test('纯函数：sniffVoice、checkVoiceMeta、内置静音 WAV', () => {
    assert.equal(sniffVoice(WEBM()), 'audio/webm');
    assert.equal(sniffVoice(M4A()), 'audio/mp4');
    assert.equal(sniffVoice(OGG()), 'audio/ogg');
    const heic = Buffer.alloc(40); heic.write('ftypheic', 4, 'latin1');
    assert.equal(sniffVoice(heic), null);
    assert.equal(sniffVoice(PNG), null);
    assert.deepEqual(checkVoiceMeta({ durationMs: 2000, waveform: [0, 255] }, 4000), { durationMs: 2000, waveform: [0, 255] });
    assert.equal(checkVoiceMeta({ durationMs: 200 }, 4000).error, 'bad_voice_duration');
    assert.equal(checkVoiceMeta({ durationMs: 2000, waveform: new Array(129).fill(1) }, 4000).error, 'bad_waveform');
    const w = silentWav(500);
    assert.equal(w.mime, 'audio/wav');
    assert.equal(Buffer.from(w.bytes).toString('latin1', 8, 12), 'WAVE');
    assert.equal(w.bytes.length, 44 + 8000);
  });

  test('上传了没发出去的文件：24 小时后清掉', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const up = await upload(f.b.alice, d.id, { bytes: PNG, name: 'a.png', type: 'image/png', kind: 'image' });
    const row = f.nweb.app.chatStore.getFile(up.body.file.id);
    const abs = join(f.nweb.dataDir, row.reference);
    assert.ok(existsSync(abs));
    clock.t += 24 * 3600_000 + 1;
    await upload(f.b.alice, d.id, { bytes: PNG, name: 'b.png', type: 'image/png', kind: 'image' });
    assert.equal(f.nweb.app.chatStore.getFile(up.body.file.id), null);
    assert.ok(!existsSync(abs));
  });
});

describe('搜索与权限', () => {
  test('搜索：只在自己参与、看得到的消息里；FTS5（≥3 字）和 LIKE（短词）；会话名；撤回和对自己删除的找不到', async () => {
    assert.equal(f.nweb.app.chatStore.ftsOn, true);
    const d = await dm(f.b.alice, f.users.bob.id);
    const m = (await say(f.b.alice, d.id, '周末的秘密计划 alpha 版')).body.message;
    await say(f.b.alice, d.id, '100%_完成');
    const other = await dm(f.b.carol, f.users.boss.id);
    await say(f.b.carol, other.id, '秘密计划 carol 的');
    let r = (await f.b.bob.req('GET', `/api/chat/search?q=${encodeURIComponent('秘密计划')}`)).body;
    assert.equal(r.engine, 'fts5');
    assert.deepEqual(r.messages.items.map((x) => x.id), [m.id]);
    r = (await f.b.bob.req('GET', `/api/chat/search?q=${encodeURIComponent('秘密')}`)).body;
    assert.equal(r.engine, 'like');
    assert.deepEqual(r.messages.items.map((x) => x.id), [m.id]);
    // LIKE 的通配符按字面
    assert.equal((await f.b.bob.req('GET', `/api/chat/search?q=${encodeURIComponent('%_')}`)).body.messages.items.length, 1);
    assert.equal((await f.b.bob.req('GET', `/api/chat/search?q=${encodeURIComponent('0%')}`)).body.messages.items.length, 1);
    // 管理员也搜不到别人的私聊
    assert.equal((await f.b.boss.req('GET', `/api/chat/search?q=${encodeURIComponent('alpha')}`)).body.messages.items.length, 0);
    assert.equal((await f.b.carol.req('GET', `/api/chat/search?q=${encodeURIComponent('秘密计划')}`)).body.messages.items.length, 1);
    // 会话名：对方的显示名
    assert.deepEqual((await f.b.bob.req('GET', '/api/chat/search?q=ali')).body.conversations.map((c) => c.id), [d.id]);
    // 对自己删除 / 撤回后找不到
    await f.b.bob.req('DELETE', `/api/chat/conversations/${d.id}/messages/${m.id}`);
    assert.equal((await f.b.bob.req('GET', '/api/chat/search?q=alpha')).body.messages.items.length, 0);
    assert.equal((await f.b.alice.req('GET', '/api/chat/search?q=alpha')).body.messages.items.length, 1);
    await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${m.id}?for=all`);
    assert.equal((await f.b.alice.req('GET', '/api/chat/search?q=alpha')).body.messages.items.length, 0);
    // 编辑后按新内容找
    const e = (await say(f.b.alice, d.id, 'before edit')).body.message;
    await f.b.alice.req('PATCH', `/api/chat/conversations/${d.id}/messages/${e.id}`, { json: { text: 'after edit xyz' } });
    assert.equal((await f.b.bob.req('GET', '/api/chat/search?q=xyz')).body.messages.items.length, 1);
    assert.equal((await f.b.bob.req('GET', '/api/chat/search?q=before')).body.messages.items.length, 0);
    assert.equal((await f.b.bob.req('GET', '/api/chat/search?q=')).status, 400);
    // 被移出群之后搜不到群里的消息
    const g = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [f.users.bob.id] } })).body.conversation;
    await say(f.b.alice, g.id, 'group-only words');
    assert.equal((await f.b.bob.req('GET', '/api/chat/search?q=group-only')).body.messages.items.length, 1);
    await f.b.alice.req('DELETE', `/api/chat/conversations/${g.id}/members/${f.users.bob.id}`);
    assert.equal((await f.b.bob.req('GET', '/api/chat/search?q=group-only')).body.messages.items.length, 0);
  });

  test('管理员不能读、写、删别人的私聊；不在会话里一律 404', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    const m = (await say(f.b.alice, d.id, 'private')).body.message;
    for (const [method, path, json] of [
      ['GET', `/api/chat/conversations/${d.id}`], ['GET', `/api/chat/conversations/${d.id}/messages`], ['PUT', `/api/chat/conversations/${d.id}/read`, { seq: 1 }],
      ['DELETE', `/api/chat/conversations/${d.id}`], ['PUT', `/api/chat/conversations/${d.id}/mute`, { muted: true }],
      ['POST', `/api/chat/conversations/${d.id}/messages`, { clientId: clientId(), kind: 'text', text: 'x' }],
      ['DELETE', `/api/chat/conversations/${d.id}/messages/${m.id}?for=all`], ['POST', `/api/chat/conversations/${d.id}/typing`],
      ['POST', `/api/chat/conversations/${d.id}/members`, { userIds: [3] }],
    ]) {
      const r = await f.b.boss.req(method, path, json ? { json } : {});
      assert.equal(r.status, 404, `${method} ${path}`);
    }
  });

  test('停用的用户：立即不能用聊天接口；对方不能再给他发单聊消息；不在「全部」通知里', async () => {
    const d = await dm(f.b.alice, f.users.bob.id);
    await say(f.b.alice, d.id, 'hi');
    const r = await f.b.boss.req('PATCH', `/api/admin/users/${f.users.bob.id}`, { json: { disabled: true } });
    assert.equal(r.status, 200);
    assert.equal((await f.b.bob.req('GET', '/api/chat/conversations?section=people')).status, 401);
    assert.equal((await say(f.b.alice, d.id, 'are you there')).body.error.code, 'peer_disabled');
    const c = (await f.b.alice.req('GET', `/api/chat/conversations/${d.id}`)).body.conversation;
    assert.deepEqual([c.available, c.can.send, c.peer.disabled], [false, false, true]);
    const out = f.nweb.app.chat.notifySystem('all', { source: 'system', title: 'hello' });
    assert.ok(!out.items.some((i) => i.userId === f.users.bob.id));
    assert.equal(out.delivered, 3);
    // 联系人里也没有
    assert.ok(!(await f.b.alice.req('GET', '/api/chat/contacts')).body.items.some((u) => u.id === f.users.bob.id));
  });
});
