// 0.6.11：ffmpeg 命令行的拼法、日志解析、切点选择、链接与「;」查询的解析（纯函数，不起进程）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseProbe, planEncode, targetBitrate, buildEncodeArgs, buildCopyArgs, buildFrameArgs, buildSnapArgs, parseSnapLog, buildSoundArgs, parseSoundLog, chooseSnap, progressSeconds, createFfmpeg } from '../../src/video/ffmpeg.mjs';
import { fmtTime, watchUrl, mdLink, parseVideoLinks, parseCards, parseEmbedQuery, safeFileBase, sourceTitle } from '../../src/video/links.mjs';
import { parsePathMap } from '../../src/video/path-map.mjs';
import { loadConfig, ConfigError } from '../../src/config.mjs';

const probe4k = parseProbe({
  format: { duration: '60.000000', bit_rate: '30285000', format_name: 'mov,mp4,m4a,3gp,3g2,mj2' },
  streams: [
    { codec_type: 'video', codec_name: 'hevc', width: 3840, height: 2160, pix_fmt: 'yuv420p10le', avg_frame_rate: '60/1', r_frame_rate: '60/1', bit_rate: '29946544', color_transfer: 'smpte2084', color_primaries: 'bt2020', color_space: 'bt2020nc' },
    { codec_type: 'audio', codec_name: 'aac', channels: 2 }, { codec_type: 'audio', codec_name: 'truehd', channels: 8 },
    { codec_type: 'video', codec_name: 'mjpeg', disposition: { attached_pic: 1 } },
  ],
});

test('ffprobe 的输出读成要用的那几项：时长、编码、色深、帧率、音轨；封面图不算视频流', () => {
  assert.deepEqual([probe4k.durationSec, probe4k.video.codec, probe4k.video.w, probe4k.video.h, probe4k.video.fps, probe4k.video.bitDepth, probe4k.video.bitrate], [60, 'hevc', 3840, 2160, 60, 10, 29946544]);
  assert.deepEqual(probe4k.audio, [{ codec: 'aac', channels: 2 }, { codec: 'truehd', channels: 8 }]);
  assert.equal(parseProbe({ streams: [{ codec_type: 'audio', codec_name: 'mp3' }] }).video, null);
  assert.equal(parseProbe({ streams: [{ codec_type: 'video', codec_name: 'h264', pix_fmt: 'yuv420p', avg_frame_rate: '0/0', r_frame_rate: '30000/1001' }] }).video.fps, 30000 / 1001);
});

test('重新编码的命令：example host 实测过的 Quick Sync 参数原样在里面（HEVC Main10、veryfast、低功耗、无重排 B 帧、async 8、全程在显存）', () => {
  const plan = planEncode(probe4k);
  assert.deepEqual([plan.codec, plan.outTenBit, plan.decoder, plan.bitrate, plan.gop], ['hevc', true, 'hevc_qsv', 29946544, 120]);
  const a = buildEncodeArgs({ input: '/in/a.mkv', output: '/out/b.mp4', startSec: 754.2, durationSec: 35.8, plan, device: '/dev/dri/renderD128' });
  const s = a.join(' ');
  for (const part of ['-init_hw_device vaapi=va:/dev/dri/renderD128 -init_hw_device qsv=qs@va -hwaccel qsv -hwaccel_device qs -hwaccel_output_format qsv -c:v hevc_qsv -ss 754.200 -i /in/a.mkv -t 35.800',
    '-c:v hevc_qsv -profile:v main10', '-b:v 29946544 -maxrate 29946544 -bufsize 29946544 -g 120 -preset veryfast -low_power 1 -bf 0 -extbrc 0 -look_ahead_depth 0 -async_depth 8',
    '-color_primaries bt2020 -color_trc smpte2084 -colorspace bt2020nc', '-map 0:v:0 -map 0:a?', '-c:a:0 copy', '-c:a:1 aac -b:a:1 384000', '-movflags +faststart -f mp4 -y /out/b.mp4']) {
    assert.ok(s.includes(part), part);
  }
  assert.ok(!s.includes('hwupload') && !s.includes('-vf'));
  // -ss 在 -i 之前（精确到帧的输入定位）
  assert.ok(a.indexOf('-ss') < a.indexOf('-i'));
});

