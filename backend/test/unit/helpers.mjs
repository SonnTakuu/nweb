// 单测公用：在临时目录里建一个全新的 NWeb 库（跑全部迁移 = Memos 0.26.2 表 + nweb_ 表）和附件目录，装好 NWeb，
// 并提供带 Cookie 的请求函数、直接往库里加用户的帮手。不再有 Memos 替身。

import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { openDb, migrate } from '../../src/db.mjs';
import { createApp } from '../../src/server.mjs';
import { hashPassword } from '../../src/password.mjs';
import { parseSlugs } from '../../src/config.mjs';
import { parseGeoConfig } from '../../src/geo/config.mjs';
import { loadSharp } from '../../src/imaging.mjs';

// sharp（缩略图等）。默认用真的；makeNweb({ sharp: null }) 测降级。
export const SHARP = await loadSharp();

export const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures');
export const MEMOS_SCHEMA = readFileSync(join(FIXTURES, 'memos-0.26.2-LATEST.sql'), 'utf8');

// 空的临时库文件（没跑迁移）。
export function tempDb() {
  const dir = mkdtempSync(join(tmpdir(), 'nweb-test-'));
  const path = join(dir, 'nweb.db');
  const db = openDb(path);
  return { db, dir, path, cleanup: () => { try { db.close(); } catch {} rmSync(dir, { recursive: true, force: true }); } };
}

// 组装一个 NWeb 实例。
// opts.log：访问日志写到哪里；默认收进 nweb.logs，传 console.log 可以测「真打到控制台的内容」。
// opts.push / pushSend / now：推送配置、发送函数、时钟。opts.trustProxy：按 X-Forwarded-For 识别来源。
// opts.media：config.media（{ embyUrlDefault, readState }）；opts.mediaGuard / opts.mediaFetch：注入给媒体来源（见 src/media/service.mjs）。
// opts.webDir：前端静态文件目录（默认是一个不存在的目录）。
// opts.geoEnv：定位的环境变量（NWEB_GEO_*，交给 parseGeoConfig）；opts.geoFetch：地点 / 瓦片上游的 fetch。
//   默认的 geoFetch 一律抛错：单测绝不请求真实的 Overpass / Photon / Geoapify / OSM。opts.geoOpts：限速闸、熔断参数。
// opts.chat：config.chat（聊天的助手 / 通知 / STT 配置）；opts.chatOpts：注入聊天的桥、fetch、通知回复处理器、实时通道参数。
// opts.imgProxy：config.imgProxy（{enabled}）；opts.imgProxyOpts：外部图片代理的 resolve / connect / 限速（默认解析和连接都抛错）。
export const NO_FFMPEG = Object.freeze({ available: async () => false });
export const NO_NETWORK = async () => { throw new Error('单测不允许访问外部地点服务'); };
// 第四批：opts.outboundHttp / patAdminScope / corsOrigins（config 的三个新键）；opts.outboundOpts：webhook 与 SSO 出站的 resolve / connect
// （默认一律抛错，单测绝不出网）；nweb.reopen()：在同一个库上重新组装一个 NWeb（模拟重启）。
export function makeNweb({ postVisibility = 'workspace', defaultLang = 'en', services, nav, log, push, pushSend, now, trustProxy = false, media, mediaGuard, mediaFetch, webDir, sharp = SHARP, imagingOpts,
  geoEnv = {}, geoFetch = NO_NETWORK, geoOpts, chat, chatOpts, soraWriter, imgProxy, imgProxyOpts = {}, outboundHttp = false, patAdminScope = false, requireLogin = false, directBase, corsOrigins = [], outboundOpts = {}, nviewFrameSrc, videoOpts, videoEnv, work, workOpts, photoEdit, photoEditOpts, oidcProvider, features } = {}) {
  const tmp = tempDb();
  migrate(tmp.db);
  const dataDir = join(tmp.dir, 'data');
  mkdirSync(dataDir);
  const logs = [];
  const config = {
    port: 0, publicOrigin: 'https://nweb.test', cookieSecure: true, dbPath: tmp.path, dataDir, trustProxy,
    secretKey: randomBytes(32), postVisibility, defaultLang,
    services: services ?? { photos: null, videos: null, posts: null, chat: null }, assistantAgent: null,
    ...(nav ? { nav } : {}),
    slugs: parseSlugs({}, services ?? {}),
    push: push ?? { enabled: false, publicKey: null, privateKey: null, subject: null, allowHosts: [] },
    media: media ?? { embyUrlDefault: null, readState: 'emby' },
    webDir: webDir ?? join(tmp.dir, 'no-web'),
    geo: parseGeoConfig(geoEnv),
    // 外部图片代理（0.4.0）：不传 = 开着；解析与连接默认一律抛错（单测绝不出网），要测的用 imgProxyOpts 注入假的
    ...(imgProxy ? { imgProxy } : {}),
    // 聊天（05-聊天.md）：不传 = 全部关闭（DEFAULT_CHAT_CONFIG）
    ...(chat ? { chat } : {}),
    ...(soraWriter ? { soraWriter } : {}),
    outboundHttp, patAdminScope, corsOrigins, ...(requireLogin ? { requireLogin } : {}), ...(directBase ? { directBase } : {}),
    ...(photoEdit === undefined ? {} : {photoEdit}),
    // NView 外壳的 frame-src（0.6.4）：不传 = 默认 'self' https:
    ...(nviewFrameSrc ? { nviewFrameSrc } : {}),
    // 0.6.11：视频的环境变量那一层（Emby 路径 → 本机路径的对应等）；不传 = 两边路径相同
    ...(videoEnv ? { videoEnv } : {}),
    // 聊天里的「项目」（docs/18b）：config.work（parseWorkConfig 的结果）；不传 = 关闭
    ...(work ? { work } : {}),
    // 家庭中心（login-hub）：不传 = 关
    ...(oidcProvider ? { oidcProvider } : {}),
    // T-422：品牌功能开关；不传＝没有 features 对象（旧测试形状），家庭系总开关按缺省关
    ...(features ? { features } : {}),
  };
  const build = () => createApp({ config, db: tmp.db, log: log ?? ((l) => logs.push(l)), pushSend, now, mediaGuard, mediaFetch, sharp, imagingOpts, geoFetch, geoOpts, chatOpts,
    imgProxyOpts: { resolve: NO_NETWORK, connect: NO_NETWORK, ...imgProxyOpts }, outboundOpts: { resolve: NO_NETWORK, connect: NO_NETWORK, ...outboundOpts },
    // 0.6.11：单测默认「机器上没有 ffmpeg」（绝不真的起 ffmpeg）；要测截取 / 吸附 / 取帧的注入假的 videoOpts.ff
    photoEditOpts, videoOpts: { ff: NO_FFMPEG, ...videoOpts }, workOpts: { sweepMs: 0, ...workOpts } });
  const app = build();
  // transcript：NWeb 发给浏览器的所有响应（状态、头、正文），用来检查有没有泄露密码和令牌。
  // secrets：测试里出现过的会话 ID（Set-Cookie 的值）。
  const transcript = [];
  const secrets = new Set();
  const nweb = { app, db: tmp.db, store: app.store, config, dataDir, logs, transcript, secrets, cleanup: tmp.cleanup };
  nweb.reopen = () => { nweb.app = build(); nweb.store = nweb.app.store; return nweb.app; };

  // 直接往库里加用户（测试加速：bcrypt cost 4；登录校验和 cost 无关）。
  nweb.addUser = async ({ username, password, role = 'user', nickname, disabled = false }) => {
    const user = app.store.users.create({ username, displayName: nickname ?? username, passwordHash: await hashPassword(password, 4), role });
    if (disabled) tmp.db.prepare(`UPDATE user SET row_status = 'ARCHIVED' WHERE id = ?`).run(user.id);
    return app.store.users.getById(user.id);
  };
  nweb.setUser = (id, { rowStatus, role }) => {
    if (rowStatus) tmp.db.prepare('UPDATE user SET row_status = ? WHERE id = ?').run(rowStatus, id);
    if (role) tmp.db.prepare('UPDATE user SET role = ? WHERE id = ?').run(role, id);
  };
  return nweb;
}

