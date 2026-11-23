// 可插拔的桥：家庭助手（AssistantBridge）、语音转文字（STT）、文字转语音（TTS）。协议见 05-聊天.md §9。
// 助手：off、echo（开发用）、http（通用出站 HTTP）、channel；STT（0.6.2）：OpenAI 兼容的 /audio/transcriptions；TTS：通用出站 HTTP。
//
// AssistantBridge = { name, available, send(req, emit) → Promise<void> }
//   req  = { requestId, agent, user: {id, username, displayName, lang}, conversationId, message: {id, kind, text, voice, createdAt},
//            context: {card?, replyTo?, via: 'assistant'|'notify'}, callbackUrl, signal }
//          message.voice = { url（带签名、限时的下载地址）, mime, durationMs } | null
//   emit({ type: 'delta', text })                       可选：到目前为止的全文（流式；不落库，只走 SSE）
//   emit({ type: 'final', text, voice? })               最终回复；voice = { bytes, mime, durationMs, waveform? }
//   emit({ type: 'pending' })                           http 桥收到 202：回复稍后经回调接口 POST /api/chat/assistant/reply 送回
//   send 抛错 = 这次失败（service 负责重试之外的兜底：在会话里落一条「助手暂时没有回应」）。
// SttBridge = { name, available, transcribe({ bytes, mime }) → Promise<{ text, lang? }> }（0.6.2 起是 OpenAI 兼容接口，见下）
// TtsBridge = { name, available, synthesize({ text, lang, signal }) → Promise<{ bytes, mime, durationMs? }> }
//
// 日志：只记 requestId、状态码、耗时，不记消息内容、令牌、地址里的查询串。

import { randomBytes } from 'node:crypto';
import { silentWav } from './voice.mjs';
import { OutboundError } from '../outbound.mjs';
import { assistantName } from './config.mjs';

export class BridgeError extends Error {
  constructor(code, message, { retryable = false } = {}) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

const offBridge = (label) => Object.freeze({ name: 'off', available: false, async send() { throw new BridgeError('assistant_unavailable', `${label}没有开启`); } });

// ---- echo：开发用，不出网 ----
export function echoAssistant({ delayMs = 0 } = {}) {
  return {
    name: 'echo',
    available: true,
    async send(req, emit) {
      const m = req.message;
      const wait = () => (delayMs ? new Promise((r) => setTimeout(r, delayMs)) : Promise.resolve());
      if (m.kind === 'voice') {
        await wait();
        const sec = Math.round((m.voice?.durationMs ?? 0) / 100) / 10;
        emit({ type: 'final', text: `echo: voice ${sec}s${m.text ? ` · ${m.text}` : ''}`, voice: { ...silentWav(600), waveform: [8, 16, 8] } });
        return;
      }
      const text = m.kind === 'text' ? m.text : `[${m.kind}]`;
      emit({ type: 'delta', text: 'echo:' });
      await wait();
      const card = req.context?.card ? ` (re: ${req.context.card.title})` : '';
      emit({ type: 'final', text: `echo: ${text}${card}` });
    },
  };
}

// ---- http：通用出站 HTTP ----
// 请求：POST <NWEB_ASSISTANT_URL>，JSON（形状见 05 §9.2），Authorization: Bearer <NWEB_ASSISTANT_TOKEN>，X-NWeb-Request-Id。
// 响应：200 {reply: {text?, voice?: {mime, data(base64), durationMs, waveform?}}} = 同步回复；202 = 异步（之后回调）；
//       其他 = 失败。网络错误 / 502 / 503 / 504 重试 retries 次（间隔 retryDelayMs），同一个 requestId（对方据此去重）。
export function httpAssistant({ label = '家庭助手', url, token, agent, timeoutMs = 60_000, fetchImpl = fetch, retries = 1, retryDelayMs = 1000, log = () => {} }) {
  return {
    name: 'http',
    available: true,
    async send(req, emit) {
      const body = JSON.stringify({
        version: 1,
        requestId: req.requestId,
        agent,
        user: req.user,
        conversation: { id: req.conversationId, via: req.context?.via ?? 'assistant' },
        message: req.message,
        context: { card: req.context?.card ?? null, replyTo: req.context?.replyTo ?? null },
        callback: { url: req.callbackUrl, requestId: req.requestId },
      });
      let lastErr;
      for (let attempt = 0; attempt <= retries; attempt++) {
        if (attempt) await new Promise((r) => setTimeout(r, retryDelayMs));
        const started = Date.now();
        let res;
        try {
          res = await fetchImpl(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-nweb-request-id': req.requestId },
            body,
            signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(req.signal ? [req.signal] : [])]),
            redirect: 'error',
          });
        } catch (err) {
          lastErr = new BridgeError(err?.name === 'TimeoutError' ? 'assistant_timeout' : 'assistant_network', `连不上${label}`, { retryable: err?.name !== 'TimeoutError' });
          log(JSON.stringify({ time: new Date().toISOString(), event: 'assistant_http', requestId: req.requestId, status: null, ms: Date.now() - started, error: lastErr.code }));
          if (!lastErr.retryable) throw lastErr;
          continue;
        }
        log(JSON.stringify({ time: new Date().toISOString(), event: 'assistant_http', requestId: req.requestId, status: res.status, ms: Date.now() - started }));
        if (res.status === 202) { emit({ type: 'pending' }); return; }
        if (res.status === 200) {
          const data = await res.json().catch(() => null);
          const reply = data?.reply;
          if (!reply || (typeof reply.text !== 'string' && !reply.voice)) throw new BridgeError('assistant_bad_reply', `${label}的回复格式不对`);
          emit({ type: 'final', text: typeof reply.text === 'string' ? reply.text : '', voice: decodeVoice(reply.voice) });
          return;
        }
        lastErr = new BridgeError('assistant_http_error', `${label}出错了`, { retryable: [502, 503, 504].includes(res.status) });
        if (!lastErr.retryable) throw lastErr;
      }
      throw lastErr;
    },
  };
}

