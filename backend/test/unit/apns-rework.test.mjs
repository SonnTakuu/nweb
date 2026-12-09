import test from 'node:test';
import assert from 'node:assert/strict';
import http2 from 'node:http2';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { createApns, parseApnsConfig } from '../../src/apns.mjs';
import { createPush } from '../../src/push.mjs';
import { migrate } from '../../src/db.mjs';
import { makeNweb, browser, login, tempDb } from './helpers.mjs';

const configApns = () => parseApnsConfig({ NWEB_APNS_TEAM_ID: 'TEAM123456', NWEB_APNS_KEY_ID: 'KEY1234567', NWEB_APNS_TOPICS: 'example.app', NWEB_APNS_KEY: generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) });
const device = () => ({ token: randomBytes(32).toString('hex'), env: 'sandbox', topic: 'example.app' });

test('silent NAT-style timeouts retire each connection, retain token and later reconnect successfully', async () => {
  const t = tempDb(); migrate(t.db);
  const server = http2.createServer(); let respond = false, connections = 0, requests = 0, clock = 1700000000000;
  server.on('stream', s => { requests++; s.on('error', () => {}); if (respond) { s.respond({ ':status': 200 }); s.end(); } });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const config = { apns: configApns(), push: { enabled: false }, services: {}, slugs: {} };
  const clients = [], logs = [];
  const apns = createApns({ config: () => config.apns, timeoutMs: 1000, connect: () => { connections++; const c = http2.connect(`http://127.0.0.1:${server.address().port}`); clients.push(c); return c; } });
  const push = createPush({ db: t.db, config, now: () => clock, settings: { getAll: () => ({ lang: 'en' }) }, lookupUser: async () => ({}), apns, log: l => logs.push(l) });
  try {
    const d = device(); push.subscribeApns(1, d);
    for (let i = 0; i < 7; i++) {
      assert.equal((await push.notify(1, 'posts.new', { url: '/x' })).removed, 0);
      const row = t.db.prepare('SELECT fail_count, next_attempt_at FROM nweb_push_apns').get();
      assert.ok(row); assert.equal(row.fail_count, 0); assert.equal(row.next_attempt_at, clock / 1000 + 60);
      assert.equal(clients.at(-1).destroyed, true); assert.equal(connections, i + 1);
      clock += 60000;
    }
    respond = true; assert.equal((await push.notify(1, 'posts.new', { url: '/x' })).sent, 1);
    assert.equal(connections, 8); assert.equal(requests, 8); assert.equal(push.listDevices(1).length, 1);
    assert(logs.some(l => JSON.parse(l).reason === 'Timeout')); assert(!logs.join('').includes(d.token));
  } finally { push.close(); await new Promise(r => server.close(r)); t.cleanup(); }
});

test('transport errors never increment failures; repeated Apple 429/5xx count but never invalidate tokens', async () => {
  const t = tempDb(); migrate(t.db); let clock = 1700000000000, response = { result: 'retry', status: null, reason: 'TransportError' };
  const logs = [], config = { apns: configApns(), push: { enabled: false }, services: {}, slugs: {} };
  const push = createPush({ db: t.db, config, now: () => clock, settings: { getAll: () => ({ lang: 'en' }) }, lookupUser: async () => ({}), log: l => logs.push(l), apns: { send: async () => response, close() {} } });
  try {
    push.subscribeApns(1, device());
    for (let i = 0; i < 6; i++) { await push.notify(1, 'posts.new', { url: '/x' }); clock += 900000; }
    assert.equal(t.db.prepare('SELECT fail_count FROM nweb_push_apns').get().fail_count, 0);
    assert(logs.some(l => JSON.parse(l).reason === 'TransportError'));
    for (const status of [429, 503]) for (let i = 0; i < 7; i++) {
      response = { result: 'retry', status }; assert.equal((await push.notify(1, 'posts.new', { url: '/x' })).removed, 0); clock += 900000;
    }
    assert.equal(t.db.prepare('SELECT fail_count FROM nweb_push_apns').get().fail_count, 14);
  } finally { push.close(); t.cleanup(); }
});

test('all configured origins work in the native webview, settings stay unchanged for unrelated users', async () => {
  const n = makeNweb({ corsOrigins: ['https://native6.example'] });
  try {
    await n.addUser({ username: 'alice', password: 'password123' }); await n.addUser({ username: 'bob', password: 'password123' });
    const a = await login(n, 'alice', 'password123'), b = await login(n, 'bob', 'password123');
    assert.deepEqual(Object.keys((await a.req('GET', '/api/settings')).body), ['settings']);
    n.config.apns = configApns(); n.config.corsOrigins = ['https://native6.example']; n.reopen();
    for (const origin of [n.config.publicOrigin, 'https://native6.example', undefined]) {
      const r = await a.req('POST', '/api/push/apns/subscribe', { json: device(), headers: origin ? { origin } : {} }); assert.equal(r.status, 201);
    }
    for (const origin of ['https://native6.example.evil', 'https://native6.example:444', 'null']) assert.equal((await a.req('POST', '/api/push/apns/subscribe', { json: device(), headers: { origin } })).status, 403);
    assert((await b.req('GET', '/api/settings')).body.push);
    n.config.apns = { enabled: false }; n.reopen();
    assert.equal((await a.req('GET', '/api/settings')).body.push.devices.length, 3);
    assert.deepEqual(Object.keys((await b.req('GET', '/api/settings')).body), ['settings']);
  } finally { n.app.push.close(); n.cleanup(); }
});
