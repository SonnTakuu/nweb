import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as ffmpeg from '../../src/video/ffmpeg.mjs';

test('probe preserves the HEVC codec tag for original compatibility decisions', () => {
  for (const codecTag of ['hev1', 'hvc1']) {
    const result = ffmpeg.parseProbe({ streams: [{ codec_type: 'video', codec_name: 'hevc', codec_tag_string: codecTag }] });
    assert.equal(result.video.codecTag, codecTag);
  }
});

test('offline executor rejects a successful but truncated export using ffprobe double', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-exec-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'fake-ffmpeg');
  writeFileSync(bin, `#!${process.execPath}\nconsole.log('out_time_us=10000000');\n`);
  chmodSync(bin, 0o700);
  const probe = join(dir, 'fake-probe');
  writeFileSync(probe, `#!${process.execPath}\nconsole.log(JSON.stringify({format:{duration:'10'},streams:[{codec_type:'video',codec_name:'h264'}]}));\n`);
  chmodSync(probe, 0o700);
  const ff = ffmpeg.createFfmpeg({ ffmpegPath: bin, ffprobePath: probe });
  const result = await ff.offline({ input: 'fake-in', output: 'fake-out', mode: 'remux', durationSec: 100 });
  assert.equal(result.ok, false);
});

test('offline remux tags probed HEVC video as hvc1', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-hevc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'fake-ffmpeg');
  const captured = join(dir, 'args.json');
  writeFileSync(bin, `#!${process.execPath}\nrequire('fs').writeFileSync(${JSON.stringify(captured)}, JSON.stringify(process.argv.slice(2)));\n`);
  chmodSync(bin, 0o700);
  const probe = join(dir, 'fake-probe');
  writeFileSync(probe, `#!${process.execPath}\nconsole.log(JSON.stringify({format:{duration:'100'},streams:[{codec_type:'video',codec_name:'hevc'}]}));\n`);
  chmodSync(probe, 0o700);
  const ff = ffmpeg.createFfmpeg({ ffmpegPath: bin, ffprobePath: probe });
  assert.equal((await ff.offline({ input: 'in', output: 'out', mode: 'remux', transcodeAudio: true, durationSec: 100 })).ok, true);
  const args = JSON.parse(readFileSync(captured, 'utf8'));
  assert.equal(args[args.indexOf('-tag:v') + 1], 'hvc1');
  assert.equal(args[args.indexOf('-c:v') + 1], 'copy');
  assert.equal(args[args.indexOf('-c:a') + 1], 'aac');
});

test('offline logs when input or output duration is unavailable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'offline-duration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'fake-ffmpeg');
  writeFileSync(bin, `#!${process.execPath}\n`);
  chmodSync(bin, 0o700);
  const probe = join(dir, 'fake-probe');
  writeFileSync(probe, `#!${process.execPath}\nconsole.log(JSON.stringify({streams:[{codec_type:'video',codec_name:'h264'}]}));\n`);
  chmodSync(probe, 0o700);
  const logs = [];
  const ff = ffmpeg.createFfmpeg({ ffmpegPath: bin, ffprobePath: probe, log: (line) => logs.push(line) });
  assert.equal((await ff.offline({ input: 'in', output: 'out', mode: 'remux' })).ok, false);
  assert.match(logs.join('\n'), /input.*duration/i);
  assert.match(logs.join('\n'), /output.*duration/i);
});

test('offline remux transcodes only audio when requested', () => {
  const args = ffmpeg.buildOfflineArgs({ input: 'in', output: 'out', mode: 'remux', transcodeAudio: true, videoCodec: 'hevc', subtitles: [{ index: 3 }] });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value('-c:v'), 'copy');
  assert.equal(value('-c:a'), 'aac');
  assert.equal(value('-c:s'), 'mov_text');
  assert.equal(value('-tag:v'), 'hvc1');
  const copy = ffmpeg.buildOfflineArgs({ input: 'in', output: 'out', mode: 'remux', videoCodec: 'hevc' });
  assert.equal(copy[copy.indexOf('-c') + 1], 'copy');
  assert.equal(copy[copy.indexOf('-tag:v') + 1], 'hvc1');
  assert.ok(!args.includes('h264_qsv'));
});

test('offline remux maps selected internal and external subtitles', () => {
  assert.equal(typeof ffmpeg.buildOfflineArgs, 'function');
  const args = ffmpeg.buildOfflineArgs({ input: '/a.mkv', output: '/out.mp4', mode: 'remux', audio: 2,
    subtitles: [{ index: 3 }, { path: '/a.srt' }] });
  assert.deepEqual(args.filter((_, i) => i && args[i - 1] === '-map'), ['0:v:0', '0:2', '0:3', '1:s:0']);
  assert.ok(args.includes('mov_text'));
  assert.ok(args.includes('+faststart'));
  assert.ok(args.includes('-c'));
  assert.ok(!args.includes('-c:a'));
  assert.ok(!args.includes('-tag:v'));
});

test('offline command caps output, applies measured QSV tuning and normalizes dimensions', () => {
  const args = ffmpeg.buildOfflineArgs({ input: 'in', output: 'out', mode: 'transcode', quality: '480', maxBytes: 1000 });
  const value = (flag) => args[args.indexOf(flag) + 1];
  assert.equal(value('-fs'), '1000');
  assert.equal(value('-preset'), 'veryfast');
  assert.equal(value('-low_power'), '1');
  assert.equal(value('-bf'), '0');
  assert.equal(value('-async_depth'), '8');
  assert.ok(value('-vf').includes('trunc'));
});

test('offline transcode uses QSV, AAC and bounded height', () => {
  const args = ffmpeg.buildOfflineArgs({ input: 'in', output: 'out', mode: 'transcode', quality: '720' });
  assert.ok(args.includes('h264_qsv'));
  assert.ok(args.includes('aac'));
  assert.ok(args.some((arg) => arg.includes('min(720,ih)')));
  assert.equal(typeof ffmpeg.createFfmpeg().offline, 'function');
});
