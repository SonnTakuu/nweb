// 「动态定位」的环境变量（06-定位.md §6.1，实现说明见该文末「实现说明（后端）」）。
//
//   NWEB_GEO_PROVIDER          osm（默认）| geoapify | off
//   NWEB_GEO_FALLBACK          osm（默认）| off：主提供方失败、熔断或 Geoapify 当天额度用完时用哪个；主提供方是 osm 时没有意义（不回退）
//   NWEB_GEO_GEOAPIFY_KEY      Geoapify 的 API Key。选了 geoapify 却没设 → 拒绝启动
//   NWEB_GEO_DAILY_CREDIT_CAP  Geoapify 每日点数硬上限，默认 2400 = 免费额度 3000 的 80%；
//                              只能是 0–3000 的整数（超过免费额度要花钱，必须由 Owner 决定并改代码里的 GEOAPIFY_FREE_DAILY_CREDITS）
//   NWEB_GEO_APPLE_TEAM_ID / _KEY_ID / _PRIVATE_KEY  Apple Maps Server API（三个要一起设）。设了就排在最前面做搜索和反查，失败或额度用完自动退回下面的链；
//                              一个都不设 = 不用苹果。私钥是 .p8 里的 PEM（换行可写成 \n），或只写中间那段 base64。附近（nearby）苹果没有接口，仍走原来的链
//   NWEB_GEO_CONTACT           写进上游 User-Agent 的联系方式（邮箱或 https 网址）；不设时 UA 只有 NWeb/<版本>
//   NWEB_GEO_OVERPASS_URL      Overpass 解释器地址（默认 https://overpass-api.de/api/interpreter）
//   NWEB_GEO_PHOTON_URL        Photon 根地址（默认 https://photon.komoot.io）
//   NWEB_GEO_GEOAPIFY_API_URL  Geoapify 地点接口根地址（默认 https://api.geoapify.com）
//   NWEB_GEO_GEOAPIFY_TILE_URL Geoapify 瓦片根地址（默认 https://maps.geoapify.com）
//   NWEB_GEO_CACHE             db（默认：内存 + SQLite 表 nweb_geo_cache）| memory（只放内存，重启清空）
//
// 上游地址只能由运维在 env 里设，客户端传不进来（防开放代理）。地址只认 http/https，不能带用户名密码、查询串、片段，
// 不能指向云厂商元数据地址（复用 media/net-guard.mjs 的规则）；回环和内网地址允许（自建 Photon / Overpass 常在本机或内网）。
// 报错只说哪个键有问题，绝不带值（密钥）。

import { isIP } from 'node:net';
import { createPrivateKey } from 'node:crypto';
import { checkIp } from '../media/net-guard.mjs';

export class GeoConfigError extends Error {}

export const GEO_PROVIDERS = Object.freeze(['osm', 'geoapify', 'off']);
export const GEO_FALLBACKS = Object.freeze(['osm', 'off']);
// Geoapify 免费计划每天 3,000 点（06 §3）。硬上限不能超过它：超额可能收费，花钱的事由 Owner 决定。
export const GEOAPIFY_FREE_DAILY_CREDITS = 3000;
export const DEFAULT_DAILY_CREDIT_CAP = 2400;

export const DEFAULT_URLS = Object.freeze({
  overpass: 'https://overpass-api.de/api/interpreter',
  photon: 'https://photon.komoot.io',
  geoapifyApi: 'https://api.geoapify.com',
  geoapifyTiles: 'https://maps.geoapify.com',
});
// OSM 官方瓦片：浏览器直连（06 §4.5），不经后端，所以不可配（CSP 的 img-src 也按它生成）。
export const OSM_TILE_ORIGIN = 'https://tile.openstreetmap.org';
export const OSM_TILE_URL = `${OSM_TILE_ORIGIN}/{z}/{x}/{y}.png`;

const URL_KEYS = Object.freeze({
  overpass: 'NWEB_GEO_OVERPASS_URL',
  photon: 'NWEB_GEO_PHOTON_URL',
  geoapifyApi: 'NWEB_GEO_GEOAPIFY_API_URL',
  geoapifyTiles: 'NWEB_GEO_GEOAPIFY_TILE_URL',
});

const str = (v) => (v === undefined || v === null ? '' : String(v).trim());

