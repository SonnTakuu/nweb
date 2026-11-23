// 媒体来源地址的检查（防 SSRF）。规则写在 03-媒体来源.md「地址规则」。
//
// 背景：Emby 地址是管理员在设置里填的，NWeb 会带着令牌去请求它，并把响应转发给浏览器。
// 管理员本来就可信，而且 Emby 通常在内网，所以**允许私网地址**（10/8、172.16/12、192.168/16、Tailscale 的 100.64/10、fc00::/7）。
// 但要挡住两类明显的误用：
//   1. 指向 NWeb 自己（回环地址、0.0.0.0/::、和 NWEB_PUBLIC_ORIGIN 同一个主机名）——会让 NWeb 请求自己，打转或绕过前面的检查；
//   2. 云厂商的元数据服务（169.254.0.0/16 链路本地整段、fe80::/10、fd00:ec2::254、100.100.100.200、metadata.google.internal 等）——
//      那里能拿到云主机的凭据。
// 另外：只允许 http/https；不能带用户名密码、查询串、片段；不跟随重定向（emby.mjs 里 redirect: 'manual'）。
// 主机名在保存时解析一次、请求时按 60 秒缓存再解析（防 DNS 换绑），所有解析出的地址都要过规则。

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export class UrlRejected extends Error {
  constructor(reason) {
    super(`地址不允许：${reason}`);
    this.reason = reason;
  }
}

export const METADATA_HOSTS = new Set([
  'metadata.google.internal', 'metadata.goog', 'metadata', 'instance-data', 'instance-data.ec2.internal',
  'metadata.azure.com', 'metadata.tencentyun.com',
]);

