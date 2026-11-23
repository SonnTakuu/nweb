import assert from 'node:assert/strict';
import { test } from 'node:test';
import { brandManifest, prepareBrandAssets, renderBrandPage } from '../../src/runtime-web.mjs';

test('one shell renders per-instance text literally in HTML and in its offline configuration', () => {
  const brand = {
    name: 'North & South $&', shortName: 'N&S', version: '1.2.3', bundleId: 'org.example.north',
    themeColor: '#124269', loginText: '</script> and friends', features: { chat: false },
  };
  const shell = '<head><title>Neutral</title><meta name="theme-color" content="#ffffff"></head><div id="splash" aria-hidden="true">old</div>';
  const html = renderBrandPage(shell, brand);
  assert.ok(html.includes('<title>North &amp; South $&amp;</title>'));
  assert.ok(html.includes('content="#124269"'));
  assert.ok(html.includes('href="/apple-touch-icon.png"'));
  const preload = /window\.__NWEB_BRAND__=(.*?)<\/script>/.exec(html)[1];
  assert.deepEqual(JSON.parse(preload), brand);
  assert.equal(JSON.parse(brandManifest(brand)).short_name, brand.shortName);
});

test('install icons have the advertised dimensions and a valid ICO directory', async () => {
  const file = new URL('../../../brands/example/icon.png', import.meta.url);
  const icons = await prepareBrandAssets(file);
  for (const [name, size] of [['icon-192.png', 192], ['icon-512.png', 512], ['apple-touch-icon.png', 180]]) {
    assert.deepEqual([icons.get(name).readUInt32BE(16), icons.get(name).readUInt32BE(20)], [size, size]);
  }
  const ico = icons.get('favicon.ico');
  assert.equal(ico.readUInt16LE(2), 1);
  assert.ok(ico.subarray(ico.readUInt32LE(18)).equals(icons.get('favicon-32.png')));
  await assert.rejects(prepareBrandAssets(new URL('../../../brands/example/brand.json', import.meta.url)), /brand.icon/);
});
