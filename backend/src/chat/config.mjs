// 聊天模块的环境变量（05-聊天.md §10）。config.mjs 的 loadConfig 调 parseChatConfig(env)，结果放在 config.chat。
// 规则同 config.mjs：只说哪个键有问题，不打印值（令牌是秘密）。
//
//   NWEB_ASSISTANT_BRIDGE        off（默认）| echo | http | channel：家庭助手桥（channel = Agent 通道，适配器主动连进来，05 §18）
//   NWEB_AGENT_TOKEN             【密钥】channel：适配器调 /api/agent/* 用的 Bearer 令牌；逗号分隔可写多个（轮换用）；不写 = 那组接口 404
//   NWEB_ASSISTANT_MAX_CONVERSATIONS  每人最多几个助手会话（1–500，默认 50）
//   NWEB_ASSISTANT_AGENT         Hermes 的 agent 名（config.mjs 里已有校验，这里只引用）
//   NWEB_ASSISTANT_NAME          助手在界面上的名字（一个名字或 en:…|zh:…|ja:…，同服务名写法）；不写 = 前端字典默认名
//   NWEB_ASSISTANT_URL           http 桥：出站地址（http/https）
//   NWEB_ASSISTANT_TOKEN         【密钥】http 桥：出站请求的 Bearer 令牌，同时是回调入站接口（/api/chat/assistant/reply）的令牌
//   NWEB_ASSISTANT_TIMEOUT_SEC   等助手回复的最长时间（秒，5–600，默认 60）
//   NWEB_NOTIFY_TOKEN            【密钥】入站通知接口 POST /api/chat/notify 的令牌；不写 = 接口关闭
//   NWEB_STT_URL                 语音转文字服务的基地址（OpenAI 兼容，形如 http://whisper.example.test:8000/v1；NWEB 调 {base}/audio/transcriptions）。
//                                不写 = 功能关闭。管理员配置的内网地址：允许 http 与私网，仍禁回环 / localhost / 云元数据 / 链路本地 / 组播
//                                （同 Emby 地址的规则，media/net-guard.mjs 的 checkIp）；不能带用户名密码、查询串、片段。05 §23
//   NWEB_STT_TOKEN               【密钥】调转写服务的 Bearer 令牌（设了 NWEB_STT_URL 就必填）
//   NWEB_STT_MODEL               请求里的 model 字段（默认 whisper-1；对面多半忽略或按它选模型）
//   NWEB_STT_TIMEOUT_MS          一次转写请求的超时（毫秒，1000–1800000，默认 900000 = 15 分钟；本机 Whisper 5 分钟音频实测约 579 秒）。
//                                只算这一次请求本身（从发出到收完），不算在队列里排队的时间
//   NWEB_STT_MAX_SECONDS         超过这个时长（秒）的语音不自动转（记 skipped；成员仍可手动转），1–300，默认 300
//   NWEB_TTS_BRIDGE              off（默认）| http：文字转语音（助手只回文字、而用户发的是语音时，合成一条语音）
//   NWEB_TTS_URL / NWEB_TTS_TOKEN【密钥】

import { ConfigError, parseServiceName } from '../config.mjs';
import { parseOutboundUrl, OutboundError } from '../outbound.mjs';

import { PUSH_DICT } from '../push-dict.mjs';

// 助手的显示名（0.6.6：管理员可在实例设置里改成 Sora 之类）。names = config.chat.assistant.names（{en,zh,ja} 或 null）；没设用通用叫法。
// 服务端自己生成的文案（错误提示、推送发送者名……）提到助手时一律用它，不写死「助手」。
export const DEFAULT_ASSISTANT_NAMES = Object.freeze(Object.fromEntries(Object.keys(PUSH_DICT).map((l) => [l, PUSH_DICT[l]['chat.assistant'].name])));
export const assistantName = (names, lang = 'zh') => names?.[lang] || DEFAULT_ASSISTANT_NAMES[lang] || DEFAULT_ASSISTANT_NAMES.en;
export const assistantNames = (names) => Object.fromEntries(Object.keys(DEFAULT_ASSISTANT_NAMES).map((l) => [l, assistantName(names, l)]));

export const STT_DEFAULTS = Object.freeze({ model: 'whisper-1', timeoutMs: 900_000, maxSeconds: 300 });

function intIn(env, key, min, max, def, unit = '') {
  const raw = str(env, key);
  if (!raw) return def;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < min || n > max) throw new ConfigError(`环境变量 ${key} 必须是 ${min}–${max} 之间的整数${unit}`);
  return n;
}

