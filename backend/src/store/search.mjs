// 动态的全文搜索（第三批，04 说明文档「第三批」）：索引同步 + 查询。
//
// 索引：nweb_memo_fts（FTS5 + trigram，迁移 v42 建并回填），rowid = memo.id，动态和评论都进；body = 正文，files = 附件文件名。
//   动态 / 评论的发、改（正文或附件变了）、删、标签批量改写之后，在同一个写事务里重写那几行（syncInTx / dropInTx）。
// 查询（search）：
//   - q 按空白拆成词（最多 5 个，AND）。每个词 ≥ 3 个字符（码点）且有 FTS 表 → 走 trigram 索引（短语匹配 = 子串，不区分大小写，含非 ASCII）；
//     1–2 个字符的词 → LIKE（正文和附件文件名；先经 nweb_lower() 做 Unicode 小写），只扫最近 LIKE_SCAN_MAX 条 memo（动态 + 评论），
//     结果带 limited = true。长短词混在一起时：长词走索引取候选，短词在候选里再 LIKE 过滤（不封顶）。
//   - 命中可以在动态本身（正文 / 附件文件名）或它的评论里；结果一律以所属动态呈现、按动态去重。
//     可见性：动态按主列表的规则（acl.viewSql + 未归档 + 不是评论）；评论命中还要求这条评论本身看得到（同一条规则，评论没归档）。
//   - 可以和主列表的筛选（tag / visibility / has / from / to）、排序（sort）组合；游标同主列表（`0.<显示时间>.<id>`），不返回总数。

import { viewSql } from './acl.mjs';

export const SEARCH_MAX_TERMS = 5;
export const SEARCH_MAX_CHARS = 100;
export const FTS_MIN_CHARS = 3;
export const LIKE_SCAN_MAX = 5000;
export const MAX_COMMENT_HITS = 3;

const cps = (s) => [...s].length;
export const likeEscape = (s) => String(s).replace(/[\\%_]/g, (ch) => `\\${ch}`);

// q → 词表；不合法 → null。
export function parseTerms(q) {
  if (typeof q !== 'string') return null;
  const t = q.normalize('NFC').trim();
  if (!t || cps(t) > SEARCH_MAX_CHARS || /[\u0000-\u001f\u007f]/.test(t)) return null;
  const terms = [...new Set(t.split(/\s+/u).filter(Boolean))];
  if (terms.length > SEARCH_MAX_TERMS) return null;
  return terms;
}

// 高亮位置：text 里每个词出现的位置，[[start, end), …]，单位是 UTF-16 代码单元（= JS 字符串下标），按起点排好、合并重叠。
// 大小写不敏感（逐字符小写，小写后长度变了的字符保持原样，所以下标和原文一一对应）。
export function highlightRanges(text, terms, max = 20) {
  if (typeof text !== 'string' || !text) return [];
  const fold = (s) => { let o = ''; for (const ch of s) { const l = ch.toLowerCase(); o += l.length === ch.length ? l : ch; } return o; };
  const hay = fold(text);
  const out = [];
  for (const term of terms) {
    const needle = fold(term);
    if (!needle) continue;
    let i = hay.indexOf(needle);
    while (i >= 0 && out.length < 200) { out.push([i, i + needle.length]); i = hay.indexOf(needle, i + needle.length); }
  }
  out.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  for (const r of out) {
    const last = merged.at(-1);
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([...r]);
  }
  return merged.slice(0, max);
}

// 评论命中时给一段上下文（最多 SNIPPET_CHARS 个 UTF-16 单元），返回 { text, ranges }（ranges 相对这段文字）、开头 / 结尾被截时带省略号。
export const SNIPPET_CHARS = 120;
export function snippetAround(text, terms) {
  const all = highlightRanges(text, terms, 200);
  if (text.length <= SNIPPET_CHARS) return { text, ranges: all.slice(0, 20), cutStart: false, cutEnd: false };
  const first = all[0]?.[0] ?? 0;
  let start = Math.max(0, first - 30);
  if (start > 0 && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  let end = Math.min(text.length, start + SNIPPET_CHARS);
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1])) end--;
  const ranges = all.filter(([a, b]) => a >= start && b <= end).map(([a, b]) => [a - start, b - start]).slice(0, 20);
  return { text: text.slice(start, end), ranges, cutStart: start > 0, cutEnd: end < text.length };
}

