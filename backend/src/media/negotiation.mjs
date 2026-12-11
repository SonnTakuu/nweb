import { MediaError } from './service.mjs';
import { mediaInfo, QUALITIES } from './http.mjs';

const H264 = ['h264', 'avc', 'avc1'];
const HEVC = ['hevc', 'h265', 'hvc1', 'hev1'];
const DIRECT = ['mp4', 'm4v', 'mov'];
const HLS_AUDIO = ['aac', 'ac3', 'eac3', 'mp3'];
// Emby 4.10.2 fMP4 HLS: a transcode that starts mid-file (seek or quality
// switch) restarts ffmpeg on every following segment and each segment starts
// at time 0, so the player stalls. MPEG-TS segments continue in one job.
// HEVC/AV1 copy still needs fMP4; AC-3 in TS is not in the light hls.js build.
const TS_AUDIO = ['aac', 'mp3'];
const AUDIO_ALIASES = new Map([['ac-3', 'ac3'], ['ec-3', 'eac3'], ['mp4a', 'aac'], ['dca', 'dts']]);
const audioCodec = (codec) => AUDIO_ALIASES.get(codec) ?? codec;
export const isBitmapSubtitle = (codec) => ['pgs', 'pgssub', 'hdmv_pgs_subtitle', 'dvd_subtitle', 'dvdsub', 'dvb_subtitle', 'dvbsub'].includes(codec);

export function planPlayback(item, body) {
  const caps = body?.capabilities;
  if (!caps || ['hevc', 'hevc10', 'av1'].some((k) => typeof caps[k] !== 'boolean') ||
    !Array.isArray(caps.audio) || caps.audio.length > 32 || caps.audio.some((a) => typeof a !== 'string' || !/^[a-z0-9._-]{1,32}$/i.test(a))) {
    throw new MediaError(400, 'bad_request', 'Invalid playback capabilities');
  }
  const { audio, subtitle, quality = 'orig', startSec = 0, embedSubtitle, retag } = body;
  if (retag !== undefined && typeof retag !== 'boolean') throw new MediaError(400, 'bad_request', 'retag 只能是 true 或 false');
  if (embedSubtitle !== undefined && typeof embedSubtitle !== 'boolean') throw new MediaError(400, 'bad_request', 'embedSubtitle 只能是 true 或 false');
  if (typeof quality !== 'string' || !Object.hasOwn(QUALITIES, quality) || !Number.isFinite(startSec) || startSec < 0 || startSec > 1e6) {
    throw new MediaError(400, 'bad_request', 'Invalid playback quality or startSec');
  }
  const info = mediaInfo(item);
  const track = (list, index, name) => {
    if (index === undefined) return undefined;
    const selected = Number.isInteger(index) && index >= 0 && list.find((s) => s.index === index);
    if (!selected) throw new MediaError(400, 'bad_request', `Invalid ${name} track`);
    return selected;
  };
  const selectedAudio = track(info.audio, audio, 'audio');
  const selectedSubtitle = track(info.subtitles, subtitle, 'subtitle');
  const burn = isBitmapSubtitle(selectedSubtitle?.codec?.toLowerCase());
  const originalVideo = info.videoCodec?.toLowerCase();
  const originalAudio = audioCodec((selectedAudio?.codec ?? info.audioCodec)?.toLowerCase());
  const audioSupported = !info.audio.length || caps.audio.some((a) => audioCodec(a.toLowerCase()) === originalAudio);
  const depth = info.videoBitDepth;
  // Don't assume unknown HEVC is 8-bit. Emby can supply either BitDepth or Profile.
  // 杜比视界 Profile 5 没有兼容层，只能让 Emby 转码并色调映射；其余杜比视界（8.x 等）带 HDR10 兼容层，复制视频流就是 HDR10。
  const supportedVideo = H264.includes(originalVideo) ? 'h264'
    : HEVC.includes(originalVideo) && !info.dvNoBase && (depth === 8 ? caps.hevc || caps.hevc10 : (depth == null || depth === 10) && caps.hevc10) ? 'hevc'
      : ['av1', 'av01'].includes(originalVideo) && caps.av1 ? 'av1' : null;
  const directContainer = info.container?.toLowerCase().split(',').some((c) => DIRECT.includes(c.trim()));
  const defaultAudio = info.audio.find((a) => a.isDefault) ?? info.audio[0];
  const switchAudio = selectedAudio && selectedAudio !== defaultAudio;
  const lowerQuality = quality !== 'orig';
  const copyVideo = !!supportedVideo && !burn && !lowerQuality;
  const copyAudio = audioSupported && (!info.audio.length || HLS_AUDIO.includes(originalAudio));
  // MP4 里的 HEVC 样本标成 hev1/dvhe 时，AVPlayer 有声无画（外壳会退到 mpv，颜色就不对）；走 HLS 复制视频流，Emby 会改标成 hvc1。
  const inBandTag = supportedVideo === 'hevc' && ['hev1', 'dvhe'].includes(info.videoTag?.toLowerCase());
  // T-475：选了纯文字字幕且要交系统播放器时，字幕要作为 WebVTT 轨放进 HLS（AVPlayer 只认流里的字幕），所以这次一律走 HLS，不直通。
  const embed = embedSubtitle === true && !!selectedSubtitle && !burn && !selectedSubtitle.styled;
  // T-475：原生外壳（retag=true）要的 hev1 MP4 不走 Emby 的 HLS（它的分片系统播放器不认），仍直通，由 NWeb 在转发时把 hev1 改标成 hvc1。
  const retagDirect = retag === true && inBandTag && copyVideo && audioSupported && directContainer && !switchAudio && !embed;
  const direct = copyVideo && audioSupported && directContainer && !switchAudio && (!inBandTag || retagDirect) && !embed;
  const mode = direct ? 'direct' : copyVideo && copyAudio ? 'remux' : 'transcode';
  const reason = direct ? 'compatible' : burn ? 'subtitle-burn' : lowerQuality ? 'quality-limit'
    : !copyVideo ? 'video-codec' : !copyAudio ? 'audio-codec' : switchAudio ? 'audio-track' : 'container';
  const videoOut = copyVideo ? supportedVideo : 'h264';
  const audioOut = copyAudio && originalAudio || 'aac';
  return {
    // 字幕放进 HLS 时从头转（字幕片的时间对照按「从 0 开始」写，见 playback.mjs hlsTsmap）；客户端自己 seek 到续播位置。
    playbackInfo: { mode, reason }, startSec: embed ? 0 : startSec, sourceId: info.sourceId ?? undefined,
    maxBitrate: QUALITIES[quality].bitrate, maxHeight: QUALITIES[quality].height,
    audioIndex: selectedAudio?.index, subtitleIndex: burn ? selectedSubtitle.index : -1,
    externalSubtitle: selectedSubtitle && !burn ? selectedSubtitle : null, embedSubtitle: embed,
    copyVideo, copyAudio, retag: retagDirect, videoCodec: videoOut, audioCodec: audioOut,
    segmentContainer: videoOut === 'h264' && TS_AUDIO.includes(audioOut) ? 'ts' : 'mp4',
  };
}
