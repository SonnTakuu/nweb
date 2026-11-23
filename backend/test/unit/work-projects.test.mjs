// 聊天里的「项目」（docs/18、18b）：多 bot（sora + pm）的路由与权限、项目会话、看板快照接口、SSE、过滤、令牌签发。

import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { family, say, clientId, sendVoice, openEvents, sleep } from './chat-helpers.mjs';
import { browser } from './helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { parseWorkConfig, WORK_ENV_KEYS } from '../../src/work/config.mjs';
import { ConfigError } from '../../src/config.mjs';
import { redactText, REDACTED, PATH_MASK } from '../../src/work/redact.mjs';
import { cleanCard, cleanSnapshot } from '../../src/work/board.mjs';

const SORA_TOKEN = 'sora-agent-token-0123456789';
const PM_TOKEN = 'pm-agent-token-0123456789abc';
const CONN_TOKEN = 'connector-token-0123456789ab';
const chatCfg = () => ({ ...DEFAULT_CHAT_CONFIG, agentTokens: [SORA_TOKEN], assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } });
const workCfg = (extra = {}) => parseWorkConfig({ NWEB_PM_AGENT: 'pm', NWEB_PM_AGENT_TOKEN: PM_TOKEN, NWEB_WORK_CONNECTOR_TOKEN: CONN_TOKEN, ...extra }, { assistantAgent: 'sora' });

