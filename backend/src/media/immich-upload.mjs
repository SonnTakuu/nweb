// Immich 适配器的「上传」一半（BI3；13-Immich接入-架构与接口约定.md §5.6、§6.7）：把手机传来的原件字节**边收边**包成 Immich 要的
// multipart 转给 POST /assets，不落盘、不在内存里攒整个文件；以及备份要用的几个小接口。immich.mjs 管浏览，这里管写入，
// 两个文件之外没有地方知道 Immich 的路径和字段名。
//
// 许可证：Immich 是 AGPL-3.0。本文件只对着它公开的接口规范（v3.4.1 的 open-api/immich-openapi-specs.json：路径、字段、状态码）手写，
// 没有复制它的源码、生成的客户端或规范文件。
//
// 用到的接口（全部在 <地址>/api 下，x-api-key 认证）：
//   POST /assets/bulk-upload-check {assets:[{id, checksum}]} → {results:[{id, action:'accept'|'reject', assetId?, isTrashed?, reason?:'duplicate'|'unsupported-format'}]}
//   POST /assets  multipart：assetData（文件，必填）、fileCreatedAt、fileModifiedAt（必填，ISO 带时区）、filename、isFavorite、duration（毫秒整数）、
//                 visibility（archive|timeline|hidden|locked）、livePhotoVideoId；请求头 x-immich-checksum（SHA-1，hex 或 base64）
//                 → 201 {id, status:'created'} | 200 {id, status:'duplicate'}
//   GET  /server/media-types → {image:[…], video:[…], sidecar:[…]}（【未验证】里面是扩展名还是 MIME：两种写法都认）
//   GET  /server/storage → {diskAvailableRaw, …}（要 server.storage 权限）
//   （实况配对用 immich.mjs 的 updateAsset：PUT /assets/{照片} {livePhotoVideoId}）
// v3.4.1 的上传表单里**没有** deviceAssetId / deviceId（规范里已经去掉了），所以手机的本机标识不送给 Immich，只在 NWEB 这边用。
// 【未验证】Immich 出错时的状态码：配额满、格式不支持在规范里没有写，按经验是 400 + 一句英文；这里读那句话来分类（不转给手机）。

import http from 'node:http';
import https from 'node:https';
import { SourceError } from './source.mjs';
import { UrlRejected } from './net-guard.mjs';

const JSON_TIMEOUT_MS = 15_000;
// Immich 收完字节后还要算哈希、写盘：给它的「收完到回话」时间（大视频在慢盘上可能要一阵）。
const RESPONSE_AFTER_BODY_MS = 10 * 60_000;
const ERROR_BODY_MAX = 8 * 1024;

