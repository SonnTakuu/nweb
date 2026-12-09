import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import * as offline from '../../src/video/offline.mjs';

function fixture(t, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'voff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const input = join(dir, 'source.mkv');
  writeFileSync(input, 'original-file');
  const item = { id: '1', path: input, kind: 'movie', durationSec: 100,
    sources: [{ id: 'src', container: 'mkv', streams: [
      { index: 0, type: 'video', codec: 'h264' },
      { index: 1, type: 'audio', codec: 'aac' },
      { index: 2, type: 'subtitle', codec: 'subrip' },
    ] }] };
  const ff = { available: async () => true, offline: async ({ output, onProgress }) => {
    onProgress(0.5);
    writeFileSync(output, 'mp4-result');
    return { ok: true };
  } };
  const service = offline.createOfflineService({ config: { dataDir: dir },
    video: { localPath: (p) => p }, ff, ...opts });
  return { service, item, dir, ff, v: { key: 'viewer1', src: {} } };
}

test('HEVC MP4 is probed before original publication and hev1 is remuxed', async (t) => {
  for (const codecTag of ['hev1', 'hvc1']) {
    const f = fixture(t);
    f.item.sources[0].container = 'mp4';
    f.item.sources[0].streams[0].codec = 'hevc';
    let probes = 0;
    let exports = 0;
    f.ff.probe = async () => { probes++; return { video: { codec: 'hevc', codecTag } }; };
    f.ff.offline = async ({ output, mode }) => {
      exports++;
      assert.equal(mode, 'remux');
      writeFileSync(output, 'hvc1-version');
      return { ok: true };
    };
    await f.service.resolve(f.v, f.item, {});
    await f.service.idle();
    const ready = await f.service.resolve(f.v, f.item, {});
    assert.equal(probes, 1);
    assert.equal(exports, codecTag === 'hev1' ? 1 : 0);
    assert.equal(ready.body.mode, codecTag === 'hev1' ? 'remux' : 'original');
    const file = await f.service.file(f.v, f.item, {}, new Request('http://test'));
    assert.equal(await file.text(), codecTag === 'hev1' ? 'hvc1-version' : 'original-file');
  }
});

test('compatible video with DTS or TrueHD copies video and transcodes only audio', async (t) => {
  for (const codec of ['dts', 'truehd']) {
    const f = fixture(t);
    f.item.sources[0].streams[1].codec = codec;
    let args;
    f.ff.offline = async (value) => { args = value; writeFileSync(value.output, 'aac-version'); return { ok: true }; };
    await f.service.resolve(f.v, f.item, {});
    await f.service.idle();
    assert.equal(args.mode, 'remux');
    assert.equal(args.transcodeAudio, true);
    assert.equal((await f.service.resolve(f.v, f.item, {})).body.mode, 'remux');
  }
});

test('hev1 MP4 with FLAC converts audio when remuxing for hvc1', async (t) => {
  const f = fixture(t);
  f.item.sources[0].container = 'mp4';
  f.item.sources[0].streams[0].codec = 'hevc';
  f.item.sources[0].streams[1].codec = 'flac';
  f.ff.probe = async () => ({ video: { codec: 'hevc', codecTag: 'hev1' } });
  let args;
  f.ff.offline = async (value) => { args = value; writeFileSync(value.output, 'hvc1-aac'); return { ok: true }; };
  await f.service.resolve(f.v, f.item, {});
  await f.service.idle();
  assert.equal(args.mode, 'remux');
  assert.equal(args.transcodeAudio, true);
});

test('audio selection uses Emby default, falls back to first, and honors explicit index', async (t) => {
  const f = fixture(t);
  f.item.sources[0].streams.push({ index: 4, type: 'audio', codec: 'aac', isDefault: true });
  const selected = [];
  f.ff.offline = async (args) => { selected.push(args.audio); writeFileSync(args.output, 'audio-version'); return { ok: true }; };
  await f.service.resolve(f.v, f.item, {});
  await f.service.idle();
  assert.equal(selected.at(-1), 4);
  await f.service.resolve(f.v, { ...f.item, id: 'explicit' }, { audio: '1' });
  await f.service.idle();
  assert.equal(selected.at(-1), 1);
  f.item.sources[0].streams.at(-1).isDefault = false;
  await f.service.resolve(f.v, { ...f.item, id: 'fallback' }, {});
  await f.service.idle();
  assert.equal(selected.at(-1), 1);
});

