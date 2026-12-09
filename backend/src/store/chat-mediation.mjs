// 中间人模式（T-372）的表（nweb_chat_mediation / nweb_chat_mediation_pref，迁移 v100；设计见聊天共用规格 §3）。
// 这一功能的 SQL 全在这个文件里（路由、src/chat/mediation.mjs 不写 SQL）。
// original 是 JSON 数组 [{c: clientId, t: text}]，只追加、永不覆盖；summary / draft 覆盖写。

import { writeTx } from '../db.mjs';
import { newUid } from './codec.mjs';

const ACTIVE_STATES = "('collecting','summarizing','confirming','asking','fallback')";

export function createMediationStore({ db, now = Date.now }) {
  const tx = (fn) => (db.isTransaction ? fn() : writeTx(db, fn));
  const COLS = 'm.id, m.uid, m.conv_id, m.sender_user, m.state, m.original, m.summary, m.draft, m.due_ms, m.created_ms, m.updated_ms, m.question, m.notes';

  const pref = (convId) => db.prepare('SELECT conv_id, enabled, pending_off, updated_ms FROM nweb_chat_mediation_pref WHERE conv_id = ?').get(convId) ?? null;

  // 写开关（upsert）。enabled：0/1；pendingOff：0 = 没有待关，非 0 = 请求关的那个 user id。
  function setPref(convId, { enabled = null, pendingOff = null }) {
    return tx(() => {
      const p = pref(convId);
      const t = now();
      const next = {
        enabled: enabled === null ? (p?.enabled ?? 0) : (enabled ? 1 : 0),
        pending_off: pendingOff === null ? (p?.pending_off ?? 0) : pendingOff,
      };
      if (p) db.prepare('UPDATE nweb_chat_mediation_pref SET enabled = ?, pending_off = ?, updated_ms = ? WHERE conv_id = ?')
        .run(next.enabled, next.pending_off, t, convId);
      else db.prepare('INSERT INTO nweb_chat_mediation_pref (conv_id, enabled, pending_off, updated_ms) VALUES (?, ?, ?, ?)')
        .run(convId, next.enabled, next.pending_off, t);
      return pref(convId);
    });
  }

  const byId = (id) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m WHERE m.id = ?`).get(id) ?? null;
  const byUid = (uid) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m WHERE m.uid = ?`).get(uid) ?? null;

  // 这个成员在这个会话里进行中的一批（collecting / summarizing / confirming / asking / fallback）。
  const active = (convId, senderUser) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m
      WHERE m.conv_id = ? AND m.sender_user = ? AND m.state IN ${ACTIVE_STATES}`).get(convId, senderUser) ?? null;

  // 建一批（state=collecting，original 是这一条）。
  function create(convId, senderUser, entry, dueMs) {
    return tx(() => {
      const t = now();
      db.prepare(`INSERT INTO nweb_chat_mediation (uid, conv_id, sender_user, state, original, due_ms, created_ms, updated_ms)
                  VALUES (?, ?, ?, 'collecting', ?, ?, ?, ?)`)
        .run(newUid(), convId, senderUser, JSON.stringify([entry]), dueMs, t, t);
      return byId(db.prepare('SELECT last_insert_rowid() AS id').get().id);
    });
  }

  // 追加一条（覆盖 due_ms），返回更新后的行；已经不在 collecting → 返回 null。
  function append(id, entry, dueMs) {
    return tx(() => {
      const row = byId(id);
      if (!row || row.state !== 'collecting') return null;
      const entries = JSON.parse(row.original);
      entries.push(entry);
      db.prepare('UPDATE nweb_chat_mediation SET original = ?, due_ms = ?, updated_ms = ? WHERE id = ?')
        .run(JSON.stringify(entries), dueMs, now(), id);
      return byId(id);
    });
  }

  // 改状态（可同时改 summary / draft / due_ms / question / notes（数组），用 hasOwn 区分「没给」和「给 null」）。返回更新后的行；行不在 → null。
  function setState(id, state, opts = {}) {
    return tx(() => {
      const row = byId(id);
      if (!row) return null;
      const next = {
        summary: Object.hasOwn(opts, 'summary') ? opts.summary : row.summary,
        draft: Object.hasOwn(opts, 'draft') ? opts.draft : row.draft,
        due_ms: Object.hasOwn(opts, 'dueMs') ? opts.dueMs : row.due_ms,
        question: Object.hasOwn(opts, 'question') ? opts.question : row.question,
        notes: Object.hasOwn(opts, 'notes') ? JSON.stringify(opts.notes) : row.notes,
      };
      db.prepare('UPDATE nweb_chat_mediation SET state = ?, summary = ?, draft = ?, due_ms = ?, question = ?, notes = ?, updated_ms = ? WHERE id = ?')
        .run(state, next.summary, next.draft, next.due_ms, next.question, next.notes, now(), id);
      return byId(id);
    });
  }

  // 到点要整理的（collecting 且 due_ms 已过）。
  const dueCollecting = (beforeMs, limit = 100) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m
      WHERE m.state = 'collecting' AND m.due_ms <= ? ORDER BY m.due_ms, m.id LIMIT ?`).all(beforeMs, limit);

  // 整理超时的（summarizing 且 due_ms 已过：桥没回 / 进程重启丢了等待）。
  const dueSummarizing = (beforeMs, limit = 100) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m
      WHERE m.state = 'summarizing' AND m.due_ms <= ? ORDER BY m.due_ms, m.id LIMIT ?`).all(beforeMs, limit);

  // 到点要照发原话的（fallback 且 due_ms 已过）。
  const dueFallback = (beforeMs, limit = 100) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m
      WHERE m.state = 'fallback' AND m.due_ms <= ? ORDER BY m.due_ms, m.id LIMIT ?`).all(beforeMs, limit);

  // 这个会话里（sender_user 之外）正在 confirming 的批（关开关前要等它们结束）。
  const confirmingForPeer = (convId, exceptUser) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m
      WHERE m.conv_id = ? AND m.sender_user != ? AND m.state = 'confirming'`).all(convId, exceptUser);

  // 这个会话里还在 confirming 的批（pending_off 到期判定用）。
  const confirmingForConv = (convId) => db.prepare(`SELECT ${COLS} FROM nweb_chat_mediation m
      WHERE m.conv_id = ? AND m.state = 'confirming'`).all(convId);

  return { pref, setPref, byId, byUid, active, create, append, setState, dueCollecting, dueFallback, dueSummarizing, confirmingForPeer, confirmingForConv };
}
