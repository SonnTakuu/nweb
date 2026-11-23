// 语音时长：按容器嗅探，从头部信息尽力解析（纯 JS，不解码音频；0.5.0，05-聊天.md §18.6）。
//
// 支持：
//   WAV  RIFF/WAVE：fmt 块的 byteRate + data 块的大小（data 大小是 0 或 0xFFFFFFFF 的流式写法时按文件剩余长度算）。
//   MP3  跳过 ID3v2；第一帧的帧头（MPEG-1/2/2.5 Layer III）：有 Xing / Info / VBRI 头时用总帧数，否则按 CBR 用（文件长 − 音频起点）÷ 码率。
//   Ogg  最后一页的 granule position；Opus（OpusHead）按 48 kHz 并扣掉 pre-skip，Vorbis 按标识头里的采样率。
//   MP4  moov/mvhd 的 timescale + duration（version 0 / 1）；mvhd 的 duration 为 0（分片 MP4）时看 mvex/mehd。
//   WebM Segment/Info 的 Duration（float，单位是 TimecodeScale，默认 1 ms）。MediaRecorder 录的 WebM 常常没有 Duration → 解析不了。
// 解析不出（格式认不出、字段缺失、值不合理）→ null；调用方就要求客户端给时长。结果是毫秒（整数）。
// 防御：只在给定字节里读，所有偏移越界即放弃；循环有上限。

const MAX_MS = 24 * 3600_000;
const ok = (ms) => (Number.isFinite(ms) && ms > 0 && ms < MAX_MS ? Math.round(ms) : null);
const ascii = (b, off, s) => off >= 0 && b.length >= off + s.length && [...s].every((ch, i) => b[off + i] === ch.charCodeAt(0));

function wav(b) {
  if (!ascii(b, 0, 'RIFF') || !ascii(b, 8, 'WAVE')) return null;
  let o = 12;
  let byteRate = 0;
  for (let guard = 0; o + 8 <= b.length && guard < 1000; guard++) {
    const id = b.toString('latin1', o, o + 4);
    const size = b.readUInt32LE(o + 4);
    if (id === 'fmt ' && o + 8 + 12 <= b.length) byteRate = b.readUInt32LE(o + 8 + 8);
    if (id === 'data') {
      if (!byteRate) return null;
      const len = size === 0 || size === 0xffffffff ? b.length - (o + 8) : Math.min(size, b.length - (o + 8));
      return ok((len / byteRate) * 1000);
    }
    o += 8 + size + (size & 1);
  }
  return null;
}

const MP3_BITRATES = {
  // [版本 1][layer III]、[版本 2/2.5][layer III]（kbit/s）
  1: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0],
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0],
};
const MP3_RATES = { 3: [44100, 48000, 32000], 2: [22050, 24000, 16000], 0: [11025, 12000, 8000] };
function mp3(b) {
  let o = 0;
  if (ascii(b, 0, 'ID3') && b.length >= 10) o = 10 + ((b[6] & 0x7f) << 21 | (b[7] & 0x7f) << 14 | (b[8] & 0x7f) << 7 | (b[9] & 0x7f)) + (b[5] & 0x10 ? 10 : 0);
  for (let guard = 0; o + 4 <= b.length && guard < 64 * 1024; o++, guard++) {
    if (b[o] !== 0xff || (b[o + 1] & 0xe0) !== 0xe0) continue;
    const ver = (b[o + 1] >> 3) & 3; // 3 = MPEG-1, 2 = MPEG-2, 0 = MPEG-2.5
    const layer = (b[o + 1] >> 1) & 3; // 1 = Layer III
    const bi = b[o + 2] >> 4;
    const ri = (b[o + 2] >> 2) & 3;
    if (ver === 1 || layer !== 1 || bi === 0 || bi === 15 || ri === 3) continue;
    const rate = MP3_RATES[ver][ri];
    const kbps = MP3_BITRATES[ver === 3 ? 1 : 2][bi];
    const spf = ver === 3 ? 1152 : 576;
    const mono = (b[o + 3] >> 6) === 3;
    // Xing / Info：在边信息之后
    const side = ver === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17);
    const x = o + 4 + side;
    if ((ascii(b, x, 'Xing') || ascii(b, x, 'Info')) && x + 12 <= b.length && (b.readUInt32BE(x + 4) & 1)) {
      return ok((b.readUInt32BE(x + 8) * spf / rate) * 1000);
    }
    if (ascii(b, o + 36, 'VBRI') && o + 36 + 18 <= b.length) return ok((b.readUInt32BE(o + 36 + 14) * spf / rate) * 1000);
    return ok(((b.length - o) * 8 / (kbps * 1000)) * 1000);
  }
  return null;
}

