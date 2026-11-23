// Immich 3.4.1 exposes relative fMP4 playlists. Keep the native session scoped to the
// member and asset that opened it. Only NWEB paths reach the browser.
import { createTtlCache } from './util.mjs';
import { SourceError } from './source.mjs';

const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const variantPath = /^(\d{1,6})\/(playlist\.m3u8|init\.mp4|seg_\d{1,12}\.m4s)$/;
const invalid = () => new SourceError('not_found');
const invalidList = () => new SourceError('upstream');

function parseMain(text) {
  let session;
  const variants = new Set();
  const lines = text.trim().split(/\r?\n/);
  if (lines[0] !== '#EXTM3U') throw invalidList();
  const manifest = lines.map(line => {
    if (/(?:^|[:,])\s*(?:[\w-]+-)?URI\s*=/i.test(line)) throw invalidList();
    if (!line || line.startsWith('#')) return line;
    const [id, index, file, extra] = line.split('/');
    if (!uuid.test(id) || !/^\d{1,6}$/.test(index) || file !== 'playlist.m3u8' || extra !== undefined || (session && session !== id)) throw invalidList();
    session = id;
    variants.add(index);
    return index + '/playlist.m3u8';
  }).join('\n');
  if (!session) throw invalidList();
  return { session, variants, manifest };
}

const listResponse = text => new Response(text, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });

export function createImmichHls({ stream, json, boundedText }) {
  const sessions = createTtlCache({ max: 1000, ttlMs: 30 * 60_000 });
  return async function videoHls(cred, id, player, file, req) {
    if (!uuid.test(player)) throw invalid();
    const key = JSON.stringify([cred.userId, id, player]);
    const root = '/assets/' + encodeURIComponent(id) + '/video/stream/';
    if (file === 'main.m3u8') {
      const entry = await sessions.wrap(key, async () => {
        const res = await stream(root + file, { cred, req });
        return parseMain(await boundedText(res, 128 * 1024));
      });
      return listResponse(entry.manifest);
    }
    const entry = sessions.get(key);
    if (!entry && file === null) return; // Closing is also valid after an unsuccessful start.
    if (!entry) throw invalid();
    const base = root + entry.session;
    if (file === null) {
      await json('DELETE', base, { cred });
      sessions.delete(key);
      return;
    }
    const part = variantPath.exec(file);
    if (!part || !entry.variants.has(part[1])) throw invalid();
    sessions.set(key, entry);
    const res = await stream(base + '/' + file, { cred, req });
    if (part[2] !== 'playlist.m3u8') return res;
    const text = await boundedText(res, 2 * 1024 * 1024);
    const lines = text.trim().split(/\r?\n/);
    if (lines[0] !== '#EXTM3U' || !lines.every(line =>
      !line || /^seg_\d{1,12}\.m4s$/.test(line) || line === '#EXT-X-MAP:URI="init.mp4"' ||
      (line.startsWith('#') && !/(?:^|[:,])\s*(?:[\w-]+-)?URI\s*=/i.test(line)))) throw invalidList();
    return listResponse(text);
  };
}


