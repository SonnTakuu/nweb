// 动态附件的图像处理（04 说明文档 §9.1 的缩略图规格 + 上传时读宽高；上传的原文件一字节不改），用 sharp（libvips）。
//
// sharp 是可注入的外部依赖：createImaging({ sharp }) 传 null（或 sharp 装不上、加载失败）时上传仍照常保存，
//   但图片预览返回明确 unavailable（不把原图及其 EXIF/GPS 回给预览端点）；视频宽高仍用纯 JS 读取。
//
// 缩略图（按 Memos 0.26.2 的处理逻辑，§9.1 的 16 条；有意不同处见 N1–N9 和第二批章节）：
//   - 只对 image/png、image/jpeg、image/webp、image/heic、image/heif 生成（0.26.2 的列表；GIF / SVG / AVIF / BMP / 视频 / 音频不生成，回原图）；
//   - 最长边 600、保持宽高比、不放大；Lanczos（lanczos3）；先按原文件自己的 EXIF Orientation 转正再缩放（原文件从不转正，缩略图必须自己读方向）；
//   - 输出格式默认 WebP 质量 90；只有请求显式接受 image/heic 且原生 HEIC 编码器可用时才输出 HEIC；
//     **不带任何元数据**（sharp 默认不写 EXIF / XMP / IPTC / ICC，GPS 自然也没有；颜色先转成 sRGB）；
//   - 缓存 <数据目录>/.thumbnail_cache/<attachment.id>-t<版本>.<扩展名>，先写临时文件再 rename（原子）；
//     缓存比原文件旧（原文件 mtime 更新，例如从备份恢复过）时重新生成；删附件时一起删（store/attachments.mjs）；
//   - 全进程最多 3 个同时生成（0.26.2 也是 3），排队最多 QUEUE_MAX 个、最多等 WAIT_MS，等不到就返回 unavailable（reason busy）；
//   - 像素上限 MAX_PIXELS（防解压炸弹）：先只读文件头拿宽高，超了不解码、回原图；解码时 sharp 的 limitInputPixels 再兜一道；
//   - 生成失败（解码失败、格式不支持、写缓存失败）返回 unavailable；同一个附件失败过就记住（进程内，最多 FAIL_MEMO 个），不反复解码。
//
// HEIC：sharp 的预编译包里的 libheif 只带 AV1 解码器，没有 HEVC 解码器。
// iPhone 拍的 HEVC HEIC 在 macOS sips 或 Linux libheif-examples 可用时先解码再交给 sharp；没有原生能力时明确返回 unavailable，绝不回带 GPS 的原件。
// AV1 编码的 HEIF（品牌 mif1 + av01）由 sharp 直接解码，仍输出不带元数据的 WebP。

import { mkdirSync, statSync, renameSync, unlinkSync, utimesSync, mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { THUMB_CACHE_DIR, thumbCacheName } from './store/attachments.mjs';
import { gpsFromExif } from './exif-gps.mjs';

export const THUMB_MAX = 600;
export const MAX_PIXELS = 100_000_000;
export const THUMB_CONCURRENCY = 3;
export const QUEUE_MAX = 64;
export const WAIT_MS = 15_000;
export const FAIL_MEMO = 2000;
export const THUMB_TYPES = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);
const PROBE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif', 'image/gif', 'image/avif', 'image/bmp']);
const VIDEO_PROBE_TYPES = new Set(['video/mp4', 'video/quicktime', 'video/3gpp']);
const OUTPUTS = Object.freeze({
  webp: { ext: 'webp', type: 'image/webp' },
  heic: { ext: 'heic', type: 'image/heic' },
});

// Native HEIF/HEIC tools are optional and intentionally kept outside sharp:
// macOS uses sips, while the Linux image uses Debian libheif-examples
// (heif-convert/heif-enc). The returned capability is explicit; callers must
// still fall back to a metadata-free WebP when encoding is not available.
function runProcess(bin, args, timeoutMs = 20_000) {
  return new Promise((resolve) => {
    let child;
    try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch { resolve({ code: -1, stdout: Buffer.alloc(0), stderr: '' }); return; }
    const out = [];
    const err = [];
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    const done = (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8').slice(-4000) });
    };
    child.once('error', () => done(-1));
    child.once('close', done);
  });
}

