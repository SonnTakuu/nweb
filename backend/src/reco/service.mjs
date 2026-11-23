// 视频推荐服务（R1，16-视频推荐-设计.md）：记录观看、从 Emby 补记录、拼候选、打分、给 Sora 的读写口。
// 只依赖 media（媒体来源服务，每个人用自己的 Emby 身份）和自己的表；打分在 model.mjs（纯函数）。
// 隐私：每人只看到自己的数据；管理员接口只有汇总数；Sora 读某人的数据要那个人自己打开开关（默认关），且管理员允许，每次读写都记审计。

import { MediaError } from '../media/service.mjs';
import { createTtlCache } from '../media/util.mjs';
import { createRecoStore } from './store.mjs';
import {
  featuresOf, buildProfile, scoreCandidate, diversify, reasonsOf, profileSummary, timeBucket, localTime, dot, qualityOf, deviceClass, WEIGHTS,
} from './model.mjs';

const IDLE_MS = 30 * 60_000;           // 隔这么久没有进度上报，算这次观看结束
const MIN_WATCH_SEC = 20;              // 看不到 20 秒的不算一次观看（只是点开看了一眼）
const SYNC_EVERY_MS = 6 * 3600_000;    // 从 Emby 补记录的间隔
const CATALOG_TTL = 30 * 60_000;
const RESULT_TTL = 10 * 60_000;
const INFO_TTL = 6 * 3600_000;
const CATALOG_MAX = 20_000;
const PAGE = 200;
const SURFACE_LIMIT = { home: 20, sora: 20, offline: 40 };
// 推荐页按类型分行（0.6.29 videofix 第四轮，产品决定）。规则见 VIDEO-LIBRARY-VIEWS-CONTRACT.md「Recommended page rows」。
const ROWS_MAX = 5;            // 最多几行类型
const ROW_SIZE = 20;           // 每行最多几个
const ROW_MIN = 3;             // 一行少于这么多就不要这一行
const TASTE_DAYS = 30;         // 口味只看最近 30 天看过的
const TASTE_HALF_LIFE_D = 14;  // 越近权重越大：14 天减半
const TASTE_MIN_PLAYS = 3;     // 最近带类型的观看少于 3 个 → 不分类型，只给一行「为你推荐」
const BROAD_SHARE = 0.5;       // 一个类型占了候选的一半以上（例如「剧情」）→ 太宽，不单独成行
const genreKey = (g) => String(g).trim().toLowerCase();
// Emby 的 Genres 里偶尔是「动作/冒险」这样拼在一起的：按 / & , ， 、 | 拆开
const splitGenres = (list) => (list ?? []).flatMap((g) => String(g).split(/[\/&,，、|]+/)).map((g) => g.trim()).filter(Boolean);
const CATALOG_KINDS = { movies: ['movie'], tvshows: ['series'], mixed: ['movie', 'series'] };
export const PICK_TTL_MAX_H = 168;
export const SIGNAL_TTL_MAX_H = 24;
const DEFAULT_CFG = Object.freeze({ enabled: true, retentionDays: 365, timeZone: '', soraAccess: false });

const ERR = {
  disabled: () => new MediaError(404, 'reco_disabled', '管理员关掉了视频推荐'),
  notFound: () => new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它'),
  bad: (msg) => new MediaError(400, 'bad_request', msg),
  sora: () => new MediaError(403, 'reco_sora_not_allowed', '这位成员没有允许助手读取他的观看概况，或管理员没有开放'),
};

