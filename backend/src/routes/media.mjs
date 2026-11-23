// 媒体来源的管理员设置、前端用的媒体配置、Emby 账号绑定（03-媒体来源.md 第 5.1–5.2 节）。
//
// 管理员（非管理员 403）：
//   GET    /api/admin/media                    当前配置；令牌不回显，只给 connected、服务器名、版本
//   PUT    /api/admin/media/emby               {url, username, password} 连通并保存（密码只透传给 Emby，换成令牌后加密保存）
//   DELETE /api/admin/media/emby
//   GET    /api/admin/media/emby/libraries     全部库：{id, name, type, cover}；不做条目计数
//   GET    /api/admin/media/emby/libraries/:id/image   库封面（管理员用服务账号取）
//   PUT    /api/admin/media/photos             {libraryId | null, public?}（public：未登录访客可只读浏览，默认 false）
//   PUT    /api/admin/media/videos             {libraries: [{id, public?} | id, …]}（顺序即分栏顺序）
//   （旧的 PUT /api/admin/media/options {guestViaService} 已删除：改成按库的 public 标记）
// 用户（需登录）：
//   GET    /api/media/config                   {photos:{enabled, libraryName}|null, videos:{libraries:[{id,name,type}]}, bound, canBrowse}
//   GET/PUT/DELETE /api/emby/binding           绑定自己的 Emby 账号（PUT {username, password}）
// 匿名（未登录；带有效登录会话时 403 emby_not_bound）：
//   GET    /api/public/media/config            {photos:{enabled, libraryName}|null, videos:{libraries:[{id,name,type}]}}（只有 public 的库）

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { MediaError, FOLDER_TOP } from '../media/service.mjs';
import { requireLogin, requireAdmin, identify } from './auth.mjs';
import { createLimiter as createRateLimiter, clientAddr } from '../ratelimit.mjs';
import { onStreamDone } from '../media/util.mjs';
import { fieldsOf, effectiveValue } from '../instance-schema.mjs';
import { handle, isValidItemId, isValidTag, proxyResponse, requestInfo, imageCacheHeader } from '../media/http.mjs';

// 鉴权：主干的 requireLogin({sessions}) / requireAdmin()。角色和停用状态每个请求都从 user 表读，
// 所以停用用户、降级管理员对媒体接口也是立即生效。c.get('userId') 是 NWeb 库里的 user.id。
export const mediaAuth = ({ sessions }) => ({ login: requireLogin({ sessions }), admin: requireAdmin() });

// ---- 匿名（未登录）只读入口的防护 ----
// 1. 只给未登录的访客：请求带有效登录会话 → 403 emby_not_bound（登录用户必须绑定自己的 Emby 账号，Owner 定）。
// 2. 按来源地址限速（进程内存，重启清零；来源地址规则同登录限速，见 NWEB_TRUST_PROXY）：
//    列表 / 详情 / 配置 / 字幕：每来源每分钟 PUBLIC_MEDIA_API_PER_MIN 次；图片：每来源每分钟 PUBLIC_MEDIA_IMAGES_PER_MIN 次；
//    视频流（直通、HLS 播放列表与分片）：每来源同时 PUBLIC_MEDIA_STREAMS_PER_ADDR 个连接、全站同时 PUBLIC_MEDIA_STREAMS_TOTAL 个。超了 429 rate_limited。
export const PUBLIC_MEDIA_API_PER_MIN = 120;
export const PUBLIC_MEDIA_IMAGES_PER_MIN = 600;
export const PUBLIC_MEDIA_STREAMS_PER_ADDR = 4;
export const PUBLIC_MEDIA_STREAMS_TOTAL = 16;

