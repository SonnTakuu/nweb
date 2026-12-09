// 中间人模式（T-372，聊天共用规格 §3 的会话级开关简化版）。业务规则全在这里；SQL 在 store/chat-mediation.mjs。
//
// 状态流转（每批，按「发送者」分）：
//   collecting --(静默满 collectMs，sweep 触发)--> summarizing --(Sora 回整理稿)--> confirming --(发送者 confirm)--> sent
//   confirming --(发送者 revise「哪里不对」)--> summarizing（带上一稿和他的话重新整理）
//   summarizing --(Sora 回问题)--> asking --(发送者 answer)--> summarizing（带他的回答重新整理）
//   summarizing --(整理失败)--> fallback --(fallbackMs 后，sweep 触发)--> 照发原话、sent
//   collecting / confirming / asking --(发送者 cancel)--> cancelled
//   关开关（对方没有 confirming 的批）：立即关；自己这一批照发原话（sent）。
//   关开关（对方有 confirming 的批）：记 pending_off，等它 sent/cancelled 后再关。
// 急事：不进批（service 里直接投递）；空批不总结。
//
// 依赖（summarize：async (conv, senderUserId, texts, mediationUid, { previous, notes }) → { text } | { pending: true }，抛错 = 失败）：cs（聊天 store）、ms（本功能的 store）、hub、store（users）、access、resolveUid、deliver（service 的投递，带 opts.pushSenderId）、
// systemMessage（service 的系统消息）、activeMemberIds、summarize（调 Sora：async (conv, senderUserId, texts) → { text }，抛错 = 失败）、now、log。

import { AppError } from '../errors.mjs';

export const MEDIATION_COLLECT_MS = 120_000; // 静默满 2 分钟
export const MEDIATION_FALLBACK_MS = 60_000; // 整理失败后 60 秒照发原话
export const MEDIATION_SUMMARIZE_TIMEOUT_MS = 60_000; // 整理超过这么久没回 = 失败，进兜底
export const MEDIATION_SWEEP_MS = 15_000; // 进程内扫描间隔

const bad = (code, message) => new AppError(400, code, message);
const notFound = () => new AppError(404, 'not_found', '没有这一批，或者它不归你');
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(Number(ms)).toISOString());
const clip = (s, n) => (typeof s === 'string' && s.length > n ? s.slice(0, n) : s);

