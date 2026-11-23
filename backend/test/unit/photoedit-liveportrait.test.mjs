import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  LIVE_PORTRAIT_MASK_VERSION,
  LIVE_PORTRAIT_RENDER_VERSION,
  LivePortraitError,
  assertReliablePortraitMask,
  buildLivePortraitRecipe,
  createLivePortraitRenderer,
  renderLiveMovieFile,
  normalizeLivePortraitRecipe,
  stampLiveStillFile,
} from '../../src/photoedit/liveportrait.mjs';
import { createSyntheticStillFixture } from '../../src/photoedit/still.mjs';

const execFileAsync = promisify(execFile);

// The integration runner opts into its isolated Mac service. Ordinary unit
// runs must never forward fixtures to an instance's configured analyzer.
function swiftCompilerForTest() {
  if (process.platform !== 'darwin') {
    if (process.env.NWEB_TEST_REMOTE_RENDER === '1') return undefined;
    throw new Error('remote renderer tests require an isolated Mac service');
  }
  return execFileSync('which', ['swiftc'], { encoding: 'utf8' }).trim();
}

async function createSyntheticLiveFixture(directory, ffmpegPath, renderer, portraitImage) {
  const motionInput = join(directory, 'motion-source.mov');
  const motionOutput = join(directory, 'synthetic-live.mov');
  const stillOutput = join(directory, 'synthetic-live.jpg');
  await execFileAsync(ffmpegPath, [
    '-hide_banner', '-loglevel', 'error', '-loop', '1', '-i', portraitImage,
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100', '-t', '1.5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '2', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-y', motionInput,
  ]);
  await renderer.packageLivePhoto({
    stillInput: portraitImage, motionInput, stillOutput, motionOutput,
    assetIdentifier: '123e4567-e89b-12d3-a456-426614174099', stillPhotoTime: 0.5,
  });
  return motionOutput;
}

test('Live Portrait normalizes one beauty recipe for both halves without persisting face data', () => {
  const recipe = buildLivePortraitRecipe({ beauty: { smooth: 40, bright: 0.25 }, rot: 1, crop: [0.1, 0.05, 0.8, 0.9] }, {
    photoProbe: { width: 1200, height: 900 },
    videoProbe: { video: { width: 640, height: 480 }, durationSec: 2, stillPhotoTime: 0.8 },
  });
  assert.equal(recipe.renderVersion, LIVE_PORTRAIT_RENDER_VERSION);
  assert.deepEqual(recipe.beauty, {
    smooth: 0.4,
    bright: 0.25,
    mask: LIVE_PORTRAIT_MASK_VERSION,
    requireReliableMask: true,
    maxFaces: 5,
    temporal: 'iou-exponential-v1',
  });
  assert.equal(recipe.smooth, 40);
  assert.equal(recipe.bright, 25);
  assert.deepEqual(recipe.sync.photoDimensions, { width: 1200, height: 900 });
  assert.deepEqual(recipe.sync.videoDimensions, { width: 640, height: 480 });
  assert.equal(recipe.faceMask, undefined);
  assert.equal(recipe.faces, undefined);
});

test('portrait masks fail closed unless Vision landmarks and protected regions are present', () => {
  assert.throws(() => assertReliablePortraitMask(null), error => error instanceof LivePortraitError && error.code === 'portrait_mask_unavailable');
  assert.throws(() => assertReliablePortraitMask({ reliable: true, coordinateSpace: 'normalized', algorithm: 'vision-face-landmarks-v1', width: 100, height: 100, faces: [] }), error => error.code === 'portrait_mask_unavailable');
  const valid = assertReliablePortraitMask({
    reliable: true,
    coordinateSpace: 'normalized',
    algorithm: 'vision-face-landmarks-v1',
    width: 640,
    height: 480,
    faces: [{
      box: [0.2, 0.2, 0.8, 0.9],
      contour: [[0.3, 0.3], [0.5, 0.95], [0.7, 0.3]],
      protectedRegions: [[[0.4, 0.65], [0.45, 0.67], [0.42, 0.63]]],
    }],
  });
  assert.equal(valid.width, 640);
  assert.equal(valid.faces.length, 1);
});

