// 0.6.6 起：「项目级全局变量」的登记（0.6.10 加 workspace / nav；其余 services / assistant / geo / stt / push / security / appearance / defaults）。
// 每一项的类型、取值范围、默认值、对应的环境变量（env；没有 = 只能在设置里改）、是否密钥（只写）、是否危险（前端二次确认）。
// 取值优先级见 effective-config.mjs：库里的值 > 环境变量 > 默认值。跨项的校验（例如「选了 channel 必须有 agent 和令牌」）不在这里：
// 由 effective-config.mjs 用同一份解析器（config.mjs 的 parseDynamicSections）整体验一遍，所以规则只有一份。
// 存放：每组一条 nweb_instance_setting（key = 'instance.<组>'），值是扁平键的嵌套 JSON；密钥项加密存（secret-box，aad = instance:<组>:<键>）。

import { SERVICES, LANGS, READ_STATES, DEFAULT_NAV_ORDER, checkName, AGENT_NAME, SLUG_RE } from './config.mjs';
import { THEMES } from './deployment-config.mjs';
import { isAvatarDataUri } from './avatar.mjs';

const TOKEN_RE = /^[\x21-\x7e]{16,512}$/;
const tokenOk = (v) => v === '' || TOKEN_RE.test(v);
const TOKEN_HINT = '16–512 个可打印的 ASCII 字符（不含空格）；留空 = 清除';
const nameOk = (v) => v === '' || checkName(v) === null;
const tzOk = (v) => { if (v === '') return true; try { new Intl.DateTimeFormat('en-US', { timeZone: v }); return true; } catch { return false; } };
const httpUrlOk = (v) => { if (v === '') return true; try { const u = new URL(v); return (u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password; } catch { return false; } };

const on = (group, key, env, dflt, extra = {}) => ({ group, key, type: 'bool', default: dflt, effective: true, scope: 'backend', ...(env ? { env } : {}), ...extra });
const str = (group, key, env, extra = {}) => ({ group, key, type: 'string', default: '', maxLength: 512, effective: true, scope: 'backend', ...(env ? { env } : {}), ...extra });
const int = (group, key, env, dflt, min, max, extra = {}) => ({ group, key, type: 'int', default: dflt, min, max, effective: true, scope: 'backend', ...(env ? { env } : {}), ...extra });
const enm = (group, key, env, dflt, values, extra = {}) => ({ group, key, type: 'enum', default: dflt, options: values.map((value) => ({ value, effective: true })), effective: true, scope: 'backend', ...(env ? { env } : {}), ...extra });
const list = (group, key, env, dflt, extra = {}) => ({ group, key, type: 'stringList', default: dflt, maxItems: 50, maxLength: 200, effective: true, scope: 'backend', ...(env ? { env } : {}), ...extra });
const secret = (group, key, env, extra = {}) => ({ group, key, type: 'string', default: '', maxLength: 600, secret: true, effective: true, scope: 'backend', ...(env ? { env } : {}), ...extra });

export { THEMES };
export const GLOBAL_GROUPS = Object.freeze(['services', 'workspace', 'nav', 'assistant', 'geo', 'stt', 'push', 'security', 'appearance', 'video', 'reco', 'photoai', 'defaults']);

const services = SERVICES.flatMap((svc) => {
  const U = svc.toUpperCase();
  return [
    ...LANGS.map((lang) => str('services', `${svc}.name.${lang}`, `NWEB_SVC_${U}`, { maxLength: 40, check: nameOk, checkHint: '1–40 个字，不含 | { } 和控制字符；留空 = 用前端字典里的默认名（界面语言没填时跟随英文名）',
      ...(lang === 'en' ? { danger: true } : {}) })),
    str('services', `${svc}.slug`, `NWEB_SVC_${U}_SLUG`, { maxLength: 32, check: (v) => v === '' || SLUG_RE.test(v), checkHint: '只能用小写字母 a-z、数字和 -，1–32 位；留空 = 由英文名自动生成', danger: true }),
  ];
});

const assistantLangs = (base, extra) => LANGS.map((lang) => str('assistant', `${base}.${lang}`, base === 'assistantName' ? 'NWEB_ASSISTANT_NAME' : undefined, extra));

export const GLOBAL_FIELDS = Object.freeze([
  // ---- 服务名称与路径（services）：4 个服务 × （三语名称 + 路径名）----
  ...services,
  // 0.6.10：底部标签栏 / 顶部标签栏 / 侧栏的顺序，四个稳定服务键恰好各一次。
  list('nav', 'order', 'NWEB_NAV_ORDER', DEFAULT_NAV_ORDER, { kind: 'order', maxItems: 4, maxLength: 6,
    options: SERVICES.map((value) => ({ value, effective: true })), scope: 'frontend' }),
  // 0.6.10：成员空间叫法；各语言留空均由前端字典决定，不跟随英文。
  ...LANGS.map((lang) => str('workspace', `name.${lang}`, undefined, { maxLength: 40, check: nameOk,
    checkHint: '1–40 个字，不含 | { } 和控制字符；留空 = 用该语言前端字典里的默认叫法', scope: 'frontend' })),
  // ---- 助手（assistant）：Agent / 家庭助手的显示名、头像、简介，桥与令牌 ----
  enm('assistant', 'assistantBridge', 'NWEB_ASSISTANT_BRIDGE', 'off', ['off', 'echo', 'http', 'channel']),
  str('assistant', 'assistantAgent', 'NWEB_ASSISTANT_AGENT', { maxLength: 64, check: (v) => v === '' || AGENT_NAME.test(v), checkHint: '字母或数字开头，字母、数字、下划线、连字符，最多 64 位（例如 sora）' }),
  ...assistantLangs('assistantName', { maxLength: 40, check: nameOk, checkHint: '1–40 个字，不含 | { } 和控制字符；留空 = 默认叫法（家庭助手 / Home Assistant / ホームアシスタント）' }),
  str('assistant', 'assistantAvatarUrl', undefined, { maxLength: 400 * 1024, check: (v) => v === '' || isAvatarDataUri(v), checkHint: 'PNG / JPEG / GIF / WebP 的 data URI，最大 256 KiB（同用户头像）；留空 = 没有头像', scope: 'frontend' }),
  ...assistantLangs('assistantIntro', { maxLength: 200, scope: 'frontend' }),
  str('assistant', 'assistantUrl', 'NWEB_ASSISTANT_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http:// 或 https:// 地址，不带用户名密码（桥设成 http 时用）' }),
  secret('assistant', 'assistantToken', 'NWEB_ASSISTANT_TOKEN', { check: tokenOk, checkHint: TOKEN_HINT, generatable: true }),
  secret('assistant', 'agentToken', 'NWEB_AGENT_TOKEN', { check: (v) => v === '' || v.split(',').every((t) => TOKEN_RE.test(t.trim())), checkHint: `${TOKEN_HINT}；换令牌时可写多个，逗号分隔（新旧并存）`, generatable: true, danger: true }),
  int('assistant', 'assistantMaxConversations', 'NWEB_ASSISTANT_MAX_CONVERSATIONS', 50, 1, 500),
  int('assistant', 'assistantTimeoutSec', 'NWEB_ASSISTANT_TIMEOUT_SEC', 60, 5, 600),
  secret('assistant', 'notifyToken', 'NWEB_NOTIFY_TOKEN', { check: tokenOk, checkHint: TOKEN_HINT, generatable: true }),
  int('assistant', 'chatLiveTimeoutSec', 'NWEB_CHAT_LIVE_TIMEOUT_SEC', 300, 60, 3600),
  // ---- 定位（geo）----
  enm('geo', 'geoProvider', 'NWEB_GEO_PROVIDER', 'osm', ['osm', 'geoapify', 'off']),
  enm('geo', 'geoFallback', 'NWEB_GEO_FALLBACK', 'osm', ['osm', 'off']),
  secret('geo', 'geoapifyKey', 'NWEB_GEO_GEOAPIFY_KEY', { check: (v) => v === '' || /^[A-Za-z0-9_-]{8,128}$/.test(v), checkHint: '8–128 位字母、数字、- 或 _；留空 = 清除' }),
  int('geo', 'geoDailyCreditCap', 'NWEB_GEO_DAILY_CREDIT_CAP', 2400, 0, 3000),
  str('geo', 'geoContact', 'NWEB_GEO_CONTACT', { maxLength: 200 }),
  str('geo', 'geoOverpassUrl', 'NWEB_GEO_OVERPASS_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http(s) 地址；留空 = 公共实例' }),
  str('geo', 'geoPhotonUrl', 'NWEB_GEO_PHOTON_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http(s) 地址；留空 = 公共实例' }),
  str('geo', 'geoGeoapifyApiUrl', 'NWEB_GEO_GEOAPIFY_API_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http(s) 地址；留空 = 官方地址' }),
  str('geo', 'geoGeoapifyTileUrl', 'NWEB_GEO_GEOAPIFY_TILE_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http(s) 地址；留空 = 官方地址' }),
  enm('geo', 'geoCache', 'NWEB_GEO_CACHE', 'db', ['db', 'memory']),
  // ---- 语音转写与合成（stt）----
  str('stt', 'sttUrl', 'NWEB_STT_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http(s) 基地址（形如 http://voice.example.invalid:8000/v1）；留空 = 关闭转写' }),
  secret('stt', 'sttToken', 'NWEB_STT_TOKEN', { check: tokenOk, checkHint: TOKEN_HINT }),
  str('stt', 'sttModel', 'NWEB_STT_MODEL', { default: 'whisper-1', maxLength: 128, check: (v) => /^[A-Za-z0-9._:/-]{1,128}$/.test(v), checkHint: '字母、数字和 . _ : / -，最多 128 个字符' }),
  int('stt', 'sttTimeoutMs', 'NWEB_STT_TIMEOUT_MS', 900_000, 1000, 1_800_000),
  int('stt', 'sttMaxSeconds', 'NWEB_STT_MAX_SECONDS', 300, 1, 300),
  enm('stt', 'ttsBridge', 'NWEB_TTS_BRIDGE', 'off', ['off', 'http']),
  str('stt', 'ttsUrl', 'NWEB_TTS_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http(s) 地址，不带用户名密码' }),
  secret('stt', 'ttsToken', 'NWEB_TTS_TOKEN', { check: tokenOk, checkHint: TOKEN_HINT }),
  // ---- 推送（push）：VAPID 密钥对要么都设要么都不设；换了密钥对，所有设备的订阅失效，要重新打开推送 ----
  str('push', 'vapidPublic', 'NWEB_VAPID_PUBLIC', { maxLength: 128, danger: true, check: (v) => v === '' || /^[A-Za-z0-9_-]{80,100}$/.test(v), checkHint: 'npx web-push generate-vapid-keys 输出的 Public Key' }),
  secret('push', 'vapidPrivate', 'NWEB_VAPID_PRIVATE', { danger: true, check: (v) => v === '' || /^[A-Za-z0-9_-]{40,50}$/.test(v), checkHint: 'npx web-push generate-vapid-keys 输出的 Private Key；留空 = 清除' }),
  str('push', 'vapidSubject', 'NWEB_VAPID_SUBJECT', { maxLength: 300, check: (v) => v === '' || /^mailto:[^\s@]+@[^\s@]+$/.test(v) || /^https:\/\/\S+$/.test(v), checkHint: 'mailto: 或 https: 开头，例如 mailto:ops@example.com' }),
  list('push', 'pushAllowHosts', 'NWEB_PUSH_ALLOW_HOSTS', []),
  // ---- 安全与网络（security）----
  on('security', 'outboundHttp', 'NWEB_OUTBOUND_HTTP', false, { danger: true }),
  on('security', 'patAdminScope', 'NWEB_PAT_ADMIN_SCOPE', false, { danger: true }),
  list('security', 'corsOrigins', 'NWEB_CORS_ORIGINS', []),
  list('security', 'nviewFrameSrc', 'NWEB_NVIEW_FRAME_SRC', ["'self'", 'https:']),
  on('security', 'imgProxy', 'NWEB_IMG_PROXY', true),
  // ---- 外观（appearance）：只有 theme（主题色：强调色与侧栏等有色界面的淡色调，不改变内容区背景；没有纹路）。管理员按项目统一设置，用户不能单独设置（用户级设置里的 theme 只是深浅色）----
  enm('appearance', 'theme', undefined, 'default', THEMES, { scope: 'frontend' }),
  // 0.6.8 / fx2：glass（液态玻璃色调浓度）：整数 0–100，0 = 最通透、100 = 色调最浓；连续滑块；没有环境变量。管理员统一设置，用户不能单设
  int('appearance', 'glass', undefined, 15, 0, 100, { scope: 'frontend', kind: 'range', step: 1, continuous: true, checkHint: '0–100 的整数百分比：默认 15%；开启“降低透明度”时使用 100%。' }),
  // ---- 0.6.11 视频截取（video）：怎么编码。没有环境变量；可上传的库、片段文件夹跟着 Emby 的库走，在媒体来源那组接口里（/api/admin/media/upload）----
  // clipMode：auto = 硬件重新编码（切口精确到帧），硬件不可用或失败时自动改成直接截取；copy = 一律直接截取（不重新编码）
  enm('video', 'clipMode', undefined, 'auto', ['auto', 'copy']),
  // clipCodec：auto = 10-bit 或 HEVC 的原片出 HEVC，其余出 H.264；hevc / h264 = 一律用这种
  enm('video', 'clipCodec', undefined, 'auto', ['auto', 'hevc', 'h264']),
  // ---- R1 视频推荐（reco）：没有环境变量。每个成员自己的开关（用不用我的观看记录、参考家里人、允许 Sora 读）在 /api/videos/reco/prefs ----
  // recoEnabled：整个推荐开关；recoRetentionDays：NWEB 自己记的观看记录留多久；recoTimeZone：算「几点看的」用的时区（IANA 名，空 = 服务器本地）；
  // recoSoraAccess：允许助手（Sora）经 /api/agent/reco 读写成员的推荐数据（还要成员本人打开，默认都关）
  on('reco', 'recoEnabled', undefined, true),
  on('reco', 'soraAutoDrafts', undefined, true),
  // Sora 写作：开关关闭时仍可建出本地模板卡；已存在的卡只允许用户手动改写。
  on('reco', 'soraWritingEnabled', undefined, false),
  // 0 = 自动按当前有效家庭成员数 × 2；正数 = 实例每天所有写作调用总上限。
  int('reco', 'soraWritingDailyLimit', undefined, 0, 0, 100_000),
  int('reco', 'recoRetentionDays', undefined, 365, 30, 1825),
  str('reco', 'recoTimeZone', undefined, { maxLength: 64, check: tzOk, checkHint: 'IANA 时区名，例如 Asia/Tokyo；留空 = 服务器本地时区' }),
  on('reco', 'recoSoraAccess', undefined, false, { danger: true }),
  // Mac 照片兜底：地址、启停、并发和小时上限可由管理员在实例设置里即时调整。
  on('photoai', 'macAnalyzeEnabled', 'NWEB_PHOTO_AI_MAC_ENABLED', false),
  str('photoai', 'macAnalyzeUrl', 'NWEB_PHOTO_AI_MAC_URL', { maxLength: 2048, check: httpUrlOk, checkHint: 'http:// 或 https:// 开头的 Mac 照片分析与渲染服务地址。' }),
  int('photoai', 'macAnalyzeConcurrency', 'NWEB_PHOTO_AI_MAC_CONCURRENCY', 1, 1, 8),
  int('photoai', 'macAnalyzeHourlyLimit', 'NWEB_PHOTO_AI_MAC_HOURLY_LIMIT', 60, 0, 10000),
  // ---- 默认值（defaults）----
  enm('defaults', 'defaultLang', 'NWEB_DEFAULT_LANG', 'en', LANGS),
  enm('defaults', 'postVisibility', 'NWEB_POST_VISIBILITY', 'workspace', ['private', 'workspace', 'public']),
  enm('defaults', 'readState', 'NWEB_READ_STATE', 'emby', READ_STATES),
]);
