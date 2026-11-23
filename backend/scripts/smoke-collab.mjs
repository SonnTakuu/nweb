// Ephemeral loopback-only HTTP exercise. No environment file or real upstream is read.
import assert from 'node:assert/strict';
import { serve } from '@hono/node-server';
import { randomBytes } from 'node:crypto';
import { writeFileSync, chmodSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { family } from '../test/unit/chat-helpers.mjs';
import { parseWorkConfig } from '../src/work/config.mjs';

const keep = process.argv.includes('--listen');
const tempRoot = process.env.HERMES_KANBAN_WORKSPACE || fileURLToPath(new URL('../logs/', import.meta.url));
mkdirSync(tempRoot, { recursive: true });
process.env.TMPDIR = tempRoot;
const f = await family({ work: parseWorkConfig({ NWEB_PM_AGENT: 'dev', NWEB_PM_ALLOW_USERS: '1' }) });
f.nweb.config.collab = { enabled: true, ownerId: 1, intake: 'inbox', leaseSec: 60, tokens: [] };
f.nweb.app.collab.stop();
f.nweb.reopen();
const server = serve({ fetch: f.nweb.app.fetch, hostname: '127.0.0.1', port: 0 });
await new Promise(resolve => server.listening ? resolve() : server.once('listening', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let pmToken;
let n = 0;
const op = () => `smoke-${++n}-${randomBytes(4).toString('hex')}`;
async function request(method, path, body, who = 'pm', expected = 200) {
  const auth = who === 'pm' ? { authorization: `Bearer ${pmToken}` } : { cookie: f.b[who].cookie };
  const response = await fetch(origin + path, { method, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const value = await response.json();
  assert.equal(response.status, expected, `${path}: ${value.error?.code ?? 'unexpected status'}`);
  return value;
}
const pm = (method, path, body, status = 200) => request(method, `/api/collab/pm${path}`, body, 'pm', status);
const owner = (method, path, body, status = 200) => request(method, `/api/collab${path}`, body, 'alice', status);
async function stop() {
  f.nweb.app.collab.stop();
  f.nweb.app.chat.transcriber.stop();
  f.nweb.app.chatModule.closeAll();
  f.nweb.app.hub.stop();
  f.nweb.app.work.stop();
  server.closeAllConnections?.();
  await new Promise(resolve => server.close(resolve));
  f.nweb.cleanup();
}
try {
  const issued = await request('POST', '/api/admin/collab/tokens', { label: 'ephemeral smoke' }, 'boss', 201);
  pmToken = issued.token;
  assert.match(pmToken, /^nwcp_/);
  assert.equal(Object.hasOwn(await pm('GET', '/me'), 'undoSec'), false);
  await request('GET', '/api/collab', undefined, 'bob', 404);
  console.log('PASS HTTP admin mint / PM me / non-Owner denied');
  const boot = await owner('GET', '');
  assert.ok(Array.isArray((await pm('GET', '/channels')).channels));
  await pm('POST', '/import', { opId: op(), dryRun: true, projects: [{ id: 'seed', name: 'Seed' }] });
  await pm('POST', '/import', { opId: op(), projects: [{ id: 'seed', name: 'Seed' }] });
  console.log('PASS wrapped channels / empty-space import and dryRun');
  await pm('POST', '/projects', { opId: op(), id: 'nweb', name: 'NWEB' }, 201);
  const ticketRequest = { opId: op(), project: 'nweb', title: '冒烟工单', said: ['请做一件事'] };
  const ticket = (await pm('POST', '/tickets', ticketRequest, 201)).ticket;
  assert.equal((await pm('POST', '/tickets', ticketRequest, 201)).ticket.id, ticket.id);
  await pm('POST', '/messages', { opId: op(), ticket: ticket.id, kind: 'intake', text: '收到这件事' }, 201);
  const card = (await pm('POST', '/cards', { opId: op(), ticket: ticket.id, kind: 'plan', todo: '请确认方案', ifNot: '不开始', see: { report: '这是一份测试方案' }, try: { none: '无需操作' }, reply: { mode: 'yesno', items: [{ q: '这样做可以吗', rec: true }] } }, 201)).card;
  console.log('PASS project / ticket / opId replay / automatic intake / issue card');
  const reply = () => owner('POST', `/cards/${card.id}/reply`, { clientId: op(), rev: 1, ok: true, picks: { 1: true } });
  assert.ok(card.after.ok);
  await reply();
  assert.equal((await pm('GET', '/inbox')).items.length, 1);
  assert.equal((await pm('GET', '/cards?state=answered')).cards.length, 1);
  assert.equal((await pm('GET', `/tickets/${ticket.id}`)).events.some(e => e.action === 'answered'), true);
  await owner('POST', `/cards/${card.id}/undo`, { clientId: op() }, 404);
  console.log('PASS immediate reply / immediate inbox / removed undo');
  const sayBody = { clientId: op(), kind: 'text', text: '方案后补一句', collabRef: { kind: 'ticket', id: ticket.id } };
  await request('POST', `/api/chat/conversations/${boot.homeConvUid}/messages`, sayBody, 'alice', 201);
  const delivered = await pm('GET', '/inbox?wait=20&take=1&lease=60&consumer=smoke');
  assert.deepEqual(delivered.items.map(i => i.kind), ['card_reply', 'say']);
  const said = delivered.items.find(i => i.kind === 'say');
  assert.equal(said.ctx.project, 'nweb');
  assert.equal(said.ctx.title, ticket.title);
  await pm('POST', '/say', { opId: op(), text: '这句也记下了', replyTo: said.seq }, 201);
  const ack = await pm('POST', '/inbox/ack', { seqs: delivered.items.map(i => i.seq), result: { tickets: [ticket.id] } });
  assert.equal(ack.acked.length, 2);
  console.log('PASS real long poll releases in order / take / PM say in chat / ack');
  const idea = (await owner('POST', '/ideas', { clientId: op(), text: '以后再做的灵感' }, 201)).idea;
  await owner('POST', `/ideas/${idea.id}/action`, { clientId: op(), action: 'make_ticket' });
  assert.equal((await pm('POST', `/ideas/${idea.id}/convert`, { opId: op(), tickets: [{ project: 'nweb', title: '灵感做成工单' }] }, 201)).idea.state, 'converted');
  await pm('POST', '/messages', { opId: op(), kind: 'info', text: '密码：synthetic-secret' }, 422);
  const backup = await pm('GET', '/export');
  assert.equal(backup.tickets.length, 2);
  assert.ok((await owner('GET', '/board')).tickets.length >= 2);
  console.log('PASS idea -> ask -> convert / secret rejection / export / board');
  await pm('POST', '/import', { opId: op(), projects: [] }, 409);
  await pm('PATCH', `/tickets/${ticket.id}`, { opId: op(), addSaid: ['unknown'] }, 400);
  await pm('POST', `/tickets/${ticket.id}/step`, { opId: op(), close: true });
  assert.equal((await pm('GET', `/tickets/${ticket.id}`)).ticket.column, 'done');
  console.log('PASS nonempty import rejected / unknown field rejected / direct close');
  console.log('SMOKE COLLAB PASS (loopback HTTP only; temporary data; no upstream calls)');
  if (keep) {
    const tokenFile = join(f.nweb.dataDir, 'test-pm-token');
    const sessionFile = join(f.nweb.dataDir, 'test-owner-cookie');
    writeFileSync(tokenFile, pmToken, { mode: 0o600 }); chmodSync(tokenFile, 0o600);
    writeFileSync(sessionFile, f.b.alice.cookie, { mode: 0o600 }); chmodSync(sessionFile, 0o600);
    console.log(`Temporary instance: ${origin}`);
    console.log(`Test PM token file (600): ${tokenFile}`);
    console.log(`Test Owner Cookie file (600): ${sessionFile}`);
    console.log('Only synthetic accounts/data. Stop with Ctrl-C; server, token files and DB are removed.');
    await new Promise(resolve => { process.once('SIGINT', resolve); process.once('SIGTERM', resolve); });
  }
} finally { await stop(); }
