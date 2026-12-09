// 0.6.11 的视频接口：上传通道、快速截取与任务、吸附、拍摄、「;」搜索、动态里的视频卡与按引用附的图库媒体、管理员的上传设置与回收文件夹。
// 形状、错误码全部写在 10-视频与嵌入-接口契约.md；这里只做参数读取和转交（逻辑在 video/service.mjs、video/embed.mjs）。
//
//   /api/videos（登录且已绑定 Emby）
//     POST   /uploads                         开始 / 续传        PUT  /uploads/:id/chunks/:index   传一片
//     GET    /uploads、/uploads/:id            POST /uploads/:id/complete        DELETE /uploads/:id
//     PATCH  /uploads/:id                     GET  /uploads/:id/frame?t=&w=      PUT    /uploads/:id/cover
//     GET    /uploads/:id/stream              POST /uploads/:id/publish
//     POST   /item/:id/clips                  POST /item/:id/snap               POST   /item/:id/captures
//     GET    /jobs[?active=1]、/jobs/:id       DELETE /jobs/:id                  POST   /jobs/:id/retry
//     GET    /captures/:id[/image]            POST /captures/:id/hold|send      DELETE /captures/:id
//     GET    /mine                            GET/PATCH /item/:id/meta          PUT /item/:id/cover   DELETE /item/:id
//   /api/embed/search?service=videos&q=
//   /api/posts/:id/embeds…、/api/posts/:id/media/:refId（登录）；/api/public/posts/… 同形（访客，只认公开动态）
//   /api/admin/media/upload、/api/admin/media/trash…（管理员）

