import test from 'node:test';
import assert from 'node:assert/strict';
import { parseApnsConfig, createApns, toApns, classify } from '../../src/apns.mjs';
import { generateKeyPairSync, randomBytes, verify } from 'node:crypto';
import http2 from 'node:http2';

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const pem = keys.privateKey.export({ type: 'pkcs8', format: 'pem' });
const env = { NWEB_APNS_TEAM_ID: 'TEAM123456', NWEB_APNS_KEY_ID: 'KEY1234567', NWEB_APNS_KEY: pem, NWEB_APNS_TOPICS: 'test.app' };
const device = () => ({ token: randomBytes(32).toString('hex'), env: 'sandbox', topic: 'test.app' });

async function server(handler) {
  const s = http2.createServer();
  s.on('stream', handler);
  await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
  return { s, url: `http://127.0.0.1:${s.address().port}` };
}

test('configuration validates identifiers, topics and direct production keys without disclosing values', () => {
  for (const patch of [{NWEB_APNS_TEAM_ID:'bad'}, {NWEB_APNS_KEY_ID:'bad'}, {NWEB_APNS_TOPICS:'bad topic'}, {NWEB_APNS_TOPICS:'bad/topic'}]) assert.equal(parseApnsConfig({...env,...patch}).enabled,false);
  assert.equal(parseApnsConfig({...env,NWEB_APNS_PRODUCTION_KEY_ID:'OTHER12345',NWEB_APNS_PRODUCTION_KEY:pem}).enabled,true);
  const tag='通知😀'; const converted=toApns({tag});
  assert.equal(converted.payload.aps['thread-id'],tag);
});

test('configuration accepts only P256 keys and complete production overrides', () => {
  assert.equal(parseApnsConfig(env).enabled, true);
  assert.equal(parseApnsConfig({ ...env, NWEB_APNS_PRODUCTION_KEY_ID: 'OTHER12345' }).enabled, false);
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  assert.equal(parseApnsConfig({ ...env, NWEB_APNS_KEY: rsa }).enabled, false);
});

