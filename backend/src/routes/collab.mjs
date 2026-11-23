import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { apiError, AppError } from '../errors.mjs';
import { requireLogin, requireAdmin, requireSession } from './auth.mjs';

const json = async c => {
  const b = await c.req.json().catch(() => null);
  if (!b || typeof b !== 'object' || Array.isArray(b)) throw new AppError(400, 'bad_request', '请求格式不对');
  return b;
};
export function collabRoutes(deps) {
  const { collab } = deps;
  const { access, store, service } = collab;
  const r = new Hono();
  r.use('*', async (c, next) => {
    if (!access.enabled()) return apiError(c, 404, 'not_found', '没有这个接口');
    await next();
  });
  r.use('*', bodyLimit({ maxSize: 256 * 1024, onError: c => apiError(c, 413, 'too_large', '请求太大了') }));
  r.use('*', requireLogin(deps));
  r.use('*', async (c, next) => {
    if (!access.allowed(c.get('userId'))) return apiError(c, 404, 'not_found', '没有这个接口');
    if (!['GET', 'HEAD'].includes(c.req.method)) return requireSession()(c, next);
    await next();
  });
  const etag = (c, fn) => {
    const value = fn();
    const tag = `"${store.version()}"`;
    c.header('etag', tag);
    if (c.req.header('if-none-match') === tag) return c.body(null, 304);
    return c.json(value);
  };
  r.get('/', c => c.json(collab.bootstrap()));
  r.get('/board', c => etag(c, () => service.board(c.req.query())));
  r.get('/tickets/:id', c => etag(c, () => collab.detail(c.req.param('id'))));
  r.get('/tickets', c => c.json(service.list('tickets', { ...c.req.query(), state: 'done' })));
  r.get('/cards', c => c.json(service.list('cards', { ...c.req.query(), state: 'answered' })));
  r.post('/cards/:id/reply', async c => c.json(service.replyCard(c.req.param('id'), await json(c))));
  r.post('/ideas', async c => c.json(service.createIdea(await json(c)), 201));
  r.get('/ideas/:id', c => etag(c, () => collab.ideaDetail(c.req.param('id'))));
  r.get('/ideas', c => c.json(service.list('ideas', c.req.query())));
  r.post('/ideas/:id/action', async c => c.json(service.ideaAction(c.req.param('id'), await json(c))));
  r.get('/files/:fileId', c => {
    const f = collab.files.owner(c.req.param('fileId'));
    return new Response(f.bytes, { headers: { 'content-type': f.type, 'cache-control': 'private', 'x-content-type-options': 'nosniff' } });
  });
  r.get('/lines', c => c.json(collab.listLines(c.req.query())));
  r.post('/read', async c => c.json(collab.read(await json(c))));
  return r;
}

export function adminCollabRoutes(deps) {
  const r = new Hono();
  const access = deps.collab.access;
  r.use('*', bodyLimit({ maxSize: 256 * 1024, onError: c => apiError(c, 413, 'too_large', '请求太大了') }));
  r.use('*', async (c, next) => {
    if (!access.enabled()) return apiError(c, 404, 'not_found', '没有这个接口');
    await next();
  });
  r.use('*', requireLogin(deps));
  r.use('*', requireAdmin());
  r.get('/tokens', c => c.json({ items: access.listTokens(), env: { pm: deps.config.collab?.tokens?.length ?? 0 } }));
  r.post('/tokens', requireSession(), async c => {
    const result = access.mint((await json(c)).label, c.get('userId'));
    c.header('cache-control', 'no-store');
    return c.json(result, 201);
  });
  r.delete('/tokens/:id', requireSession(), c => c.json(access.revoke(Number(c.req.param('id')))));
  return r;
}
