import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { parsePushConfig } from '../../src/config.mjs';
import { setupImmich } from './immich-helpers.mjs';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const at = (value) => Date.parse(value);

async function fixture(t, { now = '2026-11-20T09:00:00Z', subscribe = true } = {}) {
  let clock = at(now);
  const vapid = generateVAPIDKeys();
  const sent = [];
  const push = parsePushConfig({
    NWEB_VAPID_PUBLIC: vapid.publicKey,
    NWEB_VAPID_PRIVATE: vapid.privateKey,
    NWEB_VAPID_SUBJECT: 'mailto:test@example.invalid',
  });
  const f = await setupImmich({
    nwebOpts: {
      push,
      defaultLang: 'zh',
      now: () => clock,
      pushSend: async (subscription, payload) => {
        sent.push({ endpoint: subscription.endpoint, ...JSON.parse(payload) });
        return { statusCode: 201 };
      },
    },
  });
  t.after(f.teardown);
  const boss = await f.connect();
  const dad = await f.bound('dad');
  const mom = await f.bound('mom');
  const kid = await f.login('kid');
  f.im.state.assets.clear();
  f.im.state.people.clear();
  f.im.state.faces.clear();
  if (subscribe) {
    for (const [role, user] of Object.entries(f.users)) {
      const key = createECDH('prime256v1');
      key.generateKeys();
      f.nweb.app.push.subscribe(user.id, {
        endpoint: `https://fcm.googleapis.com/fcm/send/sora-${role}`,
        keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
      });
    }
  }
  return {
    f,
    boss,
    dad,
    mom,
    kid,
    sent,
    now: () => clock,
    setNow: (value) => { clock = typeof value === 'number' ? value : at(value); },
  };
}

function addGroup(f, {
  key,
  endedAt,
  owners = ['dad', 'mom'],
  people = 0,
  latitude,
  longitude,
  city = key,
  favorite = false,
  rating = null,
  width = 4032,
  height = 3024,
}) {
  const end = typeof endedAt === 'number' ? endedAt : at(endedAt);
  const photos = new Map();
  for (const ownerName of owners) {
    const owner = f.fam[ownerName];
    const items = [];
    for (let index = 0; index < 2; index++) {
      items.push(f.im.addAsset(owner, {
        id: `${key}-${ownerName}-${index}`,
        fileCreatedAt: new Date(end - (1 - index) * 30 * 60 * 1000).toISOString(),
        city,
        latitude,
        longitude,
        isFavorite: favorite,
        rating,
        width,
        height,
      }));
    }
    photos.set(ownerName, items);
    for (let index = 0; index < people; index++) {
      f.im.addPerson(owner, { id: `${key}-${ownerName}-person-${index}`, assets: items });
    }
  }
  return photos;
}

function addTrip(f, { key, departAt, returnAt, awayAt, latitude, longitude, city = key }) {
  const depart = typeof departAt === 'number' ? departAt : at(departAt);
  const returned = typeof returnAt === 'number' ? returnAt : at(returnAt);
  const away = (awayAt ?? [depart + HOUR, depart + 12 * HOUR]).map((value) => typeof value === 'number' ? value : at(value));
  f.im.addAsset(f.fam.dad, {
    id: `${key}-departure`, fileCreatedAt: new Date(depart - HOUR).toISOString(),
    city: '家', latitude: 35, longitude: 139,
  });
  for (let index = 0; index < away.length; index++) {
    f.im.addAsset(f.fam.dad, {
      id: `${key}-away-${index}`, fileCreatedAt: new Date(away[index]).toISOString(),
      city, latitude, longitude,
    });
  }
  f.im.addAsset(f.fam.dad, {
    id: `${key}-return`, fileCreatedAt: new Date(returned).toISOString(),
    city: '家', latitude: 35, longitude: 139,
  });
}

