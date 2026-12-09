// 读取并校验环境变量。键名见 01-架构.md 第 4 节。
//
// 规则：
// - 只报「哪个键有问题」，绝不打印键的值（值里可能有密钥）。
// - 直连库（第 1 批）：NWEB_DB_PATH 是 NWeb 自己的库文件（不存在时首次启动新建，所在目录必须已存在），
//   NWEB_DATA_DIR 是附件等文件的数据目录（必须已存在、可写）。NWEB_TRUST_PROXY=on 时按 X-Forwarded-For 识别来源地址（限速用）。
// - 必填的只有下面 REQUIRED 里的键；其余都是可选的（NWEB_POST_VISIBILITY、媒体来源的两个键、NWEB_WEB_DIR 等）。
// - 媒体来源（03-媒体来源.md）：正式配置在管理员设置里（nweb_instance_setting）。NWEB_EMBY_URL 只是可选的初始值
//   （库里还没有 Emby 配置时给管理员设置页预填地址），不设也能启动。NWEB_READ_STATE = emby（默认）| local | off，
//   决定照片的「已读」存在哪里。
// - NWEB_WEB_DIR：前端静态文件目录（默认 ./web，相对路径按进程的工作目录解析；镜像里是 /app/web）。目录不存在时照常启动，
//   / 返回一句纯文本说明。
// - NWEB_ALLOW_DELETE 这一轮固定 off：如果有人设成别的值，直接拒绝启动，避免误以为删除已接通。
// - 多语言和服务名（01-架构.md「字典、多语言、服务名、管理员」）：NWEB_DEFAULT_LANG、NWEB_SVC_PHOTOS/VIDEOS/POSTS/CHAT，
//   以及聊天模块用的 NWEB_ASSISTANT_AGENT，都是可选的；写了但写法不对时拒绝启动。
// - 推送（01-架构.md「推送」）：NWEB_VAPID_PUBLIC/PRIVATE/SUBJECT 三个要么都设、要么都不设；NWEB_PUSH_ALLOW_HOSTS 可选。

// NWeb 的可见性取值 private/workspace/public（和库里 PRIVATE/PROTECTED/PUBLIC 的对应关系只写在 store/codec.mjs 里）。
import { parsePathMap } from './video/path-map.mjs';
import { VISIBILITIES as POST_VISIBILITIES } from './store/codec.mjs';
import { createECDH } from 'node:crypto';
import { resolve as resolvePath } from 'node:path';
import { DEFAULT_SLUGS } from './app-url.mjs';
import { parseGeoConfig, GeoConfigError } from './geo/config.mjs';
import { parseImgProxyConfig, ImgProxyConfigError } from './img-proxy.mjs';
import { parseChatConfig } from './chat/config.mjs';
import { parsePhotoEdit } from './photoedit/config.mjs';
import { parseWorkConfig } from './work/config.mjs';
import { parseCollabConfig } from './collab/config.mjs';
import { parseApnsConfig } from './apns.mjs';
import { parseProductConfig } from './product-config.mjs';
import { FEATURE_DEFAULTS, FEATURE_ENV_KEYS } from './deployment-config.mjs';
export { parseCollabConfig } from './collab/config.mjs';
import { parseOidcClients } from './oidc-clients.mjs';

const REQUIRED = [
  'NWEB_PORT',
  'NWEB_PUBLIC_ORIGIN',
  'NWEB_DB_PATH',
  'NWEB_DATA_DIR',
  'NWEB_SECRET_KEY',
];

export class ConfigError extends Error {}

// 界面支持的语言（字典文件 dict/<lang>.json 在前端）。顺序就是 /api/config 里 langs 的顺序。
export const LANGS = Object.freeze(['en', 'zh', 'ja']);
// 回退语言：分语言写的服务名缺某个语言时先用它。
const FALLBACK_LANG = 'en';

// 服务名：环境变量键 → /api/config 里 services 的键。
const SERVICE_KEYS = Object.freeze({
  photos: 'NWEB_SVC_PHOTOS',
  videos: 'NWEB_SVC_VIDEOS',
  posts: 'NWEB_SVC_POSTS',
  chat: 'NWEB_SVC_CHAT',
});
export const SERVICES = Object.freeze(Object.keys(SERVICE_KEYS));
// 原有界面顺序：没有 NWEB_NAV_ORDER 时保持这个顺序；部署实例可以显式覆盖。
export const DEFAULT_NAV_ORDER = Object.freeze(['posts', 'photos', 'videos', 'chat']);

export function parseNavOrder(raw, key = 'NWEB_NAV_ORDER') {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!text) return DEFAULT_NAV_ORDER;
  const order = text.split(',').map((item) => item.trim());
  const valid = order.length === SERVICES.length
    && new Set(order).size === order.length
    && order.every((item) => SERVICES.includes(item));
  if (!valid) {
    throw new ConfigError(`环境变量 ${key} 必须是 ${SERVICES.join('、')} 各一次，以逗号分隔（不写 = 原顺序 ${DEFAULT_NAV_ORDER.join('、')}）`);
  }
  return Object.freeze(order);
}

