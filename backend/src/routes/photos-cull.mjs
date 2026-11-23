// 回收站和甄选：只操作当前成员自己的 Immich 条目。
import { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { mediaAuth } from './media.mjs';
import { satisfies } from '../pat.mjs';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { isValidItemId } from '../media/http.mjs';
import { clientAddr } from '../ratelimit.mjs';
import { DEVICE_TOKEN_PREFIX } from '../media/backup-service.mjs';
import { encodeCursor, decodeCursor } from '../media/util.mjs';

export function photoCullRoutes(deps) {
  const r = new Hono();
  const im = deps.media.immich;
  const login = mediaAuth(deps).login;
  const auth = (access) => async (c, next) => {
    const match = /^Bearer\s+(\S+)\s*$/i.exec(c.req.header('authorization') ?? '');
    if (match && match[1].startsWith(DEVICE_TOKEN_PREFIX)) {
      const result = deps.media.backup.authenticateDevice(match[1], clientAddr(c, deps.config?.trustProxy));
      if (result.error) return apiError(c, result.error.status, result.error.code, result.error.message);
      c.set('viewer', { userId: result.auth.userId, via: 'device', deviceId: result.auth.deviceId });
      c.set('userId', result.auth.userId);
      return next();
    }
    let ok = false;
    const response = await login(c, async () => { ok = true; });
    if (!ok) return response;
    const who = c.get('viewer');
    if (who.via === 'token' && !satisfies(who.scopes ?? [], { kind: 'scope', module: 'photos', access })) {
      return apiError(c, 403, 'token_scope', '访问令牌权限不足');
    }
    return next();
  };
  const handle = (fn) => async (c) => {
    try {
      if (!im.active() || !im.features().trash) return apiError(c, 404, 'feature_unavailable', '回收站未启用');
      return await fn(c);
    } catch (err) {
      if (err instanceof MediaError) return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
      if (err instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw err;
    }
  };
  const idsFrom = async (c) => {
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((k) => k !== 'ids') ||
        !Array.isArray(body.ids) || !body.ids.length || body.ids.length > 200 ||
        body.ids.some((id) => typeof id !== 'string' || !isValidItemId(id))) return null;
    return [...new Set(body.ids)];
  };

  r.get('/trash', auth('read'), handle(async (c) => {
    const q = c.req.query();
    const raw = q.limit ?? '100';
    if (Object.keys(q).some((k) => !['limit', 'cursor'].includes(k)) || !/^[1-9]\d*$/.test(raw) || Number(raw) > 200) {
      return apiError(c, 400, 'bad_request', '分页参数不正确');
    }
    const limit = Number(raw);
    const v = im.viewer(c.get('userId'));
    const sig = createHash('sha256').update(JSON.stringify([c.get('userId'), v.me, v.key, v.serverId, limit])).digest('base64url');
    const cur = decodeCursor(q.cursor);
    if (cur === undefined || (cur && (cur.sig !== sig || typeof cur.next !== 'string' || !cur.next || cur.next.length > 4096))) {
      return apiError(c, 400, 'bad_cursor', '分页游标无效');
    }
    const result = await im.call(() => v.src.metadataSearch(v.cred, {
      filter: { trashedAt: { ne: null } }, size: limit, withExif: true,
      orderBy: { field: 'fileCreatedAt', direction: 'desc' }, ...(cur ? { cursor: cur.next } : {}),
    }), { viewer: v });
    const mine = result.items.filter((it) => it.ownerId === v.me && it.trashed);
    const items = (deps.media.phoneSync ? im.visibleOnly(v, mine) : mine) // 跟随手机相册：编辑过的照片只列一张
      .map((it) => ({ id: it.id, kind: it.kind, name: it.name, takenAt: it.takenAt }));
    return c.json({ items, nextCursor: result.nextCursor ? encodeCursor({ sig, next: result.nextCursor }) : null }, 200, { 'cache-control': 'private, no-store' });
  }));

  r.post('/cull', auth('write'), handle(async (c) => {
    const ids = await idsFrom(c);
    if (!ids) return apiError(c, 400, 'bad_request', 'ids 是 1 到 200 个条目号');
    const v = im.viewer(c.get('userId'));
    const candidates = [];
    const skipped = [];
    for (const id of ids) {
      let it;
      try { it = await im.visibleItem(v, id, { fresh: true }); }
      catch (err) {
        if (err instanceof MediaError && err.code === 'media_not_found') { skipped.push({ id, reason: 'not_found' }); continue; }
        throw err;
      }
      if (it.ownerId !== v.me) skipped.push({ id, reason: 'not_owner' });
      else if (it.kind !== 'photo' || it.user?.fav || it.rating === 5 || it.livePhotoVideoId || it.projectionType) skipped.push({ id, reason: 'protected' });
      else candidates.push(id);
    }
    const result = candidates.length ? await im.trash(v, candidates, { cull: true }) : { trashed: [], skipped: [] };
    const allSkipped = [...skipped, ...result.skipped].sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    return c.json({ trashed: result.trashed, skipped: allSkipped });
  }));

  r.post('/trash/restore', auth('write'), handle(async (c) => {
    const ids = await idsFrom(c);
    if (!ids) return apiError(c, 400, 'bad_request', 'ids 是 1 到 200 个条目号');
    return c.json(await im.restore(im.viewer(c.get('userId')), ids));
  }));
  return r;
}
