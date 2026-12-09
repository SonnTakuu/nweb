// 动态组接口（全部要求登录；直连库，权限规则在 store/acl.mjs）：
//   GET    /api/posts?tab=latest|fav|archived&cursor=&pinnedFirst=1&sort=desc|asc
//          &tag=&visibility=&has=link|task|code|todo|attachment|pinned|location&from=&to=&creator=  → { items, nextCursor }（不返回总数；pinned / location / creator 是第三批加的）
//   GET    /api/posts/tags?sort=count|recent|name → { items: [{tag, count, lastUsedAt}], truncated }
//   GET    /api/posts/:id                       → { post }；:id 是评论时 → { post: <所属动态>, commentId }
//   POST   /api/posts                           multipart：content、visibility?、draft?、participants?、mediaOrder?、文件（字段名 files 或 images，可多个）、attachmentIds?、
//                                               location?（JSON 文本，形状见 geo/location.mjs）→ 201 { post }
//   PATCH  /api/posts/:id                       作者可提交完整字段；参与者只提交 {content?, mediaOrder?, baseRev}（mediaOrder 必须完整且唯一）→ { post }
//                                               displayTime（第四批）：自定义显示时间，Unix 秒或 ISO 8601（POST 的 multipart 也收这个字段）
//   DELETE /api/posts/:id                       → { ok: true }（作者；管理员可以删任何人的）
//   PUT    /api/posts/:id/pin                   {pinned: bool} → { post }
//   PUT    /api/posts/:id/archive               {archived: bool} → { post }
//   PUT    /api/posts/:id/fav                   {fav: bool} → { id, fav }
//   GET    /api/posts/:id/reactions             → { items: [{type, count, mine, users: [{id, displayName, avatarUrl}]}] }（:id 可以是评论）
//   PUT    /api/posts/:id/reactions             {type, reacted: bool} → { reactions: [{type, count, mine}] }（幂等；:id 可以是评论）
//   GET    /api/posts/:id/comments?cursor=&limit=&order=asc|desc → { items: Comment[], nextCursor }（默认 asc 时间顺序；desc 新的在前，0.4.0）
//   POST   /api/posts/:id/comments              multipart：content、files / images、attachmentIds? → 201 { comment }
//   PATCH  /api/posts/:id/comments/:cid         JSON {content?, attachmentIds?} → { comment }（只有评论者）
//   DELETE /api/posts/:id/comments/:cid         → { ok: true }（评论者、动态作者、管理员）
//   GET    /api/posts/att/:id[?thumbnail=true]  附件内容（Range；缩略图见 routes/files.mjs）
// 附件管理：
//   POST   /api/attachments                     multipart：file（一个）→ 201 { attachment }（未绑定，之后用 attachmentIds 挂到动态或评论上）
//   GET    /api/attachments?unused=1            → { items, nextCursor: null }（只列自己的）
//   GET    /api/attachments/:id                 → { attachment }（按所属动态的可见性）
//   DELETE /api/attachments/:id                 → { ok: true }（只能删自己上传的）
//   POST   /api/attachments  JSON {externalUrl, filename?} → 201 { attachment }（第四批：外链附件，不上传文件；规则见 parseExternalAttachment）
//   PATCH  /api/attachments/:id                 {filename} → { attachment }（第四批：改文件名，只有上传者）
//
// 评论也是一行 memo：动态的那几个接口（改、删、置顶、归档、收藏）收到评论的 id 一律 400 is_comment（评论走 /comments 那组）；
// reaction 两个接口动态和评论都收。评论不出现在主列表、收藏页、归档页、标签页里。
// mediaOrder：照片跨普通附件与图库引用的稳定顺序，普通附件为 `o<attachment uid>`，图库引用为 `r<refId>`。
// post = { id, content, authorId, author: {id, username, displayName, avatarUrl}, visibility, draft, participants, mediaOrder, pinned, archived,
//          createdAt, updatedAt, displayTime, tags, property, location, attachments: Attachment[], fav,
//          reactions: [{type, count, mine}], comments: {count, more}, can: {edit, pin, archive, delete, comment, react} }
// 推送：发动态 → posts.new / posts.mention；发评论 → posts.comment / posts.mention；新加回应 → posts.reaction。都放到后台，不等。
// 位置（06-定位.md §6.5–6.7）：location = { placeholder, latitude, longitude, category, address, source, sourceId, coordsHidden } | null；
//   coordsHidden 时作者以外的人（含管理员）拿到的 latitude / longitude / sourceId 是 null。评论不能带位置（400 bad_location）。
//   位置功能关闭时不能新加或改位置（400 location_disabled），去掉位置（null）照常可以；已有的位置照常返回。

import { Hono } from 'hono';
import { registerCoeditRoutes } from './posts-coedit.mjs';
import { bodyLimit } from 'hono/body-limit';
import { apiError, AppError } from '../errors.mjs';
import { isValidUid, VISIBILITIES, VISIBILITY_FROM_DB } from '../store/codec.mjs';
import { parseTerms, highlightRanges, snippetAround, SEARCH_MAX_CHARS, SEARCH_MAX_TERMS, MAX_COMMENT_HITS } from '../store/search.mjs';
import { parseTz, STATS_MAX_DAYS } from '../store/stats.mjs';
import { checkTagName, TAG_OPS, TAG_OP_DELETE } from '../store/tag-ops.mjs';
import { isValidCursor, HAS_FILTERS, COMMENT_CURSOR, COMMENT_PAGE_SIZE } from '../store/memos.mjs';
import { FAV_CURSOR } from '../store/favs.mjs';
import { canEdit, canPinOrArchive, canDelete, canViewAttachment, canViewMemo, canComment, canEditComment, canDeleteComment, canReact } from '../store/acl.mjs';
import { decideType, sanitizeFilename, isValidStoredFilename } from '../store/filetype.mjs';
import { parseTarget } from '../img-proxy.mjs';
import { THUMB_TYPES } from '../imaging.mjs';
import { requireLogin } from './auth.mjs';
import { serveAttachment } from './files.mjs';
import { parseLocationInput, presentLocation } from '../geo/location.mjs';

export const MAX_FILES_PER_POST = 20;
// 整个请求的上限（multipart 会整包读进内存）。单个文件的上限来自实例设置 STORAGE.uploadSizeLimitMb（默认 30 MiB）。
export const MAX_REQUEST_BYTES = 100 * 1024 * 1024;
export const MAX_FILTER_TAGS = 5;
export const MAX_TAG_CHARS = 100;

const tooLarge = (c) => apiError(c, 413, 'too_large', '文件太大了，请少选几个或换小一点的');
const notFound = () => new AppError(404, 'not_found', '这条动态不存在，或者你看不到它');
const isComment = () => new AppError(400, 'is_comment', '这是一条评论，请用评论的接口');
const archivedErr = () => new AppError(400, 'post_archived', '这条动态已经归档，不能再评论或回应');

