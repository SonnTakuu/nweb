// 第四批：出站请求的地址守卫（outbound.mjs，webhook 与 SSO 共用）与库里密钥的加密存储（secret-box.mjs）。
// 不出网：解析与连接都是注入的假的；固定地址连接用本机的 http 服务器 + 一个解析不出来的主机名验证。

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { createOutbound, parseOutboundUrl, nodeConnect, OutboundError, judgeIp } from '../../src/outbound.mjs';
import { seal, open, isSealed, resealIfPlain, SecretUnavailable } from '../../src/secret-box.mjs';

const reason = async (p) => { try { await p; return 'ok'; } catch (err) { assert.ok(err instanceof OutboundError, String(err)); return err.reason; } };
const reasonSync = (fn) => { try { fn(); return 'ok'; } catch (err) { assert.ok(err instanceof OutboundError); return err.reason; } };

// 假连接：记下每次连到哪里，回一个固定的响应。
function fakeConnect(responses = []) {
  const calls = [];
  const connect = async (o) => {
    calls.push(o);
    const r = responses.shift() ?? { status: 200, body: '{}' };
    if (r.throw) throw new Error('boom');
    if (r.hang) return new Promise(() => {});
    return { status: r.status, headers: r.headers ?? {}, body: (async function* () { if (r.body) yield Buffer.from(r.body); })(), destroy() {} };
  };
  return { connect, calls };
}

describe('地址写法', () => {
  test('只收 https（allowHttp 才收 http）；不能带用户名密码；localhost / 元数据主机名 / 本站 / 单段主机名 / IP 私网写法拒绝', () => {
    const p = (u, o = {}) => reasonSync(() => parseOutboundUrl(u, { selfHosts: ['nweb.test'], ...o }));
    assert.equal(p('https://hooks.example.com/x?y=1'), 'ok');
    assert.equal(p('http://hooks.example.com/x'), 'protocol');
    assert.equal(p('http://hooks.example.com/x', { allowHttp: true }), 'ok');
    assert.equal(p('ftp://hooks.example.com/x'), 'protocol');
    assert.equal(p('javascript:alert(1)'), 'protocol');
    assert.equal(p('https://user:pw@hooks.example.com/'), 'credentials');
    assert.equal(p('https://localhost/'), 'loopback');
    assert.equal(p('https://a.localhost/'), 'loopback');
    assert.equal(p('https://metadata.google.internal/'), 'metadata');
    assert.equal(p('https://nweb.test/api'), 'self');
    assert.equal(p('https://intranet/'), 'single_label');
    assert.equal(p('https://intranet/', { allowPrivate: true }), 'ok');
    for (const [u, why] of [['https://127.0.0.1/', 'loopback'], ['https://[::1]/', 'loopback'], ['https://169.254.169.254/latest', 'metadata'], ['https://[fe80::1]/', 'metadata'],
      ['https://10.0.0.2/', 'private'], ['https://192.168.1.2/', 'private'], ['https://100.64.0.1/', 'private'], ['https://[fd00::1]/', 'private'], ['https://0.0.0.0/', 'unspecified'],
      ['https://[::ffff:127.0.0.1]/', 'loopback'], ['https://[::ffff:10.0.0.1]/', 'private']]) {
      assert.equal(p(u), why, u);
    }
    // 允许内网时：私网可以，回环 / 元数据 / 0.0.0.0 仍然不行
    assert.equal(p('https://192.168.1.2/', { allowPrivate: true }), 'ok');
    assert.equal(p('https://[fd00::1]/', { allowPrivate: true }), 'ok');
    assert.equal(p('https://127.0.0.1/', { allowPrivate: true }), 'loopback');
    assert.equal(p('https://169.254.169.254/', { allowPrivate: true }), 'metadata');
    assert.equal(p('https://[fd00:ec2::254]/', { allowPrivate: true }), 'metadata');
    assert.equal(p('https://100.100.100.200/', { allowPrivate: true }), 'metadata');
    assert.equal(p('x'.repeat(3000)), 'syntax');
    assert.equal(judgeIp('8.8.8.8', false), null);
  });
});