async function emptyBaseline(f) {
  const result = await f.nweb.app.sora.runOnce();
  assert.equal(result.photos, 0);
  assert.equal(result.groups, 0);
  assert.equal(result.drafts, 0);
  assert.equal(result.cards, 0);
  assert.equal(result.sent, 0);
  assert.equal(f.nweb.db.prepare("SELECT value FROM nweb_meta WHERE key='sora.initialFullScan'").get()?.value, '1');
  return result;
}

function candidateRows(f) {
  return f.nweb.db.prepare(`SELECT user_id, candidate_id, group_id, kind, expires_at, created_at, state
    FROM nweb_candidate ORDER BY user_id, id`).all();
}

function eventRows(f) {
  return f.nweb.db.prepare('SELECT group_id, kind, started_at, ended_at, photo_count, baseline FROM nweb_sora_event ORDER BY ended_at, group_id').all();
}

test('未建基线时 runOnce 自动全量且只建索引；新增昨天事件才出卡，并只在出卡时建草稿', async (t) => {
  const { f, dad, sent } = await fixture(t);
  const baseline = await emptyBaseline(f);
  assert.deepEqual(baseline, { photos: 0, groups: 0, drafts: 0, cards: 0, sent: 0, pushFailures: 0 });

  addGroup(f, {
    key: 'new-yesterday', endedAt: '2026-11-19T08:00:00Z',
    latitude: 35.68, longitude: 139.76, city: '东京', people: 0,
  });
  const result = await f.nweb.app.sora.runOnce();
  assert.equal(result.groups, 1);
  assert.equal(result.drafts, 1);
  assert.equal(result.cards, 2, '逐人卡：爸爸和妈妈各一张');
  assert.equal(result.sent, 2, '每位上传者第一次各收一条通知');
  assert.equal(sent.length, 2);
  assert.equal((await dad.req('GET', '/api/candidates')).body.candidates.length, 1);
  assert.equal(candidateRows(f).length, 2);
  assert.equal(f.nweb.db.prepare("SELECT count(*) AS n FROM nweb_post_coedit WHERE draft=1").get().n, 1);
  assert.equal(eventRows(f).length, 1, '出卡前的空基线和新增事件都已完成索引');
});

test('首轮含新鲜事件也保持静默；后来补传更早照片导致 anchor 变化时仍不补卡', async (t) => {
  const { f } = await fixture(t, { subscribe: false });
  addGroup(f, {
    key: 'silent-anchor', endedAt: '2026-11-19T08:00:00Z',
    latitude: 35.68, longitude: 139.76, city: '东京', people: 0,
  });
  const first = await f.nweb.app.sora.runOnce();
  assert.equal(first.groups, 1);
  assert.equal(first.drafts, 0, '首轮即使事件很新，也只建立静默索引');
  assert.equal(first.cards, 0);
  assert.equal(f.nweb.db.prepare("SELECT count(*) AS n FROM nweb_post_coedit WHERE draft=1").get().n, 0);
  const originalEvents = eventRows(f);
  assert.equal(originalEvents.length, 1);
  assert.equal(originalEvents[0].baseline, 1);

  // 补传一张比首轮代表照片更早的同一事件照片，group id/anchor 会变化，
  // 但照片引用相交于首轮索引，不能把它误判为新鲜新组。
  f.im.addAsset(f.fam.dad, {
    id: 'silent-anchor-earlier', fileCreatedAt: '2026-11-19T07:00:00Z',
    city: '东京', latitude: 35.68, longitude: 139.76,
  });
  const second = await f.nweb.app.sora.runOnce();
  assert.equal(second.groups, 1);
  assert.equal(second.drafts, 0);
  assert.equal(second.cards, 0);
  assert.equal(f.nweb.db.prepare("SELECT count(*) AS n FROM nweb_post_coedit WHERE draft=1").get().n, 0);
  assert.equal(candidateRows(f).length, 0);
  assert.ok(eventRows(f).every((row) => row.baseline === 1), 'anchor 变化的事件仍沿用首轮 baseline');
});

