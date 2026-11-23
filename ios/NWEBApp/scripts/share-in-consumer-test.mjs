#!/usr/bin/env node
// Execute IntentInbox.swift's named raw-string script unchanged in vm.
// Native calls, html classes, and the composer are the only fixtures.
import assert from 'node:assert/strict';
import { File } from 'node:buffer';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const swift = readFileSync(new URL('../NWEBApp/Intents/IntentInbox.swift', import.meta.url), 'utf8');
const marker = 'private static let shareConsumerScript = #"""';
const start = swift.indexOf(marker);
assert.notEqual(start, -1, 'named shareConsumerScript is present');
const end = swift.indexOf('"""#', start + marker.length);
assert.notEqual(end, -1, 'shareConsumerScript is closed');
const script = swift.slice(start + marker.length, end);

const media = (id, name, mime, text) => {
  const bytes = Buffer.from(text);
  return { id, name, mime, size: bytes.length, bytes };
};
const item = (id, text, files = []) => ({ id, type: 'intent.compose', payload: { text, media: files } });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const tick = async () => { await Promise.resolve(); await new Promise(r => setImmediate(r)); await Promise.resolve(); };
async function until(test, message) {
  for (let i = 0; i < 80; i += 1) { if (test()) return; await tick(); }
  assert.fail(message);
}

function harness({ api, classes = [], items = [], draft = null, drop = null, doneFailures = 0, blockTake = false } = {}) {
  const copy = x => ({ id: x.id, type: x.type, payload: { text: x.payload.text, media: x.payload.media.map(m => ({ ...m, bytes: Buffer.from(m.bytes) })) } });
  const observers = [], pending = new Map(items.map(x => [x.id, copy(x)]));
  const receipts = [], reads = [], filesPassed = [], acked = new Set();
  const gate = blockTake ? deferred() : null;
  let takes = 0, composeCalls = 0, composeFromFiles = 0, failedDone = 0, releaseCalls = 0, dropMode = drop;
  const notify = () => queueMicrotask(() => observers.forEach(o => o([{ attributeName: 'class' }])));
  const names = new Set(classes);
  const classList = {
    contains: name => names.has(name),
    add: (...xs) => { const n = names.size; xs.forEach(x => names.add(x)); if (names.size !== n) notify(); },
    remove: (...xs) => { const n = names.size; xs.forEach(x => names.delete(x)); if (names.size !== n) notify(); },
  };
  const textarea = { value: draft?.text || '', dispatchEvent() { return true; } };
  const page = {
    document: { documentElement: { classList }, getElementById: id => id === 'cpt' ? textarea : null },
    File,
    atob: value => Buffer.from(String(value), 'base64').toString('binary'),
    Event: class {},
    MutationObserver: class { constructor(callback) { this.callback = callback; } observe() { observers.push(this.callback); } },
    addEventListener() {},
    queueMicrotask,
    API: api,
  };
  page.window = page;
  page.meU = () => page.API && typeof page.API.me === 'function' ? page.API.me() : null;
  if (draft) page.CP = draft;
  page.compose = () => { composeCalls += 1; page.CP = { text: '', atts: [], edit: null, busy: false }; textarea.value = ''; return page.CP; };
  page.plsFiles = files => {
    filesPassed.push(...files);
    if (!page.CP) { composeFromFiles += 1; page.compose(); }
    const accepted = dropMode === 'none' ? [] : dropMode === 'partial' ? files.slice(0, 1) : files;
    dropMode = null;
    accepted.forEach(file => page.CP.atts.push({ file }));
  };
  page.NWEB_NATIVE_CALL = async (type, payload = {}) => {
    if (type === 'intent.share.take') {
      takes += 1;
      if (takes === 1 && gate) await gate.promise;
      return { items: [...pending.values()] }; // repeatable read; done removes it
    }
    if (type === 'intent.media.read') {
      const part = [...pending.values()].flatMap(x => x.payload.media).find(x => x.id === payload.id);
      assert.ok(part, `media ${payload.id} exists`);
      reads.push({ id: payload.id, offset: payload.offset, length: payload.length });
      const offset = Number(payload.offset), chunk = part.bytes.subarray(offset, offset + Number(payload.length));
      return { base64: chunk.toString('base64'), offset, length: chunk.length, size: part.size, eof: offset + chunk.length >= part.size };
    }
    if (type === 'intent.done') {
      receipts.push({ ...payload });
      if (failedDone < doneFailures) { failedDone += 1; throw new Error('receipt failed'); }
      if (payload.ok === true) { assert.ok(Array.isArray(payload.receivedMediaIDs)); acked.add(payload.id); pending.delete(payload.id); }
      return {};
    }
    if (type === 'intent.media.release') { releaseCalls += 1; return {}; }
    throw new Error(`unexpected native call ${type}`);
  };
  const context = vm.createContext(page);
  vm.runInContext(script, context, { filename: 'IntentInbox.swift#shareConsumerScript' });
  return {
    page, classList, textarea, receipts, reads, filesPassed, acked,
    get takes() { return takes; }, get composeCalls() { return composeCalls; },
    get composeFromFiles() { return composeFromFiles; }, get failedDone() { return failedDone; }, get releaseCalls() { return releaseCalls; },
    wake() { classList.add('guest'); classList.remove('guest'); },
    releaseTake() { assert.ok(gate); gate.resolve(); },
    drain: () => page.window.__nwebShareConsumerDrain(),
  };
}

const live = (me = () => ({ id: 'u1' })) => ({ live: true, offline: false, me });