const gates = new WeakMap();
export function publicGate(deps) {
  let g = gates.get(deps.media);
  if (g) return g;
  const { config, now } = deps;
  const api = createRateLimiter({ max: PUBLIC_MEDIA_API_PER_MIN, windowMs: 60_000, now });
  const images = createRateLimiter({ max: PUBLIC_MEDIA_IMAGES_PER_MIN, windowMs: 60_000, now });
  const streams = new Map(); // 来源 → 正在传的连接数
  let total = 0;
  const who = identify(deps);
  const tooMany = (c, ms) => apiError(c, 429, 'rate_limited', '请求太频繁了，请稍后再试', ms ? { 'retry-after': String(Math.ceil(ms / 1000)) } : { 'retry-after': '5' });

  // 只放行匿名请求。
  const anonymous = async (c, next) => {
    let loggedIn = false;
    await who(c, async () => { loggedIn = !!c.get('viewer'); });
    if (loggedIn) return apiError(c, 403, 'emby_not_bound', deps.media.ERR.loggedIn().message);
    c.set('viewer', null);
    c.set('userId', null);
    await next();
  };
  const rate = (limiter) => async (c, next) => {
    const key = clientAddr(c, config.trustProxy);
    const wait = limiter.blocked(key);
    if (wait) return tooMany(c, wait);
    limiter.hit(key);
    await next();
  };
  // 流：占一个名额，直到响应体传完、出错或浏览器取消。
  const stream = async (c, next) => {
    const key = clientAddr(c, config.trustProxy);
    const mine = streams.get(key) ?? 0;
    if (mine >= PUBLIC_MEDIA_STREAMS_PER_ADDR || total >= PUBLIC_MEDIA_STREAMS_TOTAL) return tooMany(c);
    streams.set(key, mine + 1);
    total += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      total -= 1;
      const n = (streams.get(key) ?? 1) - 1;
      if (n > 0) streams.set(key, n); else streams.delete(key);
    };
    try {
      await next();
    } catch (err) {
      release();
      throw err;
    }
    const res = c.res;
    if (!res?.body) { release(); return; }
    c.res = new Response(onStreamDone(res.body, release), { status: res.status, headers: res.headers });
  };
  g = { anonymous, api: rate(api), images: rate(images), stream, get streamsInUse() { return total; } };
  gates.set(deps.media, g);
  return g;
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const MAX_VIDEO_LIBS = 20;

// Emby 作照片来源时给前端的 features（13 §6.1：前端统一按 features 画界面，不写 if (source === …)）。
export const EMBY_PHOTO_FEATURES = (readState) => ({
  timeline: false, scrub: false, albums: false, albumsWrite: false, folders: true,
  search: { text: false, smart: false, ocr: false, filters: [] },
  partners: false, live: false, upload: false, backup: false, picker: false,
  people: false, peopleEdit: false, faces: false, map: false, memories: false, memoryHide: false, trash: false, archive: false, archiveWrite: false, stacks: false, stacksWrite: false, searchPeople: false, searchPlaces: false, rating: false, sharedLinks: false, locked: false,
  read: readState,
});

function credsFrom(body) {
  if (!isPlainObject(body)) throw new MediaError(400, 'bad_request', '请提交 Emby 用户名和密码');
  const { username, password } = body;
  if (typeof username !== 'string' || !username.trim() || username.length > 256) throw new MediaError(400, 'bad_request', '请输入 Emby 用户名');
  // Emby 允许空密码的账号，所以这里只要求是字符串。
  if (typeof password !== 'string' || password.length > 1024) throw new MediaError(400, 'bad_request', '请输入 Emby 密码');
  return { username: username.trim(), password };
}

