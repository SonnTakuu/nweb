// memo 表（动态和评论）。函数签名用 NWeb 的值：visibility private|workspace|public，ID 用 memo.uid；
// 库里的 PRIVATE/PROTECTED/PUBLIC、row_status、payload（protojson）都在这里互换。
//
// 列表（02 规格 F42、F38、F39，NWeb 改成游标分页）：
//   - 主列表排除评论：NOT EXISTS memo_relation(type='COMMENT', memo_id = 本条)；
//   - 排序：显示时间（实例设置 displayWithUpdateTime 打开时用 updated_ts，否则 created_ts），默认倒序，sort='asc' 时正序；
//     同一秒按 id 同方向；pinnedFirst 时置顶的在前；
//   - 游标：上一页最后一条的「置顶.时间.id」，不返回总数；
//   - 筛选（第二批，02 规格 §5.9）：tag（可多个，AND；层级前缀规则见 tagSql）、visibility（可多个，OR）、
//     has（link / task / code / todo / attachment，可多个，AND）、from / to（显示时间的 Unix 秒区间，[from, to)）。
//
// 评论（第二批，0.26.2 的存法，02 规格 §5.5）：评论是一行 memo + memo_relation(memo_id=评论, related_memo_id=动态, type='COMMENT')。
//   - 只有一层：评论不能再被评论；
//   - 可见范围：NWeb 新发的评论**继承所属动态的可见范围**，动态改可见范围时一起改（只改和动态旧值相同的评论，迁移来的、
//     自带不同可见范围的旧评论保持原样）；0.26.2 用评论者编辑器当时选的值（默认是用户的默认可见范围），会出现
//     「private 动态下的 public 评论」这种可以被匿名读到的情况；
//   - 时间顺序（created_ts ASC, id ASC）翻页；0.26.2 是 created_ts DESC 一次全给。

import { writeTx } from '../db.mjs';
import { VISIBILITY_TO_DB, VISIBILITY_FROM_DB, VISIBILITIES, encodeProto, decodeProto, newUid, nowSec, isoFromSec } from './codec.mjs';
import { rebuildPayload } from './payload.mjs';
import { viewSql, sameSideSql } from './acl.mjs';
import { findMentions } from '../mentions.mjs';
import { AppError } from '../errors.mjs';
import { presentLocation } from '../geo/location.mjs';

export const PAGE_SIZE = 20;
export const COMMENT_PAGE_SIZE = 20;
export const COMMENT_COUNT_CAP = 99;
export const MAX_TAG_LIST = 1000;
const CURSOR = /^([01])\.(\d{1,12})\.(\d{1,15})$/;
export const isValidCursor = (c) => CURSOR.test(c);
export const COMMENT_CURSOR = /^(\d{1,12})\.(\d{1,15})$/;
// pinned / location 是第三批加的（0.26.2 前端 useMemoFilters 的 pinned 筛选；用户地图 F29 要「有位置的动态」）。
export const HAS_FILTERS = Object.freeze(['link', 'task', 'code', 'todo', 'attachment', 'pinned', 'location']);

const COLS = `m.id, m.uid, m.creator_id, m.created_ts, m.updated_ts, m.row_status, m.content, m.visibility, m.pinned, m.payload,
              u.username AS author_username, u.nickname AS author_nickname, u.avatar_url AS author_avatar,
              (SELECT media_order_json FROM nweb_post_coedit WHERE post_uid = m.uid) AS media_order_json,
              (SELECT draft FROM nweb_post_coedit WHERE post_uid = m.uid) AS draft,
              (SELECT unavailable_attachments_json FROM nweb_post_coedit WHERE post_uid = m.uid) AS unavailable_attachments_json`;
const SELECT = `SELECT ${COLS} FROM memo m LEFT JOIN user u ON u.id = m.creator_id`;
const NOT_COMMENT = `NOT EXISTS (SELECT 1 FROM memo_relation r WHERE r.memo_id = m.id AND r.type = 'COMMENT')`;
// 草稿不进入普通公开/家族列表；作者和当前启用的参与者可以看见。普通动态不增加额外条件。
function draftViewSql(viewer, alias = 'm') {
  const a = alias;
  const hidden = `NOT EXISTS (SELECT 1 FROM nweb_post_coedit d WHERE d.post_uid = ${a}.uid AND d.draft = 1)`;
  if (!viewer) return { sql: `(${hidden})`, args: [] };
  const participant = `EXISTS (
      SELECT 1 FROM nweb_post_coedit d JOIN user pu ON pu.id = ?
      WHERE d.post_uid = ${a}.uid
        AND d.participants_json IS NOT NULL
        AND pu.row_status = 'NORMAL' AND pu.role IN ('USER', 'ADMIN', 'HOST')
        AND EXISTS (SELECT 1 FROM json_each(d.participants_json) j WHERE CAST(j.value AS INTEGER) = ?)
    )`;
  return {
    sql: `(${hidden} OR ${a}.creator_id = ? OR ${participant})`,
    args: [viewer.userId, viewer.userId, viewer.userId],
  };
}
function participantViewSql(viewer, alias = 'm') {
  if (!viewer) return { sql: '0', args: [] };
  const a = alias;
  return {
    sql: `EXISTS (
      SELECT 1 FROM nweb_post_coedit d JOIN user pu ON pu.id = ?
      WHERE d.post_uid = ${a}.uid AND d.participants_json IS NOT NULL
        AND pu.row_status = 'NORMAL' AND pu.role IN ('USER', 'ADMIN', 'HOST')
        AND EXISTS (SELECT 1 FROM json_each(d.participants_json) j WHERE CAST(j.value AS INTEGER) = ?)
    )`,
    args: [viewer.userId, viewer.userId],
  };
}
function visiblePostSql(viewer, alias = 'm') {
  const base = viewSql(viewer, alias);
  const participant = participantViewSql(viewer, alias);
  const side = sameSideSql(viewer, `${alias}.creator_id`);
  return { sql: `(${base.sql} OR (${participant.sql} AND ${side.sql}))`, args: [...base.args, ...participant.args, ...side.args] };
}
// payload 是迁移来的旧数据时可能是坏 JSON：json_each / json_extract 遇到坏 JSON 会让整条 SQL 失败，先换成 '{}'。
const PJ = `(CASE WHEN json_valid(m.payload) THEN m.payload ELSE '{}' END)`;
const HAS_SQL = {
  link: `json_extract(${PJ}, '$.property.hasLink') = 1`,
  task: `json_extract(${PJ}, '$.property.hasTaskList') = 1`,
  code: `json_extract(${PJ}, '$.property.hasCode') = 1`,
  todo: `json_extract(${PJ}, '$.property.hasIncompleteTasks') = 1`,
  attachment: `EXISTS (SELECT 1 FROM attachment a WHERE a.memo_id = m.id)`,
  pinned: `m.pinned = 1`,
  location: `json_type(${PJ}, '$.location') = 'object'`,
};

