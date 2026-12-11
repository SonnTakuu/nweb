// 视频播放的代理（照片库里的视频和视频模块共用）：直通流（支持 Range）、HLS（播放列表改写 + 分片转发）、外挂字幕、播放会话上报。
// 调用前路由层已经做完越权检查（条目属于该用户可见的激活库）。
//
// 播放会话（0.6.1）：直通原文件时 Emby 不转码（PlayMethod=DirectPlay）；不能直通时由 Emby 转码成 HLS（PlayMethod=Transcode）；
// 两种情况都向 Emby 上报会话（开始 / 进度 / 结束），Emby 控制台的「正在播放」据此显示。
//   - 每个「访问者 + 条目」记一条最近的播放：走哪条路（direct / hls）和 PlaySessionId。
//     HLS 的 PlaySessionId 来自 PlaybackInfo；直通没有 PlaybackInfo，由 NWeb 生成一个随机的，取流和上报都带同一个。
//   - 进度上报时：playMethod 以前端传的为准，缺省用记下的那条，再没有就按 isDirectPlayable 推断；playSessionId 同理。
//   - 上报失败不影响播放：吞掉，只记一行不含令牌和条目信息的日志，接口照样 200 {recorded:false}。

import { randomBytes } from 'node:crypto';
import { MediaError } from './service.mjs';
import { proxyResponse, proxyHls, requestInfo, isValidHlsPath, isDirectPlayable, mediaInfo, QUALITIES } from './http.mjs';
import { stripApiKey } from './emby.mjs';
import { onStreamDone, createCoalescer } from './util.mjs';
import { planPlayback, isBitmapSubtitle } from './negotiation.mjs';
import { cleanWebVtt } from './webvtt.mjs';
import { findTagOffset, retagStream, contentRangeStart } from './hev1-retag.mjs';

const ITEM_TTL = 10 * 60_000;
const SUBTITLE_MAX_CHARS = 8_000_000;
const START_TTL_MS = 30 * 60_000;   // 隔了这么久没上报，下一次进度前先重报「开始」
const PLAY_TTL_MS = 6 * 3600_000;   // 记下的播放方式 / PlaySessionId 的有效期
const MAX_TRACKED = 10_000;
const ADAPTIVE_TTL_MS = 10 * 60_000;
const MAX_ADAPTIVE_VARIANTS = 1_000;
const VIDEO_KINDS = ['video', 'movie', 'episode'];
const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

async function transcodePolicyDenial(media, v, plan) {
  if (plan?.playbackInfo?.mode !== 'transcode' || typeof v.src.playbackPolicy !== 'function') return null;
  let policy;
  try {
    policy = await media.call(() => v.src.playbackPolicy(v.cred), { viewer: v });
  } catch {
    return null; // 权限接口不可读时保持未知，不把普通来源错误说成禁转码。
  }
  if (!policy) return null;
  const videoNeeded = plan.copyVideo === false;
  const audioNeeded = plan.copyAudio === false;
  if (videoNeeded && policy.video === false) return 'video';
  if (audioNeeded && policy.audio === false) return 'audio';
  return null;
}

// 进度上报的请求体（两个路由共用）：{positionSec, paused?, ended?, mediaSourceId?, playSessionId?, playMethod?: 'direct'|'hls'|'native'}
// 0.6.15：'native' = iOS 外壳的原生播放器（它直接拿原文件播）。对 Emby 按 'direct'（DirectPlay）上报；以前回 400，原生播放的观看一条都记不上。
export function parseProgress(body) {
  const pos = body?.positionSec;
  if (typeof pos !== 'number' || !Number.isFinite(pos) || pos < 0 || pos > 1e6) throw new MediaError(400, 'bad_request', '请提交播放位置（秒）');
  for (const k of ['paused', 'ended', 'offline']) {
    if (body[k] !== undefined && typeof body[k] !== 'boolean') throw new MediaError(400, 'bad_request', `${k} 只能是 true 或 false`);
  }
  for (const k of ['mediaSourceId', 'playSessionId']) {
    if (body[k] !== undefined && (typeof body[k] !== 'string' || !SAFE_ID.test(body[k]))) throw new MediaError(400, 'bad_request', `${k} 不对`);
  }
  if (body.playMethod !== undefined && !['direct', 'hls', 'native'].includes(body.playMethod)) {
    throw new MediaError(400, 'bad_request', 'playMethod 只能是 direct、hls 或 native');
  }
  if (body.playedAt !== undefined && (!Number.isSafeInteger(body.playedAt) || body.playedAt < 0 || body.playedAt > 8640000000000000)) {
    throw new MediaError(400, 'bad_request', 'playedAt 不对');
  }
  return {
    positionSec: pos, paused: body.paused === true, ended: body.ended === true,
    offline: body.offline === true, playedAt: body.playedAt,
    mediaSourceId: body.mediaSourceId, playSessionId: body.playSessionId, playMethod: body.playMethod === 'native' ? 'direct' : body.playMethod,
  };
}

function boundedSet(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > MAX_TRACKED) map.delete(map.keys().next().value);
}

