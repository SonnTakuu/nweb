// 定位功能的纯函数：距离、网格截断、查询词规范化、多语言名称、去重排序（06-定位.md §4.2、§6.2、§9.4）。

export const LANGS = Object.freeze(['zh', 'ja', 'en']);
export const NEARBY_LIMIT = 30;     // 附近最多 30 条（06 §9.3）
export const SEARCH_LIMIT = 15;     // 搜索最多 15 条（06 §6.2）
export const RADIUS_MIN = 50;
export const RADIUS_MAX = 1000;
export const RADIUS_DEFAULT = 300;
export const RADIUS_STEP = 50;      // 半径按 50 m 取整，缓存命中率高一些
export const Q_MAX = 100;           // 查询词最多 100 个字符（码点）
// 坐标截断（06 §0.2、§4.2、§6.7）：附近和搜索截到 3 位小数（约 100 m 的网格），反查截到 4 位（约 10 m）。
export const GRID_DECIMALS = 3;
export const REVERSE_DECIMALS = 4;
// 网格截断带来的中心偏差（3 位小数时半对角线约 72 m）：向上游多要这么一圈，再按用户的精确坐标过滤到真正的半径里。
export const GRID_SLACK_M = 80;
// 同名同类、相距这么近的当作同一个地点（例如 railway=station 和 public_transport=station 各一个点的车站）。
export const DEDUPE_M = 250;

const EARTH_R = 6_371_008.8;
const rad = (d) => (d * Math.PI) / 180;

// 两点间的大圆距离（米，四舍五入到整数）。
export function distanceM(lat1, lng1, lat2, lng2) {
  const dLat = rad(lat2 - lat1);
  const dLng = rad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(a))));
}

// 截到 n 位小数（四舍五入；-0 变 0）。
export function roundTo(v, n) {
  const f = 10 ** n;
  const r = Math.round(v * f) / f;
  return Object.is(r, -0) ? 0 : r;
}
export const grid = (lat, lng, n = GRID_DECIMALS) => ({ lat: roundTo(lat, n), lng: roundTo(lng, n) });

// 查询词规范化（缓存键用）：NFKC、去首尾空白、连续空白合成一个、转小写。
export const normalizeQuery = (q) => String(q).normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();

// 去掉控制字符、首尾空白，按码点截断。
export function cleanText(v, max) {
  if (typeof v !== 'string') return '';
  const t = v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return [...t].slice(0, max).join('');
}

// OSM 标签里的多语言名称（06 §9.4）：
//   ja：name:ja → name；zh：name:zh-Hans → name:zh → name；en：name:en → name:ja-Latn → name。
// 返回 { name, nameLocal, names }：nameLocal 是当地名（name 标签），和显示名不同才给，否则 null；
// names 是取得到的各语言名（local / ja / zh / en），给前端备用。
export function pickOsmName(tags, lang) {
  const t = tags || {};
  const local = typeof t.name === 'string' ? t.name.trim() : '';
  const get = (k) => (typeof t[k] === 'string' && t[k].trim() ? t[k].trim() : '');
  const order = lang === 'ja' ? ['name:ja'] : lang === 'zh' ? ['name:zh-Hans', 'name:zh', 'name:zh-CN'] : ['name:en', 'name:ja-Latn', 'int_name'];
  let name = '';
  for (const k of order) { name = get(k); if (name) break; }
  if (!name) name = local;
  const names = {};
  if (local) names.local = local;
  const ja = get('name:ja');
  const zh = get('name:zh-Hans') || get('name:zh');
  const en = get('name:en');
  if (ja) names.ja = ja;
  if (zh) names.zh = zh;
  if (en) names.en = en;
  return { name, nameLocal: local && local !== name ? local : null, names };
}

const nameKey = (s) => String(s).normalize('NFKC').toLowerCase().replace(/\s+/g, '');

