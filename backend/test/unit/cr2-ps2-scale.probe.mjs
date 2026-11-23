// CR2 probe on PS2: read cost with N phone photos of which P are edited pairs (switch on), caches cleared.
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';
const N = Number(process.argv[2] ?? 200), P = Number(process.argv[3] ?? 20);
const f = await fixture();
try {
  for (let i = 0; i < N; i++) { const l = randomUUID(); await f.upload(l); if (i < P) await f.upload(l, 'current'); }
  const im = f.t.im, svc = f.t.nweb.app.media.immich;
  const mom = await f.t.bound('mom');
  const tl = await f.b.req('GET', '/api/photos/timeline');
  const months = tl.body.buckets.length;
  const measure = async (label, who, path) => {
    svc.clearCaches(); im.state.requests.length = 0;
    const r = await who.req('GET', path);
    console.log(JSON.stringify({label, status: r.status, total: r.body?.total, upstream: im.state.requests.length, assetGets: im.state.requests.filter(q => q.method === 'GET' && /^\/assets\/[^/]+$/.test(q.path)).length}));
  };
  console.log(JSON.stringify({photos: N, pairs: P, monthsInTimeline: months}));
  await measure('dad timeline summary (cold)', f.b, '/api/photos/timeline');
  await measure('mom timeline summary (cold)', mom, '/api/photos/timeline');
  await measure('dad one month (cold)', f.b, `/api/photos/timeline/${tl.body.buckets[0].key}`);
} finally { await f.t.teardown(); }
