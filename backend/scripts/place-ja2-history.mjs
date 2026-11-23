#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGeoConfig } from '../src/geo/config.mjs';
import { createGeoService } from '../src/geo/service.mjs';
import { parseGeoapify } from '../src/geo/providers/geoapify.mjs';
import { parsePhoton } from '../src/geo/providers/osm.mjs';
import { distanceM, finalize } from '../src/geo/util.mjs';

// Offline-only historical replay. The rows are synthetic and contain only the
// fields needed to exercise provider parsing, aliasing, merge, and ranking.
const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');
const load = (name) => readFileSync(join(fixtureDir, name), 'utf8');
const loadJsonl = (name) => load(name).trimEnd().split('\n').map(JSON.parse).filter((row) => row.i !== undefined);
const sourceCases = JSON.parse(load('place-ja-cases.json'));
const allRows = [...loadJsonl('place-ja-capture.jsonl'), ...loadJsonl('place-ja-diagnostics.jsonl')];
const rowKey = (row) => `${row.i}:${row.variant}:${row.params.text ?? row.params.q}`;
const rowsByKey = new Map(allRows.map((row) => [rowKey(row), row]));

const TARGET_RULES = Object.freeze(sourceCases.map(([, , identity]) => ({
  mode: 'exact', names: [identity], radiusM: 1_000,
})));
assert.equal(sourceCases.length, TARGET_RULES.length, 'synthetic target labels must cover every case');
const CASES = Object.freeze(sourceCases.map(([region, query, identity, lng, lat], index) => ({
  index, region, query, identity, lng, lat, match: TARGET_RULES[index],
})));

const CONTROL_STRATEGIES = Object.freeze(['baseline', 'jaJP', 'autocomplete', 'photon']);
const ALL_STRATEGIES = Object.freeze([...CONTROL_STRATEGIES, 'alias', 'search+photon', 'search+photon+alias', 'merged', 'merged+alias']);
const aliasTextByCase = new Map([[0, 'Fuglen Tokyo'], [1, 'カフェ・ド・ランブル'], [10, 'マドラグ 京都']]);

function capturedRow(index, variant, query = CASES[index].query) {
  const row = rowsByKey.get(`${index}:${variant}:${query}`);
  assert.ok(row, `missing synthetic fixture row: ${index}:${variant}:${query}`);
  return row;
}

function parsedRow(index, variant, query = CASES[index].query, displayQuery = query) {
  const row = capturedRow(index, variant, query);
  const items = variant === 'photon' ? parsePhoton(row.body, 'zh') : parseGeoapify(row.body, variant === 'baseline' ? 'zh' : 'ja');
  return finalize(items, { query: displayQuery, limit: 15 }).map((item) => ({ name: item.name, lng: item.lng, lat: item.lat }));
}

const baselineRows = CASES.map((testCase) => parsedRow(testCase.index, 'baseline'));
const photonRows = CASES.map((testCase) => parsedRow(testCase.index, 'photon'));
const historical = {
  baseline: baselineRows,
  jaJP: baselineRows,
  autocomplete: baselineRows,
  photon: photonRows,
  alias: CASES.map((testCase) => aliasTextByCase.has(testCase.index)
    ? parsedRow(testCase.index, 'alternate', aliasTextByCase.get(testCase.index), testCase.index === 10 ? '例示喫茶' : testCase.identity)
    : baselineRows[testCase.index]),
};

function isTarget(item, testCase) {
  const target = testCase.match;
  return distanceM(testCase.lat, testCase.lng, item.lat, item.lng) <= target.radiusM
    && target.names.includes(item.name);
}

function rowFor(strategy, index) {
  return strategy === 'alias' ? historical.alias[index] : historical[strategy]?.[index] ?? [];
}

function mergeRow(index, source) {
  const merged = [];
  for (const strategy of source) {
    for (const item of rowFor(strategy, index)) {
      const normalized = item.name.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
      const duplicate = merged.some((other) => other.name.normalize('NFKC').toLowerCase().replace(/\s+/g, '') === normalized
        && distanceM(other.lat, other.lng, item.lat, item.lng) <= 50);
      if (!duplicate) merged.push(item);
    }
  }
  return merged.slice(0, 15);
}

