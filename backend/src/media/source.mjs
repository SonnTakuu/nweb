// 媒体来源适配器的固定接口（03-媒体来源.md「适配器接口」）。这一轮只有 Emby 实现（emby.mjs）；
// 照片后端以后要能换成 Immich——差异点写在文档里，这里只定接口，不写 Immich 代码。
//
// 路由层和 service.mjs 只认这里的名字和下面的「中性条目」形状，不认识任何 Emby 字段名。
//
// 凭据 cred：{ userId, token, deviceId } —— 来源里的用户 ID、该用户的访问令牌、NWeb 给这个身份固定的设备 ID。
// 由 service.mjs 从库里解密后传进来；适配器不存、不打印。
//
// 适配器方法（全部 async；出错抛 SourceError，kind 见下）：
//   probe()                                   → { serverId, serverName, version }   不带令牌的连通检查
//   authenticate(username, password, deviceId)→ { token, userId, userName, isAdmin, serverId }   密码只经过这一次
//   logout(cred)                              → void   吊销令牌（尽力而为）
//   serverInfo(cred)                          → { serverId, serverName, version }   带令牌的连通检查
//   allLibraries(cred)                        → [Library]   全部库（管理员凭据）
//   userLibraries(cred)                       → [Library]   该用户有权看的库（库的可见性以此为准）
//   listItems(cred, query)                    → { items:[Item], rawCount }   query 见 ItemQuery
//   getItem(cred, id, { detail })             → Item | null
//   latest(cred, { parentId, types, limit })  → [Item]
//   resume(cred, { parentId, limit })         → [Item]
//   seasons(cred, seriesId)                   → [Item]
//   episodes(cred, seriesId, { seasonId, limit }) → [Item]
//   setPlayed(cred, id, played)               → UserState
//   setFavorite(cred, id, fav)                → UserState
//   sampleItems(cred, { parentId, kinds, played?, favorite?, excludeIds?, limit }) → { items:[Item], rawCount }
//                                             随机抽样（刷图套图）：在 parentId 下递归、按 played/favorite 过滤后随机取 limit 条（limit 必填，≤ 100）；
//                                             played/favorite 为 undefined 表示不过滤；excludeIds 尽量排除（来源做不到时 NWeb 侧还会再滤一遍）。
//                                             不计数、不拉全量。Emby：SortBy=Random + IsPlayed/IsFavorite + Limit；Immich（第二版）见 03 文档「刷图」。
//   markPlayed(cred, ids, { concurrency })   → { ok:[id], gone:[id], failed:[id] }   批量标已读，不抛错（令牌失效除外）；
//                                             gone = 条目已不存在或看不到；failed = 可重试的失败。
//   playbackInfo(cred, id, opts)              → { playSessionId, sources:[MediaSource] }
//   playbackPolicy?(cred)                    → { video, audio } | null
//                                             已绑定 Emby 用户的播放策略；字段未知时为 null。
//   playbackState?(cred, id)                 → { videoDirect, audioDirect, videoCodec, audioCodec, container, reasons[] } | null
//                                             （可选，0.6.37）来源实际怎么在播这条：页面「播放方式」以它为准。
//   reportPlayback(cred, id, { event:'start'|'progress'|'stop', positionSec, paused, mediaSourceId, playSessionId,
//                              playMethod:'direct'|'hls', pauseEvent?:'pause'|'unpause' })
//                                             播放会话上报（来源的「正在播放」）。playMethod：直通原文件 / 来源转码成 HLS。
//   stopTranscoding(cred, { playSessionId })
//   fetchImage(cred, id, { type, index, maxWidth, maxHeight, quality, tag }, req) → Response（流）
//   fetchTrickplay(cred, id, { width }, req) → Response（BIF 索引流）
//   fetchOriginal(cred, id, req)              → Response（流，支持 Range）
//   fetchVideo(cred, id, { mediaSourceId, playSessionId }, req) → Response（直通原文件，支持 Range）
//   fetchHls(cred, id, subPath, search, req)  → Response（HLS 播放列表或分片）
//   fetchSubtitle(cred, id, { mediaSourceId, index }, req) → Response（WebVTT）
//   req = { headers: { range?, 'if-range'? , 'if-none-match'? }, signal }
//
// 免登录只读（03-媒体来源.md 第 5.5 节）：service.publicViewer() 用服务端凭据调上面同一组只读方法，适配器不需要知道访问者是谁。
//   「公开」的单位由来源决定：Emby 是库（allLibraries 的 id）；Immich（第二版）是相册——到时加
//   publicCollections(cred) → [Library 形状的相册]（type 一律 'homevideos'），service 用它代替 allLibraries 作为候选集合，
//   listItems 的 parentId 传相册 ID。路由层不用改。
//
// Library = { id, name, type, rawType, imageItemId, imageTag, locations:[文件系统路径] }
//   type 归一成 LIBRARY_TYPES 之一。
// ItemQuery = { parentId, recursive, kinds?, excludeKinds?, sort: 'taken'|'name'|'added'|'premiere'|'year'|'rating'|'random',
//               order: 'asc'|'desc', start, limit, ids?, favorite?, played?, detail?, withPath? }
// Item（中性条目）= {
//   id, name, kind (ITEM_KINDS 之一), isFolder, parentId, path, fileName,
//   w, h, aspect, takenAt, createdAt, year, durationSec, overview, container, bitrate,
//   images: { primary, thumb, backdrops:[tag], parentBackdrop:{ itemId, tags }, parentThumb:{ itemId, tag }, seriesPrimary:{ itemId, tag } },
//   user: UserState, series: { id, name, seasonId, season, episode } | null,
//   camera: { make, model, exposure, focalLength, aperture, iso, lat, lon, alt } | null,
//   chapters: [{ index, startSec, name, imageTag }], sources: [MediaSource], streams: [Stream]
// }
// UserState = { played, fav, positionSec, playedPct, lastPlayedAt }
// MediaSource = { id, container, bitrate, size, durationSec, direct: bool, transcoding: { itemId, sub, search } | null, streams:[Stream] }
// Stream = { index, type: 'video'|'audio'|'subtitle'|'other', codec, lang, title, w, h, isDefault, isExternal, channels }

export const LIBRARY_TYPES = Object.freeze(['movies', 'tvshows', 'mixed', 'homevideos', 'music', 'other']);
export const PHOTO_LIBRARY_TYPES = Object.freeze(['homevideos']);
export const VIDEO_LIBRARY_TYPES = Object.freeze(['movies', 'tvshows', 'mixed', 'homevideos']);
export const ITEM_KINDS = Object.freeze(['photo', 'video', 'movie', 'series', 'season', 'episode', 'folder', 'other']);

// 适配器出的错。kind：
//   bad_credentials  用户名或密码不对（只在 authenticate）
//   unauthorized     令牌无效或已吊销
//   forbidden        该用户没有权限
//   not_found        条目不存在（或该用户看不到）
//   bad_request      来源拒绝了参数
//   unavailable      连不上、超时、被重定向
//   busy             NWeb 这边的并发上限满了
//   url_rejected     地址不符合规则（net-guard.mjs）
//   upstream         来源返回了其他错误
export class SourceError extends Error {
  constructor(kind, status = 0, reason = '') {
    super(`媒体来源调用失败：${kind}${status ? `（HTTP ${status}）` : ''}`);
    this.kind = kind;
    this.status = status;
    this.reason = reason;
  }
}
