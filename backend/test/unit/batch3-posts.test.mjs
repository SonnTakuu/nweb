// 第三批 B1–B5：动态全文搜索（FTS 与 LIKE 两条路、可见性含评论命中、附件文件名、与筛选组合、高亮位置、游标、回填迁移）、
// 统计（口径、时区、公开版）、快捷筛选（校验、排序、只管自己的）、标签改名 / 删除（预览、事务、可续做、代码里的不动）、引用关系（可见性、清理）。
// 注意：测试里不在含随机串的文本上搜短子串；断言用确定的内容。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, browser, login, post, tempDb, PNG } from './helpers.mjs';
import { migrate, MIGRATIONS } from '../../src/db.mjs';
import { highlightRanges, snippetAround, parseTerms, LIKE_SCAN_MAX } from '../../src/store/search.mjs';
import { parseTz, tzSegments } from '../../src/store/stats.mjs';
import { findTagSpans, rewrite } from '../../src/store/tag-ops.mjs';

let nweb, alice, bob, admin, A, B, M, anon;
beforeEach(async () => {
  nweb = makeNweb();
  alice = await nweb.addUser({ username: 'alice', password: 'alice-password-1', nickname: 'Alice' });
  bob = await nweb.addUser({ username: 'bob', password: 'bob-password-1', nickname: 'Bob' });
  admin = await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', 'alice-password-1');
  B = await login(nweb, 'bob', 'bob-password-1');
  M = await login(nweb, 'boss', 'boss-password-1');
  anon = browser(nweb);
});
afterEach(() => nweb.cleanup());

const mk = async (b, content, opts) => {
  const r = await post(b, content, opts);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.post;
};
const comment = async (b, postId, content) => {
  const form = new FormData();
  form.set('content', content);
  const r = await b.req('POST', `/api/posts/${postId}/comments`, { form });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body.comment;
};
const search = (b, q, extra = '') => b.req('GET', `/api/posts/search?q=${encodeURIComponent(q)}${extra}`);
const contents = (r) => r.body.items.map((p) => p.content);