function resultsFor(strategy, index) {
  if (strategy === 'merged') return mergeRow(index, ['baseline', 'jaJP', 'autocomplete', 'photon']);
  if (strategy === 'merged+alias') return mergeRow(index, ['alias', 'jaJP', 'autocomplete', 'photon']);
  if (strategy === 'search+photon') return mergeRow(index, ['baseline', 'photon']);
  if (strategy === 'search+photon+alias') return mergeRow(index, ['alias', 'photon']);
  return rowFor(strategy, index);
}

function rankFor(strategy, index) {
  const rank = resultsFor(strategy, index).findIndex((item) => isTarget(item, CASES[index]));
  return rank === -1 ? null : rank + 1;
}

function metrics(strategy) {
  const ranks = CASES.map((_, index) => rankFor(strategy, index));
  const requestsPerCase = strategy.startsWith('merged') ? 4 : strategy.startsWith('search+photon') ? 2 : 1;
  return {
    strategy, cases: CASES.length,
    top1: ranks.filter((rank) => rank === 1).length,
    top15: ranks.filter((rank) => rank !== null).length,
    requestsPerCase, requestsTotal: CASES.length * requestsPerCase, ranks,
  };
}

async function runAliasRegressions() {
  const aliasRows = new Map([...aliasTextByCase.values()].map((text) => [
    text, allRows.find((row) => row.variant === 'alternate' && row.params.text === text),
  ]));
  for (const [text, row] of aliasRows) assert.ok(row, `missing synthetic alias row: ${text}`);
  const calls = [];
  let used = 0;
  const geo = parseGeoConfig({
    NWEB_GEO_PROVIDER: 'geoapify', NWEB_GEO_FALLBACK: 'off',
    NWEB_GEO_GEOAPIFY_KEY: 'offline-test-placeholder', NWEB_GEO_CACHE: 'memory',
    NWEB_GEO_DAILY_CREDIT_CAP: '3000',
  });
  const service = createGeoService({
    geo, log: () => {}, gates: { geoapify: { minIntervalMs: 0 }, geoapifyAll: { minIntervalMs: 0 } },
    store: {
      instanceSettings: { get: () => ({ value: true }) },
      geo: {
        usageGet: () => used,
        usageReserve: (_day, _provider, units, cap) => {
          if (used + units > cap) return { ok: false };
          used += units;
          return { ok: true };
        },
      },
    },
    fetch: async (input) => {
      const text = new URL(input).searchParams.get('text');
      calls.push(text);
      const row = aliasRows.get(text);
      if (!row) throw new Error(`Unrecorded synthetic request: ${text}`);
      return Response.json(row.body, { status: row.status });
    },
  });
  for (const [index, upstreamText] of aliasTextByCase) {
    const testCase = CASES[index];
    const out = await service.query('search', { q: testCase.query, lang: 'zh' });
    assert.equal(out.provider, 'geoapify');
    assert.equal(out.degraded, false);
    assert.equal(out.items.length, 1);
    assert.equal(out.items[0].name, testCase.identity);
    assert.equal(calls.at(-1), upstreamText);
  }
  assert.deepEqual(calls, [...aliasTextByCase.values()]);
  assert.equal(used, aliasTextByCase.size * 4);
  return aliasTextByCase.size;
}

function printReport(metricsList, regressions) {
  console.log('place-ja2 synthetic replay (offline, no network)');
  console.log(`alias regressions: ${regressions}/3; ${CASES.length} historical cases; fixed synthetic identity + coordinate rules.`);
  console.log('strategy                 top1       top15      requests/case  requests total');
  for (const item of metricsList) {
    console.log(`${item.strategy.padEnd(24)} ${String(item.top1 + '/' + item.cases).padEnd(10)} ${String(item.top15 + '/' + item.cases).padEnd(10)} ${String(item.requestsPerCase).padEnd(14)} ${item.requestsTotal}`);
  }
  for (const item of metricsList) console.log(`${item.strategy}: ranks=${JSON.stringify(item.ranks)}`);
}

async function main() {
  const regressions = await runAliasRegressions();
  const metricsList = ALL_STRATEGIES.map(metrics);
  assert.equal(regressions, 3);
  assert.equal(metricsList.every((item) => item.cases === 20), true);
  assert.equal(metricsList.find((item) => item.strategy === 'baseline').top15, 20);
  printReport(metricsList, regressions);
}

export { CASES, TARGET_RULES, historical, isTarget, resultsFor, metrics };

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
