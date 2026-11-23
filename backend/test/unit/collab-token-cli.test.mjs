import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync, existsSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { makeNweb } from './helpers.mjs';
import { parseWorkConfig } from '../../src/work/config.mjs';

const env = { NWEB_COLLAB: 'on', NWEB_COLLAB_OWNER: '1', NWEB_PM_AGENT: 'dev', NWEB_PM_ALLOW_USERS: '1' };
const cli = (n, args, extra = {}) => spawnSync(process.execPath, ['--no-warnings', 'scripts/collab-token.mjs', ...args], {
  cwd: new URL('../../', import.meta.url), encoding: 'utf8',
  env: { PATH: process.env.PATH, ...env, NWEB_DB_PATH: n.config.dbPath, ...extra },
});
const success = r => assert.equal(r.status, 0, r.stderr);

test('ops CLI mints privately while app is running, lists safely and revokes live', async () => {
  const n = makeNweb({ work: parseWorkConfig(env) });
  try {
    await n.addUser({ username: 'owner', password: 'test-password' });
    n.config.collab = { enabled: true, ownerId: 1, tokens: [] }; n.reopen();
    const out = join(n.dataDir, 'pm-token');
    const r = cli(n, ['mint', '--out', out, '--label', 'ops test']); success(r);
    const secret = readFileSync(out, 'utf8').trim();
    assert.ok(/^nwcp_[A-Za-z0-9_-]{43}$/.test(secret), 'existing token format');
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), 'no plaintext output');
    assert.equal(statSync(out).mode & 0o777, 0o600);
    const issued = JSON.parse(r.stdout);
    assert.deepEqual(Object.keys(issued).sort(), ['id', 'label', 'path']);
    const rows = n.db.prepare('SELECT * FROM nweb_collab_token').all();
    assert.ok(!JSON.stringify(rows).includes(secret), 'only digest stored');
    assert.equal(rows[0].created_by, 'ops-cli');
    const me = () => n.app.request('/api/collab/pm/me', { headers: { authorization: ['Bearer', secret].join(' ') } });
    assert.equal((await me()).status, 200);
    const list = cli(n, ['list']); success(list);
    assert.ok(!list.stdout.includes(secret) && !list.stdout.includes(rows[0].digest));
    const item = JSON.parse(list.stdout)[0];
    assert.deepEqual(Object.keys(item).sort(), ['createdAt', 'id', 'label', 'lastUsedAt', 'revoked']);
    assert.ok(item.lastUsedAt); assert.equal(item.revoked, false);
    const again = cli(n, ['mint', '--out', out]);
    assert.notEqual(again.status, 0); assert.equal(readFileSync(out, 'utf8').trim() === secret, true);
    assert.equal(n.db.prepare('SELECT count(*) n FROM nweb_collab_token').get().n, 1);
    success(cli(n, ['revoke', String(issued.id)]));
    assert.equal((await me()).status, 401);
    assert.equal(JSON.parse(cli(n, ['list']).stdout)[0].revoked, true);
    const events = n.db.prepare("SELECT actor,action FROM nweb_collab_event WHERE obj_kind='token' ORDER BY id").all();
    assert.deepEqual(events.map(e => [e.actor, e.action]), [['ops-cli', 'minted'], ['ops-cli', 'revoked']]);
  } finally { n.app.collab?.stop(); n.cleanup(); }
});

for (const command of ['mint', 'list', 'revoke']) {
  test(`ops CLI rejects ${command} when collab is off`, () => {
    const n = makeNweb();
    try {
      const out = join(n.dataDir, 'token');
      const args = command === 'mint' ? ['mint', '--out', out] : command === 'revoke' ? ['revoke', '1'] : ['list'];
      const r = cli(n, args, { NWEB_COLLAB: 'off' });
      assert.notEqual(r.status, 0); assert.match(r.stderr, /NWEB_COLLAB/);
      assert.equal(existsSync(out), false);
    } finally { n.cleanup(); }
  });
}