test('offline original cache survives another item and never invokes ffmpeg', async (t) => {
  let calls = 0;
  const f = fixture(t);
  f.ff.offline = async () => { calls++; throw new Error('must not transcode'); };
  f.item.sources[0].container = 'mp4';
  await f.service.resolve(f.v, f.item, {});
  await f.service.idle();
  const ready = await f.service.resolve(f.v, f.item, {});
  assert.equal(ready.body.mode, 'original');
  assert.equal(ready.body.url, '/api/videos/item/1/offline/file?quality=orig');
  await f.service.resolve(f.v, { ...f.item, id: '2' }, {});
  await f.service.idle();
  assert.equal((await f.service.resolve(f.v, f.item, {})).status, 200);
  assert.equal(calls, 0);
});

test('simultaneous resolve deduplicates and respects queue/concurrency bounds', async (t) => {
  let release;
  let calls = 0;
  const gate = new Promise((r) => { release = r; });
  const f = fixture(t, { opts: { maxJobs: 2, concurrency: 1, maxFileBytes: 100, maxBytes: 1000, minFreeBytes: 0 } });
  f.ff.offline = async ({ output }) => {
    calls++;
    await gate;
    writeFileSync(output, 'mp4-result');
    return { ok: true };
  };
  await Promise.all(Array.from({ length: 10 }, () => f.service.resolve(f.v, f.item, {})));
  assert.equal(calls, 1);
  await f.service.resolve(f.v, { ...f.item, id: '2' }, {});
  await assert.rejects(f.service.resolve(f.v, { ...f.item, id: '3' }, {}), (e) => e.status === 429);
  assert.equal(calls, 1);
  release();
  await f.service.idle();
  assert.equal(calls, 2);
});

test('offline prepares one remux and exposes hashed Range-capable file', async (t) => {
  assert.equal(typeof offline.createOfflineService, 'function');
  const { service, item, v } = fixture(t);
  const first = await service.resolve(v, item, {});
  assert.equal(first.status, 202);
  assert.equal(first.body.state, 'preparing');
  await service.idle();
  const ready = await service.resolve(v, item, {});
  assert.equal(ready.status, 200);
  assert.equal(ready.body.mode, 'remux');
  assert.equal(ready.body.bytes, 10);
  assert.equal(ready.body.sha256, createHash('sha256').update('mp4-result').digest('hex'));
  const res = await service.file(v, item, {}, new Request('http://test', { headers: { range: 'bytes=1-3' } }));
  assert.equal(res.status, 206);
  assert.equal(await res.text(), 'p4-');
  assert.equal(res.headers.get('content-range'), 'bytes 1-3/10');
  assert.ok(res.headers.get('etag'));
});

test('cache survives restart, expires after seven days and removes abandoned partials only', async (t) => {
  let time = Date.now();
  const f = fixture(t, { now: () => time });
  await f.service.resolve(f.v, f.item, {});
  await f.service.idle();
  const cache = join(f.dir, 'video-offline');
  const partial = join(cache, `${'a'.repeat(64)}.part`);
  writeFileSync(partial, 'abandoned');
  const restarted = offline.createOfflineService({ config: { dataDir: f.dir }, video: { localPath: (p) => p }, ff: f.ff, now: () => time });
  assert.equal((await restarted.resolve(f.v, f.item, {})).status, 200);
  assert.equal(existsSync(partial), false);
  time += 8 * 86400_000;
  restarted.sweep();
  assert.deepEqual(readdirSync(cache), []);
  assert.ok(existsSync(f.item.path));
});

test('all qualities, track selection and shared cache keys retain distinct versions', async (t) => {
  const f = fixture(t);
  const calls = [];
  f.ff.offline = async (args) => { calls.push(args); writeFileSync(args.output, 'version'); return { ok: true }; };
  for (const quality of ['orig', '1080', '720', '480']) {
    const query = { quality, audio: '1', subtitles: '2' };
    assert.equal((await f.service.resolve(f.v, f.item, query)).status, 202);
    await f.service.idle();
    const ready = await f.service.resolve({ ...f.v, key: 'another-user' }, f.item, query);
    assert.equal(ready.status, 200);
    assert.equal(ready.body.mode, quality === 'orig' ? 'remux' : 'transcode');
    const params = new URL(ready.body.url, 'https://test').searchParams;
    assert.equal(params.get('audio'), '1');
    assert.equal(params.get('subtitles'), '2');
    assert.deepEqual(calls.at(-1).subtitles, [{ index: 2 }]);
  }
  assert.equal(calls.length, 4);
});

