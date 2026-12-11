// T-475 第 2 步 · 验收环境实跑：对真 Emby（验收环境 DS920+）逐类样片走「谈判 → HLS 主播放列表 → 子播放列表 → 首个分片」，
// 记起播各段用时、Emby 会话里视频／音频是不是只换封装（TranscodingInfo），并和「旧路：直读原片 Range」比起播用时。
//   NWEB_TEST_EMBY_URL=http://10.0.0.1:18089 NWEB_TEST_EMBY_ADMIN_USER/PASS=… NWEB_TEST_EMBY_USER/PASS=… NWEB_T475_ITEMS='名字=id,…' node --test test/live/t475-system-player.test.mjs
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser } from '../unit/helpers.mjs';

const E = process.env;
const skip = !(E.NWEB_TEST_EMBY_URL && E.NWEB_TEST_EMBY_ADMIN_USER && E.NWEB_TEST_EMBY_ADMIN_PASS && E.NWEB_T475_ITEMS);
const items = Object.fromEntries((E.NWEB_T475_ITEMS ?? '').split(',').filter(Boolean).map((x) => x.split('=')));
// iOS 外壳里网页 canPlayType 探到的能力（hev1/hvc1 都能解；音频 AAC／AC-3／E-AC-3／MP3／FLAC／ALAC／Opus）
const CAPS = { hevc: true, hevc10: true, av1: false, audio: ['aac', 'ac3', 'eac3', 'mp3', 'opus', 'flac', 'alac'] };
let nweb, admin, user;
const report = [];

before(async () => {
  if (skip) return;
  nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'emby' } });
  await nweb.addUser({ username: 'liveadmin', password: 'live-admin-pw', role: 'admin' });
  await nweb.addUser({ username: 'liveuser', password: 'live-user-pw' });
  const login = async (username, password) => { const b = browser(nweb); assert.equal((await b.req('POST', '/api/auth/signin', { json: { username, password } })).status, 200); return b; };
  admin = await login('liveadmin', 'live-admin-pw'); user = await login('liveuser', 'live-user-pw');
  assert.equal((await admin.req('PUT', '/api/admin/media/emby', { json: { url: E.NWEB_TEST_EMBY_URL, username: E.NWEB_TEST_EMBY_ADMIN_USER, password: E.NWEB_TEST_EMBY_ADMIN_PASS } })).status, 200);
  const libs = (await admin.req('GET', '/api/admin/media/emby/libraries')).body.items;
  assert.equal((await admin.req('PUT', '/api/admin/media/videos', { json: { libraries: libs.filter((l) => ['movies', 'tvshows', 'mixed'].includes(l.type)).map((l) => l.id) } })).status, 200);
  assert.equal((await user.req('PUT', '/api/emby/binding', { json: { username: E.NWEB_TEST_EMBY_USER, password: E.NWEB_TEST_EMBY_PASS } })).status, 200);
});
after(async () => {
  if (skip) return;
  console.log('T475_REPORT ' + JSON.stringify(report));
  try { await user.req('DELETE', '/api/emby/binding'); } catch {}
  try { await admin.req('DELETE', '/api/admin/media/emby'); } catch {}
  nweb.cleanup();
});

const step = (m) => console.log('T475_STEP ' + m);
const get = (path, init = {}) => Promise.race([nweb.app.request(path, { ...init, headers: { cookie: user.cookie, ...(init.headers ?? {}) } }),
  new Promise((_, rej) => setTimeout(() => rej(new Error(`超时 25s：${path.slice(0, 120)}`)), 25_000))]);
async function drain(res, max = 256 * 1024) { // 读到 max 字节就停（起播要的是首个分片开头）
  const rd = res.body.getReader(); let n = 0;
  while (n < max) { const { done, value } = await rd.read(); if (done) break; n += value.length; }
  await rd.cancel().catch(() => {}); return n;
}

