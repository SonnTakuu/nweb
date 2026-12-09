// 中间人模式（T-372）：会话级开关（两人共用）、静默满两分钟整批交 Sora 总结、确认后才投递、急事直发、
// 整理失败 60 秒照发原话、关开关等对方确认结束。用假时钟推进时间，注入假助手做「总结」。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, dm, sleep } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { tempDb } from './helpers.mjs';

// 假助手：fn(req) 返回总结文本（或抛错模拟失败）。req.message.text 是带原话的提示词。
const fakeAssistant = (fn) => ({ name: 'fake', available: true, async send(req, emit) { emit({ type: 'final', text: await fn(req) }); } });

let f;
let T;
afterEach(() => {
  if (f) { f.nweb.app.chat.mediation?.stopTimer(); f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});

async function setup({ summarize } = {}) {
  T = Date.now();
  f = await family({ now: () => T, chatOpts: { mediationOpts: { sweepMs: 0 }, assistant: fakeAssistant(summarize ?? (async () => '今晚要加班，早上提过一次，可能你没看到')) } });
  return dm(f.b.alice, f.users.bob.id);
}

const medOn = (b, cid) => b.req('PUT', `/api/chat/conversations/${cid}/mediation`, { json: { enabled: true } });
const medOff = (b, cid) => b.req('PUT', `/api/chat/conversations/${cid}/mediation`, { json: { enabled: false } });
const medState = (b, cid) => b.req('GET', `/api/chat/conversations/${cid}/mediation`);
const batch = (b, cid) => b.req('GET', `/api/chat/conversations/${cid}/mediation/batch`);
const confirm = (b, cid, json = {}) => b.req('POST', `/api/chat/conversations/${cid}/mediation/confirm`, { json });
const msgs = (b, cid) => b.req('GET', `/api/chat/conversations/${cid}/messages?limit=100`);
const sweep = () => f.nweb.app.chat.mediation.sweep();

describe('计时与重新计时', () => {
  test('静默满 120 秒才整理；期间再说话重新计时（整批一起整理）', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    assert.equal((await say(f.b.alice, d.id, '第一句')).body.mediation.state, 'collecting');
    // 119 秒后再说话：重新计时，仍不整理
    T += 119_000;
    assert.equal((await say(f.b.alice, d.id, '第二句')).body.mediation.state, 'collecting');
    sweep();
    await sleep(20);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'collecting', '119 秒没到两分钟，不整理');
    // 再满 120 秒：到点整理
    T += 120_000;
    sweep();
    await sleep(20);
    const b = (await batch(f.b.alice, d.id)).body.batch;
    assert.equal(b.state, 'confirming');
    assert.deepEqual(b.original, ['第一句', '第二句']);
    assert.equal(b.summary, '今晚要加班，早上提过一次，可能你没看到');
  });
});

describe('确认后才投递', () => {
  test('收集期间对方看不到；确认后对方收到「Sora 替转达」并能看原话', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '我今晚要加班');
    await say(f.b.alice, d.id, '早上跟你提过一次');
    await say(f.b.alice, d.id, '你别等我吃饭了');
    // 对方（bob）还没看到任何一句
    let bobMsgs = (await msgs(f.b.bob, d.id)).body.items;
    assert.equal(bobMsgs.some((m) => m.kind === 'text' && m.sender.type === 'user'), false, '确认前对方看不到原话');
    // 等满两分钟 → 整理 → 等确认
    T += 120_000;
    sweep();
    await sleep(20);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'confirming');
    // 发送者确认
    await confirm(f.b.alice, d.id);
    bobMsgs = (await msgs(f.b.bob, d.id)).body.items;
    const relay = bobMsgs.find((m) => m.sender.type === 'assistant');
    assert.ok(relay, '确认后对方收到转达消息');
    assert.equal(relay.sender.type, 'assistant');
    assert.equal(relay.text, '今晚要加班，早上提过一次，可能你没看到');
    assert.deepEqual(relay.mediation.original, ['我今晚要加班', '早上跟你提过一次', '你别等我吃饭了'], '能点开看原话');
    assert.equal(relay.mediation.fallback, false);
    assert.equal(relay.mediation.senderUserId, f.users.alice.id);
  });

  test('发送者改 draft 再确认：按改后的发', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '加班');
    T += 120_000;
    sweep();
    await sleep(20);
    await confirm(f.b.alice, d.id, { draft: '我改了一下：今晚不回来吃饭' });
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.sender.type === 'assistant');
    assert.equal(relay.text, '我改了一下：今晚不回来吃饭');
  });

  test('确认后发送者自己的未读是 0、对方的未读是 1', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '加班');
    T += 120_000;
    sweep();
    await sleep(20);
    assert.equal((await f.b.alice.req('GET', '/api/chat/unread')).body.count, 0);
    await confirm(f.b.alice, d.id);
    assert.equal((await f.b.alice.req('GET', '/api/chat/unread')).body.count, 0, '发送者不因自己的转达多一条未读');
    assert.equal((await f.b.bob.req('GET', '/api/chat/unread')).body.count, 1, '对方有 1 个未读会话');
  });
});