test('external text subtitles are bounded, embedded as local inputs and removed afterward', async (t) => {
  const f = fixture(t, { media: { call: (fn) => fn() } });
  f.item.sources[0].streams[2].isExternal = true;
  f.v.src.fetchSubtitle = async () => new Response('WEBVTT\n\n00:00.000 --> 00:01.000\nhi\n');
  let sub;
  f.ff.offline = async (args) => { sub = args.subtitles[0].path; assert.ok(existsSync(sub)); writeFileSync(args.output, 'mp4'); return { ok: true }; };
  await f.service.resolve(f.v, f.item, { subtitles: '2' });
  await f.service.idle();
  assert.equal((await f.service.resolve(f.v, f.item, { subtitles: '2' })).status, 200);
  assert.equal(existsSync(sub), false);
  f.item.id = 'too-large';
  f.v.src.fetchSubtitle = async () => new Response('x'.repeat(5 * 1024 ** 2 + 1));
  await f.service.resolve(f.v, f.item, { subtitles: '2' });
  await f.service.idle();
  await assert.rejects(f.service.resolve(f.v, f.item, { subtitles: '2' }), (e) => e.status === 415);
});

test('cache count cap evicts older files and never deletes source files', async (t) => {
  const f = fixture(t, { opts: { maxEntries: 1, maxFileBytes: 100, maxBytes: 1000, minFreeBytes: 0 } });
  for (const id of ['1', '2', '3']) {
    await f.service.resolve(f.v, { ...f.item, id }, {});
    await f.service.idle();
  }
  assert.equal(readdirSync(join(f.dir, 'video-offline')).filter((n) => n.endsWith('.mp4')).length, 1);
  assert.ok(existsSync(f.item.path));
});

test('failed, oversized and timed-out exports never become ready', async (t) => {
  const f = fixture(t, { opts: { timeoutMs: 20, maxFileBytes: 100, maxBytes: 1000, minFreeBytes: 0 } });
  for (const kind of ['failure', 'size', 'timeout']) {
    f.ff.offline = async ({ output, signal }) => {
      if (kind === 'timeout') await new Promise((r) => signal.addEventListener('abort', r, { once: true }));
      writeFileSync(output, kind === 'size' ? 'x'.repeat(101) : 'tiny');
      return { ok: kind !== 'failure' };
    };
    const item = { ...f.item, id: kind };
    await f.service.resolve(f.v, item, {});
    await f.service.idle();
    await assert.rejects(f.service.resolve(f.v, item, {}), (e) => e.status === 415);
    assert.equal(readdirSync(join(f.dir, 'video-offline')).length, 0);
  }
});

test('disk space guards reject work without invoking the encoder', async (t) => {
  for (const opts of [{ maxBytes: 1 }, { minFreeBytes: Number.MAX_SAFE_INTEGER }]) {
    const f = fixture(t, { opts });
    await assert.rejects(f.service.resolve(f.v, f.item, {}), (e) => e.status === 507);
  }
});

test('a draining queue rechecks cache capacity before each export', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = fixture(t, { opts: { maxJobs: 8, concurrency: 1, maxFileBytes: 100, maxBytes: 300, minFreeBytes: 0 } });
  f.ff.offline = async ({ output }) => { await gate; writeFileSync(output, 'x'.repeat(90)); return { ok: true }; };
  for (let i = 0; i < 5; i++) await f.service.resolve(f.v, { ...f.item, id: String(i) }, {});
  release();
  await f.service.idle();
  const count = readdirSync(join(f.dir, 'video-offline')).filter((n) => n.endsWith('.mp4')).length;
  assert.ok(count <= 3, `cache contains ${count} exports`);
});

test('large sources can produce smaller exports within the output cap', async (t) => {
  const f = fixture(t, { opts: { maxFileBytes: 10, maxBytes: 100, minFreeBytes: 0 } });
  assert.equal((await f.service.resolve(f.v, f.item, { quality: '480' })).status, 202);
  await f.service.idle();
  assert.equal((await f.service.resolve(f.v, f.item, { quality: '480' })).body.bytes, 10);
});

