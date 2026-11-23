// Immich 适配器（目标 Immich v3.x；设计按 v3.4.1 的公开接口写，见 13-Immich接入-架构与接口约定.md）。
//
// 全项目唯一知道 Immich 接口长什么样的地方：路径、参数名、字段名都只在这里出现。照片用得到的那部分实现 source.mjs 的固定接口
// （getItem / listItems / setFavorite / sampleItems / fetchImage / fetchOriginal / fetchVideo），另加一组只有 Immich 有的可选方法
// （timelineBuckets / timelineBucket / searchPage / updateAssets / login / createApiKey / keyInfo / rotateKey / deleteKey / me / partners / tags / duplicates / trash）。
// 视频模块专用的（季、集、HLS、字幕、播放上报）不实现。
//
// 许可证：Immich 是 AGPL-3.0。本文件只对着它公开的 HTTP 接口（路径、字段、行为）手写，没有复制它的源码、生成的客户端或规范文件。
//
// 用到的接口（全部在 <地址>/api 下）：
//   不要登录        GET /server/ping → {res:"pong"}；GET /server/version → {major, minor, patch}；GET /server/features → {smartSearch, …, passwordLogin}
//   绑定            POST /auth/login {email, password} → {accessToken, userId, name, userEmail, isAdmin}；POST /auth/logout
//                   POST /api-keys {name, permissions} → {secret, apiKey:{id, name, permissions}}；GET /api-keys/me；
//                   POST /api-keys/{id}/rotate；DELETE /api-keys/{id}
//   身份            GET /users/me；GET /partners?direction=shared-with → [{id, name, inTimeline}]
//   时间线          GET /timeline/buckets → [{timeBucket, count}]；GET /timeline/bucket?timeBucket= → 按列排的数组（id[]、ratio[]、isFavorite[]…）
//   后路            POST /search/metadata {page, size, order, …} → {assets:{items, nextPage}}（时间线接口不可用时按月自己切）
//   智能搜索        POST /search/smart {query, filter, size, cursor, …} → {assets:{items, nextCursor}}（v3.4.1 不再用 page）
//   抽样            POST /search/random {size, type, isFavorite, …} → [Asset]
//   条目            GET /assets/{id}；PUT /assets/{id} {isFavorite?, rating?}；PUT /assets {ids, isFavorite?, rating?} → 204
//   字节            GET /assets/{id}/thumbnail?size=thumbnail|preview|fullsize；GET /assets/{id}/original；GET /assets/{id}/video/playback（Range 透传）
// 「未在真 Immich 上验证」的点就地标 【未验证】，汇总在 docs/15-Immich接入-BI1交付说明.md。
//
// 安全：
// - API Key 只放在请求头 x-api-key，临时登录令牌只放在 Authorization: Bearer；都不进查询串（会进访问日志）。
// - 不跟随重定向；每次请求前过 net-guard（防 SSRF）。
// - 普通照片删除入口只允许 force:false 软删除；资料库整理的清空回收站另走
//   独立、二次确认且受 allowTrash 闸门保护的原生接口。
// - 抛出的 SourceError 不带 Immich 的原始报错文字。

import { createImmichHls } from './immich-hls.mjs';
import { SourceError } from './source.mjs';
import { createLimiter, BusyError, onStreamDone } from './util.mjs';
import { UrlRejected } from './net-guard.mjs';

const JSON_TIMEOUT_MS = 15_000;
const STREAM_HEADER_TIMEOUT_MS = 30_000;
// 适配器是对着哪个 Immich 版本写的（产品决定：只支持当前最新版，不为旧版写兼容代码）。
// 低于它：测试连接 / 保存 / 绑定一律拒绝（immich_too_old）。主版本比它高：放行但给警告 version_untested。
// 以后对着更新的 Immich 重新验证过，就把这一个常量往上提（docs/15 §2）。
export const IMMICH_MIN_VERSION = Object.freeze([3, 4, 1]);
export const IMMICH_MIN_VERSION_TEXT = IMMICH_MIN_VERSION.join('.');
// → -1 太旧 / 0 正好或同主版本更新 / 1 主版本更高（没验证过）
export function versionGate({ major, minor, patch }) {
  const [M, m, p] = IMMICH_MIN_VERSION;
  if (major < M || (major === M && (minor < m || (minor === m && patch < p)))) return -1;
  return major > M ? 1 : 0;
}
export const SAMPLE_LIMIT_MAX = 100;      // 同 Emby：刷图一次最多抽这么多
export const SEARCH_PAGE_MAX = 1000;      // /search/metadata 一页的上限
export const KEY_NAME = 'NWEB';

// 第一期必需的权限（13 §1.3）。粘贴 Key 的绑定按这张表检查，缺了就拒绝并列出缺哪些。
export const KEY_PERMISSIONS_REQUIRED = Object.freeze([
  'asset.read', 'asset.view', 'asset.download', 'asset.update', 'asset.upload', 'asset.statistics', 'timeline.read',
  'album.read', 'album.create', 'album.update', 'album.delete', 'albumAsset.create', 'albumAsset.delete',
  'folder.read', 'partner.read', 'user.read', 'userPreference.read', 'server.about', 'server.storage',
  'apiKey.read',
]);
// 替成员建 Key 时多要的：轮换、解绑时吊销自己。粘贴的 Key 没有它们也能用（轮换 / 吊销退回「请到 Immich 里处理」）。
export const KEY_PERMISSIONS_OPTIONAL = Object.freeze(['apiKey.rotate', 'apiKey.delete']);
export const PROFILE_IMAGE_PERMISSION = 'userProfileImage.update';
export const PHOTO_EDIT_PERMISSIONS = Object.freeze([
  'asset.edit.get', 'asset.copy', 'asset.delete', 'sharedLink.read', 'sharedLink.update', 'stack.read', 'stack.create', 'stack.update',
]);
// 第二、三期用得到的（13 §1.3「一次要全」）。枚举里的写法以真服务器为准 【未验证】：建 Key 时带上它们被拒（400）就退回只要上面两组。
export const KEY_PERMISSIONS_LATER = Object.freeze([
  'asset.share', ...PHOTO_EDIT_PERMISSIONS, 'album.download', 'album.statistics', 'archive.read',
  'person.create', 'person.read', 'person.update', 'person.delete', 'person.statistics', 'person.merge', 'person.reassign',
  'face.create', 'face.read', 'face.update', 'face.delete', 'map.read', 'map.search',
  'memory.create', 'memory.read', 'memory.update', 'memory.delete', 'memory.statistics', 'memoryAsset.create', 'memoryAsset.delete',
  'partner.create', 'partner.update', 'partner.delete',
  'sharedLink.create', 'sharedLink.delete',
  'albumUser.create', 'albumUser.update', 'albumUser.delete',
  'activity.create', 'activity.read', 'activity.update', 'activity.delete', 'activity.statistics',
  'stack.delete',
  'tag.create', 'tag.read', 'tag.update', 'tag.delete', 'tag.asset',
  'notification.create', 'notification.read', 'notification.update', 'notification.delete',
  'duplicate.read', 'duplicate.delete', 'pinCode.create', 'pinCode.update', 'pinCode.delete',
  'session.read', 'session.update', 'session.delete', 'session.lock', PROFILE_IMAGE_PERMISSION,
  // 线 2：管理员页（任务队列、用户与配额、外部库）。Immich 另外要求调用者是管理员；普通成员带着这些权限也读不到。
  'queue.read', 'queue.update', 'job.create', 'job.read', 'library.read', 'library.update', 'library.statistics', 'adminUser.read', 'adminSession.read',
]);

// 给 service 整理 features 用（13 §3.1）。这条线（BI1）实现了的才是 true；后面的线（搜索、相册、文件夹、上传、备份）做完后在这里打开。
export const IMMICH_CAPABILITIES = Object.freeze({
  timeline: true, scrub: true, live: true, partners: true, picker: true,
  albums: true, albumsWrite: true, folders: true, search: true, upload: false, backup: true, // backup：BI3（/api/photos/backup/*）
  people: true, faces: true, map: true, memories: true, memoryHide: false, trash: true, archive: true, rating: false, sharedLinks: true, locked: true, hls: false,
  recent: true, metadataWrite: true, similar: true, panorama: true, download: true, profileImage: true,
  tags: true, tagsWrite: true, duplicates: true, duplicatesWrite: true, trashEmpty: true,
});

// 粘贴的 Key 缺哪些必需权限。Key 的权限里有 'all' = 全有。
export function missingPermissions(perms, required = KEY_PERMISSIONS_REQUIRED) {
  const have = new Set(Array.isArray(perms) ? perms : []);
  if (have.has('all')) return [];
  return required.filter((p) => !have.has(p));
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' && v ? v : null);
const isUuidish = (v) => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v);

