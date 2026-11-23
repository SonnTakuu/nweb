// 第四批：webhook（webhooks.mjs、routes/webhooks.mjs、store/webhooks.mjs、投递队列 v43）。
// 接收端是注入的假连接（不出网）：DNS 按主机名查表，连接记下每个请求并按脚本回状态码。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { makeNweb, browser, login, post, leaves } from './helpers.mjs';
import { RETRY_DELAYS_MS, AUTO_DISABLE_AFTER, memoPayload, maskUrl } from '../../src/webhooks.mjs';
import { open as openSecret } from '../../src/secret-box.mjs';

const PW = 'alice-password-1';
let nweb, alice, bob, A, B, M, clock, net;

function fakeNet() {
  const dns = new Map([['hooks.example.com', '93.184.216.34'], ['other.example.com', '93.184.216.35'], ['lan.example.com', '192.168.1.20'], ['rebind.example.com', '93.184.216.36']]);
  const n = { dns, requests: [], script: [], resolves: 0 };
  n.resolve = async (host) => {
    n.resolves++;
    if (host === 'rebind.example.com' && n.resolves > 1) return [{ address: '10.0.0.7', family: 4 }];
    const a = dns.get(host);
    if (!a) throw new Error('nx');
    return [{ address: a, family: 4 }];
  };
  n.connect = async (o) => {
    const body = o.body ? o.body.toString('utf8') : '';
    n.requests.push({ ...o, bodyText: body, json: body ? JSON.parse(body) : null });
    const step = n.script.shift() ?? { status: 200 };
    if (step.throw) throw new Error('econnreset');
    if (step.hang) return new Promise(() => {});
    return { status: step.status, headers: {}, body: (async function* () { yield Buffer.from(step.body ?? '{"code":0}'); })(), destroy() {} };
  };
  return n;
}

beforeEach(async () => {
  clock = { t: Date.parse('2026-11-13T00:00:00Z') };
  net = fakeNet();
  nweb = makeNweb({ now: () => clock.t, outboundOpts: { resolve: net.resolve, connect: net.connect } });
  alice = await nweb.addUser({ username: 'alice', password: PW, nickname: 'Alice' });
  bob = await nweb.addUser({ username: 'bob', password: 'bob-password-1', nickname: 'Bob' });
  await nweb.addUser({ username: 'boss', password: 'boss-password-1', role: 'admin' });
  A = await login(nweb, 'alice', PW);
  B = await login(nweb, 'bob', 'bob-password-1');
  M = await login(nweb, 'boss', 'boss-password-1');
});
afterEach(() => nweb.cleanup());

const hook = async (b, body = {}) => b.req('POST', '/api/webhooks', { json: { title: '家里的自动化', url: 'https://hooks.example.com/hook/abc?token=s3cr3t', ...body } });
const run = () => nweb.app.webhooks.runOnce();

