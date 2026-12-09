// ffmpeg / ffprobe：命令行的拼法（纯函数，可单测）和真正去执行的那一层（createFfmpeg）。
// 业务代码只认 createFfmpeg 返回的那几个方法；单测注入假的（同样的方法名），不需要机器上有 ffmpeg。
//
// 重新编码的参数来自一台 Intel 12 代酷睿（Quick Sync）机器上的实测：Quick Sync，HEVC Main10，veryfast，低功耗（VDENC），
// 无重排 B 帧，async_depth 8，全程留在显存里。4K HEVC 10-bit 60fps 两路同时每路约 82 fps。
// 参数是「在那台机器上跑通的做法」，不是对所有 FFmpeg 版本和硬件的保证；那次实测只覆盖「HEVC 10-bit 视频、无音轨」这一种输入；下面对别的输入（H.264、其他编码、带音轨、HDR）的处理是按 ffmpeg 文档定的
// 合理默认，【未在真机上验证】，所以任何一次硬件编码失败都会自动退回「直接截取」（不重新编码），并记日志。

import { spawn } from 'node:child_process';

// ---- 纯函数：从 ffprobe 的 JSON 里取要用的东西 ----
const numOr = (v, d = null) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
function rate(text) {
  const m = /^(\d+)\/(\d+)$/.exec(String(text ?? ''));
  if (!m || Number(m[2]) === 0) return null;
  const v = Number(m[1]) / Number(m[2]);
  return v > 0 && v < 1000 ? v : null;
}

export function parseProbe(json) {
  const streams = Array.isArray(json?.streams) ? json.streams : [];
  const v = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1) ?? null;
  const fmt = json?.format ?? {};
  const pix = String(v?.pix_fmt ?? '');
  const bitDepth = numOr(v?.bits_per_raw_sample) || (/(10le|10be|p010)/.test(pix) ? 10 : /(12le|12be)/.test(pix) ? 12 : 8);
  return {
    durationSec: numOr(fmt.duration) ?? numOr(v?.duration),
    bitrate: numOr(fmt.bit_rate),
    formatName: String(fmt.format_name ?? ''),
    video: v ? {
      codec: String(v.codec_name ?? ''), codecTag: String(v.codec_tag_string ?? ''), w: numOr(v.width), h: numOr(v.height), fps: rate(v.avg_frame_rate) ?? rate(v.r_frame_rate),
      pixFmt: pix, bitDepth, bitrate: numOr(v.bit_rate),
      colorTransfer: v.color_transfer ?? null, colorPrimaries: v.color_primaries ?? null, colorSpace: v.color_space ?? null,
    } : null,
    audio: streams.filter((s) => s.codec_type === 'audio').map((s) => ({ codec: String(s.codec_name ?? ''), channels: numOr(s.channels, 2) })),
  };
}

// ---- 纯函数：决定怎么截 ----
// Quick Sync 有硬件解码器的编码；别的走软件解码再上传到显存。
const QSV_DECODERS = { h264: 'h264_qsv', hevc: 'hevc_qsv', vp9: 'vp9_qsv', av1: 'av1_qsv', mpeg2video: 'mpeg2_qsv', vc1: 'vc1_qsv' };
// 能原样放进 mp4 的音频；别的转成 AAC。
const MP4_AUDIO = new Set(['aac', 'ac3', 'eac3', 'mp3', 'alac']);
const UNSET = new Set([null, undefined, '', 'unknown', 'reserved']);

// 目标码率：跟原片的视频码率走（不知道就按分辨率给），夹在 1–60 Mbps。
export function targetBitrate(probe) {
  const v = probe.video ?? {};
  const known = v.bitrate ?? (probe.bitrate ? probe.bitrate * 0.95 : null);
  const px = (v.w ?? 1920) * (v.h ?? 1080);
  const byRes = px >= 3840 * 2160 * 0.9 ? 30e6 : px >= 2560 * 1440 * 0.9 ? 16e6 : px >= 1920 * 1080 * 0.9 ? 10e6 : px >= 1280 * 720 * 0.9 ? 5e6 : 2.5e6;
  return Math.round(Math.min(60e6, Math.max(1e6, known ?? byRes)));
}

