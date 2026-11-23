// 前端启动时取的公开配置（不需登录）：
//   0.6.11：video = { upload:{enabled}, clip:{enabled}, capture:{enabled, capsuleSec}, embed:{enabled} }（只有开关，见 10-视频与嵌入-接口契约.md §1.1）。
//   0.6.10：workspace.name = { en, zh, ja }（空串交给该语言前端字典）；nav.order = 四个稳定服务键的全排列（NWEB_NAV_ORDER 未设时默认 posts/photos/videos/chat）。
//   0.6.8 / fx2：theme 多一个 glass（0–100，液态玻璃色调浓度，默认 15；旧值由 v69 一次迁移）。
//   0.6.6：theme: { name }（default | pink | sky | lavender | bluepurple | mint | peach | cream | pinkblue；管理员按项目统一设置，登录页也用；只存名字，颜色由前端实现）；
//   chat.assistant = { enabled, available, name: {en,zh,ja}, avatarUrl, intro: {en,zh,ja}, mode }（助手的显示名与头像，管理员在实例设置 assistant 组里改）。
//   GET /api/config → { langs: ['en','zh','ja'], defaultLang, services, routing: 'path', push: { enabled, vapidPublicKey }, publicMedia, needsSetup }
// needsSetup：库里一个用户都没有（停用的也算）时为 true，前端显示首次启动引导页（每次请求现查）。
// publicMedia：{ photos, videos }，未登录时有没有标了 public 的照片库 / 视频库可看（每次请求现查，管理员改了立即生效）。
// services.<id> = { slug, names }（id ∈ photos / videos / posts / chat，四个总是都在）：
//   slug  前端路径名（/<slug>/…），见 config.mjs「服务的路径名」；
//   names { en, zh, ja } 或 null（没设，前端用字典里的默认名）；某个语言是 null 时同样用字典默认名。
// routing：'path' = 由 NWeb 后端提供页面，前端用真实路径 /<slug>/… 而不是哈希（未知路径后端都回 index.html）。
//
// posts（第二批，每次请求现读实例设置，管理员改了立即生效）：
//   { reactions: [表情…], allowComments: true, allowReactions: true, contentLengthLimit, disallowPublicVisibility, enableDoubleClickEdit }
//   allowComments / allowReactions：0.26.2 没有这两个开关（MEMO_RELATED 只有 5 个键），恒为 true；留着字段，以后加开关时前端不用改。
//
// push.vapidPublicKey 是 VAPID 公钥（本来就是公开的，浏览器订阅时要用），推送没开时为 null；私钥绝不出现。
// geo（动态定位，06-定位.md；每次请求现读管理员设置）：{ enabled, map }。enabled = 位置功能可用（env 不是 off 且管理员没关）；
//   map = 有地图可画（管理员没关地图，且有可用的瓦片来源）。地图的具体配置要登录后取 /api/geo/config。
// chat（聊天模块，05-聊天.md §10.1）：{ enabled, assistant: {available, name, mode}, transcription, maxVoiceSec, maxVoiceBytes, maxUploadBytes, voiceMimes, notifyInbound }。
// instance（第三批）：实例的简介、Logo、一周从哪天开始、是否禁止改用户名 / 显示名（GENERAL 里前端要用的几项）。
// auth（第四批）：{ idps: [{id, title}], passwordAuthForUsers, rss }——登录页要显示哪些单点登录按钮、普通用户还能不能用密码登录
//   （实例设置 disallowPasswordAuth 且有可用的提供方时为 false；管理员始终能用密码）、RSS 开没开。
// product：null（未限制模块）或 { modules, home }；仅供前端显示入口，后端路由和任务不变。
// 这里是白名单：只返回公开字段，绝不把 config 整个或其他环境变量带出去（令牌、助手地址都不出现）。
// 与语言无关：不看 Accept-Language，未登录时选哪种语言由前端按浏览器语言决定（见 01-架构.md）。
// 只有稳定的数据，没有给人看的句子。

import { Hono } from 'hono';
import { identify } from './auth.mjs';
import { BRAND_FEATURE_KEYS, LANGS, SERVICES } from '../config.mjs';
import { DEFAULT_SLUGS } from '../app-url.mjs';
import { publicInstance } from '../instance-schema.mjs';