// a 是 post.attachments 里的一项（id = uid）。thumbnailUrl：能出缩略图的图片类型才有（拿不到缩略图时后端回原图，前端照常用）。
// 外链附件（第四批，F25）多一个 external: { url }（外部地址原样）：
//   登录接口里，图片类型的 url = 外部图片代理 /api/posts/img?u=<地址>（NWEB_IMG_PROXY=off 时前端按 /api/config.posts.imgProxy 改成显示链接）；
//   匿名接口（base 是 /api/public/att/）和非图片：url = null，前端只显示链接。没有缩略图。
export const EXTERNAL_IMAGE_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif']);
// 0.6.11：拍摄位置 lat / lng / takenAt——有值才有键。a 可能是 store 给的 post.attachments 项（takenAt 已是 ISO），也可能是 attachment 表的一行（taken_at 毫秒）。
export const geoKeys = (a) => {
  const takenAt = a.takenAt ?? (a.taken_at ? new Date(a.taken_at).toISOString() : null);
  return {
    ...(a.lat !== null && a.lat !== undefined && a.lng !== null && a.lng !== undefined ? { lat: a.lat, lng: a.lng } : {}),
    ...(takenAt ? { takenAt } : {}),
  };
};
// 提交的 lat / lng / takenAt → { lat, lng, takenAt（毫秒） }（键没给就没有；null = 清掉）。不合格抛 400 bad_media_meta。
export function parseGeo(o) {
  const bad = (m) => new AppError(400, 'bad_media_meta', m);
  const out = {};
  const hasLat = Object.hasOwn(o, 'lat'), hasLng = Object.hasOwn(o, 'lng');
  if (hasLat !== hasLng) throw bad('lat 和 lng 要一起给');
  if (hasLat) {
    if (o.lat === null && o.lng === null) { out.lat = null; out.lng = null; }
    else if (typeof o.lat === 'number' && typeof o.lng === 'number' && Number.isFinite(o.lat) && Number.isFinite(o.lng) && Math.abs(o.lat) <= 90 && Math.abs(o.lng) <= 180) { out.lat = o.lat; out.lng = o.lng; }
    else throw bad('lat 要在 -90 到 90 之间、lng 要在 -180 到 180 之间，而且都得是数字');
  }
  if (Object.hasOwn(o, 'takenAt')) {
    if (o.takenAt === null) out.takenAt = null;
    else {
      const ms = typeof o.takenAt === 'string' && o.takenAt.length <= 40 ? Date.parse(o.takenAt) : NaN;
      if (!Number.isFinite(ms) || ms < 0 || ms > 4102444800000) throw bad('takenAt 要是 ISO 时间，例如 2026-08-01T03:04:05.000Z');
      out.takenAt = ms;
    }
  }
  return out;
}
// mediaMeta：JSON 数组（multipart 里是文本）。[{ file: 序号 | attachmentId: uid, lat, lng, takenAt }] → [{ file?, attachmentId?, geo }]
export function parseMediaMeta(raw, { allowFile = true } = {}) {
  if (raw === undefined || raw === '' || raw === null) return [];
  const bad = (m) => new AppError(400, 'bad_media_meta', m);
  let list = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { throw bad('mediaMeta 要是 JSON 数组'); } }
  if (!Array.isArray(list) || list.length > MAX_FILES_PER_POST) throw bad('mediaMeta 要是 JSON 数组');
  return list.map((o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw bad('mediaMeta 的每一项要是对象');
    const hasFile = Object.hasOwn(o, 'file'), hasAtt = Object.hasOwn(o, 'attachmentId');
    if (hasFile === hasAtt || (hasFile && !allowFile)) throw bad(allowFile ? 'mediaMeta 的每一项要写 file（第几个文件）或 attachmentId 其中一个' : 'mediaMeta 的每一项要写 attachmentId');
    if (hasFile && (!Number.isInteger(o.file) || o.file < 0)) throw bad('file 要是从 0 开始的序号');
    if (hasAtt && !isValidUid(o.attachmentId)) throw bad('attachmentId 不对');
    if (Object.keys(o).some((k) => !['file', 'attachmentId', 'lat', 'lng', 'takenAt'].includes(k))) throw bad('mediaMeta 只认 file、attachmentId、lat、lng、takenAt');
    return { ...(hasFile ? { file: o.file } : { attachmentId: o.attachmentId }), geo: parseGeo(o) };
  });
}
// libraryMedia：按引用附的图库媒体（JSON 数组）。[{ source:'library', id, type, provider?, lat?, lng?, takenAt?, thumbUrl? }]
// provider：emby | immich（0.6.12）。省略时：照片 = 现在的照片来源（photoProvider），视频 = emby（视频模块只用 Emby）。
export function parseLibraryMedia(raw, { photoProvider = 'emby' } = {}) {
  if (raw === undefined || raw === '' || raw === null) return undefined;
  const bad = (m) => new AppError(400, 'bad_library_media', m);
  let list = raw;
  if (typeof raw === 'string') { try { list = JSON.parse(raw); } catch { throw bad('libraryMedia 要是 JSON 数组'); } }
  if (!Array.isArray(list) || list.length > MAX_FILES_PER_POST) throw bad(`libraryMedia 要是 JSON 数组，最多 ${MAX_FILES_PER_POST} 项`);
  const seen = new Set();
  return list.map((o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o) || o.source !== 'library') throw bad('libraryMedia 的每一项要是 {source:"library", id, type}');
    if (o.pending !== undefined) {
      const p = o.pending;
      const valid = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\u0000-\u001f\u007f]/.test(s);
      if (!p || !valid(p.deviceId) || !valid(p.localId) || !isValidUid(o.previewAttachmentId) || o.id !== undefined) throw bad('待定照片引用无效');
      const key = `pending|${p.deviceId}|${p.localId}`;
      if (seen.has(key)) throw bad('同一张待定照片写了两次');
      seen.add(key);
      return { provider: 'pending', type: 'photo', pending: { deviceId: p.deviceId, localId: p.localId }, previewAttachmentId: o.previewAttachmentId };
    }
    if (typeof o.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(o.id)) throw bad('图库条目号不对');
    if (o.type !== 'photo' && o.type !== 'video') throw bad('type 只能是 photo 或 video');
    const provider = o.provider ?? (o.type === 'photo' ? photoProvider : 'emby');
    if (provider !== 'emby' && provider !== 'immich') throw new AppError(400, 'bad_provider', '现在只支持当前的图库提供方');
    if (seen.has(`${provider}|${o.id}`)) throw bad('同一个图库条目写了两次');
    seen.add(`${provider}|${o.id}`);
    return { provider, id: o.id, type: o.type, ...parseGeo(o) };
  });
}
// 动态里的 libraryMedia 补上取图地址（base：/api/posts 或 /api/public/posts）。没有引用的动态原样返回。
export function withLibraryUrls(post, base = '/api/posts') {
  if (!post.libraryMedia?.length) return post;
  return { ...post, libraryMedia: post.libraryMedia.map((m) => ({ ...m, url: `${base}/${post.id}/media/${m.refId}`, thumbUrl: `${base}/${post.id}/media/${m.refId}?thumbnail=true` })) };
}

export const attachmentView = (a, base = '/api/posts/att/') => {
  const ext = a.external ?? (a.storage_type === 'EXTERNAL' ? a.reference : null);
  if (ext) {
    const proxied = base === '/api/posts/att/' && EXTERNAL_IMAGE_TYPES.includes(a.type);
    return { id: a.id, type: a.type, filename: a.filename, size: a.size, url: proxied ? `/api/posts/img?u=${encodeURIComponent(ext)}` : null,
      width: null, height: null, thumbnailUrl: null, addedBy: a.addedBy ?? a.creator_id, external: { url: ext } };
  }
  return {
    id: a.id, type: a.type, filename: a.filename, size: a.size, url: `${base}${a.id}`,
    width: a.width ?? null, height: a.height ?? null,
    thumbnailUrl: THUMB_TYPES.includes(a.type) ? `${base}${a.id}?thumbnail=true` : null,
    ...geoKeys(a),
    addedBy: a.addedBy ?? a.creator_id,
  };
};

// 外链附件的地址：只收 https、公网写法（img-proxy.mjs parseTarget：不能是 IP 私网、localhost、元数据主机名、本站、单段主机名、非 443 端口），
// 最长 2048。这里**不去请求**它（不出网、不解析 DNS）：内容只在显示时由图片代理按完整守卫去取。
// 类型按扩展名猜（猜不出 = application/octet-stream，只给链接）；文件名默认取地址最后一段。
const EXTERNAL_TYPE_BY_EXT = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', m4a: 'audio/mp4', pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip' };
export function parseExternalAttachment(body, selfHosts = []) {
  const bad = (code, m) => new AppError(400, code, m);
  const unknown = Object.keys(body).find((k) => !['externalUrl', 'filename'].includes(k));
  if (unknown) throw bad('bad_request', `不认识的字段「${String(unknown).slice(0, 40)}」`);
  let target;
  try { target = parseTarget(typeof body.externalUrl === 'string' ? body.externalUrl.trim() : '', { selfHosts }); } catch (err) {
    throw new AppError(400, 'bad_external_url', '外链地址要是公网的 https 地址（不能是内网、本机、IP 私网地址）', undefined, { reason: err.reason ?? 'syntax' });
  }
  const url = target.url.href;
  const seg = target.url.pathname.split('/').filter(Boolean).at(-1) ?? '';
  let last = seg;
  try { last = decodeURIComponent(seg); } catch {}
  last = last || target.host;
  const ext = /\.([A-Za-z0-9]{1,8})$/.exec(last)?.[1]?.toLowerCase();
  const type = EXTERNAL_TYPE_BY_EXT[ext] ?? 'application/octet-stream';
  const filename = sanitizeFilename(body.filename === undefined ? last : String(body.filename), type);
  return { url, type, filename };
}

// 收到的文件 → 校验 → （图片、视频）读显示宽高 → 原样落盘建附件行（字节一字节不改，EXIF / GPS 全保留，Owner 定）。
// 任何一个不合格整体失败，已经写下的删掉。
export async function saveUploads(store, userId, files, imaging = null) {
  const limitMb = store.instance.storage().uploadSizeLimitMb;
  const limit = limitMb * 1024 * 1024;
  const prepared = [];
  for (const f of files) {
    if (f.size > limit) throw new AppError(413, 'file_too_large', `单个文件不能超过 ${limitMb} MiB`);
    const bytes = new Uint8Array(await f.arrayBuffer());
    const type = decideType({ claimed: f.type, filename: f.name, bytes });
    if (!type) throw new AppError(400, 'bad_file_type', '不支持这种文件（只收图片、视频、音频、PDF、Office 文档、压缩包和纯文本）');
    prepared.push({ bytes, type, filename: sanitizeFilename(f.name, type) });
  }
  if (imaging) {
    for (const p of prepared) {
      const r = await imaging.prepareUpload(p.bytes, p.type);
      p.meta = r.meta; // 只要宽高；字节用收到的原件
      p.gps = r.gps ?? null; // EXIF 拍摄位置（0.5.0）：只放进上传接口的响应，不落库

    }
  }
  const { filepathTemplate: template, storageType } = store.instance.storage();
  const created = [];
  try {
    for (const p of prepared) {
      const a = store.attachments.create({ creatorId: userId, filename: p.filename, type: p.type, bytes: p.bytes, template, meta: p.meta ?? null, storageType });
      Object.defineProperty(a, '_gps', { value: p.gps ?? null, enumerable: false });
      created.push(a);
    }
  } catch (err) {
    for (const a of created) store.attachments.remove(a.uid);
    throw err;
  }
  return created;
}

function parseIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') {
    try { list = raw.trim().startsWith('[') ? JSON.parse(raw) : raw.split(','); } catch { list = null; }
  }
  if (!Array.isArray(list) || list.length > MAX_FILES_PER_POST) throw new AppError(400, 'bad_attachments', '附件列表不对');
  const ids = list.map((x) => (typeof x === 'string' ? x.trim() : x));
  if (!ids.every(isValidUid)) throw new AppError(400, 'bad_attachments', '附件列表不对');
  return ids;
}

export function parseParticipantIds(raw) {
  if (raw === undefined || raw === null || raw === '') return [];
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { throw new AppError(400, 'bad_participants', '参与者列表要是 JSON 数组'); }
  }
  if (!Array.isArray(list) || list.length > 100) throw new AppError(400, 'bad_participants', '参与者列表要是 0–100 个用户 id');
  const ids = list.map((id) => typeof id === 'string' && /^[1-9]\d{0,9}$/.test(id) ? Number(id) : id);
  if (!ids.every((id) => Number.isSafeInteger(id) && id > 0) || new Set(ids).size !== ids.length) {
    throw new AppError(400, 'bad_participants', '参与者列表要是 0–100 个不重复的用户 id');
  }
  return ids;
}
function parseMediaOrder(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  let list = raw;
  if (typeof raw === 'string') {
    try { list = JSON.parse(raw); } catch { throw new AppError(400, 'bad_media_order', 'mediaOrder 要是 JSON 数组'); }
  }
  if (!Array.isArray(list) || list.length > MAX_FILES_PER_POST) throw new AppError(400, 'bad_media_order', 'mediaOrder 要是 0–20 项');
  const keys = list.map((x) => {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object' && typeof x.key === 'string') return x.key;
    if (x && x.source === 'attachment' && typeof x.id === 'string') return `o${x.id}`;
    if (x && x.source === 'library' && typeof x.refId === 'string') return `r${x.refId}`;
    return null;
  });
  if (!keys.every((x) => x && x.length <= 256 && !/[\u0000-\u001f\u007f]/.test(x))) {
    throw new AppError(400, 'bad_media_order', 'mediaOrder 中的项目不对');
  }
  if (new Set(keys).size !== keys.length) throw new AppError(400, 'bad_media_order', 'mediaOrder 不能重复');
  return keys;
}

const boolBody = async (c, key, message) => {
  const body = await c.req.json().catch(() => null);
  if (typeof body?.[key] !== 'boolean') throw new AppError(400, 'bad_request', message);
  return body[key];
};

