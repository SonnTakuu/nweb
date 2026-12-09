const assert = require('node:assert/strict');
const fs = require('node:fs');
const test = require('node:test');
const vm = require('node:vm');
const rule = fs.readFileSync(`${__dirname}/duo-content-edge.js`, 'utf8');

function check(scene, groups, native = true) {
  return vm.runInNewContext(`${rule}(${JSON.stringify(scene)})`, {
    innerWidth: 466, innerHeight: 678,
    window: {NWEB_NATIVE: native ? {platform: 'ios', column: {side: 'right', width: 84}} : undefined},
    document: {
      documentElement: {matches: () => true},
      querySelectorAll: () => groups.map(([right, top = 20]) => ({
        getBoundingClientRect: () => ({right, left: 16, width: right - 16, height: 60, top, bottom: top + 60}),
        checkVisibility: () => true,
      })),
    },
    getComputedStyle: () => ({visibility: 'visible', paddingRight: '0px', borderRightWidth: '0px'}),
  });
}

test('accepts all visible settings groups at the common edge, within 1 pt', () => {
  assert.equal(check('settings', [[365], [367], [302, 800]]).ok, true);
});

test('rejects the second settings group at 302 even when the first is at 366', () => {
  const result = check('settings', [[366], [302]]);
  assert.equal(result.ok, false);
  assert.equal(result.boxes[1].right, 302);
  assert.equal(result.boxes[1].index, 2);
  assert.equal(result.boxes[1].ok, false);
});

test('rejects any overflow, even with another backup card at 366', () => {
  assert.equal(check('backup', [[450], [366]]).ok, false);
});

test('requires both the native right column and a visible content container', () => {
  assert.equal(check('settings', [[366]], false).ok, false);
  assert.equal(check('settings', [[366, 800]]).ok, false);
});
