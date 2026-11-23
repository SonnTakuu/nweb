// user 表（Memos 0.26.2 结构）。函数签名用 NWeb 的值：role 'admin'|'user'，disabled 布尔；和库里的
// ADMIN/USER（读时 HOST 也算管理员）、row_status NORMAL/ARCHIVED 的互换只在这里。
// 密码哈希只在 getAuth 里读出来，其他函数返回的对象里没有它。

import { writeTx } from '../db.mjs';
import { ROLE_TO_DB, roleFromDb, nowSec } from './codec.mjs';
import { AppError } from '../errors.mjs';
import { isolatedIds as cachedIds, invalidateIsolated } from './isolation.mjs';

const COLS = 'id, created_ts, updated_ts, row_status, username, role, nickname, avatar_url';

function view(r) {
  if (!r) return null;
  return {
    id: r.id,
    username: r.username,
    displayName: r.nickname || r.username,
    role: roleFromDb(r.role),
    disabled: r.row_status === 'ARCHIVED',
    avatarUrl: r.avatar_url || '',
    createdTs: r.created_ts,
    updatedTs: r.updated_ts,
  };
}

export function createUsers(db) {
  const count = () => db.prepare('SELECT count(*) AS n FROM user').get().n;

  const getById = (id) => view(db.prepare(`SELECT ${COLS} FROM user WHERE id = ?`).get(id));

  // 登录用：先按 Memos 的精确匹配；没有时再不区分大小写找，只有唯一一个才算（迁移来的旧库里可能有 Tom 和 tom 两个）。
  function getAuth(username) {
    let r = db.prepare(`SELECT ${COLS}, password_hash FROM user WHERE username = ?`).get(username);
    if (!r) {
      const rows = db.prepare(`SELECT ${COLS}, password_hash FROM user WHERE lower(username) = lower(?) LIMIT 2`).all(username);
      if (rows.length === 1) r = rows[0];
    }
    return r ? { ...view(r), passwordHash: r.password_hash } : null;
  }

  const listAll = () => db.prepare(`SELECT ${COLS} FROM user ORDER BY id`).all().map(view);

  const getPasswordHash = (id) => db.prepare('SELECT password_hash FROM user WHERE id = ?').get(id)?.password_hash ?? null;

  // 隔离账号（示例账号）：不出现在任何用户列表、资料页里；只有 listAll（命令行用）看得到。
  const NOT_ISO = 'id NOT IN (SELECT user_id FROM nweb_isolated_user)';
  const isolatedIds = () => cachedIds(db);
  const isIsolated = (id) => isolatedIds().has(id);
  const setIsolated = (id, on) => {
    if (on) db.prepare('INSERT OR IGNORE INTO nweb_isolated_user (user_id, created_ts) VALUES (?, ?)').run(id, nowSec());
    else db.prepare('DELETE FROM nweb_isolated_user WHERE user_id = ?').run(id);
    invalidateIsolated(db);
  };
  const list = () => db.prepare(`SELECT ${COLS} FROM user WHERE ${NOT_ISO} ORDER BY id`).all().map(view);

  // 启用状态的管理员人数（HOST 也算）。
  const activeAdminCount = () => db.prepare(`SELECT count(*) AS n FROM user WHERE role IN ('ADMIN','HOST') AND row_status = 'NORMAL'`).get().n;

  // 建用户。必须在调用方的写事务里调用（查重和插入在同一个事务里）。用户名查重不区分大小写（§4.1-14）。
  function insertInTx({ username, displayName, passwordHash, role }) {
    if (db.prepare('SELECT 1 FROM user WHERE lower(username) = lower(?)').get(username)) {
      throw new AppError(409, 'username_taken', '这个用户名已经有人用了');
    }
    const t = nowSec();
    const r = db.prepare(`INSERT INTO user (created_ts, updated_ts, row_status, username, role, nickname, password_hash)
                          VALUES (?, ?, 'NORMAL', ?, ?, ?, ?)`).run(t, t, username, ROLE_TO_DB[role], displayName, passwordHash);
    return Number(r.lastInsertRowid);
  }

  const create = (fields) => getById(writeTx(db, () => insertInTx(fields)));

  // 改显示名 / 角色 / 停用。changes 里没有的字段不动。规则检查（最后一个管理员等）放在事务里做，防并发。
  // 返回 { user, roleChanged, disabledChanged }。
  function update(id, { displayName, role, disabled }, { actorId } = {}) {
    return writeTx(db, () => {
      const cur = db.prepare(`SELECT ${COLS} FROM user WHERE id = ?`).get(id);
      if (!cur) throw new AppError(404, 'user_not_found', '没有这个用户');
      const before = view(cur);
      const nextRole = role ?? before.role;
      const nextDisabled = disabled ?? before.disabled;
      if (disabled === true && id === actorId) throw new AppError(400, 'cannot_disable_self', '不能停用自己的账号');
      const losesAdmin = before.role === 'admin' && !before.disabled && (nextRole !== 'admin' || nextDisabled);
      if (losesAdmin && activeAdminCount() <= 1) throw new AppError(400, 'last_admin', '至少要保留一个启用的管理员');
      const sets = [];
      const args = [];
      if (displayName !== undefined) { sets.push('nickname = ?'); args.push(displayName); }
      if (role !== undefined && role !== before.role) { sets.push('role = ?'); args.push(ROLE_TO_DB[role]); }
      if (disabled !== undefined && disabled !== before.disabled) { sets.push('row_status = ?'); args.push(disabled ? 'ARCHIVED' : 'NORMAL'); }
      if (sets.length) {
        sets.push('updated_ts = ?');
        args.push(nowSec());
        db.prepare(`UPDATE user SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
      }
      const user = view(db.prepare(`SELECT ${COLS} FROM user WHERE id = ?`).get(id));
      return { user, roleChanged: user.role !== before.role, disabledChanged: user.disabled !== before.disabled };
    });
  }

  // 用户主页（第三批）：按 id 或用户名（不区分大小写，唯一才算）找启用中的用户 → 公开的资料字段。
  function findProfile(idOrName) {
    let r = null;
    if (/^[1-9]\d{0,9}$/.test(idOrName)) r = db.prepare(`SELECT id FROM user WHERE id = ? AND row_status = 'NORMAL' AND ${NOT_ISO}`).get(Number(idOrName));
    else if (/^[A-Za-z0-9-]{1,32}$/.test(idOrName)) {
      const rows = db.prepare(`SELECT id FROM user WHERE lower(username) = lower(?) AND row_status = 'NORMAL' AND ${NOT_ISO} LIMIT 2`).all(idOrName);
      r = rows.length === 1 ? rows[0] : null;
    }
    return r ? getProfile(r.id) : null;
  }
  // 这个用户有没有公开、未归档、不是评论的动态（匿名看用户主页时，没有公开内容的用户当作不存在，免得被枚举）。
  const hasPublicPosts = (id) => Boolean(db.prepare(`SELECT 1 FROM memo m WHERE m.creator_id = ? AND m.visibility = 'PUBLIC' AND m.row_status = 'NORMAL'
      AND NOT EXISTS (SELECT 1 FROM memo_relation r WHERE r.memo_id = m.id AND r.type = 'COMMENT') LIMIT 1`).get(id));

  // 本人资料（第三批）：{ id, username, displayName, email, avatarUrl, description }。
  function getProfile(id) {
    const r = db.prepare('SELECT id, username, nickname, email, avatar_url, description FROM user WHERE id = ?').get(id);
    return r ? { id: r.id, username: r.username, displayName: r.nickname || r.username, email: r.email ?? '', avatarUrl: r.avatar_url || '', description: r.description ?? '' } : null;
  }
  // 改本人资料（第三批）：changes 已经校验过；username 查重不区分大小写（同建号，§4.1-14）。updated_ts 设成现在（同 0.26.2 UpdateUser）。
  function updateProfile(id, { username, displayName, email, avatarUrl, description }) {
    return writeTx(db, () => {
      if (username !== undefined && db.prepare('SELECT 1 FROM user WHERE lower(username) = lower(?) AND id != ?').get(username, id)) {
        throw new AppError(409, 'username_taken', '这个用户名已经有人用了');
      }
      const sets = [];
      const args = [];
      const put = (col, v) => { if (v !== undefined) { sets.push(`${col} = ?`); args.push(v); } };
      put('username', username); put('nickname', displayName); put('email', email); put('avatar_url', avatarUrl); put('description', description);
      if (sets.length) {
        sets.push('updated_ts = ?');
        args.push(nowSec());
        db.prepare(`UPDATE user SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
      }
      return getProfile(id);
    });
  }

  function setPasswordHash(id, hash) {
    return writeTx(db, () => db.prepare('UPDATE user SET password_hash = ?, updated_ts = ? WHERE id = ?').run(hash, nowSec(), id).changes > 0);
  }

  // @ 提醒用：按用户名（不区分大小写）找启用中的用户。同名（Tom / tom 并存的旧库）时都算。
  function findActiveByUsernames(names) {
    if (names.length === 0) return [];
    const marks = names.map(() => '?').join(',');
    return db.prepare(`SELECT ${COLS} FROM user WHERE lower(username) IN (${marks}) AND row_status = 'NORMAL'`)
      .all(...names.map((n) => String(n).toLowerCase())).map(view);
  }

  // 一批用户（收件箱里的发送者等），Map<id, user>。一条 SQL。
  function getMany(ids) {
    const uniq = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (uniq.length === 0) return new Map();
    const marks = uniq.map(() => '?').join(',');
    return new Map(db.prepare(`SELECT ${COLS} FROM user WHERE id IN (${marks})`).all(...uniq).map((r) => [r.id, view(r)]));
  }

  const isFamily = (id) => Boolean(db.prepare(`SELECT 1 FROM user WHERE id = ? AND role IN ('USER','ADMIN','HOST') AND row_status = 'NORMAL' AND ${NOT_ISO}`).get(id));

  return { isFamily, isolatedIds, isIsolated, setIsolated, listAll, count, getById, getAuth, getPasswordHash, list, activeAdminCount, insertInTx, create, update, setPasswordHash, findActiveByUsernames, getMany, getProfile, updateProfile, findProfile, hasPublicPosts };
}
