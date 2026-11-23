import test from 'node:test';
import assert from 'node:assert/strict';
import { setupImmich } from './immich-helpers.mjs';

const snapshot = async (f, b, path) => {
  const { res, buf } = await f.raw(b, path);
  return { status: res.status, headers: [...res.headers].map(([k,v]) => [k, k === 'date' ? '<date>' : v]), body: buf };
};

test('opening revision zero preserves complete responses on principal photo routes', async t => {
  const f = await setupImmich({ nwebOpts: { photoEdit: true } });
  t.after(() => f.teardown());
  await f.connect();
  const b = await f.bound('dad');
  const a = [...f.im.state.assets.values()].find(x => x.ownerId === f.fam.dad.id && x.visibility === 'timeline' && x.type === 'IMAGE' && !x.livePhotoVideoId);
  assert.ok(a);
  const paths = ['/api/photos', '/api/photos/timeline', `/api/photos/${a.id}`, `/api/photos/${a.id}/faces`, `/api/photos/${a.id}/ocr`, ...['thumb','preview','full','original'].map(s => `/api/photos/${a.id}/image?size=${s}&v=tag`)];
  f.nweb.config.photoEdit = false;
  f.nweb.reopen();
  const before = [];
  for (const path of paths) {
    const result = await snapshot(f,b,path);
    assert.equal(result.status, path.endsWith('/ocr') ? 404 : 200, path);
    before.push(result);
  }
  f.nweb.config.photoEdit = true;
  f.nweb.reopen();
  f.nweb.app.media.photoEdit.identities.ensure(f.im.url,f.fam.dad.id,a.id);
  for (let i=0; i<paths.length; i++) assert.deepEqual(await snapshot(f,b,paths[i]), before[i], paths[i]);
});

 test('ordinary Immich post image retains baseline cache when editing is enabled', async t => {
  const f = await setupImmich({ nwebOpts: { photoEdit: false } });
  t.after(() => f.teardown());
  await f.connect();
  const b = await f.bound('dad');
  const form = new FormData();
  form.set('visibility', 'workspace');
  form.set('libraryMedia', JSON.stringify([{ source: 'library', provider: 'immich', id: f.fam.dadPlain.id, type: 'photo' }]));
  const post = await b.req('POST', '/api/posts', { form });
  assert.equal(post.status, 201);
  const path = post.body.post.libraryMedia[0].thumbUrl;
  const before = await snapshot(f,b,path);
  assert.equal(before.status,200);
  f.nweb.config.photoEdit = true;
  f.nweb.reopen();
  assert.deepEqual(await snapshot(f,b,path), before);
 });
