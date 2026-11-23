import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { loadBrandedConfig, validateBrand } from '../../src/brand.mjs';
import { loadConfig } from '../../src/config.mjs';
import { FEATURE_DEFAULTS, FEATURE_ENV_KEYS } from '../../src/deployment-config.mjs';
import { createLiveConfig } from '../../src/effective-config.mjs';

const base = {
  NWEB_PORT: '18080', NWEB_DB_PATH: '/tmp/nweb.db', NWEB_DATA_DIR: '/tmp/nweb-files',
  NWEB_SECRET_KEY: 'ab'.repeat(32),
};

const fakeStore = (appearance = {}) => ({
  nwebInstance: { raw: (group) => group === 'appearance' ? appearance : {} },
});

function makeBrandFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'nweb-brand-test-'));
  const sourceDir = fileURLToPath(new URL('../../../brands/example', import.meta.url));
  const brand = JSON.parse(readFileSync(join(sourceDir, 'brand.json'), 'utf8'));
  brand.theme = 'sky';
  writeFileSync(join(dir, 'brand.json'), JSON.stringify(brand));
  copyFileSync(join(sourceDir, 'icon.png'), join(dir, 'icon.png'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('品牌运行时公开字段和 schema 功能默认值可读，旧品牌仍保留 board/editor', () => {
  const config = loadBrandedConfig(base);
  assert.deepEqual(config.brand, {
    name: 'Example App', shortName: 'Example', themeColor: '#0A84FF', loginText: '', bundleId: 'com.example.nweb',
  });
  assert.deepEqual(config.features, FEATURE_DEFAULTS);
  assert.equal(config.publicOrigin, 'https://example.com');
});

test('品牌主题是 appearance.theme 的初始值，管理员设置覆盖且删除后恢复品牌值', () => {
  const fixture = makeBrandFixture();
  try {
    const config = loadBrandedConfig({ ...base, NWEB_BRAND: fixture.dir });
    assert.equal(config.brandTheme, 'sky');

    const appearance = {};
    const live = createLiveConfig({ config, store: fakeStore(appearance) });
    assert.equal(live.config.theme.name, 'sky');
    assert.equal(live.view('appearance').values.theme, 'sky');
    assert.equal(live.view('appearance').defaults.theme, 'sky');

    appearance.theme = 'mint';
    live.refresh();
    assert.equal(live.config.theme.name, 'mint');
    assert.equal(live.view('appearance').sources.theme, 'settings');

    delete appearance.theme;
    live.refresh();
    assert.equal(live.config.theme.name, 'sky');
    assert.equal(live.view('appearance').values.theme, 'sky');
  } finally {
    fixture.cleanup();
  }
});

test('每个功能环境覆盖只改变对应布尔值，非法值不回显输入', () => {
  for (const [name, envKey] of Object.entries(FEATURE_ENV_KEYS)) {
    const config = loadConfig({ ...base, NWEB_PUBLIC_ORIGIN: 'https://nweb.test', [envKey]: 'off' });
    assert.equal(config.features[name], false, name);
    assert.throws(() => loadConfig({ ...base, NWEB_PUBLIC_ORIGIN: 'https://nweb.test', [envKey]: 'secret-value' }), (error) => {
      assert.match(error.message, new RegExp(envKey));
      assert.doesNotMatch(error.message, /secret-value/);
      return true;
    });
  }
});

test('品牌错误逐项说明字段但不包含字段值', () => {
  const result = validateBrand({ name: 'bad-secret-name', features: { chat: 'token-value' } });
  assert.ok(result.errors.length >= 2);
  const message = result.errors.join('\n');
  assert.match(message, /brand\.features\.chat/);
  assert.doesNotMatch(message, /token-value|bad-secret-name/);
});
