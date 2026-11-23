// 上传文件的类型判定与文件名净化（纯函数）。
//
// 类型：以文件内容为准（嗅探文件头），浏览器给的 Content-Type 和扩展名只作参考。
//   - 嗅探出图片 / 视频 / 音频 / PDF：用嗅探出的类型；浏览器声称的大类（image/video/audio）和内容对不上就拒绝。
//   - 嗅探出 ZIP：按扩展名认作 docx/xlsx/pptx/zip。
//   - 嗅探不出：只有声称是纯文本类（txt/csv/md）、内容是合法 UTF-8 且没有 NUL 才收，类型写 text/plain 等。
//   - 其他一律拒绝（白名单之外，包括 HTML、SVG、JS、XML 这些能在浏览器里执行脚本的类型）。
// 文件名：取最后一段（去掉路径），去控制字符，首尾的空格和点去掉，最长 200 字节，保证能通过 Memos 的 validateFilename
//   （filepath.IsLocal、不含 / 和 \、首尾不是空格或点）。

const ascii = (b, off, s) => b.length >= off + s.length && [...s].every((ch, i) => b[off + i] === ch.charCodeAt(0));

// 返回嗅探出的 MIME 类型，认不出返回 null。
export function sniff(b) {
  if (!b || b.length < 2) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (ascii(b, 0, '\x89PNG\r\n\x1a\n')) return 'image/png';
  if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) return 'image/gif';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) return 'image/webp';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return 'audio/wav';
  if (ascii(b, 0, 'BM') && b.length >= 14) return 'image/bmp';
  if (ascii(b, 4, 'ftyp') && b.length >= 12) {
    const brand = String.fromCharCode(...b.subarray(8, 12));
    if (['heic', 'heix', 'hevc', 'hevx'].includes(brand)) return 'image/heic';
    if (['mif1', 'msf1', 'heim', 'heis'].includes(brand)) return 'image/heif';
    if (['avif', 'avis'].includes(brand)) return 'image/avif';
    if (brand === 'qt  ') return 'video/quicktime';
    if (brand === 'M4A ' || brand === 'M4B ') return 'audio/mp4';
    if (brand.startsWith('3g')) return 'video/3gpp';
    return 'video/mp4'; // isom、mp41、mp42、avc1、dash、M4V ……
  }
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const head = Buffer.from(b.subarray(0, 64)).toString('latin1');
    return head.includes('webm') ? 'video/webm' : 'video/x-matroska';
  }
  if (ascii(b, 0, 'OggS')) return 'audio/ogg';
  if (ascii(b, 0, 'fLaC')) return 'audio/flac';
  if (ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return 'audio/mpeg';
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return 'audio/aac';
  if (ascii(b, 0, '%PDF-')) return 'application/pdf';
  if (ascii(b, 0, 'PK\x03\x04')) return 'application/zip';
  return null;
}

const ZIP_BY_EXT = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  zip: 'application/zip',
};
const TEXT_BY_EXT = { txt: 'text/plain', text: 'text/plain', log: 'text/plain', csv: 'text/csv', md: 'text/markdown', markdown: 'text/markdown' };
const TEXT_TYPES = new Set(['text/plain', 'text/csv', 'text/markdown']);

export const ALLOWED_TYPES = Object.freeze(new Set([
  'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/bmp', 'image/heic', 'image/heif', 'image/avif',
  'video/mp4', 'video/quicktime', 'video/webm', 'video/x-matroska', 'video/3gpp',
  'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/flac', 'audio/webm',
  'application/pdf', ...Object.values(ZIP_BY_EXT), ...TEXT_TYPES,
]));

const extOf = (name) => {
  const m = /\.([A-Za-z0-9]{1,10})$/.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
};
const major = (t) => String(t || '').split('/')[0].toLowerCase();

function isUtf8Text(b) {
  if (b.includes(0)) return false;
  try { new TextDecoder('utf-8', { fatal: true }).decode(b); return true; } catch { return false; }
}

// → 最终存库的 MIME 类型；不接受时返回 null。
export function decideType({ claimed, filename, bytes }) {
  const c = String(claimed || '').split(';')[0].trim().toLowerCase();
  const ext = extOf(filename);
  let t = sniff(bytes);
  if (t === 'application/zip') t = ZIP_BY_EXT[ext] ?? 'application/zip';
  // webm 既可能是视频也可能是音频：浏览器说是音频就按音频
  if (t === 'video/webm' && c === 'audio/webm') t = 'audio/webm';
  if (t) {
    const cm = major(c);
    if (['image', 'video', 'audio'].includes(cm) && cm !== major(t)) return null; // 声称是图片，内容却不是
    return ALLOWED_TYPES.has(t) ? t : null;
  }
  const textType = TEXT_TYPES.has(c) ? c : TEXT_BY_EXT[ext];
  if (textType && isUtf8Text(bytes)) return textType;
  return null;
}

const DEFAULT_EXT = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif',
  'image/bmp': 'bmp', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'application/pdf': 'pdf',
  'text/plain': 'txt',
};

const MAX_FILENAME_BYTES = 200;

export function sanitizeFilename(name, type) {
  let s = String(name ?? '').normalize('NFC');
  s = s.split(/[/\\]/).pop();
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[<>:"|?*]/g, '_');
  s = s.replace(/^[\s.]+|[\s.]+$/g, '');
  if (Buffer.byteLength(s) > MAX_FILENAME_BYTES) {
    const ext = extOf(s);
    let base = ext ? s.slice(0, -(ext.length + 1)) : s;
    while (Buffer.byteLength(base) > MAX_FILENAME_BYTES - ext.length - 1) base = [...base].slice(0, -1).join('');
    s = (ext ? `${base}.${ext}` : base).replace(/[\s.]+$/g, '');
  }
  if (!s || s === '..') s = `file.${DEFAULT_EXT[type] ?? 'bin'}`;
  return s;
}

// Memos 的 validateFilename（给迁移来的旧数据和单测用）。
export function isValidStoredFilename(name) {
  if (typeof name !== 'string' || !name || /[/\\\u0000]/.test(name) || name === '..') return false;
  return !/^[ .]|[ .]$/.test(name);
}

// 浏览器里直接打开会不会执行脚本：这些类型以外的、非媒体的一律按下载（Content-Disposition: attachment）。
export const isInlineType = (t) => /^(image|video|audio)\//.test(t) || t === 'application/pdf';
