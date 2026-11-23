// 连接器单测：用合成的看板数据（形状照 hermes kanban list / show / notify-list --json 的真实输出，内容是编的），不跑真的 hermes、不连 NWEB。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { buildArgs, parseWatchLine, createHermes, ReadOnlyViolation, READ_ONLY_SUBCOMMANDS } from '../lib/hermes.mjs';
import { fromListRow, mergeDetail, toDetail } from '../lib/normalize.mjs';
import { mapProjects, missingAncestors, ALL } from '../lib/mapping.mjs';
import { computeBoard, parseQuestionBody, questionTitle, kindOf, blockOf } from '../lib/blocks.mjs';
import { createEngine, deepRedact } from '../lib/engine.mjs';
import { NwebError, createNweb } from '../lib/nweb.mjs';
import { loadConfig, readTokenFile, ConfigError } from '../lib/config.mjs';
import { looksSensitive } from '../lib/redact.mjs';

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/${n}`, import.meta.url), 'utf8'));
const LIST = fx('list.json');
const SHOWS = fx('shows.json');
const NOTIFY = fx('notify-list.json');
const NOW = 1794400000 * 1000;
const id = (n) => `t_a00000${String(n).padStart(2, '0')}`;
const PROJECTS = [{ id: 'P1', title: '首页', keywords: [] }];

function cardsMap() {
  const m = new Map();
  for (const row of LIST) m.set(row.id, mergeDetail(fromListRow(row), SHOWS[row.id]));
  return m;
}

describe('只读命令', () => {
  test('只认 list / show / notify-list / watch；写命令、怪卡号、怪看板名都在起进程之前拒绝', () => {
    assert.deepEqual(READ_ONLY_SUBCOMMANDS, ['list', 'show', 'notify-list', 'watch']);
    assert.deepEqual(buildArgs('list'), ['kanban', 'list', '--json']);
    assert.deepEqual(buildArgs('show', { id: 't_a0000001' }), ['kanban', 'show', 't_a0000001', '--json']);
    assert.deepEqual(buildArgs('notify-list', { board: 'nweb' }), ['kanban', '--board', 'nweb', 'notify-list', '--json']);
    assert.deepEqual(buildArgs('watch', { interval: 2 }), ['kanban', 'watch', '--interval', '2']);
    for (const sub of ['create', 'comment', 'block', 'unblock', 'complete', 'archive', 'edit', 'assign', 'link', 'claim', 'dispatch', 'notify-subscribe', 'request-changes', 'gc']) {
      assert.throws(() => buildArgs(sub, { id: 't_a0000001' }), ReadOnlyViolation, sub);
    }
    assert.throws(() => buildArgs('show', { id: 't_1; rm -rf /' }), ReadOnlyViolation);
    assert.throws(() => buildArgs('show', { id: '--help' }), ReadOnlyViolation);
    assert.throws(() => buildArgs('list', { board: '../x' }), ReadOnlyViolation);
  });

  test('子进程只拿到 HOME / PATH / HERMES_HOME 三个变量；输出解析成 JSON；超时杀进程', async () => {
    const calls = [];
    const fakeSpawn = (bin, args, opts) => {
      calls.push({ bin, args, env: opts.env });
      const child = new EventEmitter();
      child.stdout = new EventEmitter(); child.stderr = new EventEmitter();
      child.kill = () => { child.killed = true; setImmediate(() => child.emit('close', null)); };
      if (args.includes('show')) return child; // 永远不结束 → 超时
      setImmediate(() => { child.stdout.emit('data', Buffer.from(JSON.stringify(LIST))); child.emit('close', 0); });
      return child;
    };
    process.env.NWC_TEST_SECRET = 'should-not-leak';
    const h = createHermes({ bin: '/x/hermes', home: '/home/u', hermesHome: '/h', path: '/usr/bin', spawnImpl: fakeSpawn, timeouts: { show: 50 } });
    assert.equal((await h.list()).length, LIST.length);
    assert.deepEqual(Object.keys(calls[0].env).sort(), ['HERMES_HOME', 'HOME', 'PATH']);
    await assert.rejects(h.show('t_a0000001'), (e) => e.code === 'timeout');
    await assert.rejects(h.show('t_bad!'), ReadOnlyViolation);
    assert.equal(calls.length, 2, '不合格的卡号连进程都不起');
  });

  test('watch 的一行只取卡号和事件名', () => {
    assert.deepEqual(parseWatchLine("[2026-11-16 23:41:02] t_a0000001 commented          (@dev) {'author': 'dev', 'len': 12}"), { taskId: 't_a0000001', kind: 'commented' });
    assert.equal(parseWatchLine('Watching kanban events (initial board \'default\'). Ctrl-C to stop.'), null);
  });
});

describe('整理与过滤', () => {
  test('结构上丢掉工作目录、进程号、运行记录的说明与元数据、事件里白名单外的字段', () => {
    const c = mergeDetail(fromListRow(LIST[1]), SHOWS[id(2)]);
    assert.equal(Object.hasOwn(c, 'workspace_path'), false);
    assert.deepEqual(c.currentRun, { profile: 'dev', startedAt: (1794400000 - 7200) * 1000 });
    for (const e of c.events) assert.ok(!('pid' in e.payload) && !('lock' in e.payload) && !('workspace_path' in e.payload) && !('note' in e.payload), e.kind);
    const d = toDetail(c, cardsMap());
    const s = JSON.stringify(d);
    assert.ok(!s.includes('/Users/') && !s.includes('/private/') && !s.includes('abcdEFGH12345678xyz') && !s.includes('4242'));
    assert.ok(d.events.every((e) => !['spawned', 'worker_bound', 'heartbeat'].includes(e.kind)));
    assert.equal(d.parents[0].id, id(1));
  });
  test('推出去的所有文字都过了过滤（整份快照里找不到像秘密的串）', () => {
    const cards = cardsMap();
    const m = mapProjects({ projects: PROJECTS, subscriptions: NOTIFY, cards });
    for (const set of m.values()) {
      const snap = deepRedact(computeBoard([...set].map((x) => cards.get(x)), { byId: cards, now: NOW }));
      const walk = (v) => { if (typeof v === 'string') assert.ok(!looksSensitive(v), v); else if (v && typeof v === 'object') Object.values(v).forEach(walk); };
      walk(snap);
    }
  });
});

describe('卡 → 项目', () => {
  test('订阅（含 conv: 前缀）的根卡 + 后代 + ❓ 父卡；别人的、只在 Telegram 的不进；「全部」= 没归档的全部', () => {
    const cards = cardsMap();
    const m = mapProjects({ projects: PROJECTS, subscriptions: NOTIFY, cards });
    assert.deepEqual([...m.get('P1')].sort(), [id(1), id(2), id(3), id(4), id(6), id(8), id(12)].sort());
    assert.equal(m.get(ALL).size, LIST.length);
  });
  test('标题关键词也算根卡（不分大小写）', () => {
    const cards = cardsMap();
    const m = mapProjects({ projects: [{ id: 'P2', title: 'NWEB', keywords: ['nweb'] }], subscriptions: [], cards });
    assert.ok(m.get('P2').has(id(1)) && m.get('P2').has(id(9)) && m.get('P2').has(id(2)));
    assert.ok(!m.get('P2').has(id(11)));
  });
  test('还没拿详情的父卡会被列出来补取', () => {
    const cards = cardsMap();
    cards.set(id(1), fromListRow(LIST[0]));
    assert.deepEqual([...missingAncestors(cards)], [id(1)]);
  });
});

describe('四块（唯一口径）', () => {
  const board = () => { const cards = cardsMap(); const m = mapProjects({ projects: PROJECTS, subscriptions: NOTIFY, cards }); return computeBoard([...m.get('P1')].map((x) => cards.get(x)), { byId: cards, now: NOW }); };
  test('等你回 = 没关的 ❓ 卡，带原话、推荐、入口、不回答会怎样、等了多久', () => {
    const b = board();
    assert.equal(b.counts.waiting, 1);
    const w = b.blocks.waiting[0];
    assert.equal(w.id, id(3));
    assert.equal(w.title, '首页用 A 还是 B？');
    assert.match(w.question, /首页的主色用 A（蓝）还是 B（绿）？/);
    assert.equal(w.recommendation, 'A：和现有图标一致。');
    assert.equal(w.entry, 'https://proto.example.com/nweb/?theme=a');
    assert.equal(w.ifNoAnswer, '首页改版停在设计这一步。');
    assert.equal(w.waitingSince, new Date(NOW - 5 * 3600_000).toISOString());
  });
  test('你回了 = 已关的 ❓ 卡（PM 记下的决定）；做完了 = 已完成的业务卡（不含巡查 / 审查 / 故障 / ❓）', () => {
    const b = board();
    assert.deepEqual(b.blocks.answered.items.map((x) => [x.id, x.decision]), [[id(8), '示例管理员定了：用蓝色（11-16 22:00）']]);
    assert.deepEqual(b.blocks.done.items.map((x) => x.id), [id(1)]);
    assert.deepEqual(b.blocks.done.items[0].links, ['https://proto.example.com/nweb/']);
  });
  test('没做完：写明在等谁；执行中带谁在做和最近心跳；「要问示例管理员」的挂起单独说明', () => {
    const b = board();
    const by = Object.fromEntries(b.blocks.notDone.map((x) => [x.id, x]));
    assert.equal(by[id(2)].waitingOn, 'dev 在做');
    assert.equal(by[id(2)].running.by, 'dev');
    assert.equal(by[id(2)].running.lastHeartbeatAt, new Date(NOW - 600_000).toISOString());
    assert.match(by[id(4)].waitingOn, /^等前置卡：t_a0000002、t_a0000003$/);
    assert.equal(by[id(6)].waitingOn, '等 default 审查');
    assert.equal(by[id(12)].waitingOn, '等示例管理员回答（PM 还没转成问题卡）');
    assert.equal(b.blocks.notDone[0].status, 'running', '执行中排最前');
    assert.equal(b.counts.running, 1);
  });
  test('「全部」：巡查卡完成后不显示；故障卡没关时算没做完；超过最近天数的只给条数', () => {
    const cards = cardsMap();
    const all = computeBoard([...cards.values()], { byId: cards, now: NOW });
    assert.ok(!all.cardIds.includes(id(5)));
    assert.ok(all.blocks.notDone.some((x) => x.id === id(7) && x.kind === 'fault' && /网关连不上/.test(x.waitingOn)));
    assert.equal(all.blocks.done.older, 1);
    assert.ok(!all.cardIds.includes(id(9)));
    assert.equal(kindOf({ title: '独立验收：x' }), 'review');
    assert.equal(blockOf({ title: '停滞巡查：x', status: 'done' }), null);
    assert.equal(blockOf({ title: '❓问示例管理员｜产品｜x', status: 'todo' }), 'waiting');
    assert.equal(blockOf({ title: 'x', status: 'archived' }), null);
  });
  test('❓ 卡正文没有分段时整段当原话；标题解析', () => {
    assert.deepEqual(parseQuestionBody('就一句话：要不要上线？'), { question: '就一句话：要不要上线？', recommendation: null, entry: null, ifNoAnswer: null });
    assert.equal(parseQuestionBody('**原话**：A 还是 B\n**推荐**：A').recommendation, 'A');
    assert.equal(questionTitle('❓问示例管理员|产品|要不要上线'), '要不要上线');
  });
});

// ---- 引擎：假的 hermes 和 NWEB ----
function fakeHermes({ list = LIST, shows = SHOWS, notify = NOTIFY } = {}) {
  const h = { calls: { list: 0, show: [], notify: 0 }, list: async () => { h.calls.list++; if (h.failList) throw Object.assign(new Error('x'), { code: h.failList }); return JSON.parse(JSON.stringify(h.data.list)); },
    show: async (i) => { h.calls.show.push(i); return JSON.parse(JSON.stringify(h.data.shows[i])); }, notifyList: async () => { h.calls.notify++; return h.data.notify; }, data: { list, shows, notify } };
  return h;
}
function fakeNweb() {
  const n = { calls: [], down: false, needFull: false, etag: 'e1',
    projects: async () => { n.calls.push(['projects']); if (n.down) throw new NwebError('unreachable', 'x'); return { projects: PROJECTS, etag: n.etag }; } };
  for (const k of ['snapshot', 'delta', 'heartbeat']) n[k] = async (body) => {
    n.calls.push([k, body]);
    if (n.down) throw new NwebError('unreachable', 'x');
    if (k === 'delta' && n.needFull) { n.needFull = false; throw new NwebError('need_full', 'x', 409); }
    return { ok: true, projectsEtag: n.etag };
  };
  return n;
}
const CFG = { recentDays: 7, detailRefreshMs: 120_000, showConcurrency: 3, showsPerCycle: 15, fullMs: 300_000, heartbeatMs: 30_000 };

describe('引擎', () => {
  test('第一轮：取齐详情后推一份全量（含 P1 和 all）；没变化不推内容，到点只发心跳', async () => {
    let t = NOW;
    const h = fakeHermes(); const n = fakeNweb();
    const e = createEngine({ hermes: h, nweb: n, cfg: CFG, now: () => t });
    await e.cycle();
    const full = n.calls.find((c) => c[0] === 'snapshot')[1];
    assert.deepEqual(Object.keys(full.projects).sort(), ['P1', 'all']);
    assert.equal(full.schema, 1);
    assert.equal(full.hermes, 'ok');
    assert.equal(full.projects.P1.counts.waiting, 1);
    assert.ok(full.cards[id(3)] && !full.cards[id(5)]);
    assert.ok(!JSON.stringify(full).includes('/Users/'));
    const shows = h.calls.show.length;
    t += 10_000; await e.cycle();
    assert.equal(n.calls.filter((c) => c[0] === 'delta').length, 0);
    assert.equal(h.calls.show.length, shows, '没变化不再取详情');
    t += 30_000; await e.cycle();
    assert.equal(n.calls.at(-1)[0], 'heartbeat');
  });
  test('一张卡变了：只重取它，增量里只有它和它所在的项目', async () => {
    let t = NOW;
    const h = fakeHermes(); const n = fakeNweb();
    const e = createEngine({ hermes: h, nweb: n, cfg: CFG, now: () => t });
    await e.cycle();
    const before = h.calls.show.length;
    h.data = JSON.parse(JSON.stringify(h.data));
    h.data.list.find((r) => r.id === id(11)).status = 'ready';
    h.data.shows[id(11)].task.status = 'ready';
    t += 10_000; await e.cycle();
    assert.deepEqual(h.calls.show.slice(before), [id(11)]);
    const d = n.calls.find((c) => c[0] === 'delta')[1];
    assert.deepEqual(Object.keys(d.projects), ['all']);
    assert.deepEqual(Object.keys(d.cards), [id(11)]);
  });
  test('watch 的提示：那张卡下一轮就重取（新评论）', async () => {
    let t = NOW;
    const h = fakeHermes(); const n = fakeNweb();
    const e = createEngine({ hermes: h, nweb: n, cfg: CFG, now: () => t });
    await e.cycle();
    h.data = JSON.parse(JSON.stringify(h.data));
    h.data.shows[id(2)].comments.push({ author: 'dev', body: '导航做完了', created_at: 1794400000 });
    e.hint(id(2));
    t += 10_000; await e.cycle();
    const d = n.calls.find((c) => c[0] === 'delta')[1];
    assert.equal(d.cards[id(2)].comments.at(-1).body, '导航做完了');
  });
  test('NWEB 连不上：退避，恢复后推全量；409 need_full：下一轮推全量', async () => {
    let t = NOW;
    const h = fakeHermes(); const n = fakeNweb();
    const logs = [];
    const e = createEngine({ hermes: h, nweb: n, cfg: CFG, now: () => t, log: (l) => logs.push(l) });
    n.down = true;
    await e.cycle();
    assert.ok(logs.some((l) => l.includes('nweb_push_failed')));
    const tried = n.calls.length;
    t += 1000; await e.cycle();
    assert.equal(n.calls.filter((c) => c[0] !== 'projects').length, n.calls.slice(0, tried).filter((c) => c[0] !== 'projects').length, '退避期间不推');
    n.down = false;
    t += 60_000; await e.cycle();
    assert.equal(n.calls.at(-1)[0], 'snapshot');
    // need_full
    h.data = JSON.parse(JSON.stringify(h.data));
    h.data.list.find((r) => r.id === id(11)).title = '别人的事（改）';
    h.data.shows[id(11)].task.title = '别人的事（改）';
    n.needFull = true;
    t += 10_000; await e.cycle();
    assert.equal(n.calls.at(-1)[0], 'delta', JSON.stringify(n.calls.map((c) => c[0])));
    t += 10_000; await e.cycle();
    assert.equal(n.calls.at(-1)[0], 'snapshot');
    assert.ok(logs.every((l) => !l.includes('导航') && !l.includes('首页')), '日志不含卡的内容');
  });
  test('读不到看板（超时）：不推内容，只发心跳并报 hermes=slow', async () => {
    let t = NOW;
    const h = fakeHermes(); const n = fakeNweb();
    const e = createEngine({ hermes: h, nweb: n, cfg: CFG, now: () => t });
    await e.cycle();
    h.failList = 'timeout';
    t += 40_000; await e.cycle();
    assert.equal(n.calls.at(-1)[0], 'heartbeat');
    assert.equal(n.calls.at(-1)[1].hermes, 'slow');
  });
  test('项目名单的 etag 变了就重新取', async () => {
    let t = NOW;
    const h = fakeHermes(); const n = fakeNweb();
    const e = createEngine({ hermes: h, nweb: n, cfg: CFG, now: () => t });
    await e.cycle();
    assert.equal(n.calls.filter((c) => c[0] === 'projects').length, 1);
    n.etag = 'e2';
    t += 40_000; await e.cycle(); // 心跳的响应里带了新 etag
    t += 10_000; await e.cycle();
    assert.equal(n.calls.filter((c) => c[0] === 'projects').length, 2);
  });
});

describe('配置与 NWEB 客户端', () => {
  test('令牌文件必须只有本人可读；地址必须 https（本机测试除外）', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nwc-'));
    try {
      const p = join(dir, 'token');
      writeFileSync(p, 'nwcn_0123456789abcdefghij\n');
      chmodSync(p, 0o644);
      assert.throws(() => readTokenFile(p), /权限太宽/);
      chmodSync(p, 0o600);
      assert.equal(readTokenFile(p), 'nwcn_0123456789abcdefghij');
      const c = loadConfig({ NWC_NWEB_URL: 'https://nweb.example.com/', NWC_TOKEN_FILE: p, HOME: '/h', PATH: '/usr/bin' });
      assert.equal(c.nwebUrl, 'https://nweb.example.com');
      assert.equal(c.intervalMs, 10_000);
      assert.throws(() => loadConfig({ NWC_NWEB_URL: 'http://nweb.example.com', NWC_TOKEN_FILE: p }), ConfigError);
      assert.throws(() => loadConfig({ NWC_NWEB_URL: 'https://u:p@nweb.example.com', NWC_TOKEN_FILE: p }), ConfigError);
      assert.equal(loadConfig({ NWC_NWEB_URL: 'http://127.0.0.1:18080', NWC_TOKEN_FILE: p }).nwebUrl, 'http://127.0.0.1:18080');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  test('客户端：令牌只在 Authorization 头里；401 / 409 / 断网 映射成错误码，错误信息不带令牌', async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      if (url.endsWith('/delta')) return new Response(JSON.stringify({ error: { code: 'need_full' } }), { status: 409 });
      if (url.endsWith('/heartbeat')) return new Response('{}', { status: 401 });
      if (url.endsWith('/snapshot')) throw new TypeError('fetch failed');
      return new Response(JSON.stringify({ projects: [], etag: 'x' }), { status: 200 });
    };
    const c = createNweb({ baseUrl: 'https://nweb.example.com/', token: 'nwcn_secret_value_123456', fetchImpl });
    assert.equal((await c.projects()).etag, 'x');
    assert.equal(seen[0].url, 'https://nweb.example.com/api/work/connector/projects');
    assert.equal(seen[0].init.headers.authorization, 'Bearer nwcn_secret_value_123456');
    for (const [fn, code] of [[() => c.delta({}), 'need_full'], [() => c.heartbeat({}), 'bad_token'], [() => c.snapshot({}), 'unreachable']]) {
      await assert.rejects(fn(), (e) => e instanceof NwebError && e.code === code && !e.message.includes('nwcn_secret'));
    }
  });
});

describe('与后端共用的过滤', () => {
  test('connector/lib/redact.mjs 与后端 src/work/redact.mjs 一字不差', () => {
    assert.equal(readFileSync(new URL('../lib/redact.mjs', import.meta.url), 'utf8'), readFileSync(new URL('../../src/work/redact.mjs', import.meta.url), 'utf8'));
  });
});
