// BI3 照片备份（docs/20-照片备份-服务端交付说明.md）：NWeb（真代码）↔ Immich 替身（immich-double.mjs）。
// 覆盖：config / check / 直通上传（流式、不攒内存、手机断了连带取消）/ 重复 / 错误码 / 实况两种顺序 / 并发上限 /
//      设备备份令牌（签发、范围、吊销、换账号、解绑、退出其他设备、停用、管理员只看数量）/ 续传（OPTIONS、HEAD、PATCH、DELETE、104）/ 进度上报 / 清理。

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import http2 from 'node:http2';
import { serve } from '@hono/node-server';
import { setupImmich } from './immich-helpers.mjs';
import { browser } from './helpers.mjs';

const sha1 = (b) => createHash('sha1').update(b).digest('hex');
const jpeg = (tag) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from(`jpeg:${tag}:`), randomBytes(2048)]);
const mov = (tag) => Buffer.concat([Buffer.from([0, 0, 0, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74]), Buffer.from(`mov:${tag}:`), randomBytes(4096)]);

// 一次性的流：把 bytes 分块送出；failAfter：送到这么多字节后报错（模拟手机断网）；gate：送第一块前等它。
function streamOf(bytes, { chunk = 64 * 1024, failAfter = null, gate = null } = {}) {
  let off = 0;
  return new ReadableStream({
    async pull(c) {
      if (gate && off === 0) await gate;
      if (failAfter !== null && off >= failAfter) { c.error(new Error('phone went away')); return; }
      if (off >= bytes.length) { c.close(); return; }
      const end = Math.min(bytes.length, off + chunk, failAfter ?? Infinity);
      c.enqueue(new Uint8Array(bytes.subarray(off, end)));
      off = end;
    },
  });
}

const H = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => [k, String(v)]));

