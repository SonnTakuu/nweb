// RSS、分享页元信息、robots.txt（第四批，02 规格 F46 / F47）。
//
// RSS（0.26.2 server/router/rss/rss.go，已核实）：
//   - 路径 GET /explore/rss.xml（全站）、GET /u/:username/rss.xml（某个用户）；NWeb 用同样的路径（旧的订阅地址不用改）。
//   - 0.26.2：只含 PUBLIC、NORMAL 的 memo（**评论也在里面**——ListMemos 没排除评论），最多 100 条；标题取正文首行（见 render-html.mjs itemTitle）；
//     正文用 goldmark 渲染成 HTML 同时放进 description 和 content:encoded；作者写昵称和**邮箱**；第一个附件做 enclosure；
//     频道标题 / 描述取 GENERAL.customProfile；进程内缓存 1 小时（缓存期间改成私密、删掉的动态还会继续出现在订阅里）、ETag、Last-Modified；
//     用户不存在 404，用户存在但没有公开 memo 也返回（空的）订阅。没有关闭 RSS 的开关。
//   - NWeb：只含公开、未归档的**动态**（不含评论），最多 RSS_MAX_ITEMS 条，排序同公开列表（显示时间倒序）；正文是安全 HTML（render-html.mjs），
//     动态里的图片附件补在正文末尾（绝对地址 /api/public/att/<id>），其他附件写成链接；作者只写显示名（dc:creator），**不写邮箱**；
//     频道标题 = 动态服务的英文名（NWEB_SVC_POSTS，没设就是 NWeb，02 §2d），描述 = customProfile.description；
//     **不做有效期缓存**：每次请求查一次条目的签名（id + updated_ts + 状态 + 作者名），签名没变才复用渲染结果——私密、删除立即从订阅里消失；
//     ETag（按内容 SHA-256）、Last-Modified（条目里最新的 updated_ts）、If-None-Match / If-Modified-Since → 304；Cache-Control: public, max-age=600。
//     用户订阅：用户不存在、停用、或没有公开动态一律 404（和 /api/public/users 一致，不暴露用户名是否存在）。
//     实例设置 nweb.rssEnabled 关掉时两个地址都 404。按来源限速（同公开接口，每分钟 120 次）。
// 分享页元信息：访客直接打开 /<动态服务 slug>/…/~p/<id>（前端的路径模式，app-url.mjs；推送和 RSS 的链接都是这个形状）时，
//   如果这条（或它所属的动态）是公开、未归档的，后端在返回的 index.html 里注入 <title> 和 og:* / twitter:*；
//   不是公开的、不存在的、id 写法不对的：返回和任何其他路径一模一样的 index.html（不泄露存在性）。查库只按 uid 一条主键查询，不缓存元信息（改成私密立即生效）。
// robots.txt：默认「Disallow: /」（家庭站点不希望被收录）；nweb.allowSearchIndexing 打开后只拦接口和账户页面。
//   页面、公开接口、RSS 的 X-Robots-Tag：默认 noindex, nofollow；打开收录后不加。

import { createHash } from 'node:crypto';
import { renderSafeHtml, plainText, itemTitle, escapeXml } from './render-html.mjs';
import { appUrl } from './app-url.mjs';
import { canViewMemo } from './store/acl.mjs';
import { isValidUid } from './store/codec.mjs';
import { EXTERNAL_IMAGE_TYPES } from './routes/posts.mjs';

export const RSS_MAX_ITEMS = 100;
export const RSS_MAX_AGE = 600;
export const NOINDEX = 'noindex, nofollow';
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif'];

const rfc822 = (sec) => new Date(sec * 1000).toUTCString();

