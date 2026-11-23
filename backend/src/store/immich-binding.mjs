// Immich 接入（13-Immich接入-架构与接口约定.md §1.4、§4.2）的表与 SQL：
//   nweb_immich_binding   每个 NWeb 用户（user.id）绑定的 Immich 账号。只存 API Key 的密文（加解密在 src/media/immich-binding.mjs，
//                         aad = 'immich:<user_id>'），不存密码、不存临时登录令牌。绑定跟着 NWeb 账号走，和设备无关。
//   nweb_photo_protect    保护名单：被动态引用过的照片（只增不减）。套图的随机 / 惊喜对所有成员都排除名单里的条目。
//   nweb_photo_post_ref   现在仍被哪条动态引用（删除拦截 409 used_in_post 用）；动态去掉引用 / 删除时去掉对应行。
// 建表迁移在 store/immich-schema.mjs（v50）。

import { writeTx } from '../db.mjs';

const CHUNK = 400;

function rowToBinding(r) {
  let perms = [];
  try { const p = JSON.parse(r.key_perms_json); if (Array.isArray(p)) perms = p.filter((x) => typeof x === 'string'); } catch {}
  return {
    userId: r.user_id, serverId: r.server_id, immichUserId: r.immich_user_id, immichUserName: r.immich_user_name, immichEmail: r.immich_email,
    keyId: r.key_id, keyEnc: r.key_enc, keyPerms: perms, source: r.source, status: r.status, createdAt: r.created_at, updatedAt: r.updated_at,
  };
}

export function createImmichBindings(db, { now = () => Date.now() } = {}) {
  const sec = () => Math.floor(now() / 1000);
  const COLS = 'user_id, server_id, immich_user_id, immich_user_name, immich_email, key_id, key_enc, key_perms_json, source, status, created_at, updated_at';

  const get = (userId) => {
    const r = db.prepare(`SELECT ${COLS} FROM nweb_immich_binding WHERE user_id = ?`).get(userId);
    return r ? rowToBinding(r) : null;
  };
  const all = () => db.prepare(`SELECT ${COLS} FROM nweb_immich_binding ORDER BY user_id`).all().map(rowToBinding);

  // 新绑定 / 重新绑定 / 轮换：整行覆盖，状态回到 ok。created_at 只在第一次写。
  function put(userId, { serverId, immichUserId, immichUserName = '', immichEmail = '', keyId = '', keyEnc, keyPerms = [], source = 'login' }) {
    const t = sec();
    writeTx(db, () => {
      db.prepare(`INSERT INTO nweb_immich_binding (${COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ok', ?, ?)
                  ON CONFLICT (user_id) DO UPDATE SET server_id = excluded.server_id, immich_user_id = excluded.immich_user_id,
                    immich_user_name = excluded.immich_user_name, immich_email = excluded.immich_email, key_id = excluded.key_id,
                    key_enc = excluded.key_enc, key_perms_json = excluded.key_perms_json, source = excluded.source, status = 'ok',
                    updated_at = excluded.updated_at`)
        .run(userId, serverId, immichUserId, immichUserName, immichEmail, keyId, keyEnc, JSON.stringify(keyPerms), source, t, t);
    });
  }

  // Key 失效（Immich 回未授权）：标成 invalid，行留着（界面显示「重新绑定」，名字还在）。
  const setStatus = (userId, status) => writeTx(db, () => db.prepare('UPDATE nweb_immich_binding SET status = ?, updated_at = ? WHERE user_id = ?').run(status, sec(), userId).changes);
  const remove = (userId) => writeTx(db, () => db.prepare('DELETE FROM nweb_immich_binding WHERE user_id = ?').run(userId).changes);
  const removeAll = () => writeTx(db, () => db.prepare('DELETE FROM nweb_immich_binding').run().changes);

  return { get, all, put, setStatus, remove, removeAll };
}

