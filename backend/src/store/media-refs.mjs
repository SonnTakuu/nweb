// 动态里「按引用」附的图库媒体（0.6.11，10-视频与嵌入-接口契约.md 追加 B）：只存一行引用，不复制文件。
// provider + item_id 对后端是不透明的（emby、immich 同一张表）。时间是毫秒。
// server_id（v51，0.6.12）：immich 的引用钉住发布时的服务器（取图时要和现在的一致）；emby 的为空。它是规范化后的 Immich 地址，
// 只在后端用，不进给成员的响应（store/memos.mjs 的 view 不带它）。
// 附件的拍摄位置（追加 A）在 nweb_attachment_geo，SQL 在 store/attachments.mjs。

import { randomBytes } from 'node:crypto';
import { writeTx } from '../db.mjs';

const COLS = 'id, memo_id, position, provider, item_id, type, width, height, lat, lng, taken_at, server_id, added_by, binding_user_id';

export function createMediaRefs(db, pending = null) {
  function forMemos(memoIds) {
    const out = new Map();
    if (memoIds.length === 0) return out;
    const rows = db.prepare(`SELECT ${COLS} FROM nweb_post_media_ref WHERE memo_id IN (${memoIds.map(() => '?').join(',')}) ORDER BY memo_id, position`).all(...memoIds);
    for (const r of rows) {
      if (!out.has(r.memo_id)) out.set(r.memo_id, []);
      if (r.provider === 'pending') {
        const p = pending?.get(r.id);
        if (p) { r.pending = { deviceId: p.device_id, localId: p.local_id }; r.previewAttachmentId = p.preview_attachment_id; }
      }
      out.get(r.memo_id).push(r);
    }
    return out;
  }
  // 在调用方的写事务里整体替换一条动态的引用。refs：[{ refId?, provider, id, type, width, height, lat, lng, takenAt, serverId?, addedBy?, bindingUserId?, pending? }]
  // 稳定身份（0.6.22，docs/19h）：refId 已在这条动态里的照片原样保留（只换位置），它的待定记录不关、不新建；
  // 待定照片在这期间换成了原件也照样保留原件。没带 refId 的是新加的，待定的为添加者新建一条待定记录。
  // 不在新清单里的旧照片：待定作废（添加者撤回或作者去掉后，原件到了也不再挂回来）。
  function setInTx(memoId, refs, t) {
    const old = new Map(db.prepare(`SELECT ${COLS} FROM nweb_post_media_ref WHERE memo_id = ?`).all(memoId).map((r) => [r.id, r]));
    const keep = new Set(refs.map((r) => r.refId).filter((id) => old.has(id)));
    pending?.voidInTx([...old.keys()].filter((id) => !keep.has(id)));
    db.prepare('DELETE FROM nweb_post_media_ref WHERE memo_id = ?').run(memoId);
    const ins = db.prepare(`INSERT INTO nweb_post_media_ref (id, memo_id, position, provider, item_id, type, width, height, lat, lng, taken_at, created_ts, server_id, added_by, binding_user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    refs.forEach((r, i) => {
      const kept = keep.has(r.refId) ? old.get(r.refId) : null;
      if (kept) {
        ins.run(kept.id, memoId, i, kept.provider, kept.item_id, kept.type, kept.width, kept.height, kept.lat, kept.lng, kept.taken_at, t, kept.server_id, kept.added_by, kept.binding_user_id);
        return;
      }
      // 待定照片只能新建；旧版里的待定照片由调用方先按现在的状态解析（store/coedit.mjs resolveRef）。
      if (r.provider === 'pending' && (r.refId || !r.pending)) throw new TypeError('pending reference must be new');
      const refId = r.refId ?? `r_${randomBytes(12).toString('hex')}`;
      ins.run(refId, memoId, i, r.provider, r.id ?? r.pending?.localId, r.type, r.width ?? null, r.height ?? null, r.lat ?? null, r.lng ?? null, r.takenAt ?? null, t, r.serverId ?? null, r.addedBy ?? null, r.bindingUserId ?? null);
      if (r.pending) {
        const owner = r.addedBy ?? db.prepare('SELECT creator_id FROM memo WHERE id=?').get(memoId).creator_id;
        pending.insertInTx({ refId, userId: owner, ...r.pending, previewAttachmentId: r.previewAttachmentId });
      }
    });
  }
  function deleteInTx(memoIds) {
    pending?.deleteForMemosInTx(memoIds);
    if (memoIds.length) db.prepare(`DELETE FROM nweb_post_media_ref WHERE memo_id IN (${memoIds.map(() => '?').join(',')})`).run(...memoIds);
  }
  // ---- 「被动态用过」的记号（nweb_media_used）：只增不减 ----
  function markUsed(provider, itemIds, { memoUid = null, userId = null, t = Date.now() } = {}) {
    const ins = db.prepare('INSERT INTO nweb_media_used (provider, item_id, memo_uid, user_id, used_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (provider, item_id) DO NOTHING');
    writeTx(db, () => { for (const id of itemIds) ins.run(provider, id, memoUid, userId, t); });
  }
  // itemIds 里哪些被用过 → Set
  function usedAmong(provider, itemIds) {
    const out = new Set();
    for (let i = 0; i < itemIds.length; i += 400) {
      const part = itemIds.slice(i, i + 400);
      for (const r of db.prepare(`SELECT item_id FROM nweb_media_used WHERE provider = ? AND item_id IN (${part.map(() => '?').join(',')})`).all(provider, ...part)) out.add(r.item_id);
    }
    return out;
  }
  // 已在动态事务内提交的当前引用；不依赖发布后的异步保护钩子。
  function referencedAmong(provider, serverId, itemIds) {
    const out = new Set();
    for (let i = 0; i < itemIds.length; i += 400) {
      const part = itemIds.slice(i, i + 400);
      for (const r of db.prepare(`SELECT DISTINCT item_id FROM nweb_post_media_ref WHERE provider = ? AND server_id = ? AND item_id IN (${part.map(() => '?').join(',')})`).all(provider, serverId, ...part)) out.add(r.item_id);
    }
    return out;
  }
  function referencedPosts(provider, serverId, ids) {
    const out = new Map();
    if (!ids.length) return out;
    for (let i = 0; i < ids.length; i += 400) {
      const part = ids.slice(i, i + 400);
      const marks = part.map(() => '?').join(',');
      const rows = db.prepare(`SELECT DISTINCT r.item_id, m.uid FROM nweb_post_media_ref r JOIN memo m ON m.id = r.memo_id
        WHERE r.provider = ? AND r.server_id = ? AND r.item_id IN (${marks})`).all(provider, serverId, ...part);
      for (const row of rows) {
        if (!out.has(row.item_id)) out.set(row.item_id, []);
        out.get(row.item_id).push(row.uid);
      }
    }
    return out;
  }
  const isUsed = (provider, itemId) => usedAmong(provider, [itemId]).has(itemId);
  const get = (refId) => db.prepare(`SELECT ${COLS} FROM nweb_post_media_ref WHERE id = ?`).get(refId) ?? null;
  return { forMemos, setInTx, deleteInTx, get, markUsed, usedAmong, isUsed, referencedAmong, referencedPosts };
}