test('renderLiveMovieFile reads the source time and shifts it after trim without inventing zero', async () => {
  const calls = [];
  const worker = {
    async inspect() { return { contentIdentifier: 'source-id', stillPhotoTime: 0.7 }; },
    async renderVideo(args) { calls.push(args); return { output: args.output, frames: 3, faceMask: 'not-required', contentIdentifierWritten: true, stillImageTimeTrackWritten: true }; },
  };
  const result = await renderLiveMovieFile({ input: '/tmp/in.mov', output: '/tmp/out.mov', recipe: { tin: 0.2, tout: 0.9 }, assetIdentifier: 'operation-id', renderer: worker });
  assert.equal(result.sourceAssetIdentifier, 'source-id');
  assert.equal(result.sourceStillPhotoTime, 0.7);
  assert.ok(Math.abs(result.stillPhotoTime - 0.5) < 1e-9);
  assert.ok(Math.abs(calls[0].stillPhotoTime - 0.5) < 1e-9);
  assert.equal(calls[0].requirePortraitMask, false);
});

test('renderLiveMovieFile rejects a MOV with missing native pairing metadata', async () => {
  const worker = { async inspect() { return { contentIdentifier: null, stillPhotoTime: null }; } };
  await assert.rejects(renderLiveMovieFile({ input: '/tmp/in.mov', output: '/tmp/out.mov', assetIdentifier: 'operation-id', renderer: worker }), error => error.code === 'live_metadata_missing');
});

test('renderLiveMovieFile can use the existing motion renderer for non-beauty SDR clips, then stamps native metadata', async () => {
  const calls = [];
  const worker = {
    async inspect() { return { contentIdentifier: 'source-id', stillPhotoTime: 0.7 }; },
    async stampMotion(args) { calls.push(['stamp', args]); return { output: args.output, assetIdentifier: args.assetIdentifier, stillPhotoTime: args.stillPhotoTime, roundTripVerified: true, contentIdentifierWritten: true, stillImageTimeTrackWritten: true }; },
  };
  const motionRenderer = async args => calls.push(['render', args]);
  const result = await renderLiveMovieFile({ input: '/tmp/in.mov', output: '/tmp/out.mov', recipe: { tin: 0.2, tout: 0.9 }, assetIdentifier: 'operation-id', renderer: worker, motionRenderer });
  assert.equal(result.assetIdentifier, 'operation-id');
  assert.ok(calls.some(([kind]) => kind === 'render'));
  assert.ok(calls.some(([kind, args]) => kind === 'stamp' && Math.abs(args.stillPhotoTime - 0.5) < 1e-9));
});

test('native Live packaging writes content identifier and a timed still-image-time track', async t => {
  let ffmpegPath;
  let ffprobePath;
  let swiftcPath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
    swiftcPath = swiftCompilerForTest();
  } catch {
    t.skip('Mac test renderer or FFmpeg unavailable');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'liveportrait-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const motionInput = join(directory, 'motion.mov');
  const stillInput = join(directory, 'still.jpg');
  const motionOutput = join(directory, 'motion-out.mov');
  const stillOutput = join(directory, 'still-out.jpg');
  await execFileAsync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=44100', '-t', '3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-shortest', '-y', motionInput]);
  await execFileAsync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:size=320x180', '-frames:v', '1', '-y', stillInput]);
  const renderer = createLivePortraitRenderer({ swiftcPath });
  t.after(() => renderer.close());
  const id = '123e4567-e89b-12d3-a456-426614174000';
  const result = await renderer.packageLivePhoto({
    stillInput,
    motionInput,
    stillOutput,
    motionOutput,
    assetIdentifier: id,
    stillPhotoTime: 1.2,
  });
  assert.equal(result.roundTripVerified, true);
  assert.equal(result.contentIdentifierWritten, true);
  assert.equal(result.stillImageTimeTrackWritten, true);
  const probe = JSON.parse((await execFileAsync(ffprobePath, [
    '-v', 'error', '-show_entries', 'format_tags:stream=index,codec_type,start_time,duration:stream_tags', '-of', 'json', motionOutput,
  ])).stdout);
  assert.equal(probe.format.tags['com.apple.quicktime.content.identifier'], id);
  assert.ok(probe.streams.some(stream => stream.codec_type === 'audio' && Math.abs(Number(stream.duration) - 3) < 0.05), 'audio track was not preserved');
  assert.ok(probe.streams.some(stream => stream.codec_type === 'data' && Math.abs(Number(stream.start_time) - 1.2) < 0.02), 'timed metadata track missing');
  await stat(stillOutput);
});

