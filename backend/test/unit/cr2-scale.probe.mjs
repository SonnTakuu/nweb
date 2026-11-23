// CR2 probe: upstream request cost of ordinary reads after N phone-backed photos (switch on).
import {randomUUID} from 'node:crypto';
import {fixture} from './phone-sync-fixture.mjs';
const N = Number(process.argv[2] ?? 150);
const f = await fixture();
try {
  for (let i = 0; i < N; i++) await f.bind(randomUUID());
  const im = f.t.im;
  const measure = async (label, who, path) => {
    im.resetRequests?.() ?? (im.state.requests.length = 0);
    const t0 = Date.now();
    const r = await who.req('GET', path);
    const ms = Date.now() - t0;
    const reqs = im.state.requests;
    const assetGets = reqs.filter(q => q.method === 'GET' && /^\/assets\/[^/]+$/.test(q.path)).length;
    console.log(JSON.stringify({label, status: r.status, total: r.body?.total ?? r.body?.count ?? r.body?.items?.length, upstreamRequests: reqs.length, assetGets, ms}));
  };
  const tl = await f.b.req('GET', '/api/photos/timeline');
  const key = tl.body.buckets?.[0]?.key;
  await measure('dad timeline summary', f.b, '/api/photos/timeline');
  await measure('dad timeline bucket', f.b, `/api/photos/timeline/${key}`);
  await measure('dad search filename', f.b, '/api/photos/search?q=synthetic');
  const mom = await f.t.bound('mom');
  await measure('mom (no phone sync) timeline summary', mom, '/api/photos/timeline');
} finally { await f.t.teardown(); }
