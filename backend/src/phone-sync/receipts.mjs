// Protocol 2 receipts are internal evidence, never an asset-id claim API.
import { createHash, randomUUID } from 'node:crypto';
import { MediaError } from '../media/service.mjs';
import { monthOf } from './pairs.mjs';

const digest = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const error = (status, code) => new MediaError(status, code, '备份设备或资源无法验证', { 'x-nweb-error':code, 'cache-control':'no-store' });
const validId = (v) => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v);

export function createPhoneReceipts({ db, store, media, config, pairs, now = () => Date.now() }) {
  if (config.phoneSync !== true) throw new Error('phone sync disabled');

  function scope(userId) {
    const cfg = media.immich.immichConfig();
    const b = store.immichBindings.get(userId);
    if (!cfg || !b || b.status !== 'ok' || b.serverId !== cfg.serverId || !b.immichUserId || b.createdAt == null) throw error(403, 'immich_not_bound');
    let domain = db.prepare("SELECT data FROM nweb_phone_record WHERE scope='domains' AND kind='domain' AND id=?").get(String(userId));
    if (!domain) { db.prepare("INSERT INTO nweb_phone_record VALUES('domains','domain',?,?)").run(String(userId),JSON.stringify({generation:randomUUID()})); domain=db.prepare("SELECT data FROM nweb_phone_record WHERE scope='domains' AND kind='domain' AND id=?").get(String(userId)); }
    return digest(['nweb-phone-scope-v1',userId,'immich',cfg.serverId,b.immichUserId,JSON.parse(domain.data).generation,b.createdAt]);
  }
  function device(userId, deviceId, epoch) {
    const s = scope(userId);
    const row = db.prepare('SELECT * FROM nweb_phone_device WHERE scope=? AND id=?').get(s,deviceId);
    if (!row) throw error(403,'phone_device_required');
    if (!Number.isSafeInteger(epoch) || row.epoch !== epoch) throw error(409,'epoch_conflict');
    return row;
  }
  function linkToken(userId, backupId, deviceId, epoch) {
    device(userId,deviceId,epoch);
    db.prepare('INSERT INTO nweb_phone_backup_token VALUES(?,?,?,?)').run(backupId,scope(userId),deviceId,epoch);
  }
  function token(userId, backupId, deviceId, epoch) {
    const row = db.prepare('SELECT * FROM nweb_phone_backup_token WHERE backup_device_id=?').get(backupId);
    if (!row || row.scope !== scope(userId) || row.phone_device_id !== deviceId || row.epoch !== epoch) throw error(403,'phone_device_required');
    device(userId,deviceId,epoch);
  }
  const localHash = (s,d,e,l) => digest(['nweb-phone-local-v1',s,d,e,l]);
  const validMeta = (m) => m && typeof m.localId === 'string' && m.localId.length > 0 && m.localId.length <= 512 && !/[\u0000-\u001f\u007f]/.test(m.localId) && Number.isSafeInteger(m.revision) && m.revision > 0 && ['original','current'].includes(m.version) && ['photo','video'].includes(m.role) && /^[0-9a-f]{40}$/.test(m.sha1 ?? '') && Number.isSafeInteger(m.bytes) && m.bytes > 0;
  // Returns the verified asset (truthy) or false.
  async function verify(userId, meta, assetId) {
    if (!validId(assetId)) return false;
    const before = scope(userId);
    const v = media.immich.viewer(userId);
    const cfg = media.immich.immichConfig();
    try {
      await media.net.guard.check(cfg.url);
      const response = await (media.net.fetchImpl ?? fetch)(`${String(cfg.url).replace(/\/+$/,'').replace(/\/api$/,'')}/api/assets/${encodeURIComponent(assetId)}`, { headers:{accept:'application/json','x-api-key':v.cred.apiKey}, redirect:'manual', signal:AbortSignal.timeout(10000) });
      if (!response.ok) return false;
      const a = await response.json();
      const hash = typeof a.checksum === 'string' && /^[A-Za-z0-9+/]{27}=$/.test(a.checksum) ? Buffer.from(a.checksum,'base64').toString('hex') : a.checksum;
      if (before !== scope(userId) || a.id !== assetId || a.ownerId !== v.me || a.isTrashed !== false || a.isOffline === true || hash !== meta.sha1 || !Number.isSafeInteger(a.exifInfo?.fileSizeInByte) || a.exifInfo.fileSizeInByte !== meta.bytes) return false;
      await media.net.guard.check(cfg.url);
      const original = await (media.net.fetchImpl ?? fetch)(`${String(cfg.url).replace(/\/+$/,'').replace(/\/api$/,'')}/api/assets/${encodeURIComponent(assetId)}/original`, {headers:{'x-api-key':v.cred.apiKey,range:'bytes=0-0'},redirect:'manual',signal:AbortSignal.timeout(10000)});
      const range = /^bytes 0-0\/(\d+)$/.exec(original.headers.get('content-range') ?? '');
      await original.body?.cancel();
      return original.status === 206 && range !== null && Number(range[1]) === meta.bytes && before === scope(userId) && a;
    } catch { return false; }
  }
  function seal(userId, metadata, { allowMissingBytes = false } = {}) {
    if (!validMeta(allowMissingBytes && metadata?.bytes === null ? {...metadata,bytes:1} : metadata)) throw error(400,'phone_metadata_required');
    device(userId,metadata.deviceId,metadata.epoch);
    const s = scope(userId);
    const {localId, ...rest} = metadata;
    return {...rest, localHash:localHash(s,metadata.deviceId,metadata.epoch,localId), sealedScope:s};
  }
  async function record(userId, metadata, assetId, status) {
    return recordInternal(userId,metadata,assetId,status,false);
  }
  async function recordSealed(userId, metadata, assetId, status) {
    return recordInternal(userId,metadata,assetId,status,true);
  }
  async function recordInternal(userId, metadata, assetId, status, sealed) {
    if (!validMeta(sealed ? {...metadata,localId:'_'} : metadata) || (sealed && !/^[0-9a-f]{64}$/.test(metadata.localHash ?? '')) || !['created','duplicate'].includes(status)) throw error(400,'phone_metadata_required');
    device(userId,metadata.deviceId,metadata.epoch);
    const s = scope(userId);
    if (sealed && metadata.sealedScope !== s) throw error(409,'account_changed');
    const asset = await verify(userId,metadata,assetId);
    if (!asset) { if(status==='created') throw error(502,'phone_verification_unavailable');return { verified:false }; }
    device(userId,metadata.deviceId,metadata.epoch);
    if (scope(userId) !== s) throw error(409,'account_changed');
    const hash = sealed ? metadata.localHash : localHash(s,metadata.deviceId,metadata.epoch,metadata.localId);
    const timestamp = new Date(now()).toISOString();
    db.prepare(`INSERT OR IGNORE INTO nweb_phone_receipt VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(),s,metadata.deviceId,metadata.epoch,hash,metadata.revision,metadata.version,metadata.role,metadata.sha1,metadata.bytes,assetId,status,timestamp,monthOf(asset));
    const row = db.prepare(`SELECT id FROM nweb_phone_receipt WHERE scope=? AND device_id=? AND epoch=? AND local_hash=? AND revision=? AND version=? AND role=? AND sha1=? AND bytes=? AND asset_id=?`).get(s,metadata.deviceId,metadata.epoch,hash,metadata.revision,metadata.version,metadata.role,metadata.sha1,metadata.bytes,assetId);
    // The upload is already visible. When both versions of an edited photo are known, NWEB shows one.
    if (!metadata.liveVideo) {
      const other = db.prepare('SELECT asset_id,month FROM nweb_phone_receipt WHERE scope=? AND device_id=? AND epoch=? AND local_hash=? AND revision=? AND role=? AND version=? ORDER BY verified_at DESC LIMIT 1')
        .get(s,metadata.deviceId,metadata.epoch,hash,metadata.revision,metadata.role,metadata.version==='current'?'original':'current');
      if (other) {
        const current = metadata.version==='current' ? {id:assetId,month:monthOf(asset)} : {id:other.asset_id,month:other.month};
        const original = metadata.version==='current' ? {id:other.asset_id,month:other.month} : {id:assetId,month:monthOf(asset)};
        pairs.add({serverId:media.immich.viewer(userId).serverId,userId,originalId:original.id,currentId:current.id,originalMonth:original.month,currentMonth:current.month});
      }
    }
    return { verified:true, receiptId:row.id };
  }
  async function resolve(userId, deviceId, epoch, localId, revision, manifest) {
    device(userId,deviceId,epoch);
    const s = scope(userId), resources = [], reasons = [];
    for (const r of manifest?.resources ?? []) {
      const meta = { ...r,deviceId,epoch,localId,revision };
      if (!validMeta(meta)) { reasons.push('verification_unavailable'); continue; }
      const rows = db.prepare(`SELECT * FROM nweb_phone_receipt WHERE scope=? AND device_id=? AND epoch=? AND local_hash=? AND revision=? AND version=? AND role=? AND sha1=? AND bytes=?`).all(s,deviceId,epoch,localHash(s,deviceId,epoch,localId),revision,r.version,r.role,r.sha1,r.bytes);
      let found = null;
      for (const row of rows) if (await verify(userId,meta,row.asset_id)) { found = row; break; }
      if (!found) { reasons.push(rows.length ? 'verification_unavailable' : `${r.version}_missing`); continue; }
      resources.push({version:r.version,role:r.role,sha1:r.sha1,bytes:r.bytes,assetId:found.asset_id,verifiedAt:found.verified_at,status:found.status,createdByPhone:Boolean(db.prepare("SELECT 1 FROM nweb_phone_receipt WHERE scope=? AND asset_id=? AND status='created'").get(s,found.asset_id))});
    }
    device(userId,deviceId,epoch);
    if (scope(userId) !== s) throw error(409,'account_changed');
    return {resources,reasons};
  }
  return {scope,device,record,resolve,linkToken,token,seal,recordSealed};
}