// 按标签筛选（0.26.2 plugin/filter/render.go renderTagInList，SQLite 方言）：
//   0.26.2 = payload 的 tags 文本 LIKE '%"x"%' OR LIKE '%"x/%' —— 命中标签 x 本身和它下面的层级子标签 x/…；
//   LIKE 对 ASCII 不区分大小写，所以 `tag in ["book"]` 也命中 Book、BOOK/x（非 ASCII 区分大小写）。
// NWeb 保留这两点（自身 + 「x/」开头的子标签；ASCII 不区分大小写，SQLite 的 lower() 也只折叠 ASCII），
// 但逐个标签精确比较（json_each），修掉 LIKE 的副作用：`_` `%` 不再是通配符（`a_b` 不会命中 `aXb`），
// 也不会因为标签 "x" 恰好出现在别的 JSON 位置而误中。父标签不会被子标签反向命中：tag=a/b 不命中只有 a 的动态。
function tagSql(tag) {
  return {
    sql: `EXISTS (SELECT 1 FROM json_each(${PJ}, '$.tags') j WHERE typeof(j.value) = 'text'
            AND (lower(j.value) = lower(?) OR lower(substr(j.value, 1, ?)) = lower(?)))`,
    args: [tag, [...tag].length + 1, `${tag}/`],
  };
}