// 管理员设置页的当前配置（AdminMedia）。routes/immich.mjs 的管理员接口也返回它。
export async function adminMediaView(deps, { live = true } = {}) {
  const { media, config } = deps;
  const emby = media.embyConfig();
  const status = emby && live ? await media.serviceStatus() : { connected: false };
  const photos = media.photosConfig();
  const videos = media.videosConfig();
  const base = {
    emby: emby ? {
      configured: true, connected: status.connected, url: emby.url, serviceUser: emby.serviceUser,
      serverId: emby.serverId, serverName: status.serverName ?? emby.serverName, version: status.version ?? emby.version,
      updatedAt: emby.updatedAt,
    } : { configured: false, connected: false, url: config.media?.embyUrlDefault ?? null },
    photos: photos ? { source: 'emby', libraryId: photos.libraryId, public: photos.public, folderTop: photos.folderTop, embyMergeTop: live ? (await media.allLibraries().catch(() => [])).find((l) => l.id === photos.libraryId)?.mergeTop ?? null : null } : null,
    videos: { source: 'emby', libraries: videos.libraries.map((l) => ({ id: l.id, order: l.order, public: l.public })) },
    readState: media.readState,
    // 0.6.11：可上传的库、片段库、动态视频库（10-视频与嵌入-接口契约.md §1.4）
    upload: deps.video.uploadConfig(),
  };
  // Immich 接入（13 §3.3）：加一块 immich；照片来源选的是 Immich 时 photos 是 Immich 的形状。
  if (!media.immich) return base;
  const im = media.immich;
  base.immich = await im.adminView({ live, users: deps.store.users.list().map((u) => ({ id: u.id, name: u.displayName || u.username })) });
  const ip = im.photosSetting();
  if (ip) base.photos = { source: 'immich', withPartners: ip.withPartners, readState: ip.readState, allowTrash: ip.allowTrash, allowPermanentDelete: ip.allowPermanentDelete, publicAlbums: ip.publicAlbums };
  return base;
}

export function adminMediaRoutes(deps) {
  const { media, config, video } = deps;
  const auth = mediaAuth(deps);
  const r = new Hono();
  r.use('*', auth.login);
  r.use('*', auth.admin);

  const current = (opts) => adminMediaView(deps, opts);
  r.current = current; // PUT /api/admin/media/upload（routes/video-extra.mjs）回同一个形状

  r.get('/', handle(async (c) => c.json(await current())));

  r.put('/emby', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || typeof body.url !== 'string') throw new MediaError(400, 'bad_media_url', '请填写 Emby 地址');
    const { username, password } = credsFrom(body);
    await media.connectEmby({ url: body.url, username, password }, c.get('userId'));
    return c.json(await current());
  }));

  r.delete('/emby', handle(async (c) => {
    await media.disconnectEmby();
    return c.json(await current({ live: false }));
  }));

  r.get('/emby/libraries', handle(async (c) => {
    const libs = await media.allLibraries();
    return c.json({
      items: libs.map((l) => ({
        id: l.id, name: l.name, type: l.type,
        cover: l.imageTag ? `/api/admin/media/emby/libraries/${l.id}/image?v=${l.imageTag}` : null,
        // 0.6.11：库文件夹有没有挂进 NWEB、可不可写（没挂的不能选作上传 / 片段）
        locations: video.libLocations(l),
      })),
      nextCursor: null,
    });
  }));

  r.get('/emby/libraries/:id/image', handle(async (c) => {
    const id = c.req.param('id');
    const tag = c.req.query('v');
    if (!isValidItemId(id) || !isValidTag(tag)) throw new MediaError(404, 'library_not_found', '没有这个库');
    const lib = (await media.allLibraries()).find((l) => l.id === id);
    if (!lib) throw new MediaError(404, 'library_not_found', '没有这个库');
    const { cred, src } = media.requireService();
    const res = await media.call(() => src.fetchImage(cred, lib.imageItemId, { type: 'Primary', maxWidth: 640, quality: 85, tag: tag || undefined }, requestInfo(c)), { service: true });
    return proxyResponse(res, { cache: imageCacheHeader(tag) });
  }));

  r.put('/photos', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!isPlainObject(body) || !Object.hasOwn(body, 'libraryId')) throw new MediaError(400, 'bad_request', '请选择照片库（不用照片服务时传 null）');
    const { libraryId } = body;
    if (libraryId !== null && (typeof libraryId !== 'string' || !isValidItemId(libraryId))) throw new MediaError(400, 'library_not_found', '没有这个库');
    if (body.public !== undefined && typeof body.public !== 'boolean') throw new MediaError(400, 'bad_request', 'public 只能是 true 或 false');
    if (body.folderTop !== undefined && !FOLDER_TOP.includes(body.folderTop)) throw new MediaError(400, 'bad_request', 'folderTop 只能是 auto、merged 或 split');
    if (Object.keys(body).some((k) => k !== 'libraryId' && k !== 'public' && k !== 'folderTop')) throw new MediaError(400, 'bad_request', '只能设置 libraryId、public 和 folderTop');
    const libs = libraryId === null ? [] : await media.allLibraries();
    media.setPhotos(libraryId, libs, c.get('userId'), { public: body.public === true, folderTop: body.folderTop });
    return c.json(await current({ live: false }));
  }));

  r.put('/videos', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    const raw = body?.libraries;
    const bad = () => new MediaError(400, 'bad_request', `请提交视频库列表 [{id, public}]（最多 ${MAX_VIDEO_LIBS} 个，顺序就是分栏顺序）`);
    if (!Array.isArray(raw) || raw.length > MAX_VIDEO_LIBS) throw bad();
    // 每项 {id, public?}；只写 ID 字符串也行（public=false）。
    const entries = raw.map((e) => {
      const entry = typeof e === 'string' ? { id: e, public: false } : e;
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !isValidItemId(entry.id)) throw bad();
      if (entry.public !== undefined && typeof entry.public !== 'boolean') throw bad();
      if (Object.keys(entry).some((k) => k !== 'id' && k !== 'public')) throw bad();
      return { id: entry.id, public: entry.public === true };
    });
    const libs = entries.length ? await media.allLibraries() : [];
    media.setVideos(entries, libs, c.get('userId'));
    return c.json(await current({ live: false }));
  }));

  return r;
}

