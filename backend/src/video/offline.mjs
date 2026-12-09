// Offline MP4 versions. Only this service's private cache is removed by cleanup.
import { createHash } from 'node:crypto';
import { createReadStream, mkdirSync, statSync, statfsSync, rmSync, renameSync, writeFileSync,
  readFileSync, opendirSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { MediaError } from '../media/service.mjs';
import { cleanWebVtt } from '../media/webvtt.mjs';

export const OFFLINE_QUALITIES = ['orig', '1080', '720', '480'];
const NATIVE_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac', 'flac']);
const REMUX_AUDIO = new Set(['aac', 'mp3', 'ac3', 'eac3', 'alac']);
const TEXT_SUBS = new Set(['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text']);
const FILES_PER_VERSION = 2; // MP4 and manifest
const FILES_PER_JOB = 10; // partial, manifest and up to eight subtitles
const DIRECTORY_SCAN_SLACK = 32;
const unsupported = () => new MediaError(415, 'unsupported_format', '无法准备这个格式的离线版本');
const bad = () => new MediaError(400, 'bad_request', '离线版本参数不对');

export function offlineOptions(raw = {}) {
  const quality = raw.quality ?? 'orig';
  if (!OFFLINE_QUALITIES.includes(quality)) throw bad();
  const index = (v) => {
    if (!/^\d{1,3}$/.test(String(v))) throw bad();
    return Number(v);
  };
  const audio = raw.audio === undefined ? undefined : index(raw.audio);
  const text = raw.subtitles ?? '';
  if (typeof text !== 'string' || text.length > 40) throw bad();
  const subs = text === '' ? [] : text.split(',');
  if (subs.length > 8) throw bad();
  return { quality, audio, subtitles: [...new Set(subs.map(index))].sort((a, b) => a - b) };
}

function planFor(item, options) {
  const source = item.sources?.[0];
  const streams = source?.streams?.length ? source.streams : (item.streams ?? []);
  if (streams.length > 1000) throw unsupported();
  const video = streams.find((s) => s.type === 'video');
  if (!video) throw unsupported();
  const defaultAudio = streams.find((s) => s.type === 'audio' && s.isDefault) ??
    streams.find((s) => s.type === 'audio');
  const audio = options.audio === undefined ? defaultAudio :
    streams.find((s) => s.type === 'audio' && s.index === options.audio);
  if (options.audio !== undefined && !audio) throw bad();
  const subtitles = options.subtitles.map((index) => {
    const sub = streams.find((s) => s.type === 'subtitle' && s.index === index);
    if (!sub) throw bad();
    if (!TEXT_SUBS.has(sub.codec)) throw unsupported();
    return sub;
  });
  const compatible = ['h264', 'hevc'].includes(video.codec);
  let mode = options.quality === 'orig' && compatible ? 'remux' : 'transcode';
  if (options.quality === 'orig' && compatible && (!audio || NATIVE_AUDIO.has(audio.codec)) &&
      ['mp4', 'm4v', 'mov'].includes(source?.container) && options.audio === undefined && subtitles.length === 0) mode = 'original';
  const transcodeAudio = Boolean(audio && !REMUX_AUDIO.has(audio.codec));
  return { mode, videoCodec: video.codec, transcodeAudio, audio: audio?.index, subtitles, durationSec: item.durationSec ?? source?.durationSec ?? null,
    sourceId: source?.id };
}

export function createOfflineService({ config, video, ff, media, log = () => {}, now = Date.now, opts = {} }) {
  const dir = join(config.dataDir, 'video-offline');
  const maxJobs = opts.maxJobs ?? 32;
  const concurrency = opts.concurrency ?? 2;
  const maxEntries = opts.maxEntries ?? 256;
  const maxBytes = opts.maxBytes ?? 100 * 1024 ** 3;
  const maxFileBytes = opts.maxFileBytes ?? 20 * 1024 ** 3;
  const minFreeBytes = opts.minFreeBytes ?? 2 * 1024 ** 3;
  const ttlMs = opts.ttlMs ?? 7 * 86400_000;
  const timeoutMs = opts.timeoutMs ?? 6 * 3600_000;
  const maxDirectoryEntries = maxEntries * FILES_PER_VERSION + maxJobs * FILES_PER_JOB + DIRECTORY_SCAN_SLACK;
  if (![maxJobs, concurrency, maxEntries, maxBytes, maxFileBytes, timeoutMs, ttlMs].every((n) => Number.isSafeInteger(n) && n > 0) ||
      concurrency > 8 || maxJobs > 256 || maxEntries > 4096 || !Number.isSafeInteger(minFreeBytes) || minFreeBytes < 0) {
    throw new Error('Invalid offline cache limits');
  }
  const jobs = new Map();
  const available = Promise.resolve().then(() => ff.available()).catch(() => false);
  const queue = [];
  let active = 0;
  let initialized = false;
  const pending = new Set();
  const readers = new Map();
  const path = (key, ext) => join(dir, `${key}.${ext}`);
  const remove = (key) => {
    for (const ext of ['mp4', 'json', 'part']) rmSync(path(key, ext), { force: true });
  };
  // The directory contains at most maxEntries complete versions and maxJobs partials.
  // Fail closed on unexpected oversized directories rather than unbounded scanning.
  function sweep() {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const handle = opendirSync(dir);
    const entries = [];
    try {
      for (let i = 0; i <= maxDirectoryEntries; i++) {
        const e = handle.readSync();
        if (!e) break;
        if (i === maxDirectoryEntries) throw new MediaError(503, 'offline_cache_full', '离线缓存需要管理员清理');
        const match = /^([a-f0-9]{64})\.(json|mp4|part|s[0-7]\.vtt)$/.exec(e.name);
        if (!match || !e.isFile()) continue;
        const key = match[1];
        const pinned = jobs.has(key) || readers.has(key);
        if (match[2] !== 'json') {
          if (pinned) continue;
          if (match[2] !== 'mp4' || !safeStat(path(key, 'json'))) rmSync(join(dir, e.name), { force: true });
          continue;
        }
        const st = statSync(path(key, 'json'));
        const file = safeStat(path(key, 'mp4'));
        let original = false;
        try {
          original = st.size <= 4096 && JSON.parse(readFileSync(path(key, 'json'), 'utf8')).mode === 'original';
        } catch {}
        if (!pinned && (now() - st.mtimeMs >= ttlMs || (!original && (!file || !file.isFile())))) remove(key);
        else entries.push({ key, bytes: original ? 0 : (file?.size ?? 0), at: st.mtimeMs, pinned });
      }
    } finally { handle.closeSync(); }
    entries.sort((a, b) => a.at - b.at);
    let total = entries.reduce((sum, e) => sum + e.bytes, 0);
    let count = entries.length;
    for (const entry of entries) {
      if (total <= maxBytes - maxFileBytes * (active + 1) && count < maxEntries - active) break;
      if (entry.pinned) continue;
      remove(entry.key);
      total -= entry.bytes;
      count--;
    }
    initialized = true;
    return { total, count };
  }
  function safeStat(file) {
    try {
      return statSync(file);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }
  function context(v, item, raw) {
    const options = offlineOptions(raw);
    const plan = planFor(item, options);
    const input = item.path ? video.localPath(item.path) : null;
    const st = input && safeStat(input);
    if (!st?.isFile() || !Number.isSafeInteger(st.size) || st.size <= 0) throw unsupported();
    const identity = [media?.embyConfig?.()?.serverId, item.id, input, st.size, st.mtimeMs, options, plan];
    const key = createHash('sha256').update(JSON.stringify(identity)).digest('hex');
    return { key, input, st, options, plan, v, item };
  }
  async function hash(file, signal, bytes) {
    const digest = createHash('sha256');
    const stream = createReadStream(file, { signal, end: bytes - 1 });
    for await (const chunk of stream) digest.update(chunk); // bounded by initial file length and timeout
    return digest.digest('hex');
  }
  function result(ctx, value) {
    const query = new URLSearchParams({ quality: ctx.options.quality });
    if (ctx.options.audio !== undefined) query.set('audio', String(ctx.options.audio));
    if (ctx.options.subtitles.length) query.set('subtitles', ctx.options.subtitles.join(','));
    // Original reads the source itself: no duplicate, and the exact hashed bytes.
    return { status: 200, body: { state: 'ready', url: `/api/videos/item/${ctx.item.id}/offline/file?${query}`,
      bytes: value.bytes, sha256: value.sha256, container: 'mp4', durationSec: ctx.plan.durationSec, mode: value.mode } };
  }
  function cached(ctx) {
    const file = path(ctx.key, 'json');
    const st = safeStat(file);
    if (!st || st.size > 4096 || now() - st.mtimeMs >= ttlMs) return null;
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      if (!/^[a-f0-9]{64}$/.test(value.sha256) || !['original', 'remux', 'transcode'].includes(value.mode)) return null;
      const actual = safeStat(value.mode === 'original' ? ctx.input : path(ctx.key, 'mp4'));
      return actual?.size === value.bytes ? value : null;
    } catch { return null; }
  }
  async function run(ctx, job) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const output = path(ctx.key, 'part');
    const subs = [];
    try {
      // Probe before publishing HEVC source bytes. The request key stays based on
      // the source/options; the manifest records the actual prepared mode.
      if (ctx.plan.mode === 'original' && ctx.plan.videoCodec === 'hevc') {
        const probe = await ff.probe?.(ctx.input);
        if (!probe?.video) throw unsupported();
        if (probe.video.codecTag !== 'hvc1') ctx.plan.mode = 'remux';
      }
      if (ctx.plan.mode !== 'original' && (!(await available) || typeof ff.offline !== 'function')) throw unsupported();
      const { total, count } = sweep();
      if (count + active > maxEntries) throw new MediaError(503, 'offline_cache_full', '离线缓存正在使用，请稍后再试');
      const free = statfsSync(dir);
      if (ctx.plan.mode !== 'original' && (total + maxFileBytes * active > maxBytes ||
          Number(free.bavail) * Number(free.bsize) < minFreeBytes + maxFileBytes * active)) {
        throw new MediaError(507, 'no_space', '离线缓存空间不足');
      }
      if (ctx.plan.mode !== 'original') {
        for (const sub of ctx.plan.subtitles) {
          if (!sub.isExternal) {
            subs.push({ index: sub.index });
            continue;
          }
          const response = await media.call(() => ctx.v.src.fetchSubtitle(ctx.v.cred, ctx.item.id,
            { mediaSourceId: ctx.plan.sourceId ?? ctx.item.id, index: sub.index }, { signal: controller.signal }), { viewer: ctx.v });
          if (!response.ok || !response.body) throw unsupported();
          const chunks = [];
          let size = 0;
          for await (const chunk of response.body) {
            size += chunk.length;
            if (size > 5 * 1024 ** 2) { controller.abort(); throw unsupported(); }
            chunks.push(chunk);
          }
          const subPath = path(ctx.key, `s${subs.length}.vtt`);
          writeFileSync(subPath, cleanWebVtt(Buffer.concat(chunks).toString('utf8')));   // T-387：与在线播放同一套整理，否则 ffmpeg 读出 0 条
          subs.push({ path: subPath });
        }
        const res = await ff.offline({ input: ctx.input, output, mode: ctx.plan.mode,
          quality: ctx.options.quality, audio: ctx.plan.audio, transcodeAudio: ctx.plan.transcodeAudio, subtitles: subs,
          durationSec: ctx.plan.durationSec, signal: controller.signal, maxBytes: maxFileBytes,
          onProgress: (p) => { if (Number.isFinite(p)) job.progress = Math.max(0, Math.min(0.99, p)); } });
        if (!res.ok || controller.signal.aborted) throw unsupported();
        const out = safeStat(output);
        if (!out?.isFile() || out.size <= 0 || out.size > maxFileBytes) throw unsupported();
      }
      const file = ctx.plan.mode === 'original' ? ctx.input : output;
      const sha256 = await hash(file, controller.signal, statSync(file).size);
      const current = statSync(ctx.input);
      if (current.size !== ctx.st.size || current.mtimeMs !== ctx.st.mtimeMs) throw unsupported();
      job.value = { bytes: statSync(file).size, sha256, mode: ctx.plan.mode };
      if (ctx.plan.mode !== 'original') renameSync(output, path(ctx.key, 'mp4'));
      writeFileSync(path(ctx.key, 'json'), JSON.stringify(job.value));
      utimesSync(path(ctx.key, 'json'), new Date(now()), new Date(now()));
      jobs.delete(ctx.key);
    } catch (error) {
      job.failed = true;
      job.error = error instanceof MediaError ? error : unsupported();
      log(`[video-offline] 准备失败：${job.error.code}`);
      try { remove(ctx.key); } catch { log('[video-offline] 临时文件清理失败'); }
    } finally {
      clearTimeout(timer);
      for (const sub of subs) {
        if (sub.path) {
          try { rmSync(sub.path, { force: true }); } catch { log('[video-offline] 字幕临时文件清理失败'); }
        }
      }
      active--;
      pump();
    }
  }
  function pump() {
    for (let i = 0; i < concurrency && active < concurrency && queue.length; i++) {
      const { ctx, job } = queue.shift();
      active++;
      const promise = run(ctx, job);
      pending.add(promise);
      promise.finally(() => pending.delete(promise));
    }
  }
  async function resolve(v, item, raw) {
    const ffOk = await available;
    const ctx = context(v, item, raw);
    if (!initialized) sweep();
    const value = cached(ctx);
    if (value) return result(ctx, value);
    let job = jobs.get(ctx.key);
    if (job?.failed) {
      jobs.delete(ctx.key);
      throw job.error;
    }
    if (!job) {
      if (ctx.plan.mode !== 'original' && (!ffOk || typeof ff.offline !== 'function')) throw unsupported();
      for (const [key, previous] of jobs) if (previous.failed) jobs.delete(key);
      if (jobs.size >= maxJobs) throw new MediaError(429, 'offline_queue_full', '离线准备队列已满');
      const { total, count } = sweep();
      if (count + active >= maxEntries) throw new MediaError(503, 'offline_cache_full', '离线缓存正在使用，请稍后再试');
      const free = statfsSync(dir);
      if (ctx.plan.mode !== 'original' && (total + maxFileBytes * (active + 1) > maxBytes ||
          Number(free.bavail) * Number(free.bsize) < minFreeBytes + maxFileBytes * (active + 1))) {
        throw new MediaError(507, 'no_space', '离线缓存空间不足');
      }
      job = { progress: 0 };
      jobs.set(ctx.key, job);
      queue.push({ ctx, job });
      pump();
    }
    return { status: 202, body: { state: 'preparing', progress: job.progress, etaSec: null, retryAfterSec: 10 } };
  }
  async function file(v, item, raw, request) {
    const ctx = context(v, item, raw);
    const value = cached(ctx);
    if (!value) throw new MediaError(404, 'offline_not_ready', '离线版本尚未准备好');
    const filename = value.mode === 'original' ? ctx.input : path(ctx.key, 'mp4');
    const etag = `"${value.sha256}"`;
    const headers = new Headers({ 'content-type': 'video/mp4', 'accept-ranges': 'bytes', etag,
      'cache-control': 'private, no-cache', 'repr-digest': `sha-256=:${Buffer.from(value.sha256, 'hex').toString('base64')}:` });
    if (request.headers.get('if-none-match')?.split(',').map((v) => v.trim().replace(/^W\//, '')).some((v) => v === etag || v === '*')) {
      return new Response(null, { status: 304, headers });
    }
    let start = 0, end = value.bytes - 1, status = 200;
    const range = request.headers.get('range');
    if (range && (!request.headers.has('if-range') || request.headers.get('if-range') === etag)) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match && (match[1] || match[2])) {
        start = match[1] ? Number(match[1]) : Math.max(0, value.bytes - Number(match[2]));
        end = match[1] && match[2] ? Math.min(end, Number(match[2])) : end;
      } else start = value.bytes;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= value.bytes ||
          (match && !match[1] && Number(match[2]) === 0)) {
        headers.set('content-range', `bytes */${value.bytes}`);
        return new Response(null, { status: 416, headers });
      }
      status = 206;
      headers.set('content-range', `bytes ${start}-${end}/${value.bytes}`);
    }
    utimesSync(path(ctx.key, 'json'), new Date(now()), new Date(now()));
    headers.set('content-length', String(end - start + 1));
    if (request.method === 'HEAD') return new Response(null, { status, headers });
    const stream = createReadStream(filename, { start, end, signal: request.signal });
    readers.set(ctx.key, (readers.get(ctx.key) ?? 0) + 1);
    stream.once('close', () => {
      const count = readers.get(ctx.key) - 1;
      if (count) readers.set(ctx.key, count); else readers.delete(ctx.key);
    });
    return new Response(Readable.toWeb(stream), { status, headers });
  }
  async function idle() {
    for (let i = 0; i <= maxJobs && pending.size; i++) await Promise.all([...pending]);
  }
  function readyBytes(v, item) {
    try {
      return cached(context(v, item, {}))?.bytes ?? null;
    } catch {
      return null;
    }
  }
  return { resolve, file, idle, sweep, readyBytes };
}