test('普通事件只看最后一张三天内；更老事件仍建索引但不建草稿', async (t) => {
  const { f, sent } = await fixture(t, { subscribe: false });
  await emptyBaseline(f);
  addGroup(f, {
    key: 'outing-fresh', endedAt: '2026-11-17T09:00:00Z',
    latitude: 35.68, longitude: 139.76, city: '东京', people: 0,
  });
  addGroup(f, {
    key: 'outing-stale', endedAt: '2026-11-16T08:00:00Z',
    latitude: 35.70, longitude: 139.80, city: '上野', people: 0,
  });
  const result = await f.nweb.app.sora.runOnce();
  assert.equal(result.groups, 2);
  assert.equal(result.drafts, 1, '三日内出游建一份草稿');
  assert.equal(result.cards, 2, '两个上传者各一张');
  assert.equal(result.sent, 0);
  assert.equal(sent.length, 0);
  assert.equal(eventRows(f).length, 2, '过期事件也必须进入 nweb_sora_event');
  assert.equal(f.nweb.db.prepare("SELECT count(*) AS n FROM nweb_post_coedit WHERE draft=1").get().n, 1);
  assert.equal(candidateRows(f).length, 2);
});

test('旅行按返家时间看七天窗口；更老旅行仍建索引但不建草稿', async (t) => {
  const { f, sent } = await fixture(t, { subscribe: false });
  // 显式常住地让全量重扫也能识别完整旅行，不依赖网络或推断服务。
  f.nweb.db.prepare('INSERT INTO nweb_photo_home (user_id, lat, lng, radius, source) VALUES (?, ?, ?, ?, ?)')
    .run(f.users.dad.id, 35, 139, 1000, 'test');
  await emptyBaseline(f);

  // 11/16 的返家距扫描时刻不足 7 天，应出卡；11/12 的返家已超过 7 天，只留索引。
  addTrip(f, {
    key: 'trip-fresh', departAt: '2026-11-14T09:00:00Z', returnAt: '2026-11-16T08:00:00Z',
    latitude: 35.68, longitude: 139.76, city: '东京',
  });
  addTrip(f, {
    key: 'trip-stale', departAt: '2026-11-10T09:00:00Z', returnAt: '2026-11-12T08:00:00Z',
    latitude: 35.68, longitude: 139.76, city: '东京',
  });

  const result = await f.nweb.app.sora.runOnce({ full: true });
  assert.equal(result.groups, 2);
  assert.equal(result.drafts, 1, '七日内返家旅行建一份草稿');
  assert.equal(result.cards, 1, '单人旅行一张');
  assert.equal(result.sent, 0);
  assert.equal(sent.length, 0);
  assert.equal(eventRows(f).length, 2, '过期旅行也必须进入 nweb_sora_event');
  assert.equal(f.nweb.db.prepare("SELECT count(*) AS n FROM nweb_post_coedit WHERE draft=1").get().n, 1);
  assert.equal(candidateRows(f).length, 1);
});

