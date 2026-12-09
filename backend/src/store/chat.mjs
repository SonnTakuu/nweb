// 聊天模块的表（nweb_chat_*，迁移 v40；设计见 05-聊天.md §2）。聊天的 SQL 全在这个文件里（路由、src/chat/ 不写 SQL）。
//
// 约定：
// - 时间一律毫秒（*_ms 列），对外输出 ISO 8601。会话内的顺序以 seq 为准（同一会话单调递增、从 1 开始、不复用）。
// - 对外的会话 / 消息 / 文件 id 都是随机 uid（codec.newUid），库里的整数 id 不出这一层的调用方（service 只在内部用）。
// - 写操作都在 writeTx（BEGIN IMMEDIATE）里：seq 分配、幂等发送（sender_id + client_id 唯一）、单聊唯一（unique_key 唯一）
//   靠库的唯一约束和写锁保证，多进程也不会重。
// - 「看得到」的统一规则（visibleSql）：本人是活跃成员（left_ms IS NULL）且 seq > max(joined_seq, clear_seq)，
//   没有被本人「对自己删除」（nweb_chat_hidden）。撤回的消息仍然在（占位），正文和附件清空。

import { openSync, writeSync, closeSync, unlinkSync, mkdirSync, statSync, createReadStream } from 'node:fs';
import { resolve, sep, dirname, join } from 'node:path';
import { writeTx } from '../db.mjs';
import { newUid } from './codec.mjs';
import { AppError } from '../errors.mjs';
import { removeThumbCache } from './attachments.mjs';

export const CONV_TYPES = Object.freeze(['dm', 'group', 'notify', 'assistant']);
export const MSG_KINDS = Object.freeze(['text', 'image', 'file', 'voice', 'card', 'system']);
export const UNREAD_CAP = 99;
export const CHAT_FILE_DIR = 'chat';
// 搜索：FTS5 trigram 至少要 3 个字符；更短的用 LIKE，只扫该用户可见范围内最近 LIKE_SCAN_MAX 条。
export const LIKE_SCAN_MAX = 5000;

const conflict = (code, message) => new AppError(409, code, message);

