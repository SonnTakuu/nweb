import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextSoraScan } from '../../src/sora/schedule.mjs';
import { login, makeNweb } from './helpers.mjs';

test('每天当地 03、09、15、21 点排班，凌晨全量且跨日继续', () => {
  let at = new Date(2026, 10, 20, 0, 15).getTime();
  for (const [date, hour] of [[20, 3], [20, 9], [20, 15], [20, 21], [21, 3]]) {
    const next = nextSoraScan(at);
    assert.deepEqual(next, { at: new Date(2026, 10, date, hour).getTime(), full: hour === 3 });
    at = next.at;
  }
});

test('只有管理员可以关掉 Sora 自动成稿，再次组装实例仍然关闭', async t => {
  const nweb = makeNweb();
  t.after(nweb.cleanup);
  const password = 'temporary-test-only';
  await nweb.addUser({ username: 'boss', role: 'admin', password });
  await nweb.addUser({ username: 'member', password });
  const admin = await login(nweb, 'boss', password);
  const member = await login(nweb, 'member', password);
  const path = '/api/admin/instance/reco';
  assert.equal((await admin.req('GET', path)).body.values.soraAutoDrafts, true);
  const change = { json: { soraAutoDrafts: false } };
  assert.equal((await member.req('PUT', path, change)).status, 403);
  assert.equal((await admin.req('PUT', path, change)).status, 200);
  assert.deepEqual(await nweb.app.sora.runOnce({ full: true }), { skipped: 'disabled' });
  nweb.reopen();
  assert.deepEqual(await nweb.app.sora.runOnce(), { skipped: 'disabled' });
});
