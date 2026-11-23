// T-070：助手的「处理过程」。适配器按步骤报（POST /api/agent/activity），回复到了收成一行（answered），没回复就结束 = failed；
// 不是消息：不进消息列表、不计未读、不推送；SSE assistant.activity 只给会话主人、不可续传。家人之间的会话不能报。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, dm, openEvents, until } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';

const TOKEN = 'agent-token-0123456789abcdef';
const channelCfg = () => ({ ...DEFAULT_CHAT_CONFIG, agentTokens: [TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } });

let f;
afterEach(() => { if (f) { f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; } });
const agent = (method, path, json) => browser(f.nweb, { headers: { authorization: `Bearer ${TOKEN}` } }).req(method, `/api/agent${path}`, { json });
const step = (conv, id, kind, state) => agent('POST', '/activity', { conversationId: conv.id, step: { id, kind, state } });
const runs = async (b, conv) => (await b.req('GET', `/api/chat/conversations/${conv.id}/activity`)).body.runs;

describe('助手的处理过程', () => {
  test('步骤按 id 更新、不退回 running；回复到了 → answered 并记下回复；接在被回答的那条用户消息后面', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const ask = (await say(f.b.alice, conv.id, '帮我找去年夏天的照片')).body.message;
    assert.equal((await step(conv, 'call_1', 'photos', 'running')).status, 200);
    await step(conv, 'call_1', 'photos', 'done');
    await step(conv, 'call_1', 'photos', 'running'); // 迟到的开始：不退回
    await step(conv, 'call_2', 'look', 'running');
    let [r] = await runs(f.b.alice, conv);
    assert.equal(r.state, 'running');
    assert.equal(r.msgId, ask.id);
    assert.deepEqual(r.steps.map((s) => [s.id, s.kind, s.state]), [['call_1', 'photos', 'done'], ['call_2', 'look', 'running']]);
    const reply = (await agent('POST', '/messages', { conversationId: conv.id, type: 'text', text: '找到了 3 张', clientId: 'bot-reply-0001' })).body.message;
    [r] = await runs(f.b.alice, conv);
    assert.equal(r.state, 'answered');
    assert.equal(r.replyId, reply.id);
    // 下一步另起一轮
    await step(conv, 'call_3', 'web', 'running');
    assert.deepEqual((await runs(f.b.alice, conv)).map((x) => x.state), ['answered', 'running']);
  });

  test('没回复就结束：end failed → failed；没有进行中的一轮时 end 是空操作；参数不对 400', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    await say(f.b.alice, conv.id, '在吗');
    assert.deepEqual((await agent('POST', '/activity', { conversationId: conv.id, end: 'failed' })).body, { run: null });
    await step(conv, 'a', 'web', 'running');
    assert.equal((await agent('POST', '/activity', { conversationId: conv.id, end: 'failed' })).body.run.state, 'failed');
    for (const bad of [{ step: { id: 'x', kind: 'terminal', state: 'running' } }, { step: { id: 'x', kind: 'web', state: 'running', command: 'ls' } },
      { step: { id: 'a b', kind: 'web', state: 'running' } }, { end: 'answered' }, {}]) {
      assert.equal((await agent('POST', '/activity', { conversationId: conv.id, ...bad })).status, 400, JSON.stringify(bad));
    }
  });

  test('不是消息：消息列表、未读都不变；SSE 只给会话主人；别人看不到这个会话的处理过程；家人会话不能报', async () => {
    f = await family({ chat: channelCfg() });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    await say(f.b.alice, conv.id, '查一下');
    const msgs0 = (await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.length;
    const unread0 = (await f.b.alice.req('GET', '/api/chat/unread')).body;
    const evA = await openEvents(f.nweb, f.b.alice);
    const evB = await openEvents(f.nweb, f.b.bob);
    await step(conv, 'c1', 'photos', 'running');
    await until(() => evA.events.some((e) => e.type === 'assistant.activity'));
    const e = evA.events.find((x) => x.type === 'assistant.activity');
    assert.equal(e.id, null, '不可续传');
    assert.equal(e.data.conversationId, conv.id);
    assert.equal(e.data.run.steps[0].kind, 'photos');
    assert.equal(JSON.stringify(e.data).includes('tool'), false);
    assert.equal(evB.events.some((x) => x.type === 'assistant.activity'), false);
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${conv.id}/messages`)).body.items.length, msgs0);
    assert.deepEqual((await f.b.alice.req('GET', '/api/chat/unread')).body, unread0);
    assert.equal(evA.events.some((x) => x.type === 'unread' || x.type === 'message.new'), false);
    assert.equal((await f.b.bob.req('GET', `/api/chat/conversations/${conv.id}/activity`)).status, 404);
    const d = await dm(f.b.alice, f.users.bob.id);
    assert.equal((await step(d, 'x', 'web', 'running')).status, 404);
    evA.close?.(); evB.close?.();
  });
});