test('别的输入：8-bit H.264 出 H.264；没有硬件解码器的编码走软件解码再上传显存；强制 h264 时 10-bit 用硬件转 8-bit；码率夹在 1–60 Mbps', () => {
  const h264 = { durationSec: 10, bitrate: 8e6, video: { codec: 'h264', w: 1920, h: 1080, fps: 29.97, bitDepth: 8, bitrate: null }, audio: [] };
  const p1 = planEncode(h264);
  assert.deepEqual([p1.codec, p1.decoder, p1.outTenBit, p1.bitrate, p1.gop, p1.color], ['h264', 'h264_qsv', false, 7600000, 60, null]);
  const s1 = buildEncodeArgs({ input: 'i', output: 'o', startSec: 0, durationSec: 5, plan: p1 }).join(' ');
  assert.ok(s1.includes('-c:v h264_qsv -profile:v high') && !s1.includes('main10') && !s1.includes('-c:a'));
  const odd = { ...h264, video: { ...h264.video, codec: 'prores', bitDepth: 10 } };
  const p2 = planEncode(odd);
  assert.deepEqual([p2.codec, p2.decoder, p2.outTenBit], ['hevc', null, true]);
  const s2 = buildEncodeArgs({ input: 'i', output: 'o', startSec: 0, durationSec: 5, plan: p2 }).join(' ');
  assert.ok(s2.includes('-filter_hw_device qs') && s2.includes('-vf format=p010le,hwupload=extra_hw_frames=64') && !s2.includes('-hwaccel qsv'));
  const p3 = planEncode(probe4k, { clipCodec: 'h264' });
  assert.deepEqual([p3.codec, p3.convertTo8bit, p3.outTenBit], ['h264', true, false]);
  assert.ok(buildEncodeArgs({ input: 'i', output: 'o', startSec: 0, durationSec: 5, plan: p3 }).join(' ').includes('-vf vpp_qsv=format=nv12'));
  assert.equal(planEncode({ ...h264, video: { ...h264.video, codec: 'hevc' } }, { clipCodec: 'auto' }).codec, 'hevc');
  assert.equal(planEncode({ audio: [], video: null }), null);
  assert.equal(targetBitrate({ video: { w: 3840, h: 2160 } }), 30e6);
  assert.equal(targetBitrate({ video: { w: 1280, h: 720 } }), 5e6);
  assert.equal(targetBitrate({ bitrate: 200e6, video: {} }), 60e6);
  assert.equal(targetBitrate({ video: { bitrate: 1000 } }), 1e6);
});

test('直接截取、取帧、吸附分析的命令；进度、吸附日志的解析', () => {
  assert.equal(buildCopyArgs({ input: 'i.mkv', output: 'o.mkv', startSec: 5, durationSec: 10 }).join(' '),
    '-hide_banner -nostdin -loglevel error -progress pipe:1 -nostats -ss 5.000 -i i.mkv -t 10.000 -map 0:v:0 -map 0:a? -c copy -sn -dn -avoid_negative_ts make_zero -y o.mkv');
  assert.ok(buildFrameArgs({ input: 'i', atSec: 12.5, width: 640 }).join(' ').includes('-ss 12.500 -i i -frames:v 1 -an -sn -vf scale=640:-2'));
  assert.ok(!buildFrameArgs({ input: 'i', atSec: 1 }).includes('-vf'));
  const snap = buildSnapArgs({ input: 'i', fromSec: 751.2, durationSec: 6 });
  assert.ok(snap.join(' ').startsWith('-hide_banner -nostdin -loglevel info -threads 0 -skip_loop_filter all -flags2 fast -ss 751.200 -i i -t 6.000'));
  assert.ok(snap.includes('-filter_complex'));
  assert.equal(progressSeconds('frame=1\nout_time_us=1500000\nprogress=continue\nout_time_us=2500000\n'), 2.5);
  assert.equal(progressSeconds('progress=end'), null);
  const log = `[Parsed_blackdetect_1 @ 0x1] black_start:0.8 black_end:1.3 black_duration:0.5
[Parsed_blackdetect_3 @ 0x2] black_start:4 black_end:4.2 black_duration:0.2
[Parsed_showinfo_5 @ 0x3] n:   0 pts:  27000 pts_time:2.7     duration: 1 fmt:yuv420p
[Parsed_showinfo_5 @ 0x3] config in time_base: 1/60`;
  assert.deepEqual(parseSnapLog(log, 751.2), { black: [{ start: 752, end: 752.5 }], white: [{ start: 755.2, end: 755.4 }], scenes: [753.9] });
});

