import test from 'node:test';
import assert from 'node:assert/strict';
import { readSoraPhotos } from '../../src/sora/read-photos.mjs';
import { makeNweb } from './helpers.mjs';

function fixture({ full = false } = {}) {
  const requests = [];
  const graphReads = [];
  const homeReads = [];
  const intelReads = [];
  const pages = new Map([
    ['immich-dad|', {
      items: [
        { id: 'dad-foreign', ownerId: 'immich-mom', kind: 'photo', visibility: 'timeline', trashed: false, name: 'foreign.jpg', takenAt: '2026-11-20T02:00:00.000Z', people: [] },
        { id: 'dad-shot', ownerId: 'immich-dad', kind: 'photo', visibility: 'timeline', trashed: false, name: 'Screenshot 2026.png', mime: 'image/png', takenAt: '2026-11-20T01:00:00.000Z', people: [{ id: 'dad-face', name: '宝宝' }], lat: 35.68, lng: 139.76 },
      ], nextCursor: 'dad-2',
    }],
    ['immich-mom|', {
      items: [{ id: 'mom-trip', ownerId: 'immich-mom', kind: 'photo', visibility: 'timeline', trashed: false, name: 'trip.jpg', takenAt: '2026-11-19T01:00:00.000Z', people: [{ id: 'mom-face', name: '宝宝' }], lat: 35.70, lng: 139.77 }],
      nextCursor: null,
    }],
    ['immich-dad|dad-2', {
      items: [{ id: 'dad-receipt', ownerId: 'immich-dad', kind: 'photo', visibility: 'timeline', trashed: false, name: 'receipt.jpg', takenAt: '2026-11-18T01:00:00.000Z', people: [] }],
      nextCursor: null,
    }],
  ]);
  const store = {
    users: { isFamily: id => [1, 2, 3].includes(id) },
    immichBindings: {
      all: () => [
        { userId: 1, immichUserId: 'immich-dad', serverId: 'home-immich', status: 'ok' },
        { userId: 2, immichUserId: 'immich-mom', serverId: 'home-immich', status: 'ok' },
      ],
    },
    photoIntel: {
      getHomes(ids) {
        homeReads.push(ids);
        return new Map([[1, { user_id: 1, lat: 35.68, lng: 139.76, radius: 500, source: 'manual' }]]);
      },
      getIntelForAssets(userId, ids) {
        intelReads.push([userId, ids]);
        return new Map(ids.includes('dad-shot') ? [['dad-shot', { utilityLike: false, subtypes: ['screenshot'], labels: [] }]] : []);
      },
    },
    familySharing: {
      graphMembers(serverId, immichUserId) {
        graphReads.push([serverId, immichUserId]);
        return immichUserId === 'immich-dad'
          ? [{ personId: 'dad-face', userId: 3 }]
          : [{ personId: 'mom-face', userId: 3 }];
      },
    },
  };
  const media = {
    immich: {
      call: fn => fn(),
      viewer(userId) {
        const immichUserId = userId === 1 ? 'immich-dad' : 'immich-mom';
        return {
          me: immichUserId,
          serverId: 'home-immich',
          cred: { apiKey: `key-${userId}` },
          src: {
            async metadataSearch(cred, body) {
              const owner = cred.apiKey === 'key-1' ? 'immich-dad' : 'immich-mom';
              const cursor = body.cursor ?? '';
              requests.push({ owner, body });
              return pages.get(`${owner}|${cursor}`) ?? { items: [], nextCursor: null };
            },
          },
        };
      },
    },
  };
  return { store, media, requests, graphReads, homeReads, intelReads, full };
}