// {mime, data: base64, durationMs, waveform?} → {bytes, mime, durationMs, waveform}；没有或不对 → null（只丢掉语音，文字照常）。
export function decodeVoice(v) {
  if (!v || typeof v !== 'object' || typeof v.data !== 'string' || typeof v.mime !== 'string') return null;
  const bytes = Buffer.from(v.data, 'base64');
  if (bytes.length === 0) return null;
  return { bytes: new Uint8Array(bytes), mime: v.mime, durationMs: Number(v.durationMs) || null, waveform: Array.isArray(v.waveform) ? v.waveform : null };
}

// channel：Agent 通道（05 §18）。消息只入队，由适配器经 /api/agent/* 取走并回话；这里不做任何出站调用。
const CHANNEL = Object.freeze({ name: 'channel', available: true, async send() { throw new BridgeError('assistant_error', 'channel 桥不直接调用'); } });

export function createAssistantBridge(chatConfig, { fetchImpl, log, override } = {}) {
  if (override) return override;
  const a = chatConfig.assistant;
  if (a.bridge === 'channel') return CHANNEL;
  if (a.bridge === 'echo') return echoAssistant();
  if (a.bridge === 'http') return httpAssistant({ label: assistantName(a.names), url: a.url, token: a.token, agent: a.agent, timeoutMs: a.timeoutMs, ...(fetchImpl ? { fetchImpl } : {}), log });
  return offBridge(assistantName(a.names));
}

