// 测试用的 Immich v3 替身：一个极小的本地 HTTP 服务，只实现 NWeb 用到的接口。请求和响应的形状照 Immich 公开的 HTTP 接口**手写**
// （没有复制 Immich 的源码、规范文件或生成的客户端——它是 AGPL-3.0）。它不是真 Immich；真服务器上的行为由 test/live/immich.test.mjs 验证。
//
// 模型：用户、会话令牌、API Key（带权限）、伙伴（含「并入时间线」）、条目（照片 / 视频 / 实况的两半；收藏、评分、可见性、回收站）、最小的相册。
// 约定（照公开接口的行为）：
// - 认证：x-api-key 头，或 Authorization: Bearer <登录令牌>。Key 缺某个接口要的权限 → 403。不认查询串里的 Key（用来确认 NWeb 不把 Key 放进 URL）。
// - 看、下载：主人，或把库共享给我的伙伴（只限时间线里的条目）。改：只有主人。读不到 / 改不了一律 400（真 Immich 也是 400 而不是 404）。
// - 评分：整数 -1..5 或 null；v3 起 0 不合法（400）。
// - /timeline/buckets 带 withPartners 时不能同时带 isFavorite（400）。
// - /timeline/bucket 返回按列排的数组。timeBucket 必须原样送回 buckets 给的那个字符串。
// - 字节接口支持 Range（206 + Content-Range）。
// 替身自己的选择：缩略图的字节是「<档位>:<条目 id>」这样的短文本（测试据此确认取的是哪一档）。
// 上传（BI3，照 v3.4.1 规范的 POST /assets、POST /assets/bulk-upload-check、GET /server/media-types、GET /server/storage 手写）：
// - multipart 边收边解析，不在内存里攒文件：只算 SHA-1、数字节，前 1 MB 留着给测试比对。客户端中途断开 → 记一条 aborted。
// - 带 x-immich-checksum 且自己库里已有同哈希 → 立刻回 200 duplicate（不等请求体传完；真 Immich 也是在收文件前就判）。
// - 配额满 → 400「Quota has been exceeded!」；扩展名不在支持列表 → 400「Unsupported file type」（真 Immich 的报错写法【未验证】）。
// - PUT /assets/{id} 带 livePhotoVideoId：关联实况照片，并把视频那一半设成 hidden。

import { createServer } from 'node:http';
import { randomBytes, randomUUID, createHash } from 'node:crypto';

export const IMMICH_VIDEO_BYTES = Buffer.from(Array.from({ length: 1200 }, (_, i) => (i * 7) % 253));

// 替身认识的权限名（手写的一份；unknownPermissions 用来模拟「某个版本不认识某个名字」）。
const KNOWN_PERMISSIONS = new Set(['all']);
for (const [res, acts] of Object.entries({
  asset: ['read', 'view', 'download', 'update', 'upload', 'statistics', 'delete', 'share', 'copy', 'edit.get', 'edit.create', 'edit.delete'], timeline: ['read', 'download'],
  queue: ['read', 'update'], library: ['read', 'update', 'statistics'], adminUser: ['read'], adminSession: ['read'],
  album: ['read', 'create', 'update', 'delete', 'download', 'statistics'], albumAsset: ['create', 'delete'], albumUser: ['create', 'update', 'delete'],
  folder: ['read'], partner: ['read', 'create', 'update', 'delete'], user: ['read', 'update'], userPreference: ['read', 'update'], userProfileImage: ['create', 'read', 'update', 'delete'],
  server: ['about', 'storage', 'statistics'], apiKey: ['read', 'create', 'update', 'delete', 'rotate'], archive: ['read'],
  person: ['create', 'read', 'update', 'delete', 'statistics', 'merge', 'reassign'], face: ['create', 'read', 'update', 'delete'], map: ['read', 'search'],
  memory: ['create', 'read', 'update', 'delete', 'statistics'], memoryAsset: ['create', 'delete'], sharedLink: ['create', 'read', 'update', 'delete'],
  job: ['create', 'read'],
  activity: ['create', 'read', 'update', 'delete', 'statistics'], stack: ['create', 'read', 'update', 'delete'], tag: ['create', 'read', 'update', 'delete', 'asset'],
  notification: ['create', 'read', 'update', 'delete'], duplicate: ['read', 'delete'], pinCode: ['create', 'update', 'delete'], session: ['read', 'update', 'delete', 'lock'],
})) for (const a of acts) KNOWN_PERMISSIONS.add(`${res}.${a}`);

