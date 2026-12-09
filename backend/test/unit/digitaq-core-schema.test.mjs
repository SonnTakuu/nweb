// digitaq-core 的 memos 存储给别的 App（Sora 单机等）建库时用 ensureMemosSchema；
// 这里核对：它建出的每张表、每一列，在 NWEB 迁移完的库里都有（两边结构一致，NWEB 的库可直接被 Sora 的「连 TYDD」读写）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/db.mjs';
import { ensureMemosSchema, expectedColumns, missingColumns, MEMOS_TABLES, EXTENSION_TABLES } from '#digitaq-core/memos/index.mjs';
import { tempDb } from './helpers.mjs';

test('digitaq-core 建的 memos 表结构 ⊆ NWEB 迁移后的结构', async () => {
  const t = tempDb();
  try {
    migrate(t.db);
    assert.deepEqual(missingColumns(t.db, await expectedColumns(DatabaseSync)), {});
    for (const name of [...MEMOS_TABLES, ...EXTENSION_TABLES]) {
      assert.ok(t.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name), name);
    }
    // 在 NWEB 的库上再跑一次 ensureMemosSchema 不新建任何表（幂等、不越界）。
    assert.deepEqual(ensureMemosSchema(t.db).created, []);
  } finally { t.cleanup(); }
});