test('挑切点：黑 / 白场优先于场景突变；同类取最近的；超出前后 3 秒的不算；止点的场景突变取前一帧', () => {
  const a = { black: [{ start: 752, end: 752.5 }, { start: 756, end: 756.2 }], white: [{ start: 754.0, end: 754.2 }], scenes: [754.3, 760] };
  assert.deepEqual(chooseSnap(a, 754.2, { role: 'start', fps: 60 }), { requestedSec: 754.2, snappedSec: 754.1, reason: 'white' });
  assert.deepEqual(chooseSnap({ black: [], white: [], scenes: [754.3, 753] }, 754.2, { role: 'start', fps: 60 }), { requestedSec: 754.2, snappedSec: 754.3, reason: 'scene' });
  assert.deepEqual(chooseSnap({ black: [], white: [], scenes: [755] }, 754.2, { role: 'end', fps: 50 }), { requestedSec: 754.2, snappedSec: 754.98, reason: 'scene' });
  assert.deepEqual(chooseSnap({ black: [{ start: 760, end: 761 }], white: [], scenes: [700] }, 754.2), { requestedSec: 754.2, snappedSec: null, reason: null });
});

test('机器上没有 ffmpeg：available() 为 false，不抛错', async () => {
  const logs = [];
  const ff = createFfmpeg({ ffmpegPath: '/nonexistent/ffmpeg', ffprobePath: '/nonexistent/ffprobe', log: (l) => logs.push(l) });
  assert.equal(await ff.available(), false);
  assert.equal(await ff.probe('/nope'), null);
  assert.equal(await ff.frame('/nope', 1), null);
  assert.equal(logs.length, 1);
});

test('链接与时间点：写法、解析（不看 slug）、卡片去重', () => {
  assert.deepEqual([0, 7, 754.9, 3600, 3723].map(fmtTime), ['0:00', '0:07', '12:34', '1:00:00', '1:02:03']);
  assert.equal(watchUrl({ videos: 'cinema' }, '4711', { t: 754.9 }), '/cinema/~watch/4711?t=754');
  assert.equal(watchUrl(null, 'a-b', { card: true }), '/videos/~watch/a-b?card=1');
  assert.equal(watchUrl(null, 'x', { t: 5, card: true }), '/videos/~watch/x?t=5&card=1');
  assert.equal(mdLink('a [b]\nc', '/u'), '[a b c](/u)');
  const text = `[A - 12:34](/videos/~watch/1?t=754)
[卡](/cinema/~watch/9001?card=1) 和 [旧 slug](/old-name/x/~watch/77?t=3&card=1)
[重复](https://nweb.test/videos/~watch/9001?t=5&card=1) [不是](/videos/watch/5?card=1) [card=10](/videos/~watch/6?card=10)`;
  assert.deepEqual(parseVideoLinks(text).map((l) => [l.itemId, l.startSec, l.card]), [['1', 754, false], ['9001', 0, true], ['77', 3, true], ['9001', 5, true], ['6', 0, false]]);
  assert.deepEqual(parseCards(text).map((l) => [l.itemId, l.startSec, l.text]), [['9001', 0, '卡'], ['77', 3, '旧 slug']]);
  assert.equal(safeFileBase('红楼梦 S01E12 - 12:34'), '红楼梦 S01E12 - 12-34');
  assert.equal(safeFileBase('  ..a/b\\c?*  '), 'a-b-c--');
  assert.equal(safeFileBase('...'), 'video');
  assert.equal(sourceTitle({ kind: 'episode', name: 'Pilot', series: { name: '红楼梦', season: 1, episode: 12 } }), '红楼梦 S01E12');
  assert.equal(sourceTitle({ kind: 'movie', name: 'Alpha', series: null }), 'Alpha');
});