describe('急事直发', () => {
  test('标「急事」的原话直发，不进批', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    const r = await say(f.b.alice, d.id, '快接电话，孩子发烧了', { urgent: true });
    assert.equal(r.status, 201);
    assert.ok(r.body.message, '急事直发：返回 message，不是 mediation');
    assert.equal(r.body.mediation, undefined);
    // 对方立即看到
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.kind === 'text' && m.sender.type === 'user');
    assert.equal(relay.text, '快接电话，孩子发烧了');
  });
});

describe('整理失败兜底', () => {
  test('总结失败 → 60 秒后照发原话并标 fallback', async () => {
    const d = await setup({ summarize: async () => { throw new Error('boom'); } });
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '第一句原话');
    await say(f.b.alice, d.id, '第二句原话');
    T += 120_000;
    sweep();
    await sleep(20);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'fallback');
    // 60 秒后照发原话
    T += 60_000;
    sweep();
    await sleep(20);
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.mediation?.fallback === true);
    assert.ok(relay, '兜底发原话');
    assert.equal(relay.sender.type, 'user');
    assert.equal(relay.sender.id, f.users.alice.id);
    assert.equal(relay.text, '第一句原话\n第二句原话');
    assert.equal(relay.mediation.fallback, true);
  });
});

describe('关开关', () => {
  test('对方有批在确认时，关要等那次确认结束；开关变化给双方发系统提示', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '我等下要出门');
    T += 120_000;
    sweep();
    await sleep(20);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'confirming');
    // bob 要关：alice 还在确认 → 记下待关，先不关
    const off = await medOff(f.b.bob, d.id);
    assert.deepEqual(off.body, { enabled: true, pendingOff: true });
    assert.deepEqual((await medState(f.b.bob, d.id)).body, { enabled: true, pendingOff: true });
    // alice 确认 → 那批结束，开关这才真正关掉
    await confirm(f.b.alice, d.id);
    assert.deepEqual((await medState(f.b.bob, d.id)).body, { enabled: false, pendingOff: false });
    const codes = (await msgs(f.b.bob, d.id)).body.items.filter((m) => m.kind === 'system').map((m) => m.system.code);
    assert.ok(codes.includes('mediation_on'));
    assert.ok(codes.includes('mediation_off'));
  });

  test('对方没有确认中的批：直接关，自己收集中的批照发原话', async () => {
    const d = await setup();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '还没等到两分钟');
    const off = await medOff(f.b.alice, d.id);
    assert.deepEqual(off.body, { enabled: false, pendingOff: false });
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.mediation?.fallback === true);
    assert.equal(relay.text, '还没等到两分钟');
  });
});

describe('Sora 经 Agent 通道总结（Home 正式接法）', () => {
  const AGENT_TOKEN = 'agent-token-0123456789abcdef';
  const channelCfg = { ...DEFAULT_CHAT_CONFIG, agentTokens: [AGENT_TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } };
  async function setupChannel() {
    T = Date.now();
    f = await family({ now: () => T, chat: channelCfg, chatOpts: { mediationOpts: { sweepMs: 0 } } });
    return dm(f.b.alice, f.users.bob.id);
  }
  const agent = () => browser(f.nweb, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } });

  test('到点入队 mediation_summarize；适配器送回整理稿 → confirming；确认后对方收到（count 对不上 409）', async () => {
    const d = await setupChannel();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '第一句');
    await say(f.b.alice, d.id, '第二句');
    T += 120_000;
    sweep();
    const upd = (await agent().req('GET', '/api/agent/updates?timeout=0')).body.updates.find((u) => u.type === 'mediation_summarize');
    assert.ok(upd, '适配器收到整理请求');
    assert.deepEqual(upd.texts, ['第一句', '第二句']);
    assert.equal(upd.count, 2);
    assert.equal(upd.replyPath, `/api/chat/mediation/${upd.mediationId}/summary`);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'summarizing');
    assert.equal((await agent().req('POST', `/api/chat/mediation/${upd.mediationId}/summary`, { json: { text: '过期的', count: 1 } })).status, 409);
    assert.equal((await agent().req('POST', `/api/chat/mediation/${upd.mediationId}/summary`, { json: { text: '他说了两件事', count: 2 } })).status, 200);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'confirming');
    await confirm(f.b.alice, d.id);
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.sender.type === 'assistant');
    assert.equal(relay.text, '他说了两件事');
  });

  test('适配器一直不回：60 秒超时进兜底，再 60 秒照发原话', async () => {
    const d = await setupChannel();
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '没人理我的一句');
    T += 120_000;
    sweep();
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'summarizing');
    T += 60_000;
    sweep();
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'fallback');
    T += 60_000;
    sweep();
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.mediation?.fallback === true);
    assert.equal(relay.text, '没人理我的一句');
  });
});