function ogg(b) {
  if (!ascii(b, 0, 'OggS') || b.length < 28) return null;
  // 第一页里的第一个包：OpusHead 或 \x01vorbis
  const segs = b[26];
  const body = 27 + segs;
  let rate = 0;
  let preSkip = 0;
  if (ascii(b, body, 'OpusHead') && body + 12 <= b.length) { rate = 48000; preSkip = b.readUInt16LE(body + 10); }
  else if (b[body] === 1 && ascii(b, body + 1, 'vorbis') && body + 16 <= b.length) rate = b.readUInt32LE(body + 12);
  if (!rate) return null;
  // 从后往前找最后一页（OggS）的 granule position。
  for (let o = b.length - 27; o >= 0 && b.length - o < 256 * 1024; o--) {
    if (b[o] !== 0x4f || !ascii(b, o, 'OggS') || b[o + 4] !== 0) continue;
    const lo = b.readUInt32LE(o + 6);
    const hi = b.readUInt32LE(o + 10);
    if (hi === 0xffffffff && lo === 0xffffffff) continue; // -1：这一页没有结束的包
    const granule = hi * 2 ** 32 + lo;
    return ok(((granule - preSkip) / rate) * 1000);
  }
  return null;
}

function mp4(b) {
  if (!ascii(b, 4, 'ftyp')) return null;
  const u32 = (o) => b.readUInt32BE(o);
  let found = null;
  const walk = (start, end, fn, depth = 0) => {
    let o = start;
    for (let guard = 0; o + 8 <= end && guard < 10_000; guard++) {
      let size = u32(o);
      const type = b.toString('latin1', o + 4, o + 8);
      let header = 8;
      if (size === 1) { if (o + 16 > end) return; size = u32(o + 8) * 2 ** 32 + u32(o + 12); header = 16; } else if (size === 0) size = end - o;
      if (size < header || o + size > end) return;
      if (fn(type, o + header, o + size, depth) === false) return;
      o += size;
    }
  };
  walk(0, b.length, (type, s, e) => {
    if (type !== 'moov') return true;
    let mvhd = null;
    let mehd = null;
    walk(s, e, (t2, s2, e2) => {
      if (t2 === 'mvhd' && s2 + 32 <= e2) {
        const v = b[s2];
        mvhd = v === 1 ? { scale: u32(s2 + 20), dur: u32(s2 + 24) * 2 ** 32 + u32(s2 + 28) } : { scale: u32(s2 + 12), dur: u32(s2 + 16) };
      }
      if (t2 === 'mvex') {
        walk(s2, e2, (t3, s3, e3) => {
          if (t3 === 'mehd' && s3 + 8 <= e3) mehd = b[s3] === 1 && s3 + 12 <= e3 ? u32(s3 + 4) * 2 ** 32 + u32(s3 + 8) : u32(s3 + 4);
          return true;
        });
      }
      return true;
    });
    if (mvhd && mvhd.scale) {
      const dur = mvhd.dur && mvhd.dur !== 0xffffffff ? mvhd.dur : mehd;
      if (dur) found = ok((dur / mvhd.scale) * 1000);
    }
    return false;
  });
  return found;
}

// EBML 变长整数（ID 保留标记位，大小去掉标记位）。
function vint(b, o, keepMarker) {
  const first = b[o];
  if (first === undefined || first === 0) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || o + len > b.length) return null;
  let v = keepMarker ? first : first & ((0x80 >> (len - 1)) - 1);
  let allOnes = v === ((0x80 >> (len - 1)) - 1);
  for (let i = 1; i < len; i++) { v = v * 256 + b[o + i]; if (b[o + i] !== 0xff) allOnes = false; }
  return { value: v, len, unknown: !keepMarker && allOnes };
}
function webm(b) {
  if (!(b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3)) return null;
  let scale = 1_000_000;
  let duration = null;
  const walk = (start, end, depth) => {
    let o = start;
    for (let guard = 0; o < end && guard < 5000; guard++) {
      const id = vint(b, o, true);
      if (!id) return;
      const sz = vint(b, o + id.len, false);
      if (!sz) return;
      const data = o + id.len + sz.len;
      const stop = sz.unknown ? end : Math.min(end, data + sz.value);
      if (id.value === 0x18538067 && depth === 0) { walk(data, stop, 1); return; } // Segment
      if (id.value === 0x1549a966 && depth === 1) { walk(data, stop, 2); return; } // Info
      if (depth === 2 && id.value === 0x2ad7b1) { let v = 0; for (let i = data; i < stop; i++) v = v * 256 + b[i]; if (v) scale = v; }
      if (depth === 2 && id.value === 0x4489) {
        if (stop - data === 4) duration = b.readFloatBE(data);
        else if (stop - data === 8) duration = b.readDoubleBE(data);
      }
      if (sz.unknown) return;
      o = data + sz.value;
    }
  };
  walk(0, b.length, 0);
  return duration === null ? null : ok((duration * scale) / 1e6);
}

// bytes：整个文件（Uint8Array / Buffer）。mime：嗅探出的类型（可选，只是提示；仍按文件头判断）。→ 毫秒或 null。
export function audioDurationMs(bytes) {
  try {
    if (!bytes || bytes.length < 12) return null;
    const b = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (ascii(b, 0, 'RIFF')) return wav(b);
    if (ascii(b, 0, 'OggS')) return ogg(b);
    if (ascii(b, 4, 'ftyp')) return mp4(b);
    if (b[0] === 0x1a && b[1] === 0x45) return webm(b);
    if (ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return mp3(b);
    return null;
  } catch {
    return null;
  }
}