// Deployment schema supplies the feature names, defaults and environment aliases.
export const BRAND_FEATURE_KEYS = Object.freeze(Object.keys(FEATURE_DEFAULTS));
export const DEFAULT_FEATURES = FEATURE_DEFAULTS;
const FEATURE_ENV = FEATURE_ENV_KEYS;

// 仅接受明确的开关写法。错误只指出键和允许写法，不回显输入（开关值可能来自
// 受保护的部署环境，且统一错误格式便于 `node src/server.mjs check` 逐项显示）。
function parseFeatureValue(raw, key) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const text = String(raw).trim().toLowerCase();
  if (text === 'on') return true;
  if (text === 'off') return false;
  throw new ConfigError(`环境变量 ${key} 只能是 on 或 off`);
}

export function parseFeatureFlags(env = process.env, brandFeatures = {}) {
  const defaults = { ...DEFAULT_FEATURES };
  if (brandFeatures && typeof brandFeatures === 'object' && !Array.isArray(brandFeatures)) {
    for (const key of BRAND_FEATURE_KEYS) {
      if (typeof brandFeatures[key] === 'boolean') defaults[key] = brandFeatures[key];
    }
  }
  const features = {};
  for (const key of BRAND_FEATURE_KEYS) {
    const explicit = parseFeatureValue(env[FEATURE_ENV[key]], FEATURE_ENV[key]);
    features[key] = explicit === null ? defaults[key] : explicit;
  }
  return Object.freeze(features);
}

const MAX_SERVICE_NAME = 40;

// 已读存在哪里：emby = Emby 的 PlayedItems；local = NWeb 的 nweb_media_state；off = 不提供已读。
export const READ_STATES = Object.freeze(['emby', 'local', 'off']);

// 一个服务名本身的规则：去掉首尾空白后 1–40 个字符；不能有控制字符；
// 不能有 |（分隔符）和 { }（前端字典用 {svc.photos} 这样的占位，服务名里带花括号会被当成占位再代入一次）。
export function checkName(name) {
  if (!name) return '名字不能是空的';
  if ([...name].length > MAX_SERVICE_NAME) return `名字最多 ${MAX_SERVICE_NAME} 个字`;
  if (/[\u0000-\u001f\u007f]/.test(name)) return '名字里不能有控制字符';
  if (/[|{}]/.test(name)) return '名字里不能有 |、{ 或 }';
  return null;
}

// 解析一个服务名环境变量。返回 null（没设，前端用字典里的默认名）或 { en, zh, ja }（某个语言可能是 null）。
// 两种写法：
//   VLOG                          一个名字，所有语言通用
//   en:Cinema|zh:影院|ja:シアター   分语言写；缺的语言先回退到 en，en 也没写就是 null（前端用该语言字典里的默认名）
// 怎么区分：值里有 |，或者以「两个字母:」开头（例如 en:、fr:），就按分语言写法解析。
// 报错时只说是哪个键、第几段、什么问题，不打印值（和其他键的规则一致）。
export function parseServiceName(raw, key = '服务名') {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  if (!text) return null;
  const example = '（例：VLOG，或 en:Cinema|zh:影院|ja:シアター）';
  const fail = (why) => { throw new ConfigError(`环境变量 ${key} 写法不对：${why}${example}`); };

  const perLang = text.includes('|') || /^[A-Za-z]{2}(-[A-Za-z0-9]{2,8})?:/.test(text);
  if (!perLang) {
    const problem = checkName(text);
    if (problem) fail(problem);
    return Object.fromEntries(LANGS.map((l) => [l, text]));
  }

  const given = {};
  text.split('|').forEach((seg, i) => {
    const n = i + 1;
    const at = seg.indexOf(':');
    if (at < 0) fail(`第 ${n} 段缺少「语言:」前缀，分语言写时每段都要写成 语言:名字`);
    const lang = seg.slice(0, at).trim();
    const name = seg.slice(at + 1).trim();
    if (!LANGS.includes(lang)) fail(`第 ${n} 段的语言代码只能是 ${LANGS.join('、')}（想用一个名字通用的话，名字不要以「xx:」开头）`);
    if (Object.hasOwn(given, lang)) fail(`语言 ${lang} 写了两次`);
    const problem = checkName(name);
    if (problem) fail(`第 ${n} 段：${problem}`);
    given[lang] = name;
  });
  return Object.fromEntries(LANGS.map((l) => [l, given[l] ?? given[FALLBACK_LANG] ?? null]));
}