describe('「不是这个意思」与「Sora 先问你」（Agent 通道）', () => {
  const AGENT_TOKEN = 'agent-token-0123456789abcdef';
  const channelCfg = { ...DEFAULT_CHAT_CONFIG, agentTokens: [AGENT_TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } };
  const agent = () => browser(f.nweb, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } });
  const updates = async () => (await agent().req('GET', '/api/agent/updates?timeout=0')).body.updates.filter((u) => u.type === 'mediation_summarize');
  const post = (b, cid, what, json) => b.req('POST', `/api/chat/conversations/${cid}/mediation/${what}`, { json });
  const reply = (id, json) => agent().req('POST', `/api/chat/mediation/${id}/summary`, { json });
  async function toConfirming() {
    T = Date.now();
    f = await family({ now: () => T, chat: channelCfg, chatOpts: { mediationOpts: { sweepMs: 0 } } });
    const d = await dm(f.b.alice, f.users.bob.id);
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '今天要加班');
    await say(f.b.alice, d.id, '冰箱里有咖喱');
    T += 120_000; sweep();
    const first = (await updates()).at(-1);
    assert.equal((await reply(first.mediationId, { text: '他今晚加班，冰箱里有咖喱', count: 2 })).status, 200);
    return { d, id: first.mediationId };
  }

  test('revise：记进 notes、回 summarizing，重新入队带 previous 与 notes；新稿回 confirming', async () => {
    const { d, id } = await toConfirming();
    const r = await post(f.b.alice, d.id, 'revise', { note: '别提咖喱' });
    assert.equal(r.status, 200);
    assert.equal(r.body.mediation.state, 'summarizing');
    assert.deepEqual(r.body.mediation.notes, ['别提咖喱']);
    const upd = (await updates()).at(-1);
    assert.equal(upd.mediationId, id);
    assert.equal(upd.previous, '他今晚加班，冰箱里有咖喱');
    assert.deepEqual(upd.notes, ['别提咖喱']);
    assert.deepEqual(upd.texts, ['今天要加班', '冰箱里有咖喱']);
    assert.equal((await reply(id, { text: '他今晚加班', count: 2 })).status, 200);
    const b = (await batch(f.b.alice, d.id)).body.batch;
    assert.equal(b.state, 'confirming');
    assert.equal(b.summary, '他今晚加班');
    assert.deepEqual(b.notes, ['别提咖喱']);
    await confirm(f.b.alice, d.id);
    assert.equal((await msgs(f.b.bob, d.id)).body.items.find((m) => m.sender.type === 'assistant').text, '他今晚加班');
  });

  test('回 {question,count} → asking（question 存在批上）；answer → summarizing，重新入队带 notes；再出稿 → confirming', async () => {
    T = Date.now();
    f = await family({ now: () => T, chat: channelCfg, chatOpts: { mediationOpts: { sweepMs: 0 } } });
    const d = await dm(f.b.alice, f.users.bob.id);
    await medOn(f.b.alice, d.id);
    await say(f.b.alice, d.id, '那个事你看着办');
    T += 120_000; sweep();
    const first = (await updates()).at(-1);
    assert.equal(first.notes, undefined, '第一次整理不带 notes');
    assert.equal((await reply(first.mediationId, { question: '「那个事」指的是什么？', count: 1 })).status, 200);
    const asking = (await batch(f.b.alice, d.id)).body.batch;
    assert.equal(asking.state, 'asking');
    assert.equal(asking.question, '「那个事」指的是什么？');
    const a = await post(f.b.alice, d.id, 'answer', { text: '周六去医院的事' });
    assert.equal(a.status, 200);
    assert.equal(a.body.mediation.state, 'summarizing');
    assert.equal(a.body.mediation.question, null);
    const upd = (await updates()).at(-1);
    assert.deepEqual(upd.notes, ['周六去医院的事']);
    assert.equal((await reply(first.mediationId, { text: '周六去医院的事，他让你看着办', count: 1 })).status, 200);
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'confirming');
  });

  test('revise 只在 confirming、answer 只在 asking，别的状态 409；question 的 count 对不上 409', async () => {
    const { d, id } = await toConfirming();
    assert.equal((await post(f.b.alice, d.id, 'answer', { text: 'x' })).status, 409);
    assert.equal((await post(f.b.alice, d.id, 'revise', { note: 'x' })).status, 200); // 进 summarizing
    assert.equal((await post(f.b.alice, d.id, 'revise', { note: 'y' })).status, 409);
    assert.equal((await post(f.b.alice, d.id, 'answer', { text: 'y' })).status, 409);
    assert.equal((await reply(id, { question: '问什么？', count: 5 })).status, 409);
    assert.equal((await reply(id, { question: '问什么？', count: 2 })).status, 200);
    assert.equal((await post(f.b.alice, d.id, 'revise', { note: 'z' })).status, 409);
    assert.equal((await post(f.b.bob, d.id, 'answer', { text: 'z' })).status, 409, '对方没有自己的批');
  });

  test('asking 时他再发普通消息：回 collecting 重新计时；改稿后没回 → 60 秒兜底照发原话', async () => {
    const { d, id } = await toConfirming();
    await post(f.b.alice, d.id, 'revise', { note: '别提咖喱' });
    await reply(id, { question: '你是说哪个咖喱？', count: 2 });
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'asking');
    const r = await say(f.b.alice, d.id, '算了就是昨天那个');
    assert.equal(r.body.mediation.state, 'collecting');
    assert.equal(r.body.mediation.question, null);
    T += 120_000; sweep();
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'summarizing');
    T += 60_000; sweep();
    assert.equal((await batch(f.b.alice, d.id)).body.batch.state, 'fallback');
    T += 60_000; sweep();
    const relay = (await msgs(f.b.bob, d.id)).body.items.find((m) => m.mediation?.fallback === true);
    assert.equal(relay.text, '今天要加班\n冰箱里有咖喱\n算了就是昨天那个');
  });
});