// 一批统一形状的条目 → 算距离（按用户的精确坐标；没给就是 null）、过滤半径、去重、排序、截断。
// opts：{ lat, lng, radius（米，给了就过滤）, limit, query（搜索时：名称前缀命中的排前面）}。
export function finalize(items, { lat = null, lng = null, radius = null, limit = NEARBY_LIMIT, query = null } = {}) {
  const hasPos = Number.isFinite(lat) && Number.isFinite(lng);
  let list = items
    .filter((it) => it && it.name && Number.isFinite(it.lat) && Number.isFinite(it.lng))
    .map((it) => ({ ...it, distance: hasPos ? distanceM(lat, lng, it.lat, it.lng) : null }));
  if (hasPos && radius) list = list.filter((it) => it.distance <= radius);
  // 去重：id 相同的只留一个；同名同类且相距很近的只留离用户最近的（没有用户坐标时留先出现的）。
  const seen = new Set();
  list = list.filter((it) => (seen.has(it.id) ? false : (seen.add(it.id), true)));
  const kept = [];
  const better = (a, b) => (hasPos ? a.distance < b.distance : false);
  for (const it of list) {
    const k = nameKey(it.name);
    const dup = kept.findIndex((o) => nameKey(o.name) === k && o.category === it.category && distanceM(o.lat, o.lng, it.lat, it.lng) <= DEDUPE_M);
    if (dup === -1) kept.push(it);
    else if (better(it, kept[dup])) kept[dup] = it;
  }
  const q = query ? nameKey(query) : null;
  const prefix = (it) => (q && (nameKey(it.name).startsWith(q) || (it.nameLocal && nameKey(it.nameLocal).startsWith(q))) ? 0 : 1);
  const indexed = kept.map((it, i) => ({ it, i }));
  indexed.sort((a, b) => {
    if (q) { const d = prefix(a.it) - prefix(b.it); if (d) return d; }
    if (hasPos) { const d = a.it.distance - b.it.distance; if (d) return d; }
    return a.i - b.i; // 没有坐标时保持上游的相关度顺序
  });
  return indexed.slice(0, limit).map(({ it }) => it);
}

// 当前 UTC 日期（Geoapify 每日用量按 UTC 0 点清零，06 §3.3）。
export const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

// ---- 区名 / 短地址的拼法（0.5.0 修正）----
// 以前按界面语言拼（英文界面「小, 大」、中日界面「大小」），日本地址在英文界面下（上游给的仍是当地文字）就成了「中央区, 例示市」。
// 现在按**地址所在地区和文字**拼：
//   - 东亚地址（国家代码 JP / CN / KR / TW / HK / MO / KP；上游没给国家时，部件里有汉字、假名或谚文就当东亚）并且部件是当地文字
//     （含汉字 / 假名 / 谚文）→ 大→小：汉字、假名无分隔（「例示市中央区」）；韩文按当地习惯用空格分隔（「서울특별시 강남구」）。
//   - 其他（欧美地址，或东亚地址但上游按英文界面给了拉丁字母名「Kita Ward」）→ 小→大、逗号分隔（「Mission District, San Francisco」）。
// parts：从大到小排好的部件（已去空）。country：两位国家代码（大小写都行）或空。返回拼好的文字（去重后，最多 200 字）。
export const EAST_ASIA = Object.freeze(['JP', 'CN', 'KR', 'TW', 'HK', 'MO', 'KP']);
const CJK_RE = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯ᄀ-ᇿ㄰-㆏]/u;
const HANGUL_RE = /[가-힯ᄀ-ᇿ㄰-㆏]/u;
export function joinPlaceParts(parts, country = '') {
  const list = parts.filter((x, i) => x && parts.indexOf(x) === i);
  if (list.length === 0) return '';
  const cc = typeof country === 'string' ? country.trim().toUpperCase() : '';
  const local = list.some((x) => CJK_RE.test(x));
  const eastAsian = cc ? EAST_ASIA.includes(cc) : local;
  if (eastAsian && local) return cleanText(list.join(list.some((x) => HANGUL_RE.test(x)) ? ' ' : ''), 200);
  return cleanText([...list].reverse().join(', '), 200);
}
