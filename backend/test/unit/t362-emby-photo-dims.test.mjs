// T-362：Emby 当照片来源时照片对象缺宽高，前端全按方形排。真实 Emby 4.10.2（测试库实测）：
//   请求带了 Fields 却没点名 Width / Height 就不回宽高（替身照此实现）；
//   Width / Height 是文件里存的像素、不管 EXIF 方向，PrimaryImageAspectRatio 是转正后的。
// 要点：Emby 来源的照片对象（列表、单条、照片接口）缺宽高就算失败；带 EXIF 旋转的按转正后给。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startEmbyDouble } from './emby-double.mjs';
import { createEmbySource, normItem, displayDims } from '../../src/media/emby.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

let emby, src, cred;
const LIB = 'lib-photos-t362';
// [Id, 存的宽, 存的高, Emby 的转正比例, 期望宽, 期望高]
const PHOTOS = [
  ['land', 1600, 1067, 1600 / 1067, 1600, 1067],
  ['port', 1067, 1600, 1067 / 1600, 1067, 1600],
  ['square', 1500, 1500, 1, 1500, 1500],
  ['pano', 6000, 1500, 4, 6000, 1500],
  ['exif6', 1600, 1000, 0.625, 1000, 1600],
];

before(async () => {
  emby = await startEmbyDouble();
  emby.addUser({ name: 'fam', pw: 'emby-fam-secret-pw' });
  emby.addLib({ id: LIB, name: '照片', type: 'homevideos' });
  PHOTOS.forEach(([id, w, h, ar], i) => emby.addItem({
    Id: id, Name: `${id}.jpg`, Type: 'Photo', MediaType: 'Photo', ParentId: LIB, Width: w, Height: h, PrimaryImageAspectRatio: ar,
    PremiereDate: new Date(Date.UTC(2026, 11, 2, 0, 0, i)).toISOString(), DateCreated: new Date(Date.UTC(2026, 11, 2)).toISOString(),
  }));
  src = createEmbySource({ baseUrl: emby.url, guard: createNetGuard({ allowLoopback: true }), retryDelaysMs: [1, 1], sleep: async () => {} });
  cred = await src.authenticate('fam', 'emby-fam-secret-pw', 'dev-t362');
});
after(async () => { await emby.close?.(); });

const expected = new Map(PHOTOS.map(([id, , , , w, h]) => [id, { w, h }]));
function assertDims(items, where) {
  assert.ok(items.length >= PHOTOS.length, `${where}：条目不够`);
  for (const it of items) {
    if (it.kind !== 'photo') continue;
    assert.ok(it.w > 0 && it.h > 0, `${where}：Emby 来源照片 ${it.id} 缺宽高（w=${it.w} h=${it.h}）`);
    assert.deepEqual({ w: it.w, h: it.h }, expected.get(it.id), `${where}：${it.id} 宽高不对`);
  }
}

describe('Emby 照片对象必须带宽高', () => {
  test('时间线列表（listByDate）每张照片都有宽高，EXIF 旋转的按转正后', async () => {
    const r = await src.listByDate(cred, { parentId: LIB, recursive: true, kinds: ['photo', 'video'], order: 'desc', limit: 50 }, null);
    assertDims(r.items, 'listByDate');
  });
  test('文件夹列表（listItems）也有宽高', async () => {
    const r = await src.listItems(cred, { parentId: LIB, recursive: false, kinds: ['photo'], sort: 'name', order: 'asc', limit: 50 });
    assertDims(r.items, 'listItems');
  });
  test('单条（详情与非详情）也有宽高', async () => {
    for (const detail of [true, false]) {
      const it = await src.getItem(cred, 'exif6', { detail });
      assert.deepEqual({ w: it.w, h: it.h }, { w: 1000, h: 1600 }, `getItem detail=${detail}`);
    }
  });
});

describe('displayDims', () => {
  test('照片：比例更接近 高/宽 时对调；方图、缺比例不动', () => {
    assert.deepEqual(displayDims({ Width: 1600, Height: 1000, PrimaryImageAspectRatio: 0.625 }, 'photo'), { w: 1000, h: 1600 });
    assert.deepEqual(displayDims({ Width: 1600, Height: 1000, PrimaryImageAspectRatio: 1.6 }, 'photo'), { w: 1600, h: 1000 });
    assert.deepEqual(displayDims({ Width: 1600, Height: 1000 }, 'photo'), { w: 1600, h: 1000 });
    assert.deepEqual(displayDims({ Width: 1200, Height: 1200, PrimaryImageAspectRatio: 1 }, 'photo'), { w: 1200, h: 1200 });
    assert.deepEqual(displayDims({ Width: 0, Height: 1000 }, 'photo'), { w: null, h: null });
  });
  test('视频、电影不按封面比例对调', () => {
    assert.deepEqual(displayDims({ Width: 1920, Height: 1080, PrimaryImageAspectRatio: 0.6667 }, 'movie'), { w: 1920, h: 1080 });
    assert.deepEqual(displayDims({ Width: 1920, Height: 1080, PrimaryImageAspectRatio: 0.5625 }, 'video'), { w: 1920, h: 1080 });
  });
  test('normItem 输出的 w/h 和 Immich 来源同名同义（显示方向）', () => {
    const it = normItem({ Id: 'x', Type: 'Photo', Width: 4000, Height: 3000, PrimaryImageAspectRatio: 0.75 });
    assert.deepEqual({ w: it.w, h: it.h }, { w: 3000, h: 4000 });
  });
});
