// NWEB_DIRECT_BASE（App 大文件直连入口）：配了 /api/config 返回 directBase，没配不返回；只收 https。
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, ConfigError } from '../../src/config.mjs';
import { validateEnvironment } from '../../src/deployment-config.mjs';
import { makeNweb, browser } from './helpers.mjs';

const BASE = { NWEB_PORT: '3000', NWEB_PUBLIC_ORIGIN: 'https://nweb.test', NWEB_DB_PATH: '/tmp/x.db', NWEB_DATA_DIR: '/tmp/x', NWEB_SECRET_KEY: 'a'.repeat(64) };

test('loadConfig：没配 = 空；配了取 https 来源；http 或乱写直接报错', () => {
  assert.equal(loadConfig(BASE).directBase, '');
  assert.equal(loadConfig({ ...BASE, NWEB_DIRECT_BASE: '  ' }).directBase, '');
  assert.equal(loadConfig({ ...BASE, NWEB_DIRECT_BASE: 'https://app6.example.test/' }).directBase, 'https://app6.example.test');
  for (const bad of ['http://app6.example.test', 'app6.example.test', 'ftp://x.test']) {
    assert.throws(() => loadConfig({ ...BASE, NWEB_DIRECT_BASE: bad }), (e) => e instanceof ConfigError && e.message.includes('NWEB_DIRECT_BASE'), bad);
  }
});

test('部署校验：NWEB_DIRECT_BASE 必须是 https', () => {
  const errs = (v) => JSON.stringify(validateEnvironment({ NWEB_DIRECT_BASE: v }).errors);
  assert.doesNotMatch(errs('https://app6.example.test'), /NWEB_DIRECT_BASE/);
  assert.doesNotMatch(errs(''), /NWEB_DIRECT_BASE/);
  assert.match(errs('http://app6.example.test'), /NWEB_DIRECT_BASE/);
});

test('/api/config：配了返回 directBase，没配不出现这个字段', async () => {
  const on = makeNweb({ directBase: 'https://app6.example.test' });
  const off = makeNweb();
  try {
    const a = await browser(on).req('GET', '/api/config');
    assert.equal(a.status, 200);
    assert.equal(a.body.directBase, 'https://app6.example.test');
    const b = await browser(off).req('GET', '/api/config');
    assert.equal(b.status, 200);
    assert.equal('directBase' in b.body, false);
  } finally { await on.close?.(); await off.close?.(); }
});