test('pinned original downloads prevent exceeding the entry-count cap', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const f = fixture(t, { opts: { maxEntries: 1 } });
  f.ff.offline = async ({ output }) => { await gate; writeFileSync(output, 'mp4'); return { ok: true }; };
  await f.service.resolve(f.v, f.item, {});
  try {
    await assert.rejects(f.service.resolve(f.v, { ...f.item, id: '2' }, {}), (e) => e.status === 503);
  } finally { release(); await f.service.idle(); }
});

test('an observed preparation failure permits a fresh explicit request', async (t) => {
  const f = fixture(t);
  f.ff.offline = async () => ({ ok: false });
  await f.service.resolve(f.v, f.item, {});
  await f.service.idle();
  await assert.rejects(f.service.resolve(f.v, f.item, {}), (e) => e.status === 415);
  f.ff.offline = async ({ output }) => { writeFileSync(output, 'ok'); return { ok: true }; };
  assert.equal((await f.service.resolve(f.v, f.item, {})).status, 202);
  await f.service.idle();
  assert.equal((await f.service.resolve(f.v, f.item, {})).status, 200);
});

test('cache directory scan and configuration limits fail closed at their bounds', async (t) => {
  const f = fixture(t, { opts: { maxJobs: 1, maxEntries: 1 } });
  const cache = join(f.dir, 'video-offline');
  f.service.sweep();
  for (let i = 0; i < 44; i++) writeFileSync(join(cache, `unknown-${i}`), 'do not delete');
  assert.doesNotThrow(() => f.service.sweep());
  writeFileSync(join(cache, 'unknown-44'), 'do not delete');
  assert.throws(() => f.service.sweep(), (e) => e.status === 503);
  assert.equal(readdirSync(cache).length, 45);
  for (const opts of [{ concurrency: 9 }, { maxJobs: 257 }, { maxEntries: 4097 }, { timeoutMs: 0 }]) {
    assert.throws(() => offline.createOfflineService({ config: { dataDir: f.dir }, ff: f.ff, video: {}, opts }));
  }
});

test('file ranges, validators and invalid requests obey bounded HTTP semantics', async (t) => {
  const f = fixture(t);
  await f.service.resolve(f.v, f.item, {});
  await f.service.idle();
  const req = (headers, method = 'GET') => f.service.file(f.v, f.item, {}, new Request('http://test', { headers, method }));
  for (const range of ['bytes=10-', 'bytes=3-2', 'bytes=-0', 'bytes=0-1,4-5', 'bytes=a-b']) {
    assert.equal((await req({ range })).status, 416);
  }
  const suffix = await req({ range: 'bytes=-3' });
  assert.equal(await suffix.text(), 'ult');
  const complete = await req({ range: 'bytes=2-3', 'if-range': '"different"' });
  assert.equal(complete.status, 200);
  assert.equal(await complete.text(), 'mp4-result');
  assert.equal((await req({ 'if-none-match': complete.headers.get('etag') })).status, 304);
  assert.equal((await req({}, 'HEAD')).headers.get('content-length'), '10');
});

test('T-387 离线下载的外挂 WebVTT 落盘前整理（真片 ypm-s02e04：原样 ffmpeg 读 0 条，整理后读全）', async (t) => {
  const { readFileSync } = await import('node:fs');
  const { spawnSync } = await import('node:child_process');
  const raw = readFileSync(new URL('../fixtures/subs/ypm-s02e04-head.emby.vtt', import.meta.url), 'utf8');
  const f = fixture(t, { media: { call: (fn) => fn() } });
  f.item.sources[0].streams[2].isExternal = true;
  f.v.src.fetchSubtitle = async () => new Response(raw);
  let text;
  let path;
  f.ff.offline = async (args) => { path = args.subtitles[0].path; text = readFileSync(path, 'utf8'); writeFileSync(args.output, 'mp4'); return { ok: true }; };
  await f.service.resolve(f.v, f.item, { subtitles: '2' });
  await f.service.idle();
  const cues = (v) => v.trim().split(/\n{2,}/).slice(1).filter((b) => b.includes('-->')).length;
  for (const b of text.trim().split(/\n{2,}/).slice(1)) assert.match(b, /-->\n?.*\S/s);
  assert.equal(cues(text), cues(raw));
  if (spawnSync('ffmpeg', ['-version']).status === 0) {
    const sub = join(f.dir, 'kept.vtt');
    writeFileSync(sub, text);
    const r = spawnSync('ffmpeg', ['-v', 'error', '-i', sub, '-f', 'srt', '-'], { encoding: 'utf8' });
    assert.equal((r.stdout.match(/-->/g) ?? []).length, cues(raw));
  }
});