// ---- 服务的路径名（slug）----
// 前端用真实路径 /<slug>/…（例：视频服务英文名 Cinema → /cinema/）。规则：
//   NWEB_SVC_<ID>_SLUG 显式指定时用它（只允许 a-z 0-9 -，1–32 位）；
//   否则取该服务英文名（NWEB_SVC_<ID> 解析结果的 en；单名写法就是那个名字）→ 转小写 → 连续的非 ASCII 字母数字换成一个 - → 去首尾 - → 最长 32 位；
//   英文名没设或里面没有 ASCII 字母数字（例如纯中文）→ 默认 slug（photos / videos / posts / chat）。
// 启动校验：四个 slug 互不相同；不能是保留字（会和接口、固定页面、静态文件撞路径）。
export const SLUG_RE = /^[a-z0-9-]{1,32}$/;
export const MAX_SLUG = 32;
export const RESERVED_SLUGS = Object.freeze([
  'api', 'settings', 'setup', 'login', 'logout', 'signin', 'signout', 'public', 'admin', 'auth', 'health',
  'assets', 'static', 'icons', 'img', 'images', 'fonts', 'js', 'css', 'media', 'file', 'files', 'att', 'share',
  'sw.js', 'service-worker.js', 'manifest.webmanifest', 'manifest.json', 'index.html', 'favicon.ico', 'robots.txt', '.well-known',
  // 第四批：RSS（/explore/rss.xml、/u/<用户名>/rss.xml）与 0.26.2 的分享链接 /memos/<uid>
  'explore', 'u', 'memos',
  // 0.6.3：NView 外壳（NWEB_WEB_DIR/nview/，static.mjs）
  'nview',
  // 0.6.4：Memos 0.22–0.24 的分享链接 /m/<uid>（routes/feeds.mjs）
  'm',
]);

export function deriveSlug(enName, fallback) {
  const s = String(enName ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_SLUG).replace(/-+$/, '');
  return s || fallback;
}

export function parseSlugs(env, services) {
  const slugs = {};
  const source = {};
  for (const [svc, key] of Object.entries(SERVICE_KEYS)) {
    const slugKey = `${key}_SLUG`;
    const raw = env[slugKey] === undefined || env[slugKey] === null ? '' : String(env[slugKey]).trim();
    if (raw) {
      if (!SLUG_RE.test(raw)) throw new ConfigError(`环境变量 ${slugKey} 写法不对：只能用小写字母 a-z、数字和 -，1–${MAX_SLUG} 位（例：cinema）`);
      slugs[svc] = raw;
      source[svc] = slugKey;
    } else {
      slugs[svc] = deriveSlug(services[svc]?.en, DEFAULT_SLUGS[svc]);
      source[svc] = services[svc]?.en ? key : `${key}（未设置，用默认）`;
    }
    if (RESERVED_SLUGS.includes(slugs[svc])) {
      throw new ConfigError(`环境变量 ${source[svc]} 得出的路径名「${slugs[svc]}」是保留字，请换一个名字或设置 ${slugKey}`);
    }
  }
  const ids = Object.keys(slugs);
  for (let i = 0; i < ids.length; i++) {
    for (let j = i + 1; j < ids.length; j++) {
      if (slugs[ids[i]] === slugs[ids[j]]) {
        throw new ConfigError(`环境变量 ${source[ids[i]]} 和 ${source[ids[j]]} 得出的路径名相同（${slugs[ids[i]]}），请设置 ${SERVICE_KEYS[ids[j]]}_SLUG 区分`);
      }
    }
  }
  return Object.freeze(slugs);
}

// Hermes 里 agent 的名字（例如 sora）：字母数字开头，字母数字、下划线、连字符，最多 64 位。
export const AGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;


// ---- Web Push（01-架构.md「推送」）----
// NWEB_VAPID_PUBLIC / NWEB_VAPID_PRIVATE / NWEB_VAPID_SUBJECT：三个都不设 → 推送整体关闭；只设一部分 → 拒绝启动。
// 密钥是 `npx web-push generate-vapid-keys` 的输出：公钥是 base64url 的 65 字节 P-256 未压缩点（0x04 开头），
// 私钥是 base64url 的 32 字节。启动时用私钥推出公钥，和 NWEB_VAPID_PUBLIC 对不上就拒绝启动（防止两行抄错了配对）。
// 报错只说是哪个键，绝不带出值（私钥是秘密）。
const VAPID_KEYS = ['NWEB_VAPID_PUBLIC', 'NWEB_VAPID_PRIVATE', 'NWEB_VAPID_SUBJECT'];

// 默认允许的推送服务主机（订阅的 endpoint 必须落在这里，防止 NWeb 被当成任意外发请求的跳板）。
//   fcm.googleapis.com                Chrome、Edge(安卓)、大多数安卓浏览器
//   *.push.apple.com                  Safari / iOS、iPadOS 主屏幕 PWA（web.push.apple.com）
//   updates.push.services.mozilla.com Firefox
//   *.notify.windows.com              Windows 上的 Edge（wns2-*.notify.windows.com）
// `*.x` 只匹配 x 的子域，不匹配 x 本身。NWEB_PUSH_ALLOW_HOSTS 可以追加（逗号分隔，同样写法）。
export const DEFAULT_PUSH_HOSTS = Object.freeze(['fcm.googleapis.com', '*.push.apple.com', 'updates.push.services.mozilla.com', '*.notify.windows.com']);
const HOSTNAME = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

function b64urlBytes(text) {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(text)) return null;
  return Buffer.from(text.replace(/=+$/, ''), 'base64url');
}

