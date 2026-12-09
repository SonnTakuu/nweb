// T-360：助手要猫条（真实 service + routes）。句尾 〔要猫条〕 → 去标记、存成要猫条消息；每件活（两次本人发言之间）最多一条；
// 喂了回一句开心的话、只能喂一次、不交给助手；结果已交后喂不说「结果一回来」。
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, clientId } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { splitTreat, TREAT_MARK, TREAT_THANKS, TREAT_THANKS_LATE } from '../../src/chat/treat.mjs';

const TOKEN = 'agent-token-0123456789abcdef';
const cfg = { ...DEFAULT_CHAT_CONFIG, agentTokens: [TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } };
let f;
afterEach(() => { if (f) { f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; } });
const setup = async () => { f = await family({ chat: cfg }); };
const agentReq = (method, path, json) => browser(f.nweb, { headers: { authorization: `Bearer ${TOKEN}` } }).req(method, `/api/agent${path}`, { json });
const newAssistant = async (b) => (await b.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
const botSay = (conv, text) => agentReq('POST', '/messages', { conversationId: conv, type: 'text', text, clientId: clientId() });
const list = async (b, conv) => (await b.req('GET', `/api/chat/conversations/${conv}/messages?limit=100`)).body.items;
const feed = (b, conv, mid) => b.req('POST', `/api/chat/conversations/${conv}/messages/${mid}/treat`);

describe('标记（纯函数）', () => {
  test('去掉句尾标记，全角半角都认；没有标记原样', () => {
    assert.deepEqual(splitTreat(`交给本喵。${TREAT_MARK}`), { text: '交给本喵。', mark: true });
    assert.deepEqual(splitTreat('好的 [要猫条]\n'), { text: '好的', mark: true });
    assert.deepEqual(splitTreat('平常回话'), { text: '平常回话', mark: false });
  });
});

describe('要猫条', () => {
  test('标记被去掉、这条带 treat；同一轮第二条不再算；本人再说一句后可再要', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    await say(f.b.alice, conv.id, '帮我排日程');
    const r1 = await botSay(conv.id, `派出去了，大约 5 分钟。能给一根猫条吗？（尾巴扫了一下）${TREAT_MARK}`);
    assert.equal(r1.status, 201);
    assert.ok(!r1.body.message.text.includes('要猫条〕'));
    const r2 = await botSay(conv.id, `还在等。${TREAT_MARK}`);
    const m = await list(f.b.alice, conv.id);
    const a = m.find((x) => x.id === r1.body.message.id);
    const b = m.find((x) => x.id === r2.body.message.id);
    assert.deepEqual(a.treat, { fed: false, done: true }, '第二条助手回话已经出现，第一条的结果已交只看「之后正经话」');
    assert.equal(b.treat, undefined, '同一轮只算一条');
    assert.equal(b.text, '还在等。');
    assert.equal(a.text.includes('〔'), false);
    await say(f.b.alice, conv.id, '好的');
    const r3 = await botSay(conv.id, `又一件。${TREAT_MARK}`);
    assert.ok((await list(f.b.alice, conv.id)).find((x) => x.id === r3.body.message.id).treat);
  });

  test('喂：置 fed、回一句开心的话（不说有力气了）、只能喂一次、不交给助手', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    await say(f.b.alice, conv.id, '帮我排日程');
    const r1 = await botSay(conv.id, `派出去了。${TREAT_MARK}`);
    const mid = r1.body.message.id;
    assert.deepEqual((await list(f.b.alice, conv.id)).find((x) => x.id === mid).treat, { fed: false, done: false });
    const fed = await feed(f.b.alice, conv.id, mid);
    assert.equal(fed.status, 200);
    assert.deepEqual(fed.body.message.treat, { fed: true, done: false });
    assert.equal(fed.body.messages.length, 1);
    assert.equal(fed.body.messages[0].text, TREAT_THANKS);
    assert.ok(!TREAT_THANKS.includes('有力气'));
    // 开心回复不算「结果已交」
    assert.equal((await list(f.b.alice, conv.id)).find((x) => x.id === mid).treat.done, false);
    // 再点：不再回一句
    const again = await feed(f.b.alice, conv.id, mid);
    assert.equal(again.status, 200);
    assert.equal(again.body.messages.length, 0);
    const thanks = (await list(f.b.alice, conv.id)).filter((x) => x.text === TREAT_THANKS);
    assert.equal(thanks.length, 1);
    // 没有要猫条的消息 / 别人的会话
    const plain = await botSay(conv.id, '结果交回：下周三有家长会。');
    assert.equal((await feed(f.b.alice, conv.id, plain.body.message.id)).status, 404);
    assert.ok((await list(f.b.alice, conv.id)).find((x) => x.id === mid).treat.done, '之后助手说过正经话＝结果已交');
    // 助手没有收到任何「喂了」的更新
    const ups = (await agentReq('GET', '/updates?timeout=0')).body.updates;
    assert.equal(ups.some((u) => /treat/i.test(JSON.stringify(u.type ?? ''))), false);
  });

  test('结果已交了才喂：开心回复不说「结果一回来」', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    await say(f.b.alice, conv.id, '帮我排日程');
    const mid = (await botSay(conv.id, `派出去了。${TREAT_MARK}`)).body.message.id;
    await botSay(conv.id, '结果交回：排好了。');
    const fed = await feed(f.b.alice, conv.id, mid);
    assert.equal(fed.body.messages[0].text, TREAT_THANKS_LATE);
  });

  test('适配器收到本人发言时能拿到标记和规矩', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    await say(f.b.alice, conv.id, '在吗');
    const ups = (await agentReq('GET', '/updates?timeout=0')).body.updates;
    const withConv = ups.find((u) => u.conversation?.id === conv.id && u.message);
    assert.equal(withConv.conversation.treat.mark, TREAT_MARK);
    assert.ok(withConv.conversation.treat.rule.includes(TREAT_MARK));
  });

  test('流式改写里带标记也去掉、并记成要猫条', async () => {
    await setup();
    const conv = await newAssistant(f.b.alice);
    await say(f.b.alice, conv.id, '帮我排日程');
    const mid = (await botSay(conv.id, '派出去了…')).body.message.id;
    const r = await agentReq('PATCH', `/messages/${mid}`, { text: `派出去了。${TREAT_MARK}` });
    assert.equal(r.status, 200);
    const got = (await list(f.b.alice, conv.id)).find((x) => x.id === mid);
    assert.equal(got.text, '派出去了。');
    assert.deepEqual(got.treat, { fed: false, done: false });
  });
});
