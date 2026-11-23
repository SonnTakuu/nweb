// 连接器的配置（环境变量；launchd 模板里写好，见 launchd/*.plist.template 与 docs/18b）。
//
//   NWC_NWEB_URL              NWEB 的对外地址（https://…）。只有本机测试才允许 http://127.0.0.1 / localhost
//   NWC_TOKEN_FILE            【密钥所在】连接器令牌的文件路径：文件里只有令牌一行；必须只有本人可读（权限 600 或 400），否则拒绝启动。
//                             令牌由管理员在 NWEB 签发（kind = connector），存进 shared configuration，运维从 Shared 取出写进这个文件。
//   NWC_HERMES_BIN            hermes 命令（不写 = PATH 里的 hermes）
//   NWC_HERMES_HOME           Hermes 的 home（不写 = HOME）
//   NWC_HERMES_BOARD          看板名（不写 = 当前看板，即 default）
//   NWC_INTERVAL_SEC          多久看一次看板（默认 10，3–300）
//   NWC_FULL_SEC              多久推一次全量（默认 300，60–3600）
//   NWC_HEARTBEAT_SEC         没变化时多久发一次心跳（默认 30，10–600；要小于 NWEB 的 NWEB_WORK_STALE_SEC）
//   NWC_DETAIL_REFRESH_SEC    没关的卡多久重新取一次详情（发现新评论；默认 120，30–3600）
//   NWC_SHOW_CONCURRENCY      同时跑几个 kanban show（默认 3，1–8）
//   NWC_SHOWS_PER_CYCLE       每一轮最多取几张卡的详情（默认 15；第一次启动不受限，取完才推第一份全量）
//   NWC_WATCH                 on（默认）| off：另起一个 kanban watch 当「哪张卡有动静」的提示，评论等变化更快出现
//   NWC_RECENT_DAYS           「你回了」「做完了」列最近几天（默认 7，1–90）

import { readFileSync, statSync } from 'node:fs';

export class ConfigError extends Error {}

const int = (env, key, def, min, max) => {
  const raw = String(env[key] ?? '').trim();
  if (!raw) return def;
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || n < min || n > max) throw new ConfigError(`${key} 必须是 ${min}–${max} 之间的整数`);
  return n;
};

export function readTokenFile(path, { stat = statSync, read = readFileSync } = {}) {
  let st;
  try { st = stat(path); } catch { throw new ConfigError('NWC_TOKEN_FILE 指的文件不存在或读不了'); }
  if ((st.mode & 0o077) !== 0) throw new ConfigError('NWC_TOKEN_FILE 的权限太宽：只能本人可读（chmod 600）');
  const t = String(read(path, 'utf8')).trim();
  if (!/^[\x21-\x7e]{16,512}$/.test(t)) throw new ConfigError('NWC_TOKEN_FILE 里的令牌格式不对（一行、至少 16 个可打印字符）');
  return t;
}

export function loadConfig(env = process.env, { readToken = readTokenFile } = {}) {
  const url = String(env.NWC_NWEB_URL ?? '').trim();
  let u;
  try { u = new URL(url); } catch { throw new ConfigError('NWC_NWEB_URL 必须是 NWEB 的地址（https://…）'); }
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  if (u.username || u.password || u.search || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) throw new ConfigError('NWC_NWEB_URL 必须是 https:// 地址（不带用户名密码、查询串；只有本机测试可以用 http://127.0.0.1）');
  const tokenFile = String(env.NWC_TOKEN_FILE ?? '').trim();
  if (!tokenFile) throw new ConfigError('请设 NWC_TOKEN_FILE（连接器令牌所在的文件）');
  const board = String(env.NWC_HERMES_BOARD ?? '').trim() || null;
  if (board !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(board)) throw new ConfigError('NWC_HERMES_BOARD 写法不对');
  const watch = String(env.NWC_WATCH ?? 'on').trim();
  if (!['on', 'off'].includes(watch)) throw new ConfigError('NWC_WATCH 只能是 on 或 off');
  return Object.freeze({
    nwebUrl: `${u.origin}${u.pathname.replace(/\/+$/, '')}`,
    token: readToken(tokenFile),
    hermesBin: String(env.NWC_HERMES_BIN ?? '').trim() || 'hermes',
    hermesHome: String(env.NWC_HERMES_HOME ?? '').trim() || String(env.HOME ?? '').trim(),
    home: String(env.HOME ?? '').trim(),
    path: String(env.PATH ?? '/usr/bin:/bin').trim(),
    board,
    intervalMs: int(env, 'NWC_INTERVAL_SEC', 10, 3, 300) * 1000,
    fullMs: int(env, 'NWC_FULL_SEC', 300, 60, 3600) * 1000,
    heartbeatMs: int(env, 'NWC_HEARTBEAT_SEC', 30, 10, 600) * 1000,
    detailRefreshMs: int(env, 'NWC_DETAIL_REFRESH_SEC', 120, 30, 3600) * 1000,
    showConcurrency: int(env, 'NWC_SHOW_CONCURRENCY', 3, 1, 8),
    showsPerCycle: int(env, 'NWC_SHOWS_PER_CYCLE', 15, 1, 500),
    watch: watch === 'on',
    recentDays: int(env, 'NWC_RECENT_DAYS', 7, 1, 90),
  });
}
