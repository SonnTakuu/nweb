// 媒体模块的小工具：带过期和上限的内存缓存、并发上限、流结束回调。

// 内存缓存：按插入顺序淘汰最旧的（近似 LRU：命中时重新插入）。只放在一个进程里，重启清空。
export function createTtlCache({ max = 5000, maxBytes = Infinity, sizeOf = () => 0, ttlMs = 60_000, now = () => Date.now() } = {}) {
  const map = new Map();
  let bytes = 0;
  function remove(key) {
    const e = map.get(key);
    if (!e) return false;
    map.delete(key);
    bytes -= e.bytes;
    return true;
  }
  function get(key) {
    const e = map.get(key);
    if (!e) return undefined;
    if (now() > e.exp) { remove(key); return undefined; }
    map.delete(key); map.set(key, e);
    return e.value;
  }
  function set(key, value, ttl = ttlMs) {
    const entryBytes = Math.max(0, Number(sizeOf(value)) || 0);
    remove(key);
    if (entryBytes > maxBytes) return;
    map.set(key, { value, exp: now() + ttl, bytes: entryBytes });
    bytes += entryBytes;
    while (map.size > max || bytes > maxBytes) remove(map.keys().next().value);
  }
  // 同一个键并发请求只算一次（例如同一层文件夹被同时打开两次）。
  const inflight = new Map();
  async function wrap(key, fn, ttl = ttlMs) {
    const hit = get(key);
    if (hit !== undefined) return hit;
    if (inflight.has(key)) return inflight.get(key);
    const p = (async () => {
      try {
        const v = await fn();
        set(key, v, ttl);
        return v;
      } finally {
        inflight.delete(key);
      }
    })();
    inflight.set(key, p);
    return p;
  }
  return { get, set, wrap, delete: remove, clear: () => { map.clear(); bytes = 0; }, get size() { return map.size; }, get bytes() { return bytes; } };
}

export class BusyError extends Error {}

// 并发上限：超过 max 个在跑时排队；排队超过 queueMax 个或等待超过 waitMs 直接拒绝（BusyError），不无限堆积。
// acquire(signal)：排队期间 signal 取消就出队并拒绝，不再占用后面的名额。
export function createLimiter({ max = 16, queueMax = 200, waitMs = 15_000 } = {}) {
  let running = 0;
  const queue = [];
  function release() {
    running--;
    const next = queue.shift();
    if (next) { clearTimeout(next.timer); running++; next.resolve(); }
  }
  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(new BusyError('aborted'));
    if (running < max) { running++; return Promise.resolve(); }
    if (queue.length >= queueMax) return Promise.reject(new BusyError('busy'));
    return new Promise((resolve, reject) => {
      const drop = (why) => {
        const i = queue.indexOf(entry);
        if (i >= 0) queue.splice(i, 1);
        clearTimeout(entry.timer);
        signal?.removeEventListener('abort', entry.onAbort);
        reject(new BusyError(why));
      };
      const entry = {
        resolve: () => { signal?.removeEventListener('abort', entry.onAbort); resolve(); },
        onAbort: () => drop('aborted'),
      };
      entry.timer = setTimeout(() => drop('busy'), waitMs);
      signal?.addEventListener('abort', entry.onAbort, { once: true });
      queue.push(entry);
    });
  }
  async function run(fn) {
    await acquire();
    try { return await fn(); } finally { release(); }
  }
  return { run, acquire, release, get running() { return running; } };
}

// 包一层 ReadableStream：读完、出错或浏览器中途取消时调用一次 onDone（用来释放流并发名额）。
// 字节一块一块往外送，不在内存里攒整个文件。
export function onStreamDone(body, onDone) {
  let done = false;
  const finish = () => { if (!done) { done = true; onDone(); } };
  if (!body) { finish(); return null; }
  const reader = body.getReader();
  return new ReadableStream({
    async pull(controller) {
      try {
        const { value, done: end } = await reader.read();
        if (end) { controller.close(); finish(); return; }
        controller.enqueue(value);
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel(reason) {
      finish();
      return reader.cancel(reason).catch(() => {});
    },
  });
}

// 游标：不透明的 base64url JSON。只装偏移量之类的小数字，不是秘密，篡改了最多翻到别的页（访问控制不靠它）。
export function encodeCursor(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64url');
}
export function decodeCursor(text) {
  if (text === undefined || text === null || text === '') return null;
  if (typeof text !== 'string' || text.length > 512 || !/^[A-Za-z0-9_-]+$/.test(text)) return undefined;
  try {
    const v = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

// 照片在库里的目录（0.5.0 统一：套图详情与照片详情的 path 都只给目录，不带文件名——文件名另有 fileName）。
// path：Emby 给的完整文件路径；lib.locations：库的根目录。返回相对库根、用「/」分隔的目录（直接在库根下 = ''）。
// 不在任何库目录下（前缀对不上）：outside = 'full' 时给完整目录（登录版），'null' 时给 null（匿名版，不暴露服务器目录结构）。
export function relDir(lib, path, { outside = 'full' } = {}) {
  if (!path) return null;
  const dirOf = (p) => {
    const parts = p.split(/[\\/]+/).filter((x, i) => x !== '' || i === 0);
    parts.pop();
    return parts.join('/');
  };
  for (const loc of lib?.locations || []) {
    const base = loc.replace(/[\\/]+$/, '');
    if (path === base) return '';
    if (path.startsWith(`${base}/`) || path.startsWith(`${base}\\`)) return dirOf(path.slice(base.length + 1));
  }
  return outside === 'full' ? dirOf(path) : null;
}

// 同一个键的并发请求合并成一次上游调用（播放列表、起播协商：重复打到 Emby 会让它重复转码）。
// fn(signal) 返回 Promise；所有请求方都取消后才取消 signal（上游中止），还有人在等就一直取完。
// 请求方各自按自己的 signal 取消：拒绝 AbortError，不影响别人。
export function createCoalescer() {
  const flights = new Map();
  return function run(key, signal, fn) {
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    let f = flights.get(key);
    if (!f) {
      const ctl = new AbortController();
      f = { ctl, waiting: 0, keep: false };
      f.p = fn(ctl.signal).finally(() => { if (flights.get(key) === f) flights.delete(key); });
      f.p.catch(() => {});
      flights.set(key, f);
    }
    if (!signal) f.keep = true;
    f.waiting++;
    return new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        if (--f.waiting > 0 || f.keep) return;
        if (flights.get(key) === f) flights.delete(key);
        f.ctl.abort();
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const done = (settle) => (x) => { if (settled) return; settled = true; signal?.removeEventListener('abort', onAbort); settle(x); };
      f.p.then(done(resolve), done(reject));
    });
  };
}
