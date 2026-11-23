import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import {
  GainMapError,
  ISO_GAIN_MAP_MARKER,
  XMP_CONTAINER_MARKER,
  inspectGainMap,
  readGainMapLinear,
  renderGainMapFile,
  renderGainMapJpeg,
  validateGainMapOutput,
} from '../../src/photoedit/gainmap.mjs';

const fixture = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'gainmap-input-both.jpg');
const sample = await readFile(fixture);

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
function disableMarker(bytes, marker) {
  const out = Buffer.from(bytes);
  const needle = Buffer.from(marker);
  for (let offset = 0; ; ) {
    const index = out.indexOf(needle, offset);
    if (index < 0) break;
    out[index] = 35;
    offset = index + needle.length;
  }
  return out;
}

test('inspectGainMap recognises ISO and XMP metadata independently', async () => {
  const both = await inspectGainMap(sample, { sharp });
  assert.equal(both.ok, true);
  assert.equal(both.hdr, 'hdr');
  assert.equal(both.mime, 'image/jpeg');
  assert.deepEqual(both.metadata, { iso: true, xmp: true });
  assert.equal(both.width, 216);
  assert.equal(both.height, 288);
  assert.equal(both.mapWidth, 216);
  assert.equal(both.mapHeight, 288);

  const iso = await inspectGainMap(disableMarker(sample, XMP_CONTAINER_MARKER), { sharp });
  assert.deepEqual(iso.metadata, { iso: true, xmp: false });
  const xmp = await inspectGainMap(disableMarker(sample, ISO_GAIN_MAP_MARKER), { sharp });
  assert.deepEqual(xmp.metadata, { iso: false, xmp: true });
});

test('inspectGainMap rejects SDR/non-JPEG input instead of offering an SDR fallback', async () => {
  const sdr = await sharp({ create: { width: 20, height: 12, channels: 3, background: '#345678' } }).jpeg().toBuffer();
  assert.deepEqual(await inspectGainMap(sdr, { sharp }), {
    ok: false,
    reason: 'gainmap_missing',
    message: 'JPEG has no readable gain map',
  });
  assert.equal((await inspectGainMap(Buffer.from('not-an-image'), { sharp })).reason, 'unsupported_format');
  assert.equal((await inspectGainMap(sample, { sharp: null })).reason, 'gainmap_renderer_unavailable');
});

test('validateGainMapOutput decodes the rendered HDR pixels, not only its headers', async () => {
  const result = await validateGainMapOutput({ bytes: sample, sharp });
  assert.equal(result.ok, true);
  assert.equal(result.verification.width, 216);
  assert.equal(result.verification.height, 288);
  assert.equal(result.verification.nonFinite, 0);
  assert.ok(result.verification.max > 1, `expected HDR headroom, got ${result.verification.max}`);
  assert.ok(result.verification.aboveSdr > 0);
});

test('keepGainMap synchronises geometry on both JPEG layers and leaves input untouched', async () => {
  const before = sha256(sample);
  const result = await renderGainMapJpeg(sample, {
    sharp,
    geometry: {
      crop: { left: 8, top: 8, width: 180, height: 200 },
      resize: { width: 90, height: 100 },
      rotate: 90,
      flip: true,
      flop: true,
    },
  });
  assert.equal(result.mode, 'keep');
  assert.equal(result.output.ok, true);
  assert.equal(result.output.width, 90);
  assert.equal(result.output.height, 100);
  assert.equal(result.output.mapWidth, 90);
  assert.equal(result.output.mapHeight, 100);
  assert.ok(result.output.verification.max > 1);
  assert.notEqual(sha256(result.bytes), before);
  assert.equal(sha256(sample), before);
});

test('withGainMap rebuilds a verifiable HDR JPEG for supported light/colour controls', async () => {
  const result = await renderGainMapJpeg(sample, {
    sharp,
    adjustments: { exposure: 0.25, contrast: 1.08, saturation: 1.12, temperature: 0.4 },
  });
  assert.equal(result.mode, 'rebuild');
  assert.equal(result.output.ok, true);
  assert.equal(result.output.metadata.iso || result.output.metadata.xmp, true);
  assert.equal(result.output.verification.nonFinite, 0);
  assert.ok(result.output.verification.max > 1);
});

