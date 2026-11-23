import test from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

async function fixture(t) {
  const f = await setupImmich(); t.after(() => f.teardown());
  await f.connect();
  const b = await f.bound('dad');
  await f.grantFamilyLibrary();
  return { ...f, b };
}

const root = '/api/photos';
test('archive moves own asset between buckets while retaining search and skips partner', async t => {
  const { b, fam } = await fixture(t);
  const id = fam.dadArchived.id;
  const month = '/2026-09-01';
  const get = path => b.req('GET', root + path);
  assert.equal((await get('/archive')).status, 200);
  assert.deepEqual((await get('/archive' + month)).body.items.map(a => [a.id, a.visibility]), [[id, 'archive']]);
  assert.equal((await b.req('PUT', `${root}/${id}/archive`, { json: { archived:false } })).status, 200);
  assert.ok((await get('/timeline' + month)).body.items.some(a => a.id === id));
  const partner = fam.momA.id;
  const batch = await b.req('PUT', root + '/batch', { json: { ids:[id,partner], archived:true } });
  assert.deepEqual(batch.body, { updated:[id], skipped:[{id:partner,reason:'not_owner'}] });
  assert.ok(!(await get('/timeline' + month)).body.items.some(a => a.id === id));
  const search = await b.req('POST', root + '/search', {json:{mode:'filename',filters:{partners:false}}});
  assert.ok(search.body.items.some(a => a.id === id));
});

test('stack lifecycle: primary first, member lookup, swap and dissolve', async t => {
  const { b, fam, im } = await fixture(t);
  const make = () => im.addAsset(fam.dad, { fileCreatedAt:'2026-01-12T00:00:00.000Z' }).id;
  const ids = [make(), make()];
  const create = await b.req('POST', root + '/stacks', {json:{ids}});
  assert.equal(create.status,201);
  const {stack} = create.body;
  assert.equal(stack.primaryId, ids[0]);
  assert.equal(stack.count, 2);
  assert.equal((await b.req('GET', `${root}/${ids[1]}/stack`)).body.stack.id,stack.id);
  const swapped = await b.req('PATCH', `${root}/stacks/${stack.id}`, {json:{primaryId:ids[1]}});
  assert.equal(swapped.body.stack.primaryId, ids[1]);
  const bucket = await b.req('GET', root + '/timeline/2026-01-01');
  assert.deepEqual(bucket.body.items.filter(a=>ids.includes(a.id)).map(a=>[a.id,a.stack.count]),[[ids[1],2]]);
  assert.equal((await b.req('DELETE', `${root}/stacks/${stack.id}`)).status,200);
  assert.deepEqual((await b.req('GET', `${root}/${ids[1]}/stack`)).body, {stack:null});
});

test('places deduplicate cities and respect partner inclusion', async t => {
  const {b,fam,im} = await fixture(t);
  for (const owner of [fam.dad,fam.dad,fam.mom]) im.addAsset(owner, { city:owner === fam.dad ? 'OwnCity' : 'PartnerCity' });
  const p = root + '/search/places?partners=';
  const mine = await b.req('GET',p+'0');
  assert.equal(mine.status,200);
  assert.equal(mine.body.items.filter(a=>a.city==='OwnCity').length,1);
  assert.equal(mine.body.items.some(a=>a.city==='PartnerCity'),false);
  assert.equal((await b.req('GET',p+'1')).body.items.some(a=>a.city==='PartnerCity'),true);
});

test('people row sorts by name presence first and distinct visible photo count second', async t => {
  const {b,fam,im} = await fixture(t);
  const busy = im.addPerson(fam.dad,{name:'Zed',assets:[fam.dadGps,fam.dadPlain,fam.dadLocked]});
  const named = im.addPerson(fam.dad,{name:'Amy',assets:[fam.dadFav]});
  const unnamed = im.addPerson(fam.dad,{assets:[fam.dadGps,fam.dadPlain,fam.dadFav]});
  im.addPerson(fam.dad,{name:'Hidden',isHidden:true,assets:[fam.dadFav]});
  im.addPerson(fam.dad,{name:'No visible asset',assets:[fam.dadLocked]});
  im.addPerson(fam.mom,{name:'Private label',assets:[fam.momA]});
  const result = await b.req('GET',root+'/search/people?limit=5&partners=0');
  assert.equal(result.status,200);
  assert.deepEqual(result.body.items.map(p=>[p.id,p.name,p.count]), [[busy.id,'Zed',2],[named.id,'Amy',1],[unnamed.id,null,3]]);
});

test('stack create preflights partner and duplicate members without mutating', async t => {
  const {b,fam,im} = await fixture(t);
  const post = ids => b.req('POST',root+'/stacks',{json:{ids}});
  assert.equal((await post([fam.dadGps.id,fam.momA.id])).body.error.code,'not_owner');
  assert.equal((await post([fam.dadGps.id,fam.dadGps.id])).status,400);
  assert.equal(im.state.requests.some(r=>r.method==='POST' && r.path==='/stacks'),false);
});

test('photo feature flags are per member on both config routes', async t => {
  const {b,login} = await fixture(t);
  const kid = await login('kid');
  for (const path of ['/api/config','/api/media/config']) {
    const row = (await b.req('GET',path)).body.photos.features;
    for (const k of ['archive','archiveWrite','stacks','stacksWrite','searchPeople','searchPlaces']) {
      assert.equal(row[k],true,k);
      assert.equal((await kid.req('GET',path)).body.photos.features[k],false,k);
    }
  }
});
