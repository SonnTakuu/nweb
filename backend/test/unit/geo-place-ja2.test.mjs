import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGeoService } from '../../src/geo/service.mjs';
import { parseGeoConfig } from '../../src/geo/config.mjs';
import { cases, evaluateCase, lookup, chosen, summary } from '../../scripts/place-ja2-eval.mjs';

// Canary exposes sanitized candidates. Wrap only those public fields in the
// provider envelope for the service replay; this test never calls a provider.
const categories = {food:'catering.restaurant', cafe:'catering.cafe', shop:'commercial', bar:'catering.bar',
  station:'public_transport.train', transit:'public_transport', park:'leisure.park', sight:'heritage',
  worship:'religion', lodging:'accommodation', public:'office.government', other:''};
function asFeature(item) {
  return {
    place_id:item.id.slice('geoapify:'.length), lat:item.lat, lon:item.lng,
    name:item.name, city:item.address, country_code:'jp', category:categories[item.category],
    datasource:{raw:{name:item.names?.local ?? item.nameLocal, 'name:ja':item.names?.ja,
      'name:en':item.names?.en, 'name:zh':item.names?.zh}},
  };
}

function replay(c, cap='12') {
  let units=0;
  const calls=[], unknown=[];
  const geo=parseGeoConfig({NWEB_GEO_PROVIDER:'geoapify',NWEB_GEO_GEOAPIFY_KEY:'offline-placeholder',
    NWEB_GEO_CACHE:'memory',NWEB_GEO_DAILY_CREDIT_CAP:cap});
  const service=createGeoService({geo,log:()=>{},gates:{geoapify:{minIntervalMs:0},geoapifyAll:{minIntervalMs:0}},
    store:{geo:{usageGet:()=>units,usageReserve:(_day,_provider,cost,limit)=>{
      if(units+cost>limit)return {ok:false};
      units+=cost;return {ok:true};
    }}},
    fetch:async input=>{
      const u=new URL(input);
      const q=u.searchParams.get('text');
      const bias=u.searchParams.get('bias');
      const [lng,lat]=bias?bias.replace('proximity:','').split(',').map(Number):[null,null];
      const record=lookup({q,lang:u.searchParams.get('lang'),lat,lng});
      calls.push(q);
      if(u.origin!=='https://api.geoapify.com'||u.pathname!=='/v1/geocode/search'||record?.provider!=='geoapify'){
        unknown.push(q);throw Error('unrecorded request');
      }
      return Response.json({results:record.items.map(asFeature)});
    }});
  return {search:()=>service.query('search',c.params),calls,unknown,units:()=>units};
}

test('240 条合成 Canary 候选经 service 完整离线回放，冷查计费、重复查询命中缓存',async()=>{
  assert.equal(cases.length,240);
  for(const c of cases) {
    const expected=evaluateCase(c,chosen);
    const r=replay(c);
    const out=await r.search();
    assert.deepEqual(r.unknown,[],c.params.q);
    assert.deepEqual(out.items.map(i=>i.id),expected.items.map(i=>i.id),c.params.q);
    assert.equal(out.degraded,false,c.params.q);
    assert.equal(r.calls.length,expected.used.length,c.params.q);
    assert.equal(r.units(),4*r.calls.length,c.params.q);
    assert.deepEqual(await r.search(),out,c.params.q);
    assert.equal(r.calls.length,expected.used.length,c.params.q);
  }
});

test('完整词成功但剩余点数不足以放宽查询时，仍返回原候选', async () => {
  const c = cases.find(c => evaluateCase(c, chosen).used.length === 2);
  assert.ok(c);
  const limited = replay(c, '1');
  const out = await limited.search();
  assert.equal(out.provider, 'geoapify');
  assert.equal(out.degraded, false);
  assert.equal(limited.units(), 4);
  assert.equal(limited.calls.length, 1);
  assert.ok(out.items.length);
});

test('半角片假名和全角写法使用同一个实录请求与缓存键', async () => {
  const params = { q: 'ｷｯｻ ﾏﾄﾞﾗｸﾞ', lang: 'zh', lat: 34.986, lng: 135.758 };
  const run = replay({ params });
  assert.equal((await run.search()).items[0].name, '例示喫茶 京都');
  params.q = 'キッサ マドラグ';
  assert.equal((await run.search()).items[0].name, '例示喫茶 京都');
  assert.deepEqual(run.calls, ['マドラグ 京都']);
});

test('每种写法 60 条、每种业态 40 条；分店后缀和 query 放宽均纳入评估', () => {
  assert.equal(new Set(cases.map(c => c.params.q)).size, 240);
  for (const script of ['kanji', 'hiragana', 'katakana', 'romaji']) assert.equal(cases.filter(c => c.script === script).length, 60);
  for (const category of ['ramen', 'izakaya', 'cafe', 'bakery', 'hair', 'convenience']) assert.equal(cases.filter(c => c.venue.category === category).length, 40);
  const before = summary('baseline'), after = summary(chosen);
  assert.deepEqual([before.cases, before.top15 ?? before.hits, before.cold], [240, 120, 240]);
  assert.equal(after.cases, 240);
  assert.ok(after.hits > before.hits, 'kana widening should add matches');
  assert.ok(after.cold > before.cold, 'widening should be visible in cold-call count');
  assert.equal(after.consecutive, after.cold, 'synthetic query and term keys stay distinct');
  const branchCase = cases.find((c) => c.script === 'kanji');
  assert.equal(evaluateCase(branchCase, 'baseline').rank, 2, 'wrong sibling branch is not a hit');
  assert.equal(evaluateCase(branchCase, 'rank').rank, 1, 'branch-aware ranking promotes the requested branch');
  for (const c of cases) {
    const b = evaluateCase(c, 'baseline');
    const selected = evaluateCase(c, chosen);
    if (b.rank) assert.ok(selected.rank, c.params.q);
  }
});

