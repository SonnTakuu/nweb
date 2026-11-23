// 视频推荐（R1）的计算部分：纯函数，不起服务。16-视频推荐-设计.md §4。
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  featuresOf, dot, eventSignal, buildProfile, timeBucket, contextFit, diversify, reasonsOf, scoreCandidate, deviceClass, localTime, validTimeZone, profileSummary, WEIGHTS, runtimeBucket,
} from '../../src/reco/model.mjs';

const DAY = 86400_000;
const NOW = Date.UTC(2026, 10, 16, 12);
const mv = (id, meta, extra = {}) => ({ id, kind: 'movie', name: id, year: 2020, durationSec: 6000, meta: { genres: [], tags: [], people: [], studios: [], countries: [], ...meta }, user: { played: false, fav: false }, ...extra });

describe('特征', () => {
  test('TMDB 元数据 → 特征：类型、关键词、导演 / 编剧 / 演员（按番位递减）、制作公司、合集、年代、国家、片长档；L2 归一', () => {
    const it = mv('a', { genres: ['Science Fiction', 'Drama'], tags: ['space'], people: [{ name: 'D', type: 'Director' }, { name: 'A1', type: 'Actor', order: 1 }, { name: 'A3', type: 'Actor', order: 3 }, { name: 'W', type: 'Writer' }], studios: ['S'], countries: ['Japan'] });
    const v = featuresOf(it, { collections: ['bs1'] });
    for (const k of ['g:science fiction', 'g:drama', 'k:space', 'd:D', 'a:A1', 'a:A3', 'w:W', 's:S', 'c:bs1', 'dec:2020', 'loc:Japan', 'rt:l']) assert.ok(v.has(k), k);
    assert.ok(v.get('a:A1') > v.get('a:A3'), '主演权重高于第三番');
    assert.ok(v.get('c:bs1') > v.get('d:D') && v.get('d:D') > v.get('g:drama'), '合集 > 导演 > 类型');
    let n = 0; for (const w of v.values()) n += w * w;
    assert.ok(Math.abs(n - 1) < 1e-9);
    assert.ok(Math.abs(dot(v, v) - 1) < 1e-9);
  });
  test('单集用所属剧的元数据；元数据缺失时只剩片长档，不出错', () => {
    const ep = { id: 'e', kind: 'episode', durationSec: 1440, series: { id: 's' }, meta: {} };
    const v = featuresOf(ep, { seriesMeta: { genres: ['Comedy'], year: 2021 } });
    assert.ok(v.has('g:comedy') && v.has('dec:2020') && v.has('rt:xs'));
    assert.deepEqual([...featuresOf({ id: 'x', kind: 'movie', durationSec: null, meta: {} }).keys()], []);
    assert.equal(runtimeBucket(200 * 60), 'xl');
  });
});

