// 视频推荐的耗时测量（R1）：合成影库（默认 5000 部电影，带 TMDB 风格元数据）+ 3 个成员（各 300 条观看记录），
// NWeb（真代码）↔ Emby 替身（本机 HTTP）。量：冷启动（要从 Emby 拉目录）、热（目录已缓存，重算画像和打分）、离线片单。
// 用法：node --no-warnings scripts/reco-bench.mjs [电影数]
import { startEmbyDouble } from '../test/unit/emby-double.mjs';
import { seedSyntheticLibrary } from '../test/unit/reco-fixtures.mjs';
import { makeNweb, browser } from '../test/unit/helpers.mjs';
import { createNetGuard } from '../src/media/net-guard.mjs';

const N = Number(process.argv[2] ?? 5000);
const clock = Date.now();
const emby = await startEmbyDouble();
seedSyntheticLibrary(emby, { movies: N, now: clock });
emby.addUser({ name: 'embyadmin', pw: 'p', admin: true });
const names = ['m1', 'm2', 'm3'];
for (const n of names) emby.addUser({ name: n, pw: `pw-${n}`, libs: ['lib-movies'] });
const nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' }, mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] }), now: () => clock });
await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
const boss = browser(nweb);
await boss.req('POST', '/api/auth/signin', { json: { username: 'boss', password: 'boss-password-1' } });
await boss.req('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'p' } });
await boss.req('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-movies' }] } });
const users = [];
let x = 3;
const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
for (const n of names) {
  const u = await nweb.addUser({ username: n, password: `nweb-${n}-password` });
  const b = browser(nweb);
  await b.req('POST', '/api/auth/signin', { json: { username: n, password: `nweb-${n}-password` } });
  await b.req('PUT', '/api/emby/binding', { json: { username: n, password: `pw-${n}` } });
  for (let i = 0; i < 300; i++) {
    const id = `sm-${Math.floor(rnd() * N)}`;
    nweb.app.reco._store.addEvent({ userId: u.id, itemId: id, kind: 'movie', source: 'nweb', startedAt: clock - Math.floor(rnd() * 365) * 86400_000 - i, watchedSec: 5000, durationSec: 6000, completion: rnd(), ended: false, hour: Math.floor(rnd() * 24), dow: 1, device: 'large' });
    emby.ud(`eu-${n}`, id).Played = rnd() > 0.3;
  }
  users.push({ u, b });
}
const ms = async (fn) => { const t = performance.now(); const r = await fn(); return [Math.round(performance.now() - t), r]; };
const out = [];
for (const { u, b } of users) {
  const v = nweb.app.media.viewer(u.id);
  const [cold, r1] = await ms(() => nweb.app.reco.recommend(v, { surface: 'home', fresh: true }));
  const [warm] = await ms(() => nweb.app.reco.recommend(v, { surface: 'now', fresh: true }));
  const [cached] = await ms(() => b.req('GET', '/api/videos/reco?surface=home'));
  const [off] = await ms(() => nweb.app.reco.offline(v, { budgetMb: 20000 }));
  out.push({ user: u.username, coldMs: cold, warmMs: warm, cachedHttpMs: cached, offlineMs: off, items: r1.items.length });
}
console.log(JSON.stringify({ movies: N, eventsPerMember: 300, results: out, embyRequests: emby.state.requests.length }, null, 1));
nweb.app.hub.stop();
nweb.cleanup();
await emby.close();
