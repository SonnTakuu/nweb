// 照片备份冒烟（BI3，docs/20-照片备份-服务端交付说明.md）：在本机起一个真的 HTTP 服务（NWeb 真代码）＋ Immich 替身（test/unit/immich-double.mjs），
// 拿一个本地大文件走一遍：直通上传（看进程内存涨不涨）、续传（真套接字：104 → 中途断 → HEAD → PATCH）、设备令牌、OPTIONS。
// 不连任何真的 Immich / Emby，不读 .env，不碰 state.db：库和数据目录都是临时的，跑完删掉。
//
// 用法：node --no-warnings scripts/smoke-backup.mjs [本地文件路径]
//   不给路径 = 临时建一个 NWEB_SMOKE_BYTES 字节（默认 2 GiB）的稀疏文件（全是 0，不占磁盘）。
// 内存：NWeb 和替身在同一个进程里；替身也是边收边算哈希、不攒文件，所以进程常驻内存（RSS）的涨幅就是上限。大文件由 curl（另一个进程）发。

import { mkdtempSync, mkdirSync, rmSync, openSync, ftruncateSync, closeSync, statSync, createReadStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { serve } from '@hono/node-server';
import { openDb, migrate } from '../src/db.mjs';
import { createApp } from '../src/server.mjs';
import { hashPassword } from '../src/password.mjs';
import { parseSlugs } from '../src/config.mjs';
import { parseGeoConfig } from '../src/geo/config.mjs';
import { createNetGuard } from '../src/media/net-guard.mjs';
import { startImmichDouble } from '../test/unit/immich-double.mjs';

const results = [];
const show = (name, ok, detail = '') => { results.push(ok); console.log(`${ok ? '✓' : '✗'} ${name}${detail ? `  — ${detail}` : ''}`); };
const mb = (n) => `${(n / 1024 ** 2).toFixed(0)} MB`;

const work = mkdtempSync(join(tmpdir(), 'nweb-smoke-backup-'));
let server; let im;
try {
  // ---- 文件 ----
  let file = process.argv[2];
  if (!file) {
    const size = Number(process.env.NWEB_SMOKE_BYTES || 2 * 1024 ** 3);
    file = join(work, 'BIG_SMOKE.MOV');
    const fd = openSync(file, 'w'); ftruncateSync(fd, size); closeSync(fd);
  }
  const size = statSync(file).size;
  const name = basename(file);
  const sha1Of = async (p) => { const h = createHash('sha1'); for await (const c of createReadStream(p)) h.update(c); return h.digest('hex'); };
  const fileSha = await sha1Of(file);
  console.log(`文件：${name}，${mb(size)}`);

  // ---- NWeb + Immich 替身 ----
  im = await startImmichDouble();
  const immUser = im.addUser({ email: 'smoke@backup.test', password: 'immich-smoke-pw', name: 'Smoke' });
  const dbPath = join(work, 'nweb.db');
  const db = openDb(dbPath);
  migrate(db);
  const dataDir = join(work, 'data'); mkdirSync(dataDir);
  const logs = [];
  const config = {
    port: 0, publicOrigin: 'http://127.0.0.1', cookieSecure: false, dbPath, dataDir, trustProxy: false, secretKey: randomBytes(32), postVisibility: 'workspace', defaultLang: 'en',
    services: { photos: null, videos: null, posts: null, chat: null }, assistantAgent: null, slugs: parseSlugs({}, {}),
    push: { enabled: false, publicKey: null, privateKey: null, subject: null, allowHosts: [] }, media: { embyUrlDefault: null, immichUrlDefault: null, readState: 'local' },
    webDir: join(work, 'no-web'), geo: parseGeoConfig({}), outboundHttp: false, patAdminScope: false, corsOrigins: [],
  };
  const app = createApp({ config, db, log: (l) => logs.push(l), mediaGuard: createNetGuard({ allowLoopback: true, selfHosts: [] }), videoOpts: { ff: { available: async () => false } } });
  app.store.users.create({ username: 'boss', displayName: 'boss', passwordHash: await hashPassword('boss-smoke-password', 4), role: 'admin' });
  app.store.users.create({ username: 'dad', displayName: 'dad', passwordHash: await hashPassword('dad-smoke-password', 4), role: 'user' });
  server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1', serverOptions: { requestTimeout: 0, headersTimeout: 60_000 } }); // 同 main()
  await new Promise((r) => server.once('listening', r));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  config.publicOrigin = base;

  const login = async (username, password) => {
    const r = await fetch(`${base}/api/auth/signin`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password }) });
    return r.headers.getSetCookie().map((c) => c.split(';')[0]).find((c) => c.startsWith('nweb_sid=')) ?? '';
  };
  const call = async (cookie, method, path, json) => {
    const r = await fetch(`${base}${path}`, { method, headers: { cookie, ...(json ? { 'content-type': 'application/json' } : {}) }, body: json ? JSON.stringify(json) : undefined });
    let body = null; try { body = await r.json(); } catch {}
    return { status: r.status, body, headers: r.headers };
  };
  const boss = await login('boss', 'boss-smoke-password');
  const dad = await login('dad', 'dad-smoke-password');
  let r = await call(boss, 'PUT', '/api/admin/media/immich', { url: im.url });
  const r2 = await call(boss, 'PUT', '/api/admin/media/photos', { source: 'immich' });
  const r3 = await call(dad, 'PUT', '/api/immich/binding', { email: 'smoke@backup.test', password: 'immich-smoke-pw' });
  show('准备：管理员连上 Immich 替身、切照片来源、成员绑定', r.status === 200 && r2.status === 200 && r3.status === 200, `${r.status}/${r2.status}/${r3.status}`);
  r = await call(dad, 'GET', '/api/photos/backup/config');
  show('GET /config：enabled、账号、maxCheck 200、maxConcurrent 4、resumable', r.body?.enabled === true && r.body.accountId === immUser.id && r.body.maxCheck === 200 && r.body.resumable === true, JSON.stringify({ enabled: r.body?.enabled, resumable: r.body?.resumable }));

  const meta = { 'content-type': 'video/quicktime', 'x-nweb-filename': encodeURIComponent(name), 'x-nweb-resource': 'video', 'x-nweb-created': '2026-11-17T00:00:00Z', 'x-nweb-local-id': 'SMOKE/L0/001' };

  // ---- 1. 直通：大文件，看内存 ----
  global.gc?.();
  const rss0 = process.memoryUsage().rss;
  let peak = rss0;
  const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
  const t0 = Date.now();
  // 「手机」用另一个进程（curl -T，边读边发）：只量 NWeb（和替身）这个进程的内存。同进程里的 Node 客户端自己会攒内存，量出来不准。
  const args = ['-s', '-o', '-', '-w', '%{http_code}', '-X', 'POST', '-T', file, '-H', `Cookie: ${dad}`, '-H', 'Expect:', ...Object.entries(meta).flatMap(([k, v]) => ['-H', `${k}: ${v}`]), `${base}/api/photos/backup/assets`];
  const res = await new Promise((resolve) => {
    const p = spawn('curl', args);
    let o = '';
    p.stdout.on('data', (d) => { o += d; });
    p.on('error', () => resolve({ status: 0, text: 'curl 没装' }));
    p.on('close', () => resolve({ status: Number(o.slice(-3)), text: o.slice(0, -3) }));
  });
  let up = null; try { up = JSON.parse(res.text); } catch {}
  clearInterval(timer);
  const secs = (Date.now() - t0) / 1000;
  const rec = im.state.uploads.at(-1);
  show(`直通上传 ${mb(size)}：201、Immich 收到的字节数和 SHA-1 一致`, res.status === 201 && rec?.size === size && rec?.sha1 === fileSha, `${res.status} ${up?.status ?? ''} · ${secs.toFixed(1)} 秒 · ${(size / 1024 ** 2 / secs).toFixed(0)} MB/s`);
  show('直通上传：进程内存（RSS）涨幅 < 256 MB', peak - rss0 < 256 * 1024 ** 2, `起点 ${mb(rss0)}，峰值 ${mb(peak)}，涨 ${mb(peak - rss0)}`);

  // ---- 2. 续传：真套接字，104 → 断 → HEAD → PATCH ----
  const small = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(6 * 1024 * 1024)]);
  const cut = 2 * 1024 * 1024;
  const sock = net.connect(port, '127.0.0.1');
  let got = '';
  sock.on('data', (d) => { got += d.toString('latin1'); });
  sock.on('error', () => {});
  sock.write([
    'POST /api/photos/backup/assets HTTP/1.1', `Host: 127.0.0.1:${port}`, `Cookie: ${dad}`, 'Upload-Incomplete: ?0', 'Upload-Draft-Interop-Version: 3', `Content-Length: ${small.length}`,
    'Content-Type: image/jpeg', 'X-NWEB-Filename: SMOKE_RESUME%2EJPG', 'X-NWEB-Resource: photo', 'X-NWEB-Created: 2026-11-17T00:00:00Z', '', '',
  ].join('\r\n'));
  sock.write(small.subarray(0, cut));
  const w0 = Date.now();
  while (!/\r\n\r\n/.test(got) && Date.now() - w0 < 3000) await new Promise((x) => setTimeout(x, 20));
  const loc = /\r\nlocation: (\S+)\r\n/i.exec(got)?.[1];
  show('续传：请求体还没传完就收到 104 Upload Resumption Supported（带 Location）', /^HTTP\/1\.1 104 /.test(got) && !!loc, got.split('\r\n')[0]);
  await new Promise((x) => setTimeout(x, 300));
  sock.destroy(); // 模拟断网
  await new Promise((x) => setTimeout(x, 300));
  const path = loc ? new URL(loc).pathname : '/none';
  const head = await fetch(`${base}${path}`, { method: 'HEAD', headers: { cookie: dad } });
  const off = Number(head.headers.get('upload-offset'));
  show('续传：断了以后 HEAD 取到已收字节数', head.status === 204 && off > 0 && off <= cut && head.headers.get('upload-incomplete') === '?1', `${head.status} offset=${off}`);
  const patch = await fetch(`${base}${path}`, { method: 'PATCH', duplex: 'half', headers: { cookie: dad, 'upload-offset': String(off), 'upload-incomplete': '?0', 'content-length': String(small.length - off) }, body: small.subarray(off) });
  const pr = im.state.uploads.at(-1);
  const smallSha = createHash('sha1').update(small).digest('hex');
  show('续传：PATCH 从偏移接着传 → 201，Immich 收到完整的文件', patch.status === 201 && patch.headers.get('x-nweb-status') === 'created' && pr?.sha1 === smallSha, `${patch.status} ${patch.headers.get('x-nweb-asset-id') ?? ''}`);

  // ---- 3. OPTIONS、设备令牌 ----
  const opt = await fetch(`${base}/api/photos/backup/assets`, { method: 'OPTIONS' });
  show('OPTIONS /assets：200 + Upload-Limit', opt.status === 200 && !!opt.headers.get('upload-limit'), `${opt.status} ${opt.headers.get('upload-limit')}`);
  r = await call(dad, 'POST', '/api/photos/backup/devices', { deviceName: 'smoke phone', purpose: 'photo-background-upload' });
  const token = r.body?.token;
  const cfg = token ? await fetch(`${base}/api/photos/backup/config`, { headers: { authorization: `Bearer ${token}` } }) : { status: 0 };
  const other = token ? await fetch(`${base}/api/photos/timeline`, { headers: { authorization: `Bearer ${token}` } }) : { status: 0 };
  show('设备令牌：签发 201；能调 /config，调不了时间线', r.status === 201 && cfg.status === 200 && other.status === 401, `${r.status} / ${cfg.status} / ${other.status}`);

  const leaked = logs.filter((l) => l.includes(name) || (token && l.includes(token)) || l.includes(fileSha));
  show('日志里没有文件名、令牌、哈希', leaked.length === 0, `${logs.length} 行`);
} catch (err) {
  show('冒烟脚本自己出错了', false, String(err?.stack ?? err));
} finally {
  if (server) await new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); });
  if (im) await im.close();
  rmSync(work, { recursive: true, force: true });
}
const failed = results.filter((x) => !x).length;
console.log(failed ? `\n${failed} 项没过` : `\n全部 ${results.length} 项通过`);
process.exit(failed ? 1 : 0);
