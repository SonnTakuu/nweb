// 聊天里的「项目」：看板窗口的业务（docs/18 §3.3、docs/18b）。路由在 routes/work.mjs，SQL 在 work/store.mjs，形状整理在 work/board.mjs。
//
// - 唯一真相是 Hermes 看板；NWEB 只存连接器最近一次推来的样子，用来显示和推送。第 1 期 NWEB 不改看板里的任何东西（没有写接口）。
// - 连接器（Mac 上，不用模型，只读）每约 10 秒看一次看板，有变化推增量，定期推全量；没变化就发心跳。
// - 用户这边：只有项目功能的使用者（work/access.mjs）看得到；别人一律 404。每人只看得到自己的项目会话的看板，外加「全部」（整板）。
// - 实时：快照或卡变了 → SSE work.update（可续传）；连接器在线 / 掉线变化 → work.connector（瞬时）。
// 日志：只记事件名、项目 id、条数，不记任何卡的内容。

import { AppError } from '../errors.mjs';
import { cleanSnapshot, cleanCard, hashOf, BOARD_SCHEMA } from './board.mjs';
import { DEFAULT_WORK_CONFIG } from './config.mjs';

export const ALL_KEY = 'all';
export const SWEEP_MS = 15_000;
const MAX_KEYWORDS = 10;

const notFound = () => new AppError(404, 'not_found', '没有这个接口');
const iso = (ms) => (ms ? new Date(Number(ms)).toISOString() : null);

