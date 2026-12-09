// digitaq-core/festive：家庭成员的动物形象编号＋「今日装扮」（节日、生日）。纯函数，不读库、不联网。
// 契约（编号、日期窗口、优先级、接口形状、错误码）见同目录 README.md；规格来源 kit-staging/handover/T-368/festive-skins.md。

import { AppError } from '../errors.mjs';

// 动物形象编号（festive-skins.md 第 5 节：12 生肖＋12 种常见动物；bear／rabbit 两处都有，只列一次）。
export const ANIMALS = Object.freeze([
  'animal.rat', 'animal.ox', 'animal.tiger', 'animal.rabbit', 'animal.dragon', 'animal.snake',
  'animal.horse', 'animal.goat', 'animal.monkey', 'animal.rooster', 'animal.dog', 'animal.pig',
  'animal.bear', 'animal.cat', 'animal.panda', 'animal.fox', 'animal.koala', 'animal.penguin',
  'animal.owl', 'animal.hamster', 'animal.deer', 'animal.duck', 'animal.frog', 'animal.whale',
]);
export const isAnimal = (v) => ANIMALS.includes(v);

// 节日皮肤编号，按同日优先级从高到低（生日最高，不在这张表里）。
export const HOLIDAY_SKINS = Object.freeze(['xmas', 'cny', 'halloween', 'jp-holiday']);

// 生日：'MM-DD' 或 'YYYY-MM-DD'（年份可省）。合法 → 原样；不合法 → null。
export function parseBirthday(v) {
  if (typeof v !== 'string') return null;
  const m = /^(?:(\d{4})-)?(\d{2})-(\d{2})$/.exec(v);
  if (!m) return null;
  const y = m[1] ? Number(m[1]) : 2000; // 不给年份时按闰年核日期（允许 02-29）
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) return null;
  return v;
}