test('unsupported tone controls are rejected without writing a downgraded JPEG', async () => {
  await assert.rejects(
    renderGainMapJpeg(sample, { sharp, adjustments: { highlights: -0.2 } }),
    (error) => error instanceof GainMapError && error.code === 'unsupported_adjustment',
  );
  await assert.rejects(
    renderGainMapJpeg(sample, { sharp, mode: 'keep', adjustments: { saturation: 1.1 } }),
    (error) => error instanceof GainMapError && error.code === 'unsupported_adjustment',
  );
});

test('readGainMapLinear exposes real float HDR pixels', async () => {
  const decoded = await readGainMapLinear(sample, { sharp });
  assert.equal(decoded.info.width, 216);
  assert.equal(decoded.info.height, 288);
  assert.equal(decoded.info.channels, 3);
  assert.equal(decoded.info.depth, 'float');
  assert.ok(decoded.data instanceof Float32Array);
  assert.ok(decoded.max > 1);
});

test('renderGainMapFile consumes peR0 fields, verifies independent geometry, and commits only a copy', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'photoedit-gainmap-file-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.jpg');
  const output = join(dir, 'output.jpg');
  await writeFixture(input, sample);
  const before = sha256(await readFile(input));
  const result = await renderGainMapFile({
    input,
    output,
    recipe: {
      parameters: {
        exp: 10,
        hi: 0,
        sh: 0,
        con: 8,
        sat: 12,
        warm: 10,
        rot: 1,
        flip: true,
        crop: [0.1, 0.05, 0.75, 0.8],
        off: { exp: 1 },
      },
    },
  });
  assert.deepEqual(result, { ok: true, mime: 'image/jpeg', width: 216, height: 173, hdr: 'hdr', path: output });
  assert.equal((await stat(output)).isFile(), true);
  assert.equal(sha256(await readFile(input)), before);
  const reread = await validateGainMapOutput({ bytes: await readFile(output), sharp });
  assert.equal(reread.ok, true);
  assert.equal(reread.width, result.width);
  assert.equal(reread.height, result.height);
  assert.ok(reread.verification.max > 1);
});

test('renderGainMapFile rejects unsupported controls and cancellation without creating output', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'photoedit-gainmap-refuse-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.jpg');
  await writeFixture(input, sample);
  const unsupported = join(dir, 'unsupported.jpg');
  await assert.rejects(
    renderGainMapFile({ input, output: unsupported, recipe: { hi: -20 } }),
    (error) => error instanceof GainMapError && error.code === 'unsupported_adjustment',
  );
  await assert.rejects(
    renderGainMapFile({ input, output: join(dir, 'cancelled.jpg'), recipe: {}, signal: AbortSignal.abort() }),
    (error) => error instanceof GainMapError && error.code === 'render_cancelled',
  );
  await assert.rejects(stat(unsupported));
});

async function writeFixture(path, bytes) {
  await writeFile(path, bytes, { flag: 'wx' });
}

function expectedSourcePixel({ x, y, width, height, rot = 0, flip = false, crop = [0, 0, 1, 1], orientation = 1 }) {
  const rotatedWidth = rot % 2 ? height : width;
  const rotatedHeight = rot % 2 ? width : height;
  const left = Math.round(rotatedWidth * crop[0]);
  const top = Math.round(rotatedHeight * crop[1]);
  const u = left + x;
  const v = top + y;
  let sourceX;
  let sourceY;
  // This is the inverse of peFxSo: the editor flips in source space before
  // its left/CCW quarter turn.  It is intentionally independent of Sharp.
  switch (rot) {
    case 0:
      sourceX = flip ? width - 1 - u : u;
      sourceY = v;
      break;
    case 1:
      sourceX = flip ? v : width - 1 - v;
      sourceY = u;
      break;
    case 2:
      sourceX = flip ? u : width - 1 - u;
      sourceY = height - 1 - v;
      break;
    case 3:
      sourceX = flip ? width - 1 - v : v;
      sourceY = height - 1 - u;
      break;
    default:
      throw new Error('bad test rotation');
  }
  // EXIF 6 is the physical-source -> displayed clockwise turn that Sharp's
  // autoOrient applies before PE1 geometry.
  if (orientation === 6) return { x: sourceY, y: height - 1 - sourceX };
  return { x: sourceX, y: sourceY };
}

