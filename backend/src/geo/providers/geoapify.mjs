// geoapify 提供方（06-定位.md §3）：附近 = Places API v2，搜索 = Geocoding search，反查 = Geocoding reverse，瓦片 = Map Tiles。
//
// 请求和响应形状照官方文档写（<https://apidocs.geoapify.com/docs/places/>、<https://apidocs.geoapify.com/docs/geocoding/forward-geocoding/>、
// <https://apidocs.geoapify.com/docs/geocoding/reverse-geocoding/>、<https://apidocs.geoapify.com/docs/maps/map-tiles/>），
// 没有对真实服务验证。密钥只拼进发往上游的地址里；这个文件抛出的错误、返回的东西里都没有地址和密钥。
//
// 点数（<https://www.geoapify.com/pricing-details>，06 §2.1）：Places 每 20 条 1 点；地理编码（搜索、反查）每次 1 点；瓦片每张 0.25 点。
// 记账单位是「1/4 点」（整数），见 costOf。

import { upstreamJson, upstreamFetch } from '../http.mjs';
import { geoapifyCategory } from '../category.mjs';
import { pickOsmName, cleanText, joinPlaceParts } from '../util.mjs';

export const GEOAPIFY_TIMEOUT_MS = 5000;
export const PLACES_LIMIT = 20; // 20 条以内 1 点
export const SEARCH_LIMIT = 15;
export const UNITS_PER_CREDIT = 4;
export const TILE_STYLES = Object.freeze(['osm-bright', 'positron', 'dark-matter']);
export const TILE_STYLE_LIGHT = 'osm-bright';
export const TILE_STYLE_DARK = 'dark-matter';
export const ATTRIBUTION_GEOAPIFY = '© OpenStreetMap contributors · Powered by Geoapify';
export const ATTRIBUTION_GEOAPIFY_TILES = '© OpenStreetMap contributors · Powered by Geoapify · © OpenMapTiles';
// 附近要的大类（Places API 的 categories，逗号分隔）。
export const PLACES_CATEGORIES = Object.freeze(['catering', 'commercial', 'accommodation', 'entertainment', 'leisure', 'tourism', 'religion',
  'public_transport', 'education', 'healthcare', 'office.government', 'heritage']);

const fmt = (v) => Number(v).toFixed(6).replace(/\.?0+$/, '');
const s = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

export function placesUrl(base, key, { lat, lng, radius, lang }) {
  const p = new URLSearchParams({
    categories: PLACES_CATEGORIES.join(','),
    filter: `circle:${fmt(lng)},${fmt(lat)},${Math.round(radius)}`,
    bias: `proximity:${fmt(lng)},${fmt(lat)}`,
    lang, limit: String(PLACES_LIMIT), apiKey: key,
  });
  return `${base}/v2/places?${p}`;
}
export function geocodeSearchUrl(base, key, { q, lat, lng, lang }) {
  const p = new URLSearchParams({ text: q, lang, limit: String(SEARCH_LIMIT) });
  if (Number.isFinite(lat) && Number.isFinite(lng)) p.set('bias', `proximity:${fmt(lng)},${fmt(lat)}`);
  p.set('apiKey', key);
  return `${base}/v1/geocode/search?${p}`;
}
export function geocodeReverseUrl(base, key, { lat, lng, lang }) {
  const p = new URLSearchParams({ lat: fmt(lat), lon: fmt(lng), lang, limit: '1', apiKey: key });
  return `${base}/v1/geocode/reverse?${p}`;
}
export function tileUrl(base, key, { style, z, x, y, retina }) {
  return `${base}/v1/tile/${style}/${z}/${x}/${y}${retina ? '@2x' : ''}.png?${new URLSearchParams({ apiKey: key })}`;
}

// 短地址、区名：按地址所在地区和文字拼（util.mjs joinPlaceParts；0.5.0 前按界面语言拼）。lang 参数保留（调用方不变）。
function address(p, lang, exclude) {
  const parts = [s(p.city), s(p.district) || s(p.suburb), s(p.quarter), s(p.street)].filter((x) => x && x !== exclude);
  return joinPlaceParts(parts, s(p.country_code));
}
export function geoapifyArea(p, lang) {
  return joinPlaceParts([s(p.city) || s(p.county) || s(p.state), s(p.district) || s(p.suburb)].filter(Boolean), s(p.country_code));
}

// Places 与 Geocoding 都返回 GeoJSON FeatureCollection（Geocoding 也可能是 format=json 的 {results:[…]}，两种都认）。
// 名字：properties.name 已按 lang 取好（06 §9.4「Geoapify 模式下由上游的 lang 决定显示名」）；
// 当地名取 datasource.raw.name（OSM 原始标签），和显示名不同才给。
export function parseGeoapify(json, lang, { reverse = false, requireName = false } = {}) {
  const rows = Array.isArray(json?.features) ? json.features.map((f) => f?.properties ?? {})
    : Array.isArray(json?.results) ? json.results : [];
  const out = [];
  for (const p of rows) {
    if (!p || typeof p !== 'object') continue;
    const lat = Number(p.lat);
    const lng = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const pid = s(p.place_id);
    if (!/^[A-Za-z0-9]{1,200}$/.test(pid)) continue;
    const raw = p.datasource?.raw && typeof p.datasource.raw === 'object' ? p.datasource.raw : {};
    const local = s(raw.name);
    const area = geoapifyArea(p, lang);
    let name = s(p.name);
    if (!name && !requireName) name = reverse ? (area || s(p.address_line1)) : s(p.address_line1) || s(p.formatted);
    if (!name) continue;
    const item = {
      id: `geoapify:${pid}`, source: 'geoapify', name: cleanText(name, 200),
      nameLocal: local && local !== name ? cleanText(local, 200) : null,
      names: pickOsmName(raw, lang).names,
      category: geoapifyCategory(p.categories ?? (p.category ? [p.category] : [])),
      address: address(p, lang, name), lat, lng,
    };
    if (reverse) item.area = area;
    out.push(item);
  }
  return out;
}

export function createGeoapifyProvider({ urls, key, fetch: fetchImpl, userAgent, timeoutMs = GEOAPIFY_TIMEOUT_MS }) {
  if (!key) throw new Error('geoapify 提供方需要密钥');
  const headers = { 'user-agent': userAgent, accept: 'application/json' };
  const get = (url) => upstreamJson(fetchImpl, url, { headers, timeoutMs });
  return {
    name: 'geoapify',
    attribution: ATTRIBUTION_GEOAPIFY,
    endpointOf: () => 'geoapify',
    // 每次请求的点数（单位 1/4 点）。
    costOf: (kind) => (kind === 'tile' ? 1 : kind === 'nearby' ? Math.ceil(PLACES_LIMIT / 20) * UNITS_PER_CREDIT : UNITS_PER_CREDIT),
    async nearby(args) {
      return parseGeoapify(await get(placesUrl(urls.geoapifyApi, key, args)), args.lang, { requireName: true });
    },
    async search(args) {
      return parseGeoapify(await get(geocodeSearchUrl(urls.geoapifyApi, key, args)), args.lang);
    },
    async reverse(args) {
      return parseGeoapify(await get(geocodeReverseUrl(urls.geoapifyApi, key, args)), args.lang, { reverse: true }).slice(0, 1);
    },
    // 瓦片：返回上游的 Response（2xx 才返回；调用方负责流式转发）。
    tile(args) {
      return upstreamFetch(fetchImpl, tileUrl(urls.geoapifyTiles, key, args), { headers: { 'user-agent': userAgent, accept: 'image/png' }, timeoutMs });
    },
  };
}
