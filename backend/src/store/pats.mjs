// 个人访问令牌（第四批）：存在 Memos 的 user_setting(user_id, key = 'PERSONAL_ACCESS_TOKENS', value = protojson)，
// 位置与编码照 0.26.2（proto/store/user_setting.proto PersonalAccessTokensUserSetting）：
//   {"tokens":[{"tokenId":"<uuid>","tokenHash":"<sha256 hex>","description":"…","expiresAt":"RFC3339","createdAt":"RFC3339","lastUsedAt":"RFC3339"}]}
// 0.26.2 本来就只存令牌的 SHA-256（server/auth/token.go HashPersonalAccessToken），所以迁移来的令牌不用转换。
// NWeb 扩展字段（0.26.2 读时丢掉）：nwebScopes（权限范围；没有 = 迁移来的旧令牌，见 pat.mjs LEGACY_SCOPES）、nwebLastUsedAddr（地址前缀）。
// 按哈希找令牌用 json_each（0.26.2 的 sqlite 驱动 GetUserByPATHash 也是这么查的），不另建索引表：家庭规模下 user_setting 很小，
// 而且不会出现「两处记录对不上」。

import { writeTx } from '../db.mjs';
import { encodeProto, decodeProto } from './codec.mjs';

export const PAT_SETTING_KEY = 'PERSONAL_ACCESS_TOKENS';

export function createPats(db) {
  const readRaw = (userId) => db.prepare(`SELECT value FROM user_setting WHERE user_id = ? AND key = ?`).get(userId, PAT_SETTING_KEY)?.value ?? '{}';
  const list = (userId) => decodeProto('PersonalAccessTokensUserSetting', readRaw(userId)).tokens;

  function writeInTx(userId, tokens) {
    db.prepare(`INSERT INTO user_setting (user_id, key, value) VALUES (?, ?, ?)
                ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value`)
      .run(userId, PAT_SETTING_KEY, encodeProto('PersonalAccessTokensUserSetting', { tokens }));
  }

  // 加一个（同一个事务里数数量，超了抛 limitError()）。
  function add(userId, token, { max, limitError }) {
    writeTx(db, () => {
      const tokens = list(userId);
      if (tokens.length >= max) throw limitError();
      writeInTx(userId, [...tokens, token]);
    });
  }

  // 撤销（真删这一条，和 0.26.2 DeletePersonalAccessToken 一样）。→ 是否删到了。
  function remove(userId, tokenId) {
    return writeTx(db, () => {
      const tokens = list(userId);
      const next = tokens.filter((t) => t.tokenId !== tokenId);
      if (next.length === tokens.length) return false;
      writeInTx(userId, next);
      return true;
    });
  }

  // 按哈希找：→ { userId, token, userRole, userStatus } 或 null。用户行不存在时 userRole = null。
  function findByHash(hash) {
    const row = db.prepare(`SELECT s.user_id, s.value, u.role, u.row_status FROM user_setting s LEFT JOIN user u ON u.id = s.user_id
                            WHERE s.key = ? AND json_valid(s.value) AND EXISTS (
                              SELECT 1 FROM json_each(json_extract(s.value, '$.tokens')) t WHERE json_extract(t.value, '$.tokenHash') = ?)
                            LIMIT 1`).get(PAT_SETTING_KEY, hash);
    if (!row) return null;
    const token = decodeProto('PersonalAccessTokensUserSetting', row.value).tokens.find((t) => t.tokenHash === hash);
    return token ? { userId: row.user_id, token, userRole: row.role ?? null, userStatus: row.row_status ?? null } : null;
  }

  // 记最近使用（调用方负责节流）。令牌已被撤销就什么也不做。
  function touch(userId, tokenId, t, addrPrefix) {
    writeTx(db, () => {
      const tokens = list(userId);
      const hit = tokens.find((x) => x.tokenId === tokenId);
      if (!hit) return;
      hit.lastUsedAt = t;
      hit.nwebLastUsedAddr = addrPrefix ?? '';
      writeInTx(userId, tokens);
    });
  }

  return { list, add, remove, findByHash, touch };
}
