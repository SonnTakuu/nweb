// 地点 / 瓦片上游的替身（单测和冒烟用；绝不请求真实的 Overpass、Photon、Geoapify、OSM）。
// 响应来自 test/fixtures/geo/*.json：按各上游官方文档的响应形状手写，未对真实服务验证（每个文件的 _note 字段也写了）。
//
// fakeGeoUpstream()：给 createApp({ geoFetch }) 用的假 fetch，记下每次调用（地址、方法、头、正文）。
//   behavior.<上游> = 'ok'（默认）| <HTTP 状态码> | 'hang'（一直不回，直到超时被中止）| 'html'（回一段不是 JSON 的东西）
//   上游名：overpass、photon、geoapify（地点）、tiles（Geoapify 瓦片）。
// startGeoDouble()：同样的逻辑起一个真的 HTTP 服务（冒烟脚本里的 NWeb 进程用 NWEB_GEO_*_URL 指过来）。

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { FIXTURES } from './helpers.mjs';

const load = (name) => JSON.parse(readFileSync(join(FIXTURES, 'geo', name), 'utf8'));
export const GEO_FIX = {
  overpass: load('overpass-nearby.json'),
  photonSearch: load('photon-search.json'),
  photonReverse: load('photon-reverse.json'),
  geoapifyPlaces: load('geoapify-places.json'),
  geoapifySearch: load('geoapify-search.json'),
  geoapifyReverse: load('geoapify-reverse.json'),
};
// 1×1 PNG（当瓦片）
export const TILE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

// 路径 → [上游名, 夹具]
function route(path) {
  if (path === '/api/interpreter') return ['overpass', GEO_FIX.overpass];
  if (path === '/api') return ['photon', GEO_FIX.photonSearch];
  if (path === '/reverse') return ['photon', GEO_FIX.photonReverse];
  if (path === '/v2/places') return ['geoapify', GEO_FIX.geoapifyPlaces];
  if (path === '/v1/geocode/search') return ['geoapify', GEO_FIX.geoapifySearch];
  if (path === '/v1/geocode/reverse') return ['geoapify', GEO_FIX.geoapifyReverse];
  if (path.startsWith('/v1/tile/')) return ['tiles', null];
  return [null, null];
}

function respond(url, behavior, signal) {
  const [up, fixture] = route(url.pathname);
  if (!up) return new Response('not found', { status: 404 });
  const b = behavior[up] ?? 'ok';
  if (b === 'hang') {
    return new Promise((_, reject) => {
      if (signal) signal.addEventListener('abort', () => reject(signal.reason ?? new DOMException('aborted', 'AbortError')), { once: true });
    });
  }
  if (typeof b === 'number') return new Response('error', { status: b });
  if (b === 'html') return new Response('<html>oops</html>', { status: 200, headers: { 'content-type': up === 'tiles' ? 'text/html' : 'application/json' } });
  if (up === 'tiles') return new Response(TILE_PNG, { status: 200, headers: { 'content-type': 'image/png', 'content-length': String(TILE_PNG.length) } });
  return new Response(JSON.stringify(fixture), { status: 200, headers: { 'content-type': 'application/json' } });
}

export function fakeGeoUpstream() {
  const calls = [];
  const behavior = {};
  async function fetch(url, init = {}) {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({ url: u, href: String(url), method: init.method ?? 'GET', headers, body: init.body ?? null, redirect: init.redirect });
    return respond(u, behavior, init.signal);
  }
  const count = (up) => calls.filter((c) => route(c.url.pathname)[0] === up).length;
  return { fetch, calls, behavior, count };
}

export async function startGeoDouble({ host = '127.0.0.1' } = {}) {
  const calls = [];
  const behavior = {};
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const ch of req) chunks.push(ch);
    const u = new URL(req.url, `http://${req.headers.host}`);
    calls.push({ url: u, method: req.method, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    const r = await respond(u, behavior, null);
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, host, resolve));
  const { port } = server.address();
  return { base: `http://${host}:${port}`, calls, behavior, close: () => new Promise((r) => server.close(r)) };
}