export function createPhotoProtect(db, { now = () => Date.now() } = {}) {
  const sec = () => Math.floor(now() / 1000);

  // 记进保护名单（已有的行不覆盖 post_id / by_user_id；rating_user_id 只在原来为空时补上——以后主人自己也发了这张，就能写评分了）。
  // entries：[{ assetId, ratingUserId: number | null }]
  function add(provider, serverId, entries, { postId = null, byUserId = null, reason = 'post' } = {}) {
    if (!entries.length) return;
    const t = sec();
    const write = (fn) => db.isTransaction ? fn() : writeTx(db, fn);
    write(() => {
      const ins = db.prepare(`INSERT INTO nweb_photo_protect (provider, server_id, asset_id, reason, post_id, by_user_id, rating_user_id, rating_written, attempts, created_at, updated_at, rating_binding_user_id)
                              VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?)
                              ON CONFLICT (provider, server_id, asset_id) DO UPDATE SET
                                rating_binding_user_id = CASE WHEN nweb_photo_protect.rating_user_id IS NULL THEN excluded.rating_binding_user_id ELSE nweb_photo_protect.rating_binding_user_id END,
                                rating_user_id = COALESCE(nweb_photo_protect.rating_user_id, excluded.rating_user_id), updated_at = excluded.updated_at`);
      for (const e of entries) ins.run(provider, serverId, e.assetId, reason, postId === null ? null : String(postId), byUserId, e.ratingUserId ?? null, t, t, e.bindingUserId ?? null);
    });
  }

  // ids 里哪些在名单上 → Set
  function among(provider, serverId, ids) {
    const out = new Set();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const rows = db.prepare(`SELECT asset_id FROM nweb_photo_protect WHERE provider = ? AND server_id = ? AND asset_id IN (${part.map(() => '?').join(',')})`).all(provider, serverId, ...part);
      for (const r of rows) out.add(r.asset_id);
    }
    return out;
  }

  function markRating(provider, serverId, ids, written) {
    if (!ids.length) return;
    const t = sec();
    writeTx(db, () => {
      const st = db.prepare(written
        ? 'UPDATE nweb_photo_protect SET rating_written = 1, updated_at = ? WHERE provider = ? AND server_id = ? AND asset_id = ?'
        : 'UPDATE nweb_photo_protect SET attempts = attempts + 1, updated_at = ? WHERE provider = ? AND server_id = ? AND asset_id = ?');
      for (const id of ids) st.run(t, provider, serverId, id);
    });
  }

  // 还没写成评分的（有人能写的）：按该写的人分组取，一次最多 limit 行。
  function pendingRatings(provider, serverId, { limit = 500 } = {}) {
    return db.prepare(`SELECT asset_id, rating_user_id, rating_binding_user_id, attempts FROM nweb_photo_protect
                       WHERE provider = ? AND server_id = ? AND rating_written = 0 AND rating_user_id IS NOT NULL ORDER BY updated_at LIMIT ?`)
      .all(provider, serverId, limit).map((r) => ({ assetId: r.asset_id, userId: r.rating_user_id, ...(r.rating_binding_user_id ? { bindingUserId: r.rating_binding_user_id } : {}), attempts: r.attempts }));
  }

  const get = (provider, serverId, assetId) => {
    const r = db.prepare('SELECT * FROM nweb_photo_protect WHERE provider = ? AND server_id = ? AND asset_id = ?').get(provider, serverId, assetId);
    return r ? { assetId: r.asset_id, reason: r.reason, postId: r.post_id, byUserId: r.by_user_id, ratingUserId: r.rating_user_id, ratingWritten: r.rating_written === 1, attempts: r.attempts, createdAt: r.created_at } : null;
  };

  // ---- 「现在仍被哪条动态引用」 ----
  function addRefs(provider, serverId, postId, ids) {
    if (!ids.length) return;
    const t = sec();
    const write = (fn) => db.isTransaction ? fn() : writeTx(db, fn);
    write(() => {
      const ins = db.prepare('INSERT INTO nweb_photo_post_ref (provider, server_id, asset_id, post_id, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING');
      for (const id of ids) ins.run(provider, serverId, id, String(postId), t);
    });
  }
  function removeRefs(provider, serverId, postId, ids) {
    if (!ids.length) return;
    writeTx(db, () => {
      const del = db.prepare('DELETE FROM nweb_photo_post_ref WHERE provider = ? AND server_id = ? AND asset_id = ? AND post_id = ?');
      for (const id of ids) del.run(provider, serverId, id, String(postId));
    });
  }
  const removePost = (postId) => writeTx(db, () => db.prepare('DELETE FROM nweb_photo_post_ref WHERE post_id = ?').run(String(postId)).changes);

  // → Map(assetId → [postId…])，只含现在仍被引用的。
  function referencedBy(provider, serverId, ids) {
    const out = new Map();
    for (let i = 0; i < ids.length; i += CHUNK) {
      const part = ids.slice(i, i + CHUNK);
      const rows = db.prepare(`SELECT asset_id, post_id FROM nweb_photo_post_ref WHERE provider = ? AND server_id = ? AND asset_id IN (${part.map(() => '?').join(',')}) ORDER BY created_at, post_id`)
        .all(provider, serverId, ...part);
      for (const r of rows) { if (!out.has(r.asset_id)) out.set(r.asset_id, []); out.get(r.asset_id).push(r.post_id); }
    }
    return out;
  }

  function syncPostRefs(postId) {
    writeTx(db, () => {
      db.prepare('DELETE FROM nweb_photo_post_ref WHERE post_id = ?').run(postId);
      db.prepare(`INSERT INTO nweb_photo_post_ref(provider, server_id, asset_id, post_id, created_at)
        SELECT DISTINCT r.provider, r.server_id, r.item_id, m.uid, ? FROM nweb_post_media_ref r
        JOIN memo m ON m.id = r.memo_id WHERE m.uid = ? AND r.provider = 'immich' AND r.server_id IS NOT NULL`)
        .run(sec(), postId);
    });
  }
  return { add, among, markRating, pendingRatings, get, addRefs, removeRefs, removePost, referencedBy, syncPostRefs };
}
