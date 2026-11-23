import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  MOTION_RENDER_VERSION,
  MotionError,
  buildLiveMotionRecipe,
  buildMotionArgs,
  classifyMotionHdr,
  createMotionRenderer,
  normalizeMotionRecipe,
  parseMotionProbe,
  renderMotion,
} from '../../src/photoedit/motion.mjs';

const execFileAsync = promisify(execFile);

const sdrRaw = {
  format: { duration: '4.000', format_name: 'mov,mp4,m4a,3gp,3g2,mj2', tags: {} },
  streams: [
    { index: 0, codec_type: 'video', codec_name: 'h264', codec_tag_string: 'avc1', width: 320, height: 180, pix_fmt: 'yuv420p', avg_frame_rate: '30/1', r_frame_rate: '30/1', start_time: '0', duration: '4' },
    { index: 1, codec_type: 'audio', codec_name: 'aac', channels: 1, sample_rate: '44100', duration: '4' },
  ],
};

test('motion recipe accepts the existing PE1 fields and produces an exact trim/geometry plan', () => {
  const probe = parseMotionProbe(sdrRaw);
  const recipe = normalizeMotionRecipe({ renderVersion: 'pe-v1', tin: 1, tout: 3, rot: 1, flip: true, crop: [0.1, 0.1, 0.8, 0.8], exp: 10, hi: -10, sh: 5, con: 4, sat: 2, warm: 3 }, probe);
  assert.equal(recipe.renderVersion, 'pe-v1');
  assert.deepEqual(recipe.trim, { startSec: 1, endSec: 3 });
  const plan = buildMotionArgs({ input: '/in.mp4', output: '/out.mp4', probe, recipe, capabilities: { encoders: { libx264: true, libx265: true } } });
  assert.equal(plan.mode, 'encode');
  assert.deepEqual(plan.expected, { durationSec: 2, width: 144, height: 256 });
  assert.ok(plan.args.includes('-filter_complex'));
  assert.match(plan.args.join(' '), /trim=start=1:end=3/);
  assert.match(plan.args.join(' '), /hflip,transpose=cclock/);
  assert.match(plan.args.join(' '), /crop=144:256:18:32/);
  assert.match(plan.args.join(' '), /colorbalance=/);
});

test('motion fails closed for unconfirmed HDR and for a Live still moment cut away by trim', () => {
  const hdr = parseMotionProbe({ ...sdrRaw, streams: [{ ...sdrRaw.streams[0], pix_fmt: 'yuv420p10le', bits_per_raw_sample: 10, color_primaries: 'bt2020', color_space: 'bt2020nc' }, sdrRaw.streams[1]] });
  assert.equal(classifyMotionHdr(hdr), 'unknown-hdr');
  assert.throws(() => buildMotionArgs({ input: '/in.mp4', output: '/out.mp4', probe: hdr, recipe: { tin: 1, tout: 3 }, capabilities: { encoders: { libx264: true, libx265: true } } }), (error) => error.code === 'hdr_unconfirmed');
  const live = parseMotionProbe({ ...sdrRaw, format: { ...sdrRaw.format, tags: { 'com.apple.quicktime.still-image-time': '3.5' } } });
  live.stillPhotoTime = 3.5;
  assert.throws(() => buildMotionArgs({ input: '/in.mov', output: '/out.mov', probe: live, recipe: { tin: 0, tout: 2 }, capabilities: { encoders: { libx264: true, libx265: true } } }), (error) => error.code === 'still_photo_time_outside_trim');
  live.stillPhotoTime = 1.5;
  const protectedPlan = buildMotionArgs({ input: '/in.mov', output: '/out.mov', probe: live, recipe: { tin: 1, tout: 2 }, capabilities: { encoders: { libx264: true, libx265: true } } });
  assert.equal(protectedPlan.stillPhotoTime, 0.5);
  assert.ok(protectedPlan.args.includes('com.apple.quicktime.still-image-time=0.5'));
  assert.throws(() => normalizeMotionRecipe({ preserveMetadata: false }, live), (error) => error.code === 'unsupported_combination');
  assert.throws(() => normalizeMotionRecipe({ preserveData: false }, live), (error) => error.code === 'unsupported_combination');
  assert.throws(() => normalizeMotionRecipe({ allowDolbyVisionReencode: true }, live), (error) => error.code === 'unsupported_combination');
  const dynamic = parseMotionProbe({
    ...sdrRaw,
    streams: [{ ...sdrRaw.streams[0], pix_fmt: 'yuv420p10le', bits_per_raw_sample: 10, color_primaries: 'bt2020', color_transfer: 'smpte2084', color_space: 'bt2020nc' }],
    frames: [{ side_data_list: [{ side_data_type: 'HDR10+ Dynamic Metadata' }] }],
  });
  assert.throws(() => buildMotionArgs({ input: '/in.mp4', output: '/out.mp4', probe: dynamic, recipe: { tin: 0, tout: 1 }, capabilities: { encoders: { libx264: true, libx265: true } } }), (error) => error.code === 'dynamic_hdr_reencode_unsupported');
  const malformed = parseMotionProbe({
    ...sdrRaw,
    streams: [{ ...sdrRaw.streams[0], pix_fmt: 'yuv420p10le', bits_per_raw_sample: 10, color_primaries: 'bt2020', color_transfer: 'smpte2084', color_space: 'bt2020nc' }],
    frames: [{ side_data_list: [{ side_data_type: 'Mastering display metadata', red_x: '34000/50000' }] }],
  });
  assert.throws(() => buildMotionArgs({ input: '/in.mp4', output: '/out.mp4', probe: malformed, recipe: { tin: 0, tout: 1 }, capabilities: { encoders: { libx264: true, libx265: true } } }), (error) => error.code === 'hdr_metadata_unconfirmed');
});

