// 聊天单测公用：登录好的几个人、SSE 读取器、语音 / 图片测试文件、假的推送发送和订阅、假的 HTTP 服务（助手 / STT）。

import { createServer } from 'node:http';
import { createECDH, randomBytes } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { makeNweb, login, SHARP } from './helpers.mjs';
import { parsePushConfig } from '../../src/config.mjs';

let cid = 0;
export const clientId = () => `cid-${Date.now().toString(36)}-${++cid}-${randomBytes(3).toString('hex')}`;

const VAPID = generateVAPIDKeys();
export const PUSH_CONFIG = parsePushConfig({ NWEB_VAPID_PUBLIC: VAPID.publicKey, NWEB_VAPID_PRIVATE: VAPID.privateKey, NWEB_VAPID_SUBJECT: 'mailto:ops@example.com' });
export function fakeSender() {
  const calls = [];
  return { calls, send: (subscription, payload, options) => { calls.push({ endpoint: subscription.endpoint, payload: JSON.parse(payload), options }); return Promise.resolve({ statusCode: 201 }); } };
}
export function fakeSub() {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/t-${randomBytes(10).toString('base64url')}`, keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } };
}

// 家里四个人：alice、bob、carol（普通用户），boss（管理员）。
export async function family(opts = {}) {
  const nweb = makeNweb(opts);
  const users = {};
  for (const [name, role] of [['alice', 'user'], ['bob', 'user'], ['carol', 'user'], ['boss', 'admin']]) {
    users[name] = await nweb.addUser({ username: name, password: `${name}-password-1`, role, nickname: name[0].toUpperCase() + name.slice(1) });
  }
  const b = {};
  for (const name of Object.keys(users)) b[name] = await login(nweb, name, `${name}-password-1`);
  return { nweb, users, b };
}

export const dm = async (b, userId) => (await b.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId } })).body.conversation;
export const say = (b, cidOrAlias, text, extra = {}) => b.req('POST', `/api/chat/conversations/${cidOrAlias}/messages`, { json: { clientId: clientId(), kind: 'text', text, ...extra } });

export async function upload(b, conv, { bytes, name = 'f.bin', type = '', kind = 'file' }) {
  const form = new FormData();
  form.set('kind', kind);
  form.set('file', new File([bytes], name, { type }));
  return b.req('POST', `/api/chat/conversations/${conv}/files`, { form });
}

// 语音文件（只有容器头 + 填充，服务端不解码）。
export const WEBM = (size = 4000) => { const b = Buffer.alloc(size, 7); Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(b, 0); b.write('webm', 20, 'latin1'); return new Uint8Array(b); };
export const M4A = (size = 4000) => { const b = Buffer.alloc(size, 7); Buffer.from([0, 0, 0, 0x18]).copy(b, 0); b.write('ftypM4A ', 4, 'latin1'); return new Uint8Array(b); };
export const OGG = (size = 4000) => { const b = Buffer.alloc(size, 7); b.write('OggS', 0, 'latin1'); return new Uint8Array(b); };
export const realPng = async () => new Uint8Array(await SHARP({ create: { width: 900, height: 600, channels: 3, background: '#3366cc' } }).png().toBuffer());

export async function sendVoice(b, conv, { bytes = WEBM(), durationMs = 2000, waveform = [1, 50, 200, 30] } = {}) {
  const up = await upload(b, conv, { bytes, name: 'rec.webm', type: 'audio/webm;codecs=opus', kind: 'voice' });
  if (up.status !== 201) return up;
  return b.req('POST', `/api/chat/conversations/${conv}/messages`, { json: { clientId: clientId(), kind: 'voice', fileId: up.body.file.id, voice: { durationMs, waveform } } });
}

// SSE 读取器：边读边解析；next(type) 等下一个该类型的事件。
export async function openEvents(nweb, b, { lastEventId, query = '' } = {}) {
  const headers = { cookie: b.cookie };
  if (lastEventId) headers['last-event-id'] = lastEventId;
  const res = await nweb.app.request(`/api/chat/events${query}`, { headers });
  const events = [];
  const waiters = [];
  let closed = false;
  let pings = 0;
  if (res.status !== 200) return { status: res.status, events, closed: true };
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const wake = () => { for (const w of [...waiters]) w(); };
  (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = { id: null, type: 'message', data: null };
          let isComment = false;
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) { isComment = true; continue; }
            const at = line.indexOf(': ');
            const k = at < 0 ? line : line.slice(0, at);
            const v = at < 0 ? '' : line.slice(at + 2);
            if (k === 'id') ev.id = v;
            else if (k === 'event') ev.type = v;
            else if (k === 'data') ev.data = JSON.parse(v);
          }
          if (isComment && ev.data === null) { pings++; continue; }
          if (ev.data === null) continue;
          events.push(ev);
        }
        wake();
      }
    } catch {}
    closed = true;
    wake();
  })();
  let cursor = 0;
  const api = {
    status: res.status,
    events,
    get closed() { return closed; },
    get pings() { return pings; },
    // 等下一个 type 事件（从上次 next 之后开始找）。
    next(type, { timeout = 2000 } = {}) {
      return new Promise((resolve, reject) => {
        const check = () => {
          for (let j = cursor; j < events.length; j++) {
            if (!type || events[j].type === type) { cursor = j + 1; cleanup(); resolve(events[j]); return true; }
          }
          if (closed) { cleanup(); reject(new Error(`stream closed while waiting for ${type}`)); return true; }
          return false;
        };
        const timer = setTimeout(() => { cleanup(); reject(new Error(`timeout waiting for ${type}; got ${events.map((e) => e.type).join(',')}`)); }, timeout);
        const cleanup = () => { clearTimeout(timer); const k = waiters.indexOf(check); if (k >= 0) waiters.splice(k, 1); };
        if (!check()) waiters.push(check);
      });
    },
    async close() { try { await reader.cancel(); } catch {} },
    ofType: (t) => events.filter((e) => e.type === t),
  };
  return api;
}

// 本机假 HTTP 服务（助手 / STT / TTS）。handler(req, body, res)；返回 { url, requests, close }。
export async function fakeHttp(handler) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const body = Buffer.concat(chunks);
    const entry = { method: req.method, url: req.url, headers: req.headers, body, json: (() => { try { return JSON.parse(body.toString()); } catch { return null; } })() };
    requests.push(entry);
    await handler(entry, res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/`, requests, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(fn, { timeout = 3000, step = 10 } = {}) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error('until: timeout');
    await sleep(step);
  }
}