// 时间参数：Unix 秒（整数）或 ISO 8601 时间字符串。
function parseTime(v) {
  if (/^\d{1,12}$/.test(v)) return Number(v);
  if (!/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

// 列表的筛选参数（tag / visibility / has / from / to / sort）。参数可重复，也可逗号分隔（tag 不拆逗号：逗号是合法的标签字符之外，但保持原样更安全）。
// 返回 { filters, sort, any }；不合法 → 400 bad_filter。
export function parseListQuery(c) {
  const bad = (m) => new AppError(400, 'bad_filter', m);
  const multi = (k) => (c.req.queries(k) ?? []).flatMap((x) => x.split(',')).map((x) => x.trim()).filter(Boolean);
  const tags = (c.req.queries('tag') ?? []).map((t) => t.trim().replace(/^#/, '')).filter(Boolean);
  if (tags.length > MAX_FILTER_TAGS) throw bad(`最多同时按 ${MAX_FILTER_TAGS} 个标签筛选`);
  for (const t of tags) if ([...t].length > MAX_TAG_CHARS || /[\u0000-\u001f\u007f]/.test(t)) throw bad('标签不对');
  const visibilities = [...new Set(multi('visibility'))];
  if (!visibilities.every((v) => VISIBILITIES.includes(v))) throw bad('可见范围只能是 private、workspace 或 public');
  const has = [...new Set(multi('has'))];
  if (!has.every((h) => HAS_FILTERS.includes(h))) throw bad(`has 只能是 ${HAS_FILTERS.join('、')}`);
  const filters = { tags, visibilities, has };
  // creator=<用户 id>（第三批）：只看这个用户的动态（用户主页、引用对话框「只搜自己的」）。
  const creator = c.req.query('creator');
  if (creator !== undefined && creator !== '') {
    if (!/^[1-9]\d{0,9}$/.test(creator)) throw bad('creator 要是用户 id');
    filters.creator = Number(creator);
  }
  for (const k of ['from', 'to']) {
    const raw = c.req.query(k);
    if (raw === undefined || raw === '') continue;
    const t = parseTime(raw);
    if (t === null) throw bad('时间要写 Unix 秒或 ISO 8601（例如 2026-11-01T00:00:00+09:00）');
    filters[k] = t;
  }
  if (filters.from !== undefined && filters.to !== undefined && filters.from >= filters.to) throw bad('from 要早于 to');
  const sort = c.req.query('sort') || 'desc';
  if (!['asc', 'desc'].includes(sort)) throw bad('sort 只能是 asc 或 desc');
  const any = tags.length + visibilities.length + has.length > 0 || filters.from !== undefined || filters.to !== undefined || filters.creator !== undefined || sort !== 'desc';
  return { filters, sort, any };
}

// 自定义显示时间（第四批，F09；0.26.2 CreateMemo / UpdateMemo 的 display_time）：Unix 秒（数字或数字字符串）或 ISO 8601。
// 范围：1970-01-01 起，最晚到现在 + 1 天（时区填错的宽容量）；不合格 → 400 bad_display_time。只有作者本人能改（PATCH 本来就只给作者）。
export const DISPLAY_TIME_MAX_AHEAD = 86400;
export function parseDisplayTime(v) {
  const bad = () => new AppError(400, 'bad_display_time', '显示时间要写 Unix 秒或 ISO 8601（例如 2025-05-01T09:30:00+09:00），不能晚于明天');
  let t = null;
  if (typeof v === 'number' && Number.isInteger(v)) t = v;
  else if (typeof v === 'string' && v.trim()) t = parseTime(v.trim());
  if (t === null || !Number.isSafeInteger(t) || t < 0 || t > Math.floor(Date.now() / 1000) + DISPLAY_TIME_MAX_AHEAD) throw bad();
  return t;
}

// 请求里的 location → parseLocationInput 的结果 / null（去掉）/ undefined（没给）。位置功能关着时不能新加。
function locationInput(raw, geoService) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (geoService && !geoService.enabled()) throw new AppError(400, 'location_disabled', '位置功能没有开启');
  return parseLocationInput(raw);
}

const jsonBody = async (c) => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_request', '请求格式不对');
  return b;
};

// 搜索的参数：q（必填，store/search.mjs parseTerms）、cursor、limit + 列表的筛选。
export function searchQuery(c) {
  const terms = parseTerms(c.req.query('q') ?? '');
  if (!terms) throw new AppError(400, 'bad_query', `搜索词要是 1 到 ${SEARCH_MAX_CHARS} 个字、最多 ${SEARCH_MAX_TERMS} 个词`);
  const cursor = c.req.query('cursor') || '';
  if (cursor && !isValidCursor(cursor)) throw new AppError(400, 'bad_cursor', '翻页位置无效，请刷新后重试');
  const limit = c.req.query('limit') ? Number(c.req.query('limit')) : 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new AppError(400, 'bad_request', 'limit 要是 1 到 50 的整数');
  const { filters, sort } = parseListQuery(c);
  return { terms, cursor, limit, filters, sort };
}

// 命中说明（给前端高亮）：
//   { in: 'content', ranges }                         动态正文（ranges 相对 post.content）
//   { in: 'attachment', attachmentId, filename, ranges }  动态的附件文件名
//   { in: 'comment', commentId, snippet, ranges, cutStart, cutEnd }  评论（snippet 是评论正文的一段，ranges 相对 snippet）
//   { in: 'comment_attachment', commentId, filename, ranges }       评论的附件文件名
// ranges = [[start, end), …]，单位是 UTF-16 代码单元（JS 字符串下标）。评论命中最多 MAX_COMMENT_HITS 条。
export function buildMatches(post, hits, terms, details) {
  const out = [];
  if (hits.some((h) => !h.isComment)) {
    const ranges = highlightRanges(post.content, terms);
    const files = post.attachments.map((a) => ({ a, r: highlightRanges(a.filename, terms) })).filter((x) => x.r.length);
    if (ranges.length || files.length === 0) out.push({ in: 'content', ranges });
    for (const { a, r } of files) out.push({ in: 'attachment', attachmentId: a.id, filename: a.filename, ranges: r });
  }
  for (const h of hits.filter((x) => x.isComment).slice(0, MAX_COMMENT_HITS)) {
    const d = details.get(h.hitId);
    if (!d) continue;
    const sn = snippetAround(d.content, terms);
    const files = d.files.map((f) => ({ f, r: highlightRanges(f.filename, terms) })).filter((x) => x.r.length);
    if (sn.ranges.length || files.length === 0) out.push({ in: 'comment', commentId: d.uid, snippet: sn.text, ranges: sn.ranges, cutStart: sn.cutStart, cutEnd: sn.cutEnd });
    for (const { f, r } of files) out.push({ in: 'comment_attachment', commentId: d.uid, filename: f.filename, ranges: r });
  }
  return out;
}

// 统计的参数与响应（登录版和公开版共用）。
//   scope：mine（默认）| visible；user=<id> 时是那个用户的主页口径（scope 被忽略）。公开版必须给 user，只数公开的。
//   from / to：Unix 秒或 ISO（[from, to)）；默认「今天」往前一年（按 tz 的日界）。最长 STATS_MAX_DAYS 天。
//   tz：±HH:MM 或 IANA 时区名；默认 UTC。
export function statsResponse(c, store, viewer, { anonymous = false } = {}) {
  const bad = (m) => new AppError(400, 'bad_filter', m);
  const tzText = c.req.query('tz') ?? '';
  const offsetAt = parseTz(tzText);
  if (!offsetAt) throw bad('tz 要是 ±HH:MM 或时区名（例如 Asia/Tokyo）');
  const userRaw = c.req.query('user');
  let scope = c.req.query('scope') || 'mine';
  let userId = null;
  if (userRaw !== undefined && userRaw !== '') {
    // user = 用户 id，或用户名（不区分大小写，只有唯一一个才算；公开页面拿不到 id，用主页地址里的用户名）。
    let u = null;
    if (/^[1-9]\d{0,9}$/.test(userRaw)) u = store.users.getById(Number(userRaw));
    else if (/^[A-Za-z0-9-]{1,32}$/.test(userRaw)) { const m = store.users.findActiveByUsernames([userRaw]); u = m.length === 1 ? m[0] : null; }
    else throw bad('user 要是用户 id 或用户名');
    if (!u || u.disabled) throw new AppError(404, 'user_not_found', '没有这个用户');
    userId = u.id;
    scope = 'user';
  } else if (anonymous) {
    throw bad('公开统计要给 user（只数这个用户的公开动态）');
  } else if (!['mine', 'visible'].includes(scope)) {
    throw bad('scope 只能是 mine 或 visible');
  }
  const nowS = Math.floor(Date.now() / 1000);
  const dayStart = (t) => { const off = offsetAt(t); return Math.floor((t + off) / 86400) * 86400 - off; };
  let to = c.req.query('to') ? parseTime(c.req.query('to')) : dayStart(nowS) + 86400;
  let from = c.req.query('from') ? parseTime(c.req.query('from')) : null;
  if (to === null || (c.req.query('from') && from === null)) throw bad('时间要写 Unix 秒或 ISO 8601');
  if (from === null) from = dayStart(to - 1) - 365 * 86400 + 86400;
  if (from >= to) throw bad('from 要早于 to');
  if (to - from > STATS_MAX_DAYS * 86400 + 2 * 3600) throw bad(`时间范围最长 ${STATS_MAX_DAYS} 天`);
  const r = store.stats.compute({ viewer: anonymous ? null : viewer, scope, userId, from, to, tz: offsetAt });
  return {
    scope, ...(userId ? { userId } : {}), range: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString() }, tz: tzText || 'UTC',
    weekStartDayOffset: store.instance.general().weekStartDayOffset ?? 0, ...r,
  };
}

// 标签改写的请求体 → spec（校验在这里，抛 400）。
function tagSpec(b, kind) {
  const op = kind === 'preview' ? b.op : kind;
  if (!TAG_OPS.includes(op)) throw new AppError(400, 'bad_request', 'op 只能是 rename 或 delete');
  const allowed = kind === 'preview' ? ['op', 'tag', 'from', 'to', 'mode'] : op === 'rename' ? ['op', 'from', 'to'] : ['op', 'tag', 'mode'];
  if (Object.keys(b).some((k) => !allowed.includes(k))) throw new AppError(400, 'bad_request', `只收 ${allowed.join('、')}`);
  const from = checkTagName(b.from ?? b.tag, '要改的标签');
  if (op === 'rename') {
    const to = checkTagName(b.to, '新标签');
    if (to === from) throw new AppError(400, 'bad_tag', '新标签和原来的一样');
    if (to.startsWith(`${from}/`)) throw new AppError(400, 'bad_tag', '不能把标签改成它自己的子标签');
    return { op, from, to };
  }
  const mode = b.mode ?? 'unmark';
  if (!['unmark', 'remove'].includes(mode)) throw new AppError(400, 'bad_request', 'mode 只能是 unmark 或 remove');
  return { op, from, mode };
}

// 引用关系的对外形状（详情用）：{ references: RelatedPost[], referencedBy: RelatedPost[] }，
// RelatedPost = { id, snippet（正文前 64 字）, author: {id（匿名不给）, username, displayName, avatarUrl}, visibility, createdAt }。
export function relationsView(store, row, viewer) {
  const { references, referencedBy } = store.relations.listFor(row.id, viewer);
  const one = (m) => ({
    id: m.uid, snippet: [...m.content.replace(/\s+/g, ' ').trim()].slice(0, 64).join(''),
    // 匿名（公开接口）不给作者 id（和 PublicPost 一致：用户名、显示名、头像）
    author: { ...(viewer ? { id: m.creator_id } : {}), username: m.author_username, displayName: m.author_nickname || m.author_username || null, avatarUrl: m.author_avatar || '' },
    visibility: VISIBILITY_FROM_DB[m.visibility] ?? 'private', createdAt: new Date(m.created_ts * 1000).toISOString(),
  });
  return { references: references.map(one), referencedBy: referencedBy.map(one) };
}

// 上传响应里的拍摄位置（0.5.0）：uploaded 是 saveUploads 的结果（带不可枚举的 _gps）；只给有 gps 的附件加 gps 键。
export function withUploadGps(view, uploaded) {
  const gps = new Map(uploaded.filter((a) => a._gps).map((a) => [a.uid, a._gps]));
  if (gps.size === 0) return view;
  return { ...view, attachments: view.attachments.map((x) => (gps.has(x.id) ? { ...x, gps: gps.get(x.id) } : x)) };
}

export function postRoutes({ store, sessions, settings, push, imaging, geoService, tagRunOpts = {}, embeds = null }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  const requireEmbeds = () => { if (!embeds) throw new AppError(503, 'media_not_configured', '管理员还没有设置媒体来源'); return embeds; };
  const libOpts = () => ({ photoProvider: embeds?.defaultPhotoProvider?.() ?? 'emby' });

  // 一批 post 的附带数据一次查完（收藏、reaction 摘要、评论数各一条 SQL），不按条查。
  function presentMany(posts, viewer, favs = null) {
    if (posts.length === 0) return [];
    const uids = posts.map((p) => p.id);
    const coedit = store.coedit.infoMany(uids);
    const member = store.coedit.member(viewer);
    const favSet = favs ?? store.favs.setOf(viewer.userId, uids);
    const rx = store.reactions.summaries(uids, viewer.userId);
    const counts = store.memos.commentCounts(posts.map((p) => p._row.id), viewer);
    return posts.map((post) => {
      const row = post._row;
      const coeditInfo = coedit.get(post.id);
      const contributed = coeditInfo.contributors.some((u) => u.id === viewer.userId);
      const mayContribute = store.coedit.allowedInfo(row, coeditInfo, member);
      return {
        ...withLibraryUrls(post),
        ...coeditInfo,
        location: presentLocation(post._location.payload, post._location.extra, post.authorId === viewer.userId),
        attachments: post.attachments.map((a) => attachmentView(a)),
        fav: favSet.has(post.id),
        reactions: rx.get(post.id) ?? [],
        comments: counts.get(row.id) ?? { count: 0, more: false },
        can: {
          edit: canEdit(row, viewer), pin: canPinOrArchive(row, viewer), archive: canPinOrArchive(row, viewer), delete: canDelete(row, viewer),
          contribute: mayContribute,
          revert: canEdit(row, viewer) || (contributed && mayContribute),
          comment: canComment(row, viewer), react: canReact(row, null, viewer),
        },
      };
    });
  }
  const presentOne = (post, viewer) => presentMany([post], viewer)[0];
  r.presentMany = presentMany;
  r.presentOne = presentOne; // 拍摄发出的动态（routes/video-extra.mjs）回同一个形状

  // 评论的形状：比 post 少置顶 / 归档 / 收藏 / 可见范围（跟着动态走）/ 评论数。
  function presentComments(comments, postRow, viewer) {
    if (comments.length === 0) return [];
    const rx = store.reactions.summaries(comments.map((x) => x.id), viewer.userId);
    return comments.map((cm) => ({
      id: cm.id, postId: postRow.uid, content: cm.content, authorId: cm.authorId, author: cm.author,
      createdAt: cm.createdAt, updatedAt: cm.updatedAt, tags: cm.tags, property: cm.property,
      attachments: cm.attachments.map((a) => attachmentView(a)),
      reactions: rx.get(cm.id) ?? [],
      can: { edit: canEditComment(cm._row, viewer) && postRow.row_status === 'NORMAL', delete: canDeleteComment(cm._row, postRow, viewer), react: canReact(cm._row, postRow, viewer) },
    }));
  }

  // 取一条当前用户看得到的 memo（动态或评论）：{ row, parent }；看不到当不存在（不区分「没有」和「看不到」）。
  function visibleAny(c, id = c.req.param('id')) {
    if (!isValidUid(id)) throw notFound();
    const a = store.memos.access(id);
    if (!a || !store.coedit.canViewMemo(a.row, a.parent, c.get('viewer'))) throw notFound();
    return a;
  }
  // 只要动态（不是评论）。
  function visible(c) {
    const a = visibleAny(c);
    if (a.parent) throw isComment();
    const post = store.memos.get(a.row.uid);
    return post;
  }

  registerCoeditRoutes({ r, store, push, embeds, visible, presentOne, jsonBody, parseLibraryMedia, libOpts, maxFiles: MAX_FILES_PER_POST });

  r.get('/', (c) => {
    const tab = c.req.query('tab') || 'latest';
    const cursor = c.req.query('cursor') || '';
    const viewer = c.get('viewer');
    const badCursor = () => apiError(c, 400, 'bad_cursor', '翻页位置无效，请刷新后重试');
    const q = parseListQuery(c);
    if (tab === 'latest' || tab === 'archived') {
      if (cursor && !isValidCursor(cursor)) return badCursor();
      const page = store.memos.list({ viewer, tab, cursor, pinnedFirst: c.req.query('pinnedFirst') === '1', filters: q.filters, sort: q.sort });
      return c.json({ items: presentMany(page.items, viewer), nextCursor: page.nextCursor });
    }
    if (tab === 'fav') {
      if (q.any) return apiError(c, 400, 'bad_filter', '收藏页不支持筛选和排序');
      if (cursor && !FAV_CURSOR.test(cursor)) return badCursor();
      const page = store.favs.page(viewer.userId, cursor);
      // 只返回现在还看得到的（被删、被改成私密、被归档的跳过）；所以一页可能少于 20 条，游标照常往后走。
      const posts = store.memos.listByUids(page.uids, viewer);
      return c.json({ items: presentMany(posts, viewer, new Set(page.uids)), nextCursor: page.nextCursor });
    }
    return apiError(c, 400, 'bad_request', '不认识的动态分类');
  });

  // ---- 第三批：搜索、统计、快捷筛选、标签改名 / 删除 ----

  // GET /api/posts/search?q=&cursor=&limit=（1–50，默认 20）+ 列表的筛选参数（tag / visibility / has / from / to / sort）
  //   → { items: [Post & { match: SearchMatch[] }], nextCursor, engine: 'fts'|'like'|'mixed', limited }
  r.get('/search', (c) => {
    const viewer = c.get('viewer');
    const q = searchQuery(c);
    const page = store.memos.searchPosts({ viewer, terms: q.terms, filters: q.filters, cursor: q.cursor, sort: q.sort, limit: q.limit });
    const items = presentMany(page.items, viewer);
    const details = store.memos.hitDetails(page.items.flatMap((p) => p._hits.filter((h) => h.isComment).map((h) => h.hitId)));
    return c.json({
      items: items.map((p, i) => ({ ...p, match: buildMatches(p, page.items[i]._hits, q.terms, details) })),
      nextCursor: page.nextCursor, engine: page.engine, limited: page.limited,
    });
  });

  // GET /api/posts/stats?scope=mine|visible&user=<id>&from=&to=&tz=（默认最近一年、UTC）
  r.get('/stats', (c) => c.json(statsResponse(c, store, c.get('viewer'))));

  // 快捷筛选（store/shortcuts.mjs）：只能管自己的
  r.get('/shortcuts', (c) => c.json({ items: store.shortcuts.list(c.get('userId')) }));
  r.post('/shortcuts', async (c) => c.json({ shortcut: store.shortcuts.create(c.get('userId'), await jsonBody(c)) }, 201));
  r.put('/shortcuts/order', async (c) => {
    const b = await jsonBody(c);
    if (Object.keys(b).some((k) => k !== 'ids')) throw new AppError(400, 'bad_shortcut', '请提交 {ids}');
    return c.json({ items: store.shortcuts.reorder(c.get('userId'), b.ids) });
  });
  r.get('/shortcuts/:sid', (c) => c.json({ shortcut: store.shortcuts.get(c.get('userId'), c.req.param('sid')) }));
  r.patch('/shortcuts/:sid', async (c) => c.json({ shortcut: store.shortcuts.update(c.get('userId'), c.req.param('sid'), await jsonBody(c)) }));
  r.delete('/shortcuts/:sid', (c) => { store.shortcuts.remove(c.get('userId'), c.req.param('sid')); return c.json({ ok: true }); });

  // 标签改名 / 删除（store/tag-ops.mjs）：只改自己的动态。
  //   POST /tags/preview {op: rename|delete, tag, to?, mode?} → { affected, samples: [{id, before, after}] }
  //   POST /tags/rename {from, to}                 → { job }（做完才返回；中途失败时 job.state = running，可 resume）
  //   POST /tags/delete {tag, mode?: 'unmark'|'remove'} → { job }
  //   GET  /tags/jobs?state=running → { items }；GET /tags/jobs/:jid → { job }；POST /tags/jobs/:jid/resume → { job }
  r.post('/tags/preview', async (c) => c.json(store.tagOps.preview(c.get('userId'), tagSpec(await jsonBody(c), 'preview'))));
  r.post('/tags/rename', async (c) => {
    const spec = tagSpec({ op: 'rename', ...(await jsonBody(c)) }, 'rename');
    const uid = store.tagOps.start(c.get('userId'), spec);
    return c.json({ job: store.tagOps.run(c.get('userId'), uid, tagRunOpts) });
  });
  r.post('/tags/delete', async (c) => {
    const spec = tagSpec({ op: TAG_OP_DELETE, ...(await jsonBody(c)) }, TAG_OP_DELETE);
    const uid = store.tagOps.start(c.get('userId'), spec);
    return c.json({ job: store.tagOps.run(c.get('userId'), uid, tagRunOpts) });
  });
  r.get('/tags/jobs', (c) => c.json({ items: store.tagOps.listRunning(c.get('userId')) }));
  r.get('/tags/jobs/:jid', (c) => c.json({ job: store.tagOps.get(c.get('userId'), c.req.param('jid')) }));
  r.post('/tags/jobs/:jid/resume', (c) => c.json({ job: store.tagOps.run(c.get('userId'), c.req.param('jid'), tagRunOpts) }));

  r.get('/tags', (c) => {
    const sort = c.req.query('sort') || 'count';
    if (!['count', 'recent', 'name'].includes(sort)) return apiError(c, 400, 'bad_filter', 'sort 只能是 count、recent 或 name');
    return c.json(store.memos.tagList({ viewer: c.get('viewer'), sort }));
  });

  r.get('/att/:id', (c) => serveAttachment(c, store, c.req.param('id'), c.get('viewer'), { imaging }));

  // 详情（第三批起带 relations：本条引用了谁 / 被谁引用，只含当前用户看得到的动态）。
  r.get('/:id', (c) => {
    const viewer = c.get('viewer');
    const a = visibleAny(c);
    const root = a.parent ?? a.row;
    const post = { ...presentOne(store.memos.get(root.uid), viewer), relations: relationsView(store, root, viewer) };
    return c.json(a.parent ? { post, commentId: a.row.uid } : { post });
  });
  r.get('/:id/relations', (c) => {
    const post = visible(c);
    return c.json(relationsView(store, post._row, c.get('viewer')));
  });

  r.post('/', bodyLimit({ maxSize: MAX_REQUEST_BYTES, onError: tooLarge }), async (c) => {
    const viewer = c.get('viewer');
    const form = await c.req.parseBody({ all: true }).catch(() => null);
    if (!form) return apiError(c, 400, 'bad_request', '请用表单提交动态');
    // multipart 里的文字字段按 HTML 规范会把换行变成 CRLF，这里统一回 LF（和 Memos 网页经 JSON 提交的一致）。
    const content = typeof form.content === 'string' ? form.content.replace(/\r\n?/g, '\n').trim() : '';
    const files = [form.files ?? [], form.images ?? []].flat().filter((f) => f instanceof File);
    const visibility = form.visibility === undefined || form.visibility === '' ? settings.getAll(viewer.userId).post_visibility : form.visibility;
    const draftRaw = form.draft;
    const draft = draftRaw === undefined || draftRaw === '' ? false
      : draftRaw === true || draftRaw === 'true' || draftRaw === '1' ? true
      : draftRaw === false || draftRaw === 'false' || draftRaw === '0' ? false
      : (() => { throw new AppError(400, 'bad_draft', 'draft 要是布尔值'); })();
    const attachmentIds = parseIds(form.attachmentIds);
    const participants = form.participants === undefined ? null : parseParticipantIds(form.participants);
    const mediaOrder = parseMediaOrder(form.mediaOrder);
    if (participants?.includes(viewer.userId)) throw new AppError(400, 'bad_participants', '作者不需要加到参与者里');
    for (const id of participants ?? []) {
      const u = store.users.getById(id);
      if (!u || u.disabled || !['user', 'admin'].includes(u.role)) throw new AppError(400, 'bad_participants', '参与者必须是启用中的家庭成员');
    }
    if (typeof visibility !== 'string') return apiError(c, 400, 'bad_visibility', '可见范围只能是 private、workspace 或 public');
    if (visibility === 'public' && viewer.isoIds?.has(viewer.userId)) return apiError(c, 400, 'public_disallowed', '这个账号不能发公开动态');
    if (draft && visibility !== 'private') throw new AppError(400, 'bad_draft', '草稿只能是私密动态');
    // 0.6.11：附件的拍摄位置（mediaMeta）、按引用附的图库媒体（libraryMedia），都是 JSON 文本字段（10-视频与嵌入-接口契约.md 追加 A / B）。
    const mediaMeta = parseMediaMeta(form.mediaMeta);
    const libraryRaw = parseLibraryMedia(form.libraryMedia, libOpts()) ?? [];
    if (!content && files.length === 0 && attachmentIds.length === 0 && libraryRaw.length === 0) return apiError(c, 400, 'empty_post', '写点什么或者选一个文件再发');
    if (files.length + attachmentIds.length + libraryRaw.length > MAX_FILES_PER_POST) return apiError(c, 400, 'too_many_files', `一条动态最多 ${MAX_FILES_PER_POST} 个附件`);
    if (mediaMeta.some((m) => (m.file !== undefined ? m.file >= files.length : !attachmentIds.includes(m.attachmentId)))) return apiError(c, 400, 'bad_media_meta', 'mediaMeta 指到了这次没有带的文件或附件');
    // 位置：multipart 里是一段 JSON 文本；空字符串 = 不带位置。
    let location = null;
    if (typeof form.location === 'string' && form.location.trim() !== '') {
      let raw;
      try { raw = JSON.parse(form.location); } catch { return apiError(c, 400, 'bad_location', '位置的格式不对'); }
      location = locationInput(raw, geoService) ?? null;
    } else if (form.location !== undefined && typeof form.location !== 'string') {
      return apiError(c, 400, 'bad_location', '位置的格式不对');
    }

    // 引用的动态（第三批）：multipart 里是 JSON 数组文本或逗号分隔的 id；空 = 不引用。
    let references = null;
    if (form.relations !== undefined && form.relations !== '') {
      let raw = form.relations;
      if (typeof raw !== 'string') return apiError(c, 400, 'bad_relations', '引用列表的格式不对');
      try { raw = raw.trim().startsWith('[') ? JSON.parse(raw) : raw.split(',').map((x) => x.trim()).filter(Boolean); } catch { return apiError(c, 400, 'bad_relations', '引用列表的格式不对'); }
      references = store.relations.resolveReferences(raw, viewer);
    }

    // 自定义显示时间（第四批）：空 = 现在。
    const displayTime = form.displayTime === undefined || form.displayTime === '' ? null : parseDisplayTime(form.displayTime);

    // 先做不碰磁盘的校验（正文长度、可见范围），再存文件。
    store.memos.checkContent(content, visibility);
    // 引用的图库条目：发的人自己要看得到（要问图库，所以在存文件之前做）。
    const libraryMedia = libraryRaw.length ? await requireEmbeds().checkLibraryRefs(viewer.userId, libraryRaw) : null;
    const uploaded = await saveUploads(store, viewer.userId, files, imaging);
    let post;
    try {
      post = store.memos.create({ creatorId: viewer.userId, content, visibility, attachmentIds: [...uploaded.map((a) => a.uid), ...attachmentIds], location, references, displayTime, libraryMedia, draft, participants, mediaOrder });
    } catch (err) {
      for (const a of uploaded) store.attachments.remove(a.uid);
      throw err;
    }
    if (mediaMeta.length) {
      for (const m of mediaMeta) store.attachments.setGeo(m.file !== undefined ? uploaded[m.file].uid : m.attachmentId, m.geo);
      post = store.memos.get(post.id);
    }
    // 动态发出去了：告诉图库提供方「这些条目被动态用了」（契约追加 C）。immich 的要问 Immich（写评分），等它记好保护名单再回（它不抛错）。
    if (libraryMedia?.length) {
      await embeds.assetsUsedInPost(libraryMedia, { memoUid: post.id, userId: viewer.userId });
      post = store.memos.get(post.id);
    }
    // 推送：不是 private 的，给 workspace 里其他启用用户推 posts.new（被 @ 的推 posts.mention）。放到后台，不等它。
    if (push?.enabled && post.visibility !== 'private') {
      push.background(() => push.postCreated({ authorId: viewer.userId, ctx: {}, post: { id: post.id, content: post.content, visibility: post.visibility, authorId: post.authorId } }));
    }
    // 这次请求里上传的照片若 EXIF 有拍摄位置，附件上带 gps（0.5.0，只在这个响应里给作者本人）。
    return c.json({ post: withUploadGps(presentMany([post], viewer, new Set())[0], uploaded) }, 201);
  });

  // 改动态时已有的图库照片按稳定身份保留（0.6.22，docs/19h）。待定照片要带 refId 才算同一张：
  // 还在等原件的看手机里的本地编号；等待期间已换成原件的，看它确实是由这条待定换来的。
  function isSameRef(old, ref, refId) {
    if (refId && refId !== old.refId) return false;
    if (!ref.pending) return old.provider === ref.provider && old.id === ref.id;
    if (!refId) return false;
    if (old.provider === 'pending') return old.id === ref.pending.localId;
    return Boolean(store.photoPending?.boundRef(old.refId));
  }

  r.patch('/:id', async (c) => {
    const body = await c.req.json().catch(() => null);
    const post = visible(c);
    const viewer = c.get('viewer');
    const author = canEdit(post._row, viewer);
    if (!author && !store.coedit.allowed(post._row, viewer)) return apiError(c, 403, 'forbidden', '不能共同编辑这条动态');
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(c, 400, 'bad_request', '请提交要修改的内容');
    const unknown = Object.keys(body).find((k) => !['content', 'visibility', 'attachmentIds', 'location', 'relations', 'displayTime', 'mediaMeta', 'libraryMedia', 'mediaOrder', 'baseRev', 'confirmPublic', 'draft'].includes(k));
    if (unknown || Object.keys(body).length === 0) return apiError(c, 400, 'bad_request', '请提交要修改的内容');
    const publishShared = body.draft === false && post._row.draft === 1 && store.candidates.isSharedDraft(post.id);
    const participantFields = publishShared ? ['content', 'mediaOrder', 'baseRev', 'draft', 'visibility'] : ['content', 'mediaOrder', 'baseRev'];
    if (!author && Object.keys(body).some((k) => !participantFields.includes(k))) return apiError(c, 403, 'forbidden', '参与者只能改正文或照片顺序；加减照片请用媒体接口');
    if (publishShared && !author && (body.visibility ?? 'workspace') !== 'workspace') return apiError(c, 403, 'forbidden', '参与者可以将这条草稿发布到家庭动态');
    store.coedit.checkBase(post.id, body.baseRev, body.content, post.content, !author || store.coedit.config(post.id).contributors.length > 0, viewer.userId);
    const observedRev = store.coedit.info(post.id).rev;
    if (publishShared && body.baseRev !== observedRev) throw new AppError(409, 'post_conflict', '草稿已改变，请刷新后确认再发');
    if (['attachmentIds', 'libraryMedia', 'mediaOrder'].some((k) => Object.hasOwn(body, k)) && body.baseRev !== undefined && body.baseRev !== observedRev) {
      throw new AppError(409, 'post_conflict', '照片列表已改变，请刷新或使用加减照片接口');
    }
    const changes = {};
    let draftChange;
    if (Object.hasOwn(body, 'draft')) {
      if (!author && !publishShared) return apiError(c, 403, 'forbidden', '家人不能改变草稿状态');
      if (typeof body.draft !== 'boolean') return apiError(c, 400, 'bad_draft', 'draft 要是布尔值');
      draftChange = body.draft;
      if (draftChange && (body.visibility ?? post.visibility) !== 'private') throw new AppError(400, 'bad_draft', '草稿只能是私密动态');
    }
    const mediaOrder = Object.hasOwn(body, 'mediaOrder') ? parseMediaOrder(body.mediaOrder) : undefined;
    const mediaListChanged = Object.hasOwn(body, 'attachmentIds') || Object.hasOwn(body, 'libraryMedia');
    const normalizedMediaOrder = mediaOrder === undefined ? undefined
      : (!mediaListChanged || !author ? store.coedit.validateMediaOrder(post.id, mediaOrder) : mediaOrder);
    if (Object.hasOwn(body, 'content')) {
      if (typeof body.content !== 'string') return apiError(c, 400, 'bad_request', '正文格式不对');
      changes.content = body.content.replace(/\r\n?/g, '\n').trim();
    }
    if (publishShared) changes.visibility = body.visibility ?? 'workspace';
    else if (Object.hasOwn(body, 'visibility')) changes.visibility = body.visibility;
    if (changes.visibility === 'public' && viewer.isoIds?.has(viewer.userId)) throw new AppError(400, 'public_disallowed', '这个账号不能发公开动态');
    if (Object.hasOwn(body, 'attachmentIds')) changes.attachmentIds = parseIds(body.attachmentIds);
    if (Object.hasOwn(body, 'location')) changes.location = locationInput(body.location, geoService);
    if (Object.hasOwn(body, 'relations')) changes.references = store.relations.resolveReferences(body.relations, viewer, post._row.id);
    if (Object.hasOwn(body, 'displayTime')) changes.displayTime = parseDisplayTime(body.displayTime);
    const nextContent = changes.content ?? post.content;
    const nextAtts = changes.attachmentIds ?? post.attachments;
    // 0.6.11：mediaMeta（只能指已有的附件）、libraryMedia（数组 = 整体替换）
    const mediaMeta = Object.hasOwn(body, 'mediaMeta') ? parseMediaMeta(body.mediaMeta, { allowFile: false }) : [];
    const nextAttIds = changes.attachmentIds ?? post.attachments.map((a) => a.id);
    if (mediaMeta.some((m) => !nextAttIds.includes(m.attachmentId))) return apiError(c, 400, 'bad_media_meta', 'mediaMeta 指到了不在这条动态上的附件');
    if (Object.hasOwn(body, 'libraryMedia')) {
      const raw = parseLibraryMedia(body.libraryMedia ?? [], libOpts()) ?? [];
      const existing = store.coedit.snapshot(post).libraryMedia;
      const source = Array.isArray(body.libraryMedia) ? body.libraryMedia : [];
      const taken = new Set();
      const retained = raw.map((ref, i) => {
        const old = existing.find((o) => !taken.has(o.refId) && isSameRef(o, ref, source[i]?.refId));
        if (old) taken.add(old.refId);
        return old;
      });
      const newRefs = raw.filter((ref, i) => !retained[i]);
      const resolved = newRefs.length ? await requireEmbeds().checkLibraryRefs(viewer.userId, newRefs) : [];
      let at = 0;
      changes.libraryMedia = raw.map((ref, i) => retained[i] ?? { ...resolved[at++], addedBy: viewer.userId });
    }
    const nextRefs = changes.libraryMedia ?? post.libraryMedia ?? [];
    if (nextAtts.length + nextRefs.length + (post.unavailableAttachments?.length ?? 0) > MAX_FILES_PER_POST) return apiError(c, 400, 'too_many_files', `一条动态最多 ${MAX_FILES_PER_POST} 个附件`);
    if (!nextContent && nextAtts.length === 0 && nextRefs.length === 0) return apiError(c, 400, 'empty_post', '动态不能既没有文字也没有附件');
    // 0.6.12：改之前的引用（带钉住的服务器），用来算这次去掉了哪些（immich 的「仍被引用」要撤）。
    const beforeRefs = changes.libraryMedia !== undefined
      ? (store.mediaRefs.forMemos([post._row.id]).get(post._row.id) ?? []).map((x) => ({ provider: x.provider, id: x.item_id, serverId: x.server_id ?? undefined }))
      : [];
    // 图库检查经过 await 后必须重新检查权限和版本，不能覆盖这期间的修改。
    const fresh = visible(c);
    if (!author && !store.coedit.allowed(fresh._row, viewer)) throw new AppError(403, 'forbidden', '不能共同编辑这条动态');
    if (publishShared && (fresh._row.draft !== 1 || store.coedit.rev(post.id) !== observedRev)) throw new AppError(409, 'post_conflict', '草稿已改变，请刷新后确认再发');
    if (author && ['attachmentIds', 'libraryMedia'].some((k) => Object.hasOwn(body, k)) && observedRev !== store.coedit.info(fresh.id).rev) throw new AppError(409, 'post_conflict', '动态已改变');
    let updated = store.memos.update(post.id, changes, { editorId: viewer.userId, baseRev: body.baseRev,
      ...(draftChange !== undefined ? { draft: draftChange } : {}), ...(normalizedMediaOrder !== undefined ? { mediaOrder: normalizedMediaOrder } : {}) });
    const deltaSummary = store.coedit.describe(store.coedit.revisionDelta(post.id));
    if (changes.libraryMedia !== undefined) {
      const keep = new Set(changes.libraryMedia.map((x) => `${x.provider}|${x.serverId ?? ''}|${x.id}`));
      const removed = beforeRefs.filter((x) => !keep.has(`${x.provider}|${x.serverId ?? ''}|${x.id}`));
      if (changes.libraryMedia.length || removed.length) await embeds?.assetsUsedInPost(changes.libraryMedia, { memoUid: post.id, userId: viewer.userId, removed });
    }
    if (mediaMeta.length) {
      for (const m of mediaMeta) store.attachments.setGeo(m.attachmentId, m.geo);
      updated = store.memos.get(post.id);
    }
    if (deltaSummary && push?.enabled && push.postCoedited) push.background(() => push.postCoedited({ editorId: viewer.userId, post: updated, contributors: store.coedit.config(post.id).contributors, summary: deltaSummary }));
    return c.json({ post: presentOne(store.memos.get(updated.id), viewer) });
  });

  r.delete('/:id', (c) => {
    const id = c.req.param('id');
    const viewer = c.get('viewer');
    const a = isValidUid(id) ? store.memos.access(id) : null;
    // 管理员可以按 ID 删看不到内容的动态；其他人看不到的一律 404。
    if (!a || (!canViewMemo(a.row, a.parent, viewer) && !viewer.isAdmin)) throw notFound();
    if (a.parent) throw isComment();
    if (!canDelete(a.row, viewer)) return apiError(c, 403, 'forbidden', '只有作者或管理员能删除这条动态');
    store.memos.remove(id);
    embeds?.postDeleted(id); // 0.6.12：immich 照片的「仍被引用」去掉（评分和保护名单不撤）
    return c.json({ ok: true });
  });

  r.put('/:id/pin', async (c) => {
    const post = visible(c);
    if (!canPinOrArchive(post._row, c.get('viewer'))) return apiError(c, 403, 'forbidden', '只有作者或管理员能置顶');
    const pinned = await boolBody(c, 'pinned', '请说明是置顶还是取消置顶');
    return c.json({ post: presentOne(store.memos.setPinned(post.id, pinned), c.get('viewer')) });
  });

  r.put('/:id/archive', async (c) => {
    const post = visible(c);
    if (!canPinOrArchive(post._row, c.get('viewer'))) return apiError(c, 403, 'forbidden', '只有作者或管理员能归档');
    const archived = await boolBody(c, 'archived', '请说明是归档还是恢复');
    return c.json({ post: presentOne(store.memos.setArchived(post.id, archived), c.get('viewer')) });
  });

  // 收藏：只能收藏自己看得到的动态（评论不能收藏）；取消收藏总是可以（动态可能已经看不到了）。
  r.put('/:id/fav', async (c) => {
    const id = c.req.param('id');
    if (!isValidUid(id)) throw notFound();
    const fav = await boolBody(c, 'fav', '请说明是收藏还是取消收藏');
    if (fav) visible(c);
    store.favs.set(c.get('userId'), id, fav);
    return c.json({ id, fav });
  });

  // ---- reaction ----

  r.get('/:id/reactions', (c) => {
    const a = visibleAny(c);
    return c.json({ items: store.reactions.detail(a.row.uid, c.get('userId')) });
  });

  r.put('/:id/reactions', async (c) => {
    const viewer = c.get('viewer');
    const a = visibleAny(c);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.type !== 'string' || typeof body.reacted !== 'boolean' || Object.keys(body).some((k) => !['type', 'reacted'].includes(k))) {
      return apiError(c, 400, 'bad_request', '请提交 {type, reacted}');
    }
    if (!canReact(a.row, a.parent, viewer)) throw archivedErr();
    // 加：表情必须在实例设置的列表里（修 §4.1-4）。取消：库里有什么都可以取消（管理员从列表里删掉的旧表情也能取消）。
    if (body.reacted && !store.instance.memoRelated().reactions.includes(body.type)) {
      return apiError(c, 400, 'bad_reaction', '不能用这个表情回应');
    }
    if (!body.reacted && (body.type.length === 0 || body.type.length > 64)) return apiError(c, 400, 'bad_reaction', '不能用这个表情回应');
    const changed = store.reactions.set(viewer.userId, a.row.uid, body.type, body.reacted);
    if (changed && body.reacted && push?.enabled) {
      const postId = a.parent ? a.parent.uid : a.row.uid;
      push.background(() => push.reactionAdded({ reactorId: viewer.userId, memo: { authorId: a.row.creator_id, postId, locateId: a.row.uid }, memoKey: a.row.uid, text: body.type }));
    }
    return c.json({ reactions: store.reactions.summaries([a.row.uid], viewer.userId).get(a.row.uid) ?? [] });
  });

  // ---- 评论 ----

  r.get('/:id/comments', (c) => {
    const viewer = c.get('viewer');
    const a = visibleAny(c);
    if (a.parent) throw isComment();
    const cursor = c.req.query('cursor') || '';
    if (cursor && !COMMENT_CURSOR.test(cursor)) return apiError(c, 400, 'bad_cursor', '翻页位置无效，请刷新后重试');
    const limit = c.req.query('limit') ? Number(c.req.query('limit')) : COMMENT_PAGE_SIZE;
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return apiError(c, 400, 'bad_request', 'limit 要是 1 到 50 的整数');
    const order = c.req.query('order') ?? 'asc';
    if (order !== 'asc' && order !== 'desc') return apiError(c, 400, 'bad_request', 'order 只能是 asc 或 desc');
    const page = store.memos.listComments(a.row, viewer, { cursor, limit, order });
    return c.json({ items: presentComments(page.items, a.row, viewer), nextCursor: page.nextCursor });
  });

  r.post('/:id/comments', bodyLimit({ maxSize: MAX_REQUEST_BYTES, onError: tooLarge }), async (c) => {
    const viewer = c.get('viewer');
    const a = visibleAny(c);
    if (a.parent) return apiError(c, 400, 'is_comment', '不能回复评论（评论只有一层）');
    if (!canComment(a.row, viewer)) throw archivedErr();
    const form = await c.req.parseBody({ all: true }).catch(() => null);
    if (!form) return apiError(c, 400, 'bad_request', '请用表单提交评论');
    if (form.location !== undefined) return apiError(c, 400, 'bad_location', '评论不能带位置');
    const content = typeof form.content === 'string' ? form.content.replace(/\r\n?/g, '\n').trim() : '';
    const files = [form.files ?? [], form.images ?? []].flat().filter((f) => f instanceof File);
    const attachmentIds = parseIds(form.attachmentIds);
    if (!content && files.length === 0 && attachmentIds.length === 0) return apiError(c, 400, 'empty_post', '写点什么或者选一个文件再发');
    if (files.length + attachmentIds.length > MAX_FILES_PER_POST) return apiError(c, 400, 'too_many_files', `一条评论最多 ${MAX_FILES_PER_POST} 个附件`);
    store.memos.checkContent(content);
    const uploaded = await saveUploads(store, viewer.userId, files, imaging);
    let result;
    try {
      result = store.memos.createComment({ post: a.row, creatorId: viewer.userId, content, attachmentIds: [...uploaded.map((x) => x.uid), ...attachmentIds] });
    } catch (err) {
      for (const x of uploaded) store.attachments.remove(x.uid);
      throw err;
    }
    if (push?.enabled) {
      const post = { id: a.row.uid, authorId: a.row.creator_id, visibility: result.comment.visibility };
      push.background(() => push.commentCreated({ commenterId: viewer.userId, ctx: {}, post, comment: { id: result.comment.id, content } }));
    }
    return c.json({ comment: presentComments([result.comment], a.row, viewer)[0] }, 201);
  });

  // 取 :id 这条动态下的 :cid 这条评论（关系对不上 → 404）。
  function commentOf(c) {
    const viewer = c.get('viewer');
    const id = c.req.param('id');
    const cid = c.req.param('cid');
    if (!isValidUid(id) || !isValidUid(cid)) throw notFound();
    const a = store.memos.access(cid);
    if (!a || !a.parent || a.parent.uid !== id) throw notFound();
    return { comment: a.row, post: a.parent, viewer };
  }

  r.patch('/:id/comments/:cid', async (c) => {
    const { comment, post, viewer } = commentOf(c);
    if (!store.coedit.canViewMemo(comment, post, viewer)) throw notFound();
    if (!canEditComment(comment, viewer)) return apiError(c, 403, 'forbidden', '只有评论者能修改这条评论');
    if (post.row_status !== 'NORMAL') throw archivedErr();
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(c, 400, 'bad_request', '请提交要修改的内容');
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((k) => !['content', 'attachmentIds'].includes(k))) return apiError(c, 400, 'bad_request', '请提交要修改的内容');
    const changes = {};
    if (Object.hasOwn(body, 'content')) {
      if (typeof body.content !== 'string') return apiError(c, 400, 'bad_request', '正文格式不对');
      changes.content = body.content.replace(/\r\n?/g, '\n').trim();
    }
    if (Object.hasOwn(body, 'attachmentIds')) changes.attachmentIds = parseIds(body.attachmentIds);
    const cur = store.memos.get(comment.uid);
    if (!(changes.content ?? cur.content) && (changes.attachmentIds ?? cur.attachments).length === 0) {
      return apiError(c, 400, 'empty_post', '评论不能既没有文字也没有附件');
    }
    const updated = store.memos.update(comment.uid, changes);
    return c.json({ comment: presentComments([updated], post, viewer)[0] });
  });

  r.delete('/:id/comments/:cid', (c) => {
    const { comment, post, viewer } = commentOf(c);
    // 看不到这条评论的人当它不存在；动态作者、管理员例外（要能清理自己动态下 / 全站的评论）。
    if (!store.coedit.canViewMemo(comment, post, viewer) && !viewer.isAdmin && post.creator_id !== viewer.userId) throw notFound();
    if (!canDeleteComment(comment, post, viewer)) return apiError(c, 403, 'forbidden', '只有评论者、动态作者或管理员能删除这条评论');
    store.memos.remove(comment.uid);
    return c.json({ ok: true });
  });

  return r;
}