test('Live recipe uses display-normalized geometry and copies the same colour controls', () => {
  const photo = { width: 1200, height: 900, displayWidth: 1200, displayHeight: 900 };
  const video = parseMotionProbe(sdrRaw);
  assert.throws(() => buildLiveMotionRecipe({ rot: 1 }, { photoProbe: photo, videoProbe: video }), (error) => error.code === 'still_photo_time_unavailable');
  const recipe = buildLiveMotionRecipe({ tin: 0.2, tout: 2, stillPhotoTime: 0.8, rot: 1, crop: [0.1, 0.2, 0.7, 0.6], exp: 12, warm: -8 }, { photoProbe: photo, videoProbe: video });
  assert.equal(recipe.livePair, true);
  assert.equal(recipe.sync.coordinateSpace, 'display-normalized');
  assert.deepEqual(recipe.sync.crop, { x: 0.1, y: 0.2, width: 0.7, height: 0.6 });
  assert.equal(recipe.sync.rotate, 90);
  assert.equal(recipe.sync.colour.exp, 12);
  assert.deepEqual(recipe.sync.photoDimensions, { width: 1200, height: 900 });
});

test('display matrix is baked in the player direction and protocol URLs are rejected', () => {
  const oriented = parseMotionProbe({
    format: { duration: '1' },
    streams: [{ ...sdrRaw.streams[0], side_data_list: [{ side_data_type: 'Display Matrix', rotation: 90 }] }],
  });
  const plan = buildMotionArgs({ input: '/in.mp4', output: '/out.mp4', probe: oriented, recipe: { exp: 1 }, capabilities: { encoders: { libx264: true, libx265: true } } });
  assert.equal(oriented.video.orientation, 90);
  assert.equal(oriented.video.displayWidth, 180);
  assert.equal(oriented.video.displayHeight, 320);
  assert.ok(!plan.args.includes('-noautorotate'));
  assert.doesNotMatch(plan.args.join(' '), /transpose=/);
  assert.throws(() => buildMotionArgs({ input: 'https://example.test/video.mp4', output: '/out.mp4', probe: oriented, recipe: {}, capabilities: { encoders: { libx264: true, libx265: true } } }), (error) => error.code === 'unsafe_input');
  assert.ok(plan.args.includes('-protocol_whitelist'));
  assert.ok(plan.args.includes('-format_whitelist'));
});

test('real local FFmpeg render preserves audio count and returns the requested path', async (t) => {
  let ffmpegPath;
  let ffprobePath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('ffmpeg/ffprobe are not installed');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'motion-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mp4');
  const output = join(dir, 'output.mp4');
  await execFileAsync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100', '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', '-y', input]);
  const result = await renderMotion({ input, output, ffmpegPath, ffprobePath, overwrite: true, recipe: { tin: 1, tout: 3, rot: 1, crop: [0.1, 0.1, 0.8, 0.8] } });
  assert.equal(result, output);
  const renderer = createMotionRenderer({ ffmpegPath, ffprobePath });
  const probe = await renderer.probe(output);
  assert.deepEqual([probe.video.width, probe.video.height, probe.audio.length], [144, 256, 1]);
  assert.ok(Math.abs(probe.durationSec - 2) < 0.15);
});

test('real local FFmpeg HDR trim keeps 10-bit HLG tags and bakes direction', async (t) => {
  let ffmpegPath;
  let ffprobePath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('ffmpeg/ffprobe are not installed');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'motion-hdr-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mp4');
  const output = join(dir, 'output.mp4');
  await execFileAsync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '2',
    '-vf', 'format=yuv420p10le', '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-profile:v', 'main10',
    '-x265-params', 'repeat-headers=1:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc',
    '-color_primaries', 'bt2020', '-color_trc', 'arib-std-b67', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-y', input,
  ]);
  await renderMotion({ input, output, ffmpegPath, ffprobePath, overwrite: true, recipe: { tin: 0.2, tout: 1.5, rot: 1 } });
  const probe = await createMotionRenderer({ ffmpegPath, ffprobePath }).probe(output);
  assert.equal(probe.hdr, 'hlg');
  assert.equal(probe.video.bitDepth, 10);
  assert.equal(probe.video.colorTransfer, 'arib-std-b67');
  assert.equal(probe.video.colorPrimaries, 'bt2020');
  assert.equal(probe.video.colorSpace, 'bt2020nc');
  assert.deepEqual([probe.video.width, probe.video.height, probe.video.orientation], [180, 320, 0]);
  assert.ok(Math.abs(probe.durationSec - 1.3) < 0.15);
});

