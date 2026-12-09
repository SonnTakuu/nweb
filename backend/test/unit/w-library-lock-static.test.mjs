import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const jsPath = new URL('../../../frontend/pages/w-library-lock.js', import.meta.url);
const cssPath = new URL('../../../frontend/pages/w-library-lock.css', import.meta.url);

test('locked-folder frontend exposes the parent integration contract and all locales', async () => {
  const js = await readFile(jsPath, 'utf8');
  const css = await readFile(cssPath, 'utf8');
  assert.match(js, /wlPhotoActions\.push/);
  assert.match(js, /key:\s*['"]lock['"]/);
  assert.match(js, /\/api\/photos\/locked/);
  assert.match(js, /['"]\/status['"]/);
  assert.match(js, /['"]\/unlock['"]/);
  assert.match(js, /['"]\/assets['"]/);
  assert.match(js, /LANG === 'zh'/);
  assert.match(js, /LANG === 'ja'/);
  assert.match(js, /ロックされたフォルダ/);
  assert.match(js, /上锁文件夹/);
  assert.match(css, /var\(--sxcard/);
  assert.match(css, /var\(--accent/);
});


