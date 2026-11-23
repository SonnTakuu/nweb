// 进程内存里的失败计数 / 请求计数（只跑一个 NWeb 进程时足够；重启清零）。
//
// createLimiter({ max, windowMs })：滑动窗口。hit(key) 记一次；blocked(key) 在窗口内已到 max 次时返回还要等的毫秒数，否则 0。
// 表的大小有上限（maxKeys），超了先清掉过期的，再不够就丢最早的键，防止被人用大量不同用户名把内存撑爆。

export function createLimiter({ max, windowMs, now = Date.now, maxKeys = 10_000 }) {
  const hits = new Map(); // key → [毫秒时间...]

  function recent(key) {
    const t = now();
    const arr = (hits.get(key) || []).filter((x) => t - x < windowMs);
    if (arr.length) hits.set(key, arr); else hits.delete(key);
    return arr;
  }

  function prune() {
    if (hits.size <= maxKeys) return;
    for (const k of [...hits.keys()]) recent(k);
    while (hits.size > maxKeys) hits.delete(hits.keys().next().value);
  }

  function blocked(key) {
    const arr = recent(key);
    if (arr.length < max) return 0;
    return Math.max(1, windowMs - (now() - arr[0]));
  }

  function hit(key) {
    const arr = recent(key);
    arr.push(now());
    hits.set(key, arr);
    prune();
  }

  const reset = (key) => hits.delete(key);

  return { blocked, hit, reset, size: () => hits.size };
}

// 请求来源：NWEB_TRUST_PROXY=on 时取 X-Forwarded-For 的最后一段（紧挨着 NWeb 的那层反向代理写进去的客户端地址），
// 否则取 TCP 连接的对端地址。都拿不到时是 'unknown'（所有这类请求共用一个计数）。
export function clientAddr(c, trustProxy) {
  if (trustProxy) {
    const xff = c.req.header('x-forwarded-for');
    if (xff) {
      const last = xff.split(',').map((s) => s.trim()).filter(Boolean).at(-1);
      if (last && last.length <= 64) return last;
    }
  }
  return c.env?.incoming?.socket?.remoteAddress ?? 'unknown';
}

// 来源地址的前缀（不给完整地址）：IPv4 /24、IPv6 /48。
export function addrPrefixOf(addr) {
  if (typeof addr !== 'string') return null;
  const a = addr.replace(/^::ffff:/i, '');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(a);
  if (v4) return `${v4[1]}.${v4[2]}.${v4[3]}.0/24`;
  if (a.includes(':')) {
    const head = a.split('::')[0];
    const groups = head.split(':').filter(Boolean).slice(0, 3);
    while (groups.length < 3) groups.push('0');
    return `${groups.join(':')}::/48`;
  }
  return null;
}
