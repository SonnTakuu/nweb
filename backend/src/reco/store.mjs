// 视频推荐（R1，16-视频推荐-设计.md）的 nweb_ 表和 SQL。时间一律毫秒。
//   nweb_reco_event     NWEB 自己记的观看记录（每次观看一行；Emby 只留「最后一次」的状态，没有逐次记录）。source：nweb = NWEB 播放器上报汇总；emby = 从 Emby 补来的
//   nweb_reco_pref      每人的开关：用不用我的观看记录、参考家里人、允许 Sora 读我的观看概况；上次从 Emby 补记录的时间；清空记录的时间
//   nweb_reco_feedback  「不感兴趣」（条目或整部剧）
//   nweb_reco_pick      Sora（或以后别的助手）替某人挑的片，带一句理由和到期时间
//   nweb_reco_signal    临时倾向（例如「今晚想看轻松的」），带到期时间
//   nweb_reco_audit     谁（Sora）在什么时候读了 / 写了某人的推荐数据。只记动作，不记内容

import { writeTx } from '../db.mjs';

export const RECO_MIGRATION = Object.freeze({
  version: 49,
  statements: [
    `CREATE TABLE nweb_reco_event (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       item_id TEXT NOT NULL,
       item_kind TEXT NOT NULL,
       series_id TEXT,
       source TEXT NOT NULL,
       started_at INTEGER NOT NULL,
       watched_sec REAL NOT NULL,
       duration_sec REAL,
       completion REAL NOT NULL,
       ended INTEGER NOT NULL DEFAULT 0,
       local_hour INTEGER,
       local_dow INTEGER,
       device TEXT NOT NULL DEFAULT 'unknown'
     )`,
    `CREATE INDEX nweb_reco_event_user ON nweb_reco_event (user_id, started_at)`,
    `CREATE UNIQUE INDEX nweb_reco_event_dedup ON nweb_reco_event (user_id, item_id, source, started_at)`,
    `CREATE TABLE nweb_reco_pref (
       user_id INTEGER PRIMARY KEY,
       history INTEGER NOT NULL DEFAULT 1,
       family INTEGER NOT NULL DEFAULT 0,
       sora INTEGER NOT NULL DEFAULT 0,
       synced_at INTEGER,
       reset_at INTEGER,
       updated_at INTEGER NOT NULL
     )`,
    `CREATE TABLE nweb_reco_feedback (
       user_id INTEGER NOT NULL,
       target_type TEXT NOT NULL,
       target TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       PRIMARY KEY (user_id, target_type, target)
     )`,
    `CREATE TABLE nweb_reco_pick (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       item_id TEXT NOT NULL,
       reason TEXT NOT NULL,
       source TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_reco_pick_user ON nweb_reco_pick (user_id, expires_at)`,
    `CREATE TABLE nweb_reco_signal (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       text TEXT NOT NULL,
       boost_json TEXT NOT NULL,
       source TEXT NOT NULL,
       created_at INTEGER NOT NULL,
       expires_at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_reco_signal_user ON nweb_reco_signal (user_id, expires_at)`,
    `CREATE TABLE nweb_reco_audit (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       user_id INTEGER NOT NULL,
       actor TEXT NOT NULL,
       action TEXT NOT NULL,
       at INTEGER NOT NULL
     )`,
    `CREATE INDEX nweb_reco_audit_user ON nweb_reco_audit (user_id, at)`,
  ],
});

const PREF_DEFAULT = Object.freeze({ history: true, family: false, sora: false, syncedAt: null, resetAt: null });