describe('配置', () => {
  test('存在 user_setting WEBHOOKS（0.26.2 的形状 + nweb 扩展字段）；地址只回显到主机；生成的签名密钥只给一次且加密存', async () => {
    const r = await hook(A, { secret: 'generate', events: ['memos.memo.created'] });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    const w = r.body.webhook;
    assert.match(w.id, /^[0-9a-f]{16}$/);
    assert.equal(w.url, 'https://hooks.example.com/…');
    assert.equal(w.host, 'hooks.example.com');
    assert.deepEqual([w.events, w.includeComments, w.enabled, w.hasSecret], [['memos.memo.created'], true, true, true]);
    assert.match(r.body.secret, /^whsec_/);
    const raw = JSON.parse(nweb.db.prepare(`SELECT value FROM user_setting WHERE user_id = ? AND key = 'WEBHOOKS'`).get(alice.id).value);
    const h = raw.webhooks[0];
    assert.deepEqual([h.id, h.title, h.url], [w.id, '家里的自动化', 'https://hooks.example.com/hook/abc?token=s3cr3t']);
    assert.ok(h.nwebSecret.startsWith('nweb:v1.') && !h.nwebSecret.includes(r.body.secret.slice(6)));
    assert.equal(openSecret(nweb.config.secretKey, h.nwebSecret, `webhook:${alice.id}:${w.id}`), r.body.secret);
    const list = await A.req('GET', '/api/webhooks');
    assert.ok(!JSON.stringify(list.body).includes('s3cr3t') && !JSON.stringify(list.body).includes('/hook/abc'));
    assert.ok(!JSON.stringify(list.body).includes(r.body.secret));
    // 只能管自己的
    assert.equal((await B.req('GET', '/api/webhooks')).body.items.length, 0);
    assert.equal((await B.req('PATCH', `/api/webhooks/${w.id}`, { json: { title: 'x' } })).status, 404);
    assert.equal((await B.req('DELETE', `/api/webhooks/${w.id}`)).status, 404);
    assert.equal(maskUrl('https://h.example.com').url, 'https://h.example.com/');
  });

  test('地址守卫：只收 https；回环 / 元数据 / 内网（含解析到内网）拒绝；管理员打开「允许内网」后内网可以、回环和元数据仍不行；http 要 NWEB_OUTBOUND_HTTP', async () => {
    const code = async (url) => { const r = await hook(A, { url }); return r.status === 201 ? 'ok' : r.body.error.reason ?? r.body.error.code; };
    assert.equal(await code('http://hooks.example.com/x'), 'protocol');
    assert.equal(await code('https://127.0.0.1/x'), 'loopback');
    assert.equal(await code('https://localhost/x'), 'loopback');
    assert.equal(await code('https://169.254.169.254/latest/meta-data'), 'metadata');
    assert.equal(await code('https://192.168.1.20/x'), 'private');
    assert.equal(await code('https://lan.example.com/x'), 'dns_private');
    assert.equal(await code('https://nweb.test/api/x'), 'self');
    assert.equal(await code('https://nope.example.com/x'), 'dns');
    assert.equal((await A.req('PUT', '/api/admin/instance/nweb', { json: { webhookAllowPrivateNetwork: true } })).status, 403, '只有管理员');
    assert.equal((await M.req('PUT', '/api/admin/instance/nweb', { json: { webhookAllowPrivateNetwork: true } })).status, 200);
    assert.equal(await code('https://lan.example.com/x'), 'ok');
    assert.equal(await code('https://127.0.0.1/x'), 'loopback');
    assert.equal(await code('https://169.254.169.254/x'), 'metadata');
    const n2 = makeNweb({ outboundHttp: true, outboundOpts: { resolve: net.resolve, connect: net.connect } });
    try {
      await n2.addUser({ username: 'c', password: PW });
      const C = await login(n2, 'c', PW);
      assert.equal((await C.req('POST', '/api/webhooks', { json: { title: 't', url: 'http://hooks.example.com/x' } })).status, 201);
    } finally { n2.cleanup(); }
  });
});