export function mediaConfigRoutes(deps) {
  const { media, video } = deps;
  const auth = mediaAuth(deps);
  const r = new Hono();
  r.use('*', auth.login);

  // 前端据此决定：照片入口开不开、视频有哪几栏（每个激活库一栏，按管理员排的顺序）、要不要提示绑定 Emby。
  // 绑定了：库按该用户在 Emby 里的权限过滤（看不到的库不显示，不报错）。
  // 没绑定：canBrowse=false（登录用户必须绑定才能用照片视频，public 库也不给），库列表照管理员配置给出（只用来显示「请先绑定」）。
  r.get('/config', handle(async (c) => c.json(decorate(c.get('userId'), await embyPart(c)))));

  // Immich 接入（13 §6.1）：在原有返回上加 photos.source / photos.features、bindings、me；照片来源是 Immich 时 photos 整块换成 Immich 的。
  // bound / canBrowse 不变，仍指 Emby（视频用）。前端只看 features 画界面。
  function decorate(userId, body) {
    const im = media.immich;
    if (!im) return body;
    const eb = media.binding(userId);
    const ib = im.binding.summary(userId);
    body.bindings = {
      emby: { configured: !!media.embyConfig(), bound: !!eb, userName: eb?.embyUserName ?? null },
      immich: { configured: ib.configured, bound: ib.bound, status: ib.status, userName: ib.userName, email: ib.email },
    };
    body.me = { immichUserId: ib.bound ? ib.immichUserId : null };
    if (im.active()) {
      // enabled:false = 管理员开了，但这个人现在看不了（没绑定或绑定失效）→ 前端显示「解锁该服务」。
      body.photos = { enabled: ib.bound && ib.status === 'ok', libraryName: 'Immich', source: 'immich', features: im.features(userId) };
      if (deps.config.phoneSync === true && body.photos.enabled) {
        const field = fieldsOf('nweb').find((f) => f.key === 'photos.phoneSync.largeBatchThreshold');
        body.photos.features.phoneSync = { version: 1, pending: true, freeUpSpace: true, largeBatchThreshold: effectiveValue(field, deps.store.nwebInstance.raw('nweb')) };
      }
    } else if (body.photos) {
      body.photos = { ...body.photos, source: 'emby', features: EMBY_PHOTO_FEATURES(media.readState) };
    }
    return body;
  }

  async function embyPart(c) {
    const userId = c.get('userId');
    const emby = media.embyConfig();
    const bound = !!media.binding(userId);
    await video.ready();
    const empty = { photos: null, videos: { libraries: [], ...(await video.userConfig(null)) }, bound, canBrowse: false };
    if (!emby) return empty;
    let v = null;
    try { v = media.viewer(userId); } catch (err) { if (!(err instanceof MediaError)) throw err; }
    if (v) {
      const [photoLib, videoLibs] = await Promise.all([media.photoLibrary(v), media.videoLibraries(v)]);
      const photosCfg = media.photosConfig();
      return {
        photos: photosCfg ? { enabled: !!photoLib, libraryName: photoLib?.name ?? null } : null,
        // 0.6.11：upload / clip / capture（「＋」显示条件 = upload.enabled）
        videos: { libraries: videoLibs.map((l) => ({ id: l.id, name: l.name, type: l.type })), ...(await video.userConfig(v)) },
        bound, canBrowse: true,
      };
    }
    // 没绑定：按管理员配置列出（名字来自服务账号），全部标成不能看。
    let libs = [];
    try { libs = await media.allLibraries(); } catch {}
    const byId = new Map(libs.map((l) => [l.id, l]));
    const photosCfg = media.photosConfig();
    return {
      photos: photosCfg ? { enabled: false, libraryName: byId.get(photosCfg.libraryId)?.name ?? null } : null,
      videos: { libraries: media.videosConfig().libraries.filter((l) => byId.has(l.id)).map((l) => ({ id: l.id, name: byId.get(l.id).name, type: byId.get(l.id).type })), ...(await video.userConfig(null)) },
      bound: false, canBrowse: false,
    };
  }

  return r;
}

