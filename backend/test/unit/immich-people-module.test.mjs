import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createImmichPeopleModule } from '../../src/media/immich-people.mjs';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const personA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const personB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const assetA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaa01';
const assetB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb01';
const faceA = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function fixture() {
  const persons = new Map([
    [personA, { id: personA, name: 'A', birthDate: null, isHidden: false, isFavorite: false, thumbnailPath: '/p-a', updatedAt: '2026-11-20T00:00:00Z' }],
    [personB, { id: personB, name: 'B', birthDate: null, isHidden: false, isFavorite: false, thumbnailPath: '/p-b', updatedAt: '2026-11-20T00:00:00Z' }],
  ]);
  const assets = new Map([
    [assetA, { id: assetA, ownerId: owner, kind: 'photo', w: 1000, h: 500 }],
    [assetB, { id: assetB, ownerId: other, kind: 'photo', w: 1000, h: 500 }],
  ]);
  const face = { id: faceA, assetId: assetA, personId: null, imageWidth: 1000, imageHeight: 500, boundingBoxX1: 100, boundingBoxY1: 50, boundingBoxX2: 300, boundingBoxY2: 250 };
  const calls = [];
  const src = {
    personStats: async () => ({ assets: 1 }),
    updatePerson: async (_, id, body) => { calls.push(['update', id, body]); Object.assign(persons.get(id), body); return persons.get(id); },
    mergePeople: async (_, ids) => { calls.push(['merge', ids]); return ids.map(id => ({ id, success: true })); },
    faces: async () => [face],
    createFace: async (_, body) => { calls.push(['create', body]); return null; },
    reassignFace: async (_, personId, id) => { calls.push(['reassignFace', personId, id]); face.personId = personId; return persons.get(personId); },
    reassignFaces: async (_, personId, data) => { calls.push(['reassignFaces', personId, data]); return [{ id: personId }]; },
    deleteFace: async (_, id) => { calls.push(['delete', id]); return null; },
  };
  const immich = {
    ERR: { featureUnavailable: () => new Error('feature unavailable') },
    viewer: () => v,
    features: () => ({ people: true, peopleEdit: true, faces: true }),
    getPerson: async (_, id) => {
      const person = persons.get(id);
      if (!person) throw Object.assign(new Error('missing'), { code: 'media_not_found' });
      return person;
    },
    patchPerson: async (_, id, patch) => { calls.push(['update', id, patch]); Object.assign(persons.get(id), { ...(patch.name === undefined ? {} : { name: patch.name }), ...(patch.birthDate === undefined ? {} : { birthDate: patch.birthDate }), ...(patch.isHidden === undefined ? {} : { isHidden: patch.isHidden }), ...(patch.isFavorite === undefined ? {} : { isFavorite: patch.isFavorite }) }); return { id, name: persons.get(id).name, birthDate: persons.get(id).birthDate, hidden: persons.get(id).isHidden, fav: persons.get(id).isFavorite, thumb: '/api/photos/people/' + id + '/thumb', count: 1, updatedAt: persons.get(id).updatedAt }; },
    personDetail: async (_, id) => ({ id, name: persons.get(id).name, birthDate: persons.get(id).birthDate, hidden: persons.get(id).isHidden, fav: persons.get(id).isFavorite, thumb: '/api/photos/people/' + id + '/thumb', count: 1, updatedAt: persons.get(id).updatedAt }),
    visibleItem: async (_, id) => assets.get(id) || (() => { throw new Error('not found'); })(),
    faces: async () => ({ id: assetA, faces: [{ id: faceA, box: { x1: .1, y1: .1, x2: .3, y2: .5 }, person: null }] }),
    call: async (fn) => fn(),
    clearCaches: () => calls.push(['clear']),
  };
  const v = { userId: 7, serverId: 'synthetic', me: owner, cred: {}, src };
  return { module: createImmichPeopleModule({ immich, now: () => Date.parse('2026-11-20T00:00:00Z') }), v, calls, persons };
}

test('synthetic people write flow preserves existing read shape and native cover/merge calls', async () => {
  const f = fixture();
  const updated = await f.module.update(f.v, personA, { name: 'Test Person', isFavorite: true, featureFaceAssetId: assetA });
  assert.equal(updated.name, 'Test Person');
  assert.equal(updated.fav, true);
  assert.deepEqual(f.calls.filter((x) => x[0] === 'update')[0][2], { name: 'Test Person', isFavorite: true, featureFaceAssetId: assetA });
  const merged = await f.module.merge(f.v, [personA, personB]);
  assert.deepEqual(merged.ids, [personA, personB]);
  assert.deepEqual(f.calls.find((x) => x[0] === 'merge'), ['merge', [personA, personB]]);
});

test('synthetic face flow creates a frame, reassigns it, and rejects foreign assets', async () => {
  const f = fixture();
  const created = await f.module.createFace(f.v, { assetId: assetA, personId: personA, imageWidth: 1000, imageHeight: 500, x: 100, y: 50, width: 200, height: 200 });
  assert.equal(created.id, assetA);
  await f.module.reassignFace(f.v, assetA, faceA, personB);
  assert.deepEqual(f.calls.find((x) => x[0] === 'reassignFace'), ['reassignFace', personB, faceA]);
  await assert.rejects(() => f.module.createFace(f.v, { assetId: assetB, personId: personA, imageWidth: 1000, imageHeight: 500, x: 0, y: 0, width: 10, height: 10 }), /只能修改自己的照片/);
  await assert.rejects(() => f.module.createFace(f.v, { assetId: assetA, personId: personA, imageWidth: 1000, imageHeight: 500, x: 990, y: 0, width: 20, height: 20 }), (error) => error.code === 'bad_request');
});


test('已挂载的人物与人脸接口按原生 ID 改封面、框脸、换人、合并并回读', async () => {
  const {setupImmich} = await import('./immich-helpers.mjs');
  const t = await setupImmich();
  try {
    await t.connect();
    const session = await t.bound('dad');
    const asset = t.fam.dadGps;
    const person = t.im.addPerson(t.fam.dad, {name: 'A', assets: [asset]});
    const other = t.im.addPerson(t.fam.dad, {name: 'B'});
    const route = '/api/photos/' + asset.id + '/faces';
    const call = async (method, path, json) => {
      const r = await session.req(method, path, {json});
      assert.ok(r.status >= 200 && r.status < 300, JSON.stringify(r.body));
      return r.body;
    };
    const renamed = await call('PATCH', '/api/photos/people/' + person.id, {name: 'A2', featureFaceAssetId: asset.id, fav: true});
    assert.equal(renamed.name, 'A2');
    assert.equal(renamed.fav, true);
    assert.equal(t.im.state.people.get(person.id).featureFaceAssetId, asset.id);
    const created = await call('POST', route, {personId: person.id, x: 10, y: 20, width: 40, height: 60, imageWidth: asset.width, imageHeight: asset.height});
    assert.equal(created.faces[0].person.id, person.id);
    const id = created.faces[0].id;
    assert.equal((await call('PUT', route + '/' + id, {personId: other.id})).faces[0].person.id, other.id);
    await call('POST', '/api/photos/people/merge', {ids:[person.id, other.id]});
    assert.equal((await call('GET', route)).faces[0].person.name, 'A2');
    assert.ok(!(await call('GET', '/api/photos/people')).items.some(item => item.id === other.id));
  } finally { t.assertNoSecrets(); await t.teardown(); }
});