describe('B1 搜索', () => {
  test('FTS（≥3 字）与 LIKE（1–2 字）两条路；大小写不敏感（含非 ASCII）；多个词 AND；高亮位置对得上原文', async () => {
    await mk(A, '今天去例示城公园散步');
    await mk(A, 'Grüße aus München');
    await mk(A, 'Metro castle walk');
    await mk(A, '无关的内容');
    let r = await search(A, '例示城');
    assert.deepEqual([contents(r), r.body.engine, r.body.limited], [['今天去例示城公园散步'], 'fts', false]);
    const m = r.body.items[0].match[0];
    assert.equal(m.in, 'content');
    assert.deepEqual(m.ranges, [[3, 6]]);
    assert.equal(r.body.items[0].content.slice(3, 6), '例示城');
    r = await search(A, '例示');
    assert.deepEqual([contents(r), r.body.engine], [['今天去例示城公园散步'], 'like']);
    r = await search(A, 'GRÜßE');
    assert.deepEqual(contents(r), ['Grüße aus München'], '非 ASCII 的大小写也折叠');
    r = await search(A, 'metro WALK');
    assert.deepEqual([contents(r), r.body.engine], [['Metro castle walk'], 'fts']);
    assert.deepEqual(r.body.items[0].match[0].ranges, [[0, 5], [13, 17]]);
    r = await search(A, 'metro 无关');
    assert.deepEqual([contents(r), r.body.engine], [[], 'mixed']);
    r = await search(A, '城 散步'); // 两个短词：LIKE
    assert.deepEqual([contents(r), r.body.engine], [['今天去例示城公园散步'], 'like']);
    for (const bad of ['', '   ', 'a b c d e f', 'x'.repeat(101)]) assert.equal((await search(A, bad)).body.error.code, 'bad_query', JSON.stringify(bad));
  });

  test('可见性不越权：别人的 private、归档的、评论里的（含看不到的动态下的评论）都按规则；匿名版只搜公开的', async () => {
    const pub = await mk(B, '公开的 marmalade 动态', { visibility: 'public' });
    const ws = await mk(B, 'workspace 的动态', { visibility: 'workspace' });
    await mk(B, '私密的 marmalade', { visibility: 'private' });
    const arch = await mk(B, '归档的 marmalade', { visibility: 'workspace' });
    await B.req('PUT', `/api/posts/${arch.id}/archive`, { json: { archived: true } });
    const priv = await mk(B, 'bob 的私密动态', { visibility: 'private' });
    await comment(B, priv.id, '私密动态下的 marmalade 评论');
    const c1 = await comment(A, ws.id, '我在 workspace 动态下说 marmalade');
    await comment(A, pub.id, '公开动态下的 marmalade 评论');
    // alice：公开的（正文命中 + 评论命中，合成一条）、workspace 的（评论命中）
    let r = await search(A, 'marmalade');
    assert.deepEqual(contents(r).sort(), ['workspace 的动态', '公开的 marmalade 动态'].sort());
    const wsHit = r.body.items.find((p) => p.id === ws.id);
    assert.deepEqual(wsHit.match.map((x) => x.in), ['comment']);
    assert.equal(wsHit.match[0].commentId, c1.id);
    assert.equal(wsHit.match[0].snippet.slice(...wsHit.match[0].ranges[0]), 'marmalade');
    const pubHit = r.body.items.find((p) => p.id === pub.id);
    assert.deepEqual(pubHit.match.map((x) => x.in), ['content', 'comment']);
    // bob：还有自己的私密、自己私密动态下的评论；归档的不在
    r = await search(B, 'marmalade');
    assert.equal(r.body.items.length, 4);
    assert.ok(!contents(r).includes('归档的 marmalade'));
    // 管理员看不到 bob 的私密（含私密动态下的评论命中）
    r = await search(M, 'marmalade');
    assert.deepEqual(contents(r).sort(), ['workspace 的动态', '公开的 marmalade 动态'].sort());
    // 匿名：只有公开的
    r = await anon.req('GET', '/api/public/posts/search?q=marmalade');
    assert.deepEqual(contents(r), ['公开的 marmalade 动态']);
    assert.deepEqual(r.body.items[0].match.map((x) => x.in), ['content', 'comment']);
    assert.ok(!('authorId' in r.body.items[0]) && !('fav' in r.body.items[0]));
    // 改成 private 后别人搜不到（评论跟着动态的可见范围走）
    await B.req('PATCH', `/api/posts/${ws.id}`, { json: { visibility: 'private' } });
    assert.ok(!contents(await search(A, 'marmalade')).includes('workspace 的动态'));
    // 删掉之后索引也没了
    await B.req('DELETE', `/api/posts/${pub.id}`);
    assert.equal(nweb.db.prepare('SELECT count(*) AS n FROM nweb_memo_fts WHERE rowid = ?').get(nweb.store.memos.getRow(pub.id)?.id ?? -1).n, 0);
    assert.ok(!contents(await search(B, 'marmalade')).includes('公开的 marmalade 动态'));
  });

  test('附件文件名纳入；编辑正文、换附件、删附件后索引跟着变', async () => {
    const p = await mk(A, '带个文件', { files: [{ bytes: PNG, name: 'quarterly-report.png', type: 'image/png' }] });
    let r = await search(A, 'quarterly');
    assert.deepEqual(r.body.items[0].match.map((x) => [x.in, x.filename ?? null]), [['attachment', 'quarterly-report.png']]);
    assert.deepEqual(r.body.items[0].match[0].ranges, [[0, 9]]);
    assert.equal((await search(A, '季度')).body.items.length, 0);
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '季度报告在这里' } });
    assert.equal((await search(A, '季度')).body.items.length, 1);
    assert.equal((await search(A, '带个文件')).body.items.length, 0, '旧正文不再命中');
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { attachmentIds: [] } });
    assert.equal((await search(A, 'quarterly')).body.items.length, 0, '解绑后文件名不再命中');
    const att = p.attachments[0].id;
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { attachmentIds: [att] } });
    assert.equal((await search(A, 'quarterly')).body.items.length, 1);
    assert.equal((await A.req('DELETE', `/api/attachments/${att}`)).status, 200);
    assert.equal((await search(A, 'quarterly')).body.items.length, 0, '删附件后文件名不再命中');
  });

  test('与筛选组合（tag / visibility / has / from / to / sort）；游标分页不重不漏；不返回总数', async () => {
    for (let i = 0; i < 7; i++) await mk(A, `pumpkin 第${i}条 ${i % 2 ? '#odd' : '#even'}`, { visibility: i < 3 ? 'public' : 'workspace' });
    await mk(A, 'pumpkin with [link](https://example.com)');
    let r = await search(A, 'pumpkin', '&tag=odd');
    assert.equal(r.body.items.length, 3);
    r = await search(A, 'pumpkin', '&visibility=public');
    assert.equal(r.body.items.length, 3);
    r = await search(A, 'pumpkin', '&has=link');
    assert.deepEqual(contents(r), ['pumpkin with [link](https://example.com)']);
    const seen = [];
    let cursor = '';
    for (let n = 0; n < 10; n++) {
      r = await search(A, 'pumpkin', `&limit=3&sort=asc${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...r.body.items.map((p) => p.id));
      assert.ok(!('total' in r.body));
      if (!r.body.nextCursor) break;
      cursor = r.body.nextCursor;
    }
    assert.equal(seen.length, 8);
    assert.equal(new Set(seen).size, 8);
    assert.equal((await search(A, 'pumpkin', '&cursor=bad')).body.error.code, 'bad_cursor');
    assert.equal((await search(A, 'pumpkin', '&has=nope')).body.error.code, 'bad_filter');
  });

  test('LIKE 的上限：只扫最近 LIKE_SCAN_MAX 条，limited = true；长词不受这个上限', async () => {
    const p = await mk(A, '很早的一条 zq');
    const t = Math.floor(Date.now() / 1000);
    const ins = nweb.db.prepare(`INSERT INTO memo (uid, creator_id, created_ts, updated_ts, content, visibility, payload) VALUES (?, ?, ?, ?, ?, 'PROTECTED', '{}')`);
    nweb.db.exec('BEGIN');
    for (let i = 0; i < LIKE_SCAN_MAX; i++) ins.run(`fill${i}`, alice.id, t, t, `填充 ${i}`);
    nweb.db.exec('COMMIT');
    let r = await search(A, 'zq');
    assert.deepEqual([r.body.items.length, r.body.engine, r.body.limited], [0, 'like', true], '最早那条超出了扫描范围');
    r = await search(A, '很早的');
    assert.deepEqual([r.body.items.map((x) => x.id), r.body.engine], [[p.id], 'fts']);
  });

  test('迁移 v42 给已有数据回填索引（动态、评论、附件文件名）', () => {
    const t = tempDb();
    try {
      migrate(t.db, MIGRATIONS.filter((m) => m.version < 42));
      t.db.exec(`INSERT INTO user (username, role, password_hash) VALUES ('u', 'USER', 'x');
        INSERT INTO memo (uid, creator_id, content) VALUES ('m1', 1, '旧数据 lighthouse'), ('m2', 1, '评论 harbour');
        INSERT INTO memo_relation (memo_id, related_memo_id, type) VALUES (2, 1, 'COMMENT');
        INSERT INTO attachment (uid, creator_id, filename, type, size, memo_id, storage_type, reference) VALUES ('a1', 1, 'sunset-photo.jpg', 'image/jpeg', 1, 1, 'LOCAL', 'x');`);
      migrate(t.db);
      const q = (s) => t.db.prepare('SELECT rowid FROM nweb_memo_fts WHERE nweb_memo_fts MATCH ?').all(`"${s}"`).map((r) => r.rowid);
      assert.deepEqual(q('lighthouse'), [1]);
      assert.deepEqual(q('harbour'), [2]);
      assert.deepEqual(q('sunset'), [1]);
    } finally { t.cleanup(); }
  });

  test('高亮与片段的纯函数', () => {
    assert.deepEqual(highlightRanges('abcABCabc', ['bc']), [[1, 3], [4, 6], [7, 9]]);
    assert.deepEqual(highlightRanges('aaaa', ['aa', 'a']), [[0, 4]]);
    assert.deepEqual(highlightRanges('😀猫猫', ['猫']), [[2, 4]]); // UTF-16 下标（emoji 占 2），相邻的合并
    const long = `${'前'.repeat(200)}KEY${'后'.repeat(200)}`;
    const sn = snippetAround(long, ['key']);
    assert.ok(sn.cutStart && sn.cutEnd && sn.text.length <= 120);
    assert.equal(sn.text.slice(...sn.ranges[0]), 'KEY');
    assert.deepEqual(parseTerms('  a  b '), ['a', 'b']);
    assert.equal(parseTerms('x\u0001'), null);
  });
});

describe('B2 统计', () => {
  const at = (iso) => Math.floor(Date.parse(iso) / 1000);
  const put = (uid, creator, iso, { visibility = 'PROTECTED', payload = '{"property":{}}', status = 'NORMAL', pinned = 0 } = {}) => nweb.db.prepare(
    `INSERT INTO memo (uid, creator_id, created_ts, updated_ts, row_status, content, visibility, pinned, payload) VALUES (?, ?, ?, ?, ?, 'x', ?, ?, ?)`,
  ).run(uid, creator, at(iso), at(iso), status, visibility, pinned, payload);

  test('按天：时区偏移与 IANA 时区（夏令时）都对；默认 scope=mine（含 private，不含归档、评论、别人的）', async () => {
    put('s1', alice.id, '2026-03-07T15:30:00Z'); // 东京 3-8 00:30；UTC 3-7
    put('s2', alice.id, '2026-03-07T14:59:00Z', { visibility: 'PRIVATE' }); // 东京 3-7 23:59
    put('s3', alice.id, '2026-03-08T10:30:00Z'); // 纽约：夏令时 3-8 07:00 UTC 开始 → EDT 06:30
    put('s4', alice.id, '2026-03-08T06:30:00Z'); // 纽约 EST 01:30 3-8
    put('s5', alice.id, '2026-03-07T12:00:00Z', { status: 'ARCHIVED' });
    put('s6', bob.id, '2026-03-07T12:00:00Z');
    const q = (tz) => A.req('GET', `/api/posts/stats?from=2026-03-01T00:00:00Z&to=2026-03-15T00:00:00Z&tz=${encodeURIComponent(tz)}`);
    let r = await q('+09:00');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.days, [{ date: '2026-03-07', count: 1 }, { date: '2026-03-08', count: 3 }]);
    assert.deepEqual([r.body.total, r.body.rangeTotal, r.body.scope], [4, 4, 'mine']);
    r = await q('UTC');
    assert.deepEqual(r.body.days, [{ date: '2026-03-07', count: 2 }, { date: '2026-03-08', count: 2 }]);
    r = await q('America/New_York');
    assert.deepEqual(r.body.days, [{ date: '2026-03-07', count: 2 }, { date: '2026-03-08', count: 2 }]);
    // 纽约 3-8 当地 06:30（EDT）与 01:30（EST）都是 3-8；3-7T15:30Z 是 10:30 EST（3-7）
    const ny = parseTz('America/New_York');
    assert.equal(ny(at('2026-03-08T06:30:00Z')), -5 * 3600);
    assert.equal(ny(at('2026-03-08T07:30:00Z')), -4 * 3600);
    const segs = tzSegments(ny, at('2026-03-01T00:00:00Z'), at('2026-03-15T00:00:00Z'));
    assert.deepEqual(segs.map((s) => s.off), [-5 * 3600, -4 * 3600]);
    assert.equal(segs[0].end, at('2026-03-08T07:00:00Z'));
    for (const bad of ['+25:00', 'Mars/Base', 'x;y']) assert.equal((await q(bad)).body.error.code, 'bad_filter', bad);
  });

  test('属性计数、置顶、标签、附件；scope=visible 与 user=<id>（别人主页只数 workspace / public）；公开版必须给 user、只数公开的', async () => {
    await mk(A, '#a #b [x](https://e.com)');
    await mk(A, '- [ ] todo #a', { visibility: 'private' });
    const p = await mk(A, '`code` #c', { visibility: 'public', files: [{ bytes: PNG, name: 'p.png', type: 'image/png' }] });
    await A.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: true } });
    await mk(B, 'bob 的 #a', { visibility: 'workspace' });
    let r = await A.req('GET', '/api/posts/stats');
    assert.deepEqual([r.body.total, r.body.pinned], [3, 1]);
    assert.deepEqual(r.body.property, { link: 1, task: 1, code: 1, todo: 1, attachment: 1 });
    assert.deepEqual(r.body.tags, [{ tag: 'a', count: 2 }, { tag: 'b', count: 1 }, { tag: 'c', count: 1 }]);
    assert.equal(r.body.days.reduce((n, d) => n + d.count, 0), 3, '默认最近一年');
    assert.equal(r.body.weekStartDayOffset, 0);
    r = await A.req('GET', '/api/posts/stats?scope=visible');
    assert.equal(r.body.total, 4);
    r = await B.req('GET', `/api/posts/stats?user=${alice.id}`);
    assert.deepEqual([r.body.scope, r.body.total], ['user', 2], 'bob 看 alice 的主页：不含 private');
    r = await A.req('GET', `/api/posts/stats?user=alice`);
    assert.equal(r.body.total, 3, '本人看自己的主页 = mine');
    r = await anon.req('GET', '/api/public/posts/stats?user=alice');
    assert.deepEqual([r.body.total, r.body.tags], [1, [{ tag: 'c', count: 1 }]]);
    assert.equal(r.body.userId, alice.id); // 保留（0.6.3 核对）：访客主页用它调 GET /api/public/posts?creator=<id> 列这个人的公开动态
    assert.equal((await anon.req('GET', '/api/public/posts/stats')).body.error.code, 'bad_filter');
    assert.equal((await anon.req('GET', '/api/public/posts/stats?user=nobody')).status, 404);
    assert.equal((await A.req('GET', '/api/posts/stats?scope=all')).body.error.code, 'bad_filter');
    assert.equal((await A.req('GET', '/api/posts/stats?from=2020-01-01T00:00:00Z&to=2026-01-01T00:00:00Z')).body.error.code, 'bad_filter', '范围太长');
    // 周起始日来自实例设置
    await M.req('PUT', '/api/admin/instance/general', { json: { weekStartDayOffset: 1 } });
    assert.equal((await A.req('GET', '/api/posts/stats')).body.weekStartDayOffset, 1);
  });
});

describe('B3 快捷筛选', () => {
  test('增删改查与排序；条件规范化；校验与列表参数一致；只能管自己的；上限', async () => {
    let r = await A.req('POST', '/api/posts/shortcuts', { json: { title: '  旅行  ', filter: { tags: ['#travel', 'travel', ' '], has: ['task', 'task'], visibilities: ['public'], sort: 'desc', pinnedFirst: false, q: '例示市' } } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const s1 = r.body.shortcut;
    assert.deepEqual([s1.title, s1.filter], ['旅行', { tags: ['travel'], visibilities: ['public'], has: ['task'], q: '例示市' }]);
    const s2 = (await A.req('POST', '/api/posts/shortcuts', { json: { title: '本月', filter: { from: 1767225600, to: 1769904000, sort: 'asc' } } })).body.shortcut;
    assert.deepEqual(s2.filter, { from: 1767225600, to: 1769904000, sort: 'asc' });
    const bad = [
      { title: '', filter: {} }, { title: 'x', filter: { nope: 1 } }, { title: 'x', filter: { has: ['nope'] } }, { title: 'x', filter: { visibilities: ['family'] } },
      { title: 'x', filter: { from: 10, to: 5 } }, { title: 'x', filter: { tags: ['a', 'b', 'c', 'd', 'e', 'f'] } }, { title: 'x', filter: { q: 'a b c d e f' } },
      { title: 'x', filter: { sort: 'up' } }, { title: 'x', filter: { from: '2026' } }, { title: 'x'.repeat(65) }, { title: 'x', extra: 1 },
    ];
    for (const b of bad) assert.equal((await A.req('POST', '/api/posts/shortcuts', { json: b })).body.error.code, 'bad_shortcut', JSON.stringify(b));
    r = await A.req('GET', '/api/posts/shortcuts');
    assert.deepEqual(r.body.items.map((x) => x.id), [s1.id, s2.id]);
    r = await A.req('PUT', '/api/posts/shortcuts/order', { json: { ids: [s2.id, s1.id] } });
    assert.deepEqual(r.body.items.map((x) => x.id), [s2.id, s1.id]);
    assert.equal((await A.req('PUT', '/api/posts/shortcuts/order', { json: { ids: [s2.id] } })).status, 400);
    r = await A.req('PATCH', `/api/posts/shortcuts/${s1.id}`, { json: { filter: { tags: ['food'] } } });
    assert.deepEqual([r.body.shortcut.title, r.body.shortcut.filter], ['旅行', { tags: ['food'] }]);
    // 别人的：一律 404（管理员也是）
    for (const who of [B, M]) {
      assert.equal((await who.req('GET', `/api/posts/shortcuts/${s1.id}`)).status, 404);
      assert.equal((await who.req('PATCH', `/api/posts/shortcuts/${s1.id}`, { json: { title: 'x' } })).status, 404);
      assert.equal((await who.req('DELETE', `/api/posts/shortcuts/${s1.id}`)).status, 404);
      assert.deepEqual((await who.req('GET', '/api/posts/shortcuts')).body.items, []);
    }
    assert.equal((await anon.req('GET', '/api/posts/shortcuts')).status, 401);
    assert.equal((await A.req('DELETE', `/api/posts/shortcuts/${s1.id}`)).status, 200);
    assert.deepEqual((await A.req('GET', '/api/posts/shortcuts')).body.items.map((x) => x.id), [s2.id]);
    for (let i = 0; i < 49; i++) await A.req('POST', '/api/posts/shortcuts', { json: { title: `s${i}`, filter: {} } });
    assert.equal((await A.req('POST', '/api/posts/shortcuts', { json: { title: 'too many', filter: {} } })).body.error.code, 'shortcut_limit');
  });
});

describe('B4 标签改名与删除', () => {
  test('纯函数：只改真正的标签（代码、链接地址、URL、前缀相同的不动）；层级子标签一起改；删除两种方式', () => {
    const text = '#家 #家/菜谱 #家庭 `#家` [a](https://x.com/#家) https://x.com/#家 #家/菜谱/汤';
    assert.deepEqual(findTagSpans(text, '家').map((s) => s.tag), ['家', '家/菜谱', '家/菜谱/汤']);
    assert.equal(rewrite(text, { op: 'rename', from: '家', to: 'home' }), '#home #home/菜谱 #家庭 `#家` [a](https://x.com/#家) https://x.com/#家 #home/菜谱/汤');
    assert.equal(rewrite('#家/菜谱 #家', { op: 'rename', from: '家/菜谱', to: '食谱' }), '#食谱 #家');
    assert.equal(rewrite('看 #家 和 #家/菜谱', { op: 'delete', from: '家', mode: 'unmark' }), '看 家 和 家/菜谱');
    assert.equal(rewrite('#家 开头\n中间 #家 中间\n结尾 #家', { op: 'delete', from: '家', mode: 'remove' }), '开头\n中间 中间\n结尾');
    assert.equal(rewrite('```\n#家   缩进\n```', { op: 'delete', from: '家', mode: 'remove' }), null, '代码块里的不动');
    assert.equal(rewrite('没有标签', { op: 'rename', from: '家', to: 'x' }), null);
  });

  test('预览 → 改名：只改自己的动态（含归档；不改评论、不改别人的）；payload 重算；updated_ts 不变；搜索索引跟着变', async () => {
    const p1 = await mk(A, '#旅行 去例示市');
    const p2 = await mk(A, '#旅行/日本 京都 `#旅行`');
    const p3 = await mk(A, '#旅行 归档的');
    await A.req('PUT', `/api/posts/${p3.id}/archive`, { json: { archived: true } });
    const pb = await mk(B, '#旅行 bob 的');
    const cm = await comment(A, pb.id, '#旅行 评论里的');
    const before = nweb.db.prepare('SELECT updated_ts FROM memo WHERE uid = ?').get(p1.id).updated_ts;
    let r = await A.req('POST', '/api/posts/tags/preview', { json: { op: 'rename', tag: '旅行', to: 'trip' } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.affected, 3);
    assert.equal(nweb.db.prepare('SELECT content FROM memo WHERE uid = ?').get(p1.id).content, '#旅行 去例示市', '预览不改数据');
    r = await A.req('POST', '/api/posts/tags/rename', { json: { from: '旅行', to: 'trip' } });
    assert.deepEqual([r.body.job.state, r.body.job.changed], ['done', 3]);
    const get = (id) => nweb.db.prepare('SELECT content, payload, updated_ts FROM memo WHERE uid = ?').get(id);
    assert.equal(get(p1.id).content, '#trip 去例示市');
    assert.equal(get(p2.id).content, '#trip/日本 京都 `#旅行`');
    assert.deepEqual(JSON.parse(get(p2.id).payload).tags, ['trip/日本']);
    assert.equal(get(p3.id).content, '#trip 归档的');
    assert.equal(get(pb.id).content, '#旅行 bob 的', '别人的不动');
    assert.equal(get(cm.id).content, '#旅行 评论里的', '评论不动');
    assert.equal(get(p1.id).updated_ts, before);
    const tags = (await A.req('GET', '/api/posts/tags')).body.items.map((x) => x.tag);
    assert.ok(tags.includes('trip') && tags.includes('trip/日本'));
    assert.deepEqual((await search(A, '#trip')).body.items.map((x) => x.id).sort(), [p1.id, p2.id].sort(), '索引跟着变（归档的不在搜索结果里）');
    assert.equal((await search(A, '去例示市')).body.items[0].content, '#trip 去例示市');
    // 校验
    for (const b of [{ from: '旅行', to: '旅行' }, { from: 'a', to: 'a/b' }, { from: '', to: 'x' }, { from: 'a b', to: 'x' }, { from: 'a', to: 'b', extra: 1 }]) {
      assert.equal((await A.req('POST', '/api/posts/tags/rename', { json: b })).status, 400, JSON.stringify(b));
    }
  });

  test('删除：默认只去掉 #；mode=remove 连词去掉；管理员不能代改别人的（接口只改自己的）', async () => {
    const p = await mk(A, '买 #菜 和 #菜/葱');
    const q = await mk(A, '#菜 去掉');
    await mk(B, '#菜 bob');
    let r = await A.req('POST', '/api/posts/tags/delete', { json: { tag: '菜' } });
    assert.equal(r.body.job.changed, 2);
    const content = (id) => nweb.db.prepare('SELECT content FROM memo WHERE uid = ?').get(id).content;
    assert.equal(content(p.id), '买 菜 和 菜/葱');
    assert.equal(content(q.id), '菜 去掉');
    await mk(A, '#汤 一起去掉');
    r = await A.req('POST', '/api/posts/tags/delete', { json: { tag: '汤', mode: 'remove' } });
    assert.equal(r.body.job.changed, 1);
    assert.equal(nweb.db.prepare(`SELECT content FROM memo WHERE content LIKE '%一起去掉%'`).get().content, '一起去掉');
    r = await M.req('POST', '/api/posts/tags/delete', { json: { tag: '菜' } });
    assert.equal(r.body.job.changed, 0, '管理员只改自己的');
    assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM memo WHERE content = '#菜 bob'`).get().n, 1);
    assert.equal((await A.req('POST', '/api/posts/tags/delete', { json: { tag: '菜', mode: 'all' } })).status, 400);
  });

  test('事务与可续做：中途失败的那一批整批回滚，之前提交的批次留下；resume 从游标接着做；同时只能有一个在跑', async () => {
    const t = Math.floor(Date.now() / 1000);
    const ins = nweb.db.prepare(`INSERT INTO memo (uid, creator_id, created_ts, updated_ts, content, visibility, payload) VALUES (?, ?, ?, ?, ?, 'PROTECTED', ?)`);
    nweb.db.exec('BEGIN');
    for (let i = 0; i < 450; i++) ins.run(`bulk${String(i).padStart(4, '0')}`, alice.id, t, t, `#批量 第${i}条`, '{"property":{},"tags":["批量"]}');
    nweb.db.exec('COMMIT');
    const ops = nweb.store.tagOps;
    const uid = ops.start(alice.id, { op: 'rename', from: '批量', to: 'bulk' });
    // 第一批（200 条）正常提交；第二批做到一半抛错
    ops.run(alice.id, uid, { maxBatches: 1 });
    assert.throws(() => ops.run(alice.id, uid, { maxBatches: 1, failAfter: 50 }), /模拟中途失败/);
    const n = (tag) => nweb.db.prepare(`SELECT count(*) AS n FROM memo WHERE content LIKE ?`).get(`#${tag} %`).n;
    assert.deepEqual([n('bulk'), n('批量')], [200, 250], '失败的那一批整批回滚');
    let job = (await A.req('GET', `/api/posts/tags/jobs/${uid}`)).body.job;
    assert.deepEqual([job.state, job.changed, job.scanned], ['running', 200, 200]);
    assert.deepEqual((await A.req('GET', '/api/posts/tags/jobs')).body.items.map((j) => j.id), [uid]);
    assert.equal((await A.req('POST', '/api/posts/tags/rename', { json: { from: 'x', to: 'y' } })).body.error.code, 'tag_job_running');
    assert.equal((await B.req('GET', `/api/posts/tags/jobs/${uid}`)).status, 404, '别人的任务看不到');
    job = (await A.req('POST', `/api/posts/tags/jobs/${uid}/resume`)).body.job;
    assert.deepEqual([job.state, job.changed], ['done', 450]);
    assert.deepEqual([n('bulk'), n('批量')], [450, 0]);
    // 做完的任务再 resume：什么都不变
    assert.equal((await A.req('POST', `/api/posts/tags/jobs/${uid}/resume`)).body.job.changed, 450);
  });
});

describe('B5 引用关系', () => {
  test('发 / 改时带引用；详情给两个方向（只含看得到的）；不能引用看不到的、评论、不存在的；自引用跳过；删除时清理', async () => {
    const target = await mk(B, 'bob 的公开', { visibility: 'workspace' });
    const secret = await mk(B, 'bob 的私密', { visibility: 'private' });
    const form = new FormData();
    form.set('content', '我引用了 bob');
    form.set('relations', JSON.stringify([target.id]));
    const p = (await A.req('POST', '/api/posts', { form })).body.post;
    let r = await A.req('GET', `/api/posts/${p.id}`);
    assert.deepEqual(r.body.post.relations.references.map((x) => [x.id, x.snippet, x.author.displayName]), [[target.id, 'bob 的公开', 'Bob']]);
    r = await B.req('GET', `/api/posts/${target.id}`);
    assert.deepEqual(r.body.post.relations.referencedBy.map((x) => x.id), [p.id]);
    // 不能引用看不到的、评论、不存在的
    const cm = await comment(B, target.id, '评论');
    for (const bad of [[secret.id], [cm.id], ['NoSuchMemo00000000000x'], 'x', Array(21).fill(target.id)]) {
      const res = await A.req('PATCH', `/api/posts/${p.id}`, { json: { relations: bad } });
      assert.equal(res.body.error?.code, 'bad_relations', JSON.stringify(bad).slice(0, 40));
    }
    // 自引用跳过；null = 清空
    r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { relations: [p.id, target.id] } });
    assert.equal(r.status, 200);
    assert.deepEqual((await A.req('GET', `/api/posts/${p.id}/relations`)).body.references.map((x) => x.id), [target.id]);
    // 可见性：alice 的引用方改成 private 后，bob 那边的「被谁引用」里就没有了
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'private' } });
    assert.deepEqual((await B.req('GET', `/api/posts/${target.id}`)).body.post.relations.referencedBy, []);
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { visibility: 'public' } });
    // 匿名：只有公开的，作者不给 id（给用户名，0.6.3）
    await B.req('PATCH', `/api/posts/${target.id}`, { json: { visibility: 'public' } });
    r = await anon.req('GET', `/api/public/posts/${p.id}`);
    assert.deepEqual(Object.keys(r.body.post.relations.references[0].author).sort(), ['avatarUrl', 'displayName', 'username']);
    // 删除被引用的：关系清理
    await B.req('DELETE', `/api/posts/${target.id}`);
    assert.deepEqual((await A.req('GET', `/api/posts/${p.id}`)).body.post.relations.references, []);
    assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM memo_relation WHERE type = 'REFERENCE'`).get().n, 0);
    r = await A.req('PATCH', `/api/posts/${p.id}`, { json: { relations: null } });
    assert.equal(r.status, 200);
  });
});

describe('检索补齐：creator / has=pinned / has=location 筛选、用户主页资料', () => {
  test('creator：别人的只给 workspace / public；has=pinned、has=location；快捷筛选也收 creator；用户主页资料（登录 / 匿名）', async () => {
    await mk(B, 'bob 私密', { visibility: 'private' });
    await mk(B, 'bob 公开', { visibility: 'public' });
    const pin = await mk(A, 'alice 置顶');
    await A.req('PUT', `/api/posts/${pin.id}/pin`, { json: { pinned: true } });
    const form = new FormData();
    form.set('content', 'alice 带位置');
    form.set('location', JSON.stringify({ placeholder: '例示町', latitude: 34.7, longitude: 135.5 }));
    assert.equal((await A.req('POST', '/api/posts', { form })).status, 201);
    assert.deepEqual(contents(await A.req('GET', `/api/posts?creator=${bob.id}`)), ['bob 公开']);
    assert.deepEqual(contents(await B.req('GET', `/api/posts?creator=${bob.id}`)), ['bob 公开', 'bob 私密']);
    assert.deepEqual(contents(await A.req('GET', '/api/posts?has=pinned')), ['alice 置顶']);
    assert.deepEqual(contents(await A.req('GET', '/api/posts?has=location')), ['alice 带位置']);
    assert.deepEqual(contents(await anon.req('GET', `/api/public/posts?creator=${bob.id}`)), ['bob 公开']);
    assert.equal((await A.req('GET', '/api/posts?creator=x')).body.error.code, 'bad_filter');
    assert.deepEqual(contents(await search(A, 'bob', `&creator=${bob.id}`)), ['bob 公开']);
    const sc = await A.req('POST', '/api/posts/shortcuts', { json: { title: 'bob', filter: { creator: bob.id, has: ['pinned'] } } });
    assert.deepEqual(sc.body.shortcut.filter, { has: ['pinned'], creator: bob.id });
    // 用户主页资料
    await B.req('PATCH', '/api/auth/profile', { json: { description: 'bob 的简介', email: 'bob@example.com' } });
    let r = await A.req('GET', '/api/users/bob');
    assert.deepEqual(r.body.user, { id: bob.id, username: 'bob', displayName: 'Bob', avatarUrl: '', description: 'bob 的简介' });
    assert.equal((await A.req('GET', `/api/users/${bob.id}`)).body.user.username, 'bob');
    assert.equal((await A.req('GET', '/api/users/nobody')).status, 404);
    assert.equal((await anon.req('GET', '/api/users/bob')).status, 401);
    r = await anon.req('GET', '/api/public/users/bob');
    assert.deepEqual(r.body.user, { displayName: 'Bob', avatarUrl: '', description: 'bob 的简介' });
    assert.equal((await anon.req('GET', '/api/public/users/boss')).status, 404, '没有公开动态的用户匿名看不到');
  });
});
