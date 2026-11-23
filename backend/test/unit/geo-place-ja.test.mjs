import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { parseGeoConfig } from '../../src/geo/config.mjs';
import { createGeoService } from '../../src/geo/service.mjs';
import { distanceM } from '../../src/geo/util.mjs';

const fixture = (name) => readFileSync(new URL(`../fixtures/place-ja-${name}`, import.meta.url), 'utf8');
const cases = JSON.parse(fixture('cases.json'));
const rows = ['capture.jsonl', 'diagnostics.jsonl'].flatMap((file) =>
  fixture(file).trimEnd().split('\n').slice(1).map(JSON.parse));
const keyOf = (endpoint, params) => JSON.stringify([endpoint, Object.entries(params).sort()]);
const responses = new Map(rows.map((r) => [keyOf(r.endpoint, r.params), r]));

function replay(env = {}) {
  const calls = [];
  let used = 0;
  const geo = parseGeoConfig({
    NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_GEOAPIFY_KEY: 'offline-test-placeholder', NWEB_GEO_CACHE: 'memory', ...env,
  });
  const service = createGeoService({
    geo, log: () => {}, store: { geo: {
      usageGet: () => used,
      usageReserve: (_day, _provider, units, cap) => {
        if (used + units > cap) return { ok: false };
        used += units;
        return { ok: true };
      },
    } },
    fetch: async (input) => {
      const url = new URL(input);
      url.searchParams.delete('apiKey');
      const endpoint = url.origin + url.pathname;
      const params = Object.fromEntries(url.searchParams);
      const row = responses.get(keyOf(endpoint, params));
      calls.push({ endpoint, params, recorded: !!row });
      if (!row) throw new Error('Unrecorded request; network is disabled');
      return Response.json(row.body, { status: row.status });
    },
  });
  return { service, calls, used: () => used };
}

// API-visible count after parsing, deduping and sorting of the sanitized rows.
const expectedCounts = Array(20).fill(1);
const expectedNewFirst = new Map([[0, '例示珈琲 東京'], [1, '例示珈琲 銀座'], [10, '例示喫茶 京都']]);
const search = ({ service }, q) => service.query('search', { q, lang: 'zh' });

assert.equal(cases.length, 20, 'the sanitized replay keeps the 20-case entry point');

describe('日文查询（脱敏合成响应离线回放）', () => {
  for (const [i, [, q, , lng, lat]] of cases.entries()) {
    test(q, async () => {
      const run = replay();
      const out = await search(run, q);
      assert.equal(out.provider, 'geoapify');
      assert.equal(out.degraded, false);
      assert.equal(run.calls.length, 1);
      assert.equal(run.calls[0].recorded, true);
      assert.equal(run.used(), 4);
      assert.equal(out.items.length, expectedCounts[i]);
      if (expectedNewFirst.has(i)) {
        assert.equal(out.items[0].name, expectedNewFirst.get(i));
        assert.ok(distanceM(lat, lng, out.items[0].lat, out.items[0].lng) < 200, 'must be the intended shop');
      } else {
        assert.equal(run.calls[0].params.text, q);
      }
      assert.deepEqual(await search(run, q), out);
      assert.equal(run.calls.length, 1, 'cache hit spends no further credits');
    });
  }

  test('额度用完仍按原词回退 Photon（脱敏记录）', async () => {
    const run = replay({ NWEB_GEO_DAILY_CREDIT_CAP: '0' });
    const out = await search(run, 'フグレン');
    assert.deepEqual([out.provider, out.degraded, out.reason], ['osm', true, 'quota_exceeded']);
    assert.deepEqual(run.calls, [{ endpoint: 'https://photon.komoot.io/api', params: { q: 'フグレン', limit: '15' }, recorded: true }]);
    assert.equal(run.used(), 0);
  });

  test('手动选 OSM 不改写原词（无网络）', async () => {
    const run = replay({ NWEB_GEO_PROVIDER: 'osm' });
    const out = await search(run, 'フグレン');
    assert.deepEqual([out.provider, out.degraded], ['osm', false]);
    assert.equal(run.calls.length, 1);
    assert.equal(run.calls[0].params.q, 'フグレン');
    assert.equal(run.calls[0].recorded, true);
  });

  test('关闭回退时，额度用完不请求任何上游（无网络）', async () => {
    const run = replay({ NWEB_GEO_DAILY_CREDIT_CAP: '0', NWEB_GEO_FALLBACK: 'off' });
    const out = await search(run, 'フグレン');
    assert.deepEqual([out.provider, out.degraded, out.reason], [null, true, 'quota_exceeded']);
    assert.equal(run.calls.length, 0);
  });
});

