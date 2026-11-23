#!/usr/bin/env node
// 第三批的性能实测（不是单测；手动跑）：在临时库里造 N 条动态（默认 5 万，另有约 10% 的评论），量迁移 v42 的回填、搜索、统计、标签改名的耗时。
// 用法：node --no-warnings scripts/perf-batch3.mjs [条数]
// 只用临时目录，不碰任何已有的库；跑完删掉。

import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate, MIGRATIONS, writeTx } from '../src/db.mjs';
import { createStore } from '../src/store/index.mjs';
import { derive } from '../src/store/payload.mjs';
import { encodeProto } from '../src/store/codec.mjs';
import { parseTz } from '../src/store/stats.mjs';
import { parseTerms } from '../src/store/search.mjs';

const N = Number(process.argv[2] || 50_000);
const dir = mkdtempSync(join(tmpdir(), 'nweb-perf-'));
const out = [];
const time = (label, fn, reps = 5) => {
  fn(); // 预热
  const ts = [];
  let r;
  for (let i = 0; i < reps; i++) { const t0 = performance.now(); r = fn(); ts.push(performance.now() - t0); }
  ts.sort((a, b) => a - b);
  out.push({ label, medianMs: Math.round(ts[Math.floor(ts.length / 2)] * 10) / 10, maxMs: Math.round(ts.at(-1) * 10) / 10 });
  return r;
};

