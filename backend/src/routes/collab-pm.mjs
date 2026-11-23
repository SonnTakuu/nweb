import { Hono } from 'hono';
import { Readable } from 'node:stream';
import { FILE_LIMIT } from '../collab/files.mjs';
import { bodyLimit } from 'hono/body-limit';
import { AppError, apiError } from '../errors.mjs';
import { createLimiter, clientAddr } from '../ratelimit.mjs';
import { badField } from '../collab/views.mjs';

const json = async c => {
  const value = await c.req.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError(400, 'bad_request', '请求格式不对');
  return value;
};

const fields = (names, nested = {}) => ({ names: new Set(names.split(' ')), nested });
const stepItem = fields('key name owners');
const tryItem = fields('do expect');
const link = fields('url channel query hash');
const look = fields('text path link label report images', { link, images: [fields('fileId caption')] });
const reachValue = fields('state version at look howto lock', { look, howto: [tryItem] });
const reply = fields('mode items options', {
  items: [fields('key q rec')], options: [fields('key title sub rec')],
});
const cardParts = { see: look, try: fields('steps none', { steps: [tryItem] }), reply,
  after: fields('ok fix', { ok: fields('step'), fix: fields('step') }) };
const ticketCreate = 'project type title said understanding added flow state fromIdea fromInbox asks result';
const askItem = fields('n text state note at');   // export / import shape only
const cardCreate = 'ticket kind notify advance todo ifNot see try reply more after';
const schemas = {
  'POST /projects': fields('opId id name note sort'),
  'PATCH /projects/:id': fields('opId name note sort archived convUid'),
  'POST /tickets': fields(`opId ${ticketCreate}`),
  'PATCH /tickets/:id': fields('opId ifRev title type project understanding said added nextNote waitingOn dependsOn state askAdd askMark result', { waitingOn: fields('who note'), askMark: [fields('n state note')] }),
  'POST /tickets/:id/step': fields('opId ifRev done to skip unskip close', { done: fields('key by summary') }),
  'PUT /tickets/:id/steps': fields('opId steps', { steps: [stepItem] }),
  'PUT /tickets/:id/reach/:channel': fields('opId state version look howto lock', { look, howto: [tryItem] }),
  'PUT /tickets/:id/lanes/:laneId': fields('opId kind ref title assignee state note deliverable'),
  'POST /ideas': fields('opId title text said project fromInbox'),
  'PATCH /ideas/:id': fields('opId ifRev title text said project state'),
  'POST /ideas/:id/convert': fields('opId tickets', { tickets: [fields(ticketCreate)] }),
  'POST /cards': fields(`opId ${cardCreate}`, cardParts),
  'PATCH /cards/:id': fields('opId ifRev todo ifNot see try reply more after', cardParts),
  'POST /cards/:id/withdraw': fields('opId reason'),
  'POST /messages': fields('opId kind ticket project text advance'),
  'POST /messages/:id/retract': fields('opId'),
  'POST /say': fields('opId text replyTo ctx', { ctx: fields('kind id') }),
  'PUT /channels/:key': fields('opId name what base addr note empty'),
  'POST /import': fields('opId dryRun projects ideas tickets cards messages', {
    projects: [fields('id name note sort convUid archived createdAt')],
    ideas: [fields('id project title text said state receipt tickets unread createdBy createdAt updatedAt rev fromInbox')],
    tickets: [fields(`${ticketCreate} id step doneSteps reach lanes closedAt createdAt column stepSince stepIndex stepCount steps waitingOn blocked dependsOn nextNote pendingCards unread lastMessage updatedAt startedAt rev newLines`, {
      asks: [askItem],
      steps: [fields('key name owners state doneAt doneBy summary artifact', { artifact: fields('type id kind') })],
      doneSteps: [fields('key at by summary')],
      waitingOn: fields('who note since'),
      reach: { dictionary: reachValue },
      lanes: [fields('id kind ref title assignee state note deliverable updatedAt syncedAt')],
    })],
    cards: [fields(`${cardCreate} id project state rev issuedAt seenAt answer withdrawReason createdAt`, {
      ...cardParts, answer: fields('ok picks choice text summary at receipt applied imported', {
        applied: fields('from to', { from: fields('step column'), to: fields('step column waitingOn') }),
      }),
    })],
    messages: [fields('id kind ticket project text advance at unread readAt')],
  }),
  'POST /inbox/ack': fields('seqs result', { result: fields('tickets ideas cards messages note') }),
  'POST /inbox/release': fields('seqs'),
};
function checkFields(value, schema, prefix = '') {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  if (schema.dictionary) {
    for (const [key, item] of Object.entries(value)) {
      checkFields(item, schema.dictionary, prefix ? `${prefix}.${key}` : key);
    }
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (!schema.names.has(key)) throw badField(path, '不认识的字段');
    const child = schema.nested[key];
    if (Array.isArray(child) && Array.isArray(item)) {
      item.forEach((entry, index) => checkFields(entry, child[0], `${path}[${index}]`));
    } else if (child && !Array.isArray(child)) {
      checkFields(item, child, path);
    }
  }
}

