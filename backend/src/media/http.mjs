// 媒体路由共用：错误响应、字节代理（图片/原图/视频/HLS）、参数校验。
// 浏览器只看到 /api/... 地址；Emby 地址和令牌永远不出现在响应里。

import { apiError } from '../errors.mjs';
import { MediaError } from './service.mjs';
import { SourceError } from './source.mjs';
import { stripApiKey } from './emby.mjs';

// 路由处理函数外面包一层：MediaError → { error: { code, message } }。
export function handle(fn) {
  return async (c) => {
    try {
      return await fn(c);
    } catch (err) {
      if (err instanceof MediaError) return apiError(c, err.status, err.code, err.message, err.headers, err.extra);
      if (err instanceof SourceError) return apiError(c, 502, 'emby_error', 'Emby 出错了，请稍后再试');
      throw err;
    }
  };
}

// Emby 条目 ID：Emby 4.x 是数字字符串，较早版本/其他来源可能是 32 位十六进制或 GUID。拼进 URL 前先过这个检查。
export const isValidItemId = (id) => typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id);

export function requireItemId(id) {
  if (!isValidItemId(id)) throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
  return id;
}

export function parseLimit(text, def, max) {
  if (text === undefined || text === '') return def;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1) throw new MediaError(400, 'bad_request', '每页条数不对');
  return Math.min(n, max);
}

export function parseBool(text, name) {
  if (text === undefined || text === '') return undefined;
  if (text === 'true' || text === '1') return true;
  if (text === 'false' || text === '0') return false;
  throw new MediaError(400, 'bad_request', `参数 ${name} 只能是 true 或 false`);
}

// 能直接放进浏览器（inline）的类型；其他一律当下载（防止把 Emby 里的 HTML/SVG 当成 NWeb 页面执行）。
const INLINE_TYPES = /^(image\/(jpeg|png|gif|webp|avif|heic|heif|bmp|tiff)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/(vnd\.apple\.mpegurl|x-mpegurl)|text\/vtt|video\/mp2t|text\/x-ssa|font\/(ttf|otf|woff|woff2|collection))$/i;   // text/x-ssa、font/*：SB1 的带样式字幕与字幕字体

const PASS_HEADERS = ['content-length', 'content-range', 'accept-ranges', 'last-modified'];

// 把来源的流式响应转给浏览器。不读进内存。
// opts.etag：用我们自己的 ETag（图片：条目 ID + 尺寸 + 来源的图片 tag）；opts.cache：Cache-Control。
export function proxyResponse(res, { cache = 'private, max-age=300', etag, contentType, vary } = {}) {
  const headers = new Headers();
  const rawType = (contentType ?? res.headers.get('content-type') ?? '').split(';')[0].trim();
  if (INLINE_TYPES.test(rawType)) {
    headers.set('content-type', rawType.toLowerCase() === 'text/x-ssa' ? 'text/x-ssa; charset=utf-8' : rawType);   // ASS 是 UTF-8 文本（Emby 不带 charset）
  } else {
    headers.set('content-type', 'application/octet-stream');
    headers.set('content-disposition', 'attachment');
  }
  for (const h of PASS_HEADERS) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  const upstreamEtag = res.headers.get('etag');
  if (etag) headers.set('etag', etag);
  else if (upstreamEtag) headers.set('etag', upstreamEtag);
  headers.set('cache-control', cache);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', "default-src 'none'; sandbox");
  if (vary) headers.set('vary', vary);
  if (res.status === 304) {
    try { res.body?.cancel(); } catch {}
    return new Response(null, { status: 304, headers });
  }
  return new Response(res.body, { status: res.status === 206 ? 206 : 200, headers });
}

export function requestInfo(c) {
  return {
    headers: {
      range: c.req.header('range'),
      'if-range': c.req.header('if-range'),
    },
    signal: c.req.raw.signal,
  };
}