export function createSearch({ db }) {
  const ftsOn = Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'nweb_memo_fts'`).get());
  // Unicode 小写（LIKE 只折叠 ASCII；0.26.2 注册了 memos_unicode_lower 做同样的事）。
  try { db.function('nweb_lower', { deterministic: true }, (s) => (typeof s === 'string' ? s.toLowerCase() : s)); } catch {}

  // 在调用方的写事务里重写这些 memo 的索引行（正文 + 附件文件名，从库里现读）。
  function syncInTx(ids) {
    if (!ftsOn || ids.length === 0) return;
    const del = db.prepare('DELETE FROM nweb_memo_fts WHERE rowid = ?');
    const ins = db.prepare(`INSERT INTO nweb_memo_fts (rowid, body, files)
                            SELECT m.id, m.content, coalesce((SELECT group_concat(a.filename, ' ') FROM attachment a WHERE a.memo_id = m.id), '')
                            FROM memo m WHERE m.id = ?`);
    for (const id of ids) { del.run(id); ins.run(id); }
  }
  function dropInTx(ids) {
    if (!ftsOn || ids.length === 0) return;
    db.prepare(`DELETE FROM nweb_memo_fts WHERE rowid IN (${ids.map(() => '?').join(',')})`).run(...ids);
  }

  // 命中的 memo（动态或评论）→ SQL 片段：`hit.id` 是命中的 memo.id。返回 { sql, args, engine, limited }。
  // viewer 的可见性在这里先过滤一遍「命中的那一行本身」（评论命中要求评论看得到）。
  // 短词的匹配条件（正文或附件文件名）：没有大小写的文字（汉字、假名…）直接 instr；纯 ASCII 用 SQLite 自带的 LIKE（ASCII 不区分大小写）；
  // 其他（带大小写的非 ASCII 字母）才调 nweb_lower()（JS 回调，最慢）。
  function likeOne(t) {
    if (t.toLowerCase() === t.toUpperCase()) {
      return { sql: `(instr(h.content, ?) > 0 OR EXISTS (SELECT 1 FROM attachment a WHERE a.memo_id = h.id AND instr(a.filename, ?) > 0))`, args: [t, t] };
    }
    if (/^[\x20-\x7e]+$/.test(t)) {
      const pat = `%${likeEscape(t)}%`;
      return { sql: `(h.content LIKE ? ESCAPE '\\' OR EXISTS (SELECT 1 FROM attachment a WHERE a.memo_id = h.id AND a.filename LIKE ? ESCAPE '\\'))`, args: [pat, pat] };
    }
    return { sql: `(instr(nweb_lower(h.content), nweb_lower(?)) > 0
                    OR EXISTS (SELECT 1 FROM attachment a WHERE a.memo_id = h.id AND instr(nweb_lower(a.filename), nweb_lower(?)) > 0))`, args: [t, t] };
  }

  // onlyIds：只在这些 memo.id 里找（给一页结果补命中明细用，不再全量跑一遍）。
  function hitSql(terms, viewer, { onlyIds = null } = {}) {
    const long = ftsOn ? terms.filter((t) => cps(t) >= FTS_MIN_CHARS) : [];
    const short = terms.filter((t) => !long.includes(t));
    const v = viewSql(viewer, 'h');
    const where = [v.sql, `h.row_status = 'NORMAL'`];
    const args = [...v.args];
    const only = onlyIds ? ` AND rowid IN (${onlyIds.map(() => '?').join(',') || 'NULL'})` : '';
    let from;
    let engine;
    let limited = false;
    if (long.length) {
      const match = long.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
      from = `(SELECT rowid AS id FROM nweb_memo_fts WHERE nweb_memo_fts MATCH ?${only}) f JOIN memo h ON h.id = f.id`;
      args.unshift(match, ...(onlyIds ?? []));
      engine = short.length ? 'mixed' : 'fts';
    } else if (onlyIds) {
      from = `(SELECT id FROM memo WHERE id IN (${onlyIds.map(() => '?').join(',') || 'NULL'})) f JOIN memo h ON h.id = f.id`;
      args.unshift(...onlyIds);
      engine = 'like';
    } else {
      from = `(SELECT id FROM memo ORDER BY id DESC LIMIT ${LIKE_SCAN_MAX}) f JOIN memo h ON h.id = f.id`;
      engine = 'like';
      limited = Boolean(db.prepare(`SELECT 1 FROM memo LIMIT 1 OFFSET ${LIKE_SCAN_MAX}`).get());
    }
    for (const t of short) { const l = likeOne(t); where.push(l.sql); args.push(...l.args); }
    return { sql: `SELECT h.id AS hit_id, coalesce(r.related_memo_id, h.id) AS post_id, r.related_memo_id IS NOT NULL AS is_comment
                   FROM ${from} LEFT JOIN memo_relation r ON r.memo_id = h.id AND r.type = 'COMMENT'
                   WHERE ${where.join(' AND ')}`, args, engine, limited };
  }

  return { ftsOn, syncInTx, dropInTx, hitSql };
}