export function createMemos({ db, instance, attachments, reactions, inbox, users, locations, search, relations, mediaRefs = null, coedit = null, soraPreference = null }) {
  const sortColOf = (rel) => (rel.displayWithUpdateTime ? 'updated_ts' : 'created_ts');
  const sortCol = () => sortColOf(instance.memoRelated());
  // 变更通知（第四批，webhook 用）：hooks.changed({ event: 'created'|'updated'|'deleted', post, parentUid })，在写事务提交之后调；
  // 删除时 post 是删之前的快照。通知方出错不影响请求（这里吞掉）。
  const hooks = { changed: () => {}, withPostVideos: write => write(() => {}) };
  function emit(event, post, parentUid = null) {
    if (!post || post._row.draft === 1 || (parentUid && coedit.config(parentUid).draft)) return;
    try { hooks.changed({ event, post, parentUid }); } catch {}
  }
  const parentUidOf = (row) => parentRowOf(row.id)?.uid ?? null;

  // 库里的一行 → NWeb 的 post（附件另外补）。_row 留给权限判断用，响应前去掉。col 是显示时间用的列。
  // location 默认按「读者不是作者」的口径给（坐标被隐藏时是 null），作者本人由路由层用 _location 重新生成（geo/location.mjs）。
  // 0.6.11：附件的拍摄位置和按引用附的图库媒体——有值才有键（没有的动态形状和以前完全一样）。
  const geoOf = (a) => ({
    ...(a.lat !== null && a.lat !== undefined && a.lng !== null && a.lng !== undefined ? { lat: a.lat, lng: a.lng } : {}),
    ...(a.taken_at ? { takenAt: new Date(a.taken_at).toISOString() } : {}),
  });
  function view(r, atts, col, locExtra = null, refs = null) {
    const payload = decodeProto('MemoPayload', r.payload);
    const display = col === 'updated_ts' ? r.updated_ts : r.created_ts;
    const post = {
      id: r.uid,
      mediaOrder: JSON.parse(r.media_order_json ?? '[]'),
      content: r.content,
      authorId: r.creator_id,
      author: { id: r.creator_id, username: r.author_username ?? null, displayName: r.author_nickname || r.author_username || null, avatarUrl: r.author_avatar || '' },
      visibility: VISIBILITY_FROM_DB[r.visibility] ?? 'private',
      pinned: r.pinned === 1,
      archived: r.row_status === 'ARCHIVED',
      createdAt: isoFromSec(r.created_ts),
      updatedAt: isoFromSec(r.updated_ts),
      displayTime: isoFromSec(display),
      tags: payload.tags,
      property: payload.property ?? { hasLink: false, hasTaskList: false, hasCode: false, hasIncompleteTasks: false },
      location: presentLocation(payload.location, locExtra, false),
      attachments: atts.map((a) => ({ id: a.uid, addedBy: a.creator_id, type: a.type, filename: a.filename, size: a.size, width: a.width ?? null, height: a.height ?? null,
        ...(a.storage_type === 'EXTERNAL' ? { external: a.reference } : {}), ...geoOf(a) })),
    };
    const unavailable = JSON.parse(r.unavailable_attachments_json ?? '[]');
    if (unavailable.length) post.unavailableAttachments = unavailable;
    if (refs?.length) {
      post.libraryMedia = refs.map((x) => ({ refId: x.id, addedBy: x.added_by ?? r.creator_id, source: 'library', provider: x.provider,
        id: x.pending ? undefined : x.item_id, ...(x.pending ? { pending: x.pending, previewAttachmentId: x.previewAttachmentId } : {}),
        type: x.type, width: x.width ?? null, height: x.height ?? null, ...geoOf(x) }));
    }
    Object.defineProperty(post, '_row', { value: r, enumerable: false });
    Object.defineProperty(post, '_location', { value: { payload: payload.location, extra: locExtra }, enumerable: false });
    return post;
  }

  // 一批行 → post，附件一次查完（不按条查）。
  function withAttachments(rows, col = sortCol()) {
    const map = attachments.forMemos(rows.map((r) => r.id));
    const locs = locations.forMemos(rows.map((r) => r.id));
    const refs = mediaRefs ? mediaRefs.forMemos(rows.map((r) => r.id)) : new Map();
    return rows.map((r) => view(r, map.get(r.id) ?? [], col, locs.get(r.id) ?? null, refs.get(r.id) ?? null));
  }

  const getRow = (uid) => db.prepare(`${SELECT} WHERE m.uid = ?`).get(uid) ?? null;
  const getRowById = (id) => db.prepare(`${SELECT} WHERE m.id = ?`).get(id) ?? null;
  function get(uid) {
    const r = getRow(uid);
    return r ? withAttachments([r])[0] : null;
  }
  // 这条 memo 是评论时返回所属动态的行，否则 null。
  const parentRowOf = (memoId) => db.prepare(`SELECT ${COLS} FROM memo_relation r JOIN memo m ON m.id = r.related_memo_id
                                               LEFT JOIN user u ON u.id = m.creator_id
                                               WHERE r.memo_id = ? AND r.type = 'COMMENT' LIMIT 1`).get(memoId) ?? null;
  // 取一条 memo 和（如果它是评论）所属动态：{ row, parent } 或 null。
  function access(uid) {
    const row = getRow(uid);
    return row ? { row, parent: parentRowOf(row.id) } : null;
  }

  // 筛选条件 → SQL。filters 已经校验过（路由层）：tags[]、visibilities[]（NWeb 值）、has[]、from、to（Unix 秒）。
  function filterSql(filters, col, where, args) {
    if (!filters) return;
    for (const t of filters.tags ?? []) {
      const s = tagSql(t);
      where.push(s.sql);
      args.push(...s.args);
    }
    if (filters.visibilities?.length) {
      where.push(`m.visibility IN (${filters.visibilities.map(() => '?').join(',')})`);
      args.push(...filters.visibilities.map((v) => VISIBILITY_TO_DB[v]));
    }
    for (const h of filters.has ?? []) where.push(HAS_SQL[h]);
    // creator（第三批，用户主页 F43 / 引用对话框 F60）：只看这个用户的；可见性照常由 viewSql 管（别人的 private 本来就看不到）。
    if (filters.creator !== undefined) { where.push('m.creator_id = ?'); args.push(filters.creator); }
    // journalUser：个人手记还要包含本人参与过、后来已经发布的共同动态；共同草稿仍受
    // draftViewSql 与 coedit ACL 约束，不能借此读到别人的私人草稿。
    if (filters.journalUser !== undefined) {
      where.push(`(m.creator_id = ? OR EXISTS (
        SELECT 1 FROM nweb_post_coedit jd
        WHERE jd.post_uid = m.uid AND EXISTS (SELECT 1 FROM json_each(jd.participants_json) jp WHERE CAST(jp.value AS INTEGER) = ?)
      ))`);
      args.push(filters.journalUser, filters.journalUser);
    }
    if (filters.from !== undefined) { where.push(`m.${col} >= ?`); args.push(filters.from); }
    if (filters.to !== undefined) { where.push(`m.${col} < ?`); args.push(filters.to); }
  }

  // tab：latest（全部可见的、未归档的）| archived（只有自己的归档，修 §4.1-7）| public（未登录也能看的）。
  function list({ viewer, tab = 'latest', cursor = '', pinnedFirst = false, limit = PAGE_SIZE, filters = null, sort = 'desc' }) {
    const col = sortCol();
    const where = [NOT_COMMENT];
    const args = [];
    if (tab === 'archived') {
      where.push(`m.creator_id = ? AND m.row_status = 'ARCHIVED'`);
      args.push(viewer.userId);
    } else {
      const v = tab === 'public' ? viewSql(null) : visiblePostSql(viewer);
      const draft = draftViewSql(tab === 'public' ? null : viewer);
      where.push(v.sql, `m.row_status = 'NORMAL'`, draft.sql);
      if (tab === 'latest') {
        // 自动草稿只在动态页顶部露一次；收卡后也不能以另一条普通动态重新出现。
        where.push(`NOT EXISTS (SELECT 1 FROM nweb_candidate c JOIN nweb_post_coedit d
          ON d.post_uid=c.draft_post_id WHERE c.draft_post_id=m.uid AND d.draft=1)`);
      }
      args.push(...v.args, ...draft.args);
    }
    filterSql(filters, col, where, args);
    const asc = sort === 'asc';
    const cmp = asc ? '>' : '<';
    const m = cursor ? CURSOR.exec(cursor) : null;
    if (m) {
      const [p, ts, id] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const timeCond = `(m.${col} ${cmp} ? OR (m.${col} = ? AND m.id ${cmp} ?))`;
      if (pinnedFirst) {
        where.push(`(m.pinned < ? OR (m.pinned = ? AND ${timeCond}))`);
        args.push(p, p, ts, ts, id);
      } else {
        where.push(timeCond);
        args.push(ts, ts, id);
      }
    }
    const dir = asc ? 'ASC' : 'DESC';
    const order = `${pinnedFirst ? 'm.pinned DESC, ' : ''}m.${col} ${dir}, m.id ${dir}`;
    const rows = db.prepare(`${SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`).all(...args, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return {
      items: withAttachments(page, col),
      nextCursor: rows.length > limit ? `${last.pinned}.${last[col]}.${last.id}` : null,
    };
  }

  function journalMemories({ viewer, before, seed }) {
    const col = sortCol();
    const v = visiblePostSql(viewer);
    const draft = draftViewSql(null);
    // Rotate the visible history by one slot per visit. Only hydrate the six selected posts.
    const rows = db.prepare(`WITH memories AS (
      SELECT m.id, (ROW_NUMBER() OVER (ORDER BY m.${col} DESC, m.id DESC) - 1
        + COUNT(*) OVER () - (? % COUNT(*) OVER ())) % COUNT(*) OVER () AS slot
      FROM memo m
      WHERE ${NOT_COMMENT} AND ${v.sql} AND ${draft.sql} AND m.row_status = 'NORMAL' AND m.${col} < ?
      ORDER BY slot LIMIT 6
    ) ${SELECT} JOIN memories ON memories.id = m.id ORDER BY memories.slot`)
      .all(seed, ...v.args, ...draft.args, before);
    return withAttachments(rows, col);
  }

  // 按 uid 取多条（收藏页），保持 uids 的顺序；看不到的、不存在的、评论跳过。
  function listByUids(uids, viewer) {
    if (uids.length === 0) return [];
    const v = visiblePostSql(viewer);
    const draft = draftViewSql(viewer);
    const marks = uids.map(() => '?').join(',');
    const rows = db.prepare(`${SELECT} WHERE m.uid IN (${marks}) AND ${v.sql} AND ${draft.sql} AND ${NOT_COMMENT}`).all(...uids, ...v.args, ...draft.args);
    const byUid = new Map(withAttachments(rows).map((p) => [p.id, p]));
    return uids.map((u) => byUid.get(u)).filter(Boolean);
  }

  // 回忆补充只读「已经发布、当前 viewer 看得到」的图库照片引用。
  // 这里按日期和来源查索引表，不能让路由扫描全部动态再逐条回源；草稿始终
  // 用匿名 draft 条件排除，即使作者或参与者本人能在动态页看到草稿也不进回忆。
  function memoryMediaRefs({ viewer, provider = 'immich', serverId, date, limit = 500 } = {}) {
    if (!viewer || typeof provider !== 'string' || !provider || typeof serverId !== 'string' || !serverId
      || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const start = Date.parse(`${date}T00:00:00.000Z`);
    if (!Number.isFinite(start) || new Date(start).toISOString().slice(0, 10) !== date) return [];
    const end = start + 24 * 3600_000;
    const size = Number.isSafeInteger(limit) ? Math.max(1, Math.min(limit, 5000)) : 500;
    const v = visiblePostSql(viewer, 'm');
    const draft = draftViewSql(null, 'm');
    const rows = db.prepare(`SELECT r.id AS ref_id, m.uid AS post_uid, m.creator_id AS author_id,
                                    r.item_id, r.provider, r.server_id, r.type, r.width, r.height, r.taken_at
                             FROM nweb_post_media_ref r JOIN memo m ON m.id = r.memo_id
                             WHERE r.provider = ? AND r.server_id = ? AND r.type = 'photo'
                               AND r.taken_at >= ? AND r.taken_at < ?
                               AND m.row_status = 'NORMAL' AND ${NOT_COMMENT}
                               AND ${v.sql} AND ${draft.sql}
                             ORDER BY r.taken_at DESC, m.id DESC, r.position ASC LIMIT ?`)
      .all(provider, serverId, start, end, ...v.args, ...draft.args, size);
    return rows.map((row) => ({
      refId: row.ref_id, postId: row.post_uid, authorId: row.author_id,
      itemId: row.item_id, provider: row.provider, serverId: row.server_id,
      type: row.type, width: row.width ?? null, height: row.height ?? null,
      takenAt: row.taken_at === null ? null : new Date(row.taken_at).toISOString(),
    }));
  }

  // 标签页：当前用户在主列表里看得到的动态（未归档、不含评论）的全部标签和使用次数。
  // 次数 = 带这个标签（精确，区分大小写）的动态条数，和 0.26.2 GetUserStats.tagCount 同义（层级标签不向上累加，前端建树时自己加）。
  // 一条 GROUP BY 聚合；要扫一遍可见动态的 payload（家庭规模几万条以内是几十毫秒），所以给精确次数而不是封顶值：封顶省不下这次扫描。
  // sort：count（次数多的在前，默认）| recent（最近用过的在前）| name。最多 MAX_TAG_LIST 个，超了 truncated = true。
  function tagList({ viewer, sort = 'count' }) {
    const col = sortCol();
    const v = visiblePostSql(viewer);
    const order = sort === 'recent' ? 'last DESC, tag ASC' : sort === 'name' ? 'tag ASC' : 'n DESC, tag ASC';
    const rows = db.prepare(`SELECT j.value AS tag, count(*) AS n, max(m.${col}) AS last
                             FROM memo m, json_each(${PJ}, '$.tags') j
                             WHERE typeof(j.value) = 'text' AND m.row_status = 'NORMAL' AND ${v.sql} AND ${NOT_COMMENT}
                             GROUP BY j.value ORDER BY ${order} LIMIT ?`).all(...v.args, MAX_TAG_LIST + 1);
    return {
      items: rows.slice(0, MAX_TAG_LIST).map((r) => ({ tag: r.tag, count: r.n, lastUsedAt: isoFromSec(r.last) })),
      truncated: rows.length > MAX_TAG_LIST,
    };
  }

  // 正文长度上限（实例设置 MEMO_RELATED.contentLengthLimit，按 UTF-8 字节）和可见范围（disallowPublicVisibility）。动态和评论共用。
  function checkContent(content, visibility) {
    if (typeof content !== 'string') throw new AppError(400, 'bad_request', '正文格式不对');
    const rel = instance.memoRelated();
    if (Buffer.byteLength(content, 'utf8') > rel.contentLengthLimit) {
      throw new AppError(400, 'content_too_long', `正文太长了：最多 ${rel.contentLengthLimit} 字节（UTF-8，一个汉字约 3 字节）`);
    }
    if (visibility !== undefined) {
      if (!VISIBILITIES.includes(visibility)) throw new AppError(400, 'bad_visibility', '可见范围只能是 private、workspace 或 public');
      if (visibility === 'public' && rel.disallowPublicVisibility) throw new AppError(400, 'public_disallowed', '管理员关闭了「公开」可见范围');
    }
  }

  // ---- @ 提醒 → 收件箱（NWeb 扩展）----
  // 文字里 @ 到的、启用中的、看得到这条（评论要连动态一起看得到）的用户，去掉写的人自己和 exclude 里的。
  function mentionTargets(text, memoRow, parentRow, writerId, exclude = []) {
    const names = findMentions(text);
    if (names.length === 0) return [];
    const iso = users.isolatedIds();
    return users.findActiveByUsernames(names)
      .filter((u) => u.id !== writerId && !exclude.includes(u.id))
      .filter((u) => coedit.canViewMemo(memoRow, parentRow, { userId: u.id, isAdmin: u.role === 'admin', isoIds: iso }));
  }

  // 插一行 memo（动态或评论），返回新行的 id。location：geo/location.mjs parseLocationInput 的结果或 null（评论没有位置）。
  function insertMemoInTx({ uid, creatorId, content, visibility, t, location = null, createdTs = t, updatedTs = t }) {
    const payload = encodeProto('MemoPayload', rebuildPayload(location ? { location: location.payload } : {}, content));
    const r = db.prepare(`INSERT INTO memo (uid, creator_id, created_ts, updated_ts, row_status, content, visibility, pinned, payload)
                          VALUES (?, ?, ?, ?, 'NORMAL', ?, ?, 0, ?)`).run(uid, creatorId, createdTs, updatedTs, content, VISIBILITY_TO_DB[visibility], payload);
    return Number(r.lastInsertRowid);
  }

  // 发动态：同一个事务里插 memo、绑附件、写 @ 提醒（收件箱）。payload 在插入前算好（§5.4）。
  // 返回 post；post._mentioned = 收到 @ 提醒（收件箱）的用户 id。
  // location：位置（parseLocationInput 的结果）或 null。payload.location 写 0.26.2 的三个字段，附加信息写 nweb_memo_location。
  // references（第三批）：引用的动态（relations.resolveReferences 的结果：memo.id 列表）或 null。
  // displayTime（第四批，F09）：自定义显示时间（Unix 秒，路由层已校验范围）。照 0.26.2 CreateMemo：
  //   displayWithUpdateTime 打开时写进 updated_ts，否则写进 created_ts（显示时间不单独存一列）。
  // 与 create 相同的落库步骤，但调用方已经持有 writeTx（候选生成要把
  // 「候选行 + 共同草稿」作为一个事务提交）。不会 emit，也不再开嵌套事务。
  function createInTx({ creatorId, content, visibility, attachmentIds = [], location = null, references = null, displayTime = null, libraryMedia = null, draft = false, participants = null, mediaOrder = null }) {
    if (draft) visibility = 'private';
    checkContent(content, visibility);
    const uid = newUid();
    const t = nowSec();
    const byUpdate = sortCol() === 'updated_ts';
    const id = insertMemoInTx({ uid, creatorId, content, visibility, t, location,
      createdTs: displayTime !== null && !byUpdate ? displayTime : t, updatedTs: displayTime !== null && byUpdate ? displayTime : t });
    if (location) locations.upsertInTx(id, location.extra, t);
    if (attachmentIds.length) attachments.bindInTx(id, attachmentIds, creatorId);
    if (references) relations.setReferencesInTx(id, references);
    if (libraryMedia?.length && mediaRefs) mediaRefs.setInTx(id, libraryMedia, t);
    if (mediaOrder && coedit) coedit.setMediaOrderInTx(uid, mediaOrder);
    coedit?.recordInTx(get(uid), creatorId, '发布', false);
    if (coedit) {
      if (draft === true) coedit.setDraftInTx(uid, true);
      // 草稿不自动加人（加了草稿就对所有人可见）；发布草稿时再加（见 update）。
      const editors = participants ?? (draft ? [] : coedit.autoParticipantsFor(creatorId, visibility));
      if (editors.length) coedit.setParticipantsInTx(uid, editors);
    }
    search.syncInTx([id]);
    const targets = mentionTargets(content, getRowById(id), null, creatorId);
    for (const u of targets) inbox.insertInTx({ senderId: creatorId, receiverId: u.id, type: 'MEMO_MENTION', memoId: id, t });
    return { uid, mentioned: targets.map((u) => u.id) };
  }

  function create(args) {
    const { mentioned, uid } = hooks.withPostVideos(place => writeTx(db, () => {
      const saved = createInTx(args);
      if (!args.draft && args.attachmentIds?.length) place(getRow(saved.uid).id, args.attachmentIds);
      return saved;
    }));
    const post = get(uid);
    Object.defineProperty(post, '_mentioned', { value: mentioned, enumerable: false });
    emit('created', post);
    return post;
  }

  // 改正文 / 可见范围 / 附件（动态和评论都用；评论不改可见范围）。改正文时重算 tags、property（保留 location），
  // 并把 updated_ts 设成现在（Memos 存储层不自动改 updated_ts，§4.1-12）。改正文不重新发 @ 提醒（只在发的时候提醒一次）。
  // 动态改可见范围时，和动态旧可见范围相同的评论一起改（见文件头）。
  // location：undefined = 不改；null = 清除（payload.location 和附表行都删）；对象 = 整体替换（parseLocationInput 的结果）。
  // references（第三批）：undefined = 不改；数组（memo.id，已校验）= 整体替换本条的 REFERENCE 关系。
  // displayTime（第四批，F09）：undefined = 不改；Unix 秒 = 改显示时间（0.26.2 UpdateMemo 的 display_time：按 displayWithUpdateTime
  // 写 updated_ts 或 created_ts）。只改显示时间时不动 updated_ts（除非显示时间就是 updated_ts）。
  function update(uid, { content, visibility, attachmentIds, location, references, displayTime, libraryMedia }, { editorId, baseRev, summary, restoreOwners, unavailableAttachments, draft, mediaOrder } = {}) {
    const cur = getRow(uid);
    if (!cur) throw new AppError(404, 'not_found', '这条动态不存在，或者你看不到它');
    // 只有明确发布草稿时，才可以把正文和媒体的可见范围放开。
    if ((draft ?? Boolean(cur.draft)) && visibility !== undefined && visibility !== 'private') {
      throw new AppError(400, 'bad_draft', '先发布草稿，再让其他人看。');
    }
    if (content !== undefined || visibility !== undefined) checkContent(content ?? cur.content, visibility);
    hooks.withPostVideos(place => writeTx(db, () => {
      const isPost = !parentRowOf(cur.id);
      if (isPost && coedit) {
        if (!coedit.rev(uid)) coedit.recordInTx(get(uid), cur.creator_id, '原始版本', false);
        coedit.checkBase(uid, baseRev, content, cur.content, false, editorId ?? cur.creator_id);
      }
      const publishingDraft = Boolean(cur.draft) && draft === false;
      const previous = isPost && attachmentIds?.length && !publishingDraft ? new Set(attachments.forMemos([cur.id]).get(cur.id)?.map(a => a.uid)) : null;
      const sets = [];
      const args = [];
      const t = nowSec();
      const contentChanged = content !== undefined && content !== cur.content;
      if (contentChanged || location !== undefined) {
        let payload = decodeProto('MemoPayload', cur.payload);
        if (location !== undefined) payload = { ...payload, location: location ? location.payload : null };
        if (contentChanged) {
          sets.push('content = ?');
          args.push(content);
          payload = rebuildPayload(payload, content);
        }
        sets.push('payload = ?');
        args.push(encodeProto('MemoPayload', payload));
      }
      if (location === null) locations.deleteInTx([cur.id]);
      else if (location) locations.upsertInTx(cur.id, location.extra, t);
      if (visibility !== undefined && VISIBILITY_TO_DB[visibility] !== cur.visibility) {
        sets.push('visibility = ?');
        args.push(VISIBILITY_TO_DB[visibility]);
        db.prepare(`UPDATE memo SET visibility = ? WHERE visibility = ? AND id IN
                      (SELECT memo_id FROM memo_relation WHERE related_memo_id = ? AND type = 'COMMENT')`)
          .run(VISIBILITY_TO_DB[visibility], cur.visibility, cur.id);
      }
      if (attachmentIds !== undefined) attachments.bindInTx(cur.id, attachmentIds, editorId ?? cur.creator_id, restoreOwners);
      if (references !== undefined) relations.setReferencesInTx(cur.id, references);
      if (libraryMedia !== undefined && mediaRefs) mediaRefs.setInTx(cur.id, libraryMedia, t);
      if (mediaOrder !== undefined && coedit) coedit.setMediaOrderInTx(uid, mediaOrder);
      const byUpdate = sortCol() === 'updated_ts';
      const edited = sets.length > 0 || attachmentIds !== undefined || libraryMedia !== undefined;
      if (displayTime !== undefined && !byUpdate) { sets.push('created_ts = ?'); args.push(displayTime); }
      if (displayTime !== undefined && byUpdate) { sets.push('updated_ts = ?'); args.push(displayTime); } else if (edited) { sets.push('updated_ts = ?'); args.push(t); }
      if (sets.length) db.prepare(`UPDATE memo SET ${sets.join(', ')} WHERE id = ?`).run(...args, cur.id);
      if (contentChanged || attachmentIds !== undefined) search.syncInTx([cur.id]);
      if (isPost && coedit) {
        if (draft !== undefined) coedit.setDraftInTx(uid, draft);
        if (cur.draft === 1 && draft === false) {
          const auto = coedit.autoParticipantsFor(cur.creator_id, get(uid).visibility);
          if (auto.length) coedit.setParticipantsInTx(uid, [...new Set([...coedit.config(uid).participants, ...auto])]);
        }
        if (cur.draft === 1 && draft === false) soraPreference?.publishedInTx(uid, editorId ?? cur.creator_id);
        if (unavailableAttachments !== undefined) coedit.setUnavailableInTx(uid, unavailableAttachments);
        coedit.recordInTx(get(uid), editorId ?? cur.creator_id, summary);
      }
      if (isPost && !(draft ?? cur.draft) && (publishingDraft || attachmentIds?.length)) {
        const ids = attachmentIds ?? (attachments.forMemos([cur.id]).get(cur.id) ?? []).map(a => a.uid);
        place(cur.id, previous ? ids.filter(id => !previous.has(id)) : ids);
      }
    }));
    const post = get(uid);
    emit('updated', post, parentUidOf(cur));
    return post;
  }

  // Sora 写作在已经持有外层写事务时更新草稿正文。与 update() 的正文分支保持
  // 同一份 payload / 全文索引 / 共编版本语义，但不再开启嵌套事务，也不触发
  // 提交后的 webhook。调用者负责在同一个事务里记录自己的账本。
  function updateTextInTx(uid, content, { editorId, summary = 'Sora 改写' } = {}) {
    const cur = getRow(uid);
    if (!cur) throw new AppError(404, 'not_found', '这条动态不存在，或者你看不到它');
    checkContent(content, VISIBILITY_FROM_DB[cur.visibility]);
    const isPost = !parentRowOf(cur.id);
    if (isPost && coedit) {
      if (!coedit.rev(uid)) coedit.recordInTx(get(uid), cur.creator_id, '原始版本', false);
      coedit.checkBase(uid, coedit.rev(uid), content, cur.content, false, editorId ?? cur.creator_id);
    }
    const contentChanged = content !== cur.content;
    if (!contentChanged) return get(uid);
    const payload = encodeProto('MemoPayload', rebuildPayload(decodeProto('MemoPayload', cur.payload), content));
    const timestamp = nowSec();
    db.prepare('UPDATE memo SET content=?, payload=?, updated_ts=? WHERE id=?')
      .run(content, payload, timestamp, cur.id);
    search.syncInTx([cur.id]);
    if (isPost && coedit) coedit.recordInTx(get(uid), editorId ?? cur.creator_id, summary, false);
    return get(uid);
  }

  // 置顶、归档不改 updated_ts（Memos 同样不改；否则「按修改时间显示」时置顶一下就跑到最前面）。
  function setPinned(uid, pinned) {
    const changed = writeTx(db, () => db.prepare('UPDATE memo SET pinned = ? WHERE uid = ? AND pinned <> ?').run(pinned ? 1 : 0, uid, pinned ? 1 : 0).changes > 0);
    const post = get(uid);
    if (changed) emit('updated', post);
    return post;
  }
  function setArchived(uid, archived) {
    const st = archived ? 'ARCHIVED' : 'NORMAL';
    const changed = writeTx(db, () => db.prepare('UPDATE memo SET row_status = ? WHERE uid = ? AND row_status <> ?').run(st, uid, st).changes > 0);
    const post = get(uid);
    if (changed) emit('updated', post);
    return post;
  }

  // 在写事务里删一批 memo 的一切：两个方向的 memo_relation、附件行（含宽高附表）、reaction、收藏、引用它们的 activity / inbox、memo 行。
  // 返回要在提交后删的文件（原文件 + 缩略图缓存）。
  function purgeInTx(rows) {
    const ids = rows.map((r) => r.id);
    const uids = rows.map((r) => r.uid);
    const im = ids.map(() => '?').join(',');
    const um = uids.map(() => '?').join(',');
    db.prepare(`DELETE FROM memo_relation WHERE memo_id IN (${im}) OR related_memo_id IN (${im})`).run(...ids, ...ids);
    const files = attachments.deleteForMemosInTx(ids);
    mediaRefs?.deleteInTx(ids);
    reactions.deleteForUidsInTx(uids);
    db.prepare(`DELETE FROM nweb_post_fav WHERE memo_uid IN (${um})`).run(...uids);
    inbox.deleteForMemosInTx(ids);
    coedit?.deleteInTx(uids);
    locations.deleteInTx(ids);
    search.dropInTx(ids);
    db.prepare(`DELETE FROM memo WHERE id IN (${im})`).run(...ids);
    return files;
  }

  // 删动态（真删行，§1 F04 的级联顺序）：本条的评论 memo（每条连同它们的附件、reaction）、两个方向的 memo_relation、
  // 附件（含文件和缩略图缓存）、reaction（content_id='memos/<uid>'，0.26.2 不删会留孤儿）、所有人对它的收藏、
  // 引用它们的 activity / inbox（0.26.2 不删），最后删 memo 行。全部在一个事务里；文件在事务提交后删。
  // 删评论也走这里（评论下面没有评论，只删它自己）。
  function remove(uid) {
    const cur = getRow(uid);
    if (!cur) return false;
    const snapshot = get(uid);
    const parentUid = parentUidOf(cur);
    const files = writeTx(db, () => {
      const comments = db.prepare(`SELECT m.id, m.uid FROM memo_relation r JOIN memo m ON m.id = r.memo_id
                                   WHERE r.related_memo_id = ? AND r.type = 'COMMENT'`).all(cur.id);
      return purgeInTx([cur, ...comments]);
    });
    attachments.removeFiles(files);
    emit('deleted', snapshot, parentUid);
    return true;
  }

  // ---- 评论 ----

  // 发评论。post 是所属动态的行（调用方已检查能看、没归档、不是评论）。
  // 同一个事务里：插评论 memo（可见范围 = 动态的）、绑附件、写 memo_relation(COMMENT)、写收件箱：
  //   - 0.26.2 规则：评论不是 PRIVATE 且评论者不是动态作者 → 动态作者收到 MEMO_COMMENT；
  //   - NWeb 扩展：评论里 @ 到的、看得到这条的其他人收到 MEMO_MENTION；动态作者已经收到 MEMO_COMMENT 时不再收 MEMO_MENTION（每人一条）。
  // 返回 { comment, notified: { commentReceiver: id|null, mentioned: [id] } }。
  function createComment({ post, creatorId, content, attachmentIds = [] }) {
    const visibility = VISIBILITY_FROM_DB[post.visibility] ?? 'private';
    checkContent(content);
    const uid = newUid();
    const notified = writeTx(db, () => {
      const t = nowSec();
      const id = insertMemoInTx({ uid, creatorId, content, visibility, t });
      if (attachmentIds.length) attachments.bindInTx(id, attachmentIds, creatorId);
      db.prepare(`INSERT INTO memo_relation (memo_id, related_memo_id, type) VALUES (?, ?, 'COMMENT')`).run(id, post.id);
      search.syncInTx([id]);
      let commentReceiver = null;
      if (post.visibility !== 'PRIVATE' && creatorId !== post.creator_id) {
        inbox.insertInTx({ senderId: creatorId, receiverId: post.creator_id, type: 'MEMO_COMMENT', memoId: id, relatedMemoId: post.id, t });
        commentReceiver = post.creator_id;
      }
      const targets = mentionTargets(content, getRowById(id), post, creatorId, commentReceiver ? [commentReceiver] : []);
      for (const u of targets) inbox.insertInTx({ senderId: creatorId, receiverId: u.id, type: 'MEMO_MENTION', memoId: id, relatedMemoId: post.id, t });
      return { commentReceiver, mentioned: targets.map((u) => u.id) };
    });
    const comment = get(uid);
    emit('created', comment, post.uid);
    return { comment, notified };
  }

  // 一条动态的评论（时间顺序，游标「created_ts.id」，不返回总数）。只给 viewer 按同一条规则看得到的评论行。
  // order：'asc'（默认，旧的在前）/ 'desc'（新的在前，0.4.0）。游标是「上一页最后一条」的位置 created_ts.id，
  // asc 时取它之后（更新）的，desc 时取它之前（更旧）的；排序键 (created_ts, id) 全序，同一秒的按 id，翻页不重不漏。
  function listComments(postRow, viewer, { cursor = '', limit = COMMENT_PAGE_SIZE, order = 'asc' } = {}) {
    const desc = order === 'desc';
    const v = viewSql(viewer);
    const draft = draftViewSql(viewer, 'p');
    const where = [`r.related_memo_id = ?`, `r.type = 'COMMENT'`, v.sql, draft.sql];
    const args = [postRow.id, ...v.args, ...draft.args];
    const m = cursor ? COMMENT_CURSOR.exec(cursor) : null;
    if (m) {
      where.push(desc ? '(m.created_ts < ? OR (m.created_ts = ? AND m.id < ?))' : '(m.created_ts > ? OR (m.created_ts = ? AND m.id > ?))');
      args.push(Number(m[1]), Number(m[1]), Number(m[2]));
    }
    const rows = db.prepare(`SELECT ${COLS} FROM memo_relation r JOIN memo m ON m.id = r.memo_id
                             JOIN memo p ON p.id = r.related_memo_id LEFT JOIN user u ON u.id = m.creator_id
                             WHERE ${where.join(' AND ')} ORDER BY m.created_ts ${desc ? 'DESC' : 'ASC'}, m.id ${desc ? 'DESC' : 'ASC'} LIMIT ?`).all(...args, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    return { items: withAttachments(page, 'created_ts'), nextCursor: rows.length > limit ? `${last.created_ts}.${last.id}` : null };
  }

  // 一批动态各有多少条 viewer 看得到的评论：Map<memo.id, { count, more }>，count 最多 COMMENT_COUNT_CAP，
  // 超过时 more = true（前端显示「99+」）。每条动态的计数用带 LIMIT 的子查询（最多数到 100 就停），整批一条 SQL。
  function commentCounts(postIds, viewer) {
    const out = new Map();
    if (postIds.length === 0) return out;
    const v = viewSql(viewer, 'c');
    const draft = draftViewSql(viewer, 'p');
    const marks = postIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT p.id, (SELECT count(*) FROM (SELECT 1 FROM memo_relation r JOIN memo c ON c.id = r.memo_id
                                             WHERE r.related_memo_id = p.id AND r.type = 'COMMENT' AND ${v.sql} LIMIT ?)) AS n
                             FROM memo p WHERE ${draft.sql} AND p.id IN (${marks})`).all(...v.args, COMMENT_COUNT_CAP + 1, ...draft.args, ...postIds);
    for (const r of rows) out.set(r.id, { count: Math.min(r.n, COMMENT_COUNT_CAP), more: r.n > COMMENT_COUNT_CAP });
    return out;
  }

  // ---- 全文搜索（第三批，规则见 store/search.mjs 文件头）----
  // → { items: post[]（带不可枚举的 _hits: [{ hitId, isComment }]）, nextCursor, engine, limited }
  // viewer = null 时是匿名（只有公开、未归档的；评论命中也只看公开的）。
  function searchPosts({ viewer, terms, filters = null, cursor = '', sort = 'desc', limit = PAGE_SIZE }) {
    const col = sortCol();
    const h = search.hitSql(terms, viewer);
    const v = visiblePostSql(viewer);
    const draft = draftViewSql(viewer);
    const where = [NOT_COMMENT, v.sql, draft.sql, `m.row_status = 'NORMAL'`, `m.id IN (SELECT post_id FROM hits)`];
    const args = [...v.args, ...draft.args];
    filterSql(filters, col, where, args);
    const asc = sort === 'asc';
    const cmp = asc ? '>' : '<';
    const mc = cursor ? CURSOR.exec(cursor) : null;
    if (mc) {
      where.push(`(m.${col} ${cmp} ? OR (m.${col} = ? AND m.id ${cmp} ?))`);
      args.push(Number(mc[2]), Number(mc[2]), Number(mc[3]));
    }
    const dir = asc ? 'ASC' : 'DESC';
    const rows = db.prepare(`WITH hits AS (${h.sql}) ${SELECT} WHERE ${where.join(' AND ')} ORDER BY m.${col} ${dir}, m.id ${dir} LIMIT ?`)
      .all(...h.args, ...args, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const items = withAttachments(page, col);
    if (items.length) {
      // 命中明细只在这一页的动态和它们的评论里找（不再全量跑一遍）。
      const marks = page.map(() => '?').join(',');
      const ids = [...page.map((r) => r.id), ...db.prepare(`SELECT memo_id FROM memo_relation WHERE type = 'COMMENT' AND related_memo_id IN (${marks})`).all(...page.map((r) => r.id)).map((x) => x.memo_id)];
      const hp = search.hitSql(terms, viewer, { onlyIds: ids });
      const hits = db.prepare(`WITH hits AS (${hp.sql}) SELECT hit_id, post_id, is_comment FROM hits ORDER BY hit_id`).all(...hp.args);
      const byPost = new Map();
      for (const x of hits) {
        if (!byPost.has(x.post_id)) byPost.set(x.post_id, []);
        byPost.get(x.post_id).push({ hitId: x.hit_id, isComment: x.is_comment === 1 });
      }
      for (const p of items) Object.defineProperty(p, '_hits', { value: byPost.get(p._row.id) ?? [], enumerable: false });
    }
    return { items, nextCursor: rows.length > limit ? `0.${last[col]}.${last.id}` : null, engine: h.engine, limited: h.limited };
  }

  // 评论命中的那几行（正文、uid、附件文件名），一条 SQL。Map<memo.id, { uid, content, files: [{uid, filename}] }>。
  function hitDetails(ids) {
    const out = new Map();
    if (ids.length === 0) return out;
    const marks = ids.map(() => '?').join(',');
    for (const r of db.prepare(`SELECT id, uid, content FROM memo WHERE id IN (${marks})`).all(...ids)) out.set(r.id, { uid: r.uid, content: r.content, files: [] });
    for (const a of db.prepare(`SELECT uid, filename, memo_id FROM attachment WHERE memo_id IN (${marks}) ORDER BY updated_ts DESC, id ASC`).all(...ids)) {
      out.get(a.memo_id)?.files.push({ uid: a.uid, filename: a.filename });
    }
    return out;
  }

  // 一批 memo 的 id → uid、行（收件箱用：一条 SQL）。
  function rowsByIds(ids) {
    const uniq = [...new Set(ids)].filter((x) => Number.isInteger(x));
    if (uniq.length === 0) return new Map();
    const marks = uniq.map(() => '?').join(',');
    return new Map(db.prepare(`${SELECT} WHERE m.id IN (${marks})`).all(...uniq).map((r) => [r.id, r]));
  }

  return {
    hooks, checkContent, get, getRow, getRowById, parentRowOf, access, list, listByUids, memoryMediaRefs, tagList, create, createInTx, update, updateTextInTx, setPinned, setArchived, remove,
    createComment, listComments, commentCounts, rowsByIds, sortCol, searchPosts, hitDetails, withAttachments, filterSql, journalMemories,
  };
}
