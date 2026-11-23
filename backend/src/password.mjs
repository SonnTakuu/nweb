// 密码哈希：bcrypt，和 Memos 0.26.2 兼容（02 规格 §5.3）。
//
// - Memos 存 bcrypt.GenerateFromPassword(pw, DefaultCost=10) 的结果：`$2a$10$` + 22 字符盐 + 31 字符哈希，共 60 字符。
// - 这里用 bcryptjs（纯 JS，不用编译）。bcryptjs 3 默认生成 `$2b$`；为了和 Memos 写出的格式一致，生成时把盐的前缀改成 `$2a$`
//   （72 字节以内的密码，$2a$ 和 $2b$ 算出的哈希完全相同，区别只在 OpenBSD 旧实现对超长密码的处理）。
// - 校验：$2a$ / $2b$ / $2y$ 都认。
// - 新设的密码：8–72 字节（UTF-8）；超过 72 字节直接拒绝（bcrypt 只看前 72 字节）。旧密码（迁移来的短密码）照常能校验。
// - 用异步接口，算哈希（约几十毫秒）时不卡住整个进程。

import bcrypt from 'bcryptjs';

export const BCRYPT_COST = 10;
export const MIN_PASSWORD_LENGTH = 8; // 字符数
export const MAX_PASSWORD_BYTES = 72;

// 新密码合法返回 null，否则返回错误码（bad_password / password_too_short / password_too_long）。
export function checkNewPassword(pw) {
  if (typeof pw !== 'string' || pw.length === 0) return 'bad_password';
  if ([...pw].length < MIN_PASSWORD_LENGTH) return 'password_too_short';
  if (Buffer.byteLength(pw, 'utf8') > MAX_PASSWORD_BYTES) return 'password_too_long';
  return null;
}

export async function hashPassword(pw, cost = BCRYPT_COST) {
  const salt = (await bcrypt.genSalt(cost)).replace(/^\$2b\$/, '$2a$');
  return bcrypt.hash(pw, salt);
}

const BCRYPT_FORMAT = /^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/;

export async function verifyPassword(pw, hash) {
  if (typeof pw !== 'string' || typeof hash !== 'string' || !BCRYPT_FORMAT.test(hash)) return false;
  if (Buffer.byteLength(pw, 'utf8') > 1024) return false;
  try {
    return await bcrypt.compare(pw, hash);
  } catch {
    return false;
  }
}

// 用户名不存在时也跑一次同样代价的比对，响应时间不暴露「有没有这个人」。
let dummy = null;
export async function burnTime(pw) {
  if (!dummy) dummy = await hashPassword('nweb-dummy-password');
  await verifyPassword(typeof pw === 'string' ? pw : '', dummy);
  return false;
}
