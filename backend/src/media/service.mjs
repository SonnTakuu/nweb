// 媒体来源的中枢：实例配置（管理员设置）、用户绑定、「谁在看」、库的可见性、越权检查、缓存、已读存哪里。
// 路由层（routes/media*.mjs、photos.mjs、videos.mjs）只经过这里拿凭据和做检查；只有适配器（emby.mjs）认识 Emby 接口。
// 设计见 03-媒体来源.md。

import { createHash } from 'node:crypto';
import { encrypt, decrypt } from '../crypto.mjs';
import { AppError } from '../errors.mjs';
import { createEmbySource } from './emby.mjs';
import { SourceError, PHOTO_LIBRARY_TYPES, VIDEO_LIBRARY_TYPES } from './source.mjs';
import { createTtlCache, createLimiter } from './util.mjs';
import { createNetGuard, UrlRejected } from './net-guard.mjs';
import {
  BifFormatError, TRICKPLAY_CACHE_MAX, TRICKPLAY_CACHE_MAX_BYTES, TRICKPLAY_CACHE_TTL_MS,
  TRICKPLAY_MAX_BIF_BYTES, TRICKPLAY_WIDTH, emptyTrickplay, parseBif,
} from './trickplay.mjs';

async function cancelResponseBody(response) {
  try { await response.body?.cancel(); } catch {}
}