// 模拟一个浏览器：自己记 Cookie。
export function browser(nweb, { headers: extra = {} } = {}) {
  let cookie = '';
  async function req(method, path, { json, form, headers: h = {} } = {}) {
    const headers = { ...extra, ...h };
    if (cookie) headers.cookie = cookie;
    let body;
    if (json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await nweb.app.request(path, { method, headers, body });
    const setCookie = res.headers.getSetCookie();
    for (const sc of setCookie) {
      const [pair] = sc.split(';');
      const [name, value] = pair.split('=');
      if (name === 'nweb_sid') {
        cookie = value ? `nweb_sid=${value}` : '';
        if (value) nweb.secrets.add(value);
      }
    }
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    nweb.transcript.push(JSON.stringify([...res.headers]) + '\n' + text);
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, body: data, bytes: buf, headers: res.headers, setCookie };
  }
  return { req, get cookie() { return cookie; }, set cookie(v) { cookie = v; } };
}

export async function login(nweb, username, password) {
  const b = browser(nweb);
  const r = await b.req('POST', '/api/auth/signin', { json: { username, password } });
  if (r.status !== 200) throw new Error(`login ${username} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return b;
}

// 发一条动态。files：[{ bytes, name, type }]
export async function post(b, content, { visibility, files = [], field = 'files', attachmentIds } = {}) {
  const form = new FormData();
  if (content !== undefined) form.set('content', content);
  if (visibility !== undefined) form.set('visibility', visibility);
  for (const f of files) form.append(field, new File([f.bytes], f.name, { type: f.type ?? '' }));
  if (attachmentIds) for (const id of attachmentIds) form.append('attachmentIds', id);
  return b.req('POST', '/api/posts', { form });
}

// 小测试文件（只有文件头）。
export const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3, 4]);
export const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 3]);
export const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, ...new Array(64).fill(7)]);
export const PDF = new TextEncoder().encode('%PDF-1.4\n%test\n');

// 「响应 / 推送里有没有泄露某段文字」的断言用：逐个列出对象里的键和字符串值（递归）。
// 不要在整段 JSON.stringify 上搜短子串——id、uid、时间戳是随机或变化的，里面碰巧会出现要找的那几个字符（0.4.0 修过 §4.1-9）。
// skipKeys：这些键的值不收（例如 id、url 这类本身就是随机串的字段，调用方另行按格式断言；日志的 time）。
// numbers：数字也按 String() 收进 strings（日志里的坐标可能是数字）。
export function leaves(v, { skipKeys = [], numbers = false } = {}) {
  const keys = [];
  const strings = [];
  (function walk(x) {
    if (Array.isArray(x)) return x.forEach(walk);
    if (x && typeof x === 'object') {
      for (const [k, y] of Object.entries(x)) { keys.push(k); if (!skipKeys.includes(k)) walk(y); }
    } else if (typeof x === 'string') strings.push(x);
    else if (numbers && typeof x === 'number') strings.push(String(x));
  })(v);
  return { keys, strings };
}
