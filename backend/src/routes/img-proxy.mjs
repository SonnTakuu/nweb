// 动态正文里外部图片的代理（0.4.0）。规则与防护写在 src/img-proxy.mjs 文件头。
//   GET /api/posts/img?u=<https 地址>  → 图片字节（200）
//     只给登录用户（0.5.0 起协调者定：对访客关闭，未登录一律 401 unauthenticated；停用的账号会话失效，同样 401）。
//     401 unauthenticated；400 bad_request（没有 u）/ img_blocked（不是公网 https 地址、端口不是 443、带用户名密码、重定向到不允许的地址）；
//     413 img_too_large；415 img_not_image（不是 jpeg/png/gif/webp/avif，或类型对不上，或 SVG）；
//     429 rate_limited；502 img_upstream（解析失败、连不上、对方不是 200、重定向超过 3 次）；503 img_busy；504 img_timeout；
//     NWEB_IMG_PROXY=off 时 404 not_found。
// 挂在 /api/posts/img（server.mjs 里在 /api/posts 前面）。这里不写 SQL。

import { Hono } from 'hono';
import { apiError } from '../errors.mjs';
import { requireLogin } from './auth.mjs';

const SECURITY_HEADERS = Object.freeze({
  'content-security-policy': "sandbox; default-src 'none'",
  'x-content-type-options': 'nosniff',
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
});

export function imgProxyRoutes(deps) {
  const { imgProxy } = deps;
  const r = new Hono();
  r.use('*', async (c, next) => {
    if (!imgProxy?.enabled) return apiError(c, 404, 'not_found', '没有这个接口');
    await next();
  });
  r.use('*', requireLogin(deps));

  r.get('/', async (c) => {
    const u = c.req.query('u');
    if (!u) return apiError(c, 400, 'bad_request', '缺少图片地址 u');
    const { type, length, body } = await imgProxy.fetchImage(u, { userId: c.get('userId') });
    const headers = {
      ...SECURITY_HEADERS,
      'content-type': type,
      'content-disposition': 'inline',
      'cache-control': 'private, max-age=86400',
    };
    if (length !== null) headers['content-length'] = String(length);
    return new Response(body, { status: 200, headers });
  });

  r.all('*', (c) => apiError(c, 404, 'not_found', '没有这个接口'));
  return r;
}