// 读取 BIF 时先看 Content-Length，再对 chunked 响应做累计上限；超过上限必须取消
// Response body，让 emby.streamLimiter 及时释放，而不是只抛错离开。
export async function readBoundedBif(response, maxBytes = TRICKPLAY_MAX_BIF_BYTES) {
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) {
    await cancelResponseBody(response);
    throw new BifFormatError('BIF body is too large');
  }
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new BifFormatError('BIF body is too large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

export const KEYS = Object.freeze({
  emby: 'media.emby',
  photos: 'media.photos',
  videos: 'media.videos',
});
// 旧键 media.options（{guestViaService}）不再读：产品决定 把「未绑定经服务账号只读」改成了「按库标 public、只给未登录的访客」。
const SERVICE_AAD = 'instance:media.emby';
const bindingAad = (userId) => `emby:${userId}`;

// 给路由层的错误：status + 稳定的 code + 给人看的中文短句（前端以 code 为准）。
// 继承 AppError：漏在 handle() 外面时，server.mjs 的 onError 也按同样的形状输出。
export class MediaError extends AppError {}

const ERR = {
  notConfigured: () => new MediaError(503, 'media_not_configured', '管理员还没有设置媒体来源'),
  notBound: () => new MediaError(403, 'emby_not_bound', '请先在设置里绑定你的 Emby 账号'),
  // 公开只读入口带着有效登录会话来：登录用户必须绑定自己的 Emby 账号（Owner 定的规则，不是疏漏）。
  loggedIn: () => new MediaError(403, 'emby_not_bound', '已登录的用户请在设置里绑定自己的 Emby 账号后使用照片和视频；公开只读入口只给未登录的访客'),
  expired: () => new MediaError(403, 'emby_not_bound', 'Emby 登录已失效，请在设置里重新绑定 Emby 账号'),
  serviceAuth: () => new MediaError(502, 'media_service_auth', 'Emby 服务账号失效了，请管理员在设置里重新连接 Emby'),
  forbidden: () => new MediaError(403, 'media_forbidden', '你没有权限看这个内容'),
  notFound: () => new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它'),
  busy: () => new MediaError(503, 'media_busy', '媒体服务正忙，请稍后再试'),
  unavailable: () => new MediaError(502, 'emby_unavailable', '暂时连不上 Emby，请稍后再试'),
  upstream: () => new MediaError(502, 'emby_error', 'Emby 出错了，请稍后再试'),
};


/**
 * @param {object} o
 * @param {object} o.store         store/index.mjs：用 instanceSettings、embyBindings、mediaState（媒体相关的 SQL 都在这三个 store 模块里）
 * @param {object} o.config        loadConfig() 的结果（用 secretKey、publicOrigin、media.readState）
 * userId 一律是 NWeb 自己库里的 user.id（c.get('userId')），不涉及 Memos 令牌。
 * @param {object} [o.guard]       net-guard（单测注入允许回环的版本）
 * @param {Function} [o.fetchImpl] 调 Emby 用的 fetch（单测可注入）
 */
export const FOLDER_TOP = ['auto', 'merged', 'split'];
export function createMediaService({ store, config, guard, fetchImpl = fetch, now = () => Date.now() }) {
  const instance = store.instanceSettings;
  const bindings = store.embyBindings;
  const mediaState = store.mediaState;
  const selfHost = (() => { try { return new URL(config.publicOrigin).hostname; } catch { return null; } })();
  const netGuard = guard ?? createNetGuard({ selfHosts: selfHost ? [selfHost] : [] });
  const currentReadState = () => config.media?.readState ?? 'emby'; // 0.6.6：实例设置 readState 运行中可改，每次现读
  const limiter = createLimiter({ max: 16, queueMax: 300 });
  const streamLimiter = createLimiter({ max: 48, queueMax: 300, waitMs: 10_000 });

  // 缓存（进程内，60 秒；越权检查的正结果 10 分钟）。管理员改配置时全部清空。
  const libCache = createTtlCache({ max: 500, ttlMs: 60_000, now });
  const browseCache = createTtlCache({ max: 5000, ttlMs: 60_000, now });
  const accessCache = createTtlCache({ max: 50_000, ttlMs: 10 * 60_000, now });
  // Parsed BIFs are scoped by the Emby identity in the key. 512 entries,
  // 64 MiB total (32 MiB per BIF) and ten minutes keep drag previews bounded
  // without allowing one member's frames to become another member's cache hit.
  const trickplayCache = createTtlCache({
    max: TRICKPLAY_CACHE_MAX, maxBytes: TRICKPLAY_CACHE_MAX_BYTES, sizeOf: (value) => value?.cacheBytes ?? 0,
    ttlMs: TRICKPLAY_CACHE_TTL_MS, now,
  });
  const sourceCache = new Map();
  function clearCaches() { libCache.clear(); browseCache.clear(); accessCache.clear(); trickplayCache.clear(); }

  // DeviceId：每个 NWeb 身份固定一个（Emby 后台的「设备」列表里能认出来），由密钥派生，不含秘密本身。
  const deviceSalt = createHash('sha256').update(config.secretKey).update('nweb-emby-device').digest('hex').slice(0, 12);
  const deviceIdFor = (who) => `nweb-${deviceSalt}-${who}`;

  // ---- 实例配置 ----
  function embyConfig() {
    const row = instance.get(KEYS.emby);
    if (!row?.value?.url) return null;
    return { ...row.value, updatedAt: row.updatedAt };
  }
  // 库选择里记着选的时候的服务器 ID：管理员断开后换了一台 Emby 再连，旧的库 ID 自动作废（不会指到新服务器上的别的库）。
  const sameServer = (v) => {
    const emby = embyConfig();
    return !v.serverId || !emby || v.serverId === emby.serverId;
  };
  // 照片的来源（Immich 接入，13 §3）：'emby' | 'immich' | null。只看管理员存的选择，不判断那个来源现在通不通。
  // Immich 那一半（连接、绑定、时间线…）在 immich-service.mjs，由 server.mjs 挂成 media.immich；这里只需要知道「照片归不归 Emby 管」。
  function photosSource() {
    const s = instance.get(KEYS.photos)?.value?.source;
    return s === 'emby' || s === 'immich' ? s : null;
  }
  // public：未登录的访客能否只读浏览这个库（默认 false，管理员按库打开）。
  function photosConfig() {
    const v = instance.get(KEYS.photos)?.value;
    return v && v.source === 'emby' && typeof v.libraryId === 'string' && sameServer(v) ? { ...v, public: v.public === true, folderTop: FOLDER_TOP.includes(v.folderTop) ? v.folderTop : 'auto' } : null;
  }
  function videosConfig() {
    const v = instance.get(KEYS.videos)?.value;
    if (!v || v.source !== 'emby' || !Array.isArray(v.libraries) || !sameServer(v)) return { source: 'emby', libraries: [] };
    return {
      source: 'emby',
      libraries: [...v.libraries].filter((l) => typeof l?.id === 'string').sort((a, b) => a.order - b.order)
        .map((l) => ({ id: l.id, order: l.order, public: l.public === true })),
    };
  }
  // 给 /api/config 的 publicMedia：未登录时有没有东西可看（只看配置和服务令牌能否解密，不连 Emby）。
  function publicAvailability() {
    const emby = embyConfig();
    if (!emby || !serviceCred(emby)) return { photos: false, videos: false };
    return { photos: photosConfig()?.public === true, videos: videosConfig().libraries.some((l) => l.public) };
  }

  function sourceFor(url) {
    let s = sourceCache.get(url);
    if (!s) {
      s = createEmbySource({ baseUrl: url, guard: netGuard, fetchImpl, limiter, streamLimiter, defaultDeviceId: deviceIdFor('svc') });
      sourceCache.clear(); // 同一时间只有一个 Emby 地址
      sourceCache.set(url, s);
    }
    return s;
  }

  function serviceCred(emby) {
    if (!emby?.serviceTokenEnc) return null;
    try {
      return { userId: emby.serviceUserId, token: decrypt(config.secretKey, emby.serviceTokenEnc, SERVICE_AAD), deviceId: deviceIdFor('svc') };
    } catch {
      return null;
    }
  }

  // ---- 管理员：连接 Emby ----
  // 只存加密后的令牌，不存密码；密码只透传给 AuthenticateByName。
  async function connectEmby({ url, username, password }, adminId) {
    let base;
    try {
      base = await netGuard.check(url);
    } catch (err) {
      if (err instanceof UrlRejected) throw new MediaError(400, 'bad_media_url', urlRejectMessage(err.reason));
      throw err;
    }
    const src = sourceFor(base);
    let info, auth;
    try {
      info = await src.probe();
      auth = await src.authenticate(username, password, deviceIdFor('svc'));
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'bad_credentials') throw new MediaError(400, 'emby_bad_credentials', 'Emby 用户名或密码不对');
      if (err instanceof SourceError && err.kind === 'url_rejected') throw new MediaError(400, 'bad_media_url', urlRejectMessage(err.reason));
      throw new MediaError(502, 'emby_unreachable', '连不上这个 Emby 地址，请检查地址和网络（NWeb 容器要能访问它）');
    }
    if (auth.isAdmin === false) {
      try { await src.logout({ userId: auth.userId, token: auth.token, deviceId: deviceIdFor('svc') }); } catch {}
      throw new MediaError(400, 'emby_not_admin', '这个 Emby 账号不是管理员，请换一个 Emby 管理账号');
    }
    const prev = embyConfig();
    const serverId = info.serverId || auth.serverId || '';
    // 换了服务器：旧服务令牌尽量吊销；库 ID 在新服务器上没有意义，照片和视频的库选择清空。
    if (prev) {
      const oldCred = serviceCred(prev);
      if (oldCred && prev.url) { try { await sourceFor(prev.url).logout(oldCred); } catch {} sourceFor(base); }
      // 照片来源选的是 Immich 时（media.photos.source = 'immich'），照片的选择不归 Emby 管，不动。
      if (prev.serverId && prev.serverId !== serverId) { if (photosSource() !== 'immich') instance.remove(KEYS.photos); instance.remove(KEYS.videos); }
    }
    instance.set(KEYS.emby, {
      url: base,
      serviceUser: auth.userName,
      serviceUserId: auth.userId,
      serviceTokenEnc: encrypt(config.secretKey, auth.token, SERVICE_AAD),
      serverId,
      serverName: info.serverName,
      version: info.version,
    }, adminId);
    clearCaches();
    return embyConfig();
  }

  // 断开（0.6.3）：服务令牌尽量吊销；连同照片库 / 视频库的选择（含各库的「免登录只读」标记）和所有用户的 Emby 绑定一起清掉——
  // 服务器都没了，留着只会在重新连接（哪怕是同一台）时冒出旧状态。重新连接后是干净状态：没选库、没人绑定。
  // 用户令牌不逐个去 Emby 吊销（服务器可能已经不在了）；本地已读（NWEB_READ_STATE=local）和套图不动（按库 / 条目 ID 记，换了库自然不出现）。
  async function disconnectEmby() {
    const prev = embyConfig();
    if (prev) {
      const cred = serviceCred(prev);
      if (cred) { try { await sourceFor(prev.url).logout(cred); } catch {} }
    }
    instance.remove(KEYS.emby);
    if (photosSource() !== 'immich') instance.remove(KEYS.photos); // 照片来源是 Immich 时不归 Emby 管
    instance.remove(KEYS.videos);
    const unbound = bindings.removeAll();
    clearCaches();
    return { unbound };
  }

  // 管理员设置页用：带令牌连一次，看服务账号还能不能用。
  async function serviceStatus() {
    const emby = embyConfig();
    if (!emby) return { connected: false };
    const cred = serviceCred(emby);
    if (!cred) return { connected: false };
    try {
      const info = await sourceFor(emby.url).serverInfo(cred);
      return { connected: true, serverName: info.serverName || emby.serverName, version: info.version || emby.version };
    } catch {
      return { connected: false };
    }
  }

  function requireService() {
    const emby = embyConfig();
    if (!emby) throw ERR.notConfigured();
    const cred = serviceCred(emby);
    if (!cred) throw ERR.serviceAuth();
    return { emby, cred, src: sourceFor(emby.url) };
  }

  // 全部库（服务账号），60 秒缓存。
  async function allLibraries() {
    const { emby, cred, src } = requireService();
    return libCache.wrap(`all|${emby.serverId}`, () => call(() => src.allLibraries(cred), { service: true }));
  }

  // folderTop：照片「文件夹」视图的顶层怎么显示：auto＝跟随 Emby 库上的「合并顶级文件夹」，merged＝合并，split＝每个库路径各是一个顶层文件夹。只是我们这边的显示，不改 Emby。
  function setPhotos(libraryId, libs, adminId, { public: isPublic = false, folderTop } = {}) {
    if (libraryId === null) { instance.remove(KEYS.photos); clearCaches(); return null; }
    const lib = libs.find((l) => l.id === libraryId);
    if (!lib) throw new MediaError(400, 'library_not_found', '没有这个库');
    if (!PHOTO_LIBRARY_TYPES.includes(lib.type)) throw new MediaError(400, 'bad_library_type', '照片只能选「家庭照片与视频」类型的库');
    const prev = photosConfig();
    const ft = folderTop === undefined ? (prev?.libraryId === libraryId ? prev.folderTop : 'auto') : folderTop;
    instance.set(KEYS.photos, { source: 'emby', libraryId, public: isPublic === true, folderTop: ft, serverId: embyConfig()?.serverId ?? null }, adminId);
    clearCaches();
    return lib;
  }

  // entries：[{ id, public }]，顺序即分栏顺序。
  function setVideos(entries, libs, adminId) {
    const seen = new Set();
    for (const { id } of entries) {
      if (seen.has(id)) throw new MediaError(400, 'bad_request', '同一个库不能选两次');
      seen.add(id);
      const lib = libs.find((l) => l.id === id);
      if (!lib) throw new MediaError(400, 'library_not_found', '没有这个库');
      if (!VIDEO_LIBRARY_TYPES.includes(lib.type)) throw new MediaError(400, 'bad_library_type', '视频只能选影片、剧集、混合内容或家庭照片与视频类型的库');
    }
    instance.set(KEYS.videos, {
      source: 'emby', serverId: embyConfig()?.serverId ?? null,
      libraries: entries.map((e, order) => ({ id: e.id, order, public: e.public === true })),
    }, adminId);
    // 公开标记变了：越权缓存、浏览缓存全部清空，取消 public 立即生效（不等 10 分钟）。
    clearCaches();
  }

  // ---- 用户绑定 ----
  // 有效绑定：服务器 ID 和当前配置一致、令牌解得开。
  function binding(userId) {
    const emby = embyConfig();
    const row = bindings.get(userId);
    if (!emby || !row || row.serverId !== emby.serverId) return null;
    try {
      return {
        embyUserId: row.embyUserId, embyUserName: row.embyUserName,
        cred: { userId: row.embyUserId, token: decrypt(config.secretKey, row.tokenEnc, bindingAad(userId)), deviceId: deviceIdFor(`u${userId}`) },
      };
    } catch {
      return null;
    }
  }

  async function bind(userId, username, password) {
    const emby = embyConfig();
    if (!emby) throw ERR.notConfigured();
    const src = sourceFor(emby.url);
    let auth;
    try {
      auth = await src.authenticate(username, password, deviceIdFor(`u${userId}`));
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'bad_credentials') throw new MediaError(400, 'emby_bad_credentials', 'Emby 用户名或密码不对');
      throw err instanceof SourceError ? mapSourceError(err, {}) : err;
    }
    bindings.put(userId, {
      serverId: emby.serverId, embyUserId: auth.userId, embyUserName: auth.userName,
      tokenEnc: encrypt(config.secretKey, auth.token, bindingAad(userId)),
    });
    dropUserCaches(userId);
    return { embyUserName: auth.userName };
  }

  function removeBindingRow(userId) {
    bindings.remove(userId);
    dropUserCaches(userId);
  }

  async function unbind(userId) {
    const b = binding(userId);
    const emby = embyConfig();
    if (b && emby) { try { await sourceFor(emby.url).logout(b.cred); } catch {} }
    removeBindingRow(userId);
  }

  // 绑定变了（换了 Emby 账号，权限可能不同）：这个人的库可见性和越权检查结果都要重查。
  // 越权缓存和浏览缓存按前缀删不方便，绑定变化很少，整个清掉。
  // 0.6.29 起缓存键里本来就带着 Emby 身份（见 viewer 的 key），这里清掉只是为了不留无用条目。
  function dropUserCaches(userId) {
    libCache.clear();
    accessCache.clear();
    browseCache.clear();
  }

  // ---- 谁在看 ----
  // viewer = { userId, key, cred, src, bound, guest, public }。只有两种（产品决定 定）：
  //   已登录且已绑定：用自己的 Emby 身份（已读、收藏、进度都记在自己名下）；能看的库 = 管理员激活的 ∩ 他在 Emby 里有权限的。
  //   已登录未绑定：一律 emby_not_bound（不走服务账号，public 库也不给）。
  //   匿名（未登录）：publicViewer()，服务账号只读，只能看标了 public 的库；不显示、不记录已读/收藏/进度。
  function viewer(userId) {
    const emby = embyConfig();
    if (!emby) throw ERR.notConfigured();
    const src = sourceFor(emby.url);
    const b = binding(userId);
    // key：所有按人缓存的东西（库可见性、越权检查、浏览、播放详情、推荐）都用它。带上服务器和 Emby 账号（0.6.29）：
    // 换绑到另一个 Emby 账号、换了服务器，旧身份算出来的缓存自然一条都对不上，不靠逐个清。
    if (b) return { userId, key: `u${userId}:${emby.serverId}:${b.embyUserId}`, cred: b.cred, src, bound: true, guest: false, public: false };
    throw ERR.notBound();
  }

  function publicViewer() {
    const emby = embyConfig();
    if (!emby) throw ERR.notConfigured();
    const cred = serviceCred(emby);
    if (!cred) throw ERR.serviceAuth();
    // key 'public'：缓存（越权检查、浏览、播放详情）和登录用户的分开。
    return { userId: null, key: 'public', cred, src: sourceFor(emby.url), bound: false, guest: true, public: true };
  }

  // 统一调用：把 SourceError 转成 MediaError；该用户的 Emby 令牌失效（401）时删掉绑定，让他重新绑定。
  async function call(fn, { viewer: v, service = false } = {}) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof SourceError)) throw err;
      throw mapSourceError(err, { viewer: v, service });
    }
  }

  function mapSourceError(err, { viewer: v, service }) {
    if (err.kind === 'unauthorized') {
      if (v?.bound) { removeBindingRow(v.userId); return ERR.expired(); }
      if (service || v?.guest) return ERR.serviceAuth();
      return ERR.notBound();
    }
    if (err.kind === 'forbidden') return ERR.forbidden();
    if (err.kind === 'not_found') return ERR.notFound();
    if (err.kind === 'busy') return ERR.busy();
    if (err.kind === 'unavailable' || err.kind === 'url_rejected') return ERR.unavailable();
    return ERR.upstream();
  }

  // 该用户在 Emby 里能看的库 ID（库的可见性以 Emby 权限为准）。60 秒缓存。
  async function visibleLibraryIds(v) {
    return libCache.wrap(`views|${v.key}`, async () => {
      const libs = await call(() => v.src.userLibraries(v.cred), { viewer: v });
      return new Set(libs.map((l) => l.id));
    });
  }

  // 库的名字和类型：从服务账号的全部库里取（用户的 Views 可能不带 CollectionType 的全部信息）。
  // 服务账号暂时取不到时，退回该用户自己的 Views。
  async function libraryInfo(v) {
    try {
      const libs = await allLibraries();
      return new Map(libs.map((l) => [l.id, l]));
    } catch (err) {
      if (!v) throw err;
      const libs = await libCache.wrap(`viewsfull|${v.key}`, () => call(() => v.src.userLibraries(v.cred), { viewer: v }));
      return new Map(libs.map((l) => [l.id, l]));
    }
  }

  // 照片库：管理员选了、而且该用户看得到 → { id, name, type }；否则 null。
  async function photoLibrary(v) {
    const p = photosConfig();
    if (!p) return null;
    if (v.public && !p.public) return null;
    const visible = await visibleLibraryIds(v);
    if (!visible.has(p.libraryId)) return null;
    const info = (await libraryInfo(v)).get(p.libraryId);
    const top = p.folderTop === 'merged' ? true : p.folderTop === 'split' ? false : info?.mergeTop !== false;
    return { id: p.libraryId, name: info?.name ?? '', type: info?.type ?? 'homevideos', locations: info?.locations ?? [], mergeTop: top };
  }

  // 视频库：管理员激活的、按管理员排的顺序，只留该用户看得到的。
  async function videoLibraries(v) {
    const cfg = videosConfig();
    const active = v.public ? cfg.libraries.filter((l) => l.public) : cfg.libraries;
    if (active.length === 0) return [];
    const visible = await visibleLibraryIds(v);
    const info = await libraryInfo(v);
    return active.filter((l) => visible.has(l.id)).map((l) => {
      const i = info.get(l.id);
      return { id: l.id, name: i?.name ?? '', type: i?.type ?? 'mixed' };
    });
  }

  // ---- 越权检查 ----
  // 条目 ID 是浏览器传来的，必须确认它属于「管理员激活、且该用户看得到」的某个库，才代理图片、流、详情。
  // 做法：先查缓存（列表接口返回条目时顺手记下「条目 → 库」）；没有再对每个候选库问一次
  //   /Users/{uid}/Items?ParentId=<库>&Recursive=true&Ids=<条目>&Limit=1
  // 用的是该用户自己的令牌，所以 Emby 自己的权限也会再判断一次。正结果缓存 10 分钟，负结果 60 秒。
  // 代价：缓存没命中时，每个候选库一次请求（候选库通常 1–5 个）。见 03-媒体来源.md 第 6 节。
  function remember(v, items, libId) {
    for (const it of items) if (it?.id) accessCache.set(`${v.key}|${it.id}`, libId);
  }

  async function libraryOf(v, itemId, libIds) {
    const key = `${v.key}|${itemId}`;
    const hit = accessCache.get(key);
    if (hit !== undefined) return hit && libIds.includes(hit) ? hit : null;
    for (const libId of libIds) {
      const r = await call(() => v.src.listItems(v.cred, { parentId: libId, recursive: true, ids: [itemId], limit: 1, sort: 'name' }), { viewer: v });
      if (r.items.some((it) => it.id === itemId)) {
        accessCache.set(key, libId);
        return libId;
      }
    }
    accessCache.set(key, null, 60_000);
    return null;
  }

  // 一批条目里，当前身份现在打得开的（属于 libIds 里的某个库，且 Emby 用他自己的令牌能列出来）。推荐类列表出结果前用它逐条核对（0.6.29）。
  // 先看越权缓存（同一身份列表时顺手记下的，10 分钟）；没命中的按库批量问一次 /Users/{uid}/Items?ParentId=<库>&Recursive=true&Ids=…。
  async function playableIds(v, ids, libIds) {
    const out = new Set();
    let miss = [];
    for (const id of new Set(ids)) {
      const hit = accessCache.get(`${v.key}|${id}`);
      if (hit === undefined) miss.push(id);
      else if (hit && libIds.includes(hit)) out.add(id);
    }
    for (const libId of libIds) {
      if (!miss.length) break;
      const found = new Set();
      for (let i = 0; i < miss.length; i += 50) {
        const chunk = miss.slice(i, i + 50);
        const r = await call(() => v.src.listItems(v.cred, { parentId: libId, recursive: true, ids: chunk, limit: chunk.length, sort: 'name' }), { viewer: v });
        for (const it of r.items) if (chunk.includes(it.id)) { found.add(it.id); accessCache.set(`${v.key}|${it.id}`, libId); out.add(it.id); }
      }
      miss = miss.filter((id) => !found.has(id));
    }
    for (const id of miss) accessCache.set(`${v.key}|${id}`, null, 60_000);
    return out;
  }

  async function trickplay(v, itemId, { width = TRICKPLAY_WIDTH } = {}) {
    const emby = embyConfig();
    const serverKey = `${emby?.serverId || 'emby'}|${emby?.url || ''}`;
    const key = `${serverKey}|${itemId}|${width}`;
    return trickplayCache.wrap(key, async () => {
      try {
        const response = await call(() => v.src.fetchTrickplay(v.cred, itemId, { width }), { viewer: v });
        try {
          const bytes = await readBoundedBif(response);
          return parseBif(bytes, { fallbackWidth: width });
        } catch (err) {
          if (err instanceof BifFormatError) throw new MediaError(502, 'emby_error', 'Emby 返回的缩略图索引看不懂');
          if (err instanceof MediaError) throw err;
          throw new MediaError(502, 'emby_error', 'Emby 返回的缩略图索引读不出来');
        }
      } catch (err) {
        // Some Emby versions return 404 instead of the 200/count=0 response
        // seen on 4.10.2. A missing BIF is a normal "not available" state,
        // but a permission/credential error must still reach the caller.
        if (err instanceof MediaError && err.code === 'media_not_found') return emptyTrickplay({ width });
        throw err;
      }
    }, TRICKPLAY_CACHE_TTL_MS);
  }

  // ---- 上游视频流和转码（0.6.29 videofix 第三轮）----
  // 不管前端 / 系统播放器怎么请求，NWEB 自己保证不在 Emby 上留下没人看的东西：
  //   STREAMS_PER_VIEWER = 4：同一个人同时开着的直通流。iOS 的播放器播一个视频通常同时开 1–3 条 Range 请求（探头、正文、读文件尾的索引），
  //     4 条够播一个视频；第 5 条进来时把这个人最早的那条断掉（翻走后没拆掉的旧视频）。只是每人一个小数组，没有计时器。
  //   每人同一时间只留一个 Emby 转码（HLS）：人一次只看一个视频；新的一个起播前，先停掉他上一个。
  //   停掉的会话：记在一个固定长度的名单里（最近 STOPPED_KEEP 个 PlaySessionId），之后再来要它的分片直接回 404，
  //     不转给 Emby（Emby 收到已停会话的分片请求会重新起转码）。
  // 停转码用 DELETE /Videos/ActiveEncodings?DeviceId=&PlaySessionId=（Emby 官方 HLS 文档：播放结束后要调它，否则转码不停，
  // https://dev.emby.media/doc/restapi/Http-Live-Streaming.html；文档只写了 DeviceId）。【未验证】带 PlaySessionId 是否只停这一个会话；
  // 不认的话会停掉这个人的全部转码，和「每人一个」的规则一致。
  const STREAMS_PER_VIEWER = 4;
  const STOPPED_KEEP = 500;
  const streamsByViewer = new Map(); // v.key → [AbortController]
  function streamSlot(v) {
    const list = streamsByViewer.get(v.key) ?? [];
    streamsByViewer.set(v.key, list);
    while (list.length >= STREAMS_PER_VIEWER) list.shift().abort();
    const ctl = new AbortController();
    list.push(ctl);
    return {
      signal: ctl.signal,
      done() {
        const i = list.indexOf(ctl);
        if (i >= 0) list.splice(i, 1);
        if (!list.length && streamsByViewer.get(v.key) === list) streamsByViewer.delete(v.key);
      },
    };
  }
  const currentHls = new Map(); // v.key → { ps, itemId, cred, src }：这个人现在这一个转码
  const stopped = [];           // 最近停掉的 PlaySessionId（固定长度，最旧的先出）
  async function stopHls(key) {
    const cur = currentHls.get(key);
    if (!cur) return 0;
    currentHls.delete(key);
    stopped.push(cur.ps);
    if (stopped.length > STOPPED_KEEP) stopped.shift();
    try { await cur.src.stopTranscoding(cur.cred, { playSessionId: cur.ps }); } catch {}
    return 1;
  }
  const hlsSessions = {
    // 起新转码之前：停掉这个人现在的那个。
    begin: (v) => stopHls(v.key),
    note(v, itemId, ps) { if (ps) currentHls.set(v.key, { ps, itemId, cred: v.cred, src: v.src }); },
    // 分片 / 子列表请求：已经停掉的会话 → false（调用方回 404）。
    alive: (ps) => !ps || !stopped.includes(ps),
    // 离开（前端 DELETE …/hls、播完）：这个人在这个条目上的转码停掉。返回停了几个（0 或 1）。
    end(v, itemId) {
      const cur = currentHls.get(v.key);
      return cur && cur.itemId === itemId ? stopHls(v.key) : Promise.resolve(0);
    },
  };

  // ---- 已读 ----
  // emby：Emby 的 Played；local：nweb_media_state；off：恒为 false，写接口 404。guest 一律不显示、不记录。
  // mode 不传 = 照 NWEB_READ_STATE（照片模块）；视频模块传 'emby'（视频的「已看」一律用 Emby 自己的记录）。
  function readsFor(v, items, mode = currentReadState()) {
    const out = new Map();
    if (v.guest || mode === 'off') { for (const it of items) out.set(it.id, false); return out; }
    if (mode === 'emby') { for (const it of items) out.set(it.id, it.user.played); return out; }
    const ids = items.map((it) => it.id);
    const stored = mediaState.reads(v.userId, 'emby', ids);
    for (const id of ids) out.set(id, stored.get(id) ?? false);
    return out;
  }

  async function setRead(v, itemId, read, mode = currentReadState()) {
    if (v.guest) throw ERR.notBound();
    if (mode === 'off') throw new MediaError(404, 'read_state_off', '已读功能没有打开');
    if (mode === 'local') {
      mediaState.setRead(v.userId, 'emby', itemId, read);
      return read;
    }
    const st = await call(() => v.src.setPlayed(v.cred, itemId, read), { viewer: v });
    return st.played;
  }

  async function setFav(v, itemId, fav) {
    if (v.guest) throw ERR.notBound();
    const st = await call(() => v.src.setFavorite(v.cred, itemId, fav), { viewer: v });
    return st.fav;
  }

  // guest 看到的用户数据一律清零（不把服务账号自己的已读、收藏、进度给别人看）。
  function userView(v, it) {
    if (v.guest) return { played: false, fav: false, positionSec: 0, playedPct: null };
    return it.user;
  }

  return {
    KEYS, get readState() { return currentReadState(); }, deviceIdFor, ERR,
    embyConfig, photosConfig, photosSource, videosConfig, publicAvailability,
    net: { guard: netGuard, fetchImpl, limiter, streamLimiter }, // Immich 那一半共用同一套地址守卫和并发上限
    connectEmby, disconnectEmby, serviceStatus, requireService, allLibraries, setPhotos, setVideos,
    binding, bind, unbind,
    viewer, publicViewer, call, visibleLibraryIds, photoLibrary, videoLibraries,
    remember, libraryOf, playableIds, trickplay, readsFor, setRead, setFav, userView,
    browseCache, clearCaches, streamSlot, hlsSessions,
  };
}

export function urlRejectMessage(reason) {
  const map = {
    protocol: '地址只能以 http:// 或 https:// 开头',
    credentials: '地址里不能带用户名和密码',
    query: '地址里不能带 ? 或 # 后面的部分',
    loopback: '不能指向 NWeb 自己（localhost、127.0.0.1 等回环地址）',
    self: '不能指向 NWeb 自己的域名',
    unspecified: '不能用 0.0.0.0 或 :: 这样的地址',
    metadata: '不能指向云主机的元数据地址（169.254.x.x 等）',
    multicast: '不能用组播或广播地址',
    dns: '解析不了这个主机名',
  };
  return map[reason] ?? '这个地址写法不对';
}
