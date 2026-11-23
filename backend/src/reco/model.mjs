// 视频推荐的计算部分（纯函数，没有 IO）：特征、口味画像、打分、去重分散、理由。16-视频推荐-设计.md §4 是这里的说明。
// 内容这一侧全部来自 Emby 里的 TMDB 元数据（类型、关键词、导演 / 编剧 / 演员、制作公司、合集、年代、国家、片长、评分）；不做影片内容的 AI 理解。

export const WEIGHTS = Object.freeze({
  // 每类特征在条目向量里的权重
  feature: { g: 1.0, k: 0.6, d: 1.2, w: 0.6, a: 0.8, s: 0.4, c: 1.5, dec: 0.3, loc: 0.4, rt: 0.3 },
  actorRankDecay: 0.1,        // 第 n 位演员的权重 = a × (1 − 0.1 × (n − 1))，最低 0.3
  tagCap: 12,                 // 一个条目最多取多少个关键词
  // 一次观看的信号值
  signal: { full: 1.0, most: 0.6, some: 0.2, abandon: -0.6, rewatch: 0.5, favorite: 1.5, notInterested: -2.0 },
  halfLifeDays: { recent: 21, long: 180 },
  mixRecent: 0.55,            // 口味 = 0.55 × 近期 + 0.45 × 长期（各自先归一到 [-1, 1]）
  // 打分各项
  score: { affinity: 1.0, context: 0.35, quality: 0.15, fresh: 0.12, device: 0.05, signal: 0.25, signalMismatch: 0.3 },
  prior: { next_up: 0.9, continue: 1.0, similar: 0.15, sora: 0.8, family: 0.1, rewatch: -0.1, catalog: 0, explore: 0 },
  freshDays: 30,
  diversity: 0.3,             // 分散：分数 − 0.3 × 与已选条目的最大相似度
  exploreEvery: 8,            // 每 8 个位置留 1 个给「没怎么看过的类型」
  exploreMinRating: 7.0,
  contextMinEvents: 3,        // 某个时段至少有这么多次观看才用「这个时段爱看什么」
});

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
const lc = (s) => String(s).trim().toLowerCase();

export function runtimeBucket(sec) {
  if (!sec) return null;
  const m = sec / 60;
  return m < 30 ? 'xs' : m < 60 ? 's' : m < 100 ? 'm' : m < 140 ? 'l' : 'xl';
}

// 条目 → 特征向量（Map 特征 → 权重，已做 L2 归一）。剧集的单集用所属剧的元数据（调用方传 seriesMeta）。
// collections：条目所属合集的 id 列表。
export function featuresOf(item, { seriesMeta, collections = [] } = {}) {
  const m = (item.kind === 'episode' && seriesMeta) ? seriesMeta : (item.meta ?? {});
  const W = WEIGHTS.feature;
  const v = new Map();
  const add = (k, w) => { if (w > 0) v.set(k, (v.get(k) ?? 0) + w); };
  for (const g of m.genres ?? []) add(`g:${lc(g)}`, W.g);
  const tags = (m.tags ?? []).slice(0, WEIGHTS.tagCap);
  for (const t of tags) add(`k:${lc(t)}`, W.k / Math.sqrt(Math.max(1, tags.length / 4)));
  for (const p of m.people ?? []) {
    if (p.type === 'Director') add(`d:${p.name}`, W.d);
    else if (p.type === 'Writer') add(`w:${p.name}`, W.w);
    else if (p.type === 'Actor') add(`a:${p.name}`, W.a * Math.max(0.3, 1 - WEIGHTS.actorRankDecay * ((p.order ?? 1) - 1)));
  }
  for (const s of (m.studios ?? []).slice(0, 3)) add(`s:${s}`, W.s);
  for (const c of collections) add(`c:${c}`, W.c);
  const year = item.kind === 'episode' && seriesMeta ? seriesMeta.year : item.year;
  if (year) add(`dec:${Math.floor(year / 10) * 10}`, W.dec);
  for (const c of (m.countries ?? []).slice(0, 2)) add(`loc:${c}`, W.loc);
  const rb = runtimeBucket(item.durationSec);
  if (rb) add(`rt:${rb}`, W.rt);
  let n = 0;
  for (const w of v.values()) n += w * w;
  n = Math.sqrt(n) || 1;
  for (const [k, w] of v) v.set(k, w / n);
  return v;
}