// ---- STT（0.6.2：OpenAI 兼容的转写接口，05 §23.7）----
// 请求：POST {NWEB_STT_URL}/audio/transcriptions，multipart/form-data：file（语音原样字节，文件名 voice.<扩展名>，Content-Type = 嗅探出的 MIME）、
//       model（NWEB_STT_MODEL）、response_format=verbose_json；头 Authorization: Bearer <NWEB_STT_TOKEN>、Accept: application/json。
//       不带语言、不带提示词（对面是自动识别语言的 Whisper large-v3）。
// 响应：200 JSON {text, language?, duration?}；language 可能是代码（zh）也可能是 Whisper 的语言名（chinese），统一成小写代码，认不出 = null。
// 出站走 outbound.mjs（固定解析结果防 DNS 换绑、不跟随重定向、超时、响应大小上限），按「管理员配置的内网地址」放行私网与 http，仍禁回环等。
// 失败抛 SttError(code, retryable)：code 是稳定的原因代码（05 §23.6），不含响应内容。
// retryable（0.6.3）：只有「请求确定还没送到对面」（DNS 失败、连接被拒 / 不可达，OutboundError.notSent）才是 true。
// 超时、读到一半断开、连上后被重置、429 / 5xx 都不自动重发——对面（本机 Whisper）可能已经转了好几分钟，重发只会让队列更堵。
export class SttError extends Error {
  constructor(code, { retryable = false, status = null } = {}) {
    super(`语音转文字失败：${code}`);
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

// Whisper 的语言名 → 代码（常见的；其余写成代码的原样收下）。
const WHISPER_LANG = {
  english: 'en', chinese: 'zh', japanese: 'ja', korean: 'ko', cantonese: 'yue', french: 'fr', german: 'de', spanish: 'es', italian: 'it',
  portuguese: 'pt', russian: 'ru', arabic: 'ar', hindi: 'hi', thai: 'th', vietnamese: 'vi', indonesian: 'id', malay: 'ms', turkish: 'tr',
  dutch: 'nl', polish: 'pl', ukrainian: 'uk', swedish: 'sv', finnish: 'fi', norwegian: 'no', danish: 'da', greek: 'el', czech: 'cs',
  hebrew: 'he', persian: 'fa', tagalog: 'tl', mongolian: 'mn', tibetan: 'bo', uyghur: 'ug', hungarian: 'hu', romanian: 'ro',
};
export function normalizeLang(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim().toLowerCase();
  if (WHISPER_LANG[s]) return WHISPER_LANG[s];
  return /^[a-z]{2,3}(-[a-z0-9]{2,8})?$/.test(s) ? s : null;
}

const MULTIPART_EXT = { 'audio/mp4': 'm4a', 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' };
export function buildMultipart(fields, file, boundary = `----nweb${randomBytes(12).toString('hex')}`) {
  const parts = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.mime}\r\n\r\n`));
  parts.push(Buffer.from(file.bytes));
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export const STT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const STT_MAX_TEXT_CHARS = 20_000;

export function openaiStt({ url, token, model = 'whisper-1', timeoutMs = 900_000, outbound }) {
  const endpoint = `${url.replace(/\/+$/, '')}/audio/transcriptions`;
  return {
    name: 'http',
    available: true,
    // → { text, lang, durationSec, status, ms }
    async transcribe({ bytes, mime }) {
      const { body, contentType } = buildMultipart({ model, response_format: 'verbose_json' }, { bytes, mime, filename: `voice.${MULTIPART_EXT[mime] ?? 'bin'}` });
      let res;
      try {
        res = await outbound.request(endpoint, {
          method: 'POST', allowPrivate: true, timeoutMs, maxBytes: STT_MAX_RESPONSE_BYTES, body,
          headers: { authorization: `Bearer ${token}`, 'content-type': contentType, accept: 'application/json' },
        });
      } catch (err) {
        const r = err instanceof OutboundError ? err.reason : 'connect';
        if (r === 'timeout') throw new SttError('stt_timeout');
        if (r === 'too_large') throw new SttError('stt_bad_response', { status: err.status });
        if (['connect', 'read', 'dns'].includes(r)) throw new SttError('stt_network', { retryable: err instanceof OutboundError && err.notSent === true });
        throw new SttError('stt_address_rejected'); // 回环、元数据、DNS 解析到被禁的地址……：配置问题，重试没用
      }
      if (res.status === 401 || res.status === 403) throw new SttError('stt_auth', { status: res.status });
      if (res.status === 429 || res.status >= 500) throw new SttError('stt_http_error', { status: res.status });
      if (res.status !== 200) throw new SttError('stt_http_error', { status: res.status });
      let data = null;
      try { data = JSON.parse(res.body.toString('utf8')); } catch {}
      if (!data || typeof data.text !== 'string') throw new SttError('stt_bad_response', { status: res.status });
      const durationSec = Number.isFinite(Number(data.duration)) ? Number(data.duration) : null;
      return { text: data.text, lang: normalizeLang(data.language), durationSec, status: res.status, ms: res.ms };
    },
  };
}

// ---- TTS ----
// 请求：POST <NWEB_TTS_URL>，JSON {text, lang}，Authorization: Bearer <NWEB_TTS_TOKEN>。
// 响应：200，正文是音频字节（Content-Type audio/mp4 | audio/mpeg | audio/ogg | audio/webm | audio/wav），可选响应头 X-NWeb-Duration-Ms。
export function httpTts({ url, token, timeoutMs = 60_000, fetchImpl = fetch }) {
  return {
    name: 'http',
    available: true,
    async synthesize({ text, lang, signal }) {
      let res;
      try {
        res = await fetchImpl(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({ text, lang }),
          signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]),
          redirect: 'error',
        });
      } catch {
        throw new BridgeError('tts_failed', '文字转语音失败了');
      }
      if (res.status !== 200) throw new BridgeError('tts_failed', '文字转语音失败了');
      const bytes = new Uint8Array(await res.arrayBuffer());
      const durationMs = Number(res.headers.get('x-nweb-duration-ms')) || null;
      return { bytes, mime: String(res.headers.get('content-type') || ''), durationMs };
    },
  };
}

const STT_OFF = Object.freeze({ name: 'off', available: false, async transcribe() { throw new BridgeError('stt_unavailable', '语音转文字没有开启'); } });
const TTS_OFF = Object.freeze({ name: 'off', available: false, async synthesize() { throw new BridgeError('tts_unavailable', '文字转语音没有开启'); } });

// override：单测直接给桥对象 { name, available, transcribe({bytes, mime}) → {text, lang?} }。outbound：outbound.mjs 的客户端（chat/index.mjs 建）。
export function createSttBridge(chatConfig, { outbound, override } = {}) {
  if (override) return override;
  const c = chatConfig.stt;
  return c.bridge === 'http' && outbound ? openaiStt({ url: c.url, token: c.token, model: c.model, timeoutMs: c.timeoutMs, outbound }) : STT_OFF;
}

export function createTtsBridge(chatConfig, { fetchImpl, override } = {}) {
  if (override) return override;
  return chatConfig.tts.bridge === 'http' ? httpTts({ url: chatConfig.tts.url, token: chatConfig.tts.token, ...(fetchImpl ? { fetchImpl } : {}) }) : TTS_OFF;
}
