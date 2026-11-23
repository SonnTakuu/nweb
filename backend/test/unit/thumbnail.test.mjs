// 第二批：动态附件的缩略图（04 §9.1）、上传时读宽高（原文件一字节不改，EXIF / GPS 全保留——产品决定 定）、SVG 的安全输出、sharp 不可用时的降级。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, utimesSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { makeNweb, browser, login, post, SHARP } from './helpers.mjs';
import { probeMp4 } from '../../src/imaging.mjs';

const sharp = SHARP;
let nweb, alice, A, B, anon;

async function setup(opts) {
  nweb = makeNweb(opts);
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1' });
  await nweb.addUser({ username: 'bob', password: 'bob-password-1' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
  anon = browser(nweb);
}

const img = (w, h, fmt, opts = {}) => {
  let s = sharp({ create: { width: w, height: h, channels: 3, background: { r: 200, g: 30, b: 30 } } });
  s = fmt === 'jpeg' ? s.jpeg() : fmt === 'png' ? s.png() : fmt === 'webp' ? s.webp() : fmt === 'gif' ? s.gif() : s.heif({ compression: 'av1' });
  if (opts.exif) s = s.withExif({ IFD0: { Copyright: 'secret-owner' }, IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '34/1 41/1 0/1' } });
  if (opts.orientation) s = s.withMetadata({ orientation: opts.orientation });
  return s.toBuffer();
};
// EXIF 里有没有 GPS IFD 的指针（标签 0x8825，大端或小端）。
const hasGpsIfd = (exif) => Boolean(exif) && (exif.includes(Buffer.from([0x88, 0x25])) || exif.includes(Buffer.from([0x25, 0x88])));

// 绕过上传处理，直接把原始字节作为附件挂到一条新动态上（测缩略图本身的转正、去元数据）。
async function rawAttachment(bytes, type, filename, visibility = 'workspace') {
  const a = nweb.store.attachments.create({ creatorId: alice.id, filename, type, bytes: new Uint8Array(bytes) });
  const r = await post(A, 'raw', { attachmentIds: [a.uid], visibility });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { att: a, url: r.body.post.attachments[0].url, post: r.body.post };
}
const thumb = (b, url) => b.req('GET', `${url}?thumbnail=true`);

describe('缩略图（sharp）', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  test('JPEG：按 EXIF 方向转正后缩到最长边 600；默认 WebP 不带任何元数据；缓存命中；别名 size=thumb 等已删', async () => {
    const raw = await img(1200, 800, 'jpeg', { exif: true, orientation: 6 });
    const m0 = await sharp(raw).metadata();
    assert.equal(m0.orientation, 6);
    assert.ok(hasGpsIfd(m0.exif));
    const { att, url } = await rawAttachment(raw, 'image/jpeg', 'p.jpg');
    const r = await thumb(B, url);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/webp');
    assert.equal(r.headers.get('vary'), 'Accept');
    assert.equal(r.headers.get('x-nweb-thumbnail'), 'generated');
    assert.match(r.headers.get('cache-control'), /^private/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    const m = await sharp(r.bytes).metadata();
    assert.deepEqual([m.width, m.height], [400, 600]); // 竖图（转正后 800×1200）限高 600
    assert.equal(m.exif, undefined);
    assert.equal(m.orientation, undefined);
    assert.equal(m.icc, undefined);
    assert.ok(existsSync(join(nweb.dataDir, '.thumbnail_cache', `${att.id}-t1.webp`)));
    const again = await B.req('GET', `${url}?thumbnail=true`);
    assert.equal(again.headers.get('x-nweb-thumbnail'), 'hit');
    assert.deepEqual(again.bytes, r.bytes);
    for (const q of ['size=thumb', 'size=sm', 'size=md', 'thumb=1']) {
      const o = await B.req('GET', `${url}?${q}`);
      assert.equal(o.headers.get('x-nweb-thumbnail'), null, q);
      assert.equal(o.bytes.length, raw.length, q);
    }
    // 不要缩略图 → 原文件
    const orig = await B.req('GET', url);
    assert.equal(orig.bytes.length, raw.length);
    assert.equal(orig.headers.get('x-nweb-thumbnail'), null);
    assert.equal(nweb.app.imaging.stats.generated, 1);
  });

  test('PNG / WebP / AV1 编码的 HEIF：默认都出不带元数据的 WebP；小图不放大', async () => {
    const png = await rawAttachment(await img(1500, 300, 'png'), 'image/png', 'w.png');
    let r = await thumb(B, png.url);
    assert.equal(r.headers.get('content-type'), 'image/webp');
    let m = await sharp(r.bytes).metadata();
    assert.deepEqual([m.format, m.width, m.height], ['webp', 600, 120]);
    const small = await rawAttachment(await img(100, 50, 'png'), 'image/png', 's.png');
    m = await sharp((await thumb(B, small.url)).bytes).metadata();
    assert.deepEqual([m.width, m.height], [100, 50]);
    const webp = await rawAttachment(await img(900, 900, 'webp'), 'image/webp', 'x.webp');
    r = await thumb(B, webp.url);
    assert.equal(r.headers.get('content-type'), 'image/webp');
    m = await sharp(r.bytes).metadata();
    assert.deepEqual([m.format, m.width, m.height], ['webp', 600, 600]);
    // 品牌改成 mif1 的 AV1 HEIF（嗅探成 image/heif）
    const heif = Buffer.from(await img(1000, 500, 'heif'));
    heif.write('mif1', 8, 'latin1');
    const h = await post(A, 'heif', { files: [{ bytes: heif, name: 'x.heif', type: 'image/heif' }] });
    assert.equal(h.body.post.attachments[0].type, 'image/heif');
    r = await thumb(B, h.body.post.attachments[0].url);
    assert.equal(r.headers.get('x-nweb-thumbnail'), 'generated');
    assert.equal(r.headers.get('content-type'), 'image/webp');
    m = await sharp(r.bytes).metadata();
    assert.deepEqual([m.format, m.width, m.height], ['webp', 600, 300]);
  });

  test('不支持或失败的预览：GIF / AVIF / 视频仍按原规则；图片失败不回 GPS 原件', async () => {
    const gif = await post(A, 'g', { files: [{ bytes: await img(800, 800, 'gif'), name: 'a.gif', type: 'image/gif' }] });
    let r = await thumb(B, gif.body.post.attachments[0].url);
    assert.equal(r.headers.get('x-nweb-thumbnail'), 'original');
    assert.equal(r.headers.get('x-nweb-thumbnail-reason'), 'unsupported_type');
    assert.equal(r.headers.get('content-type'), 'image/gif');
    assert.equal(gif.body.post.attachments[0].thumbnailUrl, null);
    const avif = await post(A, 'a', { files: [{ bytes: await img(800, 800, 'heif'), name: 'a.avif', type: 'image/avif' }] });
    assert.equal((await thumb(B, avif.body.post.attachments[0].url)).headers.get('x-nweb-thumbnail-reason'), 'unsupported_type');
    // 冒充 iPhone HEIC（ftyp heic + HEVC 数据）：解码失败 → 415，不回原件
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1'), Buffer.alloc(400, 7)]);
    const hp = await post(A, 'h', { files: [{ bytes: heic, name: 'IMG_0001.HEIC', type: 'image/heic' }] });
    assert.equal(hp.status, 201);
    assert.equal(hp.body.post.attachments[0].type, 'image/heic');
    assert.match(hp.body.post.attachments[0].thumbnailUrl, /\?thumbnail=true$/); // 前端照常用缩略图地址，拿不到时后端回原图
    r = await thumb(B, hp.body.post.attachments[0].url);
    assert.equal(r.status, 415);
    assert.equal(r.headers.get('x-nweb-thumbnail'), 'unavailable');
    assert.equal(r.headers.get('x-nweb-thumbnail-reason'), 'heic_unsupported');
    assert.equal(r.bytes.length, 0);
    // 坏 JPEG
    const broken = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.alloc(300, 1)]);
    const bp = await rawAttachment(broken, 'image/jpeg', 'b.jpg');
    r = await thumb(B, bp.url);
    assert.equal(r.status, 415);
    assert.equal(r.headers.get('x-nweb-thumbnail'), 'unavailable');
    assert.equal(r.headers.get('x-nweb-thumbnail-reason'), 'decode_error');
    assert.equal(r.bytes.length, 0);
    assert.equal((await thumb(B, bp.url)).headers.get('x-nweb-thumbnail-reason'), 'decode_error');
    // 失败的预览不接受 Range，也不回原件
    const part = await B.req('GET', `${bp.url}?thumbnail=true`, { headers: { range: 'bytes=0-3' } });
    assert.equal(part.status, 415);
    assert.equal(part.bytes.length, 0);
  });

  test('像素上限（防解压炸弹）：超了不解码、回原图；上传原样保存', async () => {
    nweb.cleanup();
    await setup({ imagingOpts: { maxPixels: 10_000 } });
    const big = await img(200, 200, 'png'); // 4 万像素
    const { url } = await rawAttachment(big, 'image/png', 'big.png');
    const r = await thumb(B, url);
    assert.equal(r.headers.get('x-nweb-thumbnail-reason'), 'too_many_pixels');
    assert.equal(nweb.app.imaging.stats.generated, 0);
    const withExif = await img(200, 200, 'jpeg', { exif: true });
    const up = await post(A, 'x', { files: [{ bytes: withExif, name: 'g.jpg', type: 'image/jpeg' }] });
    const a = up.body.post.attachments[0];
    assert.equal(a.size, withExif.length); // 原样保存
    assert.deepEqual([a.width, a.height], [200, 200]); // 宽高照样读出来（只读文件头）
  });

  test('缓存失效：原文件比缓存新时重新生成；删附件 / 删动态时删缓存', async () => {
    const { att, url, post: p } = await rawAttachment(await img(800, 400, 'png'), 'image/png', 'c.png');
    assert.equal((await thumb(B, url)).headers.get('x-nweb-thumbnail'), 'generated');
    assert.equal((await thumb(B, url)).headers.get('x-nweb-thumbnail'), 'hit');
    const file = join(nweb.dataDir, att.reference);
    const future = new Date(Date.now() + 60_000);
    utimesSync(file, future, future);
    assert.equal((await thumb(B, url)).headers.get('x-nweb-thumbnail'), 'generated');
    const cache = join(nweb.dataDir, '.thumbnail_cache', `${att.id}-t1.webp`);
    assert.ok(statSync(cache).mtimeMs >= statSync(file).mtimeMs);
    assert.equal((await thumb(B, url)).headers.get('x-nweb-thumbnail'), 'hit'); // 不会每次都重新生成
    assert.deepEqual(readdirSync(join(nweb.dataDir, '.thumbnail_cache')).filter((f) => f.includes('.tmp-')), []); // 没留临时文件
    assert.equal((await A.req('DELETE', `/api/posts/${p.id}`)).status, 200);
    assert.equal(existsSync(cache), false);
    // 单独删附件
    const form = new FormData();
    form.set('file', new File([await img(700, 700, 'png')], 'd.png', { type: 'image/png' }));
    const a2 = (await A.req('POST', '/api/attachments', { form })).body.attachment;
    assert.equal((await thumb(A, a2.url)).headers.get('x-nweb-thumbnail'), 'generated');
    const row = nweb.store.attachments.get(a2.id);
    assert.ok(existsSync(join(nweb.dataDir, '.thumbnail_cache', `${row.id}-t1.webp`)));
    await A.req('DELETE', `/api/attachments/${a2.id}`);
    assert.equal(existsSync(join(nweb.dataDir, '.thumbnail_cache', `${row.id}-t1.webp`)), false);
  });

  test('并发上限：名额用完且不排队时返回安全 unavailable（busy）', async () => {
    nweb.cleanup();
    await setup({ imagingOpts: { concurrency: 1, queueMax: 0 } });
    const one = await rawAttachment(await img(3000, 3000, 'png'), 'image/png', '1.png');
    const two = await rawAttachment(await img(3000, 3000, 'png'), 'image/png', '2.png');
    const im = nweb.app.imaging;
    const [x, y] = await Promise.all([
      im.thumbnail(nweb.store.attachments.get(one.att.uid), nweb.store.attachments.source(nweb.store.attachments.get(one.att.uid))),
      im.thumbnail(nweb.store.attachments.get(two.att.uid), nweb.store.attachments.source(nweb.store.attachments.get(two.att.uid))),
    ]);
    assert.equal(x.status, 'generated');
    assert.equal(y.unavailable, 'busy');
    assert.equal(im.semaphore.active, 0);
  });

  test('权限：和原图一样；公开动态的缩略图匿名可取（Cache-Control public），workspace 的匿名 404、登录接口匿名 401', async () => {
    const pub = await rawAttachment(await img(800, 800, 'jpeg'), 'image/jpeg', 'pub.jpg', 'public');
    const ws = await rawAttachment(await img(800, 800, 'jpeg'), 'image/jpeg', 'ws.jpg', 'workspace');
    const priv = await rawAttachment(await img(800, 800, 'jpeg'), 'image/jpeg', 'pv.jpg', 'private');
    let r = await anon.req('GET', `/api/public/att/${pub.att.uid}?thumbnail=true`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('cache-control'), /^public/);
    assert.equal((await sharp(r.bytes).metadata()).width, 600);
    assert.equal((await anon.req('GET', `/api/public/att/${ws.att.uid}?thumbnail=true`)).status, 404);
    assert.equal((await anon.req('GET', `${ws.url}?thumbnail=true`)).status, 401);
    const before = nweb.app.imaging.stats.generated;
    assert.equal((await thumb(B, priv.url)).status, 404);
    assert.equal(nweb.app.imaging.stats.generated, before); // 先查权限，看不到的不做任何图像处理
    // 公开列表里的附件带 thumbnailUrl（走 /api/public/att）
    const item = (await anon.req('GET', '/api/public/posts')).body.items[0];
    assert.equal(item.attachments[0].thumbnailUrl, `/api/public/att/${pub.att.uid}?thumbnail=true`);
  });

  test('公开动态里的视频附件始终 private,no-store；普通图片继续 public 缓存', async () => {
    const video = await rawAttachment(buildMp4({ width: 320, height: 180 }), 'video/mp4', 'clip.mp4', 'public');
    const image = await rawAttachment(await img(320, 180, 'jpeg'), 'image/jpeg', 'still.jpg', 'public');
    const videoUrl = `/api/public/att/${video.att.uid}`;
    assert.equal((await anon.req('GET', videoUrl)).headers.get('cache-control'), 'private, no-store');
    assert.equal((await anon.req('GET', `${videoUrl}?thumbnail=true`)).headers.get('cache-control'), 'private, no-store');
    assert.match((await anon.req('GET', `/api/public/att/${image.att.uid}`)).headers.get('cache-control'), /^public/);
  });
});

