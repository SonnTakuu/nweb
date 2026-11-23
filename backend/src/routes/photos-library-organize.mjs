// Immich 资料库整理：标签、重复项、回收站清空与原生保留策略。
// 由 server.mjs 挂在 /api/photos；现有 /trash 和 /trash/restore 仍由 photos-cull 提供。

import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { createImmichLibraryOrganizer, libraryOrganizeValidation } from '../media/immich-library-organize.mjs';

const { isUuid } = libraryOrganizeValidation;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const bad = (message = '资料库参数不正确') => new MediaError(400, 'bad_request', message);

export function photoLibraryOrganizeRoutes(deps) {
  const r = new Hono();
  const im = deps.media.immich;
  const organize = createImmichLibraryOrganizer({ immich: im, media: deps.media, store: deps.store });
  r.use('*', mediaAuth(deps).login);

  const handle = (fn) => async (c, next) => {
    try {
      if (!im.active()) return next();
      return await fn(c, im.viewer(c.get('userId')));
    } catch (error) {
      if (error instanceof MediaError) return apiError(c, error.status, error.code, error.message, error.headers, error.extra);
      if (error instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw error;
    }
  };

  const assetIds = (body) => {
    if (!isObject(body) || Object.keys(body).some((key) => key !== 'assetIds') || !Array.isArray(body.assetIds) ||
        !body.assetIds.length || body.assetIds.length > 500 || body.assetIds.some((id) => !isUuid(id))) throw bad('照片号不正确');
    return [...new Set(body.assetIds)];
  };

  // ---- 标签 ----
  r.get('/tags', handle(async (c, viewer) => c.json(await organize.tags(viewer))));
  r.post('/tags', handle(async (c, viewer) => c.json(await organize.createTag(viewer, await c.req.json().catch(() => null)), 201)));
  r.put('/tags/:id', handle(async (c, viewer) => c.json(await organize.updateTag(viewer, c.req.param('id'), await c.req.json().catch(() => null)))));
  r.delete('/tags/:id', handle(async (c, viewer) => c.json(await organize.deleteTag(viewer, c.req.param('id')))));
  r.put('/tags/:id/assets', handle(async (c, viewer) => c.json(await organize.setTagAssets(viewer, c.req.param('id'), assetIds(await c.req.json().catch(() => null)), false))));
  r.delete('/tags/:id/assets', handle(async (c, viewer) => c.json(await organize.setTagAssets(viewer, c.req.param('id'), assetIds(await c.req.json().catch(() => null)), true))));

  // ---- 重复项 ----
  r.get('/duplicates', handle(async (c, viewer) => c.json(await organize.duplicates(viewer))));
  r.post('/duplicates/resolve', handle(async (c, viewer) => c.json(await organize.resolveDuplicates(viewer, await c.req.json().catch(() => null)))));

  // ---- 回收站 ----
  r.get('/trash/policy', handle(async (c, viewer) => c.json(await organize.trashPolicy(viewer))));
  r.post('/trash/empty', handle(async (c, viewer) => {
    const body = await c.req.json().catch(() => null);
    if (!isObject(body) || Object.keys(body).some((key) => key !== 'confirm') || body.confirm !== true) throw bad('清空回收站必须明确确认');
    return c.json(await organize.emptyTrash(viewer));
  }));

  return r;
}