export function createChatStore({ db, dataDir, now = Date.now }) {
  const root = resolve(dataDir);
  const tx = (fn) => (db.isTransaction ? fn() : writeTx(db, fn));
  const ftsOn = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'nweb_chat_fts'`).get());

  // ---- 会话 ----

  const CONV_COLS = 'c.id, c.uid, c.type, c.title, c.creator_id, c.unique_key, c.last_seq, c.last_msg_id, c.created_ms, c.updated_ms, c.agent_read_seq, c.icon, c.icon_color, c.title_source, c.icon_source, c.agent_bot';
  const getConv = (uid) => db.prepare(`SELECT ${CONV_COLS} FROM nweb_chat_conv c WHERE c.uid = ?`).get(uid) ?? null;
  const getConvById = (id) => db.prepare(`SELECT ${CONV_COLS} FROM nweb_chat_conv c WHERE c.id = ?`).get(id) ?? null;

  // 活跃成员身份（退出 / 被移出的是 null）。
  const member = (convId, userId) => db.prepare(`SELECT * FROM nweb_chat_member WHERE conv_id = ? AND user_id = ? AND left_ms IS NULL`).get(convId, userId) ?? null;

  // 会话的活跃成员 + 用户信息（显示名、头像、是否停用）。
  const members = (convId) => db.prepare(`SELECT m.user_id, m.role, m.joined_ms, m.muted, m.last_read_seq, u.username, u.nickname, u.avatar_url, u.row_status
      FROM nweb_chat_member m LEFT JOIN user u ON u.id = m.user_id WHERE m.conv_id = ? AND m.left_ms IS NULL ORDER BY m.joined_ms, m.user_id`).all(convId);

  // 一批会话的活跃成员（列表的头像摘要），Map<convId, rows[]>；每个会话最多 maxPer 个（群头像只要前几个）。
  function membersFor(convIds, maxPer = 5) {
    const out = new Map();
    if (convIds.length === 0) return out;
    const marks = convIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT * FROM (
        SELECT m.conv_id, m.user_id, m.last_read_seq, u.username, u.nickname, u.avatar_url, u.row_status,
               row_number() OVER (PARTITION BY m.conv_id ORDER BY m.joined_ms, m.user_id) AS rn,
               count(*) OVER (PARTITION BY m.conv_id) AS total
        FROM nweb_chat_member m LEFT JOIN user u ON u.id = m.user_id
        WHERE m.conv_id IN (${marks}) AND m.left_ms IS NULL) WHERE rn <= ?`).all(...convIds, maxPer + 1);
    for (const r of rows) {
      if (!out.has(r.conv_id)) out.set(r.conv_id, []);
      out.get(r.conv_id).push(r);
    }
    return out;
  }

  function insertMemberInTx(convId, userId, role, seq, t) {
    const prev = db.prepare('SELECT left_ms FROM nweb_chat_member WHERE conv_id = ? AND user_id = ?').get(convId, userId);
    if (prev && prev.left_ms === null) return false;
    if (prev) {
      // 重新加入：从现在起的消息才看得到；之前的已读、清空位置一并重置。
      db.prepare(`UPDATE nweb_chat_member SET role = ?, joined_ms = ?, joined_seq = ?, left_ms = NULL, muted = 0, last_read_seq = ?, marked_unread = 0,
                  hidden = 0, clear_seq = ?, activity_ms = ? WHERE conv_id = ? AND user_id = ?`).run(role, t, seq, seq, seq, t, convId, userId);
    } else {
      db.prepare(`INSERT INTO nweb_chat_member (conv_id, user_id, role, joined_ms, joined_seq, last_read_seq, clear_seq, activity_ms)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(convId, userId, role, t, seq, seq, seq, t);
    }
    return true;
  }

  // 每人一个的通知会话 / 家庭助手会话：没有就建（并发安全：unique_key 唯一 + ON CONFLICT）。
  function ensureSingleton(userId, type) {
    const key = `${type}:${userId}`;
    const found = db.prepare(`SELECT ${CONV_COLS} FROM nweb_chat_conv c WHERE c.unique_key = ?`).get(key);
    if (found && member(found.id, userId)) return found;
    return tx(() => {
      const t = now();
      db.prepare(`INSERT INTO nweb_chat_conv (uid, type, title, creator_id, unique_key, last_seq, created_ms, updated_ms)
                  VALUES (?, ?, NULL, NULL, ?, 0, ?, ?) ON CONFLICT (unique_key) DO NOTHING`).run(newUid(), type, key, t, t);
      const c = db.prepare(`SELECT ${CONV_COLS} FROM nweb_chat_conv c WHERE c.unique_key = ?`).get(key);
      const prev = db.prepare('SELECT 1 FROM nweb_chat_member WHERE conv_id = ? AND user_id = ?').get(c.id, userId);
      if (!prev) insertMemberInTx(c.id, userId, 'owner', 0, t);
      else db.prepare('UPDATE nweb_chat_member SET left_ms = NULL WHERE conv_id = ? AND user_id = ?').run(c.id, userId);
      return c;
    });
  }

  // ---- 助手会话（第二轮：每人多个，unique_key = NULL，creator_id = 主人）----
  // 多 bot（docs/18b，v52）：agent_bot = NULL 是主助手（NWEB_ASSISTANT_AGENT，现在是 sora）的会话；非 NULL 是第二个 bot（项目会话 = PM）的。
  // bots（可选的过滤）= { primary: 主助手的会话算不算, extra: [其他 bot 的标识…] }；不给 = 不过滤（同多 bot 之前）。
  const botClause = (alias, bots) => {
    if (!bots) return { sql: '1', args: [] };
    const extra = [...new Set(bots.extra ?? [])];
    const inList = extra.length ? `${alias}.agent_bot IN (${extra.map(() => '?').join(',')})` : null;
    if (bots.primary && inList) return { sql: `(${alias}.agent_bot IS NULL OR ${inList})`, args: extra };
    if (bots.primary) return { sql: `${alias}.agent_bot IS NULL`, args: [] };
    if (inList) return { sql: inList, args: extra };
    return { sql: '0', args: [] };
  };
  // bot：只数这个 bot 的（null = 主助手）；undefined = 全部助手会话（多 bot 之前的口径）。
  const assistantCount = (userId, bot) => {
    const only = bot === undefined ? '' : 'AND c.agent_bot IS ?';
    return db.prepare(`SELECT count(*) AS n FROM nweb_chat_conv c JOIN nweb_chat_member m ON m.conv_id = c.id AND m.user_id = ? AND m.left_ms IS NULL
      WHERE c.type = 'assistant' AND c.creator_id = ? ${only}`).get(userId, userId, ...(bot === undefined ? [] : [bot])).n;
  };

  // 新建一个助手会话；超过 max 个抛 409 assistant_limit（数和插在同一个写事务里）。bot：null = 主助手；其他 = 那个 bot 的（上限分开数）。
  function createAssistant(userId, title, max, label = '助手', source = 'auto', bot = null) {
    return tx(() => {
      if (assistantCount(userId, bot) >= max) throw conflict('assistant_limit', `${label}会话最多 ${max} 个，请先删掉不用的`);
      const t = now();
      const uid = newUid();
      db.prepare(`INSERT INTO nweb_chat_conv (uid, type, title, creator_id, unique_key, last_seq, created_ms, updated_ms, title_source, agent_bot)
                  VALUES (?, 'assistant', ?, ?, NULL, 0, ?, ?, ?, ?)`).run(uid, title, userId, t, t, title === null ? 'auto' : source, bot);
      const c = getConv(uid);
      insertMemberInTx(c.id, userId, 'owner', 0, t);
      return c;
    });
  }

  // 真正删除一个会话（助手会话「删除」时用：只有一个人，删了就清干净）：消息、全文索引、已听、对自己删除、文件行与文件、成员、会话。
  function purgeConv(convId) {
    const files = db.prepare('SELECT id, reference FROM nweb_chat_file WHERE conv_id = ?').all(convId);
    tx(() => {
      const ids = 'SELECT id FROM nweb_chat_msg WHERE conv_id = ?';
      if (ftsOn) db.prepare(`DELETE FROM nweb_chat_fts WHERE rowid IN (${ids})`).run(convId);
      db.prepare(`DELETE FROM nweb_chat_heard WHERE msg_id IN (${ids})`).run(convId);
      db.prepare(`DELETE FROM nweb_chat_hidden WHERE msg_id IN (${ids})`).run(convId);
      db.prepare('DELETE FROM nweb_chat_msg WHERE conv_id = ?').run(convId);
      db.prepare('DELETE FROM nweb_chat_file WHERE conv_id = ?').run(convId);
      db.prepare('DELETE FROM nweb_chat_member WHERE conv_id = ?').run(convId);
      db.prepare('DELETE FROM nweb_chat_conv WHERE id = ?').run(convId);
    });
    removeFiles(files);
    return files.length;
  }

  // 两人之间已有的单聊（不建）。
  const findDm = (userId, peerId) => {
    const [a, b] = userId < peerId ? [userId, peerId] : [peerId, userId];
    return db.prepare(`SELECT ${CONV_COLS} FROM nweb_chat_conv c WHERE c.unique_key = ?`).get(`dm:${a}:${b}`) ?? null;
  };

  // 两人之间唯一的单聊（unique_key = dm:<小 id>:<大 id>）。已有就返回（并把本人这边的「已删除」去掉：重新出现在列表里）。
  function findOrCreateDm(userId, peerId) {
    const [a, b] = userId < peerId ? [userId, peerId] : [peerId, userId];
    const key = `dm:${a}:${b}`;
    return tx(() => {
      const t = now();
      const r = db.prepare(`INSERT INTO nweb_chat_conv (uid, type, title, creator_id, unique_key, last_seq, created_ms, updated_ms)
                  VALUES (?, 'dm', NULL, ?, ?, 0, ?, ?) ON CONFLICT (unique_key) DO NOTHING`).run(newUid(), userId, key, t, t);
      const c = db.prepare(`SELECT ${CONV_COLS} FROM nweb_chat_conv c WHERE c.unique_key = ?`).get(key);
      const created = r.changes > 0;
      if (created) {
        insertMemberInTx(c.id, a, 'member', 0, t);
        insertMemberInTx(c.id, b, 'member', 0, t);
      } else {
        db.prepare('UPDATE nweb_chat_member SET hidden = 0 WHERE conv_id = ? AND user_id = ?').run(c.id, userId);
      }
      return { conv: c, created };
    });
  }

  function createGroup(creatorId, userIds, title) {
    return tx(() => {
      const t = now();
      const uid = newUid();
      db.prepare(`INSERT INTO nweb_chat_conv (uid, type, title, creator_id, unique_key, last_seq, created_ms, updated_ms)
                  VALUES (?, 'group', ?, ?, NULL, 0, ?, ?)`).run(uid, title, creatorId, t, t);
      const c = getConv(uid);
      insertMemberInTx(c.id, creatorId, 'owner', 0, t);
      for (const u of userIds) insertMemberInTx(c.id, u, 'member', 0, t);
      return c;
    });
  }

  function setTitle(convId, title, source = null) {
    tx(() => db.prepare(`UPDATE nweb_chat_conv SET title = ?, updated_ms = ?,
      title_source = CASE WHEN type = 'assistant' AND ? IS NOT NULL THEN ? ELSE title_source END WHERE id = ?`)
      .run(title, now(), source, source, convId));
  }

  function setSessionMeta(convId, patch, { source, once = false }) {
    return tx(() => {
      const row = getConvById(convId);
      if (!row || row.type !== 'assistant') return false;
      const title = Object.hasOwn(patch, 'title') && (!once || !['user', 'agent'].includes(row.title_source));
      const icon = Object.hasOwn(patch, 'icon') && (!once || !['user', 'agent'].includes(row.icon_source));
      if (!title && !icon) return false;
      db.prepare(`UPDATE nweb_chat_conv SET title = ?, title_source = ?, icon = ?, icon_color = ?, icon_source = ?, updated_ms = ? WHERE id = ?`)
        .run(title ? patch.title : row.title, title ? (patch.title === null && source === 'user' ? 'auto' : source) : row.title_source,
          icon ? patch.icon?.name ?? null : row.icon, icon ? patch.icon?.color ?? null : row.icon_color,
          icon ? (patch.icon === null ? 'none' : source) : row.icon_source, now(), convId);
      return true;
    });
  }

  const activeCount = (convId) => db.prepare('SELECT count(*) AS n FROM nweb_chat_member WHERE conv_id = ? AND left_ms IS NULL').get(convId).n;

  // 加成员（在调用方事务里或自己开）。返回真正新加的 user id。
  function addMembers(convId, userIds) {
    return tx(() => {
      const t = now();
      const seq = getConvById(convId).last_seq;
      return userIds.filter((u) => insertMemberInTx(convId, u, 'member', seq, t));
    });
  }

  // 退出 / 移出。群主走了：最早加入的人接任。返回 { newOwnerId | null }。
  function removeMember(convId, userId) {
    return tx(() => {
      const m = member(convId, userId);
      if (!m) return { removed: false, newOwnerId: null };
      db.prepare(`UPDATE nweb_chat_member SET left_ms = ?, role = 'member' WHERE conv_id = ? AND user_id = ?`).run(now(), convId, userId);
      let newOwnerId = null;
      if (m.role === 'owner') {
        const next = db.prepare(`SELECT user_id FROM nweb_chat_member WHERE conv_id = ? AND left_ms IS NULL ORDER BY joined_ms, user_id LIMIT 1`).get(convId);
        if (next) {
          db.prepare(`UPDATE nweb_chat_member SET role = 'owner' WHERE conv_id = ? AND user_id = ?`).run(convId, next.user_id);
          newOwnerId = next.user_id;
        }
      }
      return { removed: true, newOwnerId };
    });
  }

  const setMuted = (convId, userId, muted) => tx(() => db.prepare('UPDATE nweb_chat_member SET muted = ? WHERE conv_id = ? AND user_id = ? AND left_ms IS NULL').run(muted ? 1 : 0, convId, userId));

  // 已读位置只前进不后退，最多到会话的 last_seq。返回新的已读位置。清掉「标为未读」。
  function markRead(convId, userId, seq) {
    return tx(() => {
      const c = getConvById(convId);
      const target = Math.min(Math.max(0, seq), c.last_seq);
      db.prepare(`UPDATE nweb_chat_member SET last_read_seq = max(last_read_seq, ?), marked_unread = 0 WHERE conv_id = ? AND user_id = ? AND left_ms IS NULL`)
        .run(target, convId, userId);
      return member(convId, userId)?.last_read_seq ?? 0;
    });
  }

  const markUnread = (convId, userId) => tx(() => db.prepare('UPDATE nweb_chat_member SET marked_unread = 1 WHERE conv_id = ? AND user_id = ? AND left_ms IS NULL').run(convId, userId));

  // 对自己删除会话：从列表消失、已有消息对自己不再可见、标为已读；之后有新消息时重新出现（insertMessage 里 hidden = 0）。
  function hideConv(convId, userId) {
    tx(() => {
      const c = getConvById(convId);
      db.prepare(`UPDATE nweb_chat_member SET hidden = 1, clear_seq = ?, last_read_seq = max(last_read_seq, ?), marked_unread = 0
                  WHERE conv_id = ? AND user_id = ? AND left_ms IS NULL`).run(c.last_seq, c.last_seq, convId, userId);
    });
  }

  // 未读条数（封顶）：别人发的、非系统消息、没撤回、看得到的。
  const UNREAD_SUB = (m) => `(SELECT count(*) FROM (SELECT 1 FROM nweb_chat_msg x WHERE x.conv_id = ${m}.conv_id
      AND x.seq > max(${m}.last_read_seq, ${m}.clear_seq, ${m}.joined_seq)
      AND (x.sender_id IS NULL OR x.sender_id != ${m}.user_id) AND x.kind != 'system' AND x.recalled_ms IS NULL
      AND NOT EXISTS (SELECT 1 FROM nweb_chat_hidden h WHERE h.user_id = ${m}.user_id AND h.msg_id = x.id) LIMIT ${UNREAD_CAP + 1}))`;

  // 单个会话 + 本人成员信息（同 listPeople / listAssistants 一行的形状）；不是活跃成员 → null。
  function convForUser(uid, userId) {
    return db.prepare(`SELECT ${CONV_COLS}, m.muted, m.last_read_seq, m.marked_unread, m.joined_seq, m.clear_seq, m.role AS my_role, m.activity_ms, m.hidden,
                              ${UNREAD_SUB('m')} AS unread_n
                       FROM nweb_chat_member m JOIN nweb_chat_conv c ON c.id = m.conv_id
                       WHERE c.uid = ? AND m.user_id = ? AND m.left_ms IS NULL`).get(uid, userId) ?? null;
  }

  // 有未读的会话数（封顶），给角标和 SSE 的 unread 事件。types：只数这几种会话（不给 = 全部）。
  // bots（多 bot，可选）：助手会话只数这几个 bot 的（形状同 botClause）；不给 = 不按 bot 过滤。
  function unreadConvCount(userId, types = null, bots = null) {
    let typeSql = types ? `AND m.conv_id IN (SELECT id FROM nweb_chat_conv WHERE type IN (${types.map(() => '?').join(',')}))` : '';
    const args = [...(types ?? [])];
    if (bots && (!types || types.includes('assistant'))) {
      const bc = botClause('b', bots);
      typeSql += ` AND m.conv_id NOT IN (SELECT b.id FROM nweb_chat_conv b WHERE b.type = 'assistant' AND NOT ${bc.sql})`;
      args.push(...bc.args);
    }
    const n = db.prepare(`SELECT count(*) AS n FROM (SELECT 1 FROM nweb_chat_member m WHERE m.user_id = ? AND m.left_ms IS NULL AND m.hidden = 0 ${typeSql}
                AND (m.marked_unread = 1 OR ${UNREAD_SUB('m')} > 0) LIMIT ${UNREAD_CAP + 1})`).get(userId, ...args).n;
    return { count: Math.min(n, UNREAD_CAP), more: n > UNREAD_CAP };
  }

  const ROW_COLS = `${CONV_COLS}, m.muted, m.last_read_seq, m.marked_unread, m.joined_seq, m.clear_seq, m.role AS my_role, m.activity_ms, m.hidden`;

  // 「Agent」这一块的助手会话（最近活动倒序；游标 = activity_ms.id）。通知会话由 service 固定放在第一页最前。
  // bots（多 bot，可选）：只列这几个 bot 的（形状同 botClause）。
  function listAssistants(userId, { cursor = null, limit = 30, unread = false, bots = null } = {}) {
    const bc = botClause('c', bots);
    const args = [userId, ...bc.args];
    let cur = `AND ${bc.sql} ` + (unread ? `AND (m.marked_unread = 1 OR ${UNREAD_SUB('m')} > 0) ` : '');
    if (cursor) { cur += 'AND (m.activity_ms < ? OR (m.activity_ms = ? AND c.id < ?))'; args.push(cursor.ms, cursor.ms, cursor.id); }
    const rows = db.prepare(`SELECT ${ROW_COLS}, ${UNREAD_SUB('m')} AS unread_n FROM nweb_chat_member m JOIN nweb_chat_conv c ON c.id = m.conv_id
        WHERE m.user_id = ? AND m.left_ms IS NULL AND c.type = 'assistant' ${cur}
        ORDER BY m.activity_ms DESC, c.id DESC LIMIT ?`).all(...args, limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit);
    return { rows: page, next: more ? `${page.at(-1).activity_ms}.${page.at(-1).id}` : null };
  }

  // 「人」这一块（05 §17.2）：
  //   A 段：有（对我可见的）消息的单聊 + 我在的群聊（群聊没被我删除），按最近活动倒序；游标 a.<activity_ms>.<conv id>
  //   B 段：还没有消息的单聊——启用中的其他用户里和我还没有单聊会话的（虚拟行，不建记录），加上已有会话但对我没有可见消息的
  //         （包括对方已停用的），按显示名（小写）再按用户 id 排；游标 b.<base64url(名字)>.<用户 id>
  // 返回 { items: [{ bucket:'a', row } | { bucket:'b', peer:{id, username, nickname, avatar_url, row_status}, row|null }], next }。
  // unread（0.6.0）：A 段只要有未读的；B 段（没有可见消息的单聊、虚拟行）整段不给。
  function listPeople(userId, { cursor = null, limit = 30, unread = false } = {}) {
    const out = [];
    let lastA = null;
    let lastB = null;
    if (unread && cursor?.bucket === 'b') return { items: [], next: null };
    if (!cursor || cursor.bucket === 'a') {
      const args = [userId];
      let cur = unread ? `AND (m.marked_unread = 1 OR ${UNREAD_SUB('m')} > 0) ` : '';
      if (cursor) { cur += 'AND (m.activity_ms < ? OR (m.activity_ms = ? AND c.id < ?))'; args.push(cursor.ms, cursor.ms, cursor.id); }
      const rows = db.prepare(`SELECT ${ROW_COLS}, ${UNREAD_SUB('m')} AS unread_n FROM nweb_chat_member m JOIN nweb_chat_conv c ON c.id = m.conv_id
          WHERE m.user_id = ? AND m.left_ms IS NULL AND ((c.type = 'group' AND m.hidden = 0) OR (c.type = 'dm' AND c.last_seq > max(m.clear_seq, m.joined_seq))) ${cur}
          ORDER BY m.activity_ms DESC, c.id DESC LIMIT ?`).all(...args, limit + 1);
      for (const r of rows.slice(0, limit)) { out.push({ bucket: 'a', row: r }); lastA = r; }
      if (rows.length > limit) return { items: out, next: `a.${lastA.activity_ms}.${lastA.id}` };
      if (unread) return { items: out, next: null };
    }
    const need = limit - out.length;
    const args = [userId, userId, userId, userId, userId];
    let cur = '';
    if (cursor?.bucket === 'b') { cur = 'WHERE (name_key > ? OR (name_key = ? AND peer_id > ?))'; args.push(cursor.name, cursor.name, cursor.id); }
    const rows = db.prepare(`SELECT * FROM (
        SELECT u.id AS peer_id, u.username, u.nickname, u.avatar_url, u.row_status, lower(coalesce(nullif(u.nickname, ''), u.username)) AS name_key, c.uid AS conv_uid
        FROM user u
        LEFT JOIN nweb_chat_conv c ON c.unique_key = ('dm:' || min(u.id, CAST(? AS INTEGER)) || ':' || max(u.id, CAST(? AS INTEGER)))
        LEFT JOIN nweb_chat_member m ON m.conv_id = c.id AND m.user_id = ?
        WHERE u.id != ? AND ((SELECT count(*) FROM nweb_isolated_user WHERE user_id = ?) = (SELECT count(*) FROM nweb_isolated_user WHERE user_id = u.id)) AND ((c.id IS NULL AND u.row_status = 'NORMAL') OR (c.id IS NOT NULL AND m.left_ms IS NULL AND c.last_seq <= max(m.clear_seq, m.joined_seq)))
      ) ${cur} ORDER BY name_key, peer_id LIMIT ?`).all(...args, need + 1);
    // A 段正好填满这一页：B 段还有就给一个「从 B 段开头」的游标（名字为空 + id 0）。
    if (need === 0) return { items: out, next: rows.length ? 'b..0' : null };
    for (const r of rows.slice(0, need)) {
      out.push({ bucket: 'b', peer: { id: r.peer_id, username: r.username, nickname: r.nickname, avatar_url: r.avatar_url, row_status: r.row_status }, row: r.conv_uid ? convForUser(r.conv_uid, userId) : null });
      lastB = r;
    }
    const next = rows.length > need ? `b.${Buffer.from(lastB.name_key).toString('base64url')}.${lastB.peer_id}` : null;
    return { items: out, next };
  }

  // 两人共同所在的群（资料页）。
  const commonGroups = (userId, otherId) => db.prepare(`SELECT c.uid, c.title, (SELECT count(*) FROM nweb_chat_member x WHERE x.conv_id = c.id AND x.left_ms IS NULL) AS n
      FROM nweb_chat_conv c JOIN nweb_chat_member a ON a.conv_id = c.id AND a.user_id = ? AND a.left_ms IS NULL
      JOIN nweb_chat_member b ON b.conv_id = c.id AND b.user_id = ? AND b.left_ms IS NULL
      WHERE c.type = 'group' ORDER BY a.activity_ms DESC LIMIT 100`).all(userId, otherId);

  // ---- 消息 ----

  const MSG_COLS = `x.id, x.uid, x.conv_id, x.seq, x.sender_type, x.sender_id, x.kind, x.body, x.reply_to_id, x.file_id, x.card, x.voice_ms, x.waveform,
                    x.transcript, x.client_id, x.edit_count, x.edited_ms, x.recalled_ms, x.created_ms, x.meta,
                    x.stt_state, x.stt_lang, x.stt_ms, x.stt_attempts, x.stt_next_ms, x.stt_error, x.effect_kind, x.effect_name`;
  const getMsg = (convId, uid) => db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.conv_id = ? AND x.uid = ?`).get(convId, uid) ?? null;
  const getMsgById = (id) => db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.id = ?`).get(id) ?? null;
  const ftsText = (r) => [r.body, r.card ? (() => { try { const c = JSON.parse(r.card); return [c.title, c.body].filter(Boolean).join(' '); } catch { return ''; } })() : '', r.transcript]
    .filter(Boolean).join('\n');
  function ftsPut(id) {
    if (!ftsOn) return;
    const r = getMsgById(id);
    db.prepare('DELETE FROM nweb_chat_fts WHERE rowid = ?').run(id);
    const text = r && !r.recalled_ms && r.kind !== 'system' ? ftsText(r) : '';
    if (text) db.prepare('INSERT INTO nweb_chat_fts (rowid, body) VALUES (?, ?)').run(id, text);
  }

  // 对本人「看得到」的条件（别名 x = 消息，m = 本人的成员行）。
  const VISIBLE = `x.seq > max(m.joined_seq, m.clear_seq) AND NOT EXISTS (SELECT 1 FROM nweb_chat_hidden h WHERE h.user_id = m.user_id AND h.msg_id = x.id)`;

  function recentText(convId, ownerId) {
    return db.prepare(`SELECT x.body FROM nweb_chat_msg x JOIN nweb_chat_member m
      ON m.conv_id = x.conv_id AND m.user_id = ? AND m.left_ms IS NULL
      WHERE x.conv_id = ? AND ${VISIBLE} AND x.kind = 'text' AND x.body IS NOT NULL AND x.recalled_ms IS NULL
      AND NOT (coalesce(x.effect_kind, '') = 'bubble' AND coalesce(x.effect_name, '') = 'invisible')
      ORDER BY x.seq DESC LIMIT 10`).all(ownerId, convId).reverse().map(r => r.body);
  }

  function visibleTo(msgRow, m) {
    if (!m || msgRow.seq <= Math.max(m.joined_seq, m.clear_seq)) return false;
    return !db.prepare('SELECT 1 FROM nweb_chat_hidden WHERE user_id = ? AND msg_id = ?').get(m.user_id, msgRow.id);
  }

  // 发消息（含系统消息、助手消息）。在一个写事务里：幂等检查 → 分配 seq → 插行 → 绑定附件 → 所有成员 hidden = 0 并更新最近活动 → 全文索引。
  // 返回 { msg, created }；同一 sender + clientId 已经发过 → 原样返回那一条（created = false）。
  function insertMessage(convId, { senderType, senderId = null, kind, body = null, replyToId = null, fileId = null, card = null, voiceMs = null, waveform = null, transcript = null, clientId = null, meta = null, sttState = null, sttError = null, effect = null }) {
    return tx(() => {
      if (clientId) {
        // 用户发的：同一个 sender 的 clientId 唯一（部分唯一索引兜底）；系统发的（入站通知）：同一个会话里唯一。
        const dup = senderId !== null
          ? db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.sender_id = ? AND x.client_id = ?`).get(senderId, clientId)
          : db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.conv_id = ? AND x.sender_id IS NULL AND x.client_id = ?`).get(convId, clientId);
        if (dup) {
          if (dup.conv_id !== convId) throw conflict('client_id_reused', '这个 clientId 已经用在别的会话里了');
          return { msg: dup, created: false };
        }
      }
      const t = now();
      const { last_seq: seq } = db.prepare('UPDATE nweb_chat_conv SET last_seq = last_seq + 1, updated_ms = ? WHERE id = ? RETURNING last_seq').get(t, convId);
      const uid = newUid();
      // stt_*（v44）：语音消息入库时就定好转写状态（同一个事务里：进程在这之后退出，重启也能按 pending 续跑）。
      // effect_*（v45）：消息效果 {kind, name}（service 已校验）。
      const r = db.prepare(`INSERT INTO nweb_chat_msg (uid, conv_id, seq, sender_type, sender_id, kind, body, reply_to_id, file_id, card, voice_ms, waveform, transcript, client_id, created_ms, meta,
                    stt_state, stt_ms, stt_next_ms, stt_error, effect_kind, effect_name)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(uid, convId, seq, senderType, senderId, kind, body, replyToId, fileId, card, voiceMs, waveform, transcript, clientId, t, meta,
          sttState, sttState ? t : null, sttState === 'pending' ? t : null, sttError, effect?.kind ?? null, effect?.name ?? null);
      const id = Number(r.lastInsertRowid);
      db.prepare('UPDATE nweb_chat_conv SET last_msg_id = ? WHERE id = ?').run(id, convId);
      if (fileId !== null) {
        const f = db.prepare('UPDATE nweb_chat_file SET msg_id = ? WHERE id = ? AND msg_id IS NULL AND conv_id = ?').run(id, fileId, convId);
        if (f.changes !== 1) throw new AppError(400, 'bad_file', '这个文件不能用（不是这个会话里刚传的，或者已经发过了）');
      }
      db.prepare('UPDATE nweb_chat_member SET hidden = 0, activity_ms = ? WHERE conv_id = ? AND left_ms IS NULL').run(t, convId);
      // 发送者自己发的消息自动算已读到这里。
      if (senderId !== null) db.prepare('UPDATE nweb_chat_member SET last_read_seq = max(last_read_seq, ?), marked_unread = 0 WHERE conv_id = ? AND user_id = ?').run(seq, convId, senderId);
      ftsPut(id);
      return { msg: getMsgById(id), created: true };
    });
  }

  // 双向分页：before（取 seq < before 的最新 limit 条）/ after（取 seq > after 的最早 limit 条）/ 都没有 = 最新一页。
  // 返回按 seq 升序的行 + hasMoreBefore / hasMoreAfter。
  function listMessages(convId, m, { before = null, after = null, limit = 30 }) {
    const base = `SELECT ${MSG_COLS} FROM nweb_chat_msg x JOIN nweb_chat_member m ON m.conv_id = x.conv_id AND m.user_id = ?
                  WHERE x.conv_id = ? AND ${VISIBLE}`;
    let rows;
    if (after !== null) {
      rows = db.prepare(`${base} AND x.seq > ? ORDER BY x.seq ASC LIMIT ?`).all(m.user_id, convId, after, limit + 1);
      const more = rows.length > limit;
      rows = rows.slice(0, limit);
      const first = rows[0]?.seq ?? after + 1;
      const hasBefore = Boolean(db.prepare(`${base} AND x.seq < ? LIMIT 1`).get(m.user_id, convId, first));
      return { rows, hasMoreBefore: hasBefore, hasMoreAfter: more };
    }
    rows = before !== null
      ? db.prepare(`${base} AND x.seq < ? ORDER BY x.seq DESC LIMIT ?`).all(m.user_id, convId, before, limit + 1)
      : db.prepare(`${base} ORDER BY x.seq DESC LIMIT ?`).all(m.user_id, convId, limit + 1);
    const more = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
    const last = rows.at(-1)?.seq ?? (before ?? Number.MAX_SAFE_INTEGER) - 1;
    const hasAfter = before !== null && Boolean(db.prepare(`${base} AND x.seq > ? LIMIT 1`).get(m.user_id, convId, last));
    return { rows, hasMoreBefore: more, hasMoreAfter: hasAfter };
  }

  // Agent 通道的会话历史（0.5.0，05 §18.3）：按会话主人（ownerId）看得到的范围（主人清空 / 对自己删除的，bot 也拿不到），不含系统事件。
  // notifyOnly：通知会话只给 bot 自己发的和转给 bot 的（meta.toAgent）。before = seq 游标（取它之前的）；返回时间正序。
  function agentHistory(convId, ownerId, { before = null, limit = 50, notifyOnly = false } = {}) {
    const only = notifyOnly ? `AND (x.sender_type = 'assistant' OR (json_valid(x.meta) AND json_extract(x.meta, '$.toAgent') = 1))` : '';
    const cur = before !== null ? 'AND x.seq < ?' : '';
    const rows = db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x JOIN nweb_chat_member m ON m.conv_id = x.conv_id AND m.user_id = ?
        WHERE x.conv_id = ? AND ${VISIBLE} AND x.kind != 'system' ${only} ${cur} ORDER BY x.seq DESC LIMIT ?`)
      .all(ownerId, convId, ...(before !== null ? [before] : []), limit + 1);
    const more = rows.length > limit;
    const page = rows.slice(0, limit).reverse();
    return { rows: page, nextBefore: more ? page[0].seq : null };
  }

  // 本人在这个会话里看得到的最后一条（列表摘要），一批会话一条 SQL。Map<convId, row>。
  function lastVisibleFor(userId, convIds) {
    const out = new Map();
    if (convIds.length === 0) return out;
    const marks = convIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_member m JOIN nweb_chat_msg x ON x.id = (
        SELECT y.id FROM nweb_chat_msg y WHERE y.conv_id = m.conv_id AND y.seq > max(m.joined_seq, m.clear_seq)
          AND NOT EXISTS (SELECT 1 FROM nweb_chat_hidden h WHERE h.user_id = m.user_id AND h.msg_id = y.id)
        ORDER BY y.seq DESC LIMIT 1)
      WHERE m.user_id = ? AND m.conv_id IN (${marks})`).all(userId, ...convIds);
    for (const r of rows) out.set(r.conv_id, r);
    return out;
  }

  const getMsgByUid = (uid) => db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.uid = ?`).get(uid) ?? null;
  const findSystemClientId = (convId, clientId) => db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.conv_id = ? AND x.sender_id IS NULL AND x.client_id = ?`).get(convId, clientId) ?? null;
  const setMeta = (msgId, obj) => tx(() => db.prepare('UPDATE nweb_chat_msg SET meta = ? WHERE id = ?').run(JSON.stringify(obj), msgId));
  const findByClientId = (senderId, clientId) => db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.sender_id = ? AND x.client_id = ?`).get(senderId, clientId) ?? null;
  // 通知会话里某条消息之前最近的一张卡片（用户直接回复、没点「回复」时，转交给助手的上下文）。
  const lastCardBefore = (convId, seq) => db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.conv_id = ? AND x.seq < ? AND x.kind = 'card' AND x.recalled_ms IS NULL ORDER BY x.seq DESC LIMIT 1`).get(convId, seq) ?? null;

  const msgsByIds = (ids) => {
    const uniq = [...new Set(ids.filter((x) => x !== null && x !== undefined))];
    if (uniq.length === 0) return new Map();
    return new Map(db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_msg x WHERE x.id IN (${uniq.map(() => '?').join(',')})`).all(...uniq).map((r) => [r.id, r]));
  };

  function editMessage(msgId, body) {
    return tx(() => {
      db.prepare('UPDATE nweb_chat_msg SET body = ?, edit_count = edit_count + 1, edited_ms = ? WHERE id = ?').run(body, now(), msgId);
      ftsPut(msgId);
      return getMsgById(msgId);
    });
  }

  // 助手消息按钮（T-079）：存在 meta.buttons，其余 meta（workRef、collabRef、toAgent…）原样保留。buttons = null → 清除。
  const metaOf = (r) => { try { const m = r?.meta ? JSON.parse(r.meta) : null; return m && typeof m === 'object' && !Array.isArray(m) ? m : {}; } catch { return {}; } };
  const writeMeta = (msgId, m) => db.prepare('UPDATE nweb_chat_msg SET meta = ? WHERE id = ?').run(Object.keys(m).length ? JSON.stringify(m) : null, msgId);
  function setButtons(msgId, buttons) {
    return tx(() => {
      const m = metaOf(getMsgById(msgId));
      if (buttons === null) delete m.buttons; else m.buttons = buttons;
      writeMeta(msgId, m);
      return getMsgById(msgId);
    });
  }
  // 要猫条（T-360）：meta.treat = { fed }。自上一条本人发言以来这个会话里有没有已经要过一次（每件活最多要一次）。
  function treatSince(convId) {
    const row = db.prepare(`SELECT 1 AS x FROM nweb_chat_msg WHERE conv_id = ? AND sender_type = 'assistant' AND kind = 'text' AND recalled_ms IS NULL
      AND meta LIKE '%"treat"%' AND seq > COALESCE((SELECT MAX(seq) FROM nweb_chat_msg WHERE conv_id = ? AND sender_type = 'user'), 0) LIMIT 1`).get(convId, convId);
    return Boolean(row);
  }
  // 这条之后助手又说过正经话（不算喂后的开心回复、不算另一条要猫条）＝结果已经交了
  function assistantSaidAfter(convId, seq) {
    return Boolean(db.prepare(`SELECT 1 AS x FROM nweb_chat_msg WHERE conv_id = ? AND seq > ? AND sender_type = 'assistant' AND recalled_ms IS NULL
      AND (kind <> 'text' OR (COALESCE(meta, '') NOT LIKE '%"treat"%' AND COALESCE(meta, '') NOT LIKE '%"treatThanks"%')) LIMIT 1`).get(convId, seq));
  }
  function setTreat(msgId, treat) {
    return tx(() => {
      const m = metaOf(getMsgById(msgId));
      if (treat === null) delete m.treat; else m.treat = treat;
      writeMeta(msgId, m);
      return getMsgById(msgId);
    });
  }
  // 喂：同一个写事务里核对（有要猫条、还没喂）并置 fed，再跑 inTx（写那条开心回复）；并发的两次点击只有一次成功。→ { msg } | { error: 'gone' | 'fed' }
  function claimTreat(msgId, inTx = () => {}) {
    return tx(() => {
      const row = getMsgById(msgId);
      if (!row || row.recalled_ms !== null) return { error: 'gone' };
      const m = metaOf(row);
      if (!m.treat) return { error: 'gone' };
      if (m.treat.fed === true) return { error: 'fed', msg: row };
      m.treat = { ...m.treat, fed: true };
      writeMeta(msgId, m);
      const msg = getMsgById(msgId);
      inTx(msg);
      return { msg };
    });
  }
  // 点击：同一个写事务里核对并置 pending（active、没到期、panelId 对得上、按钮存在），成功后在同一事务里跑 inTx（入队 button_click）；
  // inTx 抛错整体回滚。→ { msg } | { error: 'gone' | 'expired' | 'bad_button' }。并发的两次点击只有一次成功。
  function claimButton(msgId, panelId, buttonId, nowMs, inTx = () => {}) {
    return tx(() => {
      const row = getMsgById(msgId);
      if (!row || row.recalled_ms !== null) return { error: 'gone' };
      const m = metaOf(row);
      const b = m.buttons;
      if (!b || b.id !== panelId || b.status !== 'active' || !(b.expiresAt > nowMs)) return { error: 'expired' };
      if (!b.rows.some((r) => r.some((x) => x.id === buttonId))) return { error: 'bad_button' };
      m.buttons = { ...b, status: 'pending', selected: [buttonId] };
      writeMeta(msgId, m);
      const msg = getMsgById(msgId);
      inTx(msg);
      return { msg };
    });
  }

  // 撤回（对所有人）：留占位行（seq 不空出来），清空正文、卡片、波形、转写；附件行和文件删掉。返回 { msg, files }（提交后删文件）。
  function recallMessage(msgId) {
    const files = [];
    const msg = tx(() => {
      const r = getMsgById(msgId);
      if (r.file_id !== null) {
        const f = db.prepare('SELECT id, reference FROM nweb_chat_file WHERE id = ?').get(r.file_id);
        if (f) files.push(f);
        db.prepare('DELETE FROM nweb_chat_file WHERE id = ?').run(r.file_id);
      }
      // 转写（v44）：文字、语言清空；排着队的改回 none（转写队列与重启续跑都不会再捡起它）。效果（v45）一并清空。
      db.prepare(`UPDATE nweb_chat_msg SET body = NULL, card = NULL, waveform = NULL, transcript = NULL, file_id = NULL, recalled_ms = ?, effect_kind = NULL, effect_name = NULL,
                    stt_lang = NULL, stt_next_ms = NULL, stt_state = CASE WHEN stt_state = 'pending' THEN 'none' ELSE stt_state END WHERE id = ?`).run(now(), msgId);
      db.prepare('DELETE FROM nweb_chat_heard WHERE msg_id = ?').run(msgId);
      ftsPut(msgId);
      return getMsgById(msgId);
    });
    removeFiles(files);
    return msg;
  }

  const hideMessage = (userId, msgId) => tx(() => db.prepare('INSERT INTO nweb_chat_hidden (user_id, msg_id) VALUES (?, ?) ON CONFLICT DO NOTHING').run(userId, msgId));

  // ---- 语音转文字（v44，05 §23）----
  // 状态只在 pending 时由转写队列推进（WHERE stt_state = 'pending'），撤回 / 删掉的消息改不动；返回更新后的行，改不动返回 null。
  function sttDone(msgId, text, lang) {
    return tx(() => {
      const r = db.prepare(`UPDATE nweb_chat_msg SET transcript = ?, stt_state = 'done', stt_lang = ?, stt_ms = ?, stt_attempts = stt_attempts + 1,
                              stt_next_ms = NULL, stt_error = NULL
                            WHERE id = ? AND kind = 'voice' AND recalled_ms IS NULL AND stt_state = 'pending'`).run(text, lang, now(), msgId);
      if (r.changes !== 1) return null;
      ftsPut(msgId);
      return getMsgById(msgId);
    });
  }
  // 一次失败：retryAt 给了 = 还能重试（留在 pending，下次的时间是 retryAt）；null = 不再重试（failed）。
  function sttFailed(msgId, error, retryAt = null) {
    return tx(() => {
      const r = db.prepare(`UPDATE nweb_chat_msg SET stt_state = ?, stt_next_ms = ?, stt_error = ?, stt_ms = ?, stt_attempts = stt_attempts + 1
                            WHERE id = ? AND kind = 'voice' AND recalled_ms IS NULL AND stt_state = 'pending'`)
        .run(retryAt === null ? 'failed' : 'pending', retryAt, error, now(), msgId);
      return r.changes === 1 ? getMsgById(msgId) : null;
    });
  }
  // 不调服务就结束（例如语音文件不见了）：直接记 failed / skipped，不计尝试次数。
  function sttGiveUp(msgId, state, error) {
    return tx(() => {
      const r = db.prepare(`UPDATE nweb_chat_msg SET stt_state = ?, stt_next_ms = NULL, stt_error = ?, stt_ms = ?
                            WHERE id = ? AND kind = 'voice' AND recalled_ms IS NULL AND stt_state = 'pending'`).run(state, error, now(), msgId);
      return r.changes === 1 ? getMsgById(msgId) : null;
    });
  }
  // 手动重试：none / failed / skipped（以及升级前的旧语音 NULL）→ pending，尝试次数清零。返回更新后的行；状态不允许（pending / done）返回 null。
  function sttRequeue(msgId) {
    return tx(() => {
      const t = now();
      const r = db.prepare(`UPDATE nweb_chat_msg SET stt_state = 'pending', stt_attempts = 0, stt_next_ms = ?, stt_error = NULL, stt_ms = ?
                            WHERE id = ? AND kind = 'voice' AND recalled_ms IS NULL AND (stt_state IS NULL OR stt_state IN ('none', 'failed', 'skipped'))`).run(t, t, msgId);
      return r.changes === 1 ? getMsgById(msgId) : null;
    });
  }
  // 重启续跑：排着队的（按下次可以尝试的时间）。
  const sttPending = (limit = 10_000) => db.prepare(`SELECT id, stt_next_ms FROM nweb_chat_msg WHERE stt_state = 'pending' ORDER BY stt_next_ms, id LIMIT ?`).all(limit);

  // ---- 语音「已听」 ----
  const markHeard = (msgId, userId) => tx(() => db.prepare('INSERT INTO nweb_chat_heard (msg_id, user_id, heard_ms) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(msgId, userId, now()).changes > 0);
  // 一批消息里：本人听过的、别人（不是发送者）听过的。
  function heardFor(msgIds, userId) {
    const mine = new Set();
    const byOthers = new Set();
    if (msgIds.length === 0) return { mine, byOthers };
    const marks = msgIds.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT h.msg_id, h.user_id, x.sender_id FROM nweb_chat_heard h JOIN nweb_chat_msg x ON x.id = h.msg_id WHERE h.msg_id IN (${marks})`).all(...msgIds)) {
      if (r.user_id === userId) mine.add(r.msg_id);
      else if (r.user_id !== r.sender_id) byOthers.add(r.msg_id);
    }
    return { mine, byOthers };
  }

  // 单聊里对方的已读位置（给发送者算「已读」）。
  const peerReadSeq = (convId, userId) => db.prepare('SELECT max(last_read_seq) AS s FROM nweb_chat_member WHERE conv_id = ? AND user_id != ? AND left_ms IS NULL').get(convId, userId)?.s ?? 0;

  // ---- 文件（图片、文件、语音）----
  // 存在 <数据目录>/chat/<年>/<月>/<uid>.<扩展名>（不用用户给的文件名，免得撞名和路径问题）；不进 Memos 的 attachment 表：
  // 归属是「会话」，只有会话的活跃成员能取（附件管理、动态里都看不到）。

  function resolveRef(reference) {
    if (typeof reference !== 'string' || !reference || reference.includes('\0') || reference.startsWith('/')) return null;
    const abs = resolve(root, reference);
    return abs.startsWith(root + sep) ? abs : null;
  }

  function createFile({ convId, uploaderId, kind, mime, filename, bytes, ext, width = null, height = null }) {
    const uid = newUid();
    const d = new Date(now());
    const ref = `${CHAT_FILE_DIR}/${d.getUTCFullYear()}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${uid}.${ext}`;
    const abs = resolveRef(ref);
    mkdirSync(dirname(abs), { recursive: true });
    const fd = openSync(abs, 'wx', 0o644);
    try { writeSync(fd, bytes); } finally { closeSync(fd); }
    try {
      tx(() => db.prepare(`INSERT INTO nweb_chat_file (uid, conv_id, uploader_id, kind, mime, filename, size, reference, width, height, msg_id, created_ms)
                  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`).run(uid, convId, uploaderId, kind, mime, filename, bytes.length, ref, width, height, now()));
    } catch (err) {
      try { unlinkSync(abs); } catch {}
      throw err;
    }
    return getFile(uid);
  }

  const getFile = (uid) => db.prepare('SELECT * FROM nweb_chat_file WHERE uid = ?').get(uid) ?? null;
  const filesByIds = (ids) => {
    const uniq = [...new Set(ids.filter((x) => x !== null && x !== undefined))];
    if (uniq.length === 0) return new Map();
    return new Map(db.prepare(`SELECT * FROM nweb_chat_file WHERE id IN (${uniq.map(() => '?').join(',')})`).all(...uniq).map((r) => [r.id, r]));
  };

  function removeFiles(rows) {
    for (const f of rows) {
      const abs = resolveRef(f.reference);
      if (abs) try { unlinkSync(abs); } catch {}
      removeThumbCache(root, `c${f.id}`);
    }
  }

  // 上传了但一直没发出去的文件：超过 maxAgeMs 删掉（上传时顺手清，不另开定时器）。
  function sweepUnbound(maxAgeMs) {
    const old = db.prepare('SELECT id, reference FROM nweb_chat_file WHERE msg_id IS NULL AND created_ms < ? LIMIT 100').all(now() - maxAgeMs);
    if (old.length === 0) return 0;
    tx(() => { for (const f of old) db.prepare('DELETE FROM nweb_chat_file WHERE id = ?').run(f.id); });
    removeFiles(old);
    return old.length;
  }

  function openFile(row) {
    const abs = resolveRef(row.reference);
    if (!abs) return null;
    let st;
    try { st = statSync(abs); } catch { return null; }
    if (!st.isFile()) return null;
    return { size: st.size, path: abs, mtimeMs: st.mtimeMs, read: (start, end) => createReadStream(abs, { start, end }) };
  }

  // ---- 搜索 ----
  // 会话名：群名、助手会话的标题（0.6.0；没有助手权限的人不搜）、单聊对方的显示名 / 用户名（LIKE，不区分 ASCII 大小写）。
  // 通知会话、没有标题的助手会话的名字在前端字典里，前端自己匹配。
  // bots（多 bot，可选）：助手会话只搜这几个 bot 的（形状同 botClause；给了就不看 assistant）。
  function searchConvs(userId, q, limit = 20, { assistant = true, bots = null } = {}) {
    const pat = `%${likeEscape(q)}%`;
    const bc = bots ? botClause('c', bots) : { sql: assistant ? '1' : '0', args: [] };
    return db.prepare(`SELECT c.uid, c.id FROM nweb_chat_member m JOIN nweb_chat_conv c ON c.id = m.conv_id
        WHERE m.user_id = ? AND m.left_ms IS NULL AND m.hidden = 0 AND (
          (c.type = 'group' AND c.title LIKE ? ESCAPE '\\') OR (c.type = 'assistant' AND ${bc.sql} AND c.title LIKE ? ESCAPE '\\')
          OR (c.type = 'dm' AND EXISTS (SELECT 1 FROM nweb_chat_member o JOIN user u ON u.id = o.user_id
               WHERE o.conv_id = c.id AND o.user_id != m.user_id AND (u.nickname LIKE ? ESCAPE '\\' OR u.username LIKE ? ESCAPE '\\'))))
        ORDER BY m.activity_ms DESC LIMIT ?`).all(userId, pat, ...bc.args, pat, pat, pat, limit);
  }

  // 消息正文（含卡片标题正文、语音转写）。只在本人看得到的消息里找；新的在前；游标 = 消息的整数 id（不对外：service 包一层）。
  // 3 个字符及以上且有 FTS5 → trigram 索引；否则 LIKE，只扫本人可见范围内最近 LIKE_SCAN_MAX 条（上限写在 05 §7）。
  function searchMessages(userId, q, { beforeId = null, limit = 20 } = {}) {
    const useFts = ftsOn && [...q].length >= 3;
    const cur = beforeId === null ? '' : 'AND x.id < ?';
    const curArgs = beforeId === null ? [] : [beforeId];
    let rows;
    if (useFts) {
      const match = `"${q.replace(/"/g, '""')}"`;
      rows = db.prepare(`SELECT ${MSG_COLS} FROM nweb_chat_fts f JOIN nweb_chat_msg x ON x.id = f.rowid
          JOIN nweb_chat_member m ON m.conv_id = x.conv_id AND m.user_id = ? AND m.left_ms IS NULL
          WHERE nweb_chat_fts MATCH ? AND x.recalled_ms IS NULL AND ${VISIBLE} ${cur}
          ORDER BY x.id DESC LIMIT ?`).all(userId, match, ...curArgs, limit + 1);
    } else {
      const pat = `%${likeEscape(q)}%`;
      rows = db.prepare(`SELECT * FROM (
            SELECT ${MSG_COLS} FROM nweb_chat_msg x JOIN nweb_chat_member m ON m.conv_id = x.conv_id AND m.user_id = ? AND m.left_ms IS NULL
            WHERE x.recalled_ms IS NULL AND x.kind != 'system' AND ${VISIBLE} ${cur} ORDER BY x.id DESC LIMIT ${LIKE_SCAN_MAX}) x
          WHERE x.body LIKE ? ESCAPE '\\' OR x.card LIKE ? ESCAPE '\\' OR x.transcript LIKE ? ESCAPE '\\'
          ORDER BY x.id DESC LIMIT ?`).all(userId, ...curArgs, pat, pat, pat, limit + 1);
    }
    const more = rows.length > limit;
    rows = rows.slice(0, limit);
    return { rows, nextBeforeId: more ? rows.at(-1).id : null, engine: useFts ? 'fts5' : 'like' };
  }

  // ---- 账户（只读）----
  // SSE 长连接要定期确认会话还有效、用户没被停用（停用时管理员接口会删掉该用户的全部会话）。
  const sessionAlive = (idHash, userId) => Boolean(db.prepare(`SELECT 1 FROM nweb_session s JOIN user u ON u.id = s.user_id
      WHERE s.id_hash = ? AND s.user_id = ? AND s.expires_at > ? AND u.row_status = 'NORMAL'`).get(idHash, userId, Math.floor(now() / 1000)));
  // 新建聊天时可选的人：所有启用的用户（不含自己）。
  const contacts = (exceptId) => db.prepare(`SELECT id, username, nickname, avatar_url FROM user WHERE row_status = 'NORMAL' AND id != ? AND ((SELECT count(*) FROM nweb_isolated_user WHERE user_id = ?) = (SELECT count(*) FROM nweb_isolated_user WHERE user_id = id)) ORDER BY lower(coalesce(nullif(nickname, ''), username)), id LIMIT 500`).all(exceptId, exceptId);
  const activeUserIds = () => db.prepare(`SELECT id FROM user WHERE row_status = 'NORMAL' AND id NOT IN (SELECT user_id FROM nweb_isolated_user) ORDER BY id`).all().map((r) => r.id);
  // viewerId 给了：只算和他同一侧的（隔离账号只能找隔离账号，家人只能找家人）；没给：只算家人。
  const activeUsersAmong = (ids, viewerId = null) => {
    if (ids.length === 0) return [];
    const side = viewerId === null ? { sql: 'id NOT IN (SELECT user_id FROM nweb_isolated_user)', args: [] }
      : { sql: '((SELECT count(*) FROM nweb_isolated_user WHERE user_id = ?) = (SELECT count(*) FROM nweb_isolated_user WHERE user_id = id))', args: [viewerId] };
    return db.prepare(`SELECT id FROM user WHERE row_status = 'NORMAL' AND ${side.sql} AND id IN (${ids.map(() => '?').join(',')})`).all(...side.args, ...ids).map((r) => r.id);
  };

  return {
    ftsOn, root,
    getConv, getConvById, member, members, membersFor, ensureSingleton, findOrCreateDm, findDm, assistantCount, createAssistant, purgeConv,
    listAssistants, listPeople, commonGroups, createGroup, setTitle, setSessionMeta, activeCount, addMembers, removeMember,
    setMuted, markRead, markUnread, hideConv, convForUser, unreadConvCount,
    getMsg, getMsgById, getMsgByUid, findSystemClientId, setMeta, msgsByIds, findByClientId, lastCardBefore, insertMessage, listMessages, lastVisibleFor, editMessage, tx, setButtons, claimButton, treatSince, assistantSaidAfter, setTreat, claimTreat, recallMessage, hideMessage, visibleTo,
    sttDone, sttFailed, sttGiveUp, sttRequeue, sttPending,
    markHeard, heardFor, peerReadSeq,
    createFile, getFile, filesByIds, sweepUnbound, openFile, removeFiles,
    searchConvs, searchMessages, agentHistory, recentText,
    sessionAlive, contacts, activeUserIds, activeUsersAmong,
  };
}

export const likeEscape = (s) => String(s).replace(/[\\%_]/g, (ch) => `\\${ch}`);
