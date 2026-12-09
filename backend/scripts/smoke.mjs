#!/usr/bin/env node
// 冒烟脚本（手动跑）：在临时目录里起一个真的 NWeb 进程（node src/server.mjs，全新空库），
// 用 HTTP 走一遍「引导 → 登录 → 加用户 → 新用户登录 → 发动态带图 → 另一用户看到 → 收藏 → 置顶 → 归档 → 删除」，
// 再走「健康检查 → 静态首页 → 管理员连 Emby（脚本内起的替身）并选库 → /api/media/config → 照片时间线 → 视频首页 →
// 标一个库为 public 后匿名只读访问 → 离线重置密码（scripts/reset-password.mjs 的核心函数）后旧会话失效」，
// 第二批再走「两个用户互相评论、回应、@ → 按标签筛选 → 取缩略图（含匿名） → 看收件箱 → 管理员改表情列表后生效 → 删除动态后一切清理干净」，
// 定位再走「附近 → 搜索 → 发带位置的动态 → 另一用户看到地名 → 隐藏坐标后他人拿不到坐标 → 去掉位置」（地点上游是脚本内起的替身，
// NWEB_GEO_OVERPASS_URL / NWEB_GEO_PHOTON_URL 指向它，绝不请求公共实例），
// 聊天再走「两人单聊互发文字与图片 → 已读 → 群聊 → 发语音并标已听 → 系统发通知卡片并回复 → 助手往返 → SSE 收到全部事件」，
// 第二轮加「人 / Agent 两块列表、虚拟单聊、资料页建群、多个助手会话、使用权限、参考适配器经 Agent 通道往返」（smoke-chat.mjs），
// 0.6.2 加「语音自动转文字（脚本内起的 OpenAI 兼容转写替身）、失败后手动重试、超长跳过」，打印每步结果。
// 用法：npm run smoke（或 node scripts/smoke.mjs）。不需要任何外部服务，跑完删掉临时目录。
// Emby 替身（test/unit/emby-double.mjs）监听在本机的非回环地址上：NWeb 进程用的是默认地址守卫，会拒绝 127.0.0.1。

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { createServer as createHttpServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { writeFileSync, mkdirSync } from 'node:fs';
import { startEmbyDouble, seedLibrary } from '../test/unit/emby-double.mjs';
import { startGeoDouble } from '../test/unit/geo-double.mjs';
import { openExistingDb, resetPassword } from '../src/recovery.mjs';
import { loadSharp } from '../src/imaging.mjs';
import { DatabaseSync } from 'node:sqlite';
import { chatSmoke } from './smoke-chat.mjs';
import { batch4Smoke } from './smoke-batch4.mjs';
import { batch6Smoke } from './smoke-batch6.mjs';
import { immichSmoke } from './smoke-immich.mjs';
import { recoSmoke } from './smoke-reco.mjs';
import { workSmoke } from './smoke-work.mjs';
import { INSTANCE_FIELDS } from '../src/instance-schema.mjs';
const INSTANCE_FIELDS_COUNT = INSTANCE_FIELDS.length;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGE_VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;

const freePort = () => new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// 语音转文字服务的替身（0.6.2，05 §23.7）：OpenAI 兼容的 POST /v1/audio/transcriptions，multipart（file、model），Bearer 令牌。
// 监听在本机的非回环地址上（NWeb 的出站守卫拒绝 127.0.0.1）。mode：ok = 回 {text, language}；deny = 401。
function startSttDouble({ host, token }) {
  const st = { mode: 'ok', requests: [] };
  const server = createHttpServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = Buffer.concat(chunks);
    const boundary = /boundary=([^;]+)/.exec(req.headers['content-type'] ?? '')?.[1];
    const text = body.toString('latin1');
    const field = (name) => new RegExp(`name="${name}"\\r\\n\\r\\n([^\\r]*)`).exec(text)?.[1] ?? null;
    const fileType = /name="file"; filename="[^"]+"\r\nContent-Type: ([^\r]+)/.exec(text)?.[1] ?? null;
    const fileStart = text.indexOf('\r\n\r\n', text.indexOf('name="file"')) + 4;
    const fileLen = boundary ? text.indexOf(`\r\n--${boundary}--`) - fileStart : -1;
    st.requests.push({ path: req.url, auth: req.headers.authorization === `Bearer ${token}`, model: field('model'), format: field('response_format'), fileType, fileLen });
    if (req.url !== '/v1/audio/transcriptions' || req.headers.authorization !== `Bearer ${token}` || st.mode === 'deny') { res.writeHead(401); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: `听到了 ${fileLen} 字节的语音`, language: 'chinese', duration: 2.4 }));
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve({
    st, url: `http://${host}:${server.address().port}/v1`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  })));
}

// 1×1 的 PNG
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

function client(base) {
  let cookie = '';
  const req = async function req(method, path, { json, form, headers = {} } = {}) {
    const h = { ...headers };
    if (cookie) h.cookie = cookie;
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(base + path, { method, headers: h, body });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      if (pair.startsWith('nweb_sid=')) cookie = pair === 'nweb_sid=' ? '' : pair;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    let data = null;
    try { data = JSON.parse(buf.toString()); } catch {}
    return { status: res.status, body: data, bytes: buf, headers: res.headers };
  };
  req.cookie = () => cookie; // 聊天的 SSE 要自己带 Cookie 开 fetch
  return req;
}

