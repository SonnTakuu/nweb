import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { finalize, normalizeQuery } from '../src/geo/util.mjs';
import { japaneseSearchAlias, japaneseShopTerm, rankJapaneseBranch, isKanaPhrase,
  japaneseRetryTerm, localBrand, localShopCandidate } from '../src/geo/japanese-search.mjs';
import { matchesVenue } from './place-ja2-match.mjs';
import { CASES as historicCases, isTarget } from './place-ja2-history.mjs';

const root = new URL('../test/fixtures/place-ja2/', import.meta.url);
const read = name => readFileSync(new URL(name, root), 'utf8');
const key = ({ q, lang, lat, lng }) => JSON.stringify([q, lang, lat == null ? null : Number(lat), lng == null ? null : Number(lng)]);
const bank = new Map(read('canary.jsonl').trim().split('\n').map(JSON.parse).filter((row) => row.params)
  .map((row) => [key(row.params), row]));
export const lookup = params => bank.get(key(params));
export const chosen = 'mixedKana';
export const modes = ['baseline', 'rank', 'kana', 'brandFirst', 'emptyBrand', 'weakBrand', 'weakKana', 'localKana', chosen];
const centers = JSON.parse(read('city-bias.json'));
export const cases = JSON.parse(read('venues.json')).flatMap(venue => Object.entries(venue.queries).map(([script, q]) => {
  const [lat, lng] = centers[venue.city];
  return { venue, script, params: { q, lang: 'zh', lat, lng } };
}));

function alternateQuery(mode, { q, lat, lng }, items) {
  if (mode === chosen) return japaneseRetryTerm(q, lat, lng, items);
  const term = japaneseShopTerm(q, lat, lng);
  switch (mode) {
    case 'kana':
      if (items.length || !isKanaPhrase(q)) return null;
      return /[ぁ-ゖ]/u.test(q) ? q.replace(/[ぁ-ゖ]/gu, c => String.fromCharCode(c.charCodeAt(0) + 96))
        : q.replace(/[ァ-ヶ]/gu, c => String.fromCharCode(c.charCodeAt(0) - 96));
    case 'emptyBrand': return !items.length ? term : null;
    case 'weakBrand': return term && !items.some(item => localBrand(item, term)) ? term : null;
    case 'weakKana': return term && isKanaPhrase(q) && !items.some(item => localBrand(item, term)) ? term : null;
    case 'localKana': return term && isKanaPhrase(q) && !items.some(item => localShopCandidate(item, term)) ? term : null;
    default: return null;
  }
}

export function evaluateCase({ venue, params }, mode) {
  const { q, lat, lng } = params;
  const used = [];
  function fetchRecorded(query) {
    const row = lookup({ ...params, q: query });
    if (!row) throw Error('Missing captured query ' + JSON.stringify({ ...params, q: query }));
    used.push(row);
    return row;
  }
  const firstTerm = mode === 'brandFirst' && isKanaPhrase(q) ? japaneseShopTerm(q, lat, lng) : null;
  const alias = mode === 'baseline' ? null : japaneseSearchAlias(q);
  const row = fetchRecorded(alias?.text ?? firstTerm ?? q);
  let items = row.items;
  if (mode !== 'baseline' && row.provider === 'geoapify') {
    if (alias) items = finalize(items, { query: alias.prefer ?? q, lat, lng, limit: 15 });
    const term = !alias && alternateQuery(mode, params, items);
    if (term && term !== q) {
      const more = fetchRecorded(term);
      if (more.provider === 'geoapify') {
        const extra = mode === 'kana' ? more.items : more.items.filter(item => localShopCandidate(item, term));
        items = finalize([...items, ...extra], { lat, lng, query: q, limit: 30 });
      }
    }
    items = rankJapaneseBranch(items, q).slice(0, 15);
  }
  const index = items.findIndex(item => matchesVenue(venue, item));
  return { rank: index < 0 ? null : index + 1, items, used };
}

export function summary(mode) {
  let top1 = 0, hits = 0, cold = 0;
  const groups = {}, unique = new Set();
  for (const c of cases) {
    const result = evaluateCase(c, mode);
    const group = groups[c.script] ??= { queries: 0, hits: 0, first: 0 };
    group.queries++;
    if (result.rank) { hits++; group.hits++; }
    if (result.rank === 1) { top1++; group.first++; }
    cold += result.used.length;
    for (const {params} of result.used) unique.add(key({ ...params, q: normalizeQuery(params.q) }));
  }
  return { cases: cases.length, top1, hits, cold, consecutive: unique.size, groups };
}

export function compareLanguagesAndBias() {
  // The sanitized corpus intentionally has one language-neutral response per
  // query. Keep the control entry point, while making the fixture limitation
  // explicit instead of inventing provider-language records.
  return ['zh', 'ja', 'zh-bias'].map(mode => {
    const rows = cases.filter((c) => c.script === 'kanji').map((c) => {
      const row = lookup(c.params);
      if (!row) throw Error('Missing synthetic control ' + c.params.q);
      const rank = evaluateCase(c, 'baseline').rank;
      return { rank: rank ?? 0, calls: 1 };
    });
    return { mode, n: rows.length, top1: rows.filter(r => r.rank === 1).length, hits: rows.filter(r => r.rank).length,
      upstream: rows.reduce((sum, r) => sum + r.calls, 0) };
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--rows')) {
    for (const c of cases) {
      const results = modes.map(mode => { const r = evaluateCase(c, mode); return [mode, { rank: r.rank, calls: r.used.length }]; });
      console.log(JSON.stringify({ venue: c.venue.name, ...c.params, script: c.script, ...Object.fromEntries(results) }));
    }
  } else {
    for (const mode of modes) console.log(mode, JSON.stringify(summary(mode)));
    console.log('Canary controls', compareLanguagesAndBias());
  }
}
