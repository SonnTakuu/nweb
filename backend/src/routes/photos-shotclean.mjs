// 首页「要不要清理」卡的接口（I-008）。挂在 /api/photos/shotclean。
//   GET  /            → { card: null | { id, count, screenshots, recordings, thumbs[] } }
//   POST /:id/trash   → { trashed, skipped }   只进 Immich 回收站（可恢复）
//   POST /:id/dismiss → { ok: true }           这批不清理，同一批不再出
import { Hono } from 'hono';
import { mediaAuth } from './media.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';

export function shotCleanRoutes(deps) {
  const r = new Hono();
  const im = deps.media.immich;
  const svc = deps.media.shotClean;
  r.use('*', mediaAuth(deps).login);
  const handle = (fn) => async (c) => {
    try {
      if (!im.active()) return c.json({ card: null }, 200, { 'cache-control': 'private, no-store' });
      return await fn(c);
    } catch (err) {
      if (err instanceof MediaError) {
        // 没绑定、Key 不够权限等：首页不该因此报错，只是没有这张卡。
        if (c.req.method === 'GET') return c.json({ card: null }, 200, { 'cache-control': 'private, no-store' });
        return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
      }
      if (err instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw err;
    }
  };
  const idOf = (c) => { const v = c.req.param('id'); return /^[1-9]\d{0,15}$/.test(v) ? Number(v) : null; };

  r.get('/', handle(async (c) => c.json({ card: await svc.current(c.get('userId')) }, 200, { 'cache-control': 'private, no-store' })));
  r.post('/:id/trash', handle(async (c) => {
    const id = idOf(c);
    const out = id === null ? null : await svc.trash(c.get('userId'), id);
    return out ? c.json(out) : apiError(c, 404, 'shotclean_not_found', '这张清理卡不存在或已处理');
  }));
  r.post('/:id/dismiss', handle(async (c) => {
    const id = idOf(c);
    return id !== null && svc.dismiss(c.get('userId'), id) ? c.json({ ok: true }) : apiError(c, 404, 'shotclean_not_found', '这张清理卡不存在或已处理');
  }));
  return r;
}