function parsePushHosts(raw) {
  const text = raw === undefined || raw === null ? '' : String(raw).trim();
  const extra = text ? text.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean) : [];
  for (const h of extra) {
    const host = h.startsWith('*.') ? h.slice(2) : h;
    if (!HOSTNAME.test(host)) {
      throw new ConfigError('环境变量 NWEB_PUSH_ALLOW_HOSTS 写法不对：逗号分隔的主机名，可以写 *.example.com 表示它的子域（不能只写 *，不带协议、端口和路径）');
    }
  }
  return Object.freeze([...new Set([...DEFAULT_PUSH_HOSTS, ...extra])]);
}

export function parsePushConfig(env) {
  const allowHosts = parsePushHosts(env.NWEB_PUSH_ALLOW_HOSTS);
  const has = (k) => env[k] !== undefined && env[k] !== null && String(env[k]).trim() !== '';
  const given = VAPID_KEYS.filter(has);
  if (given.length === 0) return Object.freeze({ enabled: false, publicKey: null, privateKey: null, subject: null, allowHosts });
  if (given.length < VAPID_KEYS.length) {
    const missing = VAPID_KEYS.filter((k) => !has(k));
    throw new ConfigError(`推送的三个环境变量要么都设、要么都不设：缺少 ${missing.join('、')}（密钥生成方法见 README）`);
  }
  const publicKey = String(env.NWEB_VAPID_PUBLIC).trim();
  const privateKey = String(env.NWEB_VAPID_PRIVATE).trim();
  const subject = String(env.NWEB_VAPID_SUBJECT).trim();

  const pub = b64urlBytes(publicKey);
  if (!pub || pub.length !== 65 || pub[0] !== 0x04) {
    throw new ConfigError('环境变量 NWEB_VAPID_PUBLIC 不是有效的 VAPID 公钥（应是 npx web-push generate-vapid-keys 输出的 Public Key）');
  }
  const priv = b64urlBytes(privateKey);
  if (!priv || priv.length !== 32) {
    throw new ConfigError('环境变量 NWEB_VAPID_PRIVATE 不是有效的 VAPID 私钥（应是 npx web-push generate-vapid-keys 输出的 Private Key）');
  }
  let derived;
  try {
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(priv);
    derived = ecdh.getPublicKey();
  } catch {
    throw new ConfigError('环境变量 NWEB_VAPID_PRIVATE 不是有效的 VAPID 私钥（应是 npx web-push generate-vapid-keys 输出的 Private Key）');
  }
  if (!derived.equals(pub)) {
    throw new ConfigError('环境变量 NWEB_VAPID_PUBLIC 和 NWEB_VAPID_PRIVATE 不是同一对密钥，请从同一次生成的输出里复制');
  }
  let subjectOk = false;
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) subjectOk = true;
  else if (subject.startsWith('https:')) { try { subjectOk = new URL(subject).protocol === 'https:'; } catch {} }
  if (!subjectOk) {
    throw new ConfigError('环境变量 NWEB_VAPID_SUBJECT 必须以 mailto: 或 https: 开头（例如 mailto:ops@example.com），推送服务出问题时用它联系你');
  }
  return Object.freeze({ enabled: true, publicKey, privateKey, subject, allowHosts });
}

// 密钥要求正好 32 字节。接受两种写法：64 位十六进制，或 base64（openssl rand -base64 32 的输出）。
function parseSecretKey(text) {
  if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex');
  if (/^[A-Za-z0-9+/]{43}=?$/.test(text)) {
    const buf = Buffer.from(text, 'base64');
    if (buf.length === 32) return buf;
  }
  return null;
}

function parseHttpUrl(text) {
  try {
    const url = new URL(text);
    if (url.protocol === 'http:' || url.protocol === 'https:') return url;
  } catch {}
  return null;
}

// Sora 独立成稿的 Hermes Responses API。它不复用家庭助手的 channel / http 桥，
// 也不进入实例设置：这是运维明确配置的出站地址和令牌，改动后重启。Hermes 侧的
// api_server 必须在对应 profile 上配置 platform_toolsets.api_server: []，确保这个
// listener 没有工具；writer 请求本身还会带 tools:[] / tool_choice:none。
const SORA_WRITER_TOKEN = /^[\x21-\x7e]{16,512}$/;
const SORA_WRITER_PATH = /^\/(?:p\/sora\/)?v1\/responses\/?$/;

export function parseSoraWriterConfig(env) {
  const urlRaw = env.NWEB_SORA_WRITER_URL === undefined ? '' : String(env.NWEB_SORA_WRITER_URL).trim();
  const tokenRaw = env.NWEB_SORA_WRITER_TOKEN === undefined ? '' : String(env.NWEB_SORA_WRITER_TOKEN).trim();
  const disabled = () => Object.freeze({ enabled: false, url: null, token: null, timeoutMs: 20_000 });
  if (!urlRaw && !tokenRaw) return disabled();
  // A partial or malformed writer configuration must not prevent NWEB from
  // serving existing cards. It simply leaves the optional writer disabled.
  if (!urlRaw || !tokenRaw || !SORA_WRITER_TOKEN.test(tokenRaw)) return disabled();
  const url = parseHttpUrl(urlRaw);
  if (!url || url.username || url.password || url.hash || url.search || !SORA_WRITER_PATH.test(url.pathname)) return disabled();
  return Object.freeze({ enabled: true, url: url.href, token: tokenRaw, timeoutMs: 20_000 });
}

