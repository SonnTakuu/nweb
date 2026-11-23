// osm 提供方（06-定位.md §6.2）：附近 = Overpass；搜索、反查 = Photon。默认不调 Nominatim。
//
// 这里只负责「构造请求 + 解析响应」，限速、排队、熔断、缓存、坐标截断都在 geo/service.mjs 做（传进来的坐标已经截过）。
// 响应形状照官方文档写（Overpass JSON 输出 <https://wiki.openstreetmap.org/wiki/Overpass_API/Overpass_QL#Output_format_(out:)>、
// Photon <https://github.com/komoot/photon/blob/master/docs/api-v1.md>），没有对真实服务验证（开发和测试都不请求公共实例）。

import { upstreamJson } from '../http.mjs';
import { osmCategory, osmDropped, OSM_POI_KEYS } from '../category.mjs';
import { pickOsmName, cleanText, joinPlaceParts } from '../util.mjs';

export const OVERPASS_TIMEOUT_S = 8;          // 查询里的 [timeout:8]
export const OVERPASS_HTTP_TIMEOUT_MS = 9000; // 06 §4.3：Overpass 9 秒
export const PHOTON_HTTP_TIMEOUT_MS = 5000;
export const OVERPASS_MAX_ELEMENTS = 80;
export const PHOTON_SEARCH_LIMIT = 15;
export const ATTRIBUTION_OSM = '© OpenStreetMap contributors';

const fmt = (v) => Number(v).toFixed(6).replace(/\.?0+$/, '');

// 06 §6.2 的查询原文（键名列表多了 building，用来认出寺社建筑；只有 building 的在解析时去掉）。
export function overpassQuery({ lat, lng, radius }) {
  const keys = [...OSM_POI_KEYS, 'building'].join('|');
  return `[out:json][timeout:${OVERPASS_TIMEOUT_S}];\n`
    + `nwr(around:${Math.round(radius)},${fmt(lat)},${fmt(lng)})[name][~"^(${keys})$"~"."];\n`
    + `out center tags ${OVERPASS_MAX_ELEMENTS};`;
}

// 短地址：OSM 的 addr:* 标签（日本常见 addr:province / city / quarter / neighbourhood / block_number / housenumber）。不要都道府县和邮编。
export function osmTagAddress(tags, lang) {
  const t = tags || {};
  if (typeof t['addr:full'] === 'string' && t['addr:full'].trim()) return cleanText(t['addr:full'], 200);
  const parts = [t['addr:city'], t['addr:suburb'], t['addr:quarter'], t['addr:neighbourhood'], t['addr:street']]
    .filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  return joinPlaceParts(parts, typeof t['addr:country'] === 'string' ? t['addr:country'] : '');
}

// Overpass JSON → 统一形状的条目（还没算距离；service 里按用户的精确坐标算）。
export function parseOverpass(json, lang) {
  const els = Array.isArray(json?.elements) ? json.elements : [];
  const out = [];
  for (const el of els) {
    if (!el || !['node', 'way', 'relation'].includes(el.type) || !Number.isSafeInteger(el.id)) continue;
    const tags = el.tags && typeof el.tags === 'object' ? el.tags : {};
    if (osmDropped(tags)) continue;
    const lat = el.type === 'node' ? el.lat : el.center?.lat;
    const lng = el.type === 'node' ? el.lon : el.center?.lon;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const { name, nameLocal, names } = pickOsmName(tags, lang);
    if (!name) continue;
    out.push({
      id: `osm:${el.type}/${el.id}`, source: 'osm', name: cleanText(name, 200), nameLocal: nameLocal ? cleanText(nameLocal, 200) : null, names,
      category: osmCategory(tags), address: osmTagAddress(tags, lang), lat, lng,
    });
  }
  return out;
}

// Photon 的 lang：只有英文界面传 lang=en；中文、日文不传，拿当地语言名（06 §6.2、§12-2：公共实例的导出没有中文）。
const photonLang = (lang) => (lang === 'en' ? 'en' : null);

export function photonSearchUrl(base, { q, lat, lng, lang }) {
  const p = new URLSearchParams({ q });
  if (Number.isFinite(lat) && Number.isFinite(lng)) {
    p.set('lat', fmt(lat)); p.set('lon', fmt(lng)); p.set('zoom', '14'); p.set('location_bias_scale', '0.2');
  }
  p.set('limit', String(PHOTON_SEARCH_LIMIT));
  const l = photonLang(lang);
  if (l) p.set('lang', l);
  return `${base}/api?${p}`;
}

