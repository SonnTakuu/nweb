#!/usr/bin/env node
// Offline copy of a single Memos 0.26.2 instance. See backend/README.md.
// Each receipt records the last common version of one row. SQLite IDs are local
// to each instance; references below are compared only after translating IDs.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync,
  linkSync, openSync, readSync, realpathSync, statSync, unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { openDb, migrate } from '../src/db.mjs';
import { createSearch } from '../src/store/search.mjs';

const fields = {
  user: ['created_ts', 'updated_ts', 'row_status', 'username', 'role', 'email', 'nickname', 'password_hash', 'avatar_url', 'description'],
  memo: ['uid', 'creator_id', 'created_ts', 'updated_ts', 'row_status', 'content', 'visibility', 'pinned', 'payload'],
  memo_relation: ['memo_id', 'related_memo_id', 'type'],
  reaction: ['creator_id', 'content_id', 'reaction_type', 'created_ts'],
  attachment: ['uid', 'creator_id', 'created_ts', 'updated_ts', 'filename', 'type', 'size', 'memo_id', 'storage_type', 'reference', 'payload'],
};
const natural = {
  user: ['username'], memo: ['uid'], memo_relation: fields.memo_relation,
  reaction: ['creator_id', 'content_id', 'reaction_type'], attachment: ['uid'],
};
const kinds = Object.keys(fields);
const counters = () => Object.fromEntries(kinds.map(k => [k, 0]));
const manifest = 'nweb_memos_import';
const bcrypt = /^\$2[aby]\$(?:0[4-9]|[12]\d|3[01])\$[./A-Za-z0-9]{53}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const check = (condition, code) => { if (!condition) throw new ImportError(code); };
class ImportError extends Error {
  constructor(code) { super(); this.code = code; }
}