export function createFeeds({ store, config }) {
  const origin = config.publicOrigin;
  const siteName = () => config.services?.posts?.en || config.services?.posts?.zh || config.services?.posts?.ja || 'NWeb';
  const postUrl = (uid) => `${origin}${appUrl(config.slugs, 'posts', `latest/~p/${uid}`)}`;
  const robotsHeader = () => (store.nwebInstance.get().allowSearchIndexing ? null : NOINDEX);
  const cache = new Map(); // key → { sig, xml, etag, lastModified }

  function attachmentsHtml(post) {
    const parts = [];
    for (const a of post.attachments) {
      if (a.external) {
        const href = escapeXml(a.external);
        parts.push(EXTERNAL_IMAGE_TYPES.includes(a.type) ? `<p><img src="${href}" alt="${escapeXml(a.filename)}" referrerpolicy="no-referrer"></p>`
          : `<p><a href="${href}" rel="nofollow noopener noreferrer">${escapeXml(a.filename)}</a></p>`);
        continue;
      }
      const url = `${origin}/api/public/att/${a.id}`;
      parts.push(IMAGE_TYPES.includes(a.type) ? `<p><img src="${escapeXml(url)}" alt="${escapeXml(a.filename)}"></p>` : `<p><a href="${escapeXml(url)}">${escapeXml(a.filename)}</a></p>`);
    }
    return parts.join('');
  }

  // → { xml, etag, lastModified（秒，0 = 没有条目）}。filters：{ creator } 或 null。
  function build(key, filters) {
    const page = store.memos.list({ viewer: null, tab: 'public', limit: RSS_MAX_ITEMS, filters });
    const items = page.items;
    const desc = store.instance.general().customProfile?.description ?? '';
    const sig = createHash('sha256').update(JSON.stringify([siteName(), desc, config.defaultLang,
      items.map((p) => [p.id, p._row.updated_ts, p._row.created_ts, p._row.row_status, p._row.visibility, p.author.displayName, p.attachments.map((a) => a.id + a.filename)])])).digest('hex');
    const hit = cache.get(key);
    if (hit && hit.sig === sig) return hit;
    const lastModified = items.reduce((m, p) => Math.max(m, p._row.updated_ts), 0);
    const out = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:atom="http://www.w3.org/2005/Atom">',
      '<channel>',
      `<title>${escapeXml(siteName())}</title>`,
      `<link>${escapeXml(origin)}</link>`,
      `<description>${escapeXml(desc)}</description>`,
      `<language>${escapeXml(config.defaultLang ?? 'en')}</language>`,
      ...(lastModified ? [`<lastBuildDate>${rfc822(lastModified)}</lastBuildDate>`] : []),
    ];
    for (const p of items) {
      const html = renderSafeHtml(p.content, { origin }) + attachmentsHtml(p);
      const link = postUrl(p.id);
      const first = p.attachments[0];
      out.push('<item>',
        `<title>${escapeXml(itemTitle(p.content))}</title>`,
        `<link>${escapeXml(link)}</link>`,
        `<guid isPermaLink="true">${escapeXml(link)}</guid>`,
        `<pubDate>${rfc822(p._row.created_ts)}</pubDate>`,
        ...(p.author.displayName ? [`<dc:creator>${escapeXml(p.author.displayName)}</dc:creator>`] : []),
        `<description>${escapeXml(html)}</description>`,
        `<content:encoded>${escapeXml(html)}</content:encoded>`,
        ...(first ? [`<enclosure url="${escapeXml(first.external ?? `${origin}/api/public/att/${first.id}`)}" length="${first.size || 0}" type="${escapeXml(first.type)}"/>`] : []),
        '</item>');
    }
    out.push('</channel>', '</rss>', '');
    const xml = out.join('\n');
    const entry = { sig, xml, etag: `"${createHash('sha256').update(xml).digest('hex').slice(0, 32)}"`, lastModified };
    cache.set(key, entry);
    if (cache.size > 200) cache.delete(cache.keys().next().value);
    return entry;
  }

  // → null（404）或 { xml, etag, lastModified }。
  function exploreFeed() {
    if (!store.nwebInstance.get().rssEnabled) return null;
    return build('explore', null);
  }
  function userFeed(username) {
    if (!store.nwebInstance.get().rssEnabled) return null;
    const p = typeof username === 'string' && /^[A-Za-z0-9-]{1,32}$/.test(username) ? store.users.findProfile(username) : null;
    if (!p || !store.users.hasPublicPosts(p.id)) return null;
    return build(`user:${p.id}`, { creator: p.id });
  }

  // 分享页元信息：pathname → 要注入的 HTML 片段（<title> + meta），或 null（不注入）。
  // 动态服务的路径名运行中可改（0.6.6），每次按当前 slug 匹配。
  function shareMeta(pathname) {
    const m = new RegExp(`^/${config.slugs?.posts ?? 'posts'}/(?:[^/]+/)*~p/([^/]+)/?$`).exec(pathname);
    if (!m) return null;
    let id;
    try { id = decodeURIComponent(m[1]); } catch { return null; }
    if (!isValidUid(id)) return null;
    const a = store.memos.access(id);
    if (!a || !canViewMemo(a.row, a.parent, null)) return null;
    const root = a.parent ?? a.row;
    const post = store.memos.get(root.uid);
    if (!post) return null;
    const title = itemTitle(post.content);
    const description = plainText(post.content, { max: 200 });
    const img = post.attachments.find((x) => !x.external && IMAGE_TYPES.includes(x.type));
    const image = img ? `${origin}/api/public/att/${img.id}?thumbnail=true` : null;
    const url = postUrl(root.uid);
    const tags = [
      `<title>${escapeXml(title)}</title>`,
      '<meta property="og:type" content="article">',
      `<meta property="og:site_name" content="${escapeXml(siteName())}">`,
      `<meta property="og:title" content="${escapeXml(title)}">`,
      `<meta property="og:description" content="${escapeXml(description)}">`,
      `<meta name="description" content="${escapeXml(description)}">`,
      `<meta property="og:url" content="${escapeXml(url)}">`,
      ...(image ? [`<meta property="og:image" content="${escapeXml(image)}">`] : []),
      `<meta name="twitter:card" content="${image ? 'summary_large_image' : 'summary'}">`,
      `<meta name="twitter:title" content="${escapeXml(title)}">`,
      `<meta name="twitter:description" content="${escapeXml(description)}">`,
      ...(image ? [`<meta name="twitter:image" content="${escapeXml(image)}">`] : []),
      `<link rel="canonical" href="${escapeXml(url)}">`,
    ];
    return tags.join('\n');
  }

  function robotsTxt() {
    if (!store.nwebInstance.get().allowSearchIndexing) return 'User-agent: *\nDisallow: /\n';
    return ['User-agent: *', 'Disallow: /api/', 'Allow: /api/public/', ...['settings', 'admin', 'setup', 'login'].map((p) => `Disallow: /${p}/`), 'Allow: /', ''].join('\n');
  }

  return { exploreFeed, userFeed, shareMeta, robotsTxt, robotsHeader, postUrl };
}