// 转写服务的基地址：写法按出站模块（http/https、不带用户名密码），按「管理员配置的内网地址」判 IP（允许私网，禁回环 / 元数据 / 链路本地 / 组播），
// 另外不收查询串和片段。返回去掉末尾 / 的基地址。主机名的解析结果在每次请求时由出站模块再查（防 DNS 换绑）。
function sttBase(env) {
  const raw = str(env, 'NWEB_STT_URL');
  if (!raw) return null;
  const msg = '环境变量 NWEB_STT_URL 必须是 http:// 或 https:// 开头的基地址（形如 http://whisper.example.test:8000/v1；不带用户名密码、查询串；不能是本机回环、localhost、云元数据或链路本地地址）';
  let t;
  try { t = parseOutboundUrl(raw, { allowHttp: true, allowPrivate: true }); } catch (err) { if (err instanceof OutboundError) throw new ConfigError(msg); throw err; }
  if (t.url.search || raw.includes('#')) throw new ConfigError(msg);
  return `${t.url.protocol}//${t.url.host}${t.url.pathname.replace(/\/+$/, '')}`;
}

function parseStt(env) {
  const base = sttBase(env);
  const model = str(env, 'NWEB_STT_MODEL') || STT_DEFAULTS.model;
  if (!/^[A-Za-z0-9._:/-]{1,128}$/.test(model)) throw new ConfigError('环境变量 NWEB_STT_MODEL 只能用字母、数字和 . _ : / -（最多 128 个字符）');
  const timeoutMs = intIn(env, 'NWEB_STT_TIMEOUT_MS', 1000, 1_800_000, STT_DEFAULTS.timeoutMs, '（毫秒）');
  const maxSeconds = intIn(env, 'NWEB_STT_MAX_SECONDS', 1, 300, STT_DEFAULTS.maxSeconds, '（秒）');
  const on = Boolean(base);
  const tok = on ? token(env, 'NWEB_STT_TOKEN', null) : null;
  if (on && !tok) throw new ConfigError('设置了 NWEB_STT_URL 时必须同时设置 NWEB_STT_TOKEN（转写服务的 Bearer 令牌）');
  return Object.freeze({ bridge: on ? 'http' : 'off', url: on ? base : null, token: tok, model, timeoutMs, maxSeconds });
}

export const CHAT_ENV_KEYS = Object.freeze([
  'NWEB_ASSISTANT_BRIDGE', 'NWEB_ASSISTANT_NAME', 'NWEB_ASSISTANT_URL', 'NWEB_ASSISTANT_TOKEN', 'NWEB_ASSISTANT_TIMEOUT_SEC',
  'NWEB_AGENT_TOKEN', 'NWEB_ASSISTANT_MAX_CONVERSATIONS', 'NWEB_NOTIFY_TOKEN', 'NWEB_STT_URL', 'NWEB_STT_TOKEN',
  'NWEB_STT_MODEL', 'NWEB_STT_TIMEOUT_MS', 'NWEB_STT_MAX_SECONDS', 'NWEB_TTS_BRIDGE', 'NWEB_TTS_URL', 'NWEB_TTS_TOKEN',
  'NWEB_CHAT_LIVE_TIMEOUT_SEC',
]);

const str = (env, k) => (env[k] === undefined || env[k] === null ? '' : String(env[k]).trim());

function choice(env, key, allowed, def) {
  const v = str(env, key) || def;
  if (!allowed.includes(v)) throw new ConfigError(`环境变量 ${key} 只能是 ${allowed.join('、')}（不写 = ${def}）`);
  return v;
}

function url(env, key, needed) {
  const v = str(env, key);
  if (!v) {
    if (needed) throw new ConfigError(`环境变量 ${needed} 设成 http 时必须同时设置 ${key}`);
    return null;
  }
  try {
    const u = new URL(v);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.username && !u.password) return u.href;
  } catch {}
  throw new ConfigError(`环境变量 ${key} 必须是 http:// 或 https:// 开头的地址（不带用户名密码）`);
}

// 令牌：16–512 个可打印 ASCII 字符（不含空白）；太短的令牌等于没设。
function token(env, key, needed) {
  const v = str(env, key);
  if (!v) {
    if (needed) throw new ConfigError(`环境变量 ${needed} 设成 http 时必须同时设置 ${key}`);
    return null;
  }
  if (!/^[\x21-\x7e]{16,512}$/.test(v)) throw new ConfigError(`环境变量 ${key} 至少 16 个字符，只能用可打印的 ASCII 字符（不含空格）；生成：openssl rand -base64 32`);
  return v;
}

