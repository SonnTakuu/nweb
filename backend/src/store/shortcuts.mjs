// 快捷筛选（第三批；0.26.2 的 Shortcut：user_setting SHORTCUTS = {"shortcuts":[{"id","title","filter":"<CEL>"}]}）。
// 02 §8-Q8 定：NWeb 不保留 CEL，改成结构化条件，存 nweb_shortcut 表（迁移 v42）；迁移工具把 CEL 转成这里的形状留到以后。
//
// 条件 filter = 列表接口参数的子集，校验规则和列表接口（routes/posts.mjs parseListQuery）一致：
//   { tags?: string[]（最多 5 个，每个 1–100 字，前面的 # 去掉）, visibilities?: ('private'|'workspace'|'public')[],
//     has?: ('link'|'task'|'code'|'todo'|'attachment')[], from?: Unix 秒, to?: Unix 秒（from < to）,
//     sort?: 'desc'|'asc', pinnedFirst?: boolean, creator?: 用户 id, q?: 搜索词（同 /api/posts/search 的 q：1–100 字，最多 5 个词） }
// 存的时候规范化（去重、去空、省略默认值），读出来就是这个规范形状。不认识的键 → 400 bad_shortcut。
// 每人最多 MAX_SHORTCUTS 个；名称 1–64 字。只能管自己的（别人的 id 一律 404，管理员也一样，同 0.26.2「仅本人」）。

import { writeTx } from '../db.mjs';
import { newUid, nowSec, VISIBILITIES, isoFromSec, isValidUid } from './codec.mjs';
import { AppError } from '../errors.mjs';
import { HAS_FILTERS } from './memos.mjs';
import { parseTerms } from './search.mjs';

export const MAX_SHORTCUTS = 50;
export const MAX_SHORTCUT_TITLE = 64;
export const FILTER_KEYS = Object.freeze(['tags', 'visibilities', 'has', 'from', 'to', 'sort', 'pinnedFirst', 'q', 'creator']);
const MAX_FILTER_TAGS = 5;
const MAX_TAG_CHARS = 100;

const bad = (m) => new AppError(400, 'bad_shortcut', m);

