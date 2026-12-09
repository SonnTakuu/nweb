// 服务入口：一个进程同时提供 /api/* 和前端静态页面（01-架构.md 第 1.2 节）。
//
// createApp() 只组装，不监听端口，测试直接用 app.request() 调；
// 直接 `node src/server.mjs` 运行时才读环境变量、开库、迁移、监听。
// NWeb 直连自己的库（Memos 0.26.2 结构 + nweb_ 表），不运行、不调用 Memos。

import { Hono } from 'hono';
import { serve } from '@hono/node-server';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { existsSync, statSync, accessSync, readFileSync, constants as fsConst } from 'node:fs';
import { ConfigError } from './config.mjs';
import { loadBrandedConfig } from './brand.mjs';
import { createLiveConfig } from './effective-config.mjs';
import { openDb, migrate, DbError } from './db.mjs';
import { peopleGraphRoutes } from './routes/people-graph.mjs';
import { createStore } from './store/index.mjs';
import { createSessions } from './session.mjs';
import { apiError, AppError } from './errors.mjs';
import { createSettings } from './settings.mjs';
import { createPush } from './push.mjs';
import { isolationGuard, requireLogin } from './routes/auth.mjs';
import { configRoutes } from './routes/config.mjs';
import { setupRoutes } from './routes/setup.mjs';
import { authRoutes } from './routes/auth.mjs';
import { postRoutes, attachmentRoutes } from './routes/posts.mjs';
import { publicRoutes } from './routes/public.mjs';
import { settingsRoutes } from './routes/settings.mjs';
import { adminRoutes } from './routes/admin.mjs';
import { pushRoutes } from './routes/push.mjs';
import { createMediaService } from './media/service.mjs';
import { adminMediaRoutes, mediaConfigRoutes, embyBindingRoutes, publicMediaConfigRoutes } from './routes/media.mjs';
import { photoRoutes } from './routes/photos.mjs';
import { videoRoutes } from './routes/videos.mjs';
import { createPlayGroupService } from './media/play-groups.mjs';
import { setRoutes } from './routes/sets.mjs';
import { createPhotoSetService } from './media/photo-sets.mjs';
import { createImmichService } from './media/immich-service.mjs';
import { createPhotoRefs } from './media/photo-refs.mjs';
import { immichBindingRoutes, adminImmichRoutes, immichPhotoRoutes } from './routes/immich.mjs';
import { immichLockRoutes } from './routes/immich-lock.mjs';
import { immichTailRoutes } from './routes/immich-tail.mjs';
import { createImmichTail } from './media/immich-tail.mjs';
import { photoLibraryOrganizeRoutes } from './routes/photos-library-organize.mjs';
import { photosSearchRoutes } from './routes/photos-search.mjs';
import { photosAlbumRoutes } from './routes/photos-albums.mjs';
import { photosSocialRoutes } from './routes/photos-social.mjs';
import { photosMemoryRoutes } from './routes/photos-memories.mjs';
import { createStaticHandler } from './static.mjs';
import { mountOidcProvider } from './oidc-provider.mjs';
import { prepareBrandAssets } from './runtime-web.mjs';
import { inboxRoutes } from './routes/inbox.mjs';
import { createWishpool, wishpoolRoutes } from '#digitaq-core/wishpool/index.mjs';
import { createImaging, createNativeImageCodec, loadSharp } from './imaging.mjs';
import { parseGeoConfig, tileOrigins, OSM_TILE_ORIGIN } from './geo/config.mjs';
import { createGeoService } from './geo/service.mjs';
import { geoRoutes, adminGeoRoutes } from './routes/geo.mjs';
import { createChatModule } from './chat/index.mjs';
import { chatRoutes, adminChatRoutes, adminUserWatch, adminInstanceWatch, adminInstanceBroadcast } from './routes/chat.mjs';
import { agentRoutes } from './routes/agent.mjs';
import { candidateRoutes } from './routes/candidates.mjs';
import { journalRoutes } from './routes/journal.mjs';
import { createImgProxy, parseImgProxyConfig } from './img-proxy.mjs';
import { imgProxyRoutes } from './routes/img-proxy.mjs';
import { userRoutes } from './routes/users.mjs';
import { familyRoutes } from './routes/family.mjs';
import { createOutbound } from './outbound.mjs';
import { createPatService } from './pat.mjs';
import { tokenRoutes } from './routes/tokens.mjs';
import { createWebhookService } from './webhooks.mjs';
import { webhookRoutes } from './routes/webhooks.mjs';
import { createSsoService } from './sso.mjs';
import { ssoRoutes, adminIdpRoutes } from './routes/sso.mjs';
import { createFeeds, NOINDEX } from './feeds.mjs';
import { feedRoutes } from './routes/feeds.mjs';
import { createFfmpeg } from './video/ffmpeg.mjs';
import { createVideoService } from './video/service.mjs';
import { createOfflineService } from './video/offline.mjs';
import { createEmbeds } from './video/embed.mjs';
import { videoExtraRoutes, embedSearchRoutes, postEmbedRoutes, adminVideoRoutes } from './routes/video-extra.mjs';
import { createSoraDrafts } from './sora/service.mjs';
import { createRecoService } from './reco/service.mjs';
import { recoRoutes, adminRecoRoutes, agentRecoRoutes } from './routes/reco.mjs';
import { createWorkStore } from './work/store.mjs';
import { createWorkAccess } from './work/access.mjs';
import { createWorkService } from './work/service.mjs';
import { createCollab } from './collab/index.mjs';
import { pmCollabRoutes } from './routes/collab-pm.mjs';
import { collabRoutes, adminCollabRoutes } from './routes/collab.mjs';
import { workRoutes, adminWorkRoutes } from './routes/work.mjs';
import { createBackupService } from './media/backup-service.mjs';
import { createShotClean } from './media/shot-clean.mjs';
import { shotCleanRoutes } from './routes/photos-shotclean.mjs';
import { backupRoutes, adminBackupRoutes, backupSessionWatch } from './routes/photos-backup.mjs';
import { photosIntelRoutes } from './routes/photos-intel.mjs';
import { photoCullRoutes } from './routes/photos-cull.mjs';
import { photosPreviewRoutes } from './routes/photos-preview.mjs';
import { createPhotoEditService } from './photoedit/service.mjs';
import { withRenderedMedia as defaultPhotoEditRenderer } from './photoedit/staged-render.mjs';
import { createPhotoEditStore } from './photoedit/store.mjs';
import { installPhotoIdentityState } from './photoedit/identity.mjs';
import { createPhotoEditValidators } from './photoedit/validator.mjs';
import { photoEditRoutes, photoEditMediaRoutes } from './routes/photo-edit.mjs';
import { createPhotoAnalyzeQueue } from './photo-analyze/queue.mjs';