export function createWorkService({ config, store, workStore, access, chat, hub, log = () => {}, now = Date.now, sweepMs = SWEEP_MS }) {
  const ws = workStore;
  const wcfg = () => config.work ?? DEFAULT_WORK_CONFIG;
  const logLine = (event, extra = {}) => log(JSON.stringify({ time: new Date(now()).toISOString(), event, ...extra }));
  const bot = () => access.pmBot();

  // ---- 项目 ----
  const defaultKeywords = (title) => (typeof title === 'string' && [...title.trim()].length >= 2 ? [title.trim()] : []);
  const keywordsFor = (uid, title, settings = null) => {
    const k = settings ? (settings.has(uid) ? settings.get(uid) : null) : ws.keywordsOf(uid);
    return k ?? defaultKeywords(title);
  };
  // 有效的项目会话：PM 的会话、主人还有使用权限。
  const liveProjects = () => (bot() ? ws.projectConvs(bot()).filter((p) => access.allowed(p.owner_id)) : []);

  function requireUser(userId) {
    if (!access.enabled() || !access.allowed(userId)) throw notFound();
  }
  // 这个人能看的项目：'all' 或他自己的项目会话。→ { key, conv|null }
  function projectFor(userId, pid) {
    requireUser(userId);
    if (pid === ALL_KEY) return { key: ALL_KEY, conv: null };
    if (typeof pid !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(pid)) throw new AppError(404, 'not_found', '没有这个项目');
    const conv = ws.projectConv(bot(), pid);
    if (!conv || conv.owner_id !== userId) throw new AppError(404, 'not_found', '没有这个项目');
    return { key: pid, conv };
  }

  // ---- 连接器状态 ----
  const connectorState = () => ws.getState('connector') ?? null;
  function status() {
    const st = connectorState();
    const last = st?.lastSeenMs ?? null;
    const online = last !== null && now() - last <= wcfg().staleMs;
    return {
      online, lastSeenAt: iso(last), lastFullAt: iso(st?.lastFullMs ?? null), hermes: st?.hermes ?? null,
      boardReadAt: st?.boardReadAt ?? null, staleAfterSec: Math.round(wcfg().staleMs / 1000),
    };
  }
  let lastOnline = null;
  function publishConnector(force = false) {
    const s = status();
    if (!force && lastOnline === s.online) return;
    lastOnline = s.online;
    const ids = access.allowedUserIds();
    if (ids.length) hub.publish(ids, 'work.connector', { online: s.online, lastSeenAt: s.lastSeenAt, hermes: s.hermes }, { durable: false });
  }
  function touchConnector(extra = {}) {
    const st = connectorState() ?? {};
    ws.setState('connector', { ...st, ...extra, lastSeenMs: now() });
    publishConnector();
  }
  const HERMES_STATES = ['ok', 'slow', 'error'];
  const cleanMeta = (b) => ({
    hermes: HERMES_STATES.includes(b?.hermes) ? b.hermes : null,
    boardReadAt: typeof b?.boardReadAt === 'string' && !Number.isNaN(Date.parse(b.boardReadAt)) ? new Date(b.boardReadAt).toISOString() : null,
    version: typeof b?.connector?.version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(b.connector.version) ? b.connector.version : null,
  });

  // 连接器要的项目名单（它据此把卡分到项目里）。etag 变了它才重新取（每次推送的响应里都带当前 etag）。
  function projectList() {
    const settings = ws.keywordsSettings();
    return liveProjects().map((p) => ({ id: p.uid, title: p.title ?? null, keywords: keywordsFor(p.uid, p.title, settings) }));
  }
  const etagOf = (projects) => hashOf({ p: projects }).slice(0, 16);
  const projectsEtag = () => etagOf(projectList());
  function connectorProjects() {
    const projects = projectList();
    return { schema: BOARD_SCHEMA, projects, includeAll: true, etag: etagOf(projects) };
  }

  // ---- 收快照 ----
  const validKeys = () => new Set([ALL_KEY, ...liveProjects().map((p) => p.uid)]);
  // body = { generatedAt, connector:{version}, hermes, boardReadAt, projects: {key: snapshot|null}, cards: {id: card|null} }
  function ingest(body, { full }) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new AppError(400, 'bad_request', '请求格式不对');
    if (body.schema !== undefined && body.schema !== BOARD_SCHEMA) throw new AppError(400, 'bad_schema', `快照格式只认 ${BOARD_SCHEMA}`);
    const st = connectorState();
    if (!full && !st?.lastFullMs) { touchConnector(cleanMeta(body)); throw new AppError(409, 'need_full', '还没收到过全量快照，请先推全量'); }
    const projects = body.projects && typeof body.projects === 'object' && !Array.isArray(body.projects) ? body.projects : {};
    const cards = body.cards && typeof body.cards === 'object' && !Array.isArray(body.cards) ? body.cards : {};
    const keys = validKeys();
    const changedProjects = new Map(); // key → version
    const changedCards = new Set();
    let ignored = 0;
    ws.tx(() => {
      for (const [cid, raw] of Object.entries(cards)) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(cid)) { ignored++; continue; }
        if (raw === null) { if (ws.removeCard(cid)) changedCards.add(cid); continue; }
        const c = cleanCard({ ...raw, id: cid });
        if (!c) { ignored++; continue; }
        if (ws.putCard(cid, c, hashOf(c))) changedCards.add(cid);
      }
      for (const [key, raw] of Object.entries(projects)) {
        if (!keys.has(key)) { ignored++; continue; }
        if (raw === null) { if (ws.removeSnapshot(key)) changedProjects.set(key, null); continue; }
        const snap = cleanSnapshot(raw);
        if (!snap) { ignored++; continue; }
        const r = ws.putSnapshot(key, snap, hashOf(snap));
        if (r.changed) changedProjects.set(key, r.version);
      }
      if (full) {
        for (const key of ws.snapshotKeys()) if (!Object.hasOwn(projects, key) || !keys.has(key)) { ws.removeSnapshot(key); changedProjects.set(key, null); }
        const keep = Object.keys(cards).filter((k) => cards[k] !== null);
        for (const gone of ws.keepOnlyCards(keep)) changedCards.add(gone);
      }
    });
    touchConnector({ ...cleanMeta(body), ...(full ? { lastFullMs: now() } : {}) });
    publishChanges(changedProjects, changedCards);
    logLine(full ? 'work_snapshot_full' : 'work_snapshot_delta', { projects: changedProjects.size, cards: changedCards.size, ignored });
    return { ok: true, changedProjects: changedProjects.size, changedCards: changedCards.size, ignored, projectsEtag: projectsEtag() };
  }
  function heartbeat(body) {
    touchConnector(cleanMeta(body ?? {}));
    return { ok: true, projectsEtag: projectsEtag(), needFull: !connectorState()?.lastFullMs };
  }

  // 变了的项目（或含有变了的卡的项目）→ 给看得到它的人发 work.update。
  function publishChanges(changedProjects, changedCards) {
    const touched = new Map(changedProjects);
    if (changedCards.size) {
      for (const key of ws.snapshotKeys()) {
        if (touched.has(key)) continue;
        const s = ws.getSnapshot(key);
        if (s?.data?.cardIds?.some((c) => changedCards.has(c))) touched.set(key, s.version);
      }
    }
    if (!touched.size) return;
    const owners = new Map(liveProjects().map((p) => [p.uid, p.owner_id]));
    const allUsers = access.allowedUserIds();
    for (const [key, version] of touched) {
      const s = version === null ? null : ws.getSnapshot(key);
      const users = key === ALL_KEY ? allUsers : owners.has(key) ? [owners.get(key)] : [];
      if (!users.length) continue;
      const cardsHere = s ? s.data.cardIds.filter((c) => changedCards.has(c)) : [];
      hub.publish(users, 'work.update', {
        projectId: key, version: s?.version ?? null, removed: version === null, counts: s?.data?.counts ?? null, cards: cardsHere, at: iso(now()),
      });
    }
  }

  // ---- 给用户看的 ----
  const projectView = (p, settings) => {
    const s = ws.getSnapshot(p.uid);
    return { id: p.uid, title: p.title ?? null, icon: p.icon ? { name: p.icon, color: p.icon_color } : null, keywords: keywordsFor(p.uid, p.title, settings),
      keywordsCustom: settings.has(p.uid) && settings.get(p.uid) !== null, counts: s?.data?.counts ?? null, version: s?.version ?? null, dataAt: iso(s?.updatedMs ?? null) };
  };
  function overview(userId) {
    requireUser(userId);
    const settings = ws.keywordsSettings();
    const all = ws.getSnapshot(ALL_KEY);
    return {
      connector: status(),
      all: { id: ALL_KEY, counts: all?.data?.counts ?? null, version: all?.version ?? null, dataAt: iso(all?.updatedMs ?? null) },
      projects: ws.projectConvs(bot()).filter((p) => p.owner_id === userId).map((p) => projectView(p, settings)),
    };
  }
  function board(userId, pid) {
    const { key, conv } = projectFor(userId, pid);
    const s = ws.getSnapshot(key);
    const settings = ws.keywordsSettings();
    return {
      project: conv ? projectView(conv, settings) : { id: ALL_KEY, title: null, icon: null, keywords: [], keywordsCustom: false },
      board: s ? { ...s.data, version: s.version, dataAt: iso(s.updatedMs) } : null, // null = 连接器还没推过这个项目
      connector: status(),
    };
  }
  function card(userId, pid, cardId) {
    const { key } = projectFor(userId, pid);
    const s = ws.getSnapshot(key);
    if (typeof cardId !== 'string' || !s?.data?.cardIds?.includes(cardId)) throw new AppError(404, 'not_found', '这个项目里没有这张卡');
    const c = ws.getCard(cardId);
    if (!c) throw new AppError(404, 'not_found', '这张卡的详情还没有推过来');
    return { card: { ...c.data, dataAt: iso(c.updatedMs) }, readOnly: true };
  }
  // 项目的标题关键词（NWEB 这边的设置，不碰看板）：标题里带这些词的卡也算这个项目的。null = 恢复默认（会话标题）。
  function setKeywords(userId, pid, keywords) {
    const { key, conv } = projectFor(userId, pid);
    if (!conv) throw new AppError(400, 'bad_request', '「全部」没有关键词');
    let k = null;
    if (keywords !== null) {
      if (!Array.isArray(keywords) || keywords.length > MAX_KEYWORDS || !keywords.every((x) => typeof x === 'string')) throw new AppError(400, 'bad_keywords', `关键词最多 ${MAX_KEYWORDS} 个`);
      k = [...new Set(keywords.map((x) => x.replace(/[\u0000-\u001f\u007f]/g, '').trim()).filter(Boolean))];
      if (k.some((x) => [...x].length < 2 || [...x].length > 40)) throw new AppError(400, 'bad_keywords', '每个关键词 2–40 个字');
    }
    ws.setKeywords(key, k);
    logLine('work_keywords_changed', { projectId: key, count: k?.length ?? null });
    const settings = ws.keywordsSettings();
    return { project: projectView(conv, settings) };
  }

  // 会话列表上项目行的计数（chat/service.mjs 的会话视图用）。
  function countsFor(uid) {
    const s = ws.getSnapshot(uid);
    if (!s) return null;
    const c = s.data.counts;
    return { waiting: c.waiting, notDone: c.notDone, running: c.running, stale: !status().online, version: s.version };
  }

  // ---- 定时：连接器掉线检测 ----
  const sweep = () => publishConnector();
  let timer = null;
  if (sweepMs > 0 && access.enabled()) { timer = setInterval(sweep, sweepMs); timer.unref?.(); }
  const stop = () => { if (timer) clearInterval(timer); timer = null; };

  return { enabled: access.enabled, status, connectorProjects, ingest, heartbeat, overview, board, card, setKeywords, countsFor, sweep, stop };
}
