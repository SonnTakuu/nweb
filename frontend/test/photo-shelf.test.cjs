"use strict";

const assert = require("assert");
const fs = require("fs");
const vm = require("vm");

const path = require("node:path");
const source = require('./tpl-src.cjs')();
const readerStart = source.indexOf("var b88draw = lrdraw;");
const start = source.indexOf("var b88translate = t;");
const end = source.indexOf("/* Capture before the viewer");
assert(readerStart >= 0 && start >= 0 && end > start, "b88 shelf wrapper is present");
assert(!source.includes("var b88draw = draw"), "shelf draw wrapper does not overwrite the reader draw backup");
assert(source.includes("var b88ShelfDraw = draw"), "shelf draw wrapper uses a distinct backup name");

const context = {
  API: {live: true},
  B88: {smartShelf: false},
  MODES: [["surprise"], ["random"], ["mixed"], ["smart"], ["live"]],
  LSM: ["surprise", "random", "mixed", "smart"],
  IC: {swipe: "swipe"},
  NAV: [{kids: [["grid", "grid"], ["folder", "folder"], ["swipe", "swipe"]]}],
  S: {g: 0, k: [2]},
  phxImm: () => true,
  phxOk: () => true,
  phxK: key => key === "swipe" ? 2 : -1,
  t: key => key,
  phxLibRows: () => [{key: "fav", label: "Favorites"}],
  lsshelf: function() {
    return context.LSM.map(mode => mode === "smart" ? mode + ":降级为随机" : mode).join("|");
  },
  lrCalls: 0,
  drawCalls: 0,
  draw: function() { context.drawCalls++; return "draw"; },
  lrdraw: function() { context.lrCalls++; return "lr"; },
  lrgo: () => "lrgo",
  lrclose: () => "lrclose",
  shut: () => "shut",
  b88clear: () => {},
  b88release: () => {},
  b88reader: () => {},
  pxLiveOff: () => {},
  PXL: {},
  RL: {},
  phxGo: function(key) {
    context.route = key;
    context.S.k[0] = key === "swipe" ? 2 : 0;
    context.draw();
    return true;
  },
  console,
};
context.window = context;
context.document = {addEventListener: function(name, fn) { if (name === "click") context.clickHandler = fn; }, querySelector: () => null};
vm.createContext(context);
vm.runInContext(source.slice(readerStart, end) + "\nthis.__test={shelf:lsshelf,rows:phxLibRows,go:phxGo,label:t,lrdraw:lrdraw,draw:draw};", context);

assert.strictEqual(context.__test.lrdraw(), "lr", "reader wrapper returns the original lrdraw result");
assert.strictEqual(context.lrCalls, 1, "reader wrapper calls the saved lrdraw once");
assert.strictEqual(context.drawCalls, 0, "reader wrapper does not call ordinary draw");
assert.strictEqual(context.__test.draw(), "draw", "shelf wrapper returns the original draw result");
assert.strictEqual(context.drawCalls, 1, "shelf wrapper calls the saved draw once");

assert.deepStrictEqual(context.__test.shelf(), "surprise|random|mixed|live", "ordinary Immich route shows the ordinary rows plus Live");
assert.strictEqual(context.__test.label("photos.view.swipe"), "photos.view.swipe", "ordinary Immich route keeps the normal swipe label");

const row = context.__test.rows().find(item => item.key === "smartShelf");
assert(row, "Library exposes the ordinary smart shelf entry");
row.act();
assert.strictEqual(context.route, "swipe", "smart shelf entry reaches the existing swipe route");
assert.strictEqual(context.B88.smartShelf, true, "smart shelf route is marked before draw");
assert.strictEqual(context.__test.shelf(), "smart:降级为随机", "smart route puts the smart row first on the phone");
assert.strictEqual(context.__test.label("photos.view.swipe"), "swipe.mode.smart", "smart route gets the smart label");

context.clickHandler({target: {closest: () => ({dataset: {g: "0", k: "2"}})}});
context.__test.go("swipe");
assert.strictEqual(context.B88.smartShelf, false, "directly selecting the swipe route restores the ordinary shelf");
assert.strictEqual(context.__test.shelf(), "surprise|random|mixed|live", "swipe route shows the ordinary rows plus Live");
assert(/\.endc button\[hidden\]\s*\{\s*display:\s*none\s*\}/.test(source), "T-423: hidden end-card trash button must stay hidden (display:flex on .endc button would show an empty red icon)");
console.log("b88 real shelf behavior: PASS");