test('Sora reads each bound owner fairly, rejects cross-owner rows, maps unbound family members, and returns filter clues', async () => {
  const f = fixture();
  const result = await readSoraPhotos({
    store: f.store,
    media: f.media,
    since: Date.parse('2026-11-17T00:00:00.000Z'),
    until: Date.parse('2026-11-21T00:00:00.000Z'),
  });

  assert.deepEqual(result.photos.map((row) => [row.ownerId, row.asset.id]), [
    [1, 'dad-shot'], [2, 'mom-trip'], [1, 'dad-receipt'],
  ]);
  assert.deepEqual(result.photos[0].memberIds, [3], '图谱中的未绑定成员仍能作为被摄者参与者');
  assert.equal(result.photos[0].asset.sora.filter.sensitive, true);
  assert.deepEqual(result.photos[0].asset.sora.filter.reasons, ['screenshot']);
  assert.equal(result.photos[0].asset.sora.filter.nearHome, true);
  assert.equal(result.photos[0].asset.sora.intel.utilityLike, false);
  assert.deepEqual(result.photos[2].asset.sora.filter.reasons, ['receipt']);
  assert.equal(f.requests.length, 3, '两账户各自轮流翻页');
  assert.deepEqual(f.requests.map((request) => request.owner), ['immich-dad', 'immich-mom', 'immich-dad']);
  assert.deepEqual(f.requests[0].body.filter.takenAt, {
    gte: '2026-11-17T00:00:00.000Z',
    lte: '2026-11-21T00:00:00.000Z',
  });
  assert.equal(f.requests[0].body.orderBy.field, 'fileCreatedAt');
  assert.equal(f.homeReads.length, 1, 'home 元数据一次性读入');
  assert.deepEqual(f.graphReads, [['home-immich', 'immich-dad'], ['home-immich', 'immich-mom']]);
  assert.deepEqual(f.intelReads.map(([userId, ids]) => [userId, ids]), [[1, ['dad-shot']], [2, ['mom-trip']], [1, ['dad-receipt']]]);
});

test('since=null performs a full scan, and enabled stops before the next page', async () => {
  const f = fixture({ full: true });
  let checks = 0;
  const result = await readSoraPhotos({
    store: f.store,
    media: f.media,
    since: null,
    until: null,
    enabled: () => ++checks <= 2,
  });
  assert.deepEqual(result.photos.map((row) => row.asset.id), ['dad-shot', 'mom-trip']);
  assert.equal(result.complete, false);
  assert.equal(f.requests.length, 2, '关闭后不再读取第二轮分页');
  assert.equal('takenAt' in f.requests[0].body.filter, false, '全量查询不附加时间过滤');
});

test('uses the production store APIs for home and graph mapping', async (t) => {
  const nweb = makeNweb();
  t.after(() => nweb.cleanup());
  const dad = await nweb.addUser({ username: 'dad', password: 'pw', role: 'user' });
  const child = await nweb.addUser({ username: 'child', password: 'pw', role: 'user' });
  const now = Math.floor(Date.now() / 1000);
  nweb.db.prepare(`INSERT INTO nweb_immich_binding
    (user_id,server_id,immich_user_id,key_enc,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
    .run(dad.id, 'home-immich', 'immich-dad', 'v1.synthetic', now, now);
  nweb.db.prepare('INSERT INTO nweb_photo_home (user_id,lat,lng,radius,source) VALUES (?,?,?,?,?)')
    .run(dad.id, 35.68, 139.76, 500, 'manual');
  const personId = Number(nweb.db.prepare(`INSERT INTO nweb_person
    (name,user_id,scope,created_by,created_at,updated_at) VALUES (?,?,?,?,?,?)`)
    .run('Child', child.id, 'family', dad.id, now, now).lastInsertRowid);
  nweb.db.prepare(`INSERT INTO nweb_person_face
    (person_id,server_id,immich_user_id,immich_person_id,linked_by,linked_at) VALUES (?,?,?,?,?,?)`)
    .run(personId, 'home-immich', 'immich-dad', 'child-face', dad.id, now);
  const media = {
    immich: {
      call: fn => fn(),
      viewer: () => ({
        me: 'immich-dad', serverId: 'home-immich', cred: {},
        src: { metadataSearch: async () => ({ items: [{ id: 'a', ownerId: 'immich-dad', kind: 'photo', visibility: 'timeline', trashed: false, name: 'a.jpg', takenAt: '2026-11-20T00:00:00.000Z', people: [{ id: 'child-face' }] }], nextCursor: null }) },
      }),
    },
  };
  const result = await readSoraPhotos({ store: nweb.store, media, since: null, until: null });
  assert.deepEqual(result.bindings.get(dad.id), { serverId: 'home-immich', immichUserId: 'immich-dad' });
  assert.deepEqual(result.homes.get(dad.id), { lat: 35.68, lng: 139.76, radius: 500 });
  assert.deepEqual(result.photos[0].memberIds, [child.id]);
});