let step = 0;
let failed = false;
function show(title, ok, detail) {
  step++;
  if (!ok) failed = true;
  console.log(`${String(step).padStart(2)}. ${ok ? 'OK  ' : 'FAIL'} ${title}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'nweb-smoke-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir);
  const webDir = join(dir, 'web');
  mkdirSync(webDir);
  const INDEX = '<!doctype html><title>NWeb smoke</title><script>/* inline */</script>';
  writeFileSync(join(webDir, 'index.html'), INDEX);
  // Emby 替身：本机第一个非回环 IPv4（私网 / 文档地址都能过地址守卫）。
  const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)?.address;
  if (!lan) throw new Error('本机没有非回环的 IPv4 地址，Emby 替身没法起（NWeb 的地址守卫会拒绝 127.0.0.1）');
  const emby = await startEmbyDouble({ host: lan });
  const geoUp = await startGeoDouble();
  const sttToken = randomBytes(24).toString('base64url');
  const stt = await startSttDouble({ host: lan, token: sttToken });
  seedLibrary(emby);
  // 刷图用：照片库里再放 150 张照片（够三种模式各几套不重复）。
  emby.addItem({ Id: 'f-bulk', Name: 'bulk', Type: 'Folder', IsFolder: true, ParentId: 'lib-photos', ImageTags: {} });
  for (let i = 0; i < 150; i++) emby.addItem({ Id: `b${i}`, Name: `B${i}.JPG`, Type: 'Photo', MediaType: 'Photo', ParentId: 'f-bulk', Width: 3000, Height: 4000 });
  emby.addUser({ name: 'embyadmin', pw: 'emby-admin-smoke-pw', admin: true });
  emby.addUser({ name: 'carol-emby', pw: 'emby-carol-smoke-pw', libs: ['lib-photos', 'lib-movies', 'lib-tv', 'lib-mixed', 'lib-home2'] });
  const port = await freePort();
  const env = {
    PATH: process.env.PATH,
    NWEB_PORT: String(port), NWEB_PUBLIC_ORIGIN: `http://127.0.0.1:${port}`, NWEB_DB_PATH: join(dir, 'nweb.db'), NWEB_DATA_DIR: dataDir,
    NWEB_SECRET_KEY: randomBytes(32).toString('base64'), NWEB_WEB_DIR: webDir,
    NWEB_SVC_VIDEOS: 'en:Cinema|zh:影院|ja:シアター',
    NWEB_GEO_OVERPASS_URL: `${geoUp.base}/api/interpreter`, NWEB_GEO_PHOTON_URL: geoUp.base, NWEB_GEO_CONTACT: 'contact@example.invalid',
    // 聊天（scripts/smoke-chat.mjs）：助手走 Agent 通道（参考适配器 scripts/agent-echo-client.mjs 连进来），入站通知接口开着
    NWEB_ASSISTANT_BRIDGE: 'channel', NWEB_ASSISTANT_AGENT: 'sora', NWEB_AGENT_TOKEN: randomBytes(24).toString('base64url'),
    NWEB_NOTIFY_TOKEN: randomBytes(24).toString('base64url'),
    // 语音转文字（0.6.2）：替身在本机的非回环地址上；超过 30 秒的语音不自动转
    NWEB_STT_URL: stt.url, NWEB_STT_TOKEN: sttToken, NWEB_STT_MAX_SECONDS: '30',
    // 第四批：webhook 接收端和假身份提供方都是脚本内的 http 服务（没有证书）
    NWEB_OUTBOUND_HTTP: 'on',
    // 0.6.14：聊天里的「项目」（scripts/smoke-work.mjs）：第二个 bot pm 和看板连接器各一个随机令牌；使用名单默认没有人
    NWEB_PM_AGENT: 'pm', NWEB_PM_AGENT_TOKEN: randomBytes(24).toString('base64url'), NWEB_WORK_CONNECTOR_TOKEN: randomBytes(24).toString('base64url'),
  };
  const proc = spawn(process.execPath, ['--no-warnings', 'src/server.mjs'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  const logs = [];
  proc.stdout.on('data', (d) => logs.push(...String(d).trim().split('\n')));
  proc.stderr.on('data', (d) => logs.push(...String(d).trim().split('\n')));
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    console.log(`NWeb 已在 ${base} 启动（临时库 ${env.NWEB_DB_PATH}）\n`);
    const admin = client(base);
    const carol = client(base);
    const anon = client(base);

    let r = await anon('GET', '/api/config');
    show('空库：/api/config 提示需要引导', r.body?.needsSetup === true, `needsSetup=${r.body?.needsSetup}`);

    r = await admin('POST', '/api/setup', { json: { username: 'admin', displayName: '管理员', password: 'admin-pass-123', lang: 'zh' } });
    show('引导页创建首个管理员并直接登录', r.status === 201 && r.body.user.isAdmin, `${r.status} ${JSON.stringify(r.body?.user)}`);
    r = await anon('POST', '/api/setup', { json: { username: 'again', displayName: 'x', password: 'again-pass-1' } });
    show('再次引导被拒绝', r.status === 409, `${r.status} ${r.body?.error?.code}`);

    await admin('POST', '/api/auth/signout');
    r = await admin('POST', '/api/auth/signin', { json: { username: 'admin', password: 'admin-pass-123' } });
    show('管理员用密码登录', r.status === 200, `${r.status} lang=${r.body?.user?.lang}`);

    r = await admin('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: 'carol', displayName: '卡罗尔', password: 'carol-pass-123', lang: 'ja' } });
    show('管理员添加用户 carol', r.status === 201, `${r.status} ${JSON.stringify(r.body?.user)}`);

    r = await carol('POST', '/api/auth/signin', { json: { username: 'carol', password: 'carol-pass-123' } });
    show('新用户 carol 登录', r.status === 200, `${r.status} lang=${r.body?.user?.lang}`);

    const form = new FormData();
    form.set('content', '周末去爬山 #家/出游\n- [ ] 带水');
    form.set('visibility', 'workspace');
    form.append('files', new File([PNG], 'mountain.png', { type: 'image/png' }));
    r = await carol('POST', '/api/posts', { form });
    const p = r.body?.post;
    show('carol 发一条带图的动态', r.status === 201 && p?.attachments?.length === 1, `${r.status} id=${p?.id} tags=${JSON.stringify(p?.tags)} property=${JSON.stringify(p?.property)}`);
    const files = existsSync(join(dataDir, 'assets')) ? readdirSync(join(dataDir, 'assets')) : [];
    show('图片落在 NWEB_DATA_DIR/assets/', files.length === 1, files.join(', '));

    r = await admin('GET', '/api/posts');
    const seen = r.body?.items?.find((x) => x.id === p?.id);
    show('管理员在动态列表里看到 carol 的动态', Boolean(seen), `作者=${seen?.author?.displayName} 可见范围=${seen?.visibility}`);
    r = await admin('GET', seen?.attachments?.[0]?.url ?? '/x');
    show('管理员能取到图片（字节一致）', r.status === 200 && r.bytes.equals(PNG), `${r.status} ${r.headers.get('content-type')} ${r.bytes.length} 字节`);
    r = await admin('GET', seen?.attachments?.[0]?.url ?? '/x', { headers: { range: 'bytes=0-7' } });
    show('图片支持 Range', r.status === 206, `${r.status} ${r.headers.get('content-range')}`);
    r = await anon('GET', `/api/public/posts/${p?.id}`);
    show('未登录访问 workspace 动态 → 404', r.status === 404, String(r.status));

    r = await admin('PUT', `/api/posts/${p?.id}/fav`, { json: { fav: true } });
    show('管理员收藏', r.status === 200 && r.body?.fav === true, JSON.stringify(r.body));
    r = await admin('GET', '/api/posts?tab=fav');
    show('收藏页里有这条', r.body?.items?.[0]?.id === p?.id, `${r.body?.items?.length} 条`);
    r = await carol('GET', '/api/posts?tab=fav');
    show('收藏是私人的：carol 的收藏页是空的', r.body?.items?.length === 0, `${r.body?.items?.length} 条`);

    r = await carol('PUT', `/api/posts/${p?.id}/pin`, { json: { pinned: true } });
    show('作者置顶', r.status === 200 && r.body?.post?.pinned === true, `pinned=${r.body?.post?.pinned}`);

    r = await carol('PUT', `/api/posts/${p?.id}/archive`, { json: { archived: true } });
    show('作者归档', r.status === 200 && r.body?.post?.archived === true, `archived=${r.body?.post?.archived}`);
    r = await carol('GET', '/api/posts?tab=archived');
    show('归档页（只列自己的）里有这条', r.body?.items?.[0]?.id === p?.id, `${r.body?.items?.length} 条`);
    r = await admin('GET', '/api/posts');
    show('归档后不在主列表里', !r.body?.items?.some((x) => x.id === p?.id), `${r.body?.items?.length} 条`);

    r = await carol('DELETE', `/api/posts/${p?.id}`);
    show('作者删除', r.status === 200, JSON.stringify(r.body));
    r = await admin('GET', `/api/posts/${p?.id}`);
    const left = existsSync(join(dataDir, 'assets')) ? readdirSync(join(dataDir, 'assets')) : [];
    show('删除后取不到，附件文件也删了', r.status === 404 && left.length === 0, `${r.status}，剩余文件 ${left.length} 个`);
    r = await admin('GET', '/api/posts?tab=fav');
    show('收藏页里也没有了', r.body?.items?.length === 0, `${r.body?.items?.length} 条`);

    const leaked = logs.filter((l) => /admin-pass-123|carol-pass-123|nweb_sid=/.test(l));
    show('服务日志里没有密码和会话 Cookie', leaked.length === 0, `${logs.length} 行日志`);

    // ---- 合并与部署补充 ----
    r = await anon('GET', '/api/health');
    show(`/api/health 不需登录，只有 ok/version/dbOk/needsSetup；版本 ${PACKAGE_VERSION}`, r.status === 200 && JSON.stringify(Object.keys(r.body ?? {}).sort()) === '["dbOk","needsSetup","ok","version"]' && r.body.dbOk === true && r.body.needsSetup === false && r.body.version === PACKAGE_VERSION, JSON.stringify(r.body));

    let page = await fetch(`${base}/`);
    let html = await page.text();
    const deep = await fetch(`${base}/cinema/library/lib-movies`);
    show('静态首页能取到；路径模式的深层路径回到 index.html', page.status === 200 && html === INDEX && (await deep.text()) === INDEX,
      `${page.status} ${page.headers.get('content-type')} cache=${page.headers.get('cache-control')} nosniff=${page.headers.get('x-content-type-options')}`);
    r = await anon('GET', '/api/config');
    show('/api/config：服务带 slug，routing=path', r.body?.services?.videos?.slug === 'cinema' && r.body?.routing === 'path', JSON.stringify(r.body?.services?.videos));

    r = await admin('PUT', '/api/admin/media/emby', { json: { url: emby.url, username: 'embyadmin', password: 'emby-admin-smoke-pw' } });
    show('管理员连通 Emby（替身）', r.status === 200 && r.body?.emby?.connected === true, `${r.status} ${r.body?.emby?.serverName} ${r.body?.emby?.version}`);
    r = await admin('GET', '/api/admin/media/emby/libraries');
    const libTypes = (r.body?.items ?? []).map((l) => `${l.name}:${l.type}`).join(' ');
    const p1 = await admin('PUT', '/api/admin/media/photos', { json: { libraryId: 'lib-photos' } });
    const v1 = await admin('PUT', '/api/admin/media/videos', { json: { libraries: ['lib-tv', 'lib-movies', 'lib-home2'] } });
    show('列库并选库（照片 1 个，视频 3 个）', r.status === 200 && p1.status === 200 && v1.status === 200 && v1.body?.videos?.libraries?.length === 3, libTypes);

    r = await carol('PUT', '/api/emby/binding', { json: { username: 'carol-emby', password: 'emby-carol-smoke-pw' } });
    show('carol 绑定自己的 Emby 账号', r.status === 200 && r.body?.bound === true, JSON.stringify(r.body));
    r = await carol('GET', '/api/media/config');
    const cfg = r.body;
    const cfgOk = r.status === 200 && cfg?.photos?.enabled === true && cfg?.canBrowse === true && cfg?.bound === true
      && cfg?.videos?.libraries?.map((l) => l.id).join(',') === 'lib-tv,lib-movies,lib-home2';
    show('/api/media/config 形状', cfgOk, JSON.stringify(cfg));

    r = await carol('GET', '/api/photos?limit=3');
    const kinds = (r.body?.items ?? []).map((x) => `${x.id}:${x.kind}${x.kind === 'video' ? `(${x.duration}s)` : ''}`);
    show('照片时间线取一页（含视频条目）', r.status === 200 && r.body.items.length === 3 && r.body.items.some((x) => x.kind === 'video') && typeof r.body.nextCursor === 'string', kinds.join(' '));

    // ---- 刷图（套图）----
    for (let i = 0; i < 12; i++) emby.ud('eu-carol-emby', `b${i}`).IsFavorite = true;
    const setsMark = emby.state.requests.length;
    r = await carol('GET', '/api/sets');
    const rows = r.body?.modes ?? [];
    const firstOf = (mode) => rows.find((m) => m.mode === mode)?.sets?.[0];
    show('刷图书架：惊喜、随机、混合各生成一套（40 张），智能降级为随机', r.status === 200 && ['surprise', 'random', 'mixed'].every((m) => firstOf(m)?.total === 40)
      && rows.find((m) => m.mode === 'smart')?.available === true && rows.find((m) => m.mode === 'smart')?.degraded === true,
    rows.map((m) => `${m.mode}:${m.available ? `${m.degraded ? 'degraded/' : ''}${m.sets.map((s) => `${s.state}/${s.total}`).join(',')}` : m.reason}`).join(' '));
    const sid = firstOf('surprise')?.id;
    const sd = await carol('GET', `/api/sets/${sid}`);
    const favN = sd.body?.items?.filter((x) => x.fav).length;
    show('惊喜套详情：40 张照片、收藏 ≤ 10、其余未读、带路径和文件名', sd.status === 200 && sd.body.items.length === 40 && favN <= 10
      && sd.body.items.every((x) => x.kind === 'photo' && x.fileName && x.path !== undefined) && sd.body.items.filter((x) => !x.fav && !x.read).length >= 30,
      `收藏 ${favN} 张，例：${sd.body?.items?.[0]?.path}`);
    for (let i = 0; i < 20; i++) await carol('PUT', `/api/photos/${sd.body.items[i].id}/read`, { json: { read: true } });
    r = await carol('PUT', `/api/sets/${sid}`, { json: { pos: 19 } });
    const back = await carol('PUT', `/api/sets/${sid}`, { json: { pos: 3 } });
    show('读到一半：阅读中，pos 不回退', r.body?.state === 'reading' && back.body?.pos === 19, `state=${r.body?.state} pos=${back.body?.pos}`);
    r = await carol('PUT', `/api/sets/${sid}`, { json: { state: 'done' } });
    const setAfter = await carol('GET', `/api/sets/${sid}`);
    show('标记为已读完：剩下没读的全部标已读', r.status === 200 && r.body?.state === 'done' && setAfter.body?.items?.every((x) => x.read || x.fav),
      `本次标了 ${r.body?.markedRead} 张`);
    await new Promise((res) => setTimeout(res, 500));
    r = await carol('GET', '/api/sets');
    await new Promise((res) => setTimeout(res, 500));
    r = await carol('GET', '/api/sets');
    const sRow = r.body?.modes?.find((m) => m.mode === 'surprise')?.sets ?? [];
    const itemsCalls = emby.state.requests.slice(setsMark).filter((q) => /^\/Users\/[^/]+\/Items$/.test(q.path));
    show('书架补货：惊喜一行又有 3 套未开始，已完成的在行尾；所有列表请求都带 Limit（≤100）、不计数',
      sRow.filter((s) => s.state === 'new').length === 3 && sRow.at(-1)?.id === sid && itemsCalls.every((q) => q.query.Limit && Number(q.query.Limit) <= 100 && q.query.EnableTotalRecordCount === 'false'),
      `惊喜行 ${sRow.map((s) => s.state).join(',')}；对 Emby 的列表请求 ${itemsCalls.length} 次`);

    r = await carol('GET', '/api/videos/home');
    const cols = (r.body?.latest ?? []).map((l) => `${l.libraryName}[${l.type}]×${l.items.length}`);
    show('视频首页按库分栏（layout=rows，按管理员顺序）', r.status === 200 && r.body.layout === 'rows' && r.body.latest.map((l) => l.libraryId).join(',') === 'lib-tv,lib-movies,lib-home2', cols.join(' | '));

    // ---- 播放会话上报（0.6.1：/Sessions/Playing 这组，Emby 控制台的「正在播放」靠它）----
    const pbMark = emby.state.playback.length;
    await carol('GET', '/api/photos/v-root1/stream', { headers: { range: 'bytes=0-9' } });
    const directSid = emby.state.requests.findLast((q) => q.path === '/Videos/v-root1/stream')?.query?.PlaySessionId;
    r = await carol('POST', '/api/photos/v-root1/progress', { json: { positionSec: 2, paused: false, playMethod: 'direct' } });
    const dStart = emby.state.playback[pbMark];
    show('照片库视频直通：上报 /Sessions/Playing，PlayMethod=DirectPlay，PlaySessionId 与取流一致',
      r.status === 200 && r.body?.recorded === true && dStart?.path === '/Sessions/Playing' && dStart?.body?.PlayMethod === 'DirectPlay'
        && !!directSid && dStart?.body?.PlaySessionId === directSid && /DeviceId="([^"]*)"/.exec(dStart?.auth ?? '')?.[1] === dStart?.deviceId,
      `${r.status} ${JSON.stringify(r.body)} ${dStart?.path} ${JSON.stringify(dStart?.body)}`);
    await carol('GET', '/api/videos/item/m-1/hls/master.m3u8');
    const encBefore = emby.state.stoppedEncodings ?? 0;
    r = await carol('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 30, paused: true } });
    const pEnd = await carol('POST', '/api/videos/item/m-1/progress', { json: { positionSec: 31, ended: true } });
    const hlsCalls = emby.state.playback.slice(pbMark).filter((p) => p.itemId === 'm-1');
    show('视频 HLS：开始 / 进度 / 结束都走会话接口，PlayMethod=Transcode、PlaySessionId 来自 PlaybackInfo，结束时停转码',
      r.body?.recorded === true && pEnd.body?.recorded === true && hlsCalls.map((p) => p.kind).join(',') === 'start,progress,stop'
        && hlsCalls[0].body.PlayMethod === 'Transcode' && hlsCalls.every((p) => p.body.PlaySessionId === 'ps-1') && hlsCalls[1].body.EventName === 'TimeUpdate'
        && (emby.state.stoppedEncodings ?? 0) === encBefore + 1,
      hlsCalls.map((p) => `${p.path} ${p.body.PlayMethod ?? '-'} ${p.body.PlaySessionId}`).join(' | '));
    emby.state.failPlayback = true;
    r = await carol('POST', '/api/videos/item/m-2/progress', { json: { positionSec: 1 } });
    emby.state.failPlayback = false;
    show('Emby 上报出错不影响播放：200 {recorded:false}，日志一行不含令牌', r.status === 200 && r.body?.recorded === false
      && logs.some((l) => /播放上报失败/.test(l)), `${r.status} ${JSON.stringify(r.body)}`);

    // ---- 免登录只读（按库 public）----
    r = await admin('PUT', '/api/admin/media/videos', { json: { libraries: [{ id: 'lib-tv', public: false }, { id: 'lib-movies', public: false }, { id: 'lib-home2', public: true }] } });
    const pubCfg = await anon('GET', '/api/config');
    show('管理员把 VLOG 库标为 public；/api/config 的 publicMedia', r.status === 200 && pubCfg.body?.publicMedia?.videos === true && pubCfg.body?.publicMedia?.photos === false,
      JSON.stringify(pubCfg.body?.publicMedia));
    r = await anon('GET', '/api/public/videos/home');
    show('匿名：视频首页只有 1 个 public 库 → layout=single，没有继续观看', r.status === 200 && r.body?.layout === 'single' && r.body?.library?.id === 'lib-home2' && r.body?.resume?.length === 0,
      `${r.status} layout=${r.body?.layout} 库=${r.body?.library?.name} 条目=${(r.body?.items ?? []).map((x) => `${x.id}:${x.kind}`).join(',')}`);
    const pubImg = await anon('GET', '/api/public/videos/item/h-video/image/Primary');
    const privImg = await anon('GET', '/api/public/videos/item/m-1/image/Primary');
    const privPhoto = await anon('GET', '/api/public/photos');
    show('匿名：public 库的图片能取，非 public 库的条目 404，照片库没标 public → 404', pubImg.status === 200 && privImg.status === 404 && privPhoto.status === 404,
      `public 图 ${pubImg.status}，非 public 图 ${privImg.status}，照片 ${privPhoto.status} ${privPhoto.body?.error?.code}`);
    const w1 = await anon('POST', '/api/public/videos/item/h-video/progress', { json: { positionSec: 3 } });
    const w2 = await anon('PUT', '/api/public/videos/item/h-video/fav', { json: { fav: true } });
    const viaLogin = await carol('GET', '/api/public/videos/home');
    show('匿名没有写接口；已登录的人走公开入口 → emby_not_bound', w1.status === 404 && w2.status === 404 && viaLogin.status === 403 && viaLogin.body?.error?.code === 'emby_not_bound',
      `进度 ${w1.status}，收藏 ${w2.status}，登录用户走公开入口 ${viaLogin.status} ${viaLogin.body?.error?.code}`);

    const before = await admin('GET', '/api/auth/me');
    const rdb = openExistingDb(env.NWEB_DB_PATH);
    let rr;
    try { rr = await resetPassword(rdb, 'admin', 'recovered-pass-456', { promote: true }); } finally { rdb.close(); }
    const after = await admin('GET', '/api/auth/me');
    const oldPw = await anon('POST', '/api/auth/signin', { json: { username: 'admin', password: 'admin-pass-123' } });
    const fresh = client(base);
    const newPw = await fresh('POST', '/api/auth/signin', { json: { username: 'admin', password: 'recovered-pass-456' } });
    show('reset-password 核心函数：旧会话失效、旧密码不行、新密码能登录', before.status === 200 && after.status === 401 && oldPw.status === 401 && newPw.status === 200 && newPw.body?.user?.isAdmin === true,
      `会话失效 ${rr?.sessionsRemoved} 个；之前 /me=${before.status}，之后 /me=${after.status}；旧密码 ${oldPw.status}，新密码 ${newPw.status}`);

    const secretWords = [...emby.state.secrets, 'recovered-pass-456'];
    const leaked2 = logs.filter((l) => secretWords.some((x) => l.includes(x)) || /nweb_sid=/.test(l));
    show('服务日志里没有 Emby 令牌 / 密码、新密码', leaked2.length === 0, `${logs.length} 行日志`);

    // ---- 第二批：reaction、评论、@、标签、缩略图、收件箱、实例设置 ----
    const boss = fresh; // 管理员（重置密码后重新登录的那个会话）
    const sharp = await loadSharp();
    const photo = sharp
      ? await sharp({ create: { width: 1600, height: 1200, channels: 3, background: { r: 30, g: 120, b: 200 } } }).jpeg()
        .withExif({ IFD0: { Copyright: 'smoke' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '34/1 41/1 0/1' } }).withMetadata({ orientation: 6 }).toBuffer()
      : PNG;
    const f2 = new FormData();
    f2.set('content', '例示市的晚霞 #家/出游 @carol 你看');
    f2.set('visibility', 'public');
    f2.append('files', new File([photo], 'sunset.jpg', { type: sharp ? 'image/jpeg' : 'image/png' }));
    r = await boss('POST', '/api/posts', { form: f2 });
    const bp = r.body?.post;
    const att = bp?.attachments?.[0];
    show('管理员发一条公开动态（带 EXIF + GPS 的照片，@carol）', r.status === 201 && Boolean(att), `${r.status} id=${bp?.id} 附件 ${att?.width}×${att?.height} sharp=${Boolean(sharp)}`);
    const f3 = new FormData();
    f3.set('content', '我也拍了一张');
    f3.set('visibility', 'workspace');
    r = await carol('POST', '/api/posts', { form: f3 });
    const cp = r.body?.post;

    const fc = new FormData();
    fc.set('content', '好看！@admin 下次叫上我');
    r = await carol('POST', `/api/posts/${bp?.id}/comments`, { form: fc });
    const c1 = r.body?.comment;
    const fc2 = new FormData();
    fc2.set('content', '@carol 你的也不错');
    const r2 = await boss('POST', `/api/posts/${cp?.id}/comments`, { form: fc2 });
    show('两个用户互相评论', r.status === 201 && r2.status === 201 && c1?.postId === bp?.id, `carol→管理员 ${r.status}，管理员→carol ${r2.status}`);

    const rx1 = await carol('PUT', `/api/posts/${bp?.id}/reactions`, { json: { type: '🎉', reacted: true } });
    const rx2 = await boss('PUT', `/api/posts/${c1?.id}/reactions`, { json: { type: '❤️', reacted: true } });
    const rx3 = await carol('PUT', `/api/posts/${bp?.id}/reactions`, { json: { type: '🎉', reacted: true } });
    show('回应动态和评论（重复点幂等）', rx1.status === 200 && rx2.status === 200 && JSON.stringify(rx3.body?.reactions) === '[{"type":"🎉","count":1,"mine":true}]', JSON.stringify(rx3.body?.reactions));

    r = await carol('GET', '/api/posts');
    const seenBp = r.body?.items?.find((x) => x.id === bp?.id);
    const listedComment = r.body?.items?.some((x) => x.id === c1?.id);
    show('列表里的动态带 reaction 摘要和评论数；评论不进主列表', JSON.stringify(seenBp?.comments) === '{"count":1,"more":false}' && seenBp?.reactions?.length === 1 && !listedComment,
      `comments=${JSON.stringify(seenBp?.comments)} reactions=${JSON.stringify(seenBp?.reactions)}`);
    r = await anon('GET', `/api/public/posts/${bp?.id}/comments`);
    show('匿名能读公开动态的评论', r.status === 200 && r.body?.items?.[0]?.id === c1?.id, `${r.status} ${r.body?.items?.length} 条`);
    // 0.4.0：评论从最新开始翻（order=desc，游标往更旧的翻）
    const fc3 = new FormData();
    fc3.set('content', '第二条评论');
    const c2 = (await boss('POST', `/api/posts/${bp?.id}/comments`, { form: fc3 })).body?.comment;
    const d1 = await carol('GET', `/api/posts/${bp?.id}/comments?order=desc&limit=1`);
    const d2 = await carol('GET', `/api/posts/${bp?.id}/comments?order=desc&limit=1&cursor=${d1.body?.nextCursor}`);
    const pd = await anon('GET', `/api/public/posts/${bp?.id}/comments?order=desc`);
    show('评论 order=desc：新的在前，游标翻到更旧的；公开接口同样（0.4.0）', d1.body?.items?.[0]?.id === c2?.id && d2.body?.items?.[0]?.id === c1?.id && d2.body?.nextCursor === null
      && pd.body?.items?.map((x) => x.id).join() === [c2?.id, c1?.id].join(), `第一页 ${d1.body?.items?.[0]?.content}，第二页 ${d2.body?.items?.[0]?.content}`);
    await boss('DELETE', `/api/posts/${bp?.id}/comments/${c2?.id}`);

    r = await carol('GET', `/api/posts?tag=${encodeURIComponent('家')}`);
    const tags = await carol('GET', '/api/posts/tags');
    show('按标签筛选（层级：家 命中 家/出游）；标签页', r.body?.items?.length === 1 && r.body.items[0].id === bp?.id && tags.body?.items?.some((t) => t.tag === '家/出游'),
      `筛选 ${r.body?.items?.length} 条；标签 ${JSON.stringify(tags.body?.items?.map((t) => `${t.tag}×${t.count}`))}`);

    const orig = await carol('GET', att?.url ?? '/x');
    let origMeta = null;
    if (sharp && orig.status === 200) origMeta = await sharp(orig.bytes).metadata();
    show('上传的原图一字节不改（EXIF、GPS、方向都保留）；宽高按显示方向给出', orig.status === 200 && orig.bytes.equals(Buffer.from(photo))
      && (!sharp || (origMeta?.exif && origMeta.orientation === 6 && origMeta.width === 1600 && origMeta.height === 1200 && att?.width === 1200 && att?.height === 1600)),
      sharp ? `原图 ${origMeta?.width}×${origMeta?.height} 方向 ${origMeta?.orientation} exif=${Boolean(origMeta?.exif)}；显示宽高 ${att?.width}×${att?.height}` : 'sharp 不可用，只比字节');
    const t1 = await carol('GET', att?.thumbnailUrl ?? '/x');
    const t2 = await anon('GET', `/api/public/att/${att?.id}?thumbnail=true`);
    let tMeta = null;
    if (sharp && t1.status === 200) tMeta = await sharp(t1.bytes).metadata();
    show('取缩略图：登录生成、匿名命中缓存；按方向转正、最长边 600、无元数据', t1.status === 200 && t2.status === 200
      && (!sharp || (t1.headers.get('x-nweb-thumbnail') === 'generated' && t2.headers.get('x-nweb-thumbnail') === 'hit' && tMeta?.width === 450 && tMeta?.height === 600 && !tMeta?.exif && !tMeta?.orientation)),
      `${t1.headers.get('x-nweb-thumbnail')} / ${t2.headers.get('x-nweb-thumbnail')} ${t1.headers.get('content-type')} ${tMeta?.width}×${tMeta?.height} ${t1.bytes.length} 字节`);

    const inboxBoss = await boss('GET', '/api/inbox');
    const inboxCarol = await carol('GET', '/api/inbox');
    const unread = await carol('GET', '/api/inbox/unread');
    show('收件箱：管理员收到评论通知，carol 收到 @ 和评论通知', inboxBoss.body?.items?.[0]?.type === 'comment' && inboxBoss.body.items[0].commentId === c1?.id
      && inboxCarol.body?.items?.length === 2 && unread.body?.count === 2,
      `管理员 ${JSON.stringify(inboxBoss.body?.items?.map((n) => n.type))}，carol ${JSON.stringify(inboxCarol.body?.items?.map((n) => n.type))} 未读 ${JSON.stringify(unread.body)}`);
    r = await carol('POST', '/api/inbox/read-all');
    const unread2 = await carol('GET', '/api/inbox/unread');
    show('全部标为已读', r.body?.updated === 2 && unread2.body?.count === 0, JSON.stringify(unread2.body));

    r = await boss('PUT', '/api/admin/instance/memo', { json: { reactions: ['👍', '🔥', '🍜'] } });
    const cfg2 = await anon('GET', '/api/config');
    const oldEmoji = await carol('PUT', `/api/posts/${bp?.id}/reactions`, { json: { type: '😄', reacted: true } });
    const newEmoji = await carol('PUT', `/api/posts/${bp?.id}/reactions`, { json: { type: '🍜', reacted: true } });
    show('管理员改表情列表后立即生效（/api/config、回应校验）', r.status === 200 && JSON.stringify(cfg2.body?.posts?.reactions) === '["👍","🔥","🍜"]'
      && oldEmoji.body?.error?.code === 'bad_reaction' && newEmoji.status === 200, `config=${JSON.stringify(cfg2.body?.posts?.reactions)} 旧表情 ${oldEmoji.body?.error?.code} 新表情 ${newEmoji.status}`);

    const thumbDir = join(dataDir, '.thumbnail_cache');
    const thumbsBefore = existsSync(thumbDir) ? readdirSync(thumbDir).length : 0;
    r = await boss('DELETE', `/api/posts/${bp?.id}`);
    const gone = await carol('GET', `/api/posts/${c1?.id}`);
    const inboxAfter = await boss('GET', '/api/inbox');
    const ro = new DatabaseSync(env.NWEB_DB_PATH, { readOnly: true });
    let leftover;
    try {
      const n = (sql) => ro.prepare(sql).get().n;
      leftover = {
        comments: n(`SELECT count(*) AS n FROM memo_relation WHERE related_memo_id NOT IN (SELECT id FROM memo) OR memo_id NOT IN (SELECT id FROM memo)`),
        reactions: n(`SELECT count(*) AS n FROM reaction WHERE content_id NOT IN (SELECT 'memos/' || uid FROM memo)`),
        attachments: n(`SELECT count(*) AS n FROM attachment WHERE memo_id IS NOT NULL AND memo_id NOT IN (SELECT id FROM memo)`),
        inbox: n(`SELECT count(*) AS n FROM inbox WHERE receiver_id = 1`),
      };
    } finally { ro.close(); }
    const thumbsAfter = existsSync(thumbDir) ? readdirSync(thumbDir).length : 0;
    const assetsLeft = readdirSync(join(dataDir, 'assets'));
    show('删除动态后评论、关系、reaction、附件（文件和缩略图）、相关通知全部清理', r.status === 200 && gone.status === 404 && inboxAfter.body?.items?.length === 0
      && Object.values(leftover).every((x) => x === 0) && thumbsAfter === Math.max(0, thumbsBefore - 1) && assetsLeft.length === 0,
      `评论详情 ${gone.status}；残留 ${JSON.stringify(leftover)}；缩略图 ${thumbsBefore}→${thumbsAfter}；附件文件剩 ${assetsLeft.length} 个`);

    // ---- 定位（06-定位.md）----
    const here = 'lat=34.70251&lng=135.49595';
    r = await carol('GET', `/api/geo/nearby?${here}&radius=300&lang=ja`);
    const near = r.body?.items ?? [];
    const opBody = decodeURIComponent((geoUp.calls.find((x) => x.url.pathname === '/api/interpreter')?.body ?? '').replace(/\+/g, ' '));
    show('定位：附近地标（假 Overpass；坐标截到网格再发、按精确坐标排序、带 UA）', r.status === 200 && near.length === 4 && near[0].category === 'cafe' && !r.body.degraded
      && opBody.includes('34.703,135.496') && !opBody.includes('34.70251') && geoUp.calls[0]?.headers['user-agent']?.includes('contact@example.invalid'),
      `${r.status} ${near.map((x) => `${x.name}(${x.distance}m)`).join('、')}`);
    r = await carol('GET', `/api/geo/search?q=${encodeURIComponent('例示カフェ')}&${here}&lang=ja`);
    show('定位：搜索（假 Photon，前缀命中、就近）', r.status === 200 && r.body?.items?.[0]?.id === 'osm:node/1004', `${r.status} ${r.body?.items?.map((x) => x.name).join('、')}`);
    const station = near.find((x) => x.category === 'station');
    const fl = new FormData();
    fl.set('content', '在车站等你');
    fl.set('visibility', 'public');
    fl.set('location', JSON.stringify({ placeholder: station?.name, latitude: station?.lat, longitude: station?.lng, source: station?.source, sourceId: station?.id, category: station?.category, address: station?.address }));
    r = await carol('POST', '/api/posts', { form: fl });
    const lp = r.body?.post;
    show('定位：发带位置的动态', r.status === 201 && lp?.location?.placeholder === '例示駅' && lp.location.latitude === station?.lat, `${r.status} ${JSON.stringify(lp?.location)}`);
    r = await boss('GET', `/api/posts/${lp?.id}`);
    const pub1 = await anon('GET', `/api/public/posts/${lp?.id}`);
    show('定位：另一用户和匿名访客看到地名和坐标', r.body?.post?.location?.placeholder === '例示駅' && r.body.post.location.latitude === station?.lat
      && pub1.body?.post?.location?.placeholder === '例示駅', `管理员 ${JSON.stringify(r.body?.post?.location)}；匿名 ${pub1.body?.post?.location?.placeholder}`);
    r = await carol('PATCH', `/api/posts/${lp?.id}`, { json: { location: { ...JSON.parse(fl.get('location')), hideCoords: true } } });
    const other = await boss('GET', `/api/posts/${lp?.id}`);
    const pub2 = await anon('GET', `/api/public/posts/${lp?.id}`);
    show('定位：隐藏坐标后他人（含管理员、匿名）拿不到坐标，作者自己还看得到', r.body?.post?.location?.latitude === station?.lat && other.body?.post?.location?.latitude === null
      && other.body.post.location.coordsHidden === true && pub2.body?.post?.location?.longitude === null && other.body.post.location.placeholder === '例示駅',
      `作者 ${r.body?.post?.location?.latitude}；管理员 ${other.body?.post?.location?.latitude}；匿名 ${pub2.body?.post?.location?.longitude}`);
    r = await carol('PATCH', `/api/posts/${lp?.id}`, { json: { location: null } });
    const ro2 = new DatabaseSync(env.NWEB_DB_PATH, { readOnly: true });
    let locRows;
    let payload;
    try {
      locRows = ro2.prepare('SELECT count(*) AS n FROM nweb_memo_location').get().n;
      payload = ro2.prepare('SELECT payload FROM memo WHERE uid = ?').get(lp?.id)?.payload;
    } finally { ro2.close(); }
    const leak = logs.some((l) => l.includes('34.70251') || l.includes('135.49595') || l.includes('例示カフェ'));
    show('定位：去掉位置（payload 和附表都清掉）；日志里没有坐标和搜索词', r.status === 200 && r.body?.post?.location === null && locRows === 0 && !payload?.includes('location') && !leak,
      `${r.status} 附表 ${locRows} 行 payload=${payload} 日志泄露=${leak}`);

    // ---- 外部图片代理（0.4.0）：冒烟不出网，只验证开关和地址守卫 ----
    r = await anon('GET', '/api/config');
    const blockedOf = async (who, u) => { const x = await who('GET', `/api/posts/img?u=${encodeURIComponent(u)}`); return `${x.status}/${x.body?.error?.code}`; };
    const anonImg = await blockedOf(anon, 'https://example.com/x.png');
    const pb = [await blockedOf(carol, 'https://127.0.0.1/x.png'), await blockedOf(carol, 'https://10.0.0.1/x.png'), await blockedOf(carol, 'http://example.com/x.png'),
      await blockedOf(carol, 'https://169.254.169.254/latest/meta-data/'), await blockedOf(carol, `https://localhost:${env.NWEB_PORT}/api/health`)];
    const pLog = logs.filter((l) => l.includes('"img_proxy"'));
    show('外部图片代理：/api/config 标开着；访客 401（0.5.0）；回环、内网、http、元数据、localhost 一律 400 img_blocked；日志只有主机名', r.body?.posts?.imgProxy === true
      && anonImg === '401/unauthenticated' && pb.every((x) => x === '400/img_blocked') && pLog.length >= 5 && !pLog.some((l) => l.includes('meta-data') || l.includes('/api/health')), `${anonImg} ${pb.join(' ')}`);

    // ---- 第三批（0.5.0）：搜索、统计、快捷筛选、标签改名、引用、实例设置、设置元数据、资料、已登录设备 ----
    const b3F3 = new FormData();
    b3F3.set('content', '周末去 #野餐 带上 sandwich');
    b3F3.set('visibility', 'public');
    const b3S3a = (await carol('POST', '/api/posts', { form: b3F3 })).body?.post;
    const b3Fc = new FormData();
    b3Fc.set('content', '我也想吃 sandwich');
    await boss('POST', `/api/posts/${b3S3a?.id}/comments`, { form: b3Fc });
    r = await carol('GET', `/api/posts/search?q=${encodeURIComponent('sandwich')}`);
    const b3Hit = r.body?.items?.find((x) => x.id === b3S3a?.id);
    const b3AnonS = await anon('GET', `/api/public/posts/search?q=${encodeURIComponent('野餐')}`);
    show('第三批：搜索（FTS 正文 + 评论命中合并到所属动态，带高亮位置；访客版只搜公开的；短词走 LIKE）', r.status === 200 && r.body.engine === 'fts'
      && b3Hit?.match?.map((m) => m.in).join(',') === 'content,comment' && b3Hit.content.slice(...b3Hit.match[0].ranges[0]) === 'sandwich'
      && b3AnonS.status === 200 && b3AnonS.body?.items?.[0]?.id === b3S3a?.id && b3AnonS.body.engine === 'like', `${r.status} ${b3Hit?.match?.map((m) => m.in)} / 访客 ${b3AnonS.status} ${b3AnonS.body?.engine}`);
    r = await carol('GET', '/api/posts/stats?tz=Asia/Tokyo');
    const b3Today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
    const b3PubStats = await anon('GET', '/api/public/posts/stats?user=carol');
    show('第三批：统计（按天、东京时区；属性、标签；公开版按用户名只数公开的）', r.status === 200 && r.body.days?.some((d) => d.date === b3Today && d.count >= 1)
      && r.body.tags?.some((t) => t.tag === '野餐') && b3PubStats.status === 200 && b3PubStats.body.total >= 1 && b3PubStats.body.total <= r.body.total,
      `${r.status} 今天 ${r.body?.days?.find((d) => d.date === b3Today)?.count} 条；总数 ${r.body?.total}；公开 ${b3PubStats.body?.total}`);
    r = await carol('POST', '/api/posts/shortcuts', { json: { title: '野餐', filter: { tags: ['#野餐'], has: ['link', 'link'] } } });
    const b3Sc = r.body?.shortcut;
    const b3ScBad = await carol('POST', '/api/posts/shortcuts', { json: { title: 'x', filter: { has: ['nope'] } } });
    show('第三批：快捷筛选（结构化条件，规范化；校验和列表参数一致）', r.status === 201 && JSON.stringify(b3Sc?.filter) === '{"tags":["野餐"],"has":["link"]}' && b3ScBad.body?.error?.code === 'bad_shortcut',
      `${r.status} ${JSON.stringify(b3Sc?.filter)} / ${b3ScBad.body?.error?.code}`);
    const b3Prev = await carol('POST', '/api/posts/tags/preview', { json: { op: 'rename', tag: '野餐', to: 'picnic' } });
    r = await carol('POST', '/api/posts/tags/rename', { json: { from: '野餐', to: 'picnic' } });
    const b3After = (await carol('GET', `/api/posts/${b3S3a?.id}`)).body?.post;
    show('第三批：标签改名（先预览；改正文并重算标签；只改自己的）', b3Prev.body?.affected === 1 && r.body?.job?.state === 'done' && r.body.job.changed === 1
      && b3After?.content === '周末去 #picnic 带上 sandwich' && b3After.tags?.[0] === 'picnic', `预览 ${b3Prev.body?.affected}；${r.body?.job?.state} ${r.body?.job?.changed}；${b3After?.content}`);
    const b3Fr = new FormData();
    b3Fr.set('content', '引用一下野餐那条');
    b3Fr.set('relations', JSON.stringify([b3S3a?.id]));
    r = await boss('POST', '/api/posts', { form: b3Fr });
    const b3RelOk = r.status === 201;
    const b3RelBack = (await carol('GET', `/api/posts/${b3S3a?.id}`)).body?.post?.relations;
    show('第三批：引用关系（发动态时带引用；被引用方的详情里有「被谁引用」）', b3RelOk && b3RelBack?.referencedBy?.length === 1, `${r.status} 被引用 ${b3RelBack?.referencedBy?.length}`);
    r = await boss('PUT', '/api/admin/instance/storage', { json: { 's3Config.accessKeySecret': 'smoke-secret-key-value', uploadSizeLimitMb: 25 } });
    const b3Stg = await boss('GET', '/api/admin/instance/storage');
    const b3Ro3 = new DatabaseSync(env.NWEB_DB_PATH, { readOnly: true });
    let b3StgRow;
    try { b3StgRow = JSON.parse(b3Ro3.prepare(`SELECT value FROM system_setting WHERE name = 'STORAGE'`).get().value); } finally { b3Ro3.close(); }
    show('第三批：实例设置（存储组：密钥只写不回显、int64 存成字符串；普通用户 403）', r.status === 200 && b3Stg.body?.secrets?.['s3Config.accessKeySecret']?.set === true
      && !JSON.stringify(b3Stg.body).includes('smoke-secret') && b3StgRow.uploadSizeLimitMb === '25' && (await carol('GET', '/api/admin/instance/storage')).status === 403,
      `${r.status} set=${b3Stg.body?.secrets?.['s3Config.accessKeySecret']?.set} 库里 uploadSizeLimitMb=${JSON.stringify(b3StgRow.uploadSizeLimitMb)}`);
    const b3Isch = await boss('GET', '/api/admin/instance/schema');
    const b3Usch = await carol('GET', '/api/settings/schema');
    const b3OffKeys = b3Isch.body?.groups?.flatMap((g) => g.items).filter((x) => !x.effective).length;
    show('第三批：设置元数据（实例 29 项 + 0.6.6 的全局变量各组（nweb 组 5 项：第四批 4 项 + 0.6.5 的 chatLiveLocation）、其中 10 项 effective:false 带原因；用户级含资料、会话、快捷筛选）', b3Isch.status === 200 && b3Isch.body.groups.flatMap((g) => g.items).length === INSTANCE_FIELDS_COUNT
      && b3OffKeys === 10 && b3Usch.status === 200 && ['theme', 'profile.username', 'sessions', 'shortcuts'].every((k) => b3Usch.body.items.some((x) => x.key === k)), `${b3OffKeys} 项不生效`);
    r = await carol('PATCH', '/api/auth/profile', { json: { description: '喜欢野餐', email: 'carol@example.invalid' } });
    await boss('PUT', '/api/admin/instance/general', { json: { disallowChangeNickname: true } });
    const b3Nick = await carol('PATCH', '/api/auth/profile', { json: { displayName: '新名字' } });
    await boss('PUT', '/api/admin/instance/general', { json: { disallowChangeNickname: false } });
    show('第三批：本人资料（简介、邮箱；管理员禁止改显示名时普通用户 403）', r.status === 200 && r.body?.profile?.description === '喜欢野餐' && b3Nick.body?.error?.code === 'nickname_change_disabled',
      `${r.status} / ${b3Nick.status} ${b3Nick.body?.error?.code}`);
    const b3Carol2 = client(base);
    await b3Carol2('POST', '/api/auth/signin', { json: { username: 'carol', password: 'carol-pass-123' } });
    const b3Sess = await carol('GET', '/api/auth/sessions');
    const b3Other2 = b3Sess.body?.items?.filter((x) => !x.current) ?? [];
    const b3Rev = await carol('POST', '/api/auth/sessions/revoke-others');
    const b3Kicked = await b3Carol2('GET', '/api/auth/me');
    show('第三批：已登录设备（列出、当前设备标记、退出其他全部）', b3Sess.status === 200 && b3Sess.body.items.filter((x) => x.current).length === 1 && b3Other2.length >= 1
      && b3Rev.body?.removed >= 1 && b3Kicked.status === 401 && (await carol('GET', '/api/auth/me')).status === 200, `${b3Sess.body?.items?.length} 台；退出 ${b3Rev.body?.removed}；另一台 ${b3Kicked.status}`);

    // ---- 第四批：访问令牌、webhook、RSS / 分享页、SSO（scripts/smoke-batch4.mjs）----
    await batch4Smoke({ base, boss, carol, client, show, lan, logs });

    // ---- 聊天（05-聊天.md）----
    await chatSmoke({ base, boss, client, show, PNG, notifyToken: env.NWEB_NOTIFY_TOKEN, agentToken: env.NWEB_AGENT_TOKEN, root: ROOT, cookieOf: (c) => c.cookie(), stt: stt.st });
    const leaked3 = logs.filter((l) => l.includes(env.NWEB_NOTIFY_TOKEN) || l.includes(env.NWEB_AGENT_TOKEN) || l.includes(sttToken) || /晚上吃什么|备份完成|你好 sora|听到了|冰箱|34\.702512|135\.495951|34\.687315|135\.525894/.test(l));
    show('聊天：服务日志里没有消息内容、卡片内容、转写文字、实时位置坐标、通知 / Agent / 转写服务的令牌', leaked3.length === 0 && logs.some((l) => l.includes('"event":"chat_stt"')), `${logs.length} 行日志`);

    // ---- 0.6.6：全局变量进实例设置、主题色、助手显示名（scripts/smoke-batch6.mjs）----
    await batch6Smoke({ base, boss, carol, show, notifyToken: env.NWEB_NOTIFY_TOKEN, agentToken: env.NWEB_AGENT_TOKEN, logs });

    // ---- 0.6.13：视频推荐（scripts/smoke-reco.mjs）----
    await recoSmoke({ boss, carol, anon, show, logs });

    // ---- 0.6.14：聊天里的「项目」（scripts/smoke-work.mjs）----
    await workSmoke({ base, boss, carol, show, pmToken: env.NWEB_PM_AGENT_TOKEN, connectorToken: env.NWEB_WORK_CONNECTOR_TOKEN, logs });

    // ---- 0.6.12：Immich 作照片来源 + 按引用附图库照片（scripts/smoke-immich.mjs）；放在最后（它把照片来源切到 Immich）----
    await immichSmoke({ boss, carol, show, lan, logs });
  } finally {
    proc.kill();
    await new Promise((r) => proc.once('exit', r));
    await emby.close();
    await geoUp.close();
    await stt.close();
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(failed ? '\n冒烟失败' : '\n冒烟全部通过');
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