// Resolve even a not-yet-created target through its existing parents.
function canonical(path) {
  if (existsSync(path)) return realpathSync(path);
  return join(canonical(dirname(path)), basename(path));
}
function under(root, path) {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep));
}
function checkedPath(root, ref) {
  check(ref && !isAbsolute(ref) && !ref.includes('\\') && !ref.includes('\0') &&
    !ref.split('/').includes('..'), 16);
  const file = resolve(root, ref);
  check(file !== root && under(root, file), 16);
  let path = root;
  for (const part of relative(root, file).split(sep)) {
    path = join(path, part);
    check(!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink(), 16);
  }
  return file;
}
function hashFile(path) {
  const buf = Buffer.allocUnsafe(256 * 1024);
  const hash = createHash('sha256');
  const fd = openSync(path, 'r');
  try {
    let n;
    while ((n = readSync(fd, buf, 0, buf.length)) > 0) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally { closeSync(fd); }
}
function offlineDb(root) {
  const paths = ['memos_prod.db', 'memos.db'].map(name => checkedPath(root, name)).filter(existsSync);
  check(paths.length === 1 && statSync(paths[0]).isFile(), 12);
  const file = paths[0];
  for (const suffix of ['-wal', '-journal']) {
    const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
    check(!sidecar || (sidecar.isFile() && sidecar.size === 0), 12);
  }
  const db = new DatabaseSync(pathToFileURL(file).href + '?immutable=1', { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    check(kinds.every(k => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(k)), 14);
    const version = db.prepare("SELECT json_extract(value,'$.schemaVersion') AS v FROM system_setting WHERE name='BASIC'").get()?.v;
    check(version === '0.26.5', 14); // v0.26.2 store schema version, see db.mjs
    return db;
  } catch (err) { db.close(); throw err; }
}
function receiptKey(k, row) {
  return k === 'memo_relation' || k === 'reaction'
    ? JSON.stringify(natural[k].map(f => row[f])) : String(row.id);
}
function fingerprint(k, row, bytesHash) {
  // Source references are rewritten when files are copied. The digest compares
  // metadata and actual bytes independently of the file's location.
  return digest(fields[k].map(f => k === 'attachment' && f === 'reference' ? bytesHash : row[f]));
}
function attachmentHash(root, row) {
  check(row.storage_type === 'LOCAL', 20);
  const file = checkedPath(root, row.reference);
  const info = statSync(file, { throwIfNoEntry: false });
  check(info?.isFile() && info.size === row.size, 20);
  return hashFile(file);
}
function run({ source, target, apply, verify }) {
  const src = canonical(resolve(source));
  const dst = canonical(resolve(target));
  check(existsSync(src) && statSync(src).isDirectory() && !under(src, dst) && !under(dst, src), 11);
  const sourceDb = offlineDb(src);
  let db;
  let committed = false;
  const newFiles = new Set();
  const retiredFiles = new Set();
  try {
    check(!existsSync(dst) || statSync(dst).isDirectory(), 13);
    const targetPath = checkedPath(dst, 'nweb.db');
    const files = checkedPath(dst, 'files');
    const hasDb = existsSync(targetPath);
    check(!verify || hasDb, 13);
    for (const suffix of ['', '-wal', '-journal', '-shm']) {
      const info = lstatSync(checkedPath(dst, 'nweb.db' + suffix), { throwIfNoEntry: false });
      check(!info || (info.isFile() && info.nlink === 1), 13);
    }
    let targetReaderPath = targetPath;
    if (hasDb) {
      // SQLite may create -wal/-shm even on a read-only connection. The normal
      // offline target has no pending WAL. An open target must already have
      // its shared-memory index for us to read the pending transactions.
      if (statSync(targetPath + '-wal', { throwIfNoEntry: false })?.size) {
        check(existsSync(targetPath + '-shm'), 13);
      } else {
        check(!statSync(targetPath + '-journal', { throwIfNoEntry: false })?.size, 13);
        targetReaderPath = pathToFileURL(targetPath).href + '?immutable=1';
      }
      // A mis-selected Memos DB must never be migrated as the destination.
      const inspect = new DatabaseSync(targetReaderPath, { readOnly: true });
      try { check(inspect.prepare("SELECT 1 FROM sqlite_schema WHERE name='nweb_meta' AND type='table'").get(), 13); }
      finally { inspect.close(); }
    }
    if (apply) {
      mkdirSync(dst, { recursive: true });
      db = openDb(targetPath);
      migrate(db);
      db.exec('BEGIN IMMEDIATE');
      db.exec(`CREATE TABLE IF NOT EXISTS ${manifest} (
        kind TEXT NOT NULL, source_key TEXT NOT NULL, target_id INTEGER NOT NULL,
        baseline TEXT NOT NULL, needs_reset INTEGER NOT NULL, PRIMARY KEY(kind,source_key))`);
    } else {
      db = hasDb ? new DatabaseSync(targetReaderPath, { readOnly: true }) : new DatabaseSync(':memory:');
      if (!hasDb) migrate(db);
      db.exec('PRAGMA query_only=ON; BEGIN');
    }
    const receipts = new Map(kinds.map(k => [k, new Map()]));
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name=?").get(manifest)) {
      for (const row of db.prepare(`SELECT * FROM ${manifest}`).all()) receipts.get(row.kind).set(row.source_key, row);
    }
    const beforeCounts = Object.fromEntries(kinds.map(k => [k, db.prepare(`SELECT count(*) AS n FROM ${k}`).get().n]));
    const mappings = { user: new Map(), memo: new Map() };
    const memoUids = new Set();
    const memoUidBySourceId = new Map();
    const deleted = { user: new Set(), memo: new Set(), uid: new Set() };
    const touched = new Set();
    const tags = new Set();
    const output = { ok: 0, mode: apply ? 1 : verify ? 2 : 0, source: counters(), insert: counters(), update: counters(),
      unchanged: counters(), targetEdited: counters(), targetDeleted: counters(), sourceAbsent: counters(), conflicts: counters(),
      posts: 0, comments: 0, tags: 0, bcrypt: 0, needsReset: 0, sizeMismatches: 0, sourceBytes: 0,
      copiedFiles: 0, copiedBytes: 0, verified: counters(), verifiedBytes: 0,
      legacyIdReactions: 0, skippedReactions: 0, skippedReactionIds: [],
      quarantinedAttachments: 0, quarantinedAttachmentIds: [] };
    function copyAttachment(sourceFile, root, row, bytesHash) {
      const file = checkedPath(root, row.reference);
      if (existsSync(file)) {
        check(attachmentHash(root, row) === bytesHash, 20);
        return;
      }
      mkdirSync(dirname(file), { recursive: true });
      // Publish only a finished copy. The write transaction serializes importers.
      const part = checkedPath(root, row.reference + '.part');
      if (existsSync(part)) unlinkSync(part);
      try {
        copyFileSync(sourceFile, part, constants.COPYFILE_EXCL);
        linkSync(part, file);
        newFiles.add(file);
      } finally { if (existsSync(part)) unlinkSync(part); }
      output.copiedBytes += row.size;
      output.copiedFiles++;
    }
    function mapped(k, id) {
      if (id === null) return null;
      check(mappings[k].has(id), 15);
      return mappings[k].get(id);
    }
    for (const k of kinds) {
      const cols = fields[k];
      const relation = k === 'memo_relation';
      const primary = relation ? 'rowid' : 'id';
      // Use rowid internally for relations as well; a target may create an
      // equivalent relation independently, so check its unique tuple, too.
      const select = `SELECT ${primary} AS _id, ${cols.join(',')} FROM ${k}`;
      const getId = db.prepare(select + ` WHERE ${primary}=?`);
      const getNatural = db.prepare(select + ' WHERE ' + natural[k].map(f => f + '=?').join(' AND '));
      const seen = new Set();
      let removedForQuarantine = 0;
      let next = db.prepare(`SELECT coalesce(max(${primary}),0) AS n FROM ${k}`).get().n;
      if (!relation) {
        const sequence = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(k)?.seq ?? 0;
        next = Math.max(next, sequence);
      }
      const sourceSql = `SELECT ${relation ? '' : 'id,'}${cols.join(',')} FROM ${k} ORDER BY ${primary}`;
      for (const raw of sourceDb.prepare(sourceSql).iterate()) {
        output.source[k]++;
        const row = { ...raw };
        if (k === 'reaction') {
          const target = row.content_id.startsWith('memos/') ? row.content_id.slice(6) : '';
          const legacy = /^\d+$/.test(target);
          const uid = legacy ? memoUidBySourceId.get(target.replace(/^0+(?=\d)/, '')) : target;
          if (!uid || !memoUids.has(uid)) {
            output.skippedReactions++;
            output.skippedReactionIds.push(raw.id);
            continue;
          }
          if (legacy) {
            row.content_id = 'memos/' + uid;
            output.legacyIdReactions++;
          }
        }
        // Keep the source user's ID in the receipt key, even when target IDs differ.
        const key = receiptKey(k, row);
        if (seen.has(key)) {
          // Legacy and UID spellings can identify the same unique target reaction.
          output.conflicts[k]++;
          continue;
        }
        seen.add(key);
        const receipt = receipts.get(k).get(key);
        let needsReset = 0;
        if (k === 'user') {
          if (bcrypt.test(row.password_hash)) output.bcrypt++;
          else { needsReset = 1; output.needsReset++; row.password_hash = ''; }
        }
        if (k === 'memo') {
          memoUids.add(row.uid);
          memoUidBySourceId.set(String(raw.id), row.uid);
          for (const tag of JSON.parse(row.payload).tags ?? []) tags.add(tag);
        }
        if (relation && row.type === 'COMMENT') output.comments++;
        const orphan = k === 'attachment' && !mappings.user.has(raw.creator_id) && !mappings.memo.has(raw.memo_id);
        if (!orphan) {
          if ('creator_id' in row) row.creator_id = mapped('user', row.creator_id);
          if ('memo_id' in row) row.memo_id = mapped('memo', row.memo_id);
          if (relation) row.related_memo_id = mapped('memo', row.related_memo_id);
        }
        let sourceFile, bytesHash;
        if (k === 'attachment') {
          check(row.storage_type === 'LOCAL', 19);
          const ref = row.reference.replace(/^\/var\/opt\/memos\//, '');
          sourceFile = checkedPath(src, ref);
          check(!/^memos(?:_prod)?\.db(?:-|$)/.test(ref) && statSync(sourceFile, { throwIfNoEntry: false })?.isFile(), 19);
          row.size = statSync(sourceFile).size;
          output.sizeMismatches += Number(row.size !== raw.size);
          output.sourceBytes += row.size;
          bytesHash = hashFile(sourceFile);
          row.reference = `memos-import/${raw.id}-${bytesHash}`;
          if (orphan) {
            // This directory is outside the service's attachment root. Only the
            // importer can address these files, by source ID and byte digest.
            const quarantine = checkedPath(dst, 'quarantine');
            output.quarantinedAttachments++;
            output.quarantinedAttachmentIds.push(raw.id);
            const previous = receipt && getId.get(receipt.target_id);
            const byUid = getNatural.get(raw.uid);
            if (byUid && byUid._id !== previous?._id) {
              output.conflicts[k]++;
              continue;
            }
            if (previous) {
              // A later snapshot can orphan a previously imported file. Withdraw
              // only our own unchanged row; preserve independent target edits.
              if (verify || previous.uid !== raw.uid ||
                  fingerprint(k, previous, attachmentHash(files, previous)) !== receipt.baseline ||
                  db.prepare('SELECT 1 FROM nweb_attachment_geo WHERE attachment_id=?').get(previous._id)) {
                output.conflicts[k]++;
                continue;
              }
              if (apply) {
                db.prepare('DELETE FROM nweb_attachment_meta WHERE attachment_id=?').run(previous._id);
                db.prepare('DELETE FROM attachment WHERE id=?').run(previous._id);
                db.prepare(`DELETE FROM ${manifest} WHERE kind=? AND source_key=?`).run(k, key);
                removedForQuarantine++;
                retiredFiles.add(previous.reference);
                if (previous.memo_id) touched.add(previous.memo_id);
              }
            }
            if (apply) {
              mkdirSync(quarantine, { recursive: true, mode: 0o700 });
              copyAttachment(sourceFile, quarantine, row, bytesHash);
            }
            if (apply || verify) {
              check(attachmentHash(quarantine, row) === bytesHash, 20);
              output.verifiedBytes += row.size;
            }
            continue;
          }
        }
        const version = fingerprint(k, row, bytesHash);
        const match = getNatural.get(...natural[k].map(f => row[f]));
        // Reactions and relations can be removed and recreated by the UI.
        // Their unique logical identity is more stable than a recycled rowid.
        const current = receipt ? (relation || k === 'reaction' ? match : getId.get(receipt.target_id)) : match;
        let id = receipt?.target_id ?? current?._id ?? ++next;
        if (current) id = current._id;
        if (mappings[k]) mappings[k].set(raw.id, id);
        if ((!receipt && match) || (match && current && match._id !== current._id) ||
            ((k === 'memo' || k === 'attachment') && current && current.uid !== row.uid)) {
          output.conflicts[k]++;
          continue;
        }
        if (receipt && !current) {
          if (deleted[k]) deleted[k].add(id);
          if (k === 'memo') deleted.uid.add(row.uid);
          output.targetDeleted[k]++;
          if (receipt.baseline !== version) output.conflicts[k]++;
          continue;
        }
        const missingParent = deleted.user.has(row.creator_id) || deleted.memo.has(row.memo_id) ||
          deleted.memo.has(row.related_memo_id) || (k === 'reaction' && deleted.uid.has(row.content_id.slice(6)));
        if (missingParent) { output.conflicts[k]++; continue; }
        let targetBytesHash;
        function targetVersion(item) {
          if (k !== 'attachment') return fingerprint(k, item);
          targetBytesHash = attachmentHash(files, item);
          return fingerprint(k, item, targetBytesHash);
        }
        let actual = current && targetVersion(current);
        let action;
        if (!receipt) action = 'insert';
        else if (version === actual) action = 'unchanged';
        else if (version === receipt.baseline) action = 'targetEdited';
        else if (actual === receipt.baseline) action = 'update';
        else { output.conflicts[k]++; continue; }
        if (action === 'targetEdited' && sourceFile && targetBytesHash !== bytesHash) {
          output.conflicts[k]++;
          continue;
        }
        output[action][k]++;
        const changed = action === 'insert' || action === 'update';
        if (changed && apply) {
          if (sourceFile) {
            copyAttachment(sourceFile, files, row, bytesHash);
            if (current && current.reference !== row.reference) retiredFiles.add(current.reference);
          }
          const vals = cols.map(f => row[f]);
          if (action === 'insert') {
            db.prepare(`INSERT INTO ${k} (${primary},${cols.join(',')}) VALUES (?${',?'.repeat(cols.length)})`).run(id, ...vals);
          } else {
            db.prepare(`UPDATE ${k} SET ${cols.map(f => f + '=?').join(',')} WHERE ${primary}=?`).run(...vals, id);
          }
          if (k === 'memo') touched.add(id);
          if (sourceFile) {
            if (row.memo_id) touched.add(row.memo_id);
            if (current?.memo_id) touched.add(current.memo_id);
          }
          actual = targetVersion(getId.get(id));
          check(actual === version, 23);
        }
        if (apply && (!receipt || (action !== 'targetEdited' && receipt.baseline !== version))) {
          db.prepare(`INSERT INTO ${manifest} VALUES (?,?,?,?,?) ON CONFLICT(kind,source_key) DO UPDATE SET
            target_id=excluded.target_id, baseline=excluded.baseline, needs_reset=excluded.needs_reset`)
            .run(k, key, id, version, needsReset);
        }
        if ((apply || verify) && (!changed || (apply && actual === version))) {
          output.verified[k]++;
          if (k === 'attachment') output.verifiedBytes += action === 'targetEdited' ? current.size : row.size;
        }
      }
      for (const key of receipts.get(k).keys()) if (!seen.has(key)) output.sourceAbsent[k]++;
      if (apply) {
        // Every insert is issued exactly once; explicitly check its net effect on the table.
        const after = db.prepare(`SELECT count(*) AS n FROM ${k}`).get().n;
        check(after === beforeCounts[k] + output.insert[k] - removedForQuarantine, 23);
      }
    }
    output.tags = tags.size;
    output.posts = output.source.memo - output.comments;
    const accountedOutsideTables = { reaction: output.skippedReactions, attachment: output.quarantinedAttachments };
    output.ok = Number(kinds.every(k => !output.conflicts[k] &&
      (!verify || output.verified[k] + output.targetDeleted[k] + (accountedOutsideTables[k] ?? 0) === output.source[k])));
    if (apply && output.ok) {
      createSearch({ db }).syncInTx([...touched]);
      db.exec('COMMIT');
      committed = true;
      const referenced = db.prepare('SELECT 1 FROM attachment WHERE reference=? LIMIT 1');
      for (const ref of retiredFiles) {
        if (/^memos-import\/\d+-[a-f0-9]{64}$/.test(ref) && !referenced.get(ref)) unlinkSync(checkedPath(files, ref));
      }
    }
    return output;
  } finally {
    if (!committed && db?.isTransaction) db.exec('ROLLBACK');
    db?.close();
    if (!committed) for (const file of newFiles) if (existsSync(file)) unlinkSync(file);
    sourceDb.close();
  }
}
try {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    check(['--source', '--target', '--apply', '--verify'].includes(key) && !Object.hasOwn(options, key), 10);
    if (key === '--apply' || key === '--verify') options[key] = true;
    else { const value = args[++i]; check(value && !value.startsWith('--'), 10); options[key] = value; }
  }
  const apply = Boolean(options['--apply']), verify = Boolean(options['--verify']);
  check(options['--source'] && options['--target'] && !(apply && verify), 10);
  const report = run({ source: options['--source'], target: options['--target'], apply, verify });
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 2;
} catch (err) {
  console.log(JSON.stringify({ ok: 0, error: err instanceof ImportError ? err.code : 99 }));
  process.exitCode = 1;
}