// multipart 的边界：随机、不会出现在 ASCII 字段里。
const boundaryOf = () => `----nweb-backup-${crypto.randomUUID().replace(/-/g, '')}`;
// Content-Disposition 里的文件名只放 ASCII（busboy 默认按 latin1 解参数）；真文件名另放在 filename 字段里（UTF-8）。
const asciiName = (name) => {
  const s = String(name).replace(/[^\x20-\x7e]/g, '_').replace(/["\\\r\n]/g, '_');
  return s || 'file';
};
const enc = new TextEncoder();


/**
 * 边收边包的 multipart 请求体。
 * @param {object} o
 * @param {Array<[string,string]>} o.fields   文字字段（按顺序；放在文件前面）
 * @param {object} o.file  { name, type, size, stream:ReadableStream<Uint8Array> }，size 必须是准确的字节数
 * @returns {{ body: ReadableStream, length: number, contentType: string, state: { sent:number, done:boolean, sourceError:any, cancelled:boolean } }}
 */
export function multipartStream({ fields, file }) {
  const b = boundaryOf();
  let head = '';
  for (const [k, v] of fields) head += `--${b}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`;
  head += `--${b}\r\nContent-Disposition: form-data; name="assetData"; filename="${asciiName(file.name)}"\r\nContent-Type: ${file.type || 'application/octet-stream'}\r\n\r\n`;
  const headBytes = enc.encode(head);
  const tailBytes = enc.encode(`\r\n--${b}--\r\n`);
  const state = { sent: 0, done: false, sourceError: null, cancelled: false, lastActivity: Date.now() };
  const reader = file.stream.getReader();
  let phase = 0; // 0 头 → 1 文件 → 2 尾 → 3 完
  const body = new ReadableStream({
    async pull(controller) {
      if (phase === 0) { phase = 1; controller.enqueue(headBytes); return; }
      if (phase === 1) {
        let r;
        try {
          r = await reader.read();
        } catch (err) {
          state.sourceError = err ?? new Error('source error');
          controller.error(state.sourceError);
          return;
        }
        state.lastActivity = Date.now();
        if (r.done) {
          if (state.sent !== file.size) {
            state.sourceError = new Error('length mismatch');
            controller.error(state.sourceError);
            return;
          }
          phase = 2;
          controller.enqueue(tailBytes);
          return;
        }
        const chunk = r.value instanceof Uint8Array ? r.value : new Uint8Array(r.value);
        state.sent += chunk.byteLength;
        if (state.sent > file.size) {
          state.sourceError = new Error('length mismatch');
          controller.error(state.sourceError);
          return;
        }
        controller.enqueue(chunk); // 普通流（不是字节流）：enqueue 不转移底层内存，不复制
        return;
      }
      if (phase === 2) { phase = 3; state.done = true; controller.close(); }
    },
    cancel() {
      // 是 Immich 那边断了 / 先回了话：不取消来源（取消会把手机的连接直接掐断，手机拿不到我们的错误响应），由调用方决定要不要把剩下的读完扔掉。
      state.cancelled = true;
    },
  });
  return { body, length: headBytes.byteLength + file.size + tailBytes.byteLength, contentType: `multipart/form-data; boundary=${b}`, state, reader };
}

// 把来源剩下的读完扔掉（不进内存）。手机那边的连接因此保持正常，能收到我们的响应。
export async function drain(reader) {
  try { for (;;) { const r = await reader.read(); if (r.done) return; } } catch {}
}

// Immich 的报错 → 种类（只用来分类，原文不外传）。
export function classifyUploadError(status, message) {
  const m = String(message ?? '');
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 413) return 'too_large';
  if (status === 507) return 'quota';
  if (status === 400 || status === 422) {
    if (/quota/i.test(m)) return 'quota';
    if (/unsupported|file type|not supported|invalid file/i.test(m)) return 'unsupported';
    return 'bad_request';
  }
  if (status === 503 || status === 429) return 'busy';
  return 'upstream';
}

// 上传那一下不用 fetch：实测（Node 22 自带的 undici）用 fetch 发一个流式请求体时，经手的每一块在整个请求结束前都回收不了，
// 2 GB 的视频传到最后进程内存涨 2 GB（docs/20 §6）。改用 node:http / node:https，自己按 drain 控速，经手的块用完即可回收。
// → { status, text }（响应体只留前 8 KB）。不跟随重定向（node:http 本来就不跟）。Immich 在请求体传完之前就回话时，停止往上写。
export function postStream(url, { headers, body, signal }) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request(u, { method: 'POST', headers });
    let settled = false;
    let writing = true;
    const onAbort = () => req.destroy(new Error('aborted'));
    const done = (fn, v) => { if (settled) return; settled = true; signal?.removeEventListener?.('abort', onAbort); fn(v); };
    if (signal) { if (signal.aborted) { reject(new Error('aborted')); return; } signal.addEventListener('abort', onAbort, { once: true }); }
    req.on('error', (e) => done(reject, e));
    req.on('response', (res) => {
      writing = false;
      const parts = []; let n = 0;
      res.on('data', (d) => { if (n < ERROR_BODY_MAX) { parts.push(d); n += d.length; } });
      res.on('end', () => done(resolve, { status: res.statusCode, text: Buffer.concat(parts).toString('utf8') }));
      res.on('error', (e) => done(reject, e));
    });
    (async () => {
      const rd = body.getReader();
      try {
        for (;;) {
          if (!writing || settled) { rd.cancel().catch(() => {}); return; }
          const { done: end, value } = await rd.read();
          if (end) break;
          if (!writing || settled) { rd.cancel().catch(() => {}); return; }
          if (!req.write(value)) await new Promise((r) => { const go = () => { req.off('drain', go); req.off('close', go); r(); }; req.on('drain', go); req.on('close', go); });
        }
        req.end();
      } catch (e) {
        req.destroy(e);
        done(reject, e);
      }
    })();
  });
}

/**
 * @param {object} o
 * @param {string} o.baseUrl  Immich 地址（不带 /api）
 * @param {object} o.guard    net-guard
 * @param {Function} [o.fetchImpl]    JSON 小接口用
 * @param {Function} [o.requestImpl]  上传用（默认 postStream）
 */