describe('照片备份（BI3）', () => {
  let t; let dad; let mom; let kid; let admin;
  const dadImmich = () => t.fam.dad;

  // 上传：auth = 浏览器（Cookie）或 { bearer }。
  async function upload(auth, bytes, { name = 'IMG_0001.JPG', type = 'image/jpeg', resource = 'photo', live, sha, account, created = '2026-11-16T03:04:05Z', fav, stream, length, extra = {}, path = '/api/photos/backup/assets', method = 'POST' } = {}) {
    const headers = H({
      'content-type': type, 'content-length': length === undefined ? bytes?.length : length,
      'x-nweb-filename': encodeURIComponent(name).replace(/[-.]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`),
      'x-nweb-created': created, 'x-nweb-modified': created, 'x-nweb-local-id': 'LOCAL-1/L0/001', 'x-nweb-resource': resource, 'x-nweb-live': live,
      'x-nweb-sha1': sha, 'x-nweb-account': account, 'x-nweb-favorite': fav ? '1' : undefined, ...extra,
    });
    if (auth.bearer) headers.authorization = `Bearer ${auth.bearer}`; else headers.cookie = auth.cookie;
    const body = stream ?? (bytes ? streamOf(bytes) : null);
    const res = await t.nweb.app.request(path, { method, headers, body, ...(body ? { duplex: 'half' } : {}) });
    const text = await res.text();
    t.nweb.transcript.push(JSON.stringify([...res.headers]) + '\n' + text);
    let json = null; try { json = JSON.parse(text); } catch {}
    return { status: res.status, body: json, headers: res.headers };
  }
  const req = async (auth, method, path, json, headers = {}) => {
    const h = { ...headers };
    if (auth.bearer) h.authorization = `Bearer ${auth.bearer}`; else if (auth.cookie) h.cookie = auth.cookie;
    let body;
    if (json !== undefined) { h['content-type'] = 'application/json'; body = JSON.stringify(json); }
    const res = await t.nweb.app.request(path, { method, headers: h, body });
    const text = await res.text();
    t.nweb.transcript.push(JSON.stringify([...res.headers]) + '\n' + text);
    let data = null; try { data = JSON.parse(text); } catch {}
    return { status: res.status, body: data, headers: res.headers };
  };
  const assetOf = (id) => t.im.state.assets.get(id);

  before(async () => {
    t = await setupImmich();
    admin = await t.connect();
    dad = await t.bound('dad');
    mom = await t.bound('mom');
    kid = await t.login('kid');
  });
  after(async () => { t.assertNoSecrets(); await t.teardown(); });

  test('config：没绑定 → not_bound；绑定了 → 账号、批量与并发上限、续传、支持的格式、配额；features.backup 打开', async () => {
    let r = await req(kid, 'GET', '/api/photos/backup/config');
    assert.equal(r.status, 200);
    assert.equal(r.body.enabled, false);
    assert.equal(r.body.reason, 'not_bound');
    r = await req(dad, 'GET', '/api/photos/backup/config');
    assert.equal(r.status, 200);
    assert.equal(r.body.enabled, true);
    assert.equal(r.body.accountId, dadImmich().id);
    assert.equal(r.body.accountName, 'Owner A');
    assert.equal(r.body.maxCheck, 200);
    assert.equal(r.body.maxConcurrent, 4);
    assert.equal(r.body.resumable, true);
    assert.ok(r.body.supported.image.includes('.heic') && r.body.supported.video.includes('.mov'));
    assert.deepEqual(Object.keys(r.body.quota), ['used', 'total']);
    assert.ok(Date.parse(r.body.serverTime));
    r = await req({}, 'GET', '/api/photos/backup/config');
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('x-nweb-error'), 'unauthenticated');
    const cfg = await req(dad, 'GET', '/api/media/config');
    assert.equal(cfg.status, 200);
    // 落到后面的照片路由里去的路径：这一组自己兜底 404。
    r = await req(dad, 'GET', '/api/photos/backup/whatever');
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'not_found');
  });

  test('check：按 SHA-1 成批问 Immich，原样带回 id，有的回 skip + assetId；格式和数量校验', async () => {
    const bytes = jpeg('known');
    const known = t.im.addAsset(dadImmich(), { checksum: createHash('sha1').update(bytes).digest('base64') });
    const items = [{ id: 'A|photo', sha1: sha1(bytes) }, { id: 'B|photo', sha1: sha1(jpeg('new')) }, { id: 'C|live-video', sha1: createHash('sha1').update(bytes).digest('base64') }];
    let r = await req(dad, 'POST', '/api/photos/backup/check', { items });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.results.map((x) => [x.id, x.action]), [['A|photo', 'skip'], ['B|photo', 'upload'], ['C|live-video', 'skip']]);
    assert.equal(r.body.results[0].assetId, known.id);
    assert.equal(r.body.results[0].reason, 'duplicate');
    assert.equal(r.body.results[0].trashed, false);
    // 别人的同一张不算（Immich 按账号判重）
    r = await req(mom, 'POST', '/api/photos/backup/check', { items: items.slice(0, 1) });
    assert.equal(r.body.results[0].action, 'upload');
    r = await req(dad, 'POST', '/api/photos/backup/check', { items: Array.from({ length: 201 }, (_, i) => ({ id: `x${i}`, sha1: sha1(Buffer.from(String(i))) })) });
    assert.equal(r.status, 400);
    r = await req(dad, 'POST', '/api/photos/backup/check', { items: [{ id: 'x', sha1: 'nothex' }] });
    assert.equal(r.status, 400);
    r = await req(kid, 'POST', '/api/photos/backup/check', { items: items.slice(0, 1) });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_not_bound');
    assert.equal(r.headers.get('x-nweb-error'), 'immich_not_bound');
    // 200 个一批：对 Immich 只有 1 个请求
    t.im.resetRequests();
    r = await req(dad, 'POST', '/api/photos/backup/check', { items: Array.from({ length: 200 }, (_, i) => ({ id: `y${i}`, sha1: sha1(Buffer.from(`y${i}`)) })) });
    assert.equal(r.status, 200);
    assert.equal(r.body.results.length, 200);
    assert.equal(t.im.count('/assets/bulk-upload-check', 'POST'), 1);
  });

  test('直通上传：元数据头 → Immich 字段，哈希 → x-immich-checksum，结果同时在响应体和响应头；字节原样到达', async () => {
    const bytes = jpeg('first');
    t.im.state.uploads.length = 0;
    const r = await upload(dad, bytes, { name: '旅行 照片-1.JPG', sha: sha1(bytes), fav: true, account: dadImmich().id });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.status, 'created');
    assert.equal(r.headers.get('x-nweb-status'), 'created');
    assert.equal(r.headers.get('x-nweb-asset-id'), r.body.assetId);
    const rec = t.im.state.uploads.at(-1);
    assert.equal(rec.sha1, sha1(bytes));
    assert.equal(rec.size, bytes.length);
    assert.ok(rec.head.equals(bytes));
    assert.equal(rec.checksumHeader, sha1(bytes));
    assert.equal(rec.fields.filename, '旅行 照片-1.JPG');
    assert.equal(rec.fields.fileCreatedAt, '2026-11-16T03:04:05.000Z');
    assert.equal(rec.fields.fileModifiedAt, '2026-11-16T03:04:05.000Z');
    assert.equal(rec.fields.isFavorite, 'true');
    assert.equal(rec.fields.visibility, undefined);
    assert.equal(rec.partType, 'image/jpeg');
    assert.ok(rec.contentLength > bytes.length, '转给 Immich 的请求带准确的 Content-Length');
    assert.equal(assetOf(r.body.assetId).ownerId, dadImmich().id);
    assert.equal(assetOf(r.body.assetId).isFavorite, true);
  });

  test('重复：带哈希的先问一次、不再上传（200 duplicate，头里也有）；不带哈希的由 Immich 判重', async () => {
    const bytes = jpeg('dup');
    const first = await upload(dad, bytes, { sha: sha1(bytes) });
    assert.equal(first.status, 201);
    const before = t.im.state.uploads.length;
    let r = await upload(dad, bytes, { sha: sha1(bytes), name: 'IMG_COPY.JPG' });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { assetId: first.body.assetId, status: 'duplicate' });
    assert.equal(r.headers.get('x-nweb-status'), 'duplicate');
    assert.equal(r.headers.get('x-nweb-asset-id'), first.body.assetId);
    assert.equal(t.im.state.uploads.length, before, '已知重复：没有再往 Immich 传字节');
    r = await upload(dad, bytes, { name: 'IMG_COPY2.JPG' });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'duplicate');
    assert.equal(r.body.assetId, first.body.assetId);
  });

  test('错误码：401 / 403 没绑定 / 409 换了账号 / 411 没长度 / 413 / 415（两种）/ 507（NWEB 先判与 Immich 回的）/ 502；都带 x-nweb-error', async () => {
    const bytes = jpeg('err');
    let r = await upload({ cookie: '' }, bytes);
    assert.equal(r.status, 401);
    r = await upload(kid, bytes);
    assert.equal(r.status, 403);
    assert.equal(r.body.error.code, 'immich_not_bound');
    r = await upload(dad, bytes, { account: 'someone-else' });
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'account_changed');
    assert.equal(r.headers.get('x-nweb-error'), 'account_changed');
    r = await upload(dad, bytes, { length: null });
    assert.equal(r.status, 411);
    r = await upload(dad, bytes, { length: 200 * 1024 ** 3 });
    assert.equal(r.status, 413);
    r = await upload(dad, bytes, { name: 'notes.xyz', type: 'application/octet-stream' });
    assert.equal(r.status, 415);
    assert.equal(r.body.error.code, 'unsupported_format');
    t.im.state.uploadFail = 'unsupported';
    r = await upload(dad, jpeg('u2'));
    assert.equal(r.status, 415);
    t.im.state.uploadFail = 'quota';
    r = await upload(dad, jpeg('q1'));
    assert.equal(r.status, 507);
    assert.equal(r.body.error.code, 'quota_exceeded');
    t.im.state.uploadFail = 500;
    r = await upload(dad, jpeg('e500'));
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'immich_error');
    t.im.state.uploadFail = null;
    // 配额：NWEB 在收字节前就判（不浪费流量）。mom 还没上传过，配额和磁盘信息都没有缓存。
    const momIm = t.fam.mom;
    momIm.quotaSizeInBytes = momIm.quotaUsageInBytes + 10;
    const before = t.im.state.uploads.length;
    r = await upload(mom, jpeg('q3'));
    assert.equal(r.status, 507);
    assert.equal(r.body.error.code, 'quota_exceeded');
    assert.equal(t.im.state.uploads.length, before, '空间满：没有往 Immich 传字节');
    momIm.quotaSizeInBytes = null;
    // Immich 服务器的磁盘满（同样在收字节前判）
    t.im.state.diskAvailable = 100;
    r = await upload(mom, jpeg('disk'));
    assert.equal(r.status, 507);
    assert.equal(r.body.error.code, 'storage_full');
    assert.equal(t.im.state.uploads.length, before);
    t.im.state.diskAvailable = 1e12;
    // Immich 连不上
    t.im.state.down = true;
    r = await upload(dad, jpeg('down'));
    assert.equal(r.status, 502);
    assert.equal(r.body.error.code, 'immich_unavailable');
    t.im.state.down = false;
  });

  test('实况照片：视频先到 → 照片带 livePhotoVideoId；照片先到 → 视频到了再补关联；视频那一半是 hidden', async () => {
    // 顺序一：视频先
    const v1 = await upload(dad, mov('L1'), { name: 'IMG_1001.MOV', type: 'video/quicktime', resource: 'live-video', live: 'LIVE-AAA/L0/001' });
    assert.equal(v1.status, 201);
    assert.equal(t.im.state.uploads.at(-1).fields.visibility, 'hidden');
    const p1 = await upload(dad, jpeg('L1'), { name: 'IMG_1001.HEIC', type: 'image/heic', resource: 'live-photo', live: 'LIVE-AAA/L0/001' });
    assert.equal(p1.status, 201);
    assert.equal(t.im.state.uploads.at(-1).fields.livePhotoVideoId, v1.body.assetId);
    assert.equal(assetOf(p1.body.assetId).livePhotoVideoId, v1.body.assetId);
    assert.equal(assetOf(v1.body.assetId).visibility, 'hidden');
    // 顺序二：照片先
    t.im.resetRequests();
    const p2 = await upload(dad, jpeg('L2'), { name: 'IMG_1002.HEIC', type: 'image/heic', resource: 'live-photo', live: 'LIVE-BBB/L0/001' });
    assert.equal(p2.status, 201);
    assert.equal(t.im.state.uploads.at(-1).fields.livePhotoVideoId, undefined);
    assert.equal(assetOf(p2.body.assetId).livePhotoVideoId, null);
    const v2 = await upload(dad, mov('L2'), { name: 'IMG_1002.MOV', type: 'video/quicktime', resource: 'live-video', live: 'LIVE-BBB/L0/001' });
    assert.equal(v2.status, 201);
    assert.equal(assetOf(p2.body.assetId).livePhotoVideoId, v2.body.assetId);
    assert.equal(assetOf(v2.body.assetId).visibility, 'hidden');
    assert.equal(t.im.state.requests.filter((q) => q.method === 'PUT' && q.path === `/assets/${p2.body.assetId}`).length, 1);
    // 同一组再传一次视频（重复）：不再重复关联
    const v2b = await upload(dad, mov('L2-again-different-bytes'), { name: 'IMG_1002.MOV', type: 'video/quicktime', resource: 'live-video', live: 'LIVE-CCC' });
    assert.equal(v2b.status, 201);
    // 不同成员同一个组号互不相干
    const pm = await upload(mom, jpeg('Lm'), { name: 'IMG_1003.HEIC', type: 'image/heic', resource: 'live-photo', live: 'LIVE-AAA/L0/001' });
    assert.equal(pm.status, 201);
    assert.equal(t.im.state.uploads.at(-1).fields.livePhotoVideoId, undefined);
    // 库里只存组号的哈希
    const rows = t.nweb.db.prepare('SELECT * FROM nweb_backup_live').all();
    assert.ok(rows.length >= 3);
    assert.ok(!JSON.stringify(rows).includes('LIVE-AAA'));
  });

  test('并发：每成员同时 4 个，第 5 个回 503 media_busy（带 Retry-After），别的成员不受影响', async () => {
    let open; const gate = new Promise((r) => { open = r; });
    const bodies = Array.from({ length: 4 }, (_, i) => jpeg(`c${i}`));
    const pending = bodies.map((b) => upload(dad, b, { stream: streamOf(b, { gate }) }));
    for (let i = 0; i < 2000 && t.nweb.app.backup.activeCount < 4; i += 1) await new Promise((r) => setTimeout(r, 10));
    const fifth = await upload(dad, jpeg('c5'));
    assert.equal(fifth.status, 503);
    assert.equal(fifth.body.error.code, 'media_busy');
    assert.ok(fifth.headers.get('retry-after'));
    const other = await upload(mom, jpeg('c-mom'));
    assert.equal(other.status, 201);
    open();
    const done = await Promise.all(pending);
    assert.deepEqual(done.map((r) => r.status), [201, 201, 201, 201]);
    assert.equal(t.nweb.app.backup.activeCount, 0);
  });

  test('手机中途断了：对 Immich 的那次上传被取消，不留条目', async () => {
    const bytes = randomBytes(3 * 1024 * 1024);
    const before = t.im.state.assets.size;
    const r = await upload(dad, bytes, { name: 'IMG_BROKEN.JPG', stream: streamOf(bytes, { failAfter: 1024 * 1024 }) });
    assert.notEqual(r.status, 201);
    for (let i = 0; i < 2000 && !(t.im.state.uploads.at(-1)?.aborted && t.nweb.app.backup.activeCount === 0); i += 1) await new Promise((res) => setTimeout(res, 10));
    const rec = t.im.state.uploads.at(-1);
    assert.equal(rec.aborted, true, '对 Immich 的请求被取消');
    assert.ok(rec.size <= 1024 * 1024);
    assert.equal(t.im.state.assets.size, before);
    assert.equal(t.nweb.app.backup.activeCount, 0);
  });

  test('大文件直通：2 GB 的计数流，后端内存不涨（不落盘、不攒），字节和哈希一致', { timeout: 300_000 }, async () => {
    const total = Number(process.env.NWEB_TEST_BIG_BYTES || 2 * 1024 ** 3);
    const block = randomBytes(1024 * 1024);
    block[0] = 0xff; block[1] = 0xd8;
    const want = createHash('sha1');
    let sent = 0;
    const body = new ReadableStream({
      pull(c) {
        if (sent >= total) { c.close(); return; }
        const n = Math.min(block.length, total - sent);
        const part = n === block.length ? block : block.subarray(0, n);
        want.update(part);
        c.enqueue(new Uint8Array(part.buffer, part.byteOffset, part.byteLength));
        sent += n;
      },
    });
    global.gc?.();
    const base = process.memoryUsage().rss;
    let peak = base;
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 50);
    const r = await upload(dad, null, { name: 'BIG.MOV', type: 'video/quicktime', resource: 'video', stream: body, length: total });
    clearInterval(timer);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const rec = t.im.state.uploads.at(-1);
    assert.equal(rec.size, total);
    assert.equal(rec.sha1, want.digest('hex'));
    const grew = (peak - base) / 1024 ** 2;
    assert.ok(grew < 256, `内存涨了 ${grew.toFixed(0)} MB`);
    const dir = t.nweb.app.backup.tmpDir;
    assert.ok(!existsSync(dir) || readdirSync(dir).length === 0, '直通不落盘');
  });

  describe('设备备份令牌', () => {
    let tok; let devId;
    test('签发（只认会话）：令牌只返回一次、库里只有哈希；列出不含令牌；令牌只能调备份接口', async () => {
      let r = await req(dad, 'POST', '/api/photos/backup/devices', { deviceName: "Owner A's iPhone · iOS 27.0", purpose: 'photo-background-upload' });
      assert.equal(r.status, 201);
      tok = r.body.token; devId = r.body.id;
      assert.match(tok, /^nweb_dev_[0-9A-Za-z]{43}$/);
      assert.equal(r.body.accountId, dadImmich().id);
      t.nweb.secrets.add(tok);
      assert.ok(!JSON.stringify(t.nweb.db.prepare('SELECT * FROM nweb_backup_device').all()).includes(tok));
      r = await req(dad, 'GET', '/api/photos/backup/devices');
      assert.equal(r.status, 200);
      assert.equal(r.body.devices.length, 1);
      assert.deepEqual(Object.keys(r.body.devices[0]).sort(), ['accountId', 'createdAt', 'deviceName', 'id', 'lastUsedAt', 'purpose', 'status']);
      assert.equal(r.body.devices[0].status, 'ok');
      assert.ok(!JSON.stringify(r.body).includes(tok));
      // 没绑定的不能签
      r = await req(kid, 'POST', '/api/photos/backup/devices', { deviceName: 'kid phone' });
      assert.equal(r.status, 403);
      r = await req(dad, 'POST', '/api/photos/backup/devices', { deviceName: '' });
      assert.equal(r.status, 400);
      // 令牌能用：config / check / assets / report
      r = await req({ bearer: tok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 200);
      assert.equal(r.body.accountId, dadImmich().id);
      r = await req({ bearer: tok }, 'POST', '/api/photos/backup/check', { items: [{ id: 'z', sha1: sha1(Buffer.from('z')) }] });
      assert.equal(r.status, 200);
      const bytes = jpeg('ext');
      // 扩展的请求：没有 Content-Type、没有哈希和账号，类型按 X-NWEB-UTI / 文件名推断
      r = await upload({ bearer: tok }, bytes, { name: 'IMG_7001', type: null, extra: { 'x-nweb-uti': 'public.heic', 'x-nweb-driver': 'ext' } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      const rec = t.im.state.uploads.at(-1);
      assert.equal(rec.fields.filename, 'IMG_7001.heic');
      assert.equal(rec.partType, 'image/heic');
      // 不能调别的：设备管理、时间线、动态
      r = await req({ bearer: tok }, 'GET', '/api/photos/backup/devices');
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, 'token_not_allowed');
      r = await req({ bearer: tok }, 'POST', '/api/photos/backup/devices', { deviceName: 'x' });
      assert.equal(r.status, 403);
      r = await req({ bearer: tok }, 'GET', '/api/photos/timeline');
      assert.equal(r.status, 401);
      r = await req({ bearer: tok }, 'GET', '/api/posts');
      assert.equal(r.status, 401);
      r = await req({ bearer: 'nweb_dev_' + 'x'.repeat(43) }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 401);
      assert.equal(r.body.error.code, 'bad_token');
      // 最近使用时间被记下
      r = await req(dad, 'GET', '/api/photos/backup/devices');
      assert.ok(r.body.devices[0].lastUsedAt);
    });

    test('个人访问令牌：要 photos:write', async () => {
      const mk = async (scopes) => (await req(dad, 'POST', '/api/tokens', { name: `t-${scopes.join('-')}`, expiresInDays: 7, scopes })).body.secret;
      const ro = await mk(['photos:read']);
      const rw = await mk(['photos:write']);
      t.nweb.secrets.add(ro); t.nweb.secrets.add(rw);
      let r = await req({ bearer: ro }, 'POST', '/api/photos/backup/check', { items: [{ id: 'z', sha1: sha1(Buffer.from('z')) }] });
      assert.equal(r.status, 403);
      assert.equal(r.body.error.code, 'token_scope');
      r = await req({ bearer: rw }, 'POST', '/api/photos/backup/check', { items: [{ id: 'z', sha1: sha1(Buffer.from('z')) }] });
      assert.equal(r.status, 200);
      r = await req({ bearer: rw }, 'POST', '/api/photos/backup/devices', { deviceName: 'x' });
      assert.equal(r.status, 403);
    });

    test('管理员只看得到数量；吊销后一律 401', async () => {
      let r = await req(admin, 'GET', '/api/admin/media/backup');
      assert.equal(r.status, 200);
      const row = r.body.members.find((m) => m.name === 'dad');
      assert.equal(row.devices, 1);
      assert.ok(r.body.totalDevices >= 1);
      assert.ok(!JSON.stringify(r.body).includes('iPhone'));
      r = await req(dad, 'GET', '/api/admin/media/backup');
      assert.equal(r.status, 403);
      r = await req(mom, 'DELETE', `/api/photos/backup/devices/${devId}`);
      assert.equal(r.status, 404, '别人的设备吊销不了');
      r = await req(dad, 'DELETE', `/api/photos/backup/devices/${devId}`);
      assert.equal(r.status, 204);
      r = await req({ bearer: tok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 401);
    });

    test('换绑到别的 Immich 账号 → 409 account_changed；解绑再绑 → 令牌作废；退出其他设备、停用成员 → 作废', async () => {
      const mint = async (b) => (await req(b, 'POST', '/api/photos/backup/devices', { deviceName: 'phone' })).body.token;
      // mom 换成 stranger 的 Key（不解绑直接覆盖）
      let mtok = await mint(mom);
      t.nweb.secrets.add(mtok);
      const k = t.im.issueKey(t.fam.stranger);
      let r = await req(mom, 'PUT', '/api/immich/binding', { apiKey: k.secret });
      assert.equal(r.status, 200);
      r = await req({ bearer: mtok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 409);
      assert.equal(r.body.error.code, 'account_changed');
      r = await req(mom, 'GET', '/api/photos/backup/devices');
      assert.equal(r.body.devices.find((d) => d.status === 'account_changed') !== undefined, true);
      // 解绑再绑回自己：旧令牌作废
      r = await req(mom, 'DELETE', '/api/immich/binding');
      assert.equal(r.status, 200);
      mom = await t.bound('mom');
      r = await req({ bearer: mtok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 401);
      // 新的能用；退出其他设备后作废
      mtok = await mint(mom);
      t.nweb.secrets.add(mtok);
      r = await req({ bearer: mtok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 200);
      r = await req(mom, 'POST', '/api/auth/sessions/revoke-others');
      assert.equal(r.status, 200);
      r = await req({ bearer: mtok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 401);
      // 停用成员
      const dtok = await mint(dad);
      t.nweb.secrets.add(dtok);
      t.nweb.setUser(t.users.dad.id, { rowStatus: 'ARCHIVED' });
      r = await req({ bearer: dtok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 401);
      t.nweb.setUser(t.users.dad.id, { rowStatus: 'NORMAL' });
      r = await req({ bearer: dtok }, 'GET', '/api/photos/backup/config');
      assert.equal(r.status, 200);
      t.dtok = dtok;
    });
  });

  describe('续传（苹果的照片后台上传扩展，17 §3）', () => {
    test('OPTIONS：开着续传 → 200 + Upload-Limit；不要登录', async () => {
      const r = await t.nweb.app.request('/api/photos/backup/assets', { method: 'OPTIONS' });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('upload-limit'), String(100 * 1024 ** 3));
    });

    test('早期草案写法（Upload-Incomplete）：POST 中途断 → HEAD 取偏移 → 偏移不对 409 → PATCH 续上 → 201 + 结果头；HEAD 完成后也带结果', async () => {
      const bytes = randomBytes(2 * 1024 * 1024 + 123);
      bytes[0] = 0xff; bytes[1] = 0xd8;
      const cut = 700 * 1024;
      let r = await upload({ bearer: t.dtok }, bytes, { name: 'IMG_8001.JPG', stream: streamOf(bytes, { failAfter: cut }), extra: { 'upload-incomplete': '?0', 'upload-draft-interop-version': '3' } });
      assert.equal(r.status, 400);
      const loc = r.headers.get('location');
      assert.match(loc, /^https:\/\/nweb\.test\/api\/photos\/backup\/uploads\/[A-Za-z0-9_-]{24}$/);
      const path = new URL(loc).pathname;
      r = await req({ bearer: t.dtok }, 'HEAD', path, undefined, { 'upload-draft-interop-version': '3' });
      assert.equal(r.status, 204);
      assert.equal(r.headers.get('upload-offset'), String(cut));
      assert.equal(r.headers.get('upload-incomplete'), '?1');
      assert.equal(r.headers.get('upload-draft-interop-version'), '3');
      // 别人看不到这个会话
      r = await req(mom, 'HEAD', path);
      assert.equal(r.status, 404);
      // 偏移不对
      r = await upload({ bearer: t.dtok }, bytes.subarray(cut + 1), { path, method: 'PATCH', extra: { 'upload-offset': String(cut + 1), 'upload-incomplete': '?0' } });
      assert.equal(r.status, 409);
      assert.equal(r.headers.get('upload-offset'), String(cut));
      const rest = bytes.subarray(cut);
      r = await upload({ bearer: t.dtok }, rest, { path, method: 'PATCH', type: 'application/offset+octet-stream', extra: { 'upload-offset': String(cut), 'upload-incomplete': '?0', 'upload-draft-interop-version': '3' } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.headers.get('upload-offset'), String(bytes.length));
      assert.equal(r.headers.get('upload-incomplete'), '?0');
      assert.equal(r.headers.get('x-nweb-status'), 'created');
      const id = r.headers.get('x-nweb-asset-id');
      const rec = t.im.state.uploads.at(-1);
      assert.equal(rec.sha1, sha1(bytes));
      assert.equal(rec.checksumHeader, sha1(bytes), '收全后自己算的哈希也转给了 Immich');
      assert.equal(rec.fields.filename, 'IMG_8001.JPG');
      assert.equal(rec.partType, 'image/jpeg', '会话里存的元数据用的是首次请求的头');
      r = await req({ bearer: t.dtok }, 'HEAD', path);
      assert.equal(r.status, 204);
      assert.equal(r.headers.get('upload-incomplete'), '?0');
      assert.equal(r.headers.get('x-nweb-asset-id'), id);
      // 临时文件已删
      assert.ok(!existsSync(`${t.nweb.app.backup.tmpDir}/${path.split('/').pop()}.part`));
      // 再 PATCH 一次（系统重放）：回同样的结果
      r = await upload({ bearer: t.dtok }, Buffer.alloc(0), { path, method: 'PATCH', length: 0, extra: { 'upload-offset': String(bytes.length), 'upload-incomplete': '?0' } });
      assert.equal(r.status, 201);
      assert.equal(r.headers.get('x-nweb-asset-id'), id);
    });

    test('新草案写法（Upload-Complete）：分两段主动传（?0 再 ?1）、长度未知也行；重复内容回 200 duplicate；DELETE 取消', async () => {
      const bytes = jpeg('resumable-new');
      let r = await upload(dad, bytes.subarray(0, 1000), { name: 'IMG_8002.JPG', length: 1000, extra: { 'upload-complete': '?0', 'upload-draft-interop-version': '6' } });
      assert.equal(r.status, 201);
      assert.equal(r.headers.get('upload-complete'), '?0');
      assert.equal(r.headers.get('upload-offset'), '1000');
      const path = new URL(r.headers.get('location')).pathname;
      r = await upload(dad, bytes.subarray(1000), { path, method: 'PATCH', type: 'application/partial-upload', extra: { 'upload-offset': '1000', 'upload-complete': '?1', 'upload-draft-interop-version': '6' } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      assert.equal(r.headers.get('upload-complete'), '?1');
      const first = r.headers.get('x-nweb-asset-id');
      // 同样的字节再走一遍续传：收全后算哈希 → 重复，不再传给 Immich
      const before = t.im.state.uploads.length;
      r = await upload(dad, bytes, { name: 'IMG_8002b.JPG', extra: { 'upload-complete': '?1' } });
      assert.equal(r.status, 200);
      assert.equal(r.headers.get('x-nweb-status'), 'duplicate');
      assert.equal(r.headers.get('x-nweb-asset-id'), first);
      assert.equal(t.im.state.uploads.length, before);
      // 取消
      r = await upload(dad, bytes.subarray(0, 10), { name: 'IMG_8003.JPG', length: 10, extra: { 'upload-complete': '?0' } });
      const p3 = new URL(r.headers.get('location')).pathname;
      r = await req(dad, 'DELETE', p3);
      assert.equal(r.status, 204);
      r = await req(dad, 'HEAD', p3);
      assert.equal(r.status, 404);
    });

    test('续传上传的实况照片也配对；错误（格式不支持）在发 104 之前就回', async () => {
      const v = await upload(dad, mov('RL'), { name: 'IMG_9001.MOV', type: 'video/quicktime', resource: 'live-video', live: 'RLIVE', extra: { 'upload-incomplete': '?0' } });
      assert.equal(v.status, 201);
      const p = await upload(dad, jpeg('RL'), { name: 'IMG_9001.HEIC', type: 'image/heic', resource: 'live-photo', live: 'RLIVE', extra: { 'upload-incomplete': '?0' } });
      assert.equal(p.status, 201);
      assert.equal(assetOf(p.headers.get('x-nweb-asset-id')).livePhotoVideoId, v.headers.get('x-nweb-asset-id'));
      const bad = await upload(dad, jpeg('bad'), { name: 'x.xyz', type: 'application/octet-stream', extra: { 'upload-incomplete': '?0' } });
      assert.equal(bad.status, 415);
      assert.equal(bad.headers.get('location'), null);
    });

    test('真的 HTTP 连接：104 在请求体传完之前就到，带 Location；之后才是最终响应', async () => {
      const server = serve({ fetch: t.nweb.app.fetch, port: 0, hostname: '127.0.0.1' });
      await new Promise((r) => server.once('listening', r));
      const port = server.address().port;
      try {
        const bytes = jpeg('wire');
        const sock = net.connect(port, '127.0.0.1');
        let got = '';
        const events = [];
        sock.on('data', (d) => { got += d.toString('latin1'); events.push(['data', got.length]); });
        const head = [
          'POST /api/photos/backup/assets HTTP/1.1', 'Host: nweb.test', `Authorization: Bearer ${t.dtok}`, 'Upload-Incomplete: ?0', 'Upload-Draft-Interop-Version: 3',
          `Content-Length: ${bytes.length}`, 'X-NWEB-Filename: IMG_WIRE%2EJPG', 'X-NWEB-Resource: photo', 'X-NWEB-Created: 2026-11-16T00:00:00Z', 'Content-Type: image/jpeg', '', '',
        ].join('\r\n');
        sock.write(head);
        sock.write(bytes.subarray(0, 100));
        const t0 = Date.now();
        while (!/HTTP\/1\.1 104 /.test(got) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
        assert.match(got, /^HTTP\/1\.1 104 Upload Resumption Supported\r\n/);
        assert.match(got, /\r\nlocation: https:\/\/nweb\.test\/api\/photos\/backup\/uploads\/[A-Za-z0-9_-]{24}\r\n/i);
        assert.ok(!/HTTP\/1\.1 20\d/.test(got), '最终响应还没来');
        sock.write(bytes.subarray(100));
        while (!/HTTP\/1\.1 201 /.test(got) && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 20));
        assert.match(got, /HTTP\/1\.1 201 Created\r\n/);
        assert.match(got, /x-nweb-status: created/i);
        assert.match(got, /upload-offset: \d+/i);
        sock.destroy();
      } finally {
        await new Promise((r) => server.close(r));
      }
    });

    // 替身代理按 nginx/openresty 1.29 的做法：上游回 103 以外的 1xx 就当最终响应，转给 HTTP/2 客户端成了流错误（PROTOCOL_ERROR）。
    async function viaH2Proxy(run) {
      const server = serve({ fetch: t.nweb.app.fetch, port: 0, hostname: '127.0.0.1' });
      await new Promise((r) => server.once('listening', r));
      const upstream = server.address().port;
      const infos = [];
      const proxy = http2.createServer((req, res) => {
        const headers = Object.fromEntries(Object.entries(req.headers).filter(([k]) => !k.startsWith(':')));
        Object.assign(headers, { host: 'nweb.test', 'x-forwarded-for': '203.0.113.9', 'x-real-ip': '203.0.113.9', 'x-forwarded-proto': 'https' });
        const up = http.request({ host: '127.0.0.1', port: upstream, method: req.method, path: req.url, headers });
        up.on('information', (i) => { infos.push(i.statusCode); res.stream.close(http2.constants.NGHTTP2_PROTOCOL_ERROR); up.destroy(); });
        up.on('response', (u) => { const h = { ...u.headers }; delete h.connection; delete h['keep-alive']; delete h['transfer-encoding']; res.writeHead(u.statusCode, h); u.pipe(res); });
        up.on('error', () => {});
        req.pipe(up);
      });
      await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
      const client = http2.connect(`http://127.0.0.1:${proxy.address().port}`);
      const h2 = (method, path, headers, body) => new Promise((resolve, reject) => {
        const s = client.request({ ':method': method, ':path': path, authorization: `Bearer ${t.dtok}`, ...headers });
        let status; let head;
        s.on('response', (h) => { status = h[':status']; head = h; });
        s.on('error', reject);
        s.on('close', () => (status ? resolve({ status, headers: head, rstCode: s.rstCode }) : reject(new Error(`stream closed ${s.rstCode}`))));
        s.resume();
        s.end(body);
      });
      try { await run(h2, infos); } finally {
        client.close();
        await new Promise((r) => proxy.close(r));
        await new Promise((r) => server.close(r));
      }
    }
    const meta = (name) => ({ 'x-nweb-filename': name.replace('.', '%2E'), 'x-nweb-resource': 'photo', 'x-nweb-created': '2026-11-21T00:00:00Z', 'content-type': 'image/jpeg' });

    test('HTTP/2 客户端经代理：不发 104；建会话 → HEAD → PATCH 传字节 → 完成，Immich 收到', async () => {
      await viaH2Proxy(async (h2, infos) => {
        const bytes = jpeg('h2-proxy');
        // 和 App 一样：先建空会话
        let r = await h2('POST', '/api/photos/backup/assets', { ...meta('IMG_H2.JPG'), 'content-length': '0', 'upload-length': String(bytes.length), 'upload-complete': '?0', 'upload-incomplete': '?1' }, Buffer.alloc(0));
        assert.equal(r.status, 201);
        const path = new URL(r.headers.location).pathname;
        r = await h2('HEAD', path, {});
        assert.equal(r.status, 204);
        assert.equal(r.headers['upload-offset'], '0');
        r = await h2('PATCH', path, { 'content-type': 'application/partial-upload', 'content-length': String(bytes.length), 'upload-offset': '0', 'upload-length': String(bytes.length), 'upload-complete': '?1', 'upload-incomplete': '?0' }, bytes);
        assert.equal(r.status, 201);
        assert.equal(r.headers['x-nweb-status'], 'created');
        assert.equal(t.im.state.uploads.at(-1).sha1, sha1(bytes));
        // 一次带全部字节的续传 POST 也一样
        const b2 = jpeg('h2-proxy-one');
        r = await h2('POST', '/api/photos/backup/assets', { ...meta('IMG_H2B.JPG'), 'content-length': String(b2.length), 'upload-complete': '?1', 'upload-draft-interop-version': '6' }, b2);
        assert.equal(r.status, 201);
        assert.match(r.headers.location, /\/api\/photos\/backup\/uploads\//);
        assert.equal(t.im.state.uploads.at(-1).sha1, sha1(b2));
        assert.deepEqual(infos, [], '代理没收到任何 1xx');
      });
    });

    test('HTTP/1.1 但带代理头（X-Forwarded-For）：不发 104，直接最终响应', async () => {
      const server = serve({ fetch: t.nweb.app.fetch, port: 0, hostname: '127.0.0.1' });
      await new Promise((r) => server.once('listening', r));
      try {
        const bytes = jpeg('h1-proxied');
        const infos = [];
        const res = await new Promise((resolve, reject) => {
          const q = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/photos/backup/assets', headers: {
            host: 'nweb.test', authorization: `Bearer ${t.dtok}`, 'x-forwarded-for': '203.0.113.9', 'upload-incomplete': '?0', 'content-length': String(bytes.length), ...meta('IMG_H1P.JPG') } });
          q.on('information', (i) => infos.push(i.statusCode));
          q.on('response', (r) => { r.resume(); r.on('end', () => resolve(r)); });
          q.on('error', reject);
          q.end(bytes);
        });
        assert.deepEqual(infos, []);
        assert.equal(res.statusCode, 201);
        assert.match(res.headers.location, /\/api\/photos\/backup\/uploads\//);
      } finally {
        await new Promise((r) => server.close(r));
      }
    });

    test('续传关掉（NWEB_BACKUP_RESUMABLE=off）：OPTIONS 501，带续传头也一律直通', async () => {
      const svc = t.nweb.app.backup;
      const cfg = t.nweb.app.live.config;
      const prev = cfg.backup;
      cfg.backup = { resumable: false, tmpDir: null };
      try {
        assert.equal(svc.resumableOn(), false);
        let r = await t.nweb.app.request('/api/photos/backup/assets', { method: 'OPTIONS' });
        assert.equal(r.status, 501);
        const bytes = jpeg('off');
        r = await upload(dad, bytes, { extra: { 'upload-incomplete': '?0' } });
        assert.equal(r.status, 201);
        assert.equal(r.headers.get('location'), null);
      } finally {
        cfg.backup = prev;
      }
    });

    test('清理：24 小时没动静的会话和没有会话的临时文件被删', async () => {
      const r = await upload(dad, jpeg('old').subarray(0, 50), { name: 'IMG_OLD.JPG', length: 50, extra: { 'upload-complete': '?0' } });
      const id = new URL(r.headers.get('location')).pathname.split('/').pop();
      const dir = t.nweb.app.backup.tmpDir;
      assert.ok(existsSync(`${dir}/${id}.part`));
      t.nweb.db.prepare('UPDATE nweb_backup_upload SET updated_at = updated_at - 90000 WHERE id = ?').run(id);
      assert.ok(t.nweb.app.backup.sweep() >= 1);
      assert.ok(!existsSync(`${dir}/${id}.part`));
      assert.equal(t.nweb.db.prepare('SELECT count(*) AS n FROM nweb_backup_upload WHERE id = ?').get(id).n, 0);
    });
  });

  test('进度上报：204；本人能看到各台设备的；10 分钟内重复上报不重写', async () => {
    let r = await req({ bearer: t.dtok }, 'POST', '/api/photos/backup/report', { deviceName: 'iPhone', model: 'iPhone18,1', os: 'iOS 27.0', counts: { total: 10, done: 9, failed: 1 }, lastRunAt: '2026-11-16T22:00:00Z', lastRunKind: 'extension' });
    assert.equal(r.status, 204);
    r = await req({ bearer: t.dtok }, 'POST', '/api/photos/backup/report', { deviceName: 'iPhone', counts: { total: 11, done: 11 } });
    assert.equal(r.status, 204);
    r = await req(dad, 'GET', '/api/photos/backup/reports');
    assert.equal(r.status, 200);
    assert.equal(r.body.devices.length, 1);
    assert.deepEqual(r.body.devices[0].counts, { total: 10, done: 9, failed: 1 });
    assert.equal(r.body.devices[0].lastRunKind, 'extension');
    r = await req({ bearer: t.dtok }, 'GET', '/api/photos/backup/reports');
    assert.equal(r.status, 403);
    r = await req(dad, 'POST', '/api/photos/backup/report', { counts: { total: -1 } });
    assert.equal(r.status, 400);
  });

  test('改过的照片：原图和编辑版各传一次，POST /stack 把编辑版作主图并进堆叠；再编辑一次并进同一堆叠；别人的 / 同一个 id 拒绝', async () => {
    const orig = jpeg('edit-orig'), edit1 = jpeg('edit-v1'), edit2 = jpeg('edit-v2');
    const ed = (version) => ({ 'x-nweb-version': version, 'x-nweb-edited': '1' });
    const a = await upload(dad, orig, { sha: sha1(orig), name: 'IMG_7001.HEIC', extra: ed('original') });
    const b = await upload(dad, edit1, { sha: sha1(edit1), name: 'FullSizeRender.JPG', extra: ed('current') });
    assert.equal(a.status, 201); assert.equal(b.status, 201);
    let r = await req(dad, 'POST', '/api/photos/backup/stack', { currentId: b.body.assetId, originalId: a.body.assetId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.status, 'stacked');
    assert.equal(r.body.primaryId, b.body.assetId);
    assert.equal(assetOf(a.body.assetId).stackId, assetOf(b.body.assetId).stackId);
    assert.equal(assetOf(b.body.assetId).stackPrimary, true);
    assert.equal(assetOf(a.body.assetId).stackPrimary, false);
    // 同一对再调：不变
    r = await req(dad, 'POST', '/api/photos/backup/stack', { currentId: b.body.assetId, originalId: a.body.assetId });
    assert.equal(r.body.status, 'unchanged');
    // 原图已备份过、之后又编辑：原图重复检查不重传（200 duplicate），新编辑版并进同一个堆叠，接替主图
    const again = await upload(dad, orig, { sha: sha1(orig), name: 'IMG_7001.HEIC', extra: ed('original') });
    assert.equal(again.status, 200);
    assert.equal(again.body.assetId, a.body.assetId);
    const c = await upload(dad, edit2, { sha: sha1(edit2), name: 'FullSizeRender.JPG', extra: ed('current') });
    r = await req(dad, 'POST', '/api/photos/backup/stack', { currentId: c.body.assetId, originalId: a.body.assetId });
    assert.equal(r.body.status, 'stacked');
    const sid = assetOf(c.body.assetId).stackId;
    assert.equal(assetOf(a.body.assetId).stackId, sid);
    assert.equal(assetOf(b.body.assetId).stackId, sid);
    assert.equal(assetOf(c.body.assetId).stackPrimary, true);
    assert.equal(assetOf(b.body.assetId).stackPrimary, false);
    // 校验：同一个 id、别人的资源、非法 id
    r = await req(dad, 'POST', '/api/photos/backup/stack', { currentId: c.body.assetId, originalId: c.body.assetId });
    assert.equal(r.status, 400);
    r = await req(dad, 'POST', '/api/photos/backup/stack', { currentId: 'nope', originalId: a.body.assetId });
    assert.equal(r.status, 400);
    const other = t.im.addAsset(t.fam.mom, {});
    r = await req(dad, 'POST', '/api/photos/backup/stack', { currentId: c.body.assetId, originalId: other.id });
    assert.equal(r.status, 404);
    r = await req(kid, 'POST', '/api/photos/backup/stack', { currentId: c.body.assetId, originalId: a.body.assetId });
    assert.equal(r.status, 403);
    // 没有 X-NWEB-Edited 的普通上传不受影响
    const plain = jpeg('plain-after-edit');
    r = await upload(dad, plain, { sha: sha1(plain) });
    assert.equal(r.status, 201);
  });

  test('照片来源不是 Immich：config 回 not_immich，上传 404 feature_unavailable', async () => {
    const b = browser(t.nweb); b.cookie = admin.cookie;
    let r = await b.req('PUT', '/api/admin/media/photos', { json: { source: null } });
    assert.equal(r.status, 200);
    r = await req(dad, 'GET', '/api/photos/backup/config');
    assert.equal(r.body.enabled, false);
    assert.equal(r.body.reason, 'not_immich');
    r = await upload(dad, jpeg('src'));
    assert.equal(r.status, 404);
    assert.equal(r.body.error.code, 'feature_unavailable');
    r = await b.req('PUT', '/api/admin/media/photos', { json: { source: 'immich' } });
    assert.equal(r.status, 200);
  });

  test('日志：只记路径和状态，没有文件名、令牌、哈希', () => {
    const logs = t.nweb.logs.join('\n');
    assert.ok(!logs.includes('IMG_8001'));
    assert.ok(!logs.includes('旅行'));
    assert.ok(!logs.includes('nweb_dev_'));
    // 续传会话里存的元数据：实况组号只有哈希
    const ups = JSON.stringify(t.nweb.db.prepare('SELECT meta_json FROM nweb_backup_upload').all());
    assert.ok(ups.includes('liveHash') && !ups.includes('RLIVE'));
  });
});