// 「0:00:12.500000」「00:01:05.2」→ 秒；图片的「0:00:00.00000」→ null。
export function parseDuration(v) {
  // AssetResponseDto.duration 数值单位是毫秒；字符串是旧替身/旧小版本的
  // `H:MM:SS.ssssss` 形状，保持兼容。
  if (typeof v === 'number') return v > 0 ? Math.round(v) / 1000 : null;
  if (typeof v !== 'string') return null;
  const m = v.match(/^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/);
  if (!m) return null;
  const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  return sec > 0 ? Math.round(sec * 1000) / 1000 : null;
}

// 曝光时间「1/120」「0.5」→ 秒（数字）。
export function parseExposure(v) {
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  if (typeof v !== 'string') return null;
  const f = v.match(/^(\d+(?:\.\d+)?)\/(\d+(?:\.\d+)?)$/);
  if (f) { const d = Number(f[2]); return d > 0 ? Number(f[1]) / d : null; }
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// thumbhash（base64）→ 能放进图片地址 v= 的版本号（base64url，去掉 =）。Immich 自己也拿它当缩略图地址的缓存参数。
export function versionTag(thumbhash) {
  if (typeof thumbhash !== 'string' || !thumbhash) return null;
  const t = thumbhash.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return /^[A-Za-z0-9_-]{1,128}$/.test(t) ? t : null;
}

const monthKey = (iso) => (typeof iso === 'string' && /^\d{4}-\d{2}/.test(iso) ? `${iso.slice(0, 7)}-01` : null);
// 时间线桶的键：一律「那个月第一天」YYYY-MM-01。
export const isBucketKey = (k) => typeof k === 'string' && /^\d{4}-(0[1-9]|1[0-2])-01$/.test(k);

const kindOf = (type) => (type === 'VIDEO' ? 'video' : type === 'IMAGE' ? 'photo' : 'other');
const dirname = (p) => { if (typeof p !== 'string') return null; const i = p.replace(/\\/g, '/').lastIndexOf('/'); return i > 0 ? p.slice(0, i) : null; };
const basename = (p) => (typeof p === 'string' ? p.split(/[\\/]/).filter(Boolean).pop() ?? null : null);
// Immich 3.4.1 stores only null (unrated) or stars 1–5. Older NWEB data may
// still contain the retired -1 "reject" value; expose that legacy value as
// unrated instead of leaking an option the current product no longer offers.
const normalizeRating = (value) => Number.isInteger(value) && value >= 1 && value <= 5 ? value : null;

// 详情 / 搜索返回的条目 → 中性条目（source.mjs 的 Item 形状）＋ Immich 才有的几项（ownerId、rating、visibility…）。
export function normAsset(a) {
  if (!a || typeof a !== 'object' || !isUuidish(a.id)) return null;
  const ex = a.exifInfo && typeof a.exifInfo === 'object' ? a.exifInfo : {};
  const place = ex.city || ex.state || ex.country ? { city: str(ex.city), state: str(ex.state), country: str(ex.country) } : null;
  // Preserve a finer locality only when the source supplies it separately from the state.
  const district = str(ex.district) ?? str(ex.neighborhood) ?? str(ex.neighbourhood) ?? str(ex.suburb) ?? str(ex.county);
  if (place && district) place.district = district;
  // 宽高：条目自己带的优先；否则用 EXIF 的，方向是 5–8（转了 90°）时对调。
  let w = num(a.width) ?? num(ex.exifImageWidth);
  let h = num(a.height) ?? num(ex.exifImageHeight);
  if (num(a.width) === null && w && h && ['5', '6', '7', '8'].includes(String(ex.orientation ?? ''))) [w, h] = [h, w];
  const kind = kindOf(a.type);
  const hasCamera = ['make', 'model', 'lensModel', 'exposureTime', 'focalLength', 'fNumber', 'iso', 'latitude', 'longitude'].some((k) => ex[k] !== undefined && ex[k] !== null);
  const visibility = str(a.visibility) ?? 'timeline';
  // Photo-edit identity projection may be normalized a second time (for
  // example album detail returns already projected asset DTOs). Preserve the
  // logical revision at this boundary and make its cache tag canonical rather
  // than deriving a new tag from the physical candidate's thumbhash.
  const revision = Number.isSafeInteger(a.revision) && a.revision > 0 ? a.revision : 0;
  const stack = a.stack && typeof a.stack === 'object' && isUuidish(a.stack.id) ? { id: a.stack.id, count: num(a.stack.assetCount) ?? 0, primaryId: str(a.stack.primaryAssetId) } : null;
  const owner = a.owner && typeof a.owner === 'object' && isUuidish(a.owner.id) ? { id: a.owner.id, name: str(a.owner.name) ?? '', hasAvatar: !!str(a.owner.profileImagePath) } : null;
  const tags = Array.isArray(a.tags) ? a.tags.map((tag) => typeof tag === 'string' ? tag : tag?.name).filter((tag) => typeof tag === 'string' && tag.length > 0 && tag.length <= 200).slice(0, 50) : [];
  const tagIds = Array.isArray(a.tags) ? a.tags.map((tag) => typeof tag === 'object' ? tag?.id : null).filter(isUuidish).slice(0, 50) : [];
  return {
    id: a.id,
    name: str(a.originalFileName) ?? '',
    kind,
    isFolder: false,
    parentId: null,
    path: str(a.originalPath),
    dir: dirname(a.originalPath),
    fileName: str(a.originalFileName) ?? basename(a.originalPath),
    w, h,
    aspect: w && h ? w / h : null,
    takenAt: str(a.fileCreatedAt) ?? str(ex.dateTimeOriginal),
    localAt: str(a.localDateTime),
    createdAt: str(a.createdAt) ?? str(a.fileModifiedAt),
    year: null,
    durationSec: kind === 'video' ? parseDuration(a.duration) : null,
    overview: str(ex.description),
    container: null,
    bitrate: null,
    images: { primary: revision ? `edit-r${revision}` : versionTag(a.thumbhash), thumb: null, backdrops: [], parentBackdrop: { itemId: null, tags: [] }, parentThumb: { itemId: null, tag: null }, seriesPrimary: { itemId: null, tag: null } },
    user: { played: false, fav: a.isFavorite === true, positionSec: 0, playedPct: null, lastPlayedAt: null },
    series: null,
    camera: hasCamera ? {
      make: str(ex.make), model: str(ex.model), lens: str(ex.lensModel), exposure: parseExposure(ex.exposureTime), focalLength: num(ex.focalLength),
      aperture: num(ex.fNumber), iso: num(ex.iso), lat: num(ex.latitude), lon: num(ex.longitude), alt: null,
    } : null,
    chapters: [], sources: [], streams: [],
    // ---- Immich 才有的 ----
    ownerId: str(a.ownerId) ?? owner?.id ?? null,
    owner,
    people: Array.isArray(a.people) ? a.people : null,
    tags, tagIds,
    rating: normalizeRating(ex.rating),
    visibility,
    archived: visibility === 'archive',
    locked: visibility === 'locked',
    trashed: a.isTrashed === true,
    offline: a.isOffline === true,
    ...(revision ? { revision } : {}),
    livePhotoVideoId: str(a.livePhotoVideoId),
    projectionType: str(ex.projectionType),
    thumbhash: str(a.thumbhash),
    mime: str(a.originalMimeType),
    size: num(ex.fileSizeInByte),
    description: str(ex.description) ?? '',
    place,
    tz: str(ex.timeZone),
    lat: num(ex.latitude), lng: num(ex.longitude),
    stack,
    checksum: undefined, // 不带出去（日志和响应里都不要哈希）
  };
}

// 回忆只保留约定的字段，绝不把上游的资产路径或身份信息整包交给路由。
const memoryUuid = (x) => typeof x === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(x);
function validateMemoryShape(b) {
  if (!b || !memoryUuid(b.id) || !memoryUuid(b.ownerId) ||
      !['on_this_day', 'birthday'].includes(b.type) || typeof b.isSaved !== 'boolean' ||
      !Number.isInteger(b.data?.year) || b.data.year < 1000 || b.data.year > 9999 ||
      !Array.isArray(b.assets) || b.assets.length > 5000) throw new SourceError('upstream');
}

function memoryDates(b) {
  const out = {};
  for (const key of ['memoryAt', 'createdAt', 'updatedAt', 'seenAt', 'showAt', 'hideAt']) {
    const value = b[key];
    if (value == null && ['seenAt', 'showAt', 'hideAt'].includes(key)) out[key] = null;
    else {
      if (typeof value !== 'string' || value.length > 64 || !Number.isFinite(Date.parse(value))) throw new SourceError('upstream');
      out[key] = value;
    }
  }
  return out;
}

function validateMemoryPerson(data) {
  if (data.personId != null && !memoryUuid(data.personId)) throw new SourceError('upstream');
  if (data.personName != null && (typeof data.personName !== 'string' || data.personName.length > 500)) throw new SourceError('upstream');
}

function memoryAssets(assets) {
  return assets.map((a) => {
    if (!memoryUuid(a?.id)) throw new SourceError('upstream');
    const orientation = a.exifInfo?.orientation;
    if (orientation != null && typeof orientation === 'object') throw new SourceError('upstream');
    return normAsset(a);
  }).filter((a) => !a.trashed && a.visibility === 'timeline' && ['photo', 'video'].includes(a.kind));
}

function normMemory(b) {
  validateMemoryShape(b);
  const dates = memoryDates(b);
  validateMemoryPerson(b.data);
  return {
    id: b.id, ownerId: b.ownerId, type: b.type, year: b.data.year, isSaved: b.isSaved,
    ...dates, personId: b.data.personId ?? null, personName: b.data.personName ?? null,
    assets: memoryAssets(b.assets),
  };
}

function textOrNull(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.length > 2000) throw new SourceError('upstream');
  return value;
}

