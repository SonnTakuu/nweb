import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const hook = read('../NWEBApp/VideoPublish/video-publish.js');
const kit = read('../../../src/kit/work/b40-vupload.js');
const calls = [];
const library = { id: 'l1', name: '家庭视频' };
const page = {
    API: { live: true }, location: { protocol: 'https:' },
    VX: { mc: { upload: { enabled: true, libraries: [library] } } },
    meU: () => ({ id: 'viewer' }),
    $: () => ({ click: () => calls.push('web picker') }),
    vuDrafts: () => calls.push('drafts'), vuDraw: () => calls.push('open draft'),
    NWEB_NATIVE_CALL: async (type, payload) => calls.push([type, payload.libraries[0].id])
};
page.window = page;
const context = vm.createContext(page);
for (const name of ['vxUpOn', 'vxLibs', 'vuPick', 'vuStart']) {
    const source = kit.match(new RegExp('^function ' + name + '\\(.*$', 'm'))[0];
    vm.runInContext(source, context);
}
vm.runInContext(hook, context);
page.vuStart();
page.vuStart();
await new Promise(resolve => setImmediate(resolve));
assert.deepEqual(calls.splice(0), [['video.publish.open', 'l1']]);
page.VX.mc.upload.enabled = false;
page.vuStart();
assert.deepEqual(calls.splice(0), []);
page.VX.mc.upload.enabled = true;
page.VX.drafts = [{ id: 'u1' }];
page.vuStart();
assert.deepEqual(calls.splice(0), ['drafts']);
page.VX.want = page.VX.drafts[0];
page.vuPick();
assert.deepEqual(calls.splice(0), ['web picker']);
page.VX.want = null;
page.API.live = false;
page.vuPick();
assert.deepEqual(calls.splice(0), ['web picker']);
console.log('通过：现有视频入口、重复点击、禁用库、草稿列表、续传选片、演示通道。');
