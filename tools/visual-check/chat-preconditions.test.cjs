const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const config = require('./nweb.json');
const threads = config.states.filter(s => /^chat-(thread|voice)/.test(s.name));
const voice = threads.find(s => s.name === 'chat-voice');
const [identity, count, target] = voice.steps.find(step => step.assert).assert;
const vars = {VC_CHAT_ID:'99', VC_CHAT_TITLE:'聊天视频测试', VC_CHAT_MESSAGES:'9'};
const expand = s => s.replace(/\$\{(\w+):-\}/g, (_, key) => vars[key]);
const evaluate = (check, scope) => vm.runInNewContext(`(${expand(check.eval)})()`, scope);

test('setup and thread states select the specified ID, not the first row', () => {
  let selected;
  const scope = {CH:{cv:{other:{id:1}, target:{id:99}}}, imopen:k=>{selected=k;}};
  for (const {steps} of [config.setup, ...threads]) {
    selected = null;
    evaluate(steps[2], scope);
    assert.equal(selected, 'target');
  }
  selected = null;
  delete scope.CH.cv.target;
  assert.throws(() => evaluate(config.setup.steps[2], scope), /夹具错误/);
  assert.equal(selected, null);
});

test('wrong conversation is not reached even with matching title and message count', () => {
  const actual = evaluate(identity, {CH:{cur:'other'}, imc:()=>({id:'other'}), imname:()=>vars.VC_CHAT_TITLE});
  const expected = Object.fromEntries(Object.entries(identity.expected).map(([k,v])=>[k,expand(v)]));
  assert.deepEqual({...actual}, {...expected,id:'other'});
  assert.notDeepEqual({...actual}, expected);
});

test('require exactly nine settled messages before actions', () => {
  assert.equal(threads.length, 4);
  for (const state of threads) {
    assert.deepEqual(state.steps[4].assert.slice(0, 2), [identity, count]);
    assert.deepEqual(state.preconditions.slice(0, 2), [identity, count]);
  }
  assert.deepEqual(config.setup.steps.at(-1).assert, [identity, count]);
  assert.match(count.name, /^夹具错误/);
  const messages = {ok:true, busy:false};
  const scope = {CH:{cur:'target'}, imM:()=>messages};
  for (const n of [5, 9, 10]) {
    messages.items = Array.from({length:n}, () => ({}));
    assert.equal(evaluate(count, scope) === expand(count.expected), n === 9);
  }
  messages.items.pop();
  messages.items[0]._l = true;
  assert.equal(evaluate(count, scope), null);
});

test('missing voice bubble fails before the scroll action', () => {
  assert.deepEqual(voice.preconditions, [identity,count,target]);
  assert.equal(vm.runInNewContext(`(${target.eval})()`, {document:{querySelector:()=>null}}), false);
});
