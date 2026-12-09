// 照片备份（BI3）：手机 → NWEB 后端 → 上传者本人绑定的 Immich 账号。
// 设计：13-Immich接入-架构与接口约定.md §5.6、§5.7、§6.7；苹果「照片后台上传扩展」的服务端要求：17-照片后台上传-服务端要求.md；
// 交付说明（接口、令牌、运维要求、没验证的点）：20-照片备份-服务端交付说明.md。路由在 routes/photos-backup.mjs，只做参数校验。
//
// 两种上传：
//   直通（驱动 A 的普通请求）：请求体边收边包成 multipart 转给 Immich（media/immich-upload.mjs），不落盘、不在内存里攒。
//   续传（请求头带 Upload-Complete / Upload-Incomplete / Upload-Draft-Interop-Version，即苹果的系统上传，或 iOS 17+ 的 URLSession 自动续传）：
//     先发 104（带续传地址），字节边收边写临时文件；断了以后 HEAD 取偏移、PATCH 续上；收全后从临时文件转给 Immich，删临时文件。
//     Immich 没有续传接口，所以续传只在「手机 → NWEB」这一段。NWEB_BACKUP_RESUMABLE=off 时不认这些头，一律直通，OPTIONS 回 501。
// 去重：/check 成批问 Immich（bulk-upload-check）；上传时有 SHA-1 就先问一次（重复就不传），并转成 x-immich-checksum；续传的收全后自己算 SHA-1。
// 实况照片：两半各传一次、带同一个 X-NWEB-Live；视频那一半以 hidden 上传；照片那一半到时视频已在就带 livePhotoVideoId，
//   否则等视频到了再 PUT /assets/{照片} 补上关联。顺序无所谓。
// 日志：不记文件名、哈希、令牌、Key（13 §8 第 10 条），只记次数和种类。

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createReadStream, createWriteStream, mkdirSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { once } from 'node:events';
import { MediaError } from './service.mjs';
import { SourceError } from './source.mjs';
import { createImmichUploader } from './immich-upload.mjs';
import { createLimiter as createRateLimiter } from '../ratelimit.mjs';

export const BACKUP_MAX_CHECK = 200;           // /check 一批最多（13 §5.7 我们定的）
export const BACKUP_MAX_CONCURRENT = 4;        // 每成员同时在传（13 §8 第 9 条）；也是 config 里给引擎的并发上限
export const BACKUP_MAX_TOTAL = 32;            // 全站同时在传
export const BACKUP_MAX_BYTES = 100 * 1024 ** 3; // 单个原件上限 100 GiB（= OPTIONS 的 Upload-Limit；实际还受反向代理和磁盘限制）
export const BACKUP_MAX_DEVICES = 10;          // 每人最多几把设备令牌
export const BACKUP_MAX_OPEN_UPLOADS = 32;     // 每人最多几个没收完的续传会话
export const UPLOAD_TTL_MS = 24 * 3600_000;    // 续传会话 24 小时没动静就删（17 §3）
export const DISK_RESERVE_BYTES = 512 * 1024 ** 2; // 临时目录至少留这么多
export const REPORT_MIN_INTERVAL_MS = 10 * 60_000; // 进度上报最多每 10 分钟写一次库
export const DEVICE_TOKEN_PREFIX = 'nweb_dev_';
const DEVICE_TOUCH_MS = 5 * 60_000;
const QUOTA_TTL_MS = 15_000;
const STORAGE_TTL_MS = 30_000;
const TYPES_TTL_MS = 10 * 60_000;

export const RESOURCES = Object.freeze(['photo', 'video', 'live-photo', 'live-video']);

// 文件扩展名 → MIME；苹果的 UTI → 扩展名（扩展发来的请求可能没有 Content-Type，按 X-NWEB-UTI 或文件名推断，17 §3）。
const MIME_BY_EXT = Object.freeze({
  heic: 'image/heic', heif: 'image/heif', hif: 'image/heif', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', dng: 'image/x-adobe-dng', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', jxl: 'image/jxl',
  mov: 'video/quicktime', mp4: 'video/mp4', m4v: 'video/x-m4v', '3gp': 'video/3gpp', avi: 'video/x-msvideo', mkv: 'video/x-matroska', webm: 'video/webm',
});
const EXT_BY_MIME = Object.freeze(Object.fromEntries(Object.entries(MIME_BY_EXT).reverse().map(([e, m]) => [m, e])));
const EXT_BY_UTI = Object.freeze({
  'public.heic': 'heic', 'public.heif': 'heif', 'public.jpeg': 'jpg', 'public.png': 'png', 'com.compuserve.gif': 'gif', 'public.avif': 'avif',
  'org.webmproject.webp': 'webp', 'com.adobe.raw-image': 'dng', 'public.tiff': 'tiff', 'com.microsoft.bmp': 'bmp',
  'com.apple.quicktime-movie': 'mov', 'public.mpeg-4': 'mp4', 'com.apple.m4v-video': 'm4v', 'public.3gpp': '3gp',
});
const VIDEO_EXT = new Set(['mov', 'mp4', 'm4v', '3gp', 'avi', 'mkv', 'webm']);

