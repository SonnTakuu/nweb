// T-119 播放小组（方案 C-205 第 2 版，原型 t119-group-v1）。一起看同一部剧 / 电影的家人共用一份进度。
//
// 存法：小组进度存在 NWEB（store/play-groups.mjs），再用每个成员自己的绑定令牌写进他自己的 Emby 记录
// （先读后写、已看完只增不减、写完读回核对；对不上标「没同步上」）——这样电视上的 Emby 也跟着变。
// 规则（产品决定 通过的三件按推荐 + 第 6 节默认）：
//   - 加人不用对方同意；对方收到通知（站内收件箱 + 推送），可随时退出。谁都能加人、移人；只剩一个人时小组解散。
//   - 每一集各留最新那条；「继续播放」跟最后停下或看完的人走；看完的不被改回没看；正在播的不被打断（不往正在播这一集的人那里写）。
//   - 播不到 30 秒不算。
//   - 孩子（或任何成员）用他自己的身份看不到这部片时，不能加进来（「现在加不了」）。管理员身份不用来替人查权限。
//   - 在电视上用 Emby 看的：有成员下次在 NWEB 打开这部片（读小组）时，按各人 Emby 里更新的记录并进小组（reconcile）。
//   - 管理员开关：实例设置 nweb.playGroups（默认取品牌的 features.playGroups）；关掉后接口 404、进度不再同步，小组和记录都留着。

import { MediaError } from './service.mjs';
import { appUrl } from '../app-url.mjs';

const MIN_WATCH_SEC = 30;
const DONE_RATIO = 0.9;           // Emby 的默认「看到 90% 算看完」
const ACTIVE_MS = 75_000;         // 这么久内报过进度、没报结束 = 正在播这一集
const PUSH_EVERY_MS = 60_000;     // 播放中最多一分钟往别人那里写一次；暂停 / 停下 / 看完立即写
const RECONCILE_MS = 20_000;
const MAX_TRACK = 5000;
const CONCURRENCY = 4;