test('「;」查询的拆法：时间点（含全角）、季集、其余是搜索词', () => {
  assert.deepEqual(parseEmbedQuery('红楼梦 s01e12 [12:34]'), { text: '红楼梦', season: 1, episode: 12, startSec: 754 });
  assert.deepEqual(parseEmbedQuery('红楼梦 ［１：０２：０３］ S1E2'), { text: '红楼梦', season: 1, episode: 2, startSec: 3723 });
  assert.deepEqual(parseEmbedQuery('show 2x05 [754]'), { text: 'show', season: 2, episode: 5, startSec: 754 });
  assert.deepEqual(parseEmbedQuery('  Alien3 ses01e1  '), { text: 'Alien3 ses01e1', season: null, episode: null, startSec: null });
  assert.deepEqual(parseEmbedQuery(''), { text: '', season: null, episode: null, startSec: null });
});

test('NWEB_MEDIA_PATH_MAP 等环境变量：默认值、写法检查', () => {
  assert.deepEqual(parsePathMap('/media=/mnt/media; /media/tv=/mnt/tv/'), [{ from: '/media/tv', to: '/mnt/tv' }, { from: '/media', to: '/mnt/media' }]);
  assert.deepEqual(parsePathMap(''), []);
  assert.throws(() => parsePathMap('media=/x'));
  const env = { NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb.example.org', NWEB_DB_PATH: '/data/nweb.db', NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: 'a'.repeat(64) };
  assert.deepEqual(loadConfig(env).videoEnv, { ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe', hwDevice: '/dev/dri/renderD128', pathMap: [] });
  const c = loadConfig({ ...env, NWEB_FFMPEG_PATH: '/usr/lib/jellyfin-ffmpeg/ffmpeg', NWEB_MEDIA_PATH_MAP: '/mnt/emby=/library' });
  assert.deepEqual([c.videoEnv.ffmpegPath, c.videoEnv.pathMap], ['/usr/lib/jellyfin-ffmpeg/ffmpeg', [{ from: '/mnt/emby', to: '/library' }]]);
  assert.throws(() => loadConfig({ ...env, NWEB_MEDIA_PATH_MAP: 'x' }), ConfigError);
});

test('T-344 声音起止：静音检测日志读成 sound_start / sound_end', () => {
  const log = '[silencedetect @ 0x1] silence_start: 2.5\n[silencedetect @ 0x1] silence_end: 4.1 | silence_duration: 1.6\n[silencedetect @ 0x1] silence_start: 9.75';
  assert.deepEqual(parseSoundLog(log, 100), [{ t: 102.5, kind: 'sound_end' }, { t: 104.1, kind: 'sound_start' }, { t: 109.75, kind: 'sound_end' }]);
  assert.deepEqual(parseSoundLog('', 5), []);
  assert.ok(buildSoundArgs({ input: '/x.mp4', fromSec: 3, durationSec: 12 }).includes('-vn'));
});

test('T-344 真 ffmpeg：窗口里没有场景突变也能读出声音起止（没装 ffmpeg 就跳过）', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('没有 ffmpeg');
  const dir = mkdtempSync(join(tmpdir(), 't344-'));
  try {
    const f = join(dir, 'a.mp4');
    const made = spawnSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=10:d=8', '-f', 'lavfi', '-i', 'sine=f=440:d=8', '-af', "volume='if(between(t,3,5),0,1)':eval=frame", '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', f]);
    assert.equal(made.status, 0, String(made.stderr));
    const a = await createFfmpeg({}).analyze(f, { fromSec: 0, durationSec: 8 });
    assert.ok(a, '没有场景突变时分析不该失败');
    assert.deepEqual(a.scenes, []);
    const near = (k, v) => a.sounds.some((s) => s.kind === k && Math.abs(s.t - v) < 0.2);
    assert.ok(near('sound_end', 3) && near('sound_start', 5), JSON.stringify(a.sounds));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
