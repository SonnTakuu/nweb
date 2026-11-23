// 定位功能的后端代理（06-定位.md §4）：提供方链（主 → 回退）、坐标网格化、缓存（内存 + 可选落库）、对上游的全站限速与排队、
// 熔断、Geoapify 每日点数硬上限（落库，跨重启有效）、瓦片代理、日志脱敏。路由层（routes/geo.mjs）只做登录、参数校验、每用户额度。
//
// 日志：每次地点请求一行 JSON { time, event: 'geo', kind, provider, count, ms, cache, fallback, reason }，
// 不记坐标、半径、搜索词、上游地址（地址里有密钥）。瓦片只在失败时记一行。

import { japaneseSearchAlias, rankJapaneseBranch, japaneseRetryTerm, localShopCandidate } from './japanese-search.mjs';
import { createHash } from 'node:crypto';
import { AppError } from '../errors.mjs';
import { createOsmProvider, ATTRIBUTION_OSM } from './providers/osm.mjs';
import { createAppleProvider } from './providers/apple.mjs';
import { createGeoapifyProvider, UNITS_PER_CREDIT, TILE_STYLES, TILE_STYLE_LIGHT, TILE_STYLE_DARK, ATTRIBUTION_GEOAPIFY_TILES } from './providers/geoapify.mjs';
import { GEOAPIFY_FREE_DAILY_CREDITS, OSM_TILE_URL } from './config.mjs';
import { createGate, createBreaker, GateError } from './limits.mjs';
import { UpstreamError, userAgentOf } from './http.mjs';
import { grid, normalizeQuery, finalize, utcDay, GRID_DECIMALS, REVERSE_DECIMALS, GRID_SLACK_M, NEARBY_LIMIT, SEARCH_LIMIT } from './util.mjs';

// 缓存时长（06 §4.2）：附近 7 天、搜索 1 天、反查 30 天。内存里最多 500 条（落库的上限见 store/geo.mjs）。
export const CACHE_TTL_S = Object.freeze({ nearby: 7 * 86400, search: 86400, reverse: 30 * 86400 });
export const MEMORY_CACHE_MAX = 500;
export const MAX_ZOOM = 19;
export const TILE_CACHE_CONTROL = 'private, max-age=604800';

// 对上游的全站限速（06 §4.3）。Overpass：串行、相邻至少 1 秒；Photon：每秒最多 1 次；Geoapify 地点：每秒最多 3 次；
// Geoapify 全部请求（地点 + 瓦片）合计每秒最多 4 次（计划允许 5 次，留余量）。maxQueue / queueTimeoutMs 是排队上限。
export const GATE_DEFAULTS = Object.freeze({
  overpass: { concurrency: 1, minIntervalMs: 1000, maxQueue: 4, queueTimeoutMs: 8000 },
  photon: { concurrency: 1, minIntervalMs: 1000, maxQueue: 6, queueTimeoutMs: 5000 },
  geoapify: { concurrency: 3, minIntervalMs: 334, maxQueue: 8, queueTimeoutMs: 5000 },
  geoapifyAll: { concurrency: 4, minIntervalMs: 250, maxQueue: 64, queueTimeoutMs: 10_000 },
  apple: { concurrency: 4, minIntervalMs: 100, maxQueue: 16, queueTimeoutMs: 5000 },
});
// 熔断：连续失败 3 次暂停 60 秒；上游回 429（Overpass 还有 406）立即暂停 30 秒（Overpass 的要求，其他上游同样处理）。
export const BREAKER_DEFAULTS = Object.freeze({ threshold: 3, openMs: 60_000, rateLimitedMs: 30_000 });

const sha = (s) => createHash('sha256').update(s).digest('hex');