export function dot(a, b) {
  let s = 0;
  const [small, big] = a.size < b.size ? [a, b] : [b, a];
  for (const [k, w] of small) { const x = big.get(k); if (x) s += w * x; }
  return s;
}

// 一次观看的信号值（看完 / 看了大半 / 看了一点 / 刚开头就退出）
export function eventSignal(e) {
  const S = WEIGHTS.signal;
  const c = e.ended ? 1 : (e.completion ?? 0);
  if (c >= 0.85) return S.full;
  if (c >= 0.4) return S.most;
  if (c >= 0.1) return S.some;
  if ((e.watchedSec ?? 0) < 300) return S.abandon;
  return S.some;
}

const decay = (ageMs, halfLifeDays) => Math.pow(0.5, ageMs / (halfLifeDays * 86400_000));

export function timeBucket(hour) {
  if (hour === null || hour === undefined) return null;
  if (hour >= 5 && hour < 11) return 'morning';
  if (hour >= 11 && hour < 17) return 'day';
  if (hour >= 17 && hour < 22) return 'evening';
  return 'night';
}

function normAbs(map) {
  let mx = 0;
  for (const w of map.values()) mx = Math.max(mx, Math.abs(w));
  if (!mx) return new Map();
  return new Map([...map].map(([k, w]) => [k, w / mx]));
}

// 口味画像。
//   events：[{ itemId, kind, seriesId, startedAt, watchedSec, durationSec, completion, ended, hour, dow, device }]
//   featuresFor(itemIdOrSeriesId) → 特征向量（找不到返回 null，跳过）
//   favorites：收藏的条目 / 剧 ID；playCounts：itemId → 播放次数（Emby UserData.PlayCount）；notInterested：不感兴趣的条目 / 剧 ID
export function buildProfile({ events = [], featuresFor, favorites = [], playCounts = new Map(), notInterested = [], now }) {
  const recent = new Map();
  const long = new Map();
  const addTo = (m, vec, w) => { for (const [k, x] of vec) m.set(k, (m.get(k) ?? 0) + x * w); };
  // 同一部剧的多集：每集的贡献除以 √(这部剧的观看次数)，免得一部长剧压过一切
  const perSeries = new Map();
  for (const e of events) if (e.seriesId) perSeries.set(e.seriesId, (perSeries.get(e.seriesId) ?? 0) + 1);
  const buckets = {};
  const device = {};
  const titlesSeen = new Set();
  for (const e of events) {
    const key = e.seriesId ?? e.itemId;
    const vec = featuresFor(key);
    if (!vec) continue;
    let s = eventSignal(e);
    if (e.seriesId) s /= Math.sqrt(perSeries.get(e.seriesId));
    if (!titlesSeen.has(e.itemId) && (playCounts.get(e.itemId) ?? 0) > 1) s += WEIGHTS.signal.rewatch;
    titlesSeen.add(e.itemId);
    const age = Math.max(0, now - e.startedAt);
    addTo(recent, vec, s * decay(age, WEIGHTS.halfLifeDays.recent));
    addTo(long, vec, s * decay(age, WEIGHTS.halfLifeDays.long));
    const b = timeBucket(e.hour);
    if (b && s > 0) {
      const slot = (buckets[b] ??= { n: 0, genres: new Map(), watched: [] });
      slot.n += 1;
      for (const [k, x] of vec) if (k.startsWith('g:')) slot.genres.set(k, (slot.genres.get(k) ?? 0) + x);
      if (e.watchedSec) slot.watched.push(e.watchedSec);
    }
    if (e.device) device[e.device] = (device[e.device] ?? 0) + 1;
  }
  for (const id of favorites) {
    const vec = featuresFor(id);
    if (vec) { addTo(recent, vec, WEIGHTS.signal.favorite * 0.5); addTo(long, vec, WEIGHTS.signal.favorite); }
  }
  for (const id of notInterested) {
    const vec = featuresFor(id);
    if (vec) { addTo(recent, vec, WEIGHTS.signal.notInterested * 0.5); addTo(long, vec, WEIGHTS.signal.notInterested * 0.5); }
  }
  const r = normAbs(recent);
  const l = normAbs(long);
  const affinity = new Map();
  for (const k of new Set([...r.keys(), ...l.keys()])) {
    affinity.set(k, WEIGHTS.mixRecent * (r.get(k) ?? 0) + (1 - WEIGHTS.mixRecent) * (l.get(k) ?? 0));
  }
  // 近期变化：近期权重明显高于长期的特征
  const trend = new Map();
  for (const [k, x] of r) { const d = x - (l.get(k) ?? 0); if (x > 0.2 && d > 0.15) trend.set(k, d); }
  const ctx = {};
  for (const [b, slot] of Object.entries(buckets)) {
    const sorted = [...slot.watched].sort((a, c) => a - c);
    ctx[b] = { n: slot.n, genres: normL2(slot.genres), medianWatchedSec: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null };
  }
  return { affinity, recent: r, long: l, trend, ctx, device, events: events.length };
}