describe('上传时：原文件一字节不改（EXIF / GPS / 方向全保留）；读显示宽高；视频宽高', () => {
  beforeEach(() => setup());
  afterEach(() => nweb.cleanup());

  const sha = (b) => createHash('sha256').update(b).digest('hex');

  test('带 GPS 的 JPEG / PNG / WebP / AVIF 和 iPhone HEIC：取回的原图 SHA-256 与上传前相同；EXIF、GPS、方向都还在', async () => {
    const jpeg = await img(1200, 800, 'jpeg', { exif: true, orientation: 6 });
    const png = await img(640, 480, 'png', { exif: true });
    const webp = await img(500, 300, 'webp', { exif: true, orientation: 8 });
    const heif = await img(64, 48, 'heif', { exif: true });
    // 冒充 iPhone HEIC（ftyp heic + HEVC 数据 + 一段 GPS 字样）：预编译 sharp 解不了，原样保存
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic\0\0\0\0mif1heic', 'latin1'), Buffer.from('Exif\0\0GPSLatitude=34.69'), Buffer.alloc(400, 7)]);
    const files = [
      { bytes: jpeg, name: 'gps.jpg', type: 'image/jpeg', want: [800, 1200] },  // 方向 6：显示宽高对调
      { bytes: png, name: 'gps.png', type: 'image/png', want: [640, 480] },
      { bytes: webp, name: 'gps.webp', type: 'image/webp', want: [300, 500] },  // 方向 8：对调
      { bytes: heif, name: 'gps.avif', type: 'image/avif', want: [64, 48] }, // sharp 编出的 AV1 HEIF 品牌是 avif
      { bytes: heic, name: 'IMG_0001.HEIC', type: 'image/heic', want: [null, null] },
    ];
    const r = await post(A, 'x', { files });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const atts = r.body.post.attachments;
    for (const [i, f] of files.entries()) {
      const a = atts[i];
      assert.equal(a.type, f.type, f.name);
      const stored = await B.req('GET', a.url);
      assert.equal(sha(stored.bytes), sha(f.bytes), `${f.name} 的原图被改了`);
      assert.equal(a.size, f.bytes.length);
      assert.deepEqual([a.width, a.height], f.want, `${f.name} 的显示宽高`);
      if (f.type !== 'image/heic') {
        const m = await sharp(stored.bytes).metadata();
        assert.ok(m.exif, `${f.name} 的 EXIF 没了`);
      }
    }
    const m = await sharp((await B.req('GET', atts[0].url)).bytes).metadata();
    assert.equal(m.orientation, 6, '原图不转正');
    assert.deepEqual([m.width, m.height], [1200, 800]);
    assert.ok(hasGpsIfd(m.exif), 'GPS 要保留');
    assert.ok((await B.req('GET', atts[0].url)).bytes.includes(Buffer.from('secret-owner')));
    const rows = nweb.db.prepare('SELECT width, height FROM nweb_attachment_meta ORDER BY attachment_id').all().map((x) => [x.width, x.height]);
    assert.deepEqual(rows, files.filter((f) => f.want[0]).map((f) => f.want));
    // 缩略图不依赖「原图已转正」：自己按方向转正、不带任何元数据
    const t = await thumb(B, atts[0].url);
    assert.equal(t.headers.get('x-nweb-thumbnail'), 'generated');
    const tm = await sharp(t.bytes).metadata();
    assert.deepEqual([tm.width, tm.height], [400, 600]);
    assert.equal(tm.exif, undefined);
    assert.equal(tm.orientation, undefined);
    const tw = await sharp((await thumb(B, atts[2].url)).bytes).metadata();
    assert.deepEqual([tw.format, tw.width, tw.height, tw.exif], ['webp', 300, 500, undefined]); // 方向 8 转正后 300×500（不放大）
    // HEIC：当前合成样本没有原生解码器注入，预览不可用且不回 GPS 原件
    const th = await thumb(B, atts[4].url);
    assert.equal(th.status, 415);
    assert.equal(th.headers.get('x-nweb-thumbnail'), 'unavailable');
    assert.equal(th.headers.get('x-nweb-thumbnail-reason'), 'heic_unsupported');
    assert.equal(th.bytes.length, 0);
  });

  test('附件管理接口（POST /api/attachments）同样原样保存并带宽高', async () => {
    const raw = await img(1200, 800, 'jpeg', { exif: true, orientation: 6 });
    const form = new FormData();
    form.set('file', new File([raw], 'g.jpg', { type: 'image/jpeg' }));
    const pa = (await A.req('POST', '/api/attachments', { form })).body.attachment;
    assert.deepEqual([pa.width, pa.height, pa.memoId], [800, 1200, null]);
    assert.equal(sha((await A.req('GET', pa.url)).bytes), sha(raw));
    assert.deepEqual((await A.req('GET', `/api/attachments/${pa.id}`)).body.attachment.width, 800);
  });

  test('MP4 / MOV：从 moov/trak/tkhd 读宽高（含 90° 旋转矩阵、moov 在文件末尾）；解析不了就是 null', async () => {
    const mp4 = buildMp4({ width: 1920, height: 1080 });
    assert.deepEqual(probeMp4(mp4), { width: 1920, height: 1080 });
    assert.deepEqual(probeMp4(buildMp4({ width: 1920, height: 1080, rotate90: true })), { width: 1080, height: 1920 });
    assert.deepEqual(probeMp4(buildMp4({ width: 640, height: 480, mdatFirst: true, version: 1 })), { width: 640, height: 480 });
    assert.equal(probeMp4(new Uint8Array([0, 0, 0, 8, 0x66, 0x74, 0x79, 0x70])), null);
    assert.equal(probeMp4(new Uint8Array(3)), null);
    const r = await post(A, 'v', { files: [{ bytes: buildMp4({ width: 1280, height: 720, rotate90: true }), name: 'v.mp4', type: 'video/mp4' }] });
    const a = r.body.post.attachments[0];
    assert.equal(a.type, 'video/mp4');
    assert.deepEqual([a.width, a.height, a.thumbnailUrl], [720, 1280, null]);
  });
});

