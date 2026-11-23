import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migratePhoneSync } from '../../src/phone-sync/migration-061.mjs';
import { createPhoneStore } from '../../src/phone-sync/store.mjs';
import { randomUUID } from 'node:crypto';

test('phone device migration is repeatable and isolates installation by scope', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migratePhoneSync(db);
    migratePhoneSync(db);
    const insert = db.prepare('INSERT INTO nweb_phone_device (scope,id,installation_id,epoch,permission,sync_state,data) VALUES (?,?,?,?,?,?,?)');
    insert.run('scope-a', 'device-a', 'installation', 1, 'full', 'baselining', '{}');
    insert.run('scope-b', 'device-b', 'installation', 1, 'full', 'baselining', '{}');
    assert.throws(() => insert.run('scope-a', 'device-c', 'installation', 1, 'full', 'baselining', '{}'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM nweb_phone_device').get().n, 2);
  } finally { db.close(); }
});

test('loss of full permission freezes epoch until rebaseline', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migratePhoneSync(db);
    const s = createPhoneStore({db});
    const {device} = s.registerDevice('s', {installationId:randomUUID(),deviceName:'phone',epoch:1,permission:'full',syncState:'baselining'});
    s.updateDevice('s', device.deviceId, {epoch:1,permission:'full',syncState:'ready',baselineCompletedAt:'2026-11-18T03:00:00Z'});
    s.updateDevice('s', device.deviceId, {epoch:1,permission:'limited',syncState:'suspended'});
    assert.throws(() => s.updateDevice('s', device.deviceId, {epoch:1,permission:'full',syncState:'ready'}), {code:'baseline_required'});
  } finally { db.close(); }
});

test('epoch must rebuild baseline and resets ack', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migratePhoneSync(db);
    const store = createPhoneStore({db});
    const {device} = store.registerDevice('a', {installationId:randomUUID(),deviceName:'iPhone',epoch:1,permission:'full',syncState:'baselining'});
    const ready = store.updateDevice('a', device.deviceId, {epoch:1, permission:'full',syncState:'ready',baselineCompletedAt:'2026-11-18T03:00:00.000Z'});
    assert.equal(ready.syncState, 'ready');
    assert.throws(() => store.updateDevice('a', device.deviceId, {epoch:2,permission:'full',syncState:'ready'}), {code:'baseline_required'});
    assert.throws(() => store.updateDevice('a', device.deviceId, {epoch:3,permission:'full',syncState:'baselining'}), {code:'epoch_conflict'});
    const rebuilt = store.updateDevice('a', device.deviceId, {epoch:2,permission:'full',syncState:'baselining'});
    assert.equal(rebuilt.lastAckSeq, 0);
    assert.equal(rebuilt.baselineCompletedAt, null);
    assert.throws(() => store.updateDevice('a', device.deviceId, {epoch:1,permission:'full',syncState:'ready'}), {code:'epoch_conflict'});
  } finally { db.close(); }
});

test('registration is idempotent inside scope, isolated outside it', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migratePhoneSync(db);
    const store = createPhoneStore({db});
    const installationId = randomUUID();
    const request = {installationId, deviceName:'iPhone', epoch:1, permission:'full', syncState:'baselining'};
    const first = store.registerDevice('a', request);
    assert.equal(first.created, true);
    assert.equal(store.registerDevice('a', request).device.deviceId, first.device.deviceId);
    assert.notEqual(store.registerDevice('b', request).device.deviceId, first.device.deviceId);
    assert.equal(store.getDevice('b', first.device.deviceId), null);
    assert.throws(() => store.registerDevice('a', {...request, epoch: 2}), {code:'epoch_conflict'});
  } finally { db.close(); }
});
