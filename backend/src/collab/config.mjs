// 协作环境变量，启动时读取。运行时 Owner 是否有效仍须由 access 层核验。
import { ConfigError } from '../config.mjs';

const raw = (env, key) => String(env[key] ?? '').trim();

function numberIn(env, key, min, max, fallback) {
  const value = raw(env, key);
  if (!value) return fallback;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) {
    throw new ConfigError(`环境变量 ${key} 必须是 ${min}–${max} 之间的整数`);
  }
  return n;
}

export function parseCollabConfig(env) {
  const mode = raw(env, 'NWEB_COLLAB') || 'off';
  if (!['on', 'off'].includes(mode)) throw new ConfigError('环境变量 NWEB_COLLAB 只能是 on 或 off');
  const enabled = mode === 'on';
  const ownerId = numberIn(env, 'NWEB_COLLAB_OWNER', 1, Number.MAX_SAFE_INTEGER, null);
  if (enabled && (!ownerId || !raw(env, 'NWEB_PM_AGENT'))) {
    throw new ConfigError('启用 NWEB_COLLAB 需要 NWEB_COLLAB_OWNER 和 NWEB_PM_AGENT');
  }
  const intake = raw(env, 'NWEB_COLLAB_INTAKE') || 'inbox';
  if (!['inbox', 'agent'].includes(intake)) throw new ConfigError('环境变量 NWEB_COLLAB_INTAKE 只能是 inbox 或 agent');
  const tokens = raw(env, 'NWEB_COLLAB_PM_TOKEN').split(',').map((s) => s.trim()).filter(Boolean);
  if (tokens.length > 10 || tokens.some((s) => !/^nwcp_[A-Za-z0-9_-]{16,507}$/.test(s))) throw new ConfigError('环境变量 NWEB_COLLAB_PM_TOKEN 格式不正确或超过十个');
  return Object.freeze({ enabled, ownerId, intake, tokens: Object.freeze(tokens),
    leaseSec: numberIn(env, 'NWEB_COLLAB_LEASE_SEC', 60, 3600, 600),
    pushMergeSec: numberIn(env, 'NWEB_COLLAB_PUSH_MERGE_SEC', 1, 300, 60) });
}
