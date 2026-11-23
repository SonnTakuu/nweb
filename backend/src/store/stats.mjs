// 动态统计（第三批）：按天的发帖数（热力图 / 日历）、属性计数、置顶数、标签使用次数。
//
// 0.26.2 的口径（server/router/api/v1/user_service_stats.go GetUserStats、web/src/hooks/useFilteredMemoStats.ts、layouts/MainLayout.tsx）：
//   - 只数「未归档、不是评论」的 memo（RowStatus NORMAL + ExcludeComments）；
//   - 首页（home）= 当前用户**自己的**全部（含 PRIVATE）；用户主页（profile）= 那个用户的，别人看时只数 PUBLIC / PROTECTED
//     （未登录只数 PUBLIC）；探索页（explore）在前端用 ListMemos(visibility in [PUBLIC, PROTECTED], pageSize 1000) 的结果现算（最多 1000 条）；
//   - 按天：前端把每条的显示时间（displayWithUpdateTime 打开时是 updated_ts，否则 created_ts）按**浏览器本地时区**转成 YYYY-MM-DD 再 countBy；
//   - memoTypeStats：linkCount（hasLink）、codeCount（hasCode）、todoCount（hasTaskList）、undoCount（hasIncompleteTasks）；
//     tagCount（精确标签，层级不向上累加）；pinnedMemos（置顶的条数）；totalMemoCount。
// NWeb：
//   - scope=mine（默认，= 0.26.2 首页）| visible（= NWeb 主列表「最新」能看到的全部，含自己的 private；0.26.2 探索页不含自己的 private、
//     只数前 1000 条——NWeb 数全部）；user=<id>（= 用户主页：本人等于 mine，别人只数 workspace / public）。
//   - 按天在 SQL 里聚合（不返回每条的时间戳），时区：tz = ±HH:MM 固定偏移，或 IANA 名（如 Asia/Tokyo；在范围内按夏令时切换点分段换算）。
//   - 属性计数、置顶数、标签、总数是这个范围（scope）内的**全部时间**（同 0.26.2）；按天的只在 [from, to) 里。

import { viewSql } from './acl.mjs';

const PJ = `(CASE WHEN json_valid(m.payload) THEN m.payload ELSE '{}' END)`;
const NOT_COMMENT = `NOT EXISTS (SELECT 1 FROM memo_relation r WHERE r.memo_id = m.id AND r.type = 'COMMENT')`;
export const STATS_MAX_DAYS = 3 * 366;
export const STATS_TAG_MAX = 1000;

// tz → 一个函数 offsetAt(秒) → 偏移秒数；不合法 → null。
export function parseTz(tz) {
  if (tz === undefined || tz === null || tz === '') return () => 0;
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(tz);
  if (m) {
    const off = (m[1] === '-' ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60);
    if (Math.abs(off) > 14 * 3600 || Number(m[3]) >= 60) return null;
    return () => off;
  }
  if (tz === 'UTC' || tz === 'Z') return () => 0;
  if (!/^[A-Za-z_]+(\/[A-Za-z0-9_+-]+){0,2}$/.test(tz)) return null;
  let fmt;
  try { fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' }); } catch { return null; }
  return (sec) => {
    const p = Object.fromEntries(fmt.formatToParts(new Date(sec * 1000)).map((x) => [x.type, x.value]));
    const local = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day), Number(p.hour), Number(p.minute), Number(p.second)) / 1000;
    return Math.round((local - sec) / 60) * 60;
  };
}

// [from, to) 里偏移不变的分段：[{ start, end, off }]。逐天看偏移，变了就二分找切换点（精确到秒）。
export function tzSegments(offsetAt, from, to) {
  const segs = [];
  let start = from;
  let off = offsetAt(from);
  for (let t = from; t < to;) {
    const next = Math.min(to, t + 86400);
    const o2 = offsetAt(next >= to ? to - 1 : next);
    if (o2 !== off) {
      let lo = t;
      let hi = next >= to ? to - 1 : next;
      while (hi - lo > 1) { const mid = Math.floor((lo + hi) / 2); if (offsetAt(mid) === off) lo = mid; else hi = mid; }
      segs.push({ start, end: hi, off });
      start = hi;
      off = o2;
    }
    t = next;
  }
  segs.push({ start, end: to, off });
  return segs;
}

