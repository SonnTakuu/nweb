// Immich 作照片来源时的中枢（13-Immich接入-架构与接口约定.md）：管理员的连接配置、照片来源的选择、「谁在看」、
// 给前端的 features、时间线 / 网格 / 详情 / 取图取视频、收藏与已读（经 photo-marks.mjs 选出来的方案）、套图用的上下文。
// 只有适配器（immich.mjs）认识 Immich 的接口；路由层（routes/immich.mjs）只调这里。
// 挂在媒体服务上：server.mjs 里 media.immich = createImmichService({ media, … })。Emby 那一半（service.mjs）不知道这里的细节。

import { createPhotoVersionVault } from '../photoedit/vault.mjs';
import { wrapPhotoIdentitySource } from '../photoedit/identity.mjs';
import { MediaError, KEYS, urlRejectMessage } from './service.mjs';
import { SourceError } from './source.mjs';
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { UrlRejected } from './net-guard.mjs';
import { createTtlCache, encodeCursor, decodeCursor } from './util.mjs';
import { createImmichSource, IMMICH_CAPABILITIES, versionGate, isBucketKey, bucketRowFromAsset, versionTag, IMMICH_MIN_VERSION_TEXT, SEARCH_PAGE_MAX } from './immich.mjs';
import { createImmichBinding, BINDING_ERR } from './immich-binding.mjs';
import { photoMarkScheme, PHOTO_MARK_SCHEMES, DEFAULT_PHOTO_MARK_SCHEME, isProtected, PROTECTED_RATING, READ_RATING } from './photo-marks.mjs';

export const IMMICH_KEY = 'media.immich';
export const IMMICH_SHARE_LINKS_KEY = 'media.immich.shareLinks';
export const STATE_SOURCE = 'immich';      // nweb_media_state.source、套图的 source、保护名单的 provider
export const SETS_LIBRARY_ID = 'timeline'; // 套图记的「库」：Immich 没有库这一层，固定一个名字
const ITEM_TTL = 10 * 60_000;
const INDEX_TTL = 5 * 60_000;
const TIMELINE_TTL = 30_000;
const INDEX_MAX_PAGES = 200;               // 后路 / 视频索引最多翻这么多页（每页 1000）
const RATING_MAX_PAGES = 50;
const BROKEN_TTL = 10 * 60_000;            // 时间线接口不可用后，这么久之内直接走后路
// 浏览器能直接显示的图片类型；其它（HEIC、RAW…）详情里给 full（服务器转好的全尺寸）。
const BROWSER_IMAGE = /^image\/(jpeg|png|gif|webp|avif)$/i;

// 公共分享必须指向管理员明确配置的 HTTPS 域名。这里不接受 IP、单段主机名或常见
// 内部主机名，避免把 NWeb/Immich 的内网入口写进匿名链接；是否已在反代开放原生
// /share 路由由管理员在打开开关时确认，NWeb 不触碰真实部署。
export function normalizeShareOrigin(value, privateHostPattern = null) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u001f\u007f]/.test(value)) return null;
  let parsed;
  try { parsed = new URL(value); } catch { return null; }
  const host = parsed.hostname.toLowerCase();
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash ||
      (parsed.pathname !== '' && parsed.pathname !== '/') || (parsed.port && parsed.port !== '443') ||
      !host.includes('.') || host.startsWith('[') ||
      host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.lan') ||
      host.endsWith('.invalid') || privateHostPattern?.test(host) || /^(?:\d{1,3}\.){3}\d{1,3}$/.test(host)) return null;
  return parsed.origin;
}

const ERR = {
  ...BINDING_ERR,
  notFound: () => new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它'),
  forbidden: () => new MediaError(403, 'media_forbidden', '你没有权限看这个内容'),
  notOwner: () => new MediaError(403, 'not_owner', '这张不是你的照片，不能这样做'),
  busy: () => new MediaError(503, 'media_busy', '媒体服务正忙，请稍后再试'),
  unavailable: () => new MediaError(502, 'immich_unavailable', '暂时连不上 Immich，请稍后再试'),
  notImmich: () => new MediaError(400, 'not_immich', '这个地址回的不是 Immich 的样子，请检查地址'),
  featureUnavailable: (status = 404) => new MediaError(status, 'feature_unavailable', '现在的照片来源不支持这个功能'),
  badCursor: () => new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载'),
};
export { ERR as IMMICH_ERRORS };

/**
 * @param {object} o
 * @param {object} o.store    用 instanceSettings、immichBindings、mediaState、photoProtect、users
 * @param {object} o.config   用 secretKey、media.immichUrlDefault
 * @param {object} o.media    media/service.mjs（共用它的地址守卫、fetch、并发上限）
 */
