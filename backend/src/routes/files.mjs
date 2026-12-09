// 附件内容的输出（登录接口 /api/posts/att/:id 和匿名接口 /api/public/att/:id 共用）。
//
// - 权限照 acl.canViewAttachment（挂在动态上 → 跟动态的可见性；没挂上 → 只有上传者；例外：上传者当前的头像图，同实例已登录家人可读缩略图）；没有和看不到都回 404。
// - 支持单段 Range（bytes=a-b、bytes=a-、bytes=-n）：206 + Content-Range；范围不对 416。多段 Range 当作没有 Range，回整个文件。
// - 安全头照 Memos 文件服务（fileserver.go）：nosniff、X-Frame-Options: DENY、CSP default-src 'none'；
//   非图片 / 音视频 / PDF 一律 Content-Disposition: attachment（下载，不在浏览器里打开）；
//   会执行脚本的类型（上传时已拒绝，迁移来的旧数据可能有）改成 application/octet-stream。
// - 缓存：登录接口 private（按用户权限取的，不能让中间代理缓存给别人）；匿名接口 public。
// - 缩略图（第二批，04 说明文档 §9.1 与「第二批」章节）：?thumbnail=true（同 0.26.2；0.6.3 删掉了别名 size=thumb|sm|md、thumb=1）。
//   只有一档（最长边 600）。能生成 → 返回内容协商后的 WebP（显式接受且有原生能力时才是 HEIC），不支持 Range，整份返回；
//   响应头 X-NWeb-Thumbnail: hit（缓存命中）| generated（刚生成）；
//   图片预览失败时不回原文件（避免把 EXIF/GPS 通过预览 URL 泄漏），返回 415 与 X-NWeb-Thumbnail: unavailable；
//   非图片类型仍按原文件规则输出。
//   没要缩略图时不带这两个头。权限和原图完全一样（先查权限再做任何图像处理）。

import { Readable } from 'node:stream';
import { createReadStream } from 'node:fs';
import { canViewAttachment, sameSide } from '../store/acl.mjs';
import { isValidUid } from '../store/codec.mjs';
import { isInlineType } from '../store/filetype.mjs';
import { apiError } from '../errors.mjs';

const UNSAFE = new Set(['text/html', 'text/javascript', 'application/javascript', 'application/x-javascript', 'text/xml',
  'application/xml', 'application/xhtml+xml', 'image/svg+xml']);

export function safeContentType(t) {
  const type = String(t || '').toLowerCase();
  if (!type || UNSAFE.has(type.split(';')[0].trim())) return 'application/octet-stream';
  return type.startsWith('text/') && !type.includes('charset') ? `${type}; charset=utf-8` : type;
}

// 'bytes=0-99' → { start, end } | 'invalid'（416）| null（没有或不支持的写法，回整个文件）
export function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  let start;
  let end;
  if (m[1] === '' && m[2] === '') return null;
  if (m[1] === '') {
    const n = Number(m[2]);
    if (n === 0) return 'invalid';
    start = Math.max(0, size - n);
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return 'invalid';
  return { start, end };
}

const asciiName = (s) => s.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');

// 这次请求要不要缩略图（同 0.26.2：只认 thumbnail=true）。
export function wantsThumbnail(q) {
  return q.thumbnail === 'true';
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; style-src 'unsafe-inline';",
};

export function thumbnailResponse(thumbnail, cacheControl) {
  if (thumbnail.path) {
    return new Response(Readable.toWeb(createReadStream(thumbnail.path)), {
      status: 200,
      headers: {
        'content-type': thumbnail.type, 'content-length': String(thumbnail.size), 'cache-control': cacheControl, 'vary': 'Accept', ...SECURITY_HEADERS,
        'x-nweb-thumbnail': thumbnail.status,
      },
    });
  }
  if (thumbnail.unavailable) {
    return new Response(null, {
      status: 415,
      headers: {
        'content-length': '0',
        'cache-control': 'private, no-store',
        'vary': 'Accept',
        ...SECURITY_HEADERS,
        'x-nweb-thumbnail': 'unavailable',
        'x-nweb-thumbnail-reason': thumbnail.unavailable,
      },
    });
  }
  return null;
}

export async function serveAttachment(c, store, uid, viewer, { cache = 'private, max-age=3600', imaging = null, limit } = {}) {
  const notFound = () => apiError(c, 404, 'not_found', '找不到这个附件，或者你看不到它');
  const att = isValidUid(uid) ? store.attachments.get(uid) : null;
  const memo = att?.memo_id == null ? null : store.memos.getRowById(att.memo_id);
  // 附件挂在评论上时，还要看得到评论所属的动态（04 第二批：评论跟着动态走）。
  const parent = memo ? store.memos.parentRowOf(memo.id) : null;
  // T-369：没挂在动态上的附件，若是上传者当前的头像图，同一实例已登录的家人可读它的缩略图（原图和其他附件不变）。
  const avatarThumb = Boolean(att && !memo && viewer && wantsThumbnail(c.req.query()) && sameSide(viewer, att.creator_id)
    && store.memberProfiles.hasAvatar(att.creator_id, att.uid));
  const visible = att && (avatarThumb || (memo ? store.coedit.canViewMemo(memo, parent, viewer) : canViewAttachment(att, memo, viewer, parent)));
  const limited = limit?.(c, visible ? safeContentType(att.type) : null);
  if (limited) return limited;
  if (!visible) return notFound();

  // 视频响应不能留在公开缓存里：动态改成私密或归档后，旧的公开视频 URL
  // 不应继续从浏览器/代理缓存播放。普通公开图片仍沿用 public 缓存契约。
  const isVideo = String(att.type ?? '').toLowerCase().startsWith('video/');
  const cacheControl = isVideo || (parent ?? memo)?.visibility === 'PRIVATE' ? 'private, no-store' : cache;
  const thumbHeaders = {};
  if (wantsThumbnail(c.req.query())) {
    const t = imaging ? await imaging.thumbnail(att, store.attachments.source(att), { accept: c.req.header('accept') ?? '' }) : { unavailable: 'sharp_unavailable' };
    const response = thumbnailResponse(t, cacheControl);
    if (response) return response;
    thumbHeaders['x-nweb-thumbnail'] = 'original';
    thumbHeaders['x-nweb-thumbnail-reason'] = t.fallback;
  }

  const file = store.attachments.open(att);
  if (!file) return notFound();

  const type = safeContentType(att.type);
  const headers = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': cacheControl,
    ...SECURITY_HEADERS,
    ...thumbHeaders,
  };
  if (!isInlineType(type)) {
    headers['content-disposition'] = `attachment; filename="${asciiName(att.filename)}"; filename*=UTF-8''${encodeURIComponent(att.filename)}`;
  }
  const range = parseRange(c.req.header('range'), file.size);
  if (range === 'invalid') {
    return new Response(null, { status: 416, headers: { ...headers, 'content-range': `bytes */${file.size}` } });
  }
  const { start, end } = range ?? { start: 0, end: file.size - 1 };
  const length = file.size === 0 ? 0 : end - start + 1;
  const body = length === 0 ? null : file.read(start, end);
  headers['content-length'] = String(length);
  if (range) headers['content-range'] = `bytes ${start}-${end}/${file.size}`;
  const webBody = body === null ? null : Buffer.isBuffer(body) ? body : Readable.toWeb(body);
  return new Response(webBody, { status: range ? 206 : 200, headers });
}