function normAlbumMapMarker(row) {
  if (!row || !memoryUuid(row.id) || !Number.isFinite(row.lat) || !Number.isFinite(row.lon) ||
      row.lat < -90 || row.lat > 90 || row.lon < -180 || row.lon > 180) throw new SourceError('upstream');
  return {
    id: row.id,
    lat: row.lat,
    lon: row.lon,
    city: textOrNull(row.city),
    state: textOrNull(row.state),
    country: textOrNull(row.country),
  };
}

function normPartner(row) {
  if (!row || !memoryUuid(row.id) || typeof row.inTimeline !== 'boolean') throw new SourceError('upstream');
  return { id: row.id, name: str(row.name) ?? '', inTimeline: row.inTimeline };
}

function normUser(row) {
  if (!row || !memoryUuid(row.id)) throw new SourceError('upstream');
  return { id: row.id, name: str(row.name) ?? '' };
}

function normActivity(row) {
  if (!row || !memoryUuid(row.id) || !['like', 'comment'].includes(row.type) ||
      (row.assetId !== null && row.assetId !== undefined && !memoryUuid(row.assetId)) ||
      typeof row.createdAt !== 'string' || !Number.isFinite(Date.parse(row.createdAt)) ||
      !row.user || !memoryUuid(row.user.id)) throw new SourceError('upstream');
  const comment = row.comment === null || row.comment === undefined ? null : textOrNull(row.comment);
  return {
    id: row.id,
    assetId: row.assetId ?? null,
    createdAt: row.createdAt,
    type: row.type,
    comment,
    user: { id: row.user.id, name: str(row.user.name) ?? '' },
  };
}

// 时间线一桶的返回是「按列排」的：每个字段一个数组，下标对应同一张。拆成一张一个对象。
// 列名照 v3 的写法；缺的列按空处理（不同小版本列会增减）。
export function normBucket(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.id)) return [];
  const col = (name) => (Array.isArray(body[name]) ? body[name] : null);
  const C = {
    owner: col('ownerId'), ratio: col('ratio'), fav: col('isFavorite'), vis: col('visibility'), trashed: col('isTrashed'), image: col('isImage'),
    hash: col('thumbhash'), at: col('fileCreatedAt'), off: col('localOffsetHours'), dur: col('duration'), live: col('livePhotoVideoId'),
    added: col('createdAt'), projection: col('projectionType'), city: col('city'), country: col('country'), stack: col('stack'), lat: col('latitude'), lng: col('longitude'),
  };
  const out = [];
  for (let i = 0; i < body.id.length; i++) {
    const id = body.id[i];
    if (!isUuidish(id)) continue;
    const isImage = C.image ? C.image[i] !== false : true;
    const st = C.stack?.[i];
    const ratio = num(C.ratio?.[i]);
    out.push({
      id,
      ownerId: str(C.owner?.[i]),
      kind: isImage ? 'photo' : 'video',
      ratio: ratio && ratio > 0 ? ratio : 1,
      fav: C.fav?.[i] === true,
      visibility: str(C.vis?.[i]) ?? 'timeline',
      trashed: C.trashed?.[i] === true,
      thumbhash: str(C.hash?.[i]),
      takenAt: str(C.at?.[i]),
      createdAt: str(C.added?.[i]),
      monthTaken: monthKey(C.at?.[i]),
      monthAdded: monthKey(C.added?.[i]),
      tzOffsetHours: num(C.off?.[i]) ?? 0,
      // TimeBucketAssetResponseDto.duration 是毫秒；旧替身/小版本可能仍给
      // `0:00:12.500000` 字符串，因此只对数值走毫秒换算。
      durationSec: isImage ? null : (typeof C.dur?.[i] === 'number' ? Math.round(C.dur[i]) / 1000 : parseDuration(C.dur?.[i])),
      livePhotoVideoId: str(C.live?.[i]),
      projectionType: str(C.projection?.[i]),
      city: str(C.city?.[i]), country: str(C.country?.[i]),
      // stack 一列的每一项：null 或 [堆叠 id, 张数]。
      stack: Array.isArray(st) && isUuidish(st[0]) ? { id: st[0], count: Number(st[1]) || 0 } : null,
      lat: num(C.lat?.[i]), lng: num(C.lng?.[i]),
    });
  }
  return out;
}

