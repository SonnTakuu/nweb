// 只读地调 Hermes 看板的命令行（docs/18b「连接器只用的命令」）。
//
// 硬规矩：只允许下面四种调用，别的一律在这里就拒绝（抛 ReadOnlyViolation），连进程都不起：
//   hermes kanban [--board <slug>] list --json
//   hermes kanban [--board <slug>] show <task_id> --json
//   hermes kanban [--board <slug>] notify-list --json
//   hermes kanban [--board <slug>] watch --interval <秒>          （只当「哪张卡有动静」的提示，输出里只取卡号和事件名）
// 不调 create / comment / block / unblock / complete / archive / edit / assign / link / claim / dispatch / notify-subscribe……任何会改看板的子命令。
// 环境：等同 env -i HOME="$HOME" PATH="$PATH" HERMES_HOME=<…>：子进程只拿到这三个变量（不把本进程的令牌等环境变量带进去）。
// 超时：到时间先 SIGTERM，2 秒后 SIGKILL；输出超过上限也杀掉。错误信息里不带命令输出（可能有卡的内容）。

import { spawn } from 'node:child_process';

export class ReadOnlyViolation extends Error {}
export class HermesError extends Error {
  constructor(code, message) { super(message); this.code = code; } // code: timeout | exit | spawn | too_large | bad_json
}

export const READ_ONLY_SUBCOMMANDS = Object.freeze(['list', 'show', 'notify-list', 'watch']);
const TASK_ID = /^t_[0-9a-f]{4,32}$/;
const BOARD = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// 校验并拼出参数（不在白名单里就抛）。board：null = 当前看板（default）。
export function buildArgs(sub, { id = null, board = null, interval = 2 } = {}) {
  if (!READ_ONLY_SUBCOMMANDS.includes(sub)) throw new ReadOnlyViolation(`kanban ${String(sub)} 不是只读命令，连接器不调用`);
  if (board !== null && !BOARD.test(board)) throw new ReadOnlyViolation('看板名不对');
  const head = ['kanban', ...(board ? ['--board', board] : [])];
  if (sub === 'list') return [...head, 'list', '--json'];
  if (sub === 'notify-list') return [...head, 'notify-list', '--json'];
  if (sub === 'show') {
    if (typeof id !== 'string' || !TASK_ID.test(id)) throw new ReadOnlyViolation('卡号不对');
    return [...head, 'show', id, '--json'];
  }
  const n = Number(interval);
  if (!Number.isFinite(n) || n < 0.5 || n > 60) throw new ReadOnlyViolation('watch 的间隔只能是 0.5–60 秒');
  return [...head, 'watch', '--interval', String(n)];
}

// watch 的一行 → { taskId, kind } | null。格式（hermes_cli/kanban_ops.py _cmd_watch）：「[时间] t_xxxxxxxx  kind  (@assignee) payload」。
// 只取卡号和事件名，后面的 payload 丢掉（可能有内容）。
export function parseWatchLine(line) {
  const m = /^\[[^\]]{1,40}\]\s+(t_[0-9a-f]{4,32})\s+([a-z_]{1,40})\b/.exec(String(line));
  return m ? { taskId: m[1], kind: m[2] } : null;
}

export function createHermes({ bin, home, hermesHome, path, board = null, spawnImpl = spawn, timeouts = {}, maxBytes = 64 * 1024 * 1024 }) {
  const env = Object.freeze({ HOME: home, PATH: path, HERMES_HOME: hermesHome });
  const t = { list: 60_000, show: 30_000, 'notify-list': 30_000, ...timeouts };

  async function run(sub, opts = {}) { // async：参数不合格时也是 reject，不同步抛
    const args = buildArgs(sub, { ...opts, board });
    return new Promise((resolve, reject) => {
      let child;
      try { child = spawnImpl(bin, args, { env, stdio: ['ignore', 'pipe', 'pipe'] }); } catch { reject(new HermesError('spawn', '起不来 hermes 命令')); return; }
      const chunks = [];
      let size = 0;
      let done = false;
      const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); clearTimeout(killer); err ? reject(err) : resolve(val); };
      let killer = null;
      const kill = () => { try { child.kill('SIGTERM'); } catch {} killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000); killer.unref?.(); };
      const timer = setTimeout(() => { kill(); finish(new HermesError('timeout', `kanban ${sub} 超时`)); }, t[sub] ?? 30_000);
      child.stdout.on('data', (b) => { size += b.length; if (size > maxBytes) { kill(); finish(new HermesError('too_large', `kanban ${sub} 输出太大`)); return; } chunks.push(b); });
      child.stderr.on('data', () => {}); // 不收 stderr（可能有路径、内容）
      child.on('error', () => finish(new HermesError('spawn', '起不来 hermes 命令')));
      child.on('close', (code) => {
        if (done) return;
        if (code !== 0) { finish(new HermesError('exit', `kanban ${sub} 退出码 ${code}`)); return; }
        try { finish(null, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { finish(new HermesError('bad_json', `kanban ${sub} 的输出不是 JSON`)); }
      });
    });
  }

  // 长驻的 watch：每行 → onEvent({taskId, kind})。退出了由调用方决定要不要重起。→ { stop, done（Promise） }
  function watch(onEvent, { interval = 2 } = {}) {
    const args = buildArgs('watch', { interval, board });
    const child = spawnImpl(bin, args, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    let buf = '';
    child.stdout.on('data', (b) => {
      buf += b.toString('utf8');
      if (buf.length > 1_000_000) buf = buf.slice(-100_000);
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const ev = parseWatchLine(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (ev) onEvent(ev);
      }
    });
    const done = new Promise((resolve) => { child.on('close', (code) => resolve(code)); child.on('error', () => resolve(-1)); });
    return { stop: () => { try { child.kill('SIGTERM'); } catch {} }, done };
  }

  return {
    list: () => run('list'),
    show: (id) => run('show', { id }),
    notifyList: () => run('notify-list'),
    watch,
  };
}
