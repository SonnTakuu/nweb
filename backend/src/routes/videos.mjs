// 视频接口（03-媒体来源.md 第 5.4 节），全部要求登录。数据来自管理员激活的一个或多个库（影片、剧集、混合内容、家庭照片与视频），
// 前端按 /api/media/config 里的库列表生成分栏（每个激活库一栏）。
//   GET  /api/videos/home                                  { layout:'rows', resume:[…], latest:[{libraryId, libraryName, type, items}] } 或 { layout:'single', resume, library, items, nextCursor }
//   GET  /api/videos/library/:libraryId?cursor=&limit=&sort=&order=&played=&fav=&parentId=&view=
//        view=all（默认：整理后的平铺）| folders（混合 / 家庭视频按文件夹逐层）；sort=date|name|added|premiere|year|rating|random（契约见 VIDEO-LIBRARY-VIEWS-CONTRACT.md）
//   GET  /api/videos/series/:id                            季与集
//   GET  /api/videos/item/:id                              详情（简介、时长、章节、剧照、清晰度/音轨/字幕、播放地址）
//   GET  /api/videos/item/:id/image/:type?index=&w=&v=     Primary|Backdrop|Thumb|Logo|Banner|Chapter
//   GET  /api/videos/item/:id/stream?mode=auto|direct      直通（支持 Range），不能直通时 303 到 HLS
//   GET  /api/videos/item/:id/hls/*                        HLS（?quality=orig|1080|720|480|360&audio=&subtitle=）
//   GET  /api/videos/item/:id/subtitles/:index             外挂字幕（WebVTT）
//   POST /api/videos/item/:id/progress {positionSec, paused?, ended?, mediaSourceId?, playSessionId?, playMethod?:'direct'|'hls'|'native'} → {recorded}
//   PUT  /api/videos/item/:id/played {played}、PUT /api/videos/item/:id/fav {fav}
//   GET  /api/videos/favorites?cursor=
//
// 「已看」一律用 Emby 自己的记录（NWEB_READ_STATE 只管照片模块）。
//
// 首页形状：访问者可见的视频库只有 1 个 → { layout:'single', resume, library, parentId, items, nextCursor }（就是该库第一页，
//   之后用 /library/:id?cursor= 翻）；多于 1 个（或 0 个）→ { layout:'rows', resume, latest:[…] }。
// 匿名版（videoRoutes(deps, { anonymous: true })，挂在 /api/public/videos）：只读、只看标了 public 的库，经服务账号；
//   没有 progress / played / fav / favorites，resume 恒为空；带有效登录会话 → 403 emby_not_bound；按来源限速（routes/media.mjs 的 publicGate）。

import { Hono } from 'hono';
import { MediaError } from '../media/service.mjs';
import { mediaAuth, publicGate } from './media.mjs';
import {
  handle, requireItemId, parseLimit, parseBool, proxyResponse, requestInfo, etagMatches, imageCacheHeader, isValidTag,
  mediaInfo, qualitiesFor,
} from '../media/http.mjs';
import { decodeCursor, encodeCursor } from '../media/util.mjs';
import { createPlayback, parseProgress } from '../media/playback.mjs';
import { OFFLINE_QUALITIES } from '../video/offline.mjs';
import { TRICKPLAY_WIDTH } from '../media/trickplay.mjs';

const PAGE = 50;
const MAX_PAGE = 100;
const RESUME_LIMIT = 12;
const LATEST_LIMIT = 16;
const IMAGE_TYPES = ['Primary', 'Backdrop', 'Thumb', 'Logo', 'Banner', 'Chapter'];
const WIDTHS = [160, 320, 480, 640, 960, 1280, 1920, 2560];
const SORTS = ['date', 'name', 'added', 'premiere', 'year', 'rating', 'random'];

// 库类型 → 平铺视图（view=all，默认）里出现的条目种类。文件夹视图（view=folders，只有混合和家庭视频）不限种类，再在结果里只留能显示的。
const FLAT_KINDS = {
  movies: ['movie'],
  tvshows: ['series'],
  mixed: ['movie', 'series', 'video'], // 整理后的影片 + 剧集（+ 没被认成影片的视频）
  homevideos: ['video'],               // 全部视频，不分文件夹
};
const LATEST_KINDS = { movies: ['movie'], tvshows: ['episode'], mixed: undefined, homevideos: ['video'] };
const FAV_KINDS = { movies: ['movie'], tvshows: ['series', 'episode'], mixed: ['movie', 'series', 'episode', 'video'], homevideos: ['video'] };
const SHOWN = new Set(['movie', 'series', 'episode', 'video', 'folder']);

