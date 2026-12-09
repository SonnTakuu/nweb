// Emby 适配器（目标 Emby Server 4.10.x；example host 上实测是 4.10.2.0，见 00-调查.md 第四节）。
//
// 全项目唯一知道 Emby 接口长什么样的地方：路径、参数名、字段名都只在这里出现。实现 source.mjs 定的固定接口。
// 依据（2026-11-12 查证）：
//   认证          POST /Users/AuthenticateByName  body {Username, Pw}，头 X-Emby-Authorization: Emby UserId=.., Client=.., Device=.., DeviceId=.., Version=..
//                 返回 AuthenticationResult {User, SessionInfo, AccessToken, ServerId}；之后带 X-Emby-Token
//                 https://dev.emby.media/reference/RestAPI/UserService/postUsersAuthenticatebyname.html
//                 https://dev.emby.media/doc/restapi/User-Authentication.html
//   服务器信息    GET /System/Info/Public → {ServerName, Version, Id, ...}
//                 https://dev.emby.media/reference/RestAPI/SystemService/getSystemInfoPublic.html
//   库            GET /Library/VirtualFolders/Query → VirtualFolderInfo {Name, Locations, CollectionType, ItemId, Id, Guid, PrimaryImageItemId, PrimaryImageTag, ...}
//                 https://dev.emby.media/reference/RestAPI/LibraryStructureService/getLibraryVirtualfoldersQuery.html
//                 GET /Users/{UserId}/Views → QueryResult {Items:[BaseItemDto(CollectionType)], TotalRecordCount}
//                 https://dev.emby.media/reference/RestAPI/UserViewsService/getUsersByUseridViews.html
//                 CollectionType 取值：movies, tvshows, music, games, books, musicvideos, homevideos, livetv, channels；
//                 null 表示混合（mixed movie/tv）文件夹 —— https://betadev.emby.media/doc/restapi/Browsing-the-Library.html
//   条目          GET /Users/{UserId}/Items（ParentId, Recursive, IncludeItemTypes, ExcludeItemTypes, MediaTypes, SortBy, SortOrder,
//                 StartIndex, Limit, Fields, Filters, IsFavorite, IsPlayed, Ids, EnableImageTypes, ImageTypeLimit, EnableUserData）
//                 https://dev.emby.media/reference/RestAPI/ItemsService/getUsersByUseridItems.html
//                 EnableTotalRecordCount 不在这页的参数表里，但在 BaseItemsRequest 的属性里
//                 https://dev.emby.media/reference/pluginapi/MediaBrowser.Controller.Api.BaseItemsRequest.html
//                 GET /Users/{UserId}/Items/{Id}、GET /Users/{UserId}/Items/Latest（返回 BaseItemDto[]，不是 QueryResult）
//                 https://dev.emby.media/reference/RestAPI/UserLibraryService.html
//                 GET /Users/{UserId}/Items/Resume → QueryResult
//                 https://dev.emby.media/reference/RestAPI/ItemsService/getUsersByUseridItemsResume.html
//                 GET /Shows/{Id}/Seasons → QueryResult；GET /Shows/{Id}/Episodes（SeasonId、UserId…，文档写「Response content unknown」）
//                 https://dev.emby.media/reference/RestAPI/TvShowsService/getShowsByIdSeasons.html、…/getShowsByIdEpisodes.html
//   用户数据      POST/DELETE /Users/{UserId}/PlayedItems/{Id}、POST/DELETE /Users/{UserId}/FavoriteItems/{Id} → UserItemDataDto
//                 {Rating, PlayedPercentage, UnplayedItemCount, PlaybackPositionTicks, PlayCount, IsFavorite, LastPlayedDate, Played, Key, ItemId, ServerId}
//                 https://dev.emby.media/reference/RestAPI/PlaystateService/postUsersByUseridPlayeditemsById.html
//   播放上报      （0.6.1 起）会话接口，JSON 体，用户从令牌认出、会话从 X-Emby-Authorization 的 DeviceId/Client 认出（2026-11-13 查证）：
//                 POST /Sessions/Playing           body PlaybackStartInfo    {ItemId, MediaSourceId, PlaySessionId, PositionTicks, IsPaused, PlayMethod, CanSeek, …}
//                 POST /Sessions/Playing/Progress  body PlaybackProgressInfo 同上 + EventName（ProgressEvent：TimeUpdate、Pause、Unpause、…）
//                 POST /Sessions/Playing/Stopped   body PlaybackStopInfo     {ItemId, MediaSourceId, PlaySessionId, PositionTicks, Failed, …}（没有 PlayMethod/IsPaused）
//                 PlayMethod 取值：Transcode、DirectStream、DirectPlay；响应 200 空体。1 ms = 10000 ticks
//                 https://dev.emby.media/reference/RestAPI/PlaystateService/postSessionsPlaying.html
//                 https://dev.emby.media/reference/RestAPI/PlaystateService/postSessionsPlayingProgress.html
//                 https://dev.emby.media/reference/RestAPI/PlaystateService/postSessionsPlayingStopped.html
//                 0.6.0 用的是旧的 /Users/{UserId}/PlayingItems/{Id}（参数在查询串）：能写进度，但 Emby 控制台的「正在播放」看不到。
//   图片          GET /Items/{Id}/Images/{Type}[/{Index}]（MaxWidth, MaxHeight, Width, Height, Quality 0–100 默认 90, Tag, Format…）
//                 https://dev.emby.media/reference/RestAPI/ImageService/getItemsByIdImagesByType.html
//   播放信息      POST /Items/{Id}/PlaybackInfo body PlaybackInfoRequest → {MediaSources, PlaySessionId, ErrorCode}
//                 https://dev.emby.media/reference/RestAPI/MediaInfoService/postItemsByIdPlaybackinfo.html
//   视频流        GET /Videos/{Id}/stream（Static, DeviceId, Container, StartTimeTicks…）
//                 https://dev.emby.media/reference/RestAPI/VideoService/getVideosByIdStream.html
//   HLS           /Videos/{Id}/master.m3u8，必填 MediaSourceId、DeviceId；结束后 DELETE /Videos/ActiveEncodings?DeviceId=
//                 https://dev.emby.media/doc/restapi/Http-Live-Streaming.html
//
// 「未在真实 Emby 上验证」的点在代码里就地标 【未验证】，汇总在 03-媒体来源.md 第 9 节。
//
// 安全：
// - 令牌只放在请求头 X-Emby-Token，不用查询参数 api_key（会进 Emby 和代理的访问日志）。
// - 不跟随重定向；每次请求前过 net-guard（防 SSRF，规则见 net-guard.mjs）。
// - 本文件不出现删除条目的接口（00-调查.md 4.5：「先不接删除原始文件」）。
// - 抛出的 SourceError 不带 Emby 的原始报错文字。

import { SourceError } from './source.mjs';
import { createLimiter, BusyError, onStreamDone } from './util.mjs';
import { UrlRejected } from './net-guard.mjs';
import { readFileSync } from 'node:fs';

const CLIENT_NAME = 'NWeb';
// 客户端版本：直接读 package.json（0.4.0 起；以前是手写常量，0.3.0 时漏改、一直是 0.2.0）。
const CLIENT_VERSION = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
const JSON_TIMEOUT_MS = 15_000;
const STREAM_HEADER_TIMEOUT_MS = 30_000;
// 存储慢（阵列忙）时「慢但最终能出来」：取图 / 取流在拿到响应头之前失败（超时、连不上、Emby 5xx）就退避重试，次数有上限；
// 缩略图 / 预览图走独立的小并发队列（别把阵列压得更忙，Emby 现缩放大图一张 1–2 秒，12 张并发实测每张 5–6 秒），同一张图的并发请求合并成一次。
// 实测与依据：T-077，MINI 的库（8736×11648 的 JPG，原图 45 MB）。
const IMAGE_CONCURRENCY = 6;
const RETRY_DELAYS_MS = [800, 2500];
const TICKS_PER_SEC = 10_000_000;
// 中性的播放方式 → Emby 的 PlayMethod（文档的枚举：Transcode、DirectStream、DirectPlay）。
const PLAY_METHOD = { direct: 'DirectPlay', hls: 'Transcode' };
// 随机抽样一次最多要这么多条（刷图每套 40 张，多要一些给去重留余量）。
export const SAMPLE_LIMIT_MAX = 100;

// 中性的排序名 → Emby 的 SortBy。
// 【未验证】照片的拍摄时间在 PremiereDate 还是 DateCreated（00-调查.md 六-9）：先按 PremiereDate 排，再按 DateCreated 兜底。
const SORT_BY = {
  taken: 'PremiereDate,DateCreated,SortName',
  added: 'DateCreated,SortName',
  name: 'SortName',
  premiere: 'PremiereDate,SortName',
  year: 'ProductionYear,SortName',
  rating: 'CommunityRating,SortName',
  random: 'Random',
};

// 中性条目种类 → Emby 的 IncludeItemTypes。
// 【未验证】照片库里子文件夹的类型名（PhotoAlbum 还是 Folder，00-调查.md 4.2），所以 folder 两个都带上。
const KIND_TYPES = {
  photo: ['Photo'],
  video: ['Video'],
  movie: ['Movie'],
  series: ['Series'],
  season: ['Season'],
  episode: ['Episode'],
  folder: ['Folder', 'PhotoAlbum', 'CollectionFolder', 'BoxSet'],
};

// PremiereDate 不点名 Emby 不返回（见 listByDate）。Width/Height 同理（T-362，4.10.2 实测）：只要带了 Fields 而没点名，
// 列表和单条都不回宽高，照片在前端全按方形排。所以两份清单都点名。
const LIST_FIELDS = ['PrimaryImageAspectRatio', 'DateCreated', 'ParentId', 'PremiereDate', 'Width', 'Height'];
const DETAIL_FIELDS = ['PrimaryImageAspectRatio', 'DateCreated', 'ParentId', 'PremiereDate', 'Width', 'Height', 'Path', 'Overview', 'Chapters', 'MediaStreams', 'Genres'];

const FOLDER_TYPES = new Set(['Folder', 'PhotoAlbum', 'CollectionFolder', 'BoxSet', 'UserView', 'AggregateFolder']);

