import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, truncate, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createMacRenderClient } from '../../src/photoedit/mac-render-client.mjs';
import { PHOTO_EDIT_MAX_BYTES } from '../../src/photoedit/validator.mjs';

test('the renderer rejects an oversized original before sending and preserves an existing output on reply errors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mac-render-limit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'source.heic'), output = join(dir, 'result.heic');
  await writeFile(input, '');
  await truncate(input, PHOTO_EDIT_MAX_BYTES + 1);
  await writeFile(output, 'previous');
  let response;
  let calls = 0;
  const client = createMacRenderClient({
    url: 'https://renderer.example.test', token: 'fixture-token-for-test', env: {},
    fetchImpl: async () => { calls++; return response; },
  });
  const render = () => client.stillRender({ input, output, recipe: {} });
  await assert.rejects(render, { code: 'edit_limit' });
  assert.equal(calls, 0);
  await writeFile(input, 'synthetic');
  response = new Response('short', { headers: {
    'content-type': 'application/octet-stream', 'content-length': String(PHOTO_EDIT_MAX_BYTES + 1),
    'x-render-report': Buffer.from('{"format":"public.heic"}').toString('base64url'),
  } });
  await assert.rejects(render, { code: 'edit_limit' });
  response = Response.json({ ok: true });
  await assert.rejects(render);
  assert.equal(calls, 2);
  assert.equal(await readFile(output, 'utf8'), 'previous');
});


