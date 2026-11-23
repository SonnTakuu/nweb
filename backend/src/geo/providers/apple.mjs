// apple 提供方：Apple Maps Server API。搜索 = /v1/search（只要 Poi；结果少时补 /v1/searchAutocomplete，再没有就不限类型），反查 = /v1/reverseGeocode。没有「附近」接口，附近仍走链里的下一个提供方。
//
// 官方文档（2026-11-22 读过，响应形状另用真实密钥实测过）：
//   <https://developer.apple.com/documentation/applemapsserverapi>
//   令牌：<https://developer.apple.com/documentation/applemapsserverapi/creating-and-using-tokens-with-maps-server-api>
//     自己用 Maps 私钥签 ES256 的 JWT（header: alg/kid/typ；payload: iss=Team ID、iat、exp、scope=server_api），这是「开发者令牌」。
//   换访问令牌：<https://developer.apple.com/documentation/applemapsserverapi/generate-a-maps-token> GET /v1/token（Authorization: Bearer <开发者令牌>）
//     → { accessToken, expiresInSeconds }；之后所有接口都用 Authorization: Bearer <accessToken>。
//   搜索 /v1/search、自动补全 /v1/searchAutocomplete、反查 /v1/reverseGeocode，参数 q / lang(BCP 47) / searchLocation / loc。
//   额度：每个开发者账号（team）每天 25,000 次，和 MapKit JS 共用；超了回 429（<https://developer.apple.com/documentation/applemapsserverapi>）。
// 私钥、令牌只在内存里，这个文件抛出的错误和返回值里都没有它们。

import { createHash, sign } from 'node:crypto';
import { upstreamJson, UpstreamError } from '../http.mjs';
import { cleanText, joinPlaceParts, EAST_ASIA } from '../util.mjs';

export const APPLE_API = 'https://maps-api.apple.com';
export const APPLE_TIMEOUT_MS = 5000;
export const SEARCH_LIMIT = 15;
export const ATTRIBUTION_APPLE = 'Apple Maps';
export const DEV_TOKEN_TTL_S = 1800;   // 开发者令牌有效期（只用来换一次访问令牌）
export const REFRESH_MARGIN_S = 60;    // 访问令牌过期前这么久就换新的

const LANG_TAG = { zh: 'zh-CN', ja: 'ja-JP', en: 'en-US' };
const fmt = (v) => Number(v).toFixed(6).replace(/\.?0+$/, '');
const s = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯]/u;

// Apple 的 PoiCategory → NWeb 的 12 类。<https://developer.apple.com/documentation/applemapsserverapi/poicategory>
const CATEGORY = {
  Restaurant: 'food', Bakery: 'food', Cafe: 'cafe', Nightlife: 'bar', Brewery: 'bar', Winery: 'bar',
  Hotel: 'lodging', Campground: 'lodging',
  Store: 'shop', FoodMarket: 'shop', Pharmacy: 'shop', Laundry: 'shop',
  Airport: 'transit', PublicTransport: 'transit', Marina: 'transit',
  Park: 'park', NationalPark: 'park', Beach: 'park',
  Museum: 'sight', Aquarium: 'sight', Zoo: 'sight', AmusementPark: 'sight', Theater: 'sight', MovieTheater: 'sight', Stadium: 'sight',
  ReligiousSite: 'worship',
  School: 'public', University: 'public', Hospital: 'public', Library: 'public', Police: 'public', PostOffice: 'public', FireStation: 'public',
};
const STATION_NAME = /駅|站$|\bstation\b|\bsta\.?$/i;
export function appleCategory(poi, name) {
  if (poi === 'PublicTransport' && STATION_NAME.test(name)) return 'station';
  return CATEGORY[poi] ?? 'other';
}

function addressOf(lines, name, cc) {
  const parts = (Array.isArray(lines) ? lines : []).map(s).filter((x) => x && x !== name);
  const east = (!cc || EAST_ASIA.includes(String(cc).toUpperCase())) && parts.some((x) => CJK.test(x)); // 有的结果没给国家代码
  return cleanText(parts.join(east ? '' : ', '), 200);
}
const areaOf = (sa, cc) => joinPlaceParts([s(sa?.locality), s(sa?.subLocality)].filter(Boolean), cc);
// 没有 id 的结果（反查）：用坐标做个稳定的字母数字 id。
const coordId = (lat, lng) => `r${createHash('sha1').update(`${lat},${lng}`).digest('hex').slice(0, 16)}`;

