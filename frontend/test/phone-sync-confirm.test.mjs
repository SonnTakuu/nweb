#!/usr/bin/env node
// Offline contract test for frontend/pages/phone-sync-confirm.js (the page's phone-sync pending list).
// No listener, browser, device, or network: fetch is an in-memory fake.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const scriptPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../pages/phone-sync-confirm.js');
const script = await fs.readFile(scriptPath, 'utf8');
const context = { window: {}, console, setTimeout, clearTimeout, setInterval, clearInterval };
context.window.window = context.window;
context.window.setInterval = () => 0;
context.window.clearInterval = () => {};
vm.runInNewContext(script, context, { filename: scriptPath });
const { createController } = context.window.NWEBPhoneSync;

let passed = 0;
function check(value, label) {
  assert.equal(value, true, label);
  passed += 1;
}

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

function fakeEnv(routes) {
  const calls = [];
  const win = {
    phxHas: (key) => key === 'phoneSync.pending',
    bkNative: () => true,
    API: { live: true },
    meU: () => ({ id: 'u1' }),
    fetch: async (url, init = {}) => {
      calls.push({ url, init: { ...init, body: init.body } });
      const route = routes.find((x) => (typeof x.match === 'string' ? url === x.match : x.match.test(url)) && (!x.method || x.method === (init.method || 'GET')));
      if (!route) throw new Error(`unexpected fetch ${init.method || 'GET'} ${url}`);
      const result = typeof route.body === 'function' ? route.body({ url, init, calls }) : route.body;
      return response(route.status || 200, result);
    },
  };
  return { win, calls };
}

function page({ large = false, count = 1 } = {}) {
  const items = Array.from({ length: count }, (_, i) => ({
    id: `i${i + 1}`, version: 1, assetId: `a${i + 1}`, thumb: `/thumb/${i + 1}.jpg`,
    firstReportedAt: '2026-11-19T00:00:00Z', state: 'pending',
  }));
  return {
    snapshotId: 'snap-1', listVersion: 3, total: count, nextCursor: null,
    groups: [{ groupId: 'g1', date: '2026-11-19', large, defaultSelected: !large, notice: large ? '大批量' : null, items }],
  };
}

function baseRoutes(body, decisionBody) {
  return [
    { match: '/api/photos/phone-sync/pending/summary', body: { count: body.total, listVersion: 3 } },
    { match: /^\/api\/photos\/phone-sync\/pending\?/, body },
    { match: '/api/photos/phone-sync/decisions', method: 'POST', body: decisionBody },
  ];
}

// Opening a list and closing it never writes /decisions.
{
  const list = page({ count: 1 });
  const env = fakeEnv(baseRoutes(list, { operationId: 'op-keep', state: 'completed', results: [{ id: 'i1', state: 'kept' }] }));
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.open();
  check(c.state.pending.length === 1, 'open reads one pending item');
  c.close();
  check(env.calls.filter((x) => x.url.endsWith('/decisions')).length === 0, 'no click/close writes no decisions');
}

// Single-photo delete is an explicit click and sends one item/version.
{
  const list = page({ count: 1 });
  const env = fakeEnv(baseRoutes(list, { operationId: 'op-delete', state: 'completed', undoAvailable: true, results: [{ id: 'i1', state: 'deleted' }] }));
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.open();
  await c.deleteSelected();
  const post = env.calls.find((x) => x.url.endsWith('/decisions'));
  const body = JSON.parse(post.init.body);
  check(body.action === 'delete' && body.selection.items.length === 1 && body.selection.items[0].id === 'i1', 'single delete posts selected item only');
}

// Large groups start unselected; invert is the explicit opt-in for all.
{
  const list = page({ large: true, count: 2 });
  const env = fakeEnv(baseRoutes(list, { operationId: 'op-keep', state: 'completed', results: [] }));
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.open();
  check(Object.keys(c.state.selection).length === 0, 'large group defaults unselected');
  check(c.state.pending.every((item) => item.largeGroup === true), 'large group metadata is retained for rendering');
  c.invert();
  check(Object.keys(c.state.selection).length === 2, 'invert explicitly selects large group');
}

