// 刷图（套图）的业务：抽样组套、备货、状态流转、「标记为已读完」。设计见 03-媒体来源.md「刷图（套图）」。
// 路由层（routes/sets.mjs）只调这里；SQL 在 store/photo-sets.mjs；Emby 只经适配器的 sampleItems / listItems / markPlayed。
//
// 硬规则：不做全库计数、不把全库 ID 拉进内存。随机由来源完成（Emby：SortBy=Random + 过滤 + Limit），
// NWeb 每次只拿「还差的张数 + 余量」条，最多 MAX_ROUNDS 轮。

import { randomInt } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { MediaError } from './service.mjs';
import { SAMPLE_LIMIT_MAX } from './emby.mjs';
import { relDir } from './util.mjs';

export const SET_SIZE = 40;            // 每套张数（Owner 定）
export const FAV_MAX = 10;             // 惊喜：最多 10 张收藏（Owner 定）
export const SMART_HIGH_MAX = 10;      // 智能：AI 高分最多 10 张（Owner 定）
export const SMART_RANDOM_MIN = 25;    // 智能：随机至少 25 张（Owner 定）
export const SMART_LOW_MAX = 5;        // 智能：低分最多 5 张（Owner 定）
export const MODES = Object.freeze(['surprise', 'random', 'mixed', 'smart']);
export const OPEN_MODES = Object.freeze(['surprise', 'random', 'mixed']); // 基础模式；smart 按来源评分能力动态加入
export const STOCK = 3;                // K：每个模式最多备这么多套「未开始」
export const KEEP_DONE = 3;            // N：每个模式保留最近这么多套「已完成」，其余删除
export const MAX_OPEN = 12;            // 每个模式未完成（未开始 + 阅读中）的硬上限，到了就不再补货
export const PAD = 20;                 // 每次抽样多要的余量（给去重、本地已读过滤留余地）
export const EXCLUDE_MAX = 300;        // 一次请求最多带这么多个 ExcludeItemIds（URL 长度约 3–4 KB）
export const MAX_ROUNDS = 3;           // 每一类抽样最多问几轮
export const LOCAL_ROUNDS = 4;         // NWEB_READ_STATE=local 时「未读」的抽样轮数（未读要在 NWeb 侧过滤）
export const MARK_CONCURRENCY = 4;     // 「标记为已读完」写 Emby 的并发
export const EMPTY_BACKOFF_MS = 5 * 60_000; // 某模式抽不出任何照片后，自动补货暂停这么久（手动 POST 不受限）
const SMART_SAMPLE_LIMIT = Math.min(SAMPLE_LIMIT_MAX, SET_SIZE + PAD + 20);

const ERR = {
  unavailable: () => new MediaError(404, 'photos_unavailable', '照片服务还没有设置，或者你在 Emby 里看不到这个库'),
  notFound: () => new AppError(404, 'set_not_found', '没有这套图，或者它已经被清理了'),
  badMode: () => new AppError(400, 'bad_mode', '模式只能是 surprise、random、mixed、live 或 smart'),
  modeUnavailable: () => new AppError(409, 'mode_unavailable', '这个模式今后开放'),
  stockFull: () => new AppError(409, 'sets_stock_full', '这一行还有没开始的套图，先看完再要新的吧'),
  empty: () => new AppError(409, 'sets_empty', '没有可以组成套图的照片'),
  partial: (n) => new AppError(502, 'set_done_partial', `有 ${n} 张照片没能标为已读，请稍后再试`),
};
export { ERR as SET_ERRORS };

const iso = (sec) => (sec ? new Date(sec * 1000).toISOString() : null);

/**
 * @param {object} o
 * @param {object} o.store   store（用 photoSets、mediaState）
 * @param {object} o.media   media/service.mjs
 * @param {Function} [o.now]
 * @param {Function} [o.random] 0–1 的随机数（洗牌用），默认 crypto
 * @param {Function} [o.log]
 */
