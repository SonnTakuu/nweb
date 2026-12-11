// T-475 第 2 步：路由表——这些片子必须由服务器「只换封装」（复制视频流）交系统播放器，不转码；只有带样式 ASS、图片字幕、罕见编码才留给 mpv。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normItem } from '../../src/media/emby.mjs';
import { planPlayback } from '../../src/media/negotiation.mjs';
import { addSubtitleRendition } from '../../src/media/http.mjs';

const caps = { hevc: true, hevc10: true, av1: false, audio: ['aac', 'ac-3', 'ec-3', 'mp3'] };
function it({ container, codec, tag, depth = 8, audio = 'aac', subs = [] }) {
  return normItem({ Id: '1', Type: 'Movie', Container: container, MediaStreams: [
    { Type: 'Video', Index: 0, Codec: codec, CodecTag: tag, BitDepth: depth },
    { Type: 'Audio', Index: 1, Codec: audio, IsDefault: true },
    ...subs.map((s, i) => ({ Type: 'Subtitle', Index: 2 + i, ...s })),
  ] });
}
const plan = (source, extra = {}) => planPlayback(source, { capabilities: caps, ...extra });

test('MKV H.264 / HEVC（AAC、AC-3）：只换封装，不转码', () => {
  for (const [codec, depth] of [['h264', 8], ['hevc', 8], ['hevc', 10]]) {
    for (const audio of ['aac', 'ac3', 'eac3']) {
      const p = plan(it({ container: 'matroska,webm', codec, depth, audio }));
      assert.equal(p.playbackInfo.mode, 'remux', `${codec}/${depth}/${audio}`);
      assert.equal(p.copyVideo, true); assert.equal(p.copyAudio, true);
    }
  }
});

test('标成 hev1 的 HEVC MP4：只换封装（Emby 改标 hvc1）', () => {
  const p = plan(it({ container: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'hevc', tag: 'hev1', depth: 10 }));
  assert.equal(p.playbackInfo.mode, 'remux'); assert.equal(p.copyVideo, true);
});

test('外挂 SRT：embedSubtitle 把直通的 MP4 也改走 HLS，字幕放进 HLS；不带 embedSubtitle 时行为不变', () => {
  const src = it({ container: 'mp4', codec: 'h264', subs: [{ Codec: 'srt', IsExternal: true, Language: 'chi' }] });
  assert.equal(plan(src, { subtitle: 2 }).playbackInfo.mode, 'direct');
  const p = plan(src, { subtitle: 2, embedSubtitle: true });
  assert.equal(p.playbackInfo.mode, 'remux'); assert.equal(p.embedSubtitle, true); assert.equal(p.subtitleIndex, -1); assert.equal(p.copyVideo, true);
  const mkv = plan(it({ container: 'matroska', codec: 'h264', subs: [{ Codec: 'subrip' }] }), { subtitle: 2, embedSubtitle: true });
  assert.equal(mkv.playbackInfo.mode, 'remux'); assert.equal(mkv.embedSubtitle, true);
});

test('留给 mpv 的：ASS 带样式不嵌入；图片字幕烧录；embedSubtitle 类型不对报 400', () => {
  const ass = plan(it({ container: 'matroska', codec: 'h264', subs: [{ Codec: 'ass' }] }), { subtitle: 2, embedSubtitle: true });
  assert.equal(ass.embedSubtitle, false);
  const pgs = plan(it({ container: 'matroska', codec: 'h264', subs: [{ Codec: 'pgssub' }] }), { subtitle: 2, embedSubtitle: true });
  assert.equal(pgs.embedSubtitle, false); assert.equal(pgs.playbackInfo.reason, 'subtitle-burn');
  assert.throws(() => plan(it({ container: 'mp4', codec: 'h264' }), { embedSubtitle: 'yes' }), /embedSubtitle/);
});

