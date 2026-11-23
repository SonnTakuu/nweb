import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { groupAssets, selectPhotos, titleForGroup } from '../../src/sora/groups.mjs';

const at = (iso) => iso;
const asset = (id, fileCreatedAt, lat, lng, city, extra = {}) => {
  const { location: extraLocation, ...rest } = extra;
  return {
    id,
    fileCreatedAt: at(fileCreatedAt),
    location: { latitude: lat, longitude: lng, city, ...(extraLocation ?? {}) },
    width: 2_000,
    height: 1_500,
    ...rest,
  };
};
const row = (ownerId, id, time, lat, lng, city, memberIds = [ownerId], extra = {}) => ({
  ownerId,
  memberIds,
  asset: asset(id, time, lat, lng, city, extra),
});

const HOME = { latitude: 35.0000, longitude: 139.0000 };
const TRIP = { latitude: 35.6804, longitude: 139.7690 };
const OTHER_TRIP = { latitude: 35.0116, longitude: 135.7681 };
const homes = (...ownerIds) => new Map(ownerIds.map(id => [id, { lat: HOME.latitude, lng: HOME.longitude, radius: 700 }]));

describe('Sora photo groups', () => {
  test('groups family uploads by time/place, filters non-memory images, and limits visibility to participants', () => {
    const rows = [
      row(1, 'a-1', '2026-01-01T10:00:00Z', 35.6804, 139.7690, '东京', [1, 2]),
      row(2, 'b-1', '2026-01-01T10:05:00Z', 35.6805, 139.7691, '东京', [1, 2]),
      row(1, 'screen', '2026-01-01T10:06:00Z', 35.6804, 139.7690, '东京', [1, 2], { originalFileName: 'Screenshot_001.png' }),
      row(2, 'screen-no-tag', '2026-01-01T10:06:30Z', 35.6804, 139.7690, '东京', [1, 2], { originalFileName: 'IMG_002.png' }),
      row(2, 'receipt', '2026-01-01T10:07:00Z', 35.6804, 139.7690, '东京', [1, 2], { originalFileName: 'restaurant-receipt.jpg' }),
      row(1, 'identity', '2026-01-01T10:08:00Z', 35.6804, 139.7690, '东京', [1, 2], { originalFileName: 'passport.jpg' }),
      row(1, 'a-2', '2026-01-01T10:10:00Z', 35.6804, 139.7690, '东京', [1, 2]),
    ];
    const result = groupAssets(rows);
    assert.equal(result.groups.length, 1);
    assert.equal(result.stats.filtered, 4);
    const [group] = result.groups;
    assert.deepEqual(group.uploaderIds, [1, 2]);
    assert.deepEqual(group.participantIds, [1, 2]);
    assert.equal(group.kind, 'outing', 'duration alone must not imply a meal');
    assert.deepEqual(group.photos.map((photo) => photo.id).sort(), ['a-1', 'a-2', 'b-1']);
    assert.match(group.title, /东京/);
    assert.match(group.draft, /东京/);
    assert.notEqual(group.title, group.draft);
    assert.doesNotMatch(group.draft, /Alice|Bob|Screenshot|receipt|passport/);
    assert.equal(Object.hasOwn(group, 'evidence'), false);
    assert.equal(Object.hasOwn(group.photos[0], 'url'), false);
    assert.equal(Object.hasOwn(group.photos[0], 'originalFileName'), false);
  });

  test('keeps an open trip pending until both departure and trusted return-home boundaries are observed', () => {
    const beforeReturn = [
      row(1, 'home-start', '2026-02-01T08:00:00Z', HOME.latitude, HOME.longitude, '家', [1]),
      row(1, 'trip-1', '2026-02-01T10:00:00Z', TRIP.latitude, TRIP.longitude, '東京', [1]),
      row(1, 'trip-2', '2026-02-02T10:00:00Z', OTHER_TRIP.latitude, OTHER_TRIP.longitude, '京都', [1]),
    ];
    let result = groupAssets(beforeReturn, { trustedHomes: homes(1), now: Date.parse('2026-02-02T23:00:00Z') });
    assert.equal(result.groups.length, 0);
    assert.equal(result.pending.length, 1);
    assert.equal(result.pending[0].reason, 'awaiting_return_home');

    const complete = [...beforeReturn, row(1, 'home-end', '2026-02-03T18:00:00Z', HOME.latitude, HOME.longitude, '家', [1])];
    result = groupAssets(complete, { trustedHomes: homes(1), now: Date.parse('2026-02-03T20:00:00Z') });
    assert.equal(result.pending.length, 0);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].kind, 'trip');
    assert.equal(result.groups[0].startedAt, '2026-02-01T10:00:00.000Z');
    assert.equal(result.groups[0].endedAt, '2026-02-03T18:00:00.000Z');
    assert.deepEqual(result.groups[0].photos.map((photo) => photo.id), ['trip-1', 'trip-2']);

    const windowStartingMidTrip = [
      row(1, 'mid-trip', '2026-03-01T12:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1]),
      row(1, 'return', '2026-03-01T18:00:00Z', HOME.latitude, HOME.longitude, '家', [1]),
    ];
    result = groupAssets(windowStartingMidTrip, { trustedHomes: homes(1), now: Date.parse('2026-03-02T00:00:00Z') });
    assert.equal(result.groups.length, 0);
    assert.equal(result.pending[0].reason, 'awaiting_departure_boundary');
  });

  test('does not split one completed multi-day trip, and separates two trips divided by home', () => {
    const rows = [
      row(1, 'h0', '2026-04-01T08:00:00Z', HOME.latitude, HOME.longitude, '家'),
      row(1, 't1', '2026-04-01T09:00:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 't2', '2026-04-02T13:00:00Z', OTHER_TRIP.latitude, OTHER_TRIP.longitude, '京都'),
      row(1, 'h1', '2026-04-03T20:00:00Z', HOME.latitude, HOME.longitude, '家'),
      row(1, 't3', '2026-04-10T09:00:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 't4', '2026-04-10T12:00:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 'h2', '2026-04-10T18:00:00Z', HOME.latitude, HOME.longitude, '家'),
    ];
    const result = groupAssets(rows, { trustedHomes: homes(1), now: Date.parse('2026-04-11T00:00:00Z') });
    assert.equal(result.groups.length, 2);
    assert.deepEqual(result.groups.map((group) => group.photos.map((photo) => photo.id)), [['t1', 't2'], ['t3', 't4']]);
  });

  test('does not label a brief away-and-back window as a long trip', () => {
    const rows = [
      row(1, 'brief-start', '2026-04-05T08:00:00Z', HOME.latitude, HOME.longitude, '家'),
      row(1, 'brief-1', '2026-04-05T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 'brief-2', '2026-04-05T10:30:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 'brief-end', '2026-04-05T12:00:00Z', HOME.latitude, HOME.longitude, '家'),
    ];
    const result = groupAssets(rows, { trustedHomes: homes(1), now: Date.parse('2026-04-05T20:00:00Z') });
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].kind, 'outing');
    assert.doesNotMatch(result.groups[0].draft, /旅程/);
  });

  test('merges cross-uploader travel only when time/place corroborate, without using memberIds as an ACL intersection', () => {
    const rows = [
      row(1, 'a-home', '2026-05-01T08:00:00Z', HOME.latitude, HOME.longitude, '家', [1]),
      row(2, 'b-home', '2026-05-01T08:05:00Z', HOME.latitude, HOME.longitude, '家', [2]),
      row(1, 'a-trip', '2026-05-01T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1]),
      row(1, 'a-trip-2', '2026-05-01T10:20:00Z', TRIP.latitude, TRIP.longitude, '东京', [1]),
      row(2, 'b-trip', '2026-05-01T10:10:00Z', OTHER_TRIP.latitude, OTHER_TRIP.longitude, '京都', [2]),
      row(2, 'b-trip-2', '2026-05-01T10:30:00Z', OTHER_TRIP.latitude, OTHER_TRIP.longitude, '京都', [2]),
      row(1, 'a-return', '2026-05-01T18:00:00Z', HOME.latitude, HOME.longitude, '家', [1]),
      row(2, 'b-return', '2026-05-01T18:10:00Z', HOME.latitude, HOME.longitude, '家', [2]),
    ];
    const result = groupAssets(rows, { trustedHomes: homes(1, 2), now: Date.parse('2026-05-02T00:00:00Z') });
    assert.equal(result.groups.length, 2, 'different places remain separate even when timestamps overlap');
    assert.ok(result.groups.every((group) => group.kind === 'outing' || group.kind === 'trip'));

    const familyRows = [
      row(1, 'a-home', '2026-05-01T08:00:00Z', HOME.latitude, HOME.longitude, '家', [1, 2]),
      row(2, 'b-home', '2026-05-01T08:05:00Z', HOME.latitude, HOME.longitude, '家', [1, 2]),
      row(1, 'a-trip', '2026-05-01T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]),
      row(1, 'a-trip-2', '2026-05-01T10:20:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]),
      row(2, 'b-trip', '2026-05-01T10:10:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]),
      row(2, 'b-trip-2', '2026-05-01T10:30:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]),
      row(1, 'a-return', '2026-05-01T18:00:00Z', HOME.latitude, HOME.longitude, '家', [1, 2]),
      row(2, 'b-return', '2026-05-01T18:10:00Z', HOME.latitude, HOME.longitude, '家', [1, 2]),
    ];
    const family = groupAssets(familyRows, { trustedHomes: homes(1, 2), now: Date.parse('2026-05-02T00:00:00Z') });
    assert.equal(family.groups.length, 1);
    assert.deepEqual(family.groups[0].uploaderIds, [1, 2]);
  });

  test('keeps event identity stable when a late duplicate only widens memberIds', () => {
    const rows = [
      row(1, 'stable-1', '2026-06-01T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]),
      row(1, 'stable-2', '2026-06-01T10:10:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]),
    ];
    const first = groupAssets(rows).groups[0];
    const later = groupAssets(rows.map((item) => ({ ...item, memberIds: [1, 2, 3] }))).groups[0];
    assert.equal(first.id, later.id);
    assert.deepEqual(later.participantIds, [1, 2, 3]);
  });

  test('uses GPS distance ahead of a same-city label, and accepts trustedHomes Map input', () => {
    const nearby = row(1, 'nearby', '2026-06-15T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1, 2]);
    const farAwaySameLabel = row(1, 'far', '2026-06-15T10:10:00Z', 36.20, 140.20, '东京', [1, 2]);
    const separated = groupAssets([nearby, farAwaySameLabel], { minAssets: 1 });
    assert.equal(separated.groups.length, 2);

    const travel = [
      row(1, 'map-home', '2026-06-16T08:00:00Z', HOME.latitude, HOME.longitude, '家'),
      row(1, 'map-trip-1', '2026-06-16T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 'map-trip-2', '2026-06-16T10:20:00Z', TRIP.latitude, TRIP.longitude, '东京'),
      row(1, 'map-return', '2026-06-16T18:00:00Z', HOME.latitude, HOME.longitude, '家'),
    ];
    const result = groupAssets(travel, {
      trustedHomes: new Map([[1, { lat: HOME.latitude, lng: HOME.longitude, radius: 700 }]]),
      now: Date.parse('2026-06-17T00:00:00Z'),
    });
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].kind, 'trip');
  });

  test('keeps interleaved nearby events separate and never turns an asset filename into a place', () => {
    const rows = [
      row(1, 'a-1', '2026-06-20T10:00:00Z', 35.6804, 139.7690, '东京', [1, 2]),
      row(2, 'b-1', '2026-06-20T10:01:00Z', 35.0116, 135.7681, '京都', [1, 2]),
      row(1, 'a-2', '2026-06-20T10:02:00Z', 35.6805, 139.7691, '东京', [1, 2]),
      row(2, 'b-2', '2026-06-20T10:03:00Z', 35.0117, 135.7682, '京都', [1, 2]),
    ];
    const result = groupAssets(rows);
    assert.equal(result.groups.length, 2);
    assert.deepEqual(result.groups.map((group) => group.photos.map((photo) => photo.id)), [['a-1', 'a-2'], ['b-1', 'b-2']]);

    const noLabel = groupAssets([
      row(1, 'file-a', '2026-06-21T10:00:00Z', 35.6804, 139.7690, undefined, [1, 2], { name: 'Alice-private.jpg' }),
      row(2, 'file-b', '2026-06-21T10:01:00Z', 35.6805, 139.7691, undefined, [1, 2], { name: 'Bob-private.jpg' }),
    ]);
    assert.equal(noLabel.groups[0].place, null);
    assert.doesNotMatch(noLabel.groups[0].draft, /Alice|Bob|private/);
  });

  test('allows a multi-account home meal while removing only trip boundary photos', () => {
    const homeMeal = groupAssets([
      row(1, 'home-meal-a', '2026-06-22T19:00:00Z', HOME.latitude, HOME.longitude, '家', [1, 2], { location: { category: 'restaurant' } }),
      row(2, 'home-meal-b', '2026-06-22T19:05:00Z', HOME.latitude, HOME.longitude, '家', [1, 2], { location: { category: 'restaurant' } }),
    ], { trustedHomes: new Map([[1, { lat: HOME.latitude, lng: HOME.longitude }], [2, { lat: HOME.latitude, lng: HOME.longitude }]]) });
    assert.equal(homeMeal.groups.length, 1);
    assert.equal(homeMeal.groups[0].kind, 'meal');
  });

  test('selects deterministic high-quality, diverse references and removes stack duplicates', () => {
    const rows = [
      row(1, 'low', '2026-07-01T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1], { width: 500, height: 400, stack: { id: 's1' } }),
      row(1, 'best', '2026-07-01T10:01:00Z', TRIP.latitude, TRIP.longitude, '东京', [1], { isFavorite: true, width: 4000, height: 3000, stack: { id: 's1' } }),
      row(1, 'later', '2026-07-01T14:00:00Z', TRIP.latitude, TRIP.longitude, '东京', [1], { width: 3000, height: 2000 }),
    ];
    // This is a direct pure-function check with the same shape produced by the
    // grouping normalizer; callers normally use groupAssets instead.
    const records = rows.map((item) => ({
      assetId: item.asset.id,
      assetIdValue: item.asset.id,
      ownerId: item.ownerId,
      ownerKey: String(item.ownerId),
      takenAt: Date.parse(item.asset.fileCreatedAt),
      takenAtIso: item.asset.fileCreatedAt,
      filtered: null,
      location: { lat: TRIP.latitude, lng: TRIP.longitude, label: '东京' },
      asset: item.asset,
    }));
    const picked = selectPhotos(records, { limit: 2 });
    assert.deepEqual(picked.map((photo) => photo.id), ['best', 'later']);
  });

  test('title stays one neutral sentence and never copies source text', () => {
    const title = titleForGroup({ startedAt: '2026-08-01T10:00:00Z', kind: 'outing', place: '例示市', title: 'Alice passport receipt' });
    assert.equal(title, '2026年8月1日，在例示市度过了一段时光。');
    assert.equal((title.match(/[。！？]/g) ?? []).length, 1);
    assert.doesNotMatch(title, /Alice|passport|receipt/);
  });
});


test('夜间可从跨周居住证据识别返家；目的地连拍或票据不作常住地线索', () => {
  const history = [1,8,15,22,29].map(day => {
    const date = '2026-01-' + String(day).padStart(2, '0') + 'T20:00:00Z';
    return row(1, 'home-' + day, date, HOME.latitude, HOME.longitude, '家', [1], { localAt: date });
  });
  const outing = [
    row(1, 'away1', '2026-02-01T10:00:00Z', TRIP.latitude, TRIP.longitude, '东京'),
    row(1, 'away2', '2026-02-02T11:00:00Z', OTHER_TRIP.latitude, OTHER_TRIP.longitude, '京都'),
    row(1, 'private1', '2026-02-02T17:00:00Z', HOME.latitude, HOME.longitude, '家', [1], { sora:{filter:{sensitive:true}} }),
  ];
  const open = groupAssets([...history, ...outing], {full:true});
  assert.equal(open.inferredHomes.size, 1);
  assert.equal(open.groups.length, 0);
  const back = row(1, 'returned', '2026-02-03T09:00:00Z', HOME.latitude, HOME.longitude, '家');
  const closed = groupAssets([...history, ...outing, back], {full:true});
  assert.equal(closed.groups.length, 1);
  assert.equal(closed.groups[0].kind, 'trip');
  assert.deepEqual(closed.groups[0].photos.map(p => p.id), ['away1','away2']);
});

test('标题日期按照片自带时区、缺省 Asia/Tokyo 算，不按服务器 UTC', () => {
  // 2026-11-22 06:12 JST = 2026-11-21 21:12 UTC
  const rows = (extra) => [
    row(1, 'j-1', '2026-11-21T21:12:00Z', TRIP.latitude, TRIP.longitude, '東京', [1, 2], extra),
    row(2, 'j-2', '2026-11-21T21:20:00Z', TRIP.latitude, TRIP.longitude, '東京', [1, 2], extra),
  ];
  const [noTz] = groupAssets(rows({})).groups;
  assert.match(noTz.title, /2026年11月22日/);
  assert.match(noTz.draft, /^2026年11月22日/);
  const [offset] = groupAssets(rows({ tz: 'UTC+9' })).groups;
  assert.match(offset.title, /2026年11月22日/);
  const [la] = groupAssets(rows({ tz: 'America/Los_Angeles' })).groups;
  assert.match(la.title, /2026年11月21日/);
  const [bad] = groupAssets(rows({ tz: 'Not/AZone' })).groups;
  assert.match(bad.title, /2026年11月22日/);
});