export function attachmentRoutes({ store, sessions, imaging, config }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  // a 是 attachment 表的一行（id 是自增 ID，对外用 uid）。memoUids：Map<memo.id, row>，一次查完。
  const view = (a, memos) => ({
    ...attachmentView({ ...a, id: a.uid }),
    memoId: a.memo_id === null ? null : memos.get(a.memo_id)?.uid ?? null,
    createdAt: new Date(a.created_ts * 1000).toISOString(),
  });
  const viewMany = (rows) => {
    const memos = store.memos.rowsByIds(rows.map((a) => a.memo_id).filter((x) => x !== null));
    return rows.map((a) => view(a, memos));
  };
  const nf = () => new AppError(404, 'not_found', '找不到这个附件，或者你看不到它');

  r.post('/', bodyLimit({ maxSize: MAX_REQUEST_BYTES, onError: tooLarge }), async (c) => {
    // 外链附件（第四批，F25）：JSON {externalUrl, filename?}。
    if ((c.req.header('content-type') ?? '').toLowerCase().startsWith('application/json')) {
      const body = await c.req.json().catch(() => null);
      if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(c, 400, 'bad_request', '请提交 {externalUrl}');
      const ext = parseExternalAttachment(body, [new URL(config.publicOrigin).hostname]);
      const a = store.attachments.createExternal({ creatorId: c.get('userId'), ...ext });
      return c.json({ attachment: viewMany([a])[0] }, 201);
    }
    const form = await c.req.parseBody().catch(() => null);
    const file = form?.file;
    if (!(file instanceof File)) return apiError(c, 400, 'bad_request', '请选择一个文件');
    const [a] = await saveUploads(store, c.get('userId'), [file], imaging);
    // gps：照片 EXIF 里有拍摄位置时带 {lat, lng}（0.5.0，只在这个响应里给上传者本人；读不到就不带这个键）。
    const view0 = viewMany([a])[0];
    return c.json({ attachment: a._gps ? { ...view0, gps: a._gps } : view0 }, 201);
  });

  r.get('/', (c) => c.json({ items: viewMany(store.attachments.listOwn(c.get('userId'), { unused: c.req.query('unused') === '1' })), nextCursor: null }));

  r.get('/:id', (c) => {
    const id = c.req.param('id');
    const a = isValidUid(id) ? store.attachments.get(id) : null;
    const memo = a && a.memo_id !== null ? store.memos.getRowById(a.memo_id) : null;
    const parent = memo ? store.memos.parentRowOf(memo.id) : null;
    const visible = a && (store.coedit?.canViewMemo
      ? (memo ? store.coedit.canViewMemo(memo, parent, c.get('viewer')) : canViewAttachment(a, memo, c.get('viewer'), parent))
      : canViewAttachment(a, memo, c.get('viewer'), parent));
    if (!visible) throw nf();
    return c.json({ attachment: viewMany([a])[0] });
  });

  r.delete('/:id', (c) => {
    const id = c.req.param('id');
    const a = isValidUid(id) ? store.attachments.get(id) : null;
    if (!a || a.creator_id !== c.get('userId')) throw nf();
    if (store.photoPending?.usedPreview(id)) {
      return apiError(c, 409, 'used_in_post', '这张小图正在等待原件，不能删除');
    }
    store.attachments.remove(id);
    return c.json({ ok: true });
  });

  // 改文件名（第四批）：只有上传者（0.26.2 是作者或管理员；NWeb 的附件只归上传者管）。{filename} → { attachment }。
  // 规则：去掉首尾空白后照 0.26.2 的文件名规则（不含 / \、不以空格或点开头结尾、不是 ..），最长 200 字节；不改文件本身、不改顺序。
  r.patch('/:id', async (c) => {
    const id = c.req.param('id');
    const a = isValidUid(id) ? store.attachments.get(id) : null;
    if (!a || a.creator_id !== c.get('userId')) throw nf();
    const body = await c.req.json().catch(() => null);
    // 0.6.11：也可以改拍摄位置 {lat, lng, takenAt}（契约追加 A）；只带这几项时不改文件名。
    const GEO = ['lat', 'lng', 'takenAt'];
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.keys(body).length > 0 && Object.keys(body).every((k) => GEO.includes(k))) {
      return c.json({ attachment: viewMany([store.attachments.setGeo(id, parseGeo(body))])[0] });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'filename' && !GEO.includes(k)) || typeof body.filename !== 'string') {
      return apiError(c, 400, 'bad_request', '请提交 {filename}');
    }
    if (Object.keys(body).some((k) => GEO.includes(k))) store.attachments.setGeo(id, parseGeo(body));
    const name = body.filename.trim().normalize('NFC');
    if (!isValidStoredFilename(name) || Buffer.byteLength(name) > 200 || /[\u0000-\u001f\u007f<>:"|?*]/.test(name)) {
      return apiError(c, 400, 'bad_filename', '文件名不能为空，不能有 / \\ 和控制字符，不能以空格或点开头结尾，最长 200 字节');
    }
    return c.json({ attachment: viewMany([store.attachments.rename(id, name)])[0] });
  });

  return r;
}