import { Hono } from 'hono';
import { serveAttachment } from './files.mjs';
import { createReadStream, statSync } from 'node:fs';
import { Readable } from 'node:stream';
import { apiError, AppError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { requireLogin, requireAdmin } from './auth.mjs';
import { publicGate } from './media.mjs';
import { handle, proxyResponse, requestInfo, etagMatches, isValidTag } from '../media/http.mjs';
import { isValidUid } from '../store/codec.mjs';
import { CHUNK_SIZE } from '../video/service.mjs';
import { extOf } from '../video/links.mjs';

const WIDTHS = [160, 320, 480, 640, 960, 1280, 1920, 2560];
const MIME = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', avi: 'video/x-msvideo', ts: 'video/mp2t', m2ts: 'video/mp2t',
  mpg: 'video/mpeg', mpeg: 'video/mpeg', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', '3gp': 'video/3gpp' };

const jsonBody = async (c) => { const b = await c.req.json().catch(() => null); return b && typeof b === 'object' && !Array.isArray(b) ? b : {}; };
async function bytesBody(c, max) {
  const len = Number(c.req.header('content-length') ?? 0);
  if (len > max) throw new AppError(413, 'too_large', '内容太大了');
  const buf = Buffer.from(await c.req.arrayBuffer());
  if (buf.length > max) throw new AppError(413, 'too_large', '内容太大了');
  return buf;
}

// 本地文件，支持单段 Range（上传后的预览用）。
function fileResponse(c, path, contentType) {
  const size = statSync(path).size;
  const headers = { 'content-type': contentType, 'accept-ranges': 'bytes', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };
  const m = /^bytes=(\d*)-(\d*)$/.exec(c.req.header('range') ?? '');
  if (m && (m[1] !== '' || m[2] !== '')) {
    let start = m[1] === '' ? Math.max(0, size - Number(m[2])) : Number(m[1]);
    let end = m[1] === '' || m[2] === '' ? size - 1 : Math.min(size - 1, Number(m[2]));
    if (start >= size || start > end) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${size}` } });
    return new Response(Readable.toWeb(createReadStream(path, { start, end })), { status: 206, headers: { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': String(end - start + 1) } });
  }
  return new Response(size ? Readable.toWeb(createReadStream(path)) : null, { status: 200, headers: { ...headers, 'content-length': String(size) } });
}

export function videoExtraRoutes(deps) {
  const { media, video, sessions, store } = deps;
  const r = new Hono();
  const login = requireLogin({ sessions });
  const viewer = (c) => media.viewer(c.get('userId'));
  const who = (c) => ({ userId: c.get('userId'), isAdmin: c.get('viewer')?.isAdmin === true });
  // on.get / on.post / on.put / on.patch / on.del：登录 + 统一的错误输出
  const mk = (method) => (path, fn) => r[method](path, login, handle(fn));
  const on = { get: mk('get'), post: mk('post'), put: mk('put'), patch: mk('patch'), del: (path, fn) => r.delete(path, login, handle(fn)) };

  // ---- 上传 ----
  on.post('/uploads', async (c) => {
    const out = await video.createUpload(viewer(c), await jsonBody(c));
    return c.json({ upload: out.upload }, out.created ? 201 : 200);
  });
  on.get('/uploads', (c) => { viewer(c); return c.json({ items: video.listUploads(c.get('userId')) }); });
  on.get('/uploads/:id', (c) => c.json({ upload: video.getUpload(c.get('userId'), c.req.param('id')) }));
  on.put('/uploads/:id/chunks/:index', async (c) => {
    const index = Number(c.req.param('index'));
    const bytes = await bytesBody(c, CHUNK_SIZE);
    return c.json(await video.putChunk(c.get('userId'), c.req.param('id'), /^\d{1,9}$/.test(c.req.param('index')) ? index : -1, bytes));
  });
  on.post('/uploads/:id/complete', async (c) => c.json(await video.completeUpload(c.get('userId'), c.req.param('id'))));
  on.del('/uploads/:id', (c) => { video.cancelUpload(c.get('userId'), c.req.param('id')); return c.json({ ok: true }); });
  on.patch('/uploads/:id', async (c) => c.json(await video.patchUpload(viewer(c), c.req.param('id'), await jsonBody(c))));
  on.get('/uploads/:id/frame', async (c) => {
    const w = c.req.query('w');
    const bytes = await video.uploadFrame(c.get('userId'), c.req.param('id'), Number(c.req.query('t') ?? 0), w === undefined ? undefined : Number(w));
    return new Response(bytes, { headers: { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'content-length': String(bytes.length) } });
  });
  on.put('/uploads/:id/cover', async (c) => c.json(video.putUploadCover(c.get('userId'), c.req.param('id'), await bytesBody(c, 20 * 1024 * 1024 + 1))));
  on.get('/uploads/:id/stream', (c) => {
    const { upload, path } = video.draftFile(c.get('userId'), c.req.param('id'));
    return fileResponse(c, path, MIME[extOf(upload.fileName)] ?? 'application/octet-stream');
  });
  on.post('/uploads/:id/publish', async (c) => c.json(await video.publishUpload(viewer(c), c.req.param('id'), await jsonBody(c)), 202));

  // ---- 截取、吸附、任务 ----
  on.post('/item/:id/clips', async (c) => c.json({ job: await video.createClip(viewer(c), c.req.param('id'), await jsonBody(c)) }, 202));
  on.get('/item/:id/cuts', async (c) => c.json(await video.cuts(viewer(c), c.req.param('id'), { from: c.req.query('from'), to: c.req.query('to') })));
  on.post('/item/:id/snap', async (c) => c.json(await video.snap(viewer(c), c.req.param('id'), await jsonBody(c))));
  on.get('/jobs', (c) => c.json({ items: video.listJobs(c.get('userId'), { active: c.req.query('active') === '1' }) }));
  on.get('/jobs/:id', (c) => c.json({ job: video.getJob(c.get('userId'), c.req.param('id')) }));
  on.del('/jobs/:id', (c) => c.json({ job: video.cancelJob(c.get('userId'), c.req.param('id')) }));
  on.post('/jobs/:id/retry', (c) => c.json({ job: video.retryJob(c.get('userId'), c.req.param('id')) }));

  // ---- 拍摄 ----
  on.post('/item/:id/captures', async (c) => {
    const form = await c.req.parseBody().catch(() => null);
    if (!form) throw new AppError(400, 'bad_request', '请用表单提交');
    const image = form.image instanceof File ? new Uint8Array(await form.image.arrayBuffer()) : null;
    const capture = await video.createCapture(viewer(c), c.req.param('id'), {
      positionSec: Number(form.positionSec), image, visibility: typeof form.visibility === 'string' && form.visibility ? form.visibility : undefined,
    });
    return c.json({ capture }, 201);
  });
  on.get('/captures/:id', (c) => c.json({ capture: video.getCapture(c.get('userId'), c.req.param('id')) }));
  on.get('/captures/:id/image', (c) => {
    const { bytes, type } = video.captureImage(c.get('userId'), c.req.param('id'));
    return new Response(bytes, { headers: { 'content-type': type, 'cache-control': 'private, no-store', 'content-length': String(bytes.length) } });
  });
  on.post('/captures/:id/hold', (c) => c.json({ capture: video.holdCapture(c.get('userId'), c.req.param('id')) }));
  on.post('/captures/:id/send', async (c) => {
    const out = await video.sendCapture(c.get('userId'), c.req.param('id'), await jsonBody(c));
    return c.json({ capture: out.capture, post: deps.presentPost(store.memos.get(out.postId), c.get('viewer')) }, 201);
  });
  on.del('/captures/:id', (c) => { video.discardCapture(c.get('userId'), c.req.param('id')); return c.json({ ok: true }); });

  // ---- 已入库的：我的、元数据、封面、删除 ----
  on.get('/mine', (c) => {
    const cur = c.req.query('cursor');
    if (cur !== undefined && cur !== '' && !/^\d{1,16}$/.test(cur)) throw new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载');
    const page = video.listMine(c.get('userId'), { before: cur ? Number(cur) : null });
    return c.json({ items: page.items.map((it) => ({ ...it, thumb: `/api/videos/item/${it.itemId}/image/Primary` })), nextCursor: page.next ? String(page.next) : null });
  });
  on.get('/item/:id/meta', async (c) => c.json({ meta: await video.readMeta(who(c), c.req.param('id')) }));
  on.patch('/item/:id/meta', async (c) => c.json({ meta: await video.writeMeta(who(c), c.req.param('id'), await jsonBody(c)) }));
  on.put('/item/:id/cover', async (c) => { await video.writeCover(who(c), c.req.param('id'), await bytesBody(c, 20 * 1024 * 1024 + 1)); return c.json({ ok: true }); });
  // 被动态按引用用过的条目不能删（409 used_in_post，契约追加 C）。
  on.del('/item/:id', async (c) => { deps.embeds.assertNotUsed(c.req.param('id')); await video.trashItem(who(c), c.req.param('id')); return c.json({ ok: true }); });

  return r;
}

export function embedSearchRoutes(deps) {
  const { media, embeds, sessions } = deps;
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  r.get('/search', handle(async (c) => {
    if ((c.req.query('service') ?? 'videos') !== 'videos') throw new MediaError(400, 'bad_service', '现在只能搜视频服务');
    const q = c.req.query('q') ?? '';
    if (q.length > 200) throw new MediaError(400, 'bad_request', '搜索词太长了');
    const limitText = c.req.query('limit');
    const limit = limitText === undefined || limitText === '' ? 8 : Number(limitText);
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new MediaError(400, 'bad_request', 'limit 要在 1 到 20 之间');
    return c.json(await embeds.search(media.viewer(c.get('userId')), { q, limit }));
  }));
  return r;
}

// 动态里的视频卡和按引用附的图库媒体。anonymous：挂在 /api/public/posts（只认公开动态，按来源限速）。
export function postEmbedRoutes(deps, { anonymous = false } = {}) {
  const { store, embeds, sessions } = deps;
  const r = new Hono();
  const base = anonymous ? '/api/public/posts' : '/api/posts';
  // A post can be withdrawn or its library permissions revoked between two
  // Range requests. A cached poster or segment must go through cardAccess again.
  r.use('/:id/embeds/*', async (c, next) => {
    await next();
    c.header('Cache-Control', 'private, no-store');
  });
  const pre = [];
  const imgPre = [];
  const embedStreamPre = [];
  const streamPre = [];
  if (anonymous) {
    const gate = publicGate(deps);
    // 公开动态里的媒体也只给真正的匿名访客；有效登录会话不能借 /api/public 绕过自己的 Emby 绑定和权限。
    pre.push(gate.anonymous, gate.api);
    imgPre.push(gate.anonymous, gate.images);
    embedStreamPre.push(gate.anonymous, gate.stream);
    // 按引用附的公开图库媒体保留原有 gate.stream 行为；本修复只收紧视频卡端点。
    streamPre.push(gate.stream);
  } else {
    const login = requireLogin({ sessions });
    pre.push(login); imgPre.push(login); embedStreamPre.push(login); streamPre.push(login);
  }
  const notFound = () => new AppError(404, 'not_found', '这条动态不存在，或者你看不到它');
  // 请求者看得到的那条动态（或评论）在库里的行。
  function row(c) {
    const id = c.req.param('id');
    const a = isValidUid(id) ? store.memos.access(id) : null;
    if (!a || !store.coedit.canViewMemo(a.row, a.parent, anonymous ? null : c.get('viewer'))) throw notFound();
    return a.row;
  }
  const prefix = (c) => `${base}/${c.req.param('id')}/embeds/${c.req.param('itemId')}`;

  const viewer = (c) => anonymous ? null : c.get('viewer');
  r.get('/:id/embeds', ...pre, handle(async (c) => c.json({ items: await embeds.cardsOf(row(c), `${base}/${c.req.param('id')}`, viewer(c)) })));

  r.get('/:id/embeds/:itemId/image/:type', ...imgPre, handle(async (c) => {
    const type = c.req.param('type');
    const tag = c.req.query('v');
    if (!['Primary', 'Thumb', 'Backdrop'].includes(type) || !isValidTag(tag)) throw new MediaError(400, 'bad_request', '图片参数不对');
    const wText = c.req.query('w');
    let maxWidth = type === 'Primary' ? 640 : 1280;
    if (wText !== undefined) {
      const w = Number(wText);
      if (!Number.isFinite(w) || w <= 0) throw new MediaError(400, 'bad_request', '图片宽度不对');
      maxWidth = WIDTHS.find((x) => x >= w) ?? WIDTHS.at(-1);
    }
    const id = c.req.param('itemId');
    const { v } = await embeds.cardAccess(row(c), id, viewer(c));
    const etag = `"e.${id}.${type}.${maxWidth}.${tag || '0'}"`;
    const cache = 'private, no-store';
    if (etagMatches(c, etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': cache } });
    const res = await deps.media.call(() => v.src.fetchImage(v.cred, id, { type, index: type === 'Backdrop' ? 0 : undefined, maxWidth, quality: 90, tag: tag || undefined }, requestInfo(c)), { viewer: v });
    return proxyResponse(res, { cache, etag });
  }));

  r.get('/:id/embeds/:itemId/stream', ...embedStreamPre, handle(async (c) => {
    const { v } = await embeds.cardAccess(row(c), c.req.param('itemId'), viewer(c));
    return embeds.playback.stream(c, v, c.req.param('itemId'), prefix(c));
  }));
  r.get('/:id/embeds/:itemId/hls/*', ...embedStreamPre, handle(async (c) => {
    const { v } = await embeds.cardAccess(row(c), c.req.param('itemId'), viewer(c));
    const sub = decodeURIComponent(c.req.path.split(`${prefix(c)}/hls/`)[1] ?? '');
    return embeds.playback.hls(c, v, c.req.param('itemId'), sub, prefix(c));
  }));
  r.get('/:id/embeds/:itemId/subtitles/:index', ...pre, handle(async (c) => {
    const index = Number(c.req.param('index').replace(/\.vtt$/, ''));
    if (!Number.isInteger(index) || index < 0 || index > 999) throw new MediaError(404, 'media_not_found', '没有这条字幕');
    const { v } = await embeds.cardAccess(row(c), c.req.param('itemId'), viewer(c));
    return embeds.playback.subtitle(c, v, c.req.param('itemId'), index);
  }));

  // 按引用附的图库媒体：缩略图 / 原图（照片）/ 直通流（视频）。
  r.get('/:id/media/:refId', ...streamPre, handle(async (c) => {
    const memo = row(c);
    const access = await embeds.refAccess(memo, c.req.param('refId'));
    if (access.pending) {
      return serveAttachment(c, deps.store, access.pending.preview_attachment_id,
        { userId: access.ownerId, isAdmin: false }, { cache: 'private', imaging: deps.imaging });
    }
    const edited = access.immich && deps.media.photoEdit?.identities.find(access.ref.server_id, access.ref.item_id)?.revision > 0;
    const cache = edited || memo.draft === 1 ? 'private, no-store' : anonymous ? 'public, max-age=300' : 'private, max-age=3600';
    // 0.6.12：Immich 的引用用发帖人的绑定取（video/embed.mjs fetchRef）。缩略图要的宽度 ≤ 320 给 Immich 的小缩略图，其余给预览图（最大就到预览图，不给原件）。
    if (access.immich) {
      const w = Number(c.req.query('w') ?? 640);
      const size = c.req.query('thumbnail') === 'true' && Number.isFinite(w) && w > 0 && w <= 320 ? 'thumb' : 'preview';
      return proxyResponse(await embeds.fetchRef(access, { size }, requestInfo(c)), { cache });
    }
    const { v, ref } = access;
    if (c.req.query('thumbnail') === 'true') {
      const w = Number(c.req.query('w') ?? 640);
      const maxWidth = Number.isFinite(w) && w > 0 ? (WIDTHS.find((x) => x >= w) ?? WIDTHS.at(-1)) : 640;
      const res = await deps.media.call(() => v.src.fetchImage(v.cred, ref.item_id, { type: 'Primary', maxWidth, quality: 90 }, requestInfo(c)), { viewer: v });
      return proxyResponse(res, { cache });
    }
    const res = await deps.media.call(() => (ref.type === 'video' ? v.src.fetchVideo(v.cred, ref.item_id, {}, requestInfo(c)) : v.src.fetchOriginal(v.cred, ref.item_id, requestInfo(c))), { viewer: v });
    return proxyResponse(res, { cache });
  }));

  return r;
}

export function adminVideoRoutes(deps) {
  const { video, sessions } = deps;
  const r = new Hono();
  const pre = [requireLogin({ sessions }), requireAdmin()];
  r.put('/upload', ...pre, handle(async (c) => {
    await video.setUploadConfig(await c.req.json().catch(() => null), c.get('userId'));
    return c.json(await deps.adminMediaView());
  }));
  r.get('/trash', ...pre, handle((c) => c.json({ items: video.listTrash() })));
  r.delete('/trash/:id', ...pre, handle((c) => { video.purgeTrash(c.req.param('id')); return c.json({ ok: true }); }));
  r.post('/trash/:id/restore', ...pre, handle(async (c) => { await video.restoreTrash(c.req.param('id')); return c.json({ ok: true }); }));
  return r;
}