function normL2(map) {
  let n = 0;
  for (const w of map.values()) n += w * w;
  n = Math.sqrt(n) || 1;
  return new Map([...map].map(([k, w]) => [k, w / n]));
}

export function contextFit(vec, item, ctxSlot) {
  if (!ctxSlot || ctxSlot.n < WEIGHTS.contextMinEvents) return 0;
  let g = 0;
  for (const [k, w] of vec) if (k.startsWith('g:')) g += w * (ctxSlot.genres.get(k) ?? 0);
  let rt = 0;
  if (ctxSlot.medianWatchedSec && item.durationSec) {
    const ratio = item.durationSec / ctxSlot.medianWatchedSec;
    rt = ratio <= 1.5 ? 0.3 : ratio <= 2.5 ? 0 : -0.3;
  }
  return clamp(g * 1.5 + rt, -0.5, 1);
}

export function qualityOf(item) {
  const r = item.meta?.communityRating;
  if (typeof r !== 'number') return 0;
  return clamp((r - 6) / 4, -0.5, 1);
}

export function freshOf(item, now) {
  const t = Date.parse(item.createdAt ?? '');
  if (!Number.isFinite(t)) return 0;
  const days = (now - t) / 86400_000;
  return days >= 0 && days < WEIGHTS.freshDays ? 1 - days / WEIGHTS.freshDays : 0;
}

export function deviceFit(item, device) {
  if (device !== 'phone' || !item.durationSec) return 0;
  const m = item.durationSec / 60;
  return m <= 50 ? 1 : m > 150 ? -1 : 0;
}

// 临时倾向：{ genres:[], tags:[], maxMinutes?, minMinutes? }
export function signalFit(vec, item, signals) {
  let s = 0;
  let mismatch = 0;
  for (const sg of signals) {
    const b = sg.boost ?? {};
    for (const g of b.genres ?? []) if (vec.has(`g:${lc(g)}`)) s += 1;
    for (const t of b.tags ?? []) if (vec.has(`k:${lc(t)}`)) s += 1;
    const m = item.durationSec ? item.durationSec / 60 : null;
    if (m !== null && ((b.maxMinutes && m > b.maxMinutes) || (b.minMinutes && m < b.minMinutes))) mismatch += 1;
  }
  return { boost: Math.min(2, s), mismatch: Math.min(1, mismatch) };
}