// Gating includes API-unready/demo/null/offline, live API with null/missing me,
// and repeated html wakeups. None may call take.
for (const [label, api, classes] of [
  ['unready', undefined, ['booting']],
  ['demo', { live: false, offline: false, me: () => ({ id: 'demo' }) }, []],
  ['null-api', null, []],
  ['offline', { live: true, offline: true, me: () => ({ id: 'u1' }) }, []],
  ['null-me', live(() => null), []],
  ['missing-me', { live: true, offline: false }, []],
]) {
  const h = harness({ api, classes, items: [item(`i-${label}`, 'ignored')] });
  h.wake(); h.wake(); await tick();
  assert.equal(h.takes, 0, `${label}: repeated wakeups stay gated`);
}

// Same-page login: class removal wakes the already installed consumer.
{
  const h = harness({ api: undefined, classes: ['booting', 'guest', 'signedout'], items: [item('i-login', 'same-page')] });
  h.page.API = live(); h.classList.remove('booting', 'guest', 'signedout');
  await until(() => h.acked.has('i-login'), 'same-page login was not drained');
  assert.equal(h.page.API.me().id, h.page.meU().id);
  assert.equal(h.composeCalls, 1); assert.equal(h.page.CP.text, 'same-page');
}

// A first media import must let the real attachment boundary create CP.
{
  const h = harness({ api: live(), items: [item('i-first', 'caption', [media('m-first', 'a.jpg', 'image/jpeg', 'bytes')])] });
  await until(() => h.acked.has('i-first'), 'first media import was not drained');
  assert.equal(h.composeFromFiles, 1); assert.equal(h.page.CP.atts.length, 1);
  assert.equal(h.page.CP.atts[0].file instanceof File, true); assert.equal(h.page.CP.text, 'caption');
}

// Existing drafts keep old text; all media arrive as File references and the
// native read shape / successful deletion receipt are checked end-to-end.
{
  const files = [media('m-one', 'one.txt', 'text/plain', 'one'), media('m-two', 'two.bin', 'application/octet-stream', 'two')];
  const draft = { text: 'old draft', atts: [], edit: null, busy: false };
  const h = harness({ api: live(), draft, items: [item('i-multi', 'incoming', files)] });
  await until(() => h.acked.has('i-multi'), 'multi-file draft was not drained');
  assert.equal(h.composeCalls, 0); assert.equal(h.page.CP.text, 'old draft\nincoming');
  assert.equal(h.page.CP.atts.length, 2); assert.ok(h.page.CP.atts.every(x => x.file instanceof File));
  assert.deepEqual(h.reads.map(x => [x.id, x.offset, x.length]), [['m-one', 0, 4194304], ['m-two', 0, 4194304]]);
  assert.deepEqual(h.receipts.find(x => x.ok === true), { id: 'i-multi', ok: true, receivedMediaIDs: ['m-one', 'm-two'] });
  assert.equal(h.releaseCalls, 0);
}

// Empty inbox, partial attachment, and plsFiles attaching nothing all retain
// the repeatable item; false receipts are allowed on these failure paths.
{
  const empty = harness({ api: live() }); await until(() => empty.takes === 1, 'empty inbox not read');
  assert.equal(empty.receipts.length, 0); assert.equal(empty.composeCalls, 0);
  const first = media('m-part', 'one.txt', 'text/plain', 'one'), second = media('m-second', 'two.txt', 'text/plain', 'two');
  const partial = harness({ api: live(), drop: 'partial', items: [item('i-partial', 'partial', [first, second])] });
  await until(() => partial.page.CP?.atts.length === 1, 'partial attachment not observed');
  assert.equal(partial.receipts.some(x => x.ok === true), false); await tick(); await partial.drain();
  await until(() => partial.acked.has('i-partial'), 'partial retry failed');
  assert.equal(partial.composeFromFiles, 1); assert.equal(partial.page.CP.atts.length, 2); assert.equal(partial.page.CP.text, 'partial');
  const none = harness({ api: live(), drop: 'none', items: [item('i-none', 'no files', [first, second])] });
  await until(() => none.page.CP && none.takes === 1, 'empty attachment result not observed');
  assert.equal(none.receipts.some(x => x.ok === true), false); await tick(); await none.drain();
  await until(() => none.acked.has('i-none'), 'no-file retry failed');
  assert.equal(none.page.CP.atts.length, 2); assert.equal(none.page.CP.text, 'no files');
}

// A failed done transport retries only the receipt, not composer/files/text.
{
  const h = harness({ api: live(), doneFailures: 1, items: [item('i-retry', 'retry', [media('m-retry', 'r.txt', 'text/plain', 'r')])] });
  await until(() => h.failedDone === 1, 'failed done was not attempted'); await tick(); await h.drain();
  await until(() => h.acked.has('i-retry'), 'done retry failed');
  assert.equal(h.composeFromFiles, 1); assert.equal(h.filesPassed.length, 1); assert.equal(h.page.CP.text, 'retry');
  assert.equal(h.receipts.filter(x => x.ok === true).length, 2);
}

// Concurrent drains share one in-flight take; the later repeatable read is empty.
{
  const h = harness({ api: live(), blockTake: true, items: [item('i-concurrent', 'once')] });
  await tick(); assert.equal(h.takes, 1);
  const p = [h.drain(), h.drain(), h.drain()]; h.releaseTake(); await Promise.all(p); await until(() => h.acked.has('i-concurrent'), 'concurrent drain failed');
  assert.equal(h.takes, 1); assert.equal(h.composeCalls, 1); await h.drain(); await tick(); assert.equal(h.takes, 2); assert.equal(h.composeCalls, 1);
}

console.log('PASS share-in consumer contract');
