import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {staleFiles} from '../../../deploy/generate.mjs';
import {loadBrandedConfig} from '../../src/brand.mjs';

test('generated deployment templates and documentation match the current schema', () => {
  assert.deepEqual(staleFiles(), []);
});

test('runtime environment takes precedence over mounted branding', () => {
  const config = loadBrandedConfig({NWEB_SECRET_KEY:randomBytes(32).toString('hex'),
    NWEB_APP_NAME:'Forest', NWEB_SHORT_NAME:'Pine', NWEB_THEME_COLOR:'#246840',
    NWEB_LOGIN_TEXT:'Members', NWEB_FEATURE_CHAT:'off'});
  assert.equal(config.brand.name, 'Forest');
  assert.equal(config.brand.shortName, 'Pine');
  assert.equal(config.brand.themeColor, '#246840');
  assert.equal(config.brand.loginText, 'Members');
  assert.equal(config.features.chat, false);
});

test('startup reports multiple invalid fields without their supplied values', () => {
  assert.throws(() => loadBrandedConfig({NWEB_PORT:'invalid-port',NWEB_FEATURE_CHAT:'invalid-switch'}), err => {
    for (const key of ['NWEB_PORT','NWEB_FEATURE_CHAT','NWEB_SECRET_KEY']) assert.ok(err.message.includes(key));
    assert.doesNotMatch(err.message,/invalid-port|invalid-switch/);
    return true;
  });
});
