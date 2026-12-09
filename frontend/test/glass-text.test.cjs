const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

const src = require('./tpl-src.cjs')();
const start = src.indexOf('function run(){', src.indexOf('// Check the darkest and lightest samples independently.'));
const run = src.slice(start, src.indexOf(' var q=0;function later()', start));

for (const vertical of [true, false]) {
  test(`glass text probes cover the ${vertical ? 'vertical' : 'horizontal'} axis without moving brightness samples`, () => {
    const width = vertical ? 50 : 206, height = vertical ? 206 : 50;
    const box = {left: 0, top: 0, right: width, bottom: height, width, height};
    const classes = new Set(['glass']);
    const control = {
      closest: () => null, contains: e => e === control, getBoundingClientRect: () => box,
      classList: {contains: name => classes.has(name), toggle: (name, set) => set ? classes.add(name) : classes.delete(name)},
      dataset: {}, style: {getPropertyValue: () => '', setProperty() {}},
    };
    const node = {nodeType: 3, textContent: 'title'}, text = {childNodes: [node]}, blank = {childNodes: []};
    for (const e of [text, blank]) {
      e.closest = () => null;
      e.contains = () => false;
    }
    let glyph, hits = [], light = [];
    const c = {
      window: {}, innerHeight: 678, Node: {TEXT_NODE:3}, getComputedStyle: () => ({color: 'rgb(17, 17, 17)'}),
      document: {
        createRange: () => ({selectNodeContents() {}, getClientRects: () => [glyph]}),
        querySelectorAll: () => [control],
        elementsFromPoint(x, y) {
          hits.push(vertical ? y : x);
          return [control, x >= glyph.left && x < glyph.right && y >= glyph.top && y < glyph.bottom ? text : blank];
        },
      },
      veils: () => ({blur: 0}), through: (_, value) => value, seen: (_, x, y) => {light.push([x,y]); return .8;},
      lumOf: x => x, srgbOf: x => x, lum: () => .02,
    };
    vm.createContext(c);
    vm.runInContext(run, c);
    for (const [a,b] of [[0,14],[18,32],[36,50]]) {
      for (const offset of [-20, 25, 32, 39, 57, 88, 142, 170, 187, 210]) {
        glyph = vertical ? {left: a, right: b, top: offset, bottom: offset + 14}
                         : {left: offset, right: offset + 14, top: a, bottom: b};
        hits = []; light = [];
        c.run();
        assert.equal(classes.has('over-text'), offset >= 0 && offset < 206, `title at ${offset} in lane ${a}–${b}`);
        assert.deepEqual(light, [.15,.5,.85].map(f => [width*f,height*(.10+.80*f)]));
        const points = [...new Set(hits)].sort((a,b) => a-b);
        assert.equal(points[0], 0);
        assert.equal(points.at(-1), 206);
        assert.ok(points.every((p,i) => i===0 || p-points[i-1]<=16));
      }
    }
  });
}
