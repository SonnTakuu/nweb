import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STILL_RENDER_CONTRACT,
  StillRenderError,
  createSyntheticStillFixture,
  inspectStill,
  normalizeStillRecipe,
  renderStill,
  renderStillReport,
  stillCapabilities,
} from '../../src/photoedit/still.mjs';

const remoteIntegration = process.platform !== 'darwin' && process.env.NWEB_TEST_REMOTE_RENDER === '1';
const skipNative = process.platform !== 'darwin' && !remoteIntegration;

async function prepareFixture(input) {
  if (!remoteIntegration) return createSyntheticStillFixture(input);
  await copyFile(new URL('../fixtures/liveportrait/reference-p3.heic', import.meta.url), input);
  return inspectStill(input);
}

test('still contract keeps existing editor geometry and beauty semantics', () => {
  assert.equal(STILL_RENDER_CONTRACT.apiVersion, 'still-ci-1');
  const recipe = normalizeStillRecipe({
    renderVersion: 'still-ci-1',
    parameters: { exposure: 20, smooth: 30 },
    crop: [0.1, 0.2, 0.7, 0.6],
    rot: 1,
    flip: true,
  });
  assert.deepEqual(recipe.geometry, { crop: [0.1, 0.2, 0.7, 0.6], rot: 1, flip: true });
  assert.deepEqual(recipe.parameters, { exposure: 20, smooth: 30 });
});

test('still rejects RAW before native capability probing', async () => {
  await assert.rejects(
    renderStill({ input: '/private/tmp/synthetic.dng', output: '/private/tmp/synthetic.heic', recipe: {} }),
    (error) => error instanceof StillRenderError && error.code === 'raw_not_supported',
  );
});

test('native synthetic HDR fixture keeps a verified HDR output when available', { skip: skipNative }, async (context) => {
  const capabilities = await stillCapabilities({ refresh: true });
  if (remoteIntegration) assert.equal(capabilities.enabled, true, capabilities.error ?? capabilities.reason);
  if (!capabilities.enabled) {
    context.skip(`native renderer unavailable: ${capabilities.reason}`);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'nweb-still-test-'));
  try {
    const input = join(dir, remoteIntegration ? 'fixture.heic' : 'fixture.jpg');
    const output = join(dir, 'edited.heic');
    const fixture = await prepareFixture(input);
    assert.equal(fixture.hasISOGainMap, true);
    const source = await inspectStill(input);
    assert.equal(source.hasISOGainMap, true);
    const rendered = await renderStillReport({
      input,
      output,
      recipe: {
        renderVersion: 'still-ci-1',
        parameters: { exposure: 20, highlights: -20, shadows: 15, contrast: 10, saturation: 10, warmth: 10 },
        crop: [0.05, 0.05, 0.9, 0.9],
        rot: 1,
        flip: true,
      },
    });
    assert.equal(rendered.report.hasISOGainMap, true);
    assert.equal(rendered.report.inputHDR, true);
    assert.equal(rendered.report.inputHDRStats?.superWhitePixels, null);
    const edited = await inspectStill(output);
    assert.equal(edited.hasISOGainMap, true);
    assert.deepEqual([edited.width, edited.height], [88, 116]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('native beauty controls fail closed when Vision finds no face', { skip: skipNative }, async (context) => {
  const capabilities = await stillCapabilities();
  if (remoteIntegration) assert.equal(capabilities.enabled, true, capabilities.error ?? capabilities.reason);
  if (!capabilities.enabled) {
    context.skip(`native renderer unavailable: ${capabilities.reason}`);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'nweb-still-beauty-test-'));
  try {
    const input = join(dir, remoteIntegration ? 'fixture.heic' : 'fixture.jpg');
    const output = join(dir, 'beauty.jpg');
    await prepareFixture(input);
    await assert.rejects(
      renderStill({ input, output, recipe: { parameters: { smooth: 30 } } }),
      (error) => error instanceof StillRenderError && error.code === 'render_failed' && /skin_face_detection_unavailable/.test(error.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


