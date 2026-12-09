// T-334：服务这边收掉 Agent 通道（关停、改了助手设置换通道）时，挂着的长轮询回一页空的，不回 superseded——
// Hermes 的 nweb 插件把 superseded 当成「被别的实例顶替」而永久停下；只有真被另一个连接顶替才回 superseded。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgentChannel } from '../../src/chat/agent.mjs';
import { createAgentStore } from '../../src/store/chat-agent.mjs';
import { migrate } from '../../src/db.mjs';
import { tempDb } from './helpers.mjs';

test('关停时长轮询不回 superseded：回空页；真被顶替仍回 superseded', async (t) => {
  const tdb = tempDb();
  t.after(() => tdb.cleanup());
  migrate(tdb.db);
  const ch = createAgentChannel({ agentStore: createAgentStore({ db: tdb.db }), bot: 'sora' });

  const pending = ch.poll(null, 30);
  ch.close();
  const r = await pending;
  assert.deepEqual(r.updates, []);
  assert.equal(r.closed, undefined);
  assert.equal(r.supersededBy, undefined);

  // 真顶替：第二个连接进来，第一个仍收到 superseded（带顶替者信息）
  const first = ch.poll(null, 30, undefined, { tokenIndex: 0, addr: '203.0.113.7' });
  const second = ch.poll(null, 0, undefined, { tokenIndex: 0, addr: '203.0.113.7' });
  const r1 = await first;
  assert.equal(r1.closed, 'superseded');
  assert.equal(r1.supersededBy.sameToken, true);
  await second;
  ch.close(); // 没有挂着的长轮询时关停不出错
});
