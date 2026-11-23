// 聊天里的「agent 工作 / 项目」（docs/18 设计稿、docs/18b 交付说明）的环境变量。config.mjs 的 loadConfig 调 parseWorkConfig(env)，结果放在 config.work。
// 这一块只从环境变量读（改完重启），不进实例设置：PM 这个 bot 是不是存在、连接器令牌，都是部署时定的。
// 规则同 config.mjs：只说哪个键有问题，不打印值（令牌是秘密）。
//
//   NWEB_PM_AGENT              第二个 bot（开发团队的 PM）的标识，例如 pm；不写 = 项目功能整体关闭（/api/work/* 一律 404，PM 的令牌不认）
//   NWEB_PM_NAME               PM 在界面上的名字（一个名字或 en:…|zh:…|ja:…，同服务名写法）；不写 = 「PM」
//   NWEB_PM_AGENT_TOKEN        【密钥】PM 的适配器（Hermes default profile 上的 nweb 插件）调 /api/agent/* 用的 Bearer 令牌；逗号分隔可写多个（轮换）。
//                              也可以不写，改由管理员在 NWEB 里签发（POST /api/admin/work/tokens {kind:'pm'}，只存摘要）
//   NWEB_PM_ALLOW_USERS        谁能用项目会话：用户 id，逗号分隔。只是初始值——管理员改过（PUT /api/admin/work/pm-allow）就以库里为准。
//                              不写 = 没有任何人（关着），管理员也不自动有（docs/18 §3.6）
//   NWEB_PM_MAX_PROJECTS       每人最多几个项目会话（1–500，默认 50）
//   NWEB_WORK_CONNECTOR_TOKEN  【密钥】Mac 上的只读连接器推看板快照用的 Bearer 令牌；逗号分隔可写多个。也可以由管理员签发（kind:'connector'）
//   NWEB_WORK_STALE_SEC        连接器多久没推（含心跳）就在看板上标「数据停在 X 分钟前」（30–3600 秒，默认 90）

import { ConfigError, parseServiceName, AGENT_NAME } from '../config.mjs';

export const WORK_ENV_KEYS = Object.freeze([
  'NWEB_PM_AGENT', 'NWEB_PM_NAME', 'NWEB_PM_AGENT_TOKEN', 'NWEB_PM_ALLOW_USERS', 'NWEB_PM_MAX_PROJECTS',
  'NWEB_WORK_CONNECTOR_TOKEN', 'NWEB_WORK_STALE_SEC',
]);

export const DEFAULT_PM_NAMES = Object.freeze({ en: 'PM', zh: 'PM', ja: 'PM' });

const str = (env, k) => (env[k] === undefined || env[k] === null ? '' : String(env[k]).trim());

function intIn(env, key, min, max, def) {
  const raw = str(env, key);
  if (!raw) return def;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) throw new ConfigError(`环境变量 ${key} 必须是 ${min}–${max} 之间的整数`);
  return n;
}

// 令牌：16–512 个可打印 ASCII 字符（不含空白），逗号分隔可写多个。同 chat/config.mjs 的规则。
function tokens(env, key) {
  const raw = str(env, key);
  if (!raw) return [];
  const list = raw.split(',').map((x) => x.trim()).filter(Boolean);
  for (const t of list) {
    if (!/^[\x21-\x7e]{16,512}$/.test(t)) throw new ConfigError(`环境变量 ${key} 的每个令牌至少 16 个字符，只能用可打印的 ASCII 字符（不含空格和逗号）；生成：openssl rand -base64 32`);
  }
  return list;
}

function userIds(env, key) {
  const raw = str(env, key);
  if (!raw) return [];
  const list = raw.split(',').map((x) => x.trim()).filter(Boolean);
  if (list.length > 1000 || !list.every((x) => /^[1-9]\d{0,9}$/.test(x))) throw new ConfigError(`环境变量 ${key} 只能是逗号分隔的用户 id（正整数）`);
  return [...new Set(list.map(Number))];
}

export function parseWorkConfig(env, { assistantAgent = null } = {}) {
  const agent = str(env, 'NWEB_PM_AGENT') || null;
  if (agent !== null && !AGENT_NAME.test(agent)) throw new ConfigError('环境变量 NWEB_PM_AGENT 只能由字母、数字、下划线、连字符组成（字母或数字开头，最多 64 位），例如 pm');
  if (agent !== null && assistantAgent !== null && agent === assistantAgent) throw new ConfigError('环境变量 NWEB_PM_AGENT 不能和 NWEB_ASSISTANT_AGENT 相同（两个 bot 要各自的标识）');
  const staleSec = intIn(env, 'NWEB_WORK_STALE_SEC', 30, 3600, 90);
  const pm = agent === null ? null : Object.freeze({
    agent,
    names: parseServiceName(env.NWEB_PM_NAME, 'NWEB_PM_NAME') ?? DEFAULT_PM_NAMES,
    tokens: Object.freeze(tokens(env, 'NWEB_PM_AGENT_TOKEN')),
    allowDefault: Object.freeze(userIds(env, 'NWEB_PM_ALLOW_USERS')),
    maxConversations: intIn(env, 'NWEB_PM_MAX_PROJECTS', 1, 500, 50),
  });
  return Object.freeze({
    pm,
    connectorTokens: Object.freeze(pm ? tokens(env, 'NWEB_WORK_CONNECTOR_TOKEN') : []),
    staleMs: staleSec * 1000,
  });
}

// 单测和没传 config.work 的装配用：整体关闭。
export const DEFAULT_WORK_CONFIG = Object.freeze({ pm: null, connectorTokens: Object.freeze([]), staleMs: 90_000 });