// env 默认是 process.env；测试里传一个普通对象。
function parseMediaPathMap(raw) {
  try { return parsePathMap(raw); } catch (err) { throw new ConfigError(`环境变量 ${err.message}`); }
}

export function loadConfig(env = process.env, { brandFeatures = {} } = {}) {
  let privateShareHostPattern = null;
  const pattern = env.NWEB_IMMICH_SHARE_PRIVATE_HOST_PATTERN?.trim();
  if (pattern) {
    try { privateShareHostPattern = new RegExp(pattern, 'i'); }
    catch { throw new ConfigError('NWEB_IMMICH_SHARE_PRIVATE_HOST_PATTERN 必须是有效的主机名正则表达式'); }
  }
  for (const key of REQUIRED) {
    if (!env[key] || !String(env[key]).trim()) {
      throw new ConfigError(`缺少环境变量 ${key}，请在 env 文件里补上（键名说明见 .env.example）`);
    }
  }

  const port = Number(env.NWEB_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new ConfigError('环境变量 NWEB_PORT 必须是 1–65535 之间的整数');
  }

  const origin = parseHttpUrl(env.NWEB_PUBLIC_ORIGIN);
  if (!origin) throw new ConfigError('环境变量 NWEB_PUBLIC_ORIGIN 必须是 http:// 或 https:// 开头的地址');

  // 0.6.51：App 大文件直连入口，只收 https；空 = /api/config 不返回 directBase。
  const directRaw = env.NWEB_DIRECT_BASE === undefined ? '' : String(env.NWEB_DIRECT_BASE).trim();
  const directUrl = directRaw ? parseHttpUrl(directRaw) : null;
  if (directRaw && directUrl?.protocol !== 'https:') throw new ConfigError('环境变量 NWEB_DIRECT_BASE 必须是 https:// 开头的地址');

  const trustProxyRaw = env.NWEB_TRUST_PROXY ? String(env.NWEB_TRUST_PROXY).trim() : 'off';
  if (!['on', 'off'].includes(trustProxyRaw)) throw new ConfigError('环境变量 NWEB_TRUST_PROXY 只能是 on 或 off');

  const secretKey = parseSecretKey(String(env.NWEB_SECRET_KEY).trim());
  if (!secretKey) {
    throw new ConfigError('环境变量 NWEB_SECRET_KEY 必须是 32 字节：64 位十六进制，或 base64（例如 openssl rand -base64 32）');
  }

  // 管的是「删除照片 / 视频原始文件」（01 架构第 1.5 条），和动态的删除无关（动态删除对作者和管理员开放）。
  if (env.NWEB_ALLOW_DELETE !== undefined && env.NWEB_ALLOW_DELETE !== 'off') {
    throw new ConfigError('环境变量 NWEB_ALLOW_DELETE 这一轮只能是 off（删除原始文件没有接）');
  }

  const webDirRaw = env.NWEB_WEB_DIR === undefined ? '' : String(env.NWEB_WEB_DIR).trim();
  const webDir = resolvePath(webDirRaw || './web');
  const features = parseFeatureFlags(env, brandFeatures);
  const collab = parseCollabConfig(env);

  return Object.freeze({
    port,
    publicOrigin: origin.origin,
    directBase: directUrl ? directUrl.origin : '',
    // 会话 Cookie 是否加 Secure：对外地址是 https 才加，本机 http 调试时不加，否则浏览器不回传。
    cookieSecure: origin.protocol === 'https:',
    dbPath: env.NWEB_DB_PATH,
    // 附件文件的根目录：LOCAL 附件在 <dataDir>/<attachment.reference>（例如 assets/1767225600_a.jpg）。
    dataDir: String(env.NWEB_DATA_DIR).trim(),
    trustProxy: trustProxyRaw === 'on',
    features,
    phoneSync: features.phoneSync,
    secretKey,
    // 家庭中心（login-hub）：TYDD 当 OpenID 提供方，Sora、Dev 用「用 TYDD 登录」。默认关（src/oidc-provider.mjs）。
    oidcProvider: { enabled: String(env.NWEB_OIDC_PROVIDER ?? '').trim() === 'on', clients: parseOidcClients(env.NWEB_OIDC_CLIENTS), brand: String(env.NWEB_OIDC_BRAND ?? '').trim() || 'TYDD' },
    // 前端静态文件目录（绝对路径）
    webDir,
    // 0.6.11 视频上传 / 截取（只能在 .env 里设，改完重启）：ffmpeg / ffprobe 的位置、Quick Sync 用的显卡设备、
    // Emby 里的库文件夹路径和 NWEB 容器里路径的对应（不写 = 两边路径相同）。见 11-视频功能-部署与运维要点.md。
    videoEnv: Object.freeze({
      ffmpegPath: String(env.NWEB_FFMPEG_PATH ?? '').trim() || 'ffmpeg',
      ffprobePath: String(env.NWEB_FFPROBE_PATH ?? '').trim() || 'ffprobe',
      hwDevice: String(env.NWEB_VIDEO_HW_DEVICE ?? '').trim() || '/dev/dri/renderD128',
      pathMap: Object.freeze(parseMediaPathMap(env.NWEB_MEDIA_PATH_MAP)),
    }),
    // 聊天里的「项目」（docs/18、18b）：PM 这个 bot、连接器令牌。只能在 .env 里设，改完重启（不进实例设置），见 work/config.mjs。
    work: parseWorkConfig(env, { assistantAgent: env.NWEB_ASSISTANT_AGENT ? String(env.NWEB_ASSISTANT_AGENT).trim() : null }),
    product: parseProductConfig(env, collab.enabled),
    collab,
    photoEdit: parsePhotoEdit(env),
    apns: parseApnsConfig(env),
    pushDeliveryPolicy: (() => { const value = env.NWEB_PUSH_DELIVERY_POLICY || 'both'; if (!['both', 'native_only'].includes(value)) throw new ConfigError('NWEB_PUSH_DELIVERY_POLICY 只能是 both 或 native_only'); return value; })(),
    // BI3 照片备份（只能在 .env 里设，改完重启；见 docs/20-照片备份-服务端交付说明.md）：
    // NWEB_BACKUP_RESUMABLE=on|off（默认 on）——续传协议（OPTIONS 200、104、HEAD/PATCH）；off 时 OPTIONS 回 501、一律直通。
    // NWEB_BACKUP_TMP_DIR——续传的临时文件目录（默认 <NWEB_DATA_DIR>/tmp/backup-uploads；要放得下「同时在途数 × 单个最大视频」）。
    backup: Object.freeze(parseBackupEnv(env)),
    // 0.6.6 起：下面这些「项目级全局变量」在运行中由实例设置（库里）覆盖，见 effective-config.mjs；这里是环境变量那一层。
    ...parseDynamicSections(env),
    soraWriter: parseSoraWriterConfig(env),
    privateShareHostPattern,
  });
}

