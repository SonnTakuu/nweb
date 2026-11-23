import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { createApp } from '../../src/server.mjs';
import { parseApnsConfig } from '../../src/apns.mjs';
import { makeNweb, browser, login } from './helpers.mjs';

const pem = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const env = { NWEB_APNS_TEAM_ID: 'TEAM123456', NWEB_APNS_KEY_ID: 'KEY1234567', NWEB_APNS_TOPICS: 'example.app', NWEB_APNS_KEY: pem };

test('APNs parser distinguishes absent from invalid and never includes input or exception', () => {
  assert.deepEqual(parseApnsConfig({}), { enabled: false });
  assert.equal(parseApnsConfig(env).enabled, true);
  for (const [patch, expected] of [
    [{ NWEB_APNS_TEAM_ID: '' }, 'NWEB_APNS_TEAM_ID'],
    [{ NWEB_APNS_KEY_ID: 'bad-secret' }, 'NWEB_APNS_KEY_ID'],
    [{ NWEB_APNS_TOPICS: 'bad-secret' }, 'NWEB_APNS_TOPICS'],
    [{ NWEB_APNS_KEY: 'bad-secret' }, 'NWEB_APNS_KEY / NWEB_APNS_KEY_FILE'],
    [{ NWEB_APNS_PRODUCTION_KEY_ID: 'KEY1234567' }, 'NWEB_APNS_PRODUCTION_KEY_ID / NWEB_APNS_PRODUCTION_KEY / NWEB_APNS_PRODUCTION_KEY_FILE'],
  ]) {
    const result = parseApnsConfig({ ...env, ...patch });
    assert.deepEqual(result, { enabled: false, configError: expected });
    assert(!JSON.stringify(result).includes('bad-secret'));
  }
  const file = parseApnsConfig({ ...env, NWEB_APNS_KEY: '', NWEB_APNS_KEY_FILE: 'secret-path' }, { read() { throw Error('secret-exception'); } });
  assert.deepEqual(file, { enabled: false, configError: 'NWEB_APNS_KEY / NWEB_APNS_KEY_FILE' });
});

test('administrator diagnostics and safe startup log', async () => {
  const n = makeNweb({ sharp: null });
  try {
    await n.addUser({ username: 'admin', password: 'password123', role: 'admin' });
    await n.addUser({ username: 'user', password: 'password123' });
    const admin = await login(n, 'admin', 'password123');
    const user = await login(n, 'user', 'password123');
    const path = '/api/admin/diagnostics';
    assert.equal((await browser(n).req('GET', path)).status, 401);
    assert.equal((await user.req('GET', path)).status, 403);
    assert.deepEqual((await admin.req('GET', path)).body, { items: [] });
    n.config.apns = parseApnsConfig({ ...env, NWEB_APNS_KEY: 'secret-value' });
    n.reopen();
    assert.deepEqual((await admin.req('GET', path)).body, { items: [{ code: 'apns_config_invalid', message: '苹果推送：配置无效' }] });
    assert(n.logs.some(x => x.includes('APNs 未启用') && x.includes('NWEB_APNS_KEY')));
    assert(!JSON.stringify(n.logs).includes('secret-value'));
    n.config.apns = parseApnsConfig(env);
    let result = { result: 'config', status: 403, reason: 'InvalidProviderToken' };
    n.app.push.close();
    n.app = createApp({ config: n.config, db: n.db, log: l => n.logs.push(l), apns: { send: async () => result, close() {} } });
    assert.deepEqual((await admin.req('GET', path)).body, { items: [] });
    const userId = n.store.users.list().find(u => u.username === 'admin').id;
    n.app.push.subscribeApns(userId, { token: 'abcd', env: 'sandbox', topic: 'example.app' });
    await n.app.push.notify(userId, 'posts.new', { url: '/x' });
    assert.equal((await admin.req('GET', path)).body.items[0].message, '苹果推送：配置无效');
    assert(n.logs.some(l => l.includes('InvalidProviderToken')));
    result = { result: 'ok', env: 'production', status: 200 };
    await n.app.push.notify(userId, 'posts.new', { url: '/x' });
    assert.equal((await admin.req('GET', path)).body.items[0].message, '苹果推送：配置无效');
    n.app.push.close(); n.reopen();
    assert.deepEqual((await admin.req('GET', path)).body, { items: [] });
  } finally { n.app.push.close(); n.cleanup(); }
});