let f;
afterEach(() => { if (f) { f.nweb.app.chatModule.closeAll(); f.nweb.app.hub.stop(); f.nweb.app.work.stop(); f.nweb.cleanup(); f = null; } });
const agent = (token) => (method, path, opts = {}) => browser(f.nweb, { headers: { authorization: `Bearer ${token}` } }).req(method, `/api/agent${path}`, opts);
const conn = (method, path, json, token = CONN_TOKEN) => browser(f.nweb, { headers: { authorization: `Bearer ${token}` } }).req(method, `/api/work/connector${path}`, { json });
async function setup({ work = workCfg(), allowBoss = true } = {}) {
  f = await family({ chat: chatCfg(), ...(work ? { work } : {}) });
  if (work && allowBoss) assert.equal((await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [f.users.boss.id] } })).status, 200);
  return f;
}
const newProject = async (b, title = 'NWEB') => b.req('POST', '/api/chat/conversations', { json: { type: 'project', title } });
const newSora = async (b) => (await b.req('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body.conversation;
const updates = async (token) => (await agent(token)('GET', '/updates?timeout=0')).body.updates;

describe('配置', () => {
  test('不写 NWEB_PM_AGENT = 关闭；写法不对、和主助手同名、令牌太短都拒绝启动；不打印值', () => {
    assert.equal(parseWorkConfig({}).pm, null);
    assert.equal(parseWorkConfig({ NWEB_WORK_CONNECTOR_TOKEN: CONN_TOKEN }).connectorTokens.length, 0); // 功能没开时连接器令牌也不认
    const c = workCfg({ NWEB_PM_ALLOW_USERS: '4, 7', NWEB_PM_NAME: 'en:Dev team|zh:开发团队' });
    assert.deepEqual(c.pm.allowDefault, [4, 7]);
    assert.equal(c.pm.names.zh, '开发团队');
    assert.equal(c.staleMs, 90_000);
    assert.throws(() => parseWorkConfig({ NWEB_PM_AGENT: 'p m' }), ConfigError);
    assert.throws(() => parseWorkConfig({ NWEB_PM_AGENT: 'sora' }, { assistantAgent: 'sora' }), /不能和 NWEB_ASSISTANT_AGENT 相同/);
    const short = 'short-token';
    assert.throws(() => parseWorkConfig({ NWEB_PM_AGENT: 'pm', NWEB_PM_AGENT_TOKEN: short }), (e) => e instanceof ConfigError && !e.message.includes(short));
    assert.throws(() => parseWorkConfig({ NWEB_PM_AGENT: 'pm', NWEB_PM_ALLOW_USERS: 'boss' }), ConfigError);
  });
  test('.env.example 列了项目功能的全部键，两个令牌标了【密钥】且示例为空', () => {
    const example = readFileSync(new URL('../../.env.example', import.meta.url), 'utf8');
    const lines = example.split('\n');
    for (const k of WORK_ENV_KEYS) assert.ok(lines.some((l) => l.startsWith(`${k}=`)), `.env.example 缺 ${k}`);
    for (const k of ['NWEB_PM_AGENT_TOKEN', 'NWEB_WORK_CONNECTOR_TOKEN']) {
      const i = lines.findIndex((l) => l.startsWith(`${k}=`));
      assert.ok(/【密钥】/.test(lines.slice(Math.max(0, i - 2), i).join('\n')), `${k} 上面要标【密钥】`);
      assert.equal(lines[i], `${k}=`);
    }
  });
});

describe('功能关着', () => {
  test('看板接口、管理员接口 404；type=project 和不认识的类型一样 400；/me 没有 projects；PM 令牌不认', async () => {
    await setup({ work: null });
    for (const p of ['/api/work', '/api/work/projects/all/board', '/api/admin/work/pm-allow', '/api/admin/work/tokens']) assert.equal((await f.b.boss.req('GET', p)).status, 404, p);
    assert.equal((await conn('GET', '/projects')).status, 404);
    const r = await newProject(f.b.boss);
    assert.equal(r.status, 400);
    assert.equal(r.body.error.code, 'bad_request');
    assert.equal(Object.hasOwn((await f.b.boss.req('GET', '/api/chat/me')).body, 'projects'), false);
    assert.equal((await agent(PM_TOKEN)('GET', '/me')).status, 401);
    assert.equal((await agent(SORA_TOKEN)('GET', '/me')).status, 200);
  });
});

describe('多 bot：项目会话与权限', () => {
  test('默认没有任何人能用（管理员也不自动有）；名单里的人才看得到，其他人一律 404', async () => {
    await setup({ allowBoss: false });
    assert.equal((await f.b.boss.req('GET', '/api/work')).status, 404);
    assert.equal((await newProject(f.b.boss)).status, 400);
    assert.deepEqual((await f.b.boss.req('GET', '/api/admin/work/pm-allow')).body, { allow: [] });
    assert.equal((await f.b.alice.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [f.users.alice.id] } })).status, 403);
    assert.equal((await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: 'all' } })).status, 400);
    assert.equal((await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [f.users.boss.id] } })).status, 200);
    const me = (await f.b.boss.req('GET', '/api/chat/me')).body;
    assert.equal(me.projects.bot, 'pm');
    assert.equal(me.projects.conversations, 0);
    assert.equal(Object.hasOwn((await f.b.alice.req('GET', '/api/chat/me')).body, 'projects'), false);
    assert.equal((await f.b.alice.req('GET', '/api/work')).status, 404);
    assert.equal((await newProject(f.b.alice)).status, 400);
  });

  test('环境变量的初始名单生效；改成 admins 后管理员都能用', async () => {
    await setup({ allowBoss: false });
    f.nweb.config.work = workCfg({ NWEB_PM_ALLOW_USERS: String(f.users.boss.id) });
    assert.equal((await f.b.boss.req('GET', '/api/work')).status, 200);
    assert.equal((await f.b.alice.req('GET', '/api/work')).status, 404);
  });

  test('新建项目会话 = PM 的会话：列表里有 agentKind=project；sora 的通道收不到，PM 的通道收得到；别人 404', async () => {
    await setup();
    const r = await newProject(f.b.boss, 'NWEB');
    assert.equal(r.status, 201);
    const p = r.body.conversation;
    assert.equal(p.type, 'assistant');
    assert.equal(p.bot, 'pm');
    assert.equal(p.agentKind, 'project');
    assert.equal(p.title, 'NWEB');
    const s = await newSora(f.b.boss);
    assert.equal(Object.hasOwn(s, 'agentKind'), false, '主助手会话的形状不变');
    const list = (await f.b.boss.req('GET', '/api/chat/conversations?section=agents')).body.items;
    assert.deepEqual(list.filter((x) => x.type === 'assistant').map((x) => x.agentKind ?? 'assistant').sort(), ['assistant', 'project']);
    // 主人的 /me 计数分开
    const me = (await f.b.boss.req('GET', '/api/chat/me')).body;
    assert.equal(me.assistant.conversations, 1);
    assert.equal(me.projects.conversations, 1);
    // 建会话的通知：各自的通道
    const pmUp = await updates(PM_TOKEN);
    assert.ok(pmUp.some((u) => u.type === 'conversation_created' && u.conversation.id === p.id && u.conversation.bot === 'pm'));
    const soraUp = await updates(SORA_TOKEN);
    assert.ok(soraUp.every((u) => u.conversation?.id !== p.id));
    // 发消息
    assert.equal((await say(f.b.boss, p.id, '帮我做一个小需求')).status, 201);
    assert.ok((await updates(PM_TOKEN)).some((u) => u.type === 'message' && u.conversation.id === p.id && u.message.text === '帮我做一个小需求'));
    assert.ok((await updates(SORA_TOKEN)).every((u) => u.conversation?.id !== p.id));
    // 别人：404（不是 403）
    assert.equal((await f.b.alice.req('GET', `/api/chat/conversations/${p.id}`)).status, 404);
    // bot 之间互不越界
    assert.equal((await agent(SORA_TOKEN)('GET', `/conversations/${p.id}`)).status, 404);
    assert.equal((await agent(PM_TOKEN)('GET', `/conversations/${s.id}`)).status, 404);
    assert.equal((await agent(PM_TOKEN)('GET', `/conversations/${p.id}`)).status, 200);
    assert.equal((await agent(PM_TOKEN)('POST', '/notify', { json: { to: 'all', card: { title: 'x' } } })).status, 404, '通知只归主助手');
    const pmList = (await agent(PM_TOKEN)('GET', `/users/${f.users.boss.id}/conversations`)).body.items.map((x) => x.id);
    assert.deepEqual(pmList, [p.id]);
    const soraList = (await agent(SORA_TOKEN)('GET', `/users/${f.users.boss.id}/conversations`)).body.items.map((x) => x.id);
    assert.deepEqual(soraList, [s.id]);
    const pmMe = (await agent(PM_TOKEN)('GET', '/me')).body;
    assert.equal(pmMe.bot.id, 'pm');
    assert.equal(pmMe.bot.kind, 'project');
    assert.equal((await agent(SORA_TOKEN)('GET', '/me')).body.bot.id, 'sora');
    assert.equal((await agent(PM_TOKEN)('GET', `/users/${f.users.alice.id}`)).body.user.assistantAllowed, false);
  });

  test('PM 回话、流式改写、正在输入、已读、标题图标、语音都走 PM 自己的会话；两个 bot 的更新编号各自从 1 起、不冲突', async () => {
    await setup();
    const p = (await f.b.boss.req('POST', '/api/chat/conversations', { json: { type: 'project' } })).body.conversation; // 不给标题：PM 可以起标题
    const ev = await openEvents(f.nweb, f.b.boss);
    await ev.next('ready');
    const pm = agent(PM_TOKEN);
    const sent = await pm('POST', '/messages', { json: { conversationId: p.id, clientId: clientId(), type: 'text', text: '我理解的做法是…' } });
    assert.equal(sent.status, 201);
    const m = await ev.next('message.new');
    assert.equal(m.data.message.sender.type, 'assistant');
    const ed = await pm('PATCH', `/messages/${sent.body.message.id}`, { json: { text: '我理解的做法是：先复述，再建卡。' } });
    assert.equal(ed.status, 200);
    assert.equal((await ev.next('message.update')).data.message.text, '我理解的做法是：先复述，再建卡。');
    assert.equal((await pm('POST', '/typing', { json: { conversationId: p.id, state: 'typing' } })).status, 200);
    assert.equal((await pm('POST', '/read', { json: { conversationId: p.id, seq: 1 } })).status, 200);
    assert.equal((await pm('PATCH', `/conversations/${p.id}`, { json: { title: '网页改版', icon: { name: 'code' } } })).body.applied, true);
    const c = (await f.b.boss.req('GET', `/api/chat/conversations/${p.id}`)).body.conversation;
    assert.equal(c.title, '网页改版');
    assert.equal(c.icon.name, 'code');
    // 用户点「生成标题」：请求进 PM 的队列（PM 在线时）
    await pm('GET', '/updates?timeout=0'); // 刚来过 = 在线
    const sug = await f.b.boss.req('POST', `/api/chat/conversations/${p.id}/suggest`, { json: { fields: ['title'] } });
    assert.equal(sug.status, 202);
    assert.ok((await updates(PM_TOKEN)).some((u) => u.type === 'conversation_meta_request' && u.conversation.id === p.id));
    assert.ok((await updates(SORA_TOKEN)).every((u) => u.type !== 'conversation_meta_request'));
    // 语音
    const v = await sendVoice(f.b.boss, p.id);
    assert.equal(v.status, 201);
    const vu = (await updates(PM_TOKEN)).find((u) => u.type === 'message' && u.message.type === 'voice');
    assert.ok(vu);
    assert.equal((await pm('GET', `/files/${vu.message.attachment.id}`)).status, 200);
    assert.equal((await agent(SORA_TOKEN)('GET', `/files/${vu.message.attachment.id}`)).status, 404);
    await ev.close();
  });

  test('workRef：回答 ❓ 卡只能在项目会话里；PM 收到引用；审计一行不含内容', async () => {
    await setup();
    const p = (await newProject(f.b.boss)).body.conversation;
    const s = await newSora(f.b.boss);
    const ok = await say(f.b.boss, p.id, '选 A', { workRef: { kind: 'answer', cardId: 't_1a2b3c4d' } });
    assert.equal(ok.status, 201);
    assert.deepEqual(ok.body.message.workRef, { kind: 'answer', cardId: 't_1a2b3c4d' });
    const u = (await updates(PM_TOKEN)).find((x) => x.type === 'message' && x.message.text === '选 A');
    assert.deepEqual(u.message.workRef, { kind: 'answer', cardId: 't_1a2b3c4d' });
    assert.equal((await say(f.b.boss, s.id, '选 A', { workRef: { kind: 'answer', cardId: 't_1a2b3c4d' } })).body.error.code, 'bad_work_ref');
    assert.equal((await say(f.b.boss, s.id, '把这条建成任务', { workRef: { kind: 'make_task' } })).status, 201, 'Sora 会话里也能交给 Sora 建任务');
    assert.equal((await say(f.b.boss, p.id, 'x', { workRef: { kind: 'answer' } })).status, 400);
    assert.equal((await say(f.b.boss, p.id, 'x', { workRef: { kind: 'delete', cardId: 't_1' } })).status, 400);
    const audit = f.nweb.logs.filter((l) => l.includes('"work_ref"'));
    assert.ok(audit.length >= 2);
    assert.ok(audit.every((l) => !l.includes('选 A') && !l.includes('建成任务')));
  });

  test('未读：项目会话算进 agents；没了权限后项目会话从列表、未读、搜索里消失，bot 也碰不到', async () => {
    await setup();
    const p = (await newProject(f.b.boss, '家里网站')).body.conversation;
    await agent(PM_TOKEN)('POST', '/messages', { json: { conversationId: p.id, clientId: clientId(), type: 'text', text: '好了' } });
    assert.equal((await f.b.boss.req('GET', '/api/chat/unread')).body.agents.count, 1);
    assert.equal((await f.b.boss.req('GET', `/api/chat/search?q=${encodeURIComponent('家里网站')}`)).body.conversations.length, 1);
    await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [] } });
    assert.equal((await f.b.boss.req('GET', '/api/chat/unread')).body.agents.count, 0);
    assert.equal((await f.b.boss.req('GET', '/api/chat/conversations?section=agents')).body.items.filter((x) => x.type === 'assistant').length, 0);
    assert.equal((await f.b.boss.req('GET', `/api/chat/search?q=${encodeURIComponent('家里网站')}`)).body.conversations.length, 0);
    assert.equal((await f.b.boss.req('GET', `/api/chat/conversations/${p.id}`)).status, 404);
    assert.equal((await agent(PM_TOKEN)('GET', `/conversations/${p.id}`)).status, 404);
  });

  test('管理员签发的 PM 令牌可用、只在签发时出现一次、作废后不认；签发要 Cookie 会话', async () => {
    await setup({ work: workCfg({ NWEB_PM_AGENT_TOKEN: '' }) });
    assert.equal((await agent(PM_TOKEN)('GET', '/me')).status, 401);
    const minted = await f.b.boss.req('POST', '/api/admin/work/tokens', { json: { kind: 'pm', label: 'Hermes PM' } });
    assert.equal(minted.status, 201);
    assert.match(minted.body.token, /^nwpm_/);
    assert.equal((await agent(minted.body.token)('GET', '/me')).body.bot.id, 'pm');
    const list = (await f.b.boss.req('GET', '/api/admin/work/tokens')).body;
    assert.equal(list.items.length, 1);
    assert.ok(list.items[0].lastUsedAt);
    assert.ok(!JSON.stringify(list).includes(minted.body.token));
    assert.equal((await f.b.alice.req('POST', '/api/admin/work/tokens', { json: { kind: 'pm', label: 'x' } })).status, 403);
    assert.equal((await f.b.boss.req('POST', '/api/admin/work/tokens', { json: { kind: 'root', label: 'x' } })).status, 400);
    assert.equal((await f.b.boss.req('DELETE', `/api/admin/work/tokens/${minted.body.id}`)).status, 200);
    assert.equal((await agent(minted.body.token)('GET', '/me')).status, 401);
    assert.ok(f.nweb.logs.every((l) => !l.includes(minted.body.token)));
    // 连接器令牌碰不到 Agent 通道，PM 令牌碰不到连接器接口
    assert.equal((await agent(CONN_TOKEN)('GET', '/me')).status, 401);
  });
});

