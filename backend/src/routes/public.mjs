// 不需要登录的公开动态（产品决定 定：visibility = public 的动态不登录也能看；没有总开关）：
//   GET /api/public/posts?cursor=&tag=&has=&from=&to=&sort=   → { items, nextCursor }（只有 public 且未归档的；不返回总数）
//   GET /api/public/posts/:id       → { post }；:id 是评论时 → { post: <所属动态>, commentId }
//   GET /api/public/posts/:id/comments?cursor=&limit=&order=asc|desc → { items, nextCursor }（公开动态下公开的评论，默认时间顺序；desc 新的在前）
//   GET /api/public/posts/:id/reactions → { items: [{type, count}] }（只有数量，不列是谁点的）
//   GET /api/public/tags?sort=      → { items, truncated }（公开动态的标签）
//   GET /api/public/posts/search?q=… → 同登录版（只搜公开、未归档的动态和其下公开的评论；第三批）
//   GET /api/public/posts/stats?user=<id|用户名>&from=&to=&tz= → 同登录版（只数这个用户的公开动态；必须给 user；第三批）
//   详情的 post 多一个 relations（引用 / 被引用，只含公开的；第三批）
//   GET /api/public/users/:username → { user: { displayName, avatarUrl, description } }（只给有公开动态的用户；第三批）
//   GET /api/public/att/:id[?thumbnail=true]  附件内容 / 缩略图（只有挂在 public 且未归档动态上的；Range 同登录接口）
// 返回的字段只有必要的：作者只给用户名（进用户主页 /api/public/users/:username 用）、显示名和头像（0.6.3 加用户名；不给用户 ID、邮箱、角色）；
// 没有收藏状态、权限标记。
// 位置（06-定位.md §6.7）：公开动态的位置匿名也看得到——地名、分类、地址；坐标被作者隐藏（coordsHidden）时 latitude / longitude / sourceId 是 null。
// workspace / private / 已归档 / 不存在 一律 404（不暴露存在性）。
// 带了登录 Cookie 也按匿名处理（这组接口只给未登录页面用）。
// 限速：每来源公开图片（含缩略图）600 次/分钟，其余 120 次/分钟，超了 429 rate_limited。

import { Hono } from 'hono';
import { apiError, AppError } from '../errors.mjs';
import { isValidUid } from '../store/codec.mjs';
import { isValidCursor, COMMENT_CURSOR, COMMENT_PAGE_SIZE } from '../store/memos.mjs';
import { canViewMemo } from '../store/acl.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { serveAttachment } from './files.mjs';
import { attachmentView, withLibraryUrls, parseListQuery, searchQuery, buildMatches, statsResponse, relationsView } from './posts.mjs';
import { presentLocation } from '../geo/location.mjs';
import { publicUserView } from './users.mjs';

export const PUBLIC_LIMIT_PER_MIN = 120;

const pubAtt = (a) => {
  const { addedBy, ...view } = attachmentView(a, '/api/public/att/');
  return view;
};
// 公开接口里的作者（0.6.3）：{ username, displayName, avatarUrl }——用户名是进用户主页的最小标识；不给 id、邮箱、角色。
export const publicAuthor = (a) => ({ username: a.username, displayName: a.displayName, avatarUrl: a.avatarUrl });
const anonReactions = (list) => (list ?? []).map((x) => ({ type: x.type, count: x.count }));

export function publicView(post, { reactions = [], comments = { count: 0, more: false } } = {}) {
  return {
    id: post.id,
    content: post.content,
    author: publicAuthor(post.author),
    visibility: 'public',
    pinned: post.pinned,
    createdAt: post.createdAt,
    updatedAt: post.updatedAt,
    displayTime: post.displayTime,
    tags: post.tags,
    property: post.property,
    location: presentLocation(post._location?.payload ?? null, post._location?.extra ?? null, false),
    attachments: post.attachments.map(pubAtt),
    ...(post.mediaOrder?.length ? { mediaOrder: post.mediaOrder } : {}),
    ...(post.unavailableAttachments?.length ? { unavailableAttachments: post.unavailableAttachments.map(({ addedBy, ...item }) => item) } : {}),
    // 0.6.11：按引用附的图库媒体（有才有这个键）
    ...(post.libraryMedia?.length ? { libraryMedia: withLibraryUrls(post, '/api/public/posts').libraryMedia.map(({ addedBy, ...ref }) => ref) } : {}),
    reactions: anonReactions(reactions),
    comments,
  };
}

