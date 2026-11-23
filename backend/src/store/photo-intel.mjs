import { writeTx } from '../db.mjs';
import { createPhotoIntelFeature } from './photo-intel-feature.mjs';

// 原件可以先于体检结果到达；映射独立持久化，按用户与设备隔离。
export function createPhotoIntel(db, { now = () => Date.now() } = {}) {
  const getHomes = (userIds) => {
    const ids = [...new Set((Array.isArray(userIds) ? userIds : []).filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (!ids.length) return new Map();
    const marks = ids.map(() => '?').join(',');
    return new Map(db.prepare(`SELECT user_id, lat, lng, radius, source FROM nweb_photo_home WHERE user_id IN (${marks})`).all(...ids).map((row) => [row.user_id, row]));
  };
  const getIntelForAssets = (userId, assetIds) => {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !Array.isArray(assetIds) || !assetIds.length) return new Map();
    const ids = [...new Set(assetIds.filter((id) => typeof id === 'string' && id.length > 0 && id.length <= 512))];
    if (!ids.length) return new Map();
    const out = new Map();
    for (let offset = 0; offset < ids.length; offset += 500) {
      const batch = ids.slice(offset, offset + 500);
      const marks = batch.map(() => '?').join(',');
      const rows = db.prepare(`SELECT asset_id, src,
        json_extract(data_json,'$.subtypes') AS subtypes, json_extract(data_json,'$.labels') AS labels,
        json_extract(data_json,'$.utilityLike') AS utility, json_extract(data_json,'$.sharp') AS sharp,
        json_extract(data_json,'$.aes') AS aes
        FROM nweb_photo_intel
        WHERE user_id = ? AND asset_id IN (${marks})
        ORDER BY updated_at DESC, CASE WHEN src='ios' THEN 0 ELSE 1 END, rowid DESC`).all(userId, ...batch);
      for (const row of rows) if (!out.has(row.asset_id)) out.set(row.asset_id, {
        subtypes: JSON.parse(row.subtypes ?? '[]'), labels: JSON.parse(row.labels ?? '[]'),
        utilityLike: row.utility === 1, sharp: row.sharp, aes: row.aes,
      });
    }
    return out;
  };
  const phoneHolds = "(intel_state IN ('sent','ready') OR (intel_state='pending' AND updated_at>?))";
  // 按资产取得这一页缺失的结果。绑定表按用户、本地 ID 索引，不应为页内每张图各扫一次。
  const missingIntel = (userId, ids) => {
    if (!ids.length) return [];
    const batch = JSON.stringify(ids);
    const excluded = db.prepare(`SELECT asset_id FROM nweb_photo_intel
        WHERE user_id=? AND asset_id IN (SELECT value FROM json_each(?))
      UNION ALL SELECT asset_id FROM nweb_photo_asset_binding
        WHERE user_id=? AND ${phoneHolds} AND asset_id IN (SELECT value FROM json_each(?))`)
      .all(userId, batch, userId, Math.floor(now() / 1000) - 900, batch);
    const seen = new Set(excluded.map(row => row.asset_id));
    return ids.filter(id => !seen.has(id));
  };
  const getAsset = ({ userId, deviceId, localId }) => {
    const row = db.prepare(`SELECT asset_id, priority, server_id FROM nweb_photo_asset_binding
      WHERE user_id = ? AND local_id = ? AND (device_id = ? OR device_id = '__backup__') ORDER BY (device_id = ?) DESC LIMIT 1`).get(userId, localId, deviceId, deviceId);
    return row ? { userId, deviceId, localId, assetId: row.asset_id, priority: row.priority, serverId: row.server_id } : null;
  };
  const bindAsset = ({ userId, deviceId, localId, assetId, priority = 'normal', serverId = null, intelState = null }) => {
    if (!Number.isSafeInteger(userId) || userId <= 0 ||
        ![deviceId, localId, assetId].every((v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v)) ||
        !['post', 'kept', 'normal', 'deferred'].includes(priority)) {
      throw new TypeError('invalid asset binding');
    }
    writeTx(db, () => {
      db.prepare(`INSERT INTO nweb_photo_asset_binding
        (user_id, device_id, local_id, asset_id, priority, updated_at, server_id, intel_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (user_id, device_id, local_id) DO UPDATE SET
          asset_id = excluded.asset_id, priority = excluded.priority, updated_at = excluded.updated_at, server_id = excluded.server_id, intel_state = excluded.intel_state`)
        .run(userId, deviceId, localId, assetId, priority, Math.floor(now() / 1000), serverId, intelState);
      db.prepare("UPDATE nweb_photo_intel SET asset_id = ? WHERE user_id = ? AND local_id = ? AND (device_id = ? OR ? = '__backup__')")
        .run(assetId, userId, localId, deviceId, deviceId);
      const cards = db.prepare('SELECT id,device_id,local_ids_json FROM nweb_photo_cards WHERE user_id=? AND EXISTS (SELECT 1 FROM json_each(local_ids_json) WHERE value=?) LIMIT 1000').all(userId, localId);
      for (const card of cards) {
        const ids = JSON.parse(card.local_ids_json).map((localId) => getAsset({userId,deviceId:card.device_id,localId})?.assetId).filter(Boolean);
        db.prepare('UPDATE nweb_photo_cards SET asset_ids_json=? WHERE user_id=? AND id=?').run(JSON.stringify(ids), userId, card.id);
      }
    });
    return getAsset({ userId, deviceId, localId });
  };
  const shouldAnalyze = (userId, assetId, rev) => {
    const rows = db.prepare("SELECT rev_json FROM nweb_photo_intel WHERE user_id=? AND asset_id=? AND src='ios' LIMIT 200").all(userId, assetId);
    const sameRev = (a, b) => JSON.stringify(Object.entries(a ?? {}).sort()) === JSON.stringify(Object.entries(b ?? {}).sort());
    if (rows.some((r) => sameRev(JSON.parse(r.rev_json), rev))) return false;
    // iOS 的 sent = 已经报过，ready = 已算待报，这两种都不应被 Mac 重复处理。
    // pending = 手机还没体检，给它 15 分钟宽限；过期后才允许兜底。
    return !db.prepare(`SELECT 1 FROM nweb_photo_asset_binding WHERE user_id=? AND asset_id=? AND ${phoneHolds} LIMIT 1`)
      .get(userId, assetId, Math.floor(now() / 1000) - 900);
  };
  return { shouldAnalyze, missingIntel, bindAsset, getAsset, getHomes, getIntelForAssets, ...createPhotoIntelFeature(db, { now, getAsset }) };
}
