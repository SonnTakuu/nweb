// 定位接口（06-定位.md §4、§6.3；实现说明见该文末尾）。全部要求登录（匿名 401）；位置功能关闭（env 为 off 或管理员关了）时一律 404。
//   GET /api/geo/config                         → { enabled, provider, fallback, map, tileProvider, tiles, attribution }
//   GET /api/geo/nearby?lat=&lng=&radius=&lang=  → { items, degraded, reason?, provider, attribution }
//   GET /api/geo/search?q=&lat=&lng=&lang=       → 同上（lat / lng 可以都不给：结果不按距离排，distance 为 null）
//   GET /api/geo/reverse?lat=&lng=&lang=         → 同上，items 最多 1 条（多一个 area：区名）
//   GET /api/geo/tiles/:style/:z/:x/:y[@2x][.png] → 图片（只有 geoapify 模式；osm 模式浏览器直连 OSM 瓦片，这里 404）
// 管理员：
//   GET /api/admin/geo                          → { geo: 状态 }（见 geo/service.mjs adminState）
//   PUT /api/admin/geo  {enabled?, map?}         → { geo }（关闭位置功能时清空地点缓存）
//
// 每用户额度（进程内存，重启清零）：地点接口（config 不算）每分钟 30 次、每天 500 次；瓦片每分钟 600 张。超了 429 rate_limited + Retry-After。
// 参数校验：lat ∈ [-90, 90]、lng ∈ [-180, 180]、radius ∈ [50, 1000] 米（按 50 取整，默认 300）、q 1–100 个字符、lang ∈ zh/ja/en
// （不给就用该用户的界面语言）；不合格 400 bad_request。客户端传不进任何上游地址。

import { Hono } from 'hono';
import { apiError, AppError } from '../errors.mjs';
import { createLimiter } from '../ratelimit.mjs';
import { requireLogin, requireAdmin } from './auth.mjs';
import { LANGS, RADIUS_MIN, RADIUS_MAX, RADIUS_DEFAULT, RADIUS_STEP, Q_MAX } from '../geo/util.mjs';
import { MAX_ZOOM } from '../geo/service.mjs';

export const GEO_PER_MIN = 30;
export const GEO_PER_DAY = 500;
export const TILES_PER_MIN = 600;

const bad = (m) => new AppError(400, 'bad_request', m);
const NUM = /^-?\d{1,3}(?:\.\d{1,15})?$/;

function coord(c, key, max, { optional = false } = {}) {
  const raw = c.req.query(key);
  if (raw === undefined || raw === '') {
    if (optional) return null;
    throw bad(`缺少 ${key}`);
  }
  if (!NUM.test(raw)) throw bad(`${key} 要是数字`);
  const v = Number(raw);
  if (!Number.isFinite(v) || v < -max || v > max) throw bad(`${key} 要在 -${max} 到 ${max} 之间`);
  return v;
}

function langOf(c, settings) {
  const raw = c.req.query('lang');
  if (raw === undefined || raw === '') {
    const l = settings.getAll(c.get('userId')).lang;
    return LANGS.includes(l) ? l : 'en';
  }
  if (!LANGS.includes(raw)) throw bad('lang 只能是 zh、ja 或 en');
  return raw;
}

function radiusOf(c) {
  const raw = c.req.query('radius');
  if (raw === undefined || raw === '') return RADIUS_DEFAULT;
  if (!/^\d{1,5}$/.test(raw)) throw bad(`radius 要是 ${RADIUS_MIN}–${RADIUS_MAX} 的整数（米）`);
  const r = Number(raw);
  if (r < RADIUS_MIN || r > RADIUS_MAX) throw bad(`radius 要是 ${RADIUS_MIN}–${RADIUS_MAX} 的整数（米）`);
  return Math.min(RADIUS_MAX, Math.max(RADIUS_MIN, Math.round(r / RADIUS_STEP) * RADIUS_STEP));
}

function queryOf(c) {
  const raw = c.req.query('q');
  if (typeof raw !== 'string') throw bad('请输入要搜索的文字');
  const q = raw.normalize('NFC').trim();
  if (!q) throw bad('请输入要搜索的文字');
  if ([...q].length > Q_MAX) throw bad(`搜索的文字最多 ${Q_MAX} 个字`);
  if (/[\u0000-\u001f\u007f]/.test(q)) throw bad('搜索的文字里不能有控制字符');
  return q;
}