describe('一次观看的信号与画像', () => {
  test('看完 +1、看了大半 +0.6、开头就退出 −0.6', () => {
    assert.equal(eventSignal({ completion: 0.95 }), 1);
    assert.equal(eventSignal({ completion: 0.2, ended: true }), 1);
    assert.equal(eventSignal({ completion: 0.5 }), 0.6);
    assert.equal(eventSignal({ completion: 0.05, watchedSec: 120 }), -0.6);
  });
  test('近期 vs 长期：最近常看的类型进 trend；老记录衰减；收藏加分；不感兴趣扣分', () => {
    const items = {
      old: mv('old', { genres: ['Drama'] }), new1: mv('new1', { genres: ['Comedy'] }), new2: mv('new2', { genres: ['Comedy'] }), fav: mv('fav', { genres: ['Fantasy'] }), bad: mv('bad', { genres: ['Horror'] }),
    };
    const ff = (id) => (items[id] ? featuresOf(items[id]) : null);
    const ev = (itemId, daysAgo, hour = 20) => ({ itemId, kind: 'movie', startedAt: NOW - daysAgo * DAY, completion: 1, watchedSec: 6000, hour, device: 'large' });
    // 三个月前常看剧情片（6 次），最近两周看了两部喜剧
    const p = buildProfile({ events: [ev('new1', 2), ev('new2', 5), ...[80, 85, 90, 95, 100, 105].map((d) => ev('old', d, 9))], featuresFor: ff, favorites: ['fav'], notInterested: ['bad'], now: NOW });
    assert.ok(p.affinity.get('g:comedy') > p.affinity.get('g:drama'), '近期的喜剧高于三个月前的剧情片');
    assert.ok(p.long.get('g:drama') > p.long.get('g:comedy'), '长期看仍是剧情片多');
    assert.ok(p.trend.has('g:comedy'));
    assert.ok(!p.trend.has('g:drama'));
    assert.ok(p.affinity.get('g:fantasy') > 0, '收藏');
    assert.ok(p.affinity.get('g:horror') < 0, '不感兴趣');
    assert.equal(p.ctx.evening.n, 2);
    assert.equal(p.ctx.morning.n, 6);
    const sum = profileSummary(p);
    assert.equal(sum.genres[0].name, 'comedy');
    assert.deepEqual(sum.timeOfDay.evening.genres, ['comedy']);
    assert.deepEqual(sum.timeOfDay.morning.genres, ['drama']);
    assert.equal(sum.trend[0].feature, 'g:comedy');
  });
  test('一部长剧的很多集不会压过一切：每集贡献除以 √(这部剧的观看次数)', () => {
    const items = { s: mv('s', { genres: ['Crime'] }), m: mv('m', { genres: ['Romance'] }) };
    const ff = (id) => (items[id] ? featuresOf(items[id]) : null);
    const eps = Array.from({ length: 16 }, (_, i) => ({ itemId: `e${i}`, seriesId: 's', kind: 'episode', startedAt: NOW - DAY, completion: 1 }));
    const p = buildProfile({ events: [...eps, { itemId: 'm', kind: 'movie', startedAt: NOW - DAY, completion: 1 }], featuresFor: ff, now: NOW });
    const raw = p.affinity.get('g:crime') / p.affinity.get('g:romance');
    assert.ok(raw < 5, `16 集 vs 1 部，比例 ${raw}`);
  });
});