async function coordinateMae(sourceBytes, outputBytes, recipe, orientation = 1) {
  const source = await readGainMapLinear(sourceBytes, { sharp });
  const output = await readGainMapLinear(outputBytes, { sharp });
  const width = source.info.width;
  const height = source.info.height;
  const crop = recipe.crop ?? [0, 0, 1, 1];
  let total = 0;
  let count = 0;
  for (let y = 0; y < output.info.height; y++) {
    for (let x = 0; x < output.info.width; x++) {
      const sourcePixel = expectedSourcePixel({ x, y, width, height, rot: recipe.rot ?? 0, flip: recipe.flip === true, crop, orientation });
      const sourceIndex = (sourcePixel.y * width + sourcePixel.x) * source.info.channels;
      const outputIndex = (y * output.info.width + x) * output.info.channels;
      for (let channel = 0; channel < 3; channel++) {
        total += Math.abs(source.data[sourceIndex + channel] - output.data[outputIndex + channel]);
        count++;
      }
    }
  }
  return total / count;
}

test('PE1 rotation/mirror/crop coordinates match independent pixel mappings', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'photoedit-gainmap-coordinates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'input.jpg');
  const output = join(dir, 'output.jpg');
  await writeFixture(input, sample);
  for (const recipe of [
    { rot: 0 },
    { rot: 1 },
    { rot: 2 },
    { rot: 3 },
    { flip: true },
    { rot: 1, flip: true, crop: [0.2, 0.1, 0.5, 0.7] },
  ]) {
    const result = await renderGainMapFile({ input, output, recipe });
    const expectedWidth = (recipe.rot ?? 0) % 2 ? 288 : 216;
    const expectedHeight = (recipe.rot ?? 0) % 2 ? 216 : 288;
    const crop = recipe.crop ?? [0, 0, 1, 1];
    const rotatedWidth = (recipe.rot ?? 0) % 2 ? 288 : 216;
    const rotatedHeight = (recipe.rot ?? 0) % 2 ? 216 : 288;
    assert.equal(result.width, Math.round(rotatedWidth * crop[2]));
    assert.equal(result.height, Math.round(rotatedHeight * crop[3]));
    assert.equal(result.width <= expectedWidth, true);
    assert.equal(result.height <= expectedHeight, true);
    const mae = await coordinateMae(sample, await readFile(output), recipe);
    assert.ok(mae < 0.02, `${JSON.stringify(recipe)} coordinate MAE ${mae}`);
  }
});

test('EXIF orientation is normalized before PE1 geometry and XMP-only input remains HDR', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'photoedit-gainmap-metadata-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oriented = await sharp(sample).keepGainMap().withMetadata({ orientation: 6 }).jpeg().toBuffer();
  const xmpOnly = disableMarker(sample, ISO_GAIN_MAP_MARKER);
  const input = join(dir, 'input.jpg');
  const orientedInput = join(dir, 'oriented.jpg');
  const output = join(dir, 'output.jpg');
  const orientedOutput = join(dir, 'oriented-output.jpg');
  await writeFixture(input, xmpOnly);
  await writeFixture(orientedInput, oriented);

  const sourceMeta = await sharp(oriented).metadata();
  assert.equal(sourceMeta.orientation, 6);
  const orientedResult = await renderGainMapFile({ input: orientedInput, output: orientedOutput, recipe: {} });
  assert.deepEqual({ width: orientedResult.width, height: orientedResult.height }, { width: 288, height: 216 });
  const orientedMae = await coordinateMae(oriented, await readFile(orientedOutput), {}, 6);
  assert.ok(orientedMae < 0.02, `EXIF coordinate MAE ${orientedMae}`);

  const xmpSource = await inspectGainMap(xmpOnly, { sharp });
  const xmpResult = await renderGainMapFile({ input, output, recipe: {} });
  const xmpOutput = await readFile(output);
  const xmpOutputReport = await inspectGainMap(xmpOutput, { sharp });
  assert.equal(xmpSource.metadata.xmp, true);
  assert.equal(xmpOutputReport.ok, true);
  assert.equal(xmpOutputReport.metadata.iso, true);
  // libvips' UHDR writer canonicalizes an XMP-only source to ISO metadata;
  // the gain map and HDR rendition must still be present, not silently SDR.
  assert.equal(xmpOutputReport.metadata.xmp, false);
  assert.equal(xmpOutputReport.hdr, 'hdr');
  assert.equal((await sharp(xmpOutput).metadata()).hasProfile, true);
  assert.equal(xmpResult.hdr, 'hdr');
});