export function createMediation({
  cs, ms, hub, store, access, resolveUid, deliver, systemMessage, activeMemberIds, summarize,
  now = Date.now, log = () => {}, sweepMs = MEDIATION_SWEEP_MS, collectMs = MEDIATION_COLLECT_MS, fallbackMs = MEDIATION_FALLBACK_MS, summarizeTimeoutMs = MEDIATION_SUMMARIZE_TIMEOUT_MS, maxChars = 4000,
}) {
  const logLine = (event, extra = {}) => log(JSON.stringify({ time: new Date(now()).toISOString(), event, ...extra }));

  const enabled = (convId) => (ms.pref(convId)?.enabled ?? 0) === 1;
  const textsOf = (row) => JSON.parse(row.original).map((e) => e.t);

  function view(row) {
    if (!row) return null;
    return {
      id: row.uid, state: row.state, original: textsOf(row), summary: row.summary, draft: row.draft, dueAt: iso(row.due_ms),
      question: row.question, notes: JSON.parse(row.notes),
    };
  }

  // 只发给发送者本人（对方看不到 pending 批的内容，只看整理后的转达消息）。
  function publishToSender(row) {
    const conv = cs.getConvById(row.conv_id);
    if (conv) hub.publish([row.sender_user], 'mediation.update', { conversationId: conv.uid, mediation: view(row) });
  }

  // 把一批原话照发（sender_type=user，sender_id=发送者本人，meta 标 fallback=true）。用于整理失败兜底和关开关时的清批。
  function sendOriginal(conv, row) {
    const texts = textsOf(row);
    const senderName = store.users.getById(row.sender_user)?.displayName ?? null;
    deliver(conv, {
      senderType: 'user', senderId: row.sender_user, kind: 'text', body: texts.join('\n'),
      meta: JSON.stringify({ mediation: { senderUserId: row.sender_user, senderName, original: texts, fallback: true } }),
    });
    const done = ms.setState(row.id, 'sent');
    publishToSender(done);
    return done;
  }

  // pending_off 到点：没有还在 confirming 的批了 → 真正关掉。
  function maybeApplyPendingOff(convId) {
    const p = ms.pref(convId);
    if (!p || !p.pending_off) return;
    if (ms.confirmingForConv(convId).length > 0) return;
    const actorId = p.pending_off;
    ms.setPref(convId, { enabled: false, pendingOff: 0 });
    const conv = cs.getConvById(convId);
    if (conv) systemMessage(conv, 'mediation_off', { actorId });
  }

  // 整理失败（桥出错 / 超时没回）：进兜底，60 秒后照发原话。
  function toFallback(row, reason) {
    const conv = cs.getConvById(row.conv_id);
    logLine('chat_mediation_summarize_failed', { mediationId: row.uid, conversationId: conv?.uid ?? null, error: reason });
    publishToSender(ms.setState(row.id, 'fallback', { dueMs: now() + fallbackMs }));
  }

  // Sora 回了整理稿（桥直接返回，或 agent 通道经 POST /api/chat/mediation/:id/summary 送回）。只认还在 summarizing 的批。
  function submitSummary(uid, text, count = null) {
    const row = ms.byUid(uid);
    if (!row || row.state !== 'summarizing') throw notFound();
    if (count !== null && count !== textsOf(row).length) throw new AppError(409, 'stale_summary', '这批话已经变了，这份整理稿过期了');
    const t = clip(String(text ?? '').trim(), maxChars);
    if (!t) throw bad('empty_summary', '整理稿是空的');
    publishToSender(ms.setState(row.id, 'confirming', { summary: t, dueMs: null }));
    return { ok: true };
  }

  // Sora 没弄明白，回了一个问题：批进 asking，只推给发送者本人。同样只认还在 summarizing 的批、count 要对得上。
  function submitQuestion(uid, question, count = null) {
    const row = ms.byUid(uid);
    if (!row || row.state !== 'summarizing') throw notFound();
    if (count !== null && count !== textsOf(row).length) throw new AppError(409, 'stale_summary', '这批话已经变了，这份整理稿过期了');
    const q = clip(String(question ?? '').trim(), maxChars);
    if (!q) throw bad('empty_question', '问题是空的');
    publishToSender(ms.setState(row.id, 'asking', { question: q, dueMs: null }));
    return { ok: true };
  }

  // 开始整理（state 先置 summarizing 并定超时点，另一个 sweep 就不会再捡起它；结果回来时若状态已被新消息重置就丢弃）。
  function startSummarize(row, extra = {}) {
    const cur0 = ms.setState(row.id, 'summarizing', { dueMs: now() + summarizeTimeoutMs, ...(extra.state ?? {}) });
    const count = textsOf(row).length;
    const conv = cs.getConvById(row.conv_id);
    publishToSender(cur0);
    summarize(conv, row.sender_user, textsOf(row), row.uid, { previous: extra.previous ?? null, notes: JSON.parse(cur0.notes) })
      .then((r) => {
        if (r?.pending) return; // agent 通道：等 submitSummary，或超时进兜底
        const cur = ms.byId(row.id);
        if (!cur || cur.state !== 'summarizing') return;
        submitSummary(row.uid, r?.text, count);
      })
      .catch((err) => {
        const cur = ms.byId(row.id);
        if (!cur || cur.state !== 'summarizing') return;
        toFallback(cur, err?.code ?? err?.message ?? 'summarize_error');
      });
  }

  // 进程内扫描：collecting 到点 → 整理（或开关已关 → 照发原话）；fallback 到点 → 照发原话。
  function sweep() {
    let n = 0;
    for (const row of ms.dueCollecting(now())) {
      if (textsOf(row).length === 0) { ms.setState(row.id, 'cancelled'); n++; continue; } // 空批不总结
      if (!enabled(row.conv_id)) { sendOriginal(cs.getConvById(row.conv_id), row); n++; continue; } // 开关已关 → 照发原话
      startSummarize(row);
      n++;
    }
    for (const row of ms.dueFallback(now())) { sendOriginal(cs.getConvById(row.conv_id), row); n++; }
    for (const row of ms.dueSummarizing(now())) { toFallback(row, 'summarize_timeout'); n++; }
    return n;
  }

  // 开关。
  function setPref(userId, uid, enabledFlag) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (conv.type !== 'dm') throw bad('not_dm', '只有单聊能开中间人模式');
    const p = ms.pref(conv.id);
    if (enabledFlag) {
      if (p?.enabled) return { enabled: true, pendingOff: false };
      ms.setPref(conv.id, { enabled: true, pendingOff: 0 });
      systemMessage(conv, 'mediation_on', { actorId: userId });
      return { enabled: true, pendingOff: false };
    }
    if (!p?.enabled) return { enabled: false, pendingOff: p?.pending_off ? true : false };
    // 对方有批正在确认：记下待关，等它结束。
    if (ms.confirmingForPeer(conv.id, userId).length > 0) {
      ms.setPref(conv.id, { pendingOff: userId });
      return { enabled: true, pendingOff: true };
    }
    // 立即关：自己这一批照发原话（收集中的话不能丢）。
    const mine = ms.active(conv.id, userId);
    ms.setPref(conv.id, { enabled: false, pendingOff: 0 });
    if (mine) sendOriginal(conv, mine);
    systemMessage(conv, 'mediation_off', { actorId: userId });
    return { enabled: false, pendingOff: false };
  }

  function pref(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    const p = ms.pref(conv.id);
    return { enabled: p?.enabled === 1, pendingOff: p?.pending_off ? true : false };
  }

  // 发送者自己的这一批（collecting/summarizing/confirming/asking/fallback）。mediator 关着 → null。
  function batchFor(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    if (conv.type !== 'dm') return null;
    return view(ms.active(conv.id, userId));
  }

  // 收到一条文字消息（mediator 开着、单聊、非急事）时进批。关着 / 非单聊 → null（调用方照常投递）。
  function collect(userId, conv, text, clientId) {
    if (conv.type !== 'dm' || !enabled(conv.id)) return null;
    const entry = { c: clientId, t: text };
    const due = now() + collectMs;
    let row = ms.active(conv.id, userId);
    let created = true;
    if (row) {
      if (row.state === 'collecting') {
        if (JSON.parse(row.original).some((e) => e.c === clientId)) return { mediation: view(row), created: false }; // 重试幂等
        row = ms.append(row.id, entry, due);
      } else {
        // 整理中 / 等你确认 / Sora 在问你 / 待兜底时又说话：并进同一批，重新计时（重新整理）。
        row = ms.setState(row.id, 'collecting', { summary: null, draft: null, question: null, dueMs: due });
        row = ms.append(row.id, entry, due);
      }
    } else {
      row = ms.create(conv.id, userId, entry, due);
    }
    const v = view(row);
    publishToSender(row);
    return { mediation: v, created };
  }

  // 发送者确认（点「就这样发」，或改了 draft 再发）：发一条「Sora 替××转达」的真消息。
  function confirm(userId, uid, { draft = null } = {}) {
    const { conv } = access(userId, resolveUid(userId, uid));
    const row = ms.active(conv.id, userId);
    if (!row || row.state !== 'confirming') throw notFound();
    const body = (typeof draft === 'string' && draft.trim()) ? draft.trim() : row.summary;
    if (!body) throw bad('no_summary', '没有可发送的总结');
    const texts = textsOf(row);
    const senderName = store.users.getById(row.sender_user)?.displayName ?? null;
    const { msg } = deliver(conv, {
      senderType: 'assistant', kind: 'text', body,
      meta: JSON.stringify({ mediation: { senderUserId: row.sender_user, senderName, original: texts, fallback: false } }),
    }, undefined, { excludeUserId: row.sender_user });
    cs.markRead(conv.id, row.sender_user, msg.seq); // assistant 名义没有 sender_id，原发送者的已读要手动推进，否则自己多一条未读
    const done = ms.setState(row.id, 'sent');
    publishToSender(done);
    maybeApplyPendingOff(conv.id);
    return { mediation: view(done) };
  }

  // 发送者说「不是这个意思」并说了哪里不对：记进 notes，带上一稿重新整理。只在 confirming；别的状态 409。
  function revise(userId, uid, { note } = {}) {
    const { conv } = access(userId, resolveUid(userId, uid));
    const row = ms.active(conv.id, userId);
    if (!row || row.state !== 'confirming') throw new AppError(409, 'bad_state', '这一批现在不在等你确认');
    const n = clip(String(note ?? '').trim(), maxChars);
    if (!n) throw bad('empty_note', '请说哪里不对');
    const notes = [...JSON.parse(row.notes), n];
    startSummarize(row, { previous: row.summary, state: { summary: null, notes } });
    return { mediation: view(ms.byId(row.id)) };
  }

  // 发送者回答 Sora 的问题：记进 notes，重新整理。只在 asking；别的状态 409。
  function answer(userId, uid, { text } = {}) {
    const { conv } = access(userId, resolveUid(userId, uid));
    const row = ms.active(conv.id, userId);
    if (!row || row.state !== 'asking') throw new AppError(409, 'bad_state', '这一批现在没在问你');
    const t = clip(String(text ?? '').trim(), maxChars);
    if (!t) throw bad('empty_answer', '请回答 Sora');
    const notes = [...JSON.parse(row.notes), t];
    startSummarize(row, { state: { question: null, notes } });
    return { mediation: view(ms.byId(row.id)) };
  }

  function cancel(userId, uid) {
    const { conv } = access(userId, resolveUid(userId, uid));
    const row = ms.active(conv.id, userId);
    if (!row) throw notFound();
    const done = ms.setState(row.id, 'cancelled');
    publishToSender(done);
    maybeApplyPendingOff(conv.id);
    return { mediation: view(done) };
  }

  let timer = null;
  function startTimer() {
    if (timer || !sweepMs) return;
    timer = setInterval(() => { try { sweep(); } catch { logLine('chat_mediation_sweep_error'); } }, sweepMs);
    timer.unref?.();
  }
  function stopTimer() {
    clearInterval(timer);
    timer = null;
  }
  try { sweep(); } catch { logLine('chat_mediation_sweep_error'); }
  startTimer();

  return { enabled, pref, setPref, batchFor, collect, confirm, revise, answer, cancel, submitSummary, submitQuestion, sweep, stopTimer, sendOriginal };
}