export function createGeoService({ geo, store, fetch: fetchImpl = globalThis.fetch, now = () => Date.now(), log = console.log, version = '0',
  gates: gateOpts = {}, breakers: breakerOpts = {}, timeouts = {} }) {
  const userAgent = userAgentOf(version, geo.contact);
  const providers = {};
  if (geo.provider !== 'off') providers.osm = createOsmProvider({ urls: geo.urls, fetch: fetchImpl, userAgent, timeouts });
  if (geo.provider === 'geoapify') {
    providers.geoapify = createGeoapifyProvider({ urls: geo.urls, key: geo.geoapifyKey, fetch: fetchImpl, userAgent, ...(timeouts.geoapify ? { timeoutMs: timeouts.geoapify } : {}) });
  }
  // 配了苹果就排最前面（搜索、反查）；它出错或额度用完就落到原来的链。苹果没有「附近」接口，附近不用它。
  if (geo.provider !== 'off' && geo.apple) providers.apple = createAppleProvider({ ...geo.apple, fetch: fetchImpl, userAgent, now, ...(timeouts.apple ? { timeoutMs: timeouts.apple } : {}) });
  const baseChain = geo.provider === 'off' ? [] : geo.provider === 'geoapify' ? (geo.fallback === 'osm' ? ['geoapify', 'osm'] : ['geoapify']) : ['osm'];
  const chainFor = (kind) => (providers.apple && kind !== 'nearby' ? ['apple', ...baseChain] : baseChain);
  const chain = chainFor('search');

  // 限速闸用真实时钟（它管的是真实的请求间隔）；熔断、缓存、每日用量用可注入的 now（单测拨钟）。
  const gate = (name) => createGate({ ...GATE_DEFAULTS[name], ...(gateOpts[name] ?? {}) });
  const gates = { overpass: gate('overpass'), photon: gate('photon'), geoapify: gate('geoapify'), geoapifyAll: gate('geoapifyAll'), apple: gate('apple') };
  const bo = { ...BREAKER_DEFAULTS, ...breakerOpts };
  const breaker = () => createBreaker({ threshold: bo.threshold, openMs: bo.openMs, now });
  const breakers = { overpass: breaker(), photon: breaker(), geoapify: breaker(), geoapifyTiles: breaker(), apple: breaker() };

  // ---- 实例设置（nweb_instance_setting，管理员接口改）----
  const instanceFlag = (key) => store.instanceSettings.get(key)?.value !== false; // 默认开
  const envEnabled = geo.provider !== 'off';
  const enabled = () => envEnabled && instanceFlag('geo.enabled');
  const mapSetting = () => instanceFlag('geo.map');

  // ---- Geoapify 每日点数（单位 1/4 点）----
  const capUnits = geo.dailyCreditCap * UNITS_PER_CREDIT;
  const today = () => utcDay(now());
  const usedUnits = () => store.geo.usageGet(today(), 'geoapify');
  const quotaLeft = (units) => usedUnits() + units <= capUnits;
  function reserve(units) {
    const r = store.geo.usageReserve(today(), 'geoapify', units, capUnits);
    if (!r.ok) throw new UpstreamError('quota_exceeded');
  }

  // ---- 缓存 ----
  const mem = new Map(); // keyHash → { value, exp }（毫秒）
  function cacheGet(hash) {
    const hit = mem.get(hash);
    if (hit) {
      if (hit.exp > now()) { mem.delete(hash); mem.set(hash, hit); return hit.value; }
      mem.delete(hash);
    }
    if (geo.cache !== 'db') return null;
    const v = store.geo.cacheGet(hash, Math.floor(now() / 1000));
    if (v) memPut(hash, v, CACHE_TTL_S.search); // 落库的命中再放进内存（内存里按最短的一天算，过期后再查库）
    return v;
  }
  function memPut(hash, value, ttlS) {
    mem.set(hash, { value, exp: now() + ttlS * 1000 });
    while (mem.size > MEMORY_CACHE_MAX) mem.delete(mem.keys().next().value);
  }
  // 苹果的结果只放内存，不落库（苹果条款对存储地点数据有限制，没核实前不存盘）。
  function cachePut(hash, kind, value, name) {
    memPut(hash, value, CACHE_TTL_S[kind]);
    if (geo.cache === 'db' && name !== 'apple') {
      try { store.geo.cachePut(hash, kind, value, Math.floor(now() / 1000), CACHE_TTL_S[kind]); } catch { /* 缓存写失败不影响结果 */ }
    }
  }
  function clearCache() {
    mem.clear();
    store.geo.cacheClear();
  }

  // 缓存键（06 §4.2）：provider | kind | lang | gridLat | gridLng | radius | normalize(q)。明文只在内存里拼一下，存的是 SHA-256。
  const cacheKey = (provider, kind, { lang, lat, lng, radius, q }) =>
    sha([provider, kind, lang, lat ?? '', lng ?? '', radius ?? '', q ? normalizeQuery(q) : ''].join('|'));

  function writeLog(entry) {
    try { log(JSON.stringify({ time: new Date(now()).toISOString(), event: 'geo', ...entry })); } catch {}
  }

  // 调一次上游（经限速闸、熔断器、Geoapify 记账）。失败抛 UpstreamError / GateError。
  async function callUpstream(name, kind, args) {
    const p = providers[name];
    const ep = p.endpointOf(kind);
    if (!breakers[ep].allow()) throw new UpstreamError('circuit_open');
    if (name === 'geoapify' && !quotaLeft(p.costOf(kind))) throw new UpstreamError('quota_exceeded');
    const run = async () => {
      if (name === 'geoapify') reserve(p.costOf(kind)); // 拿到名额后、真正发出前记账（失败的请求也算，保守）
      return p[kind](args);
    };
    try {
      const items = name === 'geoapify' ? await gates.geoapify.run(() => gates.geoapifyAll.run(run)) : await gates[ep].run(run);
      breakers[ep].success();
      return items;
    } catch (err) {
      if (err instanceof UpstreamError && err.reason === 'rate_limited') breakers[ep].trip(bo.rateLimitedMs);
      else if (err instanceof UpstreamError && ['timeout', 'upstream_error', 'bad_response'].includes(err.reason)) breakers[ep].failure();
      else if (!(err instanceof UpstreamError) && !(err instanceof GateError)) { breakers[ep].failure(); throw new UpstreamError('upstream_error'); }
      throw err;
    }
  }

  async function loadCandidates(name, kind, args) {
    const hash = cacheKey(name, kind, args);
    const cached = cacheGet(hash);
    if (cached) return { items: cached, hit: true };
    const items = await callUpstream(name, kind, args);
    cachePut(hash, kind, items, name);
    return { items, hit: false };
  }

  // kind：nearby | search | reverse。params 已由路由校验：{ lat, lng（精确坐标，可能为 null：搜索不带位置）, radius, q, lang }。
  // 返回 { items, degraded, reason, provider, attribution }。
  async function query(kind, params) {
    const started = now();
    const { lang } = params;
    const hasPos = Number.isFinite(params.lat) && Number.isFinite(params.lng);
    const up = hasPos ? grid(params.lat, params.lng, kind === 'reverse' ? REVERSE_DECIMALS : GRID_DECIMALS) : null;
    const upRadius = kind === 'nearby' ? params.radius + GRID_SLACK_M : null;
    const args = { lang, lat: up?.lat ?? null, lng: up?.lng ?? null, radius: upRadius, q: kind === 'search' ? params.q : undefined };
    const alias = kind === 'search' ? japaneseSearchAlias(args.q) : undefined;
    let items = null;
    let served = null;
    let hit = false;
    let reason = null;
    for (const name of chainFor(kind)) {
      // 用实际上游搜索词查缓存，不复用改写前缓存的空结果。OSM 仍用原词。
      let upstreamArgs = args;
      if (kind === 'search' && name === 'geoapify') {
        const q = alias?.text ?? (/[\uff61-\uff9f]/u.test(args.q) ? args.q.normalize('NFKC') : args.q);
        upstreamArgs = { ...args, q };
      }
      try {
        ({ items, hit } = await loadCandidates(name, kind, upstreamArgs));
        served = name;
        break;
      } catch (err) {
        reason ??= err?.reason ?? 'upstream_error';
      }
    }
    const fallback = served !== null && served !== chainFor(kind)[0];
    const options = {
      lat: hasPos ? params.lat : null, lng: hasPos ? params.lng : null,
      radius: kind === 'nearby' ? params.radius : null,
      limit: kind === 'nearby' ? NEARBY_LIMIT : kind === 'search' ? SEARCH_LIMIT : 1,
      query: kind === 'search' ? (served === 'geoapify' ? (alias?.prefer ?? params.q) : params.q) : null,
    };
    let out = finalize(items ?? [], options);
    if (kind === 'search' && served === 'geoapify') {
      const term = !alias && japaneseRetryTerm(params.q, params.lat, params.lng, out);
      if (term) {
        try {
          const extra = await loadCandidates(served, kind, { ...args, q: term });
          hit = hit && extra.hit;
          const local = finalize(extra.items, options).filter(item => localShopCandidate(item, term));
          out = finalize([...out, ...local], { ...options, limit: 2 * SEARCH_LIMIT });
        } catch {
          // 完整词已经成功；放宽查询的额度、超时或熔断不应丢掉这些候选。
          hit = false;
        }
      }
      out = rankJapaneseBranch(out, params.q).slice(0, SEARCH_LIMIT);
    }
    const degraded = served === null || fallback;
    writeLog({ kind, provider: served, count: out.length, ms: Math.round(now() - started), cache: hit, fallback, reason: degraded ? reason : null });
    return {
      items: out,
      degraded,
      ...(degraded ? { reason: reason ?? 'upstream_error' } : {}),
      provider: served,
      attribution: served ? providers[served].attribution : ATTRIBUTION_OSM,
    };
  }

  // ---- 瓦片 ----
  const geoapifyTilesUsable = () => geo.provider === 'geoapify' && breakers.geoapifyTiles.allow() && quotaLeft(providers.geoapify.costOf('tile'));

  // 前端画地图要的配置（06 §6.3）。geoapify 当天额度用完或瓦片熔断时，换成 OSM 直连（fallback=osm 时），否则 map=false。
  function mapConfig() {
    const on = enabled() && mapSetting();
    let tiles = null;
    let attribution = ATTRIBUTION_OSM;
    let tileProvider = null;
    if (on && geoapifyTilesUsable()) {
      tileProvider = 'geoapify';
      tiles = { url: '/api/geo/tiles/{style}/{z}/{x}/{y}{r}.png', styles: { light: TILE_STYLE_LIGHT, dark: TILE_STYLE_DARK }, retina: true, maxZoom: MAX_ZOOM, referrerPolicy: null };
      attribution = ATTRIBUTION_GEOAPIFY_TILES;
    } else if (on && (geo.provider === 'osm' || geo.fallback === 'osm')) {
      tileProvider = 'osm';
      tiles = { url: OSM_TILE_URL, styles: { light: 'osm', dark: 'css-invert' }, retina: false, maxZoom: MAX_ZOOM, referrerPolicy: 'strict-origin-when-cross-origin' };
    }
    return { enabled: enabled(), provider: geo.provider, fallback: geo.fallback, map: tiles !== null, tileProvider, tiles, attribution };
  }

  // 实时定位共享（0.6.5，05-聊天.md §25）的地图：不依赖位置功能开没开（NWEB_GEO_PROVIDER=off、管理员关了位置或地图也要能显示）。
  // 位置功能的地图可用 → 和它同一套（geoapify 代理或 OSM 直连）；否则 → OSM 官方瓦片浏览器直连（同 osm 模式）；
  // 例外：geoapify 且 NWEB_GEO_FALLBACK=off 时不回退 OSM（返回 null）。
  function liveMapConfig() {
    const m = mapConfig();
    if (m.tiles) return { tileProvider: m.tileProvider, tiles: m.tiles, attribution: m.attribution };
    // 运维选了 geoapify 且不回退 osm = 明确不让浏览器直连 OSM：这时（地图暂不可用）不给瓦片，前端显示「地图暂不可用」。
    if (geo.provider === 'geoapify' && geo.fallback !== 'osm') return null;
    return {
      tileProvider: 'osm', attribution: ATTRIBUTION_OSM,
      tiles: { url: OSM_TILE_URL, styles: { light: 'osm', dark: 'css-invert' }, retina: false, maxZoom: MAX_ZOOM, referrerPolicy: 'strict-origin-when-cross-origin' },
    };
  }

  // 瓦片代理（只在 geoapify 模式）：返回给浏览器的 Response。参数已由路由校验。
  async function tile({ style, z, x, y, retina }) {
    const p = providers.geoapify;
    const unavailable = (why) => new AppError(503, 'tiles_unavailable', '地图瓦片暂时不可用', { 'retry-after': '60', 'x-nweb-geo-reason': why });
    if (!breakers.geoapifyTiles.allow()) throw unavailable('circuit_open');
    if (!quotaLeft(p.costOf('tile'))) throw unavailable('quota_exceeded');
    let upstream;
    try {
      upstream = await gates.geoapifyAll.run(async () => {
        reserve(p.costOf('tile'));
        return p.tile({ style, z, x, y, retina });
      });
    } catch (err) {
      const why = err?.reason ?? 'upstream_error';
      if (why === 'rate_limited') breakers.geoapifyTiles.trip(bo.rateLimitedMs);
      else if (['timeout', 'upstream_error', 'bad_response'].includes(why)) breakers.geoapifyTiles.failure();
      writeLog({ kind: 'tile', provider: 'geoapify', ok: false, reason: why });
      throw unavailable(why);
    }
    const type = upstream.headers.get('content-type') ?? '';
    if (!/^image\/(png|jpeg|webp)\b/i.test(type)) {
      upstream.body?.cancel?.().catch(() => {});
      breakers.geoapifyTiles.failure();
      writeLog({ kind: 'tile', provider: 'geoapify', ok: false, reason: 'bad_response' });
      throw unavailable('bad_response');
    }
    breakers.geoapifyTiles.success();
    const headers = {
      'content-type': type.split(';')[0].trim().toLowerCase(),
      'cache-control': TILE_CACHE_CONTROL,
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'",
    };
    const len = upstream.headers.get('content-length');
    if (len && /^\d{1,9}$/.test(len)) headers['content-length'] = len;
    return new Response(upstream.body, { status: 200, headers });
  }

  // ---- 管理员 ----
  function adminState() {
    return {
      enabled: enabled(),
      envEnabled,
      instanceEnabled: instanceFlag('geo.enabled'),
      map: mapSetting(),
      provider: geo.provider,
      fallback: geo.fallback,
      keySet: Boolean(geo.geoapifyKey),
      contactSet: Boolean(geo.contact),
      usage: geo.provider === 'geoapify'
        ? { day: today(), usedCredits: usedUnits() / UNITS_PER_CREDIT, capCredits: geo.dailyCreditCap, freeCredits: GEOAPIFY_FREE_DAILY_CREDITS }
        : null,
      upstream: Object.fromEntries(Object.entries(breakers).filter(([k]) => k === 'apple' ? Boolean(providers.apple) : (k === 'overpass' || k === 'photon') ? Boolean(providers.osm) : Boolean(providers.geoapify))
        .map(([k, b]) => [k, b.state()])),
    };
  }
  // changes：{ enabled?, map? }（已校验）。关闭位置功能时清空地点缓存（06 §4.2）。
  function setInstance(changes, adminId) {
    if (Object.hasOwn(changes, 'enabled')) {
      store.instanceSettings.set('geo.enabled', changes.enabled, adminId);
      if (changes.enabled === false) clearCache();
    }
    if (Object.hasOwn(changes, 'map')) store.instanceSettings.set('geo.map', changes.map, adminId);
    return adminState();
  }

  return {
    enabled, mapConfig, query, tile, adminState, setInstance, clearCache, mapSettingOn: mapSetting,
    tileStyles: TILE_STYLES, tilesProxied: geo.provider === 'geoapify',
    // 给 /api/config（公开，只读）：位置功能是否启用、是否有地图。
    liveMapConfig,
    publicFlags: () => { const m = mapConfig(); return { enabled: m.enabled, map: m.map }; },
    _internals: { gates, breakers, mem, cacheKey, chain },
  };
}
