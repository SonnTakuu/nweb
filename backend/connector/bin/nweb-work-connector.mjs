#!/usr/bin/env node
// NWEB 聊天里的「项目」：Mac 上的只读看板连接器（docs/18b）。不用模型；只跑 hermes kanban 的只读命令（lib/hermes.mjs 的白名单），
// 把整理、过滤好的快照用连接器令牌推给 NWEB（/api/work/connector/*）。常驻用 launchd（launchd/*.plist.template），配置见 lib/config.mjs。
//
//   node bin/nweb-work-connector.mjs              常驻：每 NWC_INTERVAL_SEC 秒一轮
//   node bin/nweb-work-connector.mjs --once       只跑一轮就退出（运维自检）
//   --dry-run                                     不连 NWEB（不取项目名单、不推）；只读看板、算一遍，日志里给条数
//   --print                                       和 --dry-run 一起用：把会推出去的「全部」快照（已过滤）打到标准输出，给运维在本机核对

import { loadConfig, ConfigError } from '../lib/config.mjs';
import { createHermes } from '../lib/hermes.mjs';
import { createNweb } from '../lib/nweb.mjs';
import { createEngine, VERSION } from '../lib/engine.mjs';

const args = new Set(process.argv.slice(2));
const once = args.has('--once');
const dryRun = args.has('--dry-run');
const print = args.has('--print');
const log = (l) => process.stderr.write(`${l}\n`);

let cfg;
try {
  cfg = dryRun ? loadConfig({ NWC_NWEB_URL: 'https://dry-run.invalid', NWC_TOKEN_FILE: 'dry-run', ...process.env }, { readToken: () => 'dry-run-token-not-used' }) : loadConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) { log(JSON.stringify({ event: 'config_error', message: err.message })); process.exit(2); }
  throw err;
}

const hermes = createHermes({ bin: cfg.hermesBin, home: cfg.home, hermesHome: cfg.hermesHome, path: cfg.path, board: cfg.board });
const nweb = createNweb({ baseUrl: cfg.nwebUrl, token: cfg.token, userAgent: `nweb-work-connector/${VERSION}` });
const engine = createEngine({ hermes, nweb, cfg, log, dryRun });

let watcher = null;
let stopping = false;
function startWatch() {
  if (!cfg.watch || once || stopping) return;
  try { watcher = hermes.watch((ev) => engine.hint(ev.taskId), { interval: 2 }); } catch { watcher = null; }
  watcher?.done.then((code) => {
    watcher = null;
    if (stopping) return;
    log(JSON.stringify({ time: new Date().toISOString(), event: 'watch_exited', code }));
    setTimeout(startWatch, 30_000).unref?.();
  });
}

async function main() {
  log(JSON.stringify({ time: new Date().toISOString(), event: 'start', version: VERSION, intervalSec: cfg.intervalMs / 1000, dryRun, watch: cfg.watch && !once }));
  if (once) {
    const r = await engine.cycle();
    if (print && r.result) process.stdout.write(`${JSON.stringify(r.result.snaps.get('all'), null, 2)}\n`);
    return;
  }
  startWatch();
  const tick = async () => {
    if (stopping) return;
    try { await engine.cycle(); } catch (err) { log(JSON.stringify({ time: new Date().toISOString(), event: 'cycle_error', name: err?.name ?? 'Error' })); }
    if (!stopping) setTimeout(tick, cfg.intervalMs);
  };
  tick();
}
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { stopping = true; watcher?.stop(); setTimeout(() => process.exit(0), 200).unref?.(); });
main();
