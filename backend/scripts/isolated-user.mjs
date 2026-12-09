#!/usr/bin/env node
// 隔离账号（示例账号，给审核员用）管理（离线工具，只能在服务器上、对着库文件运行）：
//
//   docker compose exec -T nweb node scripts/isolated-user.mjs create <用户名> [--name <显示名>] < 密码文件或管道
//   docker compose exec nweb node scripts/isolated-user.mjs mark <用户名>      给已有普通账号设隔离标记（管理员不行）
//   docker compose exec nweb node scripts/isolated-user.mjs unmark <用户名>    取消隔离标记
//   docker compose exec nweb node scripts/isolated-user.mjs list              列出隔离账号
//
// - create：建一个普通用户（不是管理员）并设隔离标记；已有同名隔离账号则只重设密码并让它的会话失效；同名普通账号一律拒绝。
// - 密码只从标准输入读（第一行），不接受命令行参数、不写日志、不打印。至少 8 位。
// - 隔离账号只看得到自己和其他隔离账号的东西，家人也看不到它的东西（见 src/store/acl.mjs）。
// - 库文件：NWEB_DB_PATH（容器里已经设好），或 --db <路径>。不新建库、不跑迁移——先把新版镜像起起来（启动时迁移）再用。先备份库。

import { pathToFileURL } from 'node:url';
import { openExistingDb, createIsolatedUser, markIsolated, listIsolated, RecoveryError } from '../src/recovery.mjs';

const USAGE = '用法：node scripts/isolated-user.mjs create <用户名> [--name <显示名>] [--db <库文件>]（密码从标准输入读）| mark <用户名> | unmark <用户名> | list';

export function parseArgs(argv) {
  const out = { cmd: null, username: null, name: null, db: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--name') { out.name = argv[++i] ?? null; if (!out.name) throw new RecoveryError(USAGE); }
    else if (a === '--db') { out.db = argv[++i] ?? null; if (!out.db) throw new RecoveryError(USAGE); }
    else if (a.startsWith('-')) throw new RecoveryError(`不认识的参数（密码不能写在命令行上）。${USAGE}`);
    else rest.push(a);
  }
  [out.cmd, out.username] = rest;
  if (!['create', 'mark', 'unmark', 'list'].includes(out.cmd) || (out.cmd !== 'list' && !out.username) || rest.length > (out.cmd === 'list' ? 1 : 2)) throw new RecoveryError(USAGE);
  return out;
}

async function readStdinLine() {
  if (process.stdin.isTTY) throw new RecoveryError('密码要从标准输入传入（管道或文件），不要手敲在参数里');
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8').split(/\r?\n/)[0];
}

async function main() {
  let db;
  try {
    const args = parseArgs(process.argv.slice(2));
    db = openExistingDb(args.db ?? process.env.NWEB_DB_PATH);
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'nweb_isolated_user'`).get()) throw new RecoveryError('库里还没有隔离账号表：请先用 0.6.51 或更新的镜像启动一次服务（启动时自动迁移）');
    if (args.cmd === 'create') {
      const r = await createIsolatedUser(db, args.username, args.name, await readStdinLine());
      console.log(`${r.created ? '已建' : '已重设密码：'}隔离账号 ${r.username}（id ${r.userId}，普通用户，不是管理员）。`);
    } else if (args.cmd === 'mark' || args.cmd === 'unmark') {
      const r = markIsolated(db, args.username, args.cmd === 'mark');
      console.log(`${r.username}（id ${r.userId}）${args.cmd === 'mark' ? '已设为隔离账号，它的会话已失效' : '已取消隔离标记'}。`);
    } else {
      for (const u of listIsolated(db)) console.log(`${u.id}\t${u.username}\t${u.displayName}${u.disabled ? '\t（已停用）' : ''}`);
    }
  } catch (err) {
    console.error(err instanceof RecoveryError ? err.message : '出错了，什么都没改（或只改了一部分，请检查）。');
    process.exitCode = 1;
  } finally {
    try { db?.close(); } catch {}
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