describe('时段、设备、打分', () => {
  test('时段划分与本地时间（IANA 时区）', () => {
    assert.deepEqual([5, 10, 11, 16, 17, 21, 22, 4].map(timeBucket), ['morning', 'morning', 'day', 'day', 'evening', 'evening', 'night', 'night']);
    assert.deepEqual(localTime(Date.UTC(2026, 10, 16, 12), 'Asia/Tokyo'), { hour: 21, dow: 1 });
    assert.equal(validTimeZone('Asia/Tokyo'), true);
    assert.equal(validTimeZone('Mars/Base'), false);
    assert.equal(validTimeZone(''), true);
  });
  test('设备类别：前端报的 screen 优先，其次 User-Agent', () => {
    assert.equal(deviceClass({ screen: 'small', ua: 'Macintosh' }), 'phone');
    assert.equal(deviceClass({ ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X)' }), 'phone');
    assert.equal(deviceClass({ ua: 'Mozilla/5.0 (iPad; CPU OS 27_2 like Mac OS X)' }), 'tablet');
    assert.equal(deviceClass({ ua: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }), 'large');
    assert.equal(deviceClass({}), 'unknown');
  });
  test('这个时段常看的类型、片长合适的加分；样本不足 3 次时不用时段', () => {
    const slot = { n: 4, genres: new Map([['g:comedy', 1]]), medianWatchedSec: 5400 };
    const com = mv('c', { genres: ['Comedy'] }, { durationSec: 5400 });
    const dra = mv('d', { genres: ['Drama'] }, { durationSec: 5400 * 3 });
    assert.ok(contextFit(featuresOf(com), com, slot) > 0.5);
    assert.ok(contextFit(featuresOf(dra), dra, slot) < 0);
    assert.equal(contextFit(featuresOf(com), com, { ...slot, n: 2 }), 0);
  });
  test('打分：口味、时段（now 加倍）、评分、新入库、来源先验；临时倾向加分、片长不符扣分', () => {
    const items = { liked: mv('liked', { genres: ['Comedy'] }) };
    const p = buildProfile({ events: [{ itemId: 'liked', kind: 'movie', startedAt: NOW - DAY, completion: 1, hour: 20 }], featuresFor: (id) => (items[id] ? featuresOf(items[id]) : null), now: NOW });
    const it = mv('x', { genres: ['Comedy'], communityRating: 8 }, { createdAt: new Date(NOW - 3 * DAY).toISOString(), durationSec: 5400 });
    const c = { item: it, vec: featuresOf(it), source: 'catalog' };
    const a = scoreCandidate(c, p, { now: NOW, bucket: null, device: 'large', surface: 'home' });
    assert.ok(a.parts.affinity > 0 && a.parts.quality > 0 && a.parts.fresh > 0 && a.parts.prior === 0);
    const b = scoreCandidate({ ...c, source: 'next_up' }, p, { now: NOW, bucket: null, device: 'large' });
    assert.equal(Math.round((b.score - a.score) * 100) / 100, WEIGHTS.prior.next_up);
    const sig = scoreCandidate(c, p, { now: NOW, bucket: null, device: 'large', signals: [{ boost: { genres: ['comedy'], maxMinutes: 60 } }] });
    assert.ok(sig.parts.signal < WEIGHTS.score.signal, '类型对上加分，但 90 分钟超过 60 分钟上限要扣');
  });
});

describe('分散与理由', () => {
  test('同一部剧最多一个、同一合集最多两个；相似的往后放；每 8 个位置插一个探索', () => {
    const mk = (id, g, extra = {}) => { const item = mv(id, { genres: [g] }, extra); return { item, vec: featuresOf(item), score: 1, source: 'catalog', ...extra }; };
    const list = [
      { ...mk('e1', 'Drama', { kind: 'episode', series: { id: 's1' } }), score: 3 }, { ...mk('e2', 'Drama', { kind: 'episode', series: { id: 's1' } }), score: 2.9 },
      { ...mk('c1', 'Action'), collections: ['bs'], score: 2.8 }, { ...mk('c2', 'Action'), collections: ['bs'], score: 2.7 }, { ...mk('c3', 'Action'), collections: ['bs'], score: 2.6 },
      ...Array.from({ length: 10 }, (_, i) => mk(`m${i}`, i % 2 ? 'Comedy' : 'Romance')),
    ];
    const out = diversify(list, { limit: 12, explore: [{ ...mk('x', 'Western'), source: 'explore' }] });
    const ids = out.map((c) => c.item.id);
    assert.ok(ids.includes('e1') && !ids.includes('e2'));
    assert.equal(ids.filter((id) => id.startsWith('c')).length, 2);
    assert.equal(ids[7], 'x');
  });
  test('理由：下一集、导演、最近常看的类型、相似、时段、高分', () => {
    const p = { trend: new Map([['g:comedy', 0.5]]), affinity: new Map() };
    const ep = { item: { id: 'e', kind: 'episode', name: 'x', series: { id: 's', name: 'Show', season: 1, episode: 3 }, meta: {} }, source: 'next_up', top: [] };
    assert.deepEqual(reasonsOf(ep, p)[0], { code: 'next_up', params: { series: 'Show', season: 1, episode: 3 } });
    const it = mv('m', { genres: ['Comedy'], communityRating: 8.2 });
    assert.deepEqual(reasonsOf({ item: it, source: 'catalog', top: [['d:Aiko Mori', 0.4]] }, p)[0], { code: 'director', params: { name: 'Aiko Mori' } });
    assert.deepEqual(reasonsOf({ item: it, source: 'catalog', top: [['g:comedy', 0.4]] }, p)[0], { code: 'recent_genre', params: { name: 'Comedy' } });
    const r = reasonsOf({ item: it, source: 'similar', seed: 'Orbit', top: [], ctx: 0.6 }, p, { bucket: 'evening' });
    assert.deepEqual(r.map((x) => x.code), ['time_of_day', 'similar']);
    assert.deepEqual(reasonsOf({ item: it, source: 'catalog', top: [] }, p)[0], { code: 'acclaimed', params: { rating: 8.2 } });
  });
});