export function publicRoutes({ store, config, now, imaging }) {
  const r = new Hono();
  const limiter = createLimiter({ max: PUBLIC_LIMIT_PER_MIN, windowMs: 60_000, now });
  const images = createLimiter({ max: 600, windowMs: 60_000, now });
  const limit = (c, type) => {
    const bucket = type?.startsWith('image/') ? images : limiter;
    const key = clientAddr(c, config.trustProxy);
    const wait = bucket.blocked(key);
    if (wait) return apiError(c, 429, 'rate_limited', '请求太频繁了，请稍后再试', { 'retry-after': String(Math.ceil(wait / 1000)) });
    bucket.hit(key);
  };
  // 附件由文件出口在鉴权之后按实际类型计数；不可见和不存在的附件仍共用普通额度。
  r.get('/att/:id', (c) => serveAttachment(c, store, c.req.param('id'), null, { cache: 'public, max-age=3600', imaging, limit }));
  r.use('*', (c, next) => limit(c) ?? next());
  const notFound = () => new AppError(404, 'not_found', '这条动态不存在，或者你看不到它');

  // 一批公开动态的 reaction 摘要和评论数，各一条 SQL。
  function presentMany(posts) {
    if (posts.length === 0) return [];
    const rx = store.reactions.summaries(posts.map((p) => p.id), null);
    const counts = store.memos.commentCounts(posts.map((p) => p._row.id), null);
    return posts.map((p) => publicView(p, { reactions: rx.get(p.id), comments: counts.get(p._row.id) }));
  }

  // 匿名看得到的 memo（动态或评论）：{ row, parent }。
  function visibleAny(id) {
    if (!isValidUid(id)) throw notFound();
    const a = store.memos.access(id);
    if (!a || !store.coedit.canViewMemo(a.row, a.parent, null)) throw notFound();
    return a;
  }

  r.get('/posts', (c) => {
    const cursor = c.req.query('cursor') || '';
    if (cursor && !isValidCursor(cursor)) return apiError(c, 400, 'bad_cursor', '翻页位置无效，请刷新后重试');
    const q = parseListQuery(c);
    const page = store.memos.list({ viewer: null, tab: 'public', cursor, filters: q.filters, sort: q.sort, pinnedFirst: c.req.query('pinnedFirst') === '1' });
    return c.json({ items: presentMany(page.items), nextCursor: page.nextCursor });
  });

  // 第三批：公开动态的搜索（只搜公开、未归档的动态和它们下面公开的评论）、某个用户公开动态的统计。
  r.get('/posts/search', (c) => {
    const q = searchQuery(c);
    const page = store.memos.searchPosts({ viewer: null, terms: q.terms, filters: q.filters, cursor: q.cursor, sort: q.sort, limit: q.limit });
    const items = presentMany(page.items);
    const details = store.memos.hitDetails(page.items.flatMap((p) => p._hits.filter((h) => h.isComment).map((h) => h.hitId)));
    return c.json({
      items: items.map((p, i) => ({ ...p, match: buildMatches(p, page.items[i]._hits, q.terms, details) })),
      nextCursor: page.nextCursor, engine: page.engine, limited: page.limited,
    });
  });
  r.get('/posts/stats', (c) => c.json(statsResponse(c, store, null, { anonymous: true })));
  r.get('/users/:username', (c) => c.json(publicUserView(store, c.req.param('username'))));

  r.get('/posts/:id', (c) => {
    const a = visibleAny(c.req.param('id'));
    const root = a.parent ?? a.row;
    const post = { ...presentMany([store.memos.get(root.uid)])[0], relations: relationsView(store, root, null) };
    return c.json(a.parent ? { post, commentId: a.row.uid } : { post });
  });

  r.get('/posts/:id/comments', (c) => {
    const a = visibleAny(c.req.param('id'));
    if (a.parent) return apiError(c, 400, 'is_comment', '这是一条评论，请用评论的接口');
    const cursor = c.req.query('cursor') || '';
    if (cursor && !COMMENT_CURSOR.test(cursor)) return apiError(c, 400, 'bad_cursor', '翻页位置无效，请刷新后重试');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : COMMENT_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return apiError(c, 400, 'bad_request', 'limit 要是 1 到 50 的整数');
    const order = c.req.query('order') ?? 'asc';
    if (order !== 'asc' && order !== 'desc') return apiError(c, 400, 'bad_request', 'order 只能是 asc 或 desc');
    const page = store.memos.listComments(a.row, null, { cursor, limit, order });
    const rx = store.reactions.summaries(page.items.map((x) => x.id), null);
    return c.json({
      items: page.items.map((cm) => ({
        id: cm.id, postId: a.row.uid, content: cm.content, author: publicAuthor(cm.author),
        createdAt: cm.createdAt, updatedAt: cm.updatedAt, tags: cm.tags, property: cm.property,
        attachments: cm.attachments.map(pubAtt), reactions: anonReactions(rx.get(cm.id)),
      })),
      nextCursor: page.nextCursor,
    });
  });

  r.get('/posts/:id/reactions', (c) => {
    const a = visibleAny(c.req.param('id'));
    return c.json({ items: anonReactions(store.reactions.summaries([a.row.uid], null).get(a.row.uid)) });
  });

  r.get('/tags', (c) => {
    const sort = c.req.query('sort') || 'count';
    if (!['count', 'recent', 'name'].includes(sort)) return apiError(c, 400, 'bad_filter', 'sort 只能是 count、recent 或 name');
    return c.json(store.memos.tagList({ viewer: null, sort }));
  });

  return r;
}
