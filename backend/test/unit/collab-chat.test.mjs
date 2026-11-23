import { test } from 'node:test';
import assert from 'node:assert/strict';
import { family, say, clientId, sendVoice } from './chat-helpers.mjs';
import { DEFAULT_CHAT_CONFIG } from '../../src/chat/config.mjs';
import { parseWorkConfig } from '../../src/work/config.mjs';

const chatConfig = { ...DEFAULT_CHAT_CONFIG, assistant: { ...DEFAULT_CHAT_CONFIG.assistant, bridge: 'channel', agent: 'sora' } };
const work = parseWorkConfig({ NWEB_PM_AGENT: 'pm', NWEB_PM_AGENT_TOKEN: 'test-pm-token-012345678901', NWEB_WORK_CONNECTOR_TOKEN: 'test-connector-0123456789' }, { assistantAgent: 'sora' });

test('inbox PM messages retain both refs and notify collab without adapter queue', async () => {
  const f = await family({ chat: chatConfig, work });
  try {
    await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [f.users.boss.id] } });
    const chat = f.nweb.app.chat;
    const calls = [];
    chat.setCollab({ intake: 'inbox', active: (u, c) => u === f.users.boss.id && c.agent_bot === 'pm', view: () => ({ home: true }), validateRef: (ref) => ref, created: (v) => calls.push(v), conversation: () => {} });
    const p = chat.createAssistantConv(f.users.boss.id, { bot: 'pm', title: 'project' }).conversation;
    assert.equal(p.work, null);
    assert.deepEqual(p.collab, { home: true });
    const channel = f.nweb.app.chatModule.channelFor('pm');
    const queued = []; const enqueue = channel.enqueue.bind(channel);
    channel.enqueue = (...args) => { queued.push(args); return enqueue(...args); };
    const ref = { kind: 'ticket', id: 'T-001' };
    const wref = { kind: 'ask_card', cardId: 't_12345678' };
    const id = clientId();
    const sent = await say(f.b.boss, p.id, 'hi', { clientId: id, collabRef: ref, workRef: wref });
    assert.equal(sent.status, 201);
    assert.deepEqual(sent.body.message.collabRef, ref);
    assert.deepEqual(sent.body.message.workRef, wref);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].ref, ref);
    assert.equal(queued.length, 0);
    const retry = await say(f.b.boss, p.id, 'different', { clientId: id });
    assert.equal(retry.status, 200);
    assert.equal(calls.length, 1);
  } finally { f.nweb.app.chatModule.closeAll(); f.nweb.app.hub.stop(); f.nweb.app.work.stop(); f.nweb.cleanup(); }
});