const require = createRequire(import.meta.url);

// 版本号：package.json 的 version（/api/health 返回）。
export const VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version;

// 访问日志：每个请求一行 JSON，只有 时间、方法、路径、状态码、耗时、用户 ID。
// 故意不记查询串、请求体、请求头：里面可能有密码、Cookie、令牌（定位接口的坐标、搜索词也在查询串里）。
// 地图瓦片的路径（z/x/y）本身就是用户在看的区域，记成 /api/geo/tiles/…（06-定位.md §6.7）。
export const logPath = (p) => (p.startsWith('/api/geo/tiles/') ? '/api/geo/tiles/…' : p);
function accessLog(log) {
  return async (c, next) => {
    const started = performance.now();
    await next();
    log(JSON.stringify({
      time: new Date().toISOString(),
      method: c.req.method,
      path: logPath(c.req.path),
      status: c.res.status,
      ms: Math.round(performance.now() - started),
      userId: c.get('userId') ?? null,
    }));
  };
}

// Brand features are a deployment boundary, not a UI hint. Keep this mapping in
// one place so a disabled module cannot be reached through its public, admin or
// anonymous alias. A missing features object is the old test/runtime shape and keeps
// backwards compatibility for callers that build an app directly with makeNweb().
export function featureForPath(path, features) {
  if (!features || typeof features !== 'object') return null;
  if (path === '/api/config' || path === '/api/health' || path === '/api/setup' || path.startsWith('/api/auth')) return null;
  const p = path.replace(/\/+$/, '') || '/';
  if (p === '/api/media' || p.startsWith('/api/media/') || p === '/api/public/media' || p.startsWith('/api/public/media/')
    || p === '/api/emby' || p.startsWith('/api/emby/')) {
    if (features.photos === false && features.videos === false) return 'media';
    return null;
  }
  if (p === '/api/admin/media' || p.startsWith('/api/admin/media/')) {
    return features.photos === false && features.videos === false ? 'media' : null;
  }
  if (p === '/api/photos' || p.startsWith('/api/photos/') || p === '/api/public/photos' || p.startsWith('/api/public/photos/')
    || p === '/api/sets' || p.startsWith('/api/sets/') || p === '/api/immich' || p.startsWith('/api/immich/')
    || p === '/api/people-graph' || p.startsWith('/api/people-graph/')) return 'photos';
  if (p === '/api/videos' || p.startsWith('/api/videos/') || p === '/api/public/videos' || p.startsWith('/api/public/videos/')
    || p === '/api/embed' || p.startsWith('/api/embed/') || p === '/api/agent/reco' || p.startsWith('/api/agent/reco/')
    || p === '/api/admin/reco' || p.startsWith('/api/admin/reco/')) return 'videos';
  if (p === '/api/posts' || p.startsWith('/api/posts/') || p === '/api/public/posts' || p.startsWith('/api/public/posts/')
    || p === '/api/attachments' || p.startsWith('/api/attachments/')) return 'posts';
  if (p === '/api/chat' || p.startsWith('/api/chat/') || p === '/api/inbox' || p.startsWith('/api/inbox/')
    || p === '/api/candidates' || p.startsWith('/api/candidates/') || p === '/api/admin/chat' || p.startsWith('/api/admin/chat/')
    || p === '/api/agent' || p.startsWith('/api/agent/')) return 'chat';
  if (p === '/api/journal' || p.startsWith('/api/journal/')) return 'posts';
  if (p === '/api/public/immich/share-links/gate' || p.startsWith('/api/public/immich/share-links/gate/')) return 'photos';
  if (p === '/api/public' || p.startsWith('/api/public/')) return 'posts';
  if (p === '/api/collab' || p.startsWith('/api/collab/') || p === '/api/admin/collab' || p.startsWith('/api/admin/collab/')
    || p === '/api/work' || p.startsWith('/api/work/') || p === '/api/admin/work' || p.startsWith('/api/admin/work/')) return 'board';
  if (p === '/api/photo-edit' || p.startsWith('/api/photo-edit/')) return features.photos === false ? 'photos' : 'photoEdit';
  if (p === '/api/admin/family' || p.startsWith('/api/admin/family/')) return 'family'; // T-422 家庭固定形象；/api/family/today-skin 自己返回「无装扮」
  return null;
}

// 没登录只显示登录页（NWEB_REQUIRE_LOGIN=on）：未带会话 Cookie 也未带 Authorization 的请求，除登录和配置所需的几个接口外一律 401，
// 公开动态、公开图片、公开视频、RSS、分享跳转都拿不到。带了凭据的请求交给各路由自己判断（无效的照旧 401）。
const LOGIN_PAGE_API = /^\/api\/(health|config|setup|auth)(\/|$)/;
const ANON_CONTENT_PATH = /^\/(explore\/rss\.xml|u\/[^/]+\/rss\.xml|memos\/[^/]+|m\/[^/]+)$/;
export function requireLoginGuard(config, sessions) {
  return async (c, next) => {
    if (config.requireLogin !== true) return next();
    const p = c.req.path;
    const api = p === '/api' || p.startsWith('/api/');
    if (!(api ? !LOGIN_PAGE_API.test(p) : ANON_CONTENT_PATH.test(p))) return next();
    if (c.req.header('authorization') || (sessions.hasCookie(c) && sessions.current(c))) return next();
    return api ? apiError(c, 401, 'login_required', '请先登录') : c.text('请先登录', 401);
  };
}

