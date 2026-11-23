import { writeTx } from '../db.mjs';
import { createPhotoCards } from './photo-cards.mjs';

const validId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const size = (v) => Buffer.byteLength(JSON.stringify(v));
const invalid = () => { throw new TypeError('invalid photo intelligence data'); };
const MAC_DEVICE_ID = '__mac__';

function normalizeIntel(item) {
  if (!object(item)) invalid();
  const clean = (value) => Object.fromEntries(Object.entries(value).filter(([, v]) => v !== null));
  const result = clean(item);
  if (Array.isArray(result.faces)) {
    result.faces = result.faces.map((face) => {
      if (!object(face)) invalid();
      const f = clean(face);
      for (const key of ['x', 'y', 'w', 'h']) {
        if (f[key] !== undefined && (typeof f[key] !== 'number' || !Number.isFinite(f[key]) || f[key] < -0.05 || f[key] > 1.05)) invalid();
      }
      const clip = (v) => Math.max(0, Math.min(1, v));
      for (const [position, extent] of [['x', 'w'], ['y', 'h']]) {
        if (f[extent] !== undefined) {
          const start = f[position] ?? 0;
          f[extent] = Math.max(0, clip(start + f[extent]) - clip(start));
        }
        if (f[position] !== undefined) f[position] = clip(f[position]);
      }
      return f;
    });
  }
  return result;
}

function validateIntel(item) {
  if (!object(item) || !validId(item.localId)) invalid();
  const allowed = new Set(['localId', 'takenAt', 'lat', 'lng', 'burst', 'burstPick', 'rev', 'aes', 'utility', 'fp', 'faces', 'humans', 'backs', 'labels', 'src', 'resource', 'w', 'h', 'subtypes', 'favorite', 'dev', 'utilityLike', 'fpDim', 'fpEnc', 'ph', 'sharp', 'faceCount', 'ms', 'group', 'examPx', 'errors']);
  if (Object.keys(item).some((k) => !allowed.has(k))) invalid();
  if (item.src !== undefined && !['ios', 'mac'].includes(item.src)) invalid();
  for (const [key, max] of Object.entries({ rev: 4096, fp: 8192, faces: 8192, labels: 4096, humans: 8192, backs: 8192, takenAt: 128 })) {
    if (item[key] !== undefined && size(item[key]) > max) invalid();
  }
  if (item.faces !== undefined && (!Array.isArray(item.faces) || item.faces.length > 8)) invalid();
  if (item.labels !== undefined && (!Array.isArray(item.labels) || item.labels.length > 5)) invalid();
  for (const key of ['lat', 'lng', 'aes']) {
    if (item[key] != null && (typeof item[key] !== 'number' || !Number.isFinite(item[key]))) invalid();
  }
  if (item.lat != null && Math.abs(item.lat) > 90) invalid();
  if (item.lng != null && Math.abs(item.lng) > 180) invalid();
  if (item.burst != null && !validId(item.burst)) invalid();
  if (item.burstPick != null && !['auto', 'user'].includes(item.burstPick)) invalid();
  const num = (v, lo, hi) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi;
  for (const k of ['w', 'h', 'faceCount', 'humans', 'backs', 'fpDim']) {
    if (item[k] !== undefined && (!Number.isInteger(item[k]) || !num(item[k], 0, 100000))) invalid();
  }
  for (const k of ['utility', 'utilityLike', 'favorite']) if (item[k] !== undefined && typeof item[k] !== 'boolean') invalid();
  if (item.aes != null && !num(item.aes, -1, 1)) invalid();
  if (item.takenAt !== undefined && (typeof item.takenAt !== 'string' || !Number.isFinite(Date.parse(item.takenAt)))) invalid();
  if (item.fp !== undefined && (typeof item.fp !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(item.fp) || item.fp.length > 8192)) invalid();
  if (item.fpEnc !== undefined && item.fpEnc !== 'f16le') invalid();
  if (item.ph !== undefined && (typeof item.ph !== 'string' || !/^[a-fA-F0-9]{16}$/.test(item.ph))) invalid();
  if (item.dev !== undefined && (typeof item.dev !== 'string' || item.dev.length > 32)) invalid();
  if (item.resource !== undefined && item.resource !== 'photo') invalid();
  if (item.subtypes !== undefined && (!Array.isArray(item.subtypes) || item.subtypes.length > 20 || !item.subtypes.every(validId))) invalid();
  for (const k of ['sharp', 'ms']) if (item[k] !== undefined && !num(item[k], 0, 1e9)) invalid();
  for (const face of item.faces ?? []) {
    if (!object(face) || size(face) > 1024) invalid();
    for (const k of ['x', 'y', 'w', 'h', 'q']) if (face[k] !== undefined && !num(face[k], 0, 1)) invalid();
    for (const k of ['closed', 'ciClosed']) if (face[k] !== undefined && (!Array.isArray(face[k]) || face[k].length !== 2 || face[k].some((x) => typeof x !== 'boolean'))) invalid();
  }
  for (const label of item.labels ?? []) if (!Array.isArray(label) || label.length !== 2 || !validId(label[0]) || !num(label[1], 0.3, 1)) invalid();
  if (item.group !== undefined && (!object(item.group) || size(item.group) > 2048)) invalid();
  if (item.errors !== undefined && (!object(item.errors) || size(item.errors) > 4096)) invalid();
  if (size(item) > 40000) invalid();
}