test('native portrait video refuses a synthetic non-face clip instead of blurring the frame', async t => {
  let ffmpegPath;
  let swiftcPath;
  try {
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    swiftcPath = swiftCompilerForTest();
  } catch {
    t.skip('Mac test renderer or FFmpeg unavailable');
    return;
  }
  const directory = await mkdtemp(join(tmpdir(), 'liveportrait-mask-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'synthetic.mov');
  const output = join(directory, 'output.mov');
  await execFileAsync(ffmpegPath, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=10', '-t', '0.4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-y', input]);
  const renderer = createLivePortraitRenderer({ swiftcPath });
  t.after(() => renderer.close());
  await assert.rejects(renderer.renderVideo({ input, output, recipe: { smooth: 40 } }), error => ['portrait_mask_unavailable', 'render_failed'].includes(error.code));
  await assert.rejects(stat(output));
});

test('synthetic SDR Live Portrait sample uses the FFmpeg/Vision fallback', async t => {
  let ffprobePath;
  let ffmpegPath;
  let swiftcPath;
  try {
    ffprobePath = execFileSync('which', ['ffprobe'], { encoding: 'utf8' }).trim();
    ffmpegPath = execFileSync('which', ['ffmpeg'], { encoding: 'utf8' }).trim();
    swiftcPath = swiftCompilerForTest();
  } catch { t.skip('Mac test renderer or ffprobe unavailable'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'liveportrait-public-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, 'output.mov');
  const renderer = createLivePortraitRenderer({ swiftcPath });
  t.after(() => renderer.close());
  const portraitImage = fileURLToPath(new URL('../fixtures/liveportrait/grace-hopper.jpg', import.meta.url));
  const input = await createSyntheticLiveFixture(directory, ffmpegPath, renderer, portraitImage);
  const result = await renderLiveMovieFile({ input, output, recipe: { smooth: 40, bright: 20, rot: 1, flip: true, crop: [0,0,0.8,0.75] }, assetIdentifier: '123e4567-e89b-12d3-a456-426614174099', renderer });
  assert.equal(result.stillPhotoTime, 0.5);
  const probe = JSON.parse((await execFileAsync(ffprobePath, ['-v', 'error', '-show_entries', 'format=duration:stream=index,codec_type,duration,start_time,width,height', '-of', 'json', output])).stdout);
  const video=probe.streams.find(stream=>stream.codec_type==='video');
  assert.deepEqual([video.width,video.height],[360,288]);
  assert.ok(probe.streams.some(stream => stream.codec_type === 'audio' && Math.abs(Number(stream.duration) - 1.5) < 0.05));
  assert.ok(probe.streams.some(stream => stream.codec_type === 'data' && Math.abs(Number(stream.start_time) - 0.5) < 0.02));
});

test('synthetic HDR Display P3/ISO gain-map stamp preserves the HDR payload', async t => {
  try { swiftCompilerForTest(); } catch { t.skip('Mac test renderer unavailable'); return; }
  const directory = await mkdtemp(join(tmpdir(), 'liveportrait-hdr-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'reference-p3.heic');
  await createSyntheticStillFixture(input);
  const renderer = createLivePortraitRenderer();
  t.after(() => renderer.close());
  const report = await stampLiveStillFile({ input, output: join(directory, 'output.heic'), assetIdentifier: '123e4567-e89b-12d3-a456-426614174111', renderer });
  assert.equal(report.hdrPreserved, true);
  assert.equal(report.verified, true);
});



