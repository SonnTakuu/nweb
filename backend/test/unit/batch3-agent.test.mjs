// 第三批 A6：Agent 通道协议改进（显式确认、用户的助手会话列表、replyTo 的发送者、语音时长服务端解析、限速分桶、会话历史、
// superseded 带顶替者信息）。旧客户端的行为（只用 cursor、给 durationSec）不变。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, upload, clientId, sleep, WEBM } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { silentWav } from '../../src/chat/voice.mjs';
import { audioDurationMs } from '../../src/chat/audio-duration.mjs';
import { AGENT_LIMITS } from '../../src/routes/agent.mjs';
import { addrPrefixOf } from '../../src/ratelimit.mjs';

const TOKEN = 'agent-token-0123456789abcdef';
const TOKEN2 = 'agent-token-second-0123456789';
const cfg = (assistant = {}, extra = {}) => ({ ...DEFAULT_CHAT_CONFIG, ...extra, assistant: { ...DEFAULT_CHAT_CONFIG.assistant, ...assistant } });
const channelCfg = (extra = {}) => cfg({ bridge: 'channel', agent: 'sora' }, { agentTokens: [TOKEN, TOKEN2], ...extra });

let f;
afterEach(() => { if (f) { f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; } });
const agentReq = (method, path, { json, form, token = TOKEN, headers = {} } = {}) => browser(f.nweb, { headers: { authorization: `Bearer ${token}`, ...headers } }).req(method, `/api/agent${path}`, { json, form });
const poll = (q = '') => agentReq('GET', `/updates${q}`);
const newAssistant = async (b) => (await b.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;

// ---- 测试用的音频容器（只有头部信息 + 填充；服务端不解码） ----
function mp3Cbr(seconds, kbps = 128) {
  // MPEG-1 Layer III，128 kbit/s，44.1 kHz，立体声；帧头 FF FB 90 00，没有 Xing 头 → 按 CBR 算
  const bytes = Math.round((kbps * 1000 / 8) * seconds);
  const b = Buffer.alloc(bytes, 0);
  b[0] = 0xff; b[1] = 0xfb; b[2] = 0x90; b[3] = 0x00;
  return b;
}
function mp3Xing(frames) {
  const b = Buffer.alloc(2000, 0);
  b[0] = 0xff; b[1] = 0xfb; b[2] = 0x90; b[3] = 0x00;
  b.write('Xing', 4 + 32, 'latin1');
  b.writeUInt32BE(1, 4 + 32 + 4); // flags：有帧数
  b.writeUInt32BE(frames, 4 + 32 + 8);
  return b;
}
function oggOpus(seconds, preSkip = 312) {
  const page = (granule, body) => {
    const h = Buffer.alloc(27 + 1);
    h.write('OggS', 0, 'latin1');
    h[4] = 0;
    h.writeUInt32LE(granule % 2 ** 32, 6);
    h.writeUInt32LE(Math.floor(granule / 2 ** 32), 10);
    h[26] = 1;
    h[27] = body.length;
    return Buffer.concat([h, body]);
  };
  const head = Buffer.alloc(19);
  head.write('OpusHead', 0, 'latin1');
  head[8] = 1; head[9] = 1; head.writeUInt16LE(preSkip, 10); head.writeUInt32LE(48000, 12);
  return Buffer.concat([page(0, head), Buffer.alloc(3000, 5), page(Math.round(seconds * 48000) + preSkip, Buffer.alloc(10, 1))]);
}
function mp4Audio(seconds, timescale = 44100) {
  const box = (type, body) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
  const mvhd = Buffer.alloc(100, 0);
  mvhd.writeUInt32BE(timescale, 12);
  mvhd.writeUInt32BE(Math.round(seconds * timescale), 16);
  return Buffer.concat([box('ftyp', Buffer.from('M4A \0\0\0\0isomM4A ', 'latin1')), box('moov', box('mvhd', mvhd)), box('mdat', Buffer.alloc(4000, 3))]);
}
function webmWithDuration(ms) {
  const el = (idBytes, body) => {
    const n = body.length;
    const size = n < 0x7f ? Buffer.from([0x80 | n]) : Buffer.from([0x40 | (n >> 8), n & 0xff]);
    return Buffer.concat([Buffer.from(idBytes), size, body]);
  };
  const dur = Buffer.alloc(8); dur.writeDoubleBE(ms); // TimecodeScale 默认 1 ms
  const ebml = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], Buffer.from('webm', 'latin1')));
  const info = el([0x15, 0x49, 0xa9, 0x66], Buffer.concat([el([0x2a, 0xd7, 0xb1], Buffer.from([0x0f, 0x42, 0x40])), el([0x44, 0x89], dur)]));
  const seg = el([0x18, 0x53, 0x80, 0x67], Buffer.concat([info, Buffer.alloc(200, 0xec)]));
  return Buffer.concat([ebml, seg, Buffer.alloc(3000, 1)]);
}

