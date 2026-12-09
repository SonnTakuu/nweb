// 测试用的 Emby 4.10 替身：一个极小的本地 HTTP 服务，只实现 NWeb 用到的接口，请求和响应的形状照
// dev.emby.media 的 REST API 文档（来源见 src/media/emby.mjs 文件头）。它不是真 Emby，真 Emby 上的行为由 test/live/emby.test.mjs 验证。
//
// 约定（和文档一致的部分）：
// - 认证：POST /Users/AuthenticateByName {Username, Pw}，头 X-Emby-Authorization；返回 {User, SessionInfo, AccessToken, ServerId}。
//   之后只认 X-Emby-Token 头（不认 api_key 查询参数，用来确认 NWeb 不把令牌放进 URL）。
// - 列表返回 QueryResult {Items, TotalRecordCount}；Latest 返回数组。
// - 用户只能看到自己有权限的库里的条目：没权限的条目按 404 处理，列表里没有。
// - 照片库的 CollectionType 是 homevideos；混合库没有 CollectionType。
// 替身自己的选择（真 Emby 未验证的地方，测试不依赖它们的细节）：条目 ID 用短字符串；MediaSource.Id = 'ms-' + 条目 ID；
// TranscodingUrl 带 api_key（用来确认 NWeb 会把它去掉）。

import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';

export const VIDEO_BYTES = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 251));

