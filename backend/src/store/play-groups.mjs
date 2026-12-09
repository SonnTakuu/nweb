// T-119 播放小组：一起看同一部剧（或电影）的家人共用一份进度。
// 一个小组 = 一部剧 / 一部电影（title_id 是建组人那一份 Emby 条目 Id）。一部剧每人只能在一个小组里（member 表的 UNIQUE(user_id, title_id)）。
// 进度：每一集各留最新那条（nweb_play_group_ep），「继续播放」跟最后停下或看完的人走（nweb_play_group.last_*）；
// 已看完只增不减（seen）；每人最后一次看到哪（member.last_*）给选人面板和头像菜单用。
// 只剩一个人时整组删掉（已经写进各人 Emby 的记录留着）。

import { writeTx } from '../db.mjs';

export const PLAY_GROUPS_MIGRATION = Object.freeze({
  version: 98,
  statements: [
    `CREATE TABLE nweb_play_group (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('series','movie')),
      name TEXT NOT NULL DEFAULT '',
      created_by INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      last_item TEXT, last_user INTEGER, last_pos REAL, last_done INTEGER, last_at INTEGER,
      last_season INTEGER, last_episode INTEGER
    )`,
    `CREATE INDEX nweb_play_group_title ON nweb_play_group (title_id)`,
    `CREATE TABLE nweb_play_group_member (
      group_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      title_id TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      added_by INTEGER,
      sync_failed INTEGER NOT NULL DEFAULT 0,
      last_item TEXT, last_pos REAL, last_done INTEGER, last_at INTEGER, last_season INTEGER, last_episode INTEGER,
      PRIMARY KEY (group_id, user_id),
      UNIQUE (user_id, title_id)
    )`,
    `CREATE TABLE nweb_play_group_ep (
      group_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      user_id INTEGER NOT NULL,
      pos REAL NOT NULL,
      done INTEGER NOT NULL,
      seen INTEGER NOT NULL,
      at INTEGER NOT NULL,
      season INTEGER, episode INTEGER,
      PRIMARY KEY (group_id, item_id)
    )`,
  ],
});

// v99：NWEB 自己替某人报给 Emby（本人播放上报、或把小组进度写进他的记录）的最后时间，按成员＋条目一行。
// 并入「电视上看的」时据此排除自己报的那条；以前只记在内存里，容器一重启就丢，自己比小组靠后的进度会被当成别的设备看的并进来。
export const PLAY_GROUPS_OWN_REPORT_MIGRATION = Object.freeze({
  version: 99,
  statements: [
    `CREATE TABLE nweb_play_group_own_report (
      user_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (user_id, item_id)
    )`,
  ],
});

const last = (r, p = 'last_') => (r[`${p}item`] ? {
  itemId: r[`${p}item`], userId: p === 'last_' && r.last_user !== undefined ? r.last_user : undefined,
  positionSec: r[`${p}pos`] ?? 0, done: r[`${p}done`] === 1, at: r[`${p}at`], season: r[`${p}season`] ?? null, episode: r[`${p}episode`] ?? null,
} : null);

function groupView(r) {
  if (!r) return null;
  return { id: r.id, titleId: r.title_id, kind: r.kind, name: r.name, createdBy: r.created_by, createdAt: r.created_at, last: last(r) };
}

function memberView(r) {
  const l = last(r);
  if (l) delete l.userId;
  return { userId: r.user_id, joinedAt: r.joined_at, addedBy: r.added_by, syncFailed: r.sync_failed === 1, last: l };
}