describe('SVG 与 sharp 不可用', () => {
  afterEach(() => nweb.cleanup());

  test('SVG（上传白名单外；迁移来的旧数据）：不走 sharp，强制下载 + octet-stream + 严格 CSP', async () => {
    await setup();
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
    const up = await post(A, 's', { files: [{ bytes: svg, name: 'x.svg', type: 'image/svg+xml' }] });
    assert.equal(up.body.error.code, 'bad_file_type');
    const { url } = await rawAttachment(svg, 'image/svg+xml', 'x.svg');
    for (const u of [url, `${url}?thumbnail=true`]) {
      const r = await B.req('GET', u);
      assert.equal(r.headers.get('content-type'), 'application/octet-stream');
      assert.match(r.headers.get('content-disposition'), /^attachment/);
      assert.match(r.headers.get('content-security-policy'), /default-src 'none'/);
    }
    assert.equal((await B.req('GET', `${url}?thumbnail=true`)).headers.get('x-nweb-thumbnail-reason'), 'unsupported_type');
    assert.equal(nweb.app.imaging.stats.generated, 0);
  });

  test('sharp 不可用：图片预览明确 unavailable 且不回原图，上传照常（图片没有宽高），视频宽高照读', async () => {
    await setup({ sharp: null });
    assert.equal(nweb.app.imaging.available, false);
    const raw = await img(1200, 800, 'jpeg', { exif: true, orientation: 6 });
    const r = await post(A, 'x', { files: [{ bytes: raw, name: 'a.jpg', type: 'image/jpeg' }, { bytes: buildMp4({ width: 320, height: 240 }), name: 'v.mp4', type: 'video/mp4' }] });
    assert.equal(r.status, 201);
    const [a, v] = r.body.post.attachments;
    assert.deepEqual([a.width, a.height, a.size], [null, null, raw.length]);
    assert.deepEqual([v.width, v.height], [320, 240]);
    const t = await thumb(B, a.url);
    assert.equal(t.status, 415);
    assert.equal(t.headers.get('x-nweb-thumbnail'), 'unavailable');
    assert.equal(t.headers.get('x-nweb-thumbnail-reason'), 'sharp_unavailable');
    assert.equal(t.bytes.length, 0);
  });
});

