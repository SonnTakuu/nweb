import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normItem } from '../../src/media/emby.mjs';
import { planPlayback } from '../../src/media/negotiation.mjs';

function item(codec, profile, container = 'mkv') {
  return normItem({ Id: '1', Type: 'Movie', Container: container, MediaStreams: [
    { Type: 'Video', Index: 0, Codec: codec, Profile: profile },
    { Type: 'Audio', Index: 1, Codec: 'eac3', IsDefault: true },
    { Type: 'Audio', Index: 2, Codec: 'aac' },
  ] });
}

const caps = { hevc: false, hevc10: false, av1: false, audio: ['ec-3', 'aac'] };
const plan = (source, capabilities = {}, opts = {}) => planPlayback(source, { capabilities: { ...caps, ...capabilities }, ...opts });

test('HEVC Main and Main 10 negotiate separately; unknown depth is conservative', () => {
  assert.equal(plan(item('hevc', 'Main', 'mov'), { hevc: true }).playbackInfo.mode, 'direct');
  assert.equal(plan(item('hevc', 'Main 10'), { hevc: true }).videoCodec, 'h264');
  assert.equal(plan(item('hevc'), { hevc: true }).videoCodec, 'h264');
  const p = plan(item('hevc', 'Main 10'), { hevc10: true });
  assert.equal(p.playbackInfo.mode, 'remux');
  assert.equal(p.videoCodec, 'hevc');
});

test('AV1 capability permits copy; unsupported audio alone preserves video', () => {
  assert.equal(plan(item('av1')).playbackInfo.mode, 'transcode');
  assert.equal(plan(item('av1'), { av1: true }).playbackInfo.mode, 'remux');
  const p = plan(item('av1', null, 'mp4'), { av1: true, audio: ['aac'] });
  assert.deepEqual(p.playbackInfo, { mode: 'transcode', reason: 'audio-codec' });
  assert.equal(p.copyVideo, true);
  assert.equal(p.copyAudio, false);
  assert.equal(p.audioCodec, 'aac');
});

test('alternate audio uses HLS; reduced quality disables video copy', () => {
  const source = item('h264', null, 'mp4');
  const alternate = plan(source, {}, { audio: 2 });
  assert.deepEqual(alternate.playbackInfo, { mode: 'remux', reason: 'audio-track' });
  assert.equal(alternate.audioIndex, 2);
  const reduced = plan(source, {}, { quality: '720' });
  assert.equal(reduced.copyVideo, false);
  assert.equal(reduced.copyAudio, true);
  assert.equal(reduced.maxHeight, 720);
});

test('H.264 with AAC/MP3 uses MPEG-TS segments; HEVC copy and AC-3 stay fMP4', () => {
  // Emby 4.10.2 restarts an fMP4 transcode on every segment after a mid-file start.
  assert.equal(plan(item('hevc', 'Main 10'), {}, { audio: 2 }).segmentContainer, 'ts');
  assert.equal(plan(item('h264', null, 'mp4'), {}, { audio: 2, quality: '360' }).segmentContainer, 'ts');
  assert.equal(plan(item('hevc', 'Main 10'), { hevc10: true }, { audio: 2 }).segmentContainer, 'mp4');
  assert.equal(plan(item('h264', null, 'mkv')).audioCodec, 'eac3');
  assert.equal(plan(item('h264', null, 'mkv')).segmentContainer, 'mp4');
});

// T-146: colour. AVPlayer cannot show 'hev1' HEVC in MP4 (the shell then falls back to mpv, which renders HDR as washed-out SDR).
const hdr = (tag, codec = 'hevc', extra = {}) => normItem({ Id: '1', Type: 'Movie', Container: 'mp4', MediaStreams: [
  { Type: 'Video', Index: 0, Codec: codec, Profile: 'Main 10', BitDepth: 10, CodecTag: tag, VideoRange: 'HDR 10', ...extra },
  { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true },
] });

test('hev1 HEVC in MP4 goes through HLS video copy; hvc1 and dvh1 stay direct', () => {
  const caps10 = { hevc10: true, audio: ['aac'] };
  const a = plan(hdr('hev1'), caps10);
  assert.deepEqual(a.playbackInfo, { mode: 'remux', reason: 'container' });
  assert.equal(a.copyVideo, true);
  assert.equal(a.videoCodec, 'hevc');
  assert.equal(a.segmentContainer, 'mp4');
  assert.equal(plan(hdr('dvhe'), caps10).playbackInfo.mode, 'remux');
  assert.equal(plan(hdr('hvc1'), caps10).playbackInfo.mode, 'direct');
  assert.equal(plan(hdr('dvh1', 'hevc', { VideoRange: 'DolbyVision', ExtendedVideoType: 'DolbyVision', ExtendedVideoSubTypeDescription: 'Profile 8.1 (HDR10 compatible)' }), caps10).playbackInfo.mode, 'direct');
});

test('Dolby Vision without an HDR10 base layer (profile 5) is not copied; with a base layer it is', () => {
  const dv = (desc) => hdr('hvc1', 'hevc', { VideoRange: 'DolbyVision', ExtendedVideoType: 'DolbyVision', ExtendedVideoSubTypeDescription: desc });
  const caps10 = { hevc10: true, audio: ['aac'] };
  const p5 = plan(dv('Profile 5'), caps10);
  assert.equal(p5.copyVideo, false);
  assert.equal(p5.videoCodec, 'h264');
  assert.equal(p5.playbackInfo.reason, 'video-codec');
  const p81 = plan(dv('Profile 8.1 (HDR10 compatible)'), caps10);
  assert.equal(p81.copyVideo, true);
  assert.equal(p81.videoCodec, 'hevc');
});

test('SDR and plain HDR10 hvc1 sources negotiate exactly as before', () => {
  const caps10 = { hevc10: true, audio: ['aac'] };
  assert.equal(plan(hdr('hvc1', 'hevc', { VideoRange: 'SDR' }), caps10).playbackInfo.mode, 'direct');
  assert.equal(plan(hdr('hvc1'), caps10).playbackInfo.mode, 'direct');
  assert.equal(plan(item('h264', null, 'mp4'), {}).playbackInfo.mode, 'direct');
});