test('lifecycle hooks, inbox isolation, agent intake and Sora remain separate', async () => {
  const f = await family({ chat: chatConfig, work });
  try {
    await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [f.users.boss.id] } });
    const chat = f.nweb.app.chat, uid = f.users.boss.id;
    const events = [], queue = [], published = [];
    const pm = f.nweb.app.chatModule.channelFor('pm');
    const enqueue = pm.enqueue.bind(pm); pm.enqueue = (...a) => { queue.push(a); return enqueue(...a); };
    const hub = f.nweb.app.hub, publish = hub.publish.bind(hub);
    hub.publish = (...a) => { published.push(a); return publish(...a); };
    const hooks = { intake: 'inbox', active: (u, c) => u === uid && c.agent_bot === 'pm', view: () => ({ home: true }),
      validateRef: (r) => { if (r.bad) throw new Error('invalid ref'); return r; },
      created: (x) => events.push(['created', x]), edited: (x) => events.push(['edited', x]), recalled: (x) => events.push(['recalled', x]),
      conversation: (x) => events.push([x.action, x]), transcribed: (x) => events.push(['transcribed', x]) };
    chat.setCollab(hooks);
    const home = chat.createAssistantConv(uid, { bot: 'pm', suppressCollab: true }).conversation;
    assert.equal(events.length, 0);
    const project = chat.createAssistantConv(uid, { bot: 'pm', title: 'before' }).conversation;
    assert.equal(events[0][0], 'create');
    chat.updateConversation(uid, project.id, { title: 'after' });
    assert.equal(events[1][1].conv.title, 'after');
    queue.length = 0; published.length = 0;
    await assert.rejects(chat.send(uid, project.id, { clientId: clientId(), text: 'bad', collabRef: { bad: true } }), /invalid ref/);
    const first = await chat.send(uid, project.id, { clientId: clientId(), text: 'hello' });
    chat.edit(uid, project.id, first.message.id, 'changed');
    chat.remove(uid, project.id, first.message.id, 'all');
    assert.deepEqual(events.slice(-3).map((e) => e[0]), ['created', 'edited', 'recalled']);
    assert.equal(events.at(-2)[1].msg.body, 'changed');
    assert.notEqual(events.at(-1)[1].msg.recalled_ms, null);
    chat.agentFor('pm').send({ conversationId: project.id, clientId: clientId(), text: 'reply' });
    assert.equal(queue.length, 0);
    assert.equal(published.some((x) => x[1] === 'assistant.status'), false);
    hooks.intake = 'agent';
    const ref = { kind: 'ticket', id: 'T-001' };
    const sent = await chat.send(uid, project.id, { clientId: clientId(), text: 'agent', collabRef: ref });
    assert.deepEqual(queue.at(-1)[1].message.collabRef, ref);
    assert.ok(published.some((x) => x[1] === 'assistant.status'));
    assert.deepEqual(chat.messages(uid, project.id).items.find((m) => m.id === sent.message.id).collabRef, ref);
    const before = events.length;
    const sora = chat.createAssistantConv(uid, { title: 'sora' }).conversation;
    await assert.rejects(chat.send(uid, sora.id, { clientId: clientId(), text: 'ordinary', collabRef: { bad: true } }), e => e.code === 'bad_collab_ref');
    await chat.send(uid, sora.id, { clientId: clientId(), text: 'ordinary' });
    assert.equal(events.length, before);
    assert.equal(Object.hasOwn(chat.get(uid, sora.id), 'collab'), false);
    chat.hide(uid, project.id);
    assert.equal(events.at(-1)[0], 'delete');
    assert.equal(events.at(-1)[1].conv.uid, project.id);
    chat.hide(uid, home.id);
  } finally { f.nweb.app.chat.transcriber.stop(); f.nweb.app.chatModule.closeAll(); f.nweb.app.hub.stop(); f.nweb.app.work.stop(); f.nweb.cleanup(); }
});

test('completed voice transcription notifies collab without queueing PM update', async () => {
  const f = await family({ chat: chatConfig, work });
  try {
    await f.b.boss.req('PUT', '/api/admin/work/pm-allow', { json: { allow: [f.users.boss.id] } });
    const chat = f.nweb.app.chat, calls = [], queue = [];
    chat.setBridges({ stt: { available: true, transcribe: async () => ({ text: 'transcribed', lang: 'zh' }) } });
    chat.setCollab({ intake: 'inbox', active: (u, c) => u === f.users.boss.id && c.agent_bot === 'pm', view: () => ({}), created: () => {}, transcribed: (x) => calls.push(x) });
    const p = chat.createAssistantConv(f.users.boss.id, { bot: 'pm', suppressCollab: true }).conversation;
    const pm = f.nweb.app.chatModule.channelFor('pm'), enqueue = pm.enqueue.bind(pm);
    pm.enqueue = (...a) => { queue.push(a); return enqueue(...a); };
    const voice = await sendVoice(f.b.boss, p.id);
    assert.equal(voice.status, 201);
    await chat.transcriber.idle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].msg.transcript, 'transcribed');
    assert.equal(calls[0].conv.uid, p.id);
    assert.equal(queue.length, 0);
  } finally { f.nweb.app.chat.transcriber.stop(); f.nweb.app.chatModule.closeAll(); f.nweb.app.hub.stop(); f.nweb.app.work.stop(); f.nweb.cleanup(); }
});