// host：监听地址（默认 127.0.0.1）。冒烟脚本里 NWeb 是真进程、用默认地址守卫（拒绝回环），所以替身要监听在本机的非回环地址上。
export async function startEmbyDouble({ host = '127.0.0.1' } = {}) {
  const state = {
    server: { Id: 'srv-example-1', ServerName: 'example host', Version: '4.10.2.0' },
    users: [], // { Id, Name, Pw, admin, libs: 'all' | [libId] }
    libs: [], // { id, name, type (CollectionType 或 undefined), locations }
    items: new Map(), // Id → BaseItemDto 片段 + lib
    userData: new Map(), // `${uid}|${id}` → { Played, IsFavorite, PlaybackPositionTicks, LastPlayedDate }
    tokens: new Map(), // token → { userId, deviceId }
    secrets: new Set(), // 替身发出去的令牌和收到的密码，测试检查有没有泄露
    requests: [], // { method, path, query, token }
    playback: [], // { kind:'start'|'progress'|'stop', path, userId, itemId, body, query, auth, deviceId, contentType }
    failPlayback: false, // true：/Sessions/Playing* 一律 500（测「上报失败不影响播放」）
    authHeaders: [],
    failNext: null, // 'unauthorized' | 'down'：下一次（带令牌的）请求失败
    failPlayed: new Set(), // 这些条目的 POST PlayedItems 返回 500（测「标记为已读完」的部分失败）
    random: Math.random,
    boxsets: new Map(), // 视频推荐（R1）：合集 id → { name, ids }
    // 0.6.11：上传 / 截取入库
    mediaUpdates: [], // POST /Library/Media/Updated 收到的 { Path, UpdateType }
    autoScan: true, // true：收到 Created 就当场「扫描」出一个 Video 条目（false：等测试自己调 scan()）
    itemUpdates: [], // POST /Items/{id} 收到的整条 dto
    images: [], // POST /Items/{id}/Images/Primary 收到的 { id, contentType, base64 }
    trickplays: new Map(), // 条目 ID → BIF bytes；未设置时返回 4.10.2 的空 BIF
    trickplayDelayMs: 0,
    trickplayContentLength: null,
    collections: [], // { name, ids }
    refreshes: [],
    noMediaUpdated: false, // true：/Library/Media/Updated 回 404（测退回整库刷新）
    streamType: 'video/mp4', // /Videos/{id}/stream 回的 Content-Type（null = 不带这个头）；0.6.29 videofix 测「Emby 没给视频类型」
    // 0.6.29 videofix 第三轮：负载测量用
    streamHold: false, // true：不带终点的 Range（bytes=N-）先发 100 字节，然后一直挂着直到对方断开（像一个长视频文件）
    openStreams: 0, peakStreams: 0, closedStreams: 0,
    psSeq: 0, // PlaybackInfo 每次给一个新的 PlaySessionId：ps-1、ps-2…
    transcodes: new Map(), // PlaySessionId → { item, device, active }：master.m3u8 一取就算 Emby 起了一个 ffmpeg
    peakTranscodes: 0, restartedTranscodes: 0, // 停掉之后又来要分片 = Emby 会为它重新起转码
    scanSeq: 0,
  };
  // 「扫描」：把一个路径变成库里的 Video 条目（路径在哪个库的文件夹下就归哪个库）。
  function scan(path) {
    const lib = state.libs.find((l) => l.locations.some((loc) => path === loc || path.startsWith(`${loc}/`)));
    if (!lib || [...state.items.values()].some((it) => it.Path === path)) return null;
    state.scanSeq += 1;
    return addItem({ Id: `scan-${state.scanSeq}`, Name: path.split('/').pop().replace(/\.[^.]+$/, ''), Type: 'Video', MediaType: 'Video', ParentId: lib.id, Path: path, RunTimeTicks: 300_000_000, Container: 'mp4',
      DateCreated: new Date(Date.UTC(2027, 0, 1) + state.scanSeq * 1000).toISOString(), MediaStreams: [{ Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080, Index: 0, IsDefault: true }] });
  }

  function addUser({ name, pw, admin = false, libs = 'all' }) {
    const u = { Id: `eu-${name}`, Name: name, Pw: pw, admin, libs,
      policy: { EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true } };
    state.users.push(u);
    state.secrets.add(pw);
    return u;
  }
  function addLib({ id, name, type, locations = [`/media/${id}`], mergeTop }) {
    state.libs.push({ id, name, type, locations, mergeTop });
    state.items.set(id, { Id: id, Name: name, Type: 'CollectionFolder', IsFolder: true, CollectionType: type, lib: id, ParentId: null, ImageTags: { Primary: `t-${id}` } });
  }
  let clock = Date.UTC(2026, 0, 1);
  function addItem(it) {
    const parent = state.items.get(it.ParentId);
    const lib = parent.lib;
    clock -= 3600_000;
    const date = new Date(clock).toISOString();
    const item = {
      IsFolder: false, DateCreated: date, PremiereDate: it.Type === 'Photo' || it.Type === 'Video' ? date : undefined,
      ImageTags: { Primary: `t-${it.Id}` }, BackdropImageTags: [], ...it, lib,
    };
    if (it.Path === undefined && parent) item.Path = `${parent.Path ?? state.libs.find((l) => l.id === lib).locations[0]}/${it.Name}`;
    state.items.set(it.Id, item);
    return item;
  }
  const canSee = (u, libId) => u.libs === 'all' || u.libs.includes(libId);

  function ancestors(id) {
    const out = [];
    let cur = state.items.get(id)?.ParentId;
    while (cur) { out.push(cur); cur = state.items.get(cur)?.ParentId; }
    return out;
  }

  function ud(uid, id) {
    const k = `${uid}|${id}`;
    if (!state.userData.has(k)) state.userData.set(k, { Played: false, IsFavorite: false, PlaybackPositionTicks: 0, LastPlayedDate: null, PlayCount: 0 });
    return state.userData.get(k);
  }
  // 剧集 / 季：像 Emby 一样由下面的集算出 UnplayedItemCount 和 Played（全看完 = Played）。【推断】真 Emby 对剧集是这样给的，未在真实服务器上核对。
  const episodesOf = (id) => [...state.items.values()].filter((it) => it.Type === 'Episode' && (it.SeriesId === id || it.SeasonId === id));
  const udDto = (uid, id) => {
    const base = { PlayCount: 0, ...ud(uid, id), PlayedPercentage: null, Key: id, ItemId: id, ServerId: state.server.Id, Rating: null };
    const t = state.items.get(id)?.Type;
    if (t === 'Series' || t === 'Season') {
      const eps = episodesOf(id);
      const unplayed = eps.filter((e) => !ud(uid, e.Id).Played).length;
      Object.assign(base, { UnplayedItemCount: unplayed, Played: eps.length > 0 && unplayed === 0 });
    }
    return base;
  };

  // 真 Emby 4.10.2：请求带了 Fields 却没点名 Width / Height，列表和单条都不回宽高（T-362 在测试 Emby 上实测；不带 Fields 的单条才默认给）。
  function dimsByFields(d, q) {
    if (!q.has('Fields')) return d;
    const f = q.get('Fields').split(',');
    if (!f.includes('Width')) delete d.Width;
    if (!f.includes('Height')) delete d.Height;
    return d;
  }

  function dto(uid, item, { full = false } = {}) {
    const { lib, Chapters, MediaStreams, Size, ...rest } = item;
    const out = { ...rest, ServerId: state.server.Id, UserData: udDto(uid, item.Id) };
    const collectionIds = [...state.boxsets.entries()].filter(([, box]) => box.ids.includes(item.Id)).map(([id]) => id);
    if (collectionIds.length) out.Collections = collectionIds.map((Id) => ({ Name: state.boxsets.get(Id).name, Id }));
    if (full) {
      out.Chapters = Chapters ?? [];
      out.MediaStreams = MediaStreams ?? [];
      if (item.Type === 'Video' || item.Type === 'Movie' || item.Type === 'Episode') {
        out.MediaSources = [{ Id: `ms-${item.Id}`, Container: item.Container ?? 'mp4', Bitrate: 5_000_000, Size: item.Size ?? VIDEO_BYTES.length, RunTimeTicks: item.RunTimeTicks, MediaStreams: MediaStreams ?? [], SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: true }];
      }
    }
    return out;
  }

  const SORT_KEYS = { PremiereDate: 'PremiereDate', DateCreated: 'DateCreated', SortName: 'Name', ProductionYear: 'ProductionYear', CommunityRating: 'CommunityRating' };

  function queryItems(u, q) {
    const parentId = q.get('ParentId');
    const recursive = q.get('Recursive') === 'true';
    const include = q.get('IncludeItemTypes')?.split(',').filter(Boolean);
    const exclude = q.get('ExcludeItemTypes')?.split(',').filter(Boolean);
    const ids = q.get('Ids')?.split(',').filter(Boolean);
    const term = q.get('SearchTerm')?.toLowerCase();
    const filters = q.get('Filters')?.split(',').filter(Boolean) ?? [];
    let list = [...state.items.values()].filter((it) => it.Type !== 'CollectionFolder' && canSee(u, it.lib));
    // 视频推荐（R1）：合集（BoxSet）。IncludeItemTypes=BoxSet 列合集；ParentId=<合集> 列它的成员（成员本身的 ParentId 仍是所在的库）。
    if (include?.length === 1 && include[0] === 'BoxSet') { // 只列合集时（照片的文件夹查询里也带 BoxSet，那时照旧）
      const all = [...state.boxsets.entries()].map(([Id, b]) => ({ Id, Name: b.name, Type: 'BoxSet', IsFolder: true, ParentId: null }));
      const requested = q.get('Ids')?.split(',').filter(Boolean);
      const matching = requested?.length ? all.filter((it) => requested.includes(it.Id)) : all;
      const start = Number(q.get('StartIndex') ?? 0);
      const limit = q.has('Limit') ? Number(q.get('Limit')) : matching.length;
      return { page: matching.slice(start, start + limit), total: matching.length };
    }
    if (parentId && state.boxsets.has(parentId)) {
      const ids = new Set(state.boxsets.get(parentId).ids);
      // Real Emby returns Collections on BoxSet members. Supplying the same
      // shape lets the adapter fail closed when ParentId is ignored.
      const all = list.filter((it) => ids.has(it.Id)).map((it) => ({ ...it, Collections: [{ Name: state.boxsets.get(parentId).name, Id: parentId }] }));
      const start = Number(q.get('StartIndex') ?? 0);
      const limit = q.has('Limit') ? Number(q.get('Limit')) : all.length;
      return { page: all.slice(start, start + limit), total: all.length };
    }
    if (parentId) {
      list = list.filter((it) => (recursive ? ancestors(it.Id).includes(parentId) : it.ParentId === parentId));
    }
    if (include) list = list.filter((it) => include.includes(it.Type));
    if (exclude) list = list.filter((it) => !exclude.includes(it.Type));
    if (ids) list = list.filter((it) => ids.includes(it.Id));
    if (q.get('MinPremiereDate')) list = list.filter((it) => it.PremiereDate && it.PremiereDate >= q.get('MinPremiereDate'));
    if (term) list = list.filter((it) => String(it.Name ?? '').toLowerCase().includes(term));
    if (filters.includes('IsFavorite')) list = list.filter((it) => ud(u.Id, it.Id).IsFavorite);
    if (filters.includes('IsPlayed')) list = list.filter((it) => ud(u.Id, it.Id).Played);
    if (filters.includes('IsUnplayed')) list = list.filter((it) => !ud(u.Id, it.Id).Played);
    // IsPlayed / IsFavorite 布尔参数（文档参数表里有，「或不是」也能过滤）；ExcludeItemIds 排除。
    if (q.has('IsPlayed')) list = list.filter((it) => ud(u.Id, it.Id).Played === (q.get('IsPlayed') === 'true'));
    if (q.has('IsFavorite')) list = list.filter((it) => ud(u.Id, it.Id).IsFavorite === (q.get('IsFavorite') === 'true'));
    const excl = q.get('ExcludeItemIds')?.split(',').filter(Boolean);
    if (excl) { const ex = new Set(excl); list = list.filter((it) => !ex.has(it.Id)); }
    const by = (q.get('SortBy') ?? 'SortName').split(',')[0];
    // SortBy=Random：替身每次调用都重新洗牌（真 Emby 是否如此【未验证】）。
    if (by === 'Random') {
      for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(state.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; }
      const start = Number(q.get('StartIndex') ?? 0);
      const limit = q.has('Limit') ? Number(q.get('Limit')) : list.length;
      return { page: list.slice(start, start + limit), total: list.length };
    }
    if (by === 'DatePlayed') {
      const dir2 = q.get('SortOrder') === 'Descending' ? -1 : 1;
      list.sort((a, b) => dir2 * String(ud(u.Id, a.Id).LastPlayedDate ?? '').localeCompare(String(ud(u.Id, b.Id).LastPlayedDate ?? '')) || a.Id.localeCompare(b.Id));
      const start = Number(q.get('StartIndex') ?? 0);
      const limit = q.has('Limit') ? Number(q.get('Limit')) : list.length;
      return { page: list.slice(start, start + limit), total: list.length };
    }
    // SortBy 里的每个键依次比，不会拿下一个键的值去顶替空值；空值排哪头见下面。
    // （0.6.29 videofix 以前这里拿 DateCreated 顶替空的 PremiereDate，正好把「家庭视频没有拍摄时间就排到最后」这件事藏住了。）
    const keys = (q.get('SortBy') ?? 'SortName').split(',').map((k) => SORT_KEYS[k] ?? 'Name');
    // SortOrder 可以按键逐个给（逗号分隔）；只给一个时所有键同方向。
    const dirs = (q.get('SortOrder') ?? 'Ascending').split(',').map((x) => (x === 'Descending' ? -1 : 1));
    // 真 Emby 4.10.2（T-077 实测）：空值在升序和降序里都排在最后；SortOrder 逐键生效。
    list.sort((a, b) => {
      for (let i = 0; i < keys.length; i++) {
        const x = a[keys[i]], y = b[keys[i]], d = dirs[i] ?? dirs[0];
        if (x == null && y == null) continue;
        if (x == null) return 1;
        if (y == null) return -1;
        const c = String(x).localeCompare(String(y));
        if (c) return d * c;
      }
      return a.Id.localeCompare(b.Id);
    });
    const start = Number(q.get('StartIndex') ?? 0);
    const limit = q.has('Limit') ? Number(q.get('Limit')) : list.length;
    const total = list.length;
    return { page: list.slice(start, start + limit), total };
  }

  function send(res, status, body, headers = {}) {
    if (body === undefined) { res.writeHead(status, headers); res.end(); return; }
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(text);
  }

  function emptyBif() {
    const bytes = Buffer.alloc(72);
    Buffer.from([0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
    bytes.writeUInt32LE(0, 8);       // version
    bytes.writeUInt32LE(0, 12);      // image count
    bytes.writeUInt32LE(10_000, 16); // interval ms
    return bytes;
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const path = url.pathname;
    const q = url.searchParams;
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch {}
    const token = req.headers['x-emby-token'] ?? null;
    state.requests.push({ method: req.method, path, query: Object.fromEntries(q), token: token ? 'present' : null, hasApiKey: q.has('api_key') });
    if (state.delayMs) await new Promise((r) => setTimeout(r, state.delayMs)); // 测试用：慢存储
    if (req.headers['x-emby-authorization']) state.authHeaders.push(req.headers['x-emby-authorization']);

    if (path === '/System/Info/Public' && req.method === 'GET') return send(res, 200, { ...state.server, LocalAddress: 'http://10.0.0.1:8096' });

    if (path === '/Users/AuthenticateByName' && req.method === 'POST') {
      if (!req.headers['x-emby-authorization']) return send(res, 400, undefined);
      const u = state.users.find((x) => x.Name === body?.Username && x.Pw === body?.Pw);
      if (!u) return send(res, 401, undefined);
      const t = randomBytes(16).toString('hex');
      const dev = /DeviceId="([^"]*)"/.exec(req.headers['x-emby-authorization'])?.[1] ?? '';
      state.tokens.set(t, { userId: u.Id, deviceId: dev });
      state.secrets.add(t);
      return send(res, 200, { User: { Id: u.Id, Name: u.Name, Policy: { IsAdministrator: u.admin, ...u.policy } }, SessionInfo: {}, AccessToken: t, ServerId: state.server.Id });
    }

    // 以下都要令牌
    if (state.failNext === 'down') { state.failNext = null; res.destroy(); return; }
    const sess = token ? state.tokens.get(token) : null;
    if (!sess || state.failNext === 'unauthorized') { state.failNext = null; return send(res, 401, undefined); }
    const u = state.users.find((x) => x.Id === sess.userId);

    if (path === '/Sessions/Logout' && req.method === 'POST') { state.tokens.delete(token); return send(res, 204); }
    if (path === '/System/Info' && req.method === 'GET') return send(res, 200, { ...state.server });

    if (path === '/Library/VirtualFolders/Query' && req.method === 'GET') {
      if (!u.admin) return send(res, 403, undefined);
      const Items = state.libs.map((l) => ({ Name: l.name, Locations: l.locations, CollectionType: l.type, ItemId: l.id, Id: l.id, PrimaryImageItemId: l.id, PrimaryImageTag: `t-${l.id}`, ...(l.mergeTop === undefined ? {} : { LibraryOptions: { MergeTopLevelFolders: l.mergeTop } }) }));
      return send(res, 200, { Items, TotalRecordCount: Items.length });
    }

    let m;
    if ((m = path.match(/^\/Users\/([^/]+)(?:\/(.*))?$/))) {
      if (m[1] !== u.Id) return send(res, 403, undefined);
      const rest = m[2] ?? '';
      if (rest === '') return send(res, 200, { Id: u.Id, Name: u.Name, Policy: { IsAdministrator: u.admin, ...u.policy } });
      if (rest === 'Views') {
        const Items = state.libs.filter((l) => canSee(u, l.id)).map((l) => ({ Id: l.id, Name: l.name, Type: 'CollectionFolder', CollectionType: l.type, IsFolder: true }));
        return send(res, 200, { Items, TotalRecordCount: Items.length });
      }
      if (rest === 'Items' && req.method === 'GET') {
        const { page, total } = queryItems(u, q);
        // 真 Emby 4.10.2 的列表默认不返回 PremiereDate，要在 Fields 里点名（T-077 在 MINI 的库上实测）。
        const wantPD = (q.get('Fields') ?? '').split(',').includes('PremiereDate');
        const out = { Items: page.map((it) => { const d = dimsByFields(dto(u.Id, it), q); if (!wantPD) delete d.PremiereDate; return d; }) };
        // EnableTotalRecordCount=false 时不算总数（真 Emby 此时返回的 TotalRecordCount 值不可靠，这里记下来给测试检查）。
        if (q.get('EnableTotalRecordCount') !== 'false') { out.TotalRecordCount = total; state.countedQueries = (state.countedQueries ?? 0) + 1; }
        return send(res, 200, out);
      }
      if (rest === 'Items/Latest') {
        const pid = q.get('ParentId');
        const include = q.get('IncludeItemTypes')?.split(',').filter(Boolean);
        let list = [...state.items.values()].filter((it) => it.Type !== 'CollectionFolder' && canSee(u, it.lib) && !it.IsFolder && (!pid || ancestors(it.Id).includes(pid)));
        if (include) list = list.filter((it) => include.includes(it.Type));
        if (q.has('IsPlayed')) list = list.filter((it) => ud(u.Id, it.Id).Played === (q.get('IsPlayed') === 'true'));
        list.sort((a, b) => b.DateCreated.localeCompare(a.DateCreated));
        return send(res, 200, list.slice(0, Number(q.get('Limit') ?? 20)).map((it) => dto(u.Id, it)));
      }
      if (rest === 'Items/Resume') {
        const pid = q.get('ParentId');
        const list = [...state.items.values()].filter((it) => canSee(u, it.lib) && (!pid || ancestors(it.Id).includes(pid))
          && ud(u.Id, it.Id).PlaybackPositionTicks > 0 && !ud(u.Id, it.Id).Played);
        return send(res, 200, { Items: list.map((it) => dto(u.Id, it)), TotalRecordCount: 0 });
      }
      if ((m = rest.match(/^Items\/([^/]+)$/)) && req.method === 'GET') {
        const it = state.items.get(m[1]);
        if (!it || !canSee(u, it.lib)) return send(res, 404, undefined);
        return send(res, 200, dimsByFields(dto(u.Id, it, { full: true }), q));
      }
      if ((m = rest.match(/^Items\/([^/]+)\/UserData$/)) && req.method === 'POST') {
        const it = state.items.get(m[1]);
        if (!it || !canSee(u, it.lib)) return send(res, 404, undefined);
        if (state.failPlayback) return send(res, 500, undefined);
        Object.assign(ud(u.Id, it.Id), body);
        return send(res, 200, undefined);
      }
      if ((m = rest.match(/^(PlayedItems|FavoriteItems)\/([^/]+)$/))) {
        const it = state.items.get(m[2]);
        if (!it || !canSee(u, it.lib)) return send(res, 404, undefined);
        if (m[1] === 'PlayedItems' && state.failPlayed.has(it.Id)) return send(res, 500, undefined);
        const d = ud(u.Id, it.Id);
        const on = req.method === 'POST';
        if (m[1] === 'PlayedItems') d.Played = on; else d.IsFavorite = on;
        return send(res, 200, udDto(u.Id, it.Id));
      }
    }

    // 播放会话上报（PlaystateService：postSessionsPlaying / …Progress / …Stopped），JSON 体，用户从令牌认、会话从 X-Emby-Authorization 认。
    // 替身的选择：ItemId 缺失 → 400；条目看不到 → 404；成功 200 空体（文档写的就是 200 空体）。旧的 /Users/{uid}/PlayingItems 不再实现。
    if ((m = path.match(/^\/Sessions\/Playing(?:\/(Progress|Stopped))?$/)) && req.method === 'POST') {
      if (state.failPlayback) return send(res, 500, undefined);
      if (!body || typeof body.ItemId !== 'string') return send(res, 400, undefined);
      const it = state.items.get(body.ItemId);
      if (!it || !canSee(u, it.lib)) return send(res, 404, undefined);
      const kind = m[1] === 'Progress' ? 'progress' : m[1] === 'Stopped' ? 'stop' : 'start';
      state.playback.push({ kind, path, userId: u.Id, itemId: it.Id, body, query: Object.fromEntries(q), auth: req.headers['x-emby-authorization'] ?? null,
        deviceId: sess.deviceId, contentType: req.headers['content-type'] ?? null });
      const d = ud(u.Id, it.Id);
      if (typeof body.PositionTicks === 'number') d.PlaybackPositionTicks = body.PositionTicks;
      d.LastPlayedDate = new Date().toISOString();
      return send(res, 200, undefined);
    }

    if ((m = path.match(/^\/Shows\/([^/]+)\/(Seasons|Episodes)$/))) {
      const s = state.items.get(m[1]);
      if (!s || !canSee(u, s.lib) || q.get('UserId') !== u.Id) return send(res, 404, undefined);
      const type = m[2] === 'Seasons' ? 'Season' : 'Episode';
      let list = [...state.items.values()].filter((it) => it.Type === type && it.SeriesId === s.Id);
      if (type === 'Episode' && q.get('SeasonId')) list = list.filter((it) => it.SeasonId === q.get('SeasonId'));
      list.sort((a, b) => (a.ParentIndexNumber ?? 0) - (b.ParentIndexNumber ?? 0) || (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0));
      // 真 Emby 4.10.2 的列表 UserData 默认不带 LastPlayedDate，Fields 里点名 UserDataLastPlayedDate 才给（T-119 在测试 Emby 上实测）。
      const wantLP = (q.get('Fields') ?? '').split(',').includes('UserDataLastPlayedDate');
      return send(res, 200, { Items: list.map((it) => { const d = dto(u.Id, it); if (!wantLP) d.UserData = { ...d.UserData, LastPlayedDate: undefined }; return d; }), TotalRecordCount: list.length });
    }

    const visible = (id) => { const it = state.items.get(id); return it && canSee(u, it.lib) ? it : null; };

    // ---- 视频推荐（R1）：相似、追剧的下一集。替身的「相似」= 同类型（Genres）个数多的在前；真 Emby 的算法不同，测试不依赖顺序细节 ----
    if ((m = path.match(/^\/Items\/([^/]+)\/Similar$/)) && req.method === 'GET') {
      const seed = visible(m[1]);
      if (!seed || q.get('UserId') !== u.Id) return send(res, 404, undefined);
      const g = new Set(seed.Genres ?? []);
      const list = [...state.items.values()].filter((it) => it.Id !== seed.Id && canSee(u, it.lib) && (it.Type === seed.Type || ['Movie', 'Series'].includes(it.Type) && ['Movie', 'Series'].includes(seed.Type)))
        .map((it) => [it, (it.Genres ?? []).filter((x) => g.has(x)).length]).filter(([, n]) => n > 0)
        .sort((a, b) => b[1] - a[1] || a[0].Id.localeCompare(b[0].Id)).slice(0, Number(q.get('Limit') ?? 12)).map(([it]) => dto(u.Id, it));
      return send(res, 200, { Items: list, TotalRecordCount: list.length });
    }
    if (path === '/Shows/NextUp' && req.method === 'GET') {
      if (q.get('UserId') !== u.Id) return send(res, 404, undefined);
      const pid = q.get('ParentId');
      const out = [];
      for (const s of [...state.items.values()].filter((it) => it.Type === 'Series' && canSee(u, it.lib) && (!pid || ancestors(it.Id).includes(pid)))) {
        const eps = [...state.items.values()].filter((it) => it.Type === 'Episode' && it.SeriesId === s.Id)
          .sort((a, b) => (a.ParentIndexNumber ?? 0) - (b.ParentIndexNumber ?? 0) || (a.IndexNumber ?? 0) - (b.IndexNumber ?? 0));
        let last = -1;
        eps.forEach((e, i) => { if (ud(u.Id, e.Id).Played) last = i; });
        if (last >= 0 && last + 1 < eps.length) out.push(eps[last + 1]);
      }
      const limit = Number(q.get('Limit') ?? 24);
      return send(res, 200, { Items: out.slice(0, limit).map((it) => dto(u.Id, it)), TotalRecordCount: out.length });
    }

    // ---- 0.6.11：扫描通知、改元数据、传封面、合集（都要管理员）----
    if (path === '/Library/Media/Updated' && req.method === 'POST') {
      if (!u.admin) return send(res, 403, undefined);
      if (state.noMediaUpdated) return send(res, 404, undefined);
      for (const up of body?.Updates ?? []) {
        state.mediaUpdates.push(up);
        if (up.UpdateType === 'Created' && state.autoScan) scan(up.Path);
        if (up.UpdateType === 'Deleted') for (const [id, it] of state.items) if (it.Path === up.Path) state.items.delete(id);
      }
      return send(res, 204);
    }
    if ((m = path.match(/^\/Items\/([^/]+)\/Refresh$/)) && req.method === 'POST') {
      if (!u.admin) return send(res, 403, undefined);
      state.refreshes.push(m[1]);
      return send(res, 204);
    }
    if ((m = path.match(/^\/Items\/([^/]+)\/Images\/Primary$/)) && req.method === 'POST') {
      if (!u.admin || !state.items.has(m[1])) return send(res, u.admin ? 404 : 403, undefined);
      state.images.push({ id: m[1], contentType: req.headers['content-type'], base64: raw });
      state.items.get(m[1]).ImageTags = { Primary: `up-${state.images.length}` };
      return send(res, 204);
    }
    if ((m = path.match(/^\/Items\/([^/]+)$/)) && req.method === 'POST') {
      const it = state.items.get(m[1]);
      if (!u.admin || !it) return send(res, u.admin ? 404 : 403, undefined);
      state.itemUpdates.push(body);
      for (const k of ['Name', 'Overview', 'OriginalTitle', 'ProductionYear', 'PremiereDate', 'OfficialRating', 'Genres', 'GenreItems', 'Tags', 'TagItems', 'Studios', 'People', 'ProviderIds']) if (body?.[k] !== undefined) it[k] = body[k];
      return send(res, 204);
    }
    if (path === '/Collections' && req.method === 'POST') {
      if (!u.admin) return send(res, 403, undefined);
      state.collections.push({ name: q.get('Name'), ids: [q.get('Ids')] });
      return send(res, 200, { Id: `col-${state.collections.length}` });
    }

    if ((m = path.match(/^\/Videos\/([^/]+)\/index\.bif$/)) && req.method === 'GET') {
      const it = visible(m[1]);
      if (!it) return send(res, 404, undefined);
      const bytes = state.trickplays.get(m[1]) ?? emptyBif();
      if (state.trickplayDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, state.trickplayDelayMs));
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': String(state.trickplayContentLength ?? bytes.length) });
      return res.end(bytes);
    }

    if ((m = path.match(/^\/Items\/([^/]+)\/Images\/([A-Za-z]+)(?:\/(\d+))?$/))) {
      if (!visible(m[1])) return send(res, 404, undefined);
      const bytes = Buffer.from(`IMG:${m[1]}:${m[2]}:${m[3] ?? ''}:${q.get('MaxWidth') ?? ''}`);
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': bytes.length, etag: '"emby-etag"' });
      return res.end(bytes);
    }
    if ((m = path.match(/^\/Items\/([^/]+)\/Download$/))) {
      if (!visible(m[1])) return send(res, 404, undefined);
      const bytes = Buffer.from(`ORIG:${m[1]}`);
      res.writeHead(200, { 'content-type': 'image/jpeg', 'content-length': bytes.length });
      return res.end(bytes);
    }
    // 0.6.37：GET /Sessions?DeviceId=…：这个设备正在转码的条目 + TranscodingInfo。仿真 Emby 4.10.2 实测的怪癖：
    // 播放地址里只要带了 SubtitleStreamIndex（哪怕 -1），就烧字幕、视频不复制。
    if (path === '/Sessions' && req.method === 'GET') {
      const out = [];
      for (const t of state.transcodes.values()) {
        if (!t.active || t.device !== sess.deviceId || (q.get('DeviceId') && q.get('DeviceId') !== t.device)) continue;
        const tq = t.query ?? {};
        const videoDirect = tq.AllowVideoStreamCopy === 'true' && !('SubtitleStreamIndex' in tq);
        out.push({ DeviceId: t.device, NowPlayingItem: { Id: t.item }, TranscodingInfo: {
          IsVideoDirect: videoDirect, IsAudioDirect: tq.AllowAudioStreamCopy === 'true',
          VideoCodec: videoDirect ? (tq.VideoCodec ?? 'hevc') : 'h264', AudioCodec: tq.AudioCodec ?? 'aac', Container: 'mp4',
          TranscodeReasons: videoDirect ? ['ContainerNotSupported'] : ['ContainerNotSupported', 'DirectPlayError'],
        } });
      }
      return send(res, 200, out);
    }
    if ((m = path.match(/^\/Items\/([^/]+)\/PlaybackInfo$/)) && req.method === 'POST') {
      if (!visible(m[1])) return send(res, 404, undefined);
      state.lastPlaybackInfo = body;
      const id = m[1];
      const ps = `ps-${++state.psSeq}`;
      return send(res, 200, {
        PlaySessionId: ps,
        MediaSources: [{
          Id: `ms-${id}`, Container: 'mkv', SupportsDirectPlay: false, SupportsDirectStream: false, SupportsTranscoding: true,
          TranscodingUrl: `/videos/${id}/${body.DeviceProfile?.TranscodingProfiles?.[0]?.Container === 'mp4' ? 'fmp4/master.m3u8' : 'master.m3u8'}?DeviceId=${encodeURIComponent(sess.deviceId)}&MediaSourceId=ms-${id}&PlaySessionId=${ps}&VideoCodec=h264&api_key=${token}`,
          TranscodingSubProtocol: 'hls', TranscodingContainer: 'ts',
        }],
      });
    }
    if (path === '/Videos/ActiveEncodings' && req.method === 'DELETE') {
      state.stoppedEncodings = (state.stoppedEncodings ?? 0) + 1;
      for (const [ps, t] of state.transcodes) {
        if (t.device === q.get('DeviceId') && (!q.get('PlaySessionId') || q.get('PlaySessionId') === ps)) t.active = false;
      }
      state.lastStopEncoding = Object.fromEntries(q);
      return send(res, 204);
    }
    if ((m = path.match(/^\/Videos\/([^/]+)\/(.+)$/))) {
      if (!visible(m[1])) return send(res, 404, undefined);
      const sub = m[2];
      const psq = q.get('PlaySessionId');
      const transcode = (start) => {
        if (!psq) return;
        const t = state.transcodes.get(psq);
        if (t && !t.active) state.restartedTranscodes += 1;
        if (start || t) state.transcodes.set(psq, { item: m[1], device: sess.deviceId, active: true, query: start ? Object.fromEntries(q) : t?.query });
        state.peakTranscodes = Math.max(state.peakTranscodes, [...state.transcodes.values()].filter((x) => x.active).length);
      };
      if (sub === 'stream') {
        const range = req.headers.range;
        const r = range && /^bytes=(\d+)-(\d*)$/.exec(range);
        if (r && !r[2] && state.streamHold) {
          const start = Number(r[1]);
          res.writeHead(206, { ...(state.streamType ? { 'content-type': state.streamType } : {}), 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${VIDEO_BYTES.length - 1}/${VIDEO_BYTES.length}`, 'content-length': VIDEO_BYTES.length - start });
          state.openStreams += 1;
          state.peakStreams = Math.max(state.peakStreams, state.openStreams);
          res.on('close', () => { state.openStreams -= 1; state.closedStreams += 1; });
          res.write(VIDEO_BYTES.subarray(start, Math.min(start + 100, VIDEO_BYTES.length - 1)));
          return; // 不 end：等对方断开
        }
        if (r) {
          const start = Number(r[1]);
          const end = r[2] ? Math.min(Number(r[2]), VIDEO_BYTES.length - 1) : VIDEO_BYTES.length - 1;
          res.writeHead(206, { ...(state.streamType ? { 'content-type': state.streamType } : {}), 'accept-ranges': 'bytes', 'content-range': `bytes ${start}-${end}/${VIDEO_BYTES.length}`, 'content-length': end - start + 1 });
          return res.end(VIDEO_BYTES.subarray(start, end + 1));
        }
        res.writeHead(200, { ...(state.streamType ? { 'content-type': state.streamType } : {}), 'accept-ranges': 'bytes', 'content-length': VIDEO_BYTES.length });
        return res.end(VIDEO_BYTES);
      }
      if (sub === 'fmp4/master.m3u8' && q.get('SegmentContainer') === 'mp4') {
        transcode(true);
        res.writeHead(200, { 'content-type': 'application/x-mpegURL' });
        return res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\nmain.m3u8?api_key=${token}\n`);
      }
      if (sub === 'fmp4/main.m3u8') {
        res.writeHead(200, { 'content-type': 'application/x-mpegURL' });
        return res.end(`#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-MAP:URI="init.mp4?X-Emby-Token=${token}"\n#EXTINF:6.0,\n0.m4s\n#EXTINF:6.0,\n1.m4s\n#EXT-X-ENDLIST\n`);
      }
      if (/^fmp4\/(init\.mp4|[01]\.m4s)$/.test(sub)) {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        return res.end(`FMP4:${sub}`);
      }
      if (sub === 'master.m3u8') {
        transcode(true);
        const ps = psq ?? 'ps-1';
        res.writeHead(200, { 'content-type': 'application/x-mpegURL' });
        return res.end(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000\nmain.m3u8?PlaySessionId=${ps}&api_key=${token}\n`);
      }
      if (sub === 'main.m3u8') {
        transcode(false);
        const ps = psq ?? 'ps-1';
        res.writeHead(200, { 'content-type': 'application/x-mpegURL' });
        return res.end(`#EXTM3U\n#EXT-X-MAP:URI="/videos/${m[1]}/hls1/main/init.mp4?api_key=${token}"\n#EXTINF:6.0,\nhls1/main/0.ts?PlaySessionId=${ps}\n#EXTINF:6.0,\nhls1/main/1.ts?PlaySessionId=${ps}\n#EXTINF:6.0,\nhls1/main/2.ts?PlaySessionId=${ps}\n#EXTINF:6.0,\nhttp://10.0.0.1:8096/elsewhere/1.ts\n#EXT-X-ENDLIST\n`);
      }
      if (/^hls1\/main\/\d+\.ts$/.test(sub)) {
        transcode(false);
        res.writeHead(200, { 'content-type': 'video/mp2t' });
        return res.end(Buffer.from(`TS:${sub}`));
      }
      if ((m = sub.match(/^([^/]+)\/Subtitles\/(\d+)\/Stream\.vtt$/))) {
        state.vttHits = (state.vttHits ?? 0) + 1;
        state.vttRanges = [...(state.vttRanges ?? []), req.headers.range ?? null];
        res.writeHead(200, { 'content-type': 'text/vtt' });
        return res.end(state.vttBody ?? 'WEBVTT\n\n00:00.000 --> 00:01.000\nhi\n');
      }
      // SB1：内嵌 ASS 原样输出（真 Emby 4.10.2：text/x-ssa）与 MKV 附件（字体）。
      if ((m = sub.match(/^([^/]+)\/Subtitles\/(\d+)\/Stream\.ass$/))) {
        state.assHits = (state.assHits ?? 0) + 1;
        res.writeHead(200, { 'content-type': 'text/x-ssa' });
        return res.end('[Script Info]\r\nScriptType: v4.00+\r\n\r\n[Events]\r\nDialogue: 0,0:00:00.00,0:00:01.00,Default,,0,0,0,,{\\pos(10,20)}hi\r\n');
      }
      if ((m = sub.match(/^([^/]+)\/Attachments\/(\d+)\/Stream$/))) {
        state.fontHits = (state.fontHits ?? 0) + 1;
        res.writeHead(200, { 'content-type': 'font/ttf' });
        return res.end(Buffer.from([0, 1, 0, 0, Number(m[2])]));
      }
    }
    return send(res, 404, undefined);
  });

  await new Promise((resolve) => server.listen(0, host, resolve));
  const { port } = server.address();
  return {
    url: `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    state, addUser, addLib, addItem, ud, scan, removeItem: (id) => state.items.delete(id),
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); }),
  };
}

// 一套固定的测试数据：照片库（文件夹三层）、电影、剧集、混合、第二个家庭视频库、音乐库、alice 看不到的私密库。
export function seedLibrary(emby) {
  emby.addLib({ id: 'lib-photos', name: '家庭照片', type: 'homevideos', locations: ['/srv/example/photo/PhotoLibrary'] });
  emby.addLib({ id: 'lib-movies', name: '电影', type: 'movies' });
  emby.addLib({ id: 'lib-tv', name: '剧集', type: 'tvshows' });
  emby.addLib({ id: 'lib-mixed', name: '混合', type: undefined });
  emby.addLib({ id: 'lib-home2', name: 'VLOG', type: 'homevideos' });
  emby.addLib({ id: 'lib-music', name: '音乐', type: 'music' });
  emby.addLib({ id: 'lib-secret', name: '私密', type: 'movies' });

  const vstreams = [
    { Type: 'Video', Codec: 'h264', Width: 1920, Height: 1080, Index: 0, IsDefault: true },
    { Type: 'Audio', Codec: 'aac', Index: 1, Language: 'jpn', DisplayTitle: 'Japanese AAC', IsDefault: true, Channels: 2 },
    { Type: 'Subtitle', Codec: 'srt', Index: 2, Language: 'chi', DisplayTitle: '中文', IsExternal: true },
  ];
  // 照片库：根下 2 张照片 + 1 段视频；2024/旅行 下 6 张 + 1 段视频；2023/a/b 下 1 张；空文件夹 empty
  emby.addItem({ Id: 'p-root1', Name: 'IMG_0001.JPG', Type: 'Photo', MediaType: 'Photo', ParentId: 'lib-photos', Width: 4032, Height: 3024, CameraMake: 'Apple', CameraModel: 'iPhone 17 Pro' });
  emby.addItem({ Id: 'v-root1', Name: 'MOV_0001.MP4', Type: 'Video', MediaType: 'Video', ParentId: 'lib-photos', Width: 1920, Height: 1080, RunTimeTicks: 125_000_000, Container: 'mp4', MediaStreams: vstreams });
  emby.addItem({ Id: 'p-root2', Name: 'IMG_0002.JPG', Type: 'Photo', MediaType: 'Photo', ParentId: 'lib-photos', Width: 3024, Height: 4032 });
  emby.addItem({ Id: 'f-2024', Name: '2024', Type: 'Folder', IsFolder: true, ParentId: 'lib-photos', ImageTags: {} });
  emby.addItem({ Id: 'f-trip', Name: '旅行', Type: 'PhotoAlbum', IsFolder: true, ParentId: 'f-2024', ImageTags: {} });
  for (let i = 0; i < 6; i++) emby.addItem({ Id: `p-trip${i}`, Name: `T${i}.JPG`, Type: 'Photo', MediaType: 'Photo', ParentId: 'f-trip', Width: 100, Height: 100 });
  emby.addItem({ Id: 'v-trip', Name: 'TRIP.MOV', Type: 'Video', MediaType: 'Video', ParentId: 'f-trip', Width: 3840, Height: 2160, RunTimeTicks: 600_000_000, Container: 'mov', MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 3840, Height: 2160, Index: 0 }] });
  emby.addItem({ Id: 'f-2023', Name: '2023', Type: 'Folder', IsFolder: true, ParentId: 'lib-photos', ImageTags: {} });
  emby.addItem({ Id: 'f-a', Name: 'a', Type: 'Folder', IsFolder: true, ParentId: 'f-2023', ImageTags: {} });
  emby.addItem({ Id: 'f-b', Name: 'b', Type: 'Folder', IsFolder: true, ParentId: 'f-a', ImageTags: {} });
  emby.addItem({ Id: 'p-deep', Name: 'DEEP.JPG', Type: 'Photo', MediaType: 'Photo', ParentId: 'f-b', Width: 10, Height: 10 });
  emby.addItem({ Id: 'f-empty', Name: 'empty', Type: 'Folder', IsFolder: true, ParentId: 'lib-photos', ImageTags: {} });

  // 电影
  for (const [id, name, year] of [['m-1', 'Alpha', 2001], ['m-2', 'Bravo', 2002], ['m-3', 'Charlie', 2003]]) {
    emby.addItem({
      Id: id, Name: name, Type: 'Movie', MediaType: 'Video', ParentId: 'lib-movies', ProductionYear: year, RunTimeTicks: 72_000_000_000,
      BackdropImageTags: ['b0', 'b1', 'b2'], Overview: `${name} overview`, Container: 'mkv', MediaStreams: vstreams,
      Chapters: [{ StartPositionTicks: 0, Name: 'Opening', ImageTag: 'c0' }, { StartPositionTicks: 6_000_000_000, Name: 'Middle', ImageTag: 'c1' }],
    });
  }
  // 剧集：s-1 两季三集
  emby.addItem({ Id: 's-1', Name: 'Show', Type: 'Series', IsFolder: true, ParentId: 'lib-tv', ProductionYear: 2020, BackdropImageTags: ['sb0'], Overview: 'A show' });
  emby.addItem({ Id: 'se-1', Name: 'Season 1', Type: 'Season', IsFolder: true, ParentId: 's-1', IndexNumber: 1, SeriesId: 's-1', SeriesName: 'Show' });
  emby.addItem({ Id: 'se-2', Name: 'Season 2', Type: 'Season', IsFolder: true, ParentId: 's-1', IndexNumber: 2, SeriesId: 's-1', SeriesName: 'Show' });
  emby.addItem({ Id: 'e-1', Name: 'Pilot', Type: 'Episode', MediaType: 'Video', ParentId: 'se-1', SeasonId: 'se-1', SeriesId: 's-1', SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: 1, RunTimeTicks: 24_000_000_000, MediaStreams: vstreams, Container: 'mp4' });
  emby.addItem({ Id: 'e-2', Name: 'Second', Type: 'Episode', MediaType: 'Video', ParentId: 'se-1', SeasonId: 'se-1', SeriesId: 's-1', SeriesName: 'Show', ParentIndexNumber: 1, IndexNumber: 2, RunTimeTicks: 24_000_000_000 });
  emby.addItem({ Id: 'e-3', Name: 'Return', Type: 'Episode', MediaType: 'Video', ParentId: 'se-2', SeasonId: 'se-2', SeriesId: 's-1', SeriesName: 'Show', ParentIndexNumber: 2, IndexNumber: 1, RunTimeTicks: 24_000_000_000 });
  // 混合：一个文件夹（里面一部电影）+ 一部剧 + 一段视频
  emby.addItem({ Id: 'x-folder', Name: 'Docs', Type: 'Folder', IsFolder: true, ParentId: 'lib-mixed' });
  emby.addItem({ Id: 'x-movie', Name: 'Doc Movie', Type: 'Movie', MediaType: 'Video', ParentId: 'x-folder', RunTimeTicks: 30_000_000_000 });
  emby.addItem({ Id: 'x-series', Name: 'Mixed Show', Type: 'Series', IsFolder: true, ParentId: 'lib-mixed' });
  emby.addItem({ Id: 'x-video', Name: 'clip.mp4', Type: 'Video', MediaType: 'Video', ParentId: 'lib-mixed', RunTimeTicks: 10_000_000 });
  // 第二个家庭视频库：文件夹 + 视频 + 照片（视频模块里照片不出现）
  emby.addItem({ Id: 'h-folder', Name: 'Trips', Type: 'Folder', IsFolder: true, ParentId: 'lib-home2' });
  emby.addItem({ Id: 'h-video', Name: 'vlog1.mp4', Type: 'Video', MediaType: 'Video', ParentId: 'lib-home2', RunTimeTicks: 300_000_000, Container: 'mp4', MediaStreams: vstreams });
  emby.addItem({ Id: 'h-video2', Name: 'vlog2.mp4', Type: 'Video', MediaType: 'Video', ParentId: 'h-folder', RunTimeTicks: 300_000_000 });
  emby.addItem({ Id: 'h-photo', Name: 'cover.jpg', Type: 'Photo', MediaType: 'Photo', ParentId: 'lib-home2' });
  // 私密库（alice 看不到）
  emby.addItem({ Id: 'm-secret', Name: 'Secret', Type: 'Movie', MediaType: 'Video', ParentId: 'lib-secret', RunTimeTicks: 1 });
}
