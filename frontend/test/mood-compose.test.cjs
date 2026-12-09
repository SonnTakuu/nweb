const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname, '../work/family-journal.js'), 'utf8');
function harness(create = async () => ({})) {
  const calls = [], errors = [];
  const context = {performance:{getEntriesByType:() => []}, document:{addEventListener(){}},
    addEventListener(){}, T056:{epoch:1}, user:'test', value:'Today',
    t:key => key === 'journal.moodTag' ? '心情' : key, t056Uid:() => context.user,
    t056Valid:(epoch,uid) => epoch === context.T056.epoch && uid === context.user,
    compose:options => {calls.push(options); context.CP = {mood:options.mood, atts:[], busy:false};},
    $:() => ({value:context.value}), cseJoin:value => value, plim:() => ({over:false}),
    cpatts(){}, cperr:error => errors.push(error), errText:error => error.message,
    cpclose:() => {context.closed = true; context.CP = null;}, toast(){},
    API:{posts:{create:payload => {calls.push(payload); return create(payload);}}}};
  vm.createContext(context); vm.runInContext(source,context);
  context.journalReload = () => {context.reloaded = true;};
  context.journalMood();
  return {context,calls,errors};
}
test('mood opens the common composer and preserves private draft payload', async () => {
  const {context:c,calls} = harness();
  assert.equal(calls[0].mood,true);
  c.CP.vis = 1; c.CP.atts = [{st:'ok',att:{id:'test-image'}}];
  await c.journalSaveMood();
  const draft = calls[1];
  assert.equal(draft.draft,true); assert.equal(draft.visibility,'private');
  assert.equal(draft.content,'Today\n\n#心情');
  assert.deepEqual(Array.from(draft.ids),['test-image']);
  assert.equal(c.closed,true); assert.equal(c.reloaded,true);
});
test('empty and uploading moods cannot save', async () => {
  const {context:c,calls,errors} = harness();
  c.value = ' '; await c.journalSaveMood();
  c.value = 'Today'; c.CP.atts = [{st:'up'}]; await c.journalSaveMood();
  assert.equal(calls.length,1); assert.equal(errors.length,2);
});
test('session captured when opening the mood still gates saving', async () => {
  const {context:c,calls} = harness(); c.user = 'other'; c.T056.epoch++;
  await c.journalSaveMood(); assert.equal(calls.length,1);
});
test('a second save during a pending request is ignored', async () => {
  let finish; const {context:c,calls} = harness(() => new Promise(resolve => {finish = resolve;}));
  const first = c.journalSaveMood(); await c.journalSaveMood();
  assert.equal(calls.length,2); finish({}); await first;
});
test('late completion cannot close a replacement composer', async () => {
  let finish; const {context:c} = harness(() => new Promise(resolve => {finish = resolve;}));
  const pending = c.journalSaveMood(); const replacement = {}; c.CP = replacement;
  finish({}); await pending; assert.equal(c.CP,replacement); assert.equal(c.closed,undefined);
});
test('request failure releases busy state and reports the error', async () => {
  const {context:c,errors} = harness(async () => {throw Error('test failure');});
  await c.journalSaveMood(); assert.equal(c.CP.busy,false); assert.equal(errors[0],'test failure');
});
