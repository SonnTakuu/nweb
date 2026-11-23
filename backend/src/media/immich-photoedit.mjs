// Immich v3.4.1 photo edit HTTP adapter. Never retries mutations.
import { SourceError } from './source.mjs';
import { UrlRejected } from './net-guard.mjs';
import { createLimiter, onStreamDone } from './util.mjs';

export function createImmichPhotoEditAdapter({ baseUrl, guard, fetchImpl = fetch, streamLimiter = createLimiter({max:8,queueMax:20}) }) {
  const base = String(baseUrl).replace(/\/+$/, '').replace(/\/api$/, '');
  const id = value => {
    if (typeof value !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(value)) throw new SourceError('not_found');
    return encodeURIComponent(value);
  };
  async function json(cred, method, path, body) {
    const pathname = path.split('?')[0].replace(/\/+$/, '') || '/';
    if (pathname === '/trash/empty') throw new SourceError('bad_request');
    if (method.toUpperCase() === 'DELETE' && pathname === '/assets') {
      if (body?.force !== false || !Array.isArray(body.ids) || body.ids.length !== 1) throw new SourceError('bad_request');
      id(body.ids[0]);
    }
    if (!cred?.apiKey) throw new SourceError('unauthorized');
    try { await guard.check(base); } catch (e) {
      if (e instanceof UrlRejected) throw new SourceError('url_rejected', 0, e.reason);
      throw e;
    }
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 15_000);
    try {
      let res;
      try { res = await fetchImpl(`${base}/api${path}`, { method, redirect: 'manual', signal: ctl.signal, headers: { accept: 'application/json', 'x-api-key': cred.apiKey, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) }); }
      catch { throw new SourceError('unavailable'); }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const kind = ({400:'bad_request', 401:'unauthorized', 403:'forbidden', 404:'not_found'})[res.status] ?? (res.status >= 300 && res.status < 400 ? 'unavailable' : 'upstream');
        throw new SourceError(kind, res.status);
      }
      let text;
      try {
        if (res.body) {
          const reader = res.body.getReader(), chunks = []; let size = 0;
          try {
            while (true) {
              const { value, done } = await reader.read(); if (done) break;
              size += value.byteLength;
              if (size > 8 * 1024 * 1024 || chunks.length >= 32768) throw new SourceError('upstream');
              chunks.push(Buffer.from(value));
            }
            text = Buffer.concat(chunks, size).toString('utf8');
          } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
        } else text = await res.text();
      } catch (e) { if (e instanceof SourceError) throw e; throw new SourceError('unavailable'); }
      if (!text) return null;
      try { return JSON.parse(text); } catch { throw new SourceError('upstream', res.status, 'not_json'); }
    } catch(e) {
      e.photoEditRequest=method+' '+pathname;
      if(method!=='GET'&&path!=='/assets/bulk-upload-check'&&!(e.status>=400&&e.status<500))e.photoEditWriteUnknown=true;
      throw e;
    } finally { clearTimeout(timer); }
  }
  return {
    async links(cred) { const links = await json(cred, 'GET', '/shared-links'); if (!Array.isArray(links)) throw new SourceError('upstream'); return links; },
    async trashCandidate(cred, assetId, check) {
      if ((await json(cred,'GET','/server/features'))?.trash !== true) throw new SourceError('trash_disabled');
      check?.();
      return json(cred,'DELETE','/assets',{ ids: [id(assetId)], force: false });
    },
    restoreCandidate: (cred, assetId) => json(cred, 'POST', '/trash/restore/assets', { ids: [id(assetId)] }),
    linkAssets: (cred, linkId, ids, add) => json(cred, add ? 'PUT' : 'DELETE', `/shared-links/${id(linkId)}/assets`, { assetIds: ids }),
    // This unpaginated response is still filtered by Immich and is not a complete reverse index.
    memories: cred => json(cred, 'GET', '/memories'),
    getMemory: (cred, memoryId) => json(cred, 'GET', `/memories/${id(memoryId)}`),
    memoryAssets: (cred, memoryId, ids) => json(cred, 'PUT', `/memories/${id(memoryId)}/assets`, { ids }),
    detectFaces: (cred, assetId) => json(cred, 'POST', '/assets/jobs', { assetIds: [id(assetId)], name: 'refresh-faces' }),
    // Immich skips ordinary thumbnail generation while an asset is hidden.
    // The editor requeues it after publishing the candidate as timeline.
    regenerateThumbnail: (cred, assetId) => json(cred, 'POST', '/assets/jobs', { assetIds: [id(assetId)], name: 'regenerate-thumbnail' }),
    update: (cred, assetId, patch) => json(cred, 'PUT', `/assets/${id(assetId)}`, patch),
    async bulkCheck(cred, checksum) {
      const result = await json(cred, 'POST', '/assets/bulk-upload-check', { assets: [{ id: 'photoedit', checksum }] });
      if (!Array.isArray(result?.results) || result.results.length !== 1 || result.results[0]?.id !== 'photoedit') throw new SourceError('upstream');
      return result.results[0];
    },
    async original(cred, assetId, edited, req = {}) {
      if (typeof edited !== 'boolean') throw new SourceError('bad_request');
      if (!cred?.apiKey) throw new SourceError('unauthorized');
      try { await guard.check(base); } catch (e) { if (e instanceof UrlRejected) throw new SourceError('url_rejected', 0, e.reason); throw e; }
      const headers = { accept: '*/*', 'x-api-key': cred.apiKey };
      for (const key of ['range', 'if-range', 'if-none-match', 'if-modified-since']) {
        const value = req.headers?.[key]; if (typeof value === 'string' && value && value.length < 512) headers[key] = value;
      }
      try{await streamLimiter.acquire();}catch{throw new SourceError('busy');}
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 30_000);
      let released=false;
      const cleanup=()=>{if(released)return;released=true;clearTimeout(timer);req.signal?.removeEventListener('abort',abort);streamLimiter.release();};
      const abort = () => ctl.abort();
      if (req.signal?.aborted) ctl.abort(); else req.signal?.addEventListener('abort', abort, { once: true });
      let res;
      try {
       res = await fetchImpl(`${base}/api/assets/${id(assetId)}/original?edited=${edited}`, { method: 'GET', headers, redirect: 'manual', signal: ctl.signal });
       clearTimeout(timer);
       if(res.status===304||res.ok)return new Response(onStreamDone(res.body,cleanup),{status:res.status,headers:res.headers});
       await res.body?.cancel().catch(()=>{});cleanup();
       throw new SourceError(({400:'bad_request',401:'unauthorized',403:'forbidden',404:'not_found'})[res.status]??'upstream',res.status);
      }catch(e){cleanup();if(e instanceof SourceError)throw e;throw new SourceError('unavailable');}
    },
    albums: (cred, assetId) => json(cred, 'GET', `/albums?assetId=${id(assetId)}`),
    albumAssets: (cred, albumId, ids, add) => json(cred, add ? 'PUT' : 'DELETE', `/albums/${id(albumId)}/assets`, { ids }),
    copy: (cred, sourceId, targetId, { stack = true, sidecar = true } = {}) => json(cred, 'PUT', '/assets/copy', { sourceId: id(sourceId), targetId: id(targetId), albums: true, sharedLinks: true, favorite: true, stack, sidecar }),
    getStack: (cred, stackId) => json(cred, 'GET', `/stacks/${id(stackId)}`),
    createStack: (cred, assetIds) => json(cred, 'POST', '/stacks', { assetIds }),
    updateStack: (cred, stackId, primaryAssetId) => json(cred, 'PUT', `/stacks/${id(stackId)}`, { primaryAssetId }),
    removeStackAsset: (cred, stackId, assetId) => json(cred, 'DELETE', `/stacks/${id(stackId)}/assets/${id(assetId)}`),
    getFaces: (cred, assetId) => json(cred, 'GET', `/faces?id=${id(assetId)}`),
    reassignFace: (cred, personId, faceId) => json(cred, 'PUT', `/faces/${id(personId)}`, { id: faceId }),
    getAsset: (cred, assetId) => json(cred, 'GET', `/assets/${id(assetId)}`),
    getEdits: (cred, assetId) => json(cred, 'GET', `/assets/${id(assetId)}/edits`),
    putEdits: (cred, assetId, edits) => json(cred, 'PUT', `/assets/${id(assetId)}/edits`, { edits }),
    deleteEdits: (cred, assetId) => json(cred, 'DELETE', `/assets/${id(assetId)}/edits`),
  };
}
