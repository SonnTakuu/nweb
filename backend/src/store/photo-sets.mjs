// nweb_set / nweb_set_item：刷图的套图（03-媒体来源.md「刷图（套图）」）。迁移 v30。
//
// lib = { source, serverId, libraryId }：生成时的照片库。所有读取都带 lib 过滤——管理员换了照片库后旧套图自然不出现，
// purgeOtherLibraries() 把它们删掉。所有写都在短事务里（writeTx，BEGIN IMMEDIATE），「备货不超额」的检查和插入在同一个事务里。

import { writeTx } from '../db.mjs';

const STATES = Object.freeze(['new', 'reading', 'done']);

function rowToSet(r) {
  return {
    id: r.id, userId: r.user_id, mode: r.mode, state: r.state, pos: r.pos, total: r.total, short: r.short === 1,
    source: r.source, serverId: r.server_id, libraryId: r.library_id, coverItemId: r.cover_item_id,
    createdAt: r.created_at, startedAt: r.started_at, doneAt: r.done_at, updatedAt: r.updated_at,
  };
}
const rowToItem = (r) => ({ seq: r.seq, itemId: r.item_id, kind: r.kind, w: r.w, h: r.h, tag: r.tag });

const SET_COLS = 'id, user_id, mode, state, pos, total, short, source, server_id, library_id, cover_item_id, created_at, started_at, done_at, updated_at';
const LIB_WHERE = 'source = ? AND server_id = ? AND library_id = ?';
const libArgs = (lib) => [lib.source, lib.serverId, lib.libraryId];

