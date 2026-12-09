// 来源：NWEB main backend/src/chat/activity.mjs（T-070），搬入 digitaq-core 0.3.0；宿主的聊天服务 createActivity({db, hub, now, members}) 引用。
// 宿主要有表 ACTIVITY_TABLE_SQL（nweb_chat_activity，与 NWEB 同名同结构），放进自己的迁移（只建表）。
// 助手的「处理过程」（T-070，照 Digitaq Developer 的 PM 进度做）：助手回答一条消息时调了哪些工具，按步骤记下来给会话主人看。
// 适配器（Hermes 的 nweb 插件）每个工具开始 / 结束报一步；助手的回复到了就把这一轮标成 answered（前端收成一行）；
// 一轮结束却没回复 → failed（前端留一行灰字）。都不是聊天消息：不推送、不计未读，SSE 事件 assistant.activity 不可续传。
// 只存固定的类别（KINDS），不存工具名、参数、命令、输出：前端按看的人的语言显示一句人话。保留 14 天。

import { randomBytes } from 'node:crypto';
import { AppError } from '../errors.mjs';

const UID_ABC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
function newUid(len = 22) { let out = ''; while (out.length < len) for (const b of randomBytes(len * 2)) { if (b < 248 && out.length < len) out += UID_ABC[b % 62]; } return out; }

export const ACTIVITY_KINDS = Object.freeze(['photos', 'videos', 'web', 'read', 'write', 'create', 'look', 'voice', 'memory', 'schedule', 'message', 'code', 'work']);
const STEP_STATES = ['running', 'done', 'error'];
const KEEP_MS = 14 * 86400_000;
const IDLE_MS = 10 * 60_000;   // 正在跑的一轮这么久没有新步骤：下一步另起一轮
const MAX_STEPS = 200;
const bad = (msg) => new AppError(400, 'bad_request', msg);
const iso = (ms) => (ms == null ? null : new Date(ms).toISOString());

export function createActivity({ db, hub, now = Date.now, members }) {
  const current = (convId) => db.prepare(`SELECT * FROM nweb_chat_activity WHERE conv_id = ? AND state = 'running' ORDER BY id DESC LIMIT 1`).get(convId) ?? null;
  const view = (r, convUid) => ({ id: r.uid, conversationId: convUid, msgId: r.msg_uid, state: r.state, startedAt: iso(r.started_ms),
    updatedAt: iso(r.updated_ms), endedAt: iso(r.ended_ms), replyId: r.reply_uid, steps: JSON.parse(r.steps) });
  const publish = (conv, r) => hub.publish(members(conv.id), 'assistant.activity', { conversationId: conv.uid, run: view(r, conv.uid), now: iso(now()) }, { durable: false });
  const save = (r) => db.prepare('UPDATE nweb_chat_activity SET state = ?, updated_ms = ?, ended_ms = ?, reply_uid = ?, steps = ? WHERE id = ?')
    .run(r.state, r.updated_ms, r.ended_ms, r.reply_uid, r.steps, r.id);

  function start(conv) {
    const t = now();
    db.prepare('DELETE FROM nweb_chat_activity WHERE started_ms < ?').run(t - KEEP_MS);
    const ask = db.prepare(`SELECT uid FROM nweb_chat_msg WHERE conv_id = ? AND sender_type = 'user' ORDER BY seq DESC LIMIT 1`).get(conv.id);
    const uid = newUid();
    db.prepare(`INSERT INTO nweb_chat_activity (uid, conv_id, msg_uid, state, started_ms, updated_ms) VALUES (?, ?, ?, 'running', ?, ?)`).run(uid, conv.id, ask?.uid ?? null, t, t);
    return db.prepare('SELECT * FROM nweb_chat_activity WHERE uid = ?').get(uid);
  }

  // 适配器：{ step: { id, kind, state } } 报一步（同 id 再报 = 更新状态；done / error 不会退回 running），或 { end: 'completed' | 'failed' } 结束这一轮。
  function report(conv, body) {
    const keys = Object.keys(body).filter((k) => k !== 'conversationId');
    if (keys.length !== 1 || !['step', 'end'].includes(keys[0])) throw bad('请给 step 或 end');
    if (body.end !== undefined) {
      if (!['completed', 'failed'].includes(body.end)) throw bad('end 只能是 completed 或 failed');
      const r = current(conv.id);
      if (!r) return { run: null };
      r.state = body.end; r.updated_ms = now(); r.ended_ms = r.updated_ms;
      save(r); publish(conv, r);
      return { run: view(r, conv.uid) };
    }
    const s = body.step;
    if (!s || typeof s !== 'object' || Array.isArray(s) || Object.keys(s).some((k) => !['id', 'kind', 'state'].includes(k))) throw bad('step 只能有 id、kind、state');
    if (typeof s.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(s.id)) throw bad('step.id 不对');
    if (!ACTIVITY_KINDS.includes(s.kind)) throw bad('step.kind 不对');
    if (!STEP_STATES.includes(s.state)) throw bad('step.state 只能是 running、done 或 error');
    let r = current(conv.id);
    if (r && now() - r.updated_ms > IDLE_MS) { r.state = 'completed'; r.ended_ms = r.updated_ms; save(r); r = null; }
    r ??= start(conv);
    const steps = JSON.parse(r.steps);
    let st = steps.find((x) => x.id === s.id);
    if (!st) {
      if (steps.length >= MAX_STEPS) throw new AppError(409, 'too_many', '步骤太多了');
      st = { id: s.id, kind: s.kind, state: s.state, at: iso(now()) };
      steps.push(st);
    } else if (st.state === 'running') Object.assign(st, { kind: s.kind, state: s.state });
    r.steps = JSON.stringify(steps); r.updated_ms = now();
    save(r); publish(conv, r);
    return { run: view(r, conv.uid) };
  }

  // 助手的回复到了（agentSend 新建了一条消息）：这一轮收成一行。
  function answered(conv, msgUid) {
    const r = current(conv.id);
    if (!r) return;
    r.state = 'answered'; r.reply_uid = msgUid; r.updated_ms = now(); r.ended_ms = r.updated_ms;
    save(r); publish(conv, r);
  }

  // 会话主人看：最近 20 轮（时间正序）。
  function list(conv) {
    const rows = db.prepare('SELECT * FROM nweb_chat_activity WHERE conv_id = ? ORDER BY id DESC LIMIT 20').all(conv.id).reverse();
    return { runs: rows.map((r) => view(r, conv.uid)), serverTime: iso(now()) };
  }

  return { report, answered, list };
}

export const ACTIVITY_TABLE_SQL = Object.freeze([
  `CREATE TABLE IF NOT EXISTS nweb_chat_activity (
      id INTEGER PRIMARY KEY,
      uid TEXT NOT NULL UNIQUE,
      conv_id INTEGER NOT NULL,
      msg_uid TEXT,
      state TEXT NOT NULL,
      started_ms INTEGER NOT NULL,
      updated_ms INTEGER NOT NULL,
      ended_ms INTEGER,
      reply_uid TEXT,
      steps TEXT NOT NULL DEFAULT '[]'
    )`,
  'CREATE INDEX IF NOT EXISTS nweb_idx_chat_activity_conv ON nweb_chat_activity (conv_id, started_ms)',
]);
