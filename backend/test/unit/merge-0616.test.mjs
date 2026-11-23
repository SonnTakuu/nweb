// 0.6.18 合并（docs/19e-后端合并-0.6.18.md）：评审 BI2 时顺手改的两处小问题。
// 1. 筛选候选值（GET /api/photos/search/suggest）以前把元数据搜索翻到底才停，大库一次要上百页；现在最多翻 SUGGEST_LIMITS.maxPages 页，没翻完回 partial:true。
// 2. 管理员切照片来源时多了 allowTrash，报错文字也要列上它。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';
import { SUGGEST_LIMITS } from '../../src/routes/photos-search.mjs';

test('0.6.18：候选值最多翻 maxPages 页（按拍摄时间倒序，取最近的那些），没翻完带 partial:true；翻得完时没有 partial', async () => {
  const t = await setupImmich();
  const saved = { ...SUGGEST_LIMITS };
  try {
    await t.connect();
    const dad = await t.bound('dad');
    for (let i = 0; i < 7; i++) t.im.addAsset(t.fam.dad, { country: 'Capland', city: `C${i}`, fileCreatedAt: `2026-10-${String(10 + i).padStart(2, '0')}T00:00:00.000Z` });
    Object.assign(SUGGEST_LIMITS, { pageSize: 2, maxPages: 2 });
    const before = t.im.state.requests.length;
    const r = await dad.req('GET', '/api/photos/search/suggest?type=city&country=Capland');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(t.im.state.requests.slice(before).filter((q) => q.path === '/search/metadata').length, 2, '只翻两页');
    assert.deepEqual(r.body.items, ['C3', 'C4', 'C5', 'C6'], '最近的四张');
    assert.equal(r.body.partial, true);
    Object.assign(SUGGEST_LIMITS, saved);
    const all = await dad.req('GET', '/api/photos/search/suggest?type=city&country=Capland');
    assert.deepEqual(all.body.items, ['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6']);
    assert.equal('partial' in all.body, false);
  } finally {
    Object.assign(SUGGEST_LIMITS, saved);
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('0.6.18：切到 Immich 时多给了不认识的字段 → 400，报错文字列出 allowTrash', async () => {
  const t = await setupImmich();
  try {
    const admin = await t.connect();
    const r = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', allowPermanentDelete: true } });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /allowTrash/);
    const ok = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', allowTrash: true } });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});
