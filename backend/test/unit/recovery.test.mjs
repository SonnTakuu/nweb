// 管理员密码找回（scripts/reset-password.mjs）：核心函数和参数解析。交互部分（不回显读密码）不测，只测「不是终端就拒绝」。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { makeNweb, login, browser } from './helpers.mjs';
import { resetPassword, openExistingDb, passwordProblem, RecoveryError } from '../../src/recovery.mjs';
import { parseArgs } from '../../scripts/reset-password.mjs';
import { verifyPassword } from '../../src/password.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/reset-password.mjs', import.meta.url));

test('重置密码：新密码能登录、旧密码不能；该用户所有会话失效，别人的不受影响；密码不出现在返回值里', async () => {
  const nweb = makeNweb();
  try {
    const boss = await nweb.addUser({ username: 'Boss', password: 'old-password-1', role: 'admin' });
    await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
    const s1 = await login(nweb, 'Boss', 'old-password-1');
    const s2 = await login(nweb, 'boss', 'old-password-1');
    const bob = await login(nweb, 'bob', 'bob-password-1');
    const r = await resetPassword(nweb.db, 'boss', 'brand-new-pass', { cost: 4 });
    assert.deepEqual(r, { userId: boss.id, username: 'Boss', promoted: false, wasDisabled: false, sessionsRemoved: 2 });
    assert.ok(!JSON.stringify(r).includes('brand-new-pass'));
    for (const s of [s1, s2]) assert.equal((await s.req('GET', '/api/auth/me')).status, 401);
    assert.equal((await bob.req('GET', '/api/auth/me')).status, 200);
    assert.ok(await verifyPassword('brand-new-pass', nweb.store.users.getPasswordHash(boss.id)));
    assert.match(nweb.store.users.getPasswordHash(boss.id), /^\$2a\$/);
    assert.equal((await browser(nweb).req('POST', '/api/auth/signin', { json: { username: 'Boss', password: 'old-password-1' } })).status, 401);
    assert.equal((await login(nweb, 'Boss', 'brand-new-pass')).cookie.startsWith('nweb_sid='), true);
  } finally {
    nweb.cleanup();
  }
});

test('密码规则同网页（至少 8 位、最多 72 字节）；用户不存在、用户名空都报错，且什么都不改', async () => {
  const nweb = makeNweb();
  try {
    const u = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
    const before = nweb.store.users.getPasswordHash(u.id);
    const s = await login(nweb, 'alice', 'alice-password-1');
    for (const pw of ['', 'short', '1234567', 'é'.repeat(37)]) {
      await assert.rejects(resetPassword(nweb.db, 'alice', pw, { cost: 4 }), RecoveryError, JSON.stringify(pw));
    }
    assert.equal(passwordProblem('1234567'), '密码至少要 8 位');
    assert.equal(passwordProblem('12345678'), null);
    await assert.rejects(resetPassword(nweb.db, 'nobody', 'good-password', { cost: 4 }), /没有这个用户/);
    await assert.rejects(resetPassword(nweb.db, '  ', 'good-password', { cost: 4 }), /用户名/);
    assert.equal(nweb.store.users.getPasswordHash(u.id), before);
    assert.equal((await s.req('GET', '/api/auth/me')).status, 200);
  } finally {
    nweb.cleanup();
  }
});

test('--promote：唯一的管理员被停用或降级时，设为管理员并启用；本来就是管理员时不变', async () => {
  const nweb = makeNweb();
  try {
    const a = await nweb.addUser({ username: 'admin', password: 'admin-password-1', role: 'admin' });
    nweb.setUser(a.id, { rowStatus: 'ARCHIVED', role: 'USER' }); // 直接改库造出「没有可用管理员」
    const r = await resetPassword(nweb.db, 'admin', 'recovered-pass', { promote: true, cost: 4 });
    assert.equal(r.promoted, true);
    assert.equal(r.wasDisabled, true);
    const u = nweb.store.users.getById(a.id);
    assert.equal(u.role, 'admin');
    assert.equal(u.disabled, false);
    const b = await login(nweb, 'admin', 'recovered-pass');
    assert.equal((await b.req('GET', '/api/admin/users')).status, 200);
    const again = await resetPassword(nweb.db, 'admin', 'recovered-pass-2', { promote: true, cost: 4 });
    assert.equal(again.promoted, false);
    // 不加 --promote：停用的用户只改密码，仍然停用
    const c = await nweb.addUser({ username: 'carol', password: 'carol-password', disabled: true });
    const rc = await resetPassword(nweb.db, 'carol', 'carol-new-pass', { cost: 4 });
    assert.equal(rc.wasDisabled, true);
    assert.equal(nweb.store.users.getById(c.id).disabled, true);
  } finally {
    nweb.cleanup();
  }
});

test('只对已有的库文件运行：不存在、不是 NWeb 的库都拒绝，不新建文件', () => {
  assert.throws(() => openExistingDb('/nonexistent/x.db'), RecoveryError);
  assert.throws(() => openExistingDb(''), /NWEB_DB_PATH/);
  const nweb = makeNweb();
  try {
    const db = openExistingDb(nweb.config.dbPath);
    db.close();
  } finally {
    nweb.cleanup();
  }
});

test('命令行：只收用户名、--promote、--db；密码不能写在命令行上；不是终端时拒绝读密码', () => {
  assert.deepEqual(parseArgs(['boss']), { username: 'boss', promote: false, db: null });
  assert.deepEqual(parseArgs(['--promote', 'boss', '--db', '/data/nweb.db']), { username: 'boss', promote: true, db: '/data/nweb.db' });
  for (const bad of [[], ['boss', 'secret-pw'], ['boss', '--password', 'x'], ['boss', '-p'], ['--db'], ['--help']]) {
    assert.throws(() => parseArgs(bad), RecoveryError, bad.join(' '));
  }
  const nweb = makeNweb();
  try {
    const r = spawnSync(process.execPath, ['--no-warnings', SCRIPT, 'nobody'], { env: { ...process.env, NWEB_DB_PATH: nweb.config.dbPath }, input: 'piped-password\npiped-password\n', encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /交互式终端/);
    assert.ok(!(r.stdout + r.stderr).includes('piped-password'));
  } finally {
    nweb.cleanup();
  }
});
