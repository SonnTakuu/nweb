// 照片接口（03-媒体来源.md 第 5.3 节），全部要求登录。数据来自管理员指定的唯一一个「家庭照片与视频」库，照片和视频混排。
//   GET /api/photos?view=grid&cursor=&limit=&kind=&order=   时间线（拍摄时间，默认最新在前；order=asc 最早在前），游标分页，不返回总数；kind=photo|video 只看一种（默认全部）
//   GET /api/photos?view=fav&cursor=&limit=&kind=&order=    收藏（只有登录版；排序同上）
//   GET /api/photos/folders?path=&cursor=&limit=&kind=&order= 按路径逐层的相册：子文件夹（按名字，每个最多 4 张最新的封面）+ 本层条目（kind、order 同上）
//   「拍摄时间」= Emby 的 PremiereDate；没有时（常见于家庭视频）用 DateCreated（文件日期 / 入库日期）。两者混排的做法见 emby.mjs 的 listByDate（0.6.29 videofix）。
//   GET /api/photos/:id                               详情
//   GET /api/photos/:id/image?size=thumb|preview|original&v=
//   GET /api/photos/:id/stream?mode=auto|direct       视频直通（支持 Range），不能直通时 303 到 HLS
//   GET /api/photos/:id/hls/*                          HLS 播放列表与分片
//   POST /api/photos/:id/progress  视频的播放会话上报，请求体和返回同 /api/videos/item/:id/progress
//   PUT /api/photos/:id/read {read}、PUT /api/photos/:id/fav {fav}
//
// 匿名版（photoRoutes(deps, { anonymous: true })，挂在 /api/public/photos）：只读、只看标了 public 的照片库，经服务账号；
//   没有 read/fav 写接口；progress 校验请求体后直接 200 {recorded:false}（不上报、不碰 Emby）；图片最大 preview（size=original 400）；详情里 original 为 null、相机信息去掉 GPS、path 只给库内相对路径；
//   带有效登录会话 → 403 emby_not_bound；按来源限速（见 routes/media.mjs 的 publicGate）。
//
// 01-架构.md 第 3 节原来写的 /api/albums、/api/img/:id、PUT /api/photos/:id/state 以这里为准（见 03-媒体来源.md 第 5 节「和旧清单的对应」）。

import { Hono } from 'hono';
import { MediaError } from '../media/service.mjs';
import { mediaAuth, publicGate } from './media.mjs';
import {
  handle, requireItemId, parseLimit, proxyResponse, requestInfo, etagMatches, imageCacheHeader, isValidTag, mediaInfo,
} from '../media/http.mjs';
import { decodeCursor, encodeCursor, relDir } from '../media/util.mjs';
import { createPlayback, parseProgress } from '../media/playback.mjs';
import { jpegSize } from '../media/trickplay.mjs';

const PAGE = 100;
const MAX_PAGE = 200;
const FOLDER_PAGE = 100;
const MAX_FOLDERS = 2000;   // 一层里最多列这么多个子文件夹
const COVER_FOLDERS = 200;  // 最多给这么多个子文件夹找封面
const COVER_BUDGET_MS = 4000; // 找封面的总时间上限；超时的文件夹本次 covers 为空，后台继续查完进缓存
const COVER_CONCURRENCY = 6;
const MAX_DEPTH = 32;

// size → 来源图片的最大边长和质量。thumb 给网格，preview 给查看页（兼顾 iPad Pro 13 的宽度），original 是原文件。
const SIZES = {
  thumb: { maxWidth: 640, maxHeight: 640, quality: 85 },
  preview: { maxWidth: 2048, maxHeight: 2048, quality: 90 },
};

// T-362：照片没有宽高时的兜底比例。先用 Emby 的 PrimaryImageAspectRatio（照片转正后的比例）；连它也没有，就读一张小缩略图
// （Emby 缩放出的图已按 EXIF 转正）量比例，按 条目+图片标签 记在进程里，下次列表直接给。只补比例，不编造像素宽高。
const RATIO_CACHE_MAX = 20_000;
const RATIO_PROBE = { maxWidth: 160, maxHeight: 160, quality: 60 };
const RATIO_PROBE_CONCURRENCY = 4;
const RATIO_PROBE_BUDGET_MS = 1500;
const goodRatio = (x) => typeof x === 'number' && Number.isFinite(x) && x > 0.01 && x < 100;