describe('迁移 v104', () => {
  test('只加 nweb_chat_mediation / nweb_chat_mediation_pref 两张表', () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 99));
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 104)), 104);
      const medCols = t.db.prepare('PRAGMA table_info(nweb_chat_mediation)').all().map((c) => c.name);
      assert.deepEqual(medCols, ['id', 'uid', 'conv_id', 'sender_user', 'state', 'original', 'summary', 'draft', 'due_ms', 'created_ms', 'updated_ms']);
      const prefCols = t.db.prepare('PRAGMA table_info(nweb_chat_mediation_pref)').all().map((c) => c.name);
      assert.deepEqual(prefCols, ['conv_id', 'enabled', 'pending_off', 'updated_ms']);
    } finally {
      t.cleanup();
    }
  });
});

describe('迁移 v105', () => {
  test('整表重建：保留 v104 的行，加 asking 状态与 question／notes 列', () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 104));
      t.db.exec(`INSERT INTO nweb_chat_mediation (uid, conv_id, sender_user, state, original, due_ms, created_ms, updated_ms) VALUES ('u1', 1, 2, 'confirming', '[{"c":"a","t":"x"}]', NULL, 1, 1)`);
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 105)), 105);
      const cols = t.db.prepare('PRAGMA table_info(nweb_chat_mediation)').all().map((c) => c.name);
      assert.deepEqual(cols, ['id', 'uid', 'conv_id', 'sender_user', 'state', 'original', 'summary', 'draft', 'due_ms', 'created_ms', 'updated_ms', 'question', 'notes']);
      const row = t.db.prepare('SELECT state, question, notes FROM nweb_chat_mediation WHERE uid = ?').get('u1');
      assert.equal(row.state, 'confirming');
      assert.equal(row.question, null);
      assert.equal(row.notes, '[]');
      t.db.exec(`UPDATE nweb_chat_mediation SET state = 'asking' WHERE uid = 'u1'`);
      assert.equal(t.db.prepare('PRAGMA index_list(nweb_chat_mediation)').all().length, 3, '两条索引加 uid 唯一索引');
    } finally {
      t.cleanup();
    }
  });
});