// 上游地址：返回去掉末尾 / 的地址；不合格抛 GeoConfigError（只带键名）。
export function parseUpstreamUrl(text, key) {
  const bad = () => new GeoConfigError(`环境变量 ${key} 必须是 http:// 或 https:// 开头的地址，不能带用户名密码、查询串或 #，也不能指向云厂商元数据地址`);
  let url;
  try { url = new URL(text); } catch { throw bad(); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw bad();
  if (url.username || url.password || url.search || url.hash) throw bad();
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (isIP(host)) {
    const why = checkIp(host);
    if (why && why !== 'loopback') throw bad();
  }
  if (/^metadata(\.|$)|^instance-data(\.|$)|^metadata\.google\.internal$/i.test(host)) throw bad();
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
}

// Apple Maps：三项都空 → null；缺一项或格式不对 → 抛 GeoConfigError（只带键名）。返回 { teamId, keyId, key（KeyObject） }。
function parseApple(env) {
  const teamId = str(env.NWEB_GEO_APPLE_TEAM_ID);
  const keyId = str(env.NWEB_GEO_APPLE_KEY_ID);
  const raw = str(env.NWEB_GEO_APPLE_PRIVATE_KEY);
  if (!teamId && !keyId && !raw) return null;
  if (!/^[A-Z0-9]{10}$/.test(teamId)) throw new GeoConfigError('环境变量 NWEB_GEO_APPLE_TEAM_ID 要是 10 位大写字母或数字');
  if (!/^[A-Z0-9]{10}$/.test(keyId)) throw new GeoConfigError('环境变量 NWEB_GEO_APPLE_KEY_ID 要是 10 位大写字母或数字');
  let key;
  try {
    const body = raw.replace(/\\n/g, '\n').replace(/-----(BEGIN|END) PRIVATE KEY-----/g, '').replace(/\s+/g, '');
    key = createPrivateKey(`-----BEGIN PRIVATE KEY-----\n${body.match(/.{1,64}/g)?.join('\n')}\n-----END PRIVATE KEY-----\n`);
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('curve');
  } catch { throw new GeoConfigError('环境变量 NWEB_GEO_APPLE_PRIVATE_KEY 不是有效的 P-256 私钥（.p8 的内容）'); }
  return Object.freeze({ teamId, keyId, key });
}

// env 默认是 process.env；单测传普通对象。返回冻结的配置对象。geoapifyKey 只给适配器用，任何响应、日志都不出现。
export function parseGeoConfig(env = process.env) {
  const provider = str(env.NWEB_GEO_PROVIDER) || 'osm';
  if (!GEO_PROVIDERS.includes(provider)) throw new GeoConfigError('环境变量 NWEB_GEO_PROVIDER 只能是 osm、geoapify 或 off');
  const fallbackRaw = str(env.NWEB_GEO_FALLBACK) || 'osm';
  if (!GEO_FALLBACKS.includes(fallbackRaw)) throw new GeoConfigError('环境变量 NWEB_GEO_FALLBACK 只能是 osm 或 off');
  const fallback = provider === 'geoapify' ? fallbackRaw : 'off';

  const keyRaw = str(env.NWEB_GEO_GEOAPIFY_KEY);
  if (keyRaw && !/^[A-Za-z0-9_-]{8,128}$/.test(keyRaw)) throw new GeoConfigError('环境变量 NWEB_GEO_GEOAPIFY_KEY 的格式不对（只能是 8–128 位字母、数字、- 或 _）');
  if (provider === 'geoapify' && !keyRaw) throw new GeoConfigError('NWEB_GEO_PROVIDER=geoapify 时必须设 NWEB_GEO_GEOAPIFY_KEY（从保险库注入）');

  const capRaw = str(env.NWEB_GEO_DAILY_CREDIT_CAP);
  const dailyCreditCap = capRaw === '' ? DEFAULT_DAILY_CREDIT_CAP : Number(capRaw);
  if (!/^\d{1,5}$/.test(capRaw || '0') || !Number.isInteger(dailyCreditCap) || dailyCreditCap < 0 || dailyCreditCap > GEOAPIFY_FREE_DAILY_CREDITS) {
    throw new GeoConfigError(`环境变量 NWEB_GEO_DAILY_CREDIT_CAP 只能是 0–${GEOAPIFY_FREE_DAILY_CREDITS} 的整数（不能超过 Geoapify 免费额度）`);
  }

  const apple = parseApple(env);

  const contact = str(env.NWEB_GEO_CONTACT);
  if (contact && (contact.length > 200 || /[\u0000-\u001f\u007f()]/.test(contact)
    || !(/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact) || /^https?:\/\/\S+$/.test(contact)))) {
    throw new GeoConfigError('环境变量 NWEB_GEO_CONTACT 要写邮箱或 http(s) 网址（最多 200 个字符，不能有括号）');
  }

  const urls = {};
  for (const [name, key] of Object.entries(URL_KEYS)) {
    const raw = str(env[key]);
    urls[name] = raw ? parseUpstreamUrl(raw, key) : DEFAULT_URLS[name];
  }

  const cache = str(env.NWEB_GEO_CACHE) || 'db';
  if (!['db', 'memory'].includes(cache)) throw new GeoConfigError('环境变量 NWEB_GEO_CACHE 只能是 db 或 memory');

  return Object.freeze({
    provider,
    fallback,
    geoapifyKey: keyRaw || null,
    apple,
    dailyCreditCap,
    contact: contact || null,
    urls: Object.freeze(urls),
    cache,
  });
}

// 浏览器要直连的瓦片来源（CSP img-src 用）：osm 是主提供方或回退提供方时才有。
export function tileOrigins(geo) {
  if (!geo || geo.provider === 'off') return [];
  return geo.provider === 'osm' || geo.fallback === 'osm' ? [OSM_TILE_ORIGIN] : [];
}
