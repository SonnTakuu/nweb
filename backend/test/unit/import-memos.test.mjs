import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { migrate, openDb } from '../../src/db.mjs';
import { hashPassword } from '../../src/password.mjs';

const script = fileURLToPath(new URL('../../scripts/import-memos.mjs', import.meta.url));
const schema = readFileSync(new URL('../fixtures/memos-0.26.2-LATEST.sql', import.meta.url), 'utf8');

async function fixture(t) {
  const work = mkdtempSync(join(tmpdir(), 'memos-copy-test-'));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const source = join(work, 'snapshot');
  const target = join(work, 'target');
  mkdirSync(source);
  mkdirSync(join(target, 'files'), { recursive: true });
  const srcFile = join(source, 'memos_prod.db');
  const src = new DatabaseSync(srcFile);
  src.exec(schema);
  src.prepare("INSERT INTO system_setting(name,value) VALUES ('BASIC',?)")
    .run(JSON.stringify({ schemaVersion: '0.26.5' }));
  src.prepare("INSERT INTO user(username,password_hash,role) VALUES ('owner',?,'HOST')")
    .run(await hashPassword('temporary example', 4));
  src.exec("INSERT INTO memo(uid,creator_id,content) VALUES ('first',1,'sample text')");
  src.close();
  const dest = openDb(join(target, 'nweb.db'));
  migrate(dest);
  t.after(() => { if (dest.isOpen) dest.close(); });
  function run(...args) {
    return spawnSync(process.execPath, ['--no-warnings', script, '--source', source, '--target', target, ...args],
      { encoding: 'utf8' });
  }
  return { source, target, srcFile, dest, run };
}

