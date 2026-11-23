// nweb_emby_binding：每个 NWeb 用户（user.id）绑定的 Emby 账号。只存令牌密文（加解密在 src/media/service.mjs），不存密码。

import { writeTx } from '../db.mjs';

export function createEmbyBindings(db, { now = () => Date.now() } = {}) {
  // → { serverId, embyUserId, embyUserName, tokenEnc, updatedAt } | null
  function get(userId) {
    const r = db.prepare('SELECT server_id, emby_user_id, emby_user_name, token_enc, updated_at FROM nweb_emby_binding WHERE user_id = ?').get(userId);
    return r ? { serverId: r.server_id, embyUserId: r.emby_user_id, embyUserName: r.emby_user_name, tokenEnc: r.token_enc, updatedAt: r.updated_at } : null;
  }

  function put(userId, { serverId, embyUserId, embyUserName, tokenEnc }) {
    const t = Math.floor(now() / 1000);
    writeTx(db, () => {
      db.prepare(`INSERT INTO nweb_emby_binding (user_id, server_id, emby_user_id, emby_user_name, token_enc, created_at, updated_at)
                  VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT (user_id) DO UPDATE SET server_id = excluded.server_id, emby_user_id = excluded.emby_user_id,
                    emby_user_name = excluded.emby_user_name, token_enc = excluded.token_enc, updated_at = excluded.updated_at`)
        .run(userId, serverId, embyUserId, embyUserName, tokenEnc, t, t);
    });
  }

  const remove = (userId) => writeTx(db, () => db.prepare('DELETE FROM nweb_emby_binding WHERE user_id = ?').run(userId).changes);
  // 管理员断开 Emby 时（0.6.3）：服务器都没了，所有人的绑定一起清掉。→ 删掉的行数
  const removeAll = () => writeTx(db, () => db.prepare('DELETE FROM nweb_emby_binding').run().changes);

  return { get, put, remove, removeAll };
}
