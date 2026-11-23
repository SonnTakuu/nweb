// Immich v3 相册活动与伙伴设置：只代理原生接口，不在 NWeb 库中复制活动或伙伴关系。
import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';

const isUuid = (value) => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
const bad = (field = 'body') => new MediaError(400, 'bad_request', '相册活动参数不正确', undefined, { field });

function activityQuery(c) {
  const query = c.req.query();
  const allowed = ['albumId', 'assetId', 'level', 'type', 'userId'];
  if (Object.keys(query).some((key) => !allowed.includes(key))) throw bad();
  if (!isUuid(query.albumId)) throw bad('albumId');
  const out = { albumId: query.albumId };
  if (query.assetId !== undefined) {
    if (!isUuid(query.assetId)) throw bad('assetId');
    out.assetId = query.assetId;
  }
  if (query.level !== undefined) {
    if (!['album', 'asset'].includes(query.level)) throw bad('level');
    out.level = query.level;
  }
  if (query.type !== undefined) {
    if (!['like', 'comment'].includes(query.type)) throw bad('type');
    out.type = query.type;
  }
  if (query.userId !== undefined) {
    if (!isUuid(query.userId)) throw bad('userId');
    out.userId = query.userId;
  }
  return out;
}

function activityBody(body) {
  if (!object(body) || Object.keys(body).some((key) => !['albumId', 'assetId', 'type', 'comment'].includes(key)) ||
      !isUuid(body.albumId) || !['like', 'comment'].includes(body.type)) throw bad();
  if (body.assetId !== undefined && !isUuid(body.assetId)) throw bad('assetId');
  const out = { albumId: body.albumId, type: body.type };
  if (body.assetId !== undefined) out.assetId = body.assetId;
  if (body.type === 'comment') {
    if (typeof body.comment !== 'string' || body.comment.trim() === '' || body.comment.length > 10000) throw bad('comment');
    out.comment = body.comment;
  } else if (body.comment !== undefined) {
    throw bad('comment');
  }
  return out;
}

function activityStatisticsQuery(c) {
  const query = c.req.query();
  if (Object.keys(query).some((key) => !['albumId', 'assetId'].includes(key)) || !isUuid(query.albumId)) throw bad('albumId');
  const out = { albumId: query.albumId };
  if (query.assetId !== undefined) {
    if (!isUuid(query.assetId)) throw bad('assetId');
    out.assetId = query.assetId;
  }
  return out;
}

export function photosSocialRoutes(deps) {
  const r = new Hono();
  const im = deps.media.immich;
  // This router is mounted at /api/photos.  Only its own prefixes get the
  // Immich binding gate; Emby's existing /api/photos/* routes must keep their
  // original middleware and behavior.
  r.use('*', async (c, next) => {
    const path = c.req.path.replace(/^\/api\/photos/, '');
    if (!/^\/(?:activities(?:\/|$)|partners(?:\/|$)|users$)/.test(path)) return next();
    return mediaAuth(deps).login(c, next);
  });
  const handle = (fn) => async (c) => {
    try {
      if (!im.active()) throw im.ERR.featureUnavailable();
      return await fn(c, im.viewer(c.get('userId')));
    } catch (error) {
      if (error instanceof MediaError) return apiError(c, error.status, error.code, error.message, error.headers, error.extra);
      if (error instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw error;
    }
  };
  const call = (viewer, fn, requiredPermissions) => im.call(fn, { viewer, requiredPermissions });

  r.get('/users', handle(async (c, viewer) => c.json(await call(viewer, () => viewer.src.users(viewer.cred), ['user.read']))));

  // Immich 的活动接口按 albumId 统一查询；assetId 仅用于照片级活动。
  r.get('/activities/statistics', handle(async (c, viewer) => {
    const query = activityStatisticsQuery(c);
    return c.json(await call(viewer, () => viewer.src.activityStatistics(viewer.cred, query), ['activity.statistics']));
  }));
  r.get('/activities', handle(async (c, viewer) => {
    const query = activityQuery(c);
    return c.json(await call(viewer, () => viewer.src.activities(viewer.cred, query), ['activity.read']));
  }));
  r.post('/activities', handle(async (c, viewer) => {
    const body = activityBody(await c.req.json().catch(() => null));
    const album = await call(viewer, () => viewer.src.getAlbum(viewer.cred, body.albumId), ['album.read']);
    if (album?.isActivityEnabled === false) throw new MediaError(409, 'activity_disabled', '这个相册已关闭活动');
    const result = await call(viewer, () => viewer.src.createActivity(viewer.cred, body), ['activity.create']);
    return c.json(result.activity, result.duplicate ? 200 : 201);
  }));
  r.delete('/activities/:id', handle(async (c, viewer) => {
    const id = c.req.param('id');
    if (!isUuid(id)) throw bad('id');
    await call(viewer, () => viewer.src.deleteActivity(viewer.cred, id), ['activity.delete']);
    return new Response(null, { status: 204 });
  }));

  // PartnerService 的 direction 是必填枚举；NWeb 默认展示“共享给我”的伙伴。
  r.get('/partners', handle(async (c, viewer) => {
    const direction = c.req.query('direction') ?? 'shared-with';
    if (!['shared-by', 'shared-with'].includes(direction)) throw bad('direction');
    return c.json(await call(viewer, () => viewer.src.partners(viewer.cred, direction), ['partner.read']));
  }));
  r.post('/partners', handle(async (c, viewer) => {
    const body = await c.req.json().catch(() => null);
    if (!object(body) || Object.keys(body).length !== 1 || !isUuid(body.sharedWithId)) throw bad('sharedWithId');
    const result = await call(viewer, () => viewer.src.createPartner(viewer.cred, body.sharedWithId), ['partner.create']);
    im.clearCaches();
    return c.json(result, 201);
  }));
  r.put('/partners/:id', handle(async (c, viewer) => {
    const id = c.req.param('id');
    const body = await c.req.json().catch(() => null);
    if (!isUuid(id) || !object(body) || Object.keys(body).length !== 1 || typeof body.inTimeline !== 'boolean') throw bad('inTimeline');
    const result = await call(viewer, () => viewer.src.updatePartner(viewer.cred, id, body.inTimeline), ['partner.update']);
    im.clearCaches();
    return c.json(result);
  }));
  r.delete('/partners/:id', handle(async (c, viewer) => {
    const id = c.req.param('id');
    if (!isUuid(id)) throw bad('id');
    await call(viewer, () => viewer.src.deletePartner(viewer.cred, id), ['partner.delete']);
    im.clearCaches();
    return new Response(null, { status: 204 });
  }));

  return r;
}