function readReport(result, label) {
  assert.equal(result.status, 0, `${label} failed:\n${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  for (const field of ['legacyIdReactions', 'skippedReactions', 'quarantinedAttachments', 'verifiedBytes']) {
    assert.equal(typeof report[field], 'number', `${label} report.${field} must be numeric`);
  }
  for (const field of ['skippedReactionIds', 'quarantinedAttachmentIds']) {
    assert.ok(Array.isArray(report[field]), `${label} report.${field} must be an array`);
    assert.ok(report[field].every(Number.isInteger), `${label} report.${field} must contain numeric IDs`);
  }
  return report;
}

function readFailedReport(result, label) {
  assert.notEqual(result.status, 0, `${label} unexpectedly succeeded`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ok, 0, `${label} must report ok=0`);
  return report;
}

test('同名本地用户保留原身份，导入不会将来源动态归到这个账号', async (t) => {
  const { dest, run } = await fixture(t);
  const localHash = await hashPassword('local sample only', 4);
  dest.prepare("INSERT INTO user(username,password_hash,nickname) VALUES ('owner',?,'Local')").run(localHash);
  const result = run('--apply');
  assert.notEqual(result.status, 0);
  const row = dest.prepare('SELECT nickname,password_hash FROM user').get();
  assert.equal(row.nickname, 'Local');
  assert.ok(row.password_hash === localHash);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM memo').get().n, 0);
});

test('缺附件时整批不写；补齐副本后重跑，源库、文件和未关联的磁盘文件均保留', async (t) => {
  const { source, srcFile, dest, run } = await fixture(t);
  const src = new DatabaseSync(srcFile);
  src.exec("INSERT INTO attachment(uid,creator_id,memo_id,filename,type,size,storage_type,reference) VALUES ('missing',1,1,'fixture.txt','text/plain',5,'LOCAL','assets/missing')");
  src.close();
  mkdirSync(join(source, 'assets'));
  writeFileSync(join(source, 'assets', 'unreferenced'), 'local archive');
  const snapshot = readFileSync(srcFile);
  assert.notEqual(run('--apply').status, 0);
  for (const table of ['user', 'memo', 'attachment']) {
    assert.equal(dest.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  }
  writeFileSync(join(source, 'assets', 'missing'), 'found');
  assert.equal(run('--apply').status, 0);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment').get().n, 1);
  assert.deepEqual(readFileSync(srcFile), snapshot);
  assert.deepEqual(readdirSync(source).sort(), ['assets', 'memos_prod.db']);
  assert.equal(readFileSync(join(source, 'assets', 'missing'), 'utf8'), 'found');
  assert.equal(readFileSync(join(source, 'assets', 'unreferenced'), 'utf8'), 'local archive');
});

test('误把目标指到来源副本内部时不会在副本中建库', async (t) => {
  const { source, srcFile } = await fixture(t);
  const before = readFileSync(srcFile);
  for (const target of [source, join(source, 'subdirectory')]) {
    const result = spawnSync(process.execPath,
      ['--no-warnings', script, '--source', source, '--target', target, '--apply']);
    assert.notEqual(result.status, 0);
  }
  assert.deepEqual(readdirSync(source), ['memos_prod.db']);
  assert.deepEqual(readFileSync(srcFile), before);
});

test('补导源端的可见性编辑，两端同时改正文时报冲突并保留目标', async (t) => {
  const { srcFile, dest, run } = await fixture(t);
  function editSnapshot(sql) {
    const source = new DatabaseSync(srcFile);
    source.exec(sql);
    source.close();
  }
  editSnapshot("UPDATE memo SET visibility = 'PUBLIC'");
  assert.equal(run('--apply').status, 0);
  editSnapshot("UPDATE memo SET visibility = 'PRIVATE', updated_ts = updated_ts + 1");
  assert.equal(run('--apply').status, 0);
  assert.equal(dest.prepare('SELECT visibility FROM memo').get().visibility, 'PRIVATE');
  dest.exec("UPDATE memo SET content = 'local edit'");
  editSnapshot("UPDATE memo SET content = 'source edit', updated_ts = updated_ts + 1");
  assert.notEqual(run('--apply').status, 0);
  assert.equal(dest.prepare('SELECT content FROM memo').get().content, 'local edit');
});

test('源实例的认证设置和会话不会被复制到目标', async (t) => {
  const { srcFile, dest, run } = await fixture(t);
  const source = new DatabaseSync(srcFile);
  source.exec(`
    INSERT INTO user_setting VALUES (1, 'ACCESS_TOKENS', '{}');
    INSERT INTO idp(name,type,config) VALUES ('example','OAUTH2','{}');
    INSERT INTO system_setting(name,value) VALUES ('GENERAL','{"disallowPasswordAuth":true}');
  `);
  source.close();
  const initialSettings = dest.prepare('SELECT * FROM system_setting ORDER BY name').all();
  const result = run('--apply');
  assert.equal(result.status, 0);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM user_setting').get().n, 0);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM idp').get().n, 0);
  assert.deepEqual(dest.prepare('SELECT * FROM system_setting ORDER BY name').all(), initialSettings);
});

test('独立核对在干净的目标目录中也不创建 SQLite 辅助文件', async (t) => {
  const { target, dest, run } = await fixture(t);
  assert.equal(run('--apply').status, 0);
  // Empty the WAL and close the fixture's last writer, as in an offline deployment.
  dest.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  dest.close();
  const before = readdirSync(target).sort();
  assert.equal(run().status, 0);
  assert.equal(run('--verify').status, 0);
  assert.deepEqual(readdirSync(target).sort(), before);
});

test('合成导入覆盖旧数字动态、未知反应、附件隔离及 CLI 重跑核对', async (t) => {
  const { source, target, srcFile, dest, run } = await fixture(t);
  const localHash = await hashPassword('target-only', 4);
  dest.prepare("INSERT INTO user(username,password_hash,role) VALUES ('target-only',?,'USER')").run(localHash);
  const localUser = dest.prepare("SELECT id FROM user WHERE username='target-only'").get();
  dest.prepare("INSERT INTO memo(uid,creator_id,content,visibility,payload) VALUES ('target-only-memo',?,'keep me','PUBLIC','{}')")
    .run(localUser.id);
  const localMemo = dest.prepare("SELECT id FROM memo WHERE uid='target-only-memo'").get();

  const knownBytes = Buffer.from('known attachment bytes');
  const orphanBytes = Buffer.from('orphan attachment bytes');
  const knownAttachmentId = 44;
  const orphanAttachmentId = 43;
  const knownAttachmentUid = 'known-attachment';
  const orphanAttachmentUid = 'orphan-attachment';
  mkdirSync(join(source, 'assets'));
  writeFileSync(join(source, 'assets', 'known.txt'), knownBytes);
  writeFileSync(join(source, 'assets', 'orphan.txt'), orphanBytes);
  const sourceDb = new DatabaseSync(srcFile);
  sourceDb.prepare(
    'INSERT INTO reaction(id,created_ts,creator_id,content_id,reaction_type) VALUES (?,?,?,?,?)',
  ).run(41, 1700000041, 1, 'memos/1', '👍');
  sourceDb.prepare(
    'INSERT INTO reaction(id,created_ts,creator_id,content_id,reaction_type) VALUES (?,?,?,?,?)',
  ).run(42, 1700000042, 1, 'memos/987654', '🧪');
  sourceDb.prepare(`INSERT INTO attachment
    (id,uid,creator_id,created_ts,updated_ts,filename,type,size,memo_id,storage_type,reference,payload)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    knownAttachmentId, knownAttachmentUid, 1, 1700000044, 1700000044,
    'known.txt', 'text/plain', knownBytes.length, 1, 'LOCAL', 'assets/known.txt', '{}',
  );
  sourceDb.prepare(`INSERT INTO attachment
    (id,uid,creator_id,created_ts,updated_ts,filename,type,size,memo_id,storage_type,reference,payload)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    orphanAttachmentId, orphanAttachmentUid, 777, 1700000043, 1700000043,
    'orphan.txt', 'text/plain', orphanBytes.length, 888, 'LOCAL', 'assets/orphan.txt', '{}',
  );
  sourceDb.close();

  const orphanHash = createHash('sha256').update(orphanBytes).digest('hex');
  const orphanPath = join(target, 'quarantine', 'memos-import', `${orphanAttachmentId}-${orphanHash}`);

  const dry = readReport(run(), 'dry-run');
  assert.equal(dry.legacyIdReactions, 1);
  assert.equal(dry.skippedReactions, 1);
  assert.deepEqual(dry.skippedReactionIds, [42]);
  assert.equal(dry.quarantinedAttachments, 1);
  assert.deepEqual(dry.quarantinedAttachmentIds, [orphanAttachmentId]);
  assert.equal(existsSync(orphanPath), false, 'dry-run must not publish quarantine files');
  assert.equal(dest.prepare('SELECT count(*) AS n FROM reaction').get().n, 0);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment').get().n, 0);

  const applied = readReport(run('--apply'), 'apply');
  assert.equal(applied.legacyIdReactions, 1);
  assert.equal(applied.skippedReactions, 1);
  assert.deepEqual(applied.skippedReactionIds, [42]);
  assert.equal(applied.quarantinedAttachments, 1);
  assert.deepEqual(applied.quarantinedAttachmentIds, [orphanAttachmentId]);
  assert.equal(applied.verifiedBytes, knownBytes.length + orphanBytes.length,
    'verifiedBytes must include the isolated attachment');
  assert.deepEqual(readFileSync(orphanPath), orphanBytes);

  const importedMemo = dest.prepare("SELECT id,uid FROM memo WHERE uid='first'").get();
  assert.ok(importedMemo);
  assert.notEqual(importedMemo.id, localMemo.id, 'the target memo ID must be allowed to differ');
  const importedReactions = dest.prepare('SELECT creator_id,content_id FROM reaction').all();
  assert.equal(importedReactions.length, 1);
  assert.equal(importedReactions[0].creator_id, 2);
  assert.equal(importedReactions[0].content_id, 'memos/first',
    'legacy numeric reaction IDs must resolve through the source memo UID');
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment').get().n, 1);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment WHERE uid=?').get(orphanAttachmentUid).n, 0,
    'orphan attachments must not enter the business table');

  const verified = readReport(run('--verify'), 'verify');
  assert.equal(verified.legacyIdReactions, 1);
  assert.equal(verified.skippedReactions, 1);
  assert.deepEqual(verified.skippedReactionIds, [42]);
  assert.equal(verified.quarantinedAttachments, 1);
  assert.deepEqual(verified.quarantinedAttachmentIds, [orphanAttachmentId]);
  assert.equal(verified.verifiedBytes, knownBytes.length + orphanBytes.length);

  const rerun = readReport(run('--apply'), 'rerun');
  assert.equal(rerun.insert.reaction, 0);
  assert.equal(rerun.insert.attachment, 0);
  assert.equal(rerun.copiedFiles, 0);
  assert.equal(readdirSync(join(target, 'quarantine', 'memos-import')).length, 1);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM reaction').get().n, 1);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment').get().n, 1);

  const tamperedBytes = Buffer.alloc(orphanBytes.length, 0x78);
  assert.notDeepEqual(tamperedBytes, orphanBytes);
  writeFileSync(orphanPath, tamperedBytes);
  readFailedReport(run('--verify'), 'tampered quarantine verify');
  writeFileSync(orphanPath, orphanBytes);
  assert.equal(run('--verify').status, 0, 'restored quarantine bytes must verify');
  rmSync(orphanPath);
  readFailedReport(run('--verify'), 'missing quarantine verify');
  writeFileSync(orphanPath, orphanBytes);

  const changedBytes = Buffer.from('known attachment after both parents disappeared');
  writeFileSync(join(source, 'assets', 'known.txt'), changedBytes);
  const changedSource = new DatabaseSync(srcFile);
  changedSource.prepare('UPDATE attachment SET creator_id=?, memo_id=?, size=? WHERE id=?')
    .run(778, 889, changedBytes.length, knownAttachmentId);
  changedSource.close();
  const changedHash = createHash('sha256').update(changedBytes).digest('hex');
  const changedPath = join(target, 'quarantine', 'memos-import', `${knownAttachmentId}-${changedHash}`);
  const changed = readReport(run('--apply'), 'both parents disappeared');
  assert.ok(changed.quarantinedAttachments >= 1);
  assert.ok(changed.quarantinedAttachmentIds.includes(knownAttachmentId));
  assert.deepEqual(readFileSync(changedPath), changedBytes);
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment WHERE uid=?').get(knownAttachmentUid).n, 0,
    'the old business attachment must disappear after both source parents disappear');
  assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment').get().n, 0);
  assert.equal(run('--verify').status, 0, 'the post-quarantine snapshot must verify');
});

test('目标附件独立修改时，源端双亲消失保留目标行并报告冲突', async (t) => {
  const { source, target, srcFile, dest, run } = await fixture(t);
  const bytes = Buffer.from('edited attachment bytes');
  mkdirSync(join(source, 'assets'));
  writeFileSync(join(source, 'assets', 'edited.txt'), bytes);
  const sourceDb = new DatabaseSync(srcFile);
  sourceDb.prepare(`INSERT INTO attachment
    (id,uid,creator_id,created_ts,updated_ts,filename,type,size,memo_id,storage_type,reference,payload)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    51, 'edited-attachment', 1, 1700000051, 1700000051,
    'edited.txt', 'text/plain', bytes.length, 1, 'LOCAL', 'assets/edited.txt', '{}',
  );
  sourceDb.close();
  assert.equal(run('--apply').status, 0);
  dest.prepare("UPDATE attachment SET filename='target-edited.txt' WHERE uid='edited-attachment'").run();

  const changedSource = new DatabaseSync(srcFile);
  changedSource.prepare('UPDATE attachment SET creator_id=?, memo_id=? WHERE uid=?').run(778, 889, 'edited-attachment');
  changedSource.close();
  const conflict = readFailedReport(run('--apply'), 'edited attachment after parent loss');
  assert.ok(conflict.conflicts?.attachment >= 1, 'target-side attachment edit must be reported as a conflict');
  assert.equal(dest.prepare("SELECT filename FROM attachment WHERE uid='edited-attachment'").get().filename,
    'target-edited.txt');
  assert.equal(existsSync(join(target, 'quarantine')), false,
    'a conflicted target attachment must not be moved to quarantine');
});

