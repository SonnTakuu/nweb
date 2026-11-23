import { randomBytes, createHash } from 'node:crypto';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { AppError } from '../errors.mjs';
import { sniff, sanitizeFilename } from '../store/filetype.mjs';
import { missing, badField } from './views.mjs';
import { scanSecrets, text } from './validate.mjs';

export const FILE_LIMIT = 10 * 1024 * 1024;
export function createCollabFiles({ store, config, inbox, chatStore }) {
  const { db, now } = store;
  const root = resolve(join(config.dataDir, 'collab'));
  function put(bytes, claimed, name = 'screenshot.png') {
    if (bytes.length > FILE_LIMIT) throw new AppError(413, 'too_large', '图片最多 10 MiB');
    const type = sniff(bytes);
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(type) || claimed !== type) throw badField('file', '只接受内容类型一致的 PNG/JPEG/WebP');
    text(name, 'name', 200, true); scanSecrets(name, 'name');
    const id = `cf_${randomBytes(16).toString('hex')}`;
    mkdirSync(root, { recursive: true });
    const path = join(root, id);
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
    try {
      db.prepare('INSERT INTO nweb_collab_file(id,name,type,size,path,created_ms) VALUES(?,?,?,?,?,?)').run(id, sanitizeFilename(name, type), type, bytes.length, path, now());
    } catch (error) { unlinkSync(path); throw error; }
    return { fileId: id, name: sanitizeFilename(name, type), size: bytes.length, type };
  }
  function owner(id) {
    const r = db.prepare('SELECT * FROM nweb_collab_file WHERE id=?').get(id);
    if (!r || !resolve(r.path).startsWith(`${root}/`)) throw missing();
    try { return { bytes: readFileSync(r.path), type: r.type }; } catch { throw missing(); }
  }
  function attachment(seq, n) {
    const item = inbox.get(seq).item;
    if (!['say', 'say_edit'].includes(item.kind) || !/^\d{1,2}$/.test(String(n))) throw missing();
    if (!item.say?.files?.some(f => f.n === Number(n))) throw missing();
    const msg = chatStore.getMsgByUid(item.say.msgUid);
    if (!msg || msg.recalled_ms != null || msg.file_id == null) throw missing();
    const r = db.prepare('SELECT * FROM nweb_chat_file WHERE id=? AND conv_id=? AND msg_id=?').get(msg.file_id, msg.conv_id, msg.id);
    if (!r) throw missing();
    const opened = chatStore.openFile(r);
    if (!opened) throw missing();
    return { opened, type: r.mime, name: r.filename };
  }
  function sweep() {
    const rows = db.prepare('SELECT * FROM nweb_collab_file WHERE created_ms<? ORDER BY created_ms LIMIT 1000').all(now() - 7 * 86400_000);
    for (const r of rows) {
      const used = db.prepare("SELECT 1 FROM nweb_collab_card c,json_each(c.body,'$.see.images') image WHERE json_extract(image.value,'$.fileId')=? LIMIT 1").get(r.id);
      if (!used && resolve(r.path).startsWith(`${root}/`)) {
        try { unlinkSync(r.path); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        db.prepare('DELETE FROM nweb_collab_file WHERE id=?').run(r.id);
      }
    }
  }
  return { put, owner, attachment, sweep, hash: bytes => createHash('sha256').update(bytes).digest('hex') };
}