// Emby 的 CollectionType → NWeb 的库类型。
// 混合内容：Emby 文档说 CollectionType 为 null 表示混合；这里也把空串和 'mixed' 当混合（Jellyfin 等写法）。
// 'photos' 不在 Emby 文档的取值表里（是 Jellyfin 的写法），这里按「家庭照片与视频」处理 【未验证 Emby 会不会返回它】。
export function normalizeLibraryType(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'mixed') return 'mixed';
  const t = String(raw).toLowerCase();
  if (t === 'movies') return 'movies';
  if (t === 'tvshows') return 'tvshows';
  if (t === 'homevideos' || t === 'photos') return 'homevideos';
  if (t === 'music') return 'music';
  return 'other';
}

export function itemKind(raw) {
  const t = raw?.Type;
  if (t === 'Photo') return 'photo';
  if (t === 'Video' || t === 'MusicVideo' || t === 'Trailer') return 'video';
  if (t === 'Movie') return 'movie';
  if (t === 'Series') return 'series';
  if (t === 'Season') return 'season';
  if (t === 'Episode') return 'episode';
  if (FOLDER_TYPES.has(t) || raw?.IsFolder === true) return 'folder';
  if (raw?.MediaType === 'Photo') return 'photo';
  if (raw?.MediaType === 'Video') return 'video';
  return 'other';
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const str = (v) => (typeof v === 'string' && v ? v : null);
const secFromTicks = (t) => (num(t) === null ? null : Math.round((t / TICKS_PER_SEC) * 1000) / 1000);

// BaseItemDto.UserData 在文档里写成 UserItemDataDto[]（生成器的写法），实际客户端用的是对象；两种都接。
function userState(ud) {
  const u = Array.isArray(ud) ? ud[0] : ud;
  if (!u || typeof u !== 'object') return { played: false, fav: false, positionSec: 0, playedPct: null, lastPlayedAt: null, unplayedCount: null };
  return {
    played: u.Played === true,
    // 剧集 / 季 / 文件夹：还没看的集数（Emby 的 UserData.UnplayedItemCount；0 = 全看完了）。条目本身没有这个值时是 null。
    unplayedCount: num(u.UnplayedItemCount),
    fav: u.IsFavorite === true,
    positionSec: secFromTicks(u.PlaybackPositionTicks) ?? 0,
    playedPct: num(u.PlayedPercentage),
    lastPlayedAt: str(u.LastPlayedDate),
  };
}

function streamType(t) {
  if (t === 'Video') return 'video';
  if (t === 'Audio') return 'audio';
  if (t === 'Subtitle') return 'subtitle';
  if (t === 'Attachment') return 'attachment';   // MKV 附件（多为字幕字体）：Emby 4.10 把它们列在 MediaStreams 里（SB1 在测试 Emby 上核过）
  return 'other';
}

function normStream(s) {
  return {
    index: num(s.Index),
    type: streamType(s.Type),
    codec: str(s.Codec),
    ...(s.Type === 'Video' ? { bitDepth: num(s.BitDepth) ?? (/\bmain 10\b/i.test(s.Profile ?? '') ? 10 : /^main$/i.test(s.Profile ?? '') ? 8 : null) } : {}),
    // 颜色相关（T-146）：codecTag 区分 hvc1/hev1（AVPlayer 只认 hvc1）；videoRange 是 Emby 的 SDR / HDR 10 / HLG / DolbyVision；
    // dvNoBase = 杜比视界但没有 HDR10/HLG/SDR 兼容层（Profile 5），别的播放器只会看到紫绿色。
    ...(s.Type === 'Video' ? { codecTag: str(s.CodecTag), videoRange: str(s.VideoRange),
      dvNoBase: (s.VideoRange === 'DolbyVision' || s.ExtendedVideoType === 'DolbyVision') && !/compatible/i.test(s.ExtendedVideoSubTypeDescription ?? '') } : {}),
    lang: str(s.Language),
    title: str(s.DisplayTitle) ?? str(s.Title),
    w: num(s.Width),
    h: num(s.Height),
    isDefault: s.IsDefault === true,
    isExternal: s.IsExternal === true,
    channels: num(s.Channels),
    // SB1：作者写在文件里的轨道名（Title，例如字幕组写的「[字幕组] Simplified Chinese」），和 Emby 拼出来的 DisplayTitle 分开给。
    name: str(s.Title),
    // 附件只给 MIME 和文件名（Emby 的 Path 对附件是文件名；外挂字幕的 Path 是服务器路径，不往外给）。
    ...(s.Type === 'Attachment' ? { mime: str(s.MimeType), fileName: str(s.Path)?.split(/[\\/]/).pop() ?? null } : {}),
  };
}

function normSource(m) {
  return {
    id: str(m.Id),
    container: str(m.Container),
    bitrate: num(m.Bitrate),
    size: num(m.Size),
    durationSec: secFromTicks(m.RunTimeTicks),
    direct: m.SupportsDirectStream === true || m.SupportsDirectPlay === true,
    // TranscodingUrl（形如 /videos/{id}/master.m3u8?…）拆成中性的 { itemId, sub, search }，api_key 已去掉。
    transcoding: parseTranscodingUrl(m.TranscodingUrl),
    streams: Array.isArray(m.MediaStreams) ? m.MediaStreams.map(normStream) : [],
  };
}

const basename = (p) => (typeof p === 'string' ? p.split(/[\\/]/).filter(Boolean).pop() ?? null : null);

// 照片宽高（T-362）：Emby 4.10.2 的 Width/Height 是文件里存的像素，不管 EXIF 方向；PrimaryImageAspectRatio 却是转正后的
// （测试库实测：存 1600×1000、方向 6 的图 → Width 1600、Height 1000、比例 0.625）。比例更接近 高/宽 时对调，和 Immich 一样按显示方向给。
// 只对照片做：视频、电影的 PrimaryImageAspectRatio 是海报 / 封面的比例，和画面无关。
export function displayDims(raw, kind) {
  let w = num(raw?.Width);
  let h = num(raw?.Height);
  if (!(w > 0) || !(h > 0)) { w = null; h = null; }
  const aspect = num(raw?.PrimaryImageAspectRatio);
  if (kind === 'photo' && w && h && w !== h && aspect > 0 && Math.abs(aspect - h / w) < Math.abs(aspect - w / h)) [w, h] = [h, w];
  return { w, h };
}

export function normItem(raw) {
  if (!raw || typeof raw !== 'object' || !raw.Id) return null;
  const tags = raw.ImageTags && typeof raw.ImageTags === 'object' ? raw.ImageTags : {};
  const kind = itemKind(raw);
  // 【未验证】照片条目的 EXIF 字段（CameraMake 等）在列表/详情里是否默认返回（字段名来自 BaseItemDto 文档）。
  const hasCamera = ['CameraMake', 'CameraModel', 'ExposureTime', 'FocalLength', 'Aperture', 'IsoSpeedRating', 'Latitude', 'Longitude']
    .some((k) => raw[k] !== undefined && raw[k] !== null);
  const { w, h } = displayDims(raw, kind);
  return {
    ...(kind === 'movie' && Array.isArray(raw.Collections) ? {
      collections: raw.Collections.filter((box) => box?.Id != null).map((box) => ({ id: String(box.Id), title: str(box.Name) ?? '' })),
    } : {}),
    id: String(raw.Id),
    name: str(raw.Name) ?? '',
    kind,
    isFolder: raw.IsFolder === true || kind === 'folder',
    parentId: str(raw.ParentId),
    path: str(raw.Path),
    fileName: str(raw.FileName) ?? basename(raw.Path),
    w,
    h,
    aspect: num(raw.PrimaryImageAspectRatio),
    takenAt: str(raw.PremiereDate) ?? str(raw.DateCreated),
    // 有没有真正的拍摄 / 首映日期（PremiereDate）。没有时 takenAt 退回 DateCreated（文件日期 / 入库日期）。
    dated: str(raw.PremiereDate) !== null,
    createdAt: str(raw.DateCreated),
    year: num(raw.ProductionYear),
    durationSec: secFromTicks(raw.RunTimeTicks),
    overview: str(raw.Overview),
    container: str(raw.Container),
    bitrate: num(raw.Bitrate),
    images: {
      primary: str(tags.Primary),
      thumb: str(tags.Thumb),
      backdrops: Array.isArray(raw.BackdropImageTags) ? raw.BackdropImageTags.filter((t) => typeof t === 'string') : [],
      parentBackdrop: { itemId: str(raw.ParentBackdropItemId), tags: Array.isArray(raw.ParentBackdropImageTags) ? raw.ParentBackdropImageTags : [] },
      parentThumb: { itemId: str(raw.ParentThumbItemId), tag: str(raw.ParentThumbImageTag) },
      seriesPrimary: { itemId: str(raw.SeriesId), tag: str(raw.SeriesPrimaryImageTag) },
    },
    user: userState(raw.UserData),
    series: kind === 'episode' || kind === 'season'
      ? { id: str(raw.SeriesId), name: str(raw.SeriesName), seasonId: str(raw.SeasonId), season: num(raw.ParentIndexNumber), episode: num(raw.IndexNumber) }
      : null,
    seasonNumber: kind === 'season' ? num(raw.IndexNumber) : null,
    camera: hasCamera ? {
      make: str(raw.CameraMake), model: str(raw.CameraModel), exposure: num(raw.ExposureTime), focalLength: num(raw.FocalLength),
      aperture: num(raw.Aperture), iso: num(raw.IsoSpeedRating), lat: num(raw.Latitude), lon: num(raw.Longitude), alt: num(raw.Altitude),
    } : null,
    chapters: Array.isArray(raw.Chapters) ? raw.Chapters.map((ch, i) => ({
      index: num(ch.ChapterIndex) ?? i, startSec: secFromTicks(ch.StartPositionTicks) ?? 0, name: str(ch.Name), imageTag: str(ch.ImageTag),
    })) : [],
    sources: Array.isArray(raw.MediaSources) ? raw.MediaSources.map(normSource) : [],
    streams: Array.isArray(raw.MediaStreams) ? raw.MediaStreams.map(normStream) : [],
  };
}

function normLibrary(v) {
  const id = str(v.ItemId) ?? str(v.Id);
  if (!id) return null;
  return {
    id,
    name: str(v.Name) ?? '',
    rawType: v.CollectionType ?? null,
    type: normalizeLibraryType(v.CollectionType),
    imageItemId: str(v.PrimaryImageItemId) ?? id,
    imageTag: str(v.PrimaryImageTag) ?? str(v.ImageTags?.Primary),
    locations: Array.isArray(v.Locations) ? v.Locations.filter((x) => typeof x === 'string') : [],
    // 库选项「使用文件夹视图时合并顶级文件夹的内容」：LibraryOptions.MergeTopLevelFolders（Emby 4.10.2 的 /Library/VirtualFolders/Query 里实测有；Views 里没有 → null）。
    mergeTop: typeof v.LibraryOptions?.MergeTopLevelFolders === 'boolean' ? v.LibraryOptions.MergeTopLevelFolders : null,
  };
}

// HLS 播放列表里的 URL 可能带 api_key（Emby 把调用方的令牌参数原样往下传）：转给浏览器前一律去掉。
export function stripApiKey(search) {
  const p = new URLSearchParams(search);
  for (const k of [...p.keys()]) if (k.toLowerCase() === 'api_key' || k.toLowerCase() === 'x-emby-token') p.delete(k);
  return p.toString();
}

// 视频转码用的极简设备描述：只要 HLS + h264/aac，字幕走外挂 vtt。
// 【未验证】DeviceProfile 的字段名照 Emby 官方网页客户端的通用写法，文档的 PlaybackInfoRequest 只写了 DeviceProfile 这个名字。
function hlsDeviceProfile(maxBitrate, plan) {
  return {
    Name: 'NWeb',
    MaxStreamingBitrate: maxBitrate,
    MaxStaticBitrate: maxBitrate,
    DirectPlayProfiles: [],
    TranscodingProfiles: [{
      Container: plan ? plan.segmentContainer : 'ts', Type: 'Video', AudioCodec: plan?.audioCodec ?? 'aac',
      VideoCodec: plan?.videoCodec ?? 'h264', Context: 'Streaming', Protocol: 'hls',
      ...(!plan?.copyAudio ? { MaxAudioChannels: '2' } : {}), MinSegments: '1', BreakOnNonKeyFrames: !plan,
    }],
    ContainerProfiles: [],
    CodecProfiles: [],
    SubtitleProfiles: [{ Format: 'vtt', Method: 'External' }, ...(plan ? [
      { Format: 'ass', Method: 'External' }, { Format: 'ssa', Method: 'External' },
      { Format: 'pgs', Method: 'Encode' }, { Format: 'hdmv_pgs_subtitle', Method: 'Encode' },
    ] : [])],
    ResponseProfiles: [],
  };
}

// 从 PlaybackInfo 的 TranscodingUrl（形如 /videos/{id}/master.m3u8?…）取出条目 ID、「{id}/ 之后的部分」和查询串。
export function parseTranscodingUrl(url) {
  if (typeof url !== 'string' || !url) return null;
  let u;
  try { u = new URL(url, 'http://x'); } catch { return null; }
  const m = u.pathname.match(/\/videos\/([^/]+)\/(.+)$/i);
  if (!m) return null;
  return { itemId: decodeURIComponent(m[1]), sub: m[2], search: stripApiKey(u.search) };
}

// ---- 元数据（0.6.11）：中性的 meta ↔ BaseItemDto ----
// meta 的键覆盖 Emby ItemUpdateService 常用的可编辑字段；文件路径、播放流等只读字段始终从原条目保留。
const META_FIELDS = ['Overview', 'OriginalTitle', 'SortName', 'ForcedSortName', 'Genres', 'Tags', 'TagItems', 'Taglines', 'Studios', 'People', 'ProviderIds',
  'OfficialRating', 'CustomRating', 'CommunityRating', 'CriticRating', 'PremiereDate', 'EndDate', 'ProductionYear', 'ProductionLocations',
  'Status', 'AirDays', 'AirTime', 'AirsAfterSeasonNumber', 'AirsBeforeEpisodeNumber', 'AirsBeforeSeasonNumber', 'Number', 'IndexNumber', 'IndexNumberEnd', 'ParentIndexNumber',
  'RemoteTrailers', 'ExternalUrls', 'Album', 'Artists', 'ArtistItems', 'AlbumArtists', 'AspectRatio', 'Video3DFormat',
  'PreferredMetadataLanguage', 'PreferredMetadataCountryCode', 'DisplayOrder', 'LockData', 'DateCreated', 'Path', 'LockedFields'];
const names = (list) => (Array.isArray(list) ? list.map((x) => (typeof x === 'string' ? x : x?.Name)).filter((x) => typeof x === 'string' && x) : []);
const urls = (list) => (Array.isArray(list) ? list.map((x) => ({ name: str(x?.Name) ?? '', url: str(x?.Url) ?? '' })).filter((x) => x.url) : []);
export function metaFromRaw(raw) {
  return {
    title: str(raw?.Name) ?? '', overview: str(raw?.Overview) ?? '', originalTitle: str(raw?.OriginalTitle) ?? '',
    sortName: str(raw?.ForcedSortName) ?? str(raw?.SortName) ?? '', forcedSortName: str(raw?.ForcedSortName) ?? '',
    year: num(raw?.ProductionYear), dateCreated: str(raw?.DateCreated)?.slice(0, 10) ?? null, premiereDate: str(raw?.PremiereDate)?.slice(0, 10) ?? null, endDate: str(raw?.EndDate)?.slice(0, 10) ?? null,
    rating: str(raw?.OfficialRating) ?? '', customRating: str(raw?.CustomRating) ?? '', communityRating: num(raw?.CommunityRating), criticRating: num(raw?.CriticRating),
    genres: names(raw?.Genres?.length ? raw.Genres : raw?.GenreItems), tags: names(raw?.TagItems?.length ? raw.TagItems : raw?.Tags),
    taglines: names(raw?.Taglines), studios: names(raw?.Studios), countries: Array.isArray(raw?.ProductionLocations) ? raw.ProductionLocations.filter((x) => typeof x === 'string' && x) : [],
    people: Array.isArray(raw?.People) ? raw.People.filter((p) => p?.Name).map((p) => ({ name: String(p.Name), role: str(p.Role) ?? '', type: str(p.Type) ?? 'Actor' })) : [],
    providerIds: raw?.ProviderIds && typeof raw.ProviderIds === 'object' ? { ...raw.ProviderIds } : {},
    status: str(raw?.Status) ?? '', airDays: Array.isArray(raw?.AirDays) ? raw.AirDays.filter((x) => typeof x === 'string') : [], airTime: str(raw?.AirTime) ?? '',
    airsAfterSeasonNumber: num(raw?.AirsAfterSeasonNumber), airsBeforeEpisodeNumber: num(raw?.AirsBeforeEpisodeNumber), airsBeforeSeasonNumber: num(raw?.AirsBeforeSeasonNumber),
    number: str(raw?.Number) ?? '', indexNumber: num(raw?.IndexNumber), indexNumberEnd: num(raw?.IndexNumberEnd), parentIndexNumber: num(raw?.ParentIndexNumber),
    album: str(raw?.Album) ?? '', artists: names(raw?.ArtistItems?.length ? raw.ArtistItems : raw?.Artists), albumArtists: names(raw?.AlbumArtists), aspectRatio: num(raw?.AspectRatio), video3DFormat: str(raw?.Video3DFormat) ?? '',
    productionLocations: Array.isArray(raw?.ProductionLocations) ? raw.ProductionLocations.filter((x) => typeof x === 'string' && x) : [],
    remoteTrailers: urls(raw?.RemoteTrailers), externalUrls: urls(raw?.ExternalUrls),
    preferredMetadataLanguage: str(raw?.PreferredMetadataLanguage) ?? '', preferredMetadataCountryCode: str(raw?.PreferredMetadataCountryCode) ?? '',
    displayOrder: str(raw?.DisplayOrder) ?? '', lockData: raw?.LockData === true, lockedFields: Array.isArray(raw?.LockedFields) ? raw.LockedFields.filter((x) => typeof x === 'string') : [],
  };
}
export function applyMeta(raw, meta) {
  const out = { ...raw };
  if (meta.title !== undefined) out.Name = meta.title;
  if (meta.overview !== undefined) out.Overview = meta.overview;
  if (meta.originalTitle !== undefined) out.OriginalTitle = meta.originalTitle;
  if (meta.sortName !== undefined) out.ForcedSortName = meta.sortName;
  if (meta.forcedSortName !== undefined) out.ForcedSortName = meta.forcedSortName;
  if (meta.year !== undefined) out.ProductionYear = meta.year;
  if (meta.dateCreated !== undefined) out.DateCreated = meta.dateCreated ? meta.dateCreated + 'T00:00:00.0000000Z' : null;
  if (meta.premiereDate !== undefined) out.PremiereDate = meta.premiereDate ? `${meta.premiereDate}T00:00:00.0000000Z` : null;
  if (meta.endDate !== undefined) out.EndDate = meta.endDate ? `${meta.endDate}T00:00:00.0000000Z` : null;
  if (meta.rating !== undefined) out.OfficialRating = meta.rating;
  if (meta.customRating !== undefined) out.CustomRating = meta.customRating;
  if (meta.communityRating !== undefined) out.CommunityRating = meta.communityRating;
  if (meta.criticRating !== undefined) out.CriticRating = meta.criticRating;
  if (meta.genres !== undefined) { out.Genres = [...meta.genres]; out.GenreItems = meta.genres.map((Name) => ({ Name })); }
  if (meta.tags !== undefined) { out.Tags = [...meta.tags]; out.TagItems = meta.tags.map((Name) => ({ Name })); }
  if (meta.taglines !== undefined) out.Taglines = [...meta.taglines];
  if (meta.studios !== undefined) out.Studios = meta.studios.map((Name) => ({ Name }));
  if (meta.countries !== undefined) out.ProductionLocations = [...meta.countries];
  if (meta.productionLocations !== undefined) out.ProductionLocations = [...meta.productionLocations];
  if (meta.people !== undefined) out.People = meta.people.map((p) => ({ Name: p.name, Role: p.role || undefined, Type: p.type || 'Actor' }));
  if (meta.providerIds !== undefined) out.ProviderIds = { ...meta.providerIds };
  if (meta.status !== undefined) out.Status = meta.status;
  if (meta.airDays !== undefined) out.AirDays = [...meta.airDays];
  if (meta.airTime !== undefined) out.AirTime = meta.airTime;
  if (meta.airsAfterSeasonNumber !== undefined) out.AirsAfterSeasonNumber = meta.airsAfterSeasonNumber;
  if (meta.airsBeforeEpisodeNumber !== undefined) out.AirsBeforeEpisodeNumber = meta.airsBeforeEpisodeNumber;
  if (meta.airsBeforeSeasonNumber !== undefined) out.AirsBeforeSeasonNumber = meta.airsBeforeSeasonNumber;
  if (meta.number !== undefined) out.Number = meta.number;
  if (meta.indexNumber !== undefined) out.IndexNumber = meta.indexNumber;
  if (meta.indexNumberEnd !== undefined) out.IndexNumberEnd = meta.indexNumberEnd;
  if (meta.parentIndexNumber !== undefined) out.ParentIndexNumber = meta.parentIndexNumber;
  if (meta.album !== undefined) out.Album = meta.album;
  if (meta.artists !== undefined) out.ArtistItems = meta.artists.map((Name) => ({ Name }));
  if (meta.albumArtists !== undefined) out.AlbumArtists = meta.albumArtists.map((Name) => ({ Name }));
  if (meta.aspectRatio !== undefined) out.AspectRatio = meta.aspectRatio;
  if (meta.video3DFormat !== undefined) out.Video3DFormat = meta.video3DFormat;
  if (meta.preferredMetadataLanguage !== undefined) out.PreferredMetadataLanguage = meta.preferredMetadataLanguage;
  if (meta.preferredMetadataCountryCode !== undefined) out.PreferredMetadataCountryCode = meta.preferredMetadataCountryCode;
  if (meta.displayOrder !== undefined) out.DisplayOrder = meta.displayOrder;
  if (meta.lockData !== undefined) out.LockData = meta.lockData;
  if (meta.lockedFields !== undefined) out.LockedFields = [...meta.lockedFields];
  return out;
}

// ---- 视频推荐（R1，16-视频推荐-设计.md）：带 TMDB 元数据的条目 ----
// Emby 的 TMDB 元数据提供方把类型、关键词（作为 Tags）、演职员、制作公司、国家、评分写进条目。下面这些字段名来自 BaseItemDto；
// 【未在真实 Emby 上验证】：TMDB 关键词是否进了 Tags/TagItems、ProductionLocations、CriticRating、Status 在列表接口里是否随 Fields 返回。
export const RECO_FIELDS = ['Genres', 'Tags', 'TagItems', 'Studios', 'People', 'ProviderIds', 'OfficialRating', 'CommunityRating', 'CriticRating',
  'PremiereDate', 'ProductionYear', 'DateCreated', 'ProductionLocations', 'Status', 'PrimaryImageAspectRatio', 'ParentId', 'OriginalTitle'];
const PEOPLE_KEEP = { Director: 3, Writer: 3, Actor: 8, GuestStar: 2 };
export function normRecoItem(raw) {
  const base = normItem(raw);
  if (!base) return null;
  const ud = Array.isArray(raw.UserData) ? raw.UserData[0] : raw.UserData;
  const kept = {};
  const people = [];
  for (const p of Array.isArray(raw.People) ? raw.People : []) {
    const type = str(p?.Type) ?? 'Actor';
    const cap = PEOPLE_KEEP[type];
    if (!cap || !str(p?.Name)) continue;
    kept[type] = (kept[type] ?? 0) + 1;
    if (kept[type] <= cap) people.push({ name: String(p.Name), type: type === 'GuestStar' ? 'Actor' : type, order: kept[type] });
  }
  return {
    ...base,
    meta: {
      genres: names(raw.Genres?.length ? raw.Genres : raw.GenreItems),
      tags: names(raw.TagItems?.length ? raw.TagItems : raw.Tags),
      studios: names(raw.Studios),
      people,
      providerIds: raw.ProviderIds && typeof raw.ProviderIds === 'object' ? { ...raw.ProviderIds } : {},
      communityRating: num(raw.CommunityRating),
      criticRating: num(raw.CriticRating),
      officialRating: str(raw.OfficialRating),
      premiereDate: str(raw.PremiereDate),
      countries: Array.isArray(raw.ProductionLocations) ? raw.ProductionLocations.filter((x) => typeof x === 'string' && x) : [],
      status: str(raw.Status),
      originalTitle: str(raw.OriginalTitle),
    },
    playCount: num(ud?.PlayCount) ?? 0,
  };
}

/**
 * @param {object} opts
 * @param {string} opts.baseUrl   Emby 地址（net-guard 已检查过写法），可以带路径前缀，例如 http://media.example.test:8096/emby
 * @param {object} opts.guard     net-guard：每次请求前 check(baseUrl)
 * @param {Function} [opts.fetchImpl]
 * @param {string} [opts.defaultDeviceId] 不带凭据的请求（连通检查）用的 DeviceId
 * @param {object} [opts.limiter]       JSON 调用的并发上限
 * @param {object} [opts.streamLimiter] 图片/视频流的并发上限
 */
export function createEmbySource({ baseUrl, guard, fetchImpl = fetch, defaultDeviceId = 'nweb', limiter = createLimiter({ max: 16 }), streamLimiter = createLimiter({ max: 48, waitMs: 10_000 }),
  imageLimiter = createLimiter({ max: IMAGE_CONCURRENCY, queueMax: 2000, waitMs: 120_000 }), retryDelaysMs = RETRY_DELAYS_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const base = String(baseUrl).replace(/\/+$/, '');

  // X-Emby-Authorization：每个 NWeb 身份（每个用户、服务账号）一个固定的 DeviceId（见 service.mjs deviceIdFor）。
  // 用同一个 DeviceId 登录另一个 Emby 用户时，Emby 可能会顶掉前一个令牌 【未验证】，所以不共用。
  function authHeader(cred, deviceId) {
    const uid = cred?.userId ?? '';
    const dev = deviceId ?? cred?.deviceId ?? defaultDeviceId;
    return `Emby UserId="${uid}", Client="${CLIENT_NAME}", Device="${CLIENT_NAME}", DeviceId="${dev}", Version="${CLIENT_VERSION}"`;
  }

  function buildUrl(path, query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      qs.set(k, Array.isArray(v) ? v.join(',') : String(v));
    }
    const s = qs.toString();
    return `${base}${path}${s ? `?${s}` : ''}`;
  }

  async function send(method, path, { cred, deviceId, query, body, rawBody, headers = {}, signal, timeoutMs }) {
    try {
      await guard.check(base);
    } catch (err) {
      if (err instanceof UrlRejected) throw new SourceError('url_rejected', 0, err.reason);
      throw err;
    }
    const h = { 'x-emby-authorization': authHeader(cred, deviceId), accept: 'application/json', ...headers };
    if (cred?.token) h['x-emby-token'] = cred.token;
    if (body !== undefined) h['content-type'] = 'application/json';
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    const onAbort = () => ctl.abort();
    if (signal) {
      if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', onAbort, { once: true });
    }
    let res;
    try {
      res = await fetchImpl(buildUrl(path, query), {
        method, headers: h, redirect: 'manual', signal: ctl.signal,
        body: rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body),
      });
    } catch {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      throw new SourceError('unavailable');
    }
    clearTimeout(timer);
    const cleanup = () => signal?.removeEventListener?.('abort', onAbort);
    return { res, cleanup };
  }

  function kindFromStatus(status) {
    if (status === 400) return 'bad_request';
    if (status === 401) return 'unauthorized';
    if (status === 403) return 'forbidden';
    if (status === 404) return 'not_found';
    if (status >= 300 && status < 400) return 'unavailable'; // 不跟随重定向
    return 'upstream';
  }

  // JSON 调用：受 limiter 限流，整体超时 15 秒。成功返回解析后的 body（可能是 null）。
  async function json(method, path, opts = {}) {
    try {
      return await limiter.run(async () => {
        const { res, cleanup } = await send(method, path, { ...opts, timeoutMs: JSON_TIMEOUT_MS });
        try {
          let text;
          try { text = await res.text(); } catch { throw new SourceError('unavailable'); }
          if (res.status < 200 || res.status >= 300) throw new SourceError(kindFromStatus(res.status), res.status);
          if (!text) return null;
          try { return JSON.parse(text); } catch { throw new SourceError('upstream', res.status); }
        } finally {
          cleanup();
        }
      });
    } catch (err) {
      if (err instanceof BusyError) throw new SourceError('busy');
      throw err;
    }
  }

  // 字节流：受 limiter 限流，流读完/出错/浏览器取消时释放名额。只对拿到响应头之前计超时。
  // 2xx 和 304 原样返回 Response（body 未读）；其他状态抛 SourceError。
  // 拿到响应头之前失败（unavailable＝超时/连不上，upstream＝Emby 5xx）会退避重试 retryDelaysMs.length 次；浏览器已取消就不重试。
  async function streamOnce(path, { cred, query, req = {}, lim = streamLimiter }) {
    try {
      await lim.acquire(req.signal);
    } catch {
      throw new SourceError('busy');
    }
    let released = false;
    const release = () => { if (!released) { released = true; lim.release(); } };
    try {
      const headers = {};
      for (const k of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
        const v = req.headers?.[k];
        if (typeof v === 'string' && v && v.length < 512) headers[k] = v;
      }
      headers.accept = '*/*';
      const { res, cleanup } = await send('GET', path, { cred, query, headers, signal: req.signal, timeoutMs: STREAM_HEADER_TIMEOUT_MS });
      if (res.status === 304 || (res.status >= 200 && res.status < 300)) {
        const body = onStreamDone(res.body, () => { cleanup(); release(); });
        return new Response(body, { status: res.status, headers: res.headers });
      }
      try { await res.body?.cancel(); } catch {}
      cleanup();
      throw new SourceError(kindFromStatus(res.status), res.status);
    } catch (err) {
      release();
      throw err;
    }
  }
  async function withRetry(fn, signal, max = retryDelaysMs.length) {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (err) {
        const retryable = err instanceof SourceError && (err.kind === 'unavailable' || (err.kind === 'upstream' && !(err.status >= 400 && err.status < 500)));
        if (!retryable || i >= max || signal?.aborted) throw err;
        await sleep(retryDelaysMs[i]);
      }
    }
  }
  const stream = (path, opts) => withRetry(() => streamOnce(path, opts), opts.req?.signal);

  // 图片：同一张图（同一个人、同样的尺寸参数）的并发请求合并成一次取图，结果读进内存共用（缩略图 / 预览图只有几十 KB 到几 MB）。
  // 共用的那次取图不带条件头；它有自己的取消信号：等它的请求方全部取消（浏览器划走了这张图）才取消——
  // 还在排队的直接出队不去 Emby，正在取的中止。只要有一个请求方没带取消信号，就一直取完。
  const imageInflight = new Map();
  // 没带 Tag＝条目没有这张图（视频还没生成封面等）：Emby 对这种请求回 500（MINI / 验收 B 实测），重试没用，不重试。
  async function loadImage(path, cred, query, signal) {
    // 响应头和正文一起重试：存储慢时正文读到一半断掉也要能再来。
    return withRetry(async () => {
      const res = await streamOnce(path, { cred, query, req: { signal }, lim: imageLimiter });
      let body = null;
      try { body = res.status === 304 ? null : await res.arrayBuffer(); } catch { throw new SourceError('unavailable'); }
      return { status: res.status, headers: res.headers, body };
    }, signal, query.Tag ? retryDelaysMs.length : 0);
  }

  const items = (body) => (Array.isArray(body) ? body : Array.isArray(body?.Items) ? body.Items : []);
  const normAll = (list) => list.map(normItem).filter(Boolean);
  const needUser = (cred) => {
    if (!cred?.userId || !cred?.token) throw new SourceError('unauthorized');
    return encodeURIComponent(cred.userId);
  };
  const enc = encodeURIComponent;

  function itemQuery(q) {
    const include = (q.kinds || []).flatMap((k) => KIND_TYPES[k] || []);
    const exclude = (q.excludeKinds || []).flatMap((k) => KIND_TYPES[k] || []);
    const filters = [];
    if (q.favorite === true) filters.push('IsFavorite');
    if (q.played === true) filters.push('IsPlayed');
    if (q.played === false) filters.push('IsUnplayed');
    if (q.resumable === true) filters.push('IsResumable');
    return {
      ParentId: q.parentId,
      Recursive: q.recursive ? 'true' : 'false',
      IncludeItemTypes: include.length ? include : undefined,
      ExcludeItemTypes: exclude.length ? exclude : undefined,
      ExcludeItemIds: q.excludeIds?.length ? q.excludeIds : undefined,
      Ids: q.ids?.length ? q.ids : undefined,
      SearchTerm: q.searchTerm || undefined,
      SortBy: SORT_BY[q.sort] ?? SORT_BY.name,
      // 只要有 PremiereDate 的（按拍摄时间合并排序用，见 listByDate）。MinPremiereDate 在 getUsersByUseridItems 的参数表里；Emby 4.10.2 实测会排除 PremiereDate 为空的条目。
      MinPremiereDate: q.dated ? '0001-01-02T00:00:00.0000000Z' : undefined,
      SortOrder: q.order === 'asc' ? 'Ascending' : 'Descending',
      StartIndex: q.start || undefined,
      Limit: q.limit,
      Fields: q.detail ? DETAIL_FIELDS : q.withPath ? [...LIST_FIELDS, 'Path'] : LIST_FIELDS,
      Filters: filters.length ? filters : undefined,
      // 4.8 起 IsPlayed/IsFavorite 过滤要求带 UserId 和 IncludeItemTypes（00-调查.md 4.3，社区帖 127005）；路径里已有 UserId。
      EnableTotalRecordCount: q.count ? 'true' : 'false',
      EnableUserData: 'true',
      EnableImageTypes: ['Primary', 'Backdrop', 'Thumb'],
      ImageTypeLimit: 1,
    };
  }

  // 拍摄时间排序：Emby 的 SortBy=PremiereDate,DateCreated 按 SQL 排，PremiereDate 为空的条目（家庭视频、没有 EXIF 的照片）不会退回 DateCreated，
  // 而是整体排到一头，「最新在前」就被打乱了。做法：两路合并，合并键 = takenAt（PremiereDate ?? DateCreated）。
  //   D 路：只取有 PremiereDate 的（MinPremiereDate），按 PremiereDate 排。
  //   U 路：没有 PremiereDate 的，按 DateCreated 排。
  // 2026-11-22 在 Emby 4.10.2.0（MINI 的库，11.5 万条）上实测（T-077）：
  //   ① 列表接口默认不返回 PremiereDate，要在 Fields 里点名（LIST_FIELDS 已加）；否则每条都像「没有拍摄时间」，D 路全被跳过——这就是 MINI「始终没有照片」的原因。
  //   ② MinPremiereDate 生效，会排除空值（TotalRecordCount 61506 / 115869）；HasPremiereDate 不生效。
  //   ③ SortBy=PremiereDate,… 时空值在升序和降序里都排在最后（不是「升序在最前」），所以 U 路 = 同样排序、从「有拍摄时间的总数」那个偏移开始读；
  //      SortOrder 逐键给（逗号分隔）生效，第二键 DateCreated 的方向可以单独指定。
  // 游标 {d, a, n}：d = D 路偏移，a = U 路在无日期段内的偏移，n = 有拍摄时间的总数（第一页 D 路一批读不完时才问 Emby 要，之后随游标带着）。
  // 保证：返回空页就一定读完了（next 为 null）；不会「空页带游标」。
  const DATE_PAGE_MIN = 50;
  const DATE_CALLS_MAX = 8;
  async function listByDate(cred, q, cursor) {
    const uid = needUser(cred);
    const desc = q.order !== 'asc';
    const dir = desc ? 'Descending' : 'Ascending';
    const size = Math.max(q.limit, DATE_PAGE_MIN);
    const base = { ...q, sort: undefined, limit: size };
    let calls = 0;
    let nd = Number.isInteger(cursor?.n) && cursor.n >= 0 ? cursor.n : null;
    const stream = (pos, query, keep) => ({ pos, buf: [], more: true, query, keep });
    const D = stream(cursor?.d ?? 0, (start) => ({ ...itemQuery({ ...base, dated: true, start }), SortBy: 'PremiereDate,SortName', SortOrder: dir }), (it) => it.dated);
    const U = stream(cursor?.a ?? 0, (start) => ({ ...itemQuery({ ...base, start: nd + start }), SortBy: 'PremiereDate,DateCreated,SortName', SortOrder: `${dir},${dir},${dir}` }), (it) => !it.dated);
    const out = [];
    // 让这一路的队头是「该这一路给」的条目；混进来的另一类条目跳过（偏移照样前进）。已经有条目可返回时，一次最多调 DATE_CALLS_MAX 次 Emby。
    async function head(S) {
      for (;;) {
        while (S.buf.length && !S.keep(S.buf[0])) { S.buf.shift(); S.pos++; }
        if (S.buf.length) return S.buf[0];
        if (!S.more || (calls >= DATE_CALLS_MAX && out.length)) return null;
        calls++;
        const list = items(await json('GET', `/Users/${uid}/Items`, { cred, query: S.query(S.pos) }));
        S.buf = normAll(list);
        S.more = list.length >= size;
        if (!list.length) return null;
      }
    }
    const later = (x, y) => (desc ? x > y : x < y); // x 应排在 y 前面
    if (nd === null) {
      // 第一页：先读 D 路第一批。一批就读完（小库、相册、封面）时总数就是已读到的；否则才问 Emby 要有拍摄时间的总数（一次，之后随游标带着）。
      await head(D);
      if (!D.more) nd = D.pos + D.buf.length;
      else {
        const b = await json('GET', `/Users/${uid}/Items`, { cred, query: itemQuery({ ...base, dated: true, limit: 1, count: true }) });
        if (typeof b?.TotalRecordCount !== 'number') throw new SourceError('upstream');
        nd = b.TotalRecordCount;
      }
    }
    while (out.length < q.limit) {
      const [dn, un] = await Promise.all([head(D), head(U)]);
      if ((!dn && D.more) || (!un && U.more) || (!dn && !un)) break; // 某一路因调用次数上限没读到队头：这一页到此为止（out 非空）
      const takeU = un && (!dn || later(un.takenAt ?? '', dn.takenAt ?? ''));
      const S = takeU ? U : D;
      out.push(S.buf.shift()); S.pos++;
    }
    const done = !D.buf.length && !D.more && !U.buf.length && !U.more;
    return { items: out, next: done ? null : { d: D.pos, a: U.pos, n: nd } };
  }

  return {
    id: 'emby',

    async probe() {
      const b = await json('GET', '/System/Info/Public', {});
      if (!b || !b.Id) throw new SourceError('upstream');
      return { serverId: String(b.Id), serverName: str(b.ServerName) ?? '', version: str(b.Version) ?? '' };
    },

    // 密码只在这里经过一次。401 → bad_credentials。
    async authenticate(username, password, deviceId) {
      let b;
      try {
        b = await json('POST', '/Users/AuthenticateByName', { deviceId, body: { Username: username, Pw: password } });
      } catch (err) {
        if (err instanceof SourceError && (err.kind === 'unauthorized' || err.kind === 'bad_request')) throw new SourceError('bad_credentials', err.status);
        throw err;
      }
      // 文档把 User 写成 UserDto[]（生成器写法），实际是对象；两种都接。
      const user = Array.isArray(b?.User) ? b.User[0] : b?.User;
      if (!b?.AccessToken || !user?.Id) throw new SourceError('upstream');
      return {
        token: String(b.AccessToken),
        userId: String(user.Id),
        userName: str(user.Name) ?? username,
        // 【未验证】UserDto.Policy.IsAdministrator 的位置（Emby 客户端的通用写法）；拿不到时是 null（不判定）。
        isAdmin: typeof user.Policy?.IsAdministrator === 'boolean' ? user.Policy.IsAdministrator : null,
        serverId: str(b.ServerId),
      };
    },

    async logout(cred) {
      await json('POST', '/Sessions/Logout', { cred });
    },

    async serverInfo(cred) {
      const b = await json('GET', '/System/Info', { cred });
      return { serverId: String(b?.Id ?? ''), serverName: str(b?.ServerName) ?? '', version: str(b?.Version) ?? '' };
    },

    // 全部库。【未验证】/Library/VirtualFolders/Query 文档写「Requires authentication as user」，实际是否要管理员；
    // 拿不到（403/404）时退回该账号自己的 Views。
    async allLibraries(cred) {
      try {
        const b = await json('GET', '/Library/VirtualFolders/Query', { cred });
        return items(b).map(normLibrary).filter(Boolean);
      } catch (err) {
        if (!(err instanceof SourceError) || !['forbidden', 'not_found'].includes(err.kind)) throw err;
        return this.userLibraries(cred);
      }
    },

    // 该用户能看的库。【未验证】Views 里库的 Id 与 VirtualFolders 的 ItemId 是同一个 ID（NWeb 按此对应）。
    async userLibraries(cred) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}/Views`, { cred, query: { IncludeExternalContent: 'false' } });
      return items(b).map(normLibrary).filter(Boolean);
    },

    async listItems(cred, q) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}/Items`, { cred, query: itemQuery(q) });
      const list = items(b);
      return { items: normAll(list), rawCount: list.length, total: q.count && typeof b?.TotalRecordCount === 'number' ? b.TotalRecordCount : null };
    },

    // 按拍摄时间（PremiereDate，没有时用 DateCreated）排的一页：照片时间线、相册、家庭视频「全部」。见上面 listByDate。
    listByDate(cred, q, cursor) {
      return listByDate(cred, q, cursor);
    },

    // 随机抽样（刷图套图）：让 Emby 在库里按过滤条件随机排序后只返回 limit 条，NWeb 不拉全量、不计数。
    //   GET /Users/{uid}/Items?ParentId=<库>&Recursive=true&IncludeItemTypes=Photo&SortBy=Random
    //       &IsPlayed=true|false&IsFavorite=true|false&ExcludeItemIds=…&Limit=n&EnableTotalRecordCount=false
    // IsPlayed / IsFavorite / ExcludeItemIds / SortBy=Random 都在 getUsersByUseridItems 的参数表里（2026-11-12 查证）。
    // 「未读」= IsPlayed=false 且 IsFavorite=false（Filters 里没有「非收藏」这个值，所以用这两个布尔参数）。
    // 【未验证】Random 是否每次调用都重新洗牌（还是有缓存的随机序）、几十万张时 Emby 内部 ORDER BY RANDOM() 的耗时、
    //          ExcludeItemIds 与 Random 同时用是否生效（NWeb 侧另有去重兜底）、IsPlayed 对照片是否有效（见第 9 节第 1 条）。
    async sampleItems(cred, { parentId, kinds = ['photo'], played, favorite, excludeIds = [], limit }) {
      if (!Number.isInteger(limit) || limit < 1 || limit > SAMPLE_LIMIT_MAX) throw new SourceError('bad_request');
      const uid = needUser(cred);
      const include = kinds.flatMap((k) => KIND_TYPES[k] || []);
      const b = await json('GET', `/Users/${uid}/Items`, {
        cred,
        query: {
          ParentId: parentId, Recursive: 'true', IncludeItemTypes: include.length ? include : undefined,
          SortBy: 'Random', Limit: limit,
          IsPlayed: typeof played === 'boolean' ? String(played) : undefined,
          IsFavorite: typeof favorite === 'boolean' ? String(favorite) : undefined,
          ExcludeItemIds: excludeIds.length ? excludeIds : undefined,
          Fields: LIST_FIELDS, EnableTotalRecordCount: 'false', EnableUserData: 'true', EnableImageTypes: ['Primary'], ImageTypeLimit: 1,
        },
      });
      const list = items(b);
      return { items: normAll(list), rawCount: list.length };
    },

    // 批量标已读（刷图「标记为已读完」）。Emby 没有批量接口：逐张 POST /Users/{uid}/PlayedItems/{id}，同时最多 concurrency 个。
    // 结果分三类：ok 写成功；gone 条目已不存在或看不到（404，当作不需要再标）；failed 其他失败（可以重试）。不抛错。
    async markPlayed(cred, ids, { concurrency = 4 } = {}) {
      const uid = needUser(cred);
      const out = { ok: [], gone: [], failed: [] };
      const queue = [...ids];
      const worker = async () => {
        while (queue.length) {
          const id = queue.shift();
          try {
            await json('POST', `/Users/${uid}/PlayedItems/${enc(id)}`, { cred });
            out.ok.push(id);
          } catch (err) {
            if (err instanceof SourceError && err.kind === 'not_found') out.gone.push(id);
            else if (err instanceof SourceError && err.kind === 'unauthorized') throw err;
            else out.failed.push(id);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, ids.length)) }, worker));
      return out;
    },

    async getItem(cred, id, { detail = true } = {}) {
      const uid = needUser(cred);
      try {
        const b = await json('GET', `/Users/${uid}/Items/${enc(id)}`, { cred, query: { Fields: detail ? [...DETAIL_FIELDS, 'MediaSources', 'Collections'] : LIST_FIELDS } });
        return normItem(b);
      } catch (err) {
        if (err instanceof SourceError && (err.kind === 'not_found' || err.kind === 'bad_request')) return null;
        throw err;
      }
    },

    // played:false → 只要没看过的（IsPlayed 在 UserLibraryService 的 Latest 参数里；【未在真实 Emby 上验证】它对合并成剧的条目怎么算，调用方另外再筛一遍）
    async latest(cred, { parentId, kinds, limit = 16, played }) {
      const uid = needUser(cred);
      const include = (kinds || []).flatMap((k) => KIND_TYPES[k] || []);
      const b = await json('GET', `/Users/${uid}/Items/Latest`, {
        cred,
        query: {
          ParentId: parentId, Limit: limit, Fields: LIST_FIELDS, IncludeItemTypes: include.length ? include : undefined,
          IsPlayed: typeof played === 'boolean' ? String(played) : undefined,
          EnableUserData: 'true', EnableImageTypes: ['Primary', 'Backdrop', 'Thumb'], ImageTypeLimit: 1,
        },
      });
      return normAll(items(b));
    },

    // 【未验证】Resume 在 4.10 上是否仍然只返回「看了一部分」的条目（社区帖 127669 讨论过 4.9 的变化）。
    async resume(cred, { parentId, limit = 12 }) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}/Items/Resume`, {
        cred,
        query: {
          ParentId: parentId, Limit: limit, Recursive: 'true', MediaTypes: 'Video', Fields: LIST_FIELDS, EnableTotalRecordCount: 'false',
          EnableUserData: 'true', EnableImageTypes: ['Primary', 'Backdrop', 'Thumb'], ImageTypeLimit: 1,
        },
      });
      return normAll(items(b));
    },

    async seasons(cred, seriesId) {
      needUser(cred);
      const b = await json('GET', `/Shows/${enc(seriesId)}/Seasons`, {
        cred, query: { UserId: cred.userId, Fields: LIST_FIELDS, EnableUserData: 'true', EnableTotalRecordCount: 'false' },
      });
      return normAll(items(b));
    },

    // 文档对 Episodes 的返回写的是「Response content unknown」【未验证】：按 QueryResult 读，是数组也接。
    // lastPlayed（T-119）：列表接口的 UserData 默认不带 LastPlayedDate，要在 Fields 里点名 UserDataLastPlayedDate（测试 Emby 4.10.2 实测）。
    async episodes(cred, seriesId, { seasonId, limit = 1000, lastPlayed = false } = {}) {
      needUser(cred);
      const b = await json('GET', `/Shows/${enc(seriesId)}/Episodes`, {
        cred,
        query: {
          UserId: cred.userId, SeasonId: seasonId, Limit: limit, Fields: lastPlayed ? [...LIST_FIELDS, 'UserDataLastPlayedDate'] : LIST_FIELDS, EnableUserData: 'true',
          EnableTotalRecordCount: 'false', EnableImageTypes: ['Primary', 'Thumb'], ImageTypeLimit: 1,
        },
      });
      return normAll(items(b));
    },

    // 用户自己的 Policy。播放协商只用它判断「这次计划明确需要转码，但该账号不允许」；
    // 字段缺失按未知处理，不能把一次取不到策略误报成权限问题。
    async playbackPolicy(cred) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}`, { cred });
      const p = b?.Policy;
      if (!p || typeof p !== 'object') return null;
      const bool = (v) => typeof v === 'boolean' ? v : null;
      return { video: bool(p.EnableVideoPlaybackTranscoding), audio: bool(p.EnableAudioPlaybackTranscoding) };
    },

    // 【未验证】对照片（Type=Photo）调 PlayedItems 能否写入、读回（00-调查.md 4.3，最大的技术未知）。
    // service.mjs 在 NWEB_READ_STATE=local 时不调这里，改存 nweb_media_state。
    async setPlayed(cred, id, played) {
      const uid = needUser(cred);
      const b = await json(played ? 'POST' : 'DELETE', `/Users/${uid}/PlayedItems/${enc(id)}`, { cred });
      return userState(b);
    },

    async setFavorite(cred, id, fav) {
      const uid = needUser(cred);
      const b = await json(fav ? 'POST' : 'DELETE', `/Users/${uid}/FavoriteItems/${enc(id)}`, { cred });
      return userState(b);
    },

    async playbackInfo(cred, id, { maxBitrate = 140_000_000, audioIndex, subtitleIndex, mediaSourceId, startSec, hlsPlan } = {}) {
      needUser(cred);
      const b = await json('POST', `/Items/${enc(id)}/PlaybackInfo`, {
        cred,
        query: { UserId: cred.userId },
        body: {
          Id: id, UserId: cred.userId, MaxStreamingBitrate: maxBitrate,
          StartTimeTicks: startSec ? Math.round(startSec * TICKS_PER_SEC) : undefined,
          AudioStreamIndex: audioIndex, SubtitleStreamIndex: subtitleIndex, MediaSourceId: mediaSourceId,
          DeviceProfile: hlsDeviceProfile(maxBitrate, hlsPlan),
          EnableDirectPlay: false, EnableDirectStream: false, EnableTranscoding: true, IsPlayback: true, AutoOpenLiveStream: true,
        },
      });
      return {
        playSessionId: str(b?.PlaySessionId),
        sources: Array.isArray(b?.MediaSources) ? b.MediaSources.map(normSource) : [],
      };
    },

    // 0.6.37：Emby 实际在做什么（页面「播放方式」以此为准，不以我们请求的为准）。
    // GET /Sessions?DeviceId=…（非管理员只看得到自己的会话）→ 这个设备正在播这条的会话的 TranscodingInfo。
    // 还没有会话 / 还没起转码 → null。
    async playbackState(cred, id) {
      needUser(cred);
      const list = await json('GET', '/Sessions', { cred, query: { DeviceId: cred.deviceId } });
      const s = (Array.isArray(list) ? list : []).find((x) => x?.DeviceId === cred.deviceId && String(x?.NowPlayingItem?.Id ?? '') === String(id) && x?.TranscodingInfo);
      if (!s) return null;
      const t = s.TranscodingInfo;
      return {
        videoDirect: t.IsVideoDirect === true, audioDirect: t.IsAudioDirect === true,
        videoCodec: str(t.VideoCodec), audioCodec: str(t.AudioCodec), container: str(t.Container),
        reasons: Array.isArray(t.TranscodeReasons) ? t.TranscodeReasons.map(String) : [],
      };
    },

    // 播放上报走会话接口 /Sessions/Playing 这组（JSON 体，字段名照 PlaybackStartInfo / PlaybackProgressInfo / PlaybackStopInfo）。
    // 请求头和取流用同一个身份（authHeader：Client=NWeb、Device=NWeb、DeviceId=cred.deviceId），Emby 靠它把上报和流对到同一个会话上。
    // playMethod（中性）：'direct' = 直通原文件 → DirectPlay；'hls' = Emby 转码成 HLS → Transcode。
    // pauseEvent：'pause' | 'unpause' | undefined（→ EventName Pause / Unpause / TimeUpdate），只对 progress 有效。
    // 【未验证】Emby 控制台是否要求 PlaySessionId 来自 PlaybackInfo（直通时 NWeb 自己生成一个，见 playback.mjs）；
    //          对 HLS（DeviceProfile 只给转码档），Emby 若自己判成「只换封装」是否仍按我们报的 Transcode 显示。
    // Offline replay updates user data, never a live playback session.
    // https://dev.emby.media/reference/RestAPI/PlaystateService/postUsersByUseridItemsByItemidUserdata.html
    async reportOffline(cred, id, { positionSec, ended, playedAt }) {
      const uid = needUser(cred);
      const raw = await json('GET', `/Users/${uid}/Items/${enc(id)}`, { cred });
      const previous = (Array.isArray(raw?.UserData) ? raw.UserData[0] : raw?.UserData) ?? {};
      if (Date.parse(previous.LastPlayedDate) >= playedAt) return;
      await json('POST', `/Users/${uid}/Items/${enc(id)}/UserData`, { cred, body: {
        ...previous, ItemId: String(id), LastPlayedDate: new Date(playedAt).toISOString(),
        PlaybackPositionTicks: ended ? 0 : Math.round(positionSec * TICKS_PER_SEC),
        Played: ended || previous.Played === true,
        PlayCount: Math.max(0, Number(previous.PlayCount) || 0) + (ended ? 1 : 0),
      } });
    },
    // T-119 播放小组：把小组的一集写进某个成员自己的 Emby 记录（必须是该成员本人的令牌：别人的令牌写会悄悄落到令牌本人头上，
    // kit-staging/evidence/T-119/feasibility.md E2）。UserData 是整份覆盖（E11），所以先读后写，别的字段原样带回；已看完只增不减。
    // 该成员自己的记录比这条还新时不动进度（只补「已看完」）。写完用同一令牌读回核对，返回 { ok, skipped }。
    async writeGroupProgress(cred, id, { positionSec, played, at }) {
      const uid = needUser(cred);
      const read = async () => {
        const raw = await json('GET', `/Users/${uid}/Items/${enc(id)}`, { cred });
        return (Array.isArray(raw?.UserData) ? raw.UserData[0] : raw?.UserData) ?? {};
      };
      const prev = await read();
      const prevAt = Date.parse(prev.LastPlayedDate);
      const newer = Number.isFinite(prevAt) && prevAt > at + 1000;
      const wasPlayed = prev.Played === true;
      const nextPlayed = wasPlayed || played === true;
      const ticks = Math.max(0, Math.round(positionSec * TICKS_PER_SEC));
      if (newer && nextPlayed === wasPlayed) return { ok: true, skipped: true };
      if (!newer && nextPlayed === wasPlayed && Math.abs((Number(prev.PlaybackPositionTicks) || 0) - ticks) < TICKS_PER_SEC
        && Number.isFinite(prevAt) && Math.abs(prevAt - at) < 1000) return { ok: true, skipped: true };
      const body = newer
        ? { ...prev, ItemId: String(id), Played: true, PlayCount: Math.max(1, Number(prev.PlayCount) || 0) }
        : { ...prev, ItemId: String(id), LastPlayedDate: new Date(at).toISOString(), PlaybackPositionTicks: ticks,
          Played: nextPlayed, PlayCount: Math.max(0, Number(prev.PlayCount) || 0) + (nextPlayed && !wasPlayed ? 1 : 0) };
      await json('POST', `/Users/${uid}/Items/${enc(id)}/UserData`, { cred, body });
      const after = await read();
      const ok = (after.Played === true) === body.Played
        && Math.abs((Number(after.PlaybackPositionTicks) || 0) - (Number(body.PlaybackPositionTicks) || 0)) < TICKS_PER_SEC;
      return { ok, skipped: false };
    },
    async reportPlayback(cred, id, { event, positionSec, paused, mediaSourceId, playSessionId, playMethod, pauseEvent }) {
      needUser(cred);
      const base = {
        ItemId: String(id),
        MediaSourceId: mediaSourceId,
        PlaySessionId: playSessionId,
        PositionTicks: positionSec === undefined ? undefined : Math.max(0, Math.round(positionSec * TICKS_PER_SEC)),
      };
      if (event === 'stop') return void await json('POST', '/Sessions/Playing/Stopped', { cred, body: base });
      const body = {
        ...base,
        IsPaused: !!paused,
        PlayMethod: PLAY_METHOD[playMethod] ?? 'DirectPlay',
        CanSeek: true,
      };
      if (event === 'start') return void await json('POST', '/Sessions/Playing', { cred, body });
      body.EventName = pauseEvent === 'pause' ? 'Pause' : pauseEvent === 'unpause' ? 'Unpause' : 'TimeUpdate';
      return void await json('POST', '/Sessions/Playing/Progress', { cred, body });
    },

    async stopTranscoding(cred, { playSessionId } = {}) {
      await json('DELETE', '/Videos/ActiveEncodings', { cred, query: { DeviceId: cred.deviceId, PlaySessionId: playSessionId } });
    },

    // ---- 0.6.11：上传 / 截取入库（10-视频与嵌入-接口契约.md）。以下接口都要管理员（服务账号）身份。全部【未在真实 Emby 上验证】。----
    // 告诉 Emby 某些文件变了，让它只扫这几处（不整库扫描）。
    //   POST /Library/Media/Updated  body {Updates:[{Path, UpdateType: Created|Modified|Deleted}]}
    //   https://dev.emby.media/reference/RestAPI/LibraryService/postLibraryMediaUpdated.html
    // 这个接口不可用（404 / 400）时退回刷新整个库：POST /Items/{库}/Refresh?Recursive=true
    //   https://dev.emby.media/reference/RestAPI/ItemRefreshService/postItemsByIdRefresh.html
    async notifyPaths(cred, updates, { libraryId } = {}) {
      try {
        await json('POST', '/Library/Media/Updated', { cred, body: { Updates: updates.map((u) => ({ Path: u.path, UpdateType: u.type })) } });
      } catch (err) {
        if (!(err instanceof SourceError) || !['not_found', 'bad_request'].includes(err.kind) || !libraryId) throw err;
        await json('POST', `/Items/${enc(libraryId)}/Refresh`, { cred, query: { Recursive: 'true' } });
      }
    },

    // 元数据：读（中性的 meta 形状）和改。Emby 的更新接口要整条 BaseItemDto：先取原样的条目，改掉要改的字段再整条 POST 回去。
    //   POST /Items/{Id}  https://dev.emby.media/reference/RestAPI/ItemUpdateService/postItemsByItemid.html
    async readMeta(cred, id) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}/Items/${enc(id)}`, { cred, query: { Fields: META_FIELDS } });
      return metaFromRaw(b);
    },
    async updateMeta(cred, id, meta) {
      const uid = needUser(cred);
      const raw = await json('GET', `/Users/${uid}/Items/${enc(id)}`, { cred, query: { Fields: META_FIELDS } });
      if (!raw?.Id) throw new SourceError('not_found', 404);
      await json('POST', `/Items/${enc(id)}`, { cred, body: applyMeta(raw, meta) });
      return metaFromRaw(applyMeta(raw, meta));
    },

    // 封面：POST /Items/{Id}/Images/Primary，请求体是图片的 base64 文本，Content-Type 是图片类型。
    //   https://dev.emby.media/reference/RestAPI/ImageService/postItemsByIdImagesByType.html
    async setPrimaryImage(cred, id, bytes, contentType) {
      await limiter.run(async () => {
        const { res, cleanup } = await send('POST', `/Items/${enc(id)}/Images/Primary`, {
          cred, rawBody: Buffer.from(bytes).toString('base64'), headers: { 'content-type': contentType }, timeoutMs: 60_000,
        });
        try {
          try { await res.text(); } catch {}
          if (res.status < 200 || res.status >= 300) throw new SourceError(kindFromStatus(res.status), res.status);
        } finally { cleanup(); }
      });
    },

    // 合集：同名的已有就加进去，没有就新建。POST /Collections?Name=&Ids=、POST /Collections/{Id}/Items?Ids=
    //   https://dev.emby.media/reference/RestAPI/CollectionService.html
    async addToCollection(cred, name, id) {
      const uid = needUser(cred);
      const found = await json('GET', `/Users/${uid}/Items`, { cred, query: { IncludeItemTypes: 'BoxSet', Recursive: 'true', SearchTerm: name, Limit: 20, EnableTotalRecordCount: 'false' } });
      const hit = items(found).find((x) => x.Name === name);
      if (hit) await json('POST', `/Collections/${enc(hit.Id)}/Items`, { cred, query: { Ids: id } });
      else await json('POST', '/Collections', { cred, query: { Name: name, Ids: id } });
    },

    // ---- 视频推荐（R1）。全部只读、用该用户自己的令牌；【未在真实 Emby 上验证】的写在每个方法上。----
    // 推荐的候选目录：某个库里的电影 / 剧集（或家庭视频），带 TMDB 元数据和该用户的 UserData。按入库时间倒序分页。
    //   GET /Users/{uid}/Items?ParentId=&Recursive=true&IncludeItemTypes=Movie,Series&Fields=<RECO_FIELDS>&StartIndex=&Limit=
    async recoCatalog(cred, { parentId, kinds = ['movie', 'series'], start = 0, limit = 200 }) {
      const uid = needUser(cred);
      const include = kinds.flatMap((k) => KIND_TYPES[k] || []);
      const b = await json('GET', `/Users/${uid}/Items`, {
        cred,
        query: {
          ParentId: parentId, Recursive: 'true', IncludeItemTypes: include.length ? include : undefined, SortBy: 'DateCreated,SortName', SortOrder: 'Descending',
          StartIndex: start || undefined, Limit: limit, Fields: RECO_FIELDS, EnableUserData: 'true', EnableTotalRecordCount: 'false',
          EnableImageTypes: ['Primary', 'Backdrop', 'Thumb'], ImageTypeLimit: 1,
        },
      });
      const list = items(b);
      return { items: list.map(normRecoItem).filter(Boolean), rawCount: list.length };
    },

    // 看过的（按最后播放时间倒序）：用来补 NWEB 之外的客户端（电视、Emby App）上的观看。Emby 只留每个条目「最后一次」的状态，没有逐次记录。
    //   GET /Users/{uid}/Items?Recursive=true&Filters=IsPlayed&SortBy=DatePlayed&SortOrder=Descending&IncludeItemTypes=Movie,Episode,Video
    // 【未验证】SortBy=DatePlayed 在 4.10 上的写法（Emby 客户端的通用写法）。
    async watchHistory(cred, { parentId, limit = 200 } = {}) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}/Items`, {
        cred,
        query: {
          ParentId: parentId, Recursive: 'true', IncludeItemTypes: ['Movie', 'Episode', 'Video'], Filters: 'IsPlayed', SortBy: 'DatePlayed', SortOrder: 'Descending',
          Limit: limit, Fields: RECO_FIELDS, EnableUserData: 'true', EnableTotalRecordCount: 'false', EnableImageTypes: ['Primary'], ImageTypeLimit: 1,
        },
      });
      return items(b).map(normRecoItem).filter(Boolean);
    },

    // Emby 自己的「相似」：GET /Items/{Id}/Similar?UserId=&Limit=&Fields=  【未验证】在 4.10 上的路径和返回形状（按 QueryResult 读，是数组也接）。
    async similar(cred, id, { limit = 24 } = {}) {
      needUser(cred);
      const b = await json('GET', `/Items/${enc(id)}/Similar`, { cred, query: { UserId: cred.userId, Limit: limit, Fields: RECO_FIELDS, EnableUserData: 'true' } });
      return items(b).map(normRecoItem).filter(Boolean);
    },

    // 追剧的下一集：GET /Shows/NextUp?UserId=&ParentId=&Limit=&Fields=  【未验证】4.10 是否仍只算「看过至少一集」的剧。
    async nextUp(cred, { parentId, limit = 24 } = {}) {
      needUser(cred);
      const b = await json('GET', '/Shows/NextUp', {
        cred, query: { UserId: cred.userId, ParentId: parentId, Limit: limit, Fields: RECO_FIELDS, EnableUserData: 'true', EnableTotalRecordCount: 'false', EnableImageTypes: ['Primary', 'Thumb'], ImageTypeLimit: 1 },
      });
      return items(b).map(normRecoItem).filter(Boolean);
    },

    // 合集（系列电影，TMDB 的 collection 在 Emby 里是 BoxSet）：先列 BoxSet，再逐个取成员。
    //   GET /Users/{uid}/Items?IncludeItemTypes=BoxSet&Recursive=true、GET /Users/{uid}/Items?ParentId=<BoxSet>
    // 推荐目录沿用原有的上限与返回行为；电影详情的所属合集走下面的按条目查询。
    async collections(cred, { limit = 100 } = {}) {
      const uid = needUser(cred);
      const b = await json('GET', `/Users/${uid}/Items`, { cred, query: { IncludeItemTypes: 'BoxSet', Recursive: 'true', Limit: limit, EnableTotalRecordCount: 'false', Fields: ['ParentId'] } });
      const out = [];
      for (const bs of items(b)) {
        if (!bs?.Id) continue;
        const c = await json('GET', `/Users/${uid}/Items`, { cred, query: { ParentId: bs.Id, Limit: 200, EnableTotalRecordCount: 'false', Fields: ['ParentId'] } });
        out.push({ id: String(bs.Id), name: str(bs.Name) ?? '', itemIds: items(c).map((x) => x?.Id).filter(Boolean).map(String) });
      }
      return out;
    },

    // 4.10.2 的影片详情 Fields=Collections 给出 {Id, Name}。按该 Id 读虚拟合集，保留上游排序。
    async collectionMovies(cred, boxId) {
      const uid = needUser(cred);
      const out = [];
      for (let start = 0;; start += 100) {
        const page = await json('GET', `/Users/${uid}/Items`, {
          cred, query: { ParentId: boxId, Recursive: 'false', IncludeItemTypes: 'Movie',
            StartIndex: start, Limit: 100, Fields: LIST_FIELDS, EnableUserData: 'true',
            EnableImageTypes: ['Primary', 'Thumb'], ImageTypeLimit: 1 },
        });
        const batch = items(page);
        out.push(...batch.map(normItem).filter((movie) => movie?.kind === 'movie'));
        if (batch.length < 100) return out;
      }
    },

    fetchImage(cred, id, { type = 'Primary', index, maxWidth, maxHeight, quality, tag }, req) {
      const path = `/Items/${enc(id)}/Images/${enc(type)}${index === undefined || index === null ? '' : `/${Number(index)}`}`;
      // Quality 在官方参数表里（0–100，默认 90）；Format 不传，保持原格式。
      const query = { MaxWidth: maxWidth, MaxHeight: maxHeight, Quality: quality, Tag: tag };
      const key = `${cred?.userId}|${buildUrl(path, query)}`;
      const signal = req?.signal;
      if (signal?.aborted) return Promise.reject(new SourceError('busy'));
      let job = imageInflight.get(key);
      if (!job) {
        const ctl = new AbortController();
        job = { ctl, waiting: 0, keep: false };
        job.p = loadImage(path, cred, query, ctl.signal).finally(() => { if (imageInflight.get(key) === job) imageInflight.delete(key); });
        imageInflight.set(key, job);
      }
      if (!signal) job.keep = true;
      else {
        job.waiting++;
        signal.addEventListener('abort', () => {
          if (--job.waiting > 0 || job.keep) return;
          if (imageInflight.get(key) === job) imageInflight.delete(key);
          job.ctl.abort();
        }, { once: true });
      }
      return job.p.then(({ status, headers, body }) => new Response(body, { status, headers }));
    },

    // Emby 的进度缩略图索引。index.bif 在服务器的 /emby 前缀下仍使用 /Videos/{id} 路径；
    // Width 是固定档位，令牌只放请求头。BIF 没生成时 4.10.2 仍回 200 的空索引，调用方按 count=0 处理。
    fetchTrickplay(cred, id, { width } = {}, req) {
      return stream(`/Videos/${enc(id)}/index.bif`, { cred, query: { Width: width }, req });
    },

    // 原图。【未验证】/Items/{Id}/Download 要求该用户有下载权限（00-调查.md 4.2）；没有权限时 Emby 返回 403。
    fetchOriginal(cred, id, req) {
      return stream(`/Items/${enc(id)}/Download`, { cred, req });
    },

    // 直通原文件（Static=true 不转码）。DeviceId 和上报用的是同一个；PlaySessionId 和上报里的一致（直通时由 playback.mjs 生成）。
    // 【未验证】MediaSourceId、PlaySessionId 不在 /Videos/{Id}/stream 的文档参数表里，Emby 客户端都会带。
    fetchVideo(cred, id, { mediaSourceId, playSessionId } = {}, req) {
      return stream(`/Videos/${enc(id)}/stream`, {
        cred, query: { Static: 'true', MediaSourceId: mediaSourceId, DeviceId: cred.deviceId, PlaySessionId: playSessionId }, req,
      });
    },

    // HLS：master.m3u8、子播放列表、分片都在 /Videos/{Id}/ 下面。subPath 已由路由层校验过（只含安全字符、无 ..）。
    fetchHls(cred, id, subPath, search, req) {
      const q = Object.fromEntries(new URLSearchParams(stripApiKey(search)));
      return stream(`/Videos/${enc(id)}/${subPath}`, { cred, query: q, req });
    },

    // 字幕：/Videos/{Id}/{MediaSourceId}/Subtitles/{Index}/Stream.{Format}（官方 REST 文档 SubtitleService）。
    // SB1 在测试 Emby 4.10.2 上核过：Format=ass 对内嵌 ASS 原样返回（text/x-ssa，与 ffmpeg 抽出的轨道逐行一致，只是换成 CRLF）；vtt 是转换后的纯文字。
    fetchSubtitle(cred, id, { mediaSourceId, index, format = 'vtt' }, req) {
      const fmt = format === 'ass' ? 'ass' : 'vtt';
      return stream(`/Videos/${enc(id)}/${enc(mediaSourceId)}/Subtitles/${Number(index)}/Stream.${fmt}`, { cred, req });
    },

    // MKV 附件（字幕字体）：/Videos/{Id}/{MediaSourceId}/Attachments/{Index}/Stream。官方 REST 文档没列这条；
    // SB1 在测试 Emby 4.10.2 上核过：返回原字体文件（font/ttf，字节与 ffmpeg 导出的一致）。PlaybackInfo 的 DeliveryUrl 也用这个形状。
    fetchAttachment(cred, id, { mediaSourceId, index }, req) {
      return stream(`/Videos/${enc(id)}/${enc(mediaSourceId)}/Attachments/${Number(index)}/Stream`, { cred, req });
    },
  };
}
