// Webhook（第四批）。
//
// 配置：Memos 的 user_setting(user_id, key = 'WEBHOOKS', value = protojson)，位置与编码照 0.26.2（WebhooksUserSetting）：
//   {"webhooks":[{"id":"<16 位十六进制>","title":"…","url":"…"}]}
// NWeb 扩展字段（0.26.2 读时丢掉；零值 = 0.26.2 的行为）：nwebSecret（签名密钥密文）、nwebEvents（空 = 全部）、nwebExcludeComments、
// nwebDisabled、nwebDisabledReason（auto_failures = 连续失败被自动停用）、nwebFailStreak（连续失败的投递数）、nwebCreatedAt、nwebUpdatedAt。
// 投递队列：nweb_webhook_delivery（v43，结构说明在 db.mjs）。

import { randomBytes } from 'node:crypto';
import { writeTx } from '../db.mjs';
import { encodeProto, decodeProto, newUid } from './codec.mjs';

export const WEBHOOK_SETTING_KEY = 'WEBHOOKS';
const DCOLS = 'id, user_id, webhook_id, event, memo_uid, state, attempts, next_at, locked_until, last_status, last_ms, last_error, last_attempt_at, manual, created_at';

export function createWebhookStore(db) {
  const readRaw = (userId) => db.prepare(`SELECT value FROM user_setting WHERE user_id = ? AND key = ?`).get(userId, WEBHOOK_SETTING_KEY)?.value ?? '{}';
  const list = (userId) => decodeProto('WebhooksUserSetting', readRaw(userId)).webhooks;
  const get = (userId, id) => list(userId).find((w) => w.id === id) ?? null;

  function writeInTx(userId, hooks) {
    db.prepare(`INSERT INTO user_setting (user_id, key, value) VALUES (?, ?, ?)
                ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`)
      .run(userId, WEBHOOK_SETTING_KEY, encodeProto('WebhooksUserSetting', { webhooks: hooks }));
  }

  // 0.26.2 generateUserWebhookID：8 字节随机数的十六进制。
  const newId = () => randomBytes(8).toString('hex');

  function add(userId, hook, { max, limitError }) {
    return writeTx(db, () => {
      const hooks = list(userId);
      if (hooks.length >= max) throw limitError();
      const w = { ...hook, id: newId() };
      writeInTx(userId, [...hooks, w]);
      return w;
    });
  }

  // fn(旧值) → 新值（同一个事务里读改写）。→ 新值，或 null（没有这条）。
  function update(userId, id, fn) {
    return writeTx(db, () => {
      const hooks = list(userId);
      const i = hooks.findIndex((w) => w.id === id);
      if (i < 0) return null;
      hooks[i] = { ...fn(hooks[i]), id };
      writeInTx(userId, hooks);
      return hooks[i];
    });
  }

  function remove(userId, id) {
    return writeTx(db, () => {
      const hooks = list(userId);
      const next = hooks.filter((w) => w.id !== id);
      if (next.length === hooks.length) return false;
      writeInTx(userId, next);
      db.prepare(`UPDATE nweb_webhook_delivery SET state = 'cancelled', payload = '', locked_until = NULL WHERE user_id = ? AND webhook_id = ? AND state = 'pending'`).run(userId, id);
      return true;
    });
  }

  // ---- 投递队列 ----

  function enqueue({ userId, webhookId, event, memoUid = null, payload, manual = false, at }) {
    const id = newUid();
    db.prepare(`INSERT INTO nweb_webhook_delivery (id, user_id, webhook_id, event, memo_uid, payload, state, attempts, next_at, manual, created_at)
                VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?)`).run(id, userId, webhookId, event, memoUid, payload, at, manual ? 1 : 0, at);
    return id;
  }
  const enqueueMany = (items) => writeTx(db, () => items.map(enqueue));

  // 到期、没被捡走的。同一个 webhook 只看排在最前的那一条（保持事件顺序：前一条还在退避重试时，后面的等着）。
  // manual = 1 的（测试、重发）不排队，由 deliverNow 直接发，这里不取。
  function due(nowMs, limit) {
    return db.prepare(`SELECT ${DCOLS}, payload FROM nweb_webhook_delivery d
                       WHERE d.state = 'pending' AND d.manual = 0 AND d.next_at <= ? AND (d.locked_until IS NULL OR d.locked_until < ?)
                         AND d.rowid = (SELECT min(f.rowid) FROM nweb_webhook_delivery f
                                        WHERE f.user_id = d.user_id AND f.webhook_id = d.webhook_id AND f.state = 'pending' AND f.manual = 0)
                       ORDER BY d.next_at, d.rowid LIMIT ?`).all(nowMs, nowMs, limit);
  }

  // 捡走一条（乐观锁：只有还没被锁的才能锁上）。→ 是否锁到。
  const lock = (id, untilMs, nowMs) => db.prepare(`UPDATE nweb_webhook_delivery SET locked_until = ? WHERE id = ? AND state = 'pending' AND (locked_until IS NULL OR locked_until < ?)`)
    .run(untilMs, id, nowMs).changes > 0;

  const getDelivery = (id) => db.prepare(`SELECT ${DCOLS}, payload FROM nweb_webhook_delivery WHERE id = ?`).get(id) ?? null;

  // 一次尝试的结果。state：pending（还要重试，nextAt 有值）| success | failed | cancelled。
  function record(id, { state, nextAt = null, status = null, ms = null, error = null, at, clearPayload = false }) {
    db.prepare(`UPDATE nweb_webhook_delivery SET state = ?, attempts = attempts + 1, next_at = COALESCE(?, next_at), locked_until = NULL,
                  last_status = ?, last_ms = ?, last_error = ?, last_attempt_at = ?, payload = CASE WHEN ? THEN '' ELSE payload END WHERE id = ?`)
      .run(state, nextAt, status, ms, error, at, clearPayload ? 1 : 0, id);
  }
  const cancel = (id, reason) => db.prepare(`UPDATE nweb_webhook_delivery SET state = 'cancelled', locked_until = NULL, last_error = ?, payload = '' WHERE id = ?`).run(reason, id);

  // 一个 webhook 最近的投递（新的在前）。
  const recent = (userId, webhookId, limit = 50) => db.prepare(`SELECT ${DCOLS}, length(payload) > 0 AS has_payload FROM nweb_webhook_delivery
      WHERE user_id = ? AND webhook_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?`).all(userId, webhookId, limit);
  const lastOf = (userId, webhookId) => recent(userId, webhookId, 1)[0] ?? null;

  // 那条 memo 被删了：已经结束的投递清掉正文（不再能重发；还在排队的照常发出去）。
  const forgetMemo = (memoUid) => db.prepare(`UPDATE nweb_webhook_delivery SET payload = '' WHERE memo_uid = ? AND state <> 'pending'`).run(memoUid);

  // 清理：每个 webhook 只留最近 keep 条已结束的；超过 maxAgeMs 的已结束记录删掉。
  function prune({ keep = 50, maxAgeMs, nowMs }) {
    writeTx(db, () => {
      db.prepare(`DELETE FROM nweb_webhook_delivery WHERE state <> 'pending' AND created_at < ?`).run(nowMs - maxAgeMs);
      db.prepare(`DELETE FROM nweb_webhook_delivery WHERE state <> 'pending' AND id IN (
                    SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY user_id, webhook_id ORDER BY created_at DESC, rowid DESC) AS n
                                    FROM nweb_webhook_delivery WHERE state <> 'pending') WHERE n > ?)`).run(keep);
    });
  }

  const pendingCount = () => db.prepare(`SELECT count(*) AS n FROM nweb_webhook_delivery WHERE state = 'pending'`).get().n;

  return { list, get, add, update, remove, enqueue, enqueueMany, due, lock, getDelivery, record, cancel, recent, lastOf, forgetMemo, prune, pendingCount, writeTx: (fn) => writeTx(db, fn) };
}