test('send signs valid JWT and sends payload over a reused HTTP2 session', async () => {
  const requests = [];
  const { s, url } = await server((stream, headers) => {
    const chunks = []; stream.on('data', c => chunks.push(c));
    stream.on('end', () => { requests.push({ headers, payload: JSON.parse(Buffer.concat(chunks)) }); stream.respond({ ':status': 200 }); stream.end(); });
  });
  let connections = 0, time = 1_700_000_000_000;
  const apns = createApns({ config: () => parseApnsConfig(env), now: () => time, connect: () => { connections++; return http2.connect(url); } });
  try {
    const d = device(), msg = { title: 'Title', body: 'Body', tag: 'chat:1', kind: 'chat', url: '/chat', ts: 123, testId: 'abc' };
    assert.equal((await apns.send(d, msg)).result, 'ok');
    assert.equal((await apns.send(d, msg)).result, 'ok');
    assert.equal(connections, 1);
    const token = requests[0].headers.authorization.slice(7), [head, body, sig] = token.split('.');
    assert.deepEqual(JSON.parse(Buffer.from(head,'base64url')), {alg:'ES256',kid:env.NWEB_APNS_KEY_ID});
    assert.equal(JSON.parse(Buffer.from(body,'base64url')).iat, Math.floor(time/1000));
    assert.equal(verify('sha256', Buffer.from(`${head}.${body}`), { key: keys.publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(sig, 'base64url')), true);
    assert.equal(JSON.parse(Buffer.from(body, 'base64url')).iss, env.NWEB_APNS_TEAM_ID);
    assert.equal(requests[0].headers['apns-collapse-id'], 'chat:1');
    assert.ok(requests[0].headers[http2.sensitiveHeaders].includes(':path'));
    assert.ok(requests[0].headers[http2.sensitiveHeaders].includes('authorization'));
    assert.equal((await apns.send({ ...d, env: 'production' }, msg)).result, 'ok');
    assert.equal(requests[2].headers.authorization, requests[0].headers.authorization);
    assert.equal(requests[0].payload.aps['thread-id'], 'chat:1');
    assert.equal(requests[0].payload.testId, 'abc');
    assert.equal(requests[1].headers.authorization, requests[0].headers.authorization);
    time += 50 * 60 * 1000;
    await apns.send(d, msg);
    assert.notEqual(requests[3].headers.authorization, requests[0].headers.authorization);
  } finally { apns.close(); await new Promise(resolve => s.close(resolve)); }
});

test('fallback, classification and sanitization never leak untrusted reasons', async () => {
  let answers = [], calls = 0;
  const { s, url } = await server((stream) => {
    calls++; const [status, reason] = answers.shift(); stream.respond({ ':status': status }); stream.end(reason ? JSON.stringify({ reason }) : '');
  });
  const apns = createApns({ config: () => parseApnsConfig(env), connect: () => http2.connect(url) });
  const d = device();
  try {
    answers = [[400, 'BadDeviceToken'], [200]];
    assert.deepEqual(await apns.send(d, {}), { result: 'ok', env: 'production', status: 200, reason: null });
    answers = [[400, 'BadDeviceToken'], [403, 'InvalidProviderToken']];
    assert.deepEqual(await apns.send(d, {}), { result: 'config', env: 'sandbox', status: 403, reason: 'InvalidProviderToken' });
    for (const [status, reason, result] of [[410, 'Unregistered', 'remove'], [400, 'DeviceTokenNotForTopic', 'remove'], [400, 'TopicDisallowed', 'remove'], [400, 'BadTopic', 'error'], [403, 'InvalidProviderToken', 'config'], [429, 'TooManyRequests', 'retry'], [500, 'InternalServerError', 'retry']]) {
      const n = calls; answers = [[status, reason]]; assert.equal((await apns.send(d, {})).result, result); assert.equal(calls, n + 1);
    }
    answers = [[400, d.token]]; const response = await apns.send(d, {});
    assert.equal(response.reason, 'Unknown'); assert.equal(JSON.stringify(response).includes(d.token), false);
  } finally { apns.close(); await new Promise(resolve => s.close(resolve)); }
});

test('oversize payload is rejected and unsafe tags are collision-resistant header values', async () => {
  let calls = 0;
  const { s, url } = await server(stream => { calls++; stream.respond({ ':status': 200 }); stream.end(); });
  const apns = createApns({ config: () => parseApnsConfig(env), connect: () => http2.connect(url) });
  try {
    assert.equal((await apns.send(device(), { body: 'x'.repeat(4096) })).reason, 'PayloadTooLarge');
    assert.equal(calls, 0);
    const overhead=Buffer.byteLength(JSON.stringify(toApns({body:''}).payload));
    assert.equal((await apns.send(device(), {body:'x'.repeat(4096-overhead)})).result,'ok');
    assert.equal((await apns.send(device(), {body:'x'.repeat(4097-overhead)})).reason,'PayloadTooLarge');
    for (const tag of ['😀', 'a'.repeat(65), 'sha256:literal']) {
      const converted = toApns({ tag });
      assert.ok(Buffer.byteLength(converted.collapseId) <= 64);
      assert.match(converted.collapseId, /^[\x20-\x7e]+$/);
      assert.equal(converted.payload.aps['thread-id'], tag);
      assert.equal((await apns.send(device(), { tag })).result, 'ok');
    }
    assert.notEqual(toApns({ tag: '😀' }).collapseId, toApns({ tag: '😃' }).collapseId);
  } finally { apns.close(); await new Promise(resolve => s.close(resolve)); }
});

test('timeout and session disconnect return bounded retry without resend; later sends reconnect', async () => {
  let calls = 0, connections = 0;
  const { s, url } = await server(stream => {
    calls++;
    if (calls === 1) return;
    if (calls === 2) { stream.session.destroy(); return; }
    stream.respond({ ':status': 200 }); stream.end();
  });
  const apns = createApns({ config: () => parseApnsConfig(env), connect: () => { connections++; return http2.connect(url); }, timeoutMs: 1000 });
  try {
    assert.equal((await apns.send(device(), {})).result, 'retry'); assert.equal(calls, 1); assert.equal(connections, 1);
    assert.equal((await apns.send(device(), {})).result, 'retry'); assert.equal(calls, 2); assert.equal(connections, 2);
    assert.equal((await apns.send(device(), {})).result, 'ok'); assert.equal(calls, 3); assert.ok(connections >= 2);
  } finally { apns.close(); await new Promise(resolve => s.close(resolve)); }
});

test('GOAWAY retires the old session and the next send opens a replacement', async () => {
  let calls = 0, connections = 0, goaway;
  const seen = new Promise(resolve => { goaway = resolve; });
  const { s, url } = await server(stream => {
    calls++; const session = stream.session; stream.respond({ ':status': 200 }); stream.end();
    if (calls === 1) setImmediate(() => session.goaway());
  });
  // A retired HTTP/2 session can leave its server-side TCP socket open on Node 22.
  // Destroy the fixture's sockets only after all client reconnect assertions have run.
  const sockets = new Set();
  s.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const apns = createApns({ config: () => parseApnsConfig(env), connect: () => { connections++; const c = http2.connect(url); c.on('goaway', goaway); return c; } });
  try {
    assert.equal((await apns.send(device(), {})).result, 'ok');
    await seen;
    assert.equal((await apns.send(device(), {})).result, 'ok');
    assert.equal(connections, 2);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await apns.send(device(), {})).result, 'ok');
    assert.equal(connections, 2);
  } finally {
    apns.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => s.close(resolve));
  }
});

test('close destroys GOAWAY-retired sessions with active streams', async () => {
  let session, client, ready;
  const gotRequest = new Promise(resolve => { ready = resolve; });
  const { s, url } = await server(stream => { session = stream.session; ready(); });
  let gotGoaway;
  const seen = new Promise(resolve => { gotGoaway = resolve; });
  const apns = createApns({ config: () => parseApnsConfig(env), connect: () => { const c = client = http2.connect(url); c.on('goaway', gotGoaway); return c; }, timeoutMs: 500 });
  try {
    const pending = apns.send(device(), {});
    await gotRequest; session.goaway(); await seen;
    apns.close();
    assert.equal((await pending).result, 'retry');
    assert.equal(client.destroyed, true);
  } finally { session.destroy(); apns.close(); await new Promise(resolve => s.close(resolve)); }
});

test('incomplete configuration is disabled without reading keys', async () => {
  const config = parseApnsConfig({ NWEB_APNS_KEY_FILE: '/not-read' }, { read() { throw Error('must not read'); } });
  assert.equal(config.enabled, false);
  const apns = createApns({ config: () => config });
  assert.equal((await apns.send({ token: 'x', env: 'sandbox', topic: 'app' }, {})).result, 'disabled');
  apns.close();
});