export async function startImmichDouble({ host = '127.0.0.1' } = {}) {
  const state = {
    version: { major: 3, minor: 4, patch: 1 },
    features: { smartSearch: true, facialRecognition: true, duplicateDetection: true, map: true, reverseGeocoding: true, importFaces: false, sidecar: true, search: true, trash: true, oauth: false, oauthAutoLaunch: false, passwordLogin: true, configFile: false, email: false, ocr: false },
    users: [],            // { id, email, password, name, isAdmin, quotaUsageInBytes, quotaSizeInBytes }
    sessions: new Map(),  // 登录令牌 → userId
    pinCodes: new Map(),  // userId → 6-digit PIN
    elevated: new Map(),  // API key / bearer principal → expiry timestamp
    keys: new Map(),      // secret → { id, userId, name, permissions }
    partners: [],         // { sharedById, sharedWithId, inTimeline }
    activities: new Map(), // id → Immich 相册/照片活动；测试不落 NWeb 库
    assets: new Map(),    // id → 条目
    tags: new Map(),      // id → { id, ownerId, name, value, parentId, color }
    duplicateGroups: new Map(), // id → { duplicateId, ownerId, assetIds, suggestedKeepAssetIds }
    trashDays: 30,
    people: new Map(),
    faces: new Map(),
    failPersonStats: new Set(),
    statsDelayMs: 0,
    statsInFlight: 0,
    statsMaxInFlight: 0,
    mapMarkersOverride: null,
    albums: new Map(),    // id → { id, ownerId, albumName, assetIds:[] }
    sharedLinks: new Map(),
    memories: new Map(),  // id → 回忆与关联资产 id
    memoryResponses: {},  // 按 list/statistics/update/delete 注入 { status, body }
    secrets: new Set(),   // 密码、登录令牌、Key：测试检查有没有泄露
    requests: [],         // { method, path, query, auth:'key'|'session'|'none', body }
    down: false,          // true：连接直接断掉
    timelineGone: false,  // true：/timeline/* 回 404（测后路）
    notImmich: false,     // true：/server/ping 回别的东西
    rotateGone: false,    // true：轮换接口 404
    failUpdate: false,    // true：PUT /assets、PUT /assets/{id} 回 500
    failAlbums: false,    // GET /albums 回 503（测试详情的可选降级）
    albumDetailsIncludeAssets: true, // 模拟版本返回完整 album detail 或仅返回 album metadata
    unknownPermissions: new Set(), // 建 Key 时带了这里面的名字 → 400
    assetDtoHook: null,   // 可控地让上传后的 GET /assets 暂时省略 exifInfo；不改变 HTTP 状态
    assetProcessingDelayMs: 0, // 新上传条目在这段时间内仍可 GET，但 exifInfo 尚未就绪
    thumbnailDelayMs: 0, // 新上传条目的缩略图/预览图在这段时间内回 404；原件仍可读
    bucketFormat: 'date', // 'date' = 2026-11-01；'iso' = 2026-11-01T00:00:00.000Z
    random: Math.random,
    uploads: [],          // 每次 POST /assets：{ userId, fields, size, sha1, head(前 1 MB), aborted, status, assetId }
    uploadFail: null,     // 'quota' | 'unsupported' | 500：下一次上传都按这个失败
    uploadDelayMs: 0,     // 收完文件后过这么久才回话
    diskAvailable: 1e12,  // GET /server/storage 的 diskAvailableRaw
    mediaTypes: {
      image: ['.avif', '.dng', '.gif', '.heic', '.heif', '.jpeg', '.jpg', '.png', '.tif', '.tiff', '.webp'],
      video: ['.3gp', '.avi', '.m4v', '.mkv', '.mov', '.mp4', '.webm'], sidecar: ['.xmp'],
    },
  };

  // ---- 造数据 ----
  function addUser({ email, password, name = email.split('@')[0], isAdmin = false, quotaUsageInBytes = 1024, quotaSizeInBytes = null }) {
    const u = { id: randomUUID(), email, password, name, isAdmin, quotaUsageInBytes, quotaSizeInBytes, profileImagePath: '', profileChangedAt: '2026-01-01T00:00:00.000Z' };
    state.users.push(u);
    state.secrets.add(password);
    return u;
  }
  // a 把库共享给 b；inTimeline：b 把 a 的照片并入自己的时间线。
  function addPartner(sharedBy, sharedWith, { inTimeline = true } = {}) {
    state.partners.push({ sharedById: sharedBy.id, sharedWithId: sharedWith.id, inTimeline });
  }
  let clock = Date.UTC(2026, 10, 15, 3, 0, 0);
  let seq = 0;
  function addAsset(owner, a = {}) {
    seq += 1;
    clock -= 3600_000 * 7;
    const at = a.fileCreatedAt ?? new Date(clock).toISOString();
    const off = a.localOffsetHours ?? 9;
    const type = a.type ?? 'IMAGE';
    const id = a.id ?? randomUUID();
    const asset = {
      id, ownerId: owner.id, type,
      originalFileName: a.originalFileName ?? `IMG_${String(seq).padStart(4, '0')}.${type === 'VIDEO' ? 'mp4' : 'jpg'}`,
      originalMimeType: a.originalMimeType ?? (type === 'VIDEO' ? 'video/mp4' : 'image/jpeg'),
      fileCreatedAt: at, fileModifiedAt: at, createdAt: a.createdAt ?? at, localOffsetHours: off,
      localDateTime: new Date(Date.parse(at) + off * 3600_000).toISOString(),
      isFavorite: a.isFavorite === true, visibility: a.visibility ?? 'timeline', isTrashed: a.isTrashed === true, isOffline: false,
      thumbhash: a.thumbhash === undefined ? Buffer.from(`th${seq}+/x`).toString('base64') : a.thumbhash,
      duration: type === 'VIDEO' ? (a.duration ?? '0:00:12.500000') : '0:00:00.00000',
      livePhotoVideoId: a.livePhotoVideoId ?? null,
      hiddenPerson: a.hiddenPerson === true,
      width: a.width ?? 4032, height: a.height ?? 3024,
      stackId: a.stackId ?? null, stackPrimary: a.stackPrimary === true,
      exif: {
        make: 'Apple', model: 'iPhone 17 Pro', lensModel: 'iPhone 17 Pro back camera 6.86mm f/1.78', fNumber: 1.78, focalLength: 6.86, iso: 80, exposureTime: '1/120',
        latitude: a.latitude ?? null, longitude: a.longitude ?? null, city: a.city ?? null, state: a.state ?? null, country: a.country ?? null,
        timeZone: 'Asia/Tokyo', description: a.description ?? '', fileSizeInByte: 3145728, orientation: '1', dateTimeOriginal: at,
        rating: a.rating === undefined ? null : a.rating, projectionType: a.projectionType ?? null,
      },
      originalBytes: a.originalBytes ?? (type === 'VIDEO' ? IMMICH_VIDEO_BYTES : Buffer.from(`original:${id}`)),
      checksum: a.checksum ?? createHash('sha1').update(a.originalBytes ?? (type === 'VIDEO' ? IMMICH_VIDEO_BYTES : Buffer.from(`original:${id}`))).digest('base64'),
      durationMs: a.durationMs ?? null,
      // Immich may expose the asset DTO before its generated thumbnail/preview.
      // Keep readiness per asset so a test can release one reused candidate by ID.
      // Immich's ordinary worker skips hidden assets. The editor explicitly
      // queues regeneration after publishing the candidate as timeline.
      previewBytes: a.previewBytes,
      thumbnailReadyAt: a.thumbnailReadyAt ?? (a.visibility === 'hidden' ? Number.POSITIVE_INFINITY : state.thumbnailDelayMs > 0 ? Date.now() + state.thumbnailDelayMs : 0),
      tagIds: Array.isArray(a.tagIds) ? [...new Set(a.tagIds)] : [],
    };
    asset.originalPath = a.originalPath ?? `/usr/src/app/upload/library/${owner.name}/${at.slice(0, 4)}/${asset.originalFileName}`;
    state.assets.set(id, asset);
    return asset;
  }
  function tagValue(tag) {
    const chain = [];
    const seen = new Set();
    let row = tag;
    while (row && !seen.has(row.id)) {
      seen.add(row.id); chain.unshift(row.name); row = row.parentId ? state.tags.get(row.parentId) : null;
    }
    return chain.join('/');
  }
  function refreshTagValues(id) {
    const tag = state.tags.get(id);
    if (!tag) return;
    tag.value = tagValue(tag);
    for (const child of state.tags.values()) if (child.parentId === id) refreshTagValues(child.id);
  }
  function addTag(owner, { name, parentId = null, color = null, id = randomUUID() } = {}) {
    const tag = { id, ownerId: owner.id, name, parentId, color, value: name };
    state.tags.set(id, tag); refreshTagValues(id); return tag;
  }
  function addDuplicateGroup(owner, assets, suggestedKeepAssetIds = []) {
    const assetIds = assets.map((asset) => typeof asset === 'string' ? asset : asset.id);
    const group = { duplicateId: randomUUID(), ownerId: owner.id, assetIds: [...new Set(assetIds)], suggestedKeepAssetIds: [...new Set(suggestedKeepAssetIds)] };
    state.duplicateGroups.set(group.duplicateId, group); return group;
  }
  // 实况照片：先加隐藏的视频那一半，再加照片那一半并指过去。
  function addPerson(owner, p = {}) {
    const person = { id: p.id ?? randomUUID(), ownerId: owner.id, assetIds: (p.assetIds ?? p.assets?.map(a => a.id) ?? []), name: p.name ?? '', birthDate: p.birthDate ?? null, isHidden: p.isHidden ?? false, isFavorite: p.isFavorite ?? false, thumbnailPath: p.thumbnailPath ?? '/internal/person.jpg', updatedAt: p.updatedAt ?? '2026-11-16T00:00:00.000Z' };
    state.people.set(person.id, person); return person;
  }
  const personDto = ({ ownerId, assetIds, ...dto }) => dto;
  function addFace(asset, f = {}) {
    const face = { id: f.id ?? randomUUID(), assetId: asset.id, personId: f.personId ?? f.person?.id ?? null, imageWidth: f.imageWidth ?? asset.width, imageHeight: f.imageHeight ?? asset.height, boundingBoxX1: f.boundingBoxX1 ?? 0, boundingBoxY1: f.boundingBoxY1 ?? 0, boundingBoxX2: f.boundingBoxX2 ?? 10, boundingBoxY2: f.boundingBoxY2 ?? 10, sourceType: f.sourceType ?? 'manual' };
    state.faces.set(face.id, face); return face;
  }
  function addLivePhoto(owner, a = {}) {
    const video = addAsset(owner, { type: 'VIDEO', visibility: 'hidden', originalFileName: 'LIVE.mov', originalMimeType: 'video/quicktime', duration: '0:00:02.800000' });
    const photo = addAsset(owner, { ...a, livePhotoVideoId: video.id });
    return { photo, video };
  }
  function addAlbum(owner, { name, assets = [], description = '', users = [], isActivityEnabled = true }) {
    const al = { id: randomUUID(), ownerId: owner.id, albumName: name, assetIds: assets.map((x) => x.id), description, users, order: 'desc', coverId: null, isActivityEnabled };
    state.albums.set(al.id, al);
    return al;
  }
  function addActivity({ albumId, assetId = null, type, comment = null, user }) {
    const activity = { id: randomUUID(), albumId, assetId, type, comment, userId: user.id, createdAt: new Date().toISOString() };
    state.activities.set(activity.id, activity);
    return activity;
  }
  function addSharedLink(owner, { assets = [], type = 'INDIVIDUAL', albumId = null, description = null, password = null, slug = null,
    expiresAt = null, allowUpload = false, allowDownload = true, showMetadata = true } = {}) {
    const link = { id: randomUUID(), userId: owner.id, key: `share-${randomBytes(24).toString('base64url')}`, type,
      albumId, assetIds: assets.map(x => x.id), description, password, slug, expiresAt, allowUpload, allowDownload, showMetadata };
    state.secrets.add(link.key);
    state.sharedLinks.set(link.id, link); return link;
  }
  function addMemory(owner, options = {}) {
    const memory = {
      id: options.id ?? randomUUID(),
      ownerId: owner.id,
      type: options.type ?? 'on_this_day',
      data: options.data ?? { year: 2023 },
      memoryAt: options.memoryAt ?? '2023-11-17T00:00:00.000Z',
      showAt: options.showAt === undefined ? '2026-11-17T00:00:00.000Z' : options.showAt,
      hideAt: options.hideAt === undefined ? '2026-11-17T23:59:59.999Z' : options.hideAt,
      seenAt: options.seenAt ?? null,
      isSaved: options.isSaved ?? false,
      createdAt: options.createdAt ?? '2026-11-16T00:00:00.000Z',
      updatedAt: options.updatedAt ?? '2026-11-16T00:00:00.000Z',
      assetIds: (options.assets ?? []).map((asset) => typeof asset === 'string' ? asset : asset.id),
    };
    state.memories.set(memory.id, memory);
    return memory;
  }
  // 直接发一把 Key（模拟成员自己在 Immich 网页里建的）。
  function issueKey(user, { name = 'manual', permissions = ['all'] } = {}) {
    const k = { id: randomUUID(), userId: user.id, name, permissions: [...permissions], secret: `imk_${randomBytes(24).toString('base64url')}` };
    state.keys.set(k.secret, k);
    state.secrets.add(k.secret);
    return k;
  }

  // ---- 规则 ----
  const partnersSharingWith = (uid, { timelineOnly = false } = {}) => state.partners.filter((p) => p.sharedWithId === uid && (!timelineOnly || p.inTimeline)).map((p) => p.sharedById);
  const canRead = (uid, a, principal = null) => {
    if (a?.visibility === 'locked') return a.ownerId === uid && principal !== null && (state.elevated.get(principal) ?? 0) > Date.now();
    return a.ownerId === uid || (partnersSharingWith(uid).includes(a.ownerId) && (a.visibility === 'timeline' || a.visibility === 'hidden'))
      || [...state.albums.values()].some(al => (al.ownerId === uid || al.users.some(u => u.userId === uid)) && al.assetIds.includes(a.id));
  };
  const userDto = (u) => ({ id: u.id, name: u.name, email: u.email, avatarColor: 'primary', profileImagePath: u.profileImagePath ?? '', profileChangedAt: '2026-01-01T00:00:00.000Z' });

  function assetDto(a, { exif = true, owner = true } = {}) {
    const o = state.users.find((u) => u.id === a.ownerId);
    const stackMembers = a.stackId ? [...state.assets.values()].filter((x) => x.stackId === a.stackId) : [];
    const hookResult = typeof state.assetDtoHook === 'function' ? state.assetDtoHook(a) : null;
    const exifPending = Date.now() < (a.exifReadyAt ?? 0) || hookResult === 'pending';
    return {
      id: a.id, ownerId: a.ownerId, type: a.type, originalFileName: a.originalFileName, originalPath: a.originalPath, originalMimeType: a.originalMimeType,
      thumbhash: a.thumbhash, fileCreatedAt: a.fileCreatedAt, fileModifiedAt: a.fileModifiedAt, localDateTime: a.localDateTime, updatedAt: a.fileModifiedAt, createdAt: a.createdAt,
      isFavorite: a.isFavorite, isArchived: a.visibility === 'archive', isTrashed: a.isTrashed, isOffline: a.isOffline, visibility: a.visibility,
      duration: a.duration, livePhotoVideoId: a.livePhotoVideoId, width: a.width, height: a.height, hasMetadata: true, duplicateId: null, checksum: a.checksum,
      people: [...state.people.values()].filter(p => p.ownerId === a.ownerId && p.assetIds.includes(a.id)).map(personDto),
      tags: a.tagIds.map((id) => state.tags.get(id)).filter(Boolean).map(({ ownerId, ...tag }) => tag), resized: true,
      stack: a.stackId ? { id: a.stackId, assetCount: stackMembers.length, primaryAssetId: stackMembers.find((x) => x.stackPrimary)?.id ?? a.id } : null,
      ...(owner && o ? { owner: userDto(o) } : {}),
      ...(exif && !exifPending ? { exifInfo: { ...a.exif, exifImageWidth: a.width, exifImageHeight: a.height } } : {}),
    };
  }

  function send(res, status, body, headers = {}) {
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    res.end(text);
  }
  const bad = (res, message) => send(res, 400, { message, error: 'Bad Request', statusCode: 400 });
  const validGpsPatch = (patch) => {
    const hasLatitude = Object.hasOwn(patch ?? {}, 'latitude');
    const hasLongitude = Object.hasOwn(patch ?? {}, 'longitude');
    if (hasLatitude !== hasLongitude) return false;
    if (!hasLatitude) return true;
    return typeof patch.latitude === 'number' && Number.isFinite(patch.latitude) && patch.latitude >= -90 && patch.latitude <= 90
      && typeof patch.longitude === 'number' && Number.isFinite(patch.longitude) && patch.longitude >= -180 && patch.longitude <= 180;
  };

  function sendBytes(req, res, bytes, type) {
    const range = req.headers.range;
    const m = typeof range === 'string' ? range.match(/^bytes=(\d*)-(\d*)$/) : null;
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start = m[1] === '' ? bytes.length - Number(m[2]) : Number(m[1]);
      let end = m[1] === '' || m[2] === '' ? bytes.length - 1 : Math.min(Number(m[2]), bytes.length - 1);
      start = Math.max(0, start);
      if (start > end || start >= bytes.length) { res.writeHead(416, { 'content-range': `bytes */${bytes.length}` }); res.end(); return; }
      const part = bytes.subarray(start, end + 1);
      res.writeHead(206, { 'content-type': type, 'content-length': String(part.length), 'content-range': `bytes ${start}-${end}/${bytes.length}`, 'accept-ranges': 'bytes' });
      res.end(part);
      return;
    }
    res.writeHead(200, { 'content-type': type, 'content-length': String(bytes.length), 'accept-ranges': 'bytes' });
    res.end(bytes);
  }

  // 时间线 / 搜索共用的筛选。users：看谁的；q：条件。
  function select(users, q, viewerId) {
    let list = [...state.assets.values()].filter((a) => users.includes(a.ownerId));
    if (q.albumId) { const al = state.albums.get(q.albumId); list = [...state.assets.values()].filter((a) => al?.assetIds.includes(a.id)); }
    if (q.visibility) list = list.filter((a) => a.visibility === q.visibility);
    else list = list.filter((a) => a.visibility !== 'hidden' && a.visibility !== 'locked');
    list = list.filter((a) => a.isTrashed === (q.isTrashed === true));
    if (q.isFavorite !== undefined) list = list.filter((a) => a.isFavorite === q.isFavorite);
    if (q.type) list = list.filter((a) => a.type === q.type);
    if (q.rating !== undefined) list = list.filter((a) => a.exif.rating === q.rating);
    if (q.takenAfter) list = list.filter((a) => a.fileCreatedAt >= q.takenAfter);
    if (q.takenBefore) list = list.filter((a) => a.fileCreatedAt <= q.takenBefore);
    if (q.withStacked) list = list.filter((a) => !a.stackId || a.stackPrimary);
    if (q.personIds) list = list.filter(a => q.personIds.some(id => { const p = state.people.get(id); return p && p.ownerId === viewerId && p.assetIds.includes(a.id); }));
    if (q.bbox) { const [w,s,e,n] = q.bbox.split(',').map(Number); list = list.filter(a => a.exif.longitude !== null && a.exif.latitude !== null && a.exif.longitude >= w && a.exif.longitude <= e && a.exif.latitude >= s && a.exif.latitude <= n); }
    const dir = q.order === 'asc' ? 1 : -1;
    const dateOf = (a) => q.orderBy === 'createdAt' ? a.createdAt : a.localDateTime;
    list.sort((a, b) => (dateOf(a) < dateOf(b) ? -dir : dateOf(a) > dateOf(b) ? dir : a.id < b.id ? -1 : 1));
    return list;
  }
  // 认证（和 route() 里同一套规则）→ { uid, key, auth }
  function authOf(req) {
    const apiKey = req.headers['x-api-key'];
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (typeof apiKey === 'string' && state.keys.has(apiKey)) { const key = state.keys.get(apiKey); return { uid: key.userId, key, auth: 'key', principal: apiKey }; }
    if (bearer && state.sessions.has(bearer)) return { uid: state.sessions.get(bearer), key: null, auth: 'session', principal: bearer };
    return { uid: null, key: null, auth: 'none', principal: null };
  }
  const hexOrB64 = (s) => (typeof s === 'string' && /^[0-9a-fA-F]{40}$/.test(s) ? Buffer.from(s, 'hex').toString('base64') : s);
  const VIDEO_EXT = /\.(mov|mp4|m4v|3gp|avi|mkv|webm)$/i;
  const fmtDuration = (ms) => { const t = ms / 1000; const h = Math.floor(t / 3600); const m = Math.floor((t % 3600) / 60); return `${h}:${String(m).padStart(2, '0')}:${(t % 60).toFixed(6).padStart(9, '0')}`; };

  // POST /assets（multipart）：边收边解析。
  function handleUpload(req, res, url) {
    if (state.down) { req.socket.destroy(); return; }
    const { uid, key, auth } = authOf(req);
    const rec = { userId: uid, fields: {}, size: 0, sha1: null, head: null, aborted: false, status: null, assetId: null, checksumHeader: req.headers['x-immich-checksum'] ?? null, contentLength: Number(req.headers['content-length'] ?? -1) };
    state.requests.push({ method: 'POST', path: '/assets', query: Object.fromEntries(url.searchParams), auth, body: null, hasUrlKey: url.searchParams.has('apiKey') || url.searchParams.has('key') });
    state.uploads.push(rec);
    let answered = false;
    const answer = (status, body) => { if (answered) return; answered = true; rec.status = status; send(res, status, body); };
    if (!uid) { req.resume(); return answer(401, { message: 'Authentication required', statusCode: 401 }); }
    if (key && !key.permissions.includes('all') && !key.permissions.includes('asset.upload')) { req.resume(); return answer(403, { message: 'Missing required permission: asset.upload', statusCode: 403 }); }
    // 请求头里的哈希：库里已有 → 不等文件，直接回重复。
    const hdr = hexOrB64(rec.checksumHeader);
    if (hdr) {
      const dup = [...state.assets.values()].find((a) => a.ownerId === uid && !a.isDeleted && a.checksum === hdr);
      if (dup) { rec.assetId = dup.id; req.resume(); return answer(200, { id: dup.id, status: 'duplicate' }); }
    }
    const boundary = /boundary=("?)([^";]+)\1/i.exec(req.headers['content-type'])?.[2];
    if (!boundary) { req.resume(); return answer(400, { message: 'Multipart: Boundary not found', statusCode: 400 }); }
    const delim = Buffer.from(`\r\n--${boundary}`);
    let buf = Buffer.from('\r\n');
    let st = 'pre'; let part = null; let ended = false;
    const hash = createHash('sha1');
    const headParts = []; let headLen = 0;
    const emit = (chunk) => {
      if (!chunk.length) return;
      if (part.file) { hash.update(chunk); rec.size += chunk.length; if (headLen < 1024 * 1024) { headParts.push(Buffer.from(chunk.subarray(0, 1024 * 1024 - headLen))); headLen += Math.min(chunk.length, 1024 * 1024 - headLen); } }
      else part.value = Buffer.concat([part.value, chunk]);
    };
    const pump = () => {
      for (;;) {
        if (st === 'pre') { const i = buf.indexOf(delim); if (i < 0) return; buf = buf.subarray(i + delim.length); st = 'after'; }
        if (st === 'after') { if (buf.length < 2) return; const two = buf.subarray(0, 2).toString(); buf = buf.subarray(2); if (two === '--') { st = 'done'; return; } st = 'headers'; }
        if (st === 'headers') {
          const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
          const text = buf.subarray(0, i).toString('latin1'); buf = buf.subarray(i + 4);
          const name = /name="([^"]*)"/i.exec(text)?.[1] ?? '';
          const filename = /filename="([^"]*)"/i.exec(text)?.[1];
          part = { name, file: filename !== undefined, filename, value: Buffer.alloc(0), type: /content-type:\s*([^\r\n]+)/i.exec(text)?.[1] ?? null };
          if (part.file) { rec.partFilename = filename; rec.partType = part.type; }
          st = 'body';
        }
        if (st === 'body') {
          const i = buf.indexOf(delim);
          if (i < 0) { const keep = Math.max(0, buf.length - delim.length); emit(buf.subarray(0, keep)); buf = buf.subarray(keep); return; }
          emit(buf.subarray(0, i)); buf = buf.subarray(i + delim.length);
          if (!part.file) rec.fields[part.name] = part.value.toString('utf8');
          part = null; st = 'after';
        }
        if (st === 'done') return;
      }
    };
    req.on('data', (c) => { buf = Buffer.concat([buf, c]); pump(); });
    req.on('aborted', () => { if (!ended) rec.aborted = true; });
    req.on('close', () => { if (!ended) rec.aborted = true; });
    req.on('end', () => {
      ended = true;
      rec.sha1 = hash.digest('hex');
      rec.head = Buffer.concat(headParts);
      const finish = () => {
        if (state.uploadFail === 500) return answer(500, { message: 'Internal server error', statusCode: 500 });
        const f = rec.fields;
        if (st !== 'done' || !f.fileCreatedAt || !f.fileModifiedAt || rec.partFilename === undefined) return answer(400, { message: ['fileCreatedAt must be a Date instance'], error: 'Bad Request', statusCode: 400 });
        const fname = f.filename || rec.partFilename;
        const ext = (/\.[^.]+$/.exec(fname)?.[0] ?? '').toLowerCase();
        if (state.uploadFail === 'unsupported' || ![...state.mediaTypes.image, ...state.mediaTypes.video].includes(ext)) return answer(400, { message: `Unsupported file type ${ext}`, error: 'Bad Request', statusCode: 400 });
        const me = state.users.find((u) => u.id === uid);
        if (state.uploadFail === 'quota' || (me.quotaSizeInBytes !== null && me.quotaUsageInBytes + rec.size > me.quotaSizeInBytes)) return answer(400, { message: 'Quota has been exceeded!', error: 'Bad Request', statusCode: 400 });
        const b64 = Buffer.from(rec.sha1, 'hex').toString('base64');
        const dup = [...state.assets.values()].find((a) => a.ownerId === uid && !a.isDeleted && a.checksum === b64);
        if (dup) { rec.assetId = dup.id; return answer(200, { id: dup.id, status: 'duplicate' }); }
        if (f.livePhotoVideoId) {
          const v = state.assets.get(f.livePhotoVideoId);
          if (!v || v.ownerId !== uid || v.type !== 'VIDEO') return answer(400, { message: 'Live photo video not found', statusCode: 400 });
        }
        const isVideo = VIDEO_EXT.test(fname);
        const owner = me;
        const a = addAsset(owner, {
          type: isVideo ? 'VIDEO' : 'IMAGE', originalFileName: fname, originalMimeType: rec.partType ?? 'application/octet-stream',
          fileCreatedAt: new Date(Date.parse(f.fileCreatedAt)).toISOString(), isFavorite: f.isFavorite === 'true', visibility: f.visibility ?? 'timeline',
          livePhotoVideoId: f.livePhotoVideoId ?? null, checksum: b64, durationMs: f.duration ? Number(f.duration) : null,
          duration: isVideo && f.duration ? fmtDuration(Number(f.duration)) : undefined, originalBytes: rec.size <= 1024 * 1024 ? rec.head : Buffer.from('big'),
        });
        a.exif.fileSizeInByte = rec.size;
        a.fileModifiedAt = new Date(Date.parse(f.fileModifiedAt)).toISOString();
        a.exifReadyAt = state.assetProcessingDelayMs > 0 ? Date.now() + state.assetProcessingDelayMs : 0;
        if (f.livePhotoVideoId) state.assets.get(f.livePhotoVideoId).visibility = 'hidden';
        me.quotaUsageInBytes += rec.size;
        rec.assetId = a.id;
        answer(201, { id: a.id, status: 'created' });
      };
      if (state.uploadDelayMs) setTimeout(finish, state.uploadDelayMs); else finish();
    });
  }

  const bucketOf = (a, orderBy = 'takenAt') => {
    const value = orderBy === 'createdAt' ? a.createdAt : a.localDateTime;
    return state.bucketFormat === 'iso' ? `${value.slice(0, 7)}-01T00:00:00.000Z` : `${value.slice(0, 7)}-01`;
  };
  const boolQ = (v) => (v === undefined ? undefined : v === 'true');

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'POST' && url.pathname === '/api/assets' && /^multipart\/form-data/i.test(req.headers['content-type'] ?? '')) { handleUpload(req, res, url); return; }
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = null;
      const text = Buffer.concat(chunks).toString('utf8');
      if (text) { try { body = JSON.parse(text); } catch { body = undefined; } }
      try { route(req, res, url, body); } catch (err) { send(res, 500, { message: 'Internal server error', statusCode: 500 }); }
    });
  });

  function route(req, res, url, body) {
    if (state.down) { req.socket.destroy(); return; }
    const path = url.pathname.replace(/^\/api/, '');
    const q = Object.fromEntries(url.searchParams);
    const method = req.method;
    // 认证
    let auth = 'none'; let uid = null; let key = null; let principal = null;
    const apiKey = req.headers['x-api-key'];
    const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
    if (typeof apiKey === 'string' && state.keys.has(apiKey)) { key = state.keys.get(apiKey); uid = key.userId; auth = 'key'; principal = apiKey; }
    else if (bearer && state.sessions.has(bearer)) { uid = state.sessions.get(bearer); auth = 'session'; principal = bearer; }
    state.requests.push({ method, path, query: q, auth, body, hasUrlKey: url.searchParams.has('apiKey') || url.searchParams.has('key') });
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { message: 'Not found', statusCode: 404 });

    // ---- 不要登录 ----
    if (method === 'GET' && path === '/server/ping') return state.notImmich ? send(res, 200, { hello: 'world' }) : send(res, 200, { res: 'pong' });
    if (method === 'GET' && path === '/server/version') return state.notImmich ? send(res, 404, {}) : send(res, 200, state.version);
    if (method === 'GET' && path === '/server/features') return send(res, 200, state.features);
    if (method === 'POST' && path === '/auth/login') {
      if (body) { if (typeof body.password === 'string') state.secrets.add(body.password); }
      const u = state.features.passwordLogin ? state.users.find((x) => x.email === body?.email && x.password === body?.password) : null;
      if (!u) return send(res, 401, { message: 'Incorrect email or password', error: 'Unauthorized', statusCode: 401 });
      const token = `ims_${randomBytes(24).toString('base64url')}`;
      state.sessions.set(token, u.id);
      state.secrets.add(token);
      return send(res, 201, { accessToken: token, userId: u.id, userEmail: u.email, name: u.name, isAdmin: u.isAdmin, profileImagePath: '', shouldChangePassword: false, isOnboarded: true });
    }

    if (!uid) return send(res, 401, { message: 'Authentication required', error: 'Unauthorized', statusCode: 401 });
    const need = (perm) => {
      if (auth !== 'key' || key.permissions.includes('all') || key.permissions.includes(perm)) return true;
      send(res, 403, { message: `Missing required permission: ${perm}`, error: 'Forbidden', statusCode: 403 });
      return false;
    };
    const me = state.users.find((u) => u.id === uid);

    // ---- 线 2：队列 / 外部库 / 管理员用户 / 会话（Immich 3.4.1：这些路由都要管理员，Key 还要有对应权限） ----
    state.queues ??= [{ name: 'backgroundTask', isPaused: false, statistics: { active: 0, waiting: 0, failed: 0, delayed: 0, completed: 0 } }, { name: 'thumbnailGeneration', isPaused: false, statistics: { active: 1, waiting: 4, failed: 0, delayed: 0, completed: 9 } }, { name: 'smartSearch', isPaused: true, statistics: { active: 0, waiting: 0, failed: 2, delayed: 0, completed: 3 } }];
    state.libraries ??= [{ id: 'aaaaaaaa-0000-4000-8000-000000000001', name: 'Ext', assetCount: 12, importPaths: ['/import'], refreshedAt: null }];
    state.sessionsList ??= [{ id: 'bbbbbbbb-0000-4000-8000-000000000001', deviceType: 'iOS', deviceOS: 'iOS 26', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z', current: false }];
    state.adminCalls ??= [];
    let mm;
    const adminRoute = /^\/(queues|jobs|libraries|admin\/users)(\/|$)/.test(path);
    if (adminRoute) {
      const perm = path.startsWith('/queues') ? (method === 'GET' ? 'queue.read' : 'queue.update') : path.startsWith('/jobs') ? 'job.create' : path.startsWith('/libraries') ? (method === 'GET' ? 'library.read' : 'library.update') : 'adminUser.read';
      if (!need(perm)) return;
      if (!me.isAdmin) return send(res, 403, { message: 'Forbidden', error: 'Forbidden', statusCode: 403 });
      state.adminCalls.push({ method, path, body });
      if (path === '/queues' && method === 'GET') return send(res, 200, state.queues);
      if ((mm = path.match(/^\/queues\/(\w+)$/)) && method === 'PUT') { const q = state.queues.find((x) => x.name === mm[1]); if (!q) return bad(res, 'no queue'); if (q.name === 'backgroundTask' && body.isPaused === true) return bad(res, 'The BackgroundTask queue cannot be paused'); q.isPaused = body.isPaused === true; return send(res, 200, q); }
      if (path.startsWith('/jobs/') && method === 'PUT') return send(res, 200, {});
      if (path === '/admin/users' && method === 'GET') return send(res, 200, state.users.map((u) => ({ id: u.id, name: u.name, email: u.email, isAdmin: u.isAdmin, status: 'active', quotaSizeInBytes: u.quotaSizeInBytes, quotaUsageInBytes: u.quotaUsageInBytes })));
      if (path === '/libraries' && method === 'GET') return send(res, 200, state.libraries);
      if ((mm = path.match(/^\/libraries\/([\w-]+)\/scan$/)) && method === 'POST') { res.writeHead(204); res.end(); return; }
    }
    if (path === '/sessions' && method === 'GET') { if (!need('session.read')) return; return send(res, 200, state.sessionsList); }
    if ((mm = path.match(/^\/sessions\/([\w-]+)$/)) && method === 'DELETE') { if (!need('session.delete')) return; state.sessionsList = state.sessionsList.filter((x) => x.id !== mm[1]); res.writeHead(204); res.end(); return; }

    // ---- 上锁文件夹（Immich v3.4.1 native endpoints） ----
    if (method === 'GET' && path === '/auth/status') {
      // Immich 3.4.1 requires the all permission for API-key auth here. A
      // scoped NWEB member key must therefore use a password-backed session.
      if (auth === 'key' && !key.permissions.includes('all')) return send(res, 403, { message: 'Missing required permission: all', error: 'Forbidden', statusCode: 403 });
      const expiresAt = state.elevated.get(principal) ?? 0;
      if (expiresAt <= Date.now()) state.elevated.delete(principal);
      return send(res, 200, {
        isElevated: (state.elevated.get(principal) ?? 0) > Date.now(),
        password: typeof me?.password === 'string' && me.password.length > 0,
        pinCode: state.pinCodes.has(uid),
      });
    }
    if (path === '/auth/pin-code' && ['POST', 'PUT', 'DELETE'].includes(method)) {
      if (!need(method === 'POST' ? 'pinCode.create' : method === 'PUT' ? 'pinCode.update' : 'pinCode.delete')) return;
      const pin = body?.pinCode;
      const password = body?.password;
      const current = state.pinCodes.get(uid);
      const matches = (pin !== undefined && pin === current) || (password !== undefined && password === me?.password);
      if (method === 'POST') {
        if (current || typeof pin !== 'string' || !/^\d{6}$/.test(pin)) return bad(res, 'Invalid pin code');
        state.pinCodes.set(uid, pin); state.elevated.delete(principal); res.writeHead(204); res.end(); return;
      }
      if (!matches) return bad(res, 'Invalid pin code or password');
      if (method === 'PUT') {
        if (typeof body?.newPinCode !== 'string' || !/^\d{6}$/.test(body.newPinCode)) return bad(res, 'Invalid pin code');
        state.pinCodes.set(uid, body.newPinCode); state.elevated.delete(principal); res.writeHead(204); res.end(); return;
      }
      state.pinCodes.delete(uid); state.elevated.delete(principal); res.writeHead(204); res.end(); return;
    }
    if (path === '/auth/session/unlock' && method === 'POST') {
      if (auth !== 'session') return bad(res, 'This endpoint can only be used with a session token');
      const pin = body?.pinCode;
      if (typeof pin !== 'string' || pin !== state.pinCodes.get(uid)) return bad(res, 'Invalid pin code');
      state.elevated.set(principal, Date.now() + 15 * 60 * 1000);
      res.writeHead(204); res.end(); return;
    }
    if (path === '/auth/session/lock' && method === 'POST') {
      if (auth !== 'session') return bad(res, 'This endpoint can only be used with a session token');
      state.elevated.delete(principal); res.writeHead(204); res.end(); return;
    }

    if (path === '/people/merge' && method === 'POST') {
      if (!need('person.merge')) return;
      const people = body.ids.map(id => state.people.get(id));
      if (people.length < 2 || people.some(person => person?.ownerId !== uid)) return bad(res, 'Person not found');
      const [target, ...others] = people;
      for (const person of others) {
        target.assetIds = [...new Set([...target.assetIds, ...person.assetIds])];
        for (const face of state.faces.values()) if (face.personId === person.id) face.personId = target.id;
        state.people.delete(person.id);
      }
      return send(res, 200, people.map(person => ({id: person.id, success: true})));
    }
    if (path === '/people' && method === 'GET') {
      if (!need('person.read')) return;
      const all = [...state.people.values()].filter(p => p.ownerId === uid);
      const list = all.filter(p => q.withHidden === 'true' || !p.isHidden);
      const page = Number(q.page ?? 1), size = Number(q.size ?? 500);
      return send(res, 200, { people: list.slice((page - 1) * size, page * size).map(personDto), total: all.filter(p => !p.isHidden).length, hidden: all.filter(p => p.isHidden).length, hasNextPage: list.length > page * size });
    }
    const personMatch = path.match(/^\/people\/([^/]+)(?:\/(thumbnail|statistics))?$/);
    if (personMatch && (method === 'GET' || method === 'PUT')) {
      const sub = personMatch[2];
      if (!need(method === 'PUT' ? 'person.update' : sub === 'statistics' ? 'person.statistics' : 'person.read')) return;
      const p = state.people.get(personMatch[1]);
      if (!p || p.ownerId !== uid) return bad(res, 'Person not found');
      if (sub === 'statistics') {
        state.statsInFlight += 1;
        state.statsMaxInFlight = Math.max(state.statsMaxInFlight, state.statsInFlight);
        const finish = () => {
          state.statsInFlight -= 1;
          if (state.failPersonStats.has(p.id)) return send(res, 500, {});
          return send(res, 200, { assets: p.assetIds.length });
        };
        if (state.statsDelayMs) return setTimeout(finish, state.statsDelayMs);
        return finish();
      }
      if (sub === 'thumbnail') return sendBytes(req, res, Buffer.from(`person:${p.id}`), 'image/jpeg');
      if (method === 'PUT' && body.featureFaceAssetId) {
        if (!p.assetIds.includes(body.featureFaceAssetId)) return bad(res, 'Asset does not contain person');
        p.featureFaceAssetId = body.featureFaceAssetId;
        p.updatedAt = new Date().toISOString();
      }
      if (method === 'PUT') for (const k of ['name', 'birthDate', 'isHidden', 'isFavorite']) if (body?.[k] !== undefined) p[k] = body[k];
      return send(res, 200, personDto(p));
    }
    if (path === '/faces' && method === 'POST') {
      if (!need('face.create')) return;
      const asset = state.assets.get(body.assetId), person = state.people.get(body.personId);
      if (asset?.ownerId !== uid || person?.ownerId !== uid) return bad(res, 'No access');
      addFace(asset, { person, imageWidth: body.imageWidth, imageHeight: body.imageHeight,
        boundingBoxX1: body.x, boundingBoxY1: body.y, boundingBoxX2: body.x + body.width, boundingBoxY2: body.y + body.height });
      if (!person.assetIds.includes(asset.id)) person.assetIds.push(asset.id);
      res.writeHead(204); res.end(); return;
    }
    if (path === '/faces' && method === 'GET') {
      if (!need('face.read')) return;
      const a = state.assets.get(q.id);
      if (!a || !canRead(uid, a, principal)) return bad(res, 'Asset not found');
      return send(res, 200, [...state.faces.values()].filter(f => f.assetId === a.id).map(({ personId, assetId, ...f }) => ({ ...f, person: state.people.has(personId) ? personDto(state.people.get(personId)) : null })));
    }
    const faceReassign = path.match(/^\/faces\/([^/]+)$/);
    if (faceReassign && method === 'PUT') {
      if (!need('face.update')) return;
      const person = state.people.get(faceReassign[1]), face = state.faces.get(body?.id);
      const asset = face && state.assets.get(face.assetId);
      if (!person || person.ownerId !== uid || !asset || asset.ownerId !== uid) return bad(res, 'Not found or no access');
      face.personId = person.id;
      if (!person.assetIds.includes(asset.id)) person.assetIds.push(asset.id);
      return send(res, 200, personDto(person));
    }
    if (path === '/map/markers' && method === 'GET') {
      if (!need('map.read')) return;
      if (state.mapMarkersOverride !== null) return send(res, 200, state.mapMarkersOverride);
      const users = [uid, ...(q.withPartners === 'true' ? partnersSharingWith(uid) : [])];
      const sharedIds = new Set(q.withSharedAlbums === 'true'
        ? [...state.albums.values()].filter(al => al.ownerId !== uid && al.users.some(u => u.userId === uid)).flatMap(al => al.assetIds)
        : []);
      const sharedOwners = [...new Set([...sharedIds].map(id => state.assets.get(id)?.ownerId).filter(Boolean))];
      const assets = select([...users, ...sharedOwners], { visibility: 'timeline', isFavorite: boolQ(q.isFavorite), takenAfter: q.fileCreatedAfter, takenBefore: q.fileCreatedBefore })
        .filter(a => users.includes(a.ownerId) || sharedIds.has(a.id));
      return send(res, 200, assets.filter(a => a.exif.latitude !== null && a.exif.longitude !== null).map(a => ({ id: a.id, lat: a.exif.latitude, lon: a.exif.longitude, city: a.exif.city, state: a.exif.state, country: a.exif.country })));
    }
    if (path === '/search/places' && method === 'GET') {
      if (!need('asset.read')) return;
      if (typeof q.name !== 'string' || !q.name) return bad(res, 'name is required');
      return send(res, 200, [{ name: q.name, latitude: 35.6812, longitude: 139.7671, admin1name: 'Tokyo', admin2name: 'Chiyoda' }]);
    }

    if (method === 'POST' && path === '/auth/logout') {
      const t = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '')?.[1];
      if (t) { state.sessions.delete(t); state.elevated.delete(t); }
      return send(res, 200, { successful: true, redirectUri: '/auth/login' });
    }

    // ---- API Key ----
    if (method === 'POST' && path === '/api-keys') {
      if (!need('apiKey.create')) return;
      const perms = body?.permissions;
      if (!Array.isArray(perms) || perms.length === 0) return bad(res, 'permissions should not be empty');
      const unknown = perms.filter((p) => !KNOWN_PERMISSIONS.has(p) || state.unknownPermissions.has(p));
      if (unknown.length) return bad(res, 'each value in permissions must be one of the following values');
      const k = { id: randomUUID(), userId: uid, name: body.name ?? 'API Key', permissions: [...perms], secret: `imk_${randomBytes(24).toString('base64url')}` };
      state.keys.set(k.secret, k);
      state.secrets.add(k.secret);
      return send(res, 201, { secret: k.secret, apiKey: { id: k.id, name: k.name, permissions: k.permissions, createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z' } });
    }
    if (method === 'GET' && path === '/api-keys/me') {
      if (auth !== 'key') return bad(res, 'Not authenticated with an API Key');
      if (!need('apiKey.read')) return;
      return send(res, 200, { id: key.id, name: key.name, permissions: key.permissions, createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z' });
    }
    let m = path.match(/^\/api-keys\/([^/]+)\/rotate$/);
    if (m && method === 'POST') {
      if (state.rotateGone) return send(res, 404, { message: 'Cannot POST', statusCode: 404 });
      if (!need('apiKey.rotate')) return;
      const k = [...state.keys.values()].find((x) => x.id === m[1] && x.userId === uid);
      if (!k) return bad(res, 'API Key not found');
      state.keys.delete(k.secret);
      k.secret = `imk_${randomBytes(24).toString('base64url')}`;
      state.keys.set(k.secret, k);
      state.secrets.add(k.secret);
      return send(res, 201, { secret: k.secret, apiKey: { id: k.id, name: k.name, permissions: k.permissions } });
    }
    m = path.match(/^\/api-keys\/([^/]+)$/);
    if (m && method === 'DELETE') {
      if (!need('apiKey.delete')) return;
      const k = [...state.keys.values()].find((x) => x.id === m[1] && x.userId === uid);
      if (!k) return bad(res, 'API Key not found');
      state.keys.delete(k.secret);
      res.writeHead(204); res.end();
      return;
    }

    if (method === 'GET' && path === '/users/me') {
      if (!need('user.read')) return;
      return send(res, 200, { ...userDto(me), isAdmin: me.isAdmin, quotaUsageInBytes: me.quotaUsageInBytes, quotaSizeInBytes: me.quotaSizeInBytes, status: 'active' });
    }
    if (method === 'GET' && path === '/users') {
      if (!need('user.read')) return;
      return send(res, 200, state.users.map(userDto));
    }
    if (method === 'POST' && path === '/users/profile-image') {
      if (!need('userProfileImage.update')) return;
      me.profileImagePath = `/profile/${me.id}.jpg`;
      me.profileChangedAt = '2026-11-20T00:00:00.000Z';
      return send(res, 201, { userId: me.id, profileImagePath: me.profileImagePath, profileChangedAt: me.profileChangedAt });
    }
    if (method === 'GET' && path === '/partners') {
      if (!need('partner.read')) return;
      if (q.direction !== 'shared-by' && q.direction !== 'shared-with') return bad(res, 'direction must be one of the following values: shared-by, shared-with');
      const rows = q.direction === 'shared-with'
        ? state.partners.filter((p) => p.sharedWithId === uid).map((p) => ({ ...userDto(state.users.find((u) => u.id === p.sharedById)), inTimeline: p.inTimeline }))
        : state.partners.filter((p) => p.sharedById === uid).map((p) => ({ ...userDto(state.users.find((u) => u.id === p.sharedWithId)), inTimeline: p.inTimeline }));
      return send(res, 200, rows);
    }
    if (method === 'POST' && path === '/partners') {
      if (!need('partner.create')) return;
      const target = state.users.find((u) => u.id === body?.sharedWithId);
      if (!target || state.partners.some((p) => p.sharedById === uid && p.sharedWithId === target.id)) return bad(res, 'Partner already exists');
      state.partners.push({ sharedById: uid, sharedWithId: target.id, inTimeline: true });
      return send(res, 201, { ...userDto(target), inTimeline: true });
    }
    const partnerMatch = path.match(/^\/partners\/([^/]+)$/);
    if (partnerMatch && method === 'PUT') {
      if (!need('partner.update')) return;
      const partner = state.partners.find((p) => p.sharedById === partnerMatch[1] && p.sharedWithId === uid);
      if (!partner || typeof body?.inTimeline !== 'boolean') return bad(res, 'Partner not found');
      partner.inTimeline = body.inTimeline;
      const sharedBy = state.users.find((u) => u.id === partner.sharedById);
      return send(res, 200, { ...userDto(sharedBy), inTimeline: partner.inTimeline });
    }
    if (partnerMatch && method === 'DELETE') {
      if (!need('partner.delete')) return;
      const index = state.partners.findIndex((p) => p.sharedById === uid && p.sharedWithId === partnerMatch[1]);
      if (index < 0) return bad(res, 'Partner not found');
      state.partners.splice(index, 1);
      res.writeHead(204); res.end();
      return;
    }

    // ---- 资料库整理：标签、重复项和原生回收站 ----
    const tagDto = (tag) => ({ id: tag.id, name: tag.name, value: tag.value, parentId: tag.parentId, color: tag.color, createdAt: '2026-11-16T00:00:00.000Z', updatedAt: '2026-11-16T00:00:00.000Z' });
    if (method === 'GET' && path === '/server/config') return send(res, 200, { trashDays: state.trashDays });
    if (method === 'GET' && path === '/tags') {
      if (!need('tag.read')) return;
      return send(res, 200, [...state.tags.values()].filter((tag) => tag.ownerId === uid).map(tagDto));
    }
    if (method === 'POST' && path === '/tags') {
      if (!need('tag.create')) return;
      const name = typeof body?.name === 'string' ? body.name.trim() : '';
      const parent = body?.parentId ? state.tags.get(body.parentId) : null;
      if (!name || name.includes('/') || name.length > 200 || (body?.parentId && (!parent || parent.ownerId !== uid))) return bad(res, 'Invalid tag');
      return send(res, 201, tagDto(addTag(me, { name, parentId: parent?.id ?? null, color: body?.color ?? null })));
    }
    let tagMatch = path.match(/^\/tags\/([^/]+)$/);
    if (tagMatch && method === 'PUT') {
      if (!need('tag.update')) return;
      const tag = state.tags.get(tagMatch[1]);
      const name = typeof body?.name === 'string' ? body.name.trim() : tag?.name;
      if (!tag || tag.ownerId !== uid || !name || name.includes('/') || name.length > 200) return bad(res, 'Invalid tag');
      tag.name = name; if (body?.color !== undefined) tag.color = body.color; refreshTagValues(tag.id);
      return send(res, 200, tagDto(tag));
    }
    if (tagMatch && method === 'DELETE') {
      if (!need('tag.delete')) return;
      const tag = state.tags.get(tagMatch[1]);
      if (!tag || tag.ownerId !== uid) return bad(res, 'Tag not found');
      for (const child of state.tags.values()) if (child.parentId === tag.id) child.parentId = null;
      for (const asset of state.assets.values()) asset.tagIds = asset.tagIds.filter((id) => id !== tag.id);
      state.tags.delete(tag.id); res.writeHead(204); res.end(); return;
    }
    tagMatch = path.match(/^\/tags\/([^/]+)\/assets$/);
    if (tagMatch && (method === 'PUT' || method === 'DELETE')) {
      if (!need('tag.asset')) return;
      const tag = state.tags.get(tagMatch[1]);
      if (!tag || tag.ownerId !== uid || !Array.isArray(body?.ids) || !body.ids.length || body.ids.length > 500) return bad(res, 'Invalid tag assets');
      const result = body.ids.map((id) => {
        const asset = state.assets.get(id);
        if (!asset || asset.ownerId !== uid || asset.isTrashed) return { id, success: false, error: 'no_permission' };
        const has = asset.tagIds.includes(tag.id);
        if (method === 'PUT') { if (has) return { id, success: false, error: 'duplicate' }; asset.tagIds.push(tag.id); return { id, success: true }; }
        if (!has) return { id, success: false, error: 'not_found' };
        asset.tagIds = asset.tagIds.filter((tagId) => tagId !== tag.id); return { id, success: true };
      });
      return send(res, 200, result);
    }
    if (method === 'GET' && path === '/duplicates') {
      if (!need('duplicate.read')) return;
      const rows = [...state.duplicateGroups.values()].filter((entry) => entry.ownerId === uid).map((entry) => ({
        duplicateId: entry.duplicateId,
        assets: entry.assetIds.map((id) => state.assets.get(id)).filter((asset) => asset && asset.ownerId === uid && !asset.isTrashed).map((asset) => assetDto(asset)),
        suggestedKeepAssetIds: entry.suggestedKeepAssetIds.filter((id) => entry.assetIds.includes(id)),
      })).filter((entry) => entry.assets.length > 1);
      return send(res, 200, rows);
    }
    if (method === 'POST' && path === '/duplicates/resolve') {
      if (!need('duplicate.delete')) return;
      if (!Array.isArray(body?.groups) || !body.groups.length) return bad(res, 'Invalid duplicate groups');
      const result = [];
      for (const input of body.groups) {
        const entry = state.duplicateGroups.get(input?.duplicateId);
        const keep = Array.isArray(input?.keepAssetIds) ? input.keepAssetIds : [];
        const trash = Array.isArray(input?.trashAssetIds) ? input.trashAssetIds : [];
        const allowed = new Set(entry?.assetIds ?? []);
        const all = new Set([...keep, ...trash]);
        if (!entry || entry.ownerId !== uid || all.size !== allowed.size || [...all].some((id) => !allowed.has(id)) || !keep.length || !trash.length) return send(res, 409, { message: 'Duplicate group changed', error: 'Conflict', statusCode: 409 });
        for (const id of trash) {
          const asset = state.assets.get(id);
          if (!asset || asset.ownerId !== uid) return bad(res, 'No duplicate asset access');
          asset.isTrashed = true; result.push({ id, success: true });
        }
        state.duplicateGroups.delete(entry.duplicateId);
      }
      return send(res, 200, result);
    }
    if (method === 'POST' && path === '/trash/empty') {
      if (!need('asset.delete')) return;
      const ids = [...state.assets.values()].filter((asset) => asset.ownerId === uid && asset.isTrashed).map((asset) => asset.id);
      for (const id of ids) state.assets.delete(id);
      return send(res, 200, { count: ids.length });
    }

    // 回忆列表在数据库分页之后才排除没有可见资产的记录。
    const memoryAssets = (memory) => memory.assetIds
      .map((id) => state.assets.get(id))
      .filter((asset) => asset && asset.visibility === 'timeline' && !asset.isTrashed && !asset.hiddenPerson)
      .sort((a, b) => a.fileCreatedAt.localeCompare(b.fileCreatedAt));
    const memoryDto = (memory) => {
      const { assetIds, ...fields } = memory;
      return { ...fields, assets: memoryAssets(memory).map((asset) => assetDto(asset)) };
    };
    if (method === 'GET' && (path === '/memories' || path === '/memories/statistics')) {
      const statistics = path.endsWith('/statistics');
      if (!need(statistics ? 'memory.statistics' : 'memory.read')) return;
      const injected = state.memoryResponses[statistics ? 'statistics' : 'list'];
      if (injected) return send(res, injected.status ?? 200, injected.body);
      let rows = [...state.memories.values()].filter((memory) => memory.ownerId === uid);
      if (q.id && !statistics) rows = rows.filter((memory) => memory.id.toLowerCase() === q.id.toLowerCase());
      if (q.type) rows = rows.filter((memory) => memory.type === q.type);
      if (q.isSaved !== undefined) rows = rows.filter((memory) => memory.isSaved === (q.isSaved === 'true'));
      if (q.for) {
        const date = Date.parse(q.for);
        rows = rows.filter((memory) => (!memory.showAt || Date.parse(memory.showAt) <= date)
          && (!memory.hideAt || Date.parse(memory.hideAt) >= date));
      }
      if (statistics) return send(res, 200, { total: rows.length });
      const direction = q.order === 'asc' ? 1 : -1;
      rows.sort((a, b) => {
        if (!a.showAt && b.showAt) return 1;
        if (a.showAt && !b.showAt) return -1;
        return direction * ((a.showAt ?? '').localeCompare(b.showAt ?? '') || a.memoryAt.localeCompare(b.memoryAt));
      });
      const size = Number(q.size ?? rows.length);
      const page = Number(q.page ?? 1);
      rows = rows.slice((page - 1) * size, page * size);
      return send(res, 200, rows.filter((memory) => memoryAssets(memory).length > 0).map(memoryDto));
    }
    const memoryAssetMatch = path.match(/^\/memories\/([^/]+)\/assets$/);
    if (memoryAssetMatch && method === 'PUT') {
      if (!need('memoryAsset.create')) return;
      const memory=state.memories.get(memoryAssetMatch[1]);
      if(!memory||memory.ownerId!==uid)return bad(res,'No memory access');
      if(state.memoryResponses.add)return send(res,state.memoryResponses.add.status??200,state.memoryResponses.add.body);
      const result=body.ids.map(id=>{const asset=state.assets.get(id);if(!asset||asset.ownerId!==uid)return{id,success:false,error:'no_permission'};if(memory.assetIds.includes(id))return{id,success:false,error:'duplicate'};memory.assetIds.push(id);return{id,success:true};});
      return send(res,200,result);
    }
    const memoryMatch = path.match(/^\/memories\/([^/]+)$/);
    if(memoryMatch&&method==='GET'){
      if(!need('memory.read'))return;
      const memory=state.memories.get(memoryMatch[1]);if(!memory||memory.ownerId!==uid)return bad(res,'No memory access');
      return send(res,200,{...memory,assets:memory.assetIds.map(id=>assetDto(state.assets.get(id)))});
    }
    if(path==='/assets/jobs'&&method==='POST'){
      if(!need('job.create'))return;
      if(!Array.isArray(body?.assetIds)||body.assetIds.length<1||body.assetIds.some(id=>{const a=state.assets.get(id);return !a||a.ownerId!==uid;}))return bad(res,'Invalid asset IDs');
      if(body.name==='regenerate-thumbnail'){
        // A real hidden-asset job is skipped. A visible requeue starts a new
        // generation window so delayed-output tests can release it by ID.
        for(const id of body.assetIds){const a=state.assets.get(id);if(a.visibility!=='hidden')a.thumbnailReadyAt=state.thumbnailDelayMs>0?Date.now()+state.thumbnailDelayMs:0;}
        res.writeHead(204);res.end();return;
      }
      if(body.name!=='refresh-faces')return bad(res,'Invalid job');
      res.writeHead(204);res.end();return;
    }
    if (memoryMatch && (method === 'PUT' || method === 'DELETE')) {
      const operation = method === 'PUT' ? 'update' : 'delete';
      if (!need(`memory.${operation}`)) return;
      const injected = state.memoryResponses[operation];
      if (injected) return send(res, injected.status ?? 200, injected.body);
      const memory = state.memories.get(memoryMatch[1].toLowerCase());
      if (!memory || memory.ownerId !== uid) return bad(res, 'Not found or no memory access');
      if (method === 'DELETE') {
        state.memories.delete(memory.id);
        res.writeHead(204);
        res.end();
        return;
      }
      for (const field of ['seenAt', 'isSaved', 'memoryAt']) {
        if (body?.[field] !== undefined) memory[field] = body[field];
      }
      return send(res, 200, memoryDto(memory));
    }

    // ---- 时间线 ----
    if (method === 'GET' && (path === '/timeline/buckets' || path === '/timeline/bucket')) {
      if (state.timelineGone) return send(res, 404, { message: 'Cannot GET', statusCode: 404 });
      if (!need('asset.read')) return;
      if (q.visibility === 'locked' && (state.elevated.get(principal) ?? 0) <= Date.now()) return bad(res, 'Locked assets require an elevated session');
      const withPartners = q.withPartners === 'true';
      if (withPartners && (q.isFavorite !== undefined || q.visibility === 'archive' || q.visibility === undefined || q.isTrashed === 'true')) {
        return bad(res, 'withPartners is only supported for non-archived, non-trashed, non-favorited assets');
      }
      if (q.albumId) {
        const album = state.albums.get(q.albumId);
        if (!album || (album.ownerId !== uid && !album.users.some((member) => member.userId === uid))) {
          return send(res, 404, { message: 'Album not found', statusCode: 404 });
        }
      }
      const users = [uid, ...(withPartners ? partnersSharingWith(uid, { timelineOnly: true }) : [])];
      if (q.personId && state.people.get(q.personId)?.ownerId !== uid) return bad(res, 'Person not found');
      const list = select(users, { albumId: q.albumId, visibility: q.visibility, isFavorite: boolQ(q.isFavorite), isTrashed: q.isTrashed === 'true', withStacked: q.withStacked === 'true', order: q.order, orderBy: q.orderBy, personIds: q.personId ? [q.personId] : undefined, bbox: q.bbox }, uid);
      if (path === '/timeline/buckets') {
        const out = [];
        for (const a of list) { const b = bucketOf(a, q.orderBy); const last = out.at(-1); if (last && last.timeBucket === b) last.count += 1; else out.push({ timeBucket: b, count: 1 }); }
        return send(res, 200, out);
      }
      if (typeof q.timeBucket !== 'string') return bad(res, 'timeBucket must be a string');
      const rows = list.filter((a) => bucketOf(a, q.orderBy) === q.timeBucket);
      const stackCount = (a) => [...state.assets.values()].filter((x) => x.stackId === a.stackId).length;
      const out = {
        id: rows.map((a) => a.id), ownerId: rows.map((a) => a.ownerId), ratio: rows.map((a) => a.width / a.height), isFavorite: rows.map((a) => a.isFavorite),
        visibility: rows.map((a) => a.visibility), isTrashed: rows.map((a) => a.isTrashed), isImage: rows.map((a) => a.type === 'IMAGE'), thumbhash: rows.map((a) => a.thumbhash),
        fileCreatedAt: rows.map((a) => a.fileCreatedAt), localOffsetHours: rows.map((a) => a.localOffsetHours), duration: rows.map((a) => (a.type === 'VIDEO' ? a.duration : null)),
        createdAt: rows.map((a) => a.createdAt), projectionType: rows.map((a) => a.exif.projectionType), livePhotoVideoId: rows.map((a) => a.livePhotoVideoId), city: rows.map((a) => a.exif.city), country: rows.map((a) => a.exif.country),
        stack: rows.map((a) => (a.stackId ? [a.stackId, String(stackCount(a))] : null)),
      };
      if (q.withCoordinates === 'true') { out.latitude = rows.map((a) => a.exif.latitude); out.longitude = rows.map((a) => a.exif.longitude); }
      return send(res, 200, out);
    }

    // ---- 上传前查重、服务器信息（BI3） ----
    if (method === 'POST' && path === '/assets/bulk-upload-check') {
      if (!need('asset.upload')) return;
      if (!Array.isArray(body?.assets)) return bad(res, 'assets must be an array');
      const results = body.assets.map((x) => {
        const c = hexOrB64(x.checksum);
        const a = [...state.assets.values()].find((y) => y.ownerId === uid && !y.isDeleted && y.checksum === c);
        return a ? { id: x.id, action: 'reject', reason: 'duplicate', assetId: a.id, isTrashed: a.isTrashed } : { id: x.id, action: 'accept' };
      });
      return send(res, 200, { results });
    }
    if (method === 'GET' && path === '/server/media-types') return send(res, 200, state.mediaTypes);
    if (method === 'GET' && path === '/server/storage') {
      if (!need('server.storage')) return;
      return send(res, 200, { diskAvailable: '1 TiB', diskAvailableRaw: state.diskAvailable, diskSize: '2 TiB', diskSizeRaw: 2e12, diskUsagePercentage: 50, diskUse: '1 TiB', diskUseRaw: 1e12 });
    }

    // ---- 文件夹（仅自己的路径） ----
    if(method === 'GET' && path === '/view/folder/unique-paths') {
      if(!need('folder.read')) return;
      return send(res,200,state.folderPaths ?? [...new Set([...state.assets.values()].filter(a=>a.ownerId===uid && !a.isTrashed && a.visibility==='timeline').map(a=>a.originalPath.slice(0,a.originalPath.lastIndexOf('/'))))]);
    }
    if(method === 'GET' && path === '/view/folder') {
      if(!need('folder.read')) return;
      return send(res,200,[...state.assets.values()].filter(a=>a.ownerId===uid && a.originalPath.slice(0,a.originalPath.lastIndexOf('/'))===q.path).map(a=>assetDto(a)));
    }

    // ---- 搜索 ----
    if (method === 'POST' && (path === '/search/metadata' || path === '/search/random' || path === '/search/smart')) {
      if (!need('asset.read')) return;
      const b = body ?? {};
      if (b.size !== undefined && (!Number.isInteger(b.size) || b.size < 1 || b.size > 1000)) return bad(res, 'size must not be greater than 1000');
      if (b.rating !== undefined && b.rating !== null && (!Number.isInteger(b.rating) || b.rating < -1 || b.rating > 5)) return bad(res, 'rating must not be less than -1');
      const users = b.filter?.albumIds?.any
        ? [...new Set([...state.albums.values()].filter(al => b.filter.albumIds.any.includes(al.id) && (al.ownerId === uid || al.users.some(u => u.userId === uid))).flatMap(al => al.assetIds.map(id => state.assets.get(id)?.ownerId)).filter(Boolean))]
        : [uid, ...partnersSharingWith(uid, { timelineOnly: true })];
      let list = select(users, { isTrashed: b.filter?.trashedAt?.ne === null, visibility: b.filter?.visibility?.in ? null : b.filter?.visibility?.eq ?? b.visibility ?? 'timeline', isFavorite: b.filter?.isFavorite?.eq ?? b.isFavorite, type: b.filter?.type?.eq ?? b.type, rating: b.rating ?? undefined, takenAfter: b.filter?.takenAt?.gte ?? b.takenAfter, takenBefore: b.filter?.takenAt?.lte ?? b.takenBefore, order: b.orderBy?.direction ?? b.order, orderBy: b.orderBy?.field, personIds: b.filter?.personIds?.any ?? b.personIds }, uid);
      const f=b.filter ?? {};
      if (f.visibility?.in) list = list.filter(a=>f.visibility.in.includes(a.visibility) && (a.ownerId===uid || a.visibility==='timeline'));
      if (f.tagIds?.any) list = list.filter(asset => asset.ownerId === uid && asset.tagIds?.some(id => f.tagIds.any.includes(id)));
      if (f.isMotion) list = list.filter((a) => !!a.livePhotoVideoId === f.isMotion.eq);
      if (f.or) {
        if (!Array.isArray(f.or) || !f.or.length || f.or.some(branch => !branch.id?.eq || Object.keys(branch).some(k => k !== 'id'))) return bad(res, 'unsupported OR filter');
        const ids = new Set(f.or.map(branch => branch.id.eq));
        list = list.filter(a => ids.has(a.id));
      }
      for (const k of ['country','state','city','make','model','lensModel']) if (f[k]) list=list.filter(a=>Object.hasOwn(f[k],'ne') ? a.exif[k] !== f[k].ne : a.exif[k] === f[k].eq);
      if (f.originalPath?.startsWith) list=list.filter(a=>a.originalPath.startsWith(f.originalPath.startsWith));
      if (f.albumIds) list=list.filter(a=>[...state.albums.values()].some(al=>(al.ownerId===uid || al.users?.some(u=>u.userId===uid)) && f.albumIds.any.includes(al.id) && al.assetIds.includes(a.id)));
      if (f.hasAlbums) list=list.filter(a=>[...state.albums.values()].some(al=>(al.ownerId===uid || al.users?.some(u=>u.userId===uid)) && al.assetIds.includes(a.id)) === f.hasAlbums.eq);
      for (const k of ['originalFileName','description','ocr']) if (f[k]) {
        const term=(f[k].like ?? f[k].matches ?? '').replace(/^%|%$/g,'').replace(/\\([\\%_])/g,'$1').toLowerCase();
        list=list.filter(a=>String(k === 'originalFileName'?a.originalFileName:a.exif[k] ?? '').toLowerCase().includes(term));
      }
      if (path === '/search/smart') {
        if (!state.features.smartSearch) return bad(res,'smart search disabled');
        if (b.queryAssetId !== undefined) {
          if (typeof b.queryAssetId !== 'string' || !state.assets.has(b.queryAssetId)) return bad(res, 'queryAssetId is invalid');
          const source = state.assets.get(b.queryAssetId);
          list = list.filter((a) => a.id !== source.id && a.type === source.type);
        } else {
          if (typeof b.query !== 'string' || b.page !== undefined || b.cursor !== undefined) return bad(res, b.page !== undefined && b.filter ? 'Deprecated field page cannot be combined with filter' : 'smart search does not support pagination');
          // 手写受控相关度样本：没有模拟模型推理，仅用于检查请求形状、筛选及翻页。
          list=list.filter(a=>(a.originalFileName+' '+(a.exif.description ?? '')).toLowerCase().includes(b.query.toLowerCase()));
        }
      }
      if (path === '/search/random') {
        const pool = [...list];
        for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(state.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
        return send(res, 200, pool.slice(0, b.size ?? 250).map((a) => assetDto(a, { exif: b.withExif === true, owner: false })));
      }
      const size = b.size ?? 250;
      const offset = b.cursor !== undefined ? Number(b.cursor) : (Number(b.page ?? 1) - 1) * size;
      if (!Number.isInteger(offset) || offset < 0) return bad(res, 'invalid cursor');
      const items = list.slice(offset, offset + size);
      const more = list.length > offset + size;
      const assets = { total: list.length, count: items.length, items: items.map((a) => assetDto(a, { exif: b.withExif === true, owner: false })), facets: [] };
      if (path !== '/search/smart') {
        assets.nextCursor = more ? String(offset + size) : null;
        assets.nextPage = more ? String(Math.floor(offset / size) + 2) : null;
      }
      return send(res, 200, { albums: { total: 0, count: 0, items: [], facets: [] }, assets });
    }

    if (method === 'POST' && path === '/download/info') {
      if (!need('asset.download')) return;
      let ids = Array.isArray(body?.assetIds) ? body.assetIds : [];
      if (body?.albumId) {
        const album = state.albums.get(body.albumId);
        if (!album || (album.ownerId !== uid && !album.users.some((member) => member.userId === uid))) return bad(res, 'Album not found');
        ids = [...album.assetIds];
      }
      const assets = ids.map((id) => state.assets.get(id));
      if (!ids.length || assets.some((asset) => !asset || !canRead(uid, asset))) return bad(res, 'No asset access');
      const size = assets.reduce((total, asset) => total + (asset.exif.fileSizeInByte ?? asset.originalBytes.length), 0);
      return send(res, 201, { archives: [{ assetIds: ids, size }], totalSize: size });
    }
    if (method === 'POST' && path === '/download/archive') {
      if (!need('asset.download')) return;
      const ids = Array.isArray(body?.assetIds) ? body.assetIds : [];
      const assets = ids.map((id) => state.assets.get(id));
      if (!ids.length || assets.some((asset) => !asset || !canRead(uid, asset))) return bad(res, 'No asset access');
      const bytes = Buffer.from(`zip:${ids.join(',')}`);
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${body.archiveName || 'photos'}.zip"`, 'content-length': String(bytes.length) });
      res.end(bytes);
      return;
    }

    if (method === 'POST' && path === '/trash/restore/assets') {
      if (!need('asset.delete')) return;
      const items = body?.ids?.map((id) => state.assets.get(id));
      if (!items || items.some((a) => !a || a.ownerId !== uid)) return bad(res, 'no access');
      for (const a of items) a.isTrashed = false;
      return send(res, 200, { count: items.length });
    }
    if(method === 'DELETE' && path === '/assets') {
      if(!need('asset.delete')) return;
      if(typeof body?.force !== 'boolean' || !Array.isArray(body?.ids) || (!body.force && !state.features.trash)) return bad(res,'invalid delete');
      const assets=body.ids.map(id=>state.assets.get(id));
      if(assets.some(a=>!a || a.ownerId !== uid)) return bad(res,'no access');
      for(const a of assets) { if(body.force){if(state.deferDeletion){a.isTrashed=true;a.isDeleting=true;}else a.isDeleted=true;}else a.isTrashed=true; }
      res.writeHead(204);res.end();return;
    }

    if (method === 'PUT' && path === '/assets/copy') {
      if (!need('asset.copy')) return;
      const source = state.assets.get(body?.sourceId), target = state.assets.get(body?.targetId);
      if (!source || !target || source.ownerId !== uid || target.ownerId !== uid) return bad(res, 'No asset copy access');
      if (body.albums !== false) for (const album of state.albums.values()) if (album.assetIds.includes(source.id) && !album.assetIds.includes(target.id)) album.assetIds.push(target.id);
      if (body.sharedLinks !== false) for (const link of state.sharedLinks.values()) if (link.assetIds.includes(source.id) && !link.assetIds.includes(target.id)) link.assetIds.push(target.id);
      if (body.favorite !== false) target.isFavorite = source.isFavorite;
      if (body.stack !== false && source.stackId) {
        if (target.stackId && target.stackId !== source.stackId) {
          const old=source.stackId;for(const asset of state.assets.values())if(asset.stackId===old){asset.stackId=target.stackId;asset.stackPrimary=false;}
        } else if (!target.stackId) { target.stackId=source.stackId;target.stackPrimary=false; }
      }
      if (body.sidecar !== false && source.sidecar) target.sidecar=structuredClone(source.sidecar);
      res.writeHead(204);res.end();return;
    }

    // Editing API: read access for GET, owner-only mutation.
    const editMatch = path.match(/^\/assets\/([^/]+)\/edits$/);
    if (editMatch && ['GET', 'PUT', 'DELETE'].includes(method)) {
      if (!need(method === 'GET' ? 'asset.edit.get' : method === 'PUT' ? 'asset.edit.create' : 'asset.edit.delete')) return;
      const asset = state.assets.get(editMatch[1]);
      if (!asset || (method === 'GET' ? !canRead(uid, asset, principal) : asset.ownerId !== uid)) return bad(res, 'Not found or no access');
      if (method === 'DELETE') { asset.edits = []; res.writeHead(204); res.end(); return; }
      if (method === 'PUT') {
        if (asset.type !== 'IMAGE' || asset.livePhotoVideoId || !Array.isArray(body?.edits) || !body.edits.length) return bad(res, 'Invalid edits');
        const seen = new Set();
        for (const [i, edit] of body.edits.entries()) {
          const p = edit.parameters ?? {};
          const key = edit.action === 'mirror' ? `mirror:${p.axis}` : edit.action;
          if (seen.has(key)) return bad(res, 'Duplicate edit');
          seen.add(key);
          if (edit.action === 'rotate' && ![0,90,180,270].includes(p.angle)) return bad(res, 'Invalid angle');
          if (edit.action === 'mirror' && !['horizontal','vertical'].includes(p.axis)) return bad(res, 'Invalid axis');
          if (edit.action === 'crop' && (i !== 0 || ![p.x,p.y,p.width,p.height].every(Number.isInteger) || p.x < 0 || p.y < 0 || p.width < 1 || p.height < 1 || p.x + p.width > asset.width || p.y + p.height > asset.height)) return bad(res, 'Invalid crop');
          if (!['rotate','mirror','crop'].includes(edit.action)) return bad(res, 'Invalid action');
        }
        asset.edits = body.edits.map(edit => ({ id: randomUUID(), ...edit }));
      }
      return send(res, 200, { assetId: asset.id, edits: asset.edits ?? [] });
    }

    // Stacks: POST merges stacks whose primary was supplied, not arbitrary children.
    const members = stackId => [...state.assets.values()].filter(a => a.stackId === stackId);
    const stackInfo = stackId => {
      const assets = members(stackId), primary = assets.find(a => a.stackPrimary);
      return primary ? { id: stackId, ownerId: primary.ownerId, primary, assets } : null;
    };
    const stackDto = stack => ({ id: stack.id, primaryAssetId: stack.primary.id, assets: [stack.primary, ...stack.assets.filter(a => a !== stack.primary).sort((a, b) => a.fileCreatedAt.localeCompare(b.fileCreatedAt))].filter(a => ['timeline','archive'].includes(a.visibility)).map(a => { const { stack: ignored, ...dto } = assetDto(a); return dto; }) });
    if (method === 'POST' && path === '/stacks') {
      if (!need('stack.create')) return;
      const ids = body?.assetIds;
      if (!Array.isArray(ids) || ids.length < 2) return bad(res, 'Invalid asset IDs');
      const selected = ids.map(id => state.assets.get(id));
      if (selected.some(a => !a || a.ownerId !== uid)) return bad(res, 'Not found or no asset.update access');
      const merged = new Set(selected.filter(a => a.stackPrimary && a.ownerId === uid).map(a => a.stackId).filter(Boolean));
      const all = new Set([...selected, ...[...merged].flatMap(members)]);
      const stackId = randomUUID();
      for (const a of all) { a.stackId = stackId; a.stackPrimary = a.id === ids[0]; }
      return send(res, 201, stackDto(stackInfo(stackId)));
    }
    const stackMatch = path.match(/^\/stacks\/([^/]+)(?:\/assets\/([^/]+))?$/);
    if (stackMatch && ['GET', 'PUT', 'DELETE'].includes(method)) {
      if (!need(method === 'GET' ? 'stack.read' : 'stack.update')) return;
      const stack = stackInfo(stackMatch[1]);
      if (!stack || stack.ownerId !== uid) return bad(res, 'Not found or no stack access');
      if (method === 'GET' && !stackMatch[2]) return send(res, 200, stackDto(stack));
      if (method === 'PUT' && !stackMatch[2]) {
        const primary = stack.assets.find(a => a.id === body?.primaryAssetId);
        if (body?.primaryAssetId !== undefined && !primary) return bad(res, 'Primary asset must be in the stack');
        if (primary) { stack.primary.stackPrimary = false; primary.stackPrimary = true; }
        return send(res, 200, stackDto(stackInfo(stack.id)));
      }
      if (method === 'DELETE' && !stackMatch[2]) {
        for (const asset of stack.assets) { asset.stackId = null; asset.stackPrimary = false; }
        res.writeHead(204); res.end(); return;
      }
      if (method === 'DELETE' && stackMatch[2]) {
        const asset = stack.assets.find(a => a.id === stackMatch[2]);
        if (!asset) return bad(res, 'Asset not in stack');
        if (asset.stackPrimary) return bad(res, "Cannot remove stack's primary asset");
        asset.stackId = null; asset.stackPrimary = false;
        res.writeHead(204); res.end(); return;
      }
    }

    // ---- 条目 ----
    if (method === 'PUT' && path === '/assets') {
      if (!need('asset.update')) return;
      if (state.failUpdate) return send(res, 500, { message: 'Internal server error', statusCode: 500 });
      const ids = body?.ids;
      if (!Array.isArray(ids) || ids.length === 0) return bad(res, 'ids should not be empty');
      if (!validGpsPatch(body)) return bad(res, 'latitude and longitude must be provided together as numbers');
      if (body.rating === 0) return bad(res, 'rating must not be 0');
      if (body.rating !== undefined && body.rating !== null && (!Number.isInteger(body.rating) || body.rating < -1 || body.rating > 5)) return bad(res, 'rating must be an integer between -1 and 5');
      const targets = ids.map((id) => state.assets.get(id));
      if (targets.some((a) => !a || a.ownerId !== uid)) return bad(res, 'Not found or no asset.update access');
      for (const a of targets) {
        if (typeof body.isFavorite === 'boolean') a.isFavorite = body.isFavorite;
        if (body.rating !== undefined) a.exif.rating = body.rating;
        if (typeof body.visibility === 'string') a.visibility = body.visibility;
        if (typeof body.description === 'string') a.exif.description = body.description;
        if (typeof body.timeZone === 'string') a.exif.timeZone = body.timeZone;
        if (typeof body.dateTimeOriginal === 'string') { a.exif.dateTimeOriginal = body.dateTimeOriginal; a.fileCreatedAt = body.dateTimeOriginal; }
        if (Number.isSafeInteger(body.dateTimeRelative)) {
          const shifted = new Date(Date.parse(a.fileCreatedAt) + body.dateTimeRelative * 60_000).toISOString();
          a.exif.dateTimeOriginal = shifted; a.fileCreatedAt = shifted;
        }
        if (Object.hasOwn(body, 'latitude')) { a.exif.latitude = body.latitude; a.exif.longitude = body.longitude; }
      }
      res.writeHead(204); res.end();
      return;
    }
    const hls = /^\/assets\/([^/]+)\/video\/stream\/(.+)$/.exec(path);
    if (hls && state.hlsFiles) {
      if (!need('asset.view')) return;
      const asset = state.assets.get(hls[1]);
      if (!asset || !canRead(uid, asset)) return bad(res, 'No access');
      if (method === 'DELETE' && hls[2] === state.hlsSession) {
        res.writeHead(204); res.end(); return;
      }
      const bytes = state.hlsFiles.get(hls[2]);
      if (method === 'GET' && bytes !== undefined)
        return sendBytes(req, res, Buffer.from(bytes), hls[2].endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4');
      return send(res, 404, {});
    }
    m = path.match(/^\/assets\/([^/]+)(\/thumbnail|\/original|\/video\/playback|\/ocr)?$/);
    if (m) {
      const a = state.assets.get(m[1]);
      const sub = m[2] ?? '';
      if (method === 'GET') {
        if (!need(sub === '' || sub === '/ocr' ? 'asset.read' : sub === '/original' ? 'asset.download' : 'asset.view')) return;
        if (!a || !canRead(uid, a, principal)) return bad(res, `Not found or no ${sub === '' ? 'asset.read' : sub === '/original' ? 'asset.download' : 'asset.view'} access`);
        if (sub === '') return send(res, 200, assetDto(a));
        if (sub === '/ocr') return send(res, 200, state.ocr?.get(a.id) ?? []);
        if (sub === '/thumbnail') {
          const size = q.size ?? 'thumbnail';
          if (!['thumbnail', 'preview', 'fullsize'].includes(size)) return bad(res, 'size must be one of the following values: fullsize, preview, thumbnail');
          if (Date.now() < (a.thumbnailReadyAt ?? 0)) return send(res, 404, { message: 'Thumbnail is not ready', error: 'Not Found', statusCode: 404 });
          if (size === 'fullsize' && state.fullsizeLocation !== undefined) {
            res.writeHead(302, { location: state.fullsizeLocation });
            res.end('Found');
            return;
          }
          if (size === 'preview' && a.previewBytes) return sendBytes(req, res, a.previewBytes, 'image/png');
          return sendBytes(req, res, Buffer.from(`${size}:${a.id}`), size === 'thumbnail' ? 'image/webp' : 'image/jpeg');
        }
        if (sub === '/original') return sendBytes(req, res, q.edited === 'true' && a.editedBytes ? a.editedBytes : a.originalBytes, a.originalMimeType);
        if (a.type !== 'VIDEO') return bad(res, 'Asset is not a video');
        return sendBytes(req, res, a.originalBytes, 'video/mp4');
      }
      if (method === 'PUT' && sub === '') {
        if (!need('asset.update')) return;
        if (state.failUpdate) return send(res, 500, { message: 'Internal server error', statusCode: 500 });
        if (!a || a.ownerId !== uid) return bad(res, 'Not found or no asset.update access');
        if (!validGpsPatch(body)) return bad(res, 'latitude and longitude must be provided together as numbers');
        if (body?.rating === 0) return bad(res, 'rating must not be 0');
        if (body?.rating !== undefined && body.rating !== null && (!Number.isInteger(body.rating) || body.rating < -1 || body.rating > 5)) return bad(res, 'rating must be an integer between -1 and 5');
        if (typeof body?.isFavorite === 'boolean') a.isFavorite = body.isFavorite;
        if (body && body.rating !== undefined) a.exif.rating = body.rating;
        if (typeof body?.visibility === 'string') { a.visibility = body.visibility; if(state.simulateMemoryCleanup&&a.visibility!=='timeline')for(const memory of state.memories.values())memory.assetIds=memory.assetIds.filter(id=>id!==a.id); }
        if (typeof body?.description === 'string') a.exif.description = body.description;
        if (typeof body?.timeZone === 'string') a.exif.timeZone = body.timeZone;
        if (Object.hasOwn(body ?? {}, 'latitude')) {
          a.exif.latitude = body.latitude;
          a.exif.longitude = body.longitude;
        }
        if (typeof body?.dateTimeOriginal === 'string') { a.exif.dateTimeOriginal=body.dateTimeOriginal; a.fileCreatedAt=body.dateTimeOriginal; }
        if (body && body.livePhotoVideoId !== undefined) {
          const v = body.livePhotoVideoId === null ? null : state.assets.get(body.livePhotoVideoId);
          if (body.livePhotoVideoId !== null && (!v || v.ownerId !== uid || v.type !== 'VIDEO')) return bad(res, 'Live photo video not found');
          a.livePhotoVideoId = v ? v.id : null;
          if (v) v.visibility = 'hidden';
        }
        return send(res, 200, assetDto(a));
      }
    }

    const sharedLinkDto = (link) => {
      const album = link.albumId ? state.albums.get(link.albumId) : null;
      const dto = {
        id: link.id, description: link.description, password: link.password, userId: link.userId, key: link.key,
        type: link.type, createdAt: link.createdAt ?? '2026-11-15T00:00:00.000Z', expiresAt: link.expiresAt,
        assets: link.assetIds.map(id => assetDto(state.assets.get(id))).filter(Boolean), allowUpload: link.allowUpload,
        allowDownload: link.allowDownload, showMetadata: link.showMetadata, slug: link.slug,
      };
      if (album) dto.album = { id: album.id, albumName: album.albumName, assetCount: album.assetIds.length };
      return dto;
    };
    if (method === 'GET' && path === '/shared-links') {
      if (!need('sharedLink.read')) return;
      return send(res, 200, [...state.sharedLinks.values()].filter(x => x.userId === uid).map(sharedLinkDto));
    }
    if (method === 'POST' && path === '/shared-links') {
      if (!need('sharedLink.create') || !need('asset.share')) return;
      if (!['INDIVIDUAL', 'ALBUM'].includes(body?.type)) return bad(res, 'Invalid shared link type');
      let assets = [];
      let albumId = null;
      if (body.type === 'INDIVIDUAL') {
        if (!Array.isArray(body.assetIds) || !body.assetIds.length) return bad(res, 'Invalid assetIds');
        assets = body.assetIds.map(id => state.assets.get(id));
        if (assets.some(a => !a || !canRead(uid, a))) return bad(res, 'Invalid assetIds');
      } else {
        albumId = body.albumId;
        const album = state.albums.get(albumId);
        if (!album || album.ownerId !== uid) return bad(res, 'Invalid albumId');
        assets = album.assetIds.map(id => state.assets.get(id)).filter(Boolean);
      }
      const link = addSharedLink(state.users.find(u => u.id === uid), { assets, type: body.type, albumId,
        description: body.description ?? null, password: body.password ?? null, slug: body.slug ?? null,
        expiresAt: body.expiresAt ?? null, allowUpload: body.allowUpload === true,
        allowDownload: body.allowDownload !== false, showMetadata: body.showMetadata !== false });
      return send(res, 201, sharedLinkDto(link));
    }
    const sharedLinkMatch = path.match(/^\/shared-links\/([^/]+)$/);
    if (sharedLinkMatch && method === 'PATCH') {
      if (!need('sharedLink.update')) return;
      const link = state.sharedLinks.get(sharedLinkMatch[1]);
      if (!link || link.userId !== uid) return bad(res, 'Shared link not found');
      for (const field of ['description', 'password', 'slug', 'expiresAt']) if (Object.hasOwn(body ?? {}, field)) link[field] = body[field];
      for (const field of ['allowUpload', 'allowDownload', 'showMetadata']) if (typeof body?.[field] === 'boolean') link[field] = body[field];
      return send(res, 200, sharedLinkDto(link));
    }
    if (sharedLinkMatch && method === 'DELETE') {
      if (!need('sharedLink.delete')) return;
      const link = state.sharedLinks.get(sharedLinkMatch[1]);
      if (!link || link.userId !== uid) return bad(res, 'Shared link not found');
      state.sharedLinks.delete(link.id); res.writeHead(204); res.end(); return;
    }
    const linkMatch = path.match(/^\/shared-links\/([^/]+)\/assets$/);
    if (linkMatch && ['PUT','DELETE'].includes(method)) {
      if (!need('sharedLink.update')) return;
      const link = state.sharedLinks.get(linkMatch[1]);
      if (!link || link.userId !== uid || link.type !== 'INDIVIDUAL' || !Array.isArray(body?.assetIds)) return bad(res, 'Invalid link');
      const results = body.assetIds.map(id => {
        if (method === 'PUT') {
          const asset = state.assets.get(id);
          if (!asset || !canRead(uid, asset, principal)) return { assetId: id, success: false, error: 'no_permission' };
          if (!link.assetIds.includes(id)) link.assetIds.push(id);
        } else link.assetIds = link.assetIds.filter(x => x !== id);
        return { assetId: id, success: true };
      });
      return send(res, 200, results);
    }

    // ---- 相册（公开 v3.4.1 DTO） ----
    const albumRole = (al) => al.ownerId === uid ? 'owner' : al.users.find(x => x.userId === uid)?.role;
    const albumDto = (al, includeAssets = false) => {
      const owner = state.users.find(u => u.id === al.ownerId);
      const members = al.users.map(x => ({role: x.role, user: userDto(state.users.find(u => u.id === x.userId))}));
      members.sort((a,b) => Number(b.user.id === uid) - Number(a.user.id === uid));
      const dates = al.assetIds.map(id => state.assets.get(id)?.fileCreatedAt).filter(Boolean).sort();
      // Native album detail carries the member asset DTOs.  Keeping this in
      // the local double lets the NWeb route prove album membership from the
      // same response instead of substituting an unscoped metadata search.
      return { contributorCounts: members.length ? Object.entries(al.assetIds.reduce((m, id) => { const o = state.assets.get(id)?.ownerId; if (o) m[o] = (m[o] ?? 0) + 1; return m; }, {})).map(([userId, assetCount]) => ({ userId, assetCount })) : undefined, id: al.id, ownerId: al.ownerId, albumName: al.albumName, description: al.description, albumUsers: [{role:'owner',user:userDto(owner)},...members], assetCount: al.assetIds.length, albumThumbnailAssetId: al.coverId ?? al.assetIds[0] ?? null, shared: members.length > 0, isActivityEnabled: al.isActivityEnabled !== false, order: al.order, startDate: dates[0], endDate: dates.at(-1), updatedAt:'2026-01-01T00:00:00.000Z', assets: includeAssets && state.albumDetailsIncludeAssets ? al.assetIds.map(id => state.assets.get(id)).filter(Boolean).map(asset => assetDto(asset)) : [] };
    };
    const albumMapMatch = path.match(/^\/albums\/([^/]+)\/map-markers$/);
    if (albumMapMatch && method === 'GET') {
      if (!need('album.read')) return;
      const al = state.albums.get(albumMapMatch[1]);
      if (!al || !albumRole(al)) return bad(res, 'Not found or no album access');
      return send(res, 200, al.assetIds.map((id) => state.assets.get(id)).filter((asset) => asset?.exif.latitude !== null && asset?.exif.longitude !== null)
        .map((asset) => ({ id: asset.id, lat: asset.exif.latitude, lon: asset.exif.longitude, city: asset.exif.city, state: asset.exif.state, country: asset.exif.country })));
    }
    if (path === '/albums' && method === 'GET') {
      if (state.failAlbums) return send(res, 503, { message: 'Album service unavailable', statusCode: 503 });
      if (!need('album.read')) return;
      return send(res,200,[...state.albums.values()].filter(albumRole).filter(al=>!url.searchParams.get('assetId')||al.assetIds.includes(url.searchParams.get('assetId'))).map(al => albumDto(al)));
    }
    if (path === '/albums' && method === 'POST') {
      if (!need('album.create')) return;
      const assets = (body.assetIds ?? []).map(id => state.assets.get(id));
      if (assets.some(a => !a || !canRead(uid, a, principal))) return bad(res,'Invalid asset');
      return send(res,201,albumDto(addAlbum(me,{name:body.albumName,description:body.description ?? '',assets})));
    }
    m = path.match(/^\/albums\/([^/]+)\/assets$/);
    if (m && (method === 'PUT' || method === 'DELETE')) {
      if (!need(method === 'PUT' ? 'albumAsset.create' : 'albumAsset.delete')) return;
      const al=state.albums.get(m[1]);
      if (!al || !albumRole(al)) return bad(res,'Album not found');
      if (albumRole(al) === 'viewer') return send(res,403,{message:'Forbidden'});
      const result=body.ids.map(id => {
        const asset=state.assets.get(id), exists=al.assetIds.includes(id);
        if (method === 'PUT') {
          if (!asset || !canRead(uid, asset, principal)) return {id,success:false,error:'no_permission'};
          if (exists) return {id,success:false,error:'duplicate'};
          al.assetIds.push(id); return {id,success:true};
        }
        if (!exists) return {id,success:false,error:'not_found'};
        al.assetIds=al.assetIds.filter(x=>x!==id); return {id,success:true};
      });
      return send(res,200,result);
    }
    m = path.match(/^\/albums\/([^/]+)$/);
    if (m) {
      const al = state.albums.get(m[1]);
      if (!al || !albumRole(al)) return bad(res,'Not found or no album access');
      if (method === 'GET') { if (!need('album.read')) return; return send(res,200,albumDto(al,true)); }
      if (albumRole(al) !== 'owner') return send(res,403,{message:'Forbidden'});
      if (method === 'PATCH') {
        if (!need('album.update')) return;
        if (body.albumName !== undefined) al.albumName=body.albumName;
        if (body.description !== undefined) al.description=body.description ?? '';
        if (body.order !== undefined) al.order=body.order;
        if (body.albumThumbnailAssetId !== undefined) al.coverId=body.albumThumbnailAssetId;
        if (body.isActivityEnabled !== undefined) al.isActivityEnabled=body.isActivityEnabled;
        return send(res,200,albumDto(al));
      }
      if (method === 'DELETE') { if (!need('album.delete')) return; state.albums.delete(al.id); res.writeHead(204); res.end(); return; }
    }

    const albumUsersMatch = path.match(/^\/albums\/([^/]+)\/users$/);
    if (albumUsersMatch && method === 'PUT') {
      if (!need('albumUser.create')) return;
      const al = state.albums.get(albumUsersMatch[1]);
      if (!al || !albumRole(al) || !Array.isArray(body?.albumUsers) || !body.albumUsers.length) return bad(res, 'Invalid album users');
      if (albumRole(al) === 'viewer') return send(res, 403, { message: 'Forbidden' });
      for (const user of body.albumUsers) {
        if (!state.users.some((candidate) => candidate.id === user.userId) || user.role === 'owner') return bad(res, 'Invalid album user');
        if (!al.users.some((existing) => existing.userId === user.userId)) al.users.push({ userId: user.userId, role: user.role ?? 'editor' });
      }
      return send(res, 200, albumDto(al));
    }
    const albumUserMatch = path.match(/^\/albums\/([^/]+)\/user\/([^/]+)$/);
    if (albumUserMatch && (method === 'PUT' || method === 'DELETE')) {
      const al = state.albums.get(albumUserMatch[1]);
      if (!al || !albumRole(al)) return bad(res, 'Not found or no album access');
      const targetId = albumUserMatch[2] === 'me' ? uid : albumUserMatch[2];
      const member = al.users.find((entry) => entry.userId === targetId);
      if (method === 'PUT') {
        if (!need('albumUser.update')) return;
        if (!member || member.role === 'owner' || !['editor', 'viewer'].includes(body?.role)) return bad(res, 'Invalid album user');
        if (targetId === al.ownerId) return bad(res, 'User is owner');
        member.role = body.role;
        res.writeHead(204); res.end(); return;
      }
      if (!need('albumUser.delete')) return;
      if (!member) return bad(res, 'Album not shared with user');
      if (targetId !== uid && albumRole(al) === 'viewer') return send(res, 403, { message: 'Forbidden' });
      al.users = al.users.filter((entry) => entry.userId !== targetId);
      res.writeHead(204); res.end(); return;
    }

    const activityIdMatch = path.match(/^\/activities\/([^/]+)$/);
    if (path === '/activities' && method === 'GET') {
      if (!need('activity.read') || !state.albums.has(q.albumId)) return bad(res, 'Invalid album');
      const al = state.albums.get(q.albumId);
      if (!albumRole(al)) return bad(res, 'No activity access');
      let rows = [...state.activities.values()].filter((activity) => activity.albumId === q.albumId);
      const levelAsset = q.level === 'asset';
      if (levelAsset) rows = rows.filter((activity) => activity.assetId !== null);
      if (q.level === 'album') rows = rows.filter((activity) => activity.assetId === null);
      if (q.assetId) rows = rows.filter((activity) => activity.assetId === q.assetId);
      if (q.type) rows = rows.filter((activity) => activity.type === q.type);
      if (q.userId) rows = rows.filter((activity) => activity.userId === q.userId);
      return send(res, 200, rows.map((activity) => ({ id: activity.id, createdAt: activity.createdAt, assetId: activity.assetId, type: activity.type, comment: activity.comment, user: userDto(state.users.find((user) => user.id === activity.userId)) })));
    }
    if (path === '/activities/statistics' && method === 'GET') {
      if (!need('activity.statistics') || !state.albums.has(q.albumId)) return bad(res, 'Invalid album');
      const al = state.albums.get(q.albumId);
      if (!albumRole(al)) return bad(res, 'No activity access');
      const rows = [...state.activities.values()].filter((activity) => activity.albumId === q.albumId && (q.assetId === undefined || activity.assetId === q.assetId));
      return send(res, 200, { comments: rows.filter((activity) => activity.type === 'comment').length, likes: rows.filter((activity) => activity.type === 'like').length });
    }
    if (path === '/activities' && method === 'POST') {
      if (!need('activity.create')) return;
      const al = state.albums.get(body?.albumId);
      if (!al || !albumRole(al) || al.isActivityEnabled === false || !['like', 'comment'].includes(body?.type)) return bad(res, 'Invalid activity');
      if (body.type === 'comment' && (typeof body.comment !== 'string' || body.comment.trim() === '')) return bad(res, 'Invalid comment');
      if (body.type === 'like' && body.comment !== undefined) return bad(res, 'Invalid comment');
      if (body.assetId !== undefined && !al.assetIds.includes(body.assetId)) return bad(res, 'Invalid asset');
      const existing = body.type === 'like' ? [...state.activities.values()].find((activity) => activity.albumId === al.id && activity.userId === uid && activity.assetId === (body.assetId ?? null) && activity.type === 'like') : null;
      if (existing) return send(res, 200, { id: existing.id, createdAt: existing.createdAt, assetId: existing.assetId, type: existing.type, comment: existing.comment, user: userDto(state.users.find((user) => user.id === uid)) });
      const created = addActivity({ albumId: al.id, assetId: body.assetId ?? null, type: body.type, comment: body.comment ?? null, user: state.users.find((user) => user.id === uid) });
      return send(res, 201, { id: created.id, createdAt: created.createdAt, assetId: created.assetId, type: created.type, comment: created.comment, user: userDto(state.users.find((user) => user.id === uid)) });
    }
    if (activityIdMatch && method === 'DELETE') {
      if (!need('activity.delete')) return;
      const activity = state.activities.get(activityIdMatch[1]);
      if (!activity || activity.userId !== uid || !albumRole(state.albums.get(activity.albumId))) return bad(res, 'Activity not found');
      state.activities.delete(activity.id);
      res.writeHead(204); res.end(); return;
    }

    return send(res, 404, { message: `Cannot ${method} ${url.pathname}`, error: 'Not Found', statusCode: 404 });
  }

  await new Promise((resolve) => server.listen(0, host, resolve));
  server.unref(); // a test that fails before its teardown must not keep the test process alive (open requests still do)
  const url = `http://${host}:${server.address().port}`;
  // 某类请求打了几次（路径前缀；可选只数某个方法）。
  const count = (prefix, method) => state.requests.filter((r) => r.path.startsWith(prefix) && (!method || r.method === method)).length;
  const resetRequests = () => { state.requests.length = 0; };
  return {
    url, state, addUser, addPartner, addAsset, addTag, addDuplicateGroup, addPerson, addFace, addLivePhoto, addAlbum, addActivity, addSharedLink, addMemory, issueKey, count, resetRequests,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

// 两个互为伙伴的家庭成员＋一个不相干的人，各有一些照片。返回造出来的东西，测试按名字取。
export function seedFamily(im) {
  const dad = im.addUser({ email: 'owner-a@example.invalid', password: 'immich-dad-secret-pw', name: 'Owner A' });
  const mom = im.addUser({ email: 'owner-b@example.invalid', password: 'immich-mom-secret-pw', name: 'Owner B' });
  const stranger = im.addUser({ email: 'stranger@else.test', password: 'immich-stranger-secret-pw', name: 'Stranger' });
  im.addPartner(dad, mom, { inTimeline: true });
  im.addPartner(mom, dad, { inTimeline: true });
  const out = { dad, mom, stranger, dadPhotos: [], momPhotos: [] };
  // 11 月：爸爸 3 张（1 张收藏、1 张带 GPS）＋ 1 段视频，妈妈 2 张
  out.dadFav = im.addAsset(dad, { fileCreatedAt: '2026-11-14T02:00:00.000Z', isFavorite: true });
  out.dadGps = im.addAsset(dad, { fileCreatedAt: '2026-11-13T02:00:00.000Z', latitude: 35.68, longitude: 139.76, city: 'Tokyo', country: 'Japan' });
  out.dadPlain = im.addAsset(dad, { fileCreatedAt: '2026-11-12T02:00:00.000Z' });
  out.dadVideo = im.addAsset(dad, { fileCreatedAt: '2026-11-11T02:00:00.000Z', type: 'VIDEO', width: 1920, height: 1080 });
  out.momA = im.addAsset(mom, { fileCreatedAt: '2026-11-10T02:00:00.000Z' });
  out.momB = im.addAsset(mom, { fileCreatedAt: '2026-11-09T02:00:00.000Z', width: 3024, height: 4032 });
  // 10 月：实况、评分 5、评分 -1、妈妈的视频
  out.live = im.addLivePhoto(dad, { fileCreatedAt: '2026-10-20T02:00:00.000Z' });
  out.dadFive = im.addAsset(dad, { fileCreatedAt: '2026-10-19T02:00:00.000Z', rating: 5 });
  out.dadRejected = im.addAsset(dad, { fileCreatedAt: '2026-10-18T02:00:00.000Z', rating: -1 });
  out.momVideo = im.addAsset(mom, { fileCreatedAt: '2026-10-17T02:00:00.000Z', type: 'VIDEO' });
  // 9 月：归档、回收站、上锁（都不该进时间线）＋ 1 张正常的
  out.dadArchived = im.addAsset(dad, { fileCreatedAt: '2026-09-05T02:00:00.000Z', visibility: 'archive' });
  out.dadTrashed = im.addAsset(dad, { fileCreatedAt: '2026-09-04T02:00:00.000Z', isTrashed: true });
  out.dadLocked = im.addAsset(dad, { fileCreatedAt: '2026-09-03T02:00:00.000Z', visibility: 'locked' });
  out.dadSep = im.addAsset(dad, { fileCreatedAt: '2026-09-02T02:00:00.000Z' });
  out.momArchived = im.addAsset(mom, { fileCreatedAt: '2026-09-01T02:00:00.000Z', visibility: 'archive' });
  // 不相干的人
  out.strangerPhoto = im.addAsset(stranger, { fileCreatedAt: '2026-11-01T02:00:00.000Z' });
  out.album = im.addAlbum(dad, { name: 'Trip', assets: [out.dadGps, out.dadSep] });
  return out;
}