export function publicConfig(config) {
  const services = {};
  for (const svc of SERVICES) {
    const names = config.services?.[svc] ?? null;
    services[svc] = {
      slug: config.slugs?.[svc] ?? DEFAULT_SLUGS[svc],
      names: names ? Object.fromEntries(LANGS.map((l) => [l, names[l] ?? null])) : null,
    };
  }
  const webEnabled = Boolean(config.push?.enabled);
  const apnsEnabled = Boolean(config.apns?.enabled);
  const push = {
    enabled: webEnabled || apnsEnabled,
    vapidPublicKey: webEnabled ? config.push.publicKey : null,
    ...(apnsEnabled ? { transports: { web: webEnabled, apns: true } } : {}),
  };
  const features = config.features && typeof config.features === 'object'
    ? Object.fromEntries(Object.entries(config.features).filter(([key, value]) => typeof value === 'boolean' && BRAND_FEATURE_KEYS.includes(key)))
    : null;
  const out = { langs: [...LANGS], defaultLang: config.defaultLang, services, routing: 'path', push };
  if (config.brand) {
    // Only public display fields are returned. Asset paths, bundle metadata and
    // deployment directories stay in the server-side config object.
    out.brand = {
      name: String(config.brand.name ?? config.brandName ?? ''),
      shortName: String(config.brand.shortName ?? config.brand.name ?? config.brandName ?? ''),
      themeColor: String(config.brand.themeColor ?? '#0A6CFF'),
      loginText: String(config.brand.loginText ?? ''),
    };
  }
  if (features) out.features = features;
  if (config.directBase) out.directBase = config.directBase;
  return out;
}

export function configRoutes({ config, store, media, geoService, chat, imgProxy, sso, video, sessions }) {
  const r = new Hono();
  r.get('/', identify({sessions}), async (c) => {
    await video.ready();
    // 0.6.6：服务名、路径名、推送公钥、主题都是实例设置（运行中可改），每次现算。
    const featureFlags = config.features && typeof config.features === 'object' ? config.features : null;
    const nav = config.nav && featureFlags
      ? { ...config.nav, order: (config.nav.order ?? []).filter((item) => item === 'board' ? featureFlags.board !== false : featureFlags[item] !== false) }
      : config.nav;
    const body = { ...publicConfig(config), theme: { name: config.theme?.name ?? 'default', glass: config.theme?.glass ?? 15 }, workspace: config.workspace, nav };
    const m = store.instance.memoRelated();
    const posts = {
      reactions: m.reactions, allowComments: true, allowReactions: true, contentLengthLimit: m.contentLengthLimit,
      disallowPublicVisibility: m.disallowPublicVisibility, enableDoubleClickEdit: m.enableDoubleClickEdit,
      imgProxy: Boolean(imgProxy?.enabled), // 0.4.0：正文外部图片可经 /api/posts/img?u= 显示（NWEB_IMG_PROXY）
    };
    const geo = geoService ? geoService.publicFlags() : { enabled: false, map: false };
    // instance（第三批）：实例 GENERAL 里前端要用的几项（0.26.2 GetInstanceSetting(GENERAL) 本来就是公开的）：
    //   { description, logoUrl, weekStartDayOffset, disallowChangeUsername, disallowChangeNickname }；每次现读。
    const instance = publicInstance({ general: store.instance.raw('GENERAL') });
    const idps = sso ? sso.usable().map((i) => ({ id: i.id, title: i.name })) : [];
    const auth = { idps, passwordAuthForUsers: !(store.instance.general().disallowPasswordAuth === true && idps.length > 0), rss: store.nwebInstance.get().rssEnabled };
    // chat.liveLocationMap（0.6.5，05 §25.7）：实时定位共享的地图瓦片模板与署名（形状同 /api/geo/config 的 tiles / attribution）。
    // 位置功能关着也给（回退到 OSM 直连）；实时定位共享关着为 null。
    const chatCfg = chat.publicConfig();
    if (featureFlags && featureFlags.chat === false) {
      chatCfg.enabled = false;
      chatCfg.liveLocation = false;
    }
    const liveMap = chatCfg.liveLocation ? (geoService ? geoService.liveMapConfig() : null) : null;
    const userId = c.get('userId');
    const photos = userId != null && media.immich?.active() ? { features: media.immich.features(userId) } : null;
    if (photos) c.header('Cache-Control','private, no-store');
    const availableMedia = media.publicAvailability();
    const publicMedia = featureFlags ? {
      photos: featureFlags.photos !== false && availableMedia.photos === true,
      videos: featureFlags.videos !== false && availableMedia.videos === true,
    } : availableMedia;
    const videoFlags = video.publicFlags();
    const videoConfig = featureFlags?.videos === false
      ? Object.fromEntries(Object.entries(videoFlags).map(([key, value]) => [key, value && typeof value === 'object' ? { ...value, enabled: false } : (typeof value === 'boolean' ? false : value)]))
      : videoFlags;
    return c.json({ ...body, ...(photos ? {photos} : {}), posts, geo, chat: { ...chatCfg, liveLocationMap: liveMap }, publicMedia, video: videoConfig, instance, auth, needsSetup: store.users.count() === 0, product: config.product ?? null });
  });
  return r;
}
