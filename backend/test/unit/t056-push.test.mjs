import test from 'node:test';
import assert from 'node:assert/strict';
import { migrate } from '../../src/db.mjs';
import { createSettings } from '../../src/settings.mjs';
import { uploadReminderSlot } from '../../src/upload-reminder.mjs';
import { createPush } from '../../src/push.mjs';
import { toApns } from '../../src/apns.mjs';
import { tempDb } from './helpers.mjs';

const topic = 'test.t056.app';
const token = (n) => `${String(n).padStart(2, '0')}${'ab'.repeat(31)}`;
const reminder = { enabled: true, startMinute: 1200, endMinute: 1440, timeZone: 'Asia/Tokyo' };

function fixture(t, { notifications = {}, eligible = true } = {}) {
  const temp = tempDb(); migrate(temp.db);
  let clock = Date.parse('2026-11-19T11:18:57Z');
  const sent = [];
  const config = { apns: { enabled: true, topics: [topic] }, push: { enabled: false }, services: {}, slugs: {}, defaultLang: 'en' };
  const settings = createSettings({ db: temp.db, config });
  if (Object.keys(notifications).length) settings.updateNotifications(1, notifications);
  const push = createPush({
    db: temp.db, config, settings, now: () => clock,
    lookupUser: async () => ({ username: 'alice', displayName: 'Alice' }),
    apns: { send: async (device, message) => { sent.push({ device, message }); return { result: 'ok', env: device.env }; }, close() {} },
  });
  push.setUploadReminderEligibility(async () => eligible);
  t.after(() => { push.close(); temp.cleanup(); });
  return { temp, push, sent, set clock(value) { clock = value; }, get clock() { return clock; } };
}

test('T-056 APNs registration preserves same-owner preferences, clears transfer, and separates environments', (t) => {
  const f = fixture(t);
  assert.throws(() => f.push.subscribeApns(1, { token: token(1), env: 'sandbox', topic, uploadReminder: { ...reminder, timeZone: '+09:00' } }), { code: 'bad_subscription' });
  f.push.subscribeApns(1, { token: token(1), env: 'sandbox', topic, soraEnabled: false, uploadReminder: reminder });
  f.push.subscribeApns(1, { token: token(1), env: 'sandbox', topic });
  f.push.subscribeApns(1, { token: token(1), env: 'production', topic });
  let rows = f.temp.db.prepare('SELECT * FROM nweb_push_apns ORDER BY env').all();
  assert.equal(rows.length, 2);
  assert.equal(rows.find((row) => row.env === 'sandbox').sora_enabled, 0);
  assert.equal(rows.find((row) => row.env === 'sandbox').upload_enabled, 1);
  const sandboxId = rows.find((row) => row.env === 'sandbox').id;
  f.push.subscribeApns(2, { token: token(1), env: 'sandbox', topic });
  rows = f.temp.db.prepare('SELECT * FROM nweb_push_apns').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, sandboxId);
  assert.equal(rows[0].user_id, 2);
  assert.equal(rows[0].sora_enabled, null);
  assert.equal(rows[0].upload_enabled, null);
  f.push.subscribeApns(3, { token: token(1), env: 'production', topic });
  const remaining = f.temp.db.prepare('SELECT user_id, env FROM nweb_push_apns ORDER BY env').all();
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].user_id, 3);
  assert.equal(remaining[0].env, 'production');
});

test('T-056 Sora uses device bridge choice while web/account and old native registrations use account choice', async (t) => {
  const f = fixture(t);
  f.push.subscribeApns(1, { token: token(1), env: 'sandbox', topic, soraEnabled: false });
  f.push.subscribeApns(1, { token: token(2), env: 'sandbox', topic, soraEnabled: true });
  assert.equal((await f.push.notifySora(1, { url: '/posts/latest#candidate=c1', text: 'draft' })).sent, 1);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].device.token, token(2));
});

test('T-056 Sora account switch suppresses old native registrations but not an explicit bridge opt-in', async (t) => {
  const f = fixture(t, { notifications: { sora: false } });
  f.push.subscribeApns(1, { token: token(6), env: 'sandbox', topic });
  f.push.subscribeApns(1, { token: token(7), env: 'sandbox', topic, soraEnabled: true });
  assert.equal((await f.push.notifySora(1, { url: '/posts/latest#candidate=c2', text: 'draft' })).sent, 1);
  assert.equal(f.sent[0].device.token, token(7));
});

test('T-056 silent reminder uses local slots, exact minute expiration, qualification, account switch, and dedup', async (t) => {
  const f = fixture(t);
  f.push.subscribeApns(1, { token: token(3), env: 'sandbox', topic, uploadReminder: reminder });
  const first = uploadReminderSlot(f.clock, reminder);
  assert.equal(new Date(first.expiration * 1000).toISOString(), '2026-11-19T11:20:00.000Z');
  const fold = uploadReminderSlot(Date.parse('2026-11-01T05:58:57Z'), { ...reminder, startMinute: 60, endMinute: 240, timeZone: 'America/New_York' });
  assert.equal(new Date(fold.expiration * 1000).toISOString(), '2026-11-01T06:00:00.000Z');
  assert.equal((await f.push.uploadReminderSweep(f.clock)).sent, 1);
  assert.equal(f.sent[0].message.silent, true);
  f.push.subscribeApns(1, { token: token(3), env: 'sandbox', topic, uploadReminder: reminder });
  assert.equal((await f.push.uploadReminderSweep(f.clock)).sent, 0);
  assert.equal((await f.push.uploadReminderSweep(f.clock)).sent, 0);
  f.clock += 20 * 60_000;
  assert.equal((await f.push.uploadReminderSweep(f.clock)).sent, 1);
  assert.deepEqual(toApns({ kind: 'backup.reminder.check', silent: true, collapseId: 'nweb-upload-check', expiration: first.expiration }), {
    payload: { aps: { 'content-available': 1 }, kind: 'backup.reminder.check' }, collapseId: 'nweb-upload-check',
  });
});

test('T-056 upload account switch and backup qualification stop silent reminders', async (t) => {
  const off = fixture(t, { notifications: { upload: false } });
  off.push.subscribeApns(1, { token: token(4), env: 'sandbox', topic, uploadReminder: reminder });
  assert.equal((await off.push.uploadReminderSweep(off.clock)).sent, 0);
  const unavailable = fixture(t, { eligible: false });
  unavailable.push.subscribeApns(1, { token: token(5), env: 'sandbox', topic, uploadReminder: reminder });
  assert.equal((await unavailable.push.uploadReminderSweep(unavailable.clock)).sent, 0);
});

test('按设备当地时间检查起止、设备开关与网页选过的时段', async (t) => {
  const f = fixture(t, { notifications: { startMinute: 1210, endMinute: 1235 } });
  const device = { token: token(8), env: 'sandbox', topic, uploadReminder: reminder };
  assert.equal((await f.push.uploadReminderSweep()).sent, 0);
  f.push.subscribeApns(1, device);
  for (const [time, sent] of [['11:09', 0], ['11:10', 1], ['11:29', 0], ['11:30', 1], ['11:35', 0], ['15:00', 0]]) {
    f.clock = Date.parse('2026-11-19T' + time + ':00Z');
    assert.equal((await f.push.uploadReminderSweep()).sent, sent, time);
  }
  f.push.subscribeApns(1, { ...device, uploadReminder: { ...reminder, enabled: false } });
  f.clock = Date.parse('2026-11-20T11:10:00Z');
  assert.equal((await f.push.uploadReminderSweep()).sent, 0);
});
