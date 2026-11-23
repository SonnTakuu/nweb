// 动态里的位置：请求体校验（06-定位.md §6.5）和返回形状（§6.6、§6.7）。纯函数。
//
// 请求体 location = { placeholder, latitude, longitude, source?, sourceId?, category?, address?, hideCoords? }
//   placeholder 必填，去掉控制字符和首尾空白后 1–200 个字符；latitude / longitude 必填、范围校验，保留 6 位小数；
//   source 不在白名单里当 manual；sourceId 要和 source 对得上（osm:<type>/<id>、geoapify:<id>、apple:<id>），对不上清空；
//   category 不在 12 种里当 other；address 最多 200 个字符；hideCoords 布尔。多余的键 → 400 bad_location。
//   source = device（仅用当前位置）/ photo（照片位置）时坐标截到 3 位小数（约 100 m）再存（06 §6.5 隐私保护）。
//
// 返回 location = { placeholder, latitude, longitude, category, address, source, sourceId, coordsHidden } | null
//   hideCoords 时，**作者以外**（其他用户、管理员、匿名）的 latitude / longitude / sourceId 都是 null
//   （sourceId 是公开的 OSM / Geoapify 地点 id，给了就等于给了坐标）。作者本人总是拿到全部（编辑时要用）。

import { AppError } from '../errors.mjs';
import { CATEGORIES } from './category.mjs';
import { cleanText, roundTo, GRID_DECIMALS } from './util.mjs';

export const LOCATION_SOURCES = Object.freeze(['osm', 'geoapify', 'apple', 'photo', 'device', 'manual']);
export const PLACEHOLDER_MAX = 200;
export const ADDRESS_MAX = 200;
export const COORD_DECIMALS = 6;
const KEYS = new Set(['placeholder', 'latitude', 'longitude', 'source', 'sourceId', 'category', 'address', 'hideCoords']);
const SOURCE_ID = { osm: /^osm:(node|way|relation)\/\d{1,15}$/, geoapify: /^geoapify:[A-Za-z0-9]{1,200}$/, apple: /^apple:[A-Za-z0-9]{1,200}$/ };

const bad = (m) => new AppError(400, 'bad_location', m);

// raw 是请求体里的 location（对象）。返回 { payload: {placeholder, latitude, longitude}, extra: {source, sourceId, category, address, hideCoords} }。
export function parseLocationInput(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad('位置的格式不对');
  const unknown = Object.keys(raw).find((k) => !KEYS.has(k));
  if (unknown) throw bad(`位置里不认识的字段：${String(unknown).slice(0, 40)}`);
  if (typeof raw.placeholder !== 'string') throw bad('请写地点名称');
  const placeholder = cleanText(raw.placeholder, PLACEHOLDER_MAX + 1);
  if (!placeholder) throw bad('请写地点名称');
  if ([...placeholder].length > PLACEHOLDER_MAX) throw bad(`地点名称最多 ${PLACEHOLDER_MAX} 个字`);
  const { latitude, longitude } = raw;
  if (typeof latitude !== 'number' || !Number.isFinite(latitude) || latitude < -90 || latitude > 90) throw bad('纬度要在 -90 到 90 之间');
  if (typeof longitude !== 'number' || !Number.isFinite(longitude) || longitude < -180 || longitude > 180) throw bad('经度要在 -180 到 180 之间');
  const source = LOCATION_SOURCES.includes(raw.source) ? raw.source : 'manual';
  const sid = typeof raw.sourceId === 'string' ? raw.sourceId.trim() : '';
  const sourceId = SOURCE_ID[source]?.test(sid) ? sid : '';
  const category = CATEGORIES.includes(raw.category) ? raw.category : 'other';
  if (raw.address !== undefined && raw.address !== null && typeof raw.address !== 'string') throw bad('地址的格式不对');
  const address = cleanText(raw.address ?? '', ADDRESS_MAX + 1);
  if ([...address].length > ADDRESS_MAX) throw bad(`地址最多 ${ADDRESS_MAX} 个字`);
  if (raw.hideCoords !== undefined && typeof raw.hideCoords !== 'boolean') throw bad('hideCoords 只能是 true 或 false');
  const n = source === 'device' || source === 'photo' ? GRID_DECIMALS : COORD_DECIMALS;
  return {
    payload: { placeholder, latitude: roundTo(latitude, n), longitude: roundTo(longitude, n) },
    extra: { source, sourceId, category, address, hideCoords: raw.hideCoords === true },
  };
}

// payloadLocation：decodeProto 出来的 {placeholder, latitude, longitude} 或 null；extra：附表行或 null；
// isAuthor：读者是不是作者本人。
export function presentLocation(payloadLocation, extra, isAuthor) {
  if (!payloadLocation) return null;
  const hidden = extra?.hideCoords === true;
  const show = !hidden || isAuthor;
  return {
    placeholder: payloadLocation.placeholder ?? '',
    latitude: show ? payloadLocation.latitude ?? 0 : null,
    longitude: show ? payloadLocation.longitude ?? 0 : null,
    category: extra?.category && CATEGORIES.includes(extra.category) ? extra.category : 'other',
    address: extra?.address ?? '',
    source: extra?.source ?? 'legacy',
    sourceId: show ? extra?.sourceId || null : null,
    coordsHidden: hidden,
  };
}