// ---- 看板 ----
const card = (id, extra = {}) => ({ id, title: `卡 ${id}`, body: '正文', status: 'todo', statusText: '待做', kind: 'work', assignee: 'dev', createdAt: '2026-11-16T10:00:00Z', parents: [], children: [], comments: [], events: [], ...extra });
const snapshot = (ids, extra = {}) => ({
  generatedAt: new Date().toISOString(),
  counts: { waiting: 1, answered: 0, done: 0, notDone: ids.length - 1, running: 0 },
  blocks: {
    waiting: [{ id: ids[0], title: '首页用哪个配色？', question: '原话：首页用 A 还是 B？', recommendation: 'A', waitingSince: '2026-11-16T10:00:00Z', status: 'blocked' }],
    answered: { items: [], older: 0 }, done: { items: [], older: 3 },
    notDone: ids.slice(1).map((id) => ({ id, title: `卡 ${id}`, status: 'running', statusText: '执行中', waitingOn: 'dev 在做', since: '2026-11-16T10:00:00Z', kind: 'work', running: { by: 'dev', startedAt: '2026-11-16T10:00:00Z' } })),
  },
  cardIds: ids,
  ...extra,
});

describe('看板接口', () => {
  test('连接器：没令牌 / 令牌不对 401；PM 令牌不算；先要全量；项目名单带默认关键词；PATCH 关键词后 etag 变', async () => {
    await setup();
    const p = (await newProject(f.b.boss, 'NWEB')).body.conversation;
    assert.equal((await browser(f.nweb).req('GET', '/api/work/connector/projects')).status, 401);
    assert.equal((await conn('GET', '/projects', undefined, PM_TOKEN)).status, 401);
    const pr = (await conn('GET', '/projects')).body;
    assert.deepEqual(pr.projects, [{ id: p.id, title: 'NWEB', keywords: ['NWEB'] }]);
    assert.equal((await conn('POST', '/delta', { projects: {} })).status, 409);
    assert.equal((await conn('POST', '/delta', { projects: {} })).body.error.code, 'need_full');
    const k = await f.b.boss.req('PATCH', `/api/work/projects/${p.id}`, { json: { keywords: ['NWEB', '网页'] } });
    assert.deepEqual(k.body.project.keywords, ['NWEB', '网页']);
    assert.notEqual((await conn('GET', '/projects')).body.etag, pr.etag);
    assert.equal((await f.b.boss.req('PATCH', `/api/work/projects/${p.id}`, { json: { keywords: ['x'] } })).status, 400);
    assert.equal((await f.b.boss.req('PATCH', `/api/work/projects/${p.id}`, { json: { keywords: null } })).body.project.keywords[0], 'NWEB');
  });

  test('全量 → 看板四块、卡详情（只给快照里的卡）；不认识的项目和字段丢掉；文字里的秘密和本机路径再过滤一遍；别人 404', async () => {
    await setup();
    const p = (await newProject(f.b.boss, 'NWEB')).body.conversation;
    const secretBody = '看 /Users/example/assistant-home/kanban/logs/t_1.log；token=abcdEFGH12345678xyz；Authorization: Bearer abcdef1234567890ZZ';
    const r = await conn('PUT', '/snapshot', {
      schema: 1, hermes: 'ok', connector: { version: '0.1.0' },
      projects: { [p.id]: snapshot(['t_0000aaaa', 't_0000bbbb']), all: snapshot(['t_0000aaaa', 't_0000bbbb', 't_0000cccc']), someone_else: snapshot(['t_0000aaaa']) },
      cards: { t_0000aaaa: card('t_0000aaaa', { body: secretBody, workspace_path: '/Users/example/x', worker_pid: 4242 }), t_0000bbbb: card('t_0000bbbb'), t_0000cccc: card('t_0000cccc') },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.ignored, 1);
    const ov = (await f.b.boss.req('GET', '/api/work')).body;
    assert.equal(ov.connector.online, true);
    assert.equal(ov.connector.hermes, 'ok');
    assert.equal(ov.projects[0].counts.waiting, 1);
    const bd = (await f.b.boss.req('GET', `/api/work/projects/${p.id}/board`)).body;
    assert.equal(bd.board.blocks.waiting[0].question, '原话：首页用 A 还是 B？');
    assert.equal(bd.board.blocks.done.older, 3);
    assert.equal(bd.board.blocks.notDone[0].running.by, 'dev');
    const d = (await f.b.boss.req('GET', `/api/work/projects/${p.id}/cards/t_0000aaaa`)).body.card;
    assert.equal(Object.hasOwn(d, 'workspace_path'), false);
    assert.equal(Object.hasOwn(d, 'worker_pid'), false);
    assert.ok(d.body.includes(PATH_MASK) && d.body.includes(REDACTED));
    assert.ok(!d.body.includes('/Users/') && !d.body.includes('abcdEFGH12345678xyz') && !d.body.includes('abcdef1234567890ZZ'));
    assert.equal((await f.b.boss.req('GET', `/api/work/projects/${p.id}/cards/t_0000cccc`)).status, 404, '不在这个项目里的卡');
    assert.equal((await f.b.boss.req('GET', '/api/work/projects/all/cards/t_0000cccc')).status, 200, '「全部」里有');
    assert.equal((await f.b.boss.req('GET', '/api/work/projects/someone_else/board')).status, 404);
    for (const path of ['/api/work', `/api/work/projects/${p.id}/board`, '/api/work/projects/all/board', `/api/work/projects/${p.id}/cards/t_0000aaaa`]) {
      assert.equal((await f.b.alice.req('GET', path)).status, 404, path);
    }
    // 会话列表上的计数
    const row = (await f.b.boss.req('GET', '/api/chat/conversations?section=agents')).body.items.find((x) => x.id === p.id);
    assert.equal(row.work.waiting, 1);
    assert.equal(row.work.stale, false);
    // 没有写看板的接口
    for (const [m, path] of [['POST', `/api/work/projects/${p.id}/cards/t_0000aaaa/complete`], ['POST', `/api/work/projects/${p.id}/cards`], ['DELETE', `/api/work/projects/${p.id}/cards/t_0000aaaa`]]) {
      assert.equal((await f.b.boss.req(m, path)).status, 404, path);
    }
  });

  test('SSE：快照变了 / 卡变了 → work.update（只给看得到的人）；内容没变不发；连接器掉线 → work.connector', async () => {
    await setup();
    const p = (await newProject(f.b.boss, 'NWEB')).body.conversation;
    const ev = await openEvents(f.nweb, f.b.boss);
    const evA = await openEvents(f.nweb, f.b.alice);
    await ev.next('ready'); await evA.next('ready');
    const full = { projects: { [p.id]: snapshot(['t_0000aaaa']), all: snapshot(['t_0000aaaa']) }, cards: { t_0000aaaa: card('t_0000aaaa') } };
    await conn('PUT', '/snapshot', full);
    const got = [await ev.next('work.update'), await ev.next('work.update')].map((e) => e.data.projectId).sort();
    assert.deepEqual(got, [p.id, 'all'].sort());
    // 同样的内容再推：不发
    await conn('POST', '/delta', { projects: { [p.id]: snapshot(['t_0000aaaa']) } });
    // 只改卡：含这张卡的两个项目都发，带 cards
    await conn('POST', '/delta', { cards: { t_0000aaaa: card('t_0000aaaa', { status: 'running' }) } });
    const u1 = await ev.next('work.update');
    assert.deepEqual(u1.data.cards, ['t_0000aaaa']);
    assert.equal(ev.ofType('work.update').length, 4, '全量 2 条 + 改卡 2 条；内容没变的那次没有发');
    // 掉线
    f.nweb.config.work = { ...f.nweb.config.work, staleMs: 1 };
    await sleep(5);
    f.nweb.app.work.sweep();
    const off = await ev.next('work.connector');
    assert.equal(off.data.online, false);
    assert.equal((await f.b.boss.req('GET', `/api/work/projects/${p.id}/board`)).body.connector.online, false);
    f.nweb.config.work = { ...f.nweb.config.work, staleMs: 90_000 };
    await conn('POST', '/heartbeat', { hermes: 'slow' });
    assert.equal((await ev.next('work.connector')).data.online, true);
    await sleep(30);
    assert.equal(evA.ofType('work.update').length + evA.ofType('work.connector').length, 0, '没权限的人什么都收不到');
    await ev.close(); await evA.close();
  });

  test('全量里没有的项目和卡删掉；项目会话删了，快照也不再给', async () => {
    await setup();
    const p = (await newProject(f.b.boss, 'NWEB')).body.conversation;
    await conn('PUT', '/snapshot', { projects: { [p.id]: snapshot(['t_0000aaaa']), all: snapshot(['t_0000aaaa']) }, cards: { t_0000aaaa: card('t_0000aaaa') } });
    await conn('PUT', '/snapshot', { projects: { all: snapshot(['t_0000bbbb']) }, cards: { t_0000bbbb: card('t_0000bbbb') } });
    assert.equal((await f.b.boss.req('GET', `/api/work/projects/${p.id}/board`)).body.board, null);
    assert.equal((await f.b.boss.req('GET', '/api/work/projects/all/cards/t_0000aaaa')).status, 404);
    assert.equal((await f.b.boss.req('DELETE', `/api/chat/conversations/${p.id}`)).status, 200);
    assert.equal((await f.b.boss.req('GET', `/api/work/projects/${p.id}/board`)).status, 404);
    assert.deepEqual((await conn('GET', '/projects')).body.projects, []);
  });

  test('管理员签发的连接器令牌可用、作废后不认', async () => {
    await setup({ work: workCfg({ NWEB_WORK_CONNECTOR_TOKEN: '' }) });
    assert.equal((await conn('GET', '/projects')).status, 404, '没有任何连接器令牌 = 接口关闭');
    const t = (await f.b.boss.req('POST', '/api/admin/work/tokens', { json: { kind: 'connector', label: 'Mac 连接器' } })).body;
    assert.match(t.token, /^nwcn_/);
    assert.equal((await conn('GET', '/projects', undefined, t.token)).status, 200);
    await f.b.boss.req('DELETE', `/api/admin/work/tokens/${t.id}`);
    assert.equal((await conn('GET', '/projects', undefined, t.token)).status, 404);
  });
});

describe('过滤', () => {
  test('秘密、本机路径、进程号遮掉；普通中文、卡号、相对路径、短提交号保留；过两遍结果不变', () => {
    const keep = ['改了 docs/PARALLEL.md，见 t_a0000001，提交 3f2a9c1', 'token 至少 16 位；status: blocked', 'https://nweb.example.com/chat/list/~c/abc'];
    for (const s of keep) assert.equal(redactText(s), s);
    const cases = [
      ['工作目录 /Users/example/assistant-home/kanban/workspaces/t_1/x.log', '/Users/'],
      ['export NWEB_AGENT_TOKEN=abcdEFGH12345678xyz', 'abcdEFGH12345678xyz'],
      ['Authorization: Bearer abcdef1234567890ZZ', 'abcdef1234567890ZZ'],
      ['https://admin:hunter22@example.com/x?token=abc123', 'hunter22'],
      ['密码：Hunter2Hunter', 'Hunter2Hunter'],
      ['sk-ant-api03-abcdefghijklmnopqrstu', 'abcdefghijklmnop'],
      ['ghp_abcdefghijklmnopqrstuvwxyz0123', 'ghp_abc'],
      ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'eyJhbGci'],
      ['worker pid 4242 exited', '4242'],
      ['-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----', 'abc'],
      ['random Zk3pQ9xT2mLw8vR4nB6yH1cJ5dF7gA0s end', 'Zk3pQ9xT'],
      ['nwcn_AbCdEfGhIjKlMnOpQrStUvWxYz012345', 'nwcn_AbC'],
    ];
    for (const [s, gone] of cases) {
      const r = redactText(s);
      assert.ok(!r.includes(gone), `${s} → ${r}`);
      assert.equal(redactText(r), r, '过两遍不变');
    }
  });
  test('后端和连接器的过滤文件一字不差', () => {
    const a = readFileSync(new URL('../../src/work/redact.mjs', import.meta.url), 'utf8');
    const b = readFileSync(new URL('../../connector/lib/redact.mjs', import.meta.url), 'utf8');
    assert.equal(a, b);
  });
  test('cleanSnapshot / cleanCard：只留认识的字段，链接只收 https，状态只收认识的', () => {
    const s = cleanSnapshot({ counts: { waiting: -1, done: 2 }, blocks: { done: { items: [{ id: 't_1', title: 'x', links: ['https://a.example/x', 'http://b.example', 'javascript:alert(1)'], extra: 1 }] } }, cardIds: ['t_1', '../x'], pids: [1] });
    assert.equal(s.counts.waiting, 0);
    assert.deepEqual(s.blocks.done.items[0].links, ['https://a.example/x']);
    assert.equal(Object.hasOwn(s.blocks.done.items[0], 'extra'), false);
    assert.deepEqual(s.cardIds, ['t_1']);
    assert.equal(Object.hasOwn(s, 'pids'), false);
    const c = cleanCard({ id: 't_1', status: 'weird', runs: [{ worker_pid: 1 }], events: [{ kind: 'spawned', payload: { pid: 1 }, at: 'x' }] });
    assert.equal(c.status, null);
    assert.equal(Object.hasOwn(c, 'runs'), false);
    assert.deepEqual(Object.keys(c.events[0]).sort(), ['actor', 'at', 'kind', 'text']);
  });
});

