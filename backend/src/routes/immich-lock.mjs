// NWeb locked-folder routes. Mount beside the ordinary Immich photo routes:
//   app.route('/api/photos', immichLockRoutes(deps))
//
// Every endpoint requires a browser session (PATs are intentionally rejected)
// and delegates all upstream calls to media/immich-lock.mjs.

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { SourceError } from '../media/source.mjs';
import { mediaAuth } from './media.mjs';
import { requireSession } from './auth.mjs';
import { proxyResponse, requestInfo } from '../media/http.mjs';
import { createImmichLockService, LOCK_MAX_ASSETS } from '../media/immich-lock.mjs';

const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseIds(body) {
  if (!object(body) || !Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > LOCK_MAX_ASSETS ||
      body.ids.some((id) => typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id))) {
    throw new MediaError(400, 'bad_request', '上锁文件夹条目不正确');
  }
  return [...new Set(body.ids)];
}

function parseJson(c) {
  return c.req.json().catch(() => null);
}

export function immichLockRoutes(deps, { service = null } = {}) {
  const r = new Hono();
  const lock = service ?? createImmichLockService({ immich: deps.media.immich, store: deps.store, ...(deps.now ? { now: deps.now } : {}) });
  const auth = mediaAuth(deps);
  r.use('/locked', auth.login);
  r.use('/locked/*', auth.login);
  // A locked-folder grant is deliberately attached to the current NWeb
  // browser session.  A personal access token has no session hash and cannot
  // unlock or browse this area.
  r.use('/locked', requireSession());
  r.use('/locked/*', requireSession());

  const run = (fn) => async (c) => {
    c.header('Cache-Control', 'private, no-store');
    try {
      const viewer = c.get('viewer');
      if (typeof deps.media.immich.active === 'function' && !deps.media.immich.active()) {
        throw deps.media.immich.ERR.featureUnavailable();
      }
      return await fn(c, viewer.userId, viewer.sessionHash);
    } catch (err) {
      if (err instanceof MediaError) return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
      if (err instanceof SourceError) return apiError(c, 502, 'immich_error', 'Immich 出错了，请稍后再试');
      throw err;
    }
  };
  const json = (fn) => run(async (c, userId, sessionHash) => c.json(await fn(c, userId, sessionHash)));

  r.get('/locked/status', json((_c, userId, sessionHash) => lock.status(userId, sessionHash)));

  r.post('/locked/pin', run(async (c, userId, sessionHash) => {
    const body = await parseJson(c);
    if (!object(body) || Object.keys(body).some((key) => !['pinCode', 'password'].includes(key)) ||
        (body.password !== undefined && (typeof body.password !== 'string' || !body.password || body.password.length > 1024))) {
      throw new MediaError(400, 'bad_request', '请提交 6 位数字 PIN');
    }
    return c.json(await lock.setupPin(userId, sessionHash, body.pinCode, body.password));
  }));
  r.put('/locked/pin', run(async (c, userId, sessionHash) => c.json(await lock.changePin(userId, sessionHash, await parseJson(c)))));
  r.delete('/locked/pin', run(async (c, userId, sessionHash) => c.json(await lock.resetPin(userId, sessionHash, await parseJson(c)))));
  r.post('/locked/unlock', run(async (c, userId, sessionHash) => c.json(await lock.unlock(userId, sessionHash, await parseJson(c)))));
  r.post('/locked/lock', run(async (c, userId, sessionHash) => c.json(await lock.lock(userId, sessionHash))));

  // Locked timeline.  The list endpoint only returns month counts; each bucket
  // is fetched separately so a very large private folder is still bounded.
  r.get('/locked', json((_c, userId, sessionHash) => lock.buckets(userId, sessionHash)));
  r.get('/locked/:key', json((c, userId, sessionHash) => lock.bucket(userId, sessionHash, c.req.param('key'))));

  r.put('/locked/assets', run(async (c, userId, sessionHash) => {
    const body = await parseJson(c);
    const ids = parseIds(body);
    if (typeof body.locked !== 'boolean' || Object.keys(body).some((key) => !['ids', 'locked'].includes(key))) {
      throw new MediaError(400, 'bad_request', '请说明是移入还是移出上锁文件夹');
    }
    return c.json(await lock.move(userId, sessionHash, ids, body.locked));
  }));

  r.get('/locked/item/:id', json((c, userId, sessionHash) => lock.detail(userId, sessionHash, c.req.param('id'))));
  r.get('/locked/item/:id/image', run(async (c, userId, sessionHash) => {
    const size = c.req.query('size') ?? 'thumb';
    const response = await lock.image(userId, sessionHash, c.req.param('id'), size, requestInfo(c));
    return proxyResponse(response, { cache: 'private, no-store' });
  }));
  r.get('/locked/item/:id/stream', run(async (c, userId, sessionHash) => {
    const response = await lock.stream(userId, sessionHash, c.req.param('id'), requestInfo(c));
    return proxyResponse(response, { cache: 'private, no-store' });
  }));

  return r;
}