export function createImmichService({ store, config, media, now = () => Date.now(), log = () => {}, photoIdentity = null }) {
  const instance = store.instanceSettings;
  const { guard: netGuard, fetchImpl, limiter, streamLimiter } = media.net;
  const itemCache = createTtlCache({ max: 20_000, ttlMs: ITEM_TTL, now });       // `${viewer}|${id}` → 中性条目
  const rowCache = createTtlCache({ max: 100_000, ttlMs: ITEM_TTL, now });       // `${viewer}|${id}` → 时间线里的一行（实况的配对视频等）
  const timelineCache = createTtlCache({ max: 2000, ttlMs: TIMELINE_TTL, now }); // 桶清单、一桶的行（旧的游标式网格翻页时不重复取）
  const indexCache = createTtlCache({ max: 200, ttlMs: INDEX_TTL, now });        // 视频索引 / 后路的全量索引 / 评分索引
  const personCountCache = createTtlCache({ max: 20000, ttlMs: ITEM_TTL, now });
  const faceCache = createTtlCache({ max: 20000, ttlMs: INDEX_TTL, now });
  const mapCache = createTtlCache({ max: 200, ttlMs: INDEX_TTL, now });
  const assetMetaCache = createTtlCache({ max: 100_000, ttlMs: INDEX_TTL, now });
  const bindingMapCache = new Map();
  const familyProfileCache = createTtlCache({ max: 200, ttlMs: INDEX_TTL, now });
  const sharedIndexCache = createTtlCache({ max: 100, ttlMs: INDEX_TTL, now });
  let peopleGeneration = 0;
  let brokenUntil = 0;
  const sources = new Map();

  function clearCaches() { peopleGeneration++; itemCache.clear(); rowCache.clear(); timelineCache.clear(); indexCache.clear(); personCountCache.clear(); faceCache.clear(); mapCache.clear(); assetMetaCache.clear(); bindingMapCache.clear(); familyProfileCache.clear(); sharedIndexCache.clear(); }
  // 跟随手机相册（开关打开时才有 media.phoneSync）：编辑过的照片原片和当前版成对，列表里只出现一张。
  // 只有同一份结果里也有显示的那一张时，才去掉另一张（一条本地查询）；开关关着时原样返回。单张读取从不因此拒绝。
  const visibleOnly = (v, rows) => { const pairs = media.phoneSync?.pairs; if (!pairs || !rows.length) return rows; const d = pairs.drop(v.serverId, rows.map((r) => r.id)); return d.size ? rows.filter((r) => !d.has(r.id)) : rows; };
  const pairMonths = (v) => media.phoneSync?.pairs?.months(v.serverId) ?? new Set();

  // NWeb user id 与 Immich user id 是两套稳定身份。所有照片库入口都在这里收敛权限，
  // routes 层不要自行读取档位表或关系图。
  function bindingMap(v) {
    const key = `${v.serverId}|${v.userId}`;
    const cached = bindingMapCache.get(key);
    if (cached) return cached;
    const map = new Map(store.immichBindings.all().filter((b) => b.serverId === v.serverId).map((b) => [b.immichUserId, b.userId]));
    bindingMapCache.set(key, map);
    return map;
  }

  function permissionStamp(v) {
    return store.familySharing.activeIds().join(',');
  }

  function nwebOwnerId(v, immichUserId, owners = bindingMap(v)) {
    if (immichUserId === v.me) return v.userId;
    return owners.get(immichUserId) ?? null;
  }

  function graphFaceAllowed(v, item) {
    const ownerId = item?.ownerId;
    const people = Array.isArray(item?.people) ? item.people.map((p) => p?.id).filter((id) => typeof id === 'string') : [];
    if (!ownerId || !people.length) return false;
    return store.familySharing.graphFaceIds(v.serverId, ownerId).some(id => people.includes(id));
  }

  // viewer 每个请求重新创建。同一请求的各页、相册和封面共用一次当前成员的伙伴查询。
  function partnerScope(v) {
    v.partnerScope ??= call(() => v.src.partners(v.cred), { viewer: v, requiredPermissions: ['partner.read'] })
      .then(partners => {
        v.nativePartners = new Set(partners.filter(p => p.inTimeline).map(p => p.id));
        return { partners, native: v.nativePartners };
      });
    return v.partnerScope;
  }

  function canViewAsset(v, item, native = v.nativePartners, metadata = item) {
    if (!item || item.trashed || item.locked || !['photo', 'video'].includes(item.kind)) return false;
    if (item.ownerId === v.me) return true;
    if (item.visibility && item.visibility !== 'timeline') return false;
    if (native?.has(item.ownerId)) return true;
    const graphFace = graphFaceAllowed(v, metadata);
    if (!graphFace && photosSetting()?.withPartners === false) return false;
    const owner = nwebOwnerId(v, item.ownerId);
    return store.familySharing.access(v.userId, owner, metadata.localAt ?? metadata.takenAt, { graphFace }).allowed;
  }

  function filterVisibleAssets(v, items) {
    return (Array.isArray(items) ? items : []).filter(item => canViewAsset(v, item));
  }

  function metaKey(v, id) { return `${v.key}|${id}`; }

  // NWEB 的额外授权可能需要拍摄日期或图谱人脸。
  function ownerNeedsMetadata(v, immichOwnerId, owners = bindingMap(v)) {
    if (!immichOwnerId || immichOwnerId === v.me || !store.familySharing) return false;
    const ownerId = owners.get(immichOwnerId);
    if (!ownerId) return false;
    const probe = store.familySharing.access?.(v.userId, ownerId, '9999-12-31T00:00:00.000Z');
    if (probe?.level === 'library') return true;
    return store.familySharing.graphFaceIds(v.serverId, immichOwnerId).length > 0;
  }

  async function metadataForIds(v, ids) {
    const out = new Map();
    const missing = [];
    for (const id of ids) {
      const cached = assetMetaCache.get(metaKey(v, id));
      if (cached === undefined) missing.push(id);
      else if (cached) out.set(id, cached);
    }
    for (let offset = 0; offset < missing.length; offset += SEARCH_PAGE_MAX) {
      const batch = missing.slice(offset, offset + SEARCH_PAGE_MAX);
      const result = await call(() => v.src.metadataSearch(v.cred, {
        filter: { or: batch.map((id) => ({ id: { eq: id } })), visibility: { eq: 'timeline' }, trashedAt: { eq: null } },
        size: batch.length, withExif: true, withPeople: true,
      }), { viewer: v, requiredPermissions: ['asset.read'] });
      if (result.nextCursor) throw ERR.unavailable();
      const found = new Map((result.items ?? []).map((item) => [item.id, item]));
      for (const id of batch) {
        const item = found.get(id) ?? false;
        assetMetaCache.set(metaKey(v, id), item);
        if (item) out.set(id, item);
      }
    }
    return out;
  }

  async function filterRowsForAccess(v, rows) {
    const foreign = rows.filter(row => row.ownerId && row.ownerId !== v.me);
    const native = foreign.length && photosSetting()?.withPartners !== false ? (await partnerScope(v)).native : null;
    // 相册等接口可能已给出完整人物数据；只为额外授权补查缺少人物的候选。
    const thin = foreign.filter(row => !native?.has(row.ownerId) && !Array.isArray(row.people));
    const owners = new Set(thin.map(row => row.ownerId));
    const extra = new Set([...owners].filter(owner => ownerNeedsMetadata(v, owner)));
    const ids = new Set(thin.filter(row => extra.has(row.ownerId)).map(row => row.id));
    const metadata = ids.size ? await metadataForIds(v, ids) : null;
    return rows.filter(row => {
      if (!ids.has(row.id)) return canViewAsset(v, row, native);
      const item = metadata.get(row.id);
      return item?.ownerId === row.ownerId && canViewAsset(v, row, native, item);
    });
  }

  const filterVisibleAssetsAsync = (v, items) => filterRowsForAccess(v, Array.isArray(items) ? items : []);

  // ---- 连接配置（管理员） ----
  function immichConfig() {
    const row = instance.get(IMMICH_KEY);
    if (!row?.value?.url) return null;
    return { ...row.value, updatedAt: row.updatedAt };
  }

  function shareLinksConfig() {
    const row = instance.get(IMMICH_SHARE_LINKS_KEY);
    const publicOrigin = normalizeShareOrigin(row?.value?.publicOrigin, config.privateShareHostPattern);
    return {
      enabled: row?.value?.enabled === true && !!publicOrigin,
      publicOrigin,
      updatedAt: row?.updatedAt ?? null,
    };
  }

  function setShareLinksConfig({ enabled, publicOrigin }, adminId) {
    const origin = normalizeShareOrigin(publicOrigin, config.privateShareHostPattern);
    instance.set(IMMICH_SHARE_LINKS_KEY, { enabled: enabled === true, publicOrigin: origin }, adminId);
    return shareLinksConfig();
  }

  function sourceFor(url) {
    let s = sources.get(url);
    if (!s) {
      s = createImmichSource({ baseUrl: url, guard: netGuard, fetchImpl, limiter, streamLimiter, log });
      sources.clear(); // 同一时间只有一个 Immich 地址
      if (photoIdentity) s = wrapPhotoIdentitySource(s, photoIdentity, url, (server, photo) => createPhotoVersionVault({ dataDir: config.dataDir }).removePhoto(server, photo));
      sources.set(url, s);
    }
    return s;
  }

  // 服务器升级了、开关了密码登录：存着的那份跟着更新（只在真的变了时写库）。
  function noteServer(info) {
    const row = instance.get(IMMICH_KEY);
    const cur = row?.value;
    if (!cur?.url) return;
    const next = { ...cur, version: info.version, features: info.features, passwordLogin: info.passwordLogin };
    if (JSON.stringify(next) !== JSON.stringify(cur)) instance.set(IMMICH_KEY, next, row.updatedBy);
  }
  const binding = createImmichBinding({ store, config, getConfig: immichConfig, sourceFor, onChange: () => clearCaches(), onProbe: noteServer });

  // 只做不要登录的三个探测，不保存。→ { base, info, warnings }
  async function probeUrl(url) {
    let base;
    try {
      base = await netGuard.check(url);
    } catch (err) {
      if (err instanceof UrlRejected) throw new MediaError(400, 'bad_media_url', urlRejectMessage(err.reason));
      throw err;
    }
    base = String(base).replace(/\/+$/, '').replace(/\/api$/, '');
    let info;
    try {
      info = await sourceFor(base).probe();
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      if (err.kind === 'url_rejected') throw new MediaError(400, 'bad_media_url', urlRejectMessage(err.reason));
      if (err.reason === 'not_immich' || err.reason === 'not_json') throw ERR.notImmich();
      throw new MediaError(502, 'immich_unreachable', '连不上这个 Immich 地址，请检查地址和网络（NWeb 容器要能访问它）');
    }
    const gate = versionGate(info);
    if (gate < 0) throw ERR.tooOld(info.version);
    const warnings = [];
    if (gate > 0) warnings.push('version_untested');
    if (!info.features.smartSearch) warnings.push('no_smart_search');
    if (!info.passwordLogin) warnings.push('no_password_login');
    return { base, info, warnings };
  }

  async function testConnection(url) {
    const { info, warnings } = await probeUrl(url);
    return { ok: true, version: info.version, minVersion: IMMICH_MIN_VERSION_TEXT, features: info.features, passwordLogin: info.passwordLogin, warnings };
  }

  // 保存。地址换成了另一台服务器 → 清掉所有成员的 Immich 绑定和照片来源的选择。
  // 服务器的稳定标识：Immich 没有公开的服务器 ID，用规范化后的地址（13 §1.2）。
  async function connect(url, adminId) {
    const { base, info, warnings } = await probeUrl(url);
    const prev = immichConfig();
    if (prev && prev.serverId !== base) {
      binding.removeAll();
      if (instance.get(KEYS.photos)?.value?.source === 'immich') instance.remove(KEYS.photos);
    }
    instance.set(IMMICH_KEY, { url: base, serverId: base, version: info.version, features: info.features, passwordLogin: info.passwordLogin }, adminId);
    clearCaches();
    media.clearCaches();
    return { warnings };
  }

  // 断开 = 清干净：连接配置、照片来源的选择（如果选的是 Immich）、所有成员的 Immich 绑定。已读记录、套图、保护名单不动。
  function disconnect() {
    const unbound = binding.removeAll();
    instance.remove(IMMICH_KEY);
    // 公开分享入口绑定的是具体 Immich 主机；断开后清掉开关和 origin，
    // 重新连接必须由管理员再次显式确认，避免旧匿名入口意外复活。
    instance.remove(IMMICH_SHARE_LINKS_KEY);
    if (instance.get(KEYS.photos)?.value?.source === 'immich') instance.remove(KEYS.photos);
    clearCaches();
    media.clearCaches();
    return { unbound };
  }

  // 照片来源选的是 Immich，而且选的时候的服务器就是现在连着的这台 → 设置；否则 null。
  function photosSetting() {
    const v = instance.get(KEYS.photos)?.value;
    const cfg = immichConfig();
    if (!v || v.source !== 'immich' || !cfg || v.serverId !== cfg.serverId) return null;
    return {
      source: 'immich', serverId: v.serverId, withPartners: v.withPartners !== false,
      readState: PHOTO_MARK_SCHEMES.includes(v.readState) ? v.readState : DEFAULT_PHOTO_MARK_SCHEME,
      allowTrash: v.allowTrash === true, allowPermanentDelete: false, publicAlbums: [],
    };
  }
  const active = () => !!photosSetting();

  function setPhotosSource({ withPartners, readState, allowTrash } = {}, adminId) {
    const cfg = immichConfig();
    if (!cfg) throw ERR.notConfigured();
    const prev = photosSetting();
    instance.set(KEYS.photos, {
      source: 'immich', serverId: cfg.serverId,
      withPartners: withPartners === undefined ? (prev?.withPartners ?? true) : withPartners === true,
      readState: readState === undefined ? (prev?.readState ?? DEFAULT_PHOTO_MARK_SCHEME) : readState,
      allowTrash: allowTrash === undefined ? (prev?.allowTrash ?? false) : allowTrash === true, allowPermanentDelete: false, publicAlbums: [],
    }, adminId);
    clearCaches();
    media.clearCaches();
    return photosSetting();
  }

  const scheme = () => photoMarkScheme(photosSetting()?.readState);

  // 管理员设置页用的一块（13 §3.3 AdminMedia.immich）。live：连一次看还通不通、版本变没变。
  async function adminView({ live = true, users = [] } = {}) {
    const cfg = immichConfig();
    if (!cfg) return { configured: false, connected: false, url: config.media?.immichUrlDefault ?? null, minVersion: IMMICH_MIN_VERSION_TEXT, members: [] };
    let connected = false; let version = cfg.version; let features = cfg.features;
    if (live) {
      try {
        const info = await sourceFor(cfg.url).probe();
        connected = versionGate(info) >= 0; version = info.version; features = info.features;
        noteServer(info);
      } catch {}
    }
    return {
      configured: true, connected, url: cfg.url, version, minVersion: IMMICH_MIN_VERSION_TEXT, features,
      updatedAt: new Date(cfg.updatedAt * 1000).toISOString(), members: binding.members(users),
    };
  }

  // ---- 谁在看 ----
  // viewer = { userId, key, cred:{apiKey, userId}, src, me, source:'immich', serverId }。未配置 503，未绑定 / 已失效 403 immich_not_bound。
  function viewer(userId) {
    const cfg = immichConfig();
    if (!cfg) throw ERR.notConfigured();
    const c = binding.cred(userId);
    if (!c) throw binding.row(userId) ? ERR.invalid() : ERR.notBound();
    return { userId, key: `im${userId}`, cred: c, src: sourceFor(cfg.url), me: c.userId, bound: true, guest: false, public: false, source: STATE_SOURCE, serverId: cfg.serverId };
  }

  // 统一调用：SourceError → MediaError。Key 失效（未授权）→ 把绑定标成「已失效」，让成员重新绑定。
  async function call(fn, { viewer: v, requiredPermissions = [], upstreamError, badRequestCode } = {}) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      if (err.kind === 'unauthorized') { if (v) binding.markInvalid(v.userId); throw ERR.invalid(); }
      if (err.kind === 'forbidden') {
        const perms = v ? (binding.row(v.userId)?.keyPerms ?? []) : [];
        const missing = perms.includes('all') ? [] : requiredPermissions.filter((p) => !perms.includes(p));
        if (missing.length) throw new MediaError(403, 'immich_key_insufficient', 'Immich 密钥缺少权限', undefined, { missing });
        throw ERR.forbidden();
      }
      if (err.kind === 'not_found') throw ERR.notFound();
      if (err.kind === 'bad_request' && badRequestCode === 'not_found') throw ERR.notFound();
      if (err.kind === 'bad_request' && badRequestCode === 'forbidden') throw ERR.forbidden();
      if (err.kind === 'busy') throw ERR.busy();
      if (err.kind === 'unavailable' || err.kind === 'url_rejected') throw ERR.unavailable();
      if (err.kind === 'upstream' && upstreamError && err.status >= 500 && err.status < 600) {
        throw new MediaError(502, upstreamError.code, upstreamError.message);
      }
      throw ERR.error();
    }
  }

  function nativeAlbumGrant(v, album) {
    return album.albumUsers?.some(entry => entry.user?.id === v.me &&
      (entry.role === 'editor' || entry.role === 'viewer' || (entry.role === 'owner' && album.shared === true)));
  }

  async function nativeAlbumAsset(v, id) {
    const albums = await call(() => v.src.listAlbums(v.cred, { assetId: id }), {
      viewer: v, requiredPermissions: ['album.read'],
    });
    return albums.some(album => nativeAlbumGrant(v, album));
  }

  // ---- 给前端的能力（13 §6.1；字段名是和前端各线的约定，只增不改）。这条线没实现的一律 false，由后面的线打开。 ----
  function features(userId) {
    const s = photosSetting();
    const cap = IMMICH_CAPABILITIES;
    // 0.6.35 合成：手机线以 features()（不带成员）问回收站能力；成员相关的两项只在带成员时读绑定。
    const row = userId === undefined || userId === null ? null : binding.row(userId);
    const perms = row?.keyPerms ?? [];
    const has = (permission) => perms.includes('all') || perms.includes(permission);
    const people = !!s && immichConfig()?.features?.facialRecognition === true && has('person.read') && has('person.statistics');
    const version = immichConfig()?.version;
    const rest = !!s && !!version && versionGate(version) >= 0 && row?.status === 'ok';
    const stacks = rest && has('stack.read') && has('asset.read');
    const sharedLinks = rest && shareLinksConfig().enabled && ['asset.share', 'sharedLink.create', 'sharedLink.read', 'sharedLink.update', 'sharedLink.delete'].every(has);
    return {
      timeline: cap.timeline, scrub: cap.scrub, albums: cap.albums, albumsWrite: cap.albumsWrite, folders: cap.folders,
      sharedAlbums: rest && has('album.read') && has('user.read'),
      search: { text: true, smart: immichConfig()?.features?.smartSearch === true, ocr: immichConfig()?.features?.ocr === true, filters: ['kind','fav','date','place','camera','album', ...(people ? ['people'] : []), ...(rest && has('tag.read') ? ['tags'] : [])] },
      partners: cap.partners && s?.withPartners !== false, live: cap.live, ocr: !!s && immichConfig()?.features?.ocr === true, upload: cap.upload, backup: cap.backup, picker: cap.picker,
      people,
      peopleEdit: people && has('person.update'),
      faces: people && has('face.read'),
      map: !!s && immichConfig()?.features?.map === true && has('map.read'),
      memories: cap.memories && has('memory.read') && has('memory.statistics'),
      memoryHide: false,
      trash: !!s && immichConfig()?.features?.trash === true,
      archive: rest && has('timeline.read'),
      archiveWrite: rest && has('asset.update'),
      stacks,
      stacksWrite: stacks && ['stack.create','stack.update','stack.delete','asset.update'].every(has),
      searchPeople: rest && people && has('asset.read'),
      searchPlaces: rest && has('asset.read'),
      // 资料库整理：权限来自 Immich API Key。标签和重复项不在基础绑定权限里，
      // 因此手工 Key 缺权限时只隐藏对应入口；后端仍会逐接口返回明确的权限错误。
      tags: rest && has('tag.read'),
      tagsWrite: rest && ['tag.create', 'tag.update', 'tag.delete', 'tag.asset'].every(has),
      duplicates: rest && has('duplicate.read'),
      duplicatesWrite: rest && has('duplicate.delete'),
      trashEmpty: rest && s?.allowTrash === true && has('asset.delete'),
      rating: false,
      // 9.2：这是“可以新建/编辑”能力。列表和撤销在管理员关掉匿名入口后仍可用。
      sharedLinks: cap.sharedLinks && sharedLinks,
      locked: rest && immichConfig()?.passwordLogin !== false && ['pinCode.create','pinCode.update','pinCode.delete','asset.update'].every(has),
      recent: cap.recent,
      metadataWrite: rest && cap.metadataWrite && has('asset.update'),
      similar: rest && cap.similar && immichConfig()?.features?.smartSearch === true && has('asset.read'),
      panorama: cap.panorama,
      download: rest && cap.download && has('asset.download'),
      // Keep the action discoverable even for an old binding. The write call
      // below carries the required permission so the UI can distinguish a
      // missing `userProfileImage.update` (reconnect) from an unavailable
      // Immich endpoint instead of hiding the action as a generic feature.
      profileImage: rest && cap.profileImage,
      read: scheme().name,
    };
  }

  function sharedLinksEnabled(userId) {
    return features(userId).sharedLinks === true;
  }

  function sharedLinkPath(link) {
    const slug = typeof link?.slug === 'string' && link.slug ? link.slug : null;
    const key = slug ?? link?.key;
    if (typeof key !== 'string' || !key || key.length > 512 || /[\s\u0000-\u001f\u007f]/.test(key)) throw new SourceError('upstream');
    return { prefix: slug ? 's' : 'share', value: key };
  }

  function sharedLinkShape(link) {
    if (!link || typeof link !== 'object' || typeof link.id !== 'string' || !link.id) throw new SourceError('upstream');
    if (link.type !== 'ALBUM' && link.type !== 'INDIVIDUAL') throw new SourceError('upstream');
    const cfg = shareLinksConfig();
    const path = sharedLinkPath(link);
    const album = link.album && typeof link.album === 'object' ? link.album : null;
    const assets = Array.isArray(link.assets) ? link.assets : [];
    const rawCount = Number.isSafeInteger(link.assetCount) ? link.assetCount : album && Number.isSafeInteger(album.assetCount) ? album.assetCount : assets.length;
    return {
      id: link.id,
      type: link.type,
      // Immich v3 uses /share/<random key>; custom slugs use /s/<slug>.
      url: cfg.enabled && cfg.publicOrigin ? new URL(`${path.prefix}/${encodeURIComponent(path.value)}`, `${cfg.publicOrigin}/`).href : null,
      albumName: typeof album?.albumName === 'string' ? album.albumName : typeof album?.name === 'string' ? album.name : null,
      assetCount: Math.max(0, rawCount),
      description: typeof link.description === 'string' ? link.description : '',
      slug: typeof link.slug === 'string' && link.slug ? link.slug : null,
      expiresAt: typeof link.expiresAt === 'string' ? link.expiresAt : null,
      hasPassword: typeof link.password === 'string' ? link.password.length > 0 : link.password != null || link.hasPassword === true,
      allowDownload: link.allowDownload !== false,
      allowUpload: link.allowUpload === true,
      showMetadata: link.showMetadata !== false,
    };
  }

  async function listSharedLinks(v) {
    const links = await call(() => v.src.listSharedLinks(v.cred), { viewer: v, requiredPermissions: ['sharedLink.read'] });
    return links.map(sharedLinkShape);
  }

  // NWEB 的家庭共享可能只允许某成员看一部分伙伴照片。原生 Immich 的
  // shared-link 权限更宽，创建前必须用同一套 NWEB 可见性投影逐项预检，
  // 否则会把成员看不到的照片二次公开。
  async function preflightSharedLink(v, body) {
    if (body.type === 'INDIVIDUAL') {
      for (const id of body.assetIds) await visibleItem(v, id, { fresh: true });
      return;
    }
    const album = await call(() => v.src.getAlbum(v.cred, body.albumId), {
      viewer: v, requiredPermissions: ['album.read'], badRequestCode: 'not_found',
    });
    if (!album || typeof album !== 'object') throw ERR.notFound();
    if (!Number.isSafeInteger(album.assetCount) || album.assetCount < 0) throw ERR.unavailable();
    // The native album timeline includes contributions by other members. Compare
    // its raw membership with both NWEB's album view and Immich's asset count.
    const options = { albumId: album.id };
    const batches = await call(() => v.src.timelineBuckets(v.cred, options), { viewer: v, requiredPermissions: ['timeline.read'] });
    const seenIds = new Set();
    for (const batch of batches) {
      const rows = await call(() => v.src.timelineBucket(v.cred, batch.key, options), { viewer: v, requiredPermissions: ['timeline.read'] });
      if (rows.length !== batch.count) throw ERR.unavailable();
      const readable = await albumVisibleRows(v, album, rows);
      if (readable.length !== rows.length) throw ERR.forbidden();
      for (const row of rows) {
        if (seenIds.has(row.id)) throw ERR.unavailable();
        seenIds.add(row.id);
      }
    }
    if (seenIds.size !== album.assetCount) throw ERR.forbidden();
  }

  async function createSharedLink(v, body) {
    if (!sharedLinksEnabled(v.userId)) throw ERR.featureUnavailable();
    await preflightSharedLink(v, body);
    let link;
    try {
      link = await call(() => v.src.createSharedLink(v.cred, body), {
        viewer: v, requiredPermissions: ['asset.share', 'sharedLink.create'], badRequestCode: 'forbidden',
      });
    } catch (err) {
      if (err instanceof SourceError && ['bad_request', 'not_found', 'forbidden'].includes(err.kind)) throw ERR.forbidden();
      throw err;
    }
    return sharedLinkShape(link);
  }

  async function updateSharedLink(v, id, body) {
    if (!sharedLinksEnabled(v.userId)) throw ERR.featureUnavailable();
    let link;
    try {
      link = await call(() => v.src.updateSharedLink(v.cred, id, body), {
        viewer: v, requiredPermissions: ['sharedLink.update'], badRequestCode: 'not_found',
      });
    } catch (err) {
      if (err instanceof SourceError && ['bad_request', 'not_found', 'forbidden'].includes(err.kind)) throw ERR.notFound();
      throw err;
    }
    return sharedLinkShape(link);
  }

  async function deleteSharedLink(v, id) {
    try {
      await call(() => v.src.deleteSharedLink(v.cred, id), { viewer: v, requiredPermissions: ['sharedLink.delete'], badRequestCode: 'not_found' });
    } catch (err) {
      if (err instanceof SourceError && ['bad_request', 'not_found', 'forbidden'].includes(err.kind)) throw ERR.notFound();
      throw err;
    }
    return { id, deleted: true };
  }

  const personTag = (p) => createHash('sha256').update(p.updatedAt || `${p.id}|${p.thumbnailPath ?? ''}`).digest('base64url').slice(0, 12);
  const personSummary = (p) => ({
    id: p.id,
    name: p.name ?? '',
    thumb: `/api/photos/people/${encodeURIComponent(p.id)}/thumb?v=${personTag(p)}`
  });
  const personShape = (p, count) => ({
    ...personSummary(p),
    birthDate: p.birthDate ?? null,
    hidden: p.isHidden === true,
    fav: p.isFavorite === true,
    count,
    updatedAt: p.updatedAt ?? null
  });
  const cursorMac = (text) => createHmac('sha256', config.secretKey).update('people:').update(text).digest('base64url');
  const cursorServer = (v) => createHmac('sha256', config.secretKey).update('people-server:').update(v.serverId).digest('base64url');
  const makePeopleCursor = (payload) => {
    const text = encodeCursor(payload);
    return `${text}.${cursorMac(text)}`;
  };

  // 关系图分页要区分同一服务器上的不同绑定账号，不把上游账号 ID 写进游标。
  const cursorLibrary = (v) => createHmac('sha256', config.secretKey).update('graph-people-library:').update(JSON.stringify([v.serverId,v.me])).digest('base64url');

  function readPeopleCursor(cursor, v, limit, hidden, bindLibrary) {
    if (!cursor) return 1;
    if (typeof cursor !== 'string' || cursor.length > 1024) throw ERR.badCursor();
    const [text, signature, extra] = cursor.split('.');
    if (!text || !signature || extra) throw ERR.badCursor();
    const expected = Buffer.from(cursorMac(text));
    const supplied = Buffer.from(signature);
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) throw ERR.badCursor();
    const value = decodeCursor(text);
    if (!value || value.user !== v.userId || value.limit !== limit || value.hidden !== hidden || !Number.isSafeInteger(value.page) || value.page < 1 || value.page > 10000) throw ERR.badCursor();
    if (bindLibrary !== (typeof value.library === 'string')) throw ERR.badCursor();
    if (bindLibrary && value.library !== cursorLibrary(v)) throw new MediaError(409, 'library_changed', '照片库已变更，请从头加载');
    if (value.server !== cursorServer(v)) throw ERR.badCursor();
    return value.page;
  }
  async function personCount(v, id) {
    const key = `${v.serverId}|${v.userId}|${id}`;
    try {
      return await personCountCache.wrap(key, async () => {
        const result = await call(() => v.src.personStats(v.cred, id), {
          viewer: v,
          requiredPermissions: ['person.statistics']
        });
        return Number.isFinite(result?.assets) ? result.assets : null;
      });
    } catch {
      return null;
    }
  }
  async function people(v, { limit, hidden, cursor, bindLibrary = false }) {
    if (!features(v.userId).people) throw ERR.featureUnavailable();
    const page = readPeopleCursor(cursor, v, limit, hidden, bindLibrary);
    const result = await call(() => v.src.people(v.cred, { withHidden: hidden !== 'exclude', page, size: limit }), { viewer: v, requiredPermissions: ['person.read'] });
    // 到达有界页数仍未取全时明确拒绝，不能用 null 伪装完整结果。
    if (page === 10000 && result?.hasNextPage) throw ERR.badCursor();
    const list = (Array.isArray(result?.people) ? result.people : []).slice(0, limit).filter((p) => hidden !== 'only' || p.isHidden === true);
    const items = new Array(list.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(6, list.length) }, async () => {
      while (next < list.length) {
        const i = next++;
        items[i] = personShape(list[i], await personCount(v, list[i].id));
      }
    }));
    return {
      items,
      total: result?.total ?? 0,
      hidden: result?.hidden ?? 0,
      nextCursor: result?.hasNextPage && page < 10000 ? makePeopleCursor({
        user: v.userId,
        server: cursorServer(v),
        ...(bindLibrary ? {library:cursorLibrary(v)} : {}),
        limit,
        hidden,
        page: page + 1
      }) : null
    };
  }

  async function getPerson(v, id) {
    if (!features(v.userId).people) throw ERR.featureUnavailable();
    try {
      return await v.src.person(v.cred, id);
    } catch (err) {
      if (err instanceof SourceError && ['bad_request', 'not_found'].includes(err.kind)) throw new MediaError(404, 'person_not_found', '没有这个人物');
      return call(() => {
        throw err;
      }, { viewer: v, requiredPermissions: ['person.read'] });
    }
  }
  async function personDetail(v, id) {
    return personShape(await getPerson(v, id), await personCount(v, id));
  }
  async function personThumb(v, id, req) {
    if (!features(v.userId).people) throw ERR.featureUnavailable();
    try {
      return await v.src.personThumb(v.cred, id, req);
    } catch (err) {
      if (err instanceof SourceError && ['bad_request', 'not_found'].includes(err.kind)) throw new MediaError(404, 'person_not_found', '没有这个人物');
      return call(() => {
        throw err;
      }, { viewer: v, requiredPermissions: ['person.read'] });
    }
  }
  async function patchPerson(v, id, patch) {
    if (!features(v.userId).people) throw ERR.featureUnavailable();
    if (!features(v.userId).peopleEdit) throw new MediaError(403, 'immich_key_insufficient', 'Immich 密钥缺少权限', undefined, {
      missing: ['person.update']
    });
    await getPerson(v, id);
    let p;
    try {
      p = await v.src.updatePerson(v.cred, id, patch);
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'not_found') throw new MediaError(404, 'person_not_found', '没有这个人物');
      if (err instanceof SourceError && err.kind === 'bad_request') {
        // 人物可能在详情检查后被删除；先只读确认，不重放修改。
        await getPerson(v, id);
        if (Object.hasOwn(patch, 'birthDate')) throw new MediaError(400, 'bad_request', '生日不合法', undefined, {
          field: 'birthDate'
        });
      }
      return call(() => {
        throw err;
      }, { viewer: v, requiredPermissions: ['person.update'] });
    }
    peopleGeneration++;
    return personShape(p, personCountCache.get(`${v.serverId}|${v.userId}|${id}`) ?? null);
  }
  // ---- 条目缓存 ----
  async function item(v, id, { fresh = false } = {}) {
    if (photoIdentity) fresh = true;
    const key = `${peopleGeneration}|${v.key}|${id}`;
    if (fresh) itemCache.delete(key);
    const it = await itemCache.wrap(key, async () => (await call(() => v.src.getItem(v.cred, id), { viewer: v })) ?? false);
    return it || null;
  }
  // 成员看得到、能当照片 / 视频显示的条目；否则 404（不存在、没权限、进了回收站、上锁——不区分原因）。
  async function visibleItem(v, id, opts) {
    const it = await item(v, id, opts);
    const native = it && it.ownerId !== v.me && photosSetting()?.withPartners !== false ? (await partnerScope(v)).native : null;
    if (!canViewAsset(v, it, native)) {
      // `getItem` above is still subject to Immich's asset ACL.  The extra
      // check below narrows the exception to a native shared-album membership
      // instead of turning any upstream-readable foreign asset into a NWeb
      // family-library grant.
      const fresh = it && it.ownerId !== v.me && !opts?.fresh && !photoIdentity ? await item(v, id, { fresh: true }) : it;
      if (!fresh || fresh.trashed || fresh.locked || !['photo', 'video'].includes(fresh.kind) || !['timeline', 'archive'].includes(fresh.visibility) || !(await nativeAlbumAsset(v, id))) throw ERR.notFound();
      return fresh;
    }
    return it;
  }

  // Mac 照片兜底专用的安全入口：只枚举已绑定成员自己的、当前可访问的静态照片。
  // 不把伙伴照片混进待分析队列，也不把 Immich 的凭据或地址交给调用方。
  async function analysisAssetsPage(userId, cursor = null) {
    if (!active()) return { items: [], nextCursor: null };
    const v = viewer(userId);
    const result = await call(() => v.src.metadataSearch(v.cred, {
      filter: { type: { eq: 'IMAGE' }, visibility: { in: ['timeline', 'archive'] }, trashedAt: { eq: null } },
      size: SEARCH_PAGE_MAX, withExif: true, ...(cursor ? { cursor } : {}),
      orderBy: { field: 'fileCreatedAt', direction: 'asc' },
    }), { viewer: v, requiredPermissions: ['asset.read'] });
    const rows = result.items.filter((row) => row.kind === 'photo' && row.ownerId === v.me && !row.trashed && ['timeline', 'archive'].includes(row.visibility));
    return { items: rows.map(({ id }) => ({ id })), nextCursor: result.nextCursor };
  }

  async function analysisImage(userId, assetId) {
    const v = viewer(userId);
    const it = await visibleItem(v, assetId, { fresh: true });
    if (it.kind !== 'photo' || it.ownerId !== v.me || it.trashed || !['timeline', 'archive'].includes(it.visibility)) throw ERR.notFound();
    const meta = {
      takenAt: it.takenAt, w: it.w, h: it.h, lat: it.lat, lng: it.lng, fav: it.user?.fav === true,
      subtypes: [it.livePhotoVideoId ? 'live' : null, it.projectionType ? 'panorama' : null].filter(Boolean),
    };
    // 正常路径只取 Immich 预览。旧资产缺原始尺寸时，让 Mac 从原件 ImageIO 属性恢复宽高。
    const response = it.w > 0 && it.h > 0
      ? await v.src.fetchImage(v.cred, assetId, { size: 'preview' })
      : await v.src.fetchOriginal(v.cred, assetId);
    const reader = response.body?.getReader();
    if (!reader) throw ERR.unavailable();
    const maxBytes = 50 * 1024 * 1024;
    const chunks = [];
    let total = 0;
    try {
      if (Number(response.headers.get('content-length')) > maxBytes) throw new MediaError(413, 'media_too_large', '图片超出 Mac 分析服务的大小限制');
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new MediaError(413, 'media_too_large', '图片超出 Mac 分析服务的大小限制');
        chunks.push(Buffer.from(value));
      }
    } finally {
      try { await reader.cancel(); } finally { reader.releaseLock(); }
    }
    return { meta, bytes: Buffer.concat(chunks, total), contentType: response.headers.get('content-type') || 'image/jpeg' };
  }
  async function faces(v, id) {
    const generation = peopleGeneration;
    if (!features(v.userId).faces) throw ERR.featureUnavailable();
    const it = await visibleItem(v, id);
    if (it.visibility === 'hidden') throw ERR.notFound();
    if (it.ownerId !== v.me) return { id, faces: [] };
    return faceCache.wrap(`${generation}|${v.serverId}|${v.userId}|${id}`, async () => {
      const data = await call(() => v.src.faces(v.cred, id), { viewer: v, requiredPermissions: ['face.read'] });
      const result = [];
      for (const face of Array.isArray(data) ? data : []) {
        if (face.person?.isHidden || !(face.imageWidth > 0) || !(face.imageHeight > 0)) continue;
        const coords = [face.boundingBoxX1, face.boundingBoxY1, face.boundingBoxX2, face.boundingBoxY2];
        if (!coords.every(Number.isFinite)) continue;
        const norm = (value, size) => Math.round(Math.max(0, Math.min(1, value / size)) * 10000) / 10000;
        result.push({
          id: face.id,
          box: {
            x1: norm(coords[0], face.imageWidth),
            y1: norm(coords[1], face.imageHeight),
            x2: norm(coords[2], face.imageWidth),
            y2: norm(coords[3], face.imageHeight)
          },
          person: face.person ? personSummary(face.person) : null
        });
      }
      return { id, faces: result };
    });
  }
  async function ocr(v, id) {
    if (!features(v.userId).ocr) throw ERR.featureUnavailable();
    const it = await visibleItem(v, id, { fresh: true });
    if (it.visibility === 'hidden' || it.kind !== 'photo') throw ERR.notFound();
    const items = await call(() => v.src.ocr(v.cred, id), { viewer: v, requiredPermissions: ['asset.read'] });
    return { id, items };
  }
  async function markers(v, query) {
    if (!features(v.userId).map) throw ERR.featureUnavailable();
    const upstream = {
      isFavorite: query.fav ? true : undefined,
      fileCreatedAfter: query.takenAfter,
      fileCreatedBefore: query.takenBefore,
      withPartners: photosSetting()?.withPartners !== false && query.partners !== false,
      withSharedAlbums: query.sharedAlbums === true,
    };
    const all = await mapCache.wrap(`${v.serverId}|${v.userId}|${JSON.stringify(upstream)}`, async () => {
      let requests = 0;
      const request = (fn, requiredPermissions) => {
        requests++;
        return call(fn, { viewer: v, requiredPermissions });
      };
      const raw = await request(() => v.src.mapMarkers(v.cred, upstream), ['map.read']);
      const items = [];
      let truncated = false;
      for (const p of Array.isArray(raw) ? raw : []) {
        if (typeof p.id !== 'string' || !Number.isFinite(p.lat) || !Number.isFinite(p.lon) || Math.abs(p.lat) > 90 || Math.abs(p.lon) > 180) continue;
        if (items.length === 50000) {
          truncated = true;
          break;
        }
        items.push({
          id: p.id,
          ownerId: v.me,
          lat: Math.round(p.lat * 100000) / 100000,
          lng: Math.round(p.lon * 100000) / 100000,
          city: p.city ?? null,
          state: p.state ?? null,
          country: p.country ?? null
        });
      }
      let partners = [];
      if ((upstream.withPartners || upstream.withSharedAlbums) && items.length) {
        requests++;
        partners = (await partnerScope(v)).partners;
      }
      const ownerNames = new Map(partners.map(p => [p.id, p.name]));
      const details = new Map();
      if ((upstream.withPartners || upstream.withSharedAlbums) && items.length) {
        const own = await request(() => v.src.mapMarkers(v.cred, {
          ...upstream, withPartners: false, withSharedAlbums: false,
        }), ['map.read']);
        const ownIds = new Set(own.map(point => point.id));
        const foreign = items.filter(point => !ownIds.has(point.id));
        const unresolved = new Set(foreign.map(point => point.id));

        // 地图本身不带拍摄日或人物。只查这次地图确实已经返回的点，批量补齐授权所需字段。
        async function lookup(identity, albumIds) {
          const ids = [...unresolved];
          for (let offset = 0; offset < ids.length; offset += 1000) {
            if (requests >= 250) { truncated = true; return; }
            const batch = ids.slice(offset, offset + 1000);
            const filter = { or: batch.map(id => ({ id: { eq: id } })), visibility: { eq: 'timeline' }, trashedAt: { eq: null } };
            if (albumIds) filter.albumIds = { any: albumIds };
            requests++;
            const result = await call(() => identity.src.metadataSearch(identity.cred, {
              filter, size: batch.length, withExif: true, withPeople: true,
            }), { viewer: identity, requiredPermissions: ['asset.read'] });
            if (result.nextCursor) throw ERR.unavailable();
            for (const item of result.items) {
              if (!unresolved.has(item.id) || !item.ownerId || (identity !== v && item.ownerId !== identity.me)) continue;
              details.set(item.id, item);
              unresolved.delete(item.id);
              if (item.owner?.name) ownerNames.set(item.ownerId, item.owner.name);
            }
          }
        }
        await lookup(v);
        if (upstream.withSharedAlbums && unresolved.size && requests < 250) {
          const albums = await request(() => v.src.listAlbums(v.cred), ['album.read']);
          if (!Array.isArray(albums)) throw ERR.unavailable();
          if (albums.length > 5000) throw ERR.busy();
          if (albums.length) await lookup(v, albums.map(album => album.id));
        }
        // 未并入上游时间线的伙伴不会出现在观看者的元数据搜索中。
        // 用已绑定且允许共享的伙伴身份，仅确认同一服务器上这些待核对的点。
        for (const partner of partners) {
          if (!unresolved.size || requests >= 250) break;
          if (partner.inTimeline || !ownerNeedsMetadata(v, partner.id)) continue;
          const userId = nwebOwnerId(v, partner.id);
          if (!userId || !binding.cred(userId)) continue;
          const owner = viewer(userId);
          if (owner.me === partner.id && owner.serverId === v.serverId) await lookup(owner);
        }
        for (const point of foreign) point.ownerId = details.get(point.id)?.ownerId ?? null;
      }
      const bindings = store.immichBindings.all();
      const owners = [];
      for (const id of new Set(items.map(p => p.ownerId).filter(Boolean))) {
        const b = bindings.find(b => b.serverId === v.serverId && b.immichUserId === id);
        const user = b ? store.users.getById(b.userId) : null;
        let name = user?.displayName || b?.immichUserName || ownerNames.get(id) || '';
        if (!name) name = details.get(items.find(p => p.ownerId === id)?.id)?.owner?.name || '';
        owners.push({ id, name, mine: id === v.me });
      }
      return { items, total: items.length, truncated, owners, details };
    });
    const native = upstream.withPartners && all.details.size ? (await partnerScope(v)).native : null;
    const permitted = all.items.filter((point) => point.ownerId === v.me || (all.details.get(point.id) && canViewAsset(v, all.details.get(point.id), native)));
    const items = visibleOnly(v, permitted);
    const ownerIds = new Set(items.map((point) => point.ownerId));
    return { items, total: items.length, truncated: all.truncated, owners: all.owners.filter((owner) => ownerIds.has(owner.id)) };
  }
  const dropItem = (v, id) => {
    itemCache.delete(`${peopleGeneration}|${v.key}|${id}`);
    assetMetaCache.delete(metaKey(v, id));
    sharedIndexCache.clear();
    indexCache.delete(`ratings|${v.key}`);
  };

  // ---- 索引（搜索接口翻页攒出来的行；只在需要时建，5 分钟缓存） ----
  async function searchAll(v, opts, maxPages) {
    const rows = [];
    let page = 1;
    for (let n = 0; n < maxPages && page; n++) {
      const r = await call(() => v.src.searchPage(v.cred, { ...opts, page, size: SEARCH_PAGE_MAX }), { viewer: v });
      for (const it of r.items) if (!it.trashed) rows.push(bucketRowFromAsset(it));
      page = r.nextPage;
    }
    return rows;
  }
  // kind：'video' = 视频索引；undefined = 后路的全量索引。fav：只要收藏。返回按拍摄时间倒序的行（带 month）。
  function index(v, { kind, fav } = {}) {
    return indexCache.wrap(`idx|${v.key}|${kind ?? 'all'}|${fav ? 1 : 0}`, () => searchAll(v, { kind, fav: fav ? true : undefined, order: 'desc' }, INDEX_MAX_PAGES));
  }
  function personIndex(v, q) {
    return indexCache.wrap(`person|${v.key}|${q.personId}|${q.kind ?? ''}|${q.fav}|${q.withPartners}`, async () => {
      const rows = [];
      const seen = new Set();
      let cursor;
      try {
        for (let page = 0; page < INDEX_MAX_PAGES; page++) {
          const filter = {
            personIds: { any: [q.personId] },
            visibility: { eq: 'timeline' },
            trashedAt: { eq: null }
          };
          if (q.fav) filter.isFavorite = { eq: true };
          if (q.kind) filter.type = { eq: q.kind === 'photo' ? 'IMAGE' : 'VIDEO' };
          const body = {
            filter,
            size: SEARCH_PAGE_MAX,
            withExif: true,
            orderBy: { field: 'fileCreatedAt', direction: 'desc' }
          };
          if (cursor !== undefined) body.cursor = cursor;
          const result = await v.src.metadataSearch(v.cred, body);
          const visible = await filterRowsForAccess(v, mineOnly(v, q, result.items));
          rows.push(...visible.map(bucketRowFromAsset));
          if (result.nextCursor === null) return rows;
          if (seen.has(result.nextCursor)) throw new Error('duplicate cursor');
          seen.add(result.nextCursor);
          cursor = result.nextCursor;
        }
      } catch (err) {
        if (err instanceof SourceError && !['bad_request', 'not_found'].includes(err.kind) && ![405, 410, 501].includes(err.status)) return call(() => {
          throw err;
        }, { viewer: v });
        throw ERR.featureUnavailable();
      }
      throw ERR.featureUnavailable();
    });
  }
  // rating 方案画网格要的：评分 ≥ 3 的条目 → 评分。
  function ratings(v) {
    return indexCache.wrap(`ratings|${v.key}`, async () => {
      const out = new Map();
      for (let r = READ_RATING; r <= PROTECTED_RATING; r++) {
        for (const row of await searchAll(v, { rating: r, withExif: true }, RATING_MAX_PAGES)) out.set(row.id, r);
      }
      return out;
    }, 60_000);
  }

  const timelineDown = (err) => err instanceof SourceError && (err.kind === 'not_found' || [404, 405, 410, 501].includes(err.status));

  // 筛选条件：{ kind:'photo'|'video'|undefined, fav:bool, albumId,
  // order:'desc'|'asc', orderBy:'takenAt'|'createdAt', partners:bool|undefined }
  function normQuery(q = {}) {
    const s = photosSetting();
    const withPartners = q.partners !== false && s?.withPartners !== false;
    const orderBy = q.orderBy === 'createdAt' ? 'createdAt' : 'takenAt';
    return { kind: q.kind, fav: q.fav === true, albumId: q.albumId || undefined, personId: q.personId, bbox: q.bbox, order: q.order === 'asc' ? 'asc' : 'desc', orderBy, withPartners };
  }
  const qKey = (q) => `${q.kind ?? ''}|${q.fav ? 1 : 0}|${q.albumId ?? ''}|${q.personId ?? ''}|${q.bbox ?? ''}|${q.order}|${q.orderBy}|${q.withPartners ? 1 : 0}`;
  const mineOnly = (v, q, rows) => (q.withPartners ? rows : rows.filter((r) => !r.ownerId || r.ownerId === v.me));
  const rowMonth = (row, orderBy = 'takenAt') => orderBy === 'createdAt'
    ? row.monthAdded ?? (typeof row.createdAt === 'string' && /^\d{4}-\d\d/.test(row.createdAt) ? `${row.createdAt.slice(0, 7)}-01` : null)
    : row.monthTaken ?? row.month ?? (typeof row.takenAt === 'string' && /^\d{4}-\d\d/.test(row.takenAt) ? `${row.takenAt.slice(0, 7)}-01` : null);
  const rowDate = (row, orderBy = 'takenAt') => orderBy === 'createdAt' ? row.createdAt ?? '' : row.takenAt ?? '';
  const sortRows = (rows, order, orderBy = 'takenAt') => {
    if (orderBy !== 'createdAt') return order === 'asc' ? [...rows].reverse() : rows;
    const direction = order === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => rowDate(a, orderBy).localeCompare(rowDate(b, orderBy)) * direction || a.id.localeCompare(b.id));
  };

  function bucketsFromRows(rows, order, orderBy = 'takenAt') {
    const counts = new Map();
    for (const r of rows) {
      const month = rowMonth(r, orderBy);
      if (month) counts.set(month, (counts.get(month) ?? 0) + 1);
    }
    const keys = [...counts.keys()].sort();
    if (order !== 'asc') keys.reverse();
    return keys.map((key) => ({ key, count: counts.get(key) }));
  }

  function partnerDateConfig(v) {
    const owners = bindingMap(v);
    const out = [];
    for (const [immichOwnerId, ownerId] of owners) {
      if (ownerId === v.userId) continue;
      const probe = store.familySharing?.access?.(v.userId, ownerId, '9999-12-31T00:00:00.000Z');
      const graphFaces = (store.familySharing?.graphFaceIds?.(v.serverId, immichOwnerId) ?? []).length > 0;
      if (probe?.level !== 'library' && !graphFaces) continue;
      out.push({ immichOwnerId, fromDate: probe?.fromDate ?? null, graphFaces });
    }
    return out;
  }

  async function familyProfile(v) {
    const configured = await familyProfileCache.wrap(`${v.key}|${permissionStamp(v)}`, () => partnerDateConfig(v));
    if (!configured.length) return { configs: [], fast: false };
    const { native, partners } = await partnerScope(v);
    const configs = configured.filter(config => !native.has(config.immichOwnerId));
    const fast = configs.length === 1 && !configs[0].graphFaces && !!configs[0].fromDate
      && partners.complete !== false && partners.length === 1 && partners[0].id === configs[0].immichOwnerId;
    return { configs, fast };
  }

  function complexFamilyQuery(q, profile) {
    if (q.personId) return false;
    if (!profile.configs.length) return q.fav;
    return !profile.fast || q.kind !== undefined || q.fav || q.bbox !== undefined;
  }

  async function sharedAccessIndex(v, q) {
    const { native } = await partnerScope(v);
    const key = `${v.key}|${permissionStamp(v)}|${[...native].join(',')}|${JSON.stringify({ kind: q.kind, fav: q.fav, bbox: q.bbox, order: q.order, orderBy: q.orderBy })}`;
    return sharedIndexCache.wrap(key, async () => {
      const filter = { visibility: { eq: 'timeline' }, trashedAt: { eq: null } };
      if (q.kind) filter.type = { eq: q.kind === 'photo' ? 'IMAGE' : 'VIDEO' };
      if (q.fav) filter.isFavorite = { eq: true };
      const rows = [];
      let cursor;
      const seen = new Set();
      for (let page = 0; page < INDEX_MAX_PAGES; page++) {
        const result = await call(() => v.src.metadataSearch(v.cred, {
          filter, size: SEARCH_PAGE_MAX, withExif: true, withPeople: true,
          orderBy: { field: 'fileCreatedAt', direction: q.order === 'asc' ? 'asc' : 'desc' },
          ...(cursor ? { cursor } : {}),
        }), { viewer: v, requiredPermissions: ['asset.read'] });
        const visible = (result.items ?? []).filter((item) => canViewAsset(v, item, native));
        for (const item of visible) {
          assetMetaCache.set(metaKey(v, item.id), item);
          if (q.bbox) {
            const [west, south, east, north] = q.bbox.split(',').map(Number);
            if (!(Number.isFinite(item.lng) && Number.isFinite(item.lat) && item.lng >= west && item.lng <= east && item.lat >= south && item.lat <= north)) continue;
          }
          rows.push(bucketRowFromAsset(item));
        }
        if (!result.nextCursor) return sortRows(rows, q.order, q.orderBy);
        if (seen.has(result.nextCursor)) throw ERR.unavailable();
        seen.add(result.nextCursor);
        cursor = result.nextCursor;
      }
      throw ERR.busy();
    });
  }

  async function sharedAccessBuckets(v, q, profile) {
    const rows = visibleOnly(v, await sharedAccessIndex(v, q));
    const counts = bucketsFromRows(rows, q.order, q.orderBy);
    return { rows, counts };
  }

  // Immich 的桶接口只给总数。单一 library 伙伴且没有图谱脸时，可用「自己的桶 + 总桶」
  // 和相识日的月份边界精确修正；边界月只额外取一次桶并走批量 people 元数据。
  // 多伙伴 / 图谱脸保留上游总数，打开具体桶时由 filterRowsForAccess 精确过滤，避免首屏扫完整库。
  async function adjustLibraryBucketCounts(v, list, query, profile) {
    const q = normQuery(query);
    if (!q.withPartners || q.fav || q.kind || q.albumId || q.personId || q.bbox) return list;
    const configs = profile.configs;
    if (!profile.fast || configs.length !== 1 || configs[0].graphFaces) return list;
    // 入库月和拍摄月可以不同，不能用 fromDate 的月份直接把 partnerCount
    // 加到 createdAt 桶里。逐桶重取后按拍摄日重新判授权，再按当前桶归入结果。
    if (q.orderBy === 'createdAt') {
      const out = [];
      for (const bucket of list) {
        const rows = await v.src.timelineBucket(v.cred, bucket.key, q);
        const visible = await filterRowsForAccess(v, rows);
        if (visible.length) out.push({ key: bucket.key, count: visible.length });
      }
      return out;
    }
    let own;
    try {
      own = await v.src.timelineBuckets(v.cred, { ...q, withPartners: false });
    } catch (err) {
      if (!timelineDown(err)) throw err;
      own = bucketsFromRows(mineOnly(v, { ...q, withPartners: false }, await index(v, { fav: q.fav })), q.order, q.orderBy);
    }
    const ownCounts = new Map(own.map((bucket) => [bucket.key, bucket.count]));
    if (!configs[0].fromDate) return own;
    const boundary = configs[0].fromDate.slice(0, 7);
    const out = [];
    for (const bucket of list) {
      const partnerCount = Math.max(0, bucket.count - (ownCounts.get(bucket.key) ?? 0));
      const month = bucket.key.slice(0, 7);
      let visiblePartner = month > boundary ? partnerCount : 0;
      if (month === boundary && partnerCount > 0) {
        const rows = await v.src.timelineBucket(v.cred, bucket.key, q);
        const filtered = await filterRowsForAccess(v, rows);
        visiblePartner = filtered.filter((row) => row.ownerId !== v.me).length;
      }
      const count = (ownCounts.get(bucket.key) ?? 0) + visiblePartner;
      if (count) out.push({ key: bucket.key, count });
    }
    return out;
  }

  // 桶清单。正常：直接问 Immich 的时间线接口（1 个请求）。
  // 只看视频：用视频索引；只看照片：全部的桶减去视频索引里各月的张数（时间线接口没有「类型」这个条件）。
  // 时间线接口不可用（它在 Immich 里标的是内部接口）：整个换成搜索接口翻页、自己按月切（后路）。
  // The album's native grant belongs to its members and covers only its contents.
  // The caller's credentials and albumId constrain the upstream bucket request.
  // Recheck membership for each HTTP request so an Immich removal takes effect immediately.
  async function albumInfo(v, id) {
    v.albumsById ??= call(() => v.src.listAlbums(v.cred), { viewer: v, requiredPermissions: ['album.read'] })
      .then(albums => new Map(albums.map(album => [album.id, album])));
    const album = (await v.albumsById).get(id);
    if (!album) throw ERR.notFound();
    return album;
  }

  async function albumVisibleRows(v, album, rows) {
    const readable = rows.filter(stackVisible);
    return visibleOnly(v, nativeAlbumGrant(v, album) ? readable : await filterRowsForAccess(v, readable));
  }

  async function albumBucketRows(v, key, query, album) {
    const opts = normQuery(query);
    const rows = await call(() => v.src.timelineBucket(v.cred, key, opts), { viewer: v });
    return albumVisibleRows(v, album, opts.kind ? rows.filter(r => r.kind === opts.kind) : rows);
  }

  // 有成对照片的月份按过滤后的行重数（行有缓存，接着打开这个月时不再问 Immich）；其余月份原样。
  async function buckets(v, query) {
    if (query?.albumId) {
      const album = await albumInfo(v, query.albumId);
      const opts = normQuery(query);
      const months = await call(() => v.src.timelineBuckets(v.cred, opts), { viewer: v });
      const paired = pairMonths(v);
      const counts = [];
      for (const month of months) {
        const recount = opts.kind || photoIdentity || paired.has(month.key) || !nativeAlbumGrant(v, album);
        const count = recount ? (await albumBucketRows(v, month.key, query, album)).length : month.count;
        if (count) counts.push({ key: month.key, count });
      }
      return counts;
    }
    const q = normQuery(query);
    if (q.withPartners) {
      const profile = await familyProfile(v);
      if (complexFamilyQuery(q, profile)) return (await sharedAccessBuckets(v, q, profile)).counts;
      const raw = await rawBuckets(v, query);
      const list = await adjustLibraryBucketCounts(v, raw, query, profile), months = pairMonths(v);
      if (!list.some((b) => months.has(b.key))) return list;
      const out = [];
      for (const b of list) {
        const count = months.has(b.key) ? (await bucketRows(v, b.key, query)).length : b.count;
        if (count) out.push({ key: b.key, count });
      }
      return out;
    }
    const raw = await rawBuckets(v, query);
    const list = raw, months = pairMonths(v);
    if (!list.some((b) => months.has(b.key))) return list;
    const out = [];
    for (const b of list) {
      const count = months.has(b.key) ? (await bucketRows(v, b.key, query)).length : b.count;
      if (count) out.push({ key: b.key, count });
    }
    return out;
  }
  async function rawBuckets(v, query) {
    const q = normQuery(query);
    return timelineCache.wrap(`b|${v.key}|${qKey(q)}`, async () => {
      if (q.kind === 'video' && !q.personId && !q.bbox) return bucketsFromRows(mineOnly(v, q, await index(v, { kind: 'video', fav: q.fav })), q.order, q.orderBy);
      if (now() >= brokenUntil) {
        try {
          let list = await v.src.timelineBuckets(v.cred, q);
          if (q.kind && (q.personId || q.bbox)) {
            // 人物或地图结果再按类型筛选时，逐桶统计。
            if (list.length > 200) throw ERR.featureUnavailable();
            const out = [];
            for (const b of list) {
              const n = (await bucketRows(v, b.key, q)).length;
              if (n) out.push({ key: b.key, count: n });
            }
            return out;
          }
          if (q.kind === 'photo') {
            const videos = new Map(bucketsFromRows(mineOnly(v, q, await index(v, { kind: 'video', fav: q.fav })), q.order, q.orderBy).map((b) => [b.key, b.count]));
            list = list.map((b) => ({ key: b.key, count: b.count - (videos.get(b.key) ?? 0) })).filter((b) => b.count > 0);
          }
          return list;
        } catch (err) {
          if (err instanceof MediaError) throw err;
          if (q.personId && err instanceof SourceError && err.kind === 'bad_request') throw new MediaError(404, 'person_not_found', '没有这个人物');
          if (!timelineDown(err)) return call(() => { throw err; }, { viewer: v });
          brokenUntil = now() + BROKEN_TTL;
          log('Immich：时间线接口不可用，改用搜索接口按月切（后路）');
        }
      }
      if (q.bbox) throw ERR.featureUnavailable();
      if (q.personId) return bucketsFromRows(await personIndex(v, q), q.order, q.orderBy);
      const rows = mineOnly(v, q, await index(v, { fav: q.fav })).filter((r) => !q.kind || r.kind === q.kind);
      return bucketsFromRows(rows, q.order, q.orderBy);
    });
  }

  // 一桶的行（已按 kind、主人滤好；回收站的不出现）。权限在缓存命中时也重判，
  // 所以停用/恢复账户后不会继续使用旧的伙伴权限。
  async function bucketRows(v, key, query) {
    const visible = query?.albumId
      ? await albumBucketRows(v, key, query, await albumInfo(v, query.albumId))
      : await filterRowsForAccess(v, await rawBucketRows(v, key, query));
    for (const r of visible) rowCache.set(`${v.key}|${r.id}`, { live: r.livePhotoVideoId ?? null, kind: r.kind, ownerId: r.ownerId });
    return visibleOnly(v, visible);
  }
  async function rawBucketRows(v, key, query) {
    const q = normQuery(query);
    if (!isBucketKey(key)) throw ERR.notFound();
    return timelineCache.wrap(`r|${v.key}|${qKey(q)}|${key}`, async () => {
      if (q.withPartners) {
        const profile = await familyProfile(v);
        if (complexFamilyQuery(q, profile)) {
          const rows = (await sharedAccessIndex(v, q)).filter((row) => rowMonth(row, q.orderBy) === key);
          return sortRows(rows, q.order, q.orderBy);
        }
      }
      let rows = null;
      if (!(q.kind === 'video' && !q.personId && !q.bbox) && now() >= brokenUntil) {
        try {
          rows = await v.src.timelineBucket(v.cred, key, q);
        } catch (err) {
          if (q.personId && err instanceof SourceError && err.kind === 'bad_request') throw new MediaError(404, 'person_not_found', '没有这个人物');
          if (!timelineDown(err)) return call(() => { throw err; }, { viewer: v });
          brokenUntil = now() + BROKEN_TTL;
        }
      }
      if (rows === null) {
        if (q.bbox) throw ERR.featureUnavailable();
        const all = q.personId ? await personIndex(v, q) : await index(v, { kind: q.kind === 'video' ? 'video' : undefined, fav: q.fav });
        rows = sortRows(all.filter((r) => rowMonth(r, q.orderBy) === key), q.order, q.orderBy);
      }
      rows = mineOnly(v, q, rows);
      rows = rows.filter((r) => (!q.kind || r.kind === q.kind));
      return rows;
    });
  }

  // ---- 给前端的条目形状（13 §6.2 GridItem）。网格和选择器里没有任何归属字段，只有 mine（决定哪些动作出现）。 ----
  const thumbUrl = (id, hash, revision = 0) => { const tag = Number.isSafeInteger(revision) && revision > 0 ? `edit-r${revision}` : versionTag(hash); return `/api/photos/${id}/image?size=thumb${tag ? `&v=${tag}` : ''}`; };

  async function gridItems(v, rows, { orderBy = 'takenAt' } = {}) {
    const sc = scheme();
    const reads = sc.usesLocalReads ? store.mediaState.reads(v.userId, STATE_SOURCE, rows.map((r) => r.id)) : null;
    const rated = sc.gridNeedsRatings ? await ratings(v) : null;
    return rows.map((r) => {
      const rating = rated ? rated.get(r.id) ?? null : r.rating ?? null;
      const ratio = r.ratio > 0 ? r.ratio : 1;
      const out = {
        id: r.id, kind: r.kind, ratio,
        // 时间线只有宽高比：没有真实宽高时给 w = round(ratio × 1000)、h = 1000，旧前端照常排版。
        w: r.w ?? Math.max(1, Math.round(ratio * 1000)), h: r.h ?? 1000,
        takenAt: r.takenAt, tzOffsetHours: r.tzOffsetHours ?? 0,
        thumb: thumbUrl(r.id, r.thumbhash, r.revision), thumbhash: r.thumbhash ?? null,
        read: sc.usesLocalReads ? reads.get(r.id) === true : sc.readOf({ id: r.id, rating }),
        fav: sc.gridFav({ fav: r.fav, rating }),
        live: !!r.livePhotoVideoId,
        stack: r.stack ? { id: r.stack.id, count: r.stack.count } : null,
        // 角标（线 2，只增字段）：已归档、360° 全景；为 true 才带，普通条目的形状不变。
        ...(r.visibility === 'archive' ? { archived: true } : {}),
        ...(r.projectionType === 'EQUIRECTANGULAR' ? { pano: true } : {}),
        mine: !r.ownerId || r.ownerId === v.me,
        city: r.city ?? null,
      };
      if (r.kind === 'video') out.duration = r.durationSec;
      // 只有按「最近添加」浏览时才附带入库时间，避免改变旧时间线的 GridItem 合同。
      if (orderBy === 'createdAt') out.createdAt = r.createdAt ?? null;
      if (typeof r.lat === 'number' && typeof r.lng === 'number') { out.lat = r.lat; out.lng = r.lng; }
      return out;
    });
  }

  async function timeline(v, query) {
    const list = await buckets(v, query);
    return { buckets: list, total: list.reduce((n, b) => n + b.count, 0) };
  }

  async function bucket(v, key, query) {
    return { key, items: await gridItems(v, await bucketRows(v, key, query), normQuery(query)) };
  }

  // Additive cursor path for months with very large buckets. The historical
  // no-query response remains a full bucket for existing callers; paged
  // callers receive at most 200 filtered GridItems and an opaque nextCursor.
  async function bucketPage(v, key, query, { cursor = null, limit = 200 } = {}) {
    const decoded = cursor ? decodeCursor(cursor) : null;
    if (cursor && (!decoded || decoded.key !== key || !Number.isSafeInteger(decoded.offset) || decoded.offset < 0)) throw ERR.badCursor();
    const rows = await bucketRows(v, key, query);
    const offset = decoded?.offset ?? 0;
    const page = rows.slice(offset, offset + limit);
    const body = { key, items: await gridItems(v, page, normQuery(query)) };
    if (offset + page.length < rows.length) body.nextCursor = encodeCursor({ key, offset: offset + page.length });
    return body;
  }

  function restFeature(v, feature) {
    if (!features(v.userId)[feature]) throw ERR.featureUnavailable();
  }

  async function archive(v, query, key) {
    restFeature(v, 'archive');
    const opts = { archive: true, fav: query.fav, order: query.order };
    // 0.6.35 合成：跟随手机相册的配对规则也套到归档（成对的另一版同在一桶时只出现应显示的那一版）。
    const rows = async k => visibleOnly(v, (await call(() => v.src.timelineBucket(v.cred, k, opts), { viewer:v }))
      .filter(r => r.ownerId === v.me && r.visibility === 'archive' && !r.trashed && (!query.kind || r.kind === query.kind)));
    if (key) return { key, items: (await gridItems(v, await rows(key))).map(it=>({...it,visibility:'archive'})) };
    let list = await call(() => v.src.timelineBuckets(v.cred, opts), { viewer:v });
    if (query.kind) {
      const filtered = [];
      for (const b of list) {
        const count = (await rows(b.key)).length;
        if (count) filtered.push({ key:b.key, count });
      }
      list = filtered;
    }
    return { buckets:list, total:list.reduce((n,b)=>n+b.count,0) };
  }

  async function setArchive(v, id, archived) {
    const result = await batch(v, {ids:[id],archived});
    if (result.skipped[0]?.reason === 'not_owner') throw ERR.notOwner();
    if (!result.updated.length) throw ERR.notFound();
    return {id,archived};
  }

  // ---- Immich 元数据（3.4–3.7、4.5）：只允许照片主人写上游资产 ----
  function metadataFeature(v) {
    if (!features(v.userId).metadataWrite) throw ERR.featureUnavailable();
  }
  function metadataPatchError(err) {
    if (err instanceof SourceError && err.kind === 'forbidden') return ERR.notOwner();
    if (err instanceof SourceError && err.kind === 'bad_request') return new MediaError(400, 'bad_request', 'Immich 拒绝了这组照片信息');
    return err;
  }
  async function updateMetadata(v, id, patch) {
    metadataFeature(v);
    const it = await visibleItem(v, id, { fresh: true });
    if (it.ownerId !== v.me) throw ERR.notOwner();
    try {
      await call(() => v.src.updateAsset(v.cred, id, patch), { viewer: v, requiredPermissions: ['asset.update'] });
    } catch (err) {
      throw metadataPatchError(err);
    }
    dropItem(v, id);
    timelineCache.clear();
    return detail(v, id);
  }
  async function batchMetadata(v, ids, patch) {
    metadataFeature(v);
    const updated = new Set();
    const skipped = new Map();
    const own = [];
    for (const id of ids) {
      try {
        const it = await visibleItem(v, id, { fresh: true });
        if (it.ownerId !== v.me) skipped.set(id, 'not_owner');
        else own.push(id);
      } catch (err) {
        if (err instanceof MediaError && err.code === 'media_not_found') skipped.set(id, 'not_found');
        else throw err;
      }
    }
    try {
      for (let offset = 0; offset < own.length; offset += 500) {
        const part = own.slice(offset, offset + 500);
        await call(() => v.src.updateAssets(v.cred, part, patch), { viewer: v, requiredPermissions: ['asset.update'] });
        part.forEach((id) => updated.add(id));
      }
    } catch (err) {
      throw metadataPatchError(err);
    }
    if (updated.size) clearCaches();
    return {
      updated: ids.filter((id) => updated.has(id)),
      skipped: ids.filter((id) => skipped.has(id)).map((id) => ({ id, reason: skipped.get(id) })),
    };
  }

  const stackConflict = () => new MediaError(409, 'stack_conflict', '照片已在堆叠中，或主图不是堆叠成员');
  const stackVisible = it => it && !it.trashed && ['timeline','archive'].includes(it.visibility) && ['photo','video'].includes(it.kind);
  function stackMembers(raw) {
    if (!raw || !Array.isArray(raw.assets) || !raw.assets.length || !raw.assets.every(a => typeof a?.id === 'string')) throw ERR.error();
    return raw.assets;
  }
  async function stackView(v, raw, anchor) {
    const members = [];
    for (const a of stackMembers(raw)) {
      // Stack access does not by itself authorize access to every nested asset.
      const it = await item(v, a.id, {fresh:true});
      if (stackVisible(it) && (it.ownerId === v.me || it.visibility === 'timeline')) members.push(it);
    }
    // 0.6.35 合成：成员列表套配对规则；主图和本次请求的那张按单张读取处理，始终保留。
    const rows = (await filterRowsForAccess(v, members)).map(bucketRowFromAsset);
    const kept = new Set(visibleOnly(v, rows).map(r => r.id));
    for (let i = rows.length - 1; i >= 0; i--) if (!kept.has(rows[i].id) && rows[i].id !== raw.primaryAssetId && rows[i].id !== anchor) rows.splice(i, 1);
    if (!rows.some(a => a.id === raw.primaryAssetId) || (anchor && !rows.some(a => a.id === anchor))) throw ERR.notFound();
    rows.sort((a,b) => Number(b.id === raw.primaryAssetId) - Number(a.id === raw.primaryAssetId));
    const count = rows.length;
    for (const row of rows) row.stack = {id:raw.id,count};
    return {stack:{id:raw.id,primaryId:raw.primaryAssetId,count,items:await gridItems(v,rows)}};
  }
  async function getStack(v, id) {
    restFeature(v,'stacks');
    const it = await visibleItem(v,id,{fresh:true});
    if (!stackVisible(it) || (it.ownerId !== v.me && it.visibility !== 'timeline')) throw ERR.notFound();
    if (!it.stack) return {stack:null};
    return stackView(v, await call(() => v.src.stack(v.cred,it.stack.id),{viewer:v}), id);
  }
  // Serialize local stack mutations so two create requests cannot merge each other's stacks.
  let stackWrites = Promise.resolve();
  function changeStack(v, op, args) {
    restFeature(v,'stacksWrite');
    const task = stackWrites.then(async () => {
      const own = async id => {
        const it = await visibleItem(v,id,{fresh:true});
        if (!stackVisible(it)) throw ERR.notFound();
        if (it.ownerId !== v.me) throw ERR.notOwner();
        return it;
      };
      const wrap = fn => call(fn,{viewer:v});
      try {
        if (op === 'build') {
          for (const id of args.ids) if ((await own(id)).stack) throw stackConflict();
          return await stackView(v,await wrap(() => v.src.createStack(v.cred,args.ids)));
        }
        const raw = await wrap(() => v.src.stack(v.cred,args.id));
        const members = stackMembers(raw);
        // Ownership is checked even for hidden members; they never enter the response.
        for (const a of members) {
          if (!a.ownerId) throw ERR.notFound();
          if (a.ownerId !== v.me) throw ERR.notOwner();
        }
        if (op === 'dissolve') {
          await wrap(() => v.src.deleteStack(v.cred,args.id));
          return {id:args.id,deleted:true};
        }
        if (!members.some(a => a.id === args.primaryId)) throw stackConflict();
        await own(args.primaryId);
        return await stackView(v,await wrap(() => v.src.updateStack(v.cred,args.id,args.primaryId)));
      } finally { clearCaches(); }
    });
    stackWrites = task.catch(() => {});
    return task;
  }

  async function searchLanding(v, row, query) {
    restFeature(v, row === 'people' ? 'searchPeople' : 'searchPlaces');
    const { withPartners } = normQuery(query);
    const exec = fn => call(fn,{viewer:v});
    const allowed = it => it.kind === 'photo' && !!it.ownerId &&
      (it.ownerId === v.me ? ['timeline','archive'].includes(it.visibility) : withPartners && it.visibility === 'timeline');
    const filter = { visibility:{in:['timeline','archive']}, type:{eq:'IMAGE'}, trashedAt:{eq:null} };
    async function scan(extra, visit, withExif) {
      let cursor;
      for (let page = 0; page < 40; page++) {
        const result = await exec(() => v.src.metadataSearch(v.cred, {
          filter:{...filter,...extra}, size:500, withExif, orderBy:{field:'fileCreatedAt',direction:'desc'}, ...(cursor ? {cursor} : {})
        }));
        // 0.6.35 合成：首屏人物与地点也只看配对规则下应显示的那一版。
        for (const it of visibleOnly(v, await filterRowsForAccess(v, result.items.filter(allowed)))) if (visit(it)) return;
        if (!result.nextCursor) return;
        if (result.nextCursor === cursor) throw ERR.error();
        cursor = result.nextCursor;
      }
      throw ERR.busy();
    }
    if (row === 'places') {
      const cities = new Map();
      await scan({city:{ne:null}}, it => {
        const city = it.place?.city?.trim();
        if (city && !cities.has(city)) cities.set(city,{city,assetId:it.id,thumb:thumbUrl(it.id,it.thumbhash,it.revision)});
        return cities.size >= query.limit;
      }, true);
      return {items:[...cities.values()]};
    }
    const people = [];
    const seen = new Set();
    let page = 1;
    for (;;) {
      const data = await exec(() => v.src.people(v.cred,{withHidden:false,page,size:100}));
      if (!Array.isArray(data?.people) || typeof data.hasNextPage !== 'boolean') throw ERR.error();
      const queue = data.people.filter(p => p?.isHidden === false && typeof p.id === 'string' && !seen.has(p.id));
      for (const p of queue) seen.add(p.id);
      let i = 0;
      await Promise.all(Array.from({length:Math.min(6,queue.length)}, async () => {
        while (i < queue.length) {
          const p = queue[i++];
          const ids = new Set();
          await scan({personIds:{any:[p.id]}}, it => { ids.add(it.id); return false; }, false);
          if (ids.size) people.push({id:p.id,name:p.name?.trim() || null,count:ids.size,thumb:personSummary(p).thumb});
        }
      }));
      if (!data.hasNextPage) break;
      if (++page > 20) throw ERR.busy();
    }
    people.sort((a,b) => Number(!!b.name)-Number(!!a.name) || b.count-a.count || a.id.localeCompare(b.id));
    return {items:people.slice(0,query.limit)};
  }

  // 旧的游标式网格（GET /api/photos?view=grid|fav）：按桶往下走，游标里是「桶 + 桶内偏移」。
  async function grid(v, { query, cursor, limit }) {
    const cur = decodeCursor(cursor);
    if (cur === undefined || (cur && (!isBucketKey(cur.b) || !Number.isInteger(cur.o) || cur.o < 0 || cur.o > 10_000_000))) throw ERR.badCursor();
    const list = await buckets(v, query);
    let bi = 0; let offset = 0;
    if (cur) {
      // 游标指的那个月不在了（照片被删光）：从它后面的第一个月接着走。
      bi = list.findIndex((b) => (normQuery(query).order === 'asc' ? b.key >= cur.b : b.key <= cur.b));
      if (bi < 0) return { items: [], nextCursor: null };
      offset = list[bi].key === cur.b ? cur.o : 0;
    }
    const rows = [];
    let next = null;
    while (bi < list.length && rows.length < limit) {
      const all = await bucketRows(v, list[bi].key, query);
      const take = all.slice(offset, offset + (limit - rows.length));
      rows.push(...take);
      if (offset + take.length < all.length) { next = { b: list[bi].key, o: offset + take.length }; break; }
      bi += 1; offset = 0;
      if (bi < list.length) next = { b: list[bi].key, o: 0 }; else next = null;
    }
    return { items: await gridItems(v, rows, normQuery(query)), nextCursor: next ? encodeCursor(next) : null };
  }

  const canTrash = v => {const perms=binding.row(v.userId)?.keyPerms ?? []; return perms.includes('all') || perms.includes('asset.delete');};

  // ---- 详情（13 §6.2 PhotoDetail） ----
  async function detail(v, id) {
    const it = await visibleItem(v, id);
    if (it.visibility === 'hidden') throw ERR.notFound(); // 实况照片动的那一半不单独当条目看
    const sc = scheme();
    const mine = it.ownerId === v.me;
    const reads = sc.usesLocalReads ? store.mediaState.reads(v.userId, STATE_SOURCE, [id]) : new Map();
    const prefix = `/api/photos/${id}`;
    const playbackVersion = it.revision > 0 ? `v=edit-r${it.revision}` : '';
    const tagValue = Number.isSafeInteger(it.revision) && it.revision > 0 ? `edit-r${it.revision}` : it.images.primary;
    const tag = tagValue ? `&v=${tagValue}` : '';
    const refs = store.photoProtect.referencedBy(STATE_SOURCE, v.serverId, [id]).get(id) ?? [];
    let albums;
    try {
      const albumRows = await call(() => v.src.listAlbums(v.cred, { assetId: id }), { viewer: v, requiredPermissions: ['album.read'] });
      if (Array.isArray(albumRows)) {
        albums = albumRows.map((a) => {
          if (!a || typeof a !== 'object') return null;
          const name = typeof a.albumName === 'string' ? a.albumName : typeof a.name === 'string' ? a.name : '';
          return name.trim() ? { id: typeof a.id === 'string' ? a.id : null, name: name.trim() } : null;
        }).filter(Boolean);
      }
    } catch (err) {
      // Album membership is auxiliary detail. A key without album.read or a temporary
      // album endpoint failure must not hide an otherwise readable photo.
      if (!(err instanceof MediaError) || !['immich_key_insufficient', 'media_forbidden', 'immich_unavailable', 'immich_error', 'media_busy'].includes(err.code)) throw err;
    }
    let detailPeople = null;
    if (mine && features(v.userId).people) {
      const seen = new Set();
      detailPeople = [];
      for (const person of it.people ?? []) {
        if (!person?.id || person.isHidden || seen.has(person.id)) continue;
        seen.add(person.id);
        detailPeople.push(personSummary(person));
      }
    }
    const body = {
      id, kind: it.kind, name: it.name, fileName: it.fileName,
      path: mine ? it.dir : null, // 别人的照片不给服务器上的目录
      w: it.w, h: it.h, takenAt: it.takenAt, createdAt: it.createdAt,
      camera: it.camera,
      read: sc.readOf(it, reads), fav: sc.favOf(it),
      thumb: `${prefix}/image?size=thumb${tag}`, preview: `${prefix}/image?size=preview${tag}`, original: `${prefix}/image?size=original${tag}`,
      full: it.kind === 'photo' && !BROWSER_IMAGE.test(it.mime ?? '') ? `${prefix}/image?size=full${tag}` : null,
      mime: it.mime, size: it.size, description: it.description, rating: it.rating,
      place: it.place, tz: it.tz, people: detailPeople,
      projectionType: it.projectionType ?? null,
      panorama: !!it.projectionType,
      tags: mine ? it.tags : null, tagIds: mine ? it.tagIds : null,
      // 只有不是自己的照片才给主人（信息面板里的一行）；自己的为 null。头像这一期不代理。
      owner: mine ? null : { id: it.ownerId, name: it.owner?.name ?? '', avatar: null },
      protected: refs.length ? { byPost: true, posts: refs } : null,
      // 这张现在能做什么。别人的照片：收藏、改信息、删除、归档一律不行（Immich 的规则：修改只有主人能做）。
      can: { fav: mine, edit: mine, album: true, share: true, delete: mine && features().trash && canTrash(v), archive: mine && features(v.userId).archiveWrite, read: !sc.readPlan(it, true).ownerOnly || mine },
      live: it.livePhotoVideoId ? { video: `${prefix}/live${playbackVersion ? '?' + playbackVersion : ''}` } : null,
      stack: it.stack ? { id: it.stack.id, count: it.stack.count, items: [] } : null,
      archived: it.archived, trashed: it.trashed,
    };
    if (albums !== undefined) body.albums = albums;
    if (it.kind === 'video') {
      body.video = {
        durationSec: it.durationSec, w: it.w, h: it.h, videoCodec: null, audioCodec: null, container: null, bitrate: null,
        source: 'immich',
        playback: { direct: `${prefix}/stream?mode=direct${playbackVersion ? '&' + playbackVersion : ''}`, hls: immichConfig()?.features?.realtimeTranscoding ? `${prefix}/hls/${randomUUID()}/main.m3u8` : null, directPlayable: true,
          auto: `${prefix}/stream${playbackVersion ? '?' + playbackVersion : ''}` },
      };
    }
    return body;
  }

  // ---- 字节 ----
  const IMAGE_SIZE = { thumb: 'thumbnail', preview: 'preview', full: 'fullsize' };
  async function image(v, id, size, req) {
    await visibleItem(v, id);
    if (size === 'original') return call(() => v.src.fetchOriginal(v.cred, id, req), { viewer: v });
    return call(() => v.src.fetchImage(v.cred, id, { size: IMAGE_SIZE[size] }, req), { viewer: v });
  }
  // mode：auto = 服务器转好的那一份；direct = 原文件。
  const video = async (v, id, mode, req) => {
    await visibleItem(v, id);
    return call(() => v.src.fetchVideo(v.cred, id, { original: mode === 'direct' }, req), { viewer: v });
  };
  async function videoHls(v, id, player, file, req) {
    if (!immichConfig()?.features?.realtimeTranscoding) throw ERR.featureUnavailable();
    const it = await visibleItem(v, id);
    if (it.kind !== 'video' || it.visibility === 'hidden') throw ERR.notFound();
    return call(() => v.src.videoHls(v.cred, id, player, file, req), { viewer: v });
  }
  // 编辑或退回会同时切换配对，播放本次通过可见性检查的资产所关联的动图。
  async function live(v, id, req) {
    const it = await visibleItem(v, id);
    const vid = it.livePhotoVideoId;
    if (!vid) throw ERR.notFound();
    return call(() => v.src.fetchVideo(v.cred, vid, {}, req), { viewer: v });
  }

  async function readStreamBytes(response, maxBytes) {
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > maxBytes) throw new MediaError(413, 'media_too_large', '照片超出头像大小限制');
    const reader = response.body?.getReader();
    if (!reader) throw ERR.unavailable();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new MediaError(413, 'media_too_large', '照片超出头像大小限制');
        chunks.push(Buffer.from(value));
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  // 360° 内容本身仍走普通图片 / 视频流；详情明确告诉前端 projectionType，
  // 由前端选择全景查看器，避免把 Immich 的服务器地址暴露出去。
  async function similar(v, id, limit = 24) {
    if (!features(v.userId).similar) throw ERR.featureUnavailable(409);
    const it = await visibleItem(v, id);
    if (it.kind !== 'photo') throw new MediaError(400, 'bad_request', '相似搜索只支持照片');
    const result = await call(() => v.src.smartSearch(v.cred, {
      queryAssetId: id,
      size: limit,
      filter: { type: { eq: it.kind === 'video' ? 'VIDEO' : 'IMAGE' } },
      withExif: true,
    }), { viewer: v, requiredPermissions: ['asset.read'] });
    const candidates = (result.items ?? []).filter((row) => row.id !== id && row.kind === it.kind && !row.trashed);
    const visible = await filterRowsForAccess(v, candidates);
    return { items: await gridItems(v, visibleOnly(v, visible).map(bucketRowFromAsset)), nextCursor: null };
  }
  async function searchPlaces(v, name) {
    if (!features(v.userId).searchPlaces) throw ERR.featureUnavailable();
    return { items: await call(() => v.src.searchPlaces(v.cred, name), { viewer: v, requiredPermissions: ['asset.read'] }) };
  }

  // Immich's suggested ZIP boundaries are based on bytes. A private album
  // can retain a former partner's entry, so check access before exposing IDs.
  async function downloadInfo(v, { assetIds, albumId } = {}) {
    if (!features(v.userId).download) throw ERR.featureUnavailable();
    const plan = target => call(() => v.src.downloadInfo(v.cred, target), {
      viewer: v, requiredPermissions: ['asset.download'],
    });
    if (!albumId) {
      for (const id of assetIds) await visibleItem(v, id, {fresh:true});
      return plan({assetIds});
    }
    const album = await albumInfo(v, albumId);
    if (album.assetCount === 0) return {archives:[], totalSize:0};
    const native = await plan({albumId});
    const candidates = native.archives.flatMap(part => part.assetIds);
    const allowed = [];
    for (let offset = 0; offset < candidates.length; offset += 4) {
      const page = await Promise.all(candidates.slice(offset, offset+4).map(async id => {
        try { await visibleItem(v, id, {fresh:true}); return id; }
        catch (err) {
          if (err instanceof MediaError && err.code === 'media_not_found') return null;
          throw err;
        }
      }));
      allowed.push(...page.filter(Boolean));
    }
    if (allowed.length === candidates.length) return native;
    return allowed.length ? plan({assetIds:allowed}) : {archives:[],totalSize:0};
  }

  async function downloadArchive(v, { assetIds, albumId, archiveName, edited = false, req } = {}) {
    if (!features(v.userId).download) throw ERR.featureUnavailable();
    let ids = assetIds;
    if (albumId) {
      const info = await downloadInfo(v, {albumId});
      ids = info.archives.flatMap(part => part.assetIds);
      if (!ids.length) throw new MediaError(409, 'download_empty', '相册里没有可下载的照片');
    } else {
      for (const id of ids) await visibleItem(v, id, {fresh:true});
    }
    return call(() => v.src.downloadArchive(v.cred, {
      assetIds: [...new Set(ids)],
      ...(archiveName ? { archiveName } : {}),
      ...(edited !== undefined ? { edited } : {}),
    }, req), { viewer: v, requiredPermissions: ['asset.download'] });
  }

  async function setProfileImage(v, id) {
    if (!features(v.userId).profileImage) throw ERR.featureUnavailable();
    const it = await visibleItem(v, id, { fresh: true });
    if (it.ownerId !== v.me) throw ERR.notOwner();
    if (it.kind !== 'photo') throw new MediaError(400, 'bad_request', '头像必须使用照片');
    const response = await call(() => v.src.fetchImage(v.cred, id, { size: 'preview' }), {
      viewer: v, requiredPermissions: ['asset.view'],
    });
    const mime = response.headers.get('content-type')?.split(';')[0].toLowerCase();
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(mime)) {
      await response.body?.cancel();
      throw ERR.unavailable();
    }
    const bytes = await readStreamBytes(response, 20 * 1024 * 1024);
    let result;
    try {
      result = await call(() => v.src.profileImage(v.cred, bytes, {
        contentType: mime, filename: 'profile.' + (mime === 'image/jpeg' ? 'jpg' : mime.slice(6)),
      }), { viewer: v, requiredPermissions: ['userProfileImage.update'] });
    } catch (err) {
      // Older Immich builds may expose no profile-image endpoint at all. Keep
      // that 404 distinct from the permission error above so the viewer can
      // offer the same reconnect guidance reliably.
      if (err instanceof MediaError && err.code === 'media_not_found') {
        throw new MediaError(404, 'profile_image_unavailable', '当前 Immich 不支持设置头像，请重新连接照片服务');
      }
      throw err;
    }
    return { ok: true, userId: v.me, profileChangedAt: result?.profileChangedAt ?? null };
  }

  // ---- 收藏、已读：做什么由 photo-marks.mjs 的方案决定 ----
  async function applyPlan(v, it, plan) {
    if (plan.ownerOnly && it.ownerId !== v.me) throw ERR.notOwner();
    let next = it;
    if (plan.patch) {
      try {
        next = await call(() => v.src.updateAsset(v.cred, it.id, plan.patch), { viewer: v }) ?? it;
      } catch (err) {
        if (err instanceof MediaError && err.code === 'media_forbidden') throw ERR.notOwner();
        throw err;
      }
      dropItem(v, it.id);
      timelineCache.clear();
    }
    if (plan.local !== undefined) store.mediaState.setRead(v.userId, STATE_SOURCE, it.id, plan.local);
    return next;
  }
  async function setFav(v, id, fav) {
    const it = await visibleItem(v, id, { fresh: true });
    const sc = scheme();
    const next = await applyPlan(v, it, sc.favPlan(it, fav));
    return sc.favOf(next);
  }
  async function setRead(v, id, read) {
    const it = await visibleItem(v, id);
    const sc = scheme();
    const plan = sc.readPlan(it, read);
    const next = await applyPlan(v, it, plan);
    return sc.usesLocalReads ? read : sc.readOf(next, new Map());
  }

  // ---- 批量（13 §6.4）：{ ids, fav?, read? } → { updated:[id], skipped:[{id, reason}] } ----
  // 一张一张判断，能做的做、不能做的跳过并说明原因（not_owner / not_found）；不因为一张失败整批失败。
  // 收藏走 Immich 的批量接口（只送自己的）；已读按方案（local 写本地表；rating 写评分，只有自己的）。
  async function batch(v, { ids, fav, read, archived }) {
    if (archived !== undefined) restFeature(v, 'archiveWrite');
    const sc = scheme();
    const updated = new Set(); const skipped = new Map();
    const items = new Map();
    for (const id of ids) {
      try {
        const it = await visibleItem(v, id, { fresh: fav !== undefined || archived !== undefined });
        if (it.visibility === 'hidden') skipped.set(id, 'not_found');
        else if (archived !== undefined && it.ownerId !== v.me) skipped.set(id, 'not_owner');
        else items.set(id, it);
      } catch (err) {
        if (err instanceof MediaError && err.code === 'media_not_found') skipped.set(id, 'not_found'); else throw err;
      }
    }
    if (archived !== undefined && items.size) {
      await call(() => v.src.updateAssets(v.cred, [...items.keys()], { visibility: archived ? 'archive' : 'timeline' }), { viewer: v });
      for (const id of items.keys()) updated.add(id);
      clearCaches();
    }
    if (fav !== undefined) {
      const mine = []; const patch = new Map();
      for (const [id, it] of items) {
        const plan = sc.favPlan(it, fav);
        if (plan.ownerOnly && it.ownerId !== v.me) { skipped.set(id, 'not_owner'); items.delete(id); continue; }
        if (plan.patch) { const k = JSON.stringify(plan.patch); if (!patch.has(k)) patch.set(k, { body: plan.patch, ids: [] }); patch.get(k).ids.push(id); }
        mine.push(id);
      }
      for (const { body, ids: part } of patch.values()) {
        for (let i = 0; i < part.length; i += 500) {
          await call(() => v.src.updateAssets(v.cred, part.slice(i, i + 500), body), { viewer: v });
        }
      }
      for (const id of mine) { dropItem(v, id); updated.add(id); }
      if (patch.size) timelineCache.clear();
    }
    if (read !== undefined) {
      const localIds = []; const ratingIds = [];
      for (const [id, it] of items) {
        const plan = sc.readPlan(it, read);
        if (plan.ownerOnly && it.ownerId !== v.me) { skipped.set(id, 'not_owner'); continue; }
        if (plan.local !== undefined) localIds.push(id);
        if (plan.patch) ratingIds.push([id, plan.patch]);
        updated.add(id);
      }
      if (localIds.length) {
        if (read) store.mediaState.setReadMany(v.userId, STATE_SOURCE, localIds);
        else for (const id of localIds) store.mediaState.setRead(v.userId, STATE_SOURCE, id, false);
      }
      for (const [id, body] of ratingIds) { await call(() => v.src.updateAsset(v.cred, id, body), { viewer: v }); dropItem(v, id); }
      if (ratingIds.length) timelineCache.clear();
    }
    for (const id of skipped.keys()) updated.delete(id);
    return { updated: ids.filter((id) => updated.has(id)), skipped: ids.filter((id) => skipped.has(id)).map((id) => ({ id, reason: skipped.get(id) })) };
  }

  // ---- 套图（media/photo-sets.mjs 用的上下文；规则见 13 §2.3） ----
  // 只抽自己的库；归档、上锁、回收站的不抽。随机和惊喜的未读部分排除收藏、评分 5、保护名单（放宽档也不放宽）；混合不看评分。
  function setsCtx(userId) {
    const v = viewer(userId);
    if (!active()) throw new MediaError(404, 'photos_unavailable', '照片服务还没有设置');
    const sc = scheme();
    const protectedAmong = (ids) => store.photoProtect.among(STATE_SOURCE, v.serverId, ids);
    return {
      v,
      lib: { id: SETS_LIBRARY_ID, name: 'Immich', type: 'homevideos', locations: [] },
      key: { source: STATE_SOURCE, serverId: v.serverId, libraryId: SETS_LIBRARY_ID },
      stateSource: STATE_SOURCE,
      readMode: sc.name, // 'local' | 'rating'
      // 智能套图使用端上照片智能（iOS / Mac）的审美、清晰度和可用性结果。
      // 结果缺失时仍可组成套图，但缺失项只会落入随机层，不会被冒充成高分或低分。
      smartAvailable: true,
      // The local index may not contain an aesthetic result for any sampled
      // asset yet. photo-sets updates this after scoring and re-checks the
      // persisted index when the shelf is served from existing sets.
      smartQuality: null,
      filters: {
        fav: { ...sc.sampleFav(), want: 'fav' },
        unread: { ...sc.sampleNotFav(), want: 'unread', local: true },
        relaxed: { ...sc.sampleNotFav(), want: 'keepable', local: true },
        any: { want: 'any' },
      },
      sample: (filter, { excludeIds, limit }) => v.src.sampleItems(v.cred, { kinds: ['photo'], favorite: filter.favorite, rating: filter.rating, excludeIds, limit, ownOnly: true, liveOnly: filter.liveOnly === true }),
      // 来源筛不了的条件在这里滤：→ 留下的；被滤掉的记进 rejected（下一轮不再要）。
      accept(cands, filter, rejected) {
        const kept = visibleOnly(v, cands);
        if (kept.length !== cands.length) { for (const it of cands) if (!kept.includes(it)) rejected.add(it.id); cands = kept; }
        if (filter.want === 'any') return cands;
        if (filter.want === 'fav') return cands.filter((it) => sc.favOf(it));
        const guarded = protectedAmong(cands.map((it) => it.id));
        const reads = filter.want === 'unread' && sc.usesLocalReads ? store.mediaState.reads(userId, STATE_SOURCE, cands.map((it) => it.id)) : new Map();
        return cands.filter((it) => {
          const ok = !sc.favOf(it) && !isProtected(it, guarded) && !(filter.want === 'unread' && sc.readOf(it, reads));
          if (!ok) rejected.add(it.id);
          return ok;
        });
      },
      scoreItems: async (items) => {
        const intel = store.photoIntel?.getIntelForAssets?.(userId, items.map((it) => it.id)) ?? new Map();
        const clamp = (v) => Math.max(0, Math.min(1, v));
        const score = (it) => {
          const x = intel.get(it.id);
          // Apple's aesthetic score is the only ranking signal. utilityLike
          // marks tickets/receipts and must never make a photo look better.
          if (x?.aes == null || !Number.isFinite(Number(x.aes))) return null;
          return clamp((Number(x.aes) + 1) / 2);
        };
        return new Map(items.map((it) => [it.id, score(it)]));
      },
      favOf: (it) => sc.favOf(it),
      readsFor(items) {
        const reads = sc.usesLocalReads ? store.mediaState.reads(userId, STATE_SOURCE, items.map((it) => it.id)) : new Map();
        return new Map(items.map((it) => [it.id, sc.readOf(it, reads)]));
      },
      fetchMembers: async (ids) => {
        const res = await v.src.listItems(v.cred, { ids, kinds: ['photo'] });
        return res.items.filter((it) => !it.locked);
      },
      // 「标记为已读完」：local 方案写本地表；rating 方案把自己的、评分不到 3 的写成 3（别人的照片标不了，跳过）。
      async markRead(items) {
        if (sc.usesLocalReads) { store.mediaState.setReadMany(userId, STATE_SOURCE, items.map((it) => it.id)); return { ok: items.map((it) => it.id), gone: [], failed: [] }; }
        const todo = items.filter((it) => it.ownerId === v.me && sc.readPlan(it, true).patch).map((it) => it.id);
        try {
          for (let i = 0; i < todo.length; i += 500) await v.src.updateAssets(v.cred, todo.slice(i, i + 500), { rating: READ_RATING });
        } catch (err) {
          if (err instanceof SourceError && err.kind === 'unauthorized') throw err;
          return { ok: [], gone: [], failed: todo };
        }
        for (const id of todo) dropItem(v, id);
        return { ok: todo, gone: [], failed: [] };
      },
      forget: (id) => dropItem(v, id),
      call: (fn) => call(fn, { viewer: v }),
      // T-423：刷完一套后「删掉没收藏的」。能不能删 = 管理员开了回收站 + 这位成员的密钥有 asset.delete（和资料库整理同一套判断）；
      // 只进 Immich 回收站（force:false），保留天数读 Immich 的 /server/config.trashDays，读不到就是未知，不猜。
      trash: {
        can: () => features(userId).trash === true && canTrash(v),
        // 一张照片只归一类，优先级：不是自己的 > 发过动态的 > 收藏（含评分 5）；剩下的才能删。（发动态会把评分写成 5，先认「发过动态」更说得清为什么没删。）
        classify(items) {
          const ids = items.map((it) => it.id);
          const refs = store.photoProtect.referencedBy(STATE_SOURCE, v.serverId, ids);
          const committed = store.mediaRefs.referencedAmong(STATE_SOURCE, v.serverId, ids);
          const out = { del: [], keep: { foreign: 0, fav: 0, posted: 0 } };
          for (const it of items) {
            if (it.ownerId !== v.me) out.keep.foreign++;
            else if (refs.has(it.id) || committed.has(it.id)) out.keep.posted++;
            else if (sc.favOf(it)) out.keep.fav++;
            else out.del.push(it.id);
          }
          return out;
        },
        run: (ids) => trash(v, ids),
        async retentionDays() {
          try {
            const cfg = await call(() => v.src.serverConfig(v.cred), { viewer: v });
            return Number.isSafeInteger(cfg?.trashDays) && cfg.trashDays >= 0 ? cfg.trashDays : null;
          } catch { return null; }
        },
      },
    };
  }

  async function trash(v, ids, { cull = false } = {}) {
    if(!features().trash) throw ERR.featureUnavailable();
    if(!canTrash(v)) throw new MediaError(400,'immich_key_insufficient','Immich 密钥缺少删除权限，请重新绑定',undefined,{missing:['asset.delete']});
    const candidates=[],trashed=[],skipped=[];
    for(const id of ids) {
      let it;
      try {it=await visibleItem(v,id,{fresh:true});}
      catch(e) {if(e instanceof MediaError && e.code === 'media_not_found') {skipped.push({id,reason:'not_found'});continue;} throw e;}
      if(it.visibility === 'hidden') {skipped.push({id,reason:'not_found'});continue;}
      if(it.ownerId !== v.me) {skipped.push({id,reason:'not_owner'});continue;}
      if(cull && (it.kind !== 'photo' || it.user?.fav || it.rating === 5 || it.livePhotoVideoId || it.projectionType)) {skipped.push({id,reason:'protected'});continue;}
      candidates.push(id);
    }
    // 所有详情 await 完成后、提交上游前同步重查，不能跨异步读取持有旧快照。
    const refs=store.photoProtect.referencedBy(STATE_SOURCE,v.serverId,candidates);
    const committedRefs=store.mediaRefs.referencedAmong(STATE_SOURCE,v.serverId,candidates);
    for(const id of candidates) {
      if(refs.has(id) || committedRefs.has(id)) skipped.push({id,reason:'used_in_post'});
      else trashed.push(id);
    }
    skipped.sort((a,b)=>ids.indexOf(a.id)-ids.indexOf(b.id));
    if(trashed.length) {
      await call(()=>v.src.trashAssets(v.cred,trashed),{viewer:v});
      clearCaches();
    }
    return {trashed,skipped};
  }

  async function restore(v, ids) {
    if (!features().trash) throw ERR.featureUnavailable();
    if (!canTrash(v)) throw new MediaError(400, 'immich_key_insufficient', 'Immich 密钥缺少删除权限，请重新绑定', undefined, { missing: ['asset.delete'] });
    const restored = [];
    const skipped = [];
    for (const id of ids) {
      const it = await item(v, id, { fresh: true });
      if (!it || !it.trashed || it.ownerId !== v.me) skipped.push({ id, reason: 'not_found' });
      else restored.push(id);
    }
    if (restored.length) {
      await call(() => v.src.restoreAssets(v.cred, restored), { viewer: v });
      clearCaches();
    }
    return { restored, skipped };
  }

  async function folderCovers(v, rawPath) {
    const size = Math.min(4 + pairMonths(v).size * 4, 100);
    const items = await indexCache.wrap(`folder-cover|${v.key}|${rawPath}|${size}`,async()=>{
      const result=await call(()=>v.src.metadataSearch(v.cred,{filter:{originalPath:{startsWith:rawPath+'/'},visibility:{eq:'timeline'},trashedAt:{eq:null}},size,orderBy:{field:'fileCreatedAt',direction:'desc'}}),{viewer:v});
      return result.items.filter(it=>it.visibility==='timeline');
    });
    return visibleOnly(v, await filterRowsForAccess(v, items)).slice(0, 4).map(it=>thumbUrl(it.id,it.thumbhash,it.revision));
  }

  async function folderIndex(v) {
    return indexCache.wrap(`folders|${v.key}`,async()=>{
      const paths=await call(()=>v.src.folderPaths(v.cred),{viewer:v});
      const tree=new Map([['',{raw:null,children:new Set()}]]);
      for(const raw of paths) {
        const segs=raw.split('/').filter(Boolean);let parent='';
        for(let i=0;i<segs.length;i++) {
          const path=segs.slice(0,i+1).join('/');
          if(!tree.has(path)) tree.set(path,{raw:(raw.startsWith('/')?'/':'')+path,children:new Set()});
          tree.get(parent).children.add(path);parent=path;
        }
      }
      return tree;
    });
  }

  return {
    ERR, trash, restore, folderIndex, folderCovers, visibleOnly, binding, immichConfig, sourceFor, testConnection, connect, disconnect, photosSetting, setPhotosSource, active, adminView,
    shareLinksConfig, setShareLinksConfig, sharedLinksEnabled, listSharedLinks, createSharedLink, updateSharedLink, deleteSharedLink,
    viewer, call, features, people, getPerson, personDetail, personThumb, patchPerson, faces, ocr, markers, scheme, item, visibleItem, analysisAssetsPage, analysisImage, albumVisibleRows, canViewAsset, filterVisibleAssets, filterVisibleAssetsAsync, graphFaceAllowed, dropItem, gridItems,
    timeline, bucket, bucketPage, grid, detail, image, video, videoHls, live, similar, searchPlaces, downloadInfo, downloadArchive, setProfileImage,
    updateMetadata, batchMetadata, setFav, setRead, batch, setsCtx, clearCaches,
    archive, setArchive, getStack, changeStack, searchLanding,
  };
}
