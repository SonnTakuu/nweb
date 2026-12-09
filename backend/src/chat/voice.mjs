// 语音条：格式判定、时长与波形的合理性校验、内置的静音文件（纯函数）。服务端不解码、不转码音频（05-聊天.md §5）。
//
// 接受浏览器 MediaRecorder 的常见输出（以文件头嗅探为准，浏览器给的 Content-Type 只作参考）：
//   audio/webm（EBML 头；Chrome / Edge / Firefox 的默认，Opus）
//   audio/mp4 （ISO BMFF ftyp；Safari 的默认，AAC；Chrome 126+ 也能录）
//   audio/ogg （OggS；Firefox 可选，Opus）
// MediaRecorder 录出来的 webm / mp4 常常没有时长信息（或时长字段是 0），所以时长由客户端随消息上报（录音时自己计时），服务端只做合理性校验。

export const VOICE_MIMES = Object.freeze(['audio/mp4', 'audio/webm', 'audio/ogg']);
export const MAX_VOICE_SEC = 300;
export const MIN_VOICE_MS = 300;
export const MAX_VOICE_BYTES = 8 * 1024 * 1024;
// 码率的合理范围：上报的时长和文件大小要对得上（防止 2 秒的文件说成 5 分钟、或 5 MB 的文件说成 1 秒）。
// 下限 100 B/s（≈0.8 kbit/s，Opus 静音段 DTX 也在这之上）；上限 64 KB/s（≈512 kbit/s，AAC 256k 立体声也在这之下）。
export const MIN_BYTES_PER_SEC = 100;
export const MAX_BYTES_PER_SEC = 64 * 1024;
export const WAVEFORM_MAX = 128;

const ascii = (b, off, s) => b.length >= off + s.length && [...s].every((ch, i) => b[off + i] === ch.charCodeAt(0));

// 语音文件的类型：只认上面三种容器，外加 WAV（一条录音分几段录时，网页把各段解码后拼成一个 PCM 文件，T-158；VOICE_MIMES 仍只列录音机直接产出的三种）。认不出 → null。
// 不检查容器里只有音轨（不解码）；webm / mp4 里即使带了视频轨，前端也只用 <audio> 播放。
export function sniffVoice(b) {
  if (!b || b.length < 12) return null;
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) {
    const head = Buffer.from(b.subarray(0, 64)).toString('latin1');
    return head.includes('webm') ? 'audio/webm' : null;
  }
  if (ascii(b, 4, 'ftyp')) {
    const brand = String.fromCharCode(...b.subarray(8, 12));
    // HEIF / AVIF 之类的图片容器也是 ftyp，排除掉。
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1', 'heim', 'heis', 'avif', 'avis'].includes(brand)) return null;
    return 'audio/mp4';
  }
  if (ascii(b, 0, 'OggS')) return 'audio/ogg';
  if (ascii(b, 0, 'RIFF') && ascii(b, 8, 'WAVE')) return 'audio/wav';
  return null;
}

// 客户端上报的时长与波形。返回 { durationMs, waveform } 或抛出 { code }（由调用方转成 400）。
export function checkVoiceMeta({ durationMs, waveform }, size) {
  if (!Number.isInteger(durationMs) || durationMs < MIN_VOICE_MS || durationMs > MAX_VOICE_SEC * 1000 + 999) return { error: 'bad_voice_duration' };
  const sec = durationMs / 1000;
  if (size < sec * MIN_BYTES_PER_SEC || size > Math.max(1, sec) * MAX_BYTES_PER_SEC) return { error: 'bad_voice_duration' };
  let wf = null;
  if (waveform !== undefined && waveform !== null) {
    if (!Array.isArray(waveform) || waveform.length === 0 || waveform.length > WAVEFORM_MAX || !waveform.every((x) => Number.isInteger(x) && x >= 0 && x <= 255)) {
      return { error: 'bad_waveform' };
    }
    wf = waveform;
  }
  return { durationMs, waveform: wf };
}

// 内置的极短静音（16 kHz、8 位单声道 PCM 的 WAV，全部浏览器都能播），给 echo 助手的「语音回复」用。
export function silentWav(ms = 600) {
  const rate = 16000;
  const n = Math.round((rate * ms) / 1000);
  const b = Buffer.alloc(44 + n, 0x80); // 8 位 PCM 的静音是 0x80
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + n, 4);
  b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); // PCM
  b.writeUInt16LE(1, 22); // 单声道
  b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28); // byte rate
  b.writeUInt16LE(1, 32); // block align
  b.writeUInt16LE(8, 34); // bits
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(n, 40);
  return { bytes: new Uint8Array(b), mime: 'audio/wav', durationMs: ms };
}

// 助手 / TTS 返回的语音：除了上面的录音格式，再收 audio/mpeg（服务端生成的常见格式）。
export function sniffGeneratedVoice(b) {
  const v = sniffVoice(b);
  if (v) return v;
  if (b && b.length >= 3 && (ascii(b, 0, 'ID3') || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2))) return 'audio/mpeg';
  return null;
}

export const VOICE_EXT = Object.freeze({ 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' });
