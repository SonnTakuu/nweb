#!/usr/bin/env node
// 一次性迁移：把「默认全员参与的作者」（实例设置 nweb.autoParticipantsAuthor）已发布、非「仅自己可见」的动态，
// 补进所有家庭成员（普通成员和管理员，正常状态，不含访客、停用、隔离账号）的参与者名单。只加不删。
//
//   docker compose exec nweb node scripts/sync-auto-participants.mjs [--db <库文件路径>] [--apply] [--force]
//
// 默认只预演：打印会改几条、哪些动态，不写库。带 --apply 才写；写成功后在实例设置 migration.autoParticipants
// 记一次「已迁移」标记（作者 id 和时间）。已迁移后再跑只提示并不改（重跑会把作者手动去掉的人加回来），--force 才重来。
// 动手前先冷备库（停写或 sqlite3 .backup 出一份，并确认能还原）。库文件：NWEB_DB_PATH 或 --db。
import { tmpdir } from 'node:os';
import { openExistingDb } from '../src/recovery.mjs';
import { createStore } from '../src/store/index.mjs';

const MARK = 'migration.autoParticipants';
const argv = process.argv;
const flag = (f) => argv.includes(f);
const i = argv.indexOf('--db');
const db = openExistingDb(i > 0 ? argv[i + 1] : process.env.NWEB_DB_PATH);
const store = createStore({ db, dataDir: tmpdir() });
console.log('提示：请先冷备库（备份并确认能还原）再用 --apply。');
const author = store.coedit.autoAuthorId();
if (author === null) { console.log('没有配置默认全员参与的作者（或用户名找不到），什么也没改'); process.exit(0); }
const done = store.instanceSettings.get(MARK)?.value;
if (done && !flag('--force')) {
  console.log(`已迁移（作者 id ${done.authorId}，${done.at}），什么也没改。确要重来（会把手动去掉的人加回）请加 --force`);
  process.exit(0);
}
if (!flag('--apply')) {
  const uids = store.coedit.syncAuto(null, { dry: true });
  console.log(`预演（没有写库）：作者 id ${author}，会改 ${uids.length} 条动态${uids.length ? '：' + uids.join(', ') : ''}。确认后加 --apply`);
  process.exit(0);
}
const n = store.coedit.syncAuto();
store.instanceSettings.set(MARK, { authorId: author, at: new Date().toISOString(), changed: n });
console.log(`作者 id ${author}：补了 ${n} 条动态的参与者名单，已记「已迁移」标记`);
