// 令牌加解密：AES-256-GCM，密钥是 NWEB_SECRET_KEY（32 字节，config.mjs 已校验）。
//
// 密文格式：`v1.<base64url(iv)>.<base64url(tag)>.<base64url(密文)>`
// - iv 每次随机 12 字节（GCM 推荐长度），同一个密钥下绝不能复用。
// - aad（附加认证数据）传用户 ID：把密文和这一行绑定，别人把 A 用户的密文拷到 B 用户那行也解不开。
// - 前缀 v1 留给以后换算法或换密钥时区分新旧密文。

import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const ALGO = 'aes-256-gcm';

export function encrypt(key, plaintext, aad = '') {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(Buffer.from(aad));
  const data = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return ['v1', iv.toString('base64url'), tag.toString('base64url'), data.toString('base64url')].join('.');
}

// 密钥不对、密文被改、aad 不匹配都会抛错（GCM 认证失败），调用方按「令牌不可用」处理。
export function decrypt(key, text, aad = '') {
  const [ver, iv, tag, data] = String(text).split('.');
  if (ver !== 'v1' || !iv || !tag || data === undefined) throw new Error('密文格式不对');
  const decipher = createDecipheriv(ALGO, key, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(aad));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(data, 'base64url')), decipher.final()]).toString('utf8');
}
