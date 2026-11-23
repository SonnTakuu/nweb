import { writeTx } from '../db.mjs';
import { AppError } from '../errors.mjs';

const DAY = 86400;
const valid = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\u0000-\u001f\u007f]/.test(s);
export const MAX_PENDING_BIND = 1000;

export function createPhotoPending({ db, attachments, onPostReferences = async () => {}, notifyOverdue = () => 0, now = () => Date.now() }) {
  const hooks = { onPostReferences, protectInTx: () => {} };
  const sec = () => Math.floor(now() / 1000);
  const get = (refId) => db.prepare('SELECT * FROM nweb_photo_pending_refs WHERE ref_id=?').get(refId) ?? null;
  function insertInTx({ refId, userId, deviceId, localId, previewAttachmentId }) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || ![refId, deviceId, localId, previewAttachmentId].every(valid)) throw new TypeError('invalid pending reference');
    const count = db.prepare('SELECT COUNT(*) AS n FROM nweb_photo_pending_refs WHERE user_id=? AND local_id=? AND bound_at IS NULL').get(userId, localId).n;
    if (count >= MAX_PENDING_BIND) throw new AppError(409, 'too_many_pending', '这张照片已有太多待定引用');
    const a = attachments.get(previewAttachmentId);
    if (!a || a.creator_id !== userId || a.type !== 'image/jpeg' || a.memo_id !== null || a.size > 2 * 1024 ** 2) {
      throw new AppError(400, 'bad_preview', '只能使用自己上传的未绑定 JPEG 小图');
    }
    db.prepare(`INSERT INTO nweb_photo_pending_refs (ref_id,user_id,device_id,local_id,preview_attachment_id,created_at)
      VALUES (?,?,?,?,?,?)`).run(refId, userId, deviceId, localId, previewAttachmentId, sec());
  }
  // 照片从动态里去掉（添加者撤回、作者删掉）：这条待定作废，原件到了也不再挂回去。已换成原件的不动。
  function voidInTx(refIds) {
    const close = db.prepare('UPDATE nweb_photo_pending_refs SET bound_at=? WHERE ref_id=? AND bound_at IS NULL');
    for (const refId of refIds) close.run(sec(), refId);
  }
  // 删动态：待定一并作废，「已换成原件」的对照也删掉。
  function deleteForMemosInTx(ids) {
    for (const id of ids) {
      db.prepare(`UPDATE nweb_photo_pending_refs SET bound_at=COALESCE(bound_at,?) WHERE ref_id IN
        (SELECT id FROM nweb_post_media_ref WHERE memo_id=?)`).run(sec(), id);
      db.prepare('DELETE FROM nweb_post_ref_bound WHERE memo_id=?').run(id);
    }
  }
  // 这个引用号的待定照片已经换成了哪张原件（v56）；没换过 → null。
  const boundRef = (refId) => db.prepare('SELECT * FROM nweb_post_ref_bound WHERE ref_id=?').get(refId) ?? null;
  // 待定记录的主人是添加这张照片的人（作者或共编的家人），原件由他的手机补上。
  async function bindAsset({ userId, deviceId, localId, assetId, serverId, bindingUserId = null }, { deferNotifications = false } = {}) {
    if (!Number.isSafeInteger(userId) || userId <= 0 || ![deviceId, localId, assetId, serverId].every(valid)) throw new TypeError('invalid asset binding');
    const rows = writeTx(db, () => {
      const rows = db.prepare(`SELECT p.ref_id,m.uid,r.memo_id FROM nweb_photo_pending_refs p
        JOIN nweb_post_media_ref r ON r.id=p.ref_id JOIN memo m ON m.id=r.memo_id
        WHERE p.user_id=? AND COALESCE(r.added_by, m.creator_id)=p.user_id
          AND (p.device_id=? OR ?='__backup__') AND p.local_id=? AND p.bound_at IS NULL LIMIT ?`)
        .all(userId, deviceId, deviceId, localId, MAX_PENDING_BIND);
      const t = sec();
      for (const row of rows) {
        hooks.protectInTx(row.uid, userId, assetId, serverId, bindingUserId);
        db.prepare(`UPDATE nweb_post_media_ref SET provider='immich',item_id=?,server_id=?,binding_user_id=COALESCE(binding_user_id,?)
          WHERE id=? AND provider='pending'`).run(assetId, serverId, bindingUserId, row.ref_id);
        db.prepare('UPDATE nweb_photo_pending_refs SET bound_at=?,asset_id=?,server_id=? WHERE ref_id=?').run(t, assetId, serverId, row.ref_id);
        db.prepare(`INSERT INTO nweb_post_ref_bound (ref_id,memo_id,user_id,asset_id,server_id,binding_user_id,bound_at)
          VALUES (?,?,?,?,?,?,?) ON CONFLICT (ref_id) DO NOTHING`).run(row.ref_id, row.memo_id, userId, assetId, serverId, bindingUserId, t);
      }
      return rows;
    });
    // 保护名单里的待评分由既有的定时重试处理，避免上传等待网络。
    if (deferNotifications) return { bound: rows.length, notified: 0 };
    for (const row of rows) {
      const added = [{ provider: 'immich', serverId, id: assetId, type: 'photo', addedBy: userId, bindingUserId }];
      await hooks.onPostReferences(row.uid, userId, { added });
      db.prepare('UPDATE nweb_photo_pending_refs SET notified_at=? WHERE ref_id=?').run(sec(), row.ref_id);
    }
    return { bound: rows.length, notified: rows.length };
  }
  // 每次最多一千条；由既有备份清理周期调用，不增加队列或定时器。
  function sweep() {
    notifyOverdue();
    const rows = db.prepare(`SELECT DISTINCT preview_attachment_id FROM nweb_photo_pending_refs
      WHERE bound_at IS NOT NULL AND bound_at <= ? LIMIT 1000`).all(sec() - 7 * DAY);
    let removed = 0;
    for (const row of rows) {
      const id = row.preview_attachment_id;
      const active = db.prepare(`SELECT 1 FROM nweb_photo_pending_refs WHERE preview_attachment_id=?
        AND (bound_at IS NULL OR bound_at>?) LIMIT 1`).get(id, sec() - 7 * DAY);
      if (active) continue;
      const a = attachments.get(id);
      if (a && a.memo_id === null) attachments.remove(id);
      db.prepare('DELETE FROM nweb_photo_pending_refs WHERE preview_attachment_id=? AND bound_at IS NOT NULL').run(id);
      removed++;
    }
    return removed;
  }
  function overdue(userId, { after = '', limit = 100 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || typeof after !== 'string' || after.length > 128) throw new TypeError('invalid page');
    return db.prepare(`SELECT p.ref_id AS refId,p.device_id AS deviceId,p.local_id AS localId,m.uid AS postId
      FROM nweb_photo_pending_refs p JOIN nweb_post_media_ref r ON r.id=p.ref_id JOIN memo m ON m.id=r.memo_id
      WHERE p.user_id=? AND p.bound_at IS NULL AND p.created_at<=? AND p.ref_id>? ORDER BY p.ref_id LIMIT ?`)
      .all(userId, sec() - 30 * DAY, after, limit);
  }
  const usedPreview = (id) => !!db.prepare('SELECT 1 FROM nweb_photo_pending_refs WHERE preview_attachment_id=? AND bound_at IS NULL LIMIT 1').get(id);
  return { usedPreview, hooks, get, boundRef, insertInTx, voidInTx, deleteForMemosInTx, bindAsset, sweep, overdue };
}
