// I-008：截图/录屏清理——挑选规则、排除项、一批一张、只进回收站。
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb } from './helpers.mjs';
import { createShotClean } from '../../src/media/shot-clean.mjs';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
let nweb, assets, links, trashed, shot, v;
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();
const asset = (id, name, over = {}) => ({ id, name, kind: 'photo', ownerId: 'me', trashed: false, locked: false, visibility: 'timeline', user: { fav: false }, takenAt: iso(5), albums: false, ...over });

// 只实现这个功能用到的过滤：or(id)、originalFileName like、isFavorite、hasAlbums、takenAt.lte、trashedAt、visibility。
function search(body) {
  const f = body.filter;
  let rows = assets.filter((a) => !a.trashed);
  if (f.or) rows = rows.filter((a) => f.or.some((c) => c.id.eq === a.id));
  if (f.originalFileName) { const needle = f.originalFileName.like.replace(/^%|%$/g, '').replace(/\\([\\%_])/g, '$1').toLowerCase(); rows = rows.filter((a) => a.name.toLowerCase().includes(needle)); }
  if (f.isFavorite) rows = rows.filter((a) => a.user.fav === f.isFavorite.eq);
  if (f.hasAlbums) rows = rows.filter((a) => a.albums === f.hasAlbums.eq);
  if (f.takenAt?.lte) rows = rows.filter((a) => Date.parse(a.takenAt) <= Date.parse(f.takenAt.lte));
  return { items: rows, nextCursor: null };
}
const im = () => ({
  viewer: (userId) => ({ userId, me: 'me', serverId: 's1', cred: {}, src: { metadataSearch: async (_c, b) => search(b), listSharedLinks: async () => links } }),
  features: () => ({ trash: true }),
  call: (fn) => fn(),
  trash: async (_v, ids) => { for (const a of assets) if (ids.includes(a.id)) a.trashed = true; trashed.push(...ids); return { trashed: ids, skipped: [] }; },
});

beforeEach(async () => {
  nweb = makeNweb({ now: () => NOW });
  const u = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  v = u.id;
  links = []; trashed = [];
  assets = [
    asset('a1', 'Screenshot 2026-11-10 at 10.00.00.png'),
    asset('a2', 'Screen Recording 2026-11-10.mov', { kind: 'video' }),
    asset('a3', 'IMG_0001.PNG'),                                   // 没有标记、名字也不是截图 → 不认
    asset('a4', 'IMG_0002.PNG'),                                   // 有手机标记 → 认
    asset('a5', 'Screenshot fresh.png', { takenAt: iso(1) }),      // 不满 3 天
    asset('x1', 'Screenshot fav.png', { user: { fav: true } }),
    asset('x2', 'Screenshot album.png', { albums: true }),
    asset('x3', 'Screenshot post.png'),
    asset('x4', 'Screenshot shared.png'),
    asset('x5', 'Screenshot other-owner.png', { ownerId: 'other' }),
  ];
  nweb.store.shotClean.setFlag('s1', 'a4', 'screenshot');
  nweb.store.photoProtect.addRefs('immich', 's1', 'post-1', ['x3']);
  links = [{ type: 'INDIVIDUAL', assets: [{ id: 'x4' }] }];
  shot = createShotClean({ im: im(), store: nweb.store, now: () => NOW });
});
afterEach(() => nweb.cleanup());

describe('截图/录屏清理', () => {
  test('只列满 3 天、没收藏、不在相册、没用在动态、没分享过、自己的截图和录屏', async () => {
    const card = await shot.current(v);
    assert.equal(card.count, 3);
    assert.equal(card.screenshots, 2);
    assert.equal(card.recordings, 1);
    assert.equal(card.thumbs.length, 3);
    assert.ok(card.thumbs.every((u) => /^\/api\/photos\/[a-z0-9]+\/image\?size=thumb$/.test(u)));
    const batch = nweb.store.shotClean.get(v, card.id);
    assert.deepEqual([...batch.ids].sort(), ['a1', 'a2', 'a4']);
  });

  test('一批一张：同一批再取还是它；处理后不再出现同样的条目', async () => {
    const first = await shot.current(v);
    assert.equal((await shot.current(v)).id, first.id);
    assert.equal(shot.dismiss(v, first.id), true);
    assert.equal(shot.dismiss(v, first.id), false);
    assert.equal(await shot.current(v), null);
  });

  test('一键清理只进回收站，只动批次里仍合格的；中途收藏的会掉出来', async () => {
    const card = await shot.current(v);
    assets.find((a) => a.id === 'a1').user.fav = true;
    const out = await shot.trash(v, card.id);
    assert.deepEqual(out, { trashed: 2, skipped: 1 });
    assert.deepEqual(trashed.sort(), ['a2', 'a4']);
    assert.equal(await shot.trash(v, card.id), null);
    assert.equal(await shot.current(v), null);
  });

  test('恢复后的条目不会再出卡', async () => {
    const card = await shot.current(v);
    await shot.trash(v, card.id);
    for (const a of assets) a.trashed = false;
    assert.equal(await shot.current(v), null);
  });

  test('分享链接读不出来就不出卡', async () => {
    shot = createShotClean({ im: { ...im(), viewer: (u) => ({ ...im().viewer(u), src: { metadataSearch: async (_c, b) => search(b), listSharedLinks: async () => { throw new Error('boom'); } } }) }, store: nweb.store, now: () => NOW });
    await assert.rejects(shot.current(v));
    assert.equal(nweb.store.shotClean.active(v, 's1'), null);
  });

  test('别的成员看不到这张卡的批次', async () => {
    const card = await shot.current(v);
    assert.equal(shot.dismiss(v + 1, card.id), false);
    assert.equal(await shot.trash(v + 1, card.id), null);
  });
});
