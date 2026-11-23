#!/usr/bin/env node
// Agent 通道的参考适配器（05-聊天.md §18）。纯 Node 22、无依赖。它既是协议的活文档，也是冒烟测试的一部分。
//
// 做的事：长轮询收更新 → 标已读 → 显示「正在输入 / 正在录音」→ 回话：
//   文字   先发「echo:」，1.1 秒后把同一条编辑成完整的「echo: <原文>」（演示流式逐步更新；编辑每条每秒最多 1 次）
//   图片   下载附件，读出宽高，回「image <宽>×<高>, <字节> bytes」
//   语音   下载附件，回一段语音（内置的静音 WAV）+ 转写「echo: voice <秒>s」
//   文件   回「file <名字>, <字节> bytes」
//   通知会话里转过来的回复：回话里带上卡片标题
// 用法：
//   NWEB_URL=http://127.0.0.1:18080 NWEB_AGENT_TOKEN=… node scripts/agent-echo-client.mjs [--exit-after N] [--idle-exit 秒] [--timeout 秒]
// 日志：每处理一条更新打印一行（类型、update_id、会话 id），不打印消息内容和令牌。
// 0.5.0：用 `after`（只取不确认）+ `POST /updates/ack {ids}` 显式确认处理完的那几条（处理失败的那条不确认、会在下次启动时重发）；
//        回语音时不给 durationSec（服务端从 WAV 头解析时长）。

const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : def; };
const BASE = (process.env.NWEB_URL || opt('base', 'http://127.0.0.1:18080')).replace(/\/+$/, '');
const TOKEN = process.env.NWEB_AGENT_TOKEN;
const EXIT_AFTER = Number(opt('exit-after', '0'));
const IDLE_EXIT = Number(opt('idle-exit', '0'));
const POLL_TIMEOUT = Number(opt('timeout', '25'));
if (!TOKEN) { console.error('请设置 NWEB_AGENT_TOKEN'); process.exit(2); }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...x) => console.log(`[agent-echo] ${x.join(' ')}`);

class ApiError extends Error {
  constructor(status, code) { super(`${status} ${code}`); this.status = status; this.code = code; }
}

async function api(method, path, { json, form, raw = false } = {}) {
  const headers = { authorization: `Bearer ${TOKEN}` };
  let body;
  if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
  if (form) body = form;
  const res = await fetch(`${BASE}/api/agent${path}`, { method, headers, body });
  if (raw && res.ok) return Buffer.from(await res.arrayBuffer());
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, data?.error?.code ?? 'http_error');
  return data;
}

// 幂等键：同一条更新的回复用同一个 clientId（重启后重处理也不会重复发）。
const cid = (u, n) => `echo-${u.update_id}-${n}`;

function imageSize(b) {
  if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
  if (b[0] === 0xff && b[1] === 0xd8) {
    let o = 2;
    while (o + 9 < b.length) {
      if (b[o] !== 0xff) { o++; continue; }
      const m = b[o + 1];
      if (m >= 0xc0 && m <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(m)) return [b.readUInt16BE(o + 7), b.readUInt16BE(o + 5)];
      o += 2 + b.readUInt16BE(o + 2);
    }
  }
  return [null, null];
}

function silentWav(ms) {
  const n = Math.round(16 * ms);
  const b = Buffer.alloc(44 + n, 0x80);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  return b;
}

async function sendText(u, text, n = 0) {
  return api('POST', '/messages', { json: { conversationId: u.conversation.id, type: 'text', text, replyToMessageId: u.message.id, clientId: cid(u, n) } });
}

// 确定性示例，不调用模型或外部服务；自动设置与显式请求共用同一接口。
async function setConversationMeta(u, explicit = false) {
  const title = { en: 'Echo session', zh: '回声会话', ja: 'エコーの会話' }[u.from?.lang] ?? 'Echo session';
  const fields = explicit ? u.fields : ['title', 'icon'];
  const json = {
    ...(fields.includes('title') ? { title } : {}),
    ...(fields.includes('icon') ? { icon: { name: 'calendar', color: 'blue' } } : {}),
    ...(explicit ? { requestId: u.requestId } : {}),
  };
  try { await api('PATCH', `/conversations/${u.conversation.id}`, { json }); }
  catch (err) {
    // 至少一次可能再投递已经完成/超时的请求；作废请求不再写、不再重试。
    if (!(explicit && err instanceof ApiError && err.status === 404 && err.code === 'unknown_request')) throw err;
  }
}