const extOf = (name) => { const m = /\.([A-Za-z0-9]{1,8})$/.exec(name); return m ? m[1].toLowerCase() : ''; };
const sha256 = (s) => createHash('sha256').update(s).digest('hex');
const isoOrNull = (v) => {
  if (typeof v !== 'string' || !v || v.length > 64) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

export const looksLikeDeviceToken = (t) => typeof t === 'string' && new RegExp(`^${DEVICE_TOKEN_PREFIX}[0-9A-Za-z]{43}$`).test(t);
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
export function generateDeviceToken() {
  let body = '';
  while (body.length < 43) for (const b of randomBytes(64)) { if (b < 248) body += ALPHABET[b % 62]; if (body.length === 43) break; }
  return DEVICE_TOKEN_PREFIX + body;
}
const hashToken = (t) => createHash('sha256').update(t).digest('hex');

// 带 x-nweb-error 头的错误：扩展只读得到状态码和响应头（17 §1），把错误码也放进头里，扩展的日志里能看到原因。
const bErr = (status, code, message, headers = {}, extra) => new MediaError(status, code, message, { 'x-nweb-error': code, 'cache-control': 'no-store', ...headers }, extra);
export const BACKUP_ERR = {
  notImmich: () => bErr(404, 'feature_unavailable', '照片来源不是 Immich，不能同步'),
  notBound: () => bErr(403, 'immich_not_bound', '请先在设置里绑定你的 Immich 账号'),
  keyInsufficient: () => bErr(403, 'immich_key_insufficient', '绑定的 Immich 密钥没有上传权限，请在设置里重新绑定 Immich 账号'),
  accountChanged: () => bErr(409, 'account_changed', '绑定的 Immich 账号变了，请在相册同步页确认后重新开始'),
  badToken: () => bErr(401, 'bad_token', '设备同步令牌无效、已吊销或已失效'),
  unauthenticated: () => bErr(401, 'unauthenticated', '请先登录'),
  tokenNotAllowed: () => bErr(403, 'token_not_allowed', '设备同步令牌只能用于相册同步上传'),
  tokenScope: () => bErr(403, 'token_scope', '这个访问令牌没有照片的写权限（photos:write）'),
  rateLimited: (ms) => bErr(429, 'rate_limited', '尝试次数太多了，请稍后再试', { 'retry-after': String(Math.ceil(ms / 1000)) }),
  busy: () => bErr(503, 'media_busy', '正在传的太多了，请稍后再试', { 'retry-after': '5' }),
  noSpace: () => bErr(503, 'backup_no_space', '服务器临时空间不够，请稍后再试', { 'retry-after': '60' }),
  tooManyUploads: () => bErr(429, 'too_many_uploads', `同时最多 ${BACKUP_MAX_OPEN_UPLOADS} 个没传完的上传`, { 'retry-after': '60' }),
  lengthRequired: () => bErr(411, 'length_required', '请求要带 Content-Length'),
  empty: () => bErr(400, 'bad_request', '文件是空的'),
  badRequest: (m) => bErr(400, 'bad_request', m),
  tooLarge: () => bErr(413, 'too_large', '文件太大了'),
  unsupported: () => bErr(415, 'unsupported_format', 'Immich 不支持这种文件格式'),
  quota: () => bErr(507, 'quota_exceeded', '你在 Immich 里的空间用完了'),
  storageFull: () => bErr(507, 'storage_full', 'Immich 服务器的磁盘满了'),
  unavailable: () => bErr(502, 'immich_unavailable', '暂时连不上 Immich，请稍后再试'),
  error: () => bErr(502, 'immich_error', 'Immich 出错了，请稍后再试'),
  aborted: () => bErr(400, 'upload_aborted', '上传中途断了'),
  uploadNotFound: () => bErr(404, 'upload_not_found', '没有这个上传，或者已经过期'),
  offsetMismatch: (cur) => bErr(409, 'offset_mismatch', '续传的位置对不上', { 'upload-offset': String(cur) }),
  lengthMismatch: () => bErr(400, 'length_mismatch', '文件长度对不上'),
  deviceLimit: () => bErr(409, 'device_limit', `每人最多 ${BACKUP_MAX_DEVICES} 台设备，请先吊销不用的`),
  deviceNotFound: () => bErr(404, 'not_found', '没有这台设备'),
};

/**
 * @param {object} o
 * @param {object} o.store   用 backup、immichBindings、users
 * @param {object} o.config  用 dataDir、publicOrigin、backup.{resumable, tmpDir}、trustProxy
 * @param {object} o.media   media/service.mjs（media.immich、media.net）
 */
export function createBackupService({ store, config, media, log = () => {}, now = () => Date.now(), opts = {} }) {
  const im = media.immich;
  const bs = store.backup;
  const sec = () => Math.floor(now() / 1000);
  const tmpDir = opts.tmpDir ?? config.backup?.tmpDir ?? join(config.dataDir, 'tmp', 'backup-uploads');
  const resumableOn = () => (opts.resumable ?? config.backup?.resumable) !== false;
  const idleMs = opts.idleMs ?? 120_000;
  const maxPerUser = opts.maxConcurrent ?? BACKUP_MAX_CONCURRENT;
  const uploaders = new Map();
  const cache = new Map(); // 小缓存：配额、磁盘、支持的格式
  const active = new Map(); // userId → 正在传的个数
  let activeTotal = 0;
  const writers = new Map(); // 续传会话 id → { abort(), done }
  const requests = new Map(); // userId → 在途上传的 AbortController
  const liveLocks = new Map();
  const deviceFailures = createRateLimiter({ max: 20, windowMs: 60_000, now });
  const lastTouch = new Map();
  let sweepTimer = null;

  // 成员解绑 Immich（自己解绑、管理员强制解绑）、管理员断开 Immich：设备备份令牌一并作废（17 §2）。
  // 绑定模块（immich-binding.mjs，BI1）没有留钩子，这里在它返回的对象上包一层（不改它的行为）。
  // 另有一道兜底：令牌记着签发时绑定行的 created_at，解绑后重绑生成的新行对不上也会作废（同一秒内重绑时这道兜不住，靠上面这层）。
  if (im?.binding && !im.binding.__backupWrapped) {
    const b = im.binding;
    const unbind = b.unbind; const forceUnbind = b.forceUnbind; const removeAll = b.removeAll;
    b.unbind = async (userId, ...rest) => { const r = await unbind(userId, ...rest); bs.devices.removeUser(userId); return r; };
    b.forceUnbind = async (userId, ...rest) => { const r = await forceUnbind(userId, ...rest); bs.devices.removeUser(userId); return r; };
    b.removeAll = (...rest) => { const r = removeAll(...rest); bs.devices.removeAll(); return r; };
    Object.defineProperty(b, '__backupWrapped', { value: true });
  }

  function uploaderFor(url) {
    let u = uploaders.get(url);
    if (!u) { uploaders.clear(); u = createImmichUploader({ baseUrl: url, guard: media.net.guard, fetchImpl: media.net.fetchImpl }); uploaders.set(url, u); }
    return u;
  }
  async function cached(key, ttl, fn) {
    const e = cache.get(key);
    if (e && now() - e.at < ttl) return e.value;
    const value = await fn();
    cache.set(key, { at: now(), value });
    if (cache.size > 2000) cache.delete(cache.keys().next().value);
    return value;
  }

  // ---- 谁在传 ----
  // auth = { userId, via:'session'|'token'|'device', deviceId?, device? }
  // → { v, up }。照片来源不是 Immich → 404 feature_unavailable；没绑定 / 已失效 → 403 immich_not_bound；设备令牌签发后换了账号 → 409。
  function requireActiveUser(userId) {
    const user = store.users.getById(userId);
    if (!user || user.disabled) throw BACKUP_ERR.unauthenticated();
  }

  function requireUpload(auth) {
    requireActiveUser(auth.userId);
    if (auth.uploadSignal?.aborted) throw BACKUP_ERR.unauthenticated();
  }

  // 登记在异步预检之前；停用后即使马上恢复，这次旧请求也不能继续。
  const trackUpload = (fn) => async (auth, ...args) => {
    const ctl = new AbortController();
    let pending = requests.get(auth.userId);
    if (!pending) { pending = new Set(); requests.set(auth.userId, pending); }
    pending.add(ctl);
    try {
      return await fn({ ...auth, uploadSignal: ctl.signal }, ...args);
    } catch (err) {
      if (ctl.signal.aborted) throw BACKUP_ERR.unauthenticated();
      throw err;
    } finally {
      pending.delete(ctl);
      if (!pending.size) requests.delete(auth.userId);
    }
  };

  function ready(auth) {
    requireUpload(auth);
    const cfg = im.immichConfig();
    if (!cfg || !im.active()) throw BACKUP_ERR.notImmich();
    let v;
    try { v = im.viewer(auth.userId); } catch (err) {
      if (err instanceof MediaError && err.code === 'immich_not_bound') throw BACKUP_ERR.notBound();
      throw err;
    }
    if (auth.device && auth.device.immichUserId !== v.me) throw BACKUP_ERR.accountChanged();
    return { v, up: uploaderFor(cfg.url) };
  }

  // SourceError（JSON 小接口）→ MediaError
  function mapJsonError(err, v) {
    if (!(err instanceof SourceError)) return err;
    if (err.kind === 'unauthorized') { im.binding.markInvalid(v.userId); return BACKUP_ERR.notBound(); }
    if (err.kind === 'forbidden') return BACKUP_ERR.keyInsufficient();
    if (err.kind === 'unavailable' || err.kind === 'url_rejected') return BACKUP_ERR.unavailable();
    if (err.kind === 'busy') return BACKUP_ERR.busy();
    return BACKUP_ERR.error();
  }
  function mapUploadError(err, v) {
    if (!(err instanceof SourceError)) return err;
    switch (err.kind) {
      case 'quota': return BACKUP_ERR.quota();
      case 'unsupported': return BACKUP_ERR.unsupported();
      case 'too_large': return BACKUP_ERR.tooLarge();
      case 'client_aborted': return BACKUP_ERR.aborted();
      case 'bad_request': return BACKUP_ERR.error();
      default: return mapJsonError(err, v);
    }
  }

  // ---- 设备令牌（17 §2） ----
  function deviceStatus(d) {
    const cfg = im.immichConfig();
    const b = store.immichBindings.get(d.userId);
    if (!cfg || !b || b.serverId !== d.serverId || cfg.serverId !== d.serverId || b.createdAt !== d.boundAt) return 'invalid';
    if (b.immichUserId !== d.immichUserId) return 'account_changed';
    return b.status === 'ok' ? 'ok' : 'invalid';
  }
  const deviceView = (d) => ({
    id: d.id, deviceName: d.deviceName, purpose: d.purpose, accountId: d.immichUserId,
    createdAt: new Date(d.createdAt * 1000).toISOString(), lastUsedAt: d.lastUsedAt ? new Date(d.lastUsedAt * 1000).toISOString() : null, status: deviceStatus(d),
  });

  function createDevice(userId, { deviceName, purpose, phoneDeviceId, phoneEpoch }) {
    if (phoneOn()) phoneReceipts().device(userId,phoneDeviceId,phoneEpoch);
    const cfg = im.immichConfig();
    if (!cfg || !im.active()) throw BACKUP_ERR.notImmich();
    const b = store.immichBindings.get(userId);
    const c = im.binding.cred(userId);
    if (!b || !c || b.serverId !== cfg.serverId) throw BACKUP_ERR.notBound();
    const token = generateDeviceToken();
    const d = bs.devices.add({
      id: crypto.randomUUID(), userId, tokenHash: hashToken(token), deviceName, purpose, serverId: cfg.serverId, immichUserId: b.immichUserId, boundAt: b.createdAt,
    }, { max: BACKUP_MAX_DEVICES, limitError: BACKUP_ERR.deviceLimit });
    if (phoneOn()) {
      try { phoneReceipts().linkToken(userId,d.id,phoneDeviceId,phoneEpoch); }
      catch (err) { bs.devices.remove(userId,d.id); throw err; }
    }
    return { id: d.id, token, accountId: d.immichUserId, deviceName: d.deviceName, createdAt: new Date(d.createdAt * 1000).toISOString() };
  }
  const listDevices = (userId) => bs.devices.list(userId).map(deviceView);
  function revokeDevice(userId, id) {
    if (phoneOn()) return revokePhoneLinked(userId, id);
    if (typeof id !== 'string' || id.length > 64 || !bs.devices.remove(userId, id)) throw BACKUP_ERR.deviceNotFound();
    lastTouch.delete(id);
  }
  // 跟随手机相册：注销当前代的令牌也移除那台手机（连同它的其他令牌）。
  function revokePhoneLinked(userId, id) {
    if (typeof id !== 'string' || id.length > 64 || bs.devices.get(id)?.userId!==userId) throw BACKUP_ERR.deviceNotFound();
    const sync=media.phoneSync;const link=sync.db.prepare('SELECT * FROM nweb_phone_backup_token WHERE backup_device_id=?').get(id);
    if(link&&sync.db.prepare('SELECT epoch FROM nweb_phone_device WHERE scope=? AND id=?').get(link.scope,link.phone_device_id)?.epoch===link.epoch)sync.retireDevice(link.scope,link.phone_device_id);
    bs.devices.remove(userId,id);
    lastTouch.delete(id);
  }
  // 「退出所有设备」、管理员停用：全部作废。
  const revokeAllDevices = (userId) => phoneOn() ? bs.devices.list(userId).forEach((d) => { if (bs.devices.get(d.id)) revokePhoneLinked(userId, d.id); }) : bs.devices.removeUser(userId);

  // Authorization: Bearer nweb_dev_… → { auth } | { error }。addr：来源地址（失败限速）。
  function authenticateDevice(raw, addr) {
    const wait = deviceFailures.blocked(addr);
    if (wait) return { error: BACKUP_ERR.rateLimited(wait) };
    const fail = () => { deviceFailures.hit(addr); return { error: BACKUP_ERR.badToken() }; };
    if (!looksLikeDeviceToken(raw)) return fail();
    const hash = hashToken(raw);
    const d = bs.devices.byHash(hash);
    if (!d || !timingSafeEqual(Buffer.from(d.tokenHash), Buffer.from(hash))) return fail();
    const user = store.users.getById(d.userId);
    if (!user || user.disabled) return { error: BACKUP_ERR.unauthenticated() };
    const st = deviceStatus(d);
    if (st === 'invalid') return fail();
    if (st === 'account_changed') return { error: BACKUP_ERR.accountChanged() };
    const ms = now();
    if (!lastTouch.has(d.id) || ms - lastTouch.get(d.id) >= DEVICE_TOUCH_MS) {
      lastTouch.set(d.id, ms);
      bs.devices.touch(d.id, sec());
      if (lastTouch.size > 10_000) lastTouch.delete(lastTouch.keys().next().value);
    }
    return { auth: { userId: d.userId, via: 'device', deviceId: d.id, device: d } };
  }

  // 管理员：每人几台设备、最近使用，没有设备名和令牌。users：[{ id, name }]
  function adminCounts(users) {
    const by = new Map(bs.devices.counts().map((r) => [r.userId, r]));
    const members = users.map((u) => {
      const r = by.get(u.id);
      return { userId: u.id, name: u.name, devices: r?.devices ?? 0, lastUsedAt: r?.lastUsedAt ? new Date(r.lastUsedAt * 1000).toISOString() : null };
    });
    return { members, totalDevices: members.reduce((n, m) => n + m.devices, 0) };
  }

  // ---- 配置（GET /config） ----
  async function supportedTypes(v, up) {
    try { return await cached(`types|${v.serverId}`, TYPES_TTL_MS, () => up.mediaTypes(v.cred)); } catch { return null; }
  }
  async function quotaOf(v) {
    try { return await cached(`quota|${v.userId}|${v.me}`, QUOTA_TTL_MS, async () => (await v.src.me(v.cred)).quota); } catch { return null; }
  }
  async function storageOf(v, up) {
    try { return await cached(`storage|${v.serverId}|${v.userId}`, STORAGE_TTL_MS, () => up.storage(v.cred)); } catch { return null; }
  }

  async function getConfig(auth) {
    const base = { maxCheck: BACKUP_MAX_CHECK, maxConcurrent: maxPerUser, resumable: resumableOn(), maxBytes: BACKUP_MAX_BYTES, serverTime: new Date(now()).toISOString(), ...(config.phoneSync === true ? { phoneSync: { version: 1, originalRequired: true, deviceRegistrationRequired: true } } : {}) };
    let r;
    try { r = ready(auth); } catch (err) {
      if (err instanceof MediaError && (err.code === 'feature_unavailable' || err.code === 'immich_not_bound' || err.code === 'media_not_configured')) {
        return { enabled: false, reason: err.code === 'immich_not_bound' ? 'not_bound' : 'not_immich', accountId: null, accountName: null, ...base, supported: null, quota: null };
      }
      throw err;
    }
    const { v, up } = r;
    const types = await supportedTypes(v, up);
    const quota = await quotaOf(v);
    const row = store.immichBindings.get(auth.userId);
    return { enabled: true, accountId: v.me, accountName: row?.immichUserName ?? '', ...base, supported: types ? { image: types.image, video: types.video } : null, quota, reason: null };
  }

  // ---- 查重（POST /check） ----
  // items：[{ id, sha1 }]（路由已校验）→ { results:[{ id, action:'upload'|'skip', assetId?, trashed?, reason? }] }，和请求一一对应、顺序相同。
  async function check(auth, items) {
    const { v, up } = ready(auth);
    let rows;
    try { rows = await up.bulkUploadCheck(v.cred, items.map((x) => ({ id: x.id, checksum: x.sha1 }))); } catch (err) { throw mapJsonError(err, v); }
    // Immich 按请求顺序一一回；对不上时按 id 找。
    const aligned = rows.length === items.length && rows.every((r, i) => r.id === items[i].id);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const results = items.map((it, i) => {
      const r = aligned ? rows[i] : byId.get(it.id);
      if (r && r.action === 'reject' && r.reason === 'duplicate' && r.assetId) return { id: it.id, action: 'skip', assetId: r.assetId, trashed: r.trashed, reason: 'duplicate' };
      if (r && r.action === 'reject' && r.reason === 'unsupported-format') return { id: it.id, action: 'upload', reason: 'unsupported' };
      return { id: it.id, action: 'upload' };
    });
    if (phoneOn()) for (let i = 0; i < results.length; i++) {
      const result = results[i], meta = items[i].phone;
      if (auth.via === 'device') {
        if (!meta) throw bErr(403,'phone_device_required','请重新签发设备令牌');
        phoneReceipts().token(auth.userId,auth.deviceId,meta.deviceId,meta.epoch);
      }
      if (meta) phoneReceipts().device(auth.userId,meta.deviceId,meta.epoch);
      if (result.action !== 'skip') continue;
      result.verified = false;
      if (meta && !result.trashed) Object.assign(result, await phoneReceipts().record(auth.userId,meta,result.assetId,'duplicate'));
    }
    return { results };
  }

  // ---- 上传的请求头 → 元数据（13 §6.7、17 §3） ----
  // get(name) → 头的值 | undefined
  function parseMeta(get) {
    let name = 'file';
    const raw = get('x-nweb-filename');
    if (raw !== undefined) {
      if (raw.length > 1024) throw BACKUP_ERR.badRequest('文件名太长了');
      try { name = decodeURIComponent(raw); } catch { name = raw; }
    }
    name = name.split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200) || 'file';
    if (name.startsWith('.')) name = `file${name}`;
    const uti = (get('x-nweb-uti') ?? '').slice(0, 128);
    const ctRaw = (get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    const ctGeneric = !ctRaw || ctRaw === 'application/octet-stream' || !/^[a-z]+\/[a-z0-9.+-]+$/.test(ctRaw);
    let ext = extOf(name);
    if (!ext || !MIME_BY_EXT[ext]) {
      const guess = EXT_BY_UTI[uti] ?? (ctGeneric ? null : EXT_BY_MIME[ctRaw]);
      if (guess && !ext) { ext = guess; name = `${name}.${ext}`; }
    }
    const type = !ctGeneric ? ctRaw : MIME_BY_EXT[ext] ?? 'application/octet-stream';
    const resRaw = get('x-nweb-resource');
    if (resRaw !== undefined && !RESOURCES.includes(resRaw)) throw BACKUP_ERR.badRequest('X-NWEB-Resource 只能是 photo、video、live-photo 或 live-video');
    const resource = resRaw ?? null;
    const kind = resource === 'video' || resource === 'live-video' ? 'video' : resource ? 'photo' : (type.startsWith('video/') || VIDEO_EXT.has(ext) ? 'video' : 'photo');
    const liveRaw = get('x-nweb-live');
    // 组号只留哈希（手机的本机标识不进库、不进续传会话）。
    const liveHash = resource && resource.startsWith('live') && typeof liveRaw === 'string' && liveRaw.trim() && liveRaw.length <= 512 ? sha256(liveRaw.trim()) : null;
    const created = isoOrNull(get('x-nweb-created'));
    const modified = isoOrNull(get('x-nweb-modified'));
    if (created === undefined || modified === undefined) throw BACKUP_ERR.badRequest('X-NWEB-Created / X-NWEB-Modified 要是 ISO 时间');
    // 拍摄时间缺了用现在（Immich 收到后还会从 EXIF 里读一遍；这里只是它必填的兜底）。
    const createdAt = created ?? new Date(now()).toISOString();
    const fav = get('x-nweb-favorite');
    // 手机按 PhotoKit mediaSubtypes 带来的「截图 / 录屏」标记（I-008）；别的值一律当没有。
    const shotRaw = get('x-nweb-subtype');
    const shot = shotRaw === 'screenshot' ? 'screenshot' : shotRaw === 'screen-recording' ? 'recording' : null;
    const durRaw = get('x-nweb-duration');
    let durationMs = null;
    if (durRaw !== undefined && durRaw !== '') {
      const d = Number(durRaw);
      if (!Number.isFinite(d) || d < 0 || d > 864000) throw BACKUP_ERR.badRequest('X-NWEB-Duration 是秒数');
      durationMs = Math.round(d * 1000);
    }
    const shaRaw = get('x-nweb-sha1');
    let sha1 = null;
    if (shaRaw !== undefined && shaRaw !== '') {
      if (/^[0-9a-fA-F]{40}$/.test(shaRaw)) sha1 = shaRaw.toLowerCase();
      else if (/^[A-Za-z0-9+/]{27}=$/.test(shaRaw)) sha1 = Buffer.from(shaRaw, 'base64').toString('hex');
      else throw BACKUP_ERR.badRequest('X-NWEB-Sha1 要是 40 位十六进制或 base64');
    }
    const localId = get('x-nweb-local-id') ?? null;
    if (localId !== null && (localId.length === 0 || localId.length > 512 || /[\u0000-\u001f\u007f]/.test(localId))) throw BACKUP_ERR.badRequest('本机照片标识无效');
    const priority = get('x-nweb-priority') ?? 'normal';
    if (!['post', 'kept', 'normal', 'deferred'].includes(priority)) throw BACKUP_ERR.badRequest('上传优先级无效');
    const intelState = get('x-nweb-intel') ?? null;
    if (intelState !== null && !['sent', 'ready', 'pending'].includes(intelState)) throw BACKUP_ERR.badRequest('体检状态无效');
    const account = get('x-nweb-account');
    // 改过的照片：原图和编辑版各传一次（X-NWEB-Edited: 1），版本在 X-NWEB-Version；两张在 Immich 里的堆叠由手机随后调 /stack。
    const version = get('x-nweb-version');
    const edited = get('x-nweb-edited') === '1' && ['original', 'current'].includes(version);
    return {
      localId, priority, intelState, name, ext, type, kind, resource, liveHash, created: createdAt, modified: modified ?? createdAt, edited, version,
      shot, favorite: fav === '1' || fav === 'true', durationMs: kind === 'video' ? durationMs : null, sha1,
      account: typeof account === 'string' && account ? account.slice(0, 128) : null,
      driver: (get('x-nweb-driver') ?? '').slice(0, 16),
    };
  }

  const phoneOn = () => config.phoneSync === true;
  // 开着跟随手机相册时，没有本机照片标识的上传（网页选择上传）是普通上传：不走协议 2、不登记绑定（docs/34 §7 末段）。
  const phoneUp = (meta) => phoneOn() && !meta?.plain;
  const phoneReceipts = () => {
    const r = media.phoneSync?.receipts;
    if (!r) throw bErr(503, 'phone_sync_unavailable', '手机相册同步暂不可用');
    return r;
  };
  function phoneMeta(auth, meta, get, length = null) {
    if (!phoneOn()) return;
    const number = (x) => typeof x === 'string' && /^[1-9][0-9]*$/.test(x) && Number.isSafeInteger(Number(x)) ? Number(x) : null;
    const rawBytes = get('x-nweb-resource-bytes');
    const missingExtBytes = meta.driver === 'ext' && rawBytes === undefined;
    const p = { deviceId:get('x-nweb-phone-device'), epoch:number(get('x-nweb-phone-epoch')), localId:meta.localId,
      revision:number(get('x-nweb-manifest-revision')), version:get('x-nweb-version'), role:meta.kind, liveVideo:meta.resource==='live-video',
      sha1:meta.sha1, bytes:number(rawBytes) };
    if (!p.deviceId || !p.epoch || !p.localId || !p.revision || !['original','current'].includes(p.version) || !p.sha1 || (!p.bytes && !missingExtBytes) || !meta.resource) throw bErr(400, 'phone_metadata_required', '请提供完整备份元数据');
    if (length !== null && p.bytes !== null && length !== p.bytes) throw BACKUP_ERR.lengthMismatch();
    const receipts = phoneReceipts();
    receipts.device(auth.userId,p.deviceId,p.epoch);
    if (auth.via === 'device') receipts.token(auth.userId,auth.deviceId,p.deviceId,p.epoch);
    meta.phone = p;
    if (meta.liveHash) meta.liveHash = sha256(JSON.stringify([receipts.scope(auth.userId),p.deviceId,p.epoch,p.localId,p.version]));
  }
  async function recordPhone(auth, meta, res) {
    if (phoneOn()) await phoneReceipts().record(auth.userId, meta.phone, res.assetId, res.status);
  }

  function assertAccount(v, meta) {
    if (meta.account && meta.account !== v.me) throw BACKUP_ERR.accountChanged();
  }

  // 收字节之前能判断的：大小、格式、配额、Immich 的磁盘。length = null 表示还不知道总长。
  async function precheck(v, up, meta, length) {
    if (length !== null && length > BACKUP_MAX_BYTES) throw BACKUP_ERR.tooLarge();
    if (length === 0) throw BACKUP_ERR.empty();
    const types = await supportedTypes(v, up);
    if (types && (types.image.length || types.video.length)) {
      const all = [...types.image, ...types.video];
      const ok = (meta.ext && all.includes(`.${meta.ext}`)) || all.includes(meta.type) || (meta.ext && all.includes(meta.ext));
      if (!ok) throw BACKUP_ERR.unsupported();
    }
    if (length !== null) {
      const q = await quotaOf(v);
      // 判满了的不留缓存：成员腾出空间后下一次就能传。
      if (q && typeof q.total === 'number' && q.total > 0 && q.used + length > q.total) { cache.delete(`quota|${v.userId}|${v.me}`); throw BACKUP_ERR.quota(); }
      const s = await storageOf(v, up);
      if (s && typeof s.available === 'number' && s.available < length) { cache.delete(`storage|${v.serverId}|${v.userId}`); throw BACKUP_ERR.storageFull(); }
    }
  }

  // 每成员同时 4 个、全站 32 个。
  function acquire(userId) {
    const n = active.get(userId) ?? 0;
    if (n >= maxPerUser || activeTotal >= BACKUP_MAX_TOTAL) throw BACKUP_ERR.busy();
    active.set(userId, n + 1);
    activeTotal += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeTotal -= 1;
      const m = (active.get(userId) ?? 1) - 1;
      if (m > 0) active.set(userId, m); else active.delete(userId);
    };
  }

  function fieldsOf(meta, livePhotoVideoId) {
    const f = [['fileCreatedAt', meta.created], ['fileModifiedAt', meta.modified], ['filename', meta.name]];
    if (meta.favorite) f.push(['isFavorite', 'true']);
    if (meta.kind === 'video' && meta.durationMs) f.push(['duration', String(meta.durationMs)]);
    if (meta.resource === 'live-video') f.push(['visibility', 'hidden']);
    if (livePhotoVideoId) f.push(['livePhotoVideoId', livePhotoVideoId]);
    return f;
  }

  // ---- 实况配对 ----
  const liveKey = (v, meta) => ({ userId: v.userId, serverId: v.serverId, immichUserId: v.me, hash: meta.liveHash });
  async function withLiveLock(k, fn) {
    const key = `${k.userId}|${k.serverId}|${k.immichUserId}|${k.hash}`;
    const prev = liveLocks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    liveLocks.set(key, tail);
    try { return await run; } finally { if (liveLocks.get(key) === tail) liveLocks.delete(key); }
  }
  // 照片那一半上传前：视频那一半已经在 Immich 里了 → 直接带上 livePhotoVideoId。
  function liveVideoFor(v, meta) {
    if (phoneOn()) return null;
    if (meta.resource !== 'live-photo' || !meta.liveHash) return null;
    return bs.live.get(liveKey(v, meta))?.video ?? null;
  }
  // 一半传完：记下；两半都有了而还没关联 → PUT /assets/{照片} {livePhotoVideoId}。关联失败不影响这次上传的结果（下次任何一半再到时再试）。
  async function pairLive(v, meta, assetId, { sentVideoId }) {
    if (phoneOn()) return;
    if (!meta.liveHash || (meta.resource !== 'live-photo' && meta.resource !== 'live-video')) return;
    const k = liveKey(v, meta);
    await withLiveLock(k, async () => {
      const row = bs.live.set(k, meta.resource === 'live-video' ? 'video' : 'photo', assetId);
      if (!row.photo || !row.video || row.linked) return;
      if (meta.resource === 'live-photo' && sentVideoId && sentVideoId === row.video) { bs.live.markLinked(k); return; }
      try {
        await v.src.updateAsset(v.cred, row.photo, { livePhotoVideoId: row.video });
        bs.live.markLinked(k);
      } catch {
        log('照片备份：实况照片的两半关联失败，下次再试');
      }
    });
  }

  // 有哈希：先问 Immich 有没有（有就不传）。→ { id, status:'duplicate' } | null
  async function sentBytesMatch(body, length, sha1) {
    if (!body) return false;
    const h = createHash('sha1'); let n = 0;
    try { for await (const chunk of body) { n += chunk.byteLength; h.update(chunk); } } catch { return false; }
    return n === length && h.digest('hex') === sha1;
  }
  async function knownDuplicate(v, up, sha1) {
    if (!sha1) return null;
    try {
      const [r] = await up.bulkUploadCheck(v.cred, [{ id: 'x', checksum: sha1 }]);
      if (r && r.action === 'reject' && r.reason === 'duplicate' && r.assetId) return { id: r.assetId, status: 'duplicate' };
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'unauthorized') throw mapJsonError(err, v);
    }
    return null;
  }

  async function bindPhoto(auth, v, meta, assetId) {
    requireUpload(auth);
    if (!meta.localId || meta.kind !== 'photo' || !store.photoIntel) return;
    if (meta.edited && meta.version === 'original') return; // 编辑版是主图，照片智能只认它
    const binding = { userId: auth.userId, deviceId: '__backup__', localId: meta.localId,
      assetId, serverId: v.serverId, priority: meta.priority, intelState: meta.intelState };
    try {
      store.photoIntel.bindAsset(binding);
      // 保护名单在换正事务中写入；评分交给已有的后台重试。
      await store.photoPending?.bindAsset({ ...binding, bindingUserId: v.me ?? null }, { deferNotifications: true });
    } catch {
      log('照片备份：原件关联失败');
    }
  }

  const resultHeaders = (r) => ({ 'x-nweb-asset-id': r.assetId, 'x-nweb-status': r.status, 'cache-control': 'no-store' });

  // 转给 Immich（直通和续传共用）：stream = 原件字节，size = 准确长度。→ { assetId, status, code }
  async function forward(v, up, meta, { stream, size, sha1, signal }) {
    const sentVideoId = liveVideoFor(v, meta);
    let r;
    try {
      r = await up.upload(v.cred, { fields: fieldsOf(meta, sentVideoId), file: { name: meta.name, type: meta.type, size, stream }, checksum: sha1 ?? undefined, signal, idleMs });
    } catch (err) {
      throw mapUploadError(err, v);
    }
    cache.delete(`quota|${v.userId}|${v.me}`);
    if (meta.shot) store.shotClean.setFlag(v.serverId, r.id, meta.shot);
    await pairLive(v, meta, r.id, { sentVideoId: r.status === 'created' ? sentVideoId : null });
    return { assetId: r.id, status: r.status, code: r.status === 'created' ? 201 : 200 };
  }

  // ---- 直通上传（POST /assets，没有续传头） ----
  // → { status, body, headers }
  async function uploadDirect(auth, { get, body, length, signal }) {
    const { v, up } = ready(auth);
    const meta = parseMeta(get);
    if (phoneOn() && meta.localId === null) meta.plain = true;
    if (phoneUp(meta)) phoneMeta(auth, meta, get, length);
    assertAccount(v, meta);
    if (length === null) throw BACKUP_ERR.lengthRequired();
    await precheck(v, up, meta, length);
    requireUpload(auth);
    const release = acquire(auth.userId);
    try {
      const dup = await knownDuplicate(v, up, meta.sha1);
      requireUpload(auth);
      let res, proven = true;
      if (dup) {
        if (meta.shot) store.shotClean.setFlag(v.serverId, dup.id, meta.shot);
        await pairLive(v, meta, dup.id, { sentVideoId: null });
        res = { assetId: dup.id, status: 'duplicate', code: 200 };
        // Protocol 2: a claimed checksum is no evidence by itself; hash what the phone actually sent.
        if (phoneUp(meta)) proven = await sentBytesMatch(body, length, meta.phone.sha1);
      } else {
        if (!body) throw BACKUP_ERR.empty();
        let stream = body, observed = 0, ended = false;
        const countExt = phoneUp(meta) && meta.phone.bytes === null;
        const hash = countExt ? createHash('sha1') : null;
        if (countExt) stream = body.pipeThrough(new TransformStream({
          transform(chunk, controller) { observed += chunk.byteLength; hash.update(chunk); controller.enqueue(chunk); },
          flush() { ended = true; },
        }));
        res = await forward(v, up, meta, { stream, size: length, sha1: meta.sha1,
          signal: signal ? AbortSignal.any([signal, auth.uploadSignal]) : auth.uploadSignal });
        if (countExt && res.status !== 'duplicate') {
          if (!ended || observed !== length || hash.digest('hex') !== meta.phone.sha1) throw BACKUP_ERR.lengthMismatch();
          meta.phone.bytes = observed;
        }
      }
      // Created or proven duplicate: the receipt still needs the server-side check of owner, checksum and size.
      if (phoneUp(meta) && proven) await recordPhone(auth, meta, res);
      if (!phoneOn()) await bindPhoto(auth, v, meta, res.assetId);
      return { status: res.code, body: { assetId: res.assetId, status: res.status }, headers: resultHeaders(res) };
    } finally {
      release();
    }
  }

  // ---- 编辑版与原图堆叠（POST /stack） ----
  // 手机把改过的照片的两个版本都传完后调：编辑版作主图，和原图并进同一个堆叠。
  // Immich 3.4.1 的 POST /stacks：第一个是主图；给的 id 里有「已有堆叠的主图」就并入该堆叠。
  // 原图已在堆叠里（之前的编辑版）→ 把那个堆叠的主图一并给它，新编辑版接替主图。
  let stackWrites = Promise.resolve();
  function stackEdited(auth, { currentId, originalId }) {
    const task = stackWrites.then(async () => {
      const { v } = ready(auth);
      const own = async (id) => {
        let it;
        try { it = await v.src.getItem(v.cred, id); } catch (err) { if (err instanceof SourceError && err.kind === 'not_found') it = null; else throw mapJsonError(err, v); }
        if (!it || it.ownerId !== v.me) throw bErr(404, 'not_found', '没有这张照片');
        return it;
      };
      const cur = await own(currentId);
      const org = await own(originalId);
      try {
        if (cur.stack && org.stack && cur.stack.id === org.stack.id) {
          if (cur.stack.primaryId === currentId) return { stackId: cur.stack.id, primaryId: currentId, status: 'unchanged' };
          const s = await v.src.updateStack(v.cred, cur.stack.id, currentId);
          return { stackId: s.id, primaryId: s.primaryAssetId, status: 'primary_changed' };
        }
        if (cur.stack) return { stackId: cur.stack.id, primaryId: cur.stack.primaryId, status: 'skipped' };
        const s = await v.src.createStack(v.cred, [currentId, org.stack ? (org.stack.primaryId ?? originalId) : originalId]);
        return { stackId: s.id, primaryId: s.primaryAssetId, status: 'stacked' };
      } catch (err) { throw mapJsonError(err, v); }
    });
    stackWrites = task.catch(() => {});
    return task;
  }

  // ---- 续传（17 §3；IETF draft-ietf-httpbis-resumable-upload） ----
  const uploadPath = (id) => join(tmpDir, `${id}.part`);
  const fileSize = (id) => { try { return statSync(uploadPath(id)).size; } catch { return null; } };
  const locationOf = (id) => `${String(config.publicOrigin).replace(/\/+$/, '')}/api/photos/backup/uploads/${id}`;

  // 这个请求是不是续传协议的：苹果示例用早期草案的 Upload-Incomplete，新草案改成 Upload-Complete（两种都认）。
  // → null（不是）| { complete:boolean, style:'incomplete'|'complete', interop }
  function resumableFlags(get) {
    const interop = (get('upload-draft-interop-version') ?? '').trim().slice(0, 8);
    const inc = get('upload-incomplete');
    const com = get('upload-complete');
    const sf = (s) => (s === undefined ? undefined : /^\s*\?1\s*$/.test(s) ? true : /^\s*\?0\s*$/.test(s) ? false : null);
    const i = sf(inc); const c = sf(com);
    if (i === null || c === null) throw BACKUP_ERR.badRequest('Upload-Complete / Upload-Incomplete 只能是 ?0 或 ?1');
    if (i === undefined && c === undefined && !interop) return null;
    if (c !== undefined) return { complete: c, style: 'complete', interop };
    if (i !== undefined) return { complete: !i, style: 'incomplete', interop };
    return { complete: true, style: 'complete', interop };
  }
  const isResumable = (get) => resumableOn() && resumableFlags(get) !== null;

  function flagHeader(style, complete) {
    return style === 'incomplete' ? { 'upload-incomplete': complete ? '?0' : '?1' } : { 'upload-complete': complete ? '?1' : '?0' };
  }
  function protoHeaders(s, { offset, complete }) {
    const h = { location: locationOf(s.id), 'upload-offset': String(offset), ...flagHeader(s.style, complete), 'cache-control': 'no-store' };
    if (s.interop) h['upload-draft-interop-version'] = s.interop;
    if (s.length !== null && s.length !== undefined) h['upload-length'] = String(s.length);
    return h;
  }

  // 104：在写最终响应头之前直接写一个临时响应。Node 的 http 只有 100/102/103 的现成方法；Node 26 有通用的 writeInformation，
  // 但它的原因短语是 unknown，所以自己写状态行（同 writeEarlyHints 的做法）。
  // 只发给直连的 HTTP/1.1 请求：nginx/openresty（1.29 只认 103）把上游的 104 当成最终响应，转给 HTTP/2 客户端就是
  // 流错误 PROTOCOL_ERROR，而且它默认先收完整个请求体才转发，104 本来也没用。请求带了代理头就不发；
  // 不发时最终响应照样带 Location，断了用 HEAD/PATCH 续。
  const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-proto', 'x-real-ip', 'via'];
  function send104(outgoing, get, headers) {
    if (!outgoing || outgoing.headersSent || outgoing.writableEnded) return false;
    if (outgoing.req?.httpVersion !== '1.1' || typeof outgoing._writeRaw !== 'function') return false;
    if (PROXY_HEADERS.some((h) => get(h) !== undefined)) return false;
    let head = 'HTTP/1.1 104 Upload Resumption Supported\r\n';
    for (const [k, v] of Object.entries(headers)) head += `${k}: ${String(v).replace(/[\r\n]/g, '')}\r\n`;
    try { outgoing._writeRaw(`${head}\r\n`, 'latin1'); return true; } catch { return false; }
  }

  function ownUpload(auth, id) {
    requireUpload(auth);
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(id)) throw BACKUP_ERR.uploadNotFound();
    const s = bs.uploads.get(id);
    if (!s || s.userId !== auth.userId) throw BACKUP_ERR.uploadNotFound();
    if (s.updatedAt * 1000 < now() - UPLOAD_TTL_MS) { dropUpload(id); throw BACKUP_ERR.uploadNotFound(); }
    return s;
  }
  // 停用账号：中断正在接收的片段，并作废全部续传；不动照片与待定引用。
  async function invalidateUploads(userId) {
    for (const ctl of requests.get(userId) ?? []) ctl.abort();
    const ids = bs.uploads.listUser(userId);
    const pending = [];
    for (const id of ids) {
      const w = writers.get(id);
      if (w) { w.abort(); pending.push(w.done); }
      bs.uploads.remove(id);
    }
    await Promise.all(pending);
    for (const id of ids) dropUpload(id);
  }

  function dropUpload(id) {
    try { rmSync(uploadPath(id), { force: true }); } catch {}
    bs.uploads.remove(id);
  }

  // 把请求体追加到临时文件。→ { received, aborted }。同一个会话同时只有一个写入者：新的到了先停掉旧的（多半是已经断了的连接）。
  async function receive(id, body, contentLength) {
    let abortedByUs = false;
    const reader = body ? body.getReader() : null;
    const ws = createWriteStream(uploadPath(id), { flags: 'a' });
    let received = 0;
    let aborted = false;
    let resolveDone;
    const done = new Promise((r) => { resolveDone = r; });
    writers.set(id, { abort: () => { abortedByUs = true; reader?.cancel().catch(() => {}); }, done });
    let lastActivity = Date.now();
    const idle = setInterval(() => { if (Date.now() - lastActivity > idleMs) { abortedByUs = true; reader?.cancel().catch(() => {}); } }, Math.min(5000, Math.max(50, Math.floor(idleMs / 4))));
    try {
      if (reader) {
        for (;;) {
          let r;
          try { r = await reader.read(); } catch { aborted = true; break; }
          if (abortedByUs) { aborted = true; break; }
          if (r.done) break;
          lastActivity = Date.now();
          const chunk = r.value;
          if (contentLength !== null && received + chunk.byteLength > contentLength) { aborted = true; break; }
          received += chunk.byteLength;
          if (!ws.write(chunk)) await once(ws, 'drain');
        }
      }
    } finally {
      clearInterval(idle);
      ws.end();
      try { await once(ws, 'close'); } catch {}
      if (writers.get(id)?.done === done) writers.delete(id);
      resolveDone();
    }
    if (contentLength !== null && received !== contentLength) aborted = true;
    return { received, aborted };
  }

  async function sha1File(path) {
    const h = createHash('sha1');
    for await (const chunk of createReadStream(path)) h.update(chunk);
    return h.digest('hex');
  }

  // 收全了：算哈希 → 先问重复 → 从临时文件转给 Immich → 记结果、删临时文件。出错也删（手机会换新请求重来）。
  async function finalize(auth, s) {
    const { v, up } = ready(auth);
    const path = uploadPath(s.id);
    const size = fileSize(s.id) ?? 0;
    try {
      const meta = s.meta;
      const sha1 = await sha1File(path);
      if (phoneUp(meta)) {
        if (!meta.phone) throw bErr(426,'backup_upgrade_required','请升级同步客户端');
        if ((meta.phone.bytes !== null && size !== meta.phone.bytes) || size === 0 || sha1 !== meta.phone.sha1) throw BACKUP_ERR.lengthMismatch();
        if (meta.phone.bytes === null) meta.phone.bytes = size;
        phoneReceipts().device(auth.userId,meta.phone.deviceId,meta.phone.epoch);
        if (auth.via === 'device') phoneReceipts().token(auth.userId,auth.deviceId,meta.phone.deviceId,meta.phone.epoch);
      }
      const dup = await knownDuplicate(v, up, sha1);
      ownUpload(auth, s.id);
      let res;
      if (dup) {
        if (meta.shot) store.shotClean.setFlag(v.serverId, dup.id, meta.shot);
        await pairLive(v, meta, dup.id, { sentVideoId: null });
        res = { assetId: dup.id, status: 'duplicate', code: 200 };
      } else {
        res = await forward(v, up, meta, { stream: Readable.toWeb(createReadStream(path)), size, sha1, signal: auth.uploadSignal });
      }
      if (phoneUp(meta)) await phoneReceipts().recordSealed(auth.userId,meta.phone,res.assetId,res.status);
      if (!phoneOn()) await bindPhoto(auth, v, meta, res.assetId);
      bs.uploads.update(s.id, { offset: size, length: size, result: res });
      try { rmSync(path, { force: true }); } catch {}
      const done = { ...s, length: size };
      return { status: res.code, body: { assetId: res.assetId, status: res.status }, headers: { ...protoHeaders(done, { offset: size, complete: true }), ...resultHeaders(res) } };
    } catch (err) {
      dropUpload(s.id);
      throw err;
    }
  }

  // 一次请求的字节收完之后：完整了就转 Immich；没完整（手机明说还有后续）就回当前偏移；中途断了（手机多半已经不在了）回 400。
  async function afterReceive(auth, s, flags, { received, aborted }, { creating }) {
    ownUpload(auth, s.id);
    const offset = fileSize(s.id) ?? 0;
    if (aborted) {
      bs.uploads.update(s.id, { offset });
      const e = BACKUP_ERR.aborted();
      e.headers = { ...e.headers, ...protoHeaders(s, { offset, complete: false }) };
      throw e;
    }
    if (flags.complete) {
      const length = s.length ?? offset;
      if (offset !== length) { bs.uploads.update(s.id, { offset }); throw BACKUP_ERR.lengthMismatch(); }
      if (s.length === null || s.length === undefined) bs.uploads.update(s.id, { length });
      return finalize(auth, { ...s, length });
    }
    bs.uploads.update(s.id, { offset });
    return { status: creating ? 201 : 204, body: null, headers: protoHeaders(s, { offset, complete: false }) };
  }

  function diskOk(need) {
    try {
      const st = statfsSync(tmpDir);
      return Number(st.bavail) * Number(st.bsize) >= need + DISK_RESERVE_BYTES;
    } catch { return true; }
  }

  // POST /assets 带续传头：建会话 → 104 → 收字节。
  async function uploadResumable(auth, { get, body, length, outgoing }) {
    const { v, up } = ready(auth);
    const flags = resumableFlags(get);
    const meta = parseMeta(get);
    if (phoneOn() && meta.localId === null) meta.plain = true;
    if (phoneUp(meta)) phoneMeta(auth, meta, get);
    if (phoneUp(meta)) { meta.phone = phoneReceipts().seal(auth.userId,meta.phone,{allowMissingBytes:meta.driver === 'ext'}); meta.localId = null; }
    assertAccount(v, meta);
    let total = null;
    const ulRaw = get('upload-length');
    if (ulRaw !== undefined) {
      if (!/^\d{1,15}$/.test(ulRaw.trim())) throw BACKUP_ERR.badRequest('Upload-Length 不对');
      total = Number(ulRaw.trim());
    }
    if (flags.complete && length !== null) {
      if (total !== null && total !== length) throw BACKUP_ERR.lengthMismatch();
      total = length;
    }
    if (phoneUp(meta) && total !== null && meta.phone.bytes !== null && total !== meta.phone.bytes) throw BACKUP_ERR.lengthMismatch();
    await precheck(v, up, meta, total);
    requireUpload(auth);
    if (bs.uploads.countOpen(auth.userId) >= BACKUP_MAX_OPEN_UPLOADS) throw BACKUP_ERR.tooManyUploads();
    mkdirSync(tmpDir, { recursive: true });
    if (!diskOk(total ?? length ?? 0)) throw BACKUP_ERR.noSpace();
    const release = acquire(auth.userId);
    try {
      const id = randomBytes(18).toString('base64url');
      const s = bs.uploads.insert({ id, userId: auth.userId, deviceId: auth.deviceId ?? null, meta, length: total, interop: flags.interop, style: flags.style });
      writeFileSync(uploadPath(id), ''); // 先建空文件（同步：不能和后面的追加写赛跑），HEAD 立刻能回 0
      const h104 = { location: locationOf(id) };
      if (flags.interop) h104['upload-draft-interop-version'] = flags.interop;
      send104(outgoing, get, h104);
      const rcv = await receive(id, body, length);
      return await afterReceive(auth, s, flags, rcv, { creating: true });
    } finally {
      release();
    }
  }

  // HEAD /uploads/:id：已收到多少（完成了的带上结果头）。
  function uploadStatus(auth, id) {
    const s = ownUpload(auth, id);
    if (s.result) return { status: 204, headers: { ...protoHeaders(s, { offset: s.length ?? s.offset, complete: true }), ...resultHeaders(s.result) } };
    const offset = fileSize(id) ?? s.offset;
    return { status: 204, headers: protoHeaders(s, { offset, complete: false }) };
  }

  // PATCH /uploads/:id：从 Upload-Offset 接着收。
  async function uploadAppend(auth, id, { get, body, length }) {
    let s = ownUpload(auth, id);
    if (phoneOn() && !s.meta?.phone && !s.meta?.plain) {
      const w = writers.get(id);
      if (w) { w.abort(); await w.done; }
      dropUpload(id);
      throw bErr(426,'backup_upgrade_required','请升级同步客户端');
    }
    if (phoneUp(s.meta)) {
      if (get('x-nweb-backup-protocol') !== '2') throw bErr(426,'backup_upgrade_required','请升级同步客户端');
      const p = s.meta.phone, receipts = phoneReceipts();
      receipts.device(auth.userId,p.deviceId,p.epoch);
      if (receipts.scope(auth.userId) !== p.sealedScope) throw BACKUP_ERR.accountChanged();
      if (auth.via === 'device') receipts.token(auth.userId,auth.deviceId,p.deviceId,p.epoch);
      const expected = {'x-nweb-phone-device':p.deviceId,'x-nweb-phone-epoch':String(p.epoch),'x-nweb-version':p.version,'x-nweb-manifest-revision':String(p.revision),'x-nweb-resource-bytes':p.bytes === null ? null : String(p.bytes),'x-nweb-resource':s.meta.resource};
      for (const [key,value] of Object.entries(expected)) if (get(key) !== undefined && get(key) !== value) throw bErr(400,'phone_metadata_required','续传元数据不可改变');
      const local = get('x-nweb-local-id');
      if (local !== undefined && receipts.seal(auth.userId,{...p,localId:local},{allowMissingBytes:s.meta.driver === 'ext'}).localHash !== p.localHash) throw bErr(400,'phone_metadata_required','续传元数据不可改变');
      const sha = get('x-nweb-sha1');
      if (sha !== undefined && ( /^[0-9a-fA-F]{40}$/.test(sha) ? sha.toLowerCase() : /^[A-Za-z0-9+/]{27}=$/.test(sha) ? Buffer.from(sha,'base64').toString('hex') : '' ) !== p.sha1) throw bErr(400,'phone_metadata_required','续传元数据不可改变');
      if (get('x-nweb-live') !== undefined && (local === undefined || sha256(JSON.stringify([p.sealedScope,p.deviceId,p.epoch,local,p.version])) !== s.meta.liveHash)) throw bErr(400,'phone_metadata_required','续传元数据不可改变');
    }
    if (s.result) {
      const r = s.result;
      return { status: r.code, body: { assetId: r.assetId, status: r.status }, headers: { ...protoHeaders(s, { offset: s.length ?? s.offset, complete: true }), ...resultHeaders(r) } };
    }
    const w = writers.get(id);
    if (w) { w.abort(); await w.done; s = bs.uploads.get(id) ?? s; }
    ready(auth);
    const flags = resumableFlags(get) ?? { complete: true, style: s.style, interop: s.interop };
    const offRaw = get('upload-offset');
    if (offRaw === undefined || !/^\d{1,15}$/.test(offRaw.trim())) throw BACKUP_ERR.badRequest('请带 Upload-Offset');
    const cur = fileSize(id) ?? 0;
    if (Number(offRaw.trim()) !== cur) throw BACKUP_ERR.offsetMismatch(cur);
    const ulRaw = get('upload-length');
    if (ulRaw !== undefined) {
      if (!/^\d{1,15}$/.test(ulRaw.trim())) throw BACKUP_ERR.badRequest('Upload-Length 不对');
      const ul = Number(ulRaw.trim());
      if (s.length !== null && s.length !== undefined && s.length !== ul) throw BACKUP_ERR.lengthMismatch();
      if (ul > BACKUP_MAX_BYTES) throw BACKUP_ERR.tooLarge();
      if (s.length === null || s.length === undefined) { bs.uploads.update(id, { length: ul }); s = { ...s, length: ul }; }
    }
    if (flags.complete && length !== null) {
      const want = cur + length;
      if (s.length !== null && s.length !== undefined && s.length !== want) throw BACKUP_ERR.lengthMismatch();
      if (s.length === null || s.length === undefined) { bs.uploads.update(id, { length: want }); s = { ...s, length: want }; }
    }
    if (s.length !== null && s.length !== undefined && length !== null && cur + length > s.length) throw BACKUP_ERR.lengthMismatch();
    const release = acquire(auth.userId);
    try {
      const rcv = await receive(id, body, length);
      return await afterReceive(auth, { ...s, style: s.style || flags.style }, flags, rcv, { creating: false });
    } finally {
      release();
    }
  }

  // DELETE /uploads/:id：取消。
  async function uploadCancel(auth, id) {
    ownUpload(auth, id);
    const w = writers.get(id);
    if (w) { w.abort(); await w.done; }
    dropUpload(id);
  }

  // 过期的会话、没有会话对应的临时文件：删。main() 里每 30 分钟一次（app.backup.start()）。
  function sweep() {
    store.photoPending?.sweep();
    const before = sec() - Math.floor(UPLOAD_TTL_MS / 1000);
    let n = 0;
    for (const id of new Set([...bs.uploads.inactive(), ...bs.uploads.expired(before)])) { if (!writers.has(id)) { dropUpload(id); n += 1; } }
    let files = [];
    try { files = readdirSync(tmpDir); } catch {}
    if (files.length) {
      const ids = bs.uploads.ids();
      for (const f of files) {
        const m = /^(.+)\.part$/.exec(f);
        const id = m ? m[1] : null;
        if (id && (ids.has(id) || writers.has(id))) continue;
        try {
          const st = statSync(join(tmpDir, f));
          if (now() - st.mtimeMs > 3600_000) { rmSync(join(tmpDir, f), { force: true }); n += 1; }
        } catch {}
      }
    }
    if (n) log(`照片备份：清掉了 ${n} 个过期的续传临时文件`);
    return n;
  }
  function start() {
    if (sweepTimer) return;
    try { sweep(); } catch {}
    sweepTimer = setInterval(() => { try { sweep(); } catch {} }, 30 * 60_000);
    sweepTimer.unref?.();
  }
  function stop() { if (sweepTimer) { clearInterval(sweepTimer); sweepTimer = null; } }

  // ---- 进度上报（POST /report） ----
  function report(auth, r) {
    const key = auth.deviceId ? `dev:${auth.deviceId}` : `name:${sha256(`${r.deviceName}|${r.model}`).slice(0, 32)}`;
    const prev = bs.reports.get(auth.userId, key);
    if (prev && now() - prev.updated_at * 1000 < REPORT_MIN_INTERVAL_MS) return false;
    bs.reports.put(auth.userId, key, r);
    return true;
  }
  const reports = (userId) => bs.reports.list(userId);

  return {
    tmpDir, resumableOn, isResumable, resumableFlags, parseMeta,
    getConfig, check, stackEdited, uploadDirect: trackUpload(uploadDirect), uploadResumable: trackUpload(uploadResumable),
    uploadStatus, uploadAppend: trackUpload(uploadAppend), uploadCancel, sweep, start, stop,
    createDevice, listDevices, revokeDevice, revokeAllDevices, authenticateDevice, adminCounts, report, reports, invalidateUploads,
    get activeCount() { return activeTotal; },
  };
}