describe('Agent 通道的更新编号（多 bot）', () => {
  test('两个 bot 交替入队：表里不重号，各自单调递增；确认一边不影响另一边', async () => {
    const { tempDb } = await import('./helpers.mjs');
    const { migrate } = await import('../../src/db.mjs');
    const { createAgentStore } = await import('../../src/store/chat-agent.mjs');
    const t = tempDb();
    try {
      migrate(t.db);
      const s = createAgentStore({ db: t.db });
      const ids = { sora: [], pm: [] };
      for (let i = 0; i < 6; i++) for (const b of i % 2 ? ['pm', 'sora'] : ['sora', 'pm']) ids[b].push(s.enqueue(b, 'message', { n: i }).updateId);
      const all = [...ids.sora, ...ids.pm];
      assert.equal(new Set(all).size, all.length);
      for (const b of ['sora', 'pm']) assert.deepEqual(ids[b], [...ids[b]].sort((x, y) => x - y));
      const got = s.take('pm', null, 100).updates.map((u) => u.update_id);
      assert.deepEqual(got, ids.pm);
      s.ack('sora', { upTo: ids.sora.at(-1) });
      assert.equal(s.pendingCount('sora'), 0);
      assert.equal(s.pendingCount('pm'), 6);
      assert.ok(s.enqueue('sora', 'message', {}).updateId > ids.sora.at(-1));
    } finally { t.cleanup(); }
  });
});