function item(p, { reverse }) {
  const lat = Number(p?.coordinate?.latitude);
  const lng = Number(p?.coordinate?.longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const cc = s(p.countryCode);
  const area = areaOf(p.structuredAddress, cc);
  const name = s(p.name) || s(p.structuredAddress?.fullThoroughfare) || (reverse ? area : '') || s(p.formattedAddressLines?.[0]);
  if (!name) return null;
  const pid = s(p.id);
  const out = {
    id: `apple:${/^[A-Za-z0-9]{1,200}$/.test(pid) ? pid : coordId(lat, lng)}`, source: 'apple', name: cleanText(name, 200), nameLocal: null, names: {},
    category: appleCategory(p.poiCategory, name), address: addressOf(p.formattedAddressLines, name, cc), lat, lng,
  };
  if (reverse) out.area = area;
  return out;
}

export function parseSearch(json) {
  return (Array.isArray(json?.results) ? json.results : []).map((p) => item(p, { reverse: false })).filter(Boolean);
}
export function parseReverse(json) {
  return (Array.isArray(json?.results) ? json.results : []).map((p) => item(p, { reverse: true })).filter(Boolean).slice(0, 1);
}
// 自动补全：{ id, displayLines: [名称, 地址…], location: {latitude, longitude}, structuredAddress }（没有 countryCode，用地址文字判断东亚）。
export function parseAutocomplete(json) {
  const out = [];
  for (const r of Array.isArray(json?.results) ? json.results : []) {
    const [name, ...rest] = Array.isArray(r?.displayLines) ? r.displayLines.map(s) : [];
    const lat = Number(r?.location?.latitude);
    const lng = Number(r?.location?.longitude);
    const pid = s(r?.id);
    if (!name || !/^[A-Za-z0-9]{1,200}$/.test(pid) || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    out.push({ id: `apple:${pid}`, source: 'apple', name: cleanText(name, 200), nameLocal: null, names: {}, category: 'other',
      address: cleanText(rest.join(CJK.test(rest.join('')) ? '' : ', '), 200), lat, lng });
  }
  return out;
}

export function createAppleProvider({ teamId, keyId, key, fetch: fetchImpl, userAgent, now = () => Date.now(), timeoutMs = APPLE_TIMEOUT_MS }) {
  if (!teamId || !keyId || !key) throw new Error('apple 提供方需要 Team ID、Key ID 和私钥');
  const base = { 'user-agent': userAgent, accept: 'application/json' };
  let access = null;      // { token, exp（毫秒） }
  let pending = null;     // 正在换的访问令牌（并发请求共用一次）

  function developerToken() {
    const iat = Math.floor(now() / 1000);
    const input = `${b64({ alg: 'ES256', kid: keyId, typ: 'JWT' })}.${b64({ iss: teamId, iat, exp: iat + DEV_TOKEN_TTL_S, scope: 'server_api' })}`;
    return `${input}.${sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  }
  async function exchange() {
    const j = await upstreamJson(fetchImpl, `${APPLE_API}/v1/token`, { headers: { ...base, authorization: `Bearer ${developerToken()}` }, timeoutMs });
    const secs = Number(j?.expiresInSeconds);
    if (typeof j?.accessToken !== 'string' || !j.accessToken || !(secs > 0)) throw new UpstreamError('bad_response');
    access = { token: j.accessToken, exp: now() + Math.max(0, secs - REFRESH_MARGIN_S) * 1000 };
    return access.token;
  }
  async function accessToken() {
    if (access && access.exp > now()) return access.token;
    pending ??= exchange().finally(() => { pending = null; });
    return pending;
  }
  async function get(path, params) {
    const url = `${APPLE_API}${path}?${new URLSearchParams(params)}`;
    const had = Boolean(access);
    const call = async () => upstreamJson(fetchImpl, url, { headers: { ...base, authorization: `Bearer ${await accessToken()}` }, timeoutMs });
    try { return await call(); } catch (err) {
      // 访问令牌被上游提前作废（401）：丢掉缓存，换一个再试一次。
      if (err?.status !== 401 || !had) throw err;
      access = null;
      return call();
    }
  }
  const langOf = (lang) => LANG_TAG[lang] ?? 'en-US';
  return {
    name: 'apple',
    attribution: ATTRIBUTION_APPLE,
    endpointOf: () => 'apple',
    // 实测（2026-11-22）：不加过滤时店名、连锁分店常被当成街道或区名（「スターバックス 京都三条店」→ 府道37号）；
    // 只要 Poi 才是店和景点。Poi 结果少于 3 条时补上自动补全（输入到一半的词它更准）；一条都没有再放开类型（区名、地址）。
    async search({ q, lat, lng, lang }) {
      const params = { q, lang: langOf(lang) };
      if (Number.isFinite(lat) && Number.isFinite(lng)) params.searchLocation = `${fmt(lat)},${fmt(lng)}`;
      let found = parseSearch(await get('/v1/search', { ...params, resultTypeFilter: 'Poi' }));
      if (found.length < 3) found = [...found, ...parseAutocomplete(await get('/v1/searchAutocomplete', params))];
      if (!found.length) found = parseSearch(await get('/v1/search', params));
      return found.slice(0, SEARCH_LIMIT);
    },
    async reverse({ lat, lng, lang }) {
      return parseReverse(await get('/v1/reverseGeocode', { loc: `${fmt(lat)},${fmt(lng)}`, lang: langOf(lang) }));
    },
  };
}