export function createPhotoIntelFeature(db, { now = () => Date.now(), getAsset } = {}) {
  const sec = () => Math.floor(now() / 1000);
  const getIntel = (userId, deviceId, localId) => {
    const row = db.prepare('SELECT * FROM nweb_photo_intel WHERE user_id = ? AND device_id = ? AND local_id = ?').get(userId, deviceId, localId);
    return row ? { ...JSON.parse(row.data_json), assetId: row.asset_id } : null;
  };
  const putIntel = (userId, deviceId, items) => {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !validId(deviceId) || !Array.isArray(items) || items.length < 1 || items.length > 200) invalid();
    const rejected = [];
    const accepted = [];
    for (const item of items) {
      try {
        const normalized = normalizeIntel(item);
        validateIntel(normalized);
        accepted.push(normalized);
      } catch (err) {
        if (!(err instanceof TypeError)) throw err;
        rejected.push(typeof item?.localId === 'string' ? item.localId : null);
      }
    }
    items = accepted;
    writeTx(db, () => {
      const put = db.prepare(`INSERT INTO nweb_photo_intel (user_id,device_id,local_id,asset_id,src,rev_json,data_json,updated_at)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(user_id,device_id,local_id) DO UPDATE SET
        asset_id=excluded.asset_id,src=excluded.src,rev_json=excluded.rev_json,data_json=excluded.data_json,updated_at=excluded.updated_at`);
      for (const item of items) {
        const asset = getAsset({ userId, deviceId, localId: item.localId });
        put.run(userId, deviceId, item.localId, asset?.assetId ?? null, item.src ?? 'ios', JSON.stringify(item.rev ?? null), JSON.stringify(item), sec());
      }
    });
    return { accepted: items.length, rejected, bound: items.map((it) => ({ localId: it.localId, assetId: getAsset({ userId, deviceId, localId: it.localId })?.assetId })).filter((it) => it.assetId) };
  };
  // Mac 兜底没有 iOS 的 localId。用稳定的内部键写入同一张 intel 表，
  // 并在同一个短事务里再次检查 iOS 结果，避免迟到的手机结果被 Mac 覆盖。
  const putAssetIntel = (userId, assetId, item) => {
    if (!Number.isSafeInteger(userId) || userId <= 0 || !validId(assetId) || !object(item)) invalid();
    const localId = `asset:${assetId}`;
    const normalized = normalizeIntel({ ...item, localId, src: 'mac', resource: 'photo' });
    validateIntel(normalized);
    let state = 'written';
    writeTx(db, () => {
      if (db.prepare("SELECT 1 FROM nweb_photo_intel WHERE user_id=? AND asset_id=? AND src='ios' LIMIT 1").get(userId, assetId)) {
        state = 'ios_result';
        return;
      }
      db.prepare(`INSERT INTO nweb_photo_intel
        (user_id,device_id,local_id,asset_id,src,rev_json,data_json,updated_at)
        VALUES (?,?,?,?,?,?,?,?)
        ON CONFLICT(user_id,device_id,local_id) DO UPDATE SET
          asset_id=excluded.asset_id,src=excluded.src,rev_json=excluded.rev_json,
          data_json=excluded.data_json,updated_at=excluded.updated_at`)
        .run(userId, MAC_DEVICE_ID, localId, assetId, 'mac', JSON.stringify(normalized.rev ?? null), JSON.stringify(normalized), sec());
    });
    return { state, assetId, localId };
  };
  return { putIntel, putAssetIntel, getIntel, ...createPhotoCards(db, { now, getAsset }) };
}