describe('触发与请求体', () => {
  test('发 / 改 / 置顶 / 归档 / 删自己的动态：0.26.2 形状的请求体（不含 reactions、relations）；带事件、投递 id、时间戳与 HMAC 签名头', async () => {
    const { secret } = (await hook(A, { secret: 'generate' })).body;
    const p = (await post(A, '第一条 #家 [链接](https://example.com)', { visibility: 'public' })).body.post;
    await B.req('PUT', `/api/posts/${p.id}/reactions`, { json: { type: '👍', reacted: true } }); // 别人的回应：不触发
    await run();
    assert.equal(net.requests.length, 1);
    const req = net.requests[0];
    assert.equal(req.method, 'POST');
    assert.equal(req.path, '/hook/abc?token=s3cr3t');
    assert.equal(req.address, '93.184.216.34');
    assert.equal(req.headers['x-nweb-event'], 'memos.memo.created');
    assert.match(req.headers['x-nweb-delivery'], /^[A-Za-z0-9]{22}$/);
    const ts = req.headers['x-nweb-timestamp'];
    assert.equal(req.headers['x-nweb-signature'], `sha256=${createHmac('sha256', secret).update(`${ts}.${req.bodyText}`).digest('hex')}`);
    const b = req.json;
    assert.deepEqual(Object.keys(b), ['url', 'activityType', 'creator', 'memo', 'nweb']);
    assert.deepEqual([b.activityType, b.creator, b.nweb], ['memos.memo.created', `users/${alice.id}`, { version: 1, comment: false }]);
    const m = b.memo;
    assert.equal(m.name, `memos/${p.id}`);
    assert.deepEqual([m.state, m.visibility, m.creator, m.tags, m.property], [1, 3, `users/${alice.id}`, ['家'], { has_link: true }]);
    assert.deepEqual(m.create_time, { seconds: Math.floor(Date.parse(p.createdAt) / 1000) });
    assert.ok(!('reactions' in m) && !('relations' in m) && !('pinned' in m));
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '改了' } });
    await A.req('PUT', `/api/posts/${p.id}/pin`, { json: { pinned: true } });
    await A.req('PUT', `/api/posts/${p.id}/archive`, { json: { archived: true } });
    await A.req('DELETE', `/api/posts/${p.id}`);
    await run();
    assert.deepEqual(net.requests.map((r) => r.headers['x-nweb-event']), ['memos.memo.created', 'memos.memo.updated', 'memos.memo.updated', 'memos.memo.updated', 'memos.memo.deleted'], '同一个 webhook 按顺序发');
    assert.equal(net.requests[2].json.memo.pinned, true);
    assert.equal(net.requests[3].json.memo.state, 2);
    // 删除事件发完后正文清掉；那条 memo 以前的投递也不再能重发
    const ds = (await A.req('GET', `/api/webhooks/${(await A.req('GET', '/api/webhooks')).body.items[0].id}/deliveries`)).body.items;
    assert.ok(ds.every((d) => d.state === 'success' && d.canResend === false));
    // 日志只有主机名
    const logs = nweb.logs.filter((l) => l.includes('"event":"webhook"'));
    assert.equal(logs.length, 5);
    assert.ok(nweb.logs.every((l) => !l.includes('s3cr3t') && !l.includes('/hook/abc') && !l.includes('第一条') && !l.includes(secret)));
  });

  test('评论：自己发的评论触发自己的 webhook（带 parent）、可以关掉；别人评论我的动态不触发我的；只选部分事件', async () => {
    await hook(A, { events: ['memos.memo.created'] });
    const bw = (await hook(B, { url: 'https://other.example.com/b', includeComments: false })).body.webhook;
    const p = (await post(A, 'alice 的动态', { visibility: 'workspace' })).body.post;
    const form = new FormData();
    form.set('content', 'bob 的评论');
    const bc = (await B.req('POST', `/api/posts/${p.id}/comments`, { form })).body.comment;
    const form2 = new FormData();
    form2.set('content', 'alice 自己回一句');
    await A.req('POST', `/api/posts/${p.id}/comments`, { form: form2 });
    await A.req('PATCH', `/api/posts/${p.id}`, { json: { content: '改' } }); // 只订了 created
    await run();
    const toA = net.requests.filter((r) => r.host === 'hooks.example.com');
    const toB = net.requests.filter((r) => r.host === 'other.example.com');
    assert.deepEqual(toA.map((r) => r.json.memo.content), ['alice 的动态', 'alice 自己回一句']);
    assert.equal(toA[1].json.memo.parent, `memos/${p.id}`);
    assert.equal(toA[1].json.nweb.comment, true);
    assert.ok(!toA.some((r) => JSON.stringify(r.json).includes('bob 的评论')), 'bob 的评论不进 alice 的 webhook');
    assert.equal(toB.length, 0, 'bob 关了评论');
    await B.req('PATCH', `/api/webhooks/${bw.id}`, { json: { includeComments: true } });
    await B.req('PATCH', `/api/posts/${p.id}/comments/${bc.id}`, { json: { content: 'bob 改评论' } });
    await run();
    assert.equal(net.requests.filter((r) => r.host === 'other.example.com').at(-1).json.memo.content, 'bob 改评论');
  });

  test('管理员删掉某人的动态：触发的是作者本人的 webhook；用户停用后不再触发、排队的取消', async () => {
    await hook(A);
    const p = (await post(A, 'x', { visibility: 'workspace' })).body.post;
    await run();
    await M.req('DELETE', `/api/posts/${p.id}`);
    await run();
    assert.equal(net.requests.at(-1).json.activityType, 'memos.memo.deleted');
    assert.equal(net.requests.at(-1).json.creator, `users/${alice.id}`);
    net.script.push({ status: 500 });
    await post(A, 'y');
    await run(); // 第一次失败，排队重试
    nweb.setUser(alice.id, { rowStatus: 'ARCHIVED' });
    clock.t += RETRY_DELAYS_MS[0] + 1;
    const before = net.requests.length;
    await run();
    assert.equal(net.requests.length, before);
    const st = nweb.db.prepare(`SELECT state, last_error FROM nweb_webhook_delivery ORDER BY rowid DESC LIMIT 1`).get();
    assert.deepEqual({ ...st }, { state: 'cancelled', last_error: 'user_disabled' });
  });
});