const notAvailable = () => new MediaError(404, 'photos_unavailable', '照片服务还没有设置，或者你在 Emby 里看不到这个库');

export function photoRoutes(deps, { anonymous = false } = {}) {
  const { media } = deps;
  const r = new Hono();
  const base = anonymous ? '/api/public/photos' : '/api/photos';
  // 中间件：登录版 requireLogin；匿名版只放行未登录 + 按类别限速（图片、流、其余）。
  let gate = null;
  if (anonymous) {
    gate = publicGate(deps);
    r.use('*', gate.anonymous);
    r.use('/:id/image', gate.images);
    r.use('/:id/stream', gate.stream);
    r.use('/:id/hls/*', gate.stream);
    r.use('*', async (c, next) => (/\/(image|stream)$|\/hls\//.test(c.req.path) ? next() : gate.api(c, next)));
  } else {
    r.use('*', mediaAuth(deps).login);
  }
  const playback = createPlayback({ media, log: deps.log });

  async function ctx(c) {
    const v = anonymous ? media.publicViewer() : media.viewer(c.get('userId'));
    const lib = await media.photoLibrary(v);
    if (!lib) throw notAvailable();
    return { v, lib };
  }

  // 条目必须属于照片库（防止用别的库的条目 ID 来取图）。
  async function checked(c, id) {
    const { v, lib } = await ctx(c);
    requireItemId(id);
    const libId = await media.libraryOf(v, id, [lib.id]);
    if (!libId) throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
    return { v, lib };
  }

  const thumbUrl = (it) => `${base}/${it.id}/image?size=thumb${it.images.primary ? `&v=${it.images.primary}` : ''}`;

  const ratioCache = new Map();
  const ratioKey = (it) => `${it.id}|${it.images?.primary ?? ''}`;
  function ratioOf(it) {
    if (it.w > 0 && it.h > 0) return it.w / it.h;
    if (it.kind === 'photo' && goodRatio(it.aspect)) return it.aspect;
    return ratioCache.get(ratioKey(it)) ?? null;
  }
  // 只对「宽高、比例都没有、又有缩略图」的条目量一次；限并发、限总时长，量不到的本次照旧（前端按方形），不挡列表。
  async function fillRatios(v, items) {
    // 只量照片：视频的封面可能是海报（比例和画面无关），而且网格取视频封面的次数要和以前一样（videofix3）。
    const queue = items.filter((it) => it.kind === 'photo' && ratioOf(it) === null && it.images?.primary);
    if (!queue.length) return;
    const deadline = Date.now() + RATIO_PROBE_BUDGET_MS;
    async function worker() {
      while (queue.length && Date.now() < deadline) {
        const it = queue.shift();
        try {
          const res = await media.call(() => v.src.fetchImage(v.cred, it.id, { type: 'Primary', ...RATIO_PROBE, tag: it.images.primary }), { viewer: v });
          const size = jpegSize(new Uint8Array(await res.arrayBuffer()));
          const ratio = size && size.height > 0 ? size.width / size.height : null;
          if (goodRatio(ratio)) {
            if (ratioCache.size >= RATIO_CACHE_MAX) ratioCache.delete(ratioCache.keys().next().value);
            ratioCache.set(ratioKey(it), ratio);
          }
        } catch { /* 量不到就算了，下次再试 */ }
      }
    }
    await Promise.all(Array.from({ length: RATIO_PROBE_CONCURRENCY }, worker));
  }

  function present(v, it, reads) {
    const u = media.userView(v, it);
    const out = {
      id: it.id, kind: it.kind === 'video' ? 'video' : 'photo', w: it.w, h: it.h, ratio: ratioOf(it), takenAt: it.takenAt,
      thumb: thumbUrl(it), read: reads.get(it.id) ?? false, fav: u.fav,
    };
    if (out.kind === 'video') out.duration = it.durationSec;
    return out;
  }

  // kind=photo|video：只看照片或只看视频（前端标题菜单里的「只看照片 / 只看视频」）。交给 Emby 的 IncludeItemTypes 过滤，不在这里翻多页凑数。
  function kindsOf(c) {
    const k = c.req.query('kind') ?? 'all';
    if (k === 'all' || k === '') return ['photo', 'video'];
    if (k === 'photo' || k === 'video') return [k];
    throw new MediaError(400, 'bad_request', 'kind 只能是 all、photo 或 video');
  }

  // 游标是两路偏移 {d, a}（见 emby.mjs listByDate）。
  const okOff = (x) => Number.isInteger(x) && x >= 0 && x <= 10_000_000;
  function cursorOf(c) {
    const cur = decodeCursor(c.req.query('cursor'));
    if (cur === undefined || (cur && (!okOff(cur.d) || !okOff(cur.a)))) {
      throw new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载');
    }
    return cur ?? null;
  }
  function orderOf(c) {
    const o = c.req.query('order') ?? 'desc';
    if (o !== 'desc' && o !== 'asc') throw new MediaError(400, 'bad_request', 'order 只能是 desc（最新在前）或 asc（最早在前）');
    return o;
  }

  // ---- 时间线 ----
  r.get('/', handle(async (c) => {
    const view = c.req.query('view') ?? 'grid';
    if (view !== 'grid' && (view !== 'fav' || anonymous)) throw new MediaError(400, 'bad_request', anonymous ? 'view 只能是 grid' : 'view 只能是 grid 或 fav');
    const kinds = kindsOf(c);
    const { v, lib } = await ctx(c);
    const limit = parseLimit(c.req.query('limit'), PAGE, MAX_PAGE);
    const order = orderOf(c);
    const cur = cursorOf(c);
    // EnableTotalRecordCount=false（emby.mjs）：几十万条的库不做全库计数。
    // 游标是偏移量（StartIndex）：库很大时越往后越慢，见 03-媒体来源.md 第 7 节。
    const res = await media.call(() => v.src.listByDate(v.cred, {
      parentId: lib.id, recursive: true, kinds, order, limit, favorite: view === 'fav' ? true : undefined,
    }, cur), { viewer: v });
    const items = res.items.filter((it) => kinds.includes(it.kind));
    media.remember(v, items, lib.id);
    await fillRatios(v, items);
    const reads = media.readsFor(v, items);
    return c.json({
      items: items.map((it) => present(v, it, reads)),
      nextCursor: res.next ? encodeCursor(res.next) : null,
    });
  }));

  // ---- 相册（按路径逐层） ----
  function parsePath(text) {
    const raw = text ?? '';
    if (raw.length > 4096) throw new MediaError(400, 'bad_request', '路径太长了');
    const segs = raw.split('/').filter((s) => s !== '');
    if (segs.length > MAX_DEPTH) throw new MediaError(400, 'bad_request', '路径太深了');
    for (const s of segs) {
      if (s === '.' || s === '..' || /[\u0000-\u001f\u007f]/.test(s) || s.length > 255) throw new MediaError(400, 'bad_request', '路径写法不对');
    }
    return segs;
  }

  // 一层里的子文件夹，按用户+库+父文件夹缓存 60 秒。
  function childFolders(v, libId, parentId) {
    return media.browseCache.wrap(`folders|${v.key}|${libId}|${parentId}`, async () => {
      const res = await media.call(() => v.src.listItems(v.cred, {
        parentId, recursive: false, kinds: ['folder'], sort: 'name', order: 'asc', limit: MAX_FOLDERS, withPath: true,
      }), { viewer: v });
      const folders = res.items.filter((it) => it.isFolder);
      media.remember(v, folders, libId);
      return folders.map((f) => ({ id: f.id, name: f.name, path: f.path ?? '' }));
    });
  }

  // 封面：本层或更深层的最新 4 张（Recursive=true 一次取到，不自己一层层递归），按用户+文件夹缓存 60 秒。
  function covers(v, libId, folderId) {
    return media.browseCache.wrap(`covers|${v.key}|${libId}|${folderId}`, async () => {
      const res = await media.call(() => v.src.listByDate(v.cred, {
        parentId: folderId, recursive: true, kinds: ['photo', 'video'], order: 'desc', limit: 4,
      }, null), { viewer: v });
      const list = res.items.filter((it) => it.kind === 'photo' || it.kind === 'video').slice(0, 4);
      media.remember(v, list, libId);
      return list.map(thumbUrl);
    });
  }

  async function coversWithBudget(v, libId, folders) {
    const out = new Map();
    const deadline = Date.now() + COVER_BUDGET_MS;
    const queue = folders.slice(0, COVER_FOLDERS);
    let partial = folders.length > COVER_FOLDERS;
    async function worker() {
      while (queue.length) {
        const f = queue.shift();
        const left = deadline - Date.now();
        if (left <= 0) { partial = true; continue; }
        let timer;
        const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), left); });
        const p = covers(v, libId, f.id).catch(() => []);
        const got = await Promise.race([p, timeout]);
        clearTimeout(timer);
        if (got === null) partial = true; else out.set(f.id, got);
      }
    }
    await Promise.all(Array.from({ length: COVER_CONCURRENCY }, worker));
    return { out, partial };
  }

  // 顶层怎么显示（管理员在媒体设置里选，默认跟随 Emby 库上的「合并顶级文件夹」，见 service.mjs setPhotos / photoLibrary）：
  //   合并：Emby 原样，库下所有路径的内容并成一层。
  //   分开：库有多个路径时，每个路径各是一个顶层文件夹（名字取路径最后一段，重名加序号），点进去才是它里面的内容。
  // 只是我们这边的显示，不改 Emby 的设置。
  const inDir = (p, dir) => typeof p === 'string' && (p === dir || p.startsWith(`${dir.replace(/[\\/]+$/, '')}/`) || p.startsWith(`${dir.replace(/[\\/]+$/, '')}\\`));
  function topFolders(lib) {
    if (lib.mergeTop !== false || lib.locations.length < 2) return null;
    const used = new Map();
    return lib.locations.map((loc) => {
      const base = loc.split(/[\\/]+/).filter(Boolean).pop() || loc;
      const n = (used.get(base) ?? 0) + 1;
      used.set(base, n);
      return { name: n === 1 ? base : `${base} (${n})`, dir: loc };
    });
  }

  r.get('/folders', handle(async (c) => {
    const kinds = kindsOf(c);
    const { v, lib } = await ctx(c);
    const segs = parsePath(c.req.query('path'));
    const limit = parseLimit(c.req.query('limit'), FOLDER_PAGE, MAX_PAGE);
    const order = orderOf(c);
    const cur = cursorOf(c);
    // 按名字一层层往下找（每层的子文件夹列表有缓存）。
    const tops = topFolders(lib);
    let current = lib.id;
    let top = null; // 「分开」时当前所在的顶层文件夹
    let rest = segs;
    if (tops && segs.length) {
      top = tops.find((t) => t.name === segs[0]);
      if (!top) throw new MediaError(404, 'folder_not_found', '没有这个相册');
      rest = segs.slice(1);
    }
    const kidsOf = async (parentId) => {
      const all = await childFolders(v, lib.id, parentId);
      return top && parentId === lib.id ? all.filter((f) => inDir(f.path, top.dir)) : all;
    };
    for (const seg of rest) {
      const kids = await kidsOf(current);
      const hit = kids.find((k) => k.name === seg);
      if (!hit) throw new MediaError(404, 'folder_not_found', '没有这个相册');
      current = hit.id;
    }
    const path = segs.join('/');
    const parent = segs.length ? segs.slice(0, -1).join('/') : null;
    // 分开 + 在库根：只有顶层文件夹列表，没有条目。
    if (tops && !top) {
      const body = { path, id: current, parent, items: [], nextCursor: null };
      if (!cur) {
        const all = await childFolders(v, lib.id, lib.id);
        const folders = tops.map((t) => {
          const kids = all.filter((f) => inDir(f.path, t.dir));
          return { id: `${lib.id}`, name: t.name, path: t.name, kids };
        });
        // 封面：每个顶层文件夹取前 4 个子文件夹各自最新的一张。
        const flat = folders.flatMap((f) => f.kids.slice(0, 4));
        const { out, partial } = await coversWithBudget(v, lib.id, flat);
        body.folders = folders.map((f) => ({ id: f.id, name: f.name, path: f.path, covers: f.kids.slice(0, 4).map((k) => out.get(k.id)?.[0]).filter(Boolean) }));
        body.coversPartial = partial;
      }
      return c.json(body);
    }
    // 取本层条目。分开时顶层文件夹里的直属条目要按路径筛（Emby 的库根把几个路径的直属条目混在一起），筛完不够一页就接着翻，不返回「空页带游标」。
    let res;
    if (top && rest.length === 0) {
      const items = []; let next = cur; let guard = 0;
      do {
        const pg = await media.call(() => v.src.listByDate(v.cred, { parentId: current, recursive: false, kinds, order, limit, withPath: true }, next), { viewer: v });
        items.push(...pg.items.filter((it) => inDir(it.path, top.dir)));
        next = pg.next;
      } while (next && items.length < limit && ++guard < 20);
      res = { items, next };
    } else {
      res = await media.call(() => v.src.listByDate(v.cred, {
        parentId: current, recursive: false, kinds, order, limit,
      }, cur), { viewer: v });
    }
    const items = res.items.filter((it) => kinds.includes(it.kind));
    media.remember(v, items, lib.id);
    await fillRatios(v, items);
    const reads = media.readsFor(v, items);
    const body = {
      path, id: current, parent,
      items: items.map((it) => present(v, it, reads)),
      nextCursor: res.next ? encodeCursor(res.next) : null,
    };
    // 子文件夹只在第一页给（不分页；一层最多 2000 个）。
    if (!cur) {
      const folders = await kidsOf(current);
      const { out, partial } = await coversWithBudget(v, lib.id, folders);
      body.folders = folders.map((f) => ({ id: f.id, name: f.name, path: path ? `${path}/${f.name}` : f.name, covers: out.get(f.id) ?? [] }));
      body.coversPartial = partial;
    }
    return c.json(body);
  }));

  // ---- 详情 ----
  r.get('/:id', handle(async (c) => {
    const id = c.req.param('id');
    const { v, lib } = await checked(c, id);
    const it = await playback.detail(v, id);
    if (it.kind !== 'photo' && it.kind !== 'video') throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
    const reads = media.readsFor(v, [it]);
    const u = media.userView(v, it);
    const kind = it.kind === 'video' ? 'video' : 'photo';
    const prefix = `${base}/${id}`;
    const tag = it.images.primary ? `&v=${it.images.primary}` : '';
    // 匿名：不给原图地址；相机信息去掉 GPS（lat/lon/alt），免得把拍摄地点给全网看。
    const camera = anonymous && it.camera ? { ...it.camera, lat: null, lon: null, alt: null } : it.camera;
    const body = {
      id, kind, name: it.name, fileName: it.fileName, path: relDir(lib, it.path, { outside: anonymous ? 'null' : 'full' }), w: it.w, h: it.h, ratio: ratioOf(it),
      takenAt: it.takenAt, createdAt: it.createdAt, camera, read: reads.get(id) ?? false, fav: u.fav,
      thumb: `${prefix}/image?size=thumb${tag}`, preview: `${prefix}/image?size=preview${tag}`,
      original: anonymous ? null : `${prefix}/image?size=original`,
    };
    if (kind === 'video') {
      const info = mediaInfo(it);
      body.video = {
        durationSec: info.durationSec, w: info.w, h: info.h, videoCodec: info.videoCodec, audioCodec: info.audioCodec,
        container: info.container, bitrate: info.bitrate, playback: playback.playbackUrls(prefix, it),
      };
    }
    return c.json(body);
  }));

  // ---- 图片 ----
  r.get('/:id/image', handle(async (c) => {
    const id = c.req.param('id');
    const size = c.req.query('size') ?? 'thumb';
    const tag = c.req.query('v');
    if (!['thumb', 'preview', 'original'].includes(size) || !isValidTag(tag)) throw new MediaError(400, 'bad_request', '图片尺寸只能是 thumb、preview 或 original');
    if (anonymous && size === 'original') throw new MediaError(400, 'bad_request', '未登录时图片最大只给 preview');
    const { v } = await checked(c, id);
    if (size === 'original') {
      const res = await media.call(() => v.src.fetchOriginal(v.cred, id, requestInfo(c)), { viewer: v });
      return proxyResponse(res, { cache: 'private, max-age=86400' });
    }
    const etag = `"${id}.${size}.${tag || '0'}"`;
    if (etagMatches(c, etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': imageCacheHeader(tag) } });
    const res = await media.call(() => v.src.fetchImage(v.cred, id, { type: 'Primary', ...SIZES[size], tag: tag || undefined }, requestInfo(c)), { viewer: v });
    return proxyResponse(res, { cache: imageCacheHeader(tag), etag });
  }));

  // ---- 视频 ----
  r.post('/:id/playback', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    return playback.negotiate(c, v, id, `${base}/${id}`);
  }));

  r.get('/:id/playback/state', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    return playback.state(c, v, id);
  }));

  r.get('/:id/stream', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    return playback.stream(c, v, id, `${base}/${id}`);
  }));

  r.get('/:id/hls/*', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    const sub = decodeURIComponent(c.req.path.split(`${base}/${id}/hls/`)[1] ?? '');
    return playback.hls(c, v, id, sub, `${base}/${id}`);
  }));

  r.get('/:id/subtitles/:index', handle(async (c) => {
    const id = c.req.param('id');
    const index = Number(c.req.param('index'));
    if (!Number.isInteger(index) || index < 0 || index > 999) throw new MediaError(404, 'media_not_found', '没有这条字幕');
    const { v } = await checked(c, id);
    return playback.subtitle(c, v, id, index, c.req.query('format') ?? 'vtt');
  }));

  // 离开（0.6.29 videofix）：翻走或关掉查看器时前端调，停掉这个人在这个视频上的 Emby 转码。不校验条目归属：只停他自己的会话。
  r.delete('/:id/hls', handle(async (c) => {
    const id = c.req.param('id');
    requireItemId(id);
    const v = anonymous ? media.publicViewer() : media.viewer(c.get('userId'));
    return playback.leave(c, v, id);
  }));

  // ---- 视频的播放会话上报（0.6.1）----
  // 和 /api/videos/item/:id/progress 同形（逻辑在 playback.report）。条目必须是照片库里的视频（照片 → 404 media_not_found）。
  // 匿名只读库不上报（不拿服务账号去写 Emby）：校验请求体后返回 {recorded:false}；限速走 gate.api。
  const progress = handle(async (c) => {
    const id = c.req.param('id');
    const p = parseProgress(await c.req.json().catch(() => null));
    if (anonymous) { await ctx(c); requireItemId(id); return c.json({ recorded: false }); }
    const { v } = await checked(c, id);
    if (v.guest) return c.json({ recorded: false });
    return c.json(await playback.report(v, id, p));
  });
  r.post('/:id/progress', progress);

  // ---- 已读、收藏（只有登录版） ----
  if (anonymous) return r;
  r.put('/:id/read', handle(async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    if (typeof body?.read !== 'boolean') throw new MediaError(400, 'bad_request', '请说明是已读还是未读');
    const { v } = await checked(c, id);
    const read = await media.setRead(v, id, body.read);
    media.browseCache.delete(`item|${v.key}|${id}`);
    return c.json({ id, read });
  }));

  r.put('/:id/fav', handle(async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    if (typeof body?.fav !== 'boolean') throw new MediaError(400, 'bad_request', '请说明是收藏还是取消收藏');
    const { v } = await checked(c, id);
    const fav = await media.setFav(v, id, body.fav);
    media.browseCache.delete(`item|${v.key}|${id}`);
    return c.json({ id, fav });
  }));

  return r;
}
