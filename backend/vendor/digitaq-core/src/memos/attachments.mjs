// attachment 表 + 本地文件（02 规格 §5.7）。
//
// 新附件一律 LOCAL：文件写到 <NWEB_DATA_DIR>/<reference>，reference 是相对路径（例如 assets/1767225600_a.jpg），
// 按实例设置 STORAGE.filepathTemplate 生成（默认 assets/{timestamp}_{filename}，占位符照 Memos：
// {filename}{timestamp}{year}{month}{day}{hour}{minute}{second}{uuid}；不含 {filename} 时在末尾补 /{filename}）。
// 库里 blob = NULL、storage_type = 'LOCAL'、payload = '{}'，只存相对引用。
// 有意和 Memos 不同：
//   - 模板展开后的路径必须落在数据目录里面（绝对路径、.. 一律不接受，退回默认模板）；
//   - 同一秒传同名文件时 Memos 会覆盖旧文件；这里用独占方式创建，撞名时在文件名前加上附件 uid 再写。
// 读：LOCAL（相对路径，解析后必须仍在数据目录里）和数据库存储（storage_type = ''，blob）都支持；S3 不支持（当作不存在）。
// 外链（第四批，F25）：storage_type = 'EXTERNAL'，reference = 外部 https 地址，blob = NULL、size = 0、payload = '{}'（0.26.2 的存法；
// 0.26.2 只能读、不能新建外链，新建是 NWeb 扩展）。NWeb 从不替任何人取外链的内容：open() / source() 对它返回 null（附件接口 404），
// 图片由前端经已有的外部图片代理（/api/posts/img，只给登录用户、带完整的地址守卫）显示，其他类型只给链接。

