// 从 EXIF（TIFF 结构）里读拍摄位置（纯函数，0.5.0）。只读，不改文件。
//
// 输入是 sharp 的 metadata().exif：JPEG / WebP / HEIC / HEIF / AVIF 是「Exif\0\0」+ TIFF，PNG（eXIf 块）是裸 TIFF，两种都认。
// 走 IFD0 → GPS IFD 指针（标签 0x8825）→ GPSLatitudeRef(1) / GPSLatitude(2，3 个 RATIONAL：度 分 秒) / GPSLongitudeRef(3) / GPSLongitude(4)。
// 读不出（没有 GPS、格式坏、越界、度分秒不合理、0,0 这种明显没定位的值）→ null。结果保留 6 位小数（约 0.1 米）。
// 防御：所有偏移都做越界检查，IFD 条目数上限 512，不跟随循环。

const MAX_ENTRIES = 512;

export function gpsFromExif(buf) {
  try {
    if (!buf || buf.length < 14) return null;
    const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf.buffer ?? buf, buf.byteOffset ?? 0, buf.byteLength ?? buf.length);
    let base = 0;
    if (b.toString('latin1', 0, 6) === 'Exif\0\0') base = 6;
    const order = b.toString('latin1', base, base + 2);
    if (order !== 'II' && order !== 'MM') return null;
    const le = order === 'II';
    const u16 = (o) => (o + 2 <= b.length ? (le ? b.readUInt16LE(o) : b.readUInt16BE(o)) : null);
    const u32 = (o) => (o + 4 <= b.length ? (le ? b.readUInt32LE(o) : b.readUInt32BE(o)) : null);
    if (u16(base + 2) !== 42) return null;
    // 读一个 IFD：Map<标签, {type, count, valueOffset(绝对位置)}>。
    const readIfd = (off) => {
      const at = base + off;
      const n = u16(at);
      if (n === null || n > MAX_ENTRIES) return null;
      const out = new Map();
      for (let i = 0; i < n; i++) {
        const e = at + 2 + i * 12;
        const tag = u16(e);
        const type = u16(e + 2);
        const count = u32(e + 4);
        if (tag === null || type === null || count === null) return null;
        const size = ({ 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }[type] ?? 0) * count;
        const valueAt = size <= 4 ? e + 8 : base + (u32(e + 8) ?? -1);
        out.set(tag, { type, count, valueAt, size });
      }
      return out;
    };
    const ifd0Off = u32(base + 4);
    if (ifd0Off === null) return null;
    const ifd0 = readIfd(ifd0Off);
    const ptr = ifd0?.get(0x8825);
    if (!ptr || (ptr.type !== 4 && ptr.type !== 13)) return null;
    const gpsOff = u32(ptr.valueAt);
    if (gpsOff === null || gpsOff === ifd0Off) return null;
    const gps = readIfd(gpsOff);
    if (!gps) return null;
    const ref = (tag) => {
      const e = gps.get(tag);
      if (!e || e.type !== 2 || e.valueAt < 0 || e.valueAt >= b.length) return '';
      return String.fromCharCode(b[e.valueAt]).toUpperCase();
    };
    const dms = (tag) => {
      const e = gps.get(tag);
      if (!e || e.type !== 5 || e.count < 1 || e.valueAt < 0 || e.valueAt + e.count * 8 > b.length) return null;
      const parts = [];
      for (let i = 0; i < Math.min(3, e.count); i++) {
        const num = u32(e.valueAt + i * 8);
        const den = u32(e.valueAt + i * 8 + 4);
        if (num === null || den === null) return null;
        parts.push(den === 0 ? (num === 0 ? 0 : NaN) : num / den);
      }
      while (parts.length < 3) parts.push(0);
      const [d, m, s] = parts;
      if (![d, m, s].every(Number.isFinite) || m >= 60 || s >= 60 || m < 0 || s < 0 || d < 0) return null;
      return d + m / 60 + s / 3600;
    };
    let lat = dms(2);
    let lng = dms(4);
    if (lat === null || lng === null) return null;
    const latRef = ref(1);
    const lngRef = ref(3);
    if (latRef === 'S') lat = -lat; else if (latRef && latRef !== 'N') return null;
    if (lngRef === 'W') lng = -lng; else if (lngRef && lngRef !== 'E') return null;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
    if (lat === 0 && lng === 0) return null;
    const r6 = (x) => Math.round(x * 1e6) / 1e6;
    return { lat: r6(lat), lng: r6(lng) };
  } catch {
    return null;
  }
}
