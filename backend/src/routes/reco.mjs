// 视频推荐的接口（R1，16-视频推荐-设计.md §6）。
// 成员（登录且绑定了 Emby）：/api/videos/reco/*
//   GET    /api/videos/reco?surface=home|sora&limit=&device=phone|large   home：推荐页按类型分的几行（rows，第四轮）；sora：Sora 为你挑的（items）
//   GET    /api/videos/reco/similar/:id?limit=                              详情页「更多类似」
//   GET    /api/videos/reco/offline?budgetMb=&limit=&device=                离线 / 智能缓存的片单（iOS）
//   POST   /api/videos/reco/feedback {itemId, action:'not_interested'|'undo', scope?:'item'|'series'}
//   GET    /api/videos/reco/prefs、PUT /api/videos/reco/prefs {history?, family?, sora?}
//   DELETE /api/videos/reco/history                                         清空我的观看记录
//   GET    /api/videos/reco/debug?itemId=                                   我的口味画像 / 某条的打分明细（只看自己的）
//   GET    /api/videos/reco/audit                                           Sora 什么时候读过 / 写过我的推荐数据
// 管理员：GET /api/admin/reco/health（只有汇总数，没有任何人的记录）
// Sora（助手）：/api/agent/reco/*，鉴权同 agent 通道（Authorization: Bearer <NWEB_AGENT_TOKEN 之一>）；
//   还要管理员打开 reco.recoSoraAccess、成员本人打开 sora 开关（默认都关）。每次读写记审计。
//   GET    /api/agent/reco/members                         允许了的成员（id、用户名、昵称）
//   GET    /api/agent/reco/:userId/profile                 口味概况、近期变化、分时段习惯、最近看过的 10 部、当前的倾向和挑选
//   GET    /api/agent/reco/:userId/candidates?surface=home     平铺的「为你推荐」
//   POST   /api/agent/reco/:userId/picks {itemId, reason, ttlHours?≤168}
//   DELETE /api/agent/reco/:userId/picks/:pickId
//   POST   /api/agent/reco/:userId/signals {text, genres?, tags?, maxMinutes?, minMinutes?, ttlHours?≤24}

import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { handle, requireItemId } from '../media/http.mjs';
import { MediaError } from '../media/service.mjs';
import { apiError } from '../errors.mjs';
import { anyTokenMatches } from './agent.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';

const DEVICES = ['phone', 'large', 'tablet', 'tv'];
const img = (id, type, tag) => `/api/videos/item/${id}/image/${type}${tag ? `?v=${tag}` : ''}`;

// 和 /api/videos 列表一样的条目形状，多出 rating、genres、reasons、source。
export function presentReco(entry) {
  const it = entry.item;
  const landscape = it.kind === 'video' || it.kind === 'episode';
  let thumb = null;
  if (landscape && it.images?.primary) thumb = img(it.id, 'Primary', it.images.primary);
  else if (it.images?.thumb) thumb = img(it.id, 'Thumb', it.images.thumb);
  else if (it.images?.backdrops?.[0]) thumb = `/api/videos/item/${it.id}/image/Backdrop?index=0&v=${it.images.backdrops[0]}`;
  const dur = it.durationSec ?? null;
  const pos = it.user?.positionSec || 0;
  const out = {
    id: it.id, kind: it.kind, title: it.name, year: it.year ?? null,
    poster: !landscape && it.images?.primary ? img(it.id, 'Primary', it.images.primary) : null, thumb,
    durationSec: dur, positionSec: pos, progress: dur && pos ? Math.min(1, Math.round((pos / dur) * 1000) / 1000) : null,
    played: Boolean(it.user?.played), fav: Boolean(it.user?.fav),
    rating: typeof it.meta?.communityRating === 'number' ? it.meta.communityRating : null, genres: (it.meta?.genres ?? []).slice(0, 3),
    source: entry.source, reasons: entry.reasons, score: entry.score,
  };
  if (it.series) Object.assign(out, { seriesId: it.series.id, seriesName: it.series.name, season: it.series.season, episode: it.series.episode });
  if (entry.pick) out.pick = entry.pick;
  return out;
}

function intQ(c, name, { min, max, dflt }) {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new MediaError(400, 'bad_request', `${name} 要在 ${min}–${max} 之间`);
  return n;
}
function deviceQ(c) {
  const d = c.req.query('device');
  if (d === undefined || d === '') return undefined;
  if (!DEVICES.includes(d)) throw new MediaError(400, 'bad_request', `device 只能是 ${DEVICES.join('、')}`);
  return d;
}