const pad = (n) => String(n).padStart(2, '0');
const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const utc = (s) => new Date(`${s}T00:00:00Z`);
const addDays = (s, n) => { const t = utc(s); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const weekday = (s) => utc(s).getUTCDay(); // 0 = 周日

// date → 家庭时区里的日期 'YYYY-MM-DD'。date 是 'YYYY-MM-DD' 字符串时就当作该时区的那一天，原样返回。
export function localDate(date, tz) {
  if (typeof date === 'string') {
    const t = /^\d{4}-\d{2}-\d{2}$/.test(date) ? utc(date).getTime() : NaN;
    if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== date) throw new AppError(400, 'bad_date', '日期要写成 YYYY-MM-DD');
    return date;
  }
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// ---- 日本の祝日（内阁府「国民の祝日に関する法律」现行规则，2007 年起的振替休日写法；2020 起天皇誕生日 2-23） ----
// 春分・秋分用 1980–2099 年通用近似式（国立天文台暦要項公布值在这段年份内与之一致）。
const nthMonday = (y, m, n) => { const first = weekday(ymd(y, m, 1)); return 1 + ((8 - first) % 7) + (n - 1) * 7; };
const equinox = (y, base) => Math.floor(base + 0.242194 * (y - 1980) - Math.floor((y - 1980) / 4));

const cache = new Map();
// 某年的祝日与休日：Map<'YYYY-MM-DD', 名称>（「休日」＝振替休日与国民の休日，名称同内阁府 CSV）。
export function jpHolidays(y) {
  if (cache.has(y)) return cache.get(y);
  const base = new Map([
    [ymd(y, 1, 1), '元日'],
    [ymd(y, 1, nthMonday(y, 1, 2)), '成人の日'],
    [ymd(y, 2, 11), '建国記念の日'],
    [ymd(y, 2, 23), '天皇誕生日'],
    [ymd(y, 3, equinox(y, 20.8431)), '春分の日'],
    [ymd(y, 4, 29), '昭和の日'],
    [ymd(y, 5, 3), '憲法記念日'],
    [ymd(y, 5, 4), 'みどりの日'],
    [ymd(y, 5, 5), 'こどもの日'],
    [ymd(y, 7, nthMonday(y, 7, 3)), '海の日'],
    [ymd(y, 8, 11), '山の日'],
    [ymd(y, 9, nthMonday(y, 9, 3)), '敬老の日'],
    [ymd(y, 9, equinox(y, 23.2488)), '秋分の日'],
    [ymd(y, 10, nthMonday(y, 10, 2)), 'スポーツの日'],
    [ymd(y, 11, 3), '文化の日'],
    [ymd(y, 11, 23), '勤労感謝の日'],
  ]);
  const out = new Map(base);
  // 国民の休日：前一天和后一天都是祝日、自己不是祝日的日子。
  for (const day of base.keys()) {
    const mid = addDays(day, 1);
    if (!base.has(mid) && base.has(addDays(day, 2)) && mid.startsWith(`${y}-`)) out.set(mid, '休日');
  }
  // 振替休日：祝日落在周日 → 之后最近的一个不是祝日的日子。
  for (const day of base.keys()) {
    if (weekday(day) !== 0) continue;
    let next = addDays(day, 1);
    while (out.has(next)) next = addDays(next, 1);
    out.set(next, '休日');
  }
  cache.set(y, out);
  return out;
}

// ---- 中国新年：农历除夕 ～ 正月初七，按年份表 ----
// 正月初一，取自香港天文台《公历与农历日期对照表》（T<年>e.txt）。不用 ICU 中国历：它把 2027 算成 02-07、2030 算成 02-02，和官方差一天。
// 表外的年份不出 cny；到 2050 年前把表往后续。
export const CNY_DAY1 = Object.freeze({
  2024: '02-10', 2025: '01-29', 2026: '02-17', 2027: '02-06', 2028: '01-26', 2029: '02-13', 2030: '02-03',
  2031: '01-23', 2032: '02-11', 2033: '01-31', 2034: '02-19', 2035: '02-08', 2036: '01-28', 2037: '02-15',
  2038: '02-04', 2039: '01-24', 2040: '02-12', 2041: '02-01', 2042: '01-22', 2043: '02-10', 2044: '01-30',
  2045: '02-17', 2046: '02-06', 2047: '01-26', 2048: '02-14', 2049: '02-02', 2050: '01-23',
});
function isCny(s) {
  const md = CNY_DAY1[Number(s.slice(0, 4))];
  if (!md) return false;
  const day1 = `${s.slice(0, 4)}-${md}`;
  return s >= addDays(day1, -1) && s <= addDays(day1, 6); // 除夕（初一前一天，都在同一公历年内）～ 初七
}

// 某天（家庭时区的 'YYYY-MM-DD'）是哪个节日皮肤；没有 → null。按优先级 xmas ＞ cny ＞ halloween ＞ jp-holiday。
export function holidayOf(s) {
  const md = s.slice(5);
  if (md >= '12-01' && md <= '12-25') return 'xmas';
  if (isCny(s)) return 'cny';
  if (md >= '10-25' && md <= '10-31') return 'halloween';
  if (jpHolidays(Number(s.slice(0, 4))).has(s)) return 'jp-holiday';
  return null;
}

// 今日装扮。members：[{ id, animal, birthday }]，顺序即同日多人生日的先后（宿主把「看的人」排第一，其余按登记顺序）。
// → { kind: 'birthday', id: 'birthday:<animal 去前缀>', memberId, animal, members: [{ memberId, animal }...] }
//   | { kind: 'holiday', id: 'xmas'|'cny'|'halloween'|'jp-holiday' }
//   | { kind: 'none', id: 'none' }
// 生日没填、或没有动物形象的成员不参与生日判定。
export function resolveSkin(date, tz, members = []) {
  const day = localDate(date, tz);
  const md = day.slice(5);
  const born = members.filter((m) => m.animal && m.birthday && m.birthday.slice(-5) === md);
  if (born.length) {
    const first = born[0];
    return {
      kind: 'birthday', id: `birthday:${first.animal.replace(/^animal\./, '')}`, memberId: first.id, animal: first.animal,
      members: born.map((m) => ({ memberId: m.id, animal: m.animal })),
    };
  }
  const h = holidayOf(day);
  return h ? { kind: 'holiday', id: h } : { kind: 'none', id: 'none' };
}

// ---- 别的 App（SDGs）经 Home 读：GET <homeUrl>/api/family/today-skin。Home 连不上、出错 → { skin: none }，不抛。 ----
export const NONE = Object.freeze({ kind: 'none', id: 'none' });
export async function fetchTodaySkin({ homeUrl, token, at = null, fetchImpl = globalThis.fetch, timeoutMs = 5_000 }) {
  if (!homeUrl || !token) return { skin: NONE, members: [], mascot: null };
  const url = `${String(homeUrl).replace(/\/+$/, '')}/api/family/today-skin${at ? `?at=${encodeURIComponent(at)}` : ''}`;
  try {
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return { skin: NONE, members: [], mascot: null };
    return await res.json();
  } catch {
    return { skin: NONE, members: [], mascot: null };
  }
}