export function createRecoStore(db) {
  const q = (sql) => db.prepare(sql);
  const evRow = (r) => ({
    id: r.id, userId: r.user_id, itemId: r.item_id, kind: r.item_kind, seriesId: r.series_id, source: r.source, startedAt: r.started_at,
    watchedSec: r.watched_sec, durationSec: r.duration_sec, completion: r.completion, ended: r.ended === 1, hour: r.local_hour, dow: r.local_dow, device: r.device,
  });
  return {
    addEvent(e) {
      return q(`INSERT OR IGNORE INTO nweb_reco_event (user_id, item_id, item_kind, series_id, source, started_at, watched_sec, duration_sec, completion, ended, local_hour, local_dow, device)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(e.userId, e.itemId, e.kind, e.seriesId ?? null, e.source, e.startedAt, e.watchedSec, e.durationSec ?? null, e.completion, e.ended ? 1 : 0, e.hour ?? null, e.dow ?? null, e.device ?? 'unknown').changes;
    },
    events(userId, { since = 0, limit = 5000 } = {}) {
      return q('SELECT * FROM nweb_reco_event WHERE user_id = ? AND started_at >= ? ORDER BY started_at DESC LIMIT ?').all(userId, since, limit).map(evRow);
    },
    // NWEB 记录里同一条目、时间相近的（从 Emby 补记录时去重）
    hasNwebEventNear(userId, itemId, at, beforeMs, afterMs) {
      return Boolean(q(`SELECT 1 FROM nweb_reco_event WHERE user_id = ? AND item_id = ? AND source = 'nweb' AND started_at BETWEEN ? AND ? LIMIT 1`).get(userId, itemId, at - beforeMs, at + afterMs));
    },
    // 家里其他人（也开了「参考家里人」）最近看完的条目：只返回条目和人数，不返回是谁
    familyCompletions(userId, since) {
      return q(`SELECT e.item_id AS itemId, e.series_id AS seriesId, COUNT(DISTINCT e.user_id) AS n FROM nweb_reco_event e
                JOIN nweb_reco_pref p ON p.user_id = e.user_id AND p.family = 1 AND p.history = 1
                WHERE e.user_id != ? AND e.started_at >= ? AND e.completion >= 0.85 GROUP BY e.item_id`).all(userId, since);
    },
    deleteEvents(userId) { return q('DELETE FROM nweb_reco_event WHERE user_id = ?').run(userId).changes; },
    purgeOlderThan(at) { return q('DELETE FROM nweb_reco_event WHERE started_at < ?').run(at).changes; },
    countEvents(since = 0) { return q('SELECT COUNT(*) AS n FROM nweb_reco_event WHERE started_at >= ?').get(since).n; },

    pref(userId) {
      const r = q('SELECT * FROM nweb_reco_pref WHERE user_id = ?').get(userId);
      if (!r) return { ...PREF_DEFAULT };
      return { history: r.history === 1, family: r.family === 1, sora: r.sora === 1, syncedAt: r.synced_at, resetAt: r.reset_at };
    },
    setPref(userId, patch, now) {
      writeTx(db, () => {
        const cur = this.pref(userId);
        const next = { ...cur, ...patch };
        q(`INSERT INTO nweb_reco_pref (user_id, history, family, sora, synced_at, reset_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(user_id) DO UPDATE SET history = excluded.history, family = excluded.family, sora = excluded.sora,
             synced_at = excluded.synced_at, reset_at = excluded.reset_at, updated_at = excluded.updated_at`)
          .run(userId, next.history ? 1 : 0, next.family ? 1 : 0, next.sora ? 1 : 0, next.syncedAt ?? null, next.resetAt ?? null, now);
      });
      return this.pref(userId);
    },
    prefStats() {
      const r = q('SELECT COUNT(*) AS n, SUM(history) AS h, SUM(family) AS f, SUM(sora) AS s FROM nweb_reco_pref').get();
      return { rows: r.n, historyOn: r.h ?? 0, familyOn: r.f ?? 0, soraOn: r.s ?? 0 };
    },
    soraMembers() { return q('SELECT user_id AS userId FROM nweb_reco_pref WHERE sora = 1').all().map((r) => r.userId); },

    feedback(userId) { return q('SELECT target_type AS type, target FROM nweb_reco_feedback WHERE user_id = ?').all(userId); },
    addFeedback(userId, type, target, now) {
      q('INSERT OR REPLACE INTO nweb_reco_feedback (user_id, target_type, target, created_at) VALUES (?, ?, ?, ?)').run(userId, type, target, now);
    },
    removeFeedback(userId, type, target) { return q('DELETE FROM nweb_reco_feedback WHERE user_id = ? AND target_type = ? AND target = ?').run(userId, type, target).changes; },

    picks(userId, now) {
      return q('SELECT id, item_id AS itemId, reason, source, created_at AS createdAt, expires_at AS expiresAt FROM nweb_reco_pick WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC').all(userId, now);
    },
    addPick(userId, p, now) {
      return Number(q('INSERT INTO nweb_reco_pick (user_id, item_id, reason, source, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, p.itemId, p.reason, p.source, now, p.expiresAt).lastInsertRowid);
    },
    removePick(userId, id) { return q('DELETE FROM nweb_reco_pick WHERE user_id = ? AND id = ?').run(userId, id).changes; },

    signals(userId, now) {
      return q('SELECT id, text, boost_json AS b, source, created_at AS createdAt, expires_at AS expiresAt FROM nweb_reco_signal WHERE user_id = ? AND expires_at > ? ORDER BY created_at DESC').all(userId, now)
        .map((r) => ({ id: r.id, text: r.text, boost: JSON.parse(r.b), source: r.source, createdAt: r.createdAt, expiresAt: r.expiresAt }));
    },
    addSignal(userId, s, now) {
      return Number(q('INSERT INTO nweb_reco_signal (user_id, text, boost_json, source, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)').run(userId, s.text, JSON.stringify(s.boost), s.source, now, s.expiresAt).lastInsertRowid);
    },
    clearAgentData(userId) {
      writeTx(db, () => { q('DELETE FROM nweb_reco_pick WHERE user_id = ?').run(userId); q('DELETE FROM nweb_reco_signal WHERE user_id = ?').run(userId); });
    },

    audit(userId, actor, action, now) { q('INSERT INTO nweb_reco_audit (user_id, actor, action, at) VALUES (?, ?, ?, ?)').run(userId, actor, action, now); },
    auditOf(userId, limit = 50) { return q('SELECT actor, action, at FROM nweb_reco_audit WHERE user_id = ? ORDER BY at DESC, id DESC LIMIT ?').all(userId, limit); },
  };
}