// 给一个候选打分并留下每一项的来历（调试页和理由用）。
// cand = { item, vec, source, seed?, familyCount?, pick? }
export function scoreCandidate(cand, profile, { now, bucket, device, signals = [], surface = 'home' }) {
  const S = WEIGHTS.score;
  const contrib = [];
  let aff = 0;
  for (const [k, w] of cand.vec) {
    const a = profile.affinity.get(k);
    if (a) { const x = a * w; aff += x; contrib.push([k, x]); }
  }
  contrib.sort((a, b) => b[1] - a[1]);
  // 「猜你现在想看」以时段和设备为主：这两项乘 3（其他行乘 1）
  const ctxW = surface === 'now' ? 3 : 1;
  const ctx = bucket ? contextFit(cand.vec, cand.item, profile.ctx[bucket]) : 0;
  const quality = qualityOf(cand.item);
  const fresh = freshOf(cand.item, now);
  const dev = deviceFit(cand.item, device);
  const sg = signalFit(cand.vec, cand.item, signals);
  const prior = WEIGHTS.prior[cand.source] ?? 0;
  const parts = {
    affinity: S.affinity * aff, context: S.context * ctxW * ctx, quality: S.quality * quality, fresh: S.fresh * fresh,
    device: S.device * ctxW * dev, signal: S.signal * sg.boost - S.signalMismatch * sg.mismatch, prior,
  };
  const score = Object.values(parts).reduce((a, b) => a + b, 0);
  return { score, parts, top: contrib.slice(0, 3), ctx };
}

// 分散：贪心地选，每次选「分数 − 0.3 × 与已选的最大相似度」最高的；同一部剧最多 1 个，同一合集最多 2 个。
// 每 exploreEvery 个位置，如果有「探索」候选，就放一个进去。
export function diversify(scored, { limit, explore = [] }) {
  const picked = [];
  const pool = [...scored];
  const seriesSeen = new Set();
  const collCount = new Map();
  const exploreQ = [...explore];
  while (picked.length < limit && (pool.length || exploreQ.length)) {
    if (exploreQ.length && picked.length > 0 && (picked.length + 1) % WEIGHTS.exploreEvery === 0) {
      const e = exploreQ.shift();
      if (!picked.some((p) => p.item.id === e.item.id)) { picked.push(e); continue; }
    }
    let best = -1; let bestVal = -Infinity;
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i];
      const sid = c.item.series?.id ?? (c.item.kind === 'series' ? c.item.id : null);
      if (sid && seriesSeen.has(sid)) continue;
      if ((c.collections ?? []).some((x) => (collCount.get(x) ?? 0) >= 2)) continue;
      let sim = 0;
      for (const p of picked) sim = Math.max(sim, dot(c.vec, p.vec));
      const val = c.score - WEIGHTS.diversity * sim;
      if (val > bestVal) { bestVal = val; best = i; }
    }
    if (best < 0) {
      // 普通候选都被「同剧 / 同合集」挡住了：剩下的探索位直接补上，没有就结束
      const e = exploreQ.shift();
      if (!e) break;
      if (!picked.some((p) => p.item.id === e.item.id)) picked.push(e);
      continue;
    }
    const c = pool.splice(best, 1)[0];
    const sid = c.item.series?.id ?? (c.item.kind === 'series' ? c.item.id : null);
    if (sid) seriesSeen.add(sid);
    for (const x of c.collections ?? []) collCount.set(x, (collCount.get(x) ?? 0) + 1);
    picked.push(c);
  }
  return picked;
}

const FEATURE_REASON = { d: 'director', a: 'actor', w: 'writer', g: 'genre', k: 'tag', s: 'studio', c: 'collection', loc: 'country', dec: 'decade' };