// More than 200 selected items are split into bounded operations; a successful
// batch continues, while each operation keeps its own id for undo/status.
{
  const list = page({ count: 401 });
  const env = fakeEnv([
    { match: '/api/photos/phone-sync/pending/summary', body: { count: 401, listVersion: 3 } },
    { match: /^\/api\/photos\/phone-sync\/pending\?/, body: list },
    { match: '/api/photos/phone-sync/decisions', method: 'POST', body: { operationId: 'op-batch', state: 'completed', undoAvailable: true, results: [] } },
  ]);
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.open();
  await c.deleteSelected();
  const posts = env.calls.filter((x) => x.url.endsWith('/decisions')).map((x) => JSON.parse(x.init.body));
  check(posts.length === 3 && posts.every((body) => body.selection.items.length <= 200), 'delete selection splits at backend limit 200');
}

// Protected deletion requires a second, explicit request with the confirmation version.
{
  const list = page({ count: 1 });
  let attempts = 0;
  const routes = [
    { match: '/api/photos/phone-sync/pending/summary', body: { count: 1, listVersion: 3 } },
    { match: /^\/api\/photos\/phone-sync\/pending\?/, body: list },
    { match: '/api/photos/phone-sync/decisions', method: 'POST', body: () => {
      attempts += 1;
      return attempts === 1
        ? { error: { code: 'confirmation_required', items: [{ id: 'i1', protection: { favorite: true } }], confirmationVersion: 'cv1' } }
        : { operationId: 'op-protected', state: 'completed', results: [{ id: 'i1', state: 'deleted' }] };
    }, status: 200 },
  ];
  // The first response must be an HTTP 409 to enter the protected branch.
  routes[2].status = 409;
  const env = fakeEnv(routes);
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.open();
  await c.deleteSelected().catch(() => {});
  check(!!c.state.protection && env.calls.filter((x) => x.url.endsWith('/decisions')).length === 1, 'protected response waits without retry');
  routes[2].status = 200;
  await c.confirmProtection();
  const posts = env.calls.filter((x) => x.url.endsWith('/decisions'));
  const second = JSON.parse(posts[1].init.body);
  check(posts.length === 2 && second.acknowledgeProtection === true && second.confirmationVersion === 'cv1', 'protected confirmation is a separate explicit request');
}

// Unknown result never posts again; status is a GET-only follow-up.
{
  const list = page({ count: 1 });
  const env = fakeEnv([
    { match: '/api/photos/phone-sync/pending/summary', body: { count: 1, listVersion: 3 } },
    { match: /^\/api\/photos\/phone-sync\/pending\?/, body: list },
    { match: '/api/photos/phone-sync/decisions', method: 'POST', body: { operationId: 'op-unknown', state: 'unknown', results: [{ id: 'i1', state: 'unknown' }] } },
    { match: '/api/photos/phone-sync/operations/op-unknown', method: 'GET', body: { operationId: 'op-unknown', state: 'unknown', results: [{ id: 'i1', state: 'unknown' }] } },
  ]);
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.open();
  await c.deleteSelected();
  await c.getOperation();
  check(env.calls.filter((x) => x.url.endsWith('/decisions')).length === 1, 'unknown result is not automatically retried');
  check(env.calls.filter((x) => x.url.includes('/operations/')).length === 1, 'unknown follow-up reads operation status');
}

// T-153: Safari and the installed PWA (no App backup bridge) never read or show the pending list.
{
  const list = page({ count: 3 });
  const env = fakeEnv(baseRoutes(list, { operationId: 'op-x', state: 'completed', results: [] }));
  env.win.bkNative = () => false;
  const c = createController({ win: env.win, fetch: env.win.fetch });
  await c.refreshSummary();
  const opened = await c.open();
  check(opened === null && !c.state.modal && env.calls.length === 0, 'browser/PWA: no phone-sync request, list does not open');
}

console.log(`${passed} passed, 0 failed`);
