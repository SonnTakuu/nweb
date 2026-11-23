import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './phone-sync-fixture.mjs';

test('pending assets disappear from memory covers and items, empty memories disappear', async () => {
  const f = await fixture();
  try {
    const a = await f.bind();
    const visible = f.t.fam.dadPlain;
    const mixed = f.t.im.addMemory(f.t.fam.dad, { assets: [a.asset, visible] });
    const empty = f.t.im.addMemory(f.t.fam.dad, { assets: [a.asset] });
    assert.equal((await f.call('POST', '/changes/batches', f.batch([{ kind: 'deleted', localId: a.localId }]))).status, 200);
    const list = await f.b.req('GET', '/api/photos/memories');
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.items.map(x => x.id), [mixed.id]);
    assert.equal(list.body.items[0].count, 1);
    assert.deepEqual(list.body.items[0].covers.map(x => x.id), [visible.id]);
    const items = await f.b.req('GET', `/api/photos/memories/${mixed.id}/items`);
    assert.deepEqual(items.body.items.map(x => x.id), [visible.id]);
    assert.equal((await f.b.req('GET', `/api/photos/memories/${empty.id}`)).status, 404);
  } finally { await f.t.teardown(); }
});

test('native cards exclude pending local and asset ids on sync, list and open', async () => {
  const f = await fixture();
  try {
    const a = await f.bind();
    const uid = f.t.users.dad.id;
    f.t.nweb.app.store.photoIntel.bindAsset({ userId: uid, deviceId: f.deviceId, localId: a.localId, assetId: a.asset.id });
    const card = (id, localIds) => ({ id, eventId: id, kind: 'cull', start: 1, end: 2, localIds, status: 'new', version: 1 });
    const sync = cards => f.b.req('POST', '/api/photos/cards/sync', { json: { deviceId: f.deviceId, cards } });
    await sync([card('old', [a.localId, 'safe'])]);
    assert.equal((await f.call('POST', '/changes/batches', f.batch([{ kind: 'deleted', localId: a.localId }]))).status, 200);
    await sync([card('new', [a.localId, 'safe']), card('empty', [a.localId])]);
    const list = await f.b.req('GET', '/api/photos/cards');
    assert.equal(list.status, 200);
    for (const c of list.body.cards) {
      assert.deepEqual(c.localIds, ['safe']);
      assert.ok(!c.assetIds.includes(a.asset.id));
    }
    assert.ok(!list.body.cards.some(c => c.id === 'empty'));
    const opened = await f.b.req('POST', '/api/photos/cards/old/process', { json: { action: 'open', deviceId: f.deviceId } });
    assert.equal(opened.status, 200);
    assert.deepEqual(opened.body.card.localIds, ['safe']);
    assert.ok(!opened.body.card.assetIds.includes(a.asset.id));
    const invalid = await sync([{ ...card('invalid', [a.localId]), kind: 'invalid' }]);
    assert.deepEqual(invalid.body, { accepted: 0, rejected: ['invalid'] });
  } finally { await f.t.teardown(); }
});

test('phone bindings without legacy mapping are filtered in current epoch only', async () => {
  const f = await fixture();
  try {
    const a = await f.bind();
    const card = { id: 'phone', eventId: 'phone', kind: 'cull', start: 1, end: 2, localIds: [a.localId, 'safe'], version: 1 };
    await f.b.req('POST', '/api/photos/cards/sync', { json: { deviceId: f.deviceId, cards: [card] } });
    await f.call('POST', '/changes/batches', f.batch([{ kind: 'deleted', localId: a.localId }]));
    let cards = (await f.b.req('GET', '/api/photos/cards')).body.cards;
    assert.deepEqual(cards[0].localIds, ['safe']);
    const state = await f.b.req('PUT', `/api/photos/phone-sync/devices/${f.deviceId}/state`, { json: { epoch: 2, permission: 'full', syncState: 'baselining' } });
    assert.equal(state.status, 200);
    cards = (await f.b.req('GET', '/api/photos/cards')).body.cards;
    assert.deepEqual(cards[0].localIds, [a.localId, 'safe']);
  } finally { await f.t.teardown(); }
});

test('other users and unbound users do not consult another scope', async () => {
  const f = await fixture();
  try {
    const a = await f.bind();
    await f.call('POST', '/changes/batches', f.batch([{ kind: 'deleted', localId: a.localId }]));
    const mom = await f.t.bound('mom');
    const kid = await f.t.login('kid');
    const card = { id: 'family', eventId: 'family', kind: 'cull', start: 1, end: 2, localIds: ['local'], version: 1 };
    f.t.nweb.app.store.photoIntel.bindAsset({ userId: f.t.users.mom.id, deviceId: 'phone', localId: 'local', assetId: a.asset.id });
    assert.equal((await mom.req('POST', '/api/photos/cards/sync', { json: { deviceId: 'phone', cards: [card] } })).status, 200);
    assert.deepEqual((await mom.req('GET', '/api/photos/cards')).body.cards[0].localIds, ['local']);
    assert.equal((await kid.req('POST', '/api/photos/cards/sync', { json: { deviceId: 'phone', cards: [card] } })).status, 200);
    assert.deepEqual((await kid.req('GET', '/api/photos/cards')).body.cards[0].localIds, ['local']);
  } finally { await f.t.teardown(); }
});

test('off keeps memory and native card endpoints functional without phoneSync service', async () => {
  const f = await fixture();
  try {
    const a = await f.bind();
    const memory = f.t.im.addMemory(f.t.fam.dad, { assets: [a.asset] });
    await f.call('POST', '/changes/batches', f.batch([{ kind: 'deleted', localId: a.localId }]));
    f.t.nweb.config.phoneSync = false;
    f.t.nweb.reopen();
    const card = { id: 'off', eventId: 'off', kind: 'cull', start: 1, end: 2, localIds: [a.localId], version: 1 };
    assert.equal((await f.b.req('POST', '/api/photos/cards/sync', { json: { deviceId: f.deviceId, cards: [card] } })).status, 200);
    assert.deepEqual((await f.b.req('GET', '/api/photos/cards')).body.cards[0].localIds, [a.localId]);
    assert.deepEqual((await f.b.req('POST', '/api/photos/cards/off/process', { json: { action: 'open', deviceId: f.deviceId } })).body.card.localIds, [a.localId]);
    assert.equal((await f.b.req('GET', `/api/photos/memories/${memory.id}`)).body.count, 1);
    assert.equal((await f.b.req('GET', `/api/photos/memories/${memory.id}/items`)).body.items[0].id, a.asset.id);
    assert.equal((await f.b.req('GET', '/api/photos/memories')).body.items[0].id, memory.id);
  } finally { await f.t.teardown(); }
});