export function createRecoService({ db, media, config, offlineVersions, soraPreference = null, log = () => {}, now = Date.now }) {
  const rs = createRecoStore(db);
  const cfg = () => ({ ...DEFAULT_CFG, ...(config.reco ?? {}) });
  const sessions = new Map();          // `${userId}|${itemId}` → 正在进行的一次观看
  const infoCache = createTtlCache({ max: 5000, ttlMs: INFO_TTL, now });
  const catalogCache = createTtlCache({ max: 64, ttlMs: CATALOG_TTL, now });
  const results = createTtlCache({ max: 512, ttlMs: RESULT_TTL, now });
  const buildMs = [];
  const pending = new Set();           // 正在写库的收尾（flush 会等它们）
  let lastPurge = 0;

  const invalidate = (userId) => { for (const s of ['home', 'sora', 'offline']) results.delete(`${userId}|${s}`); };

  // ---- 记录观看：NWEB 播放器本来就在报进度（POST /api/videos/item/:id/progress），这里把它汇总成「一次观看」，前端不用改 ----
  async function itemInfo(v, id) {
    return infoCache.wrap(`${v.key}|${id}`, async () => {
      const it = await media.call(() => v.src.getItem(v.cred, id, { detail: false }), { viewer: v });
      return it ? { kind: it.kind, durationSec: it.durationSec, seriesId: it.series?.id ?? null } : null;
    });
  }

  // extra：{ screen?: 'small'|'large', tzOffsetMin?: number, ua?: string }（前端可选地多报两项；不报时从 User-Agent 和管理员设的时区推）
  function onProgress(v, id, p, extra = {}) {
    try {
      if (!cfg().enabled || v.guest) return;
      if (!rs.pref(v.userId).history) return;
      const t = now();
      sweep(t);
      if (p.offline) {
        const playedAt = p.playedAt ?? t;
        if (playedAt < t - cfg().retentionDays * 86400_000) return;
        const s = {
          userId: v.userId, itemId: id, startedAt: playedAt, lastAt: playedAt,
          maxPos: p.positionSec, watched: 0, ended: p.ended, offline: true,
          device: deviceClass({ screen: extra.screen, ua: extra.ua }),
          tzOffsetMin: Number.isInteger(extra.tzOffsetMin) && Math.abs(extra.tzOffsetMin) <= 900 ? extra.tzOffsetMin : null,
          info: null,
        };
        s.infoP = itemInfo(v, id).then((i) => { s.info = i; }).catch(() => {});
        track(finalize(s));
        return;
      }
      const key = `${v.userId}|${id}`;
      let s = sessions.get(key);
      if (!s) {
        s = {
          userId: v.userId, itemId: id, startedAt: t, lastAt: t, lastPos: p.positionSec, maxPos: p.positionSec, watched: 0, paused: p.paused, ended: false,
          device: deviceClass({ screen: extra.screen, ua: extra.ua }), tzOffsetMin: Number.isInteger(extra.tzOffsetMin) && Math.abs(extra.tzOffsetMin) <= 900 ? extra.tzOffsetMin : null,
          info: null,
        };
        sessions.set(key, s);
        s.infoP = itemInfo(v, id).then((i) => { s.info = i; }).catch(() => {});
      } else {
        const dt = (t - s.lastAt) / 1000;
        const dp = p.positionSec - s.lastPos;
        // 倍速最多按 2 倍算；往回拖不加；暂停期间不加
        if (!s.paused && dp > 0) s.watched += Math.min(dp, dt * 2.1 + 1);
        s.lastPos = p.positionSec;
        s.maxPos = Math.max(s.maxPos, p.positionSec);
        s.lastAt = t;
        s.paused = p.paused;
      }
      if (p.ended) { s.ended = true; sessions.delete(key); track(finalize(s)); }
    } catch (err) {
      log(`[reco] 记录观看失败（不影响播放）：${err?.code ?? 'internal'}`);
    }
  }

  function sweep(t) {
    for (const [k, s] of sessions) if (t - s.lastAt > IDLE_MS) { sessions.delete(k); track(finalize(s)); }
  }

  async function finalize(s) {
    try {
      if (s.infoP) await s.infoP;
      if (!s.info || !['movie', 'episode', 'video'].includes(s.info.kind)) return;
      if ((s.offline ? s.maxPos : s.watched) < MIN_WATCH_SEC && !s.ended) return;
      const dur = s.info.durationSec;
      const completion = s.ended ? 1 : dur ? Math.min(1, s.maxPos / dur) : 0;
      const lt = s.tzOffsetMin !== null ? (() => { const d = new Date(s.startedAt - s.tzOffsetMin * 60_000); return { hour: d.getUTCHours(), dow: d.getUTCDay() }; })() : localTime(s.startedAt, cfg().timeZone);
      rs.addEvent({
        userId: s.userId, itemId: s.itemId, kind: s.info.kind, seriesId: s.info.seriesId, source: 'nweb', startedAt: s.startedAt,
        watchedSec: Math.round(s.watched), durationSec: dur, completion: Math.round(completion * 1000) / 1000, ended: s.ended, hour: lt.hour, dow: lt.dow, device: s.device,
      });
      invalidate(s.userId);
      purge();
    } catch (err) {
      log(`[reco] 保存观看记录失败：${err?.code ?? 'internal'}`);
    }
  }

  function purge() {
    const t = now();
    if (t - lastPurge < 3600_000) return;
    lastPurge = t;
    rs.purgeOlderThan(t - cfg().retentionDays * 86400_000);
  }

  // 测试和关机用：把进行中的观看全部收尾
  async function flush() {
    const all = [...sessions.values()];
    sessions.clear();
    await Promise.all([...all.map(finalize), ...pending]);
  }
  function track(p) { pending.add(p); p.finally(() => pending.delete(p)); }

  // ---- 从 Emby 补记录（电视、Emby App 上看的）：同一个 Emby 身份每 6 小时最多一次；换了身份（换绑）马上补。Emby 只有「最后一次看」的时间，没有时长和次数 ----
  // history：这次出推荐时现取的「最近看过的」（liveState），不再单独问 Emby。
  const syncedAs = new Map(); // userId → 上次补记录时的身份（v.key）；进程重启后为空 = 第一次出推荐时补一次（记录有去重，不会重复）
  function syncEmby(v, pref, history) {
    const t = now();
    if (!pref.history) return 0;
    if (pref.syncedAt && t - pref.syncedAt < SYNC_EVERY_MS && syncedAs.get(v.userId) === v.key) return 0;
    let added = 0;
    {
      for (const it of history) {
        const lp = Date.parse(it.user.lastPlayedAt ?? '');
        if (!Number.isFinite(lp)) continue;
        if (pref.resetAt && lp < pref.resetAt) continue;
        if (lp < t - cfg().retentionDays * 86400_000) continue;
        if (rs.hasNwebEventNear(v.userId, it.id, lp, 6 * 3600_000, 3600_000)) continue;
        const lt = localTime(lp, cfg().timeZone);
        added += rs.addEvent({
          userId: v.userId, itemId: it.id, kind: it.kind, seriesId: it.series?.id ?? null, source: 'emby', startedAt: lp - Math.round((it.durationSec ?? 0) * 1000),
          watchedSec: Math.round(it.durationSec ?? 0), durationSec: it.durationSec, completion: 1, ended: true, hour: lt.hour, dow: lt.dow, device: 'other',
        });
      }
    }
    rs.setPref(v.userId, { syncedAt: t }, t);
    syncedAs.set(v.userId, v.key);
    return added;
  }

  // ---- 现在的观看状态（0.6.29 videofix）：候选目录缓存 30 分钟，里面的「看没看过」会过时；每次出推荐时现取一次叠上去 ----
  // 来源（都是这个人自己的）：Emby 里他这个账号最近看过的（每个库一次，按最后播放时间倒序 200 条），和 NWEB 自己记的观看（看完或看了九成以上）。
  // 返回 watched：看过的电影 / 视频 / 单集；touched：最近在看的剧 → 最后一次看它的时间。
  async function liveState(v, libs, events) {
    const history = [];
    for (const lib of libs) history.push(...await media.call(() => v.src.watchHistory(v.cred, { parentId: lib.id, limit: 200 }), { viewer: v }));
    const watched = new Set();
    const touched = new Map();
    const touch = (sid, at) => { if (sid && Number.isFinite(at) && at > (touched.get(sid) ?? -Infinity)) touched.set(sid, at); };
    for (const it of history) {
      if (it.user.played) watched.add(it.id);
      if (it.kind === 'episode') touch(it.series?.id, Date.parse(it.user.lastPlayedAt ?? ''));
    }
    for (const e of events) {
      if (e.ended || e.completion >= 0.9) watched.add(e.itemId);
      if (e.kind === 'episode') touch(e.seriesId, e.startedAt);
    }
    return { history, watched, touched };
  }

  // 这个人现在的推荐范围：哪些库（管理员启用的 ∩ 他的 Emby 账号看得到的，60 秒刷新一次）、用的哪个 Emby 身份。
  // sig 是缓存的钥匙（0.6.29）：换绑 Emby 账号、换服务器、管理员改启用的库、Emby 里改了他的库权限，sig 都会变，旧结果不再被用。
  async function scope(v) {
    const libs = (await media.videoLibraries(v)).filter((l) => CATALOG_KINDS[l.type]);
    return { libs, sig: `${v.key}#${libs.map((l) => `${l.id}:${l.type}`).join(',')}` };
  }

  // 出结果前逐条核对：只留当前身份现在打得开的（家长分级、标签限制等不改库的权限变化也算在内）。
  async function keepPlayable(v, list, libIds, idOf = (c) => c.item.id) {
    if (!list.length) return list;
    const ok = await media.playableIds(v, list.map(idOf), libIds);
    return list.filter((c) => ok.has(idOf(c)));
  }
  // 先挑 limit 条再核对；核掉了就从剩下的里补，最多补三轮（核对只对挑出来的这几十条发请求，不对整个目录）。
  async function pickPlayable(v, scored, libIds, pick) {
    let pool = scored;
    let picked = [];
    for (let round = 0; round < 3; round++) {
      picked = pick(pool);
      const ok = await keepPlayable(v, picked, libIds);
      if (ok.length === picked.length) return picked;
      const bad = new Set(picked.filter((c) => !ok.includes(c)).map((c) => c.item.id));
      pool = pool.filter((c) => !bad.has(c.item.id));
      picked = ok;
    }
    return picked;
  }

  // ---- 候选目录：该成员看得到的电影和剧（带 TMDB 元数据），按「身份 + 库范围」缓存 30 分钟 ----
  async function catalog(v) {
    const { libs, sig } = await scope(v);
    return catalogCache.wrap(sig, async () => {
      const items = new Map();
      for (const lib of libs) {
        for (let start = 0; start < CATALOG_MAX; start += PAGE) {
          const page = await media.call(() => v.src.recoCatalog(v.cred, { parentId: lib.id, kinds: CATALOG_KINDS[lib.type], start, limit: PAGE }), { viewer: v });
          for (const it of page.items) if (!items.has(it.id)) items.set(it.id, { ...it, libraryId: lib.id });
          media.remember(v, page.items, lib.id);
          if (page.rawCount < PAGE) break;
        }
      }
      let colls = [];
      try { colls = await media.call(() => v.src.collections(v.cred, {}), { viewer: v }); } catch { colls = []; }
      const itemColl = new Map();
      const collNames = new Map();
      for (const c of colls) {
        collNames.set(c.id, c.name);
        for (const id of c.itemIds) if (items.has(id)) itemColl.set(id, [...(itemColl.get(id) ?? []), c.id]);
      }
      return { items, itemColl, collNames, libs };
    });
  }

  function vectors(cat) {
    const memo = new Map();
    return (id) => {
      if (memo.has(id)) return memo.get(id);
      const it = cat.items.get(id);
      const v = it ? featuresOf(it, { collections: cat.itemColl.get(id) ?? [] }) : null;
      memo.set(id, v);
      return v;
    };
  }

  function vecForCandidate(it, cat, featuresFor) {
    if (it.kind === 'episode' && it.series?.id) {
      const s = cat.items.get(it.series.id);
      return s ? featuresOf(it, { seriesMeta: { ...s.meta, year: s.year }, collections: cat.itemColl.get(s.id) ?? [] }) : featuresOf(it);
    }
    return featuresFor(it.id) ?? featuresOf(it);
  }

  async function context(v, { device, hour } = {}) {
    const t = now();
    const pref = rs.pref(v.userId);
    const cat = await catalog(v);
    // 看没看过以他自己的 Emby 账号和 NWEB 里的观看为准；取不到（Emby 连不上）时整行报错，不拿过时的目录凑（前端这一行显示「暂时取不到」）。
    const live = await liveState(v, cat.libs, pref.history ? rs.events(v.userId, { since: t - 30 * 86400_000 }) : []);
    try { syncEmby(v, pref, live.history); } catch (err) { log(`[reco] 从 Emby 补记录失败：${err?.code ?? 'internal'}`); }
    const featuresFor = vectors(cat);
    const events = pref.history ? rs.events(v.userId, { since: t - cfg().retentionDays * 86400_000 }) : [];
    const fb = rs.feedback(v.userId);
    const notInterested = new Set(fb.map((f) => f.target));
    const favorites = [...cat.items.values()].filter((it) => it.user.fav).map((it) => it.id);
    const playCounts = new Map([...cat.items.values()].map((it) => [it.id, it.playCount ?? 0]));
    const profile = buildProfile({ events, featuresFor, favorites, playCounts, notInterested: [...notInterested].filter((id) => cat.items.has(id)), now: t });
    const h = Number.isInteger(hour) ? hour : localTime(t, cfg().timeZone).hour;
    return { t, pref, cat, featuresFor, events, notInterested, profile, bucket: timeBucket(h), device: device ?? 'unknown', signals: rs.signals(v.userId, t), picks: rs.picks(v.userId, t), live };
  }

  // 看过了吗（叠上现在的状态）。剧：Emby 说全看完（Played 或还剩 0 集），或者推断出来没有下一集了（finished）。
  const seen = (ctx, it) => it.user.played || ctx.live.watched.has(it.id)
    || (it.kind === 'series' && (it.user.unplayedCount === 0 || ctx.finished?.has(it.id)));

  // 候选：目录里没看过的、追剧的下一集、继续观看、和最近看完的相似的、Sora 挑的、家里人最近看完的、很久以前收藏的（重看）
  async function candidates(v, ctx, surface) {
    const { cat, featuresFor, notInterested, t } = ctx;
    const cands = new Map();
    const blocked = (it) => notInterested.has(it.id) || (it.series?.id && notInterested.has(it.series.id));
    const put = (it, source, extra = {}) => {
      if (blocked(it)) return;
      const prev = cands.get(it.id);
      if (prev && (WEIGHTS.prior[prev.source] ?? 0) >= (WEIGHTS.prior[source] ?? 0)) { Object.assign(prev, { ...extra, ...prev }); return; }
      cands.set(it.id, { item: it, vec: vecForCandidate(it, cat, featuresFor), source, collections: cat.itemColl.get(it.id) ?? [], ...extra });
    };
    const { watched, touched } = ctx.live;
    const lastAt = (it) => Date.parse(it.user.lastPlayedAt ?? '') || 0;
    // 在追的剧：先 Resume（看到一半的集）、再 Emby 的 NextUp；NextUp 给的那集如果其实已经看完了（NWEB 记着、Emby 没跟上），或者
    // 最近在看的剧 NextUp 根本没给，就按集列表自己找下一集；一集都不剩 = 这部剧看完了（ctx.finished）。
    const inProgress = new Map(); // seriesId → 候选单集
    if (surface === 'offline') {
      for (const lib of cat.libs) {
        const list = await media.call(() => v.src.resume(v.cred, { parentId: lib.id, limit: 12 }), { viewer: v });
        media.remember(v, list, lib.id);
        for (const it of list) {
          if (watched.has(it.id)) continue;
          if (it.series?.id) { if (inProgress.has(it.series.id)) continue; inProgress.set(it.series.id, it); }
          put(it, 'continue', { activity: lastAt(it) });
        }
      }
    }
    const tvLibs = cat.libs.filter((l) => l.type === 'tvshows' || l.type === 'mixed');
    for (const lib of tvLibs) {
      const list = await media.call(() => v.src.nextUp(v.cred, { parentId: lib.id, limit: 24 }), { viewer: v });
      media.remember(v, list, lib.id);
      for (const ep of list) {
        const sid = ep.series?.id;
        if (!sid || inProgress.has(sid) || watched.has(ep.id)) continue;
        inProgress.set(sid, ep);
        put(ep, 'next_up', { activity: touched.get(sid) ?? 0 });
      }
    }
    ctx.finished = new Set();
    const pending = [...touched.entries()].filter(([sid]) => !inProgress.has(sid) && cat.items.has(sid)).sort((a, b) => b[1] - a[1]).slice(0, 5);
    for (const [sid, at] of pending) {
      let eps = [];
      try { eps = await media.call(() => v.src.episodes(v.cred, sid, {}), { viewer: v }); } catch { continue; }
      eps.sort((a, b) => (a.series?.season ?? 0) - (b.series?.season ?? 0) || (a.series?.episode ?? 0) - (b.series?.episode ?? 0));
      const done = (e) => e.user.played || watched.has(e.id);
      let last = -1;
      eps.forEach((e, i) => { if (done(e)) last = i; });
      const next = eps.slice(last + 1).find((e) => !done(e));
      if (!next) { ctx.finished.add(sid); continue; }
      media.remember(v, [next], cat.items.get(sid).libraryId);
      inProgress.set(sid, next);
      put(next, 'next_up', { activity: at });
    }
    for (const it of cat.items.values()) {
      if (it.kind === 'series' && inProgress.has(it.id)) continue; // 剧本身不和它的下一集重复出现
      if (seen(ctx, it)) continue; // 推荐里不给看过的（第四轮起「重看」也不给）
      put(it, 'catalog');
    }
    // 和最近看完的相似：最近 3 次看完（或看了六成以上）的片子 / 剧，各问 Emby 一次「相似」
    const seeds = [];
    for (const e of ctx.events) {
      const id = e.seriesId ?? e.itemId;
      if (e.completion >= 0.6 && !seeds.includes(id) && cat.items.has(id)) seeds.push(id);
      if (seeds.length >= 3) break;
    }
    for (const sid of seeds) {
      let list = [];
      try { list = await media.call(() => v.src.similar(v.cred, sid, { limit: 12 }), { viewer: v }); } catch { list = []; }
      for (const s of list) {
        const it = cat.items.get(s.id);
        if (it && !seen(ctx, it)) put(it, 'similar', { seed: cat.items.get(sid)?.name ?? '' });
      }
    }
    // Sora 挑的：只认该成员看得到的（目录里的，或越权检查通过的单集）
    const libIds = cat.libs.map((l) => l.id);
    for (const p of ctx.picks) {
      let it = cat.items.get(p.itemId);
      if (!it && await media.libraryOf(v, p.itemId, libIds)) it = await media.call(() => v.src.getItem(v.cred, p.itemId, { detail: false }), { viewer: v });
      if (it) put(it, 'sora', { pick: p });
    }
    if (ctx.pref.family) {
      for (const f of rs.familyCompletions(v.userId, t - 30 * 86400_000)) {
        const it = cat.items.get(f.seriesId ?? f.itemId);
        if (it && !seen(ctx, it) && (cands.get(it.id)?.source ?? 'catalog') === 'catalog') put(it, 'family', { familyCount: f.n });
      }
    }
    // 最后一道：看过的电影 / 视频 / 单集、看完的剧一律不给（Sora 挑的也一样）
    for (const [id, c] of cands) {
      const it = c.item;
      if (it.kind === 'series' && inProgress.has(id)) { cands.delete(id); continue; } // 在追的剧给的是下一集，剧本身不重复出现
      if (watched.has(id) || ((it.kind === 'movie' || it.kind === 'video' || it.kind === 'episode') && it.user.played)
        || (it.kind === 'series' && (it.user.unplayedCount === 0 || ctx.finished.has(id) || it.user.played))) cands.delete(id);
    }
    return cands;
  }

  function explorePool(scored, profile) {
    const topGenres = new Set([...profile.affinity].filter(([k, w]) => k.startsWith('g:') && w > 0).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k]) => k));
    if (!topGenres.size) return [];
    return scored.filter((c) => c.source === 'catalog' && (c.item.meta?.communityRating ?? 0) >= WEIGHTS.exploreMinRating
      && ![...c.vec.keys()].some((k) => topGenres.has(k)))
      .sort((a, b) => (b.item.meta.communityRating - a.item.meta.communityRating)).slice(0, 5)
      .map((c) => ({ ...c, source: 'explore' }));
  }

  async function recommend(v, { surface = 'home', limit, device, hour, fresh = false } = {}) {
    if (!cfg().enabled) throw ERR.disabled();
    if (!['home', 'sora'].includes(surface)) throw ERR.bad('surface 只能是 home 或 sora');
    const n = Math.min(50, limit ?? SURFACE_LIMIT[surface]);
    const cacheKey = `${v.userId}|${surface}`;
    const useCache = !fresh && device === undefined && hour === undefined;
    const { sig } = await scope(v);
    if (useCache) { const hit = results.get(cacheKey); if (hit && hit.sig === sig && hit.out.limit >= n) return { ...hit.out, items: hit.out.items.slice(0, n) }; }
    const t0 = Date.now();
    const ctx = await context(v, { device, hour });
    const cands = await candidates(v, ctx, surface);
    let scored = [...cands.values()].map((c) => ({ ...c, ...scoreCandidate(c, ctx.profile, { now: ctx.t, bucket: ctx.bucket, device: ctx.device, signals: ctx.signals, surface }) }));
    if (surface === 'home') {
      // 看了一部分的（Emby 的 Resume）已经在「继续观看」那一行：这里不重复
      scored = scored.filter((c) => c.source !== 'continue' && !(c.item.user?.positionSec > 0 && !c.item.user?.played));
      const ups = scored.filter((c) => c.source === 'next_up').sort((a, b) => b.score - a.score).slice(3);
      const drop = new Set(ups.map((c) => c.item.id));
      scored = scored.filter((c) => !drop.has(c.item.id));
    }
    if (surface === 'sora') scored = scored.filter((c) => c.source === 'sora');
    scored.sort((a, b) => b.score - a.score);
    const libIds = ctx.cat.libs.map((l) => l.id);
    const picked = await pickPlayable(v, scored, libIds, (pool) => diversify(pool, { limit: n, explore: surface === 'sora' ? [] : explorePool(pool, ctx.profile) }));
    const entry = (c) => ({ item: c.item, source: c.source, score: Math.round(c.score * 1000) / 1000, reasons: reasonsOf(c, ctx.profile, { bucket: ctx.bucket, collectionNames: ctx.cat.collNames }), pick: c.pick ? { id: c.pick.id, reason: c.pick.reason, expiresAt: c.pick.expiresAt } : undefined });
    const out = {
      surface, generatedAt: ctx.t, bucket: ctx.bucket,
      items: picked.map(entry),
      limit: n,
    };
    if (surface === 'home') out.rows = await genreRows(v, ctx, scored, picked, libIds, entry);
    buildMs.push(Date.now() - t0); if (buildMs.length > 50) buildMs.shift();
    if (useCache) results.set(cacheKey, { sig, out });
    return out;
  }

  // ---- 推荐页按类型分行（第四轮）----
  // 口味：最近 TASTE_DAYS 天里看过的每个条目（Emby 他自己账号的最后播放 + NWEB 自己记的观看，同一条目只算最近一次；
  // 每一集各算一次，所以追一部综艺看了 8 集就是 8），按 0.5^(天数/14) 加权，记到它的类型上（单集用所在剧的类型）。返回 [{ key, title, w }]，权重大的在前，相同按名字。
  function genreTaste(ctx) {
    const since = ctx.t - TASTE_DAYS * 86400_000;
    const last = new Map(); // 条目 → { at：最近一次看的时间, of：取类型用的条目（单集用所在的剧） }
    const note = (id, of, at) => { if (id && Number.isFinite(at) && at >= since && at > (last.get(id)?.at ?? -Infinity)) last.set(id, { at, of }); };
    for (const it of ctx.live.history) note(it.id, it.series?.id ?? it.id, Date.parse(it.user.lastPlayedAt ?? ''));
    for (const e of ctx.events) note(e.itemId, e.seriesId ?? e.itemId, e.startedAt);
    const taste = new Map();
    let plays = 0;
    for (const { at, of } of last.values()) {
      const genres = splitGenres(ctx.cat.items.get(of)?.meta?.genres);
      if (!genres.length) continue;
      plays += 1;
      const w = Math.pow(0.5, (ctx.t - at) / 86400_000 / TASTE_HALF_LIFE_D);
      for (const g of genres) {
        const k = genreKey(g);
        const cur = taste.get(k) ?? { key: k, title: g, w: 0 };
        cur.w += w;
        taste.set(k, cur);
      }
    }
    if (plays < TASTE_MIN_PLAYS) return [];
    return [...taste.values()].sort((a, b) => b.w - a.w || a.key.localeCompare(b.key));
  }

  // 一个候选的类型：自己的，单集用所在剧的
  const genresOf = (ctx, c) => {
    const own = c.item.meta?.genres;
    const g = own?.length ? own : ctx.cat.items.get(c.item.series?.id)?.meta?.genres;
    return new Set(splitGenres(g).map(genreKey));
  };

  // 分行：按口味从高到低取类型，每行放还没放过的、这个类型的候选（按分数），一个条目只出现在一行里。
  // 太宽的类型（占候选一半以上）不单独成行；不到 ROW_MIN 个的行不要。最后按当前身份逐条核对能不能播（第一轮的规则）。
  // 一行类型都没有 → 只给一行「为你推荐」（就是原来的那份）；只有 1–2 行 → 后面再接一行「为你推荐」，放剩下的。
  async function genreRows(v, ctx, scored, picked, libIds, entry) {
    const taste = genreTaste(ctx);
    const pool = [...scored].sort((a, b) => b.score - a.score || a.item.id.localeCompare(b.item.id)).map((c) => ({ c, g: genresOf(ctx, c) }));
    const used = new Set();
    const rows = [];
    for (const t of taste) {
      if (rows.length >= ROWS_MAX) break;
      const having = pool.filter((x) => x.g.has(t.key));
      if (pool.length >= 2 * ROW_MIN && having.length > pool.length * BROAD_SHARE) continue;
      const items = having.filter((x) => !used.has(x.c.item.id)).slice(0, ROW_SIZE).map((x) => x.c);
      if (items.length < ROW_MIN) continue;
      for (const c of items) used.add(c.item.id);
      rows.push({ key: `genre:${t.key}`, kind: 'genre', title: t.title, genre: t.title, items });
    }
    const all = rows.flatMap((r) => r.items);
    if (all.length) {
      const ok = await media.playableIds(v, all.map((c) => c.item.id), libIds);
      for (const r of rows) r.items = r.items.filter((c) => ok.has(c.item.id));
    }
    const kept = rows.filter((r) => r.items.length >= ROW_MIN);
    if (kept.length < 3) {
      const shown = new Set(kept.flatMap((r) => r.items.map((c) => c.item.id)));
      const rest = picked.filter((c) => !shown.has(c.item.id));
      if (rest.length || !kept.length) kept.push({ key: 'fallback', kind: 'fallback', title: null, items: rest });
    }
    return kept.map((r) => ({ key: r.key, kind: r.kind, title: r.title, ...(r.genre ? { genre: r.genre } : {}), items: r.items.map(entry) }));
  }

  // 详情页「更多类似」：Emby 的相似 + 目录里元数据最接近的（同合集、同导演、同类型），按「和这部像」为主、「合你口味」为辅
  async function similar(v, id, { limit = 12 } = {}) {
    if (!cfg().enabled) throw ERR.disabled();
    const ctx = await context(v);
    const { cat, featuresFor, profile } = ctx;
    let seed = cat.items.get(id);
    if (!seed) {
      if (!await media.libraryOf(v, id, cat.libs.map((l) => l.id))) throw ERR.notFound();
      const it = await media.call(() => v.src.getItem(v.cred, id, { detail: false }), { viewer: v });
      if (!it) throw ERR.notFound();
      seed = it.series?.id && cat.items.get(it.series.id) ? cat.items.get(it.series.id) : it;
    }
    const seedVec = featuresFor(seed.id) ?? featuresOf(seed);
    const pool = new Map();
    let fromEmby = [];
    try { fromEmby = await media.call(() => v.src.similar(v.cred, seed.id, { limit: 24 }), { viewer: v }); } catch { fromEmby = []; }
    for (const s of fromEmby) { const it = cat.items.get(s.id); if (it) pool.set(it.id, 'similar'); }
    const near = [];
    for (const it of cat.items.values()) if (it.id !== seed.id) near.push([it, dot(seedVec, featuresFor(it.id))]);
    near.sort((a, b) => b[1] - a[1]);
    for (const [it] of near.slice(0, 40)) if (!pool.has(it.id)) pool.set(it.id, 'catalog');
    const scored = [];
    for (const [cid, source] of pool) {
      const it = cat.items.get(cid);
      if (cid === seed.id || ctx.notInterested.has(cid) || (it.kind === 'movie' && (it.user.played || ctx.live.watched.has(cid))) || (it.kind === 'series' && seen(ctx, it))) continue;
      const vec = featuresFor(cid);
      const sim = dot(seedVec, vec);
      let aff = 0;
      for (const [k, w] of vec) aff += (profile.affinity.get(k) ?? 0) * w;
      const score = 0.6 * sim + 0.4 * aff + 0.1 * qualityOf(it) + (source === 'similar' ? 0.1 : 0);
      const shared = [...vec.keys()].filter((k) => seedVec.has(k)).sort((a, b) => (seedVec.get(b) * vec.get(b)) - (seedVec.get(a) * vec.get(a)));
      scored.push({ item: it, vec, score, source, collections: cat.itemColl.get(cid) ?? [], shared });
    }
    scored.sort((a, b) => b.score - a.score);
    const picked = await pickPlayable(v, scored, cat.libs.map((l) => l.id), (pool) => diversify(pool, { limit: Math.min(30, limit) }));
    return {
      seedId: seed.id,
      items: picked.map((c) => ({ item: c.item, source: c.source, score: Math.round(c.score * 1000) / 1000, reasons: sharedReason(c.shared, c.item, cat) })),
    };
  }

  function sharedReason(shared, it, cat) {
    const k = shared[0];
    if (!k) return [{ code: 'similar_item', params: {} }];
    const i = k.indexOf(':'); const t = k.slice(0, i); const v = k.slice(i + 1);
    const code = { c: 'same_collection', d: 'same_director', a: 'same_actor', g: 'same_genre', k: 'same_tag', w: 'same_writer', s: 'same_studio' }[t] ?? 'similar_item';
    const name = t === 'c' ? cat.collNames.get(v) ?? '' : t === 'g' ? (it.meta?.genres ?? []).find((x) => x.toLowerCase() === v) ?? v : t === 'k' ? (it.meta?.tags ?? []).find((x) => x.toLowerCase() === v) ?? v : v;
    return [{ code, params: { name } }];
  }

  // 离线 / 智能缓存的片单（给 iOS）：按「接下来最可能看」排；追的剧打包成接下来几集；按预算截断。
  // 每项：{ id, kind, title, seriesId, season, episode, durationSec, sizeBytes, sizeEstimated, p, reasons, source, bundle }
  async function offline(v, { budgetMb = 2048, limit = 40, device, exclude = [] } = {}) {
    if (!cfg().enabled) throw ERR.disabled();
    if (!Number.isFinite(budgetMb) || budgetMb < 100 || budgetMb > 64 * 1024) throw ERR.bad('budgetMb 要在 100–65536 之间');
    const ctx = await context(v, { device });
    const cands = await candidates(v, ctx, 'offline');
    const scored = [...cands.values()].map((c) => ({ ...c, ...scoreCandidate(c, ctx.profile, { now: ctx.t, bucket: null, device: ctx.device, signals: ctx.signals, surface: 'offline' }) }))
      .sort((a, b) => b.score - a.score);
    const excluded = new Set(exclude);
    const ranked = await pickPlayable(v, scored.filter((c) => !excluded.has(c.item.id) || c.item.kind === 'episode'), ctx.cat.libs.map((l) => l.id), (pool) => diversify(pool, { limit: 60 }));
    const budget = budgetMb * 1024 * 1024;
    const entries = [];
    let used = 0;
    let detailCalls = 0;
    const sizeOf = async (it) => {
      if (detailCalls >= 60) return { size: estimate(it), est: true };
      detailCalls += 1;
      try {
        const d = await media.call(() => v.src.getItem(v.cred, it.id, { detail: true }), { viewer: v });
        const sz = offlineVersions?.readyBytes(v, d) ?? d?.sources?.[0]?.size;
        return typeof sz === 'number' && sz > 0 ? { size: sz, est: false } : { size: estimate(d ?? it), est: true };
      } catch { return { size: estimate(it), est: true }; }
    };
    for (const c of ranked) {
      if (entries.length >= limit) break;
      let group = [c.item];
      if (c.item.kind === 'series' || c.source === 'next_up' || (c.source === 'continue' && c.item.kind === 'episode')) {
        const sid = c.item.kind === 'series' ? c.item.id : c.item.series?.id;
        let eps = [];
        try { eps = await media.call(() => v.src.episodes(v.cred, sid, {}), { viewer: v }); } catch { eps = []; }
        eps.sort((a, b) => (a.series?.season ?? 0) - (b.series?.season ?? 0) || (a.series?.episode ?? 0) - (b.series?.episode ?? 0));
        const from = c.item.kind === 'series' ? 0 : Math.max(0, eps.findIndex((e) => e.id === c.item.id));
        group = eps.slice(from).filter((e, i) => i === 0 || !e.user.played).slice(0, 3);
        if (!group.length) continue;
        const libId = c.item.libraryId ?? ctx.cat.items.get(sid)?.libraryId;
        if (libId) media.remember(v, group, libId);
      }
      const p = Math.round((1 / (1 + Math.exp(-(c.score * 3 - 1)))) * 100) / 100;
      const reasons = reasonsOf(c, ctx.profile, { collectionNames: ctx.cat.collNames });
      for (let i = 0; i < group.length; i++) {
        const it = group[i];
        if (entries.length >= limit) break;
        if (excluded.has(it.id)) continue;
        const { size, est } = await sizeOf(it);
        // 放不下就跳过（剧的后几集也不要了，免得缺集）；后面更小的条目可能还放得下
        if (used + size > budget) break;
        used += size;
        entries.push({
          id: it.id, kind: it.kind, title: it.name, seriesId: it.series?.id ?? null, seriesName: it.series?.name ?? null, season: it.series?.season ?? null, episode: it.series?.episode ?? null,
          durationSec: it.durationSec ?? null, sizeBytes: Math.round(size), sizeEstimated: est, p: Math.round(p * Math.pow(0.85, i) * 100) / 100, reasons, source: c.source,
          bundle: group.length > 1 ? { id: it.series?.id ?? c.item.id, index: i } : null,
        });
      }
    }
    return { generatedAt: ctx.t, budgetBytes: budget, usedBytes: Math.round(used), entries };
  }

  // 拿不到文件大小时按码率估：有码率用码率，没有按 5 Mbps
  function estimate(it) {
    const sec = it?.durationSec ?? 1800;
    const bps = it?.sources?.[0]?.bitrate ?? it?.bitrate ?? 5_000_000;
    return (sec * bps) / 8;
  }

  // ---- 本人的开关、反馈、调试 ----
  function prefs(userId) { const p = rs.pref(userId); return { history: p.history, family: p.family, sora: p.sora }; }
  function setPrefs(userId, patch) {
    const ok = {};
    for (const k of ['history', 'family', 'sora']) if (patch?.[k] !== undefined) {
      if (typeof patch[k] !== 'boolean') throw ERR.bad(`${k} 只能是 true 或 false`);
      ok[k] = patch[k];
    }
    if (!Object.keys(ok).length) throw ERR.bad('没有要改的开关');
    rs.setPref(userId, ok, now());
    if (ok.sora === false) rs.clearAgentData(userId);
    // 「参考家里人」会影响别人的推荐：全部重算
    if (ok.family !== undefined) results.clear(); else invalidate(userId);
    return prefs(userId);
  }
  function resetHistory(userId) {
    const t = now();
    const n = rs.deleteEvents(userId);
    for (const k of [...sessions.keys()]) if (k.startsWith(`${userId}|`)) sessions.delete(k);
    rs.setPref(userId, { resetAt: t, syncedAt: t }, t);
    invalidate(userId);
    return { deleted: n };
  }
  async function feedback(v, { itemId, action, scope = 'item' }) {
    if (!['not_interested', 'undo'].includes(action)) throw ERR.bad('action 只能是 not_interested 或 undo');
    if (!['item', 'series'].includes(scope)) throw ERR.bad('scope 只能是 item 或 series');
    const cat = await catalog(v);
    if (!await media.libraryOf(v, itemId, cat.libs.map((l) => l.id))) throw ERR.notFound();
    let target = itemId;
    if (scope === 'series') {
      const info = await itemInfo(v, itemId);
      target = info?.kind === 'series' ? itemId : info?.seriesId ?? itemId;
    }
    if (action === 'undo') rs.removeFeedback(v.userId, scope, target); else rs.addFeedback(v.userId, scope, target, now());
    invalidate(v.userId);
    return { itemId, action, scope, target };
  }
  async function debug(v, { itemId } = {}) {
    const ctx = await context(v);
    const summary = profileSummary(ctx.profile);
    if (!itemId) return { profile: summary, bucket: ctx.bucket, events: ctx.events.length, prefs: prefs(v.userId) };
    const cands = await candidates(v, ctx, 'home');
    const c = cands.get(itemId);
    if (!c) {
      const it = ctx.cat.items.get(itemId);
      const why = !it ? 'not_in_catalog' : ctx.notInterested.has(itemId) ? 'not_interested' : it.user.played ? 'already_watched' : 'not_a_candidate';
      return { profile: summary, item: { id: itemId, candidate: false, why } };
    }
    const s = scoreCandidate(c, ctx.profile, { now: ctx.t, bucket: ctx.bucket, device: ctx.device, signals: ctx.signals, surface: 'home' });
    return {
      profile: summary, bucket: ctx.bucket,
      item: { id: itemId, candidate: true, source: c.source, score: Math.round(s.score * 1000) / 1000, parts: Object.fromEntries(Object.entries(s.parts).map(([k, x]) => [k, Math.round(x * 1000) / 1000])),
        topFeatures: s.top.map(([k, x]) => ({ feature: k, contribution: Math.round(x * 1000) / 1000 })), reasons: reasonsOf({ ...c, ...s }, ctx.profile, { bucket: ctx.bucket, collectionNames: ctx.cat.collNames }) },
    };
  }

  // ---- 给 Sora 的读写口（phase 2 契约的最小实现）----
  function soraAllowed(userId) { return cfg().soraAccess === true && rs.pref(userId).sora === true; }
  function requireSora(userId) { if (!soraAllowed(userId)) throw ERR.sora(); }
  function soraMembers(userIds) { return userIds.filter((id) => soraAllowed(id)); }
  async function soraProfile(v) {
    requireSora(v.userId);
    rs.audit(v.userId, 'sora', 'read_profile', now());
    const ctx = await context(v);
    const recent = [];
    const seen = new Set();
    for (const e of ctx.events) {
      const key = e.seriesId ?? e.itemId;
      if (seen.has(key)) continue;
      seen.add(key);
      const it = ctx.cat.items.get(key);
      if (it) recent.push({ id: it.id, title: it.name, kind: it.kind, watchedAt: e.startedAt, completion: e.completion });
      if (recent.length >= 10) break;
    }
    return {
      profile: profileSummary(ctx.profile),
      recent,
      signals: ctx.signals.map((s) => ({ id: s.id, text: s.text, expiresAt: s.expiresAt })),
      picks: ctx.picks.map((p) => ({ id: p.id, itemId: p.itemId, reason: p.reason, expiresAt: p.expiresAt })),
      ...(soraPreference ? { journalPreferences: soraPreference.summary(v.userId) } : {}),
    };
  }
  async function soraCandidates(v, surface) {
    requireSora(v.userId);
    rs.audit(v.userId, 'sora', `read_${surface}`, now());
    return recommend(v, { surface, fresh: true });
  }
  async function soraPick(v, { itemId, reason, ttlHours = 72 }) {
    requireSora(v.userId);
    if (typeof itemId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(itemId)) throw ERR.bad('itemId 不对');
    if (typeof reason !== 'string' || !reason.trim() || reason.length > 200) throw ERR.bad('reason 要 1–200 个字');
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > PICK_TTL_MAX_H) throw ERR.bad(`ttlHours 要在 1–${PICK_TTL_MAX_H} 之间`);
    const cat = await catalog(v);
    if (!await media.libraryOf(v, itemId, cat.libs.map((l) => l.id))) throw ERR.notFound();
    const t = now();
    const id = rs.addPick(v.userId, { itemId, reason: reason.trim(), source: 'sora', expiresAt: t + ttlHours * 3600_000 }, t);
    rs.audit(v.userId, 'sora', 'add_pick', t);
    invalidate(v.userId);
    return { id, itemId, expiresAt: t + ttlHours * 3600_000 };
  }
  function soraRemovePick(userId, id) {
    requireSora(userId);
    const n = rs.removePick(userId, id);
    rs.audit(userId, 'sora', 'remove_pick', now());
    invalidate(userId);
    return { removed: n > 0 };
  }
  function soraSignal(userId, { text, genres = [], tags = [], maxMinutes, minMinutes, ttlHours = 6 }) {
    requireSora(userId);
    if (typeof text !== 'string' || !text.trim() || text.length > 200) throw ERR.bad('text 要 1–200 个字');
    const strList = (x, name) => { if (!Array.isArray(x) || x.length > 10 || x.some((s) => typeof s !== 'string' || !s || s.length > 60)) throw ERR.bad(`${name} 要是最多 10 个、每个 1–60 字的字符串`); return x; };
    const mins = (x, name) => { if (x === undefined || x === null) return undefined; if (!Number.isInteger(x) || x < 1 || x > 600) throw ERR.bad(`${name} 要在 1–600 之间`); return x; };
    if (!Number.isInteger(ttlHours) || ttlHours < 1 || ttlHours > SIGNAL_TTL_MAX_H) throw ERR.bad(`ttlHours 要在 1–${SIGNAL_TTL_MAX_H} 之间`);
    const boost = { genres: strList(genres, 'genres'), tags: strList(tags, 'tags'), maxMinutes: mins(maxMinutes, 'maxMinutes'), minMinutes: mins(minMinutes, 'minMinutes') };
    const t = now();
    const id = rs.addSignal(userId, { text: text.trim(), boost, source: 'sora', expiresAt: t + ttlHours * 3600_000 }, t);
    rs.audit(userId, 'sora', 'add_signal', t);
    invalidate(userId);
    return { id, expiresAt: t + ttlHours * 3600_000 };
  }
  function auditOf(userId) { return rs.auditOf(userId); }

  // ---- 管理员：只有汇总 ----
  function health() {
    const t = now();
    const avg = buildMs.length ? Math.round(buildMs.reduce((a, b) => a + b, 0) / buildMs.length) : null;
    return {
      enabled: cfg().enabled, soraAccess: cfg().soraAccess, retentionDays: cfg().retentionDays,
      members: rs.prefStats(), events: { total: rs.countEvents(0), last7d: rs.countEvents(t - 7 * 86400_000) },
      activeSessions: sessions.size, avgBuildMs: avg,
    };
  }

  return {
    onProgress, flush, recommend, similar, offline, prefs, setPrefs, resetHistory, feedback, debug,
    soraAllowed, soraMembers, soraProfile, soraCandidates, soraPick, soraRemovePick, soraSignal, auditOf, health,
    _store: rs, _catalog: catalog,
  };
}