import { openSync, writeSync, closeSync, unlinkSync, mkdirSync, statSync, createReadStream } from 'node:fs';
import { resolve, sep, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { newUid, nowSec } from './codec.mjs';
import { writeTx } from '../db.mjs';
import { DEFAULT_FILEPATH_TEMPLATE } from './instance.mjs';
import { AppError } from '../errors.mjs';

const COLS = 'id, uid, creator_id, created_ts, updated_ts, filename, type, size, memo_id, storage_type, reference';
// 带上 NWeb 附表里的宽高（第二批，nweb_attachment_meta；没有就是 NULL）。
const COLS_META = `a.id, a.uid, a.creator_id, a.created_ts, a.updated_ts, a.filename, a.type, a.size, a.memo_id, a.storage_type, a.reference,
                   x.width, x.height, g.lat, g.lng, g.taken_at`;
// 0.6.11：再带上拍摄位置（nweb_attachment_geo；前端交上来的 lat / lng / takenAt，没有就是 NULL）。
const FROM_META = 'attachment a LEFT JOIN nweb_attachment_meta x ON x.attachment_id = a.id LEFT JOIN nweb_attachment_geo g ON g.attachment_id = a.id';

// 缩略图缓存（04 说明文档 §9.1 N4/N5/N9）：<数据目录>/.thumbnail_cache/<attachment.id>-t<版本>.<实际格式扩展名>。
// 版本号随缩略图规格（尺寸、质量）变化而加 1，旧版本的缓存文件不再被读到。删附件时把当前版本的几种扩展名都删掉。
export const THUMB_CACHE_DIR = '.thumbnail_cache';
export const THUMB_VERSION = 1;
export const THUMB_EXTS = Object.freeze(['jpg', 'png', 'webp', 'heic']);
export const thumbCacheName = (id, ext) => `${id}-t${THUMB_VERSION}.${ext}`;
export function removeThumbCache(root, id) {
  for (const ext of THUMB_EXTS) {
    try { unlinkSync(join(root, THUMB_CACHE_DIR, thumbCacheName(id, ext))); } catch {}
  }
}

const pad = (n) => String(n).padStart(2, '0');

export function expandTemplate(template, filename, uid, now = new Date()) {
  let p = template.includes('{filename}') ? template : `${template.replace(/\/+$/, '')}/{filename}`;
  p = p.replace(/\{(filename|timestamp|year|month|day|hour|minute|second|uuid)\}/g, (_, k) => ({
    filename, timestamp: String(Math.floor(now.getTime() / 1000)), year: String(now.getFullYear()), month: pad(now.getMonth() + 1),
    day: pad(now.getDate()), hour: pad(now.getHours()), minute: pad(now.getMinutes()), second: pad(now.getSeconds()), uuid: randomUUID(),
  })[k]);
  return p;
}

export function createAttachments({ db, dataDir }) {
  const root = resolve(dataDir);

  // 相对引用 → 绝对路径；跑出数据目录（绝对路径、..）返回 null。
  function resolveRef(reference) {
    if (typeof reference !== 'string' || !reference || reference.includes('\0') || reference.startsWith('/') || /^[A-Za-z]:/.test(reference)) return null;
    const abs = resolve(root, reference);
    return abs.startsWith(root + sep) ? abs : null;
  }

  function writeExclusive(abs, bytes) {
    mkdirSync(dirname(abs), { recursive: true });
    const fd = openSync(abs, 'wx', 0o644);
    try { writeSync(fd, bytes); } finally { closeSync(fd); }
  }

  // 把字节落盘，返回 reference。
  function saveFile(template, filename, uid, bytes) {
    let ref = expandTemplate(template, filename, uid);
    if (!resolveRef(ref)) ref = expandTemplate(DEFAULT_FILEPATH_TEMPLATE, filename, uid);
    try {
      writeExclusive(resolveRef(ref), bytes);
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      ref = ref.replace(/[^/]*$/, (last) => `${uid}_${last}`);
      writeExclusive(resolveRef(ref), bytes);
    }
    return ref;
  }

  // 建附件（未绑定，memo_id = NULL）。先写文件再插行；插行失败就删文件。
  // meta：{ width, height }（上传时读出的显示尺寸），没有就不写附表。
  // storageType（0.5.0，实例设置 STORAGE.storageType）：'DATABASE' → 字节存进 attachment.blob（storage_type = ''，0.26.2 的数据库存储）；
  // 其他（LOCAL，以及还没实现的 S3）→ 本地文件。
  function create({ creatorId, filename, type, bytes, template, meta = null, storageType = 'LOCAL' }) {
    const uid = newUid();
    const inDb = storageType === 'DATABASE';
    const ref = inDb ? '' : saveFile(template || DEFAULT_FILEPATH_TEMPLATE, filename, uid, bytes);
    try {
      const t = nowSec();
      writeTxSafe(() => {
        const r = db.prepare(`INSERT INTO attachment (uid, creator_id, created_ts, updated_ts, filename, blob, type, size, memo_id, storage_type, reference, payload)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, '{}')`).run(uid, creatorId, t, t, filename, inDb ? bytes : null, type, bytes.length, inDb ? '' : 'LOCAL', ref);
        if (meta && Number.isInteger(meta.width) && Number.isInteger(meta.height) && meta.width > 0 && meta.height > 0) {
          db.prepare('INSERT INTO nweb_attachment_meta (attachment_id, width, height, created_ts) VALUES (?, ?, ?, ?)')
            .run(Number(r.lastInsertRowid), meta.width, meta.height, t);
        }
      });
    } catch (err) {
      if (!inDb) try { unlinkSync(resolveRef(ref)); } catch {}
      throw err;
    }
    return get(uid);
  }

  // 外链附件（第四批）：url 已经由调用方校验过（https、公网写法，见 routes/posts.mjs）。
  function createExternal({ creatorId, url, filename, type }) {
    const uid = newUid();
    const t = nowSec();
    writeTxSafe(() => db.prepare(`INSERT INTO attachment (uid, creator_id, created_ts, updated_ts, filename, blob, type, size, memo_id, storage_type, reference, payload)
                                  VALUES (?, ?, ?, ?, ?, NULL, ?, 0, NULL, 'EXTERNAL', ?, '{}')`).run(uid, creatorId, t, t, filename, type, url));
    return get(uid);
  }

  // 改文件名（第四批，0.26.2 UpdateAttachment 的 filename）。只改 filename 列：本地文件不改名（reference 不变），
  // updated_ts 也不改（它决定附件在动态里的顺序，见 bindInTx；0.26.2 会改 updated_ts，顺序就乱了）。挂在动态上的同步全文索引。
  function rename(uid, filename) {
    const row = get(uid);
    if (!row) return null;
    writeTxSafe(() => {
      db.prepare('UPDATE attachment SET filename = ? WHERE id = ?').run(filename, row.id);
      if (row.memo_id !== null) hooks.memoFilesChanged([row.memo_id]);
    });
    return get(uid);
  }

  // 附件行和附表行要一起写：调用方不在事务里时开一个（已在事务里时 BEGIN 会报错，就直接执行）。
  function writeTxSafe(fn) {
    if (db.isTransaction) return fn();
    return writeTx(db, fn);
  }

  const get = (uid) => db.prepare(`SELECT ${COLS_META} FROM ${FROM_META} WHERE a.uid = ?`).get(uid) ?? null;

  // 一批动态的附件，按 Memos 的顺序（updated_ts DESC），同一秒按 id 升序。返回 Map<memoId, rows[]>。
  function forMemos(memoIds) {
    const out = new Map();
    if (memoIds.length === 0) return out;
    const marks = memoIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ${COLS_META} FROM ${FROM_META} WHERE a.memo_id IN (${marks}) ORDER BY a.updated_ts DESC, a.id ASC`).all(...memoIds);
    for (const r of rows) {
      if (!out.has(r.memo_id)) out.set(r.memo_id, []);
      out.get(r.memo_id).push(r);
    }
    return out;
  }

  // 自己的附件（附件管理用）。unused=true 只列没挂在动态上的。
  function listOwn(userId, { unused = false } = {}) {
    return db.prepare(`SELECT ${COLS_META} FROM ${FROM_META} WHERE a.creator_id = ? ${unused ? 'AND a.memo_id IS NULL' : ''} ORDER BY a.created_ts DESC, a.id DESC LIMIT 500`).all(userId);
  }

  // 在调用方的写事务里，把 uids 设为 memoId 的全部附件（顺序 = uids 的顺序）。
  // 规则（修 §4.1-1）：附件必须是 ownerId 自己上传的，并且没挂在别的动态上；不符合就整个失败。
  // 原来挂着、这次没列出的附件只是解绑（memo_id 置 NULL，文件保留，之后可在附件管理里删），不删除。
  // Memos 用「updated_ts = now + 下标（先反转）」配合 updated_ts DESC 排序来保持顺序，这里照做。
  function bindInTx(memoId, uids, ownerId, restoreOwners = []) {
    const unique = [...new Set(uids)];
    if (unique.length !== uids.length) throw new AppError(400, 'bad_attachments', '同一个附件写了两次');
    const rows = unique.map((u) => db.prepare(`SELECT id, uid, creator_id, memo_id FROM attachment WHERE uid = ?`).get(u));
    const invalid = rows.some((row) => {
      if (!row) return true;
      const alreadyHere = row.memo_id === memoId;
      const available = row.memo_id === null || alreadyHere;
      const restoredOwner = restoreOwners.some((a) => a.id === row.uid && a.addedBy === row.creator_id);
      const authorized = alreadyHere || row.creator_id === ownerId || restoredOwner;
      return !available || !authorized;
    });
    if (invalid) {
      throw new AppError(400, 'bad_attachments', '只能使用自己上传、还没用在别的动态上的附件');
    }
    const keep = new Set(rows.map((r) => r.id));
    for (const r of db.prepare('SELECT id FROM attachment WHERE memo_id = ?').all(memoId)) {
      if (!keep.has(r.id)) db.prepare('UPDATE attachment SET memo_id = NULL, updated_ts = ? WHERE id = ?').run(nowSec(), r.id);
    }
    const t = nowSec();
    const n = rows.length;
    rows.forEach((r, i) => db.prepare('UPDATE attachment SET memo_id = ?, updated_ts = ? WHERE id = ?').run(memoId, t + (n - 1 - i), r.id));
  }

  // 在调用方的写事务里删一批动态的全部附件行（连同 NWeb 附表的宽高），返回要删的文件（提交后再交给 removeFiles）。
  function deleteForMemosInTx(memoIds) {
    if (memoIds.length === 0) return [];
    const marks = memoIds.map(() => '?').join(',');
    const rows = db.prepare(`SELECT id, storage_type, reference FROM attachment WHERE memo_id IN (${marks})`).all(...memoIds);
    db.prepare(`DELETE FROM nweb_attachment_meta WHERE attachment_id IN (SELECT id FROM attachment WHERE memo_id IN (${marks}))`).run(...memoIds);
    db.prepare(`DELETE FROM nweb_attachment_geo WHERE attachment_id IN (SELECT id FROM attachment WHERE memo_id IN (${marks}))`).run(...memoIds);
    db.prepare(`DELETE FROM attachment WHERE memo_id IN (${marks})`).run(...memoIds);
    return rows;
  }

  // 提交后删文件：原文件（LOCAL）和缩略图缓存（任何存储方式都可能有）。文件不存在、路径不合法都不报错
  // （Memos 删除时也忽略「文件不存在」）。items：[{ id, storage_type, reference }]。
  function removeFiles(items) {
    for (const it of items) {
      if (it.storage_type === 'LOCAL') {
        const abs = resolveRef(it.reference);
        if (abs) try { unlinkSync(abs); } catch {}
      }
      if (it.id) removeThumbCache(root, it.id);
    }
  }

  // hooks.memoFilesChanged(memoIds)：在同一个写事务里调（全文索引的「附件文件名」要跟着变，store/index.mjs 接到 search）。
  const hooks = { memoFilesChanged: () => {}, postVideoPath: () => null };
  function remove(uid) {
    const row = get(uid);
    if (!row) return false;
    writeTxSafe(() => {
      db.prepare('DELETE FROM nweb_attachment_meta WHERE attachment_id = ?').run(row.id);
      db.prepare('DELETE FROM nweb_attachment_geo WHERE attachment_id = ?').run(row.id);
      db.prepare('DELETE FROM attachment WHERE id = ?').run(row.id);
      if (row.memo_id !== null) hooks.memoFilesChanged([row.memo_id]);
    });
    removeFiles([row]);
    return true;
  }

  // 拍摄位置（0.6.11）：geo = { lat, lng, takenAt }，键没给 = 不改，null = 清掉；三项都空就删行。值已由路由层校验。
  function setGeo(uid, geo) {
    const row = get(uid);
    if (!row) return null;
    const cur = db.prepare('SELECT lat, lng, taken_at FROM nweb_attachment_geo WHERE attachment_id = ?').get(row.id) ?? { lat: null, lng: null, taken_at: null };
    const next = {
      lat: geo.lat === undefined ? cur.lat : geo.lat, lng: geo.lng === undefined ? cur.lng : geo.lng,
      taken_at: geo.takenAt === undefined ? cur.taken_at : geo.takenAt,
    };
    writeTxSafe(() => {
      db.prepare('DELETE FROM nweb_attachment_geo WHERE attachment_id = ?').run(row.id);
      if (next.lat !== null || next.taken_at !== null) db.prepare('INSERT INTO nweb_attachment_geo (attachment_id, lat, lng, taken_at) VALUES (?, ?, ?, ?)').run(row.id, next.lat, next.lng, next.taken_at);
    });
    return get(uid);
  }

  // Both rows are committed with the memo. Only a server-created file record
  // can provide a library path, never a client-supplied attachment reference.
  function adoptPostVideo(row, target, path) {
    const fileId = 'post_' + row.uid;
    db.prepare(`INSERT INTO nweb_video_file (id,owner_id,kind,library_id,location,path,title,size,created_at)
      VALUES (?,?,'post',?,?,?,?,?,?)`).run(fileId, row.creator_id, target.libraryId, target.location, path, row.filename, row.size, Date.now());
    db.prepare("UPDATE attachment SET blob=NULL,storage_type='EMBY_POST',reference=? WHERE id=?").run(fileId, row.id);
  }
  function releaseStagingFile(row) {
    if (row.storage_type !== 'LOCAL') return;
    if (db.prepare("SELECT 1 FROM attachment WHERE storage_type='LOCAL' AND reference=? LIMIT 1").get(row.reference)) return;
    const abs = resolveRef(row.reference);
    if (abs) try { unlinkSync(abs); } catch {}
  }
  function diskPath(row) {
    if (row.storage_type === 'LOCAL') return resolveRef(row.reference);
    if (row.storage_type === 'EMBY_POST' && row.reference === 'post_' + row.uid) return hooks.postVideoPath(row.reference);
    return null;
  }
  // 缩略图生成用的原图来源：LOCAL → { path, mtimeMs }；数据库存储 → { buffer }；其他 → null。
  function source(row) {
    if (row.storage_type === 'LOCAL' || row.storage_type === 'EMBY_POST') {
      const abs = diskPath(row);
      if (!abs) return null;
      try {
        const st = statSync(abs);
        return st.isFile() ? { path: abs, mtimeMs: st.mtimeMs } : null;
      } catch { return null; }
    }
    if (row.storage_type === '') {
      const r = db.prepare('SELECT blob FROM attachment WHERE id = ?').get(row.id);
      return r?.blob ? { buffer: Buffer.from(r.blob), mtimeMs: 0 } : null;
    }
    return null;
  }

  // 打开附件内容：→ { size, read(start, end) → ReadableStream|Buffer } 或 null（文件丢了 / 不支持的存储）。
  function open(row) {
    if (row.storage_type === 'LOCAL' || row.storage_type === 'EMBY_POST') {
      const abs = diskPath(row);
      if (!abs) return null;
      let st;
      try { st = statSync(abs); } catch { return null; }
      if (!st.isFile()) return null;
      return { size: st.size, read: (start, end) => createReadStream(abs, { start, end }) };
    }
    if (row.storage_type === '') {
      const r = db.prepare('SELECT blob FROM attachment WHERE id = ?').get(row.id);
      const blob = r?.blob ? Buffer.from(r.blob) : Buffer.alloc(0);
      return { size: blob.length, read: (start, end) => blob.subarray(start, end + 1) };
    }
    return null;
  }

  return { hooks, adoptPostVideo, releaseStagingFile, create, createExternal, rename, get, forMemos, listOwn, bindInTx, deleteForMemosInTx, removeFiles, remove, setGeo, open, source, resolveRef, root, thumbDir: join(root, THUMB_CACHE_DIR) };
}
