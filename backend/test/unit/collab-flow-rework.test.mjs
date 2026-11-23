import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, migrate } from '../../src/db.mjs';
import { createCollabStore } from '../../src/collab/store.mjs';
import { createCollabService } from '../../src/collab/service.mjs';
import { createCollabWriter } from '../../src/collab/writer.mjs';

// These lists and state strings are contractual expectations, not workflow imports.
const full = 'ask intake research plan proto trial split build review merge toProto toCanary canary integ toDev release close'.split(' ');
function setup(options = {}) {
  const db = openDb(':memory:'); migrate(db);
  const store = createCollabStore({ db, now: () => Date.parse('2026-11-18T00:00:00Z') });
  const s = createCollabService({ store, config: { collab: { ownerId: 1 } }, hub: { publish() {} } });
  const w = createCollabWriter({ store, service: s });
  w.project('nweb', { name: 'NWEB' }, true);
  const id = w.ticket(null, { project: 'nweb', title: '测试流程', result: '做完了', ...options }, true).ticket.id;
  const message = kind => w.message({ ticket: id, kind, text: '说明' });
  const card = (kind, extra = {}) => w.card(null, { ticket: id, kind, todo: '确认', ifNot: '暂停', see: {}, try: { none: '不用试' }, ...extra }, true).card;
  const reply = (c, ok, extra = {}) => s.replyCard(c.id, { clientId: `reply-${c.id}`, rev: c.rev, ok, ...(ok ? {} : { text: '需要修改' }), ...extra });
  const check = (keys, states, step, column, who, blocked = false) => {
    const t = s.ticketView(id);
    assert.equal(states.length, keys.length, 'expect one state for every step');
    assert.deepEqual(t.steps.map(x => [x.key, x.state]), keys.map((key, i) => [key, ({ D: 'done', C: 'cur', T: 'todo', S: 'skipped' })[states[i]]]));
    assert.equal(t.step, step); assert.equal(t.column, column);
    assert.equal(t.waitingOn?.who ?? null, who); assert.equal(t.blocked, blocked);
  };
  return { db, w, s, id, message, card, reply, check };
}

test('full workflow: every action checks column, waitingOn and all 17 states', () => {
  const f = setup(); const { db, w, s, id, message, card, reply, check } = f;
  const ck = (states, step, column, who, blocked) => check(full, states, step, column, who, blocked);
  try {
    ck('DCTTTTTTTTTTTTTTT', 'intake', 'run', 'pm');
    message('intake'); ck('DDCTTTTTTTTTTTTTT', 'research', 'run', 'pm');
    let c = card('plan', { reply: { mode: 'yesno', items: [{ q: '第一期', rec: true }] } });
    ck('DDDCTTTTTTTTTTTTT', 'plan', 'wait', 'owner');
    reply(c, true, { picks: { 1: true } }); ck('DDDDCTTTTTTTTTTTT', 'proto', 'run', 'pm');
    c = card('proto', { reply: { mode: 'choice', options: [{ key: 'A', title: 'A', rec: true }] } });
    ck('DDDDDCTTTTTTTTTTT', 'trial', 'wait', 'owner');
    reply(c, true, { choice: 'A' }); ck('DDDDDDCTTTTTTTTTT', 'split', 'run', 'pm');
    message('start'); ck('DDDDDDDCTTTTTTTTT', 'build', 'run', 'dev');
    w.step(id, { done: { key: 'build', summary: '内部说明' } }); ck('DDDDDDDDCTTTTTTTT', 'review', 'run', 'review');
    w.step(id, { done: { key: 'review' } }); ck('DDDDDDDDDCTTTTTTT', 'merge', 'run', 'pm');
    w.step(id, { done: { key: 'merge' } }); ck('DDDDDDDDDDCTTTTTT', 'toProto', 'run', 'pm');
    message('ready'); ck('DDDDDDDDDDDCTTTTT', 'toCanary', 'run', 'pm');
    c = card('canary'); ck('DDDDDDDDDDDDCTTTT', 'canary', 'wait', 'owner');
    reply(c, true); ck('DDDDDDDDDDDDDCTTT', 'integ', 'run', 'pm');
    message('integ'); ck('DDDDDDDDDDDDDDCTT', 'toDev', 'run', 'pm');
    c = card('dev'); ck('DDDDDDDDDDDDDDCTT', 'toDev', 'wait', 'pm');
    reply(c, true); ck('DDDDDDDDDDDDDDCTT', 'toDev', 'run', 'pm');
    w.step(id, { done: { key: 'toDev' } }); ck('DDDDDDDDDDDDDDDCT', 'release', 'run', 'pm');
    c = card('release'); ck('DDDDDDDDDDDDDDDCT', 'release', 'wait', 'pm');
    reply(c, true); ck('DDDDDDDDDDDDDDDCT', 'release', 'run', 'pm');
    w.step(id, { done: { key: 'release' } }); ck('DDDDDDDDDDDDDDDDC', 'close', 'run', 'owner');
    c = card('close'); ck('DDDDDDDDDDDDDDDDC', 'close', 'wait', 'owner');
    reply(c, true); ck('DDDDDDDDDDDDDDDDD', 'close', 'done', null);
    assert.equal(s.ticketView(id).state, 'done');
    assert.equal(s.ticketView(id, { detail: true }).steps.find(x => x.key === 'build').summary, undefined);
    assert.equal(s.ticketView(id, { detail: true, pm: true }).steps.find(x => x.key === 'build').summary, '内部说明');
  } finally { db.close(); }
});