export function embyBindingRoutes(deps) {
  const { media } = deps;
  const auth = mediaAuth(deps);
  const r = new Hono();
  r.use('*', auth.login);

  const state = (userId) => {
    const b = media.binding(userId);
    const emby = media.embyConfig();
    return { bound: !!b, embyUserName: b?.embyUserName ?? null, serverName: emby?.serverName ?? null, configured: !!emby };
  };

  r.get('/binding', handle((c) => c.json(state(c.get('userId')))));

  const bind = handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    const { username, password } = credsFrom(body);
    await media.bind(c.get('userId'), username, password);
    return c.json(state(c.get('userId')));
  });
  r.put('/binding', bind);

  r.delete('/binding', handle(async (c) => {
    await media.unbind(c.get('userId'));
    return c.json(state(c.get('userId')));
  }));

  return r;
}

// 未登录访客的媒体配置：只列标了 public 的库（服务账号能看到的）。没有 Emby 配置或没有 public 库时 photos:null、libraries:[]。
export function publicMediaConfigRoutes(deps) {
  const { media } = deps;
  const gate = publicGate(deps);
  const r = new Hono();
  r.use('*', gate.anonymous);
  r.use('*', gate.api);
  r.get('/config', handle(async (c) => {
    const avail = media.publicAvailability();
    if (!avail.photos && !avail.videos) return c.json({ photos: null, videos: { libraries: [] } });
    const v = media.publicViewer();
    const [photoLib, videoLibs] = await Promise.all([avail.photos ? media.photoLibrary(v) : null, avail.videos ? media.videoLibraries(v) : []]);
    return c.json({
      photos: avail.photos ? { enabled: !!photoLib, libraryName: photoLib?.name ?? null } : null,
      videos: { libraries: videoLibs.map((l) => ({ id: l.id, name: l.name, type: l.type })) },
    });
  }));
  return r;
}