export function createImmichUploader({ baseUrl, guard, fetchImpl = fetch, requestImpl = postStream }) {
  const base = String(baseUrl).replace(/\/+$/, '').replace(/\/api$/, '');

  async function check() {
    try {
      await guard.check(base);
    } catch (err) {
      if (err instanceof UrlRejected) throw new SourceError('url_rejected', 0, err.reason);
      throw err;
    }
  }

  async function json(method, path, { cred, body } = {}) {
    if (!cred?.apiKey) throw new SourceError('unauthorized');
    await check();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), JSON_TIMEOUT_MS);
    try {
      let res;
      try {
        res = await fetchImpl(`${base}/api${path}`, {
          method, redirect: 'manual', signal: ctl.signal,
          headers: { accept: 'application/json', 'x-api-key': cred.apiKey, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      } catch {
        throw new SourceError('unavailable');
      }
      let text;
      try { text = await res.text(); } catch { throw new SourceError('unavailable'); }
      if (res.status < 200 || res.status >= 300) {
        const k = res.status === 401 ? 'unauthorized' : res.status === 403 ? 'forbidden' : res.status === 404 ? 'not_found' : res.status === 400 ? 'bad_request' : 'upstream';
        throw new SourceError(k, res.status);
      }
      if (!text) return null;
      try { return JSON.parse(text); } catch { throw new SourceError('upstream', res.status, 'not_json'); }
    } finally {
      clearTimeout(timer);
    }
  }

  const isUuidish = (v) => typeof v === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(v);

  return {
    // items：[{ id, checksum }]（≤ 1000，调用方切批）。→ [{ id, action:'accept'|'reject', assetId|null, trashed, reason|null }]，顺序同 Immich 给的。
    async bulkUploadCheck(cred, items) {
      const b = await json('POST', '/assets/bulk-upload-check', { cred, body: { assets: items.map((x) => ({ id: x.id, checksum: x.checksum })) } });
      const rows = Array.isArray(b?.results) ? b.results : [];
      return rows.filter((r) => r && typeof r.id === 'string').map((r) => ({
        id: r.id, action: r.action === 'reject' ? 'reject' : 'accept', assetId: isUuidish(r.assetId) ? r.assetId : null,
        trashed: r.isTrashed === true, reason: r.reason === 'duplicate' || r.reason === 'unsupported-format' ? r.reason : null,
      }));
    },

    // → { image:[小写], video:[小写] }，扩展名带点（.heic）或 MIME（image/heic），原样小写。
    async mediaTypes(cred) {
      const b = await json('GET', '/server/media-types', { cred });
      const list = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string').map((x) => x.toLowerCase()) : []);
      return { image: list(b?.image), video: list(b?.video) };
    },

    // → { available: 字节 | null }
    async storage(cred) {
      const b = await json('GET', '/server/storage', { cred });
      const n = b?.diskAvailableRaw;
      return { available: typeof n === 'number' && Number.isFinite(n) ? n : null };
    },

    /**
     * 上传一个原件。
     * @param {object} cred  { apiKey }
     * @param {object} o
     * @param {Array<[string,string]>} o.fields
     * @param {object} o.file  { name, type, size, stream }
     * @param {string} [o.checksum]  SHA-1（hex 或 base64）→ x-immich-checksum
     * @param {AbortSignal} [o.signal]  手机断了 / 调用方放弃
     * @param {number} [o.idleMs]  这么久一个字节都没往前走就放弃（手机卡住不动）
     * @returns {Promise<{ id, status:'created'|'duplicate', drained:Promise }>}
     * 失败抛 SourceError：kind = unauthorized | forbidden | quota | unsupported | too_large | busy | bad_request | upstream | unavailable | client_aborted | url_rejected。
     * err.drained：如果来源（手机的请求体）还没读完，这里在后台把它读完扔掉；调用方可以不等。
     */
    async upload(cred, { fields, file, checksum, signal, idleMs = 120_000 }) {
      if (!cred?.apiKey) throw new SourceError('unauthorized');
      await check();
      const mp = multipartStream({ fields, file });
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      if (signal) { if (signal.aborted) ctl.abort(); else signal.addEventListener('abort', onAbort, { once: true }); }
      const idle = setInterval(() => {
        if (!mp.state.done && Date.now() - mp.state.lastActivity > idleMs) { mp.state.sourceError ??= new Error('idle'); ctl.abort(); }
      }, Math.min(5000, Math.max(50, Math.floor(idleMs / 4))));
      let bodyDoneAt = null;
      const afterBody = setInterval(() => {
        if (mp.state.done && bodyDoneAt === null) bodyDoneAt = Date.now();
        if (bodyDoneAt !== null && Date.now() - bodyDoneAt > RESPONSE_AFTER_BODY_MS) ctl.abort();
      }, 1000);
      const cleanup = () => { clearInterval(idle); clearInterval(afterBody); signal?.removeEventListener?.('abort', onAbort); };
      const finishSource = () => (mp.state.done || mp.state.sourceError ? Promise.resolve() : drain(mp.reader));
      const headers = { accept: 'application/json', 'x-api-key': cred.apiKey, 'content-type': mp.contentType, 'content-length': String(mp.length) };
      if (checksum) headers['x-immich-checksum'] = checksum;
      let res;
      try {
        res = await requestImpl(`${base}/api/assets`, { headers, body: mp.body, signal: ctl.signal });
      } catch {
        cleanup();
        const aborted = !!mp.state.sourceError || signal?.aborted;
        const e = new SourceError(aborted ? 'client_aborted' : 'unavailable');
        e.drained = aborted ? Promise.resolve() : finishSource();
        throw e;
      }
      const text = res.text;
      cleanup();
      // Immich 先回了话（例如按请求头里的哈希判了重复）而手机的字节还没收完：剩下的读完扔掉。
      const drained = finishSource();
      if (res.status === 200 || res.status === 201) {
        let b = null;
        try { b = JSON.parse(text); } catch {}
        if (!isUuidish(b?.id)) { const e = new SourceError('upstream', res.status, 'not_json'); e.drained = drained; throw e; }
        return { id: b.id, status: b.status === 'duplicate' || res.status === 200 ? 'duplicate' : 'created', drained };
      }
      let message = '';
      try { const b = JSON.parse(text); message = Array.isArray(b?.message) ? b.message.join(' ') : String(b?.message ?? ''); } catch {}
      const e = new SourceError(classifyUploadError(res.status, message), res.status);
      e.drained = drained;
      throw e;
    },
  };
}