export function featureGuard(config) {
  return async (c, next) => {
    const feature = featureForPath(c.req.path, config.features);
    const disabled = feature === 'media'
      ? config.features?.photos === false && config.features?.videos === false
      : feature && config.features?.[feature] === false;
    if (disabled) return apiError(c, 404, 'feature_unavailable', '功能未启用');
    return next();
  };
}

// NWEB_TRUST_PROXY 配错的提示（各一次，不带地址和头的值）：
// - 没开，但请求带了 X-Forwarded-For：NWeb 多半在反向代理后面，所有人会共用一个来源计数（登录限速会互相影响）。
// - 开了，但请求没带 X-Forwarded-For：有人绕过反向代理直连，或者代理没写这个头；直连时客户端可以自己伪造这个头绕过来源限速。
// /api/health 不算（容器 HEALTHCHECK 是直连的）。
export function proxyWarning({ trustProxy, log }) {
  let warned = false;
  return async (c, next) => {
    if (!warned && c.req.path !== '/api/health') {
      const xff = c.req.header('x-forwarded-for');
      if (!trustProxy && xff) {
        warned = true;
        log('警告：收到带 X-Forwarded-For 的请求，但 NWEB_TRUST_PROXY 没有开。NWeb 在反向代理后面时请设 NWEB_TRUST_PROXY=on，否则所有人共用一个来源地址做登录限速（见 README「反向代理」）。');
      } else if (trustProxy && !xff) {
        warned = true;
        log('警告：NWEB_TRUST_PROXY=on，但收到了不带 X-Forwarded-For 的请求。请确认 NWeb 只能经反向代理访问（compose 默认只绑 127.0.0.1），且代理会写这个头。');
      }
    }
    await next();
  };
}

// 推送模块对账户数据的唯一依赖：查一个用户的用户名、显示名、是否停用（01-架构.md「推送」）。直接读 user 表。
export function storeUserLookup(store) {
  return async (userId) => {
    const u = store.users.getById(userId);
    return u ? { username: u.username, displayName: u.displayName, disabled: u.disabled, role: store.users.isFamily(u.id) ? u.role : 'guest' } : null;
  };
}

