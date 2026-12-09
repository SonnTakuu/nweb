import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

// docs/34 §7 末段：跟随手机相册开着时，网页「选择上传」（只有文件、没有本机照片标识）仍可用，只是不登记成已绑定的自动同步资源。
test('跟随手机相册开着：网页选择上传（无本机标识）照常上传，大文件续传也能接着传', async () => {
  const t = await setupImmich();
  try {
    await t.connect(); const dad = await t.bound('dad');
    t.nweb.config.phoneSync = true;
    t.nweb.app.media.phoneSync = {};
    const direct = await t.nweb.app.request('/api/photos/backup/assets', { method:'POST', headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','x-nweb-filename':'a.jpg'}, body:Buffer.from('x') });
    assert.equal(direct.status, 201, `网页直传应成功，实际 ${direct.status} ${direct.headers.get('x-nweb-error')}`);
    const start = await t.nweb.app.request('/api/photos/backup/assets', { method:'POST', headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','upload-complete':'?0','upload-length':'2','x-nweb-filename':'b.jpg'}, body:Buffer.from('y') });
    assert.equal(start.status, 201, `网页续传开头应成功，实际 ${start.status} ${start.headers.get('x-nweb-error')}`);
    const location = new URL(start.headers.get('location')).pathname;
    const end = await t.nweb.app.request(location, { method:'PATCH', headers:{cookie:dad.cookie,'content-length':'1','upload-offset':'1','upload-complete':'?1'}, body:Buffer.from('z') });
    assert.ok(end.status === 200 || end.status === 201, `网页续传收尾应成功，实际 ${end.status} ${end.headers.get('x-nweb-error')}`);
    // 原生（带本机标识）旧协议照样要升级
    const native = await t.nweb.app.request('/api/photos/backup/assets', { method:'POST', headers:{cookie:dad.cookie,'content-type':'image/jpeg','content-length':'1','x-nweb-local-id':'L1'}, body:Buffer.from('x') });
    assert.equal(native.status, 426);
  } finally { await t.teardown(); }
});
