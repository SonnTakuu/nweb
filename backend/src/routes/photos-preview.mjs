import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiError, AppError } from '../errors.mjs';
import { photoIntelAuth } from './photos-intel.mjs';
import { saveUploads } from './posts.mjs';

export function photosPreviewRoutes(deps) {
  const r = new Hono();
  const auth = photoIntelAuth(deps);
  r.post('/preview', auth('write'), bodyLimit({ maxSize: 3 * 1024 ** 2,
    onError: (c) => apiError(c, 413, 'too_large', '小图不能超过 2 MiB') }), async (c) => {
    const form = await c.req.parseBody().catch(() => null);
    const valid = (s) => typeof s === 'string' && s.length > 0 && s.length <= 512 && !/[\u0000-\u001f\u007f]/.test(s);
    if (!form || !valid(form.localId) || !valid(form.deviceId) || !(form.file instanceof File) ||
        form.file.type !== 'image/jpeg' || form.file.size > 2 * 1024 ** 2 ||
        (form.takenAt !== undefined && (typeof form.takenAt !== 'string' || !Number.isFinite(Date.parse(form.takenAt))))) {
      return apiError(c, 400, 'bad_request', '请提交照片标识和 JPEG 小图');
    }
    const viewer = c.get('viewer');
    if (viewer.via === 'device' && viewer.deviceId !== form.deviceId) return apiError(c, 400, 'bad_request', '设备标识不匹配');
    const [a] = await saveUploads(deps.store, viewer.userId, [form.file], deps.imaging);
    if (a.type !== 'image/jpeg') {
      deps.store.attachments.remove(a.uid);
      throw new AppError(400, 'bad_request', '小图必须是 JPEG');
    }
    return c.json({ attachmentId: a.uid }, 201);
  });
  r.get('/pending', auth('read'), (c) => {
    const limit = Number(c.req.query('limit') ?? 100);
    const after = c.req.query('after') ?? '';
    if (!Number.isInteger(limit) || limit < 1 || limit > 200 || after.length > 128) return apiError(c, 400, 'bad_request', '分页参数无效');
    const items = deps.store.photoPending.overdue(c.get('userId'), { after, limit });
    return c.json({ items, nextCursor: items.length === limit ? items.at(-1).refId : null }, 200, { 'cache-control': 'private, no-store' });
  });
  return r;
}
