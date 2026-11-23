// 连接器的一轮（docs/18b）：读看板（只读命令）→ 判断哪些卡要取详情 → 分到项目 → 算四块 → 过滤 → 和上次推过的比 → 推增量 / 全量 / 心跳。
//
// 韧性：
// - 一轮没跑完不会开下一轮；每条 hermes 命令都有超时（hermes.mjs），读不到看板这一轮就不推内容，只发心跳并报 hermes = slow / error，
//   NWEB 上的面板保留上一份快照、标出「数据停在 X 分钟前」。
// - NWEB 连不上：内容照常读、照常算，推送按 5 秒起、翻倍、最多 5 分钟退避；恢复后先推一次全量（不知道中间丢了什么）。
// - NWEB 说要全量（409 need_full，例如它的库是新的）：下一轮推全量。令牌不对（401）：退避 5 分钟并在日志里说明，不停进程。
// 日志：一轮一行 JSON（卡数、取了几张详情、推了什么、耗时），不记任何卡的内容、不记令牌。

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fromListRow, mergeDetail, fingerprint, toDetail } from './normalize.mjs';
import { mapProjects, missingAncestors } from './mapping.mjs';
import { computeBoard, RULES } from './blocks.mjs';
import { redactText } from './redact.mjs';
import { NwebError } from './nweb.mjs';

export const VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch { return '0.0.0'; } })();
const hashOf = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const MAX_BACKOFF_MS = 5 * 60_000;

// 推之前整体再过一遍过滤（连接器里所有出 Mac 的文字都经过这里；NWEB 收的时候还会再过一遍）。
export function deepRedact(v) {
  if (typeof v === 'string') return redactText(v, { max: 20_000 });
  if (Array.isArray(v)) return v.map(deepRedact);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deepRedact(x)]));
  return v;
}

async function pool(items, n, fn) {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(n, queue.length) }, async () => { while (queue.length) await fn(queue.shift()); });
  await Promise.all(workers);
}