// BI3：照片备份的两个环境变量。
function parseBackupEnv(env) {
  const raw = env.NWEB_BACKUP_RESUMABLE === undefined ? '' : String(env.NWEB_BACKUP_RESUMABLE).trim();
  if (raw !== '' && raw !== 'on' && raw !== 'off') throw new ConfigError('环境变量 NWEB_BACKUP_RESUMABLE 只能是 on 或 off（不写 = on）');
  const dir = env.NWEB_BACKUP_TMP_DIR === undefined ? '' : String(env.NWEB_BACKUP_TMP_DIR).trim();
  return { resumable: raw !== 'off', tmpDir: dir ? resolvePath(dir) : null };
}

// 0.6.6：可以在管理员界面（实例设置）里改的那部分配置——环境变量只是初始值。
// loadConfig 用它解析真实的 env；effective-config.mjs 用「库里的值 > 环境变量 > 默认值」合成一份 env 形状的对象再调它，
// 所以校验规则只有这一份（报错里的环境变量名由调用方换成设置项名）。
// only：只解析这几块（'defaults' | 'services' | 'assistant'（含语音）| 'geo' | 'push' | 'security' | 'photoai'）；不给 = 全部（loadConfig）。
export function parseDynamicSections(env, only = null) {
  const want = (name) => only === null || only.includes(name);
  const out = {};

  if (want('defaults')) {
    // 用户设置 post_visibility 的默认值（用户没改过设置、发动态也没指定可见范围时用它）；没设就是 workspace。
    const postVisibility = env.NWEB_POST_VISIBILITY || 'workspace';
    if (!POST_VISIBILITIES.includes(postVisibility)) {
      throw new ConfigError('环境变量 NWEB_POST_VISIBILITY 只能是 private、workspace 或 public');
    }
    // 用户设置 lang 的默认值，也是未登录页面的语言；没设就是 en。
    const defaultLang = env.NWEB_DEFAULT_LANG ? String(env.NWEB_DEFAULT_LANG).trim() : 'en';
    if (!LANGS.includes(defaultLang)) {
      throw new ConfigError(`环境变量 NWEB_DEFAULT_LANG 只能是 ${LANGS.join('、')}`);
    }
    // 媒体来源：NWEB_EMBY_URL 可选，只当管理员设置页的预填值；写了就必须是 http(s) 地址。
    let embyUrlDefault = null;
    if (env.NWEB_EMBY_URL !== undefined && String(env.NWEB_EMBY_URL).trim() !== '') {
      const u = parseHttpUrl(String(env.NWEB_EMBY_URL).trim());
      if (!u) throw new ConfigError('环境变量 NWEB_EMBY_URL 必须是 http:// 或 https:// 开头的地址（只作管理员设置里的预填值，可以不写）');
      embyUrlDefault = u.href.replace(/\/+$/, '');
    }
    // Immich 地址同理（13 §3.2）：只当管理员设置页的预填值。
    let immichUrlDefault = null;
    if (env.NWEB_IMMICH_URL !== undefined && String(env.NWEB_IMMICH_URL).trim() !== '') {
      const u = parseHttpUrl(String(env.NWEB_IMMICH_URL).trim());
      if (!u) throw new ConfigError('环境变量 NWEB_IMMICH_URL 必须是 http:// 或 https:// 开头的地址（只作管理员设置里的预填值，可以不写）');
      immichUrlDefault = u.href.replace(/\/+$/, '').replace(/\/api$/, '');
    }
    const readStateRaw = env.NWEB_READ_STATE === undefined ? '' : String(env.NWEB_READ_STATE).trim();
    const readState = readStateRaw === '' ? 'emby' : readStateRaw;
    if (!READ_STATES.includes(readState)) {
      throw new ConfigError('环境变量 NWEB_READ_STATE 只能是 emby、local 或 off（不写等同 emby）');
    }
    Object.assign(out, { postVisibility, defaultLang, media: Object.freeze({ embyUrlDefault, immichUrlDefault, readState }) });
  }

  if (want('services')) {
    const services = {};
    for (const [svc, key] of Object.entries(SERVICE_KEYS)) services[svc] = parseServiceName(env[key], key);
    // 服务的路径名：{ photos, videos, posts, chat } → 前端路径 /<slug>/…（app-url.mjs）
    Object.assign(out, { services: Object.freeze(services), slugs: parseSlugs(env, services) });
  }

  if (want('nav')) {
    // 三种导航形态（底部标签栏、顶部标签栏、侧栏）共用这组稳定服务键的顺序。
    Object.assign(out, { nav: Object.freeze({ order: parseNavOrder(env.NWEB_NAV_ORDER) }) });
  }

  if (want('assistant')) {
    // 家庭助手对接哪个 Hermes agent（聊天模块的 http 桥用，见 chat/config.mjs）。不设就是 null。
    const assistantAgent = env.NWEB_ASSISTANT_AGENT ? String(env.NWEB_ASSISTANT_AGENT).trim() : null;
    if (assistantAgent !== null && !AGENT_NAME.test(assistantAgent)) {
      throw new ConfigError('环境变量 NWEB_ASSISTANT_AGENT 只能由字母、数字、下划线、连字符组成（字母或数字开头，最多 64 位），例如 sora');
    }
    // 聊天模块：家庭助手桥、入站通知令牌、STT / TTS 桥（chat/config.mjs，05-聊天.md §10）
    Object.assign(out, { assistantAgent, chat: parseChatConfig(env, { assistantAgent }) });
  }

  if (want('geo')) {
    // 动态定位（06-定位.md）：NWEB_GEO_*，全部可选，键名和校验在 geo/config.mjs。
    // { provider, fallback, geoapifyKey, dailyCreditCap, contact, urls, cache }；geoapifyKey 只给 geo/providers/geoapify.mjs 用
    let geo;
    try { geo = parseGeoConfig(env); } catch (err) {
      if (err instanceof GeoConfigError) throw new ConfigError(err.message);
      throw err;
    }
    out.geo = geo;
  }

  if (want('push')) {
    // { enabled, publicKey, privateKey, subject, allowHosts }；privateKey 只给 push.mjs 签名用，任何响应和日志都不出现。
    out.push = parsePushConfig(env);
  }

  if (want('security')) {
    // 动态正文外部图片代理（0.4.0，img-proxy.mjs）：NWEB_IMG_PROXY=on|off，默认 on。
    let imgProxy;
    try { imgProxy = parseImgProxyConfig(env); } catch (err) {
      if (err instanceof ImgProxyConfigError) throw new ConfigError(err.message);
      throw err;
    }
    // 第四批：出站请求（webhook、SSO）是否也收 http（默认只收 https）；跨站调用接口的白名单（只给带访问令牌的请求用，不带凭据）；
    // 能不能创建带 admin 范围的访问令牌（默认不能）。
    const onOff = (key, dflt) => {
      const raw = env[key] === undefined || String(env[key]).trim() === '' ? dflt : String(env[key]).trim();
      if (raw !== 'on' && raw !== 'off') throw new ConfigError(`环境变量 ${key} 只能是 on 或 off`);
      return raw === 'on';
    };
    Object.assign(out, {
      imgProxy,
      outboundHttp: onOff('NWEB_OUTBOUND_HTTP', 'off'),
      patAdminScope: onOff('NWEB_PAT_ADMIN_SCOPE', 'off'),
      // 0.6.51：没登录只显示登录页——开着时未登录访客拿不到任何动态、照片、视频（含公开帖和 /api/public/*），见 server.mjs requireLoginGuard。
      requireLogin: onOff('NWEB_REQUIRE_LOGIN', 'off'),
      corsOrigins: parseCorsOrigins(env.NWEB_CORS_ORIGINS),
      // 0.6.4：NView 外壳（/nview/）能用 iframe 装载的来源（CSP frame-src 的来源列表）
      nviewFrameSrc: parseNviewFrameSrc(env.NWEB_NVIEW_FRAME_SRC),
    });
  }

  if (want('photoai')) {
    const onOff = (key, dflt) => {
      const raw = env[key] === undefined || String(env[key]).trim() === '' ? dflt : String(env[key]).trim();
      if (raw !== 'on' && raw !== 'off') throw new ConfigError(`环境变量 ${key} 只能是 on 或 off`);
      return raw === 'on';
    };
    const int = (key, dflt, min, max) => {
      const raw = env[key] === undefined || String(env[key]).trim() === '' ? dflt : String(env[key]).trim();
      const value = Number(raw);
      if (!Number.isInteger(value) || value < min || value > max) throw new ConfigError(`环境变量 ${key} 必须是 ${min}–${max} 之间的整数`);
      return value;
    };
    const url = (key) => {
      const raw = env[key] === undefined ? '' : String(env[key]).trim();
      if (!raw) return '';
      const parsed = parseHttpUrl(raw);
      if (!parsed) throw new ConfigError(`环境变量 ${key} 必须是 http:// 或 https:// 开头的地址`);
      return parsed.href.replace(/\/+$/, '');
    };
    Object.assign(out, { photoai: Object.freeze({
      macAnalyzeEnabled: onOff('NWEB_PHOTO_AI_MAC_ENABLED', 'off'),
      macAnalyzeUrl: url('NWEB_PHOTO_AI_MAC_URL'),
      macAnalyzeConcurrency: int('NWEB_PHOTO_AI_MAC_CONCURRENCY', 1, 1, 8),
      macAnalyzeHourlyLimit: int('NWEB_PHOTO_AI_MAC_HOURLY_LIMIT', 60, 0, 10000),
    }) });
  }
  return out;
}