for (const [kind, producer, issued, rejected, expectedStates] of [
    ['plan', 'research', 'plan', 'research', 'DTCTTTTTTTTTTTTTT'],
    ['proto', 'proto', 'trial', 'proto', 'DTTTCTTTTTTTTTTTT'],
    ['canary', 'toCanary', 'canary', 'build', 'DTTTTTTCTTTTTTTTT'],
    ['close', 'close', 'close', 'build', 'DTTTTTTCTTTTTTTTT'],
  ]) test(`${kind} rejection returns to ${rejected}`, () => {
    const f = setup(); const { db, w, id, card, reply, check } = f;
    try {
      w.step(id, { to: producer });
      const c = card(kind);
      assert.equal(f.s.ticketView(id).step, issued);
      assert.equal(f.s.ticketView(id).column, 'wait');
      reply(c, false);
      check(full, expectedStates, rejected, 'run', ['canary', 'close'].includes(kind) ? 'dev' : 'pm');
    } finally { db.close(); }
  });

test('unblock does not move the step; skip and PM set step preserve full mapping', () => {
  const f = setup(); const { db, w, id, card, reply, check, message } = f;
  const ck = (states, step, column, who, blocked) => check(full, states, step, column, who, blocked);
  try {
    w.step(id, { skip: ['proto', 'trial'] }); ck('DCTT SSTTTTTTTTTTT'.replaceAll(' ', ''), 'intake', 'run', 'pm');
    message('intake'); ck('DDCT SSTTTTTTTTTTT'.replaceAll(' ', ''), 'research', 'run', 'pm');
    let c = card('unblock'); ck('DDCT SSTTTTTTTTTTT'.replaceAll(' ', ''), 'research', 'wait', 'pm', true);
    reply(c, true); ck('DDCT SSTTTTTTTTTTT'.replaceAll(' ', ''), 'research', 'run', 'pm');
    c = card('plan'); ck('DDDC SSTTTTTTTTTTT'.replaceAll(' ', ''), 'plan', 'wait', 'owner');
    reply(c, true); ck('DDDD SSCTTTTTTTTTT'.replaceAll(' ', ''), 'split', 'run', 'pm');
    w.step(id, { to: 'build' }); ck('DDDD SSTCTTTTTTTTT'.replaceAll(' ', ''), 'build', 'run', 'dev');
  } finally { db.close(); }
});

for (const [name, options, keys] of [
  ['decide', { type: 'decide' }, 'ask intake research plan split build review merge toProto toCanary canary integ toDev release close'],
  ['infra', { type: 'feature', flow: 'infra' }, 'ask intake research plan build review merge toDev close'],
  ['release', { type: 'release' }, 'toCanary canary integ toDev release close'],
  ['rule', { type: 'rule' }, 'ask intake build review close'],
]) test(`${name} flow reaches Owner-approved closure`, () => {
  const f = setup(options); const { db, w, s, id, message, card, reply } = f;
  try {
    assert.equal(s.ticketView(id).flow, name);
    assert.deepEqual(s.ticketView(id).steps.map(x => x.key), keys.split(' '));
    // Exercise each actual step's ordinary artifact, never direct-close the ticket.
    for (const key of keys.split(' ')) {
      if (key === 'ask' || ['plan', 'canary'].includes(key)) continue;
      if (['intake', 'split', 'toProto', 'integ'].includes(key)) message(({ intake: 'intake', split: 'start', toProto: 'ready', integ: 'integ' })[key]);
      else if (['research', 'toCanary', 'toDev', 'release', 'close'].includes(key)) {
        const c = card(({ research: 'plan', toCanary: 'canary', toDev: 'dev', release: 'release', close: 'close' })[key]);
        reply(c, true);
        if (key === 'toDev' || key === 'release') w.step(id, { done: { key } });
      } else w.step(id, { done: { key } });
    }
    const t = s.ticketView(id);
    assert.equal(t.state, 'done'); assert.equal(t.column, 'done');
    assert.deepEqual(t.steps.map(x => [x.key, x.state]), keys.split(' ').map(key => [key, 'done']));
  } finally { db.close(); }
});