function ipv4ToInt(ip) {
  return ip.split('.').reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
}
function inV4(ip, cidr) {
  const [base, bits] = cidr.split('/');
  const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

// 把 IPv6 展开成 8 组 16 位数；IPv4 映射地址（::ffff:a.b.c.d）返回对应的 IPv4 字符串。
function expandV6(ip) {
  let s = ip.toLowerCase().split('%')[0];
  let v4 = null;
  const m = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (m) {
    v4 = m[1];
    const n = ipv4ToInt(v4);
    s = s.slice(0, -m[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.includes('::') ? s.split('::') : [s, null];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const fill = tail === null ? [] : Array(8 - h.length - t.length).fill('0');
  const groups = [...h, ...fill, ...t].map((g) => parseInt(g || '0', 16));
  return { groups, v4 };
}

// 返回拒绝原因（字符串），允许则返回 null。
export function checkIp(ip) {
  const fam = isIP(ip);
  if (fam === 4) {
    if (inV4(ip, '127.0.0.0/8')) return 'loopback';
    if (inV4(ip, '0.0.0.0/8')) return 'unspecified';
    if (inV4(ip, '169.254.0.0/16')) return 'metadata';
    if (ip === '100.100.100.200') return 'metadata';
    if (inV4(ip, '224.0.0.0/4') || ip === '255.255.255.255') return 'multicast';
    return null;
  }
  if (fam === 6) {
    const { groups } = expandV6(ip);
    const isMapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    if (isMapped) {
      const v4 = `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
      return checkIp(v4);
    }
    if (groups.every((g) => g === 0)) return 'unspecified';
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return 'loopback';
    if ((groups[0] & 0xffc0) === 0xfe80) return 'metadata'; // 链路本地
    if (groups[0] === 0xfd00 && groups[1] === 0x0ec2 && groups.slice(2, 7).every((g) => g === 0) && groups[7] === 0x254) return 'metadata';
    if ((groups[0] & 0xff00) === 0xff00) return 'multicast';
    return null;
  }
  return 'bad_ip';
}

// ---- 反方向：只允许公网（0.4.0，动态正文外部图片代理 src/img-proxy.mjs 用）----
// checkIp 是给「管理员配置的内网媒体服务器」用的，**允许私网**；外部图片代理的目标是任何人写进动态的任意地址，
// 必须**禁止私网**，所以这里在 checkIp 的基础上再挡：私网、CGNAT / Tailscale（100.64/10）、文档 / 基准测试 / 保留段、
// IPv6 唯一本地（fc00::/7）与站点本地，以及嵌着 IPv4 的 IPv6 写法（映射地址按里面的 IPv4 再查；兼容地址、NAT64、6to4、Teredo 一律拒绝）。
// IPv6 只收全球单播 2000::/3。两个函数不要混用：媒体来源一律 checkIp，外部图片一律 checkPublicIp。
const V4_NON_PUBLIC = [
  ['10.0.0.0/8', 'private'], ['172.16.0.0/12', 'private'], ['192.168.0.0/16', 'private'],
  ['100.64.0.0/10', 'private'], // CGNAT，Tailscale 也在这段
  ['192.0.0.0/24', 'reserved'], ['192.0.2.0/24', 'reserved'], ['198.51.100.0/24', 'reserved'], ['203.0.113.0/24', 'reserved'],
  ['198.18.0.0/15', 'reserved'], ['192.88.99.0/24', 'reserved'], ['240.0.0.0/4', 'reserved'],
];
export function checkPublicIp(ip) {
  const fam = isIP(ip);
  if (fam === 4) {
    const why = checkIp(ip);
    if (why) return why;
    for (const [cidr, reason] of V4_NON_PUBLIC) if (inV4(ip, cidr)) return reason;
    return null;
  }
  if (fam === 6) {
    const { groups } = expandV6(ip);
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return checkPublicIp(`${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`);
    }
    const why = checkIp(ip);
    if (why) return why;
    if ((groups[0] & 0xfe00) === 0xfc00 || (groups[0] & 0xffc0) === 0xfec0) return 'private';
    if ((groups[0] & 0xe000) !== 0x2000) return 'reserved'; // 不是 2000::/3（含 ::a.b.c.d 兼容地址、64:ff9b:: NAT64、100:: 丢弃段）
    if (groups[0] === 0x2001 && (groups[1] === 0 || groups[1] === 0x0db8 || (groups[1] & 0xffe0) === 0x0010 || (groups[1] & 0xfff0) === 0x0020)) return 'reserved'; // Teredo、文档、ORCHID
    if (groups[0] === 0x2002) return 'reserved'; // 6to4
    return null;
  }
  return 'bad_ip';
}

// 只看写法（不解析 DNS）。返回 { url, host }，不合格抛 UrlRejected。
export function parseSourceUrl(text, { selfHosts = [] } = {}) {
  if (typeof text !== 'string' || !text.trim() || text.length > 2048) throw new UrlRejected('empty');
  let url;
  try { url = new URL(text.trim()); } catch { throw new UrlRejected('syntax'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new UrlRejected('protocol');
  if (url.username || url.password) throw new UrlRejected('credentials');
  if (url.search || url.hash) throw new UrlRejected('query');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!host) throw new UrlRejected('syntax');
  if (host === 'localhost' || host.endsWith('.localhost')) throw new UrlRejected('loopback');
  if (METADATA_HOSTS.has(host)) throw new UrlRejected('metadata');
  if (selfHosts.map((h) => h.toLowerCase()).includes(host)) throw new UrlRejected('self');
  if (isIP(host)) {
    const why = checkIp(host);
    if (why) throw new UrlRejected(why);
  }
  // 去掉末尾的 /，拼路径时统一写 `${base}/Users/...`。允许带路径前缀（例如 http://media.example.test:8096/emby）。
  const base = `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  return { base, host };
}

// 地址守卫：check(base) 解析主机名并检查所有地址；结果缓存 60 秒。
// 单测注入 allowLoopback（替身跑在 127.0.0.1 上）和 lookup。
export function createNetGuard({ selfHosts = [], lookup = dnsLookup, allowLoopback = false, ttlMs = 60_000, now = () => Date.now() } = {}) {
  const cache = new Map(); // host → { ok, reason, at }

  function judge(ip) {
    const why = checkIp(ip);
    if (why === 'loopback' && allowLoopback) return null;
    return why;
  }

  function parse(text) {
    try {
      return parseSourceUrl(text, { selfHosts });
    } catch (err) {
      if (allowLoopback && err instanceof UrlRejected && err.reason === 'loopback') {
        const url = new URL(text.trim());
        return { base: `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`, host: url.hostname.replace(/^\[|\]$/g, '') };
      }
      throw err;
    }
  }

  async function check(text) {
    const { base, host } = parse(text);
    if (isIP(host)) {
      const why = judge(host);
      if (why) throw new UrlRejected(why);
      return base;
    }
    const hit = cache.get(host);
    if (hit && now() - hit.at < ttlMs) {
      if (!hit.ok) throw new UrlRejected(hit.reason);
      return base;
    }
    let addrs;
    try {
      addrs = await lookup(host, { all: true, verbatim: true });
    } catch {
      throw new UrlRejected('dns');
    }
    const list = Array.isArray(addrs) ? addrs : [addrs];
    let reason = list.length ? null : 'dns';
    for (const a of list) {
      const why = judge(a.address);
      if (why) { reason = why; break; }
    }
    cache.set(host, { ok: !reason, reason, at: now() });
    if (reason) throw new UrlRejected(reason);
    return base;
  }

  return { check, parse };
}
