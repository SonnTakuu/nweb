import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, lstat, open, readdir, rm, link, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const MAX_BYTES = 128 * 1024 * 1024;
const FILE = /^([a-f0-9]{64})\/([a-f0-9]{40})$/;
const sha256 = value => createHash('sha256').update(value).digest('hex');

export function createPhotoVersionVault({ dataDir, syncHandle = handle => handle.sync() }) {
  if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('dataDir required');
  const root = join(resolve(dataDir), 'photoedit-vault');
  function photoKey(serverId, photoId) {
    if (typeof serverId !== 'string' || !serverId || typeof photoId !== 'string' || !photoId) throw new TypeError('serverId and photoId required');
    return sha256(JSON.stringify([serverId, photoId]));
  }
  async function directory(path) {
    await mkdir(path, { mode: 0o700 });
  }
  async function ensureDir(path) {
    try { await directory(path); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    const st = await lstat(path);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077)) throw new Error('unsafe vault directory');
  }
  async function prepare(key) {
    await mkdir(resolve(dataDir), { recursive: true, mode: 0o700 });
    await ensureDir(root);
    await ensureDir(join(root, key));
    for (const dir of [resolve(dataDir), root]) { const handle = await open(dir, constants.O_RDONLY); try { await syncHandle(handle); } finally { await handle.close(); } }
  }
  function parse(descriptor) {
    const match = typeof descriptor?.file === 'string' && FILE.exec(descriptor.file);
    if (!match) throw new Error('invalid vault descriptor');
    return { key: match[1], hash: match[2], path: join(root, match[1], match[2]) };
  }
  async function safeDir(key) {
    const st = await lstat(join(root, key));
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077)) throw new Error('unsafe vault directory');
  }
  return {
    async stage({ serverId, photoId, assetId, response, snapshot }) {
      const key = photoKey(serverId, photoId);
      if (typeof assetId !== 'string' || !assetId) throw new TypeError('assetId required');
      if (!response || response.status !== 200 || !response.body) throw new Error('invalid photo response');
      await prepare(key);
      const dir = join(root, key), temp = join(dir, `.tmp-${randomUUID()}`);
      let file, reader;
      try {
        file = await open(temp, 'wx', 0o600);
        reader = response.body.getReader();
        const hash = createHash('sha1'); let size = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_BYTES) throw new Error('photo exceeds 128 MiB');
          hash.update(value);
          await file.writeFile(value);
        }
        const digest = hash.digest();
        const checksum = digest.toString('base64');
        if (snapshot?.checksum != null && snapshot.checksum !== checksum) throw new Error('checksum mismatch');
        await syncHandle(file); await file.close(); file = null;
        const name = digest.toString('hex');
        try { await link(temp, join(dir, name)); } catch (e) {
          if (e.code !== 'EEXIST') throw e;
          const existing = await open(join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
          try {
            const st = await existing.stat();
            if (!st.isFile() || (st.mode & 0o077) || st.size !== size) throw new Error('corrupt vault file');
            const check = createHash('sha1');
            for await (const chunk of existing.createReadStream({ autoClose: false })) check.update(chunk);
            if (check.digest('hex') !== name) throw new Error('corrupt vault file');
          } finally { await existing.close(); }
        }
        const dirHandle = await open(dir, constants.O_RDONLY); try { await syncHandle(dirHandle); } finally { await dirHandle.close(); }
        return { file: `${key}/${name}`, checksum, mime: response.headers.get('content-type') || 'application/octet-stream', size, snapshot };
      } finally {
        if (reader) { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        if (file) await file.close().catch(() => {});
        await unlink(temp).catch(e => { if (e.code !== 'ENOENT') throw e; });
      }
    },
    async read(descriptor) {
      const { key, hash, path } = parse(descriptor);
      await safeDir(key);
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = await handle.stat();
        if (!st.isFile() || (st.mode & 0o077) || st.size !== descriptor.size) throw new Error('invalid vault file');
        const check = createHash('sha1');
        for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) check.update(chunk);
        const digest = check.digest();
        if (digest.toString('hex') !== hash || digest.toString('base64') !== descriptor.checksum) throw new Error('corrupt vault file');
        return { stream: handle.createReadStream({ start: 0 }), size: st.size, type: descriptor.mime, filename: 'photo' };
      } catch (e) { await handle.close(); throw e; }
    },
    async prune({ serverId, photoId, keep = [] }) {
      const key = photoKey(serverId, photoId), dir = join(root, key);
      const retained = new Set(keep.map(d => { const p = parse(d); if (p.key !== key) throw new Error('descriptor belongs to another photo'); return p.hash; }));
      try { await safeDir(key); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      for (const name of await readdir(dir)) if (/^[a-f0-9]{40}$/.test(name) && !retained.has(name)) await unlink(join(dir, name));
    },
    async removePhoto(serverId, photoId) {
      const key = photoKey(serverId, photoId);
      try { await safeDir(key); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
      await rm(join(root, key), { recursive: true, force: true });
    },
  };
}