export function createPlayGroupService({ store, media, config, push, log = () => {}, now = Date.now }) {
  const pg = store.playGroups;
  const watch = new Map();     // `${uid}|${item}` → { at, sec, paused, counted }
  const active = new Map();    // `${uid}|${item}` → at
  const pushedAt = new Map();  // groupId → at
  const reconciledAt = new Map();
  // NWEB 自己替谁报给 Emby 的最后时间存在库里（pg.noteOwnReport / ownReportAt，按成员＋条目）：reconcile 时不当作「电视上看的」，重启后照样认得出。

  function enabled() {
    const raw = store.nwebInstance.raw('nweb');
    if (typeof raw.playGroups === 'boolean') return raw.playGroups;
    return config.features?.playGroups === true;
  }
  function requireEnabled() {
    if (!enabled()) throw new MediaError(404, 'play_groups_off', '播放小组没有打开');
  }

  const bounded = (map, k, v) => { map.delete(k); map.set(k, v); if (map.size > MAX_TRACK) map.delete(map.keys().next().value); };

  function titleOf(item) {
    if (!item) return null;
    if (item.kind === 'episode' && item.series?.id) return { titleId: item.series.id, kind: 'series' };
    if (item.kind === 'series') return { titleId: item.id, kind: 'series' };
    if (item.kind === 'movie') return { titleId: item.id, kind: 'movie' };
    return null;
  }

  async function memberViewer(userId) {
    try { return media.viewer(userId); } catch { return null; }
  }

  // 这个人用他自己的身份能不能看到这部片（属于他看得到的激活视频库）。
  async function canSee(v, titleId) {
    const libs = await media.videoLibraries(v);
    return Boolean(await media.libraryOf(v, titleId, libs.map((l) => l.id)));
  }

  function profile(userId) {
    const p = store.users.getProfile(userId);
    return p ? { id: p.id, displayName: p.displayName, username: p.username, avatarUrl: p.avatarUrl } : { id: userId, displayName: '', username: '', avatarUrl: '' };
  }

  function family(exceptId) {
    return store.users.list().filter((u) => !u.disabled && u.id !== exceptId && store.users.isFamily(u.id));
  }

  // 一个人在这部片上自己的记录（Emby 里的，用他自己的令牌读）：每一集 { itemId, positionSec, done, at, season, episode }。
  async function personalRecords(v, titleId, kind) {
    if (kind === 'movie') {
      const it = await media.call(() => v.src.getItem(v.cred, titleId, { detail: false }), { viewer: v });
      return it ? [record(it)].filter(Boolean) : [];
    }
    const eps = await media.call(() => v.src.episodes(v.cred, titleId, { lastPlayed: true }), { viewer: v });
    return eps.map(record).filter(Boolean);
  }
  function record(it) {
    const at = Date.parse(it.user?.lastPlayedAt ?? '');
    if (!Number.isFinite(at)) return null;
    if (!(it.user.positionSec > 0) && !it.user.played) return null;
    return { itemId: it.id, positionSec: it.user.played ? 0 : it.user.positionSec, done: it.user.played === true, at,
      season: it.series?.season ?? null, episode: it.series?.episode ?? null };
  }

  // ---- 写进各成员的 Emby ----
  async function pool(items, fn) {
    const queue = [...items];
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
      while (queue.length) await fn(queue.shift());
    }));
  }

  // 把小组里的若干集（默认全部）写给除 exceptUser 以外的每个成员。正在播这一集的人跳过（不打断）。
  async function propagate(group, { items = null, exceptUser = null } = {}) {
    if (!enabled()) return;
    const eps = pg.episodes(group.id).filter((e) => !items || items.includes(e.itemId));
    if (!eps.length) return;
    for (const m of pg.members(group.id)) {
      if (m.userId === exceptUser) continue;
      const v = await memberViewer(m.userId);
      if (!v) { pg.setSyncFailed(group.id, m.userId, true); continue; }
      let failed = false;
      await pool(eps, async (e) => {
        const ak = `${m.userId}|${e.itemId}`;
        if (now() - (active.get(ak) ?? 0) < ACTIVE_MS) return;
        try {
          // 写前再核一次这个人看得到这一集（管理员身份不管库权限；这里用的本来就是他自己的令牌，再核一次免得写进看不到的库）。
          const libs = await media.videoLibraries(v);
          if (!(await media.libraryOf(v, e.itemId, libs.map((l) => l.id)))) return;
          const res = await v.src.writeGroupProgress(v.cred, e.itemId, { positionSec: e.done ? 0 : e.positionSec, played: e.seen, at: e.at });
          if (!res.ok) failed = true;
          pg.noteOwnReport(m.userId, e.itemId, e.at);
          media.browseCache.delete(`item|${v.key}|${e.itemId}`);
        } catch (err) {
          failed = true;
          log(`[playgroup] 写入成员记录失败（不影响小组进度）：code=${err?.code ?? err?.kind ?? 'internal'}`);
        }
      });
      pg.setSyncFailed(group.id, m.userId, failed);
    }
  }

  // ---- 并进各人 Emby 里更新的记录（建组 / 加人时并入历史；之后并入电视上看的）----
  async function reconcile(group, { force = false } = {}) {
    if (!force && now() - (reconciledAt.get(group.id) ?? 0) < RECONCILE_MS) return false;
    reconciledAt.set(group.id, now());
    const known = new Map(pg.episodes(group.id).map((e) => [e.itemId, e]));
    const touched = new Set();
    for (const m of pg.members(group.id)) {
      const v = await memberViewer(m.userId);
      if (!v) continue;
      let recs;
      try { recs = await personalRecords(v, group.titleId, group.kind); } catch { continue; }
      for (const r of recs) {
        const k = known.get(r.itemId);
        // 这条是 NWEB 自己报上去的（本人在 NWEB 里播的、或小组写过去的）：不是别的设备看的，不并（包括「看完」和小组里还没有的集）。
        if (r.at <= pg.ownReportAt(m.userId, r.itemId) + 5000) continue;
        if (k) {
          const newer = r.at > k.at + 5000;
          const differs = Math.abs((r.positionSec ?? 0) - (k.positionSec ?? 0)) > 5 || r.done !== k.done;
          const fillsSeen = r.done && !k.seen;
          if (!(newer && differs) && !fillsSeen) continue;
        }
        const res = pg.record(group.id, { userId: m.userId, ...r });
        if (res.changed) touched.add(r.itemId);
        known.set(r.itemId, pg.episodes(group.id).find((e) => e.itemId === r.itemId));
      }
    }
    if (touched.size) await propagate(pg.byId(group.id), { items: [...touched] });
    return touched.size > 0;
  }

  // ---- 读 ----
  function presentGroup(group, meId) {
    const members = pg.members(group.id).map((m) => ({ ...profile(m.userId), me: m.userId === meId, syncFailed: m.syncFailed, last: m.last }));
    const g = pg.byId(group.id);
    return { id: g.id, titleId: g.titleId, kind: g.kind, name: g.name, members, last: g.last ? { ...g.last, by: profile(g.last.userId) } : null };
  }

  // 「继续播放」指向哪：最后那条没看完 → 那一集那个位置；看完了 → 下一集开头（跨季也接上，第 0 季特别篇不接）；全剧 / 电影看完 → done。
  async function target(v, group) {
    const g = pg.byId(group.id);
    const l = g?.last;
    if (!l) return null;
    if (!l.done) return { itemId: l.itemId, positionSec: l.positionSec, season: l.season, episode: l.episode, done: false };
    if (g.kind === 'movie') return { itemId: l.itemId, positionSec: 0, season: null, episode: null, done: true };
    let eps;
    try { eps = await media.call(() => v.src.episodes(v.cred, g.titleId, {}), { viewer: v }); } catch { return { itemId: l.itemId, positionSec: 0, done: true }; }
    const seen = new Set(pg.episodes(g.id).filter((e) => e.seen).map((e) => e.itemId));
    const ordered = eps.filter((e) => e.kind === 'episode' && e.series?.season > 0)
      .sort((a, b) => (a.series.season - b.series.season) || ((a.series.episode ?? 0) - (b.series.episode ?? 0)));
    const i = ordered.findIndex((e) => e.id === l.itemId);
    const next = ordered.slice(i + 1).find((e) => !seen.has(e.id)) ?? ordered.slice(i + 1)[0];
    if (!next) return { itemId: l.itemId, positionSec: 0, season: l.season, episode: l.episode, done: true };
    return { itemId: next.id, positionSec: 0, season: next.series.season, episode: next.series.episode, done: false, next: true };
  }

  async function view(v, titleId) {
    requireEnabled();
    const group = pg.forUser(v.userId, titleId);
    if (!group) return { enabled: true, group: null };
    try { await reconcile(group); } catch (err) { log(`[playgroup] 并入记录失败：code=${err?.code ?? 'internal'}`); }
    if (!pg.byId(group.id)) return { enabled: true, group: null };
    return { enabled: true, group: { ...presentGroup(group, v.userId), target: await target(v, group) } };
  }

  // 选人面板：每位家人一行。reason：null（能加）| in_group（已在本组）| other_group | not_bound | no_access。
  async function candidates(v, titleId, kind) {
    requireEnabled();
    const group = pg.forUser(v.userId, titleId);
    const mine = new Set(group ? pg.members(group.id).map((m) => m.userId) : [v.userId]);
    const out = [];
    for (const u of family(v.userId)) {
      const row = { ...profile(u.id), inGroup: mine.has(u.id), reason: null, last: null };
      if (!row.inGroup) {
        if (pg.otherGroupOf(u.id, titleId, group?.id)) row.reason = 'other_group';
        else {
          const mv = await memberViewer(u.id);
          if (!mv) row.reason = 'not_bound';
          else {
            let ok = false;
            try { ok = await canSee(mv, titleId); } catch { ok = false; }
            if (!ok) row.reason = 'no_access';
            else {
              try {
                const recs = await personalRecords(mv, titleId, kind);
                row.last = recs.sort((a, b) => b.at - a.at)[0] ?? null;
              } catch {}
            }
          }
        }
      } else if (group) {
        row.last = pg.members(group.id).find((m) => m.userId === u.id)?.last ?? null;
      }
      out.push(row);
    }
    return { me: profile(v.userId), items: out };
  }

  function notify(receiverId, kind, { sender, titleId, name, mediaKind }) {
    try {
      store.inbox.insertSystem({ receiverId, kind, ref: `${mediaKind}:${titleId}`, title: `${String(sender.displayName ?? '').slice(0, 60)}\u001f${String(name ?? '').slice(0, 120)}` });
    } catch (err) { log(`[playgroup] 写通知失败：${err?.message ?? err}`); }
    if (kind !== 'playgroup_added') return;
    try {
      push?.notify(receiverId, 'videos.group', {
        url: appUrl(config.slugs, 'videos'), tag: `playgroup:${titleId}`, senderId: sender.id, senderName: sender.displayName ?? '', text: `《${String(name ?? '').slice(0, 80)}》`,
      })?.catch?.(() => {});
    } catch (err) { log(`[playgroup] 推送失败：${err?.message ?? err}`); }
  }

  // 建组 / 加人。addIds 里每个人都按候选规则在服务端再核一次（不信客户端）。
  async function add(v, item, addIds) {
    requireEnabled();
    const t = titleOf(item);
    if (!t) throw new MediaError(400, 'not_groupable', '只有剧集和电影能建播放小组');
    const ids = [...new Set(addIds)].filter((id) => Number.isInteger(id) && id !== v.userId);
    if (!ids.length) throw new MediaError(400, 'bad_request', '请选一位一起看的家人');
    const cands = await candidates(v, t.titleId, t.kind);
    for (const id of ids) {
      const c = cands.items.find((x) => x.id === id);
      if (!c) throw new MediaError(400, 'not_family', '只能加家里的成员');
      if (c.reason) throw new MediaError(409, `cannot_add_${c.reason}`, '这位家人现在加不进来');
    }
    const at = now();
    let group = pg.forUser(v.userId, t.titleId);
    if (!group) {
      const name = item.kind === 'episode' ? (item.series?.name ?? '') : item.name;
      group = pg.byId(pg.create({ titleId: t.titleId, kind: t.kind, name, createdBy: v.userId, at }));
    }
    const fresh = ids.filter((id) => !pg.members(group.id).some((m) => m.userId === id));
    for (const id of fresh) pg.addMember(group.id, id, { titleId: t.titleId, addedBy: v.userId, at });
    // 加入那一刻：并入全组各人自己的记录（取最近一次播放的那条当小组进度，各人看完的集合并），再写给每个人。
    await reconcile(group, { force: true });
    await propagate(pg.byId(group.id));
    const sender = profile(v.userId);
    for (const id of fresh) notify(id, 'playgroup_added', { sender, titleId: t.titleId, name: group.name, mediaKind: t.kind });
    return view(v, t.titleId);
  }

  async function remove(v, titleId, userId) {
    requireEnabled();
    const group = pg.forUser(v.userId, titleId);
    if (!group || !pg.members(group.id).some((m) => m.userId === userId)) throw new MediaError(404, 'not_in_group', '这个人不在小组里');
    const res = pg.removeMember(group.id, userId);
    if (userId !== v.userId) notify(userId, 'playgroup_removed', { sender: profile(v.userId), titleId, name: group.name, mediaKind: group.kind });
    return { ...res, ...(await view(v, titleId)) };
  }

  // ---- 进度上报之后（routes/videos.mjs 的 /progress 调）----
  // item 是已核过权限的条目详情；p 是 parseProgress 的结果。失败只记日志，不影响上报结果。
  async function onProgress(v, item, p) {
    const key = `${v.userId}|${item.id}`;
    const t = now();
    if (p.ended && !p.offline) active.delete(key); else if (!p.offline && !p.paused) bounded(active, key, t);
    else active.delete(key);
    if (!enabled()) return;
    const tt = titleOf(item);
    if (!tt) return;
    const group = pg.forUser(v.userId, tt.titleId);
    if (!group) { watch.delete(key); return; }
    pg.noteOwnReport(v.userId, item.id, t);
    // 播了多久：两次上报之间的真实时间（上一次没暂停才算，最多算 30 秒一段），累计到这一集这次播放。
    let w = watch.get(key);
    if (!w || t - w.at > 30 * 60_000) w = { at: t, sec: 0, paused: true, counted: false };
    if (!w.paused) w.sec += Math.min(30, Math.max(0, (t - w.at) / 1000));
    w.at = t; w.paused = p.paused || p.ended;
    const offlineCounts = p.offline && (p.ended || p.positionSec >= MIN_WATCH_SEC);
    if (w.sec >= MIN_WATCH_SEC || offlineCounts) w.counted = true;
    if (p.ended) watch.delete(key); else bounded(watch, key, w);
    if (!w.counted) return;
    const dur = item.durationSec || 0;
    const done = dur > 0 && p.positionSec >= dur * DONE_RATIO;
    const at = p.offline && Number.isSafeInteger(p.playedAt) ? Math.min(p.playedAt, t) : t;
    pg.record(group.id, { userId: v.userId, itemId: item.id, positionSec: p.positionSec, done, at,
      season: item.series?.season ?? null, episode: item.series?.episode ?? null });
    const urgent = p.paused || p.ended || done;
    if (!urgent && t - (pushedAt.get(group.id) ?? 0) < PUSH_EVERY_MS) return;
    pushedAt.set(group.id, t);
    try { await propagate(pg.byId(group.id), { items: [item.id], exceptUser: v.userId }); } catch (err) { log(`[playgroup] 同步失败：code=${err?.code ?? 'internal'}`); }
  }

  // ---- 首页「继续观看」：这个人所在的小组各一条（指向小组进度），别的同一部片的条目让位 ----
  async function resumeEntries(v) {
    if (!enabled()) return [];
    const out = [];
    for (const g of pg.groupsOf(v.userId)) {
      if (!g.last) continue;
      try { await reconcile(g); } catch {}
      const fresh = pg.byId(g.id);
      if (!fresh?.last) continue;
      const tg = await target(v, fresh);
      if (!tg || tg.done) continue;
      out.push({ group: fresh, target: tg, members: pg.members(g.id).length, by: profile(fresh.last.userId), at: fresh.last.at });
    }
    return out;
  }

  // 剧集页、选集：把小组的每一集叠到这个人看到的进度上（写 Emby 失败时界面也按小组显示）。
  function overlay(v, titleId) {
    if (!enabled()) return null;
    const group = pg.forUser(v.userId, titleId);
    if (!group) return null;
    return new Map(pg.episodes(group.id).map((e) => [e.itemId, e]));
  }

  return { enabled, inAnyGroup: (uid) => enabled() && pg.groupsOf(uid).length > 0, titleOf, view, candidates, add, remove, onProgress, resumeEntries, overlay, target, groupFor: (uid, titleId) => pg.forUser(uid, titleId) };
}