export function normalizeFilter(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) throw bad('条件要是一个对象');
  const unknown = Object.keys(f).find((k) => !FILTER_KEYS.includes(k));
  if (unknown) throw bad(`条件里没有「${String(unknown).slice(0, 40)}」这一项`);
  const out = {};
  const list = (k, check, msg) => {
    if (f[k] === undefined || f[k] === null) return;
    if (!Array.isArray(f[k]) || !f[k].every((x) => typeof x === 'string')) throw bad(msg);
    const vals = [...new Set(f[k].map((x) => x.trim()).filter(Boolean))];
    if (!vals.every(check)) throw bad(msg);
    if (vals.length) out[k] = vals;
  };
  if (f.tags !== undefined && f.tags !== null) {
    if (!Array.isArray(f.tags) || !f.tags.every((x) => typeof x === 'string')) throw bad('标签要是文字数组');
    const tags = [...new Set(f.tags.map((t) => t.trim().replace(/^#/, '')).filter(Boolean))];
    if (tags.length > MAX_FILTER_TAGS) throw bad(`最多 ${MAX_FILTER_TAGS} 个标签`);
    if (tags.some((t) => [...t].length > MAX_TAG_CHARS || /[\u0000-\u001f\u007f]/.test(t))) throw bad('标签不对');
    if (tags.length) out.tags = tags;
  }
  list('visibilities', (v) => VISIBILITIES.includes(v), '可见范围只能是 private、workspace 或 public');
  list('has', (v) => HAS_FILTERS.includes(v), `has 只能是 ${HAS_FILTERS.join('、')}`);
  for (const k of ['from', 'to']) {
    if (f[k] === undefined || f[k] === null) continue;
    if (!Number.isSafeInteger(f[k]) || f[k] < 0) throw bad('时间要是 Unix 秒（整数）');
    out[k] = f[k];
  }
  if (out.from !== undefined && out.to !== undefined && out.from >= out.to) throw bad('from 要早于 to');
  if (f.sort !== undefined && f.sort !== null) {
    if (!['asc', 'desc'].includes(f.sort)) throw bad('sort 只能是 asc 或 desc');
    if (f.sort === 'asc') out.sort = 'asc';
  }
  if (f.pinnedFirst !== undefined && f.pinnedFirst !== null) {
    if (typeof f.pinnedFirst !== 'boolean') throw bad('pinnedFirst 只能是 true 或 false');
    if (f.pinnedFirst) out.pinnedFirst = true;
  }
  if (f.creator !== undefined && f.creator !== null) {
    if (!Number.isSafeInteger(f.creator) || f.creator < 1) throw bad('creator 要是用户 id');
    out.creator = f.creator;
  }
  if (f.q !== undefined && f.q !== null && f.q !== '') {
    if (!parseTerms(f.q)) throw bad('搜索词要是 1–100 个字、最多 5 个词');
    out.q = f.q.trim();
  }
  return out;
}

function cleanTitle(t) {
  if (typeof t !== 'string') throw bad('请给快捷筛选起个名字');
  const v = t.trim();
  if (!v || [...v].length > MAX_SHORTCUT_TITLE || /[\u0000-\u001f\u007f]/.test(v)) throw bad(`名字要是 1 到 ${MAX_SHORTCUT_TITLE} 个字`);
  return v;
}

export function createShortcuts({ db }) {
  const view = (r) => ({ id: r.uid, title: r.title, filter: JSON.parse(r.filter_json), position: r.position, createdAt: isoFromSec(r.created_ts), updatedAt: isoFromSec(r.updated_ts) });
  const rowOf = (userId, uid) => (isValidUid(uid) ? db.prepare('SELECT * FROM nweb_shortcut WHERE user_id = ? AND uid = ?').get(userId, uid) : null) ?? null;
  const notFound = () => new AppError(404, 'not_found', '没有这个快捷筛选');

  const list = (userId) => db.prepare('SELECT * FROM nweb_shortcut WHERE user_id = ? ORDER BY position, id').all(userId).map(view);
  function get(userId, uid) {
    const r = rowOf(userId, uid);
    if (!r) throw notFound();
    return view(r);
  }

  function create(userId, body) {
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => !['title', 'filter'].includes(k))) throw bad('请提交 {title, filter}');
    const title = cleanTitle(body.title);
    const filter = normalizeFilter(body.filter ?? {});
    const uid = newUid();
    writeTx(db, () => {
      const n = db.prepare('SELECT count(*) AS n, coalesce(max(position), -1) AS p FROM nweb_shortcut WHERE user_id = ?').get(userId);
      if (n.n >= MAX_SHORTCUTS) throw new AppError(409, 'shortcut_limit', `最多 ${MAX_SHORTCUTS} 个快捷筛选`);
      const t = nowSec();
      db.prepare('INSERT INTO nweb_shortcut (uid, user_id, title, filter_json, position, created_ts, updated_ts) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(uid, userId, title, JSON.stringify(filter), n.p + 1, t, t);
    });
    return get(userId, uid);
  }

  function update(userId, uid, body) {
    const r = rowOf(userId, uid);
    if (!r) throw notFound();
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length === 0 || Object.keys(body).some((k) => !['title', 'filter'].includes(k))) {
      throw bad('请提交要修改的 title 或 filter');
    }
    const title = body.title !== undefined ? cleanTitle(body.title) : r.title;
    const filter = body.filter !== undefined ? JSON.stringify(normalizeFilter(body.filter)) : r.filter_json;
    writeTx(db, () => db.prepare('UPDATE nweb_shortcut SET title = ?, filter_json = ?, updated_ts = ? WHERE id = ?').run(title, filter, nowSec(), r.id));
    return get(userId, uid);
  }

  function remove(userId, uid) {
    const r = rowOf(userId, uid);
    if (!r) throw notFound();
    writeTx(db, () => db.prepare('DELETE FROM nweb_shortcut WHERE id = ?').run(r.id));
    return true;
  }

  // 排序：ids = 自己全部快捷筛选的 id，按新顺序（必须一个不多一个不少）。
  function reorder(userId, ids) {
    const cur = db.prepare('SELECT id, uid FROM nweb_shortcut WHERE user_id = ?').all(userId);
    if (!Array.isArray(ids) || ids.length !== cur.length || new Set(ids).size !== ids.length || !ids.every((u) => cur.some((c) => c.uid === u))) {
      throw bad('ids 要是你全部快捷筛选的 id，每个正好一次');
    }
    writeTx(db, () => {
      const st = db.prepare('UPDATE nweb_shortcut SET position = ? WHERE user_id = ? AND uid = ?');
      ids.forEach((u, i) => st.run(i, userId, u));
    });
    return list(userId);
  }

  return { list, get, create, update, remove, reorder };
}
