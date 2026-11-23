// 视频链接、时间点、文件名这些小东西（纯函数）。写法定在 10-视频与嵌入-接口契约.md §0.1。
//   普通链接  /<视频服务 slug>/~watch/<条目ID>?t=<整数秒>
//   视频卡    同上再加 &card=1（独占一行；前端画成可播放的卡片，播放权限跟动态走）
// 认链接时只看 /~watch/<ID>，不看前面的 slug（管理员改了路径名，旧动态里的卡仍然有效）。

import { appUrl } from '../app-url.mjs';

export const ITEM_ID = /^[A-Za-z0-9-]{1,64}$/;

// 12:34 / 0:07 / 1:02:03
export function fmtTime(secs) {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function watchUrl(slugs, itemId, { t, card = false } = {}) {
  const q = [];
  if (Number.isFinite(t) && t > 0) q.push(`t=${Math.floor(t)}`);
  if (card) q.push('card=1');
  return `${appUrl(slugs, 'videos', `~watch/${itemId}`).replace(/\/$/, '')}${q.length ? `?${q.join('&')}` : ''}`;
}

// Markdown 链接文字里不能有方括号和换行。
const linkText = (text) => String(text).replace(/[\[\]\r\n]/g, ' ').replace(/\s+/g, ' ').trim() || 'video';
export const mdLink = (text, url) => `[${linkText(text)}](${url})`;

// 正文里所有指向视频的 Markdown 链接：[{ itemId, startSec, card, text }]（按出现顺序）。
const LINK_RE = /\[([^\]\n]*)\]\(([^)\s]*\/~watch\/([A-Za-z0-9-]{1,64})(?:\?([^)\s#]*))?(?:#[^)\s]*)?)\)/g;
export function parseVideoLinks(content) {
  const out = [];
  for (const m of String(content ?? '').matchAll(LINK_RE)) {
    const q = new URLSearchParams(m[4] ?? '');
    const t = Number(q.get('t'));
    out.push({ itemId: m[3], startSec: Number.isFinite(t) && t > 0 ? Math.floor(t) : 0, card: q.get('card') === '1', text: m[1] });
  }
  return out;
}
// 只要视频卡，同一条目只留第一次出现的。
export function parseCards(content) {
  const seen = new Set();
  return parseVideoLinks(content).filter((l) => l.card && !seen.has(l.itemId) && seen.add(l.itemId));
}

// 条目的显示名：剧集是「剧名 S01E12」，其余是条目名。
export function sourceTitle(item) {
  if (item.kind === 'episode' && item.series?.name) {
    const s = item.series.season, e = item.series.episode;
    const code = Number.isInteger(s) && Number.isInteger(e) ? ` S${String(s).padStart(2, '0')}E${String(e).padStart(2, '0')}` : '';
    return `${item.series.name}${code}`.trim() || item.name;
  }
  return item.name || 'video';
}

// 「;」搜索的 q → { text, season, episode, startSec }。时间点 [12:34] / [1:02:03] / [754]（全角括号冒号也认）；季集 s01e12 / 1x12。
export function parseEmbedQuery(q) {
  let text = String(q ?? '').normalize('NFKC');
  let startSec = null, season = null, episode = null;
  text = text.replace(/\[\s*(?:(\d{1,3}):)?(\d{1,5})(?::(\d{1,2}))?\s*\]/, (all, a, b, c) => {
    const parts = [a, b, c].filter((x) => x !== undefined).map(Number);
    startSec = parts.reduce((acc, n) => acc * 60 + n, 0);
    return ' ';
  });
  text = text.replace(/(?:^|\s)s(\d{1,3})\s*e(\d{1,4})(?=\s|$)|(?:^|\s)(\d{1,3})x(\d{1,4})(?=\s|$)/i, (all, s1, e1, s2, e2) => {
    season = Number(s1 ?? s2); episode = Number(e1 ?? e2);
    return ' ';
  });
  return { text: text.replace(/\s+/g, ' ').trim(), season, episode, startSec };
}

// 文件名：去掉文件系统不允许的字符（: 等换成 -），不以点或空格开头结尾，最长 maxLen 个字符。
export function safeFileBase(name, maxLen = 120) {
  const s = String(name).normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, '-').replace(/\s+/g, ' ').replace(/^[.\s]+|[.\s]+$/g, '');
  return [...s].slice(0, maxLen).join('').replace(/[.\s]+$/g, '') || 'video';
}

export const VIDEO_EXTS = Object.freeze(['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'ts', 'm2ts', 'mpg', 'mpeg', 'wmv', 'flv', '3gp']);
export function extOf(fileName) {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(String(fileName));
  return m ? m[1].toLowerCase() : '';
}