// clipCodec：auto = 10-bit 或 HEVC 的原片出 HEVC，其余出 H.264；hevc / h264 = 强制。
export function planEncode(probe, { clipCodec = 'auto' } = {}) {
  const v = probe.video;
  if (!v) return null;
  const tenBit = v.bitDepth >= 10;
  const codec = clipCodec === 'auto' ? (tenBit || v.codec === 'hevc' ? 'hevc' : 'h264') : clipCodec;
  // H.264 只出 8-bit：10-bit 原片强制 h264 时用硬件转成 nv12（不做 HDR 色调映射）。
  const outTenBit = codec === 'hevc' && tenBit;
  return {
    codec, outTenBit, decoder: QSV_DECODERS[v.codec] ?? null, convertTo8bit: codec === 'h264' && tenBit,
    bitrate: targetBitrate(probe), gop: Math.max(24, Math.round((v.fps ?? 30) * 2)),
    audio: probe.audio.map((a) => (MP4_AUDIO.has(a.codec) ? { copy: true } : { copy: false, bitrate: Math.min(6, Math.max(1, a.channels || 2)) * 64000 })),
    color: outTenBit ? { trc: v.colorTransfer, primaries: v.colorPrimaries, space: v.colorSpace } : null,
  };
}

const sec = (n) => (Math.round(n * 1000) / 1000).toFixed(3);

// 硬件重新编码（切口精确到帧）。-ss 放在 -i 前：重新编码时 ffmpeg 会解码到精确的那一帧再开始输出。
export function buildEncodeArgs({ input, output, startSec, durationSec, plan, device = '/dev/dri/renderD128' }) {
  const a = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats',
    '-init_hw_device', `vaapi=va:${device}`, '-init_hw_device', 'qsv=qs@va'];
  if (plan.decoder) a.push('-hwaccel', 'qsv', '-hwaccel_device', 'qs', '-hwaccel_output_format', 'qsv', '-c:v', plan.decoder);
  else a.push('-filter_hw_device', 'qs');
  a.push('-ss', sec(startSec), '-i', input, '-t', sec(durationSec), '-map', '0:v:0', '-map', '0:a?');
  const vf = [];
  if (!plan.decoder) vf.push(`format=${plan.outTenBit ? 'p010le' : 'nv12'}`, 'hwupload=extra_hw_frames=64');
  else if (plan.convertTo8bit) vf.push('vpp_qsv=format=nv12');
  if (vf.length) a.push('-vf', vf.join(','));
  if (plan.codec === 'hevc') a.push('-c:v', 'hevc_qsv', '-profile:v', plan.outTenBit ? 'main10' : 'main', '-tag:v', 'hvc1');
  else a.push('-c:v', 'h264_qsv', '-profile:v', 'high');
  const br = String(plan.bitrate);
  a.push('-b:v', br, '-maxrate', br, '-bufsize', br, '-g', String(plan.gop), '-preset', 'veryfast', '-low_power', '1', '-bf', '0',
    '-extbrc', '0', '-look_ahead_depth', '0', '-async_depth', '8');
  if (plan.color) {
    if (!UNSET.has(plan.color.primaries)) a.push('-color_primaries', plan.color.primaries);
    if (!UNSET.has(plan.color.trc)) a.push('-color_trc', plan.color.trc);
    if (!UNSET.has(plan.color.space)) a.push('-colorspace', plan.color.space);
  }
  plan.audio.forEach((au, i) => { if (au.copy) a.push(`-c:a:${i}`, 'copy'); else a.push(`-c:a:${i}`, 'aac', `-b:a:${i}`, String(au.bitrate)); });
  a.push('-sn', '-dn', '-map_metadata', '-1', '-movflags', '+faststart', '-f', 'mp4', '-y', output);
  return a;
}

// 直接截取（不重新编码）：起点落在请求点之前最近的关键帧上。容器跟原片（扩展名由调用方定）。
export function buildCopyArgs({ input, output, startSec, durationSec }) {
  return ['-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats',
    '-ss', sec(startSec), '-i', input, '-t', sec(durationSec), '-map', '0:v:0', '-map', '0:a?', '-c', 'copy', '-sn', '-dn',
    '-avoid_negative_ts', 'make_zero', '-y', output];
}

