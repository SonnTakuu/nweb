import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const swift = fs.readFileSync(new URL('../NWEBApp/Photos/PhotoNativeWebScript.swift', import.meta.url), 'utf8');
const script = swift.split('#"""')[1].split('"""#')[0];

function load(native) {
  const calls = [], web = [], saved = [];
  const item = { id: 'apple:fixture', source: 'manual', name: '森の喫茶店', lat: 35, lng: 135 };
  const context = {
    API: { geo: { search(q) { web.push(q); return { items: [] }; }, nearby() {} } },
    LP: { items: [item] },
    document: { documentElement: { lang: 'ja' }, getElementById() {}, querySelector() {}, addEventListener() {} },
    MutationObserver: class { observe() {} },
    addEventListener() {}, gpItem() {}, cplocset(v) { saved.push(v); },
    lploc(v) { return v; }, lpchoose(v) { saved.push(v); },
    NWEB_NATIVE: native ? { caps: { places: { v: 1 } } } : null,
    async NWEB_NATIVE_CALL(type, payload) { calls.push({ type, payload }); return { items: [item], provider: 'apple' }; },
  };
  context.window = context;
  vm.runInNewContext(script, context);
  return { ctx: context, calls, web, saved, item };
}
const { ctx, calls, saved, item } = load(true);
const center = { lat: 35, lng: 135 };
const result = await ctx.API.geo.search(item.name, center);
assert.equal(result.items[0].name, item.name);
assert.equal(calls[0].type, 'places.search');
assert.equal(calls[0].payload.lat, undefined); // Native obtains the current location.
ctx.LP._nwebMapBias = true;
await ctx.API.geo.search(item.name, center);
assert.equal(calls[1].payload.lat, 35);
await ctx.API.geo.nearby(35, 135, { radius: 500 });
assert.equal(calls[2].type, 'places.nearby');
ctx.gpItem(0);
assert.equal(saved[0].source, 'manual');
assert.ok(!saved[0].sourceId);
ctx.cplocset({ source: 'osm', sourceId: item.id });
assert.equal(saved[1].source, 'manual');
assert.ok(!saved[1].sourceId);
const browser = load(false);
await browser.ctx.API.geo.search(item.name, center);
assert.deepEqual(browser.web, [item.name]);
assert.equal(browser.calls.length, 0);
console.log('PASS App search, current/explicit bias, nearby, post selection and browser route');
