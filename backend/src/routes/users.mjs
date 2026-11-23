// 用户主页的资料（第三批，02 规格 F43；0.26.2 GetUser 支持 users/{id} 和 users/{username}）：
//   GET /api/users/:idOrUsername          登录 → { user: { id, username, displayName, avatarUrl, description } }（停用 / 不存在 404 user_not_found）
//   GET /api/public/users/:username       匿名 → { user: { displayName, avatarUrl, description } }（只给有公开动态的用户，其他一律 404，免得被枚举；
//                                          挂在 routes/public.mjs 里，走同一个限速）
// 这个用户的动态：GET /api/posts?creator=<id>（看别人时只有 workspace / public）；统计：GET /api/posts/stats?user=<id|用户名>。
// 邮箱不给别人看（只在本人的 /api/auth/profile 里）。这里不写 SQL。

import { Hono } from 'hono';
import { AppError } from '../errors.mjs';
import { requireLogin } from './auth.mjs';

const notFound = () => new AppError(404, 'user_not_found', '没有这个用户');

export function userRoutes({ store, sessions }) {
  const r = new Hono();
  // 只挂 GET（不用 r.use('*')）：POST /api/users 等不存在的接口照常 404（没有公开的建用户接口，§4.1-5 的反例测试）。
  r.get('/:id', requireLogin({ sessions }), (c) => {
    const p = store.users.findProfile(c.req.param('id'));
    if (!p) throw notFound();
    return c.json({ user: { id: p.id, username: p.username, displayName: p.displayName, avatarUrl: p.avatarUrl, description: p.description } });
  });
  return r;
}

export function publicUserView(store, username) {
  const p = /^[A-Za-z0-9-]{1,32}$/.test(username) ? store.users.findProfile(username) : null;
  if (!p || !store.users.hasPublicPosts(p.id)) throw notFound();
  return { user: { displayName: p.displayName, avatarUrl: p.avatarUrl, description: p.description } };
}