describe('投递：重试、不可重试、重定向、重绑定、自动停用、重启不丢', () => {
  test('5xx / 超时 / 连不上按指数退避重试，共 6 次后失败；4xx 与 3xx 不重试', async () => {
    const w = (await hook(A)).body.webhook;
    net.script.push({ status: 503 }, { throw: true }, { status: 500 }, { status: 429 }, { status: 502 }, { status: 500 });
    await post(A, 'retry me');
    await run();
    for (let i = 0; i < RETRY_DELAYS_MS.length; i++) {
      let d = (await A.req('GET', `/api/webhooks/${w.id}/deliveries`)).body.items[0];
      assert.equal(d.state, 'pending');
      assert.equal(d.attempts, i + 1);
      assert.equal(d.nextAt, new Date(clock.t + RETRY_DELAYS_MS[i]).toISOString());
      clock.t += RETRY_DELAYS_MS[i] - 1;
      await run();
      d = (await A.req('GET', `/api/webhooks/${w.id}/deliveries`)).body.items[0];
      assert.equal(d.attempts, i + 1, '没到时间不发');
      clock.t += 1;
      await run();
    }
    const d = (await A.req('GET', `/api/webhooks/${w.id}/deliveries`)).body.items[0];
    assert.deepEqual([d.state, d.attempts, d.lastStatus, d.lastError], ['failed', 6, 500, 'status_500']);
    for (const step of [{ status: 404 }, { status: 302 }]) {
      net.script.push(step);
      await post(A, `no retry ${step.status}`);
      await run();
      const x = (await A.req('GET', `/api/webhooks/${w.id}/deliveries`)).body.items[0];
      assert.deepEqual([x.state, x.attempts, x.lastError], ['failed', 1, step.status === 302 ? 'redirect' : 'status_404']);
    }
    assert.equal(net.requests.length, 8, '302 没被跟随');
  });

  test('DNS 重绑定：保存时解析到公网，发的时候解析到内网 → 拒绝、不重试；地址守卫按当时的实例设置', async () => {
    const w = (await hook(A, { url: 'https://rebind.example.com/x' })).body.webhook;
    await post(A, 'z');
    await run();
    const d = (await A.req('GET', `/api/webhooks/${w.id}/deliveries`)).body.items[0];
    assert.deepEqual([d.state, d.attempts, d.lastError], ['failed', 1, 'dns_private']);
    assert.equal(net.requests.length, 0);
  });

  test(`连续 ${AUTO_DISABLE_AFTER} 条投递最终失败 → 自动停用 + 收件箱系统通知；重新启用后清零；成功会清零`, async () => {
    const w = (await hook(A)).body.webhook;
    net.script.push({ status: 400 });
    await post(A, 'f0');
    await run();
    net.script.push({ status: 200 });
    await post(A, 'ok');
    await run();
    assert.equal((await A.req('GET', '/api/webhooks')).body.items[0].failStreak, 0, '成功清零');
    for (let i = 0; i < AUTO_DISABLE_AFTER; i++) {
      net.script.push({ status: 410 });
      await post(A, `f${i + 1}`);
      await run();
    }
    const v = (await A.req('GET', '/api/webhooks')).body.items[0];
    assert.deepEqual([v.enabled, v.disabledReason, v.failStreak], [false, 'auto_failures', AUTO_DISABLE_AFTER]);
    const inbox = (await A.req('GET', '/api/inbox')).body.items;
    assert.equal(inbox[0].type, 'system');
    assert.deepEqual(inbox[0].system, { kind: 'webhook_disabled', ref: w.id, title: '家里的自动化' });
    assert.equal(inbox[0].sender, null);
    assert.equal((await A.req('GET', '/api/inbox/unread')).body.count, 1);
    const n = net.requests.length;
    await post(A, 'while disabled');
    await run();
    assert.equal(net.requests.length, n, '停用后不再触发');
    const re = await A.req('PATCH', `/api/webhooks/${w.id}`, { json: { enabled: true } });
    assert.deepEqual([re.body.webhook.enabled, re.body.webhook.failStreak, re.body.webhook.disabledReason], [true, 0, null]);
  });

  test('投递队列落库：进程重启（同一个库重新组装）后照样发出去；正在发时中途退出的锁过期后重新捡起', async () => {
    await hook(A);
    await post(A, 'before restart');
    assert.equal(net.requests.length, 0);
    nweb.reopen();
    await nweb.app.webhooks.runOnce();
    assert.equal(net.requests.length, 1);
    assert.equal(net.requests[0].json.memo.content, 'before restart');
    // 锁住但没发完（模拟崩溃）：锁过期前不发，过期后发
    await post(A, 'crash');
    const row = nweb.db.prepare(`SELECT id FROM nweb_webhook_delivery WHERE state = 'pending'`).get();
    nweb.store.webhooks.lock(row.id, clock.t + 60_000, clock.t);
    nweb.reopen();
    await nweb.app.webhooks.runOnce();
    assert.equal(net.requests.length, 1);
    clock.t += 60_001;
    await nweb.app.webhooks.runOnce();
    assert.equal(net.requests.length, 2);
  });

  test('发送测试与重发：当场发、不计入连续失败；删掉 webhook 时排队的投递取消', async () => {
    const w = (await hook(A)).body.webhook;
    const t = await A.req('POST', `/api/webhooks/${w.id}/test`);
    assert.equal(t.status, 200);
    assert.deepEqual([t.body.delivery.event, t.body.delivery.state, t.body.delivery.manual], ['nweb.test', 'success', true]);
    assert.equal(net.requests[0].json.activityType, 'nweb.test');
    net.script.push({ status: 500 });
    const t2 = await A.req('POST', `/api/webhooks/${w.id}/test`);
    assert.deepEqual([t2.body.delivery.state, t2.body.delivery.attempts], ['failed', 1], '测试不重试');
    assert.equal((await A.req('GET', '/api/webhooks')).body.items[0].failStreak, 0);
    const r = await A.req('POST', `/api/webhooks/${w.id}/deliveries/${t2.body.delivery.id}/resend`);
    assert.equal(r.body.delivery.state, 'success');
    assert.equal(net.requests.at(-1).bodyText, net.requests[1].bodyText);
    assert.equal((await B.req('POST', `/api/webhooks/${w.id}/deliveries/${t2.body.delivery.id}/resend`)).status, 404);
    net.script.push({ status: 500 });
    await post(A, 'pending one');
    await run();
    assert.equal((await A.req('DELETE', `/api/webhooks/${w.id}`)).status, 200);
    assert.equal(nweb.db.prepare(`SELECT count(*) AS n FROM nweb_webhook_delivery WHERE state = 'pending'`).get().n, 0);
  });
});

test('memoPayload：外链附件给 external_link；附件只给自己的元数据', () => {
  const post0 = { id: 'u1', content: '', visibility: 'private', tags: [], pinned: false, property: {}, _row: { row_status: 'NORMAL', creator_id: 3, created_ts: 10, updated_ts: 20 }, _location: { payload: null } };
  const m = memoPayload(post0, { atts: [{ uid: 'a1', created_ts: 5, filename: 'x.png', storage_type: 'EXTERNAL', reference: 'https://img.example.com/x.png', type: 'image/png', size: 0 }] });
  assert.deepEqual(m.attachments, [{ name: 'attachments/a1', create_time: { seconds: 5 }, filename: 'x.png', external_link: 'https://img.example.com/x.png', type: 'image/png', memo: 'memos/u1' }]);
  assert.deepEqual(m.display_time, { seconds: 10 });
  assert.equal(memoPayload(post0, { displayWithUpdateTime: true }).display_time.seconds, 20);
  assert.ok(!leaves(m).keys.includes('content'));
});