test('ops CLI requires out and refuses symlink without minting', async () => {
  const n = makeNweb();
  try {
    await n.addUser({ username: 'owner', password: 'test-password' });
    assert.notEqual(cli(n, ['mint']).status, 0);
    const out = join(n.dataDir, 'token');
    symlinkSync(join(n.dataDir, 'absent-target'), out);
    const r = cli(n, ['mint', '--out', out]);
    assert.notEqual(r.status, 0); assert.match(r.stderr, /已存在/);
    assert.equal(existsSync(join(n.dataDir, 'absent-target')), false);
    assert.equal(n.db.prepare('SELECT count(*) n FROM nweb_collab_token').get().n, 0);
  } finally { n.cleanup(); }
});

test('ops CLI refuses missing or invalid Owner and respects stored PM allow', async () => {
  const n = makeNweb();
  try {
    const out = join(n.dataDir, 'token');
    const missing = cli(n, ['mint', '--out', out], { NWEB_COLLAB_OWNER: '' });
    assert.notEqual(missing.status, 0); assert.match(missing.stderr, /NWEB_COLLAB_OWNER/);
    assert.notEqual(cli(n, ['mint', '--out', out]).status, 0);
    await n.addUser({ username: 'owner', password: 'test-password' });
    n.store.instanceSettings.set('chat.bots.pm.allow', [], 1);
    assert.notEqual(cli(n, ['mint', '--out', out]).status, 0);
    n.store.instanceSettings.set('chat.bots.pm.allow', [1], 1);
    success(cli(n, ['mint', '--out', out], { NWEB_PM_ALLOW_USERS: '' }));
    n.setUser(1, { rowStatus: 'ARCHIVED' });
    assert.notEqual(cli(n, ['list']).status, 0);
  } finally { n.cleanup(); }
});

for (const mutation of [
  "UPDATE nweb_meta SET value='999' WHERE key='schema_version'",
  "DELETE FROM nweb_meta WHERE key='migration:57'",
  "INSERT INTO nweb_meta VALUES ('migration:999','0')",
]) {
  test(`ops CLI refuses incompatible database: ${mutation.split(' ')[0]}`, async () => {
    const n = makeNweb();
    try {
      await n.addUser({ username: 'owner', password: 'test-password' });
      n.db.exec(mutation);
      const out = join(n.dataDir, 'token');
      const r = cli(n, ['mint', '--out', out]);
      assert.notEqual(r.status, 0); assert.match(r.stderr, /数据库版本/);
      assert.equal(existsSync(out), false);
      assert.equal(n.db.prepare('SELECT count(*) n FROM nweb_collab_token').get().n, 0);
    } finally { n.cleanup(); }
  });
}

test('ops CLI rolls back token and file if audit insertion fails', async () => {
  const n = makeNweb();
  try {
    await n.addUser({ username: 'owner', password: 'test-password' });
    n.db.exec("CREATE TRIGGER no_token_audit BEFORE INSERT ON nweb_collab_event BEGIN SELECT RAISE(ABORT, 'test failure'); END");
    const out = join(n.dataDir, 'token');
    assert.notEqual(cli(n, ['mint', '--out', out]).status, 0);
    assert.equal(existsSync(out), false);
    assert.equal(n.db.prepare('SELECT count(*) n FROM nweb_collab_token').get().n, 0);
  } finally { n.cleanup(); }
});

test('ops CLI --db overrides environment and missing database is never created', async () => {
  const n = makeNweb();
  try {
    await n.addUser({ username: 'owner', password: 'test-password' });
    const absent = join(n.dataDir, 'absent.db');
    success(cli(n, ['list', '--db', n.config.dbPath], { NWEB_DB_PATH: absent }));
    assert.notEqual(cli(n, ['list', '--db', absent]).status, 0);
    assert.equal(existsSync(absent), false);
  } finally { n.cleanup(); }
});