// 理由：最多两条，{ code, params }。文案在前端字典（i18n-video-reco.json 的 video.reco.reason.<code>）。
export function reasonsOf(c, profile, { bucket, collectionNames = new Map() } = {}) {
  const out = [];
  const it = c.item;
  if (c.source === 'continue') out.push({ code: 'continue', params: { title: it.series?.name ?? it.name } });
  else if (c.source === 'next_up') out.push({ code: 'next_up', params: { series: it.series?.name ?? '', season: it.series?.season ?? null, episode: it.series?.episode ?? null } });
  else if (c.source === 'sora') out.push({ code: 'sora', params: { text: c.pick?.reason ?? '' } });
  if (c.source === 'explore') out.push({ code: 'explore', params: { genre: (it.meta?.genres ?? [])[0] ?? '' } });
  const top = c.top?.[0];
  if (top && top[1] > 0.05 && out.length < 2) {
    const [k] = top;
    const i = k.indexOf(':');
    const t = k.slice(0, i); const v = k.slice(i + 1);
    let code = FEATURE_REASON[t];
    if (code === 'genre' && profile.trend.has(k)) code = 'recent_genre';
    if (code && t !== 'rt') {
      const params = { name: t === 'c' ? (collectionNames.get(v) ?? '') : t === 'g' || t === 'k' ? displayOf(it, t, v) : v };
      if (!(t === 'c' && !params.name)) out.push({ code, params });
    }
  }
  if (out.length < 2 && c.ctx > 0.3 && bucket) out.push({ code: 'time_of_day', params: { bucket } });
  if (out.length < 2 && c.source === 'similar' && c.seed) out.push({ code: 'similar', params: { title: c.seed } });
  if (out.length < 2 && c.source === 'family') out.push({ code: 'family', params: { count: c.familyCount ?? 1 } });
  if (out.length < 2 && c.parts?.fresh > 0.05) out.push({ code: 'new', params: {} });
  if (!out.length && typeof it.meta?.communityRating === 'number' && it.meta.communityRating >= 7.5) out.push({ code: 'acclaimed', params: { rating: Math.round(it.meta.communityRating * 10) / 10 } });
  if (!out.length) out.push({ code: 'for_you', params: {} });
  return out.slice(0, 2);
}

// 特征键里是小写的；理由里显示条目原本的写法
function displayOf(item, t, v) {
  const list = t === 'g' ? item.meta?.genres : item.meta?.tags;
  return (list ?? []).find((x) => lc(x) === v) ?? v;
}

// 画像摘要（本人的调试页、Sora 读取用）：每类取前几名，权重保留两位小数。
export function profileSummary(profile, { top = 8 } = {}) {
  const pick = (map, prefix, n = top) => [...map].filter(([k, w]) => k.startsWith(`${prefix}:`) && w > 0).sort((a, b) => b[1] - a[1]).slice(0, n)
    .map(([k, w]) => ({ name: k.slice(prefix.length + 1), weight: Math.round(w * 100) / 100 }));
  const ctx = Object.fromEntries(Object.entries(profile.ctx).map(([b, s]) => [b, {
    views: s.n, genres: [...s.genres].sort((a, c) => c[1] - a[1]).slice(0, 3).map(([k]) => k.slice(2)),
    typicalMinutes: s.medianWatchedSec ? Math.round(s.medianWatchedSec / 60) : null,
  }]));
  return {
    events: profile.events,
    genres: pick(profile.affinity, 'g'), tags: pick(profile.affinity, 'k'), directors: pick(profile.affinity, 'd', 5),
    actors: pick(profile.affinity, 'a', 6), studios: pick(profile.affinity, 's', 4), decades: pick(profile.affinity, 'dec', 3), countries: pick(profile.affinity, 'loc', 3),
    trend: [...profile.trend].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, d]) => ({ feature: k, rise: Math.round(d * 100) / 100 })),
    timeOfDay: ctx, devices: profile.device,
  };
}

// 设备类别：前端可以直接报 screen（small / large）；没报时从 User-Agent 推。
export function deviceClass({ screen, ua } = {}) {
  if (screen === 'small') return 'phone';
  if (screen === 'large') return 'large';
  const u = String(ua ?? '');
  if (/iPhone|iPod|Android.*Mobile|Mobile Safari/.test(u)) return 'phone';
  if (/iPad|Android/.test(u)) return 'tablet';
  if (/TV|AppleTV|SmartTV|Tizen|WebOS/i.test(u)) return 'tv';
  if (u) return 'large';
  return 'unknown';
}

// 某个时区的本地小时和星期（IANA 名；空 = 服务器本地）
export function localTime(ms, timeZone) {
  try {
    const f = new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', weekday: 'short', ...(timeZone ? { timeZone } : {}) });
    const parts = Object.fromEntries(f.formatToParts(new Date(ms)).map((p) => [p.type, p.value]));
    const dow = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
    return { hour: Number(parts.hour) % 24, dow };
  } catch {
    const d = new Date(ms);
    return { hour: d.getHours(), dow: d.getDay() };
  }
}

export function validTimeZone(tz) {
  if (tz === '') return true;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}
