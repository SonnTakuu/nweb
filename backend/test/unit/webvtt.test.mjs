// T-387（Yes, Prime Minister 的外挂 SRT 在外壳里不显示）：Emby 转出的 WebVTT 里有「空行截断」的字幕，外壳 mpv（ffmpeg）读到就整份丢掉。
// 样片：fixtures/subs/ypm-s02e04-head.*（真片 Yes, Prime Minister S02E04 的 .chs.srt 开头，和测试 Emby 4.10.2 对它给出的 WebVTT 开头）；
// 完整样片在测试 Emby（DXP emby-testlib）「剧集」库：Yes, Prime Minister/Season 2、Yes Minister/Season 1（见 docs/test-samples.md）。
// 本机装了 ffmpeg 就用它当裁判（mpv 用的就是它的 WebVTT 解析）；没装的跳过那几条。

import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { cleanWebVtt } from '../../src/media/webvtt.mjs';

const fx = (n) => readFileSync(new URL(`../fixtures/subs/${n}`, import.meta.url));
const EMBY_VTT = fx('ypm-s02e04-head.emby.vtt').toString('utf8');

const ffmpegOk = spawnSync('ffmpeg', ['-version']).status === 0;
function ffmpegCues(vtt) {
  const dir = mkdtempSync(join(tmpdir(), 'webvtt-'));
  const f = join(dir, 'in.vtt');
  writeFileSync(f, vtt);
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', f, '-f', 'srt', '-'], { encoding: 'utf8' });
  return (r.stdout.match(/-->/g) ?? []).length;
}
const blocks = (v) => v.trim().split(/\n{2,}/).slice(1);
const cuesIn = (v) => blocks(v).filter((b) => b.includes('-->')).length;

describe('cleanWebVtt', () => {
  test('真片：Emby 的 WebVTT 里第一条字幕被空行截断（孤块）；整理后每块都是「时间轴＋文字」，条数不变，文字不丢', () => {
    const orphans = blocks(EMBY_VTT).filter((b) => !b.includes('-->'));
    assert.equal(orphans.length, 1, '样片应带着那个孤块');
    const out = cleanWebVtt(EMBY_VTT);
    assert.match(out, /^WEBVTT\n\n/);
    for (const b of blocks(out)) assert.match(b, /^\d\d:\d\d\.\d{3} --> \d\d:\d\d\.\d{3}\n.+/s);
    assert.equal(cuesIn(out), cuesIn(EMBY_VTT));
    assert.match(out, /00:06\.677 --> 00:11\.546\n-==www\.RagBear\.com==-\n是, 首相 {2}第2季第4集\n\n00:13\.803/);
  });

  test('孤块在中间、多个孤块、没有任何文字的字幕：并回上一条 / 丢掉空字幕；时间轴不动', () => {
    const v = 'WEBVTT\n\n00:01.000 --> 00:02.000\na\n\n00:03.000 --> 00:04.000\n\nb1\nb2\n\n00:05.000 --> 00:06.000\n\n00:07.000 --> 00:08.000\nd\n\nstray\n\n';
    assert.equal(cleanWebVtt(v), 'WEBVTT\n\n00:01.000 --> 00:02.000\na\n\n00:03.000 --> 00:04.000\nb1\nb2\n\n00:07.000 --> 00:08.000\nd\nstray\n');
  });

  test('正常的 WebVTT（含 cue id、NOTE、CRLF、BOM、带小时的时间轴）原样不动文字', () => {
    const v = '\uFEFFWEBVTT - x\r\n\r\nNOTE hi\r\n\r\nc1\r\n01:00:01.000 --> 01:00:02.000 align:start\r\nline1\r\nline2\r\n\r\n00:03.000 --> 00:04.000\r\nz\r\n';
    assert.equal(cleanWebVtt(v), 'WEBVTT - x\n\nNOTE hi\n\nc1\n01:00:01.000 --> 01:00:02.000 align:start\nline1\nline2\n\n00:03.000 --> 00:04.000\nz\n');
  });

  test('不是 WebVTT 的内容原样交出（不猜）', () => {
    assert.equal(cleanWebVtt('hello\r\n\r\nworld'), 'hello\n\nworld');
  });

  test('ffmpeg（mpv 的字幕解析）：原样的 Emby 输出读出 0 条，整理后读出全部', { skip: !ffmpegOk && '本机没有 ffmpeg' }, () => {
    assert.equal(ffmpegCues(EMBY_VTT), 0);
    assert.equal(ffmpegCues(cleanWebVtt(EMBY_VTT)), cuesIn(EMBY_VTT));
  });
});
