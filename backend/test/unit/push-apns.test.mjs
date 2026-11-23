import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tempDb } from './helpers.mjs';
import { migrate } from '../../src/db.mjs';
import { createPush } from '../../src/push.mjs';

test('APNs-only registration and delivery uses native transport', async () => {
  const t = tempDb();
  try {
    migrate(t.db);
    const sent = [];
    const config = { push: { enabled: false }, apns: { enabled: true, topics: ['example.app'] }, services: {}, slugs: {} };
    const push = createPush({ db: t.db, config, settings: { getAll: () => ({ lang: 'en' }) }, lookupUser: async () => ({ username: 'u' }), apns: { send: async (d, p) => { sent.push(p); return { result: 'ok', env: d.env }; }, close() {} } });
    const { device } = push.subscribeApns(1, { token: 'abcd', env: 'sandbox', topic: 'example.app' });
    assert.match(device.id, /^apns:/);
    assert.equal((await push.notify(1, 'posts.new', { url: '/x', text: 'hello' })).sent, 1);
    assert.equal(sent[0].kind, 'posts.new');
  } finally { t.cleanup(); }
});

test('retry cooldown retains device beyond fifth failure and 403 retention', async () => {
  const t = tempDb();
  try {
    migrate(t.db); let clock = 1_000_000; let result = { result: 'retry', status: 503 }; let calls = 0;
    const config = { push: { enabled: false }, apns: { enabled: true, topics: ['example.app'] }, services: {}, slugs: {} };
    const push = createPush({ db: t.db, config, now: () => clock, settings: { getAll: () => ({ lang: 'en' }) }, lookupUser: async () => ({}), apns: { send: async () => { calls++; return result; }, close() {} } });
    push.subscribeApns(1, { token: 'abcd', env: 'sandbox', topic: 'example.app' });
    const fire = () => push.notify(1, 'posts.new', { url: '/x' });
    await fire(); await fire(); assert.equal(calls, 1);
    assert.equal(t.db.prepare('SELECT next_attempt_at FROM nweb_push_apns').get().next_attempt_at, 1900);
    clock += 900_000; result = { result: 'config', status: 403 }; await fire();
    assert.equal(t.db.prepare('SELECT fail_count FROM nweb_push_apns').get().fail_count, 1);
    result = { result: 'retry', status: 429 };
    for (let i = 0; i < 4; i++) { await fire(); clock += 900_000; }
    assert.equal(t.db.prepare('SELECT fail_count FROM nweb_push_apns').get().fail_count, 5);
  } finally { t.cleanup(); }
});

test('in-flight invalidation cannot erase a refreshed registration', async () => {
  const t = tempDb();
  try {
    migrate(t.db); let resolve; let started;
    const ready = new Promise(r => { started = r; });
    const config = { push: { enabled: false }, apns: { enabled: true, topics: ['example.app'] }, services: {}, slugs: {} };
    const push = createPush({ db: t.db, config, settings: { getAll: () => ({ lang: 'en' }) }, lookupUser: async () => ({}), apns: { send: () => { started(); return new Promise(r => { resolve = r; }); }, close() {} } });
    const sub = { token: 'abcd', env: 'sandbox', topic: 'example.app' };
    push.subscribeApns(1, sub); const pending = push.notify(1, 'posts.new', { url: '/x' }); await ready;
    push.subscribeApns(1, sub); resolve({ result: 'remove' }); await pending;
    assert.equal(push.listDevices(1).length, 1);
    push.subscribeApns(2, sub); assert.equal(push.listDevices(1).length, 0); assert.equal(push.listDevices(2).length, 1);
    assert.equal(push.unsubscribeApns(1, { token: 'abcd' }).removed, false);
  } finally { t.cleanup(); }
});
