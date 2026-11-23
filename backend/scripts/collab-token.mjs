#!/usr/bin/env node
// Host-only operations tool: direct existing DB access, no HTTP or session creation.
import { openSync, writeFileSync, fsyncSync, fchmodSync, closeSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { openExistingDb, RecoveryError } from '../src/recovery.mjs';
import { MIGRATIONS } from '../src/db.mjs';
import { ConfigError } from '../src/config.mjs';
import { AppError } from '../src/errors.mjs';
import { parseCollabConfig } from '../src/collab/config.mjs';
import { parseWorkConfig } from '../src/work/config.mjs';
import { createUsers } from '../src/store/users.mjs';
import { createInstanceSettings } from '../src/store/instance-settings.mjs';
import { createWorkAccess } from '../src/work/access.mjs';
import { createCollabStore } from '../src/collab/store.mjs';
import { createCollabAccess } from '../src/collab/access.mjs';

const usage = '用法：node scripts/collab-token.mjs mint --out <新文件> [--label <备注>] [--db <库文件>] | list [--db <库文件>] | revoke <id> [--db <库文件>]';
let db;
let outputPath;
let committed = false;
try {
  let args;
  try {
    args = parseArgs({ options: { out: { type: 'string' }, label: { type: 'string' }, db: { type: 'string' } }, allowPositionals: true });
  } catch { throw new RecoveryError(usage); }
  const { values, positionals: [command, id, ...extra] } = args;
  if (!['mint', 'list', 'revoke'].includes(command) || extra.length ||
      (command === 'revoke' ? !/^[1-9]\d*$/.test(id ?? '') || !Number.isSafeInteger(Number(id)) : id !== undefined) ||
      (command === 'mint' ? !values.out : values.out !== undefined || values.label !== undefined)) {
    throw new RecoveryError(usage);
  }
  const config = { collab: parseCollabConfig(process.env), work: parseWorkConfig(process.env) };
  if (!config.collab.enabled) throw new RecoveryError('NWEB_COLLAB 未开启，拒绝操作');
  db = openExistingDb(values.db ?? process.env.NWEB_DB_PATH);
  const store = createCollabStore({ db });
  const workAccess = createWorkAccess({ config, store: { users: createUsers(db), instanceSettings: createInstanceSettings(db) } });
  const access = createCollabAccess({ config, store, workAccess });
  const result = store.tx(() => {
    // Do not migrate an operational database. Require exactly this application's migration set.
    try {
      const rows = db.prepare("SELECT key,value FROM nweb_meta WHERE key='schema_version' OR key LIKE 'migration:%'").all();
      const versions = rows.filter(r => r.key !== 'schema_version').map(r => Number(r.key.slice(10)));
      const expected = MIGRATIONS.map(m => m.version);
      const basic = JSON.parse(db.prepare("SELECT value FROM system_setting WHERE name='BASIC'").get()?.value ?? '{}');
      if (versions.length !== expected.length || !expected.every(v => versions.includes(v)) ||
          Number(rows.find(r => r.key === 'schema_version')?.value) !== Math.max(...expected) ||
          !/^0\.26\.\d+$/.test(basic.schemaVersion ?? '')) throw new Error();
    } catch { throw new RecoveryError('数据库版本不匹配；请用与服务相同版本的工具，先由服务完成迁移'); }
    if (!access.enabled()) throw new RecoveryError('协作 Owner 无效、已停用或不在 PM 允许名单中，请检查协作 Owner 配置');
    if (command === 'list') return access.listTokens().map(({ id, label, createdAt, lastUsedAt, revokedAt }) => ({ id, label, createdAt, lastUsedAt, revoked: revokedAt !== null }));
    const audit = (tokenId, action) => db.prepare(
      "INSERT INTO nweb_collab_event (at_ms,actor,obj_kind,obj_id,action) VALUES (?,'ops-cli','token',?,?)",
    ).run(Date.now(), String(tokenId), action);
    if (command === 'revoke') {
      const revoked = access.revoke(Number(id));
      audit(id, 'revoked');
      return revoked;
    }
    const issued = access.mint(values.label ?? 'ops-cli', 'ops-cli');
    const path = resolve(values.out);
    let fd;
    try { fd = openSync(path, 'wx', 0o600); }
    catch (err) { throw new RecoveryError(err.code === 'EEXIST' ? '输出文件已存在，拒绝覆盖' : '无法新建输出文件，请检查目录与权限'); }
    // Remember only our own new file, so rollback never deletes a pre-existing file.
    outputPath = path;
    try {
      fchmodSync(fd, 0o600);
      writeFileSync(fd, `${issued.token}\n`);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    audit(issued.id, 'minted');
    return { id: issued.id, label: issued.label, path };
  });
  committed = true;
  console.log(JSON.stringify(result));
} catch (err) {
  if (outputPath && !committed) unlinkSync(outputPath);
  console.error(err instanceof RecoveryError || err instanceof ConfigError || err instanceof AppError ? err.message : '操作失败，请检查库文件、输出目录与权限（不会输出令牌或数据库内容）');
  process.exitCode = 1;
} finally {
  db?.close();
}