// Full-file MP4 export. Stream indices are absolute input stream indices.
export function buildOfflineArgs({ input, output, mode, audio, subtitles = [], quality = 'orig', maxBytes, videoCodec, transcodeAudio = false, device = '/dev/dri/renderD128' }) {
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats'];
  if (mode === 'transcode') {
    args.push('-init_hw_device', `vaapi=va:${device}`, '-init_hw_device', 'qsv=qs@va', '-filter_hw_device', 'qs');
  }
  args.push('-i', input);
  for (const sub of subtitles) if (sub.path) args.push('-i', sub.path);
  args.push('-map', '0:v:0', '-map', audio == null ? '0:a:0?' : `0:${audio}`);
  let external = 0;
  for (const sub of subtitles) {
    args.push('-map', sub.path ? `${++external}:s:0` : `0:${sub.index}`);
  }
  if (mode === 'remux') {
    if (transcodeAudio) args.push('-c:v', 'copy', '-c:a', 'aac');
    else args.push('-c', 'copy');
    if (videoCodec === 'hevc') args.push('-tag:v', 'hvc1');
  }
  else {
    const height = { '1080': 1080, '720': 720, '480': 480 }[quality];
    const filters = [];
    filters.push(`scale=-2:'trunc(${height ? `min(${height},ih)` : 'ih'}/2)*2'`);
    filters.push('format=nv12', 'hwupload=extra_hw_frames=64');
    const bitrate = { '1080': 8000000, '720': 4000000, '480': 2000000 }[quality] ?? 12000000;
    args.push('-vf', filters.join(','), '-c:v', 'h264_qsv', '-c:a', 'aac', '-b:a', '192k',
      '-b:v', String(bitrate), '-maxrate', String(bitrate), '-bufsize', String(bitrate),
      '-preset', 'veryfast', '-low_power', '1', '-bf', '0', '-extbrc', '0', '-look_ahead_depth', '0', '-async_depth', '8');
  }
  if (subtitles.length) args.push('-c:s', 'mov_text');
  if (maxBytes) args.push('-fs', String(maxBytes));
  args.push('-map_metadata', '-1');
  args.push('-movflags', '+faststart', '-f', 'mp4', '-y', output);
  return args;
}

// 取一帧 JPEG 到标准输出。width = 0 表示原始分辨率。
export function buildFrameArgs({ input, atSec, width = 0 }) {
  const a = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', sec(Math.max(0, atSec)), '-i', input, '-frames:v', '1', '-an', '-sn'];
  if (width > 0) a.push('-vf', `scale=${width}:-2`);
  a.push('-q:v', '2', '-f', 'image2pipe', '-c:v', 'mjpeg', 'pipe:1');
  return a;
}

// 吸附分析：一遍解码同时找全黑段、全白段（取反后再找全黑）、场景突变。滤镜在图里的序号是固定的，日志靠它区分。
//   0 split  1 blackdetect（黑）  2 negate  3 blackdetect（白）  4 select（场景突变）  5 showinfo
export const SNAP_FILTER = "scale=192:-2:flags=fast_bilinear,split=3[a][b][c];[a]blackdetect=d=0.03:pic_th=0.98:pix_th=0.10[x];[b]negate,blackdetect=d=0.03:pic_th=0.98:pix_th=0.10[y];[c]select='gt(scene,0.4)',showinfo[z]";
export function buildSnapArgs({ input, fromSec, durationSec }) {
  // 解码提速（12-01）：跳过环路滤波、快速解码、多线程；画面先缩到 192 宽再分析。只看切点，不需要画质。
  return ['-hide_banner', '-nostdin', '-loglevel', 'info', '-threads', '0', '-skip_loop_filter', 'all', '-flags2', 'fast', '-ss', sec(Math.max(0, fromSec)), '-i', input, '-t', sec(durationSec), '-an', '-sn',
    '-filter_complex', SNAP_FILTER, '-map', '[x]', '-f', 'null', '-', '-map', '[y]', '-f', 'null', '-', '-map', '[z]', '-f', 'null', '-'];
}

// 把上面那条命令的日志读成 { black: [{start,end}], white: [{start,end}], scenes: [t] }（秒，已加回 offsetSec）。
export function parseSnapLog(text, offsetSec = 0) {
  const out = { black: [], white: [], scenes: [] };
  const at = (t) => Math.round((Number(t) + offsetSec) * 1000) / 1000;
  for (const line of String(text).split(/\r?\n/)) {
    let m;
    if ((m = /Parsed_blackdetect_(\d+).*black_start:([\d.]+)\s+black_end:([\d.]+)/.exec(line))) {
      (m[1] === '1' ? out.black : out.white).push({ start: at(m[2]), end: at(m[3]) });
    } else if ((m = /Parsed_showinfo_\d+.*pts_time:([\d.]+)/.exec(line))) {
      out.scenes.push(at(m[1]));
    }
  }
  return out;
}

