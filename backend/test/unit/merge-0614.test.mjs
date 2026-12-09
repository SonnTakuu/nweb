// 0.6.14 合并（docs/19c-后端合并-0.6.14.md）：聊天里的「项目」（第二个 bot PM、连接器令牌）和视频推荐 R1 的「给 Sora 的读写口」
// 都在 /api/agent 下、都靠令牌认人。合并后要保证：三种令牌各管各的，PM 和连接器的令牌碰不到 Sora 的推荐读写口，反之亦然。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { family } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { parseWorkConfig } from '../../src/work/config.mjs';
import { MIGRATIONS } from '../../src/db.mjs';

const SORA_TOKEN = 'sora-agent-token-merge-0614-0123';
const PM_TOKEN = 'pm-agent-token-merge-0614-0123456';
const CONN_TOKEN = 'connector-token-merge-0614-012345';
const chatCfg = () => ({ ...DEFAULT_CHAT_CONFIG, agentTokens: [SORA_TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } });
const workCfg = () => parseWorkConfig({ NWEB_PM_AGENT: 'pm', NWEB_PM_AGENT_TOKEN: PM_TOKEN, NWEB_WORK_CONNECTOR_TOKEN: CONN_TOKEN }, { assistantAgent: 'sora' });

let f;
afterEach(() => { if (f) { f.nweb.app.chatModule.closeAll(); f.nweb.app.hub.stop(); f.nweb.app.work.stop(); f.nweb.cleanup(); f = null; } });
const as = (token) => (method, path, json) => browser(f.nweb, { headers: { authorization: `Bearer ${token}` } }).req(method, path, json === undefined ? {} : { json });

describe('0.6.14：项目（PM / 连接器）和推荐（Sora 读写口）的令牌互不越界', () => {
  test('Sora 的令牌能用推荐读写口；PM 的（环境变量的、管理员签发的）和连接器的都不行；连接器接口只认连接器令牌', async () => {
    f = await family({ chat: chatCfg(), work: workCfg() });
    assert.equal((await f.b.boss.req('PUT', '/api/admin/instance/reco', { json: { recoSoraAccess: true } })).status, 200);
    const minted = await f.b.boss.req('POST', '/api/admin/work/tokens', { json: { kind: 'pm', label: 'merge test' } });
    assert.equal(minted.status, 201);

    assert.equal((await as(SORA_TOKEN)('GET', '/api/agent/reco/members')).status, 200);
    for (const t of [PM_TOKEN, minted.body.token, CONN_TOKEN]) {
      assert.equal((await as(t)('GET', '/api/agent/reco/members')).status, 401, '只有主助手的令牌能读推荐');
    }
    // 各自的 bot 身份照旧
    assert.equal((await as(PM_TOKEN)('GET', '/api/agent/me')).body.bot.id, 'pm');
    assert.equal((await as(minted.body.token)('GET', '/api/agent/me')).body.bot.id, 'pm');
    assert.notEqual((await as(SORA_TOKEN)('GET', '/api/agent/me')).body.bot?.id, 'pm');
    assert.equal((await as(CONN_TOKEN)('GET', '/api/agent/me')).status, 401, '连接器令牌不是 bot 令牌');
    // 连接器接口：只认连接器令牌
    assert.equal((await as(CONN_TOKEN)('GET', '/api/work/connector/projects')).status, 200);
    for (const t of [SORA_TOKEN, PM_TOKEN]) assert.equal((await as(t)('GET', '/api/work/connector/projects')).status, 401);
  });

  test('项目功能没开（不写 NWEB_PM_AGENT）：推荐读写口照旧；/api/work 整组 404', async () => {
    f = await family({ chat: chatCfg() });
    assert.equal((await f.b.boss.req('PUT', '/api/admin/instance/reco', { json: { recoSoraAccess: true } })).status, 200);
    assert.equal((await as(SORA_TOKEN)('GET', '/api/agent/reco/members')).status, 200);
    assert.equal((await f.b.boss.req('GET', '/api/work')).status, 404);
    assert.equal((await as(PM_TOKEN)('GET', '/api/agent/me')).status, 401);
  });

  test('迁移：各条线的号各不相同、按号递增，v54 留给其他线', () => {
    const v = MIGRATIONS.map((m) => m.version);
    assert.equal(new Set(v).size, v.length, '没有重号');
    assert.deepEqual(v, [...v].sort((a, b) => a - b));
    assert.deepEqual(v.filter((x) => x >= 48), [48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 82, 83, 90, 91, 97, 98, 99, 101, 102, 103, 104, 105]);
  });
});
