// memos 存储需要的「用户」只读视图（user 表，Memos 0.26.2 结构）。
// 账号的增删改、密码、登录不在这里（各 App 自己的账号模块；以后抽成 digitaq-core/accounts）。
// 形状与 NWEB store/users.mjs 的 view 一致：role 'admin'|'user'，disabled 布尔。
import { roleFromDb } from './codec.mjs';

const COLS = 'id, created_ts, updated_ts, row_status, username, role, nickname, avatar_url';
function view(r) {
  if (!r) return null;
  return {
    id: r.id, username: r.username, displayName: r.nickname || r.username, role: roleFromDb(r.role),
    disabled: r.row_status === 'ARCHIVED', avatarUrl: r.avatar_url || '', createdTs: r.created_ts, updatedTs: r.updated_ts,
  };
}

export function createMemoUsers(db) {
  const getById = (id) => view(db.prepare(`SELECT ${COLS} FROM user WHERE id = ?`).get(id));
  function findActiveByUsernames(names) {
    if (names.length === 0) return [];
    const marks = names.map(() => '?').join(',');
    return db.prepare(`SELECT ${COLS} FROM user WHERE lower(username) IN (${marks}) AND row_status = 'NORMAL'`)
      .all(...names.map((n) => String(n).toLowerCase())).map(view);
  }
  function getMany(ids) {
    const uniq = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (uniq.length === 0) return new Map();
    const marks = uniq.map(() => '?').join(',');
    return new Map(db.prepare(`SELECT ${COLS} FROM user WHERE id IN (${marks})`).all(...uniq).map((r) => [r.id, view(r)]));
  }
  const isFamily = (id) => Boolean(db.prepare("SELECT 1 FROM user WHERE id = ? AND role IN ('USER','ADMIN','HOST') AND row_status = 'NORMAL'").get(id));
  return { getById, findActiveByUsernames, getMany, isFamily };
}
