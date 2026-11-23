"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function read(name) {
  return fs.readFileSync(path.join(__dirname, "..", name), "utf8");
}

const viewer = read("work/b119-viewer.js");

function viewerContext() {
  let readonly = false;
  const context = {
    API: {live: true},
    IC: {find: "find", map: "map", pin: "pin", play: "play", pen: "pen", user2: "user2", user: "user", pplone: "pplone", img: "img", pause: "pause"},
    PV: {lv: {items: []}},
    pxPvSync: () => {},
    lvdraw: () => {},
    shut: () => {},
    pvxPanUnmount: () => {},
    PhotoOps: {readOnly: () => readonly},
    PhotoOpsEdit: {open: () => {}},
    photoReadOnly: () => readonly,
    phxPvOn: () => true,
    phxImm: () => true,
    phxFeat: () => ({profileImage: true, metadataWrite: true, search: {smart: true}}),
    t: key => key,
    areq: () => Promise.reject(context.avatarError),
    ask2: (_title, _text, _action, confirm) => confirm(),
    toast: message => context.toasts.push(message),
    toasts: [],
    avatarError: {status: 500, code: "network"},
    setTimeout: () => 0,
    clearTimeout: () => {},
    requestAnimationFrame: fn => fn(),
    console,
  };
  context.window = context;
  context.document = {
    head: {appendChild: () => {}},
    getElementById: () => null,
    createElement: () => ({style: {}, setAttribute: () => {}, appendChild: () => {}}),
    addEventListener: () => {},
  };
  context.addEventListener = () => {};
  context.$ = id => id === "pv" ? {querySelector: () => null} : null;
  vm.createContext(context);
  vm.runInContext(viewer + "\nthis.__viewerTest={menu:pvxMenuRows,setAvatar:pvxSetAvatar,avatarNeedsReconnect:pvxAvatarNeedsReconnect};", context);
  context.setReadonly = value => { readonly = value; };
  return context;
}

function metadataContext() {
  const context = {t: key => key, setTimeout: () => 0, console, API: {live: false}};
  context.window = context;
  context.document = {addEventListener: () => {}, getElementById: () => null};
  vm.createContext(context);
  const body = read("work/b119-photoops-edit.js").replace(/\n\}\)\(\);\s*$/, "\n");
  vm.runInContext(body + "\nwindow.__photoOpsTest={rating:function(multi){POE={ids:multi?[\"a\",\"b\"]:[\"a\"],data:{rating:multi?\"unchanged\":null}};return poRatingButtons();}};\n})();", context);
  return context;
}

async function runtimeChecks() {
  const v = viewerContext();
  assert.strictEqual(v.__viewerTest.avatarNeedsReconnect({status: 404}), true, "avatar 404 is a reconnect case");
  assert.strictEqual(v.__viewerTest.avatarNeedsReconnect({status: 403}), true, "avatar 403 is a reconnect case");
  assert.strictEqual(v.__viewerTest.avatarNeedsReconnect({status: 500, code: "network"}), false, "general avatar errors stay generic");

  let rows = [];
  v.__viewerTest.menu({kind: "photo", mine: true, id: "mine"}, (key) => rows.push(key));
  assert(rows.includes("pvx-avatar") && rows.includes("pvx-edit"), "editable viewer exposes avatar and edit actions");
  v.setReadonly(true);
  rows = [];
  v.__viewerTest.menu({kind: "photo", mine: true, id: "readonly"}, (key) => rows.push(key));
  assert(!rows.includes("pvx-avatar") && !rows.includes("pvx-edit"), "read-only viewer hides write actions");

  for (const error of [{status: 404}, {status: 403}, {status: 500, code: "network"}]) {
    v.setReadonly(false);
    v.avatarError = error;
    v.__viewerTest.setAvatar({kind: "photo", mine: true, id: "avatar"});
    await Promise.resolve();
    const expected = error.status === 404 || error.status === 403 ? "photoOps.viewer.avatarReconnect" : "photoOps.viewer.avatarFail";
    assert(v.toasts.includes(expected), "avatar action reports the expected error class");
    v.toasts.length = 0;
  }

  const m = metadataContext();
  const single = m.__photoOpsTest.rating(false);
  const multi = m.__photoOpsTest.rating(true);
  assert(!single.includes('data-po-rating="-1"') && !multi.includes('data-po-rating="-1"'), "production rating renderer omits rejected");
  for (const value of ["", "1", "2", "3", "4", "5"]) assert(single.includes('data-po-rating="' + value + '"'), "single rating renderer includes " + (value || "unrated"));
  assert(multi.includes('data-po-rating="unchanged"'), "multi rating renderer includes unchanged");
}

runtimeChecks().then(() => {
  console.log("b119 photoops UI contract: PASS");
}).catch(error => {
  console.error(error);
  process.exitCode = 1;
});
