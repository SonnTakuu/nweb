// 不在 /api 下的几个公开地址（第四批，规则见 src/feeds.mjs）：
//   GET /explore/rss.xml          全站公开动态的 RSS（路径同 0.26.2）
//   GET /u/:username/rss.xml      某个用户公开动态的 RSS（路径同 0.26.2；用户不存在 / 停用 / 没有公开动态 → 404）
//   GET /robots.txt               默认 Disallow: /；实例设置 nweb.allowSearchIndexing 打开后只拦接口和账户页面
//   GET /memos/:uid               0.26.2 的分享链接（<origin>/memos/<uid>）→ 302 到 NWeb 的动态页面 /<动态 slug>/latest/~p/<uid>
//                                 （不查库、不判断存在与否：前端打开后照常按可见性显示，不泄露存在性）
//   GET /m/:uid                   0.6.4：Memos 0.22–0.24 的分享链接（<origin>/m/<uid>），行为与 /memos/:uid 完全一致
//                                 （给以后从 Memos 迁入的数据里的外部旧链接用；同一个处理函数）
// 都要挂在静态页面的回退之前（server.mjs）。RSS 按来源限速（每分钟 120 次）。

import { Hono } from 'hono';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { appUrl } from '../app-url.mjs';
import { isValidUid } from '../store/codec.mjs';
import { RSS_MAX_AGE } from '../feeds.mjs';
import { PUBLIC_LIMIT_PER_MIN } from './public.mjs';

export function feedRoutes({ feeds, config, now }) {
  const r = new Hono();
  const limiter = createLimiter({ max: PUBLIC_LIMIT_PER_MIN, windowMs: 60_000, now });
  const text = (status, body, extra = {}) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'x-content-type-options': 'nosniff', ...extra } });

  function serveFeed(c, feed) {
    if (config.features?.posts === false) return text(404, 'Not Found\n');
    const key = clientAddr(c, config.trustProxy);
    const wait = limiter.blocked(key);
    if (wait) return text(429, 'Too Many Requests\n', { 'retry-after': String(Math.ceil(wait / 1000)) });
    limiter.hit(key);
    const f = feed();
    const robots = feeds.robotsHeader();
    if (!f) return text(404, 'Not Found\n', { 'cache-control': 'no-store', ...(robots ? { 'x-robots-tag': robots } : {}) });
    const headers = {
      'content-type': 'application/rss+xml; charset=utf-8', 'cache-control': `public, max-age=${RSS_MAX_AGE}`, etag: f.etag,
      'x-content-type-options': 'nosniff', ...(f.lastModified ? { 'last-modified': new Date(f.lastModified * 1000).toUTCString() } : {}),
      ...(robots ? { 'x-robots-tag': robots } : {}),
    };
    const inm = c.req.header('if-none-match');
    if (inm && inm.split(',').map((s) => s.trim().replace(/^W\//, '')).includes(f.etag)) return new Response(null, { status: 304, headers });
    const ims = Date.parse(c.req.header('if-modified-since') ?? '');
    if (!inm && f.lastModified && Number.isFinite(ims) && Math.floor(ims / 1000) >= f.lastModified) return new Response(null, { status: 304, headers });
    return new Response(c.req.method === 'HEAD' ? null : f.xml, { status: 200, headers });
  }

  r.get('/explore/rss.xml', (c) => serveFeed(c, () => feeds.exploreFeed()));
  r.get('/u/:username/rss.xml', (c) => serveFeed(c, () => feeds.userFeed(c.req.param('username'))));
  r.get('/robots.txt', () => text(200, feeds.robotsTxt(), { 'cache-control': 'public, max-age=3600' }));
  const shareLink = (c) => {
    const uid = c.req.param('uid');
    if (config.features?.posts === false || !isValidUid(uid)) return text(404, 'Not Found\n');
    return c.redirect(appUrl(config.slugs, 'posts', `latest/~p/${uid}`), 302);
  };
  r.get('/memos/:uid', shareLink);
  r.get('/m/:uid', shareLink);
  return r;
}