export function geoRoutes({ geoService, sessions, settings, now }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  r.use('*', async (c, next) => {
    if (!geoService.enabled()) return apiError(c, 404, 'not_found', '位置功能没有开启');
    await next();
  });

  const perMin = createLimiter({ max: GEO_PER_MIN, windowMs: 60_000, ...(now ? { now } : {}) });
  const perDay = createLimiter({ max: GEO_PER_DAY, windowMs: 86_400_000, ...(now ? { now } : {}) });
  const tileMin = createLimiter({ max: TILES_PER_MIN, windowMs: 60_000, ...(now ? { now } : {}) });
  const limited = (c, wait) => apiError(c, 429, 'rate_limited', '请求太频繁了，请稍后再试', { 'retry-after': String(Math.ceil(wait / 1000)) });
  const placeQuota = async (c, next) => {
    const key = String(c.get('userId'));
    const wait = perMin.blocked(key) || perDay.blocked(key);
    if (wait) return limited(c, wait);
    perMin.hit(key);
    perDay.hit(key);
    await next();
  };

  r.get('/config', (c) => c.json(geoService.mapConfig()));

  r.get('/nearby', placeQuota, async (c) => {
    const lat = coord(c, 'lat', 90);
    const lng = coord(c, 'lng', 180);
    const radius = radiusOf(c);
    const lang = langOf(c, settings);
    return c.json(await geoService.query('nearby', { lat, lng, radius, lang }));
  });

  r.get('/search', placeQuota, async (c) => {
    const q = queryOf(c);
    const lat = coord(c, 'lat', 90, { optional: true });
    const lng = coord(c, 'lng', 180, { optional: true });
    if ((lat === null) !== (lng === null)) throw bad('lat 和 lng 要一起给，或者都不给');
    const lang = langOf(c, settings);
    return c.json(await geoService.query('search', { q, lat, lng, lang }));
  });

  r.get('/reverse', placeQuota, async (c) => {
    const lat = coord(c, 'lat', 90);
    const lng = coord(c, 'lng', 180);
    const lang = langOf(c, settings);
    return c.json(await geoService.query('reverse', { lat, lng, lang }));
  });

  r.get('/tiles/:style/:z/:x/:y', async (c) => {
    const nf = () => apiError(c, 404, 'not_found', '没有这个接口');
    // osm 模式：浏览器直连 OSM 瓦片，没有代理；管理员关了地图：也没有。
    if (!geoService.tilesProxied || !geoService.mapSettingOn()) return nf();
    const key = String(c.get('userId'));
    const wait = tileMin.blocked(key);
    if (wait) return limited(c, wait);
    tileMin.hit(key);
    const { style, z: zs, x: xs, y: ys } = c.req.param();
    if (!geoService.tileStyles.includes(style)) throw bad('不认识的地图样式');
    const m = /^(\d{1,7})(@2x)?(?:\.png)?$/.exec(ys);
    if (!/^\d{1,2}$/.test(zs) || !/^\d{1,7}$/.test(xs) || !m) throw bad('瓦片编号不对');
    const z = Number(zs);
    const x = Number(xs);
    const y = Number(m[1]);
    if (z > MAX_ZOOM || x >= 2 ** z || y >= 2 ** z) throw bad('瓦片编号超出范围');
    return geoService.tile({ style, z, x, y, retina: Boolean(m[2]) });
  });

  return r;
}

export function adminGeoRoutes({ geoService, sessions }) {
  const r = new Hono();
  r.use('*', requireLogin({ sessions }));
  r.use('*', requireAdmin());
  r.get('/', (c) => c.json({ geo: geoService.adminState() }));
  r.put('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiError(c, 400, 'bad_request', '请提交要修改的设置');
    const keys = Object.keys(body);
    if (keys.length === 0 || keys.some((k) => !['enabled', 'map'].includes(k)) || keys.some((k) => typeof body[k] !== 'boolean')) {
      return apiError(c, 400, 'bad_setting', '只能改 enabled、map，值是 true 或 false');
    }
    return c.json({ geo: geoService.setInstance(body, c.get('userId')) });
  });
  return r;
}