export function createPlayGroups(db) {
  const byId = (id) => groupView(db.prepare('SELECT * FROM nweb_play_group WHERE id = ?').get(id));
  // 这个人在这部剧 / 电影上的小组（没有就 null）。
  function forUser(userId, titleId) {
    const r = db.prepare(`SELECT g.* FROM nweb_play_group g JOIN nweb_play_group_member m ON m.group_id = g.id
                          WHERE m.user_id = ? AND m.title_id = ?`).get(userId, titleId);
    return groupView(r);
  }
  const groupsOf = (userId) => db.prepare(`SELECT g.* FROM nweb_play_group g JOIN nweb_play_group_member m ON m.group_id = g.id
                                           WHERE m.user_id = ? ORDER BY g.last_at DESC`).all(userId).map(groupView);
  const members = (groupId) => db.prepare('SELECT * FROM nweb_play_group_member WHERE group_id = ? ORDER BY joined_at, user_id').all(groupId).map(memberView);
  const otherGroupOf = (userId, titleId, groupId) => Boolean(db.prepare('SELECT 1 FROM nweb_play_group_member WHERE user_id = ? AND title_id = ? AND group_id != ?')
    .get(userId, titleId, groupId ?? -1));
  const episodes = (groupId) => db.prepare('SELECT * FROM nweb_play_group_ep WHERE group_id = ?').all(groupId).map((r) => ({
    itemId: r.item_id, userId: r.user_id, positionSec: r.pos, done: r.done === 1, seen: r.seen === 1, at: r.at, season: r.season, episode: r.episode,
  }));

  function create({ titleId, kind, name, createdBy, at }) {
    return writeTx(db, () => {
      const g = db.prepare('INSERT INTO nweb_play_group (title_id, kind, name, created_by, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(titleId, kind, String(name ?? '').slice(0, 200), createdBy, at);
      const id = Number(g.lastInsertRowid);
      db.prepare('INSERT INTO nweb_play_group_member (group_id, user_id, title_id, joined_at, added_by) VALUES (?, ?, ?, ?, ?)').run(id, createdBy, titleId, at, createdBy);
      return id;
    });
  }

  function addMember(groupId, userId, { titleId, addedBy, at }) {
    db.prepare('INSERT OR IGNORE INTO nweb_play_group_member (group_id, user_id, title_id, joined_at, added_by) VALUES (?, ?, ?, ?, ?)')
      .run(groupId, userId, titleId, at, addedBy);
  }

  // 移出一人；剩下不到两人时整组解散。返回 { dissolved, remaining }。
  function removeMember(groupId, userId) {
    return writeTx(db, () => {
      // 离组的人在这组各集上「NWEB 自己报的」记号一并清掉：以后再建组时他这些记录按历史并入，表也不越积越多。
      const forgetOwn = db.prepare('DELETE FROM nweb_play_group_own_report WHERE user_id = ? AND item_id IN (SELECT item_id FROM nweb_play_group_ep WHERE group_id = ?)');
      forgetOwn.run(userId, groupId);
      db.prepare('DELETE FROM nweb_play_group_member WHERE group_id = ? AND user_id = ?').run(groupId, userId);
      const remaining = db.prepare('SELECT user_id FROM nweb_play_group_member WHERE group_id = ?').all(groupId).map((r) => r.user_id);
      if (remaining.length < 2) {
        for (const u of remaining) forgetOwn.run(u, groupId);
        db.prepare('DELETE FROM nweb_play_group_member WHERE group_id = ?').run(groupId);
        db.prepare('DELETE FROM nweb_play_group_ep WHERE group_id = ?').run(groupId);
        db.prepare('DELETE FROM nweb_play_group WHERE id = ?').run(groupId);
        return { dissolved: true, remaining };
      }
      return { dissolved: false, remaining };
    });
  }

  // 记一条观看（规则见文件头）。返回 { changed, latest }：changed = 这一集或「继续播放」有变化。
  // ev: { userId, itemId, positionSec, done, at, season, episode }
  function record(groupId, ev) {
    return writeTx(db, () => {
      const prev = db.prepare('SELECT * FROM nweb_play_group_ep WHERE group_id = ? AND item_id = ?').get(groupId, ev.itemId);
      const pos = ev.done ? 0 : Math.max(0, Math.round(ev.positionSec * 10) / 10);
      let changed = false;
      if (!prev) {
        db.prepare('INSERT INTO nweb_play_group_ep (group_id, item_id, user_id, pos, done, seen, at, season, episode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(groupId, ev.itemId, ev.userId, pos, ev.done ? 1 : 0, ev.done ? 1 : 0, ev.at, ev.season ?? null, ev.episode ?? null);
        changed = true;
      } else if (prev.at <= ev.at) {
        const seen = prev.seen === 1 || ev.done ? 1 : 0;
        changed = prev.pos !== pos || prev.done !== (ev.done ? 1 : 0) || prev.seen !== seen || prev.user_id !== ev.userId;
        db.prepare('UPDATE nweb_play_group_ep SET user_id = ?, pos = ?, done = ?, seen = ?, at = ?, season = COALESCE(?, season), episode = COALESCE(?, episode) WHERE group_id = ? AND item_id = ?')
          .run(ev.userId, pos, ev.done ? 1 : 0, seen, ev.at, ev.season ?? null, ev.episode ?? null, groupId, ev.itemId);
      } else if (ev.done && prev.seen !== 1) {
        // 更早的一次看完（比如电视上看完、后来才并进来）：只补「已看完」，不改这一集的最新进度。
        db.prepare('UPDATE nweb_play_group_ep SET seen = 1 WHERE group_id = ? AND item_id = ?').run(groupId, ev.itemId);
        changed = true;
      }
      const set = 'last_item = ?, last_pos = ?, last_done = ?, last_at = ?, last_season = ?, last_episode = ?';
      const vals = [ev.itemId, pos, ev.done ? 1 : 0, ev.at, ev.season ?? null, ev.episode ?? null];
      db.prepare(`UPDATE nweb_play_group_member SET ${set} WHERE group_id = ? AND user_id = ? AND (last_at IS NULL OR last_at <= ?)`).run(...vals, groupId, ev.userId, ev.at);
      const g = db.prepare('SELECT last_at FROM nweb_play_group WHERE id = ?').get(groupId);
      if (g && (g.last_at === null || g.last_at <= ev.at)) {
        db.prepare(`UPDATE nweb_play_group SET ${set}, last_user = ? WHERE id = ?`).run(...vals, ev.userId, groupId);
        changed = true;
      }
      return { changed };
    });
  }

  const setSyncFailed = (groupId, userId, failed) => db.prepare('UPDATE nweb_play_group_member SET sync_failed = ? WHERE group_id = ? AND user_id = ?')
    .run(failed ? 1 : 0, groupId, userId);

  // NWEB 自己报给 Emby 的时间：只往后记（更早的不覆盖）。
  const noteOwnReport = (userId, itemId, at) => db.prepare(`INSERT INTO nweb_play_group_own_report (user_id, item_id, at) VALUES (?, ?, ?)
    ON CONFLICT (user_id, item_id) DO UPDATE SET at = MAX(at, excluded.at)`).run(userId, itemId, at);
  const ownReportAt = (userId, itemId) => db.prepare('SELECT at FROM nweb_play_group_own_report WHERE user_id = ? AND item_id = ?').get(userId, itemId)?.at ?? 0;

  return { byId, forUser, groupsOf, members, otherGroupOf, episodes, create, addMember, removeMember, record, setSyncFailed, noteOwnReport, ownReportAt };
}
