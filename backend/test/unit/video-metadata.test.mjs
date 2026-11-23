import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanMeta } from '../../src/video/service.mjs';
import { applyMeta, metaFromRaw } from '../../src/media/emby.mjs';

test('视频发布元数据覆盖 Emby 常用可写字段并可往返', () => {
  const meta = cleanMeta({
    title: '海边',
    overview: '简介',
    originalTitle: 'The Beach',
    sortName: '海边 001',
    forcedSortName: '001 海边',
    dateCreated: '2026-07-31',
    year: 2026,
    premiereDate: '2026-08-01',
    endDate: '2026-08-02',
    rating: 'PG-13',
    customRating: '家庭',
    communityRating: 8.5,
    criticRating: 72,
    genres: ['旅行'],
    tags: ['家庭'],
    taglines: ['夏天'],
    studios: ['NWEB Studio'],
    countries: ['Japan'],
    people: [
      { name: '导演', role: '', type: 'Director' },
      { name: '演员', role: '主角', type: 'Actor' },
    ],
    providerIds: { Imdb: 'tt123', Custom: 'x-1' },
    status: 'Continuing',
    airDays: ['Monday'],
    airTime: '21:00',
    airsAfterSeasonNumber: 1,
    airsBeforeEpisodeNumber: 3,
    airsBeforeSeasonNumber: 2,
    number: '01',
    indexNumber: 1,
    indexNumberEnd: 2,
    parentIndexNumber: 1,
    album: '夏日专辑',
    artists: ['歌手'],
    albumArtists: ['专辑歌手'],
    aspectRatio: 1.78,
    video3DFormat: 'HalfSideBySide',
    displayOrder: 'aired',
    preferredMetadataLanguage: 'ja',
    preferredMetadataCountryCode: 'JP',
    lockData: true,
    lockedFields: ['Name'],
  });
  const raw = applyMeta({ Id: 'v-1', Name: '旧标题', Path: '/media/v.mp4', Genres: [], People: [] }, meta);
  assert.deepEqual([raw.Name, raw.SortName, raw.ForcedSortName, raw.DateCreated, raw.ProductionLocations, raw.People[0].Type], ['海边', undefined, '001 海边', '2026-07-31T00:00:00.0000000Z', ['Japan'], 'Director']);
  const roundTrip = metaFromRaw(raw);
  assert.deepEqual([roundTrip.title, roundTrip.countries, roundTrip.providerIds.Custom, roundTrip.people[1].role, roundTrip.album, roundTrip.artists[0], roundTrip.video3DFormat], ['海边', ['Japan'], 'x-1', '主角', '夏日专辑', '歌手', 'HalfSideBySide']);
});

test('视频元数据拒绝未知演职员类型和非 http(s) 外链', () => {
  assert.throws(() => cleanMeta({ people: [{ name: 'x', type: 'Unknown' }] }), (e) => e.code === 'bad_meta');
  assert.throws(() => cleanMeta({ externalUrls: [{ url: 'javascript:alert(1)' }] }), (e) => e.code === 'bad_meta');
});

test('空值也能清掉旧值，而不是被当成未提交', () => {
  const clear = cleanMeta({
    title: '仍保留标题',
    overview: '',
    originalTitle: '',
    dateCreated: null,
    premiereDate: null,
    genres: [],
    people: [],
    providerIds: {},
    indexNumber: null,
    lockData: false,
    lockedFields: [],
  });
  const raw = applyMeta({
    Name: '旧标题', Overview: '旧简介', OriginalTitle: '旧原题', DateCreated: '2026-01-01T00:00:00Z',
    PremiereDate: '2026-01-01T00:00:00Z', Genres: ['旧类型'], People: [{ Name: '旧人', Type: 'Actor' }],
    ProviderIds: { Imdb: 'old' }, IndexNumber: 3, LockData: true, LockedFields: ['Name'],
  }, clear);
  assert.deepEqual([raw.Overview, raw.OriginalTitle, raw.DateCreated, raw.PremiereDate, raw.Genres, raw.People, raw.ProviderIds, raw.IndexNumber, raw.LockData, raw.LockedFields],
    ['', '', null, null, [], [], {}, null, false, []]);
});