export function videoRoutes(deps, { anonymous = false } = {}) {
  const { media, store } = deps;
  const r = new Hono();
  const base = anonymous ? '/api/public/videos' : '/api/videos';
  if (anonymous) {
    const gate = publicGate(deps);
    r.use('*', gate.anonymous);
    r.use('/item/:id/image/*', gate.images);
    r.use('/item/:id/trickplay/:index', gate.images);
    r.use('/item/:id/stream', gate.stream);
    r.use('/item/:id/hls/*', gate.stream);
    r.use('*', async (c, next) => (/\/item\/[^/]+\/(image\/|trickplay\/[^/]+$|stream$|hls\/)/.test(c.req.path) ? next() : gate.api(c, next)));
  } else {
    r.use('*', mediaAuth(deps).login);
  }
  const playback = createPlayback({ media, log: deps.log });

  const viewer = (c) => (anonymous ? media.publicViewer() : media.viewer(c.get('userId')));
  // T-119 播放小组（media/play-groups.mjs）。匿名版没有。
  const groups = anonymous ? null : deps.playGroups ?? null;
  // 小组里的一集：已看完只增不减，进度按小组的最新那条（写各人 Emby 失败时界面也按小组显示）。
  function withGroup(out, e) {
    if (!e) return out;
    const positionSec = e.done ? 0 : e.positionSec;
    out.played = out.played || e.seen;
    out.positionSec = positionSec;
    out.progress = out.durationSec && positionSec ? Math.min(1, Math.round((positionSec / out.durationSec) * 1000) / 1000) : null;
    return out;
  }

  async function libs(c) {
    const v = viewer(c);
    return { v, libs: await media.videoLibraries(v) };
  }

  // 条目必须属于某个激活、且该用户看得到的视频库。
  async function checked(c, id, { detail = false } = {}) {
    const { v, libs: list } = await libs(c);
    requireItemId(id);
    // 即使清过缓存，Emby 仍可能返回已被 NWEB 移进回收站的条目。
    if (store.video.files.isTrashed(id)) throw media.ERR.notFound();
    const libId = await media.libraryOf(v, id, list.map((l) => l.id));
    if (!libId) {
      // 详情页专用：区分「片在、但他的库权限不让看」和「片不存在」。
      if (detail && !anonymous) {
        const sv = { ...media.publicViewer(), key: 'embed', public: false };
        const all = await media.videoLibraries(sv);
        if (await media.libraryOf(sv, id, all.map((l) => l.id))) throw new MediaError(404, 'media_forbidden', '你没有权限看这个视频');
      }
      throw media.ERR.notFound();
    }
    return { v, lib: list.find((l) => l.id === libId), libs: list };
  }

  // The upstream user token normally applies these checks already. Keep the
  // route boundary explicit as well: a season, episode, or BoxSet member must
  // belong to one of the active libraries for this NWeb member.
  async function visibleItems(v, items, libIds) {
    if (!items.length) return [];
    const visible = await media.playableIds(v, items.map((it) => it.id), libIds);
    return items.filter((it) => visible.has(it.id));
  }

  function episodeOrder(it) {
    return [it.series?.season ?? Number.MAX_SAFE_INTEGER, it.series?.episode ?? Number.MAX_SAFE_INTEGER];
  }

  function compareEpisodes(a, b) {
    const [as, ae] = episodeOrder(a);
    const [bs, be] = episodeOrder(b);
    return as - bs || ae - be || a.id.localeCompare(b.id);
  }

  async function seriesDetail(v, id) {
    const item = await media.call(() => v.src.getItem(v.cred, id, { detail: false }), { viewer: v });
    if (!item || item.kind !== 'series') throw new MediaError(404, 'media_not_found', '这不是剧集');
    return item;
  }

  const img = (id, type, tag, index) => `${base}/item/${id}/image/${type}?${index === undefined ? '' : `index=${index}&`}${tag ? `v=${tag}` : ''}`.replace(/[?&]$/, '');

  function present(v, it) {
    const u = media.userView(v, it);
    const landscape = it.kind === 'video' || it.kind === 'episode';
    const poster = !landscape && it.images.primary ? img(it.id, 'Primary', it.images.primary) : null;
    let thumb = null;
    if (landscape && it.images.primary) thumb = img(it.id, 'Primary', it.images.primary);
    else if (it.images.thumb) thumb = img(it.id, 'Thumb', it.images.thumb);
    else if (it.images.backdrops[0]) thumb = img(it.id, 'Backdrop', it.images.backdrops[0], 0);
    else if (it.images.parentThumb.itemId && it.images.parentThumb.tag) thumb = img(it.images.parentThumb.itemId, 'Thumb', it.images.parentThumb.tag);
    const dur = it.durationSec;
    const out = {
      id: it.id, kind: it.kind, title: it.name, year: it.year, poster, thumb, durationSec: dur,
      positionSec: u.positionSec || 0,
      progress: dur && u.positionSec ? Math.min(1, Math.round((u.positionSec / dur) * 1000) / 1000) : null,
      played: u.played, fav: u.fav,
      // 0.6.29 videofix：海报墙 / 方块网格要的（契约见 VIDEO-LIBRARY-VIEWS-CONTRACT.md）
      aspect: it.aspect ?? null, takenAt: it.takenAt ?? null, addedAt: it.createdAt ?? null,
      unplayedCount: it.kind === 'series' || it.kind === 'folder' ? (u.unplayedCount ?? null) : null,
    };
    if (it.series) Object.assign(out, { seriesId: it.series.id, seriesName: it.series.name, season: it.series.season, episode: it.series.episode });
    return out;
  }

  function cursorOf(c) {
    const cur = decodeCursor(c.req.query('cursor'));
    if (cur === undefined) throw new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载');
    return cur ?? {};
  }
  const okOffset = (o) => Number.isInteger(o) && o >= 0 && o <= 10_000_000;

  // ---- 首页 ----
  r.get('/home', handle(async (c) => {
    const { v, libs: list } = await libs(c);
    // 继续观看：每个激活库各问一次（带 ParentId 限定在激活库里），按最后播放时间合并。匿名没有。
    let resume = [];
    if (!v.guest) {
      const parts = await Promise.all(list.map(async (lib) => {
        const items = await media.call(() => v.src.resume(v.cred, { parentId: lib.id, limit: RESUME_LIMIT }), { viewer: v });
        media.remember(v, items, lib.id);
        return items.map((it) => ({ it, lib }));
      }));
      resume = parts.flat()
        .sort((a, b) => String(b.it.user.lastPlayedAt ?? '').localeCompare(String(a.it.user.lastPlayedAt ?? '')))
        .slice(0, RESUME_LIMIT)
        .map(({ it, lib }) => ({ ...present(v, it), libraryId: lib.id, _at: Date.parse(it.user.lastPlayedAt ?? '') || 0 }));
      resume = (await groupResume(v, list, resume)).map(({ _at, ...x }) => x);
    }
    // 只有一个库：不分栏，直接给这个库的第一页（cursor 可带，和 /library/:id 一样翻页）。
    if (list.length === 1) {
      const page = await libraryPage(c, v, list[0]);
      return c.json({ layout: 'single', resume, ...page });
    }
    // 「最新 · 库名」不放看过的（第四轮，产品决定）：电影 / 视频 / 单集是 Emby 的「已看」，剧是一集都不剩；看了一半的留着。
    // 多要 3 倍（最多 48 条）再筛，免得筛完这一行空了；匿名访客不按已看筛（没有自己的观看记录）。
    const unwatched = (it) => !it.user.played && !(it.kind === 'series' && it.user.unplayedCount === 0);
    const latest = await Promise.all(list.map(async (lib) => {
      const items = await media.call(() => v.src.latest(v.cred, { parentId: lib.id, kinds: LATEST_KINDS[lib.type], limit: v.guest ? LATEST_LIMIT : LATEST_LIMIT * 3, played: v.guest ? undefined : false }), { viewer: v });
      const shown = items.filter((it) => SHOWN.has(it.kind) && it.kind !== 'folder' && (v.guest || unwatched(it))).slice(0, LATEST_LIMIT);
      media.remember(v, shown, lib.id);
      return { libraryId: lib.id, libraryName: lib.name, type: lib.type, items: shown.map((it) => present(v, it)) };
    }));
    return c.json({ layout: 'rows', resume, latest });
  }));

  // T-119：「继续观看」里，这个人所在的每个小组一张卡，指向小组进度（看完一集就是下一集，跨季也接上）；同一部片自己的那张让位。
  // 卡上带 group：{ members, by:{id, displayName}, at }，前端在小字前加双人图标。失败不影响原列表。
  async function groupResume(v, list, resume) {
    if (!groups) return resume;
    let entries;
    try { entries = await groups.resumeEntries(v); } catch { return resume; }
    if (!entries.length) return resume;
    const libIds = list.map((l) => l.id);
    const cards = [];
    for (const e of entries) {
      try {
        const libId = await media.libraryOf(v, e.target.itemId, libIds);
        if (!libId) continue;
        const it = await playback.detail(v, e.target.itemId);
        const out = { ...present(v, it), libraryId: libId, played: false };
        out.positionSec = e.target.positionSec;
        out.progress = out.durationSec && out.positionSec ? Math.min(1, Math.round((out.positionSec / out.durationSec) * 1000) / 1000) : null;
        out.group = { titleId: e.group.titleId, members: e.members, by: { id: e.by.id, displayName: e.by.displayName }, at: e.at, next: e.target.next === true };
        cards.push({ card: out, at: e.at, titleId: e.group.titleId });
      } catch {}
    }
    if (!cards.length) return resume;
    const titles = new Set(cards.map((x) => x.titleId));
    const rest = resume.filter((x) => !titles.has(x.seriesId ?? x.id));
    return [...cards.map((x) => ({ ...x.card, _at: x.at })), ...rest].sort((a, b) => b._at - a._at).slice(0, RESUME_LIMIT);
  }

  // ---- 库 ----
  r.get('/library/:libraryId', handle(async (c) => {
    const { v, libs: list } = await libs(c);
    const lib = list.find((l) => l.id === c.req.param('libraryId'));
    if (!lib) throw new MediaError(404, 'library_not_found', '没有这个库，或者你在 Emby 里看不到它');
    return c.json(await libraryPage(c, v, lib));
  }));

  // 一个库的一页（/library/:id 和单库首页共用），参数从查询串读。契约见 VIDEO-LIBRARY-VIEWS-CONTRACT.md（0.6.29 videofix）。
  //   view：all（默认，所有类型）= 整理后的平铺；folders = 混合 / 家庭视频按文件夹逐层（parentId）。影片、剧集库只有平铺，带 view=folders 也按平铺给。
  //   sort：date | name | added | premiere | year | rating | random。date =「日期」：家庭视频是拍摄时间（PremiereDate，没有时用 DateCreated），
  //         其他库是首映 / 上映日期（PremiereDate）。默认：家庭视频 date desc（最新在前），其他 name asc。
  //   total：第一页（不带 cursor）给符合条件的总条数，翻页时为 null。
  async function libraryPage(c, v, lib) {
    const limit = parseLimit(c.req.query('limit'), PAGE, MAX_PAGE);
    const raw = decodeCursor(c.req.query('cursor'));
    if (raw === undefined) throw new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载');
    const cur = raw ?? {};
    const folderCapable = lib.type === 'mixed' || lib.type === 'homevideos';
    const sort = c.req.query('sort') ?? (lib.type === 'homevideos' ? 'date' : 'name');
    if (!SORTS.includes(sort)) throw new MediaError(400, 'bad_request', `排序只能是 ${SORTS.join('、')}`);
    const order = c.req.query('order') ?? (sort === 'name' ? 'asc' : 'desc');
    if (order !== 'asc' && order !== 'desc') throw new MediaError(400, 'bad_request', '顺序只能是 asc 或 desc');
    const played = parseBool(c.req.query('played'), 'played');
    const fav = parseBool(c.req.query('fav'), 'fav');
    const view = c.req.query('view') ?? 'all';
    if (view !== 'folders' && view !== 'all') throw new MediaError(400, 'bad_request', 'view 只能是 all 或 folders');
    if (v.guest && (played !== undefined || fav)) throw new MediaError(400, 'bad_request', '未登录时不能按已看或收藏筛选');
    const folders = folderCapable && view === 'folders';
    // 「按拍摄时间」要两路合并（emby.mjs listByDate），游标是 {d, a}；其余是 {o}。
    const byTaken = sort === 'date' && lib.type === 'homevideos';
    const okCur = byTaken ? (raw === null || (okOffset(cur.d) && okOffset(cur.a))) : (cur.o === undefined || okOffset(cur.o));
    if (!okCur) throw new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载');

    let query;
    let parentId = lib.id;
    if (!folders) {
      query = { parentId: lib.id, recursive: true, kinds: FLAT_KINDS[lib.type] };
    } else {
      const p = c.req.query('parentId');
      if (p !== undefined && p !== '' && p !== lib.id) {
        requireItemId(p);
        const owner = await media.libraryOf(v, p, [lib.id]);
        if (!owner) throw new MediaError(404, 'folder_not_found', '没有这个文件夹');
        parentId = p;
      }
      query = { parentId, recursive: false, excludeKinds: lib.type === 'homevideos' ? ['photo'] : undefined };
    }
    const filters = { played, favorite: fav === true ? true : undefined, excludeIds: store.video.files.trashedItemIds(lib.id) };
    const first = raw === null;
    let list;
    let next;
    let total = null;
    if (byTaken) {
      const res = await media.call(() => v.src.listByDate(v.cred, { ...query, ...filters, order, limit }, raw), { viewer: v });
      list = res.items;
      next = res.next;
      if (first) total = (await media.call(() => v.src.listItems(v.cred, { ...query, ...filters, sort: 'name', limit: 1, count: true }), { viewer: v })).total;
    } else {
      const start = cur.o ?? 0;
      const res = await media.call(() => v.src.listItems(v.cred, {
        ...query, ...filters, sort: sort === 'date' ? 'premiere' : sort, order, start, limit, count: first,
      }), { viewer: v });
      list = res.items;
      next = res.rawCount >= limit ? { o: start + res.rawCount } : null;
      total = res.total;
    }
    let items = list.filter((it) => SHOWN.has(it.kind));
    if (lib.type === 'homevideos') items = items.filter((it) => it.kind === 'video' || it.kind === 'folder');
    media.remember(v, items, lib.id);
    return {
      library: lib, view: folders ? 'folders' : 'all', sort, order, parentId: folders ? parentId : null,
      items: items.map((it) => present(v, it)),
      total,
      nextCursor: next ? encodeCursor(next) : null,
    };
  }

  // ---- 剧集：季与集 ----
  r.get('/series/:seriesId/seasons', handle(async (c) => {
    const seriesId = c.req.param('seriesId');
    const { v, lib } = await checked(c, seriesId);
    await seriesDetail(v, seriesId);
    const seasons = await media.call(() => v.src.seasons(v.cred, seriesId), { viewer: v });
    const visible = await visibleItems(v, seasons, [lib.id]);
    media.remember(v, visible, lib.id);
    return c.json({ seasons: visible.map((s) => ({ id: s.id, index: s.seasonNumber, name: s.name })) });
  }));

  r.get('/season/:seasonId/episodes', handle(async (c) => {
    const seasonId = c.req.param('seasonId');
    const { v, lib } = await checked(c, seasonId);
    const season = await media.call(() => v.src.getItem(v.cred, seasonId, { detail: false }), { viewer: v });
    if (!season || season.kind !== 'season' || !season.series?.id) {
      throw new MediaError(404, 'media_not_found', '这不是季');
    }
    const episodes = await media.call(() => v.src.episodes(v.cred, season.series.id, { seasonId }), { viewer: v });
    const visible = (await visibleItems(v, episodes, [lib.id]))
      .filter((ep) => ep.series?.seasonId === seasonId)
      .sort(compareEpisodes);
    media.remember(v, visible, lib.id);
    const g = groups?.overlay(v, season.series.id);
    return c.json({ items: visible.map((ep) => withGroup(present(v, ep), g?.get(ep.id))) });
  }));

  r.get('/series/:id', handle(async (c) => {
    const id = c.req.param('id');
    const { v, lib } = await checked(c, id);
    const series = await playback.detail(v, id);
    if (series.kind !== 'series') throw new MediaError(404, 'media_not_found', '这不是剧集');
    const [rawSeasons, rawEpisodes] = await Promise.all([
      media.call(() => v.src.seasons(v.cred, id), { viewer: v }),
      media.call(() => v.src.episodes(v.cred, id, { lastPlayed: true }), { viewer: v }),
    ]);
    const [seasons, episodes] = await Promise.all([
      visibleItems(v, rawSeasons, [lib.id]),
      visibleItems(v, rawEpisodes, [lib.id]),
    ]);
    media.remember(v, [...seasons, ...episodes], lib.id);
    const bySeason = new Map();
    for (const ep of episodes) {
      const k = ep.series?.seasonId ?? '';
      if (!bySeason.has(k)) bySeason.set(k, []);
      bySeason.get(k).push(ep);
    }
    // T-119：在小组里时，每一集按小组进度显示，并给出小组的「继续播放」指向（group.target）。
    let groupView = null;
    if (!anonymous && groups?.enabled()) {
      try { groupView = (await groups.view(v, id)).group; } catch {}
    }
    const g = groupView ? groups.overlay(v, id) : null;
    const epOut = (ep) => withGroup({ ...present(v, ep), overview: ep.overview }, g?.get(ep.id));
    const out = seasons.map((s) => ({
      id: s.id, name: s.name, index: s.seasonNumber, poster: s.images.primary ? img(s.id, 'Primary', s.images.primary) : null,
      played: media.userView(v, s).played,
      episodes: (bySeason.get(s.id) ?? []).map(epOut),
    }));
    // 没归到任何季的集（Emby 里季信息缺失时）单独放一组。
    const known = new Set(seasons.map((s) => s.id));
    const loose = episodes.filter((ep) => !known.has(ep.series?.seasonId ?? ''));
    if (loose.length) out.push({ id: null, name: null, index: null, poster: null, played: false, episodes: loose.map(epOut) });
    const body = { series: { ...present(v, series), overview: series.overview, backdrops: backdrops(series) }, seasons: out };
    if (groupView) body.group = groupView;
    else {
      // 不在小组里（或开关关着）：「继续播放」和首页「继续观看」同一来源——这个人自己最近停下、没看完的那一集
      // （Emby 的继续观看 = 有进度、没看完，按最后播放时间排）。没有就不给，前端照旧取本季第一集没看的。
      const own = ownResume(v, episodes);
      if (own) body.resume = own;
    }
    return c.json(body);
  }));

  // T-119：开播位置（条目详情的 positionSec / played，前端和原生播放器都从这里起播）在小组里时取小组进度，
  // 和剧详情「继续播放」、首页小组卡写的同一来源（groups.target / 小组每集的记录）。自己的记录可能更靠后（不到 30 秒不记进小组）。
  // 功能关着或不在小组里：照旧按自己的。失败不影响详情。
  async function groupStart(v, it, body) {
    if (anonymous || !groups?.enabled()) return;
    const t = groups.titleOf(it);
    const group = t && groups.groupFor(v.userId, t.titleId);
    if (!group) return;
    try {
      const tg = await groups.target(v, group);
      if (tg && !tg.done && tg.itemId === it.id) { withGroup(body, { positionSec: tg.positionSec, done: false, seen: false }); body.played = false; }
      else withGroup(body, groups.overlay(v, t.titleId)?.get(it.id));
    } catch {}
  }

  function ownResume(v, episodes) {
    let best = null;
    for (const ep of episodes) {
      const u = media.userView(v, ep);
      const at = Date.parse(ep.user?.lastPlayedAt ?? '') || 0;
      if (u.played || !(u.positionSec > 0) || !at) continue;
      if (!best || at > best.at) best = { at, itemId: ep.id, season: ep.series?.season ?? null, episode: ep.series?.episode ?? null, positionSec: u.positionSec };
    }
    if (!best) return null;
    const { at: _at, ...out } = best;
    return out;
  }

  function backdrops(it) {
    if (it.images.backdrops.length) return it.images.backdrops.map((t, i) => img(it.id, 'Backdrop', t, i));
    const pb = it.images.parentBackdrop;
    if (pb.itemId && pb.tags.length) return pb.tags.map((t, i) => img(pb.itemId, 'Backdrop', t, i));
    return [];
  }

  r.get('/item/:id/next', handle(async (c) => {
    const id = c.req.param('id');
    const { v, lib } = await checked(c, id);
    const current = await playback.detail(v, id);
    // Season 0 is for specials: it remains selectable, but never starts the
    // ordinary season-to-season autoplay chain.
    if (current.kind !== 'episode' || !current.series?.id || !(current.series.season > 0)) return c.json({ item: null });
    const episodes = await media.call(() => v.src.episodes(v.cred, current.series.id, {}), { viewer: v });
    const ordered = episodes.filter((ep) => ep.kind === 'episode' && ep.series?.season > 0).sort(compareEpisodes);
    const currentIndex = ordered.findIndex((ep) => ep.id === id);
    if (currentIndex < 0) return c.json({ item: null });
    const tail = ordered.slice(currentIndex + 1);
    const visible = await visibleItems(v, tail, [lib.id]);
    const next = visible[0] ?? null;
    if (next) media.remember(v, [next], lib.id);
    return c.json({ item: next ? present(v, next) : null });
  }));

  r.get('/item/:id/collection', handle(async (c) => {
    const id = c.req.param('id');
    const { v, libs: list } = await checked(c, id);
    const current = await playback.detail(v, id);
    const collection = current.kind === 'movie' ? current.collections?.[0] : null;
    if (!collection) return c.json({ collection: null, items: [] });
    const members = await media.call(() => v.src.collectionMovies(v.cred, collection.id), { viewer: v });
    const visible = await visibleItems(v, members, list.map((lib) => lib.id));
    return c.json({ collection, items: visible.map((movie) => present(v, movie)) });
  }));

  // ---- 详情 ----
  r.get('/item/:id', handle(async (c) => {
    const id = c.req.param('id');
    const { v, lib } = await checked(c, id, { detail: true });
    const it = await playback.detail(v, id);
    const prefix = `${base}/item/${id}`;
    const body = {
      ...present(v, it), libraryId: lib.id, overview: it.overview, backdrops: backdrops(it),
      chapters: it.chapters.map((ch) => ({ index: ch.index, startSec: ch.startSec, name: ch.name, image: ch.imageTag ? img(id, 'Chapter', ch.imageTag, ch.index) : null })),
    };
    if (['movie', 'episode', 'video'].includes(it.kind)) {
      const info = mediaInfo(it);
      body.media = {
        sourceId: info.sourceId, container: info.container, bitrate: info.bitrate, w: info.w, h: info.h,
        videoCodec: info.videoCodec, audioCodec: info.audioCodec, videoRange: info.videoRange, videoTag: info.videoTag, audio: info.audio,
        subtitles: info.subtitles.map((s) => ({ ...s, url: `${prefix}/subtitles/${s.index}`, ...(s.styled ? { assUrl: `${prefix}/subtitles/${s.index}?format=ass` } : {}) })),
        // SB1：字幕字体（MKV 附件）。只在有带样式字幕时才有用，前端选了 ASS 轨道才去取。
        fonts: info.fonts.map((f) => ({ index: f.index, name: f.name, url: `${prefix}/fonts/${f.index}` })),
      };
      body.qualities = qualitiesFor(info.h);
      body.playback = playback.playbackUrls(prefix, it);
      if (!anonymous && deps.video?.sourceFile(it)) {
        body.offline = { url: `${prefix}/offline`, qualities: OFFLINE_QUALITIES };
      }
      // 0.6.11：这个条目现在能不能截取 / 吸附 / 拍摄、当前用户能不能管理它（10-视频与嵌入-接口契约.md §1.3）。匿名版没有。
      if (!anonymous && deps.video) {
        await deps.video.ready();
        body.actions = deps.video.actionsFor({ userId: c.get('userId'), isAdmin: c.get('viewer')?.isAdmin === true }, it);
      }
      await groupStart(v, it, body);
    }
    return c.json(body);
  }));

  // ---- 进度缩略图（BIF） ----
  // 清单和单帧都先走同一个 checked：不能因为 BIF URL 已经缓存就跳过成员库权限。
  // media.trickplay() 再按服务器、条目和宽度合并 BIF 请求；单帧本身带长 private 缓存。
  async function checkedTrickplay(c) {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    const item = await playback.detail(v, id);
    if (!['video', 'movie', 'episode'].includes(item.kind)) throw new MediaError(404, 'media_not_found', '这不是视频');
    return { id, v };
  }

  r.get('/item/:id/trickplay', handle(async (c) => {
    const { id, v } = await checkedTrickplay(c);
    const bif = await media.trickplay(v, id, { width: TRICKPLAY_WIDTH });
    return c.json({
      available: bif.available,
      intervalSeconds: bif.intervalSeconds,
      count: bif.count,
      width: bif.width,
      height: bif.height,
    }, 200, { 'cache-control': 'private, max-age=300', vary: 'Cookie, Authorization' });
  }));

  r.get('/item/:id/trickplay/:index', handle(async (c) => {
    const rawIndex = c.req.param('index');
    const index = Number(rawIndex);
    if (!/^\d+$/.test(rawIndex) || !Number.isInteger(index) || index > 9999) {
      throw new MediaError(404, 'media_not_found', '没有这张进度缩略图');
    }
    const { id, v } = await checkedTrickplay(c);
    const bif = await media.trickplay(v, id, { width: TRICKPLAY_WIDTH });
    const frame = bif.frames[index];
    if (!frame) throw new MediaError(404, 'media_not_found', '没有这张进度缩略图');
    const etag = `"trickplay-${bif.etag}-${index}"`;
    if (etagMatches(c, etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': 'private, max-age=31536000, immutable', vary: 'Cookie, Authorization' } });
    const upstream = new Response(frame.bytes, { headers: { 'content-type': 'image/jpeg', 'content-length': String(frame.bytes.byteLength) } });
    return proxyResponse(upstream, { cache: 'private, max-age=31536000, immutable', etag, contentType: 'image/jpeg', vary: 'Cookie, Authorization' });
  }));

  // ---- 图片 ----
  r.get('/item/:id/image/:type', handle(async (c) => {
    const id = c.req.param('id');
    const type = c.req.param('type');
    const tag = c.req.query('v');
    if (!IMAGE_TYPES.includes(type) || !isValidTag(tag)) throw new MediaError(400, 'bad_request', '图片参数不对');
    const idxText = c.req.query('index');
    let index;
    if (idxText !== undefined) {
      index = Number(idxText);
      if (!Number.isInteger(index) || index < 0 || index > 999) throw new MediaError(400, 'bad_request', '图片序号不对');
    } else if (type === 'Backdrop' || type === 'Chapter') index = 0;
    // 宽度取最接近的档位，避免任意尺寸把 Emby 的图片缓存撑爆。
    const wText = c.req.query('w');
    let maxWidth = type === 'Backdrop' || type === 'Chapter' || type === 'Thumb' ? 1280 : 640;
    if (wText !== undefined) {
      const w = Number(wText);
      if (!Number.isFinite(w) || w <= 0) throw new MediaError(400, 'bad_request', '图片宽度不对');
      maxWidth = WIDTHS.find((x) => x >= w) ?? WIDTHS.at(-1);
    }
    const { v } = await checked(c, id);
    const etag = `"${id}.${type}.${index ?? ''}.${maxWidth}.${tag || '0'}"`;
    if (etagMatches(c, etag)) return new Response(null, { status: 304, headers: { etag, 'cache-control': imageCacheHeader(tag) } });
    const res = await media.call(() => v.src.fetchImage(v.cred, id, { type, index, maxWidth, quality: 90, tag: tag || undefined }, requestInfo(c)), { viewer: v });
    return proxyResponse(res, { cache: imageCacheHeader(tag), etag });
  }));

  // ---- 播放 ----
  r.post('/item/:id/playback', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    return playback.negotiate(c, v, id, `${base}/item/${id}`);
  }));

  r.get('/item/:id/playback/state', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    return playback.state(c, v, id);
  }));

  r.get('/item/:id/stream', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    return playback.stream(c, v, id, `${base}/item/${id}`);
  }));

  r.get('/item/:id/hls/*', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    const sub = decodeURIComponent(c.req.path.split(`${base}/item/${id}/hls/`)[1] ?? '');
    return playback.hls(c, v, id, sub, `${base}/item/${id}`);
  }));

  // 离开（0.6.29 videofix）：关掉播放页 / 换片时前端调，停掉这个人在这个条目上的 Emby 转码。
  r.delete('/item/:id/hls', handle(async (c) => {
    const id = c.req.param('id');
    requireItemId(id);
    return playback.leave(c, viewer(c), id);
  }));

  r.get('/item/:id/subtitles/:index', handle(async (c) => {
    const id = c.req.param('id');
    const index = Number(c.req.param('index').replace(/\.vtt$/, ''));
    if (!Number.isInteger(index) || index < 0 || index > 999) throw new MediaError(404, 'media_not_found', '没有这条字幕');
    const fmt = c.req.query('format') ?? 'vtt';
    if (fmt !== 'vtt' && fmt !== 'ass' && fmt !== 'hls') throw new MediaError(400, 'bad_request', '字幕格式只能是 vtt、ass 或 hls');
    const { v } = await checked(c, id);
    return playback.subtitle(c, v, id, index, fmt, { tsmap: /^\d{1,10}$/.test(c.req.query('tsmap') ?? '') ? Number(c.req.query('tsmap')) : null, start: Number(c.req.query('start')) || 0 });
  }));

  // SB1：字幕字体（MKV 附件）。权限检查和视频本身一样（checked：条目在这个人看得到的已启用库里）。
  r.get('/item/:id/fonts/:index', handle(async (c) => {
    const id = c.req.param('id');
    const index = Number(c.req.param('index'));
    if (!Number.isInteger(index) || index < 0 || index > 999) throw new MediaError(404, 'media_not_found', '没有这个字体');
    const { v } = await checked(c, id);
    return playback.font(c, v, id, index);
  }));

  // ---- 以下是写接口和个人列表：只有登录版 ----
  if (anonymous) return r;

  const offlineQuery = (c) => ({ quality: c.req.query('quality'), audio: c.req.query('audio'), subtitles: c.req.query('subtitles') });
  r.get('/item/:id/offline', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    const item = await playback.detail(v, id);
    if (!['movie', 'episode', 'video'].includes(item.kind)) throw new MediaError(404, 'media_not_found', '这不是视频');
    const res = await deps.offline.resolve(v, item, offlineQuery(c));
    if (res.status === 202) c.header('retry-after', String(res.body.retryAfterSec));
    c.header('cache-control', 'private, no-store');
    return c.json(res.body, res.status);
  }));
  r.on(['GET', 'HEAD'], '/item/:id/offline/file', handle(async (c) => {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    const item = await playback.detail(v, id);
    return deps.offline.file(v, item, offlineQuery(c), c.req.raw);
  }));

  // ---- 进度上报 ----
  // 请求体 {positionSec, paused?, ended?, mediaSourceId?, playSessionId?, playMethod?: 'direct'|'hls'|'native'}（native 按 direct 报给 Emby），逻辑在 playback.report：
  // 先报「开始」再报进度，ended=true 报「结束」（走 HLS 的再停转码）。上报失败不影响播放：200 {recorded:false}。
  // 登录版的访问者一定是绑定了的（未绑定在 viewer() 就 403），v.guest 的分支只是保险。
  r.post('/item/:id/progress', handle(async (c) => {
    const id = c.req.param('id');
    const raw = await c.req.json().catch(() => null);
    const p = parseProgress(raw);
    const { v } = await checked(c, id);
    if (v.guest) return c.json({ recorded: false });
    const res = await playback.report(v, id, p);
    // T-119：在播放小组里的，把这一集记进小组并写给其他成员（不影响上报结果）。
    if (groups?.inAnyGroup(v.userId)) {
      try { await groups.onProgress(v, await playback.detail(v, id), p); } catch (err) { deps.log?.(`[playgroup] 记录失败：code=${err?.code ?? 'internal'}`); }
    }
    // R1：视频推荐把进度汇总成「一次观看」（不影响上报结果）。前端可选地多报 screen: 'small'|'large'、tzOffsetMin（Date#getTimezoneOffset）
    deps.reco?.onProgress(v, id, p, { screen: raw?.screen, tzOffsetMin: raw?.tzOffsetMin, ua: c.req.header('user-agent') });
    return c.json(res);
  }));

  // ---- 已看、收藏 ----
  r.put('/item/:id/played', handle(async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    if (typeof body?.played !== 'boolean') throw new MediaError(400, 'bad_request', '请说明是已看还是未看');
    const { v } = await checked(c, id);
    const played = await media.setRead(v, id, body.played, 'emby');
    media.browseCache.delete(`item|${v.key}|${id}`);
    return c.json({ id, played });
  }));

  r.put('/item/:id/fav', handle(async (c) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    if (typeof body?.fav !== 'boolean') throw new MediaError(400, 'bad_request', '请说明是收藏还是取消收藏');
    const { v } = await checked(c, id);
    const fav = await media.setFav(v, id, body.fav);
    media.browseCache.delete(`item|${v.key}|${id}`);
    return c.json({ id, fav });
  }));

  // ---- T-119 播放小组 ----
  //   GET    /item/:id/group                  { enabled, titleId, kind, group: null | { id, name, members:[…], last, target } }（:id 可以是剧、集或电影）
  //   GET    /item/:id/group/candidates       { me, items:[{ id, displayName, avatarUrl, inGroup, reason, last }] }（reason：other_group | not_bound | no_access | null）
  //   POST   /item/:id/group {add:[userId…]}  建组或加人（不用对方同意，对方收到通知）→ 同 GET
  //   DELETE /item/:id/group/members/:userId  移出某人；自己 = 退出。只剩一人时解散 → 同 GET（加 dissolved）
  // 开关关着时一律 404 play_groups_off。
  async function groupTitle(c) {
    const id = c.req.param('id');
    const { v } = await checked(c, id);
    if (!groups?.enabled()) throw new MediaError(404, 'play_groups_off', '播放小组没有打开');
    const item = await playback.detail(v, id);
    const t = groups.titleOf(item);
    if (!t) throw new MediaError(400, 'not_groupable', '只有剧集和电影能建播放小组');
    // 剧集的集：小组按整部剧算，剧本身也要在这个人看得到的库里。
    if (t.titleId !== id) await checked(c, t.titleId);
    return { v, item, ...t };
  }
  r.get('/item/:id/group', handle(async (c) => {
    const { v, titleId, kind } = await groupTitle(c);
    return c.json({ titleId, kind, ...(await groups.view(v, titleId)) });
  }));
  r.get('/item/:id/group/candidates', handle(async (c) => {
    const { v, titleId, kind } = await groupTitle(c);
    return c.json(await groups.candidates(v, titleId, kind));
  }));
  r.post('/item/:id/group', handle(async (c) => {
    const body = await c.req.json().catch(() => null);
    const add = body?.add;
    if (!Array.isArray(add) || !add.length || add.length > 20 || !add.every((x) => Number.isSafeInteger(x) && x > 0)) throw new MediaError(400, 'bad_request', '请选要加进来的家人');
    const { v, item, titleId, kind } = await groupTitle(c);
    const series = kind === 'series' && item.kind !== 'series' ? await playback.detail(v, titleId) : item;
    return c.json({ titleId, kind, ...(await groups.add(v, series, add)) });
  }));
  r.delete('/item/:id/group/members/:userId', handle(async (c) => {
    const uid = Number(c.req.param('userId'));
    if (!Number.isSafeInteger(uid) || uid <= 0) throw new MediaError(404, 'not_in_group', '这个人不在小组里');
    const { v, titleId, kind } = await groupTitle(c);
    return c.json({ titleId, kind, ...(await groups.remove(v, titleId, uid)) });
  }));

  // ---- 收藏列表：按激活库的顺序一个库一个库翻 ----
  r.get('/favorites', handle(async (c) => {
    const { v, libs: list } = await libs(c);
    if (v.guest) return c.json({ items: [], nextCursor: null });
    const limit = parseLimit(c.req.query('limit'), PAGE, MAX_PAGE);
    const cur = cursorOf(c);
    let li = cur.l ?? 0;
    let start = cur.o ?? 0;
    if (!Number.isInteger(li) || li < 0 || !okOffset(start)) throw new MediaError(400, 'bad_cursor', '翻页参数不对，请从头加载');
    const items = [];
    let next = null;
    // 先翻完当前库再进下一个库；一页凑够 limit 条原始结果为止（过滤后可能略少）。
    let budget = limit;
    while (li < list.length && budget > 0) {
      const lib = list[li];
      const want = budget;
      const res = await media.call(() => v.src.listItems(v.cred, {
        parentId: lib.id, recursive: true, kinds: FAV_KINDS[lib.type], favorite: true, sort: 'name', order: 'asc', start, limit: want,
      }), { viewer: v });
      const shown = res.items.filter((it) => SHOWN.has(it.kind));
      media.remember(v, shown, lib.id);
      items.push(...shown.map((it) => ({ ...present(v, it), libraryId: lib.id })));
      budget -= res.rawCount;
      if (res.rawCount >= want) { next = encodeCursor({ l: li, o: start + res.rawCount }); break; }
      li += 1;
      start = 0;
    }
    if (!next && budget <= 0 && li < list.length) next = encodeCursor({ l: li, o: 0 });
    return c.json({ items, nextCursor: next });
  }));

  return r;
}