describe('解析、固定地址、不跟随重定向、超时、大小', () => {
  test('域名的所有解析结果都要合格，固定连第一个地址；有一个是内网就拒绝（防重绑定）', async () => {
    let answer = [{ address: '93.184.216.34', family: 4 }];
    const resolve = async () => answer;
    const fc = fakeConnect();
    const ob = createOutbound({ resolve, connect: fc.connect });
    const r = await ob.request('https://hooks.example.com/p?q=1', { method: 'POST', body: 'x' });
    assert.equal(r.status, 200);
    assert.equal(fc.calls[0].address, '93.184.216.34');
    assert.equal(fc.calls[0].host, 'hooks.example.com');
    assert.equal(fc.calls[0].path, '/p?q=1');
    assert.equal(fc.calls[0].headers['content-length'], '1');
    // 换绑：同一个域名第二次解析成内网 → 拒绝（没有连接）
    answer = [{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }];
    assert.equal(await reason(ob.request('https://hooks.example.com/')), 'dns_private');
    answer = [{ address: '127.0.0.1', family: 4 }];
    assert.equal(await reason(ob.request('https://hooks.example.com/')), 'dns_loopback');
    assert.equal(await reason(ob.request('https://hooks.example.com/', { allowPrivate: true })), 'dns_loopback');
    answer = [{ address: '192.168.0.9', family: 4 }];
    assert.equal((await ob.request('https://hooks.example.com/', { allowPrivate: true })).status, 200);
    assert.equal(fc.calls.at(-1).address, '192.168.0.9');
    answer = [];
    assert.equal(await reason(ob.request('https://hooks.example.com/')), 'dns');
    assert.equal(await reason(createOutbound({ resolve: async () => { throw new Error('nx'); }, connect: fc.connect }).request('https://x.example.com/')), 'dns');
    // check()：保存时用，只解析不连接
    const before = fc.calls.length;
    answer = [{ address: '10.0.0.1', family: 4 }];
    assert.equal(await reason(ob.check('https://hooks.example.com/')), 'dns_private');
    assert.equal(fc.calls.length, before);
  });

  test('3xx 原样返回（不跟随）；超时；响应太大立即断开；连不上', async () => {
    const resolve = async () => [{ address: '93.184.216.34', family: 4 }];
    let fc = fakeConnect([{ status: 302, headers: { location: 'http://127.0.0.1/' } }]);
    let ob = createOutbound({ resolve, connect: fc.connect });
    const r = await ob.request('https://a.example.com/');
    assert.equal(r.status, 302);
    assert.equal(fc.calls.length, 1, '没有去请求 Location');
    fc = fakeConnect([{ hang: true }]);
    ob = createOutbound({ resolve, connect: fc.connect });
    assert.equal(await reason(ob.request('https://a.example.com/', { timeoutMs: 50 })), 'timeout');
    fc = fakeConnect([{ status: 200, body: 'x'.repeat(5000) }]);
    ob = createOutbound({ resolve, connect: fc.connect });
    assert.equal(await reason(ob.request('https://a.example.com/', { maxBytes: 1000 })), 'too_large');
    fc = fakeConnect([{ throw: true }]);
    ob = createOutbound({ resolve, connect: fc.connect });
    assert.equal(await reason(ob.request('https://a.example.com/')), 'connect');
  });

  test('默认连接器真的连到固定的地址（主机名本身解析不出来也照样连上），Host 头照写主机名', async () => {
    let seen = null;
    const srv = createServer((req, res) => { seen = { host: req.headers.host, url: req.url, method: req.method }; res.end('ok'); });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const res = await nodeConnect({ protocol: 'http:', host: 'pinned.invalid', address: '127.0.0.1', family: 4, port: srv.address().port, path: '/x?y', method: 'POST', headers: {}, body: Buffer.from('hi') });
      const chunks = [];
      for await (const c of res.body) chunks.push(c);
      assert.equal(Buffer.concat(chunks).toString(), 'ok');
      assert.deepEqual(seen, { host: `pinned.invalid:${srv.address().port}`, url: '/x?y', method: 'POST' });
    } finally {
      srv.close();
    }
  });
});

describe('库里密钥的加密存储', () => {
  test('nweb:v1 密文；aad 绑定位置；明文旧值照常读、resealIfPlain 转密文；换了密钥 → SecretUnavailable（不带内容）', () => {
    const key = randomBytes(32);
    const s = seal(key, 'client-secret-xyz', 'idp:1:clientSecret');
    assert.ok(isSealed(s) && s.startsWith('nweb:v1.') && !s.includes('client-secret'));
    assert.equal(open(key, s, 'idp:1:clientSecret'), 'client-secret-xyz');
    assert.throws(() => open(key, s, 'idp:2:clientSecret'), SecretUnavailable);
    assert.throws(() => open(randomBytes(32), s, 'idp:1:clientSecret'), (e) => e instanceof SecretUnavailable && !e.message.includes('client-secret'));
    assert.equal(seal(key, '', 'x'), '');
    assert.equal(open(key, '', 'x'), '');
    assert.equal(open(key, 'legacy-plain', 'x'), 'legacy-plain');
    const re = resealIfPlain(key, 'legacy-plain', 'x');
    assert.ok(isSealed(re));
    assert.equal(open(key, re, 'x'), 'legacy-plain');
    assert.equal(resealIfPlain(key, re, 'x'), re);
  });
});