export function createEngine({ hermes, nweb, cfg, now = Date.now, log = () => {}, dryRun = false, rules = RULES }) {
  const R = { ...rules, recentDays: cfg.recentDays ?? rules.recentDays };
  const st = {
    cards: new Map(), // id → { card, fp, detailAt, dirty }
    hints: new Set(), subs: [], subsAt: 0, projects: [], etag: null,
    pushed: { projects: new Map(), cards: new Map() }, lastFullAt: 0, lastContactAt: 0, needFull: true,
    backoffUntil: 0, failures: 0, hermes: 'ok', boardReadAt: null, warm: false, running: false, readCycles: 0,
  };
  const line = (event, extra = {}) => log(JSON.stringify({ time: new Date(now()).toISOString(), event, ...extra }));
  const hint = (id) => { if (typeof id === 'string') st.hints.add(id); };

  async function refreshProjects() {
    if (st.etag) return;
    try {
      const r = await nweb.projects();
      st.projects = Array.isArray(r?.projects) ? r.projects.filter((p) => p && typeof p.id === 'string') : [];
      st.etag = r?.etag ?? 'none';
    } catch (err) {
      if (!(err instanceof NwebError)) throw err;
      line('nweb_projects_failed', { code: err.code });
    }
  }

  async function readBoard() {
    const t0 = now();
    let rows;
    try { rows = await hermes.list(); } catch (err) {
      st.hermes = err?.code === 'timeout' ? 'slow' : 'error';
      line('hermes_list_failed', { code: err?.code ?? 'unknown' });
      return false;
    }
    st.hermes = now() - t0 > 20_000 ? 'slow' : 'ok';
    st.boardReadAt = new Date(now()).toISOString();
    const seen = new Set();
    let changed = false;
    for (const row of Array.isArray(rows) ? rows : []) {
      const c = fromListRow(row);
      if (!c) continue;
      seen.add(c.id);
      const fp = fingerprint(row);
      const cur = st.cards.get(c.id);
      if (!cur) { st.cards.set(c.id, { card: c, fp, detailAt: 0, dirty: true }); changed = true; }
      else if (cur.fp !== fp) { cur.card = cur.card.detailed ? { ...cur.card, ...pickList(c) } : c; cur.fp = fp; cur.dirty = true; changed = true; }
    }
    for (const id of [...st.cards.keys()]) if (!seen.has(id)) { st.cards.delete(id); changed = true; } // 不在 list 里 = 归档或删了
    if (changed || now() - st.subsAt > 60_000) {
      try { st.subs = await hermes.notifyList(); st.subsAt = now(); } catch (err) { line('hermes_notify_list_failed', { code: err?.code ?? 'unknown' }); }
    }
    return true;
  }
  const pickList = (c) => ({ title: c.title, body: c.body, status: c.status, assignee: c.assignee, tenant: c.tenant, startedAt: c.startedAt, completedAt: c.completedAt, result: c.result });

  async function fetchDetails() {
    const cutoff = now() - R.recentDays * 86_400_000;
    const want = [];
    const ancestors = missingAncestors(new Map([...st.cards].map(([id, e]) => [id, e.card])));
    for (const [id, e] of st.cards) {
      const c = e.card;
      const recentDone = c.status === 'done' && (c.completedAt ?? 0) >= cutoff;
      const open = c.status !== 'done' && c.status !== 'archived';
      let pri = null;
      if ((open || recentDone || ancestors.has(id)) && (e.dirty || st.hints.has(id))) pri = 0;
      else if ((open || recentDone || ancestors.has(id)) && !c.detailed) pri = 1;
      else if (open && now() - e.detailAt > cfg.detailRefreshMs) pri = 2;
      else if (e.dirty && c.detailed) pri = 0; // 老卡改过（例如重新打开）
      if (pri !== null) want.push([pri, e.detailAt, id]);
    }
    want.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const ids = want.map((w) => w[2]).slice(0, st.warm ? cfg.showsPerCycle : Infinity);
    let ok = 0; let failed = 0;
    await pool(ids, cfg.showConcurrency, async (id) => {
      try {
        const show = await hermes.show(id);
        const e = st.cards.get(id);
        if (!e) return;
        e.card = mergeDetail(e.card, show);
        e.detailAt = now(); e.dirty = false; st.hints.delete(id); ok++;
      } catch (err) { failed++; if (err?.code === 'timeout') st.hermes = 'slow'; }
    });
    for (const id of st.hints) if (!st.cards.has(id)) st.hints.delete(id);
    return { shows: ok, showFailed: failed, pending: want.length - ids.length };
  }

  function compute() {
    const cards = new Map([...st.cards].map(([id, e]) => [id, e.card]));
    const members = mapProjects({ projects: st.projects, subscriptions: st.subs, cards, includeAll: true });
    const snaps = new Map();
    const detailIds = new Set();
    for (const [key, set] of members) {
      const snap = deepRedact(computeBoard([...set].map((id) => cards.get(id)).filter(Boolean), { byId: cards, now: now(), rules: R }));
      snaps.set(key, snap);
      for (const id of snap.cardIds) detailIds.add(id);
    }
    const details = new Map();
    for (const id of detailIds) { const c = cards.get(id); if (c) details.set(id, toDetail(c, cards)); }
    return { snaps, details };
  }

  const strip = ({ generatedAt: _, ...rest }) => rest;
  function diff({ snaps, details }) {
    const projects = {}; const cards = {};
    for (const [k, s] of snaps) if (st.pushed.projects.get(k) !== hashOf(strip(s))) projects[k] = s;
    for (const k of st.pushed.projects.keys()) if (!snaps.has(k)) projects[k] = null;
    for (const [id, d] of details) if (st.pushed.cards.get(id) !== hashOf(d)) cards[id] = d;
    for (const id of st.pushed.cards.keys()) if (!details.has(id)) cards[id] = null;
    return { projects, cards, empty: !Object.keys(projects).length && !Object.keys(cards).length };
  }
  function remember({ snaps, details }) {
    st.pushed.projects = new Map([...snaps].map(([k, s]) => [k, hashOf(strip(s))]));
    st.pushed.cards = new Map([...details].map(([id, d]) => [id, hashOf(d)]));
  }

  const meta = () => ({ schema: 1, generatedAt: new Date(now()).toISOString(), connector: { version: VERSION }, hermes: st.hermes, boardReadAt: st.boardReadAt });

  async function push(result) {
    if (now() < st.backoffUntil) return 'backoff';
    try {
      let kind = null;
      let resp = null;
      if (result && (st.needFull || now() - st.lastFullAt >= cfg.fullMs)) {
        resp = await nweb.snapshot({ ...meta(), projects: Object.fromEntries(result.snaps), cards: Object.fromEntries(result.details) });
        remember(result); st.lastFullAt = now(); st.needFull = false; kind = 'full';
      } else if (result) {
        const d = diff(result);
        if (!d.empty) { resp = await nweb.delta({ ...meta(), projects: d.projects, cards: d.cards }); remember(result); kind = 'delta'; }
      }
      if (!kind && now() - st.lastContactAt >= cfg.heartbeatMs) { resp = await nweb.heartbeat(meta()); kind = 'heartbeat'; if (resp?.needFull) st.needFull = true; }
      if (kind) { st.lastContactAt = now(); st.failures = 0; if (resp?.projectsEtag && resp.projectsEtag !== st.etag) st.etag = null; }
      return kind;
    } catch (err) {
      if (!(err instanceof NwebError)) throw err;
      if (err.code === 'need_full') { st.needFull = true; return 'need_full'; }
      st.failures++;
      const wait = err.code === 'bad_token' ? MAX_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, 5000 * 2 ** (st.failures - 1));
      st.backoffUntil = now() + wait;
      if (err.code === 'unreachable' || err.code === 'server') st.needFull = true; // 不知道中间丢了什么：恢复后推全量
      line('nweb_push_failed', { code: err.code, status: err.status, retryInSec: Math.round(wait / 1000) });
      return 'failed';
    }
  }

  async function cycle() {
    if (st.running) return { skipped: true };
    st.running = true;
    const t0 = now();
    try {
      if (!dryRun) await refreshProjects();
      const ok = await readBoard();
      let det = { shows: 0, showFailed: 0, pending: 0 };
      let result = null;
      if (ok) {
        det = await fetchDetails();
        st.readCycles++;
        if (!st.warm && ((det.pending === 0 && det.showFailed === 0) || st.readCycles >= 3)) st.warm = true; // 取不齐的详情最多等三轮
        if (st.warm || !st.needFull) result = compute(); // 第一份全量要等详情取齐
      }
      const pushed = dryRun ? null : await push(result);
      const summary = { cards: st.cards.size, ...det, projects: st.projects.length, hermes: st.hermes, pushed, ms: now() - t0 };
      line('cycle', summary);
      return { ...summary, result };
    } finally { st.running = false; }
  }

  return { cycle, hint, state: st, compute };
}