test('每天每人最多两张卡一条通知，按参与人数/跨户/质量排序，次日仍新鲜的落选组补发', async (t) => {
  const { f, sent, setNow } = await fixture(t);
  await emptyBaseline(f);
  // A 先按参与人数；B/C 人数相同，再按照片质量；D 的质量虽高但人数较少。
  addGroup(f, { key: 'rank-a', endedAt: '2026-11-20T08:00:00Z', people: 4, latitude: 35.68, longitude: 139.76, city: '东京', width: 800, height: 600 });
  addGroup(f, { key: 'rank-b', endedAt: '2026-11-20T05:00:00Z', people: 3, latitude: 35.80, longitude: 139.80, city: '上野', width: 1600, height: 1200 });
  addGroup(f, { key: 'rank-c', endedAt: '2026-11-20T02:00:00Z', people: 3, latitude: 35.92, longitude: 139.84, city: '浅草', favorite: true, rating: 5, width: 6000, height: 4000 });
  addGroup(f, { key: 'rank-d', endedAt: '2026-11-19T23:00:00Z', people: 2, latitude: 36.04, longitude: 139.88, city: '台场', favorite: true, rating: 5, width: 6000, height: 4000 });

  const first = await f.nweb.app.sora.runOnce();
  assert.equal(first.groups, 4);
  assert.equal(first.drafts, 2);
  assert.equal(first.cards, 4, '排名前两组分别给爸爸和妈妈发卡');
  assert.equal(first.sent, 2, '每位用户当天最多一条通知');
  assert.equal(sent.length, 2);
  const firstRows = candidateRows(f);
  const dadRows = firstRows.filter((row) => row.user_id === f.users.dad.id);
  assert.equal(dadRows.length, 2);
  assert.deepEqual(new Set(dadRows.map((row) => row.group_id)).size, 2);
  assert.ok(dadRows.every((row) => row.kind === 'outing'));
  const selected = new Set(dadRows.map((row) => row.group_id));
  const indexedByKey = new Map(eventRows(f).map((row) => [row.group_id, row]));
  const selectedPhotoCounts = [...selected].map((id) => indexedByKey.get(id)?.photo_count);
  assert.deepEqual(selectedPhotoCounts.sort((a, b) => b - a), [4, 4]);
  const selectedPhotoIds = [...selected].flatMap((id) => JSON.parse(f.nweb.db.prepare('SELECT photos_json FROM nweb_sora_event WHERE group_id=?').get(id).photos_json).map((photo) => photo.id));
  assert.ok(selectedPhotoIds.some((id) => id.startsWith('rank-a-')));
  assert.ok(selectedPhotoIds.some((id) => id.startsWith('rank-c-')), '同人数时照片质量更高的 C 优先于 B');
  assert.equal(selectedPhotoIds.some((id) => id.startsWith('rank-b-')), false);
  assert.equal(selectedPhotoIds.some((id) => id.startsWith('rank-d-')), false);

  // 第二天仍在三日新鲜窗口内：前两组已有卡，落选的 B、D 应补到当天的两卡名额。
  setNow('2026-11-21T09:00:00Z');
  const second = await f.nweb.app.sora.runOnce();
  assert.equal(second.groups, 4);
  assert.equal(second.drafts, 2);
  assert.equal(second.cards, 4);
  assert.equal(second.sent, 2, '第二天每位上传者仍各最多一条通知');
  assert.equal(sent.length, 4);
  const allOwnerARows = candidateRows(f).filter((row) => row.user_id === f.users.dad.id);
  assert.equal(allOwnerARows.length, 4);
  assert.equal(new Set(allOwnerARows.map((row) => row.group_id)).size, 4);
});

test('人数相同时，跨账户的事件排在单账户之前并得到当天的通知', async t => {
  const { f, dad, sent } = await fixture(t);
  await emptyBaseline(f);
  const single = addGroup(f, { key: 'single', owners: ['dad'], endedAt: '2026-11-20T08:00Z',
    latitude: 35.68, longitude: 139.76, favorite: true });
  const face = f.im.addPerson(f.fam.dad, { name: 'Owner B', assets: single.get('dad') });
  const made = await dad.req('POST', '/api/people-graph/persons', { json: { immichPersonId: face.id } });
  assert.equal(made.status, 201);
  const mapped = await (await f.login('boss')).req('PATCH', `/api/people-graph/persons/${made.body.node.id}`, { json: { userId: f.users.mom.id } }); // 绑账户只能本人或管理员
  assert.equal(mapped.status, 200);
  addGroup(f, { key: 'cross', endedAt: '2026-11-19T21:00Z', latitude: 35.90, longitude: 139.86 });
  const result = await f.nweb.app.sora.runOnce();
  assert.equal(result.drafts, 2);
  const cards = (await dad.req('GET', '/api/candidates')).body.candidates;
  assert.deepEqual(cards.map(card => card.title.split(' · ')[0]), ['cross', 'single']);
  assert.deepEqual(sent.map(notification => notification.tag), [cards[0].id, cards[0].id]);
});

