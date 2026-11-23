import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadConfig, ConfigError } from '../../src/config.mjs';
import { makeNweb } from './helpers.mjs';

const env = {
  NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb.test',
  NWEB_DB_PATH: '/unused/nweb.db', NWEB_DATA_DIR: '/unused/files',
  NWEB_SECRET_KEY: 'ab'.repeat(32),
};

const collab = { NWEB_COLLAB: 'on', NWEB_COLLAB_OWNER: '1', NWEB_PM_AGENT: 'dev', NWEB_PM_ALLOW_USERS: '1' };

test('collab 单模块和 home 经 loadConfig 到匿名 GET /api/config', async () => {
  const config = loadConfig({ ...env, ...collab, NWEB_PRODUCT_MODULES: 'collab', NWEB_PRODUCT_HOME: 'collab' });
  assert.deepEqual(config.product, { modules: ['collab'], home: 'collab' });
  const n = makeNweb();
  try {
    Object.assign(n.config, { product: config.product, collab: config.collab, work: config.work });
    n.reopen();
    const response = await n.app.request('/api/config');
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.product, { modules: ['collab'], home: 'collab' });
    assert.equal(body.chat.enabled, true); // chat 仍是内部依赖，不随 modules 裁剪
    assert.deepEqual(Object.keys(body.services), ['photos', 'videos', 'posts', 'chat']);
  } finally { n.cleanup(); }
});

function invalid(extra, reason) {
  assert.throws(() => loadConfig({ ...env, ...extra }), (e) => e instanceof ConfigError && reason.test(e.message));
}

test('多模块去空白、空项、重复并保留顺序；moments 不改成 posts', () => {
  assert.deepEqual(loadConfig({ ...env, ...collab, NWEB_PRODUCT_MODULES: ' videos, photos, moments, chat, collab, photos, ,videos ' }).product,
    { modules: ['videos', 'photos', 'moments', 'chat', 'collab'], home: null });
});

test('未知模块启动报错，说明键、位置与允许值但不回显输入', () => {
  for (const raw of ['photos,unknown-secret-input', 'posts', 'Photos']) {
    assert.throws(() => loadConfig({ ...env, NWEB_PRODUCT_MODULES: raw }),
      (e) => e instanceof ConfigError && /NWEB_PRODUCT_MODULES.*第.*段.*photos.*videos.*moments.*chat.*collab/.test(e.message) && !e.message.includes(raw));
  }
});

test('显式空字符串、空白或只有逗号是空集，启动报错', () => {
  for (const raw of ['', '  ', ', , ,']) invalid({ NWEB_PRODUCT_MODULES: raw }, /NWEB_PRODUCT_MODULES.*空/);
});

test('home 只能是 collab 或不设，home collab 必须显式包含 collab 模块', () => {
  for (const raw of ['photos', '', 'COLLAB', 'unknown-home']) {
    invalid({ NWEB_PRODUCT_HOME: raw }, /NWEB_PRODUCT_HOME.*collab/);
  }
  invalid({ NWEB_PRODUCT_HOME: 'collab' }, /NWEB_PRODUCT_HOME.*NWEB_PRODUCT_MODULES.*collab/);
  invalid({ NWEB_PRODUCT_MODULES: 'photos,chat', NWEB_PRODUCT_HOME: 'collab' }, /NWEB_PRODUCT_HOME.*NWEB_PRODUCT_MODULES.*collab/);
  assert.deepEqual(loadConfig({ ...env, ...collab, NWEB_PRODUCT_MODULES: 'collab', NWEB_PRODUCT_HOME: ' collab ' }).product,
    { modules: ['collab'], home: 'collab' });
});

test('modules 包含 collab 而 NWEB_COLLAB 未开启时启动报错', () => {
  for (const raw of [undefined, '', 'off']) {
    invalid({ NWEB_PRODUCT_MODULES: 'photos,collab', NWEB_COLLAB: raw }, /NWEB_PRODUCT_MODULES.*collab.*NWEB_COLLAB.*on/);
  }
  assert.deepEqual(loadConfig({ ...env, ...collab, NWEB_COLLAB: ' on ', NWEB_PRODUCT_MODULES: 'collab' }).product,
    { modules: ['collab'], home: null });
  assert.deepEqual(loadConfig({ ...env, NWEB_PRODUCT_MODULES: 'photos' }).product,
    { modules: ['photos'], home: null });
});

// Captured from app-089's anonymous GET /api/config with makeNweb defaults.
const baseline = readFileSync(new URL('../fixtures/product-baseline-config.json', import.meta.url), 'utf8');

test('product 未配置为 null，GET /api/config 去掉新增字段后与 app-089 逐字节一致', async () => {
  const config = loadConfig(env);
  assert.equal(config.product, null);
  const n = makeNweb();
  try {
    n.config.product = config.product;
    n.reopen();
    const response = await n.app.request('/api/config');
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(JSON.parse(text).product, null);
    assert.equal(text.replace(/,"product":null(?=[,}])/, ''), baseline);
  } finally { n.cleanup(); }
});
