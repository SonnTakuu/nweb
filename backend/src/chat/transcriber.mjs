// 语音转文字的进程内队列（0.6.2，05-聊天.md §23）。
//
// - 并发 1：对面是一台机器上的大模型（Mac 上的 Whisper large-v3），同一时间只发一个请求。
// - 状态落库（nweb_chat_msg.stt_*，SQL 在 store/chat.mjs）：入库时就是 pending；这里只负责「什么时候去转」。
//   进程重启后 resume() 把 pending 的按 stt_next_ms 重新排上（中途退出的那一条也还是 pending，会重转一次）。
// - 失败（0.6.3 起不自动重发同一段音频）：每条语音自动只请求 1 次；超时、5xx、429、读到一半断开、401/403、响应不对……一律直接 failed
//   （带原因代码），只能由成员手动「重试」（POST /api/chat/messages/:id/transcribe，限速）。
//   唯一例外：请求确定还没送到对面（DNS 失败、连接被拒 / 不可达：SttError.retryable）时，隔 backoffMs[0]（60 秒）自动再试 1 次（maxRetries = 1）。
//   进程重启后 resume() 把 pending 的重新入队——那是没处理完，不算重发。
// - 先进先出；到了重试时间的条目排到队尾。
// - 日志：一次请求一行 {event:'chat_stt', messageId, attempt, ok, status, ms, reason?}——**不记转写文字、语言以外的内容、令牌、地址**。
//
// 依赖：cs（chat store）、stt（桥：transcribe({bytes, mime}) → {text, lang?}）、readVoice(row) → {bytes, mime} | null、
//       onResult(row)（状态变了：service 据此发 SSE message.update、给适配器发 message_transcribed）。

import { SttError, STT_MAX_TEXT_CHARS } from './bridges.mjs';

export const STT_BACKOFF_MS = Object.freeze([60_000]);
export const STT_MAX_RETRIES = 1;

// 去掉控制字符（保留换行和制表），首尾空白，限长。空的（听不清）= ''。
export function cleanTranscript(text) {
  const s = String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').replace(/\r\n?/g, '\n').trim();
  const a = [...s];
  return a.length > STT_MAX_TEXT_CHARS ? a.slice(0, STT_MAX_TEXT_CHARS).join('') : s;
}

export function createTranscriber({ cs, stt, readVoice, onResult = () => {}, now = Date.now, log = () => {}, backoffMs = STT_BACKOFF_MS, maxRetries = STT_MAX_RETRIES }) {
  const queue = []; // 消息 id（先进先出）
  const queued = new Set();
  const timers = new Map(); // 消息 id → 重试定时器
  let running = null; // 正在转的消息 id
  let stopped = false;
  let idleWaiters = [];
  const logLine = (extra) => log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'chat_stt', ...extra }));

  const isIdle = () => running === null && queue.length === 0 && timers.size === 0;
  function settleIdle() {
    if (!isIdle()) return;
    const w = idleWaiters;
    idleWaiters = [];
    for (const r of w) r();
  }

  function enqueue(msgId, atMs = null) {
    if (stopped || !stt?.available) return;
    if (queued.has(msgId) || timers.has(msgId) || running === msgId) return;
    const wait = atMs === null ? 0 : atMs - now();
    if (wait > 0) {
      const t = setTimeout(() => { timers.delete(msgId); enqueue(msgId); }, wait);
      t.unref?.();
      timers.set(msgId, t);
      return;
    }
    queue.push(msgId);
    queued.add(msgId);
    pump();
  }

  function pump() {
    if (stopped || running !== null) return;
    const id = queue.shift();
    if (id === undefined) { settleIdle(); return; }
    queued.delete(id);
    running = id;
    work(id).catch(() => null).then((retryAt) => {
      running = null;
      if (typeof retryAt === 'number' && !stopped) enqueue(id, retryAt); // 等着重试：定时器到点再排到队尾
      if (!stopped) setImmediate(pump);
      settleIdle();
    });
  }

  async function work(id) {
    const row = cs.getMsgById(id);
    if (!row || row.kind !== 'voice' || row.recalled_ms !== null || row.stt_state !== 'pending') return;
    const voice = readVoice(row);
    if (!voice) {
      const r = cs.sttGiveUp(id, 'failed', 'stt_file_missing');
      logLine({ messageId: row.uid, attempt: row.stt_attempts + 1, ok: false, status: null, ms: 0, reason: 'stt_file_missing' });
      if (r) onResult(r);
      return;
    }
    const attempt = row.stt_attempts + 1;
    const started = now();
    let res;
    try {
      res = await stt.transcribe({ bytes: voice.bytes, mime: voice.mime });
    } catch (err) {
      if (stopped) return; // 关闭中：不改状态，下次启动按 pending 续跑
      const code = err instanceof SttError ? err.code : 'stt_error';
      const retryable = err instanceof SttError ? err.retryable : false; // 不认识的错误：不确定对面有没有在处理，不自动重发
      const retriesUsed = attempt - 1;
      const retryAt = retryable && retriesUsed < maxRetries ? now() + (backoffMs[Math.min(retriesUsed, backoffMs.length - 1)] ?? 0) : null;
      logLine({ messageId: row.uid, attempt, ok: false, status: err?.status ?? null, ms: now() - started, reason: code, ...(retryAt !== null ? { retryInMs: retryAt - now() } : {}) });
      const r = cs.sttFailed(id, code, retryAt);
      if (r && retryAt !== null) return retryAt;
      if (r) onResult(r);
      return null;
    }
    if (stopped) return;
    const text = cleanTranscript(res?.text);
    const r = cs.sttDone(id, text, typeof res?.lang === 'string' ? res.lang : null);
    logLine({ messageId: row.uid, attempt, ok: true, status: res?.status ?? 200, ms: now() - started, empty: text === '' });
    if (r) onResult(r);
  }

  // 启动时：把库里 pending 的重新排上（到了时间的立即排，没到的定时）。
  function resume() {
    if (!stt?.available) return 0;
    const rows = cs.sttPending();
    for (const r of rows) enqueue(r.id, r.stt_next_ms);
    return rows.length;
  }

  function stop() {
    stopped = true;
    for (const t of timers.values()) clearTimeout(t);
    timers.clear();
    queue.length = 0;
    queued.clear();
    settleIdle();
  }

  // 单测用：等到队列空、没有在转的、没有等着重试的。
  const idle = () => (isIdle() ? Promise.resolve() : new Promise((r) => idleWaiters.push(r)));
  const stats = () => ({ queued: queue.length, running: running !== null, waiting: timers.size });

  return { enqueue, resume, stop, idle, stats };
}
