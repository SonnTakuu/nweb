// T-079：助手消息按钮协议（真实 service + routes）。适配器发带 buttons 的文字消息 / PATCH 替换或清除；成员点击只记录选择并入队 button_click。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, dm, say, clientId } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { checkButtons, buttonsView } from '../../src/chat/buttons.mjs';

const TOKEN = 'agent-token-0123456789abcdef';
const cfg = (assistant = {}, extra = {}) => ({ ...DEFAULT_CHAT_CONFIG, ...extra, assistant: { ...DEFAULT_CHAT_CONFIG.assistant, ...assistant } });
const channelCfg = () => cfg({ bridge: 'channel', agent: 'sora' }, { agentTokens: [TOKEN] });

let f;
let T;
afterEach(() => { if (f) { f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; } });
const setup = async () => { T = Date.now(); f = await family({ chat: channelCfg(), now: () => T }); };
const agentReq = (method, path, json) => browser(f.nweb, { headers: { authorization: `Bearer ${TOKEN}` } }).req(method, `/api/agent${path}`, { json });
const newAssistant = async (b) => (await b.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
const panel = (over = {}) => ({ id: 'rev1', rows: [[{ id: 'yes', label: '好' }, { id: 'no', label: { en: 'No', zh: '不', ja: 'いいえ' } }], [{ id: 'later', label: '稍后' }]], expiresAt: T + 3600_000, status: 'active', selected: [], ...over });
const botSend = (conv, buttons, extra = {}) => agentReq('POST', '/messages', { conversationId: conv, type: 'text', text: '要执行吗？', clientId: clientId(), buttons, ...extra });
const click = (b, conv, mid, body) => b.req('POST', `/api/chat/conversations/${conv}/messages/${mid}/buttons`, { json: body });
const updates = async () => (await agentReq('GET', '/updates?timeout=0')).body.updates;
const metaOf = (uid) => JSON.parse(f.nweb.db.prepare('SELECT meta FROM nweb_chat_msg WHERE uid = ?').get(uid).meta);
const memberMsg = async (b, conv, mid) => (await b.req('GET', `/api/chat/conversations/${conv}/messages?limit=100`)).body.items.find((m) => m.id === mid);

describe('校验（纯函数）', () => {
  const now = 1_000_000;
  const ok = (o) => checkButtons({ ...panel0(now), ...o }, now);
  const panel0 = (n) => ({ id: 'r1', rows: [[{ id: 'a', label: 'A' }]], expiresAt: n + 1000, status: 'active', selected: [] });
  test('过期的处理中卡不永远卡在 pending，已选结果仍保留', () => {
    for (const status of ['active', 'pending']) assert.equal(buttonsView({ ...panel0(now), status }, now + 2000).status, 'expired');
    assert.equal(buttonsView({ ...panel0(now), status: 'selected', selected: ['a'] }, now + 2000).status, 'selected');
  });
  test('合法与各种非法形状', () => {
    assert.ok(ok({}).buttons);
    for (const o of [{ id: '' }, { id: 'a b' }, { id: 'x'.repeat(65) }, { rows: [] }, { rows: [[]] }, { rows: [[{ id: 'a', label: '' }]] }, { rows: [[{ id: 'a', label: ' ' }]] },
      { rows: [[{ id: 'a', label: 'x'.repeat(161) }]] }, { rows: [[{ id: 'a', label: { fr: 'x' } }]] }, { rows: [[{ id: 'a', label: {} }]] }, { rows: [[{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }]] },
      { rows: [[1, 2, 3, 4, 5].map((i) => ({ id: `b${i}`, label: 'x' }))] }, { rows: [[{ id: 'a', label: 'A', extra: 1 }]] },
      { expiresAt: Infinity }, { expiresAt: NaN }, { expiresAt: '5' }, { expiresAt: now + 24 * 3600_000 + 1 }, { expiresAt: now }, { expiresAt: undefined },
      { status: 'pending' }, { status: 'bogus' }, { selected: ['nope'] }, { selected: ['a'] }, { status: 'selected', selected: [] }, { extra: 1 }]) {
      assert.ok(ok(o).error, JSON.stringify(o));
    }
    assert.ok(ok({ expiresAt: now + 24 * 3600_000 }).buttons);
    assert.ok(ok({ status: 'selected', selected: ['a'], expiresAt: now - 5 }).buttons);
    const fifty = Array.from({ length: 13 }, (_, r) => Array.from({ length: r === 12 ? 2 : 4 }, (_, i) => ({ id: `b${r}_${i}`, label: 'x' })));
    assert.ok(ok({ rows: fifty }).buttons); // 12×4 + 2 = 50
    assert.ok(ok({ rows: [...fifty, [{ id: 'extra', label: 'x' }]] }).error);
  });
});

describe('适配器发送 / 视图', () => {
  test('助手会话里的文字消息带 buttons：成员视图、历史、发回都输出；其他 meta 字段不外露', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const r = await botSend(conv.id, panel());
    assert.equal(r.status, 201);
    assert.deepEqual(r.body.message.buttons, panel());
    const mid = r.body.message.id;
    assert.deepEqual((await memberMsg(f.b.alice, conv.id, mid)).buttons, panel());
    assert.equal(Object.hasOwn(await memberMsg(f.b.alice, conv.id, mid), 'meta'), false);
    const hist = (await agentReq('GET', `/conversations/${conv.id}/messages`)).body.messages.find((m) => m.id === mid);
    assert.deepEqual(hist.buttons, panel());
    // 幂等重发（同 clientId）不改
    const cid = clientId();
    const a = await botSend(conv.id, panel(), { clientId: cid });
    const b2 = await botSend(conv.id, panel({ id: 'other' }), { clientId: cid });
    assert.equal(b2.status, 200);
    assert.equal(b2.body.message.buttons.id, 'rev1');
    assert.equal(a.body.message.id, b2.body.message.id);
  });

  test('非法 buttons 400 bad_buttons（pending、过长过期、没有限期、坏 id）；通知会话 / 图片不能带；成员发的消息不能带', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    for (const bad of [panel({ status: 'pending', selected: ['yes'] }), panel({ expiresAt: T + 25 * 3600_000 }), panel({ expiresAt: null }), panel({ rows: [[{ id: 'a/b', label: 'x' }]] }), 'str', []]) {
      const r = await botSend(conv.id, bad);
      assert.equal(r.status, 400, JSON.stringify(bad));
      assert.equal(r.body.error.code, 'bad_buttons');
    }
    const n = await agentReq('POST', '/messages', { conversationId: conv.id, type: 'image', fileId: 'nofile', clientId: clientId(), buttons: panel() });
    assert.equal(n.status, 400);
    assert.equal(n.body.error.code, 'buttons_not_allowed');
    // 成员自己带 buttons：被忽略
    const m = await say(f.b.alice, conv.id, '你好', { buttons: panel() });
    assert.equal(m.status, 201);
    assert.equal(Object.hasOwn(m.body.message, 'buttons'), false);
    assert.equal(f.nweb.db.prepare('SELECT meta FROM nweb_chat_msg WHERE uid = ?').get(m.body.message.id).meta, null);
    // 成员侧编辑也不能加
    const e = await f.b.alice.req('PATCH', `/api/chat/conversations/${conv.id}/messages/${m.body.message.id}`, { json: { text: '改', buttons: panel() } });
    assert.equal(Object.hasOwn(e.body.message, 'buttons'), false);
    // 家庭聊天（单聊）：适配器进不去，成员点击被拒
    const d = await dm(f.b.alice, f.users.bob.id);
    const dmMsg = (await say(f.b.alice, d.id, 'hi')).body.message;
    assert.equal((await botSend(d.id, panel())).status, 404);
    const c = await click(f.b.bob, d.id, dmMsg.id, { panelId: 'rev1', buttonId: 'yes' });
    assert.equal(c.status, 400);
    assert.equal(c.body.error.code, 'not_assistant');
    assert.equal(Object.hasOwn((await memberMsg(f.b.alice, d.id, dmMsg.id)), 'buttons'), false);
  });
});