describe('语音时长：服务端按容器解析（纯 JS）', () => {
  test('WAV / MP3（CBR、Xing）/ Ogg Opus / MP4 / WebM（有 Duration）都能解析；MediaRecorder 式没 Duration 的 WebM、坏文件 → null', () => {
    assert.equal(audioDurationMs(silentWav(1500).bytes), 1500);
    assert.equal(audioDurationMs(mp3Cbr(3)), 3000);
    assert.equal(audioDurationMs(mp3Xing(100)), Math.round(100 * 1152 / 44100 * 1000));
    assert.equal(audioDurationMs(oggOpus(2.5)), 2500);
    assert.equal(audioDurationMs(mp4Audio(4.2)), 4200);
    assert.equal(audioDurationMs(webmWithDuration(3210)), 3210);
    assert.equal(audioDurationMs(WEBM()), null);
    assert.equal(audioDurationMs(Buffer.from('not audio at all')), null);
    assert.equal(audioDurationMs(Buffer.alloc(3)), null);
    // 截断的文件不抛错
    assert.equal(audioDurationMs(mp4Audio(4.2).subarray(0, 40)), null);
  });
});

describe('Agent 通道：显式确认、after、用户会话列表、历史、replyTo、superseded', () => {
  test('显式确认：after 只取不确认；ack {ids} 确认一部分、压住的在不带 after 的轮询里重发；ack {upTo} 同 cursor；越界 400；旧的 cursor 用法不变', async () => {
    f = await family({ chat: channelCfg() });
    const conv = await newAssistant(f.b.alice);
    for (const t of ['一', '二', '三']) await say(f.b.alice, conv.id, t);
    const all = (await poll('?timeout=0')).body.updates; // conversation_created + 3 条消息
    assert.equal(all.length, 4);
    const ids = all.map((u) => u.update_id);
    // after：不确认
    const p = (await poll(`?timeout=0&after=${ids[1]}`)).body;
    assert.deepEqual(p.updates.map((u) => u.update_id), ids.slice(2));
    assert.equal(f.nweb.app.agentChannel.pending(), 4);
    // 只确认第 1、3、4 条，压住第 2 条
    const ack = await agentReq('POST', '/updates/ack', { json: { ids: [ids[0], ids[2], ids[3]] } });
    assert.equal(ack.status, 200);
    assert.deepEqual([ack.body.acked, ack.body.pending, ack.body.ackedUpTo], [3, 1, ids[0]]);
    const again = (await poll('?timeout=0')).body.updates;
    assert.deepEqual(again.map((u) => u.update_id), [ids[1]], '压住的那条重发');
    // 重复确认幂等
    assert.equal((await agentReq('POST', '/updates/ack', { json: { ids: [ids[0]] } })).body.acked, 0);
    // upTo
    const up = await agentReq('POST', '/updates/ack', { json: { upTo: ids[1] } });
    assert.deepEqual([up.body.acked, up.body.pending, up.body.ackedUpTo], [1, 0, ids[3]]);
    // 越界、格式不对
    assert.equal((await agentReq('POST', '/updates/ack', { json: { upTo: ids[3] + 10 } })).body.error.code, 'bad_cursor');
    assert.equal((await agentReq('POST', '/updates/ack', { json: { ids: [0] } })).status, 400);
    assert.equal((await agentReq('POST', '/updates/ack', { json: { nope: 1 } })).status, 400);
    assert.equal((await poll(`?cursor=${ids[3]}&after=${ids[3]}`)).status, 400, 'cursor 和 after 只能给一个');
    // 旧客户端：只用 cursor，语义不变（确认 ≤ cursor）
    await say(f.b.alice, conv.id, '四');
    await say(f.b.alice, conv.id, '五');
    const old = (await poll(`?timeout=0&cursor=${ids[3]}`)).body.updates;
    assert.equal(old.length, 2);
    const last = old.at(-1).update_id;
    assert.equal((await poll(`?timeout=0&cursor=${last}`)).body.updates.length, 0);
    assert.equal(f.nweb.app.agentChannel.pending(), 0);
  });

  test('after 的长轮询：没有新更新时挂起，有新的就返回（仍不确认）', async () => {
    f = await family({ chat: channelCfg() });
    const conv = await newAssistant(f.b.alice);
    const first = (await poll('?timeout=0')).body.updates;
    const after = first.at(-1).update_id;
    const waiting = poll(`?timeout=5&after=${after}`);
    await sleep(30);
    await say(f.b.alice, conv.id, '来了');
    const r = (await waiting).body;
    assert.equal(r.updates[0].message.text, '来了');
    assert.equal(f.nweb.app.agentChannel.pending(), 2, '没有确认任何一条');
  });

  test('superseded 带顶替者信息：同一个令牌 sameToken=true、另一个令牌 false；有时间和来源前缀；旧客户端照常看 closed', async () => {
    f = await family({ chat: channelCfg(), trustProxy: true });
    await newAssistant(f.b.alice);
    await poll('?timeout=0&cursor=' + (await poll('?timeout=0')).body.cursor);
    const a = poll('?timeout=5');
    await sleep(20);
    const b = agentReq('GET', '/updates?timeout=1', { headers: { 'x-forwarded-for': '203.0.113.77' } });
    const ra = (await a).body;
    assert.equal(ra.closed, 'superseded');
    assert.equal(ra.supersededBy.sameToken, true);
    assert.equal(ra.supersededBy.addrPrefix, '203.0.113.0/24');
    assert.ok(!Number.isNaN(Date.parse(ra.supersededBy.at)));
    await b;
    const c = poll('?timeout=5');
    await sleep(20);
    const d = agentReq('GET', '/updates?timeout=0', { token: TOKEN2 });
    const rc = (await c).body;
    assert.equal(rc.supersededBy.sameToken, false);
    await d;
    assert.equal(addrPrefixOf('2001:db8:1:2::5'), '2001:db8:1::/48');
    assert.equal(addrPrefixOf('::ffff:198.51.100.9'), '198.51.100.0/24');
    assert.equal(addrPrefixOf('bogus'), null);
  });

  test('GET /users/:id/conversations：最近活动倒序、分页；停用 / 不存在 404；没有使用权限的人是空列表', async () => {
    f = await family({ chat: channelCfg() });
    const c1 = await newAssistant(f.b.alice);
    const c2 = await newAssistant(f.b.alice);
    await sleep(5);
    await say(f.b.alice, c1.id, '让 c1 变成最近的');
    let r = await agentReq('GET', `/users/${f.users.alice.id}/conversations?limit=1`);
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].id, c1.id);
    assert.deepEqual(Object.keys(r.body.items[0]).sort(), ['agentReadSeq', 'createdAt', 'icon', 'iconSource', 'id', 'kind', 'lastActivityAt', 'lastSeq', 'title', 'titleSource']);
    assert.ok(r.body.nextCursor);
    r = await agentReq('GET', `/users/${f.users.alice.id}/conversations?limit=1&cursor=${r.body.nextCursor}`);
    assert.deepEqual([r.body.items[0].id, r.body.nextCursor], [c2.id, null]);
    assert.deepEqual((await agentReq('GET', `/users/${f.users.bob.id}/conversations`)).body.items, []);
    assert.equal((await agentReq('GET', '/users/99999/conversations')).status, 404);
    f.nweb.setUser(f.users.carol.id, { rowStatus: 'ARCHIVED' });
    assert.equal((await agentReq('GET', `/users/${f.users.carol.id}/conversations`)).status, 404);
    // 没有权限的人：空
    await f.b.boss.req('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } });
    assert.deepEqual((await agentReq('GET', `/users/${f.users.alice.id}/conversations`)).body.items, []);
    assert.equal((await agentReq('GET', `/users/${f.users.alice.id}/conversations?limit=0`)).status, 400);
    assert.equal((await agentReq('GET', `/users/${f.users.alice.id}/conversations?cursor=x`)).status, 400);
  });

  test('会话历史：助手会话给主人看得到的全部（时间正序、分页、撤回的不给正文）；单聊 404；用户「对自己删除」的 bot 也拿不到', async () => {
    f = await family({ chat: channelCfg() });
    const conv = await newAssistant(f.b.alice);
    const ids = [];
    for (const t of ['h1', 'h2', 'h3', 'h4']) ids.push((await say(f.b.alice, conv.id, t)).body.message.id);
    const sent = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'text', text: '回复 h4', replyToMessageId: ids[3], clientId: 'bot-reply-0001' } });
    assert.equal(sent.status, 201);
    await f.b.alice.req('DELETE', `/api/chat/conversations/${conv.id}/messages/${ids[1]}?for=all`); // 撤回 h2
    await f.b.alice.req('DELETE', `/api/chat/conversations/${conv.id}/messages/${ids[2]}?for=me`); // 对自己删除 h3
    let r = await agentReq('GET', `/conversations/${conv.id}/messages?limit=2`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.messages.map((m) => [m.text, m.sender.type]), [['h4', 'user'], ['回复 h4', 'assistant']]);
    assert.equal(r.body.messages[0].sender.id, f.users.alice.id);
    assert.equal(r.body.messages[1].sender.id, null);
    // replyTo 带被回复者的类型与 id
    assert.deepEqual([r.body.messages[1].replyTo.senderType, r.body.messages[1].replyTo.senderId], ['user', f.users.alice.id]);
    r = await agentReq('GET', `/conversations/${conv.id}/messages?before=${r.body.nextBefore}`);
    assert.deepEqual(r.body.messages.map((m) => [m.text, m.recalled]), [['h1', false], [null, true]]);
    assert.equal(r.body.nextBefore, null);
    // 单聊、群聊不归 bot
    const d = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: f.users.bob.id } })).body.conversation;
    assert.equal((await agentReq('GET', `/conversations/${d.id}/messages`)).status, 404);
    assert.equal((await agentReq('GET', `/conversations/${conv.id}/messages?limit=101`)).status, 400);
    assert.equal((await agentReq('GET', `/conversations/${conv.id}/messages?before=x`)).status, 400);
  });

  test('replyTo 的 senderType / senderId：用户回复 bot 的消息 → assistant / null；回复自己的 → user / 自己的 id', async () => {
    f = await family({ chat: channelCfg() });
    const conv = await newAssistant(f.b.alice);
    const mine = (await say(f.b.alice, conv.id, '我说的')).body.message;
    const bot = (await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'text', text: 'bot 说的', clientId: 'bot-0000001' } })).body.message;
    await say(f.b.alice, conv.id, '回 bot', { replyTo: bot.id });
    await say(f.b.alice, conv.id, '回自己', { replyTo: mine.id });
    const msgs = (await poll('?timeout=0')).body.updates.filter((u) => u.type === 'message').map((u) => u.message);
    const by = (t) => msgs.find((m) => m.text === t);
    assert.deepEqual([by('回 bot').replyTo.senderType, by('回 bot').replyTo.senderId], ['assistant', null]);
    assert.deepEqual([by('回自己').replyTo.senderType, by('回自己').replyTo.senderId], ['user', f.users.alice.id]);
    assert.equal(by('我说的').replyTo, null);
  });

  test('通知会话的历史：只给转给 bot 的回复（带对应卡片）和 bot 自己发的；卡片本身、没转的回复不给', async () => {
    f = await family({ chat: channelCfg() });
    await f.nweb.app.chat.notifySystem([f.users.alice.id], { source: 'backup', title: '备份完成', body: '昨晚的备份成功' });
    const notifyId = (await f.b.alice.req('GET', '/api/chat/conversations/notify')).body.conversation.id;
    const cardMsg = (await f.b.alice.req('GET', `/api/chat/conversations/${notifyId}/messages`)).body.items.find((m) => m.kind === 'card');
    await say(f.b.alice, notifyId, '谢谢，再备份一次', { replyTo: cardMsg.id });
    const r = await agentReq('GET', `/conversations/${notifyId}/messages`);
    assert.equal(r.status, 200);
    const kinds = r.body.messages.map((m) => m.sender.type);
    assert.ok(!kinds.includes('system'), '卡片（系统发的）不单独给');
    const reply = r.body.messages.find((m) => m.text === '谢谢，再备份一次');
    assert.ok(reply, '转给 bot 的回复要有');
    assert.equal(reply.context.card.title, '备份完成');
  });
});

