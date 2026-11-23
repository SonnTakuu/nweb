// 个人访问令牌的管理（第四批，规则见 src/pat.mjs）。只认浏览器会话（令牌不能管令牌），只能管自己的：
//   GET    /api/tokens          → { items: Token[], limits: { max, expiryDays, scopes } }
//   POST   /api/tokens          {name, expiresInDays: 7|30|90|180|365|null, scopes: [...]} → 201 { token: Token, secret: 'nweb_pat_…' }
//                               （secret 只在这一次返回，之后谁也拿不到）
//   DELETE /api/tokens/:id      → { ok: true }（撤销，立即失效）
// Token = { id, name, scopes, legacy, createdAt, expiresAt|null, expired, lastUsedAt|null, lastUsedAddr|null（/24 或 /48 前缀） }
//   legacy：迁移来的 0.26.2 令牌（没有范围记录，按 posts:write 处理）。

import { Hono } from 'hono';
import { requireLogin, requireSession } from './auth.mjs';
import { PAT_EXPIRY_DAYS, PAT_SCOPES, MAX_TOKENS_PER_USER } from '../pat.mjs';

export function tokenRoutes({ sessions }) {
  const r = new Hono();
  const pat = sessions.pat;
  r.use('*', requireLogin({ sessions }));
  r.use('*', requireSession());
  r.get('/', (c) => c.json({
    items: pat.list(c.get('userId')),
    limits: { max: MAX_TOKENS_PER_USER, expiryDays: [...PAT_EXPIRY_DAYS, null], scopes: PAT_SCOPES.filter((s) => s !== 'admin' || (pat.allowAdminScope && c.get('viewer').isAdmin)) },
  }));
  r.post('/', async (c) => {
    const body = await c.req.json().catch(() => null);
    const v = c.get('viewer');
    return c.json(pat.create(v.userId, body, { isAdmin: v.isAdmin }), 201);
  });
  r.delete('/:id', (c) => {
    pat.revoke(c.get('userId'), c.req.param('id'));
    return c.json({ ok: true });
  });
  return r;
}