for (const [name, id] of Object.entries(items)) {
  test(`谈判与起播：${name}`, { skip, timeout: 240_000 }, async () => {
    // 直通（含 hev1 改标）的起播：首个 256 KB 用时放在 newDirectMs
    const prefix = `/api/videos/item/${id}`;
    const detail = (await user.req('GET', prefix)).body;
    const m = detail.media;
    const subs = m.subtitles ?? [];
    const textSub = process.env.NWEB_T475_NOSUB ? null : subs.find((s) => !s.styled && /sub.?rip|srt|vtt|mov_text|text/i.test(String(s.codec)));
    const row = { name, id, container: m.container, video: m.videoCodec, tag: m.videoTag, range: m.videoRange, audio: m.audioCodec };
    // 旧路（mpv 直读原片）起播：首个 256 KB 的用时
    let t0 = performance.now();
    const direct = await get(`${prefix}/stream?mode=direct`, { headers: { range: 'bytes=0-262143' } });
    await drain(direct); row.oldDirectMs = Math.round(performance.now() - t0);
    for (const withSub of textSub ? [false, true] : [false]) {
      const r = { ...row, sub: withSub ? `${textSub.codec}#${textSub.index}` : null };
      t0 = performance.now();
      const neg = await user.req('POST', `${prefix}/playback`, { json: { capabilities: CAPS, quality: 'orig', startSec: 0, retag: true, ...(withSub ? { subtitle: textSub.index, embedSubtitle: true } : {}) } });
      assert.equal(neg.status, 200, JSON.stringify(neg.body));
      r.negotiateMs = Math.round(performance.now() - t0);
      r.mode = neg.body.playbackInfo.mode; r.reason = neg.body.playbackInfo.reason; r.videoCopy = neg.body.videoCopy; r.audioCopy = neg.body.audioCopy;
      if (!neg.body.url.includes('/hls/')) {
        t0 = performance.now();
        const d2 = await get(neg.body.url, { headers: { range: 'bytes=0-262143' } }); assert.ok([200, 206].includes(d2.status)); await drain(d2);
        r.newDirectMs = Math.round(performance.now() - t0); r.retagUrl = /retag=1/.test(neg.body.url);
      }
      if (neg.body.url.includes('/hls/')) {
        t0 = performance.now();
        step(name + ' 谈判完成 ' + neg.body.url); const master = await get(neg.body.url); const mt = await master.text(); assert.equal(master.status, 200, mt.slice(0, 200));
        r.masterMs = Math.round(performance.now() - t0);
        r.subtitleInMaster = /TYPE=SUBTITLES/.test(mt);
        if (withSub) assert.ok(r.subtitleInMaster, '主播放列表里没有字幕轨');
        const variant = mt.split('\n').find((l) => l && !l.startsWith('#'));
        const base = new URL(neg.body.url, 'http://x/');
        const vurl = variant.startsWith('/') ? variant : new URL(variant, base).pathname + new URL(variant, base).search;
        step(name + ' master 完成'); const pl = await get(vurl); const plt = await pl.text(); assert.equal(pl.status, 200, plt.slice(0, 200));
        r.playlistMs = Math.round(performance.now() - t0);
        const seg = plt.split('\n').filter((l) => l && !l.startsWith('#'));
        const initUri = /#EXT-X-MAP:URI="([^"]+)"/.exec(plt)?.[1];
        const first = seg[0]; const toPath = (u) => (u.startsWith('/') ? u : new URL(u, new URL(vurl, 'http://x/')).pathname + new URL(u, new URL(vurl, 'http://x/')).search);
        if (initUri) { const i = await get(toPath(initUri)); await drain(i); }
        step(name + ' 子列表完成 ' + seg.length + ' 段'); const s = await get(toPath(first)); assert.equal(s.status, 200); r.firstSegBytes = await drain(s, 1 << 20);
        r.firstFrameMs = Math.round(performance.now() - t0);
        const st = await user.req('GET', neg.body.stateUrl.replace(/^\/api/, '/api'));
        r.state = st.body;
        if (withSub) {
          const sp = await get(`${prefix}/subtitles/${textSub.index}?format=hls`); const spt = await sp.text();
          r.subPlaylist = sp.status; assert.match(spt, /#EXTINF:/);
          const v = await get(`${prefix}/subtitles/${textSub.index}`); const vt = await v.text(); r.vttOk = v.status === 200 && vt.startsWith('WEBVTT');
          assert.ok(r.vttOk);
        }
        await user.req('DELETE', `${prefix}/hls`);
      }
      report.push(r);
      console.log('T475_ROW ' + JSON.stringify(r));
    }
  });
}