export const etagMatches = (c, etag) => {
  const inm = c.req.header('if-none-match');
  if (!inm) return false;
  return inm.split(',').map((s) => s.trim().replace(/^W\//, '')).includes(etag);
};

// 图片代理的缓存头：URL 带了来源的图片 tag（v=）就当不可变，缓存一年；没带的 5 分钟。
// 都是 private：图片按用户权限取，不能让中间的代理缓存给别人。
export function imageCacheHeader(v) {
  return v ? 'private, max-age=31536000, immutable' : 'private, max-age=300';
}

export const isValidTag = (v) => v === undefined || v === '' || /^[A-Za-z0-9_-]{1,128}$/.test(v);

// HLS 子路径：只允许 Emby 播放列表里会出现的写法（main.m3u8、hls1/main/0.ts、subtitles 等），不能有 ..。
const HLS_SUB = /^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+){0,4}\.(m3u8|ts|mp4|m4s|aac|vtt|webvtt)$/;
export function isValidHlsPath(p) {
  return typeof p === 'string' && p.length <= 200 && HLS_SUB.test(p) && !p.split('/').some((s) => s === '..' || s === '.');
}

// 播放列表改写：去掉 api_key；绝对地址里的 /videos/{id}/… 改成 NWeb 的前缀；其他绝对地址删掉（不让浏览器直连 Emby）。
// Resolve relative URIs against the upstream list, especially when the master URL is an alias.
export function rewritePlaylist(text, { id, prefix, subPath = 'master.m3u8', playSessionId, relocate }) {
  const fixUri = (uri) => {
    let u;
    const absolute = /^[a-z][a-z0-9+.-]*:/i.test(uri) || uri.startsWith('/');
    try { u = new URL(uri, `http://relative.invalid/videos/${id}/${subPath}`); } catch { return null; }
    const m = u.pathname.match(/\/videos\/([^/]+)\/(.+)$/i);
    if (!m || m[1] !== id || !isValidHlsPath(m[2])) return null;
    const params = new URLSearchParams(stripApiKey(u.search));
    if (playSessionId) params.set('PlaySessionId', playSessionId);
    const search = params.toString();
    const path = absolute || (relocate && subPath.includes('/')) || uri.startsWith('../')
      ? `${prefix}/${m[2]}` : uri.split(/[?#]/)[0];
    return `${path}${search ? `?${search}` : ''}`;
  };
  const out = [];
  for (const line of String(text).split(/\r?\n/)) {
    if (line.startsWith('#')) {
      out.push(line.replace(/URI="([^"]*)"/g, (all, uri) => {
        const f = fixUri(uri);
        return f === null ? 'URI=""' : `URI="${f}"`;
      }));
    } else if (line.trim()) {
      const f = fixUri(line.trim());
      if (f !== null) out.push(f);
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

const MAX_PLAYLIST_BYTES = 2 * 1024 * 1024;

// T-475：把一条 WebVTT 字幕轨放进 HLS 主播放列表（EXT-X-MEDIA TYPE=SUBTITLES），AVPlayer 就能自己画外挂的文字字幕。
// 只处理主播放列表（有 EXT-X-STREAM-INF）；其余原样返回。
export function addSubtitleRendition(text, { uri, name, lang }) {
  const lines = String(text).split(/\r?\n/);
  if (!lines.some((l) => l.startsWith('#EXT-X-STREAM-INF:')) || lines.some((l) => l.startsWith('#EXT-X-MEDIA:') && /TYPE=SUBTITLES/.test(l))) return String(text);
  const q = (s) => String(s ?? '').replace(/["\r\n]/g, ' ').slice(0, 80);
  const lg = /^[A-Za-z]{2,3}(-[A-Za-z0-9]+)*$/.test(lang ?? '') ? `,LANGUAGE="${lang}"` : '';
  const media = `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="nwsub",NAME="${q(name) || 'Subtitles'}"${lg},DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="${uri}"`;
  const out = [];
  let put = false;
  for (const l of lines) {
    if (l.startsWith('#EXT-X-STREAM-INF:')) {
      if (!put) { out.push(media); put = true; }
      out.push(/SUBTITLES=/.test(l) ? l : `${l},SUBTITLES="nwsub"`);
    } else out.push(l);
  }
  return out.join('\n');
}

// HLS 代理：播放列表读进来改写（很小，上限 2 MiB），分片原样流式转发。
export async function proxyHls(res, { id, prefix, subPath, playSessionId, relocate, subtitleTrack }) {
  const type = (res.headers.get('content-type') || '').toLowerCase();
  if (subPath.endsWith('.m3u8') || type.includes('mpegurl')) {
    const reader = res.body?.getReader();
    const chunks = [];
    let size = 0;
    if (reader) {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_PLAYLIST_BYTES) { await reader.cancel(); throw new MediaError(502, 'emby_error', 'Emby 返回的播放列表太大了'); }
        chunks.push(value);
      }
    }
    let text = rewritePlaylist(Buffer.concat(chunks).toString('utf8'), { id, prefix, subPath, playSessionId, relocate });
    if (subtitleTrack) text = addSubtitleRendition(text, subtitleTrack);
    return new Response(text, {
      status: 200,
      headers: {
        'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store',
        'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
      },
    });
  }
  const fmp4 = /\.(mp4|m4s)$/.test(subPath);
  const contentType = fmp4 && !/^(audio|video)\//.test(type) ? (subPath.endsWith('.m4s') ? 'video/iso.segment' : 'video/mp4') : undefined;
  return proxyResponse(res, { cache: 'private, max-age=3600', contentType });
}

// 浏览器能直接放的组合（直通优先）；其他走 HLS。HEVC 只有部分浏览器支持，交给前端用 canPlayType 再判断（返回里带着编码）。
export function isDirectPlayable({ container, videoCodec, audioCodec }) {
  const c = (container || '').toLowerCase().split(',');
  const okContainer = c.some((x) => ['mp4', 'm4v', 'mov'].includes(x));
  const okVideo = ['h264', 'avc', 'avc1'].includes((videoCodec || '').toLowerCase());
  const okAudio = !audioCodec || ['aac', 'mp3', 'opus', 'flac', 'alac'].includes(audioCodec.toLowerCase());
  return okContainer && okVideo && okAudio;
}

// 清晰度档位 → MaxStreamingBitrate。orig = 不限（Emby 自己决定，能直通就不转码）。
export const QUALITIES = Object.freeze({
  orig: { label: 'Original', bitrate: 140_000_000, height: null },
  1080: { label: '1080p', bitrate: 8_000_000, height: 1080 },
  720: { label: '720p', bitrate: 4_000_000, height: 720 },
  480: { label: '480p', bitrate: 1_500_000, height: 480 },
  360: { label: '360p', bitrate: 800_000, height: 360 },
});

// 视频条目的技术信息（时长、分辨率、编码、音轨、字幕），从 MediaSources/MediaStreams 里取。
export function mediaInfo(item) {
  const src = item.sources[0] ?? null;
  const streams = src?.streams?.length ? src.streams : item.streams;
  const video = streams.find((s) => s.type === 'video') ?? null;
  const audios = streams.filter((s) => s.type === 'audio');
  const subs = streams.filter((s) => s.type === 'subtitle');
  const atts = streams.filter((s) => s.type === 'attachment' && isFontAttachment(s));
  const audioDefault = audios.find((a) => a.isDefault) ?? audios[0] ?? null;
  return {
    sourceId: src?.id ?? null,
    container: src?.container ?? item.container ?? null,
    bitrate: src?.bitrate ?? item.bitrate ?? null,
    durationSec: item.durationSec ?? src?.durationSec ?? null,
    w: video?.w ?? item.w ?? null,
    h: video?.h ?? item.h ?? null,
    videoCodec: video?.codec ?? null,
    videoBitDepth: video?.bitDepth ?? null,
    videoTag: video?.codecTag ?? null,
    videoRange: video?.videoRange ?? null,
    dvNoBase: video?.dvNoBase === true,
    audioCodec: audioDefault?.codec ?? null,
    audio: audios.map((a) => ({ index: a.index, title: a.title, lang: a.lang, codec: a.codec, channels: a.channels, isDefault: a.isDefault })),
    // SB1：name＝作者写的轨道名；styled＝ASS/SSA（带样式，网页用 libass 画，见 ASSSUB.md）。
    subtitles: subs.map((s) => ({ index: s.index, title: s.title, name: s.name ?? null, lang: s.lang, codec: s.codec, isDefault: s.isDefault, isExternal: s.isExternal, styled: isStyledCodec(s.codec) })),
    // SB1：字幕用的字体（MKV 附件里是字体的那些）。
    fonts: atts.map((s) => ({ index: s.index, name: s.fileName ?? s.title ?? null, mime: fontMime(s) })),
  };
}

// SB1：带样式的文字字幕（ASS / SSA）。
export function isStyledCodec(codec) {
  return ['ass', 'ssa'].includes(String(codec || '').toLowerCase());
}
// SB1：附件是不是字体（看 MIME，其次看扩展名 / Codec）。只放字体出去，别的附件（封面图等）不给。
const FONT_MIMES = { 'font/ttf': 'font/ttf', 'font/otf': 'font/otf', 'font/sfnt': 'font/ttf', 'font/woff': 'font/woff', 'font/woff2': 'font/woff2',
  'application/x-truetype-font': 'font/ttf', 'application/x-font-ttf': 'font/ttf', 'application/x-font-truetype': 'font/ttf',
  'application/x-font-otf': 'font/otf', 'application/x-font-opentype': 'font/otf', 'application/vnd.ms-opentype': 'font/otf', 'application/font-sfnt': 'font/ttf' };
const FONT_EXT = { ttf: 'font/ttf', ttc: 'font/collection', otf: 'font/otf', otc: 'font/collection', woff: 'font/woff', woff2: 'font/woff2' };
export function fontMime(s) {
  const m = String(s?.mime || '').toLowerCase();
  if (FONT_MIMES[m]) return FONT_MIMES[m];
  const ext = String(s?.fileName || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? String(s?.codec || '').toLowerCase();
  return FONT_EXT[ext] ?? null;
}
export function isFontAttachment(s) { return fontMime(s) !== null; }

// 根据视频的高度给出可选档位（不超过原片）。
export function qualitiesFor(h) {
  const list = [{ id: 'orig', label: QUALITIES.orig.label }];
  for (const id of ['1080', '720', '480', '360']) {
    if (!h || QUALITIES[id].height <= h) list.push({ id, label: QUALITIES[id].label });
  }
  return list;
}