export function pmCollabRoutes(deps) {
  const { collab, config } = deps;
  const { access, service, store, writer: w, inbox, operations } = collab;
  const r = new Hono();
  const regular = createLimiter({ max: 600, windowMs: 60000, now: store.now });
  const polling = createLimiter({ max: 240, windowMs: 60000, now: store.now });
  r.use('*', async (c, next) => {
    if (!access.enabled()) return apiError(c, 404, 'not_found', '没有这个接口');
    const limiter = c.req.path.endsWith('/inbox') && c.req.method === 'GET' ? polling : regular;
    const key = clientAddr(c, config.trustProxy);
    const wait = limiter.blocked(key);
    if (wait) return apiError(c, 429, 'rate_limited', '请求太频繁了', { 'retry-after': String(Math.ceil(wait / 1000)) });
    limiter.hit(key);
    const token = access.matchToken(c.req.header('authorization'));
    if (!token.ok) return apiError(c, 401, 'bad_token', '令牌不对');
    c.set('collabToken', token);
    await next();

  });
  r.use('*', bodyLimit({ maxSize: FILE_LIMIT, onError: c => apiError(c, 413, 'too_large', '请求太大了') }));
  const jsonLimit = bodyLimit({ maxSize: 256 * 1024, onError: c => apiError(c, 413, 'too_large', '请求太大了') });
  r.use('*', (c, next) => c.req.method === 'POST' && c.req.path.endsWith('/pm/files') ? next() : jsonLimit(c, next));
  const writeHandler = (status, fn, schema) => async c => {
    const body = ['POST', 'PUT', 'PATCH'].includes(c.req.method) ? await json(c) : { opId: c.req.query('opId') };
    if (schema) checkFields(body, schema);
    const result = operations.run(`${c.req.method} ${c.req.path}`, body, status, c.get('collabToken'), () => fn(c, body));
    if (result.replayed) c.header('x-collab-replayed', '1');
    return c.json(result.body, result.status);
  };
  const write = (method, path, status, fn) => r.on(method, path, jsonLimit, writeHandler(status, fn, schemas[`${method} ${path}`]));
  r.post('/files', async c => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const name = c.req.query('name') ?? 'screenshot.png';
    const body = { opId: c.req.query('opId'), name, type: c.req.header('content-type'), fileHash: collab.files.hash(bytes) };
    const result = operations.run('POST /files', body, 201, c.get('collabToken'), () => collab.files.put(bytes, body.type, name), { scan: false });
    if (result.replayed) c.header('x-collab-replayed', '1');
    collab.files.sweep();
    return c.json(result.body, result.status);
  });
  r.get('/inbox/:seq/files/:n', c => {
    const f = collab.files.attachment(c.req.param('seq'), c.req.param('n'));
    return new Response(Readable.toWeb(f.opened.read(0, f.opened.size - 1)), { headers: { 'content-type': f.type, 'cache-control': 'private', 'x-content-type-options': 'nosniff' } });
  });
  r.get('/me', c => {
    const user = deps.store.users.getById(config.collab.ownerId);
    const token = c.get('collabToken');
    return c.json({ ok: true, version: store.version(), owner: { id: user.id, name: user.displayName ?? user.username }, token: { id: token.id, label: token.label },
      intake: config.collab.intake, leaseSec: config.collab.leaseSec, workflowVersion: service.workflow.version, serverTime: new Date(store.now()).toISOString() });
  });
  r.get('/board', c => c.json(service.board(c.req.query(), true)));
  r.get('/projects', c => c.json({ projects: service.projects({ archived: true, pm: true }) }));
  r.get('/tickets', c => c.json(service.list('tickets', c.req.query(), true)));
  r.get('/tickets/:id', c => c.json(collab.detail(c.req.param('id'), true)));
  r.get('/cards', c => c.json(service.list('cards', c.req.query(), true)));
  r.get('/cards/:id', c => c.json({ version: store.version(), card: service.cardView(service.row('card', c.req.param('id'))) }));
  r.get('/ideas', c => c.json(service.list('ideas', c.req.query(), true)));
  r.get('/ideas/:id', c => c.json(collab.ideaDetail(c.req.param('id'))));
  r.get('/messages', c => c.json(service.list('messages', c.req.query(), true)));
  r.get('/export', c => c.json(collab.transfer.exportData()));
  write('POST', '/import', 200, (c, b) => collab.transfer.importData(b));
  r.get('/workflow', c => c.json(service.workflow));
  r.get('/channels', c => c.json({ channels: service.channels() }));
  write('POST', '/projects', 201, (c, b) => w.project(b.id, b, true));
  write('PATCH', '/projects/:id', 200, (c, b) => w.project(c.req.param('id'), b));
  write('POST', '/tickets', 201, (c, b) => w.ticket(null, b, true));
  write('PATCH', '/tickets/:id', 200, (c, b) => w.ticket(c.req.param('id'), b));
  write('POST', '/tickets/:id/step', 200, (c, b) => w.step(c.req.param('id'), b));
  write('PUT', '/tickets/:id/steps', 200, (c, b) => w.replaceSteps(c.req.param('id'), b));
  write('PUT', '/tickets/:id/reach/:channel', 200, (c, b) => w.reach(c.req.param('id'), c.req.param('channel'), b));
  write('PUT', '/tickets/:id/lanes/:laneId', 200, (c, b) => w.lane(c.req.param('id'), c.req.param('laneId'), b));
  r.delete('/tickets/:id/lanes/:laneId', jsonLimit, writeHandler(200, (c, b) => w.lane(c.req.param('id'), c.req.param('laneId'), b, true), fields('opId')));
  write('POST', '/ideas', 201, (c, b) => w.idea(null, b, true));
  write('PATCH', '/ideas/:id', 200, (c, b) => w.idea(c.req.param('id'), b));
  write('POST', '/ideas/:id/convert', 201, (c, b) => w.convert(c.req.param('id'), b));
  write('POST', '/cards', 201, (c, b) => w.card(null, b, true));
  write('PATCH', '/cards/:id', 200, (c, b) => w.card(c.req.param('id'), b));
  write('POST', '/cards/:id/withdraw', 200, (c, b) => w.withdraw(c.req.param('id'), b));
  write('POST', '/messages', 201, (c, b) => w.message(b));
  write('POST', '/messages/:id/retract', 200, c => w.retract(c.req.param('id')));
  write('POST', '/say', 201, (c, b) => collab.say(b));
  write('PUT', '/channels/:key', 200, (c, b) => w.channel(c.req.param('key'), b));
  r.get('/inbox', async c => c.json(await inbox.poll(c.req.query(), c.req.raw.signal)));
  r.post('/inbox/ack', async c => { const b = await json(c); checkFields(b, schemas['POST /inbox/ack']); return c.json(inbox.ack(b)); });
  r.post('/inbox/release', async c => { const b = await json(c); checkFields(b, schemas['POST /inbox/release']); return c.json(inbox.release(b)); });
  r.post('/inbox/:seq/reopen', async c => {
    if (c.req.raw.body) checkFields(await json(c), fields(''));
    return c.json(inbox.reopen(c.req.param('seq')));
  });
  r.get('/inbox/:seq', c => c.json(inbox.get(c.req.param('seq'))));
  r.all('/*', c => apiError(c, 404, 'not_found', '没有这个接口'));
  return r;
}