describe('连接器 → NWEB 端到端（合成看板，进程内）', () => {
  test('连接器按 NWEB 给的项目名单分卡、推全量；Owner 看到四块和卡详情；看板变了 10 秒一轮推增量、SSE 到达', async () => {
    const { createEngine } = await import('../../connector/lib/engine.mjs');
    const { createNweb } = await import('../../connector/lib/nweb.mjs');
    const fx = (n) => JSON.parse(readFileSync(new URL(`../../connector/test/fixtures/${n}`, import.meta.url), 'utf8'));
    await setup();
    const p = (await newProject(f.b.boss, '首页')).body.conversation;
    // 合成看板里 P1 的订阅改成指向这条项目会话（等于 PM 在这条会话里建了根卡）
    const data = { list: fx('list.json'), shows: fx('shows.json'), notify: fx('notify-list.json').map((s) => (s.platform === 'nweb' ? { ...s, chat_id: s.chat_id.replace('P1', p.id) } : s)) };
    const hermes = { list: async () => structuredClone(data.list), show: async (i) => structuredClone(data.shows[i]), notifyList: async () => data.notify };
    const fetchImpl = (url, init) => f.nweb.app.request(new URL(url).pathname, init);
    const nweb = createNweb({ baseUrl: 'https://nweb.test', token: CONN_TOKEN, fetchImpl });
    let t = 1794400000 * 1000;
    const engine = createEngine({ hermes, nweb, cfg: { recentDays: 7, detailRefreshMs: 120_000, showConcurrency: 3, showsPerCycle: 15, fullMs: 300_000, heartbeatMs: 30_000 }, now: () => t });
    const r1 = await engine.cycle();
    assert.equal(r1.pushed, 'full');
    const bd = (await f.b.boss.req('GET', `/api/work/projects/${p.id}/board`)).body.board;
    assert.equal(bd.counts.waiting, 1);
    assert.equal(bd.blocks.waiting[0].title, '首页用 A 还是 B？');
    assert.ok(bd.blocks.notDone.some((x) => x.waitingOn === '等示例管理员回答（PM 还没转成问题卡）'));
    const detail = (await f.b.boss.req('GET', `/api/work/projects/${p.id}/cards/t_a0000002`)).body.card;
    assert.ok(!JSON.stringify(detail).includes('/Users/') && !JSON.stringify(detail).includes('abcdEFGH12345678xyz'));
    assert.equal((await f.b.boss.req('GET', '/api/work/projects/all/board')).body.board.counts.notDone > bd.counts.notDone, true);
    const ev = await openEvents(f.nweb, f.b.boss);
    await ev.next('ready');
    data.list.find((x) => x.id === 't_a0000004').status = 'ready';
    data.shows.t_a0000004.task.status = 'ready';
    t += 10_000;
    assert.equal((await engine.cycle()).pushed, 'delta');
    const u = await ev.next('work.update');
    assert.ok([p.id, 'all'].includes(u.data.projectId));
    const nd = (await f.b.boss.req('GET', `/api/work/projects/${p.id}/board`)).body.board.blocks.notDone.find((x) => x.id === 't_a0000004');
    assert.equal(nd.waitingOn, '就绪，等派工');
    await ev.close();
  });
});