// ---- 测试用的最小 MP4：ftyp + moov{ mvhd, trak{ tkhd } } (+ mdat) ----
function box(type, ...parts) {
  const body = Buffer.concat(parts.map((p) => Buffer.from(p)));
  const head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8, 0);
  head.write(type, 4, 'latin1');
  return Buffer.concat([head, body]);
}
function buildMp4({ width, height, rotate90 = false, mdatFirst = false, version = 0 }) {
  const fix = (n) => { const b = Buffer.alloc(4); b.writeInt32BE(Math.round(n * 65536)); return b; };
  const matrix = rotate90 ? [0, 1, 0, -1, 0, 0, 0, 0, 1] : [1, 0, 0, 0, 1, 0, 0, 0, 1];
  const m = Buffer.concat(matrix.map((v, i) => (i % 3 === 2 ? (() => { const b = Buffer.alloc(4); b.writeInt32BE(v * 0x40000000); return b; })() : fix(v))));
  const pre = version === 1 ? Buffer.alloc(4 + 8 + 8 + 4 + 4 + 8) : Buffer.alloc(4 + 4 + 4 + 4 + 4 + 4);
  pre[0] = version;
  const tkhd = box('tkhd', pre, Buffer.alloc(8), Buffer.alloc(8), m, fix(width), fix(height));
  const audio = box('trak', box('tkhd', Buffer.alloc(pre.length), Buffer.alloc(16), m, fix(0), fix(0)));
  const moov = box('moov', box('mvhd', Buffer.alloc(100)), audio, box('trak', tkhd));
  const ftyp = box('ftyp', Buffer.from('isom\0\0\0\0isomiso2mp41', 'latin1'));
  const mdat = box('mdat', Buffer.alloc(64, 9));
  return new Uint8Array(mdatFirst ? Buffer.concat([ftyp, mdat, moov]) : Buffer.concat([ftyp, moov, mdat]));
}