// 在 analysis 里给一个标记挑切点。role：'start'（起点）| 'end'（止点）。黑 / 白场优先，取段的中点；场景突变：起点用新镜头第一帧，止点用它的前一帧。
export function chooseSnap(analysis, requestedSec, { windowSec = 3, role = 'start', fps = 30 } = {}) {
  const near = (t) => Math.abs(t - requestedSec) <= windowSec + 1e-6;
  const cands = [];
  for (const [reason, list] of [['black', analysis.black], ['white', analysis.white]]) {
    for (const seg of list ?? []) { const mid = (seg.start + seg.end) / 2; if (near(mid)) cands.push({ t: mid, reason, rank: 0 }); }
  }
  for (const t of analysis.scenes ?? []) {
    const at = role === 'end' ? Math.max(0, t - 1 / (fps || 30)) : t;
    if (near(at)) cands.push({ t: at, reason: 'scene', rank: 1 });
  }
  if (cands.length === 0) return { requestedSec, snappedSec: null, reason: null };
  cands.sort((a, b) => a.rank - b.rank || Math.abs(a.t - requestedSec) - Math.abs(b.t - requestedSec));
  return { requestedSec, snappedSec: Math.round(cands[0].t * 1000) / 1000, reason: cands[0].reason };
}

// 声音起止（T-344 第 2 版）：只读音轨（-vn），静音检测。静音结束＝声音（音乐、对白）开始；静音开始＝声音结束。没有音轨时返回空表。
export function buildSoundArgs({ input, fromSec, durationSec }) {
  return ['-hide_banner', '-nostdin', '-loglevel', 'info', '-threads', '0', '-ss', sec(Math.max(0, fromSec)), '-i', input, '-t', sec(durationSec), '-vn', '-sn',
    '-af', 'aresample=8000,silencedetect=n=-38dB:d=0.35', '-f', 'null', '-'];
}
export function parseSoundLog(text, offsetSec = 0, durationSec = Infinity) {
  const at = (t) => Math.round((Number(t) + offsetSec) * 1000) / 1000, out = [];
  let open = false;
  for (const line of String(text).split(/\r?\n/)) {
    let m;
    if ((m = /silence_start:\s*(-?[\d.]+)/.exec(line))) { open = true; const t = Math.max(0, Number(m[1])); if (t > 0.05) out.push({ t: at(t), kind: 'sound_end' }); }
    else if ((m = /silence_end:\s*(-?[\d.]+)/.exec(line))) { open = false; out.push({ t: at(Math.max(0, Number(m[1]))), kind: 'sound_start' }); }
  }
  return out;
}

// -progress pipe:1 的输出里取已经写出的时长（秒）。
export function progressSeconds(chunk) {
  let last = null;
  for (const m of String(chunk).matchAll(/out_time_(?:us|ms)=(\d+)/g)) last = Number(m[1]) / 1e6;
  return last;
}