describe('PATCH：替换 / 清除 / 保留', () => {
  test('文字更新保留按钮与其他 meta；只改按钮不受 1 秒限速、不动文字和编辑次数；null 清除；不要求 text', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = (await botSend(conv.id, panel())).body.message;
    // 给消息放一个别的 meta 字段，确认不被冲掉
    f.nweb.db.prepare('UPDATE nweb_chat_msg SET meta = ? WHERE uid = ?').run(JSON.stringify({ ...metaOf(sent.id), toAgent: true, workRef: { k: 1 } }), sent.id);
    let r = await agentReq('PATCH', `/messages/${sent.id}`, { text: '流式一' });
    assert.equal(r.status, 200);
    assert.equal(r.body.message.text, '流式一');
    assert.deepEqual(r.body.message.buttons, panel());
    // 紧接着只改按钮：不被文字的 1s 限速拦
    r = await agentReq('PATCH', `/messages/${sent.id}`, { buttons: panel({ id: 'rev2', status: 'expired' }) });
    assert.equal(r.status, 200);
    assert.equal(r.body.message.buttons.id, 'rev2');
    assert.equal(r.body.message.text, '流式一');
    r = await agentReq('PATCH', `/messages/${sent.id}`, { buttons: panel({ id: 'rev3' }) });
    assert.equal(r.status, 200);
    // 文字限速照旧
    assert.equal((await agentReq('PATCH', `/messages/${sent.id}`, { text: '流式二' })).status, 429);
    const m = metaOf(sent.id);
    assert.equal(m.toAgent, true);
    assert.deepEqual(m.workRef, { k: 1 });
    assert.equal(m.buttons.id, 'rev3');
    const view = await memberMsg(f.b.alice, conv.id, sent.id);
    assert.equal(view.editCount, 1);
    assert.equal(view.buttons.id, 'rev3');
    // 清除
    r = await agentReq('PATCH', `/messages/${sent.id}`, { buttons: null });
    assert.equal(r.status, 200);
    assert.equal(Object.hasOwn(r.body.message, 'buttons'), false);
    assert.equal(Object.hasOwn(metaOf(sent.id), 'buttons'), false);
    assert.equal(metaOf(sent.id).toAgent, true);
    // 什么都没给 / 非法 / pending → 400
    assert.equal((await agentReq('PATCH', `/messages/${sent.id}`, {})).status, 400);
    assert.equal((await agentReq('PATCH', `/messages/${sent.id}`, { buttons: panel({ status: 'pending', selected: ['yes'] }) })).status, 400);
    // 旧签名 edit(mid, text) 照旧可用（服务层直调）
    T += 1500;
    assert.equal(f.nweb.app.chat.agent.edit(sent.id, '直调').message.text, '直调');
    // 文字和按钮一起
    T += 1500;
    T += 1500;
    r = await agentReq('PATCH', `/messages/${sent.id}`, { text: '合并', buttons: panel({ id: 'rev4' }) });
    assert.equal(r.status, 200);
    assert.deepEqual([r.body.message.text, r.body.message.buttons.id], ['合并', 'rev4']);
  });

  test('快速导航：文字和按钮同改不受流式文字限速，旧 revision 不能再点', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = await botSend(conv.id, panel());
    const mid = sent.body.message.id;
    for (const id of ['models', 'back', 'models2']) {
      const r = await agentReq('PATCH', `/messages/${mid}`, { text: id, buttons: panel({ id }) });
      assert.equal(r.status, 200);
      assert.equal(r.body.message.text, id);
      assert.equal(r.body.message.buttons.id, id);
    }
    const stale = await click(f.b.alice, conv.id, mid, { panelId: 'models', buttonId: 'yes' });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error.code, 'button_expired');
  });

  test('撤回后视图不再带按钮，也不能再点', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = (await botSend(conv.id, panel())).body.message;
    await agentReq('DELETE', `/messages/${sent.id}`);
    assert.equal(Object.hasOwn(await memberMsg(f.b.alice, conv.id, sent.id), 'buttons'), false);
    const c = await click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' });
    assert.equal(c.status, 400);
  });
});