test('real local FFmpeg PQ trim carries MDCV and MaxCLL/MaxFALL through x265', async (t) => {
  let ffmpegPath;
  let ffprobePath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('ffmpeg/ffprobe are not installed');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'motion-pq-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mp4');
  const output = join(dir, 'output.mp4');
  await execFileAsync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24', '-t', '1',
    '-vf', 'format=yuv420p10le', '-c:v', 'libx265', '-pix_fmt', 'yuv420p10le', '-profile:v', 'main10',
    '-x265-params', 'repeat-headers=1:colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc:master-display=G(13250,34500)B(7500,3000)R(34000,16000)WP(15635,16450)L(10000000,50):max-cll=1000,400',
    '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc', '-tag:v', 'hvc1', '-y', input,
  ]);
  await renderMotion({ input, output, ffmpegPath, ffprobePath, overwrite: true, recipe: { tin: 0.1, tout: 0.8 } });
  const probe = await createMotionRenderer({ ffmpegPath, ffprobePath }).probe(output);
  assert.equal(probe.hdr, 'pq');
  assert.deepEqual(probe.hdrMetadata.masteringDisplay, { valid: true, redX: 34000, redY: 16000, greenX: 13250, greenY: 34500, blueX: 7500, blueY: 3000, whitePointX: 15635, whitePointY: 16450, maxLuminance: 10000000, minLuminance: 50 });
  assert.deepEqual(probe.hdrMetadata.contentLightLevel, { valid: true, maxCLL: 1000, maxFALL: 400 });
  assert.ok(Math.abs(probe.durationSec - 0.7) < 0.15);
});

test('real local FFmpeg bakes a source display matrix once, without double-rotating it', async (t) => {
  let ffmpegPath;
  let ffprobePath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('ffmpeg/ffprobe are not installed');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'motion-orientation-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = join(dir, 'raw.mp4');
  const input = join(dir, 'oriented.mp4');
  const output = join(dir, 'output.mp4');
  await execFileAsync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=40x30', '-f', 'lavfi', '-i', 'color=c=green:s=40x30',
    '-f', 'lavfi', '-i', 'color=c=blue:s=40x30', '-f', 'lavfi', '-i', 'color=c=yellow:s=40x30',
    '-filter_complex', '[0][1][2][3]xstack=inputs=4:layout=0_0|40_0|0_30|40_30', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', raw,
  ]);
  const major = Number((await execFileAsync(ffmpegPath, ['-version'])).stdout.match(/ffmpeg version (\d+)/)?.[1]);
  const rotation = major < 6 ? ['-i', raw, '-metadata:s:v:0', 'rotate=90'] : ['-display_rotation', '90', '-i', raw];
  await execFileAsync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', ...rotation, '-c', 'copy', '-y', input]);
  const source = await createMotionRenderer({ ffmpegPath, ffprobePath }).probe(input);
  assert.equal(source.video.orientation, 90);
  await renderMotion({ input, output, ffmpegPath, ffprobePath, overwrite: true, recipe: { exp: 1 } });
  const probe = await createMotionRenderer({ ffmpegPath, ffprobePath }).probe(output);
  assert.deepEqual([probe.video.width, probe.video.height, probe.video.orientation], [60, 80, 0]);
  // A 90° counterclockwise turn puts the original green top-right tile at top left.
  const { stdout: rgb } = await execFileAsync(ffmpegPath, [
    '-v', 'error', '-i', output, '-vf', 'crop=8:8:8:8,scale=1:1', '-frames:v', '1',
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
  ], { encoding: 'buffer' });
  assert.ok(rgb[1] > rgb[0] + 60 && rgb[1] > rgb[2] + 60, 'the displayed top-left tile must be green');
});

test('renderer identity path is a stream copy and keeps the original dimensions', async (t) => {
  let ffmpegPath;
  let ffprobePath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
  } catch {
    t.skip('ffmpeg/ffprobe are not installed');
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'motion-copy-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.mp4');
  const output = join(dir, 'output.mp4');
  await execFileAsync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=30', '-t', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', input]);
  await renderMotion({ input, output, ffmpegPath, ffprobePath, overwrite: true, recipe: {} });
  const probe = await createMotionRenderer({ ffmpegPath, ffprobePath }).probe(output);
  assert.deepEqual([probe.video.width, probe.video.height], [320, 180]);
});

assert.equal(MOTION_RENDER_VERSION, 'motion-ffmpeg-v1');