export function createPlayback({ media, log = () => {} }) {
  const plays = new Map();   // `${viewer}|${item}` → { method, playSessionId, at }：最近一次取流走的路
  const plans = new Map();   // Short-lived playback choices, scoped to viewer and item.
  const adaptiveVariants = new Map(); // opaque variant token → lazy Emby HLS session
  const adaptiveCurrent = new Map();  // viewer key → currently selected variant token
  const adaptiveSwitches = new Map(); // viewer key → serialized variant-session restart
  const started = new Map(); // `${viewer}|${item}` → { at, paused }：上次上报的时间和暂停状态

  function rememberAdaptiveVariant(token, value) {
    adaptiveVariants.delete(token);
    adaptiveVariants.set(token, value);
    while (adaptiveVariants.size > MAX_ADAPTIVE_VARIANTS) adaptiveVariants.delete(adaptiveVariants.keys().next().value);
  }

  function notePlay(v, id, method, playSessionId, fmp4 = false, planned = null) {
    boundedSet(plays, `${v.key}|${id}`, { method, playSessionId, fmp4, planned, at: Date.now() });
  }
  function recentPlay(v, id) {
    const p = plays.get(`${v.key}|${id}`);
    return p && Date.now() - p.at < PLAY_TTL_MS ? p : null;
  }
  // 直通用的 PlaySessionId：同一个访问者 + 条目在有效期内沿用（每个 Range 请求都是同一个），过期或结束后换新的。
  function directSessionId(v, id) {
    const p = recentPlay(v, id);
    if (p?.method === 'direct' && p.playSessionId) { p.at = Date.now(); return p.playSessionId; }
    const sid = `nweb${randomBytes(12).toString('hex')}`;
    notePlay(v, id, 'direct', sid);
    return sid;
  }

  // 播放要用的条目详情（MediaSources 等），按用户+条目缓存 10 分钟，避免每个 Range 请求都问一次 Emby。
  async function detail(v, id) {
    return media.browseCache.wrap(`item|${v.key}|${id}`, async () => {
      const it = await media.call(() => v.src.getItem(v.cred, id, { detail: true }), { viewer: v });
      if (!it) throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
      return it;
    }, ITEM_TTL);
  }

  function playbackUrls(prefix, item) {
    const info = mediaInfo(item);
    const directPlayable = isDirectPlayable(info);
    return {
      direct: `${prefix}/stream?mode=direct`,
      hls: `${prefix}/hls/master.m3u8`,
      directPlayable,
      // auto：能直通就直通，不能就 303 跳到 HLS。
      auto: `${prefix}/stream`,
    };
  }

  async function negotiate(c, v, id, prefix) {
    const item = await detail(v, id);
    if (!VIDEO_KINDS.includes(item.kind)) throw new MediaError(404, 'media_not_found', '这不是视频');
    const body = await c.req.json().catch(() => null);
    if (body?.adaptive !== undefined && typeof body.adaptive !== 'boolean') throw new MediaError(400, 'bad_request', 'adaptive 只能是 true 或 false');
    const plan = planPlayback(item, body);
    const deniedPart = await transcodePolicyDenial(media, v, plan);
    if (deniedPart) {
      throw new MediaError(403, 'transcode_forbidden', '这个 Emby 账号不允许转码，当前视频需要转码才能播放', undefined, { part: deniedPart });
    }
    const adaptive = body?.adaptive === true;
    let playbackInfo = plan.playbackInfo;
    let url = `${prefix}/stream?mode=direct${plan.retag ? '&retag=1' : ''}`;
    if (adaptive || plan.playbackInfo.mode !== 'direct') {
      const key = randomBytes(16).toString('hex');
      const entry = {
        key, viewer: v.key, id, plan, expires: Date.now() + ITEM_TTL,
        ...(adaptive ? { adaptive: { capabilities: body.capabilities, audio: body.audio, subtitle: body.subtitle, startSec: plan.startSec } } : {}),
      };
      boundedSet(plans, key, entry);
      // Validate the whole adaptive ladder before returning a URL. This is
      // policy-only work: no Emby PlaybackInfo/session is started until the
      // browser actually asks for one variant. A user without transcoding
      // permission therefore reaches the caller's existing direct fallback.
      if (adaptive) {
        try { await buildAdaptiveMaster(v, id, prefix, entry); } catch (err) { plans.delete(key); throw err; }
      }
      url = `${prefix}/hls/master.m3u8?plan=${key}${adaptive ? '&adaptive=1' : ''}`;
      // An adaptive master is deliberately HLS even when the original file is
      // directly playable. The individual orig variant may still be a remux;
      // this keeps the browser on one ABR contract without changing the normal
      // fast-network direct-play path.
      if (adaptive && playbackInfo.mode === 'direct') playbackInfo = { mode: 'remux', reason: 'quality-limit' };
    }
    const s = plan.externalSubtitle;
    const subtitleUrl = s ? `${prefix}/subtitles/${s.index}${s.styled ? '?format=ass' : ''}` : null;
    c.header('Cache-Control', 'private, no-store');
    // T-475：videoCopy／audioCopy 让客户端知道「视频是不是只换封装」——视频要重编码的（罕见编码）不交系统播放器，留给自带播放器直读原片。
    return c.json({ playbackInfo, url, startSec: plan.startSec, subtitleUrl, stateUrl: `${prefix}/playback/state`, videoCopy: plan.copyVideo, audioCopy: plan.copyAudio });
  }

  // GET …/playback/state（0.6.37）：这次播放实际走的路。直通是 NWeb 自己转发原文件，即为实情；
  // HLS 读 Emby 会话的转码信息：视频和音频都是复制 → remux，否则 transcode（原因取 Emby 的）。Emby 还没起转码 → playbackInfo:null。
  async function state(c, v, id) {
    c.header('Cache-Control', 'private, no-store');
    const p = recentPlay(v, id);
    if (!p) return c.json({ playbackInfo: null });
    if (p.method === 'direct') return c.json({ playbackInfo: { mode: 'direct', reason: 'compatible' }, source: 'nweb' });
    const st = typeof v.src.playbackState === 'function' ? await media.call(() => v.src.playbackState(v.cred, id), { viewer: v }).catch(() => null) : null;
    if (!st) return c.json({ playbackInfo: null });
    const mode = st.videoDirect && st.audioDirect ? 'remux' : 'transcode';
    return c.json({ playbackInfo: { mode, reason: actualReason(st, mode, p.planned) }, source: 'emby',
      video: { codec: st.videoCodec, copied: st.videoDirect }, audio: { codec: st.audioCodec, copied: st.audioDirect } });
  }

  function adaptiveQualityIds(info) {
    const h = Number(info?.h) || 0;
    return ['360', '480', '720', '1080'].filter((id) => !h || QUALITIES[id].height <= h).concat('orig');
  }

  function adaptiveResolution(info, quality) {
    const h = quality === 'orig' ? Number(info?.h) || 0 : QUALITIES[quality].height;
    const w = Number(info?.w) || 0;
    if (!h || !w || !info?.h) return null;
    return { width: Math.max(2, Math.round(w * h / info.h / 2) * 2), height: h };
  }

  function adaptiveBandwidth(info, quality) {
    const source = Number(info?.bitrate) || QUALITIES.orig.bitrate;
    const target = quality === 'orig' ? source : Math.min(source, QUALITIES[quality].bitrate);
    return Math.max(100_000, Math.round(target));
  }

  async function buildAdaptiveMaster(v, id, prefix, entry) {
    if (entry.adaptiveManifest) return entry.adaptiveManifest;
    if (entry.adaptiveBuilding) return entry.adaptiveBuilding;
    entry.adaptiveBuilding = (async () => {
      const item = await detail(v, id);
      const info = mediaInfo(item);
      const adaptive = entry.adaptive;
      const variants = [];
      for (const quality of adaptiveQualityIds(info)) {
        const body = {
          capabilities: adaptive.capabilities,
          quality,
          startSec: adaptive.startSec,
          ...(adaptive.audio !== undefined ? { audio: adaptive.audio } : {}),
          ...(adaptive.subtitle !== undefined ? { subtitle: adaptive.subtitle } : {}),
        };
        const plan = planPlayback(item, body);
        const deniedPart = await transcodePolicyDenial(media, v, plan);
        if (deniedPart) {
          throw new MediaError(403, 'transcode_forbidden', '这个 Emby 账号不允许转码，当前视频需要转码才能播放', undefined, { part: deniedPart });
        }
        const token = randomBytes(16).toString('hex');
        const resolution = adaptiveResolution(info, quality);
        const bitrate = adaptiveBandwidth(info, quality);
        rememberAdaptiveVariant(token, {
          token, planKey: entry.key, viewer: v.key, id, quality, plan,
          expires: Date.now() + ADAPTIVE_TTL_MS,
          session: null,
        });
        variants.push({ token, quality, bitrate, resolution });
      }
      const lines = ['#EXTM3U', '#EXT-X-VERSION:3', '#EXT-X-INDEPENDENT-SEGMENTS'];
      for (const itemVariant of variants) {
        const attrs = [`BANDWIDTH=${itemVariant.bitrate}`, `AVERAGE-BANDWIDTH=${Math.max(100_000, Math.round(itemVariant.bitrate * 0.8))}`];
        if (itemVariant.resolution) attrs.push(`RESOLUTION=${itemVariant.resolution.width}x${itemVariant.resolution.height}`);
        lines.push(`#EXT-X-STREAM-INF:${attrs.join(',')}`);
        lines.push(`${prefix}/hls/adaptive/${itemVariant.token}/index.m3u8`);
      }
      return { text: `${lines.join('\n')}\n`, variants };
    })();
    try {
      entry.adaptiveManifest = await entry.adaptiveBuilding;
      return entry.adaptiveManifest;
    } finally {
      entry.adaptiveBuilding = null;
    }
  }

  function adaptiveVariantPath(subPath) {
    const m = /^adaptive\/([A-Za-z0-9_-]{16,128})\/(.+)$/.exec(subPath);
    return m ? { token: m[1], rest: m[2] } : null;
  }

  async function ensureAdaptiveSession(v, id, variant, req) {
    const run = async () => {
      if (!plans.has(variant.planKey)) throw new MediaError(404, 'hls_session_ended', '这次播放已经结束，请重新开始播放');
      if (variant.session && adaptiveCurrent.get(v.key) === variant.token && media.hlsSessions.alive(variant.session.playSessionId)) return { session: variant.session, restarted: false };
      const started = await startHls(v, id, variant.plan.sourceId, variant.plan, variant.plan.maxBitrate, variant.plan.audioIndex, variant.plan.subtitleIndex, req);
      variant.session = { playSessionId: started.pb.playSessionId, target: started.target, plan: variant.plan };
      adaptiveCurrent.set(v.key, variant.token);
      return { session: variant.session, restarted: true };
    };
    const previous = adaptiveSwitches.get(v.key) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(run);
    adaptiveSwitches.set(v.key, task);
    try { return await task; } finally {
      if (adaptiveSwitches.get(v.key) === task) adaptiveSwitches.delete(v.key);
    }
  }

  async function adaptiveVariant(c, v, id, prefix, subPath) {
    const parsed = adaptiveVariantPath(subPath);
    if (!parsed || !isValidHlsPath(parsed.rest)) throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
    const variant = adaptiveVariants.get(parsed.token);
    if (!variant || variant.viewer !== v.key || variant.id !== id || variant.expires <= Date.now()) {
      if (variant?.expires <= Date.now()) adaptiveVariants.delete(parsed.token);
      throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
    }
    const planEntry = plans.get(variant.planKey);
    if (!planEntry || planEntry.viewer !== v.key || planEntry.id !== id || planEntry.expires <= Date.now()) {
      adaptiveVariants.delete(parsed.token);
      throw new MediaError(404, 'hls_session_ended', '这次播放计划已经结束，请重新开始播放');
    }
    planEntry.expires = Date.now() + ITEM_TTL;
    variant.expires = Date.now() + ADAPTIVE_TTL_MS;
    const req = requestInfo(c);
    if (parsed.rest === 'index.m3u8') {
      const opened = await ensureAdaptiveSession(v, id, variant, req);
      return fetchAdaptivePlaylist(v, id, opened.session, `${prefix}/hls/adaptive/${parsed.token}`, req);
    }
    const opened = await ensureAdaptiveSession(v, id, variant, req);
    const session = opened.session;
    if (opened.restarted) {
      // Emby only materializes the transcoder after its master/media playlist
      // is opened. Prime the restarted quality before serving a cached segment.
      await fetchAdaptivePlaylist(v, id, session, `${prefix}/hls/adaptive/${parsed.token}`, req);
    }
    // Always overwrite the browser's old PlaySessionId with the serialized
    // session chosen for this variant. This keeps old cached URLs matched to
    // the correct quality instead of filling a 360p URL with 2160p bytes.
    const search = new URL(c.req.url).searchParams;
    search.set('PlaySessionId', session.playSessionId);
    if (search.has('DeviceId')) search.set('DeviceId', v.cred.deviceId);
    const res = await media.call(() => v.src.fetchHls(v.cred, id, parsed.rest, search.toString(), req), { viewer: v });
    return proxyHls(res, { id, prefix: `${prefix}/hls/adaptive/${parsed.token}`, subPath: parsed.rest, playSessionId: session.playSessionId });
  }

  async function startHls(v, id, sourceId, plan, maxBitrate, audio, subtitle, req, maxHeight) {
    // One active HLS session per viewer is the existing safety policy. Keeping
    // this in one helper prevents adaptive variants from drifting from the
    // established normal-HLS parameter generation.
    await media.hlsSessions.begin(v);
    const pb = await media.call(() => v.src.playbackInfo(v.cred, id, {
      maxBitrate, audioIndex: audio, subtitleIndex: subtitle, mediaSourceId: sourceId, startSec: plan?.startSec, hlsPlan: plan,
    }), { viewer: v });
    notePlay(v, id, 'hls', pb.playSessionId ?? undefined, !!plan, plan?.playbackInfo);
    media.hlsSessions.note(v, id, pb.playSessionId);
    const source = pb.sources.find((s) => s.id === sourceId) ?? pb.sources[0] ?? null;
    let target = source?.transcoding && source.transcoding.itemId === id ? source.transcoding : null;
    if (!target) {
      const params = new URLSearchParams();
      if (source?.id ?? sourceId) params.set('MediaSourceId', source?.id ?? sourceId);
      params.set('DeviceId', v.cred.deviceId);
      if (pb.playSessionId) params.set('PlaySessionId', pb.playSessionId);
      params.set('VideoCodec', plan?.videoCodec ?? 'h264');
      params.set('AudioCodec', plan?.audioCodec ?? 'aac');
      params.set('MaxStreamingBitrate', String(maxBitrate));
      if (audio !== undefined) params.set('AudioStreamIndex', String(audio));
      if (subtitle !== undefined) params.set('SubtitleStreamIndex', String(subtitle));
      target = { sub: 'master.m3u8', search: params.toString() };
    }
    if (!isValidHlsPath(target.sub)) throw new MediaError(502, 'emby_error', 'Emby 返回的播放地址看不懂');
    if (plan) {
      const params = new URLSearchParams(target.search);
      const overrides = {
        SegmentContainer: plan.segmentContainer, VideoCodec: plan.videoCodec, AudioCodec: plan.audioCodec,
        AllowVideoStreamCopy: plan.copyVideo, AllowAudioStreamCopy: plan.copyAudio,
        StartTimeTicks: Math.round(plan.startSec * 10_000_000), MaxHeight: plan.maxHeight,
        // Only bitmap subtitles are sent to Emby for burn-in. ASS/SSA stays
        // external and is rendered by the page/native player.
        SubtitleStreamIndex: plan.subtitleIndex >= 0 ? plan.subtitleIndex : null,
        SubtitleMethod: plan.subtitleIndex >= 0 ? 'Encode' : null,
        AudioStreamIndex: plan.audioIndex, PlaySessionId: pb.playSessionId,
      };
      for (const [key, value] of Object.entries(overrides)) {
        for (const old of [...params.keys()]) if (old.toLowerCase() === key.toLowerCase()) params.delete(old);
        if (value != null) params.set(key, String(value));
      }
      target = { ...target, search: params.toString() };
    }
    else if (maxHeight) {
      // Quality switch without a plan: Emby only caps the bitrate, so a source already under the cap keeps its size. Cap the height too.
      const params = new URLSearchParams(target.search);
      params.set('MaxHeight', String(maxHeight));
      target = { ...target, search: params.toString() };
    }
    return { pb, target };
  }

  function nestedPlaylistTarget(id, parentSub, uri, baseSearch) {
    let url;
    try { url = new URL(uri, `http://relative.invalid/videos/${id}/${parentSub}`); } catch { return null; }
    const match = url.pathname.match(new RegExp(`/videos/${id}/(.+)$`, 'i'));
    if (!match || !isValidHlsPath(match[1])) return null;
    const params = new URLSearchParams(baseSearch);
    for (const [key, value] of new URLSearchParams(stripApiKey(url.search))) params.set(key, value);
    return { sub: match[1], search: params.toString() };
  }

  async function fetchAdaptivePlaylist(v, id, session, prefix, req) {
    let sub = session.target.sub;
    let search = session.target.search;
    for (let depth = 0; depth < 3; depth += 1) {
      const upstream = await media.call(() => v.src.fetchHls(v.cred, id, sub, search, req), { viewer: v });
      if (!upstream.ok) throw new MediaError(502, 'emby_error', 'Emby 播放列表不可用');
      const text = await upstream.text();
      const lines = text.split(/\r?\n/);
      const marker = lines.findIndex((line) => line.startsWith('#EXT-X-STREAM-INF:'));
      if (marker < 0) {
        const mediaPlaylist = new Response(text, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
        return proxyHls(mediaPlaylist, { id, prefix, subPath: sub, playSessionId: session.playSessionId, relocate: true });
      }
      const child = lines[marker + 1]?.trim();
      const next = child && nestedPlaylistTarget(id, sub, child, search);
      if (!next) throw new MediaError(502, 'emby_error', 'Emby 返回了无法解析的嵌套播放列表');
      sub = next.sub;
      search = next.search;
    }
    throw new MediaError(502, 'emby_error', 'Emby 返回了过深的嵌套播放列表');
  }

  // hev1 标签在文件里的位置：每个「访问者 + 条目 + 版本」只找一次（读文件头几个盒头和整个 moov），记 10 分钟。
  const retagOffsets = new Map();
  async function retagOffset(v, id, info, req) {
    const key = `${v.key}|${id}|${info.sourceId}`;
    const hit = retagOffsets.get(key);
    if (hit && Date.now() - hit.at < ITEM_TTL) return hit.tag;
    const read = async (start, length) => {
      const res = await media.call(() => v.src.fetchVideo(v.cred, id, { mediaSourceId: info.sourceId ?? undefined, playSessionId: directSessionId(v, id) },
        { signal: req.signal, headers: { range: `bytes=${start}-${start + length - 1}` } }), { viewer: v });
      return Buffer.from(await res.arrayBuffer());
    };
    const tag = await findTagOffset(read);
    boundedSet(retagOffsets, key, { tag, at: Date.now() });
    return tag;
  }

  // GET …/stream?mode=auto|direct
  async function stream(c, v, id, prefix) {
    const mode = c.req.query('mode') ?? 'auto';
    if (mode !== 'auto' && mode !== 'direct') throw new MediaError(400, 'bad_request', 'mode 只能是 auto 或 direct');
    const item = await detail(v, id);
    if (!['video', 'movie', 'episode'].includes(item.kind)) throw new MediaError(404, 'media_not_found', '这不是视频');
    const info = mediaInfo(item);
    if (mode === 'auto' && !isDirectPlayable(info)) return c.redirect(`${prefix}/hls/master.m3u8`, 303);
    const playSessionId = directSessionId(v, id);
    // 占一个「这个人的上游直通流」名额（满了会断掉他最早的那条，见 service.mjs STREAMS_PER_VIEWER）；浏览器断开或名额被收回都会断开 Emby 那边。
    const slot = media.streamSlot(v);
    const req = requestInfo(c);
    let res;
    try {
      res = await media.call(() => v.src.fetchVideo(v.cred, id, { mediaSourceId: info.sourceId ?? undefined, playSessionId }, { ...req, signal: AbortSignal.any([req.signal, slot.signal].filter(Boolean)) }), { viewer: v });
    } catch (err) {
      slot.done();
      throw err;
    }
    let source = res.body;
    // T-475：hev1/dvhe 的 MP4 直通时把样本描述改标成 hvc1/dvh1（见 hev1-retag.mjs），系统播放器才有画面。只在客户端明说 retag=1、且确实是这类文件时做。
    if (mode === 'direct' && c.req.query('retag') === '1' && ['hev1', 'dvhe'].includes(String(info.videoTag).toLowerCase()) && source) {
      const tag = await retagOffset(v, id, info, req).catch(() => null);
      if (tag) source = retagStream(source, contentRangeStart(res), tag);
    }
    const body = onStreamDone(source, slot.done);
    return proxyResponse(new Response(body, { status: res.status, headers: res.headers }), { cache: 'private, max-age=3600', contentType: videoType(res.headers.get('content-type'), info.container) });
  }

  // 播放列表（小文本）并发合并：fn(signal) 回 Response，读成文本后各请求方各拿一份。
  const coalesce = createCoalescer();
  async function sharedPlaylist(key, signal, fn) {
    const { status, headers, text } = await coalesce(key, signal, async (s) => {
      const r = await fn(s);
      return { status: r.status, headers: [...r.headers], text: await r.text() };
    });
    return new Response(text, { status, headers });
  }

  // GET …/hls/<subPath>
  async function hls(c, v, id, subPath, prefix) {
    if (!isValidHlsPath(subPath)) throw new MediaError(404, 'media_not_found', '找不到这个内容，或者你看不到它');
    const req = requestInfo(c);
    if (adaptiveVariantPath(subPath)) return adaptiveVariant(c, v, id, prefix, subPath);
    if (subPath === 'master.m3u8') {
      const planKey = c.req.query('plan');
      const entry = planKey === undefined ? null : plans.get(planKey);
      if (planKey !== undefined && (!entry || entry.viewer !== v.key || entry.id !== id || entry.expires <= Date.now())) {
        throw new MediaError(404, 'media_not_found', 'Playback plan expired or unavailable');
      }
      if (entry) entry.expires = Date.now() + ITEM_TTL;
      const plan = entry?.plan;
      if (entry?.adaptive && c.req.query('adaptive') === '1') {
        const manifest = await buildAdaptiveMaster(v, id, prefix, entry);
        c.header('Cache-Control', 'private, no-store');
        return new Response(manifest.text, {
          status: 200,
          headers: { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
        });
      }
      const qName = c.req.query('quality') ?? 'orig';
      const q = QUALITIES[qName];
      if (!plan && !Object.hasOwn(QUALITIES, qName)) throw new MediaError(400, 'bad_request', '清晰度只能是 orig、1080、720、480、360');
      const audio = plan ? plan.audioIndex : intParam(c.req.query('audio'), 'audio');
      const subtitle = plan ? plan.subtitleIndex : intParam(c.req.query('subtitle'), 'subtitle');
      const sourceId = plan ? plan.sourceId : mediaInfo(await detail(v, id)).sourceId ?? undefined;
      const maxBitrate = plan?.maxBitrate ?? q.bitrate;
      // 起播：同一人同一条目同样参数的并发请求（浏览器超时后重发）合并成一次——再发一次会结束上一个转码会话重新开始。
      const key = `${v.key}|${id}|${planKey ?? `${qName}|${audio}|${subtitle}`}|master`;
      return sharedPlaylist(key, req.signal, async (signal) => {
        const sreq = { ...req, signal };
        const { pb, target } = await startHls(v, id, sourceId, plan, maxBitrate, audio, subtitle, sreq, q?.height);
        const res = await media.call(() => v.src.fetchHls(v.cred, id, target.sub, target.search, sreq), { viewer: v });
        // T-475：纯文字字幕放进 HLS 当 WebVTT 轨（地址是 …/subtitles/<序号>?format=hls，同一份清理过的 vtt）。
        const st = plan?.embedSubtitle ? plan.externalSubtitle : null;
        const subtitleTrack = st ? { uri: `${prefix}/subtitles/${st.index}?format=hls&start=${plan.startSec}`, name: st.name || st.title || st.lang, lang: st.lang } : undefined;
        return proxyHls(res, { id, prefix: `${prefix}/hls`, subPath: target.sub, playSessionId: plan ? pb.playSessionId : null, relocate: true, subtitleTrack });
      });
    }
    const search = new URL(c.req.url).searchParams;
    // 已经停掉的会话：不转给 Emby（它会为这个会话重新起转码），直接 404，前端应重新取 master。
    if (!media.hlsSessions.alive(search.get('PlaySessionId'))) throw new MediaError(404, 'hls_session_ended', '这次播放已经结束，请重新开始播放');
    // 设备 ID 用 NWeb 给这个身份的那个，不用浏览器传来的。
    if (search.has('DeviceId')) search.set('DeviceId', v.cred.deviceId);
    const fetchOne = async (signal) => {
      const res = await media.call(() => v.src.fetchHls(v.cred, id, subPath, search.toString(), { ...req, signal }), { viewer: v });
      const p = recentPlay(v, id);
      return proxyHls(res, { id, prefix: `${prefix}/hls`, subPath, playSessionId: p?.fmp4 ? search.get('PlaySessionId') : null });
    };
    // 子播放列表很小，并发的同一份合并；分片是大流，不合并（浏览器取消会中止上游，排队中的取消直接出队）。
    if (subPath.endsWith('.m3u8')) return sharedPlaylist(`${v.key}|${id}|${subPath}|${search.toString()}`, req.signal, fetchOne);
    return fetchOne(req.signal);
  }

  // GET …/subtitles/:index（.vtt）；?format=ass（SB1）：带样式的字幕原样给（只对 ASS / SSA 轨道），网页用 libass 画
  async function subtitle(c, v, id, index, format = 'vtt', { tsmap = null, start = 0 } = {}) {
    if (format !== 'vtt' && format !== 'ass' && format !== 'hls') throw new MediaError(400, 'bad_request', '字幕格式只能是 vtt、ass 或 hls');
    const item = await detail(v, id);
    const info = mediaInfo(item);
    const s = info.subtitles.find((x) => x.index === index);
    if (!s || isBitmapSubtitle(s.codec?.toLowerCase())) throw new MediaError(404, 'media_not_found', '没有可外挂的字幕');
    if (format === 'ass' && !s.styled) throw new MediaError(404, 'media_not_found', '这条字幕没有样式版');
    // T-475：HLS 字幕轨的「播放列表」：整条字幕当一个分片（WebVTT 字幕很小），时长取片长。分片地址就是同序号的 vtt（相对地址，同样走登录）。
    if (format === 'hls') {
      if (s.styled) throw new MediaError(404, 'media_not_found', '带样式的字幕不放进 HLS');
      const dur = Math.max(1, Math.ceil(Number(info.durationSec) || 0) || 36000);
      const body = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${dur}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD',
        `#EXTINF:${dur}.000,`, `${index}?tsmap=${hlsTsmap(start)}`, '#EXT-X-ENDLIST', ''].join('\n');
      return new Response(body, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' } });
    }
    // WebVTT：Emby 转出来的文本可能带空行截断的字幕（见 webvtt.mjs），外壳 mpv 读到就整份丢掉；所以读进内存、清理好再给（字幕文件很小，上限 8 MB），不转 Range。
    if (format === 'vtt') {
      const req = { ...requestInfo(c), headers: {} };
      const res = await media.call(() => v.src.fetchSubtitle(v.cred, id, { mediaSourceId: info.sourceId ?? id, index, format }, req), { viewer: v });
      const raw = await res.text();
      if (raw.length > SUBTITLE_MAX_CHARS) throw new MediaError(502, 'emby_error', '字幕太大');
      // T-475：放进 HLS 的字幕片要带时间对照头（本地 0 秒＝媒体时间 0），否则 AVPlayer 把字幕整体错开 10 秒。
      const vtt = tsmap !== null ? cleanWebVtt(raw).replace(/^WEBVTT[^\n]*/, (h) => `${h}\nX-TIMESTAMP-MAP=MPEGTS:${tsmap},LOCAL:00:00:00.000`) : cleanWebVtt(raw);
      return new Response(vtt, { status: 200, headers: { 'content-type': 'text/vtt', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox" } });
    }
    const res = await media.call(() => v.src.fetchSubtitle(v.cred, id, { mediaSourceId: info.sourceId ?? id, index, format }, requestInfo(c)), { viewer: v });
    return proxyResponse(res, { cache: 'private, max-age=3600', contentType: 'text/x-ssa; charset=utf-8' });
  }

  // GET …/fonts/:index（SB1）：MKV 附件里的字幕字体。只放 mediaInfo 认成字体的附件；内容类型按附件的 MIME 归一。
  async function font(c, v, id, index) {
    const item = await detail(v, id);
    const info = mediaInfo(item);
    const f = info.fonts.find((x) => x.index === index);
    if (!f) throw new MediaError(404, 'media_not_found', '没有这个字体');
    const res = await media.call(() => v.src.fetchAttachment(v.cred, id, { mediaSourceId: info.sourceId ?? id, index }, requestInfo(c)), { viewer: v });
    return proxyResponse(res, { cache: 'private, max-age=86400', contentType: f.mime });
  }

  // POST …/progress：第一次（或隔了 30 分钟）先报「开始」，之后报进度；ended=true 报「结束」，走 HLS 的再请 Emby 停掉转码。
  // p 是 parseProgress 的结果。条目不是视频 → 404；其余任何失败（Emby 报错、连不上、令牌失效）都不抛，返回 {recorded:false}。
  async function report(v, id, p) {
    const key = `${v.key}|${id}`;
    let item;
    try {
      item = await detail(v, id);
    } catch (err) {
      if (err instanceof MediaError && err.status === 404) throw err;
      return failed('detail', err);
    }
    if (!VIDEO_KINDS.includes(item.kind)) throw new MediaError(404, 'media_not_found', '这不是视频');
    const info = mediaInfo(item);
    const recent = p.offline ? null : recentPlay(v, id);
    const playMethod = p.playMethod ?? recent?.method ?? (isDirectPlayable(info) ? 'direct' : 'hls');
    let playSessionId = p.playSessionId ?? (recent?.method === playMethod ? recent.playSessionId : undefined);
    if (!p.offline && !playSessionId && playMethod === 'direct') playSessionId = directSessionId(v, id);
    const args = {
      positionSec: p.positionSec, paused: p.paused, mediaSourceId: p.mediaSourceId ?? info.sourceId ?? id, playSessionId, playMethod,
    };
    const now = Date.now();
    const prev = started.get(key);
    let event = 'start';
    try {
      if (p.offline) {
        if (p.playedAt > now + 5 * 60_000) p.playedAt = now;
        event = 'offline';
        await media.call(() => v.src.reportOffline(v.cred, id, { positionSec: p.positionSec,
          ended: p.ended, playedAt: p.playedAt ?? now }), { viewer: v });
        media.browseCache.delete(`item|${v.key}|${id}`);
        return { recorded: true };
      }
      if (!prev || now - prev.at > START_TTL_MS) {
        await media.call(() => v.src.reportPlayback(v.cred, id, { ...args, event: 'start' }), { viewer: v });
      }
      boundedSet(started, key, { at: now, paused: p.paused });
      if (p.ended) {
        event = 'stop';
        started.delete(key);
        plays.delete(key);
        await media.call(() => v.src.reportPlayback(v.cred, id, { ...args, event: 'stop' }), { viewer: v });
      } else {
        event = 'progress';
        const pauseEvent = prev && prev.paused !== p.paused ? (p.paused ? 'pause' : 'unpause') : undefined;
        await media.call(() => v.src.reportPlayback(v.cred, id, { ...args, event: 'progress', pauseEvent }), { viewer: v });
      }
    } catch (err) {
      return failed(event, err);
    } finally {
      if (!p.offline && p.ended && playMethod === 'hls') {
        if (!(await endSessions(v, id))) { try { await v.src.stopTranscoding(v.cred, { playSessionId }); } catch {} }
      }
    }
    media.browseCache.delete(`item|${v.key}|${id}`);
    return { recorded: true };
  }

  // 只记事件和错误码：不记令牌、条目 ID、Emby 的原始报错。
  function failed(event, err) {
    const code = err instanceof MediaError ? err.code : 'internal';
    log(`[media] 播放上报失败（不影响播放）：event=${event} code=${code}`);
    return { recorded: false };
  }

  async function endSessions(v, id) {
    // A cached ABR URL may legitimately reopen a rendition while watching,
    // but a delayed fragment after closing the player must never restart it.
    for (const [key, entry] of plans) {
      if (entry.adaptive && entry.viewer === v.key && entry.id === id) plans.delete(key);
    }
    await adaptiveSwitches.get(v.key)?.catch(() => {});
    const active = adaptiveVariants.get(adaptiveCurrent.get(v.key));
    if (active?.id === id) adaptiveCurrent.delete(v.key);
    return media.hlsSessions.end(v, id);
  }

  // DELETE …/hls：看的人离开了（翻走、关掉查看器）。停掉他在这个条目上的转码；没有在跑的也回 200。
  async function leave(c, v, id) {
    const stopped = await endSessions(v, id);
    return c.json({ stopped });
  }

  return { detail, playbackUrls, negotiate, state, stream, hls, subtitle, font, report, leave };
}

// T-475：Emby 的 fMP4 HLS 把媒体时间轴放在「10 秒」起（实测：字幕本地 0 秒要对到 MPEGTS 900000），从 startSec 处开始转的话整体前移 startSec。
// 字幕片的 X-TIMESTAMP-MAP 写这个值（90 kHz，33 位回绕），AVPlayer 才能把字幕对准画面。
export function hlsTsmap(startSec) {
  const s = Number.isFinite(Number(startSec)) ? Number(startSec) : 0;
  return ((Math.round((10 - s) * 90000) % 2 ** 33) + 2 ** 33) % 2 ** 33;
}

// 直通流的 Content-Type（0.6.29 videofix）：Emby 给的是 video/* 就照用；没给或给了 application/octet-stream 时按容器补上。
// 这个地址没有扩展名（…/stream?mode=direct），iOS 的播放器（WKWebView 里的 <video> 和原生 AVPlayer）只能靠 Content-Type 认格式；
// 以前退成 application/octet-stream + attachment，桌面 Chrome 会自己嗅探照样能放，iPhone 上放不了。
const CONTAINER_TYPES = { mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', mkv: 'video/x-matroska', webm: 'video/webm', ts: 'video/mp2t', avi: 'video/x-msvideo' };
export function videoType(upstream, container) {
  const t = (upstream ?? '').split(';')[0].trim().toLowerCase();
  if (/^video\/[a-z0-9.+-]+$/.test(t)) return t;
  for (const c of String(container ?? '').toLowerCase().split(',')) if (CONTAINER_TYPES[c.trim()]) return CONTAINER_TYPES[c.trim()];
  return 'video/mp4';
}

function intParam(text, name) {
  if (text === undefined || text === '') return undefined;
  const n = Number(text);
  if (!Number.isInteger(n) || n < 0 || n > 999) throw new MediaError(400, 'bad_request', `参数 ${name} 不对`);
  return n;
}

// Emby 的 TranscodeReasons → 页面的原因键（与 negotiation.mjs 的 reason 同一组）。和计划一致时沿用计划的原因。
export function actualReason(st, mode, planned) {
  if (planned?.mode === mode && planned.reason) return planned.reason;
  if (mode === 'remux') return 'container';
  const r = st.reasons.join(',');
  if (!st.videoDirect) {
    if (/Subtitle/i.test(r)) return 'subtitle-burn';
    if (/Bitrate|Resolution|Width|Height/i.test(r)) return 'quality-limit';
    if (/Video/i.test(r)) return 'video-codec';
    return planned?.reason && planned.reason !== 'compatible' && planned.reason !== 'container' ? planned.reason : 'video-codec';
  }
  return 'audio-codec';
}