// 搜索 / 详情的条目 → 和 normBucket 同形的一行（后路：时间线接口不可用时用搜索结果拼时间线）。
export function bucketRowFromAsset(it) {
  const local = it.localAt ?? it.takenAt;
  let off = 0;
  if (it.localAt && it.takenAt) { const d = (Date.parse(it.localAt) - Date.parse(it.takenAt)) / 3600_000; if (Number.isFinite(d)) off = Math.round(d * 4) / 4; }
  return {
    id: it.id, ownerId: it.ownerId, kind: it.kind === 'video' ? 'video' : 'photo', ratio: it.aspect && it.aspect > 0 ? it.aspect : 1, fav: it.user.fav,
    revision: Number.isSafeInteger(it.revision) ? it.revision : 0,
    visibility: it.visibility, trashed: it.trashed, thumbhash: it.thumbhash, takenAt: it.takenAt, createdAt: it.createdAt, tzOffsetHours: off, durationSec: it.durationSec,
    livePhotoVideoId: it.livePhotoVideoId, city: it.place?.city ?? null, country: it.place?.country ?? null, stack: it.stack ? { id: it.stack.id, count: it.stack.count } : null,
    lat: it.lat, lng: it.lng, w: it.w, h: it.h, rating: it.rating,
    month: monthKey(local), monthTaken: monthKey(it.takenAt), monthAdded: monthKey(it.createdAt),
  };
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl   Immich 地址（net-guard 已检查过写法），不带 /api
 * @param {object} opts.guard     net-guard：每次请求前 check(baseUrl)
 * @param {Function} [opts.fetchImpl]
 * @param {object} [opts.limiter]       JSON 调用的并发上限
 * @param {object} [opts.streamLimiter] 图片 / 视频流的并发上限
 * @param {Function} [opts.log] 安全日志
 */
export function createImmichSource({ baseUrl, guard, fetchImpl = fetch, limiter = createLimiter({ max: 16 }), streamLimiter = createLimiter({ max: 48, waitMs: 10_000 }), log = () => {} }) {
  const base = String(baseUrl).replace(/\/+$/, '').replace(/\/api$/, '');
  const bucketRaw = new Map(); // 我们的桶键（YYYY-MM-01）→ Immich 给的 timeBucket 原样（取一桶时原样送回去）

  function buildUrl(path, query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, String(v));
    }
    const s = qs.toString();
    return `${base}/api${path}${s ? `?${s}` : ''}`;
  }

  // cred = { apiKey, userId }；bearer = 绑定时的临时登录令牌（只在 login → createApiKey → logout 之间用）。
  async function send(method, path, { cred, bearer, query, body, headers = {}, signal, timeoutMs, maxBytes, followFullsize = false }) {
    try {
      await guard.check(base);
    } catch (err) {
      if (err instanceof UrlRejected) throw new SourceError('url_rejected', 0, err.reason);
      throw err;
    }
    const h = { accept: 'application/json', ...headers };
    if (bearer) h.authorization = `Bearer ${bearer}`;
    else if (cred?.apiKey) h['x-api-key'] = cred.apiKey;
    const multipart = typeof FormData !== 'undefined' && body instanceof FormData;
    if (body !== undefined && !multipart) h['content-type'] = 'application/json';
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    let res;
    try {
      let url = buildUrl(path, query);
      const origin = followFullsize ? new URL(url).origin : null;
      const init = { method, headers: h, redirect: 'manual', signal: ctl.signal, body: body === undefined ? undefined : multipart ? body : JSON.stringify(body) };
      // Immich fullsize can redirect to preview or original. Share the deadline across all hops.
      for (let hops = 0; ; hops++) {
        res = await fetchImpl(url, init);
        if (!followFullsize || hops >= 3 || ![301, 302, 303, 307, 308].includes(res.status)) break;
        const location = res.headers.get('location');
        if (!location) break;
        let next;
        try { next = new URL(location, url); } catch { break; }
        if (!['http:', 'https:'].includes(next.protocol) || next.origin !== origin || next.username || next.password) break;
        try { await res.body?.cancel(); } catch {}
        url = next.href;
      }
    } catch {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      throw new SourceError('unavailable');
    }
    if (!maxBytes) clearTimeout(timer);
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener?.('abort', onAbort); };
    return { res, cleanup };
  }

  function kindFromStatus(status) {
    if (status === 400) return 'bad_request';
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status >= 300 && status < 400) return 'unavailable'; // 未跟随或不允许的重定向
    return 'upstream';
  }

  // 回忆可能内嵌大量资产，读取时就限制字节数与分块数；超时延续到响应体读完。
  async function boundedText(res, maxBytes) {
    const reader = res.body?.getReader();
    if (!reader) return '';
    const chunks = [];
    let bytes = 0;
    try {
      for (let n = 0; n <= 32768; n++) {
        const { value, done } = await reader.read();
        if (done) return Buffer.concat(chunks, bytes).toString('utf8');
        if (n === 32768) throw new SourceError('upstream');
        bytes += value.byteLength;
        if (bytes > maxBytes) throw new SourceError('upstream');
        chunks.push(Buffer.from(value));
      }
      throw new SourceError('upstream');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }

  async function json(method, path, opts = {}) {
    try {
      return await limiter.run(async () => {
        const { res, cleanup } = await send(method, path, { ...opts, timeoutMs: JSON_TIMEOUT_MS });
        try {
          if (res.status < 200 || res.status >= 300) {
            try { await res.body?.cancel(); } catch {}
            throw new SourceError(kindFromStatus(res.status), res.status);
          }
          let text;
          try { text = opts.maxBytes ? await boundedText(res, opts.maxBytes) : await res.text(); }
          catch (err) { if (err instanceof SourceError) throw err; throw new SourceError('unavailable'); }
          if (!text) return opts.withStatus ? { value: null, status: res.status } : null;
          let value;
          try { value = JSON.parse(text); } catch { throw new SourceError('upstream', res.status, 'not_json'); }
          return opts.withStatus ? { value, status: res.status } : value;
        } finally {
          cleanup();
        }
      });
    } catch (err) {
      if (err instanceof BusyError) throw new SourceError('busy');
      throw err;
    }
  }

  // 字节流：2xx 和 304 原样返回 Response（body 未读）；其他状态抛 SourceError。Range / If-Range 原样透传。
  async function stream(path, { cred, bearer, query, req = {}, followFullsize = false }) {
    try { await streamLimiter.acquire(); } catch { throw new SourceError('busy'); }
    let released = false;
    const release = () => { if (!released) { released = true; streamLimiter.release(); } };
    try {
      const headers = {};
      for (const k of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
        const v = req.headers?.[k];
        if (typeof v === 'string' && v && v.length < 512) headers[k] = v;
      }
      headers.accept = '*/*';
      const { res, cleanup } = await send('GET', path, { cred, bearer, query, headers, signal: req.signal, timeoutMs: STREAM_HEADER_TIMEOUT_MS, followFullsize });
      if (res.status === 304 || (res.status >= 200 && res.status < 300)) {
        const body = onStreamDone(res.body, () => { cleanup(); release(); });
        return new Response(body, { status: res.status, headers: res.headers });
      }
      try { await res.body?.cancel(); } catch {}
      cleanup();
      throw new SourceError(kindFromStatus(res.status), res.status);
    } catch (err) {
      release();
      throw err;
    }
  }

  // 和 GET 字节流相同的生命周期，但允许 Immich 的下载归档使用 POST JSON。
  // 不读取响应体、不缓存归档；调用方必须把返回的 body 交给客户端。
  async function streamRequest(method, path, { cred, body, req = {} } = {}) {
    try { await streamLimiter.acquire(); } catch { throw new SourceError('busy'); }
    let released = false;
    const release = () => { if (!released) { released = true; streamLimiter.release(); } };
    try {
      const headers = { accept: 'application/octet-stream, application/zip, */*' };
      const { res, cleanup } = await send(method, path, {
        cred, body, headers, signal: req.signal, timeoutMs: STREAM_HEADER_TIMEOUT_MS,
      });
      if (res.status >= 200 && res.status < 300) {
        const streamBody = onStreamDone(res.body, () => { cleanup(); release(); });
        return new Response(streamBody, { status: res.status, headers: res.headers });
      }
      try { await res.body?.cancel(); } catch {}
      cleanup();
      throw new SourceError(kindFromStatus(res.status), res.status);
    } catch (err) {
      release();
      throw err;
    }
  }

  const needKey = (cred) => { if (!cred?.apiKey) throw new SourceError('unauthorized'); };
  const enc = encodeURIComponent;
  const needId = (id) => { if (!isUuidish(id)) throw new SourceError('not_found'); return enc(id); };

  // 条目读不到：Immich 对「不存在」和「没权限」回 400（Not found or no asset.read access）、403 或 404，统一当 not_found（13 §2.2：不区分原因）。
  const asNotFound = (err) => (err instanceof SourceError && ['bad_request', 'forbidden', 'not_found'].includes(err.kind) ? new SourceError('not_found', err.status) : err);

  function timelineQuery({ fav, albumId, order, orderBy, withPartners, personId, bbox, archive, visibility } = {}) {
    const requestedVisibility = visibility ?? (archive ? 'archive' : 'timeline');
    if (!['archive', 'timeline', 'locked'].includes(requestedVisibility)) throw new SourceError('bad_request');
    const q = { visibility: requestedVisibility, withStacked: requestedVisibility !== 'archive' && requestedVisibility !== 'locked', withCoordinates: true };
    if (order === 'asc') q.order = 'asc';
    if (orderBy === 'createdAt' || orderBy === 'takenAt') q.orderBy = orderBy;
    if (fav) q.isFavorite = true;
    if (albumId) { q.albumId = albumId; q.withStacked = false; delete q.visibility; }
    // Immich 只在「没有收藏 / 归档 / 回收站条件」时允许并入伙伴；收藏、相册视图本来也不需要它。
    if (personId) q.personId = personId;
    if (bbox) q.bbox = bbox;
    // Locked assets are private to the owner's current Immich identity.  Do
    // not let a caller accidentally combine the native locked query with the
    // partner expansion used by the ordinary timeline.
    if (withPartners && requestedVisibility !== 'locked' && !fav && !albumId) q.withPartners = true;
    return q;
  }

  function searchBody({ kind, fav, order, takenBefore, takenAfter, rating, albumId, personId, personIds, withExif = true, page, size } = {}) {
    const b = { visibility: 'timeline', withExif, order: order === 'asc' ? 'asc' : 'desc', size: Math.min(size ?? SEARCH_PAGE_MAX, SEARCH_PAGE_MAX) };
    if (page) b.page = page;
    if (kind === 'photo') b.type = 'IMAGE';
    if (kind === 'video') b.type = 'VIDEO';
    if (fav !== undefined) b.isFavorite = fav;
    if (takenBefore) b.takenBefore = takenBefore;
    if (takenAfter) b.takenAfter = takenAfter;
    if (albumId) b.albumIds = [albumId];
    if (rating !== undefined) b.rating = rating;
    if (personId || personIds?.length) b.filter = { personIds: { any: personId ? [personId] : personIds } };
    return b;
  }

  const assetsOf = (body) => (Array.isArray(body) ? body : Array.isArray(body?.assets?.items) ? body.assets.items : Array.isArray(body?.items) ? body.items : []);

  // Locked-folder calls can use a short-lived bearer session created by the
  // NWeb lock service. Ordinary source methods continue to accept API-key
  // credentials exactly as before.
  const authOptions = (auth) => {
    if (auth?.bearer) return { bearer: auth.bearer };
    needKey(auth);
    return { cred: auth };
  };

  return {
    name: 'immich',
    capabilities: IMMICH_CAPABILITIES,
    async stack(cred, id) {
      try { return await json('GET', `/stacks/${needId(id)}`, { cred }); }
      catch (err) { throw asNotFound(err); }
    },
    createStack: (cred, ids) => json('POST', '/stacks', { cred, body: { assetIds: ids } }),
    updateStack: (cred, id, primaryId) => json('PUT', `/stacks/${needId(id)}`, { cred, body: { primaryAssetId: primaryId } }),
    deleteStack: (cred, id) => json('DELETE', `/stacks/${needId(id)}`, { cred }),
    async people(cred, query = {}) {
      needKey(cred);
      return json('GET', '/people', { cred, query });
    },
    async person(cred, id) {
      needKey(cred);
      return json('GET', `/people/${needId(id)}`, { cred });
    },
    async updatePerson(cred, id, body) {
      needKey(cred);
      return json('PUT', `/people/${needId(id)}`, { cred, body });
    },
    personThumb(cred, id, req = {}) {
      needKey(cred);
      return stream(`/people/${needId(id)}/thumbnail`, { cred, req });
    },
    async personStats(cred, id) {
      needKey(cred);
      return json('GET', `/people/${needId(id)}/statistics`, { cred });
    },
    async mergePeople(cred, ids) {
      needKey(cred);
      if (!Array.isArray(ids) || ids.length < 2 || ids.some((personId) => !isUuidish(personId))) throw new SourceError('bad_request');
      return json('POST', '/people/merge', { cred, body: { ids } });
    },
    async reassignFaces(cred, personId, data) {
      needKey(cred);
      if (!Array.isArray(data) || data.some((item) => !item || !isUuidish(item.assetId) || (item.personId !== undefined && !isUuidish(item.personId)))) {
        throw new SourceError('bad_request');
      }
      return json('PUT', `/people/${needId(personId)}/reassign`, { cred, body: { data } });
    },
    async reassignFace(cred, personId, faceId) {
      needKey(cred);
      return json('PUT', `/faces/${needId(personId)}`, { cred, body: { id: faceId } });
    },
    async createFace(cred, body) {
      needKey(cred);
      return json('POST', '/faces', { cred, body });
    },
    async deleteFace(cred, faceId, force = false) {
      needKey(cred);
      return json('DELETE', `/faces/${needId(faceId)}`, { cred, body: { force: force === true } });
    },
    async faces(cred, assetId) {
      needKey(cred);
      return json('GET', '/faces', { cred, query: { id: needId(assetId) } });
    },
    async ocr(cred, id) {
      needKey(cred);
      let rows;
      try {
        rows = await json('GET', `/assets/${needId(id)}/ocr`, { cred, maxBytes: 4 * 1024 * 1024 });
      } catch (err) {
        throw asNotFound(err);
      }
      if (!Array.isArray(rows) || rows.length > 10000) throw new SourceError('upstream');
      return rows.map((row) => {
        const coords = ['x1', 'y1', 'x2', 'y2', 'x3', 'y3', 'x4', 'y4'];
        if (!row || row.assetId !== id || typeof row.id !== 'string' || typeof row.text !== 'string' ||
            !Number.isFinite(row.boxScore) || !Number.isFinite(row.textScore) ||
            coords.some((key) => !Number.isFinite(row[key]))) throw new SourceError('upstream');
        const item = { id: row.id, assetId: row.assetId, text: row.text, boxScore: row.boxScore, textScore: row.textScore };
        for (const key of coords) item[key] = row[key];
        return item;
      });
    },
    async mapMarkers(cred, query = {}) {
      needKey(cred);
      return json('GET', '/map/markers', { cred, query });
    },
    // BI2 元数据搜索：保留服务端不透明游标，不把废弃的 page 当游标使用。
    async metadataSearch(cred, body) {
      const result = await json('POST', '/search/metadata', { cred, body });
      const assets = result?.assets;
      if (!Array.isArray(assets?.items) || !(assets.nextCursor === null || typeof assets.nextCursor === 'string')) throw new SourceError('upstream');
      return { items: assets.items.map(normAsset).filter(Boolean), nextCursor: assets.nextCursor };
    },
    async smartSearch(cred, body) {
      needKey(cred);
      const result = await json('POST', '/search/smart', { cred, body });
      const assets = result?.assets;
      // Immich v3.4.1 searchSmartV3 takes one ranked batch and has no cursor yet.
      if (!Array.isArray(assets?.items)) throw new SourceError('upstream');
      return { items: assets.items.map(normAsset).filter(Boolean), nextCursor: null };
    },
    async searchPlaces(cred, name) {
      needKey(cred);
      const rows = await json('GET', '/search/places', { cred, query: { name } });
      if (!Array.isArray(rows) || rows.length > 1000) throw new SourceError('upstream');
      return rows.map((row) => {
        if (!row || typeof row.name !== 'string' || !Number.isFinite(row.latitude) || !Number.isFinite(row.longitude) ||
            Math.abs(row.latitude) > 90 || Math.abs(row.longitude) > 180) throw new SourceError('upstream');
        return {
          name: row.name,
          latitude: row.latitude,
          longitude: row.longitude,
          ...(typeof row.admin1name === 'string' ? { admin1name: row.admin1name } : {}),
          ...(typeof row.admin2name === 'string' ? { admin2name: row.admin2name } : {}),
        };
      });
    },
    async trashAssets(cred, ids) {
      needKey(cred);
      await json('DELETE','/assets',{cred,body:{ids,force:false}});
    },
    async restoreAssets(cred, ids) {
      needKey(cred);
      return json('POST', '/trash/restore/assets', { cred, body: { ids } });
    },
    async folderPaths(cred) {
      needKey(cred);
      const paths=await json('GET','/view/folder/unique-paths',{cred});
      if(!Array.isArray(paths) || paths.some(p=>typeof p !== 'string')) throw new SourceError('upstream');
      return paths;
    },
    async folderAssets(cred, path) {
      needKey(cred);
      const assets=await json('GET','/view/folder',{cred,query:{path}});
      if(!Array.isArray(assets)) throw new SourceError('upstream');
      return assets.map(normAsset).filter(Boolean);
    },
    async listAlbums(cred, query) { return json('GET', '/albums', { cred, query }); },
    async getAlbum(cred, id) { return json('GET', `/albums/${needId(id)}`, { cred }); },
    async createAlbum(cred, body) { return json('POST', '/albums', { cred, body }); },
    async updateAlbum(cred, id, body) { return json('PATCH', `/albums/${needId(id)}`, { cred, body }); },
    async deleteAlbum(cred, id) { return json('DELETE', `/albums/${needId(id)}`, { cred }); },
    async albumAssets(cred, id, ids, remove = false) { return json(remove ? 'DELETE' : 'PUT', `/albums/${needId(id)}/assets`, { cred, body: { ids } }); },
    async addAlbumUsers(cred, id, albumUsers) {
      needKey(cred);
      const album = await json('PUT', `/albums/${needId(id)}/users`, { cred, body: { albumUsers } });
      if (!album || typeof album !== 'object' || !Array.isArray(album.albumUsers)) throw new SourceError('upstream');
      return album;
    },
    async updateAlbumUser(cred, id, userId, role) {
      needKey(cred);
      await json('PUT', `/albums/${needId(id)}/user/${needId(userId)}`, { cred, body: { role } });
    },
    async removeAlbumUser(cred, id, userId) {
      needKey(cred);
      await json('DELETE', `/albums/${needId(id)}/user/${needId(userId)}`, { cred });
    },
    async albumMapMarkers(cred, id) {
      needKey(cred);
      const rows = await json('GET', `/albums/${needId(id)}/map-markers`, { cred });
      if (!Array.isArray(rows)) throw new SourceError('upstream');
      return rows.map(normAlbumMapMarker);
    },
    async activities(cred, query = {}) {
      needKey(cred);
      const rows = await json('GET', '/activities', { cred, query });
      if (!Array.isArray(rows) || rows.length > 10000) throw new SourceError('upstream');
      return rows.map(normActivity);
    },
    async createActivity(cred, body) {
      needKey(cred);
      const result = await json('POST', '/activities', { cred, body, withStatus: true });
      return { activity: normActivity(result.value), duplicate: result.status === 200 };
    },
    async activityStatistics(cred, query) {
      needKey(cred);
      const row = await json('GET', '/activities/statistics', { cred, query });
      if (!row || !Number.isSafeInteger(row.comments) || row.comments < 0 || !Number.isSafeInteger(row.likes) || row.likes < 0) {
        throw new SourceError('upstream');
      }
      return { comments: row.comments, likes: row.likes };
    },
    async deleteActivity(cred, id) {
      needKey(cred);
      await json('DELETE', `/activities/${needId(id)}`, { cred });
    },

    // 原生 Immich v3 公共分享链接。key 只用于生成公开 URL，不在 NWeb 的响应中回传。
    async listSharedLinks(cred) {
      needKey(cred);
      const links = await json('GET', '/shared-links', { cred, maxBytes: 32 * 1024 * 1024 });
      if (!Array.isArray(links)) throw new SourceError('upstream');
      return links;
    },
    async createSharedLink(cred, body) {
      needKey(cred);
      return json('POST', '/shared-links', { cred, body, maxBytes: 32 * 1024 * 1024 });
    },
    async updateSharedLink(cred, id, body) {
      needKey(cred);
      return json('PATCH', `/shared-links/${needId(id)}`, { cred, body, maxBytes: 32 * 1024 * 1024 });
    },
    async deleteSharedLink(cred, id) {
      needKey(cred);
      await json('DELETE', `/shared-links/${needId(id)}`, { cred, maxBytes: 4096 });
    },

    // ---- 资料库整理（v3.4.1 Stable / Alpha） ----
    // 这些方法只描述 Immich 原生接口；NWEB 的权限、所有权和动态引用保护在独立
    // immich-library-organize.mjs / routes/photos-library-organize.mjs 里处理。
    async listTags(cred) {
      needKey(cred);
      const rows = await json('GET', '/tags', { cred, maxBytes: 8 * 1024 * 1024 });
      if (!Array.isArray(rows) || rows.length > 100_000) throw new SourceError('upstream');
      return rows.map((tag) => {
        if (!tag || !isUuidish(tag.id) || typeof tag.name !== 'string' || typeof tag.value !== 'string' ||
            (tag.parentId !== undefined && tag.parentId !== null && !isUuidish(tag.parentId))) throw new SourceError('upstream');
        return {
          id: tag.id, name: tag.name, value: tag.value, parentId: tag.parentId ?? null,
          color: typeof tag.color === 'string' ? tag.color : null,
          createdAt: typeof tag.createdAt === 'string' ? tag.createdAt : null,
          updatedAt: typeof tag.updatedAt === 'string' ? tag.updatedAt : null,
        };
      });
    },
    async createTag(cred, body) { needKey(cred); return json('POST', '/tags', { cred, body }); },
    async updateTag(cred, id, body) { needKey(cred); return json('PUT', `/tags/${needId(id)}`, { cred, body }); },
    async deleteTag(cred, id) { needKey(cred); await json('DELETE', `/tags/${needId(id)}`, { cred, maxBytes: 4096 }); },
    async tagAssets(cred, id, assetIds, remove = false) {
      needKey(cred);
      // Immich v3's BulkIdsDto calls this field `ids` (not `assetIds`).
      const rows = await json(remove ? 'DELETE' : 'PUT', `/tags/${needId(id)}/assets`, { cred, body: { ids: assetIds } });
      if (!Array.isArray(rows) || rows.length > 100_000) throw new SourceError('upstream');
      return rows;
    },
    async bulkTagAssets(cred, { tagIds, assetIds }) {
      needKey(cred);
      const body = await json('PUT', '/tags/assets', { cred, body: { tagIds, assetIds } });
      if (!body || !Number.isSafeInteger(body.count) || body.count < 0) throw new SourceError('upstream');
      return body;
    },
    async listDuplicates(cred) {
      needKey(cred);
      const rows = await json('GET', '/duplicates', { cred, maxBytes: 64 * 1024 * 1024 });
      if (!Array.isArray(rows) || rows.length > 100_000) throw new SourceError('upstream');
      return rows.map((group) => {
        if (!group || !isUuidish(group.duplicateId) || !Array.isArray(group.assets) || !Array.isArray(group.suggestedKeepAssetIds)) throw new SourceError('upstream');
        return {
          duplicateId: group.duplicateId,
          assets: group.assets.map((asset) => normAsset(asset)).filter(Boolean),
          suggestedKeepAssetIds: group.suggestedKeepAssetIds.filter(isUuidish),
        };
      });
    },
    async resolveDuplicates(cred, groups) {
      needKey(cred);
      const rows = await json('POST', '/duplicates/resolve', { cred, body: { groups } });
      if (!Array.isArray(rows) || rows.length > 100_000) throw new SourceError('upstream');
      return rows;
    },
    async emptyTrash(cred) {
      needKey(cred);
      const body = await json('POST', '/trash/empty', { cred, maxBytes: 4096 });
      if (!body || !Number.isSafeInteger(body.count) || body.count < 0) throw new SourceError('upstream');
      return body;
    },
    async serverConfig(cred) {
      needKey(cred);
      // v3.4.1 exposes trashDays on the public ServerConfigDto. Do not use the
      // deprecated /system-config or the whole admin config just to read retention.
      const body = await json('GET', '/server/config', { cred, maxBytes: 2 * 1024 * 1024 });
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new SourceError('upstream');
      return body;
    },

    // ---- 不要登录的探测 ----
    // → { version:'3.4.1', major, minor, patch, features:{…}, passwordLogin }。回的不是 Immich 的样子 → upstream / reason 'not_immich'。
    async probe() {
      let ping, ver, feat;
      try {
        ping = await json('GET', '/server/ping');
        ver = await json('GET', '/server/version');
      } catch (err) {
        if (err instanceof SourceError && ['not_found', 'bad_request', 'upstream', 'forbidden', 'unauthorized'].includes(err.kind)) throw new SourceError('upstream', err.status, 'not_immich');
        throw err;
      }
      if (ping?.res !== 'pong' || !Number.isInteger(ver?.major) || !Number.isInteger(ver?.minor) || !Number.isInteger(ver?.patch)) throw new SourceError('upstream', 0, 'not_immich');
      try { feat = await json('GET', '/server/features'); } catch (err) { if (!(err instanceof SourceError) || err.kind === 'unavailable' || err.kind === 'busy' || err.kind === 'url_rejected') throw err; feat = {}; }
      const f = feat && typeof feat === 'object' ? feat : {};
      const b = (k) => f[k] === true;
      return {
        version: `${ver.major}.${ver.minor}.${ver.patch}`, major: ver.major, minor: ver.minor, patch: ver.patch,
        features: { smartSearch: b('smartSearch'), facialRecognition: b('facialRecognition'), map: b('map'), trash: b('trash'), ocr: b('ocr'), search: b('search'), ...(b('realtimeTranscoding') ? { realtimeTranscoding: true } : {}) },
        passwordLogin: f.passwordLogin !== false, oauth: b('oauth'),
      };
    },

    // ---- 绑定 ----
    // 密码只经过这一次。→ { accessToken, userId, name, email, isAdmin }
    async login(email, password) {
      let b;
      try {
        b = await json('POST', '/auth/login', { body: { email, password } });
      } catch (err) {
        // 邮箱或密码不对：Immich 回 401（Incorrect email or password）；格式不对回 400。
        if (err instanceof SourceError && (err.kind === 'unauthorized' || err.kind === 'bad_request')) throw new SourceError('bad_credentials', err.status);
        throw err;
      }
      if (!str(b?.accessToken) || !isUuidish(b?.userId)) throw new SourceError('upstream');
      return { accessToken: b.accessToken, userId: b.userId, name: str(b.name) ?? '', email: str(b.userEmail) ?? str(b.email) ?? '', isAdmin: b.isAdmin === true };
    },

    async logout(accessToken) {
      await json('POST', '/auth/logout', { bearer: accessToken, body: {} });
    },

    // 用临时登录令牌（或一把有 apiKey.create 的 Key）建 Key。→ { id, secret, permissions }
    // 【未验证】返回体里新 Key 的字段名：按 {secret, apiKey:{id, permissions}} 读，同时容忍把它们放在顶层的写法。
    async createApiKey({ accessToken, cred }, { name = KEY_NAME, permissions }) {
      const b = await json('POST', '/api-keys', { bearer: accessToken, cred, body: { name, permissions } });
      const meta = b?.apiKey && typeof b.apiKey === 'object' ? b.apiKey : b;
      const secret = str(b?.secret) ?? str(meta?.secret);
      if (!secret || !isUuidish(meta?.id)) throw new SourceError('upstream');
      return { id: meta.id, secret, permissions: Array.isArray(meta.permissions) ? meta.permissions.filter((p) => typeof p === 'string') : permissions };
    },

    // 这把 Key 自己的信息（粘贴 Key 的绑定用它查权限）。→ { id, name, permissions }
    async keyInfo(cred) {
      needKey(cred);
      const b = await json('GET', '/api-keys/me', { cred });
      if (!isUuidish(b?.id)) throw new SourceError('upstream');
      return { id: b.id, name: str(b.name) ?? '', permissions: Array.isArray(b.permissions) ? b.permissions.filter((p) => typeof p === 'string') : [] };
    },

    // 轮换：旧的立刻作废，返回新的。【未验证】路径与返回形状（13 §1.2：规范里有，未标稳定度）。
    async rotateKey(cred, keyId) {
      needKey(cred);
      const b = await json('POST', `/api-keys/${needId(keyId)}/rotate`, { cred, body: {} });
      const meta = b?.apiKey && typeof b.apiKey === 'object' ? b.apiKey : b;
      const secret = str(b?.secret) ?? str(meta?.secret);
      if (!secret) throw new SourceError('upstream');
      return { id: isUuidish(meta?.id) ? meta.id : keyId, secret, permissions: Array.isArray(meta?.permissions) ? meta.permissions.filter((p) => typeof p === 'string') : null };
    },

    async deleteKey(cred, keyId) {
      needKey(cred);
      await json('DELETE', `/api-keys/${needId(keyId)}`, { cred });
    },

    // 线 2 长尾（任务队列 / 会话 / 管理员用户 / 外部库）：固定路径的 JSON 直通，调用方负责路径。
    async raw(cred, method, path, { query, body } = {}) {
      needKey(cred);
      return json(method, path, { cred, query, body, maxBytes: 8 * 1024 * 1024 });
    },

    // → { id, name, email, quota:{used, total|null} }
    async me(cred) {
      needKey(cred);
      const b = await json('GET', '/users/me', { cred });
      if (!isUuidish(b?.id)) throw new SourceError('upstream');
      const used = num(b.quotaUsageInBytes);
      return { id: b.id, name: str(b.name) ?? '', email: str(b.email) ?? '', quota: used === null ? null : { used, total: num(b.quotaSizeInBytes) } };
    },
    async users(cred) {
      needKey(cred);
      const rows = await json('GET', '/users', { cred });
      if (!Array.isArray(rows) || rows.length > 10000) throw new SourceError('upstream');
      return rows.map(normUser);
    },

    // 回忆：v3.4.1 Stable。每次仅请求一页，不在适配器内循环翻页。
    async searchMemories(cred, query) {
      needKey(cred);
      const b = await json('GET', '/memories', { cred, query: { ...query, order: 'desc' }, maxBytes: 32 * 1024 * 1024 });
      if (!Array.isArray(b) || b.length > (query.size ?? 100)) throw new SourceError('upstream');
      const memories = [];
      for (const entry of b) {
        try {
          memories.push(normMemory(entry));
        } catch (err) {
          if (!(err instanceof SourceError) || err.kind !== 'upstream') throw err;
          log('Immich：跳过格式错误的回忆');
        }
      }
      return memories;
    },
    async memoryStatistics(cred, query) {
      needKey(cred);
      const b = await json('GET', '/memories/statistics', { cred, query, maxBytes: 4096 });
      if (!Number.isSafeInteger(b?.total) || b.total < 0) throw new SourceError('upstream');
      return b.total;
    },
    async updateMemory(cred, id, body) {
      needKey(cred);
      return normMemory(await json('PUT', `/memories/${needId(id)}`, { cred, body, maxBytes: 32 * 1024 * 1024 }));
    },
    async deleteMemory(cred, id) {
      needKey(cred);
      await json('DELETE', `/memories/${needId(id)}`, { cred, maxBytes: 4096 });
    },

    // PartnerService.search/mapPartner：direction=shared-with 返回 sharedBy，shared-by 返回 sharedWith。
    async partners(cred, direction = 'shared-with') {
      needKey(cred);
      if (!['shared-by', 'shared-with'].includes(direction)) throw new SourceError('bad_request');
      const b = await json('GET', '/partners', { cred, query: { direction } });
      if (!Array.isArray(b)) throw new SourceError('upstream');
      const partners = b.filter(p => memoryUuid(p?.id)).map(normPartner);
      // 保留丢项事实，调用方不能将不完整列表用于差集推断；不改变数组序列化。
      return Object.defineProperty(partners, 'complete', { value: partners.length === b.length });
    },
    async createPartner(cred, sharedWithId) {
      needKey(cred);
      return normPartner(await json('POST', '/partners', { cred, body: { sharedWithId: needId(sharedWithId) } }));
    },
    async updatePartner(cred, sharedById, inTimeline) {
      needKey(cred);
      return normPartner(await json('PUT', `/partners/${needId(sharedById)}`, { cred, body: { inTimeline } }));
    },
    async deletePartner(cred, sharedWithId) {
      needKey(cred);
      await json('DELETE', `/partners/${needId(sharedWithId)}`, { cred });
    },

    // ---- 时间线 ----
    // → [{ key:'2026-11-01', count }]，按 order 排好。接口不可用（404 / 501 等）抛 SourceError，由 service 换后路。
    async timelineBuckets(cred, opts = {}) {
      needKey(cred);
      const b = await json('GET', '/timeline/buckets', { cred, query: timelineQuery(opts) });
      if (!Array.isArray(b)) throw new SourceError('upstream');
      const out = [];
      for (const x of b) {
        const key = monthKey(x?.timeBucket);
        const count = num(x?.count);
        if (!key || count === null || count <= 0) continue;
        bucketRaw.set(key, x.timeBucket);
        if (bucketRaw.size > 5000) bucketRaw.delete(bucketRaw.keys().next().value);
        // 同一个月不该出现两次；真出现了就合并。
        const last = out.at(-1);
        if (last && last.key === key) last.count += count; else out.push({ key, count });
      }
      return out;
    },

    // → [行]（normBucket 的形状），桶内按拍摄时间排好。
    async timelineBucket(cred, key, opts = {}) {
      needKey(cred);
      if (!isBucketKey(key)) throw new SourceError('not_found');
      const b = await json('GET', '/timeline/bucket', { cred, query: { ...timelineQuery(opts), timeBucket: bucketRaw.get(key) ?? key } });
      return normBucket(b);
    },

    // 后路 / 旧的游标式网格 / 评分索引：/search/metadata 的一页。→ { items:[中性条目], nextPage:number|null, rawCount }
    async searchPage(cred, opts = {}) {
      needKey(cred);
      const b = await json('POST', '/search/metadata', { cred, body: searchBody(opts) });
      const raw = assetsOf(b);
      const next = b?.assets?.nextPage;
      const nextPage = next === null || next === undefined || next === '' ? null : Number(next);
      return { items: raw.map(normAsset).filter(Boolean), nextPage: Number.isInteger(nextPage) && nextPage > 0 ? nextPage : null, rawCount: raw.length };
    },

    // ---- 条目 ----
    async getItem(cred, id) {
      needKey(cred);
      try {
        return normAsset(await json('GET', `/assets/${needId(id)}`, { cred }));
      } catch (err) {
        const e = asNotFound(err);
        if (e.kind === 'not_found') return null;
        throw e;
      }
    },

    // source.mjs 的 listItems，只支持「按 ids 取」（套图取成员用）。Immich 没有批量按 id 取的接口：逐个取，并发 6。
    async listItems(cred, { ids, kinds } = {}) {
      needKey(cred);
      if (!Array.isArray(ids)) throw new SourceError('bad_request');
      const out = [];
      const queue = [...ids];
      const worker = async () => {
        while (queue.length) {
          const id = queue.shift();
          const it = await this.getItem(cred, id);
          if (it && !it.trashed && (!kinds || kinds.includes(it.kind))) out.push(it);
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, queue.length) }, worker));
      const order = new Map(ids.map((id, i) => [id, i]));
      out.sort((a, b) => order.get(a.id) - order.get(b.id));
      return { items: out, rawCount: out.length };
    },

    // 改一张：{ isFavorite?, rating? }（rating：1–5、null；旧的 -1 只在读回时兼容为未评）。→ 改完的中性条目
    async updateAsset(cred, id, patch) {
      needKey(cred);
      try {
        return normAsset(await json('PUT', `/assets/${needId(id)}`, { cred, body: patch }));
      } catch (err) {
        // 别人的照片改不了：Immich 回 400（no asset.update access）或 403 【未验证是哪个】。两种都当 forbidden。
        if (err instanceof SourceError && (err.kind === 'bad_request' || err.kind === 'forbidden')) throw new SourceError('forbidden', err.status);
        throw err;
      }
    },

    // 批量改（最多 500 张一批由调用方切）。里面只要有一张不是自己的，Immich 整批拒绝——调用方先滤掉别人的。
    async updateAssets(cred, ids, patch) {
      needKey(cred);
      if (!ids.length) return;
      try {
        await json('PUT', '/assets', { cred, body: { ids, ...patch } });
      } catch (err) {
        if (err instanceof SourceError && (err.kind === 'bad_request' || err.kind === 'forbidden')) throw new SourceError('forbidden', err.status);
        throw err;
      }
    },

    // Immich v3.4.1 的批量元数据更新仍然走同一个 PUT /assets；保持原始字段名，
    // 由服务层先做所有权和类型校验。这里不把 dateTimeRelative 转成日期，
    // 让上游按其公开 DTO 的「分钟偏移」语义处理。

    async downloadInfo(cred, body) {
      needKey(cred);
      const result = await json('POST', '/download/info', { cred, body });
      if (!result || !Array.isArray(result.archives) || !Number.isFinite(result.totalSize)) throw new SourceError('upstream');
      return result;
    },

    // 下载归档是大流，不能走 json() 或在适配器里攒包；返回带原始 body 的 Response。
    async downloadArchive(cred, body, req = {}) {
      needKey(cred);
      try {
        return await streamRequest('POST', '/download/archive', { cred, body, req });
      } catch (err) {
        throw asNotFound(err);
      }
    },

    // 以一张本人照片作为当前 Immich 账号头像。上游接口要求 multipart/form-data，
    // 这里才把已由 service 限制过大小的原图放进 FormData；归档下载仍保持流式。
    async profileImage(cred, bytes, { contentType = 'image/jpeg', filename = 'profile.jpg' } = {}) {
      needKey(cred);
      if (!bytes || typeof bytes.byteLength !== 'number') throw new SourceError('bad_request');
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: contentType }), filename);
      const { res, cleanup } = await send('POST', '/users/profile-image', { cred, body: form, timeoutMs: JSON_TIMEOUT_MS });
      try {
        if (res.status < 200 || res.status >= 300) {
          try { await res.body?.cancel(); } catch {}
          throw new SourceError(kindFromStatus(res.status), res.status);
        }
        const text = await res.text();
        try { return text ? JSON.parse(text) : {}; } catch { throw new SourceError('upstream'); }
      } finally { cleanup(); }
    },
    // ---- Locked folder (Immich v3.4.1 native contract) ----
    // The upstream session endpoints are intentionally kept in the adapter.
    // `auth` is either the normal API-key credential or `{ bearer }` for the
    // short-lived Immich login session used by the locked-folder service.
    async authStatus(auth) {
      const b = await json('GET', '/auth/status', authOptions(auth));
      if (!b || typeof b !== 'object' || typeof b.isElevated !== 'boolean' || typeof b.password !== 'boolean' || typeof b.pinCode !== 'boolean') {
        throw new SourceError('upstream');
      }
      return {
        isElevated: b.isElevated,
        password: b.password,
        pinCode: b.pinCode,
        expiresAt: str(b.expiresAt),
        pinExpiresAt: str(b.pinExpiresAt),
      };
    },
    async setupPinCode(auth, pinCode) {
      await json('POST', '/auth/pin-code', { ...authOptions(auth), body: { pinCode } });
    },
    async changePinCode(auth, body) {
      await json('PUT', '/auth/pin-code', { ...authOptions(auth), body });
    },
    async resetPinCode(auth, body) {
      await json('DELETE', '/auth/pin-code', { ...authOptions(auth), body });
    },
    async unlockSession(auth, body) {
      await json('POST', '/auth/session/unlock', { ...authOptions(auth), body });
    },
    async lockSession(auth) {
      await json('POST', '/auth/session/lock', authOptions(auth));
    },
    async lockedBuckets(auth, opts = {}) {
      const b = await json('GET', '/timeline/buckets', { ...authOptions(auth), query: timelineQuery({ ...opts, visibility: 'locked', archive: false, withPartners: false }) });
      if (!Array.isArray(b)) throw new SourceError('upstream');
      const out = [];
      for (const x of b) {
        const key = monthKey(x?.timeBucket);
        const count = num(x?.count);
        if (!key || count === null || count <= 0) continue;
        bucketRaw.set(key, x.timeBucket);
        const last = out.at(-1);
        if (last && last.key === key) last.count += count; else out.push({ key, count });
      }
      return out;
    },
    async lockedBucket(auth, key, opts = {}) {
      if (!isBucketKey(key)) throw new SourceError('not_found');
      const b = await json('GET', '/timeline/bucket', { ...authOptions(auth), query: { ...timelineQuery({ ...opts, visibility: 'locked', archive: false, withPartners: false }), timeBucket: bucketRaw.get(key) ?? key } });
      return normBucket(b);
    },
    async lockedAsset(auth, id) {
      try { return normAsset(await json('GET', `/assets/${needId(id)}`, authOptions(auth))); }
      catch (err) { throw asNotFound(err); }
    },
    async updateLockedAssets(auth, ids, locked) {
      await json('PUT', '/assets', { ...authOptions(auth), body: { ids, visibility: locked ? 'locked' : 'timeline' } });
    },
    lockedImage(auth, id, size, req) {
      return stream(`/assets/${needId(id)}/thumbnail`, { ...authOptions(auth), query: { size }, req });
    },
    lockedOriginal(auth, id, req) {
      return stream(`/assets/${needId(id)}/original`, { ...authOptions(auth), req });
    },
    lockedVideo(auth, id, req) {
      return stream(`/assets/${needId(id)}/video/playback`, { ...authOptions(auth), req });
    },

    async setFavorite(cred, id, fav) {
      const it = await this.updateAsset(cred, id, { isFavorite: fav === true });
      return it?.user ?? { played: false, fav: fav === true, positionSec: 0, playedPct: null, lastPlayedAt: null };
    },

    // 随机抽样（刷图）。played 这个条件 Immich 没有（已读在 NWeb 侧）；favorite / rating 交给 Immich。
    // 只抽照片、只抽时间线里的（归档、上锁、回收站不抽）。只抽自己的库：Immich 的随机搜索范围里含并入时间线的伙伴，
    // 这里按 ownerId 在本地滤掉别人的 【未验证：有没有服务器端的「只要自己的」筛选】。excludeIds 也在本地滤。
    async sampleItems(cred, { kinds, favorite, rating, excludeIds = [], limit, ownOnly = true, liveOnly = false } = {}) {
      needKey(cred);
      if (!Number.isInteger(limit) || limit < 1) throw new SourceError('bad_request');
      const body = { size: Math.min(limit, SAMPLE_LIMIT_MAX), visibility: 'timeline', withExif: true };
      if (!kinds || (kinds.length === 1 && kinds[0] === 'photo')) body.type = 'IMAGE';
      else if (kinds.length === 1 && kinds[0] === 'video') body.type = 'VIDEO';
      if (favorite !== undefined) body.isFavorite = favorite;
      if (rating !== undefined) body.rating = rating;
      if (liveOnly) {
        body.filter = {
          isMotion: { eq: true }, type: { eq: 'IMAGE' },
          visibility: { eq: 'timeline' }, trashedAt: { eq: null }
        };
        delete body.type;
        delete body.visibility;
      }
      const raw = assetsOf(await json('POST', '/search/random', { cred, body }));
      const skip = new Set(excludeIds);
      const items = raw.map(normAsset).filter((it) => it && !it.trashed && it.visibility === 'timeline' && !skip.has(it.id) && (!liveOnly || it.livePhotoVideoId) && (!ownOnly || !cred.userId || it.ownerId === cred.userId));
      return { items, rawCount: raw.length };
    },

    // ---- 字节 ----
    // size：thumbnail | preview | fullsize
    fetchImage(cred, id, { size = 'thumbnail', edited } = {}, req) {
      needKey(cred);
      return stream(`/assets/${needId(id)}/thumbnail`, { cred, query: { size, ...(edited === undefined ? {} : { edited }) }, req, followFullsize: size === 'fullsize' }).catch((err) => { throw asNotFound(err); });
    },
    fetchOriginal(cred, id, req, { edited } = {}) {
      needKey(cred);
      return stream(`/assets/${needId(id)}/original`, { cred, query: edited === undefined ? undefined : { edited }, req }).catch((err) => { throw asNotFound(err); });
    },
    // 服务器转好的播放文件（Range 原样透传）；original = true 取原文件。
    videoHls: createImmichHls({ stream, json, boundedText }),
    fetchVideo(cred, id, { original = false } = {}, req) {
      needKey(cred);
      return stream(`/assets/${needId(id)}/${original ? 'original' : 'video/playback'}`, { cred, req }).catch((err) => { throw asNotFound(err); });
    },
  };
}