// 多个令牌（逗号分隔），每个都按 token() 的规则。
function tokens(env, key, needed) {
  const raw = str(env, key);
  if (!raw) {
    if (needed) throw new ConfigError(`环境变量 ${needed} 设成 channel 时必须同时设置 ${key}`);
    return [];
  }
  const list = raw.split(',').map((x) => x.trim()).filter(Boolean);
  for (const t of list) token({ [key]: t }, key, null);
  return list;
}

export function parseChatConfig(env, { assistantAgent = null } = {}) {
  const bridge = choice(env, 'NWEB_ASSISTANT_BRIDGE', ['off', 'echo', 'http', 'channel'], 'off');
  if (bridge === 'channel' && !assistantAgent) throw new ConfigError('环境变量 NWEB_ASSISTANT_BRIDGE 设成 channel 时必须同时设置 NWEB_ASSISTANT_AGENT（bot 的标识，例如 sora）');
  const maxRaw = str(env, 'NWEB_ASSISTANT_MAX_CONVERSATIONS') || '50';
  const maxConversations = Number(maxRaw);
  if (!Number.isInteger(maxConversations) || maxConversations < 1 || maxConversations > 500) throw new ConfigError('环境变量 NWEB_ASSISTANT_MAX_CONVERSATIONS 必须是 1–500 之间的整数');
  const isHttp = bridge === 'http';
  const timeoutRaw = str(env, 'NWEB_ASSISTANT_TIMEOUT_SEC') || '60';
  const timeoutSec = Number(timeoutRaw);
  if (!Number.isInteger(timeoutSec) || timeoutSec < 5 || timeoutSec > 600) throw new ConfigError('环境变量 NWEB_ASSISTANT_TIMEOUT_SEC 必须是 5–600 之间的整数（秒）');
  if (isHttp && !assistantAgent) throw new ConfigError('环境变量 NWEB_ASSISTANT_BRIDGE 设成 http 时必须同时设置 NWEB_ASSISTANT_AGENT（例如 sora）');
  const tts = choice(env, 'NWEB_TTS_BRIDGE', ['off', 'http'], 'off');
  // 实时定位共享（0.6.5，05 §25）的心跳超时：这么久没收到某条共享的位置或心跳，服务端结束它并清除位置。
  const liveRaw = str(env, 'NWEB_CHAT_LIVE_TIMEOUT_SEC') || '300';
  const liveSec = Number(liveRaw);
  if (!Number.isInteger(liveSec) || liveSec < 60 || liveSec > 3600) throw new ConfigError('环境变量 NWEB_CHAT_LIVE_TIMEOUT_SEC 必须是 60–3600 之间的整数（秒）');
  return Object.freeze({
    assistant: Object.freeze({
      bridge,
      agent: assistantAgent,
      names: parseServiceName(env.NWEB_ASSISTANT_NAME, 'NWEB_ASSISTANT_NAME'),
      url: isHttp ? url(env, 'NWEB_ASSISTANT_URL', 'NWEB_ASSISTANT_BRIDGE') : null,
      token: isHttp ? token(env, 'NWEB_ASSISTANT_TOKEN', 'NWEB_ASSISTANT_BRIDGE') : null,
      timeoutMs: timeoutSec * 1000,
      maxConversations,
    }),
    agentTokens: Object.freeze(bridge === 'channel' ? tokens(env, 'NWEB_AGENT_TOKEN', 'NWEB_ASSISTANT_BRIDGE') : []),
    notifyToken: token(env, 'NWEB_NOTIFY_TOKEN', null),
    stt: parseStt(env),
    tts: Object.freeze({ bridge: tts, url: tts === 'http' ? url(env, 'NWEB_TTS_URL', 'NWEB_TTS_BRIDGE') : null, token: tts === 'http' ? token(env, 'NWEB_TTS_TOKEN', 'NWEB_TTS_BRIDGE') : null }),
    liveLocation: Object.freeze({ timeoutMs: liveSec * 1000 }),
  });
}

// 单测和没传 config.chat 的装配用：全部关闭。
export const DEFAULT_CHAT_CONFIG = Object.freeze({
  assistant: Object.freeze({ bridge: 'off', agent: null, names: null, url: null, token: null, timeoutMs: 60_000, maxConversations: 50 }),
  agentTokens: Object.freeze([]),
  notifyToken: null,
  stt: Object.freeze({ bridge: 'off', url: null, token: null, ...STT_DEFAULTS }),
  tts: Object.freeze({ bridge: 'off', url: null, token: null }),
  liveLocation: Object.freeze({ timeoutMs: 300_000 }),
});