// pushSend：推送的发送函数（默认 web-push 真发）；单测注入假的。now：毫秒时钟，单测用来拨钟（推送、限速）。
// mediaFetch / mediaGuard：调 Emby 用的 fetch 和地址守卫（03-媒体来源.md）；单测注入允许回环地址的守卫（替身跑在 127.0.0.1）。
// sharp：图像库（缩略图、上传去 EXIF、读宽高）。main() 里动态加载；传 null 或不传 = 不用（降级为回原图，见 imaging.mjs）。
// imagingOpts：单测调像素上限、并发数等。
// setsOpts：刷图套图服务的可注入项（random 洗牌用的随机数），单测用。
// geoFetch：调地点 / 瓦片上游用的 fetch（06-定位.md）；单测和冒烟注入假上游，绝不请求公共实例。geoOpts：限速闸、熔断的参数（单测调小）。
// chatOpts：聊天模块的可注入依赖（助手 / STT / TTS 桥、出站 fetch、通知回复处理器、实时通道参数，见 chat/index.mjs）。
// imgProxyOpts：外部图片代理的可注入项（resolve 解析、connect 连接、限速与大小上限，见 img-proxy.mjs）；单测绝不真的出网。
// outboundOpts（第四批）：webhook 与 SSO 出站请求的 resolve / connect（outbound.mjs）；单测注入假的，绝不出网。
// webhookOpts（第四批）：{ autoStart }——true 时投递队列自己定时跑（main() 里开）；单测默认 false，用 app.webhooks.runOnce() 推进。
// workOpts（docs/18b）：聊天里的「项目」看板窗口的 { sweepMs }（连接器掉线检测的间隔；单测设 0 = 不开定时器，直接调 app.work.sweep()）。
// videoOpts（0.6.11）：{ ff }——ffmpeg 那一层（video/ffmpeg.mjs 的 createFfmpeg；单测注入假的），以及拍摄延时、等 Emby 入库的轮询间隔等（单测调小）。
export function createApp({ config, db, log = console.log, pushSend, apns, now, mediaFetch, mediaGuard, sharp = null, imagingOpts = {}, setsOpts = {}, geoFetch, geoOpts = {}, chatOpts = {}, imgProxyOpts = {},
  outboundOpts = {}, webhookOpts = {}, videoOpts = {}, workOpts = {}, photoEditOpts = {}, photoAnalyzeOpts = {} }) {
  const store = createStore({ db, dataDir: config.dataDir, now });
  // 0.6.6：有效配置（库里的实例设置 > 环境变量 > 默认值）。之后所有模块拿到的 config 是这个「活」对象，设置变更后立即生效、不用重启。
  const liveCfg = createLiveConfig({ config, store, log });
  config = liveCfg.config;
  // Only parser-produced fixed field labels may reach logs; never log values or exceptions.
  const apnsErrorFields = new Set(['NWEB_APNS_TEAM_ID', 'NWEB_APNS_KEY_ID', 'NWEB_APNS_TOPICS', 'NWEB_APNS_KEY / NWEB_APNS_KEY_FILE', 'NWEB_APNS_PRODUCTION_KEY_ID / NWEB_APNS_PRODUCTION_KEY / NWEB_APNS_PRODUCTION_KEY_FILE', 'NWEB_APNS_PRODUCTION_KEY / NWEB_APNS_PRODUCTION_KEY_FILE']);
  if (config.apns?.configError) {
    const field = apnsErrorFields.has(config.apns.configError) ? config.apns.configError : 'unknown';
    log(`APNs 未启用：配置无效 (${field})`);
  }
  const sessions = createSessions({ db, cookieSecure: config.cookieSecure, trustProxy: config.trustProxy });
  const settings = createSettings({ db, config, autoAuthorId: store.coedit.autoAuthorId });
  const push = createPush({
    db, config, settings, lookupUser: storeUserLookup(store), log,
    ...(pushSend ? { send: pushSend } : {}), ...(apns ? { apns } : {}), ...(now ? { now } : {}),
  });
  const media = createMediaService({
    store, config,
    ...(mediaGuard ? { guard: mediaGuard } : {}), ...(mediaFetch ? { fetchImpl: mediaFetch } : {}), ...(now ? { now } : {}),
  });
  // Immich 作照片来源（13-Immich接入-架构与接口约定.md）：挂在媒体服务上，共用它的地址守卫、fetch 和并发上限。
  // photoRefs：「照片被动态用了」的提供方钩子与保护名单（动态存储在发布 / 编辑 / 删除后调 media.photoRefs.onPostReferences）。
  media.immich = createImmichService({ store, config, media, log, ...(now ? { now } : {}), ...(config.photoEdit === true ? { photoIdentity: createPhotoEditStore(db) } : {}) });
  if (config.photoEdit === true) {
    const defaults = createPhotoEditValidators({ sharp });
    const { withRenderedMedia: injectedRenderer, ...photoEditRest } = photoEditOpts;
    const withRenderedMedia = injectedRenderer ?? ((options, consume) => defaultPhotoEditRenderer({
      ...options,
      // Linux native still/portrait rendering uses the same Mac URL as the
      // photo-analyzer fallback.  The token remains env/file scoped and is
      // never copied into the live config or an HTTP response.
      photoEditConfig: config.photoai,
    }, consume));
    media.photoEdit = createPhotoEditService({ db, store, config, media, ...(now ? { now } : {}), ...(defaults ?? {}), ...photoEditRest, withRenderedMedia });
    installPhotoIdentityState(store, media.photoEdit.identities);
  }
  media.photoRefs = createPhotoRefs({ store, media, log });
  store.photoPending.hooks.onPostReferences = (postId, userId, changes) => media.photoRefs.onPostReferences(postId, userId, { ...changes, referencesCommitted: true });
  // 只有启动开关打开时才加载、创建清单服务；必须先于备份服务。
  if (config.phoneSync === true) {
    const { createPhoneSync } = require('./phone-sync/service.mjs');
    media.phoneSync = createPhoneSync({ db, store, config, media, now });
  }
  // BI3 照片备份（docs/20-照片备份-服务端交付说明.md）：手机 → NWEB → 上传者本人的 Immich；设备备份令牌、续传。
  media.backup = createBackupService({ store, config, media, log, ...(now ? { now } : {}) });
  media.shotClean = createShotClean({ im: media.immich, store, ...(now ? { now } : {}) });
  const photoAnalyze = createPhotoAnalyzeQueue({ store, media, config, log, ...(now ? { now } : {}), ...photoAnalyzeOpts });
  // T-056 静默上传唤醒只给当前仍能使用照片备份的账号。这个判断只读
  // 本地绑定/能力状态，不触碰照片内容，也不向 Immich 发网络请求。
  push.setUploadReminderEligibility((userId) => {
    try { return media.immich.active() && media.immich.viewer(userId) && media.immich.features(userId).backup === true; }
    catch { return false; }
  });
  const imagingNative = Object.hasOwn(imagingOpts, 'native') ? imagingOpts.native
    : createNativeImageCodec({ log, ffmpegPath: config.videoEnv?.ffmpegPath ?? 'ffmpeg' });
  const imaging = createImaging({ sharp, dataDir: config.dataDir, log, ...imagingOpts, native: imagingNative });
  const photoSets = createPhotoSetService({ store, media, log, ...(now ? { now } : {}), ...setsOpts });
  // 定位服务：提供方 / 密钥 / 上游地址是实例设置（运行中可改）。对外是一个转发壳，设置变了就重建里面那个（缓存与熔断状态随之清空；每日点数记在库里，不丢）。
  const buildGeo = () => createGeoService({ geo: config.geo ?? parseGeoConfig({}), store, log, version: VERSION, ...(geoFetch ? { fetch: geoFetch } : {}), ...(now ? { now } : {}), ...geoOpts });
  let geoInner = buildGeo();
  let geoBuiltFor = config.geo;
  const geoService = new Proxy({}, { get: (_, p) => geoInner[p], has: (_, p) => p in geoInner, ownKeys: () => Reflect.ownKeys(geoInner), getOwnPropertyDescriptor: (_, p) => (p in geoInner ? { enumerable: true, configurable: true, value: geoInner[p] } : undefined) });
  // 聊天里的「项目」（docs/18、18b）：开关与权限、令牌、看板快照。PM 这个 bot 由聊天模块按 workAccess 装配（第二个 Agent 通道）。
  const workStore = createWorkStore({ db, ...(now ? { now } : {}) });
  const workAccess = createWorkAccess({ config, store, workStore, log });
  const chatModule = createChatModule({ config, db, store, settings, push, imaging, log, userAgent: `NWeb/${VERSION}`, ...(now ? { now } : {}), workAccess, ...chatOpts });
  const work = createWorkService({ config, store, workStore, access: workAccess, chat: chatModule.chat, hub: chatModule.hub, log, ...(now ? { now } : {}), ...workOpts });
  chatModule.chat.setWorkView((uid) => work.countsFor(uid));
  const collab = createCollab({ db, config, workAccess, log, push, chat: chatModule.chat, chatStore: chatModule.chatStore, hub: chatModule.hub, ...(now ? { now } : {}) });
  const imgProxy = createImgProxy({
    enabled: () => (config.imgProxy ?? parseImgProxyConfig({})).enabled, selfHosts: [new URL(config.publicOrigin).hostname.replace(/^\[|\]$/g, '')],
    userAgent: `NWeb/${VERSION} (image proxy)`, log, ...(now ? { now } : {}), ...imgProxyOpts,
  });
  // 第四批：出站守卫、个人访问令牌（挂在 sessions.pat 上，鉴权中间件从那里取）、webhook、SSO、RSS / 分享页 / robots。
  const selfHost = new URL(config.publicOrigin).hostname.replace(/^\[|\]$/g, '');
  const outbound = createOutbound({ selfHosts: [selfHost], allowHttp: () => config.outboundHttp === true, userAgent: `NWeb/${VERSION}`, ...(now ? { now } : {}), ...outboundOpts });
  sessions.pat = createPatService({ store, config, ...(now ? { now } : {}) });
  const webhooks = createWebhookService({ store, config, outbound, log, version: VERSION, autoStart: webhookOpts.autoStart === true, ...(now ? { now } : {}) });
  store.memos.hooks.changed = (change) => webhooks.onMemoChange(change);
  const sso = createSsoService({ store, config, outbound, log, ...(now ? { now } : {}) });
  const feeds = createFeeds({ store, config });
  liveCfg.onChange(() => {
    chatModule.reconfigure();
    if (config.geo !== geoBuiltFor) { geoInner = buildGeo(); geoBuiltFor = config.geo; }
  });
  // 0.6.11：视频上传 / 截取 / 拍摄、「;」嵌入（10-视频与嵌入-接口契约.md）。
  const { ff: ffInjected, ...videoRest } = videoOpts;
  const ff = ffInjected ?? createFfmpeg({ ffmpegPath: config.videoEnv?.ffmpegPath, ffprobePath: config.videoEnv?.ffprobePath, device: config.videoEnv?.hwDevice, log });
  const video = createVideoService({ store, config, media, settings, push, hub: chatModule.hub, chat: chatModule.chat, imaging, ff, log, ...(now ? { now } : {}), opts: videoRest });
  const offline = createOfflineService({ config, video, media, ff, log, ...(now ? { now } : {}), opts: videoOpts.offline });
  const embeds = createEmbeds({ store, config, media, video, log });
  // R1：视频推荐（16-视频推荐-设计.md）
  const reco = createRecoService({ db, media, config, offlineVersions: offline, soraPreference: store.soraPreference, log, ...(now ? { now } : {}) });
  const sora = createSoraDrafts({ config, media, store, settings, push, log, now });
  const tail = createImmichTail({ im: media.immich, store, hub: chatModule.hub, push, settings, config, log, ...(now ? { now } : {}) });
  // T-119 播放小组：剧集 / 电影共用进度（media/play-groups.mjs）。视频路由和 /api/config 共用一份。
  const playGroups = createPlayGroupService({ store, media, config, push, log, ...(now ? { now } : {}) });
  const wishpool = createWishpool({
    db, now, log,
    family: () => store.users.list().filter((u) => !u.disabled && store.users.isFamily(u.id)).map((u) => String(u.id)),
    nameOf: (sub) => { const u = store.users.getById(Number(sub)); return u?.displayName || u?.username || sub; },
    // 收件箱（铃铛）一路照旧；再往这个人聊天里的「系统通知」会话发一张卡片（同人同池同事件只发一次）。
    notify: ({ sub, ref, title }) => {
      store.inbox.insertSystem({ receiverId: Number(sub), kind: 'wishpool', ref, title });
      const [pool, event] = String(ref).split(':');
      chatModule.chat.notifySystem([Number(sub)], { source: 'wishpool', title, action: { url: `/wishpool/${pool}`, label: '打开' } }, { clientId: `wp-${pool}-${event}-${sub}` });
    },
  });
  const deps = { tail, live: liveCfg, chatModule, config, store, sessions, settings, push, media, photoAnalyze, sora, log, now, imaging, photoSets, geoService, imgProxy, ...chatModule, outbound, webhooks, sso, feeds, video, offline, embeds, reco, work, workAccess, collab, playGroups };
  const app = new Hono();

  app.use('*', accessLog(log));
  app.use('*', proxyWarning({ trustProxy: config.trustProxy, log }));
  app.use('*', requireLoginGuard(config, sessions));
  app.use('/api/*', featureGuard(config));
  app.use('/api/*', isolationGuard(deps)); // 隔离账号（示例账号）只能用白名单里的接口（routes/auth.mjs）
  // 关闭时优先于 CORS 和任何鉴权，防止预检或通配照片路由泄漏能力。
  app.use('/api/photos/phone-sync/*', async (c, next) => {
    if (config.phoneSync !== true) return apiError(c, 404, 'feature_unavailable', '功能未启用');
    return next();
  });
  // 跨站调用（第四批）：默认不开 CORS。NWEB_CORS_ORIGINS 列了的来源才回 Access-Control-Allow-Origin（不回 Allow-Credentials：
  // 跨站页面带不上 Cookie 会话，只能用访问令牌）。预检请求直接 204。
  // 0.6.6：来源名单是实例设置（运行中可改），每次现读；名单为空时直接放行（等于没开 CORS）。
  app.use('/api/*', async (c, next) => {
    const allowed = config.corsOrigins ?? [];
    if (!allowed.length) return next();
    const origin = c.req.header('origin');
    const ok = origin && allowed.includes(origin);
    if (c.req.method === 'OPTIONS' && ok && c.req.header('access-control-request-method')) {
      return new Response(null, { status: 204, headers: {
        'access-control-allow-origin': origin, 'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
        'access-control-allow-headers': 'Authorization, Content-Type', 'access-control-max-age': '600', vary: 'Origin',
      } });
    }
    await next();
    if (ok) { c.res.headers.set('access-control-allow-origin', origin); c.res.headers.append('vary', 'Origin'); }
  });
  // 公开接口的 X-Robots-Tag（第四批）：默认 noindex（实例设置 nweb.allowSearchIndexing 打开后不加）。
  app.use('/api/public/*', async (c, next) => {
    await next();
    if (feeds.robotsHeader()) c.res.headers.set('x-robots-tag', NOINDEX);
  });

  // 健康检查（不需登录）：进程活着、库能查。只返回这四个字段。库查不了时 503（容器 HEALTHCHECK 据此判不健康）。
  // 不探测 Emby 等外部服务，避免外部抖动被放大成 NWeb 重启。
  app.get('/api/health', (c) => {
    let dbOk = false;
    let needsSetup = null;
    try {
      needsSetup = store.users.count() === 0;
      dbOk = true;
    } catch {}
    return c.json({ ok: dbOk, version: VERSION, dbOk, needsSetup }, dbOk ? 200 : 503);
  });
  // 公开 Immich 原生 /share 反代的 auth_request 探针。NPM/反代只应把这个探针
  // 作为内部子请求：开关关着时 403 会阻断已经发出的旧匿名链接，不能只挡 NWeb
  // 的新建接口。探针不读 Cookie、不回设置内容，也不暴露 Immich 地址。
  app.get('/api/public/immich/share-links/gate', (c) => {
    const cfg = media.immich?.shareLinksConfig?.();
    const forwardedHost = (c.req.header('x-forwarded-host') ?? c.req.header('host') ?? '').split(',')[0].trim().toLowerCase();
    let expectedHost = '';
    try { expectedHost = cfg?.publicOrigin ? new URL(cfg.publicOrigin).host.toLowerCase() : ''; } catch {}
    const enabled = cfg?.enabled === true && !!expectedHost && forwardedHost === expectedHost;
    return new Response(null, { status: enabled ? 204 : 403, headers: { 'cache-control': 'no-store' } });
  });
  // 聊天：管理员加 / 改用户后通知其他人刷新「人」这一块（看响应，不改 admin 路由）。
  app.use('/api/admin/users/*', adminUserWatch(deps)); // Hono 的 /* 也匹配 /api/admin/users 本身
  app.use('/api/admin/instance/*', adminInstanceBroadcast(deps)); // 0.6.7：改了实例设置 → SSE config.changed（只带组名）
  app.use('/api/admin/instance/nweb', adminInstanceWatch(deps)); // 0.6.5：关掉实时定位共享时立即结束进行中的共享
  app.use('/api/auth/sessions/revoke-others', backupSessionWatch(deps)); // BI3：退出其他设备时，本人的设备备份令牌一并作废
  // 路由装配：每个模块一行。
  if (config.photoEdit === true) {
    app.route('/api/photo-edit', photoEditRoutes(deps));
    app.route('/api/photos', photoEditMediaRoutes(deps));
  } else {
    app.all('/api/photo-edit/*', c => apiError(c, 404, 'feature_unavailable', '功能未启用'));
  }
  app.route('/api/config', configRoutes(deps));
  app.route('/api/setup', setupRoutes(deps));
  app.route('/api/auth', ssoRoutes(deps)); // SSO（第四批）：/api/auth/idps、/api/auth/sso/*
  app.route('/api/auth', authRoutes(deps));
  app.route('/api/tokens', tokenRoutes(deps)); // 个人访问令牌（第四批）
  app.route('/api/webhooks', webhookRoutes(deps)); // webhook（第四批）
  app.route('/api/posts/img', imgProxyRoutes(deps)); // 外部图片代理（img-proxy.mjs）；要挂在 /api/posts 前面
  app.route('/api/posts', postEmbedRoutes(deps)); // 0.6.11：动态里的视频卡、按引用附的图库媒体
  const postsRouter = postRoutes(deps);
  deps.presentPosts = postsRouter.presentMany;
  deps.presentPost = postsRouter.presentOne;
  app.route('/api/posts', postsRouter);
  app.route('/api/journal', journalRoutes(deps));
  app.route('/api/embed', embedSearchRoutes(deps)); // 0.6.11：「;」搜索
  app.route('/api/attachments', attachmentRoutes(deps));
  // 未登录访客的媒体只读入口（只有标了 public 的库）。要挂在 /api/public 前面：那组的限速中间件管的是公开动态。
  app.route('/api/public/media', publicMediaConfigRoutes(deps));
  app.route('/api/public/photos', photoRoutes(deps, { anonymous: true }));
  app.route('/api/public/videos', videoRoutes(deps, { anonymous: true }));
  app.route('/api/public/posts', postEmbedRoutes(deps, { anonymous: true })); // 0.6.11：公开动态里的视频卡访客可看
  app.route('/api/public', publicRoutes(deps));
  app.route('/api/push', pushRoutes(deps));
  app.route('/api/inbox', inboxRoutes(deps));
  // 许愿池（T-373）：宿主面只有赞助（会话登录）；数据在 Home 一份，SDGs 走 connect 面（oidc-provider.mjs）。
  const wishpoolApp = new Hono();
  wishpoolApp.use('*', requireLogin(deps));
  wishpoolApp.route('/', wishpoolRoutes({ wishpool, auth: (c) => String(c.get('userId')), face: 'host' }));
  app.route('/api/wishpool', wishpoolApp);
  app.route('/api/chat', chatRoutes(deps));
  app.route('/api/candidates', candidateRoutes(deps));
  app.route('/api/agent/reco', agentRecoRoutes(deps)); // R1：Sora 读写推荐（要挂在 /api/agent 前面）
  app.route('/api/agent', agentRoutes(deps));
  app.route('/api/collab/pm', pmCollabRoutes(deps));
  app.route('/api/collab', collabRoutes(deps));
  app.route('/api/work', workRoutes(deps)); // 聊天里的「项目」：看板窗口（docs/18b）；功能没开时整组 404
  app.route('/api/settings', settingsRoutes(deps));
  app.route('/api/users', userRoutes(deps)); // 用户主页的资料（第三批）
  app.route('/api/family', familyRoutes(deps)); // T-368 今日装扮
  app.route('/api/people-graph', peopleGraphRoutes({db,sessions,media,familySharing:store.familySharing}));
  // 媒体来源（03-媒体来源.md）。/api/admin/media 要挂在 /api/admin 前面。
  const adminMediaRouter = adminMediaRoutes(deps);
  deps.adminMediaView = () => adminMediaRouter.current({ live: false });
  app.route('/api/admin/media', adminVideoRoutes(deps)); // 0.6.11：可上传的库、回收文件夹
  app.route('/api/admin/media', adminBackupRoutes(deps)); // BI3：GET /api/admin/media/backup（每人几台设备，只有数量）
  app.route('/api/admin/media', adminImmichRoutes(deps)); // Immich 的管理员接口；排在前面，PUT /photos 带 source 时由它处理
  app.route('/api/admin/media', adminMediaRouter);
  app.route('/api/media', mediaConfigRoutes(deps));
  app.route('/api/emby', embyBindingRoutes(deps));
  app.route('/api/immich', immichBindingRoutes(deps));
  app.route('/api/immich', immichTailRoutes(deps));
  app.route('/api/photos', photosIntelRoutes(deps));
  app.route('/api/photos', photosPreviewRoutes(deps));
  app.route('/api/photos/shotclean', shotCleanRoutes(deps));
  app.route('/api/photos', photoCullRoutes(deps));
  if (config.phoneSync === true) {
    const { phoneSyncRoutes } = require('./phone-sync/routes.mjs');
    app.route('/api/photos/phone-sync', phoneSyncRoutes(deps, media.phoneSync));
  }
  app.route('/api/photos/backup', backupRoutes(deps)); // BI3：照片备份；排在两组照片路由前面，这一组自己兜底 404，不落到后面的 /:id
  app.route('/api/photos', photosSocialRoutes(deps)); // Immich v3 原生相册活动与伙伴设置；只代理，不落本地副本
  app.route('/api/photos/albums', photosAlbumRoutes(deps));
  app.route('/api/photos/memories', photosMemoryRoutes(deps));
  app.route('/api/photos', immichLockRoutes(deps));
  app.route('/api/photos', photoLibraryOrganizeRoutes(deps));
  app.route('/api/photos', photosSearchRoutes(deps));
  app.route('/api/photos', immichPhotoRoutes(deps)); // 照片来源是 Immich 时由它处理；不是就让给下面的 Emby 版
  app.route('/api/photos', photoRoutes(deps));
  app.route('/api/videos/reco', recoRoutes(deps)); // R1：视频推荐
  app.route('/api/videos', videoExtraRoutes(deps)); // 0.6.11：上传、截取、吸附、拍摄
  app.route('/api/videos', videoRoutes(deps));
  app.route('/api/sets', setRoutes(deps)); // 刷图套图（03-媒体来源.md「刷图（套图）」）
  app.route('/api/geo', geoRoutes(deps)); // 动态定位（06-定位.md）
  app.route('/api/admin/geo', adminGeoRoutes(deps)); // 要挂在 /api/admin 前面
  app.route('/api/admin/reco', adminRecoRoutes(deps)); // R1：推荐的汇总健康（要挂在 /api/admin 前面）
  app.route('/api/admin/chat', adminChatRoutes(deps));
  app.route('/api/admin/collab', adminCollabRoutes(deps));
  app.route('/api/admin/work', adminWorkRoutes(deps)); // 项目功能的使用名单、令牌签发；要挂在 /api/admin 前面
  app.route('/api/admin/idps', adminIdpRoutes(deps)); // SSO 身份提供方（第四批）；要挂在 /api/admin 前面
  app.route('/api/admin', adminRoutes(deps));
  // 家庭中心（login-hub）：/.well-known/openid-configuration、/oauth/*、/api/connect/v1/*；NWEB_OIDC_PROVIDER=on 才挂。要在 /api 兜底和静态页面前面。
  deps.oidc = mountOidcProvider(app, { db, config, store, sessions, wishpool, chatModule, log, ...(now ? { now } : {}) });
  app.all('/api/*', (c) => apiError(c, 404, 'not_found', '没有这个接口'));
  app.all('/api', (c) => apiError(c, 404, 'not_found', '没有这个接口'));

  // RSS、robots.txt、0.26.2 分享链接的跳转（第四批，routes/feeds.mjs）：不在 /api 下，要挂在静态页面前面。
  app.route('/', feedRoutes(deps));
  // 前端页面（NWEB_WEB_DIR，见 static.mjs）。公开动态的分享页注入元信息（feeds.shareMeta）。
  // 0.6.5：聊天的实时定位共享（05 §25）不依赖 NWEB_GEO_PROVIDER——页面总是放行 navigator.geolocation（geolocation=(self)：浏览器照样
  // 逐站询问用户）；NWEB_GEO_PROVIDER=off 时它的地图用 OSM 直连，所以 img-src 也带上 OSM 瓦片来源（其他模式同 tileOrigins）。
  // 开关是实例设置，运行中可变，页面头按「可能用到」给。
  // 页面头（CSP 的图片来源、NView 的 frame-src）依赖定位提供方和 nviewFrameSrc（实例设置，运行中可改）：变了就重建静态处理器。
  const buildStatic = () => {
    const geoCfg = config.geo ?? parseGeoConfig({});
    const liveImgOrigins = geoCfg.provider === 'off' ? [OSM_TILE_ORIGIN] : tileOrigins(geoCfg);
    return createStaticHandler({
      webDir: config.webDir, imgOrigins: liveImgOrigins, geolocation: true,
      htmlMeta: config.features?.posts === false ? null : (pathname) => (config.requireLogin === true ? null : feeds.shareMeta(pathname)), robots: feeds.robotsHeader, nviewFrameSrc: config.nviewFrameSrc,
      brand: config.brand && { ...config.brand, theme: config.theme?.name ?? config.brandTheme, version: config.brandVersion, features: config.features },
      brandFiles: config.brandFiles,
    });
  };
  let staticHandler = buildStatic();
  let staticFor = [config.geo, config.nviewFrameSrc, config.theme?.name];
  liveCfg.onChange(() => {
    if (staticFor[0] !== config.geo || staticFor[1] !== config.nviewFrameSrc || staticFor[2] !== config.theme?.name) {
      staticHandler = buildStatic(); staticFor = [config.geo, config.nviewFrameSrc, config.theme?.name];
    }
  });
  app.all('*', (c, next) => staticHandler(c, next));

  // 预料之中的错误（AppError）按它的 code 回；其他错误给一句中文，不打印错误内容（防止夹带秘密）。
  app.onError((err, c) => {
    if (err instanceof AppError) return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
    return apiError(c, 500, 'internal', '服务器出错了，请稍后再试');
  });

  // 给测试用（推送、store、聊天服务 app.chat.notifySystem 等）。
  app.push = push;
  app.video = video;
  app.offline = offline;
  app.reco = reco;
  app.sora = sora;
  app.backup = media.backup; // BI3
  app.store = store;
  app.media = media;
  app.imaging = imaging;
  app.photoSets = photoSets;
  app.geo = geoService;
  app.imgProxy = imgProxy;
  app.webhooks = webhooks;
  app.sso = sso;
  app.embeds = embeds; // 0.6.12：合并测试直接调删除拦截（video/embed.mjs assertNotUsed）
  app.feeds = feeds;
  app.outbound = outbound;
  app.photoAnalyze = photoAnalyze;
  app.chat = chatModule.chat;
  app.hub = chatModule.hub;
  app.immichTail = tail;
  app.chatStore = chatModule.chatStore;
  app.collab = collab;
  app.work = work;
  app.workAccess = workAccess;
  app.chatModule = chatModule;
  Object.defineProperty(app, 'agentChannel', { get: () => chatModule.agentChannel });
  app.live = liveCfg;
  return app;
}

