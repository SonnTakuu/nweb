// 语音转文字（0.6.2，05-聊天.md §23）：OpenAI 兼容的转写接口（假的，跑在本机；地址写成内网主机名，出站模块的连接被重定向到本机），
// 自动排队（并发 1、不自动重发（只有没送出去的再试 1 次）、重启续跑）、消息对象与 SSE、手动重试与越权、Agent 通道、配置、迁移。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family, dm, sendVoice, upload, clientId, openEvents, fakeHttp, until, sleep, WEBM, M4A } from './chat-helpers.mjs';
import { browser, tempDb } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG, parseChatConfig, CHAT_ENV_KEYS } from '../../src/chat/config.mjs';
import { nodeConnect } from '../../src/outbound.mjs';
import { normalizeLang } from '../../src/chat/bridges.mjs';
import { STT_BACKOFF_MS, STT_MAX_RETRIES } from '../../src/chat/transcriber.mjs';
import { ConfigError } from '../../src/config.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { silentWav } from '../../src/chat/voice.mjs';

const STT_TOKEN = 'stt-token-0123456789abcdef-SECRET';
const AGENT_TOKEN = 'agent-token-0123456789abcdef';
const sttCfg = (over = {}, extra = {}) => ({
  ...DEFAULT_CHAT_CONFIG,
  ...extra,
  assistant: { ...DEFAULT_CHAT_CONFIG.assistant, ...(extra.assistant ?? {}) },
  stt: { ...DEFAULT_CHAT_CONFIG.stt, bridge: 'http', url: 'http://stt.example.test:9000/v1', token: STT_TOKEN, model: 'whisper-large-v3', timeoutMs: 2000, ...over },
});

let f;
const extra = [];
afterEach(async () => {
  for (const x of extra.splice(0)) await x.close?.();
  if (f) { f.nweb.app.chat.transcriber.stop(); f.nweb.app.agentChannel?.close(); f.nweb.app.hub.stop(); f.nweb.cleanup(); f = null; }
});

// multipart/form-data 拆成 { 字段名: { value(Buffer), filename, type } }。
function parseMultipart(req) {
  const m = /boundary=([^;]+)/.exec(req.headers['content-type'] ?? '');
  assert.ok(m, 'multipart 要带 boundary');
  const sep = Buffer.from(`--${m[1]}`);
  const out = {};
  let pos = req.body.indexOf(sep);
  while (pos >= 0) {
    const start = pos + sep.length;
    if (req.body.slice(start, start + 2).toString() === '--') break;
    const next = req.body.indexOf(sep, start);
    const part = req.body.slice(start + 2, next - 2); // 去掉开头的 \r\n 和结尾的 \r\n
    const hEnd = part.indexOf('\r\n\r\n');
    const head = part.slice(0, hEnd).toString();
    const name = /name="([^"]+)"/.exec(head)[1];
    out[name] = { value: part.slice(hEnd + 4), filename: /filename="([^"]+)"/.exec(head)?.[1] ?? null, type: /Content-Type: (.+)/i.exec(head)?.[1]?.trim() ?? null };
    pos = next;
  }
  return out;
}

// 假的转写服务。handler(entry, res, parts)；默认回 200 {text, language}。
async function fakeStt(handler) {
  let inflight = 0;
  const stats = { maxInflight: 0 };
  const svc = await fakeHttp(async (req, res) => {
    inflight++;
    stats.maxInflight = Math.max(stats.maxInflight, inflight);
    try { await handler(req, res, parseMultipart(req)); } finally { inflight--; }
  });
  const port = Number(new URL(svc.url).port);
  svc.stats = stats;
  // 出站模块：stt.example.test 解析成一个内网地址（过守卫），真正的连接改连本机的假服务。
  svc.opts = { resolve: async () => [{ address: '10.20.30.40', family: 4 }], connect: (o) => nodeConnect({ ...o, address: '127.0.0.1', family: 4, port }), backoffMs: [20, 20, 20] };
  extra.push(svc);
  return svc;
}
const ok = (res, body) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
const msgOf = async (b, conv, id) => (await b.req('GET', `/api/chat/conversations/${conv}/messages`)).body.items.find((m) => m.id === id);
const idle = () => f.nweb.app.chat.transcriber.idle();

