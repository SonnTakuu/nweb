// Immich 长尾（线 2）的接口，业务在 media/immich-tail.mjs。全部要登录；不能用个人访问令牌（和 /api/immich/binding 一样）。
//   GET    /api/immich/sessions                Immich 侧登录设备（Key 带 session.read 才有）→ { state:'ok', items } | { state:'key', missing } | { state:'unbound' }
//   DELETE /api/immich/sessions/:id            撤销一个 Immich 会话（session.delete）
//   GET    /api/immich/sync                    同步状态与日志：来源连接、绑定、实时刷新、备份设备、最近事件
// NWEB 管理员：
//   GET    /api/immich/admin                   { queues, users, libraries }，每块 { state:'ok', items } | { state:'admin' }（需要 Immich 管理员）| { state:'key', missing }
//   PUT    /api/immich/admin/queues/:name      { command: pause | resume | start | rerun }
//   POST   /api/immich/admin/libraries/:id/scan   扫描外部库

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { MediaError } from '../media/service.mjs';
import { mediaAuth } from './media.mjs';
import { requireSession } from './auth.mjs';

export function immichTailRoutes(deps) {
  const { media, tail } = deps;
  const auth = mediaAuth(deps);
  const r = new Hono();
  r.use('*', auth.login);
  r.use('*', requireSession());

  const handle = (fn) => async (c) => {
    try { return await fn(c); } catch (err) {
      if (err instanceof MediaError) return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
      throw err;
    }
  };
  const uid = (c) => c.get('userId');
  // 写操作的结果：成功 {ok:true}；其余转成统一的错误体（前端字典里有 err.c.<code>）。
  const act = (c, res) => {
    if (res.state === 'ok') return c.json({ ok: true });
    if (res.state === 'admin') return apiError(c, 403, 'immich_admin_required', '需要 Immich 管理员');
    if (res.state === 'key') return apiError(c, 403, 'immich_key_insufficient', 'Immich 密钥缺少权限', undefined, { missing: res.missing });
    return apiError(c, 409, res.code ?? 'immich_error', 'Immich 没有执行这个操作');
  };
  const body = async (c) => { const b = await c.req.json().catch(() => null); return b && typeof b === 'object' && !Array.isArray(b) ? b : {}; };

  r.get('/sessions', handle(async (c) => c.json(await tail.sessions.list(uid(c)))));
  r.delete('/sessions/:id', handle(async (c) => {
    return act(c, await tail.sessions.revoke(uid(c), c.req.param('id')));
  }));

  r.get('/sync', handle(async (c) => c.json(await tail.syncStatus(uid(c), {
    backupReports: media.backup ? media.backup.reports(uid(c)) : [], backupDevices: media.backup ? media.backup.listDevices(uid(c)).length : 0,
  }))));

  r.use('/admin', auth.admin);
  r.use('/admin/*', auth.admin);
  r.get('/admin', handle(async (c) => c.json(await tail.admin.overview(uid(c)))));
  r.put('/admin/queues/:name', handle(async (c) => {
    return act(c, await tail.admin.queueCommand(uid(c), c.req.param('name'), (await body(c)).command));
  }));
  r.post('/admin/libraries/:id/scan', handle(async (c) => {
    return act(c, await tail.admin.scanLibrary(uid(c), c.req.param('id')));
  }));
  return r;
}