// ---- 真正执行 ----
// ffmpegPath / ffprobePath：可执行文件（环境变量 NWEB_FFMPEG_PATH / NWEB_FFPROBE_PATH；不设 = 用 PATH 里的 ffmpeg / ffprobe）。
// device：Quick Sync 用的显卡设备（NWEB_VIDEO_HW_DEVICE，默认 /dev/dri/renderD128）。
export function createFfmpeg({ ffmpegPath = 'ffmpeg', ffprobePath = 'ffprobe', device = '/dev/dri/renderD128', log = () => {} } = {}) {
  let availability = null;

  function exec(bin, args, { signal, onStdout, collectStdout = false, timeoutMs } = {}) {
    return new Promise((resolve) => {
      let child;
      try { child = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] }); } catch { resolve({ code: -1, stdout: Buffer.alloc(0), stderr: '' }); return; }
      const out = [];
      let err = '';
      let timer = null;
      const kill = () => { try { child.kill('SIGKILL'); } catch {} };
      if (timeoutMs) timer = setTimeout(kill, timeoutMs);
      if (signal) { if (signal.aborted) kill(); else signal.addEventListener('abort', kill, { once: true }); }
      child.stdout.on('data', (d) => { if (collectStdout) out.push(d); onStdout?.(d); });
      child.stderr.on('data', (d) => { err = (err + d.toString('utf8')).slice(-200_000); });
      const done = (code) => { if (timer) clearTimeout(timer); signal?.removeEventListener?.('abort', kill); resolve({ code, stdout: Buffer.concat(out), stderr: err }); };
      child.on('error', () => done(-1));
      child.on('close', (code) => done(code ?? -1));
    });
  }

  return {
    device,
    // 机器上有没有 ffmpeg 和 ffprobe（只查一次）。
    async available() {
      if (availability === null) {
        const [a, b] = await Promise.all([exec(ffmpegPath, ['-version'], { timeoutMs: 5000 }), exec(ffprobePath, ['-version'], { timeoutMs: 5000 })]);
        availability = a.code === 0 && b.code === 0;
        if (!availability) log('[video] 没有找到 ffmpeg / ffprobe：截取、吸附、取帧不可用（见 11-视频功能-部署与运维要点.md）');
      }
      return availability;
    },
    async probe(path) {
      const r = await exec(ffprobePath, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', path], { collectStdout: true, timeoutMs: 30_000 });
      if (r.code !== 0) return null;
      try { return parseProbe(JSON.parse(r.stdout.toString('utf8'))); } catch { return null; }
    },
    // 请求点之前（含）最近的关键帧时间；查不到返回 null。
    async keyframeBefore(path, atSec) {
      const from = Math.max(0, atSec - 30);
      const r = await exec(ffprobePath, ['-v', 'error', '-select_streams', 'v:0', '-skip_frame', 'nokey', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0',
        '-read_intervals', `${sec(from)}%${sec(atSec + 0.001)}`, path], { collectStdout: true, timeoutMs: 30_000 });
      if (r.code !== 0) return null;
      const times = r.stdout.toString('utf8').split(/\s+/).map(Number).filter((t) => Number.isFinite(t) && t <= atSec + 0.001);
      return times.length ? Math.max(...times) : null;
    },
    // 截一段。mode：'encode'（plan 必给）| 'copy'。返回 { ok, detail }（detail 只进日志）。
    async cut({ mode, input, output, startSec, durationSec, plan, onProgress, signal }) {
      const args = mode === 'encode' ? buildEncodeArgs({ input, output, startSec, durationSec, plan, device }) : buildCopyArgs({ input, output, startSec, durationSec });
      const r = await exec(ffmpegPath, args, { signal, onStdout: (d) => { const t = progressSeconds(d); if (t !== null) onProgress?.(Math.min(1, t / durationSec)); } });
      return { ok: r.code === 0, detail: r.stderr.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 500) };
    },
    async offline({ durationSec, onProgress, signal, ...options }) {
      const inputProbe = options.mode === 'remux' ? await this.probe(options.input) : null;
      const args = buildOfflineArgs({ ...options, videoCodec: inputProbe?.video?.codec, device });
      const r = await exec(ffmpegPath, args, {
        signal,
        onStdout: (d) => {
          const t = progressSeconds(d);
          if (t !== null && durationSec > 0) onProgress?.(Math.min(1, t / durationSec));
        },
      });
      // -fs can terminate successfully with a truncated MP4. Never publish it.
      const probe = r.code === 0 && !signal?.aborted ? await this.probe(options.output) : null;
      if (r.code === 0 && !signal?.aborted) {
        if (!(durationSec > 0)) log('[video] offline input duration unavailable; cannot verify completeness');
        if (!(probe?.durationSec > 0)) log('[video] offline output duration unavailable; cannot verify completeness');
      }
      const complete = probe?.video && durationSec > 0 && probe.durationSec > 0 &&
        Math.abs(probe.durationSec - durationSec) <= Math.max(5, durationSec * 0.03);
      return { ok: r.code === 0 && Boolean(complete), detail: r.stderr.split('\n').filter(Boolean).slice(-3).join(' | ').slice(0, 500) };
    },
    async frame(path, atSec, { width = 0, signal } = {}) {
      const r = await exec(ffmpegPath, buildFrameArgs({ input: path, atSec, width }), { collectStdout: true, signal, timeoutMs: 20_000 });
      return r.code === 0 && r.stdout.length > 100 ? r.stdout : null;
    },
    async analyze(path, { fromSec, durationSec, signal, timeoutMs = 20_000 }) {
      const r = await exec(ffmpegPath, buildSnapArgs({ input: path, fromSec, durationSec }), { signal, timeoutMs });
      // 这一段里没有场景突变时，select 那一路一帧也没写出，ffmpeg 会以「Nothing was written into output file」退出码非 0；日志照样可读，不算失败（T-344）
      if (r.code !== 0 && !/Nothing was written into output file/.test(r.stderr)) return null;
      const out = parseSnapLog(r.stderr, Math.max(0, fromSec));
      // 声音另跑一遍（失败或没有音轨就当没有，不影响画面切点）
      const sr = await exec(ffmpegPath, buildSoundArgs({ input: path, fromSec, durationSec }), { signal, timeoutMs }).catch(() => null);
      out.sounds = sr && sr.code === 0 ? parseSoundLog(sr.stderr, Math.max(0, fromSec)) : [];
      return out;
    },
  };
}