test('addSubtitleRendition：主播放列表加字幕组并给每条 STREAM-INF 挂上；媒体播放列表和已有字幕轨不动', () => {
  const master = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,CODECS="hvc1.1.6.L93,mp4a.40.2"\nmain.m3u8?x=1\n';
  const out = addSubtitleRendition(master, { uri: '/api/videos/item/1/subtitles/2?format=hls', name: '中文 "字幕"', lang: 'zh' });
  assert.match(out, /#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="nwsub",NAME="中文  字幕 ",LANGUAGE="zh",DEFAULT=YES,AUTOSELECT=YES,FORCED=NO,URI="\/api\/videos\/item\/1\/subtitles\/2\?format=hls"/);
  assert.match(out, /BANDWIDTH=1000,CODECS="hvc1.1.6.L93,mp4a.40.2",SUBTITLES="nwsub"\nmain.m3u8/);
  assert.equal(addSubtitleRendition(out, { uri: 'u', name: 'n' }), out);
  const mediaPl = '#EXTM3U\n#EXTINF:6,\nseg0.mp4\n';
  assert.equal(addSubtitleRendition(mediaPl, { uri: 'u', name: 'n' }), mediaPl);
  assert.doesNotMatch(addSubtitleRendition(master, { uri: 'u', name: 'n', lang: 'bad lang' }), /LANGUAGE=/);
});

// ---- hev1 → hvc1 改标 ----
import { findTagOffset, retagStream } from '../../src/media/hev1-retag.mjs';
const box = (type, ...kids) => { const body = Buffer.concat(kids); const h = Buffer.alloc(8); h.writeUInt32BE(8 + body.length, 0); h.write(type, 4, 'latin1'); return Buffer.concat([h, body]); };
function fakeMp4(tag) {
  const entry = Buffer.concat([(() => { const b = Buffer.alloc(8); b.writeUInt32BE(8 + 70, 0); b.write(tag, 4, 'latin1'); return b; })(), Buffer.alloc(70)]);
  const stsd = box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  return Buffer.concat([box('ftyp', Buffer.from('isom0000isom', 'latin1')), box('free', Buffer.alloc(30)), box('moov', box('trak', box('mdia', box('minf', box('stbl', stsd))))), box('mdat', Buffer.alloc(5000, 7))]);
}
const reader = (file) => async (s, n) => file.subarray(s, Math.min(file.length, s + n));

test('hev1/dvhe 的位置能在 moov 里找到；hvc1 的文件不用改', async () => {
  const f = fakeMp4('hev1'); const t = await findTagOffset(reader(f));
  assert.equal(t.from, 'hev1'); assert.equal(t.to, 'hvc1'); assert.equal(f.toString('latin1', t.offset, t.offset + 4), 'hev1');
  assert.equal((await findTagOffset(reader(fakeMp4('dvhe')))).to, 'dvh1');
  assert.equal(await findTagOffset(reader(fakeMp4('hvc1'))), null);
  assert.equal(await findTagOffset(reader(Buffer.alloc(0))), null);
});

test('转发任意 Range 时只改标签那四个字节（含标签被切在两块之间）', async () => {
  const f = fakeMp4('hev1'); const t = await findTagOffset(reader(f));
  for (const [a, b, chunk] of [[0, f.length, 1000], [0, f.length, 3], [t.offset - 5, t.offset + 9, 2], [t.offset + 2, t.offset + 20, 4], [t.offset + 4, f.length, 7]]) {
    const part = f.subarray(a, b);
    const parts = []; for (let i = 0; i < part.length; i += chunk) parts.push(new Uint8Array(part.subarray(i, i + chunk)));
    const out = Buffer.from(await new Response(retagStream(new ReadableStream({ start(c) { parts.forEach((p) => c.enqueue(p)); c.close(); } }), a, t)).arrayBuffer());
    const want = Buffer.from(f); want.write('hvc1', t.offset, 'latin1');
    assert.ok(out.equals(want.subarray(a, b)), `range ${a}-${b} chunk ${chunk}`);
  }
});

test('retag=true 的原生外壳：hev1 MP4 仍直通（URL 带 retag=1）；没带 retag 仍走 HLS；其他容器不受影响', () => {
  const src = it({ container: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'hevc', tag: 'hev1', depth: 8 });
  assert.equal(plan(src).playbackInfo.mode, 'remux');
  const p = plan(src, { retag: true });
  assert.equal(p.playbackInfo.mode, 'direct'); assert.equal(p.retag, true);
  assert.equal(plan(it({ container: 'matroska', codec: 'hevc', tag: 'hev1' }), { retag: true }).playbackInfo.mode, 'remux');
  assert.equal(plan(it({ container: 'mp4', codec: 'hevc', tag: 'hvc1' }), { retag: true }).retag, false);
  assert.throws(() => plan(src, { retag: 1 }), /retag/);
});

test('嵌入字幕时服务器从 0 起转（续播位置由播放器自己 seek）；不嵌入时照旧按 startSec', () => {
  const src = it({ container: 'mp4', codec: 'h264', subs: [{ Codec: 'srt', IsExternal: true }] });
  assert.equal(plan(src, { subtitle: 2, embedSubtitle: true, startSec: 123 }).startSec, 0);
  assert.equal(plan(src, { startSec: 123 }).startSec, 123);
});