async function prepareConfig(env) {
  const config = loadBrandedConfig(env);
  const issues = [];
  let brandFiles;
  try { brandFiles = await prepareBrandAssets(config.brandAssets.iconPath); }
  catch (err) { issues.push(err.message); }
  try {
    if (!statSync(config.dataDir).isDirectory()) throw new Error();
    accessSync(config.dataDir, fsConst.W_OK | fsConst.X_OK);
  } catch { issues.push('NWEB_DATA_DIR：请挂载容器用户可写的数据目录，例如 /data/files'); }
  if (config.dbPath !== ':memory:') {
    try {
      accessSync(dirname(config.dbPath), fsConst.W_OK | fsConst.X_OK);
      if (existsSync(config.dbPath)) {
        if (!statSync(config.dbPath).isFile()) throw new Error();
        accessSync(config.dbPath, fsConst.R_OK | fsConst.W_OK);
      }
    } catch { issues.push('NWEB_DB_PATH：请指定可写卷内的数据库文件路径，例如 /data/nweb.db'); }
  }
  if (issues.length) throw new ConfigError(issues.join('\n'));
  return Object.freeze({...config, brandFiles});
}

export async function runCheck(env = process.env) {
  try {
    await prepareConfig(env);
    return {ok: true, issues: []};
  } catch (err) {
    return {ok: false, issues: [err instanceof ConfigError ? err.message : '配置检查失败']};
  }
}