export function photonReverseUrl(base, { lat, lng, lang }) {
  const p = new URLSearchParams({ lat: fmt(lat), lon: fmt(lng), limit: '1' });
  const l = photonLang(lang);
  if (l) p.set('lang', l);
  return `${base}/reverse?${p}`;
}

const OSM_TYPES = { N: 'node', W: 'way', R: 'relation' };
const s = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');

// Photon 的地址字段 → 短地址 / 区名。
// 短地址、区名：按地址所在地区和文字拼（util.mjs joinPlaceParts；0.5.0 前按界面语言拼，日本地址在英文界面成了「中央区, 例示市」）。
function photonAddress(p, lang, exclude) {
  const parts = [s(p.city), s(p.district), s(p.locality), s(p.street)].filter((x) => x && x !== exclude);
  return joinPlaceParts(parts, s(p.countrycode));
}
export function photonArea(p, lang) {
  return joinPlaceParts([s(p.city) || s(p.county) || s(p.state), s(p.district) || s(p.locality)].filter(Boolean), s(p.countrycode));
}

// Photon GeoJSON → 统一形状。reverse=true 时：没有名字的（门牌、街道）用区名当名字，并给 area（区名）。
export function parsePhoton(json, lang, { reverse = false } = {}) {
  const feats = Array.isArray(json?.features) ? json.features : [];
  const out = [];
  for (const f of feats) {
    const p = f?.properties && typeof f.properties === 'object' ? f.properties : {};
    const [lng, lat] = Array.isArray(f?.geometry?.coordinates) ? f.geometry.coordinates : [];
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const type = OSM_TYPES[p.osm_type];
    const id = type && Number.isSafeInteger(p.osm_id) ? `osm:${type}/${p.osm_id}` : null;
    const area = photonArea(p, lang);
    let name = s(p.name);
    if (!name && reverse) name = area;
    if (!name || !id) continue;
    const item = {
      id, source: 'osm', name: cleanText(name, 200), nameLocal: null, names: {},
      category: typeof p.osm_key === 'string' ? osmCategory({ [p.osm_key]: p.osm_value }) : 'other',
      address: photonAddress(p, lang, name), lat, lng,
    };
    if (reverse) item.area = area;
    out.push(item);
  }
  return out;
}

// fetch：可注入（单测用假上游）。userAgent：06 §4.1。timeouts：{ overpass, photon } 毫秒（单测调小）。
export function createOsmProvider({ urls, fetch: fetchImpl, userAgent, timeouts = {} }) {
  const tOverpass = timeouts.overpass ?? OVERPASS_HTTP_TIMEOUT_MS;
  const tPhoton = timeouts.photon ?? PHOTON_HTTP_TIMEOUT_MS;
  const headers = { 'user-agent': userAgent, accept: 'application/json' };
  return {
    name: 'osm',
    attribution: ATTRIBUTION_OSM,
    // 每种请求打到哪个上游（service 按它选限速闸和熔断器）。
    endpointOf: (kind) => (kind === 'nearby' ? 'overpass' : 'photon'),
    costOf: () => 0,
    async nearby({ lat, lng, radius, lang }) {
      const body = new URLSearchParams({ data: overpassQuery({ lat, lng, radius }) }).toString();
      const json = await upstreamJson(fetchImpl, urls.overpass, {
        method: 'POST', body, timeoutMs: tOverpass, rateLimitStatuses: [429, 406],
        headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8' },
      });
      return parseOverpass(json, lang);
    },
    async search({ q, lat, lng, lang }) {
      const json = await upstreamJson(fetchImpl, photonSearchUrl(urls.photon, { q, lat, lng, lang }), { headers, timeoutMs: tPhoton });
      return parsePhoton(json, lang);
    },
    async reverse({ lat, lng, lang }) {
      const json = await upstreamJson(fetchImpl, photonReverseUrl(urls.photon, { lat, lng, lang }), { headers, timeoutMs: tPhoton });
      return parsePhoton(json, lang, { reverse: true }).slice(0, 1);
    },
  };
}