export function createNativeImageCodec({ sipsPath = 'sips', heifConvertPath = 'heif-convert', heifEncPath = 'heif-enc', ffmpegPath = 'ffmpeg', log = () => {} } = {}) {
  let capabilitiesPromise = null;
  let loggedUnavailable = false;
  const capabilities = async () => {
    if (!capabilitiesPromise) {
      capabilitiesPromise = Promise.all([
        runProcess(sipsPath, ['--formats']),
        runProcess(heifConvertPath, ['--version']),
        runProcess(heifEncPath, ['--version']),
        runProcess(ffmpegPath, ['-hide_banner', '-formats']),
      ]).then(([sips, convert, enc, ffmpeg]) => {
        const sipsText = `${sips.stdout.toString('utf8')}\n${sips.stderr}`;
        const sipsAvailable = sips.code === 0;
        const convertAvailable = convert.code === 0;
        const encodeAvailable = enc.code === 0;
        const ffmpegAvailable = ffmpeg.code === 0 && /\bheic\b|\bheif\b/i.test(`${ffmpeg.stdout.toString('utf8')}\n${ffmpeg.stderr}`);
        const decodeHeic = sipsAvailable && /public\.heic\b/i.test(sipsText) ? 'sips' : convertAvailable ? 'heif-convert' : null;
        const decoder = decodeHeic ?? (ffmpegAvailable ? 'ffmpeg' : null);
        const encodeHeic = sipsAvailable && /public\.heic\s+heic\s+Writable/i.test(sipsText) ? 'sips' : encodeAvailable ? 'heif-enc' : null;
        const available = Boolean(decoder || encodeHeic);
        const result = {
          available,
          decodeHeic: Boolean(decoder),
          encodeHeic: Boolean(encodeHeic),
          decoder,
          encoder: encodeHeic,
        };
        if (!available && !loggedUnavailable) {
          loggedUnavailable = true;
          log('[imaging] native HEIF/HEIC codec unavailable; HEVC HEIC previews use the safe fallback');
        }
        return result;
      }).catch(() => ({ available: false, decodeHeic: false, encodeHeic: false }));
    }
    return capabilitiesPromise;
  };
  const bytesOf = (value) => {
    if (Buffer.isBuffer(value)) return value;
    if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    return Buffer.from(value ?? []);
  };
  const withInput = async (src, fn) => {
    const dir = mkdtempSync(join(tmpdir(), 'nweb-heic-'));
    const input = src?.path ?? join(dir, 'input.heic');
    if (!src?.path) writeFileSync(input, bytesOf(src?.buffer ?? src), { mode: 0o600 });
    try { return await fn(dir, input); }
    finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const decode = async (src) => {
    const caps = await capabilities();
    if (!caps.decodeHeic || !src) return null;
    return withInput(src, async (dir, input) => {
      const output = join(dir, 'decoded.jpg');
      const args = caps.decoder === 'sips' ? ['-s', 'format', 'jpeg', input, '--out', output]
        : caps.decoder === 'heif-convert' ? [input, output]
          : ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-i', input, '-frames:v', '1', output];
      const bin = caps.decoder === 'sips' ? sipsPath : caps.decoder === 'heif-convert' ? heifConvertPath : ffmpegPath;
      const r = await runProcess(bin, args);
      if (r.code !== 0 || !existsSync(output)) return null;
      const bytes = readFileSync(output);
      return bytes.length > 100 && bytes[0] === 0xff && bytes[1] === 0xd8 ? bytes : null;
    });
  };
  const encodeHeic = async (bytes, { inputExt = 'webp' } = {}) => {
    const caps = await capabilities();
    if (!caps.encodeHeic || !bytes?.length) return null;
    const dir = mkdtempSync(join(tmpdir(), 'nweb-heic-'));
    const input = join(dir, `safe.${inputExt}`);
    const output = join(dir, 'preview.heic');
    try {
      writeFileSync(input, bytes, { mode: 0o600 });
      const args = caps.encoder === 'sips' ? ['-s', 'format', 'heic', input, '--out', output] : ['-o', output, input];
      const r = await runProcess(caps.encoder === 'sips' ? sipsPath : heifEncPath, args);
      if (r.code !== 0 || !existsSync(output)) return null;
      const outputBytes = readFileSync(output);
      // Do not trust a successful converter exit alone: it must really be an
      // HEIC item, otherwise the response would advertise the wrong MIME type.
      return outputBytes.length > 32 && outputBytes.toString('latin1', 4, 8) === 'ftyp' && /heic|heix/.test(outputBytes.toString('latin1', 8, 12)) ? outputBytes : null;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  return { capabilities, decode, encodeHeic };
}

// Kept as a narrow compatibility name for callers that already injected the
// macOS implementation in tests. The default server path uses both macOS
// sips and Linux libheif-examples.
export const createSipsCodec = createNativeImageCodec;

function acceptQ(header, mime) {
  let best = -1;
  for (const item of String(header ?? '').split(',')) {
    const parts = item.trim().toLowerCase().split(';');
    if (parts.shift() !== mime) continue;
    let q = 1;
    for (const part of parts) {
      const [key, value] = part.trim().split('=', 2);
      if (key === 'q') q = Number(value);
    }
    if (Number.isFinite(q)) best = Math.max(best, q);
  }
  return best;
}

function wantsExplicitHeic(header) {
  return acceptQ(header, 'image/heic') > 0;
}

// 加载 sharp（可选依赖）：装不上、加载失败返回 null。
export async function loadSharp() {
  try {
    const mod = await import('sharp');
    return mod.default ?? mod;
  } catch {
    return null;
  }
}

// ---- 视频宽高（纯 JS，只认 ISO BMFF：mp4 / mov / 3gp）----
// 在整个文件字节里找 moov → trak → tkhd，取宽高不为 0 的第一条轨道（视频轨），按 tkhd 的变换矩阵处理 90° / 270° 旋转。
// moov 在文件末尾也能找到（上传时整个文件都在内存里）。解析不出来返回 null（不强求）。
export function probeMp4(b) {
  const u32 = (o) => b[o] * 0x1000000 + ((b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]);
  const i32 = (o) => (u32(o) | 0);
  const boxes = (start, end, fn) => {
    let o = start;
    let guard = 0;
    while (o + 8 <= end && guard++ < 10_000) {
      let size = u32(o);
      const type = String.fromCharCode(b[o + 4], b[o + 5], b[o + 6], b[o + 7]);
      let header = 8;
      if (size === 1) {
        if (o + 16 > end) return;
        size = u32(o + 8) * 0x100000000 + u32(o + 12);
        header = 16;
      } else if (size === 0) size = end - o;
      if (size < header || o + size > end) return;
      if (fn(type, o + header, o + size) === false) return;
      o += size;
    }
  };
  let found = null;
  try {
    boxes(0, b.length, (type, s, e) => {
      if (type !== 'moov') return true;
      boxes(s, e, (t2, s2, e2) => {
        if (t2 !== 'trak' || found) return true;
        boxes(s2, e2, (t3, s3, e3) => {
          if (t3 !== 'tkhd') return true;
          const version = b[s3];
          const matrixAt = s3 + (version === 1 ? 52 : 40);
          const wAt = matrixAt + 36;
          if (wAt + 8 > e3) return false;
          const w = Math.round(u32(wAt) / 65536);
          const h = Math.round(u32(wAt + 4) / 65536);
          if (w > 0 && h > 0) {
            const a = i32(matrixAt) / 65536;
            const bb = i32(matrixAt + 4) / 65536;
            const rotated = Math.abs(a) < 0.5 && Math.abs(bb) > 0.5;
            found = rotated ? { width: h, height: w } : { width: w, height: h };
          }
          return false;
        });
        return !found;
      });
      return false;
    });
  } catch {
    return null;
  }
  return found;
}

// 简单的信号量：最多 max 个同时进行；排队超过 queueMax 或等超过 waitMs → 拿不到（返回 null）。
function createSemaphore({ max, queueMax, waitMs }) {
  let active = 0;
  const queue = [];
  const release = () => {
    active--;
    const next = queue.shift();
    if (next) { clearTimeout(next.timer); active++; next.resolve(release); }
  };
  return {
    acquire() {
      if (active < max) { active++; return Promise.resolve(release); }
      if (queue.length >= queueMax) return Promise.resolve(null);
      return new Promise((resolve) => {
        const item = { resolve };
        item.timer = setTimeout(() => {
          const i = queue.indexOf(item);
          if (i >= 0) queue.splice(i, 1);
          resolve(null);
        }, waitMs);
        item.timer.unref?.();
        queue.push(item);
      });
    },
    get active() { return active; },
    get waiting() { return queue.length; },
  };
}

export function createImaging({
  sharp = null, dataDir, log = () => {}, native = null, maxPixels = MAX_PIXELS, concurrency = THUMB_CONCURRENCY, queueMax = QUEUE_MAX, waitMs = WAIT_MS,
} = {}) {
  const available = typeof sharp === 'function';
  const sem = createSemaphore({ max: concurrency, queueMax, waitMs });
  const cacheDir = join(dataDir, THUMB_CACHE_DIR);
  const failed = new Map(); // attachment.id + output → 原因（进程内，不反复解码同一个坏文件）
  const stats = { generated: 0, hits: 0, fallbacks: 0 };

  const rememberFail = (id, reason) => {
    if (failed.size >= FAIL_MEMO) failed.delete(failed.keys().next().value);
    failed.set(id, reason);
  };
  const heicReason = (type) => (type === 'image/heic' || type === 'image/heif' ? 'heic_unsupported' : 'decode_error');

  // 只读文件头：宽高、方向、页数。失败返回 null。
  async function header(input) {
    try {
      return await sharp(input, { limitInputPixels: false }).metadata();
    } catch {
      return null;
    }
  }
  // EXIF Orientation 5–8 是转了 90° / 270°，显示尺寸要交换宽高。
  const oriented = (m) => (m.orientation >= 5 && m.orientation <= 8 ? { width: m.height, height: m.width } : { width: m.width, height: m.height });

  // 上传时：只读宽高，**原文件一字节不改**（产品决定 定：「我们要求所有上传都不去掉 exif 信息包括位置」）——
  // 不重新编码、不去 EXIF / XMP / IPTC、不去 GPS、不按方向转正，所有格式都一样。
  // 宽高是「显示时的宽高」：EXIF 方向 5–8（转了 90° / 270°）时宽高对调——浏览器显示原图时会按 EXIF 方向旋转，前端用它预留占位。
  // 返回 { bytes（就是传进来的那个对象）, meta: {width, height} | null, gps: {lat, lng} | null }。读不出来（sharp 不可用、格式解不了）meta 为 null。
  // gps（0.5.0）：EXIF 里的拍摄位置（sharp 读出的 EXIF 交给 exif-gps.mjs 解析；JPEG / PNG eXIf / WebP / HEIC / HEIF / AVIF 能读的都读），
  // 只在上传接口的响应里返回给上传者本人（前端「使用照片的拍摄位置」），不落库、不改文件。
  // 动态附件、附件管理接口都经 routes/posts.mjs 的 saveUploads 调这里；其他模块（聊天等）的上传也应复用它，行为相同。
  async function prepareUpload(bytes, type) {
    if (VIDEO_PROBE_TYPES.has(type)) return { bytes, meta: probeMp4(bytes), gps: null };
    if (!available || !PROBE_TYPES.has(type)) return { bytes, meta: null, gps: null };
    const m = await header(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const gps = m?.exif ? gpsFromExif(m.exif) : null;
    if (!m || !m.width || !m.height) return { bytes, meta: null, gps };
    return { bytes, meta: oriented(m), gps };
  }

  async function outputFor(accept) {
    if (wantsExplicitHeic(accept) && native?.capabilities) {
      const caps = await native.capabilities();
      if (caps?.encodeHeic) return OUTPUTS.heic;
    }
    // Browser image requests normally advertise WebP. Keeping WebP as the
    // no-header default also gives API callers a safe, metadata-free preview.
    return OUTPUTS.webp;
  }

  const metadataFree = (m) => !m?.exif && !m?.iptc && !m?.xmp && !m?.icc && !m?.tifftag && !m?.photoshop;

  // 缩略图。accept：浏览器的 Accept；默认 WebP，只有显式 image/heic 且原生编码器可用时才回 HEIC。
  // 预览生成失败返回 unavailable，不能把带 EXIF/GPS 的原件当作缩略图回给客户端。
  async function thumbnail(att, src, { accept = '' } = {}) {
    const fallback = (reason) => { stats.fallbacks++; return { fallback: reason }; };
    const unavailable = (reason) => { stats.fallbacks++; return { unavailable: reason }; };
    if (!THUMB_TYPES.includes(att.type)) return fallback('unsupported_type');
    if (!available) return unavailable('sharp_unavailable');
    if (!src) return unavailable('no_source');
    const preferred = await outputFor(accept);
    let target = join(cacheDir, thumbCacheName(att.id, preferred.ext));
    const fresh = (path) => {
      try {
        const st = statSync(path);
        return st.isFile() && st.size > 0 && st.mtimeMs >= (src.mtimeMs ?? 0) ? st : null;
      } catch { return null; }
    };
    let st = fresh(target);
    if (st) { stats.hits++; return { path: target, type: preferred.type, size: st.size, status: 'hit' }; }
    const failedKey = `${att.id}:${preferred.ext}`;
    if (failed.has(failedKey)) return unavailable(failed.get(failedKey));
    const release = await sem.acquire();
    if (!release) return unavailable('busy');
    try {
      // 拿到名额后再看一次（等的时候可能已经有人生成好了）。
      st = fresh(target);
      if (st) { stats.hits++; return { path: target, type: preferred.type, size: st.size, status: 'hit' }; }
      const originalInput = src.path ?? src.buffer;
      let input = originalInput;
      let m = await header(input);
      // sharp can read an HEVC HEIC header but cannot decode its pixels. A
      // native codec may decode it to JPEG; the following sharp pipeline then
      // strips all metadata before the WebP/HEIC preview is written.
      if ((!m || !m.width || !m.height) && native?.decode && (att.type === 'image/heic' || att.type === 'image/heif')) {
        const decoded = await native.decode(src);
        if (decoded) { input = decoded; m = await header(decoded); }
      }
      if (!m || !m.width || !m.height) {
        const reason = heicReason(att.type);
        rememberFail(failedKey, reason);
        return unavailable(reason);
      }
      if (m.width * m.height > maxPixels) { rememberFail(failedKey, 'too_many_pixels'); return unavailable('too_many_pixels'); }
      mkdirSync(cacheDir, { recursive: true });
      const renderWebp = () => sharp(input, { limitInputPixels: maxPixels, sequentialRead: true })
        .rotate()
        .resize({ width: THUMB_MAX, height: THUMB_MAX, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
        .webp({ quality: 90 })
        .toBuffer();
      const renderPng = () => sharp(input, { limitInputPixels: maxPixels, sequentialRead: true })
        .rotate()
        .resize({ width: THUMB_MAX, height: THUMB_MAX, fit: 'inside', withoutEnlargement: true, kernel: 'lanczos3' })
        .png()
        .toBuffer();
      let bytes;
      let actual = preferred;
      try {
        let webp;
        try {
          webp = await renderWebp();
        } catch (firstError) {
          // HEVC HEIC metadata is readable by sharp even when pixels are not.
          // Retry exactly once through the native decoder before declaring the
          // preview unavailable; never use the original bytes as a fallback.
          if (!(native?.decode && (att.type === 'image/heic' || att.type === 'image/heif') && input === originalInput)) throw firstError;
          const decoded = await native.decode(src);
          if (!decoded) throw firstError;
          input = decoded;
          webp = await renderWebp();
        }
        if (preferred === OUTPUTS.heic) {
          const caps = await native?.capabilities?.();
          const encoded = await native?.encodeHeic?.(caps?.encoder === 'heif-enc' ? await renderPng() : webp,
            { inputExt: caps?.encoder === 'heif-enc' ? 'png' : 'webp' });
          if (encoded) {
            const outputMeta = await header(encoded);
            if (outputMeta?.format !== 'heif' || !metadataFree(outputMeta)) throw new Error('native_heic_output_invalid');
            bytes = encoded;
          } else {
            // Native HEIC encoding is optional. Never fall back to the source
            // bytes; use the already metadata-free WebP instead.
            actual = OUTPUTS.webp;
            bytes = webp;
          }
        } else bytes = webp;
        target = join(cacheDir, thumbCacheName(att.id, actual.ext));
        const existing = fresh(target);
        if (existing) { stats.hits++; return { path: target, type: actual.type, size: existing.size, status: 'hit' }; }
        const tmp = `${target}.tmp-${randomBytes(6).toString('hex')}`;
        try {
          writeFileSync(tmp, bytes, { mode: 0o644 });
          // 缓存的修改时间至少等于原文件的，避免恢复文件后反复失效。
          const mt = new Date(Math.max(Date.now(), Math.ceil(src.mtimeMs ?? 0)));
          utimesSync(tmp, mt, mt);
          renameSync(tmp, target);
        } catch (err) {
          try { unlinkSync(tmp); } catch {}
          throw err;
        }
      } catch (err) {
        const reason = /pixel limit/i.test(String(err?.message)) ? 'too_many_pixels' : heicReason(att.type);
        rememberFail(failedKey, reason);
        log(JSON.stringify({ time: new Date().toISOString(), event: 'thumbnail_failed', attachmentId: att.id, reason }));
        return unavailable(reason);
      }
      st = statSync(target);
      stats.generated++;
      return { path: target, type: actual.type, size: st.size, status: 'generated' };
    } finally {
      release();
    }
  }

  return { available, native, prepareUpload, thumbnail, stats, semaphore: sem, forget: (id) => {
    for (const key of failed.keys()) if (key.startsWith(`${id}:`)) failed.delete(key);
  } };
}