test('候选卡四十八小时过期；各人同组永久去重，同类型不发后三天内不再提', async (t) => {
  const { f, dad, mom, sent, setNow } = await fixture(t);
  await emptyBaseline(f);
  addGroup(f, {
    key: 'cooldown-base', endedAt: '2026-11-20T08:00:00Z',
    latitude: 35.68, longitude: 139.76, city: '东京', people: 0,
  });
  const first = await f.nweb.app.sora.runOnce();
  assert.equal(first.cards, 2);
  const base = candidateRows(f).find((row) => row.user_id === f.users.dad.id);
  assert.ok(base);
  assert.equal(base.expires_at - base.created_at, 2 * DAY);
  assert.equal((await dad.req('POST', `/api/candidates/${base.candidate_id}/mark`, { json: { action: 'dismissed' } })).status, 200);
  assert.equal((await mom.req('GET', '/api/candidates')).body.candidates.length, 1, '一个人拒绝不影响其他成员的卡');

  // 同组重跑不恢复；另一组同类型在 72 小时内也不再次出现。
  const immediate = await f.nweb.app.sora.runOnce();
  assert.equal(immediate.cards, 0);
  assert.deepEqual((await dad.req('GET', '/api/candidates')).body.candidates, []);
  addGroup(f, {
    key: 'cooldown-early', endedAt: '2026-11-20T08:30:00Z',
    latitude: 35.85, longitude: 139.90, city: '上野', people: 0,
  });
  const early = await f.nweb.app.sora.runOnce();
  assert.equal(early.drafts, 1);
  assert.equal(early.cards, 1, '同类型冷却只挡住已拒绝的 dad，mom 仍收到新组卡');
  assert.deepEqual((await dad.req('GET', '/api/candidates')).body.candidates, []);
  const earlyRows = candidateRows(f).filter((row) => row.group_id !== base.group_id);
  assert.deepEqual(earlyRows.map((row) => row.user_id), [f.users.mom.id]);

  // 未拒绝的成员在 48 小时前仍看得到，过期后一秒自动收起。
  setNow('2026-11-22T08:59:59Z');
  assert.equal((await mom.req('GET', '/api/candidates')).body.candidates.length, 2);
  setNow('2026-11-22T09:00:01Z');
  assert.deepEqual((await mom.req('GET', '/api/candidates')).body.candidates, []);
  // 48 小时后旧卡自然消失，同组仍不会再建草稿。
  assert.deepEqual((await dad.req('GET', '/api/candidates')).body.candidates, []);
  const expired = await f.nweb.app.sora.runOnce();
  assert.equal(expired.drafts, 0);
  assert.equal(expired.cards, 0);
  assert.equal(f.nweb.db.prepare('SELECT count(*) AS n FROM nweb_post_coedit WHERE draft=1').get().n, 2);

  // 超过 72 小时后，新鲜的同类型事件可以重新出现；旧同组仍永久去重。
  setNow('2026-11-23T10:00:00Z');
  addGroup(f, {
    key: 'cooldown-late', endedAt: '2026-11-23T09:00:00Z',
    latitude: 35.72, longitude: 139.84, city: '浅草', people: 0,
  });
  const late = await f.nweb.app.sora.runOnce();
  assert.equal(late.cards, 2);
  assert.equal(late.drafts, 1);
  assert.equal(sent.length, 4, '同日已有通知不重复投递，冷却结束后的新日两位上传者各收到一次');
  assert.equal((await dad.req('GET', '/api/candidates')).body.candidates.length, 1);
  assert.equal(candidateRows(f).filter((row) => row.user_id === f.users.dad.id).length, 2);
});
