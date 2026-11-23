import { readFileSync } from 'node:fs';
import { createPrivateKey, createHash, sign, randomUUID } from 'node:crypto';
import http2 from 'node:http2';

const endpoints = { sandbox: 'https://api.sandbox.push.apple.com', production: 'https://api.push.apple.com' };
const safeReasons = new Set(['BadDeviceToken', 'DeviceTokenNotForTopic', 'Unregistered', 'TopicDisallowed', 'BadTopic', 'BadCertificate', 'BadCertificateEnvironment', 'ExpiredProviderToken', 'InvalidProviderToken', 'MissingProviderToken', 'TooManyProviderTokenUpdates', 'TooManyRequests', 'InternalServerError', 'ServiceUnavailable', 'Shutdown', 'PayloadTooLarge', 'BadPriority', 'BadExpirationDate', 'MissingTopic', 'BadMessageId', 'BadCollapseId', 'Timeout', 'TransportError']);
const digest = value => createHash('sha256').update(value).digest('hex');
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const reasonSafe = reason => safeReasons.has(reason) ? reason : 'Unknown';

// Returns a disabled config on missing, partial, unreadable, or invalid credentials.
export function parseApnsConfig(env, { read = p => readFileSync(p, 'utf8') } = {}) {
  const fields = ['NWEB_APNS_TEAM_ID', 'NWEB_APNS_KEY_ID', 'NWEB_APNS_TOPICS', 'NWEB_APNS_KEY', 'NWEB_APNS_KEY_FILE', 'NWEB_APNS_PRODUCTION_KEY_ID', 'NWEB_APNS_PRODUCTION_KEY', 'NWEB_APNS_PRODUCTION_KEY_FILE'];
  const configured = fields.some(k => typeof env[k] === 'string' && env[k].trim());
  const disabled = { enabled: false };
  const invalid = field => ({ enabled: false, configError: field });
  if (!configured) return disabled;
  const teamId = env.NWEB_APNS_TEAM_ID?.trim(), keyId = env.NWEB_APNS_KEY_ID?.trim();
  const topics = (env.NWEB_APNS_TOPICS || '').split(',').map(x => x.trim()).filter(Boolean);
  const prodId = env.NWEB_APNS_PRODUCTION_KEY_ID?.trim(), prodFile = env.NWEB_APNS_PRODUCTION_KEY_FILE?.trim(), prodPem = env.NWEB_APNS_PRODUCTION_KEY;
  if (!/^[A-Z0-9]{10}$/.test(teamId || '')) return invalid('NWEB_APNS_TEAM_ID');
  if (!/^[A-Z0-9]{10}$/.test(keyId || '')) return invalid('NWEB_APNS_KEY_ID');
  if (!topics.length || topics.some(t => t.length > 255 || !/^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(t))) return invalid('NWEB_APNS_TOPICS');
  if (!(env.NWEB_APNS_KEY || env.NWEB_APNS_KEY_FILE)) return invalid('NWEB_APNS_KEY / NWEB_APNS_KEY_FILE');
  if (Boolean(prodId) !== Boolean(prodFile || prodPem) || (prodId && !/^[A-Z0-9]{10}$/.test(prodId))) return invalid('NWEB_APNS_PRODUCTION_KEY_ID / NWEB_APNS_PRODUCTION_KEY / NWEB_APNS_PRODUCTION_KEY_FILE');
  try {
    const parseKey = value => {
      const key = createPrivateKey(String(value).replace(/\\n/g, '\n'));
      if (key.type !== 'private' || key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw Error('invalid key');
      return key;
    };
    let key;
    try { key = parseKey(env.NWEB_APNS_KEY || read(env.NWEB_APNS_KEY_FILE)); }
    catch { return invalid('NWEB_APNS_KEY / NWEB_APNS_KEY_FILE'); }
    const main = { keyId, key };
    let production = main;
    if (prodId) {
      try { production = { keyId: prodId, key: parseKey(prodPem || read(prodFile)) }; }
      catch { return invalid('NWEB_APNS_PRODUCTION_KEY / NWEB_APNS_PRODUCTION_KEY_FILE'); }
    }
    return { enabled: true, teamId, topics, sandbox: main, production };
  } catch { return invalid('NWEB_APNS_KEY / NWEB_APNS_KEY_FILE'); }
}

function tagId(tag) {
  if (!tag) return undefined;
  const s = String(tag);
  // Prefix all hashed forms; hash safe strings with this prefix too to avoid namespace collisions.
  return /^[\x20-\x7e]+$/.test(s) && Buffer.byteLength(s) <= 64 && !s.startsWith('sha256:') ? s : `sha256:${digest(s).slice(0, 57)}`;
}

export function toApns(message = {}) {
  const silent = message.silent === true || message.pushType === 'background';
  const tag = tagId(silent ? (message.collapseId ?? message.tag) : message.tag);
  if (silent) {
    // T-056 upload reminders are deliberately wake-only.  Do not carry over
    // alert fields or unrelated custom data: the App decides locally whether
    // a visible notification is warranted after it wakes.
    const payload = { aps: { 'content-available': 1 }, kind: message.kind };
    return { payload, collapseId: tag };
  }
  const aps = { alert: { title: message.title || '', body: message.body || '' }, sound: 'default' };
  if (tag) aps['thread-id'] = String(message.tag);
  const payload = { aps };
  for (const k of ['kind', 'url', 'tag', 'ts', 'testId']) if (message[k] !== undefined) payload[k] = message[k];
  return { payload, collapseId: tag };
}

export function classify(status, reason) {
  const safe = reasonSafe(reason);
  let result = 'error';
  if (status === 200) result = 'ok';
  else if (status === 403) result = 'config';
  else if (status === 410 || (status === 400 && ['BadDeviceToken', 'DeviceTokenNotForTopic', 'TopicDisallowed'].includes(reason))) result = 'remove';
  else if (status === 429 || status >= 500 || status == null) result = 'retry';
  return { result, status: status ?? null, reason: status === 200 ? null : safe };
}

export function createApns({ config, now = Date.now, connect = origin => http2.connect(origin, { minVersion: 'TLSv1.2' }), timeoutMs = 10000 }) {
  const sessions = new Map(), allSessions = new Set(), jwtCache = new Map();
  let closed = false;
  function getJwt(c, cred) {
    const keyFingerprint = digest(cred.key.export({ format: 'der', type: 'pkcs8' }));
    const cacheKey = `${c.teamId}:${cred.keyId}:${keyFingerprint}`, ms = now();
    const cached = jwtCache.get(cacheKey);
    if (cached && ms >= cached.ms && ms - cached.ms < 50 * 60 * 1000) return cached.jwt;
    const input = `${b64({ alg: 'ES256', kid: cred.keyId })}.${b64({ iss: c.teamId, iat: Math.floor(ms / 1000) })}`;
    const jwt = `${input}.${sign('sha256', Buffer.from(input), { key: cred.key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
    jwtCache.set(cacheKey, { ms, jwt }); return jwt;
  }
  function sessionFor(environment) {
    let s = sessions.get(environment);
    if (s && !s.closed && !s.destroyed) return s;
    s = connect(endpoints[environment]); sessions.set(environment, s); allSessions.add(s);
    const evict = () => { if (sessions.get(environment) === s) sessions.delete(environment); };
    s.on('error', evict); s.on('close', () => { evict(); allSessions.delete(s); });
    s.on('goaway', () => { evict(); s.close(); });
    return s;
  }
  async function request(environment, headers, data) {
    return new Promise(resolve => {
      let session, stream, timer, finished = false, status = null, body = '';
      const retire = () => {
        if (!session) return;
        if (sessions.get(environment) === session) sessions.delete(environment);
        session.destroy();
      };
      const fail = reason => { if (finished) return; finish({ status: null, reason }); retire(); };
      const finish = result => { if (finished) return; finished = true; clearTimeout(timer); resolve(result); };
      try {
        session = sessionFor(environment);
        stream = session.request(headers);
        stream.on('response', h => { status = Number(h[':status']); });
        stream.on('data', chunk => { if (body.length < 8192) body += chunk.toString().slice(0, 8192 - body.length); });
        stream.on('end', () => { let reason; try { reason = JSON.parse(body).reason; } catch {} finish({ status, reason }); });
        stream.on('error', () => fail('TransportError'));
        stream.on('close', () => fail('TransportError'));
        timer = setTimeout(() => fail('Timeout'), timeoutMs);
        stream.end(data);
      } catch { fail('TransportError'); }
    });
  }
  async function send(device, message) {
    const environment = device?.env;
    const out = (result, status = null, reason = null, env = environment) => ({ result, env, status, reason });
    const c = config();
    if (!c?.enabled || closed) return out('disabled');
    if (!endpoints[environment] || !/^[a-fA-F0-9]+$/.test(device.token || '') || !c.topics.includes(device.topic)) return out('config', null, 'InvalidDevice');
    let payload, collapseId;
    try { ({ payload, collapseId } = toApns(message)); payload = JSON.stringify(payload); } catch { return out('error', null, 'InvalidPayload'); }
    if (Buffer.byteLength(payload) > 4096) return out('error', null, 'PayloadTooLarge');
    async function attempt(e) {
      try {
        const silent = message?.silent === true || message?.pushType === 'background';
        const headers = { ':method': 'POST', ':path': `/3/device/${device.token}`, authorization: `bearer ${getJwt(c, c[e])}`, 'apns-topic': device.topic, 'apns-push-type': silent ? 'background' : 'alert', 'apns-priority': String(silent ? 5 : (message?.priority === 5 ? 5 : 10)), 'apns-expiration': String(message?.expiration ?? 0), 'apns-id': randomUUID(), [http2.sensitiveHeaders]: [':path', 'authorization'] };
        if (collapseId) headers['apns-collapse-id'] = collapseId;
        return await request(e, headers, payload);
      } catch { return { status: null, reason: 'TransportError' }; }
    }
    const first = await attempt(environment);
    // Background upload wakeups must stay in the environment the App
    // explicitly registered.  The historical opposite-environment probe is
    // retained for ordinary alert notifications only.
    if (!message?.silent && !message?.noFallback && first.status === 400 && first.reason === 'BadDeviceToken') {
      const opposite = environment === 'sandbox' ? 'production' : 'sandbox';
      const second = await attempt(opposite), result = classify(second.status, second.reason);
      return out(result.result, result.status, result.reason, result.result === 'ok' ? opposite : environment);
    }
    const result = classify(first.status, first.reason);
    return out(result.result, result.status, result.reason);
  }
  function close() { closed = true; for (const s of allSessions) s.destroy(); sessions.clear(); allSessions.clear(); jwtCache.clear(); }
  return { send, close };
}
