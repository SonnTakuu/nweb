// digitaq-core/memos：Memos 0.26.2 兼容的笔记（动态）存储。来源：NWEB 后端 src/store（0.6.42），代码原样，只改了引用路径。
//
// createMemosStore 把各部分按 NWEB createStore 的方式接好，给「只要笔记」的宿主（Sora 单机模式等）用。
// NWEB 自己仍在 store/index.mjs 里逐个创建（它还要接图库、候选卡等 NWEB 独有的部分），用的是同一批模块。
import { createInstance } from './instance.mjs';
import { createAttachments } from './attachments.mjs';
import { createReactions } from './reactions.mjs';
import { createInbox } from './inbox.mjs';
import { createMemoLocations } from './memo-location.mjs';
import { createSearch } from './search.mjs';
import { createRelations } from './relations.mjs';
import { createCoedit } from './coedit.mjs';
import { createMemos } from './memos.mjs';
import { createMemoUsers } from './users.mjs';

export { ensureMemosSchema, missingColumns, expectedColumns, MEMOS_TABLES, EXTENSION_TABLES, MEMOS_SCHEMA_VERSION, DEFAULT_REACTIONS } from './schema.mjs';
export { createMemos, PAGE_SIZE } from './memos.mjs';
export { createAttachments } from './attachments.mjs';
export { createCoedit } from './coedit.mjs';
export { createMemoUsers } from './users.mjs';
export { VISIBILITIES, VISIBILITY_TO_DB, VISIBILITY_FROM_DB } from './codec.mjs';
export * as acl from './acl.mjs';

/**
 * db：已建好表的 node:sqlite 库（见 ensureMemosSchema）；dataDir：附件文件目录；
 * users：可选，宿主的用户模块（要有 getById / findActiveByUsernames / getMany / isFamily），默认按 user 表只读。
 */
export function createMemosStore({ db, dataDir, users = null, now = null }) {
  const u = users || createMemoUsers(db);
  const instance = createInstance(db);
  const attachments = createAttachments({ db, dataDir });
  const reactions = createReactions(db);
  const inbox = createInbox(db);
  const locations = createMemoLocations(db);
  const search = createSearch({ db });
  attachments.hooks.memoFilesChanged = (ids) => search.syncInTx(ids);
  const relations = createRelations({ db });
  const coedit = createCoedit({ db, users: u, ...(now ? { now } : {}) });
  const memos = createMemos({ db, instance, attachments, reactions, inbox, users: u, locations, search, relations, coedit });
  return { db, users: u, instance, attachments, reactions, inbox, locations, search, relations, coedit, memos };
}