// NWEB_NVIEW_FRAME_SRC（0.6.4）：NView 外壳页（/nview/）的 CSP frame-src，即它能用 iframe 装哪些来源。
// 不写 = 'self' https:（同源 + 任何 https 站点：外壳是内网工具，要装其它项目的 dev / canary / prototype 地址）。
// 写了 = 收窄为这里列的来源（逗号或空格分隔），每项只能是：
//   'self'                         同源（要在 NView 里预览本站主应用就带上它）
//   https: / http:                 整个协议（http: 只在本站也是 http 时有用，https 页面里装 http 会被浏览器当混合内容拦掉）
//   https://host[:port]            完整来源（不带路径）；host 可以以 *. 开头表示其子域，例如 https://*.dev.example.com
// 不收 *、'none'、带路径或查询串的写法。返回去重后的数组（保持书写顺序）。
export const NVIEW_FRAME_SRC_DEFAULT = Object.freeze(["'self'", 'https:']);
const FRAME_ORIGIN_RE = /^(https?):\/\/(\*\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/;
export function parseNviewFrameSrc(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return NVIEW_FRAME_SRC_DEFAULT;
  const bad = (part) => new ConfigError(`环境变量 NWEB_NVIEW_FRAME_SRC 写法不对（「${part}」）：逗号或空格分隔，每项是 'self'、https:、http: 或完整来源（例 https://canary.example.com、https://*.dev.example.com:8443，不带路径；不能写 * 或 'none'）`);
  const out = [];
  for (const part of String(raw).split(/[\s,]+/).filter(Boolean)) {
    const lower = part.toLowerCase();
    if (lower === "'self'" || lower === 'https:' || lower === 'http:') { out.push(lower); continue; }
    const m = FRAME_ORIGIN_RE.exec(lower.replace(/\/$/, ''));
    if (!m || (m[4] !== undefined && (Number(m[4]) < 1 || Number(m[4]) > 65535))) throw bad(part);
    out.push(lower.replace(/\/$/, ''));
  }
  if (out.length === 0) return NVIEW_FRAME_SRC_DEFAULT;
  return Object.freeze([...new Set(out)]);
}

// NWEB_CORS_ORIGINS：逗号分隔的完整来源（协议 + 主机 + 端口，例如 https://tools.example.com）。不设 = 不开 CORS（默认）。
// 开了也只回 Access-Control-Allow-Origin（不回 Allow-Credentials）：跨站页面只能用访问令牌调接口，Cookie 会话不会被跨站带上。
export function parseCorsOrigins(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return Object.freeze([]);
  const out = [];
  for (const part of String(raw).split(',').map((x) => x.trim()).filter(Boolean)) {
    let u = null;
    try { u = new URL(part); } catch {}
    if (!u || (u.protocol !== 'https:' && u.protocol !== 'http:') || u.origin !== part.replace(/\/$/, '') || part === '*') {
      throw new ConfigError('环境变量 NWEB_CORS_ORIGINS 写法不对：逗号分隔的完整来源，例如 https://tools.example.com（不能写 *、不能带路径）');
    }
    out.push(u.origin);
  }
  return Object.freeze([...new Set(out)]);
}
