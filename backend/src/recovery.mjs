// 管理员密码找回的核心函数（scripts/reset-password.mjs 调用；单测直接测这里）。
// 只经过 store 层（user 表、nweb_session 表），不写 SQL。不打印、不记录密码。

import { existsSync, statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createUsers } from './store/users.mjs';
import { writeTx } from './db.mjs';
import { isValidUsername } from './store/codec.mjs';
import { createSessionStore } from './store/sessions.mjs';
import { checkNewPassword, hashPassword, BCRYPT_COST } from './password.mjs';
import { PASSWORD_MESSAGES } from './routes/auth.mjs';

export class RecoveryError extends Error {}

// 打开已有的库文件（不新建、不迁移）：找回工具只对着已经在用的库运行。
export function openExistingDb(path) {
  if (!path) throw new RecoveryError('不知道库文件在哪里：请设置 NWEB_DB_PATH（容器里已经设好），或用 --db <路径>');
  if (!existsSync(path) || !statSync(path).isFile()) throw new RecoveryError('库文件不存在，请确认路径（不会新建库）');
  const db = new DatabaseSync(path);
  db.exec('PRAGMA busy_timeout = 10000');
  const hasUser = db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'user'`).get();
  if (!hasUser) { db.close(); throw new RecoveryError('这个库里没有 user 表，不是 NWeb 的库'); }
  return db;
}

// 新密码规则和网页上一致（8 位到 72 字节）。合法返回 null，否则返回给人看的中文。
export function passwordProblem(pw) {
  const code = checkNewPassword(pw);
  return code ? PASSWORD_MESSAGES[code] : null;
}

// 重置 username 的密码，删掉他的全部会话（所有设备立即登出）。
// promote=true：同时设为管理员并启用（唯一的管理员被停用或降级时用）。
// 返回 { userId, username, promoted, wasDisabled, sessionsRemoved }。
export async function resetPassword(db, username, newPassword, { promote = false, cost = BCRYPT_COST } = {}) {
  const users = createUsers(db);
  const sessions = createSessionStore(db);
  const name = String(username ?? '').trim();
  if (!name) throw new RecoveryError('请给出用户名');
  const user = users.getAuth(name);
  if (!user) throw new RecoveryError('没有这个用户（用户名不区分大小写时有两个以上同名的，也算找不到，请写准确）');
  const problem = passwordProblem(newPassword);
  if (problem) throw new RecoveryError(problem);
  users.setPasswordHash(user.id, await hashPassword(newPassword, cost));
  let promoted = false;
  if (promote && (user.role !== 'admin' || user.disabled)) {
    users.update(user.id, { role: 'admin', disabled: false });
    promoted = true;
  }
  const sessionsRemoved = sessions.removeForUser(user.id);
  return { userId: user.id, username: user.username, promoted, wasDisabled: user.disabled, sessionsRemoved };
}

// ---- 隔离账号（示例账号，给审核员用）----
// 建一个普通用户（不是管理员）并打上隔离标记；用户名已存在时只允许对隔离账号重设密码，不会动家人的账号。
// 返回 { userId, username, created }。
export async function createIsolatedUser(db, username, displayName, password, { cost = BCRYPT_COST } = {}) {
  const users = createUsers(db);
  if (!isValidUsername(username)) throw new RecoveryError('用户名只能用字母、数字和连字符（1–32 位，首尾不能是连字符）');
  const problem = passwordProblem(password);
  if (problem) throw new RecoveryError(problem);
  const existing = users.getAuth(username);
  if (existing) {
    if (!users.isIsolated(existing.id)) throw new RecoveryError('这个用户名已经被一个普通账号用了；不会把它改成隔离账号（要改请用 mark，并确认它不是家人）');
    users.setPasswordHash(existing.id, await hashPassword(password, cost));
    createSessionStore(db).removeForUser(existing.id);
    return { userId: existing.id, username: existing.username, created: false };
  }
  const passwordHash = await hashPassword(password, cost);
  const id = writeTx(db, () => {
    const uid = users.insertInTx({ username, displayName: displayName || username, passwordHash, role: 'user' });
    users.setIsolated(uid, true);
    return uid;
  });
  return { userId: id, username, created: true };
}

// 给已有账号设 / 取消隔离标记。管理员不能设（管理接口对隔离账号是关的）。
export function markIsolated(db, username, on) {
  const users = createUsers(db);
  const u = users.getAuth(String(username ?? '').trim());
  if (!u) throw new RecoveryError('没有这个用户');
  if (on && u.role === 'admin') throw new RecoveryError('管理员不能设成隔离账号');
  users.setIsolated(u.id, on);
  if (on) createSessionStore(db).removeForUser(u.id);
  return { userId: u.id, username: u.username };
}

export const listIsolated = (db) => { const u = createUsers(db); return u.listAll().filter((x) => u.isIsolated(x.id)); };