export function createPhotoSetService({ store, media, now = () => Date.now(), random, log = () => {} }) {
  const sets = store.photoSets;
  const rand = random ?? (() => randomInt(0, 2 ** 32) / 2 ** 32);
  const locks = new Map();     // userId → 队尾 promise（同一用户的生成全部串行：跨模式去重要看到刚生成的套）
  const pending = new Set();   // 后台任务
  const emptyUntil = new Map(); // `${userId}|${mode}` → 时间戳：抽不出照片后暂停自动补货

  function lock(key, fn) {
    const prev = locks.get(key) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.catch(() => {});
    locks.set(key, tail);
    tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
    return run;
  }

  function background(label, fn) {
    const p = (async () => {
      try { await fn(); } catch (err) { log(`刷图：后台补货失败（${label}：${err?.code ?? 'error'}）`); }
    })();
    pending.add(p);
    p.finally(() => pending.delete(p));
  }
  // 单测、冒烟用：等后台补货做完。
  async function idle() { while (pending.size) await Promise.all([...pending]); }

  // ---- 谁在看、哪个库 ----
  // 来源无关的那几件事（抽样、本地过滤、收藏 / 已读怎么算、取成员、标已读）都挂在上下文 c 上：
  // Emby 的写在下面；照片来源是 Immich 时由 media.immich.setsCtx() 给出同样形状的一份（规则见 13-Immich接入 §2.3）。
  async function ctx(userId) {
    if (media.photosSource?.() === 'immich' && media.immich) return media.immich.setsCtx(userId); // 未配置 503、未绑定 403 immich_not_bound
    const v = media.viewer(userId); // 未配置 503、未绑定 403 emby_not_bound
    const lib = await media.photoLibrary(v);
    if (!lib) throw ERR.unavailable();
    const key = { source: 'emby', serverId: media.embyConfig()?.serverId ?? '', libraryId: lib.id };
    // 「未读」= 既不是已读也不是收藏。emby：交给 Emby 过滤；local：收藏交给 Emby、已读在 NWeb 侧滤；off：没有已读，非收藏即未读。
    // readState 是运行中可改的实例设置：每次现读（后台补货会晚一点才用到这个上下文）。
    const unread = () => (media.readState === 'emby' ? { played: false, favorite: false } : media.readState === 'local' ? { favorite: false, local: true } : { favorite: false });
    return {
      v, lib, key, stateSource: 'emby', get readMode() { return media.readState; },
      filters: { fav: { favorite: true }, get unread() { return unread(); }, relaxed: { favorite: false }, any: {} },
      sample: (filter, { excludeIds, limit }) => v.src.sampleItems(v.cred, { parentId: lib.id, kinds: ['photo'], played: filter.played, favorite: filter.favorite, excludeIds, limit }),
      accept(cands, filter, rejected) {
        // 0.6.11：被动态按引用用过的照片不再进随机模式的套图（契约「追加 C」；记号在 nweb_media_used）。
        if (filter.skipUsed && cands.length) {
          const used = store.mediaRefs.usedAmong('emby', cands.map((it) => it.id));
          cands = cands.filter((it) => { if (used.has(it.id)) { rejected.add(it.id); return false; } return true; });
        }
        if (!filter.local || !cands.length) return cands;
        const reads = store.mediaState.reads(v.userId, 'emby', cands.map((it) => it.id));
        return cands.filter((it) => { if (reads.get(it.id)) { rejected.add(it.id); return false; } return true; });
      },
      favOf: (it) => it.user.fav,
      readsFor: (items) => media.readsFor(v, items),
      fetchMembers: async (ids) => {
        const res = await v.src.listItems(v.cred, { parentId: lib.id, recursive: true, kinds: ['photo'], ids, limit: ids.length, sort: 'name', withPath: true });
        return res.items;
      },
      markRead: async (items) => {
        const ids = items.map((it) => it.id);
        if (media.readState === 'local') { store.mediaState.setReadMany(userId, 'emby', ids); return { ok: ids, gone: [], failed: [] }; }
        return v.src.markPlayed(v.cred, ids, { concurrency: MARK_CONCURRENCY });
      },
      forget: (id) => media.browseCache.delete(`item|${v.key}|${id}`),
      call: (fn) => media.call(fn, { viewer: v }),
      // Emby does not carry NWEB's AI index.  Keep the row usable as a bounded
      // random fallback and mark it degraded in the shelf response below.
      smartAvailable: true,
      smartQuality: false,
      scoreItems: async (items) => new Map(items.map((it) => [it.id, null])),
    };
  }

  // ---- 抽样 ----
  // 从来源随机抽 need 张满足 filter 的照片。taken：本套已有（必须排除）；avoid：同一用户其他未完成套图里的（尽量排除）。
  // filter = { played?, favorite?, local? }：local 表示来源筛不了、还要在 NWeb 侧再滤一道（c.accept；例如 NWEB_READ_STATE=local 的「未读」）。
  async function draw(c, filter, need, taken, avoid, stats) {
    const got = [];
    if (need <= 0) return got;
    const rejected = new Set();
    const rounds = filter.local ? LOCAL_ROUNDS : MAX_ROUNDS;
    for (let round = 0; round < rounds && got.length < need; round++) {
      // 排除列表：本套已有的优先（一定不能重复），然后是本次被本地过滤掉的，最后是其他未完成套图的；总数封顶。
      const excludeIds = [];
      for (const src of [taken, rejected, avoid]) {
        for (const id of src) { if (excludeIds.length >= EXCLUDE_MAX) break; excludeIds.push(id); }
      }
      const limit = Math.min(SAMPLE_LIMIT_MAX, need - got.length + PAD);
      const res = await c.call(() => c.sample(filter, { excludeIds, limit }));
      stats.calls++;
      let cands = res.items.filter((it) => it.kind === 'photo' && !taken.has(it.id) && !avoid.has(it.id) && !rejected.has(it.id));
      cands = c.accept(cands, filter, rejected);
      if (cands && typeof cands.then === 'function') cands = await cands;
      for (const it of cands) {
        if (got.length >= need) break;
        got.push(it);
        taken.add(it.id);
      }
      // 来源给的比要的少：在当前排除条件下已经抽空了，再问也没有。
      if (res.rawCount < limit) break;
    }
    return got;
  }

  // Smart sets deliberately sample through the source's random endpoint.  It never downloads an
  // entire library just to rank it: the source returns a bounded candidate pool and the local AI
  // index ranks that pool.  If only part of the pool has AI data, the remaining slots stay random.
  async function drawSmart(c, need, taken, avoid, stats) {
    if (need <= 0) return [];
    const pool = [];
    const seen = new Set([...taken, ...avoid]);
    const rejected = new Set();
    for (let round = 0; round < MAX_ROUNDS && pool.length < Math.max(need, SMART_SAMPLE_LIMIT); round++) {
      const excludeIds = [];
      for (const src of [taken, rejected, avoid, new Set(pool.map(({ it }) => it.id))]) {
        for (const id of src) {
          if (excludeIds.length >= EXCLUDE_MAX) break;
          excludeIds.push(id);
        }
      }
      const limit = Math.min(SAMPLE_LIMIT_MAX, Math.max(need - pool.length, SMART_SAMPLE_LIMIT));
      const res = await c.call(() => c.sample(c.filters.any, { excludeIds, limit }));
      stats.calls++;
      let cands = (res.items ?? []).filter((it) => it.kind === 'photo' && !seen.has(it.id) && !rejected.has(it.id));
      cands = c.accept(cands, c.filters.any, rejected);
      if (cands && typeof cands.then === 'function') cands = await cands;
      const scores = typeof c.scoreItems === 'function' ? await c.scoreItems(cands) : new Map(cands.map((it) => [it.id, null]));
      // A source can support the smart row while this bounded sample still
      // has no usable aesthetic result. Keep that distinction for the shelf:
      // the set remains useful as a random fallback, but is marked degraded.
      if (c.smartQuality !== false && [...scores.values()].some((score) => Number.isFinite(score))) c.smartQuality = true;
      for (const it of cands) {
        if (seen.has(it.id)) continue;
        seen.add(it.id);
        pool.push({ it, score: scores.get(it.id) });
      }
      if ((res.rawCount ?? res.items?.length ?? 0) < limit) break;
    }
    return pool;
  }

  function smartCompose(pool, need) {
    if (!pool.length || need <= 0) return [];
    const shuffled = pool.slice();
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    // A short library should remain random instead of spending its few photos on
    // the high/low buckets. This guarantees the random tier is at least
    // min(25, available) whenever the source can provide that many candidates.
    if (pool.length <= need) return shuffled.slice(0, need).map((x) => x.it);

    const ranked = pool.filter((x) => Number.isFinite(x.score)).sort((a, b) => b.score - a.score);
    const high = ranked.slice(0, Math.min(SMART_HIGH_MAX, need));
    const highIds = new Set(high.map((x) => x.it.id));
    const lowCount = Math.min(SMART_LOW_MAX, Math.max(0, need - high.length));
    const low = lowCount ? ranked.filter((x) => !highIds.has(x.it.id)).slice(-lowCount) : [];
    const lowIds = new Set(low.map((x) => x.it.id));
    const middlePool = shuffled.filter((x) => !highIds.has(x.it.id) && !lowIds.has(x.it.id));
    const middleCount = Math.min(SMART_RANDOM_MIN, Math.max(0, need - high.length - low.length));
    const middle = middlePool.slice(0, middleCount);
    const chosen = high.concat(middle, low);
    const used = new Set(chosen.map((x) => x.it.id));
    for (const x of shuffled) {
      if (chosen.length >= need) break;
      if (!used.has(x.it.id)) { used.add(x.it.id); chosen.push(x); }
    }
    return chosen.slice(0, need).map((x) => x.it);
  }

  // 组套。每一档（收藏 / 未读 / 放宽）先「严格」抽（排除其他未完成套图里的照片），不够再「宽松」抽（只保证本套不重复，
  // 允许和其他未完成的套重复）——「各套之间尽量不重复」：库小的时候宁可跨套重复，也不让后面的套变空。
  async function compose(c, mode, avoid) {
    const taken = new Set();
    const stats = { calls: 0 };
    const none = new Set();
    let picked = [];
    const tier = async (filter, cap) => {
      for (const av of avoid.size ? [avoid, none] : [none]) {
        const need = cap - picked.length;
        if (need <= 0) return;
        picked = picked.concat(await draw(c, filter, need, taken, av, stats));
      }
    };
    if (mode === 'surprise') {
      await tier(c.filters.fav, FAV_MAX);
      await tier(c.filters.unread, SET_SIZE);
      // 降级：未读不够 → 放宽为「非收藏的任意照片」；仍不够就少于 40 张成套（short）。
      await tier(c.filters.relaxed, SET_SIZE);
    } else if (mode === 'random') {
      // 0.6.11：随机模式不抽被动态用过的照片（skipUsed）。Emby 查 nweb_media_used（见上面 Emby 上下文的 accept）；
      // Immich 的上下文本来就在未读档和放宽档里排除保护名单（13 §2.3），不再看这个标记。
      await tier({ ...c.filters.unread, skipUsed: true }, SET_SIZE);
      await tier({ ...c.filters.relaxed, skipUsed: true }, SET_SIZE);
    } else if (mode === 'mixed') {
      await tier(c.filters.any, SET_SIZE);
    } else if (mode === 'smart') {
      let pool = await drawSmart(c, SET_SIZE, taken, avoid, stats);
      // Like the other set modes, prefer cross-set uniqueness but do not make a
      // small library's Smart row empty just because the other rows reserved it.
      if (pool.length < SET_SIZE && avoid.size) {
        for (const x of pool) taken.add(x.it.id);
        pool = pool.concat(await drawSmart(c, SET_SIZE - pool.length, taken, new Set(), stats));
      }
      picked = smartCompose(pool, SET_SIZE);
    } else if (mode === 'live') {
      await tier({ ...c.filters.any, liveOnly: true }, SET_SIZE);
    }
    // 随机混排（Fisher–Yates）。之后顺序固定，看完之前不变。
    for (let i = picked.length - 1; i > 0; i--) {
      const j = Math.floor(rand() * (i + 1));
      [picked[i], picked[j]] = [picked[j], picked[i]];
    }
    return { picked, stats };
  }

  // 生成一套并入库（受 STOCK / MAX_OPEN 约束，检查和插入在同一个事务里）。→ { id, short, calls } | null
  async function generateOne(c, userId, mode) {
    const avoid = new Set(sets.unfinishedItemIds(userId, c.key));
    const { picked, stats } = await compose(c, mode, avoid);
    if (picked.length === 0) {
      emptyUntil.set(`${userId}|${mode}`, now() + EMPTY_BACKOFF_MS);
      return { id: null, empty: true, calls: stats.calls };
    }
    const cover = picked.find((it) => it.w && it.h && it.h > it.w) ?? picked[0]; // 封面 9:16：优先竖图
    const id = sets.insert(userId, mode, c.key, picked.map((it) => ({ itemId: it.id, kind: 'photo', w: it.w, h: it.h, tag: it.images.primary })), {
      short: picked.length < SET_SIZE, coverItemId: cover.id, maxNew: STOCK, maxOpen: MAX_OPEN,
    });
    media.remember(c.v, picked, c.lib.id);
    return { id, short: picked.length < SET_SIZE, calls: stats.calls };
  }

  // 把某模式的「未开始」补到 target 套（≤ STOCK）。幂等：同一用户的生成串行执行（不分模式），每次都重新数。
  function ensure(c, userId, mode, target = STOCK, { manual = false } = {}) {
    return lock(`u${userId}`, async () => {
      const made = [];
      for (let i = 0; i < STOCK; i++) {
        const n = sets.counts(userId, mode, c.key);
        if (n.new >= Math.min(target, STOCK) || n.new + n.reading >= MAX_OPEN) break;
        if (!manual && (emptyUntil.get(`${userId}|${mode}`) ?? 0) > now()) break;
        const r = await generateOne(c, userId, mode);
        made.push(r);
        if (!r.id || r.short) break; // 抽空了：再生成只会更少
      }
      return made;
    });
  }

  // 「还在补货」（0.5.0，书架每个模式行的 stocking）：这一行有排队或正在跑的后台补货，并且补完之前它确实会生成新的
  // （未开始的不够 STOCK、没顶到 MAX_OPEN、没有因为「抽空了」暂停）。前端据此显示「正在准备」并稍后再拉（配合 ETag 省流量）。
  const stockingJobs = new Map(); // `${userId}|${mode}` → 排队 / 进行中的后台补货数
  function refillLater(c, userId, modes = OPEN_MODES) {
    for (const mode of modes) {
      const key = `${userId}|${mode}`;
      stockingJobs.set(key, (stockingJobs.get(key) ?? 0) + 1);
      background(mode, async () => {
        try { await ensure(c, userId, mode); } finally {
          const n = (stockingJobs.get(key) ?? 1) - 1;
          if (n > 0) stockingJobs.set(key, n); else stockingJobs.delete(key);
        }
      });
    }
  }
  function stocking(c, userId, mode) {
    if (!stockingJobs.get(`${userId}|${mode}`)) return false;
    if ((emptyUntil.get(`${userId}|${mode}`) ?? 0) > now()) return false;
    const n = sets.counts(userId, mode, c.key);
    return n.new < STOCK && n.new + n.reading < MAX_OPEN;
  }

  // ---- 对外形状 ----
  const thumb = (id, tag) => `/api/photos/${encodeURIComponent(id)}/image?size=thumb${tag ? `&v=${encodeURIComponent(tag)}` : ''}`;

  function summary(s) {
    return {
      id: s.id, mode: s.mode, state: s.state, pos: s.pos, total: s.total, short: s.short,
      cover: s.cover ? { id: s.cover.itemId, thumb: thumb(s.cover.itemId, s.cover.tag), w: s.cover.w, h: s.cover.h } : null,
      peek: (s.peek ?? []).map((it) => ({ id: it.itemId, thumb: thumb(it.itemId, it.tag) })),
      createdAt: iso(s.createdAt), startedAt: iso(s.startedAt), doneAt: iso(s.doneAt),
    };
  }

  function rememberShelf(c, list) {
    const ids = [];
    for (const s of list) { if (s.cover) ids.push({ id: s.cover.itemId }); for (const p of s.peek ?? []) ids.push({ id: p.itemId }); }
    media.remember(c.v, ids, c.lib.id);
  }

  function oneSummary(c, userId, setId) {
    const s = sets.shelf(userId, c.key).find((x) => x.id === setId);
    if (!s) throw ERR.notFound();
    rememberShelf(c, [s]);
    return summary(s);
  }

  // 生成时的 5xx（Emby 暂时不可用、忙）不让整个书架失败；4xx（未绑定、令牌失效等）照常抛。
  const soft = (err) => err instanceof AppError && err.status >= 500;

  // A shelf can be served entirely from existing sets, so there may be no new
  // draw on this request to tell us whether the persisted intelligence index
  // has scores. Re-read only IDs already held by smart sets. This stays in the
  // local store and does not scan the source library or make another upstream
  // page request.
  async function smartQualityFor(c, userId, list) {
    if (c.smartQuality === true || c.smartQuality === false) return c.smartQuality;
    const items = [];
    for (const summary of list) {
      if (summary.mode !== 'smart') continue;
      const set = sets.get(userId, summary.id, c.key);
      for (const item of set?.items ?? []) items.push({ id: item.itemId });
    }
    if (!items.length || typeof c.scoreItems !== 'function') {
      c.smartQuality = false;
      return false;
    }
    const scores = await c.scoreItems(items);
    c.smartQuality = [...scores.values()].some((score) => Number.isFinite(score));
    return c.smartQuality;
  }

  async function shelf(userId) {
    const c = await ctx(userId);
    const openModes = c.smartAvailable ? [...OPEN_MODES, 'smart'] : OPEN_MODES;
    sets.purgeOtherLibraries(userId, c.key);
    // 某模式一套「未开始」都没有：同步补 1 套（保证书架上有东西看）；其余后台补到 STOCK。
    // T-423：Immich 的「实况」也是一行，和其它行一样自动备货；库里没有实况照片就抽不出（备货暂停 5 分钟），这一行没有套，前端据此不显示。
    const stockModes = c.key.source === 'immich' ? [...openModes, 'live'] : openModes;
    await Promise.all(stockModes.map(async (mode) => {
      if (sets.counts(userId, mode, c.key).new > 0) return;
      try { await ensure(c, userId, mode, 1); } catch (err) { if (!soft(err)) throw err; }
    }));
    refillLater(c, userId, stockModes);
    const all = sets.shelf(userId, c.key);
    rememberShelf(c, all);
    const smartQuality = await smartQualityFor(c, userId, all);
    return {
      modes: [...MODES, ...(c.key.source === 'immich' ? ['live'] : [])].map((mode) => (openModes.includes(mode) || mode === 'live'
        ? { mode, available: true, ...(mode === 'smart' && smartQuality !== true ? { degraded: true } : {}), stocking: stocking(c, userId, mode), sets: all.filter((s) => s.mode === mode).map(summary) }
        : { mode, available: false, reason: 'smart_not_ready', stocking: false, sets: [] })),
    };
  }

  // 取成员的当前信息（一次请求，Ids 最多 40 个）。返回 Map(id → Item)；不在结果里的就是失效了（删了或看不到）。
  async function fetchMembers(c, ids) {
    if (!ids.length) return new Map();
    const items = await c.call(() => c.fetchMembers(ids));
    return new Map(items.filter((it) => it.kind === 'photo').map((it) => [it.id, it]));
  }

  async function detail(userId, setId) {
    const c = await ctx(userId);
    const s = sets.get(userId, setId, c.key);
    if (!s) throw ERR.notFound();
    const found = await fetchMembers(c, s.items.map((it) => it.itemId));
    const gone = s.items.filter((it) => !found.has(it.itemId)).map((it) => it.itemId);
    let { total, pos } = s;
    if (gone.length) {
      const fixed = sets.dropItems(s.id, gone);
      total = fixed.total; pos = fixed.pos;
      if (total === 0) { sets.remove(userId, s.id); refillLater(c, userId, [s.mode]); }
    }
    const live = s.items.filter((it) => found.has(it.itemId)).map((it) => found.get(it.itemId));
    media.remember(c.v, live, c.lib.id);
    const reads = c.readsFor(live);
    const base = '/api/photos';
    return {
      id: s.id, mode: s.mode, state: total === 0 ? 'done' : s.state, pos, total, short: s.short,
      createdAt: iso(s.createdAt), startedAt: iso(s.startedAt), doneAt: iso(s.doneAt),
      items: live.map((it) => {
        const tag = it.images.primary ? `&v=${encodeURIComponent(it.images.primary)}` : '';
        const p = `${base}/${encodeURIComponent(it.id)}`;
        return {
          id: it.id, kind: 'photo', name: it.name, fileName: it.fileName, path: relDir(c.lib, it.path), w: it.w, h: it.h, takenAt: it.takenAt,
          thumb: `${p}/image?size=thumb${tag}`, preview: `${p}/image?size=preview${tag}`, original: `${p}/image?size=original`,
          read: reads.get(it.id) ?? false, fav: c.favOf(it), ...(c.key.source === 'immich' ? { live: !!it.livePhotoVideoId } : {}),
        };
      }),
    };
  }

  // 「标记为已读完」：把这套里还没读的（既不是已读也不是收藏）全部标为已读，然后置为已完成。
  // 写失败（Emby 暂时不可用等）的有一张就不置完成，返回 502 set_done_partial；再 PUT 一次只会重写还没读的那些（幂等）。
  // 条目已不存在（404）不算失败：从套里去掉。
  async function markAllRead(c, userId, s) {
    if (c.readMode === 'off') return 0;
    const found = await fetchMembers(c, s.items.map((it) => it.itemId));
    const gone = s.items.filter((it) => !found.has(it.itemId)).map((it) => it.itemId);
    const live = [...found.values()];
    const reads = c.readsFor(live);
    const todo = live.filter((it) => !reads.get(it.id) && !c.favOf(it));
    let failed = [];
    let ok = todo.map((it) => it.id);
    if (todo.length) {
      const r = await c.call(() => c.markRead(todo));
      failed = r.failed; ok = r.ok; gone.push(...r.gone);
    }
    for (const id of ok) c.forget(id);
    if (gone.length) sets.dropItems(s.id, gone);
    if (failed.length) throw ERR.partial(failed.length);
    return ok.length;
  }

  async function update(userId, setId, { pos, state }) {
    const c = await ctx(userId);
    const s = sets.get(userId, setId, c.key);
    if (!s) throw ERR.notFound();
    let marked;
    if (state === 'done' && s.state !== 'done') marked = await markAllRead(c, userId, s);
    const next = sets.advance(userId, setId, c.key, { pos, state });
    if (!next) throw ERR.notFound();
    if (next.state === 'done' && s.state !== 'done') {
      sets.pruneDone(userId, s.mode, KEEP_DONE);
      refillLater(c, userId, [s.mode]);
    }
    const out = oneSummary(c, userId, setId);
    if (marked !== undefined) out.markedRead = marked;
    return out;
  }

  // ---- T-423：刷完一套，删掉没收藏的 ----
  // 只有使用者在确认框点了确认才会走到 trashSet；没有任何自动触发。服务端自己再算一遍可删的（不信前端传来的 id）：
  // 不是自己的、收藏的（含评分 5）、发过动态的一律不删。删除 = 进来源的回收站（Immich：force:false，可在保留天数内找回）。
  async function trashPlan(userId, setId) {
    const c = await ctx(userId);
    const s = sets.get(userId, setId, c.key);
    if (!s) throw ERR.notFound();
    if (!c.trash || !c.trash.can()) return { available: false };
    const found = await fetchMembers(c, s.items.map((it) => it.itemId));
    const live = [...found.values()];
    const plan = c.trash.classify(live);
    return {
      available: true, total: live.length, n: plan.del.length, keep: plan.keep, state: s.state,
      retentionDays: await c.trash.retentionDays(), _del: plan.del, _c: c, _s: s,
    };
  }
  const publicPlan = ({ _del, _c, _s, ...rest }) => rest;

  async function trashInfo(userId, setId) { return publicPlan(await trashPlan(userId, setId)); }

  async function trashSet(userId, setId, { n } = {}) {
    const plan = await trashPlan(userId, setId);
    if (!plan.available) throw new AppError(409, 'trash_unavailable', '这个图库现在不能在这里删照片');
    if (n !== undefined && n !== plan.n) throw new AppError(409, 'trash_plan_changed', '这一套的情况变了，请重新确认', undefined, { plan: publicPlan(plan) });
    const { _del: del, _c: c, _s: s } = plan;
    let trashed = [];
    let skipped = [];
    if (del.length) {
      const r = await c.trash.run(del);
      trashed = r.trashed; skipped = r.skipped;
    }
    // 进了回收站的从套里去掉（再「标记为已读完」就不会去碰它们）。
    if (trashed.length) {
      const fixed = sets.dropItems(s.id, trashed);
      if (fixed && fixed.total === 0) { sets.remove(userId, s.id); refillLater(c, userId, [s.mode]); }
    }
    let summary = null;
    if (sets.get(userId, s.id, c.key)) summary = await update(userId, s.id, { state: 'done' });
    return { trashed: trashed.length, skipped, keep: plan.keep, retentionDays: plan.retentionDays, set: summary };
  }

  async function create(userId, mode) {
    if (!MODES.includes(mode) && mode !== 'live') throw ERR.badMode();
    const c = await ctx(userId);
    const openModes = c.smartAvailable ? [...OPEN_MODES, 'smart'] : OPEN_MODES;
    if (!openModes.includes(mode) && mode !== 'live') throw ERR.modeUnavailable();
    if (mode === 'live' && c.key.source !== 'immich') throw ERR.modeUnavailable();
    sets.purgeOtherLibraries(userId, c.key);
    const n = sets.counts(userId, mode, c.key);
    if (n.new >= STOCK || n.new + n.reading >= MAX_OPEN) throw ERR.stockFull();
    const made = await ensure(c, userId, mode, n.new + 1, { manual: true });
    const r = made.find((x) => x.id);
    if (!r) {
      if (made.some((x) => x.empty)) throw ERR.empty();
      throw ERR.stockFull(); // 并发的另一个请求先补上了
    }
    return oneSummary(c, userId, r.id);
  }

  async function abandon(userId, setId) {
    const c = await ctx(userId);
    const s = sets.get(userId, setId, c.key);
    if (!s || !sets.remove(userId, setId)) throw ERR.notFound();
    refillLater(c, userId, [s.mode]);
    return { id: setId, deleted: true };
  }

  return { shelf, detail, update, create, abandon, trashInfo, trashSet, idle, ensure, ctx };
}
