import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import sharp from 'sharp';
import { createPhotoEditValidators, PHOTO_EDIT_MAX_BYTES } from '../../src/photoedit/validator.mjs';

const validators = createPhotoEditValidators({sharp});
const sample = sharp({create:{width:120, height:80, channels:3, background:'#a04b31'}});
const jpeg = await sample.clone().jpeg().toBuffer();
const source = {ok:true, hdr:'sdr', mime:'image/jpeg', width:120, height:80, depth:8};
const request = {asset:{id:'photo', originalMimeType:'image/jpeg'}, adapter:{original:async () => new Response(jpeg)}};

test('the default validator reads actual source bytes and refuses a gain map even without Immich HDR flags', async () => {
  assert.deepEqual(await validators.validateSource(request), source);
  // ISO 21496-1 APP2 marker in an otherwise decodable JPEG, with no help from the asset DTO.
  const marker = Buffer.from('urn:iso:std:iso:ts:21496:-1\0');
  const header = Buffer.from([0xff,0xe2,0,marker.length+2]);
  const hdr = Buffer.concat([jpeg.subarray(0,2), header, marker, jpeg.subarray(2)]);
  const adapter = {original:async (_cred, _id, edited) => new Response(edited ? jpeg : hdr)};
  assert.equal((await validators.validateSource({...request, edits:{edits:[{}]}, adapter})).reason, 'hdr_requires_verified_renderer');
  assert.equal((await validators.validateSource({...request, asset:{originalMimeType:'image/heic'}})).reason, 'unsupported_format');
});

test('output validation checks decoded pixels, dimensions, file type, and size before accepting an upload', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photoedit-validator-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const path = join(dir,'out.jpg');
  await writeFile(path,jpeg);
  const input = {path, source, size:jpeg.length, mime:'image/jpeg'};
  assert.deepEqual(await validators.validateOutput(input), {ok:true,hdr:'sdr',mime:'image/jpeg',width:120,height:80});
  assert.equal((await validators.validateOutput({...input,mime:'image/png'})).ok,false);
  assert.equal((await validators.validateOutput({...input,size:PHOTO_EDIT_MAX_BYTES+1})).ok,false);
  assert.equal((await validators.validateOutput({...input,recipe:{faceTransform:{sourceWidth:1}}})).ok,false);
  await writeFile(path,jpeg.subarray(0,-12));
  assert.equal((await validators.validateOutput({...input,size:jpeg.length-12})).ok,false);
});
