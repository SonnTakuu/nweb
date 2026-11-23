#!/usr/bin/env node
// 管理员密码找回（离线工具）：只能在服务器上、对着库文件运行。
//
//   docker compose exec nweb node scripts/reset-password.mjs <用户名> [--promote]
//
// - 交互式读新密码两遍（不回显）；不接受命令行参数传密码，不写日志，不打印密码。
// - 新密码至少 8 位（最多 72 字节），和网页上的规则一样。
// - 成功后该用户的所有会话失效（所有设备都要重新登录）。
// - --promote：同时把该用户设为管理员并启用（唯一的管理员被停用或降级时用）。
// - 库文件：NWEB_DB_PATH（容器里已经设好），或 --db <路径>。不会新建库、不跑迁移。
// - 先备份库（见 README「备份与恢复」）。NWeb 运行中也可以执行（SQLite WAL，写入会等锁）。

import { pathToFileURL } from 'node:url';
import { openExistingDb, resetPassword, passwordProblem, RecoveryError } from '../src/recovery.mjs';

const USAGE = '用法：node scripts/reset-password.mjs <用户名> [--promote] [--db <库文件路径>]（密码会交互式询问，不能写在命令行上）';

export function parseArgs(argv) {
  const out = { username: null, promote: false, db: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--promote') out.promote = true;
    else if (a === '--db') { out.db = argv[++i] ?? null; if (!out.db) throw new RecoveryError(USAGE); }
    else if (a === '-h' || a === '--help') throw new RecoveryError(USAGE);
    else if (a.startsWith('-')) throw new RecoveryError(`不认识的参数（密码不能写在命令行上）。${USAGE}`);
    else if (out.username === null) out.username = a;
    else throw new RecoveryError(`参数太多了（密码不能写在命令行上）。${USAGE}`);
  }
  if (!out.username) throw new RecoveryError(USAGE);
  return out;
}

// 从终端读一行，不回显。只接受交互式终端（不从管道读，免得密码进了脚本和 shell 历史）。
function readHidden(prompt) {
  return new Promise((resolve, reject) => {
    const { stdin, stdout } = process;
    if (!stdin.isTTY) { reject(new RecoveryError('需要交互式终端（docker compose exec 默认就是；不要用 -T，也不要从管道传密码）')); return; }
    stdout.write(prompt);
    let buf = '';
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
      stdout.write('\n');
      if (err) reject(err); else resolve(buf);
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '\u0003' || ch === '\u0004') return done(new RecoveryError('已取消，什么都没改'));
        if (ch === '\u007f' || ch === '\b') { buf = [...buf].slice(0, -1).join(''); continue; }
        if (ch >= ' ') buf += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function main() {
  let db;
  try {
    const args = parseArgs(process.argv.slice(2));
    db = openExistingDb(args.db ?? process.env.NWEB_DB_PATH);
    console.log('提醒：改之前请先备份库文件（README「备份与恢复」）。');
    const pw1 = await readHidden('新密码：');
    const problem = passwordProblem(pw1);
    if (problem) throw new RecoveryError(problem);
    const pw2 = await readHidden('再输一遍：');
    if (pw1 !== pw2) throw new RecoveryError('两次输入的密码不一样，什么都没改');
    const r = await resetPassword(db, args.username, pw1, { promote: args.promote });
    console.log(`已重置用户 ${r.username}（id ${r.userId}）的密码；${r.sessionsRemoved} 个会话已失效。`);
    if (r.promoted) console.log(`已把 ${r.username} 设为管理员${r.wasDisabled ? '并重新启用' : ''}。`);
    else if (args.promote) console.log(`${r.username} 本来就是启用的管理员，角色没有变。`);
    else if (r.wasDisabled) console.log(`注意：${r.username} 现在是停用状态，仍然不能登录；需要的话加 --promote 或让其他管理员启用。`);
  } catch (err) {
    console.error(err instanceof RecoveryError ? err.message : '出错了，什么都没改（或只改了一部分，请检查）。');
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