async function handleMessage(u) {
  const conv = u.conversation.id;
  const m = u.message;
  await api('POST', '/read', { json: { conversationId: conv, seq: m.seq } });
  const re = u.context?.card ? ` (re: ${u.context.card.title})` : '';
  if (m.type === 'text') {
    await api('POST', '/typing', { json: { conversationId: conv, state: 'typing' } });
    const first = await sendText(u, 'echo:');
    await sleep(1100); // 流式编辑：同一条每秒最多 1 次
    await api('PATCH', `/messages/${first.message.id}`, { json: { text: `echo: ${m.text}${re}` } });
  } else if (m.type === 'image') {
    const bytes = await api('GET', `/files/${m.attachment.id}`, { raw: true });
    const [w, h] = imageSize(bytes);
    await sendText(u, `image ${w}×${h}, ${bytes.length} bytes${re}`);
  } else if (m.type === 'voice') {
    await api('POST', '/typing', { json: { conversationId: conv, state: 'recording' } });
    const bytes = await api('GET', `/files/${m.attachment.id}`, { raw: true });
    const form = new FormData();
    form.set('conversationId', conv);
    form.set('kind', 'voice');
    form.set('file', new File([silentWav(600)], 'reply.wav', { type: 'audio/wav' }));
    const up = await api('POST', '/files', { form });
    await api('POST', '/messages', {
      // 不给 durationSec：服务端从文件头解析（WAV / MP3 / Ogg / MP4 / WebM，0.5.0）；解析不了时才会 400 bad_voice_duration
      json: { conversationId: conv, type: 'voice', fileId: up.file.id, waveform: [8, 16, 8], transcript: `echo: voice ${m.attachment.durationSec ?? '?'}s (${bytes.length} bytes)${re}`, replyToMessageId: m.id, clientId: cid(u, 0) },
    });
  } else {
    await sendText(u, `file ${m.attachment?.name}, ${m.attachment?.size} bytes${re}`);
  }
  await api('POST', '/typing', { json: { conversationId: conv, state: 'idle' } });
  if (u.conversation.kind === 'assistant') await setConversationMeta(u);
}

async function main() {
  const me = await api('GET', '/me');
  say(`已连接 bot=${me.bot.id} 协议=${me.protocol} 待取 ${me.pendingUpdates} 条`);
  let after = null; // 已经拿到过的最大 update_id（只用来往后取，不代表确认）
  let handled = 0;
  let backoff = 1000;
  let idleSince = Date.now();
  for (;;) {
    let res;
    try {
      res = await api('GET', `/updates?timeout=${POLL_TIMEOUT}${after !== null ? `&after=${after}` : ''}`);
      backoff = 1000;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) { console.error('令牌不对，退出'); process.exit(1); }
      say(`取更新失败（${err.message}），${backoff / 1000} 秒后重试`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 30_000); // 退避：1、2、4 … 30 秒
      continue;
    }
    if (res.closed === 'superseded') {
      const by = res.supersededBy;
      say(`被新的连接顶替（${by?.sameToken ? '同一个令牌，多半是自己重连或两个实例用了同一份配置' : '另一个令牌'}，来源 ${by?.addrPrefix ?? '?'}），退出`);
      return;
    }
    const done = [];
    for (const u of res.updates) {
      try {
        if (u.type === 'message') await handleMessage(u);
        else if (u.type === 'conversation_meta_request') await setConversationMeta(u, true);
        say(`处理 ${u.type} #${u.update_id} 会话 ${u.conversation?.id ?? '-'}`);
        done.push(u.update_id);
      } catch (err) {
        // 至少一次：不确认这条，它留在队列里，下次（不带 after）启动时会重发；clientId 幂等，重处理不会重复发。
        say(`处理 #${u.update_id} 失败：${err.message}（不确认，稍后重发）`);
      }
      after = u.update_id;
      if (u.type === 'message') handled++;
    }
    if (done.length) await api('POST', '/updates/ack', { json: { ids: done } }); // 显式确认处理完的
    if (res.updates.length) idleSince = Date.now();
    if (EXIT_AFTER && handled >= EXIT_AFTER) {
      say(`处理了 ${handled} 条消息，退出`);
      return;
    }
    if (IDLE_EXIT && Date.now() - idleSince > IDLE_EXIT * 1000) { say('空闲退出'); return; }
  }
}

main().catch((err) => { console.error(`[agent-echo] 出错：${err.message}`); process.exit(1); });