export function recoRoutes(deps) {
  const { media, reco } = deps;
  const r = new Hono();
  r.use('*', mediaAuth(deps).login);
  const viewer = (c) => media.viewer(c.get('userId'));

  r.get('/', handle(async (c) => {
    const v = viewer(c);
    const surface = c.req.query('surface') ?? 'home';
    const limit = intQ(c, 'limit', { min: 1, max: 50, dflt: undefined });
    const res = await reco.recommend(v, { surface, limit, device: deviceQ(c) });
    // 契约见 VIDEO-LIBRARY-VIEWS-CONTRACT.md「Recommended page rows」
    if (res.surface === 'home') return c.json({ surface: 'home', generatedAt: res.generatedAt, rows: res.rows.map((r) => ({ ...r, items: r.items.map(presentReco) })) });
    return c.json({ surface: res.surface, generatedAt: res.generatedAt, bucket: res.bucket, items: res.items.map(presentReco) });
  }));
  r.get('/similar/:id', handle(async (c) => {
    const id = c.req.param('id');
    requireItemId(id);
    const res = await reco.similar(viewer(c), id, { limit: intQ(c, 'limit', { min: 1, max: 30, dflt: 12 }) });
    return c.json({ seedId: res.seedId, items: res.items.map(presentReco) });
  }));
  r.get('/offline', handle(async (c) => {
    const raw = c.req.query('exclude');
    let exclude = [];
    if (raw !== undefined && raw !== '') {
      if (raw.length > 64500) throw new MediaError(400, 'bad_request', 'exclude 太长');
      exclude = raw.split(',');
      if (exclude.length > 500) throw new MediaError(400, 'bad_request', 'exclude 最多 500 个');
      for (const id of exclude) requireItemId(id);
    }
    const res = await reco.offline(viewer(c), { budgetMb: intQ(c, 'budgetMb', { min: 100, max: 65536, dflt: 2048 }), limit: intQ(c, 'limit', { min: 1, max: 100, dflt: 40 }), device: deviceQ(c), exclude });
    return c.json(res);
  }));
  r.post('/feedback', handle(async (c) => {
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b.itemId !== 'string') throw new MediaError(400, 'bad_request', '请说明是哪个条目');
    requireItemId(b.itemId);
    return c.json(await reco.feedback(viewer(c), { itemId: b.itemId, action: b.action, scope: b.scope ?? 'item' }));
  }));
  r.get('/prefs', handle(async (c) => c.json(reco.prefs(c.get('userId')))));
  r.put('/prefs', handle(async (c) => c.json(reco.setPrefs(c.get('userId'), await c.req.json().catch(() => null)))));
  r.delete('/history', handle(async (c) => c.json(reco.resetHistory(c.get('userId')))));
  r.get('/debug', handle(async (c) => {
    const itemId = c.req.query('itemId');
    if (itemId) requireItemId(itemId);
    return c.json(await reco.debug(viewer(c), { itemId }));
  }));
  r.get('/audit', handle(async (c) => c.json({ entries: reco.auditOf(c.get('userId')) })));
  return r;
}

export function adminRecoRoutes(deps) {
  const auth = mediaAuth(deps);
  const r = new Hono();
  r.use('*', auth.login);
  r.use('*', auth.admin);
  r.get('/health', (c) => c.json(deps.reco.health()));
  return r;
}

// Sora 的读写口。成员 userId 在路径里；看不到 / 没允许 → 403 reco_sora_not_allowed（不区分是哪一种，避免借此探测成员的设置）。
export function agentRecoRoutes(deps) {
  const { media, reco, config, store } = deps;
  const r = new Hono();
  const limiter = createLimiter({ max: 120, windowMs: 60_000, now: deps.now ?? Date.now });
  r.use('*', async (c, next) => {
    const tokens = config.chat?.agentTokens ?? [];
    if (!tokens.length || config.reco?.soraAccess !== true) return apiError(c, 404, 'not_found', '没有这个接口');
    if (!anyTokenMatches(c.req.header('authorization') ?? '', tokens)) return apiError(c, 401, 'unauthenticated', '令牌不对');
    const key = clientAddr(c, config.trustProxy);
    if (limiter.blocked(key)) return apiError(c, 429, 'rate_limited', '太频繁了，请稍后再试');
    limiter.hit(key);
    await next();
  });
  const member = (c) => {
    const id = Number(c.req.param('userId'));
    if (!Number.isInteger(id) || id < 1 || !reco.soraAllowed(id)) throw new MediaError(403, 'reco_sora_not_allowed', '这位成员没有允许助手读取他的观看概况，或管理员没有开放');
    try { return media.viewer(id); } catch (err) {
      if (err instanceof MediaError) throw new MediaError(403, 'reco_sora_not_allowed', '这位成员没有允许助手读取他的观看概况，或管理员没有开放');
      throw err;
    }
  };
  const body = async (c) => {
    const b = await c.req.json().catch(() => null);
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new MediaError(400, 'bad_request', '请求格式不对');
    return b;
  };
  r.get('/members', handle(async (c) => {
    const ids = reco.soraMembers(reco._store.soraMembers());
    const out = [];
    for (const id of ids) { const u = store.users.getById(id); if (u && !u.disabled) out.push({ id: u.id, username: u.username, displayName: u.displayName }); }
    return c.json({ members: out });
  }));
  r.get('/:userId/profile', handle(async (c) => c.json(await reco.soraProfile(member(c)))));
  r.get('/:userId/candidates', handle(async (c) => {
    const surface = c.req.query('surface') ?? 'home';
    if (surface !== 'home') throw new MediaError(400, 'bad_request', 'surface 只能是 home');
    const res = await reco.soraCandidates(member(c), surface);
    return c.json({ surface, items: res.items.map(presentReco) });
  }));
  r.post('/:userId/picks', handle(async (c) => c.json(await reco.soraPick(member(c), await body(c)))));
  r.delete('/:userId/picks/:pickId', handle(async (c) => {
    const v = member(c);
    const id = Number(c.req.param('pickId'));
    if (!Number.isInteger(id) || id < 1) throw new MediaError(400, 'bad_request', 'pickId 不对');
    return c.json(reco.soraRemovePick(v.userId, id));
  }));
  r.post('/:userId/signals', handle(async (c) => c.json(reco.soraSignal(member(c).userId, await body(c)))));
  return r;
}