export function createPhotoSets(db, { now = () => Date.now() } = {}) {
  const sec = () => Math.floor(now() / 1000);

  // 某用户某模式在当前库下各状态的套数（只数 nweb_set 里这个用户的几行，不涉及照片库）。
  function counts(userId, mode, lib) {
    const rows = db.prepare(`SELECT state, count(*) AS n FROM nweb_set WHERE user_id = ? AND mode = ? AND ${LIB_WHERE} GROUP BY state`)
      .all(userId, mode, ...libArgs(lib));
    const out = { new: 0, reading: 0, done: 0 };
    for (const r of rows) out[r.state] = r.n;
    return out;
  }

  // 书架：当前库下该用户的全部套图（未完成按生成先后；已完成按完成时间倒序），每套带封面和前几张（厚度）。
  function shelf(userId, lib, { peek = 3 } = {}) {
    const sets = db.prepare(`SELECT ${SET_COLS} FROM nweb_set WHERE user_id = ? AND ${LIB_WHERE}
                             ORDER BY CASE state WHEN 'done' THEN 1 ELSE 0 END, CASE state WHEN 'done' THEN -done_at ELSE created_at END, id`)
      .all(userId, ...libArgs(lib)).map(rowToSet);
    const firstItems = db.prepare('SELECT seq, item_id, kind, w, h, tag FROM nweb_set_item WHERE set_id = ? ORDER BY seq LIMIT ?');
    const one = db.prepare('SELECT seq, item_id, kind, w, h, tag FROM nweb_set_item WHERE set_id = ? AND item_id = ?');
    for (const s of sets) {
      const head = firstItems.all(s.id, peek + 1).map(rowToItem);
      const cover = (s.coverItemId && one.get(s.id, s.coverItemId)) ? rowToItem(one.get(s.id, s.coverItemId)) : head[0] ?? null;
      s.cover = cover;
      s.peek = head.filter((it) => it.itemId !== cover?.itemId).slice(0, peek);
    }
    return sets;
  }

  // 该用户在当前库下「未完成」（new + reading）套图里的全部照片 ID，新的套在前（生成新套时用来尽量不重复）。
  function unfinishedItemIds(userId, lib) {
    return db.prepare(`SELECT i.item_id FROM nweb_set_item i JOIN nweb_set s ON s.id = i.set_id
                       WHERE s.user_id = ? AND s.${LIB_WHERE.replaceAll(' AND ', ' AND s.')} AND s.state != 'done'
                       ORDER BY s.created_at DESC, s.id DESC, i.seq`)
      .all(userId, ...libArgs(lib)).map((r) => r.item_id);
  }

  // 插入一套。maxNew：同一用户同一模式「未开始」的上限；maxOpen：未完成（new + reading）的上限。
  // 检查和插入在同一个写事务里，所以并发生成（哪怕是多个进程）也不会超额。超了返回 null。
  // items：[{ itemId, kind, w, h, tag }]，已按阅读顺序排好、不重复。
  function insert(userId, mode, lib, items, { short = false, coverItemId = null, maxNew, maxOpen } = {}) {
    return writeTx(db, () => {
      const c = counts(userId, mode, lib);
      if (maxNew !== undefined && c.new >= maxNew) return null;
      if (maxOpen !== undefined && c.new + c.reading >= maxOpen) return null;
      const t = sec();
      const r = db.prepare(`INSERT INTO nweb_set (user_id, mode, state, pos, total, short, source, server_id, library_id, cover_item_id, created_at, updated_at)
                            VALUES (?, ?, 'new', 0, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(userId, mode, items.length, short ? 1 : 0, ...libArgs(lib), coverItemId, t, t);
      const id = Number(r.lastInsertRowid);
      const put = db.prepare('INSERT INTO nweb_set_item (set_id, seq, item_id, kind, w, h, tag) VALUES (?, ?, ?, ?, ?, ?, ?)');
      items.forEach((it, seq) => put.run(id, seq, it.itemId, it.kind ?? 'photo', it.w ?? null, it.h ?? null, it.tag ?? null));
      return id;
    });
  }

  // 一套（只认自己的、当前库下的）。→ { ...set, items:[…] } | null
  function get(userId, setId, lib) {
    const r = db.prepare(`SELECT ${SET_COLS} FROM nweb_set WHERE id = ? AND user_id = ? AND ${LIB_WHERE}`).get(setId, userId, ...libArgs(lib));
    if (!r) return null;
    const s = rowToSet(r);
    s.items = db.prepare('SELECT seq, item_id, kind, w, h, tag FROM nweb_set_item WHERE set_id = ? ORDER BY seq').all(s.id).map(rowToItem);
    return s;
  }

  // 更新阅读位置和状态。pos 取最大值不回退（上限 total-1）；状态只能前进：new → reading → done。
  // 返回更新后的 set（不带 items）；没有这一套返回 null。
  function advance(userId, setId, lib, { pos, state }) {
    return writeTx(db, () => {
      const r = db.prepare(`SELECT ${SET_COLS} FROM nweb_set WHERE id = ? AND user_id = ? AND ${LIB_WHERE}`).get(setId, userId, ...libArgs(lib));
      if (!r) return null;
      const s = rowToSet(r);
      const t = sec();
      let nextPos = s.pos;
      if (Number.isInteger(pos)) nextPos = Math.max(s.pos, Math.min(pos, Math.max(0, s.total - 1)));
      let nextState = s.state;
      // 有 pos（含 0）或明确 reading：未开始 → 阅读中。
      if ((Number.isInteger(pos) || state === 'reading') && s.state === 'new') nextState = 'reading';
      if (state === 'done') nextState = 'done';
      const startedAt = s.startedAt ?? (nextState !== 'new' ? t : null);
      const doneAt = nextState === 'done' ? (s.doneAt ?? t) : null;
      db.prepare('UPDATE nweb_set SET pos = ?, state = ?, started_at = ?, done_at = ?, updated_at = ? WHERE id = ?')
        .run(nextPos, nextState, startedAt, doneAt, t, s.id);
      return { ...s, pos: nextPos, state: nextState, startedAt, doneAt, updatedAt: t };
    });
  }

  // 成员失效（库里删了 / 没权限了）：删掉这些成员，修正 total、pos（仍指向原来那张，那张没了就指向它后面的）和封面。
  // 返回修正后的 { total, pos, coverItemId }。
  function dropItems(setId, itemIds) {
    if (!itemIds.length) return null;
    return writeTx(db, () => {
      const s = db.prepare('SELECT pos, cover_item_id FROM nweb_set WHERE id = ?').get(setId);
      if (!s) return null;
      const before = db.prepare('SELECT seq, item_id FROM nweb_set_item WHERE set_id = ? ORDER BY seq').all(setId);
      const anchor = before[Math.min(s.pos, before.length - 1)]?.seq ?? 0;
      const del = db.prepare('DELETE FROM nweb_set_item WHERE set_id = ? AND item_id = ?');
      for (const id of itemIds) del.run(setId, id);
      const after = db.prepare('SELECT seq, item_id FROM nweb_set_item WHERE set_id = ? ORDER BY seq').all(setId);
      const total = after.length;
      let pos = after.filter((x) => x.seq < anchor).length;
      pos = Math.max(0, Math.min(pos, total - 1));
      const cover = after.some((x) => x.item_id === s.cover_item_id) ? s.cover_item_id : (after[0]?.item_id ?? null);
      db.prepare('UPDATE nweb_set SET total = ?, pos = ?, cover_item_id = ?, updated_at = ? WHERE id = ?').run(total, pos, cover, sec(), setId);
      return { total, pos, coverItemId: cover };
    });
  }

  function remove(userId, setId) {
    return writeTx(db, () => {
      const r = db.prepare('SELECT id FROM nweb_set WHERE id = ? AND user_id = ?').get(setId, userId);
      if (!r) return false;
      db.prepare('DELETE FROM nweb_set_item WHERE set_id = ?').run(setId);
      db.prepare('DELETE FROM nweb_set WHERE id = ?').run(setId);
      return true;
    });
  }

  function deleteIds(ids) {
    if (!ids.length) return 0;
    const delItems = db.prepare('DELETE FROM nweb_set_item WHERE set_id = ?');
    const delSet = db.prepare('DELETE FROM nweb_set WHERE id = ?');
    for (const id of ids) { delItems.run(id); delSet.run(id); }
    return ids.length;
  }

  // 换了照片库 / Emby 服务器：这个用户不属于当前库的套图全部删除（照片的已读状态不动）。返回删了几套。
  function purgeOtherLibraries(userId, lib) {
    return writeTx(db, () => {
      const ids = db.prepare(`SELECT id FROM nweb_set WHERE user_id = ? AND NOT (${LIB_WHERE})`).all(userId, ...libArgs(lib)).map((r) => r.id);
      return deleteIds(ids);
    });
  }

  // 已完成的套图每个模式只留最近 keep 套（按完成时间），其余删除。返回删了几套。
  function pruneDone(userId, mode, keep) {
    return writeTx(db, () => {
      const ids = db.prepare(`SELECT id FROM nweb_set WHERE user_id = ? AND mode = ? AND state = 'done' ORDER BY done_at DESC, id DESC LIMIT -1 OFFSET ?`)
        .all(userId, mode, keep).map((r) => r.id);
      return deleteIds(ids);
    });
  }

  return { STATES, counts, shelf, unfinishedItemIds, insert, get, advance, dropItems, remove, purgeOtherLibraries, pruneDone };
}