async function main() {
  if (process.argv[2] && process.argv[2] !== 'check') {
    console.error('启动服务请省略参数，检查配置请使用 check。');
    process.exitCode = 2;
    return;
  }
  let config, db;
  try {
    config = await prepareConfig(process.env);
    if (process.argv[2] === 'check') {
      console.log('NWEB check: OK');
      return;
    }
    db = openDb(config.dbPath);
    migrate(db);
  } catch (err) {
    if (err instanceof ConfigError || err instanceof DbError) {
      console.error(err.message);
      process.exit(1);
    }
    throw err;
  }
  const sharp = await loadSharp();
  const app = createApp({ config, db, sharp, webhookOpts: { autoStart: true } });
  process.once('exit', () => { app.immichTail.stop(); app.sora.stop(); app.push.close(); app.photoAnalyze.stop(); });
  app.sora.start();
  app.webhooks.start(); // 投递队列：把上次没发完的捡起来，之后每 5 秒看一次
  if (config.features?.videos !== false) app.video.start(); // 0.6.11：上次没做完的截取 / 发布接着做，没发出的拍摄补发
  if (config.features?.photos !== false) {
    app.immichTail.start(); // 线 2：相册通知、时间线实时刷新（轮询，见 media/immich-tail.mjs 头注释）
    app.backup.start(); // BI3：每 30 分钟清过期的续传临时文件
    app.photoAnalyze.start(); // Mac 照片兜底：配置打开时按分页扫描、受限并发处理
    app.push.startUploadReminder(); // T-056：按每台设备本地窗口约每 20 分钟发一次静默唤醒
  }
  if (config.features?.photos !== false && app.media.phoneSync) {
    const reconcile=()=>app.media.phoneSync.pairs.syncAlbums().catch(()=>{});
    reconcile();setInterval(reconcile,60_000).unref();
  }
  // 发进动态的 Immich 照片评分没写成的（当时 Immich 连不上）：每小时再试一次（13 §4.2 第 4 条）。不带条目、不带动态内容进日志。
  setInterval(() => { app.media.photoEdit?.identities.expireDrafts(); app.media.photoRefs?.retryPendingRatings().catch(() => {}); }, 3600_000).unref();
  // BI3：照片备份的单个请求体可能是几 GB 的视频、走好几分钟。Node 默认 300 秒收不完整个请求就回 408（requestTimeout），这里关掉；
  // 请求头仍限 60 秒（headersTimeout）；备份上传自己另有「120 秒一个字节都不动就断」（media/backup-service.mjs idleMs）。
  // 这两个值只能在建服务器时给（建好以后再改不生效，实测 Node 22）。
  serve({ fetch: app.fetch, port: config.port, serverOptions: { requestTimeout: 0, headersTimeout: 60_000 } }, () => {
    console.log(`${config.brandName} ${config.brandVersion} 已启动，监听端口 ${config.port}；NWEB_TRUST_PROXY=${config.trustProxy ? 'on' : 'off'}`);
    console.log(sharp ? `图像处理：sharp ${sharp.versions?.sharp ?? ''}（libvips ${sharp.versions?.vips ?? ''}；HEIC 是否能解码取决于 libheif 的编解码器，预编译包不能）`
      : '提示：没有加载到 sharp，动态附件的缩略图一律回原图、上传时不读图片宽高（见 04 说明文档「第二批」）');
    if (!existsSync(join(config.webDir, 'index.html'))) console.log('提示：NWEB_WEB_DIR 里没有 index.html，打开页面只会看到一句说明（见 README「首次部署五步」）');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