test('附件仅一侧双亲缺失时仍保持原有失败并回滚', async (t) => {
  for (const [label, creatorId, memoId] of [
    ['动态缺失', 1, 999],
    ['作者缺失', 999, 1],
  ]) {
    await t.test(label, async (st) => {
      const { source, target, srcFile, dest, run } = await fixture(st);
      const bytes = Buffer.from(`one-sided-${label}`);
      mkdirSync(join(source, 'assets'));
      writeFileSync(join(source, 'assets', 'one-sided.txt'), bytes);
      const sourceDb = new DatabaseSync(srcFile);
      sourceDb.prepare(`INSERT INTO attachment
        (id,uid,creator_id,created_ts,updated_ts,filename,type,size,memo_id,storage_type,reference,payload)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        61, `one-sided-${label}`, creatorId, 1700000061, 1700000061,
        'one-sided.txt', 'text/plain', bytes.length, memoId, 'LOCAL', 'assets/one-sided.txt', '{}',
      );
      sourceDb.close();
      readFailedReport(run('--apply'), `${label} attachment`);
      assert.equal(dest.prepare('SELECT count(*) AS n FROM user').get().n, 0);
      assert.equal(dest.prepare('SELECT count(*) AS n FROM memo').get().n, 0);
      assert.equal(dest.prepare('SELECT count(*) AS n FROM attachment').get().n, 0);
      assert.equal(existsSync(join(target, 'quarantine')), false);
    });
  }
});