describe('语音：durationSec 可省略（服务端解析）；用户侧也以服务端为准', () => {
  test('bot 发 WAV 不给 durationSec → 用文件头的时长；给了不合理的值 400；给了合理但不同的值 → 仍以服务端为准；解析不了的必须给', async () => {
    f = await family({ chat: channelCfg() });
    const conv = await newAssistant(f.b.alice);
    const up = async (bytes, name) => {
      const form = new FormData();
      form.set('conversationId', conv.id);
      form.set('kind', 'voice');
      form.set('file', new File([bytes], name));
      return (await agentReq('POST', '/files', { form })).body.file.id;
    };
    let r = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: await up(silentWav(1200).bytes, 'a.wav'), clientId: 'voice-000001' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.message.attachment.durationSec, 1.2);
    r = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: await up(mp3Cbr(2), 'b.mp3'), durationSec: 9, clientId: 'voice-000002' } });
    assert.equal(r.body.message.attachment.durationSec, 2, '服务端解析到的为准');
    r = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: await up(mp3Cbr(2), 'c.mp3'), durationSec: -1, clientId: 'voice-000003' } });
    assert.equal(r.body.error.code, 'bad_voice_duration');
    // 解析不了（MediaRecorder 式 WebM）：必须给
    const wid = await up(WEBM(), 'd.webm');
    r = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: wid, clientId: 'voice-000004' } });
    assert.equal(r.body.error.code, 'bad_voice_duration');
    r = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: wid, durationSec: 1.5, clientId: 'voice-000005' } });
    assert.deepEqual([r.status, r.body.message.attachment.durationSec], [201, 1.5]);
    // 旧客户端：给 durationSec 的写法不变（clientId 永久唯一：同一个 clientId 再发回原来那条）
    const dup = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: wid, durationSec: 1.5, clientId: 'voice-000005' } });
    assert.deepEqual([dup.status, dup.body.message.id], [200, r.body.message.id]);
  });

  test('用户侧：能解析的（Ogg Opus / 带 Duration 的 WebM）不给时长也能发，以服务端为准；给了不合理的仍 400；解析不了照旧要给', async () => {
    f = await family({ chat: channelCfg() });
    const d = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: f.users.bob.id } })).body.conversation;
    const send = async (bytes, voice) => {
      const u = await upload(f.b.alice, d.id, { bytes, name: 'v', type: '', kind: 'voice' });
      assert.equal(u.status, 201, JSON.stringify(u.body));
      return f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'voice', fileId: u.body.file.id, ...(voice ? { voice } : {}) } });
    };
    let r = await send(oggOpus(2.5), { waveform: [1, 2, 3] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.message.voice.durationMs, 2500);
    r = await send(webmWithDuration(1800), { durationMs: 5000 }); // 给了 5 秒（文件大小也对得上），服务端解析 1.8 秒 → 1.8
    assert.equal(r.body.message.voice.durationMs, 1800);
    r = await send(oggOpus(2.5), { durationMs: 10 });
    assert.equal(r.body.error.code, 'bad_voice_duration', '给了不合理的仍 400');
    r = await send(WEBM(), {});
    assert.equal(r.body.error.code, 'bad_voice_duration', '解析不了时必须给');
    r = await send(WEBM(), { durationMs: 2000 });
    assert.equal(r.status, 201);
  });
});

describe('限速分桶', () => {
  test('长轮询、取文件不计入每分钟 600 次的通用桶，各自有单独的宽松限额', async () => {
    f = await family({ chat: channelCfg() });
    assert.deepEqual(AGENT_LIMITS, { general: 600, poll: 240, files: 1200 });
    // 把通用桶打满：再发通用请求 429，但长轮询照常
    for (let i = 0; i < AGENT_LIMITS.general; i++) await agentReq('GET', '/me');
    assert.equal((await agentReq('GET', '/me')).status, 429);
    assert.equal((await poll('?timeout=0')).status, 200, '长轮询不受通用桶影响');
    assert.equal((await agentReq('GET', '/files/AAAAAAAAAAAAAAAAAAAAAA')).status, 404, '取文件不受通用桶影响（这里是 404 而不是 429）');
    // 长轮询自己的桶
    for (let i = 1; i < AGENT_LIMITS.poll; i++) await poll('?timeout=0');
    assert.equal((await poll('?timeout=0')).status, 429);
  });
});
