import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createPhotoVersionVault } from '../../src/photoedit/vault.mjs';

test('stages and streams a checksum-verified photo', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = createPhotoVersionVault({ dataDir: dir });
  const bytes = Buffer.from('photo bytes');
  const snapshot = { checksum: createHash('sha1').update(bytes).digest('base64'), id: 'asset' };
  const descriptor = await vault.stage({ serverId: 'server', photoId: 'photo', assetId: 'asset', snapshot, response: new Response(bytes, { headers: { 'content-type': 'image/jpeg' } }) });
  assert.equal(descriptor.checksum, snapshot.checksum);
  assert.equal(descriptor.size, bytes.length);
  assert.deepEqual(descriptor.snapshot, snapshot);
  const result = await vault.read(descriptor);
  const chunks = []; for await (const chunk of result.stream) chunks.push(chunk);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.equal(result.type, 'image/jpeg');
});


test('read rejects same-size corruption', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = createPhotoVersionVault({ dataDir: dir });
  const descriptor = await vault.stage({ serverId: 's', photoId: 'p', assetId: 'a', snapshot: {}, response: new Response('original') });
  await writeFile(join(dir, 'photoedit-vault', descriptor.file), 'corrupt!');
  await assert.rejects(vault.read(descriptor), /corrupt|invalid/i);
});

test('rejects corrupt existing content-addressed file instead of reusing it', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = createPhotoVersionVault({ dataDir: dir });
  const args = { serverId: 's', photoId: 'p', assetId: 'a', snapshot: {} };
  const first = await vault.stage({ ...args, response: new Response('original') });
  await writeFile(join(dir, 'photoedit-vault', first.file), 'corrupted');
  await assert.rejects(vault.stage({ ...args, response: new Response('original') }), /corrupt|invalid/i);
});


test('isolates photos, reuses identical content, prunes only unreferenced versions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = createPhotoVersionVault({ dataDir: dir });
  const stage = (photoId, assetId, bytes) => vault.stage({ serverId: 's', photoId, assetId, response: new Response(bytes), snapshot: {} });
  const original = await stage('p', 'a', 'one');
  const duplicate = await stage('p', 'b', 'one');
  const prev = await stage('p', 'c', 'two');
  const other = await stage('other', 'a', 'two');
  assert.equal(original.file, duplicate.file);
  assert.notEqual(prev.file, other.file);
  assert.equal((await stat(join(dir, 'photoedit-vault', original.file))).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'photoedit-vault', original.file.split('/')[0]))).mode & 0o777, 0o700);
  await assert.rejects(vault.prune({ serverId: 's', photoId: 'p', keep: [other] }));
  await vault.prune({ serverId: 's', photoId: 'p', keep: [original] });
  await assert.rejects(vault.read(prev), { code: 'ENOENT' });
  const readable = await vault.read(other); readable.stream.destroy();
  await vault.removePhoto('s', 'p');
  await assert.rejects(vault.read(original), { code: 'ENOENT' });
  const surviving = await vault.read(other); surviving.stream.destroy();
});

test('failure and stream interruption leave no temporary files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = createPhotoVersionVault({ dataDir: dir });
  const args = { serverId: 's', photoId: 'p', assetId: 'a' };
  await assert.rejects(vault.stage({ ...args, response: new Response('bytes'), snapshot: { checksum: 'wrong' } }), /checksum/);
  const broken = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1])); c.error(new Error('interrupted')); } });
  await assert.rejects(vault.stage({ ...args, response: new Response(broken), snapshot: {} }), /interrupted/);
  const [key] = await readdir(join(dir, 'photoedit-vault'));
  assert.deepEqual(await readdir(join(dir, 'photoedit-vault', key)), []);
  await assert.rejects(vault.read({ file: '../../etc/passwd' }), /descriptor/);
});

test('rejects streams exceeding 128 MiB and cleans up', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'photo-vault-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const vault = createPhotoVersionVault({ dataDir: dir });
  let n = 0; const chunk = new Uint8Array(1024 * 1024);
  const body = new ReadableStream({ pull(c) { if (n++ < 129) c.enqueue(chunk); else c.close(); } });
  await assert.rejects(vault.stage({ serverId: 's', photoId: 'p', assetId: 'a', response: new Response(body), snapshot: {} }), /128 MiB/);
  const [key] = await readdir(join(dir, 'photoedit-vault'));
  assert.deepEqual(await readdir(join(dir, 'photoedit-vault', key)), []);
});


test('each durability barrier failure prevents a descriptor',async t=>{
 const dir=await mkdtemp(join(tmpdir(),'vault-sync-'));t.after(()=>rm(dir,{recursive:true,force:true}));
 for(let fail=1;fail<=4;fail++){let calls=0;const vault=createPhotoVersionVault({dataDir:dir,syncHandle:async h=>{if(++calls===fail)throw Error('sync failed');await h.sync();}});await assert.rejects(vault.stage({serverId:'s',photoId:'p'+fail,assetId:'a',snapshot:{},response:new Response('bytes')}),/sync failed/);assert.equal(calls,fail);}
});