describe('成员点击', () => {
  test('点击：置 pending + selected，推 button_click（带会话、用户、消息 id、panelId/按钮 id），服务端不做业务', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = (await botSend(conv.id, panel())).body.message;
    await updates(); // 先取走已有的更新（用户 / 会话）
    const r = await click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'no' });
    assert.equal(r.status, 200);
    assert.equal(r.body.message.buttons.status, 'pending');
    assert.deepEqual(r.body.message.buttons.selected, ['no']);
    assert.equal(r.body.message.text, '要执行吗？');
    const ups = (await updates()).filter((u) => u.type === 'button_click');
    assert.equal(ups.length, 1);
    assert.deepEqual([ups[0].conversation.id, ups[0].from.id, ups[0].message, ups[0].button], [conv.id, f.users.alice.id, { id: sent.id }, { panelId: 'rev1', id: 'no' }]);
    assert.equal((await memberMsg(f.b.alice, conv.id, sent.id)).buttons.status, 'pending');
    assert.equal(metaOf(sent.id).buttons.status, 'pending');
    // pending 只能由适配器 PATCH 新 buttons 终结
    const done = await agentReq('PATCH', `/messages/${sent.id}`, { buttons: panel({ status: 'selected', selected: ['no'] }) });
    assert.equal(done.body.message.buttons.status, 'selected');
    assert.equal((await click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' })).status, 409);
  });

  test('重复点击 409 button_expired 且不再入队；并发双击只成功一次', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = (await botSend(conv.id, panel())).body.message;
    const rs = await Promise.all([click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' }), click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' }), click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'no' })]);
    assert.deepEqual(rs.map((x) => x.status).sort(), [200, 409, 409]);
    assert.equal(rs.find((x) => x.status === 409).body.error.code, 'button_expired');
    assert.equal((await updates()).filter((u) => u.type === 'button_click').length, 1);
    const again = await click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' });
    assert.equal(again.status, 409);
    assert.equal((await updates()).filter((u) => u.type === 'button_click').length, 1);
  });

  test('旧 revision / 防伪 / 过期 / 格式：409 或 400，不入队，状态不变', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = (await botSend(conv.id, panel())).body.message;
    await agentReq('PATCH', `/messages/${sent.id}`, { buttons: panel({ id: 'rev2' }) });
    let r = await click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' }); // 旧 revision
    assert.deepEqual([r.status, r.body.error.code], [409, 'button_expired']);
    r = await click(f.b.alice, conv.id, sent.id, { panelId: 'rev2', buttonId: 'ghost' }); // 不存在的按钮
    assert.deepEqual([r.status, r.body.error.code], [400, 'bad_button']);
    for (const body of [{}, { panelId: 'rev2' }, { buttonId: 'yes' }, { panelId: 1, buttonId: 'yes' }, { panelId: 'rev2', buttonId: '../x' }, { panelId: 'rev2', buttonId: ['yes'] }]) {
      assert.equal((await click(f.b.alice, conv.id, sent.id, body)).status, 400, JSON.stringify(body));
    }
    assert.equal(metaOf(sent.id).buttons.status, 'active');
    // 过期：按钮到点后视图是 expired，点击 409
    T += 2 * 3600_000;
    assert.equal((await memberMsg(f.b.alice, conv.id, sent.id)).buttons.status, 'expired');
    r = await click(f.b.alice, conv.id, sent.id, { panelId: 'rev2', buttonId: 'yes' });
    assert.deepEqual([r.status, r.body.error.code], [409, 'button_expired']);
    assert.equal((await updates()).filter((u) => u.type === 'button_click').length, 0);
    assert.equal(metaOf(sent.id).buttons.status, 'active'); // 不靠点击改库；视图按时间推导
  });

  test('权限：别人（同家庭、不在会话）404；没有助手使用权的 403；用户自己的消息没有按钮可点', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    const sent = (await botSend(conv.id, panel())).body.message;
    const mine = (await say(f.b.alice, conv.id, '我说')).body.message;
    assert.equal((await click(f.b.bob, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' })).status, 404);
    assert.equal((await click(f.b.boss, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' })).status, 404);
    // bob 自己的助手会话里找 alice 的消息 id
    const bobConv = await newAssistant(f.b.bob);
    assert.equal((await click(f.b.bob, bobConv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' })).status, 404);
    const own = await click(f.b.alice, conv.id, mine.id, { panelId: 'rev1', buttonId: 'yes' });
    assert.equal(own.status, 400);
    // 对自己删除后看不到的消息不能点
    await f.b.alice.req('DELETE', `/api/chat/conversations/${conv.id}/messages/${sent.id}?for=me`);
    assert.equal((await click(f.b.alice, conv.id, sent.id, { panelId: 'rev1', buttonId: 'yes' })).status, 404);
    assert.equal((await updates()).filter((u) => u.type === 'button_click').length, 0);
    // 收回助手权限
    const sent2 = (await botSend(conv.id, panel({ id: 'r2' }))).body.message;
    await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } });
    assert.equal((await click(f.b.alice, conv.id, sent2.id, { panelId: 'r2', buttonId: 'yes' })).status, 403);
    assert.equal(metaOf(sent2.id).buttons.status, 'active');
  });
});
