// Emby BIF 进度缩略图：把一次 index.bif 响应拆成清单和 JPEG 帧。
// BIF v0 的 64 字节头后面是 little-endian 的 { timestamp, offset } 索引，
// 末项的时间戳为 0xffffffff，偏移指向最后一帧的结尾。

import { createHash } from 'node:crypto';

export const TRICKPLAY_WIDTH = 320;
export const TRICKPLAY_CACHE_MAX = 512;
export const TRICKPLAY_CACHE_TTL_MS = 10 * 60_000;
export const TRICKPLAY_MAX_BIF_BYTES = 32 * 1024 * 1024;
export const TRICKPLAY_CACHE_MAX_BYTES = 64 * 1024 * 1024;

const HEADER_BYTES = 64;
const INDEX_BYTES = 8;
const MAX_FRAMES = 10_000;
const MAGIC = [0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a];

export class BifFormatError extends Error {
  constructor(message = 'invalid bif') {
    super(message);
    this.name = 'BifFormatError';
  }
}

function bytesOf(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  throw new BifFormatError('BIF body is not bytes');
}

function u32(bytes, offset) {
  return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
}

export function jpegSize(bytes) {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let p = 2;
  while (p + 3 < bytes.length) {
    if (bytes[p] !== 0xff) { p++; continue; }
    while (p < bytes.length && bytes[p] === 0xff) p++;
    if (p >= bytes.length) break;
    const marker = bytes[p++];
    if (marker === 0xd8 || marker === 0xd9) continue;
    if (marker === 0xda) break; // scan data follows; no more dimensions
    if (p + 1 >= bytes.length) break;
    const length = (bytes[p] << 8) | bytes[p + 1];
    if (length < 2 || p + length > bytes.length) break;
    const sof = (marker >= 0xc0 && marker <= 0xc3) || (marker >= 0xc5 && marker <= 0xc7)
      || (marker >= 0xc9 && marker <= 0xcb) || (marker >= 0xcd && marker <= 0xcf);
    if (sof && length >= 7) return { width: (bytes[p + 5] << 8) | bytes[p + 6], height: (bytes[p + 3] << 8) | bytes[p + 4] };
    p += length;
  }
  return null;
}

function imageSize(bytes) {
  const jpeg = jpegSize(bytes);
  if (!jpeg || bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) throw new BifFormatError('BIF frame is not JPEG');
  return jpeg;
}

const emptyTrickplay = ({ width = null, height = null, intervalSeconds = null } = {}) => ({
  available: false, intervalSeconds, count: 0, width, height, frames: [], etag: null,
});

export { emptyTrickplay };

export function parseBif(input, { fallbackWidth = null, fallbackHeight = null } = {}) {
  const bytes = bytesOf(input);
  if (bytes.length > TRICKPLAY_MAX_BIF_BYTES || bytes.length < HEADER_BYTES + INDEX_BYTES) throw new BifFormatError('BIF size is invalid');
  if (!MAGIC.every((value, i) => bytes[i] === value)) throw new BifFormatError('BIF magic is invalid');
  const version = u32(bytes, 8);
  if (version !== 0) throw new BifFormatError('BIF version is unsupported');
  const count = u32(bytes, 12);
  const intervalMs = u32(bytes, 16) || 1000;
  if (count > MAX_FRAMES) throw new BifFormatError('BIF has too many frames');

  const entryCount = count + 1;
  if (bytes.length < HEADER_BYTES + entryCount * INDEX_BYTES) throw new BifFormatError('BIF index is truncated');
  const entries = [];
  for (let i = 0; i < entryCount; i++) {
    const at = HEADER_BYTES + i * INDEX_BYTES;
    entries.push({ timestamp: u32(bytes, at), offset: u32(bytes, at + 4) });
  }
  const dataStart = HEADER_BYTES + entryCount * INDEX_BYTES;

  const frames = [];
  for (let i = 0; i < count; i++) {
    const current = entries[i];
    const next = entries[i + 1];
    const start = current.offset;
    const end = next.offset;
    if (start < dataStart || start >= end || end > bytes.length) throw new BifFormatError('BIF frame offset is invalid');
    const frameBytes = bytes.subarray(start, end);
    imageSize(frameBytes);
    frames.push({ index: i, timestampMs: intervalMs * current.timestamp, bytes: frameBytes });
  }

  const dimensions = frames.length ? imageSize(frames[0].bytes) : null;
  const intervalSeconds = intervalMs > 0 ? intervalMs / 1000 : null;
  const etag = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
  return {
    available: frames.length > 0,
    intervalSeconds,
    count: frames.length,
    width: dimensions?.width ?? fallbackWidth,
    height: dimensions?.height ?? fallbackHeight,
    frames,
    etag,
    cacheBytes: bytes.byteLength,
  };
}