export function createStats({ db, instance }) {
  // scope → WHERE 片段。who：{ viewer, scope: 'mine'|'visible'|'user', userId }。
  function scopeSql({ viewer, scope, userId }) {
    if (scope === 'mine') return { sql: 'm.creator_id = ?', args: [viewer.userId] };
    if (scope === 'user') {
      if (viewer && viewer.userId === userId) return { sql: 'm.creator_id = ?', args: [userId] };
      return { sql: `m.creator_id = ? AND m.visibility IN (${viewer ? `'PROTECTED','PUBLIC'` : `'PUBLIC'`})`, args: [userId] };
    }
    return viewSql(viewer);
  }

  // → { days: [{date, count}], rangeTotal, total, property: {link, task, code, todo, attachment}, pinned, tags: [{tag, count}], tagsTruncated }
  function compute({ viewer, scope, userId = null, from, to, tz }) {
    const col = instance.memoRelated().displayWithUpdateTime ? 'updated_ts' : 'created_ts';
    const s = scopeSql({ viewer, scope, userId });
    const base = `FROM memo m WHERE m.row_status = 'NORMAL' AND ${s.sql} AND ${NOT_COMMENT}`;
    const segs = tzSegments(tz, from, to);
    const offExpr = segs.length === 1 ? String(segs[0].off) : `CASE ${segs.slice(0, -1).map((g) => `WHEN m.${col} < ${g.end} THEN ${g.off}`).join(' ')} ELSE ${segs.at(-1).off} END`;
    const days = db.prepare(`SELECT date(m.${col} + ${offExpr}, 'unixepoch') AS d, count(*) AS n ${base} AND m.${col} >= ? AND m.${col} < ? GROUP BY d ORDER BY d`)
      .all(...s.args, from, to).map((r) => ({ date: r.d, count: r.n }));
    const agg = db.prepare(`SELECT count(*) AS total,
        coalesce(sum(json_extract(${PJ}, '$.property.hasLink') = 1), 0) AS link,
        coalesce(sum(json_extract(${PJ}, '$.property.hasTaskList') = 1), 0) AS task,
        coalesce(sum(json_extract(${PJ}, '$.property.hasCode') = 1), 0) AS code,
        coalesce(sum(json_extract(${PJ}, '$.property.hasIncompleteTasks') = 1), 0) AS todo,
        coalesce(sum(EXISTS (SELECT 1 FROM attachment a WHERE a.memo_id = m.id)), 0) AS attachment,
        coalesce(sum(m.pinned = 1), 0) AS pinned ${base}`).get(...s.args);
    const tags = db.prepare(`SELECT j.value AS tag, count(*) AS n FROM memo m, json_each(${PJ}, '$.tags') j
        WHERE typeof(j.value) = 'text' AND m.row_status = 'NORMAL' AND ${s.sql} AND ${NOT_COMMENT}
        GROUP BY j.value ORDER BY n DESC, tag ASC LIMIT ?`).all(...s.args, STATS_TAG_MAX + 1);
    return {
      days,
      rangeTotal: days.reduce((a, d) => a + d.count, 0),
      total: agg.total,
      property: { link: agg.link, task: agg.task, code: agg.code, todo: agg.todo, attachment: agg.attachment },
      pinned: agg.pinned,
      tags: tags.slice(0, STATS_TAG_MAX).map((r) => ({ tag: r.tag, count: r.n })),
      tagsTruncated: tags.length > STATS_TAG_MAX,
    };
  }

  return { compute };
}
