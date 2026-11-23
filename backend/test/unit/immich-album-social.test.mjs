// Immich v3.4.1 相册成员、地图、活动和伙伴设置：只走原生上游，不建 NWeb 副本。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

const nwebSettingCount = (t) => t.nweb.db.prepare('SELECT count(*) AS n FROM nweb_instance_setting').get().n;

test('共享相册成员、角色、退出、地图和活动开关走 Immich 原生接口', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const mom = await t.bound('mom');
    const album = t.im.addAlbum(t.fam.dad, {
      name: '原生共享',
      assets: [t.fam.dadGps],
    });
    const beforeSettings = nwebSettingCount(t);

    let r = await dad.req('GET', '/api/photos/users');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.find((user) => user.id === t.fam.mom.id), { id: t.fam.mom.id, name: 'Owner B' });

    r = await dad.req('GET', `/api/photos/albums/${album.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.members, [{ id: t.fam.dad.id, name: 'Owner A', role: 'owner' }]);

    r = await dad.req('PUT', `/api/photos/albums/${album.id}/users`, {
      json: { albumUsers: [{ userId: t.fam.mom.id, role: 'editor' }] },
    });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.members.find((member) => member.id === t.fam.mom.id).role, 'editor');

    r = await dad.req('PUT', `/api/photos/albums/${album.id}/user/${t.fam.mom.id}`, { json: { role: 'viewer' } });
    assert.equal(r.status, 204);
    r = await dad.req('GET', `/api/photos/albums/${album.id}`);
    assert.equal(r.body.members.find((member) => member.id === t.fam.mom.id).role, 'viewer');

    r = await dad.req('GET', `/api/photos/albums/${album.id}/map-markers`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, [{ id: t.fam.dadGps.id, lat: 35.68, lon: 139.76, city: 'Tokyo', state: null, country: 'Japan' }]);

    r = await dad.req('PATCH', `/api/photos/albums/${album.id}`, { json: { isActivityEnabled: false } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.isActivityEnabled, false);
    r = await dad.req('PATCH', `/api/photos/albums/${album.id}`, { json: { isActivityEnabled: true } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.activityEnabled, true);

    r = await mom.req('DELETE', `/api/photos/albums/${album.id}/user/me`);
    assert.equal(r.status, 204);
    r = await dad.req('GET', `/api/photos/albums/${album.id}`);
    assert.equal(r.body.members.some((member) => member.id === t.fam.mom.id), false);

    assert.equal(nwebSettingCount(t), beforeSettings, '成员/地图/开关/退出不应写 NWeb 活动或相册副本');
    const paths = t.im.state.requests.map((request) => `${request.method} ${request.path}`);
    assert.ok(paths.includes('PUT /albums/' + album.id + '/users'));
    assert.ok(paths.includes('PUT /albums/' + album.id + '/user/' + t.fam.mom.id));
    assert.ok(paths.includes('DELETE /albums/' + album.id + '/user/me'));
    assert.ok(paths.includes('GET /albums/' + album.id + '/map-markers'));
    assert.ok(paths.includes('PATCH /albums/' + album.id));
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('相册活动支持照片点赞、相册评论、统计和删除，数据不落 NWeb', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const album = t.im.addAlbum(t.fam.dad, { name: '活动相册', assets: [t.fam.dadGps] });
    const beforeSettings = nwebSettingCount(t);

    let r = await dad.req('POST', '/api/photos/activities', {
      json: { albumId: album.id, assetId: t.fam.dadGps.id, type: 'like' },
    });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.deepEqual({ assetId: r.body.assetId, type: r.body.type, user: r.body.user }, {
      assetId: t.fam.dadGps.id, type: 'like', user: { id: t.fam.dad.id, name: 'Owner A' },
    });
    r = await dad.req('POST', '/api/photos/activities', {
      json: { albumId: album.id, assetId: t.fam.dadGps.id, type: 'like' },
    });
    assert.equal(r.status, 200, 'Immich 对同一用户同一目标的重复点赞返回 200');

    r = await dad.req('POST', '/api/photos/activities', { json: { albumId: album.id, type: 'comment', comment: '东京' } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.assetId, null);
    assert.equal(r.body.comment, '东京');

    r = await dad.req('GET', `/api/photos/activities?albumId=${album.id}&assetId=${t.fam.dadGps.id}`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.map((activity) => activity.type), ['like']);
    r = await dad.req('GET', `/api/photos/activities/statistics?albumId=${album.id}`);
    assert.deepEqual(r.body, { comments: 1, likes: 1 });

    r = await dad.req('DELETE', `/api/photos/activities/${(await dad.req('GET', `/api/photos/activities?albumId=${album.id}`)).body.find((activity) => activity.type === 'comment').id}`);
    assert.equal(r.status, 204);
    r = await dad.req('GET', `/api/photos/activities/statistics?albumId=${album.id}`);
    assert.deepEqual(r.body, { comments: 0, likes: 1 });

    assert.equal(nwebSettingCount(t), beforeSettings, '活动只应写 Immich');
    assert.ok(t.im.state.requests.some((request) => request.method === 'POST' && request.path === '/activities'));
    assert.ok(t.im.state.requests.some((request) => request.method === 'GET' && request.path === '/activities/statistics'));
    assert.ok(t.im.state.requests.some((request) => request.method === 'DELETE' && request.path.startsWith('/activities/')));
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});

test('伙伴设置使用 Immich 原生 shared-by/shared-with 与 inTimeline', async () => {
  const t = await setupImmich();
  try {
    await t.connect();
    const dad = await t.bound('dad');
    const beforeSettings = nwebSettingCount(t);

    let r = await dad.req('GET', '/api/photos/partners?direction=shared-with');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.find((partner) => partner.id === t.fam.mom.id).inTimeline, true);
    r = await dad.req('GET', '/api/photos/partners?direction=shared-by');
    assert.equal(r.body.find((partner) => partner.id === t.fam.mom.id).inTimeline, true);

    r = await dad.req('PUT', `/api/photos/partners/${t.fam.mom.id}`, { json: { inTimeline: false } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.inTimeline, false);
    r = await dad.req('GET', '/api/photos/partners?direction=shared-with');
    assert.equal(r.body.find((partner) => partner.id === t.fam.mom.id).inTimeline, false);

    r = await dad.req('POST', '/api/photos/partners', { json: { sharedWithId: t.fam.stranger.id } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.id, t.fam.stranger.id);
    r = await dad.req('DELETE', `/api/photos/partners/${t.fam.stranger.id}`);
    assert.equal(r.status, 204);
    assert.equal(nwebSettingCount(t), beforeSettings, '伙伴设置只应写 Immich');

    const partnerRequests = t.im.state.requests.filter((request) => request.path === '/partners');
    assert.ok(partnerRequests.some((request) => request.query.direction === 'shared-with'));
    assert.ok(partnerRequests.some((request) => request.query.direction === 'shared-by'));
    assert.ok(t.im.state.requests.some((request) => request.method === 'PUT' && request.path === `/partners/${t.fam.mom.id}`));
    assert.ok(t.im.state.requests.some((request) => request.method === 'POST' && request.path === '/partners'));
    assert.ok(t.im.state.requests.some((request) => request.method === 'DELETE' && request.path === `/partners/${t.fam.stranger.id}`));
  } finally {
    t.assertNoSecrets();
    await t.teardown();
  }
});