describe('自动转写', () => {
  test('成员发的语音：multipart（file / model / response_format）+ Bearer；完成后推 message.update，所有成员看到 transcript；进搜索；日志不带文字和令牌', async () => {
    const stt = await fakeStt(async (req, res, parts) => ok(res, { text: ` 晚上吃火锅 ${parts.file.value.length}B `, language: 'chinese', duration: 2.1 }));
    f = await family({ chat: sttCfg(), chatOpts: { sttOpts: stt.opts } });
    assert.equal((await browser(f.nweb).req('GET', '/api/config')).body.chat.transcription, true);
    const d = await dm(f.b.alice, f.users.bob.id);
    const ev = await openEvents(f.nweb, f.b.bob);
    extra.push(ev);
    const bytes = WEBM(3000);
    const sent = (await sendVoice(f.b.alice, d.id, { bytes })).body.message;
    assert.deepEqual(sent.transcript, { state: 'pending', text: null, lang: null, reason: null });
    assert.equal(sent.can.transcribe, false);
    await idle();
    assert.equal(stt.requests.length, 1);
    const req = stt.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.url, '/v1/audio/transcriptions');
    assert.equal(req.headers.authorization, `Bearer ${STT_TOKEN}`);
    assert.match(req.headers.host, /^stt\.example\.test:/); // 连接被测试改到本机端口；主机名照原样发
    assert.match(req.headers['content-type'], /^multipart\/form-data; boundary=/);
    const parts = parseMultipart(req);
    assert.deepEqual(Object.keys(parts).sort(), ['file', 'model', 'response_format']);
    assert.equal(parts.model.value.toString(), 'whisper-large-v3');
    assert.equal(parts.response_format.value.toString(), 'verbose_json');
    assert.deepEqual([parts.file.filename, parts.file.type], ['voice.webm', 'audio/webm']);
    assert.ok(Buffer.from(bytes).equals(parts.file.value), '语音原样上传');
    assert.ok(!('language' in parts) && !('prompt' in parts), '不带语言、不带提示词');
    // SSE：先 message.new，再 message.update（转写完成）
    const upd = await ev.next('message.update');
    assert.deepEqual(upd.data.message.transcript, { state: 'done', text: '晚上吃火锅 3000B', lang: 'zh', reason: null });
    assert.ok(!('transcript' in upd.data.message.voice)); // 0.6.3：兼容字段 voice.transcript 删掉了
    for (const b of [f.b.alice, f.b.bob]) assert.equal((await msgOf(b, d.id, sent.id)).transcript.text, '晚上吃火锅 3000B');
    assert.equal((await f.b.alice.req('GET', `/api/chat/search?q=${encodeURIComponent('吃火锅')}`)).body.messages.items.length, 1);
    const logs = f.nweb.logs.join('\n');
    assert.match(logs, /"event":"chat_stt"/);
    for (const s of ['火锅', STT_TOKEN, 'stt.example.test']) assert.ok(!logs.includes(s), s);
  });

  test('空结果（听不清）记 done、text 为空；m4a 的文件名；语言是代码时原样收下', async () => {
    const stt = await fakeStt(async (req, res) => ok(res, { text: '   ', language: 'JA' }));
    f = await family({ chat: sttCfg(), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const up = await upload(f.b.alice, d.id, { bytes: M4A(3000), name: 'a.m4a', type: 'audio/mp4', kind: 'voice' });
    const sent = (await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'voice', fileId: up.body.file.id, voice: { durationMs: 2000 } } })).body.message;
    await idle();
    assert.equal(parseMultipart(stt.requests[0]).file.filename, 'voice.m4a');
    const m = await msgOf(f.b.bob, d.id, sent.id);
    assert.deepEqual(m.transcript, { state: 'done', text: '', lang: 'ja', reason: null });
    assert.equal(m.can.transcribe, false);
    assert.deepEqual([normalizeLang('Japanese'), normalizeLang('zh-Hans'), normalizeLang('klingon language'), normalizeLang(null)], ['ja', 'zh-hans', null, null]);
  });

  test('并发 1：连发 4 条，同一时间只有一个请求；按顺序全部完成', async () => {
    const order = [];
    const stt = await fakeStt(async (req, res, parts) => { await sleep(40); order.push(parts.file.value.length); ok(res, { text: `n${parts.file.value.length}` }); });
    f = await family({ chat: sttCfg(), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    for (const n of [3001, 3002, 3003, 3004]) await sendVoice(f.b.alice, d.id, { bytes: WEBM(n) });
    await idle();
    assert.equal(stt.stats.maxInflight, 1);
    assert.deepEqual(order, [3001, 3002, 3003, 3004]);
  });

  test('不自动重发（0.6.3）：503 / 500 / 401 都只请求 1 次就 failed（带原因），can.transcribe；只能手动重试', async () => {
    let mode = 'flaky';
    let calls = 0;
    const stt = await fakeStt(async (req, res) => {
      calls++;
      if (mode === 'flaky' && calls <= 2) { res.writeHead(503); res.end('busy'); return; }
      if (mode === 'down') { res.writeHead(500); res.end('boom'); return; }
      if (mode === 'auth') { res.writeHead(401); res.end(); return; }
      ok(res, { text: '好了' });
    });
    f = await family({ chat: sttCfg(), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const v1 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal(calls, 1);
    assert.deepEqual((await msgOf(f.b.bob, d.id, v1.id)).transcript, { state: 'failed', text: null, lang: null, reason: 'stt_http_error' });
    assert.equal(f.nweb.db.prepare('SELECT stt_attempts AS n FROM nweb_chat_msg WHERE uid = ?').get(v1.id).n, 1);

    mode = 'down'; calls = 0;
    const v2 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal(calls, 1);
    let m = await msgOf(f.b.bob, d.id, v2.id);
    assert.deepEqual(m.transcript, { state: 'failed', text: null, lang: null, reason: 'stt_http_error' });
    assert.equal(m.can.transcribe, true);

    mode = 'auth'; calls = 0;
    const v3 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal(calls, 1);
    assert.equal((await msgOf(f.b.bob, d.id, v3.id)).transcript.reason, 'stt_auth');

    // 手动重试（失败的）：202 排上，成功
    mode = 'ok';
    const ev = await openEvents(f.nweb, f.b.alice);
    extra.push(ev);
    const r = await f.b.bob.req('POST', `/api/chat/messages/${v2.id}/transcribe`);
    assert.equal(r.status, 202);
    assert.deepEqual([r.body.queued, r.body.transcript.state], [true, 'pending']);
    await idle();
    assert.equal((await msgOf(f.b.alice, d.id, v2.id)).transcript.text, '好了');
    await until(() => ev.ofType('message.update').some((e) => e.data.message.id === v2.id && e.data.message.transcript?.state === 'done'));
    // 已经完成的：200，不再排
    const again = await f.b.bob.req('POST', `/api/chat/messages/${v2.id}/transcribe`);
    assert.deepEqual([again.status, again.body.queued, again.body.transcript.state], [200, false, 'done']);
    // 旧路径 0.6.3 起删掉了
    const old = await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages/${v3.id}/transcribe`);
    assert.equal(old.status, 404);
    await idle();
  });

  test('超时：请求超过 NWEB_STT_TIMEOUT_MS → failed（stt_timeout），不自动重发；手动重试成功', async () => {
    let calls = 0;
    const stt = await fakeStt(async (req, res) => { calls++; if (calls === 1) { await sleep(400); res.writeHead(200); res.end('{}'); return; } ok(res, { text: '第二次' }); });
    f = await family({ chat: sttCfg({ timeoutMs: 100 }), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const v = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    await sleep(450); // 等对面那次慢请求自己结束，确认没有第二次
    assert.equal(calls, 1);
    assert.deepEqual((await msgOf(f.b.bob, d.id, v.id)).transcript, { state: 'failed', text: null, lang: null, reason: 'stt_timeout' });
    assert.ok(f.nweb.logs.some((l) => l.includes('"reason":"stt_timeout"')));
    assert.equal((await f.b.bob.req('POST', `/api/chat/messages/${v.id}/transcribe`)).status, 202);
    await idle();
    assert.equal(calls, 2);
    assert.equal((await msgOf(f.b.bob, d.id, v.id)).transcript.text, '第二次');
  });

  test('请求还没送出去就失败（连接被拒、DNS 失败）：隔 backoffMs[0]（默认 60 秒）自动再试 1 次，只 1 次；连上后被重置不再试', async () => {
    assert.deepEqual([STT_BACKOFF_MS, STT_MAX_RETRIES], [[60_000], 1]);
    const stt = await fakeStt(async (req, res) => ok(res, { text: '连上了' }));
    let mode = 'refused-once';
    let tries = 0;
    const refused = () => Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    const connect = (o) => {
      tries++;
      if (mode === 'refused-once' && tries === 1) return Promise.reject(refused());
      if (mode === 'refused') return Promise.reject(refused());
      if (mode === 'reset') return Promise.reject(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      return stt.opts.connect(o);
    };
    let dnsFail = false;
    const resolve = async (h) => { if (dnsFail) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' }); return stt.opts.resolve(h); };
    f = await family({ chat: sttCfg(), chatOpts: { sttOpts: { ...stt.opts, connect, resolve, backoffMs: [30] } } });
    const d = await dm(f.b.alice, f.users.bob.id);
    // 第一次连接被拒 → 30ms 后再试 → 成功
    const v1 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal((await msgOf(f.b.bob, d.id, v1.id)).transcript.text, '连上了');
    assert.deepEqual([tries, stt.requests.length], [2, 1]);
    // 一直被拒：共 2 次连接后 failed（stt_network）
    mode = 'refused'; tries = 0;
    const v2 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal(tries, 2);
    assert.equal((await msgOf(f.b.bob, d.id, v2.id)).transcript.reason, 'stt_network');
    // DNS 失败同样再试 1 次
    mode = 'ok'; tries = 0; dnsFail = true;
    const v3 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal(f.nweb.db.prepare('SELECT stt_attempts AS n FROM nweb_chat_msg WHERE uid = ?').get(v3.id).n, 2);
    assert.equal((await msgOf(f.b.bob, d.id, v3.id)).transcript.state, 'failed');
    dnsFail = false;
    // 连上后被重置（对面可能已经在处理）：不再试
    mode = 'reset'; tries = 0;
    const v4 = (await sendVoice(f.b.alice, d.id)).body.message;
    await idle();
    assert.equal(tries, 1);
    assert.deepEqual((await msgOf(f.b.bob, d.id, v4.id)).transcript.state, 'failed');
  });

  test('超时只算单次请求本身：长语音在转时排在后面的短语音不会因为排队被判超时（并发仍为 1）', async () => {
    // 超时 1000ms；第一条（长）要 700ms，第二条（短）要 500ms。若排队时间也算，第二条在 ~1200ms 才完成 → 会超时。
    const stt = await fakeStt(async (req, res, parts) => {
      const long = parts.file.value.length > 5000;
      await sleep(long ? 700 : 500);
      ok(res, { text: long ? '长的' : '短的' });
    });
    f = await family({ chat: sttCfg({ timeoutMs: 1000 }), chatOpts: { sttOpts: { ...stt.opts, backoffMs: [60_000] } } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const t0 = Date.now();
    const a = (await sendVoice(f.b.alice, d.id, { bytes: WEBM(8000), durationMs: 2000 })).body.message;
    const b = (await sendVoice(f.b.alice, d.id, { bytes: WEBM(1000), durationMs: 2000 })).body.message;
    await until(async () => (await msgOf(f.b.bob, d.id, b.id)).transcript.state === 'done', { timeout: 5000 });
    assert.ok(Date.now() - t0 >= 1100, '第二条确实在队列里等过第一条');
    assert.equal((await msgOf(f.b.bob, d.id, a.id)).transcript.text, '长的');
    assert.equal((await msgOf(f.b.bob, d.id, b.id)).transcript.text, '短的');
    assert.equal(stt.requests.length, 2);
    assert.equal(stt.stats.maxInflight, 1);
    assert.ok(!f.nweb.logs.some((l) => l.includes('"reason":"stt_timeout"')));
    await idle();
  });

  test('超过 NWEB_STT_MAX_SECONDS 的不自动转（skipped / too_long），手动可以转；撤回了的不再转', async () => {
    let gate = null;
    const stt = await fakeStt(async (req, res) => { if (gate) await gate; ok(res, { text: '长语音' }); });
    f = await family({ chat: sttCfg({ maxSeconds: 30 }), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const long = (await sendVoice(f.b.alice, d.id, { bytes: WEBM(10_000), durationMs: 45_000 })).body.message;
    assert.deepEqual(long.transcript, { state: 'skipped', text: null, lang: null, reason: 'too_long' });
    await idle();
    assert.equal(stt.requests.length, 0);
    assert.equal((await f.b.bob.req('POST', `/api/chat/messages/${long.id}/transcribe`)).status, 202);
    await idle();
    assert.equal((await msgOf(f.b.bob, d.id, long.id)).transcript.text, '长语音');
    // 撤回：排在一条慢的后面，撤回后不再请求
    let release;
    gate = new Promise((r) => { release = r; });
    await sendVoice(f.b.alice, d.id);
    const v = (await sendVoice(f.b.alice, d.id)).body.message;
    assert.equal((await f.b.alice.req('DELETE', `/api/chat/conversations/${d.id}/messages/${v.id}?for=all`)).status, 200);
    release();
    await idle();
    assert.equal(stt.requests.length, 2);
    assert.equal((await msgOf(f.b.bob, d.id, v.id)).transcript, null);
  });

  test('进程重启：pending 的重新入队续跑（中途那一次不算数）', async () => {
    let mode = 'hang';
    const stt = await fakeStt(async (req, res) => { if (mode === 'hang') { await sleep(1500); res.writeHead(503); res.end(); return; } ok(res, { text: '重启后转好了' }); });
    f = await family({ chat: sttCfg(), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const v = (await sendVoice(f.b.alice, d.id)).body.message;
    await until(() => stt.requests.length === 1);
    // 模拟进程退出：旧实例的队列停掉（在途的那次结果作废），再在同一个库上组装一个新实例
    const oldApp = f.nweb.app;
    oldApp.chat.transcriber.stop();
    oldApp.hub.stop();
    mode = 'ok';
    f.nweb.reopen();
    await until(async () => (await msgOf(f.b.bob, d.id, v.id))?.transcript?.state === 'done', { timeout: 3000 });
    assert.equal((await msgOf(f.b.bob, d.id, v.id)).transcript.text, '重启后转好了');
    await sleep(1600); // 旧实例在途的请求结束后也不会改状态
    assert.equal((await msgOf(f.b.bob, d.id, v.id)).transcript.state, 'done');
  });

  test('关闭时一切照旧：transcript 为 null、不能转、/api/config transcription=false、手动转 503、没有任何出站请求', async () => {
    const connect = () => { throw new Error('关闭时不应出站'); };
    f = await family({ chatOpts: { sttOpts: { connect, resolve: connect } } });
    assert.equal((await browser(f.nweb).req('GET', '/api/config')).body.chat.transcription, false);
    const d = await dm(f.b.alice, f.users.bob.id);
    const v = (await sendVoice(f.b.alice, d.id)).body.message;
    assert.equal(v.transcript, null);
    assert.ok(!('transcript' in v.voice));
    assert.equal(v.can.transcribe, false);
    const r = await f.b.bob.req('POST', `/api/chat/messages/${v.id}/transcribe`);
    assert.deepEqual([r.status, r.body.error.code], [503, 'stt_unavailable']);
    assert.equal(f.nweb.db.prepare('SELECT stt_state AS s FROM nweb_chat_msg WHERE uid = ?').get(v.id).s, 'none');
    await idle();
  });

  test('越权：不在会话里的人（含管理员）手动转 404；不是语音 400；限速 429', async () => {
    const stt = await fakeStt(async (req, res) => ok(res, { text: 'x' }));
    f = await family({ chat: sttCfg({ maxSeconds: 1 }), chatOpts: { sttOpts: stt.opts } });
    const d = await dm(f.b.alice, f.users.bob.id);
    const v = (await sendVoice(f.b.alice, d.id)).body.message; // 2 秒 > 1 秒：skipped
    for (const b of [f.b.carol, f.b.boss]) {
      const r = await b.req('POST', `/api/chat/messages/${v.id}/transcribe`);
      assert.deepEqual([r.status, r.body.error.code], [404, 'not_found']);
    }
    assert.equal((await f.b.carol.req('POST', '/api/chat/messages/nope/transcribe')).status, 404);
    assert.equal((await browser(f.nweb).req('POST', `/api/chat/messages/${v.id}/transcribe`)).status, 401);
    assert.equal(f.nweb.db.prepare('SELECT stt_state AS s FROM nweb_chat_msg WHERE uid = ?').get(v.id).s, 'skipped');
    const t = (await f.b.alice.req('POST', `/api/chat/conversations/${d.id}/messages`, { json: { clientId: clientId(), kind: 'text', text: 'hi' } })).body.message;
    assert.equal((await f.b.bob.req('POST', `/api/chat/messages/${t.id}/transcribe`)).body.error.code, 'not_voice');
    // 限速：每人每分钟 10 次
    const ids = [v.id];
    for (let i = 0; i < 10; i++) ids.push((await sendVoice(f.b.alice, d.id)).body.message.id);
    const codes = [];
    for (const id of ids) codes.push((await f.b.bob.req('POST', `/api/chat/messages/${id}/transcribe`)).status);
    assert.deepEqual(codes, [...Array(10).fill(202), 429]);
    await idle();
  });
});

describe('Agent 通道', () => {
  const agentReq = (method, path, { json, form } = {}) => browser(f.nweb, { headers: { authorization: `Bearer ${AGENT_TOKEN}` } }).req(method, `/api/agent${path}`, { json, form });

  test('入站语音的 message 更新带 transcript（pending，不等待）；转写完成后另发 message_transcribed（带文字）；bot 自带文字的语音直接 done、不调服务', async () => {
    const stt = await fakeStt(async (req, res) => ok(res, { text: '明天几点出发', language: 'zh' }));
    f = await family({ chat: sttCfg({}, { assistant: { bridge: 'channel', agent: 'sora' }, agentTokens: [AGENT_TOKEN] }), chatOpts: { sttOpts: stt.opts } });
    const conv = (await f.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
    const v = (await sendVoice(f.b.alice, conv.id)).body.message;
    await idle();
    const ups = (await agentReq('GET', '/updates?timeout=0&after=0')).body.updates;
    const msg = ups.find((u) => u.type === 'message' && u.message.id === v.id);
    assert.deepEqual(msg.message.transcript, { state: 'pending', text: null, lang: null, reason: null });
    assert.equal(msg.message.text, null);
    const tr = ups.find((u) => u.type === 'message_transcribed');
    assert.ok(tr, JSON.stringify(ups.map((u) => u.type)));
    assert.equal(tr.message.id, v.id);
    assert.equal(tr.message.text, '明天几点出发');
    assert.deepEqual(tr.message.transcript, { state: 'done', text: '明天几点出发', lang: 'zh', reason: null });
    assert.equal(tr.from.id, f.users.alice.id);
    // bot 发的语音带 transcript：done，不调转写服务
    const form = new FormData();
    form.set('conversationId', conv.id);
    form.set('kind', 'voice');
    form.set('file', new File([silentWav(600).bytes], 'r.wav', { type: 'audio/wav' }));
    const up = await agentReq('POST', '/files', { form });
    const bm = await agentReq('POST', '/messages', { json: { conversationId: conv.id, type: 'voice', fileId: up.body.file.id, transcript: '八点出发', clientId: clientId() } });
    assert.equal(bm.status, 201);
    await idle();
    assert.equal(stt.requests.length, 1);
    const mine = await msgOf(f.b.alice, conv.id, bm.body.message.id);
    assert.deepEqual(mine.transcript, { state: 'done', text: '八点出发', lang: null, reason: null });
  });
});

describe('配置与迁移', () => {
  test('NWEB_STT_*：不写 = 关；地址 + 令牌 = 开；默认值（超时 900 秒）；回环 / localhost / 元数据 / 查询串 / 缺令牌 / 坏值拒绝，报错不带值', () => {
    const tokenEnv = { NWEB_STT_TOKEN: STT_TOKEN };
    assert.equal(parseChatConfig({}).stt.bridge, 'off');
    const c = parseChatConfig({ NWEB_STT_URL: 'http://192.168.1.20:8000/v1/', ...tokenEnv }).stt;
    assert.deepEqual(c, { bridge: 'http', url: 'http://192.168.1.20:8000/v1', token: STT_TOKEN, model: 'whisper-1', timeoutMs: 900_000, maxSeconds: 300 });
    assert.equal(parseChatConfig({ NWEB_STT_URL: 'http://mac:8000/v1', ...tokenEnv, NWEB_STT_MODEL: 'large-v3', NWEB_STT_TIMEOUT_MS: '5000', NWEB_STT_MAX_SECONDS: '60' }).stt.maxSeconds, 60);
    assert.equal(parseChatConfig({ NWEB_STT_URL: 'http://mac:8000/v1', ...tokenEnv, NWEB_STT_TIMEOUT_MS: '1800000' }).stt.timeoutMs, 1_800_000);
    assert.ok(!CHAT_ENV_KEYS.includes('NWEB_STT_BRIDGE')); // 0.6.3 删掉的旧写法
    for (const k of ['NWEB_STT_URL', 'NWEB_STT_TOKEN', 'NWEB_STT_MODEL', 'NWEB_STT_TIMEOUT_MS', 'NWEB_STT_MAX_SECONDS']) assert.ok(CHAT_ENV_KEYS.includes(k), k);
    for (const env of [
      { NWEB_STT_URL: 'http://mac:8000/v1' },
      { NWEB_STT_URL: 'http://mac:8000/v1', NWEB_STT_TOKEN: 'short' },
      { NWEB_STT_URL: 'http://127.0.0.1:8000/v1', ...tokenEnv },
      { NWEB_STT_URL: 'http://localhost:8000/v1', ...tokenEnv },
      { NWEB_STT_URL: 'http://169.254.169.254/v1', ...tokenEnv },
      { NWEB_STT_URL: 'http://[::1]:8000/v1', ...tokenEnv },
      { NWEB_STT_URL: 'http://mac:8000/v1?key=1', ...tokenEnv },
      { NWEB_STT_URL: `http://user:${STT_TOKEN}@mac/v1`, ...tokenEnv },
      { NWEB_STT_URL: 'ftp://mac/v1', ...tokenEnv },
      { NWEB_STT_URL: 'http://mac:8000/v1', ...tokenEnv, NWEB_STT_TIMEOUT_MS: '10' },
      { NWEB_STT_URL: 'http://mac:8000/v1', ...tokenEnv, NWEB_STT_MAX_SECONDS: '301' },
      { NWEB_STT_URL: 'http://mac:8000/v1', ...tokenEnv, NWEB_STT_MODEL: 'a b' },
      { NWEB_STT_URL: 'http://mac:8000/v1', ...tokenEnv, NWEB_STT_TIMEOUT_MS: '1800001' },
    ]) {
      assert.throws(() => parseChatConfig(env), (err) => err instanceof ConfigError && !err.message.includes(STT_TOKEN), JSON.stringify(env));
    }
  });

  test('迁移 v44：已有语音按有没有转写记 done / none，非语音为 NULL；只加列', () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version <= 43));
      t.db.exec(`INSERT INTO nweb_chat_conv (uid, type, last_seq, created_ms, updated_ms) VALUES ('c1', 'group', 3, 1, 1);
        INSERT INTO nweb_chat_msg (uid, conv_id, seq, sender_type, kind, transcript, voice_ms, created_ms) VALUES ('m1', 1, 1, 'user', 'voice', '旧转写', 1000, 5);
        INSERT INTO nweb_chat_msg (uid, conv_id, seq, sender_type, kind, voice_ms, created_ms) VALUES ('m2', 1, 2, 'user', 'voice', 1000, 6);
        INSERT INTO nweb_chat_msg (uid, conv_id, seq, sender_type, kind, body, created_ms) VALUES ('m3', 1, 3, 'user', 'text', 'hi', 7);`);
      assert.equal(migrate(t.db, MIGRATIONS.filter((m) => m.version <= 44)), 44);
      const rows = t.db.prepare('SELECT uid, stt_state, stt_ms, stt_attempts, transcript FROM nweb_chat_msg ORDER BY id').all().map((r) => ({ ...r }));
      assert.deepEqual(rows, [
        { uid: 'm1', stt_state: 'done', stt_ms: 5, stt_attempts: 0, transcript: '旧转写' },
        { uid: 'm2', stt_state: 'none', stt_ms: 6, stt_attempts: 0, transcript: null },
        { uid: 'm3', stt_state: null, stt_ms: null, stt_attempts: 0, transcript: null },
      ]);
    } finally {
      t.cleanup();
    }
  });
});