try {
  const db = openDb(join(dir, 'perf.db'));
  migrate(db, MIGRATIONS.filter((m) => m.version < 42));
  mkdirSync(join(dir, 'data'));
  const users = [1, 2, 3, 4];
  db.exec(`INSERT INTO user (username, role, password_hash, nickname) VALUES ('u1','ADMIN','x','U1'),('u2','USER','x','U2'),('u3','USER','x','U3'),('u4','USER','x','U4')`);
  const words = ['例示市', '京都', '散步', '晚饭', 'coffee', 'garden', 'project', '会议', '旅行', 'photo', '公园', '读书', 'running', '咖啡', '天气'];
  const tags = ['家', '家/菜谱', '旅行', '旅行/日本', '工作', 'reading', '健康', '孩子', 'photo', '随记'];
  let seed = 42; // mulberry32：可复现的伪随机
  const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const vis = ['PRIVATE', 'PROTECTED', 'PROTECTED', 'PUBLIC'];
  const t0 = Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000);
  const span = Math.floor(Date.parse('2026-11-13T00:00:00Z') / 1000) - t0;
  const insMemo = db.prepare(`INSERT INTO memo (uid, creator_id, created_ts, updated_ts, row_status, content, visibility, pinned, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const insRel = db.prepare(`INSERT INTO memo_relation (memo_id, related_memo_id, type) VALUES (?, ?, 'COMMENT')`);
  const insAtt = db.prepare(`INSERT INTO attachment (uid, creator_id, filename, type, size, memo_id, storage_type, reference) VALUES (?, ?, ?, 'image/jpeg', 1, ?, 'LOCAL', 'x')`);
  const g0 = performance.now();
  writeTx(db, () => {
    for (let i = 1; i <= N; i++) {
      const parts = Array.from({ length: 6 + Math.floor(rnd() * 20) }, () => pick(words));
      if (rnd() < 0.6) parts.push(`#${pick(tags)}`);
      if (rnd() < 0.2) parts.push('[link](https://example.com)');
      if (rnd() < 0.1) parts.push('\n- [ ] todo');
      if (i % 9973 === 0) parts.push('zebracrossing'); // 罕见词
      const content = parts.join(' ');
      const ts = t0 + Math.floor(rnd() * span);
      insMemo.run(`m${i}`, pick(users), ts, ts, rnd() < 0.03 ? 'ARCHIVED' : 'NORMAL', content, pick(vis), rnd() < 0.01 ? 1 : 0, encodeProto('MemoPayload', derive(content)));
      if (rnd() < 0.15) insAtt.run(`a${i}`, 1, `IMG_${i}.jpg`, i);
    }
    const nc = Math.floor(N / 10);
    for (let j = 1; j <= nc; j++) {
      const parent = 1 + Math.floor(rnd() * N);
      const content = `评论 ${pick(words)} ${pick(words)}${j % 4999 === 0 ? ' quokkacomment' : ''}`;
      const ts = t0 + Math.floor(rnd() * span);
      const r = insMemo.run(`c${j}`, pick(users), ts, ts, 'NORMAL', content, 'PROTECTED', 0, encodeProto('MemoPayload', derive(content)));
      insRel.run(Number(r.lastInsertRowid), parent);
    }
  });
  out.push({ label: `造数据：${N} 条动态 + ${Math.floor(N / 10)} 条评论`, medianMs: Math.round(performance.now() - g0), maxMs: null });
  const m0 = performance.now();
  migrate(db);
  out.push({ label: '迁移 v42（建 FTS 表 + 回填全部动态、评论、附件文件名）', medianMs: Math.round(performance.now() - m0), maxMs: null });

  const store = createStore({ db, dataDir: join(dir, 'data') });
  const viewer = { userId: 2, isAdmin: false };
  const s = (q, extra = {}) => store.memos.searchPosts({ viewer, terms: parseTerms(q), limit: 20, ...extra });
  const n = (r) => r.items.length;
  out.push({ label: '—— 搜索（一页 20 条）——' });
  let r = time('FTS 常见词「咖啡」（大量命中）', () => s('咖啡'));
  out.at(-1).note = `${n(r)} 条/页`;
  r = time('FTS 罕见词「zebracrossing」', () => s('zebracrossing'));
  out.at(-1).note = `${n(r)} 条`;
  r = time('FTS 两个词「例示市 coffee」（混合：「例示市」走 LIKE 在候选里过滤）', () => s('例示市 coffee'));
  out.at(-1).note = `${n(r)} 条/页`;
  r = time('FTS 三字以上两词「project garden」', () => s('project garden'));
  r = time('只在评论里的词「quokkacomment」', () => s('quokkacomment'));
  out.at(-1).note = `${n(r)} 条`;
  r = time('LIKE 短词「旅」（扫最近 5000 条）', () => s('旅'));
  out.at(-1).note = `${n(r)} 条/页，limited=${r.limited}`;
  r = time('FTS + 标签筛选「coffee」#旅行', () => s('coffee', { filters: { tags: ['旅行'], visibilities: [], has: [] } }));
  const someFile = db.prepare(`SELECT filename FROM attachment ORDER BY id LIMIT 1 OFFSET 100`).get().filename.replace(/\.jpg$/, '');
  r = time(`附件文件名「${someFile}」`, () => s(someFile));
  out.at(-1).note = `${n(r)} 条`;
  r = time('FTS 第 5 页（游标）', () => {
    let cur = '';
    let page;
    for (let i = 0; i < 5; i++) { page = s('coffee', { cursor: cur }); cur = page.nextCursor; }
    return page;
  }, 3);
  out.push({ label: '—— 统计（默认最近一年 / 三年）——' });
  const yr = { from: Math.floor(Date.parse('2025-11-13T00:00:00+09:00') / 1000), to: Math.floor(Date.parse('2026-11-14T00:00:00+09:00') / 1000) };
  r = time('scope=mine，+09:00，一年', () => store.stats.compute({ viewer, scope: 'mine', ...yr, tz: parseTz('+09:00') }));
  out.at(-1).note = `total=${r.total}，${r.days.length} 天`;
  r = time('scope=visible，Asia/Tokyo，一年', () => store.stats.compute({ viewer, scope: 'visible', ...yr, tz: parseTz('Asia/Tokyo') }));
  out.at(-1).note = `total=${r.total}`;
  // 分项：统计的三条 SQL 各自多久（visible、一年）
  {
    const PJ = `(CASE WHEN json_valid(m.payload) THEN m.payload ELSE '{}' END)`;
    const NC = `NOT EXISTS (SELECT 1 FROM memo_relation r WHERE r.memo_id = m.id AND r.type = 'COMMENT')`;
    const V = `(m.creator_id = 2 OR (m.visibility IN ('PROTECTED','PUBLIC') AND m.row_status = 'NORMAL'))`;
    time('  └ 按天（GROUP BY date）', () => db.prepare(`SELECT date(m.created_ts + 32400, 'unixepoch') d, count(*) n FROM memo m WHERE m.row_status='NORMAL' AND ${V} AND ${NC} AND m.created_ts >= ? AND m.created_ts < ? GROUP BY d`).all(yr.from, yr.to));
    time('  └ 属性 / 置顶 / 总数', () => db.prepare(`SELECT count(*), sum(json_extract(${PJ}, '$.property.hasLink') = 1), sum(EXISTS (SELECT 1 FROM attachment a WHERE a.memo_id = m.id)) FROM memo m WHERE m.row_status='NORMAL' AND ${V} AND ${NC}`).get());
    time('  └ 标签', () => db.prepare(`SELECT j.value, count(*) FROM memo m, json_each(${PJ}, '$.tags') j WHERE m.row_status='NORMAL' AND ${V} AND ${NC} GROUP BY j.value`).all());
  }
  const three = { from: Math.floor(Date.parse('2024-01-01T00:00:00Z') / 1000), to: Math.floor(Date.parse('2026-11-14T00:00:00Z') / 1000) };
  r = time('scope=visible，America/New_York（夏令时分段），近三年', () => store.stats.compute({ viewer, scope: 'visible', ...three, tz: parseTz('America/New_York') }));
  out.push({ label: '—— 标签改名（只改自己的动态）——' });
  r = time('预览：把「旅行」改名（含子标签）', () => store.tagOps.preview(2, { op: 'rename', from: '旅行', to: 'trip' }), 3);
  out.at(-1).note = `会改 ${r.affected} 条`;
  const t1 = performance.now();
  const jid = store.tagOps.start(2, { op: 'rename', from: '旅行', to: 'trip' });
  const job = store.tagOps.run(2, jid);
  out.push({ label: '执行：「旅行」→「trip」（分批，每批 200 条一个事务；含重算 payload 与全文索引）', medianMs: Math.round(performance.now() - t1), maxMs: null, note: `改了 ${job.changed} 条，扫了 ${job.scanned} 条` });
  r = time('改名后搜「trip」', () => s('trip'));
  out.at(-1).note = `${n(r)} 条/页`;
  time('标签列表（/api/posts/tags 的聚合）', () => store.memos.tagList({ viewer, sort: 'count' }));
  db.close();
  for (const o of out) console.log(o.medianMs === undefined ? `\n${o.label}` : `${o.label}：中位数 ${o.medianMs} ms${o.maxMs !== null ? `，最慢 ${o.maxMs} ms` : ''}${o.note ? `（${o.note}）` : ''}`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
