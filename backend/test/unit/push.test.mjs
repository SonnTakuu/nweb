// Web Push（01-架构.md「推送」）。不发真的网络请求：发送函数注入假的，只记录调用。
// NWeb（真代码）在临时库上跑（直连库，不再有 Memos 替身）。

import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createECDH } from 'node:crypto';
import { generateVAPIDKeys } from 'web-push';
import { loadConfig, parsePushConfig, ConfigError, DEFAULT_PUSH_HOSTS } from '../../src/config.mjs';
import { migrate } from '../../src/db.mjs';
import { createSettings } from '../../src/settings.mjs';
import {
  createPush, findMentions, planPostPushes, planCommentPushes, planReactionPushes, checkEndpoint, uaSummary, buildPayload,
  MAX_DEVICES_PER_USER, postUrl,
} from '../../src/push.mjs';
import { PUSH_KINDS, PUSH_SETTING_KEYS } from '../../src/push-kinds.mjs';
import { PUSH_DICT } from '../../src/push-dict.mjs';
import { makeNweb, browser, tempDb, leaves } from './helpers.mjs';

const VAPID = generateVAPIDKeys();
const SUBJECT = 'mailto:ops@example.com';
const PUSH_ENV = { NWEB_VAPID_PUBLIC: VAPID.publicKey, NWEB_VAPID_PRIVATE: VAPID.privateKey, NWEB_VAPID_SUBJECT: SUBJECT };
const BASE_ENV = {
  NWEB_PORT: '18080', NWEB_PUBLIC_ORIGIN: 'https://nweb-dev.example', NWEB_DB_PATH: '/data/nweb.db',
  NWEB_DATA_DIR: '/data/files', NWEB_SECRET_KEY: randomBytes(32).toString('base64'),
};
const PUSH_CONFIG = parsePushConfig(PUSH_ENV);

// 一个「浏览器订阅」：endpoint + 有效形状的 p256dh（65 字节 0x04 开头）和 auth（16 字节）。
let subSeq = 0;
function fakeSub(host = 'fcm.googleapis.com') {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return {
    endpoint: `https://${host}/fcm/send/dev-${++subSeq}-${randomBytes(12).toString('base64url')}`,
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') },
  };
}

// 假的发送函数：记下每次调用；按 endpoint 决定结果（默认成功）。
function fakeSender() {
  const calls = [];
  const outcome = new Map(); // endpoint → () => Promise
  const send = (subscription, payload, options) => {
    calls.push({ subscription, payload: JSON.parse(payload), options });
    const o = outcome.get(subscription.endpoint);
    return o ? o() : Promise.resolve({ statusCode: 201 });
  };
  const fail = (statusCode) => () => Promise.reject(Object.assign(new Error('Received unexpected response code'), { statusCode }));
  return { send, calls, outcome, fail };
}

describe('配置：VAPID 三个变量', () => {
  test('都没设 → 推送关闭；都设了 → 开启；允许表含默认主机', () => {
    const off = loadConfig(BASE_ENV).push;
    assert.equal(off.enabled, false);
    assert.equal(off.publicKey, null);
    assert.equal(off.privateKey, null);
    assert.deepEqual([...off.allowHosts], [...DEFAULT_PUSH_HOSTS]);
    const on = loadConfig({ ...BASE_ENV, ...PUSH_ENV }).push;
    assert.equal(on.enabled, true);
    assert.equal(on.publicKey, VAPID.publicKey);
    assert.equal(on.subject, SUBJECT);
    assert.equal(loadConfig({ ...BASE_ENV, ...PUSH_ENV, NWEB_VAPID_SUBJECT: 'https://nweb.example/contact' }).push.enabled, true);
    // 空白等同没设
    assert.equal(loadConfig({ ...BASE_ENV, NWEB_VAPID_PUBLIC: '  ', NWEB_VAPID_PRIVATE: '', NWEB_VAPID_SUBJECT: ' ' }).push.enabled, false);
  });

  test('只设一部分 → 启动报错，说缺哪个键；写错 → 报错；报错里不带出值', () => {
    const keys = Object.keys(PUSH_ENV);
    for (const k of keys) {
      const env = { ...BASE_ENV, ...PUSH_ENV };
      delete env[k];
      assert.throws(() => loadConfig(env), (e) => e instanceof ConfigError && e.message.includes(k) && !e.message.includes(VAPID.privateKey));
    }
    for (const k of keys) {
      assert.throws(() => loadConfig({ ...BASE_ENV, [k]: PUSH_ENV[k] }), ConfigError, k);
    }
    const other = generateVAPIDKeys();
    for (const [patch, key] of [
      [{ NWEB_VAPID_PUBLIC: 'not-a-key' }, 'NWEB_VAPID_PUBLIC'],
      [{ NWEB_VAPID_PRIVATE: 'short' }, 'NWEB_VAPID_PRIVATE'],
      [{ NWEB_VAPID_PRIVATE: other.privateKey }, 'NWEB_VAPID_PUBLIC'], // 不是同一对
      [{ NWEB_VAPID_SUBJECT: 'ops@example.com' }, 'NWEB_VAPID_SUBJECT'],
      [{ NWEB_VAPID_SUBJECT: 'http://nweb.example' }, 'NWEB_VAPID_SUBJECT'],
    ]) {
      assert.throws(() => loadConfig({ ...BASE_ENV, ...PUSH_ENV, ...patch }), (e) => e instanceof ConfigError && e.message.includes(key)
        && !e.message.includes(VAPID.privateKey) && !e.message.includes(other.privateKey), JSON.stringify(patch));
    }
  });

  test('NWEB_PUSH_ALLOW_HOSTS 追加主机；写法不对报错', () => {
    const c = loadConfig({ ...BASE_ENV, ...PUSH_ENV, NWEB_PUSH_ALLOW_HOSTS: 'push.example.com, *.Push.Example.Org' }).push;
    assert.ok(c.allowHosts.includes('push.example.com') && c.allowHosts.includes('*.push.example.org'));
    assert.ok(DEFAULT_PUSH_HOSTS.every((h) => c.allowHosts.includes(h)));
    for (const bad of ['*', 'https://x.com', 'x.com:443', 'x.com/path', 'localhost', '*.']) {
      assert.throws(() => loadConfig({ ...BASE_ENV, NWEB_PUSH_ALLOW_HOSTS: bad }), /NWEB_PUSH_ALLOW_HOSTS/, bad);
    }
  });
});

describe('纯函数', () => {
  test('endpoint 主机白名单：只放行 https、默认端口、允许表里的主机', () => {
    const hosts = DEFAULT_PUSH_HOSTS;
    for (const ok of ['https://fcm.googleapis.com/fcm/send/abc', 'https://web.push.apple.com/QAbc', 'https://updates.push.services.mozilla.com/wpush/v2/x',
      'https://wns2-par02p.notify.windows.com/w/?token=x', 'https://FCM.googleapis.com:443/fcm/send/abc']) {
      assert.equal(checkEndpoint(ok, hosts), null, ok);
    }
    for (const bad of ['http://fcm.googleapis.com/fcm/send/abc', 'https://fcm.googleapis.com:8443/x', 'https://u:p@fcm.googleapis.com/x',
      'https://fcm.googleapis.com.evil.com/x', 'https://evilfcm.googleapis.com/x', 'https://push.apple.com/x', 'https://evilpush.apple.com/x',
      'https://127.0.0.1/x', 'https://memos:5230/api/v1/users', 'https://notify.windows.com/x']) {
      assert.equal(checkEndpoint(bad, hosts), 'push_host_not_allowed', bad);
    }
    for (const bad of ['', 'not a url', 5, null, `https://fcm.googleapis.com/${'x'.repeat(3000)}`]) {
      assert.equal(checkEndpoint(bad, hosts), 'bad_subscription', String(bad).slice(0, 30));
    }
  });

  test('@ 判定：按 Memos 用户名 @username 匹配，小写去重，排除邮箱和过长的', () => {
    assert.deepEqual(findMentions('@alice 你好 @Bob，还有@carol-x。'), ['alice', 'bob', 'carol-x']);
    assert.deepEqual(findMentions('（@alice）@alice @ALICE'), ['alice']);
    assert.deepEqual(findMentions('mail me: bob@example.com'), []);
    assert.deepEqual(findMentions('@bob- 结尾的连字符不算进用户名'), ['bob']);
    assert.deepEqual(findMentions(`@${'a'.repeat(33)}`), []);
    assert.deepEqual(findMentions(`@${'a'.repeat(32)}`), ['a'.repeat(32)]);
    assert.deepEqual(findMentions('@-x @ 空格'), []);
    assert.deepEqual(findMentions(''), []);
    assert.deepEqual(findMentions(undefined), []);
    assert.deepEqual(findMentions('第一行\n@dave'), ['dave']);
  });

  const cands = [
    { id: 1, username: 'alice', disabled: false },
    { id: 2, username: 'bob', disabled: false },
    { id: 3, username: 'carol', disabled: false },
    { id: 4, username: 'old', disabled: true },
  ];

  test('发动态的推送计划：private 不推；不推作者和停用用户；被 @ 的优先 mention', () => {
    assert.deepEqual(planPostPushes({ authorId: 1, visibility: 'private', text: '@bob', candidates: cands }), []);
    assert.deepEqual(planPostPushes({ authorId: 1, visibility: 'workspace', text: 'hi @Bob @old @alice', candidates: cands }), [
      { userId: 2, kinds: ['posts.mention', 'posts.new'] },
      { userId: 3, kinds: ['posts.new'] },
    ]);
    assert.equal(planPostPushes({ authorId: 1, visibility: 'public', text: '', candidates: cands }).length, 2);
  });

  test('评论的推送计划（接口以后做）：作者收 comment（被 @ 则 mention 优先），其他被 @ 的收 mention；private 只考虑作者', () => {
    assert.deepEqual(planCommentPushes({ postAuthorId: 1, postVisibility: 'workspace', commenterId: 2, text: '赞 @carol', candidates: cands }), [
      { userId: 1, kinds: ['posts.comment'] },
      { userId: 3, kinds: ['posts.mention'] },
    ]);
    assert.deepEqual(planCommentPushes({ postAuthorId: 1, postVisibility: 'workspace', commenterId: 2, text: '@alice 看', candidates: cands }), [
      { userId: 1, kinds: ['posts.mention', 'posts.comment'] },
    ]);
    // 作者自己评论自己：不推自己，只推被 @ 的
    assert.deepEqual(planCommentPushes({ postAuthorId: 1, postVisibility: 'workspace', commenterId: 1, text: '@bob @alice', candidates: cands }), [
      { userId: 2, kinds: ['posts.mention'] },
    ]);
    assert.deepEqual(planCommentPushes({ postAuthorId: 1, postVisibility: 'private', commenterId: 1, text: '@bob', candidates: cands }), []);
    assert.deepEqual(planCommentPushes({ postAuthorId: 4, postVisibility: 'workspace', commenterId: 2, text: 'x', candidates: cands }), []);
  });

  test('回应的推送计划（预留 posts.reaction）：只推作者，不推自己', () => {
    assert.deepEqual(planReactionPushes({ postAuthorId: 1, reactorId: 2, candidates: cands }), [{ userId: 1, kinds: ['posts.reaction'] }]);
    assert.deepEqual(planReactionPushes({ postAuthorId: 1, reactorId: 1, candidates: cands }), []);
  });

  test('登记表：每个推送项目都有设置键、TTL、urgency 和三语词条；设置键清单', () => {
    assert.deepEqual([...PUSH_SETTING_KEYS].sort(), ['push.chat.assistant', 'push.chat.member', 'push.chat.notify',
      'push.collab.card', 'push.photos.album.invite', 'push.photos.album.new', 'push.posts.coedit', 'push.posts.comment', 'push.posts.mention', 'push.posts.new', 'push.posts.reaction', 'push.preview', 'push.videos.group']);
    for (const [kind, meta] of Object.entries(PUSH_KINDS)) {
      if (kind !== 'test' && kind !== 'sora.candidate') assert.equal(meta.setting, `push.${kind}`);
      assert.ok(['very-low', 'low', 'normal', 'high'].includes(meta.urgency));
      for (const lang of ['en', 'zh', 'ja']) {
        assert.equal(typeof PUSH_DICT[lang][meta.dict].title, 'string', `${lang} ${kind}`);
        assert.equal(typeof PUSH_DICT[lang][meta.dict].hidden, 'string', `${lang} ${kind}`);
      }
    }
    assert.equal(PUSH_KINDS['chat.member'].ttl, 86400);
    assert.equal(PUSH_KINDS['chat.member'].urgency, 'high');
    assert.equal(PUSH_KINDS['posts.new'].ttl, 3 * 86400);
    assert.equal(PUSH_KINDS['posts.new'].urgency, 'normal');
    assert.equal(PUSH_KINDS['sora.candidate'].setting, null);
    assert.equal(PUSH_KINDS['sora.candidate'].ttl, 86400);
    assert.equal(PUSH_KINDS['sora.candidate'].urgency, 'high');
    assert.equal(PUSH_KINDS['posts.reaction'].ui, true); // 第二批 reaction 上线，设置页放出这一项
  });

  test('通知内容：三种聊天 kind 的标题；服务名用 config 里的名字；超长截断；名字里的占位不会再被代入', () => {
    const services = { chat: { en: 'Family Talk', zh: '家庭聊天', ja: '家族チャット' }, posts: null };
    const ev = { senderName: '爱丽丝', text: '晚饭吃什么？', url: '/chat/list/~c/9', tag: 'chat:9', ts: 1 };
    const p = (kind, lang, preview, extra = {}) => buildPayload({ kind, lang, preview, services, event: { ...ev, ...extra } });
    assert.deepEqual(p('chat.member', 'zh', true), { kind: 'chat.member', title: '爱丽丝', body: '晚饭吃什么？', url: '/chat/list/~c/9', tag: 'chat:9', ts: 1 });
    assert.equal(p('chat.member', 'zh', true, { chatName: '一家人' }).title, '爱丽丝 · 一家人');
    assert.equal(p('chat.notify', 'ja', true).title, 'ワークスペースのお知らせ');
    assert.equal(p('chat.assistant', 'en', true, { senderName: 'Sora' }).title, 'Sora');
    assert.equal(p('chat.member', 'en', false).title, 'Family Talk');
    assert.equal(p('chat.member', 'ja', false).body, '爱丽丝さんからメッセージが届きました');
    assert.equal(p('chat.assistant', 'zh', false, { senderName: 'Sora' }).body, 'Sora 回复了你');
    assert.equal(p('posts.new', 'zh', false).title, '动态'); // 没设服务名 → 字典默认名
    assert.equal(p('posts.new', 'en', true).title, '爱丽丝 posted in Posts');
    const long = p('chat.member', 'en', true, { text: '字'.repeat(500) });
    assert.equal([...long.body].length, 140);
    assert.ok(long.body.endsWith('…'));
    assert.equal(p('chat.member', 'en', true, { senderName: '{svc.chat}', text: '' }).title, 'svc.chat');
    assert.equal(p('chat.member', 'zh', true, { text: '  ' }).body, '[附件]');
    assert.equal(p('chat.member', 'zh', true, { senderName: undefined }).title, '有人');
  });

  test('UA 摘要', () => {
    assert.equal(uaSummary('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1'), 'iPhone · Safari');
    assert.equal(uaSummary('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'), 'Android · Chrome');
    assert.equal(uaSummary('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36 Edg/130.0'), 'Windows · Edge');
    assert.equal(uaSummary('Mozilla/5.0 (Macintosh; Intel Mac OS X 14.5; rv:132.0) Gecko/20100101 Firefox/132.0'), 'macOS · Firefox');
    assert.equal(uaSummary(''), null);
  });
});

// ---- 接口和发送 ----

const PW = { alice: 'alice-password-123', bob: 'bob-password-123', carol: 'carol-password-123' };
let nweb, sender, clock, alice, bob, carol;

// 每个 NWeb 实例是独立的库：同样的三个人（ID 依次是 1、2、3）。
async function seed(n) {
  const a = await n.addUser({ username: 'alice', password: PW.alice, nickname: '爱丽丝' });
  const b = await n.addUser({ username: 'bob', password: PW.bob, nickname: 'Bob' });
  const c = await n.addUser({ username: 'carol', password: PW.carol });
  return [a, b, c];
}
async function makeSeeded(opts) {
  const n = makeNweb(opts);
  await seed(n);
  return n;
}

beforeEach(async () => {
  sender = fakeSender();
  clock = { t: 1_800_000_000_000 };
  nweb = makeNweb({ push: PUSH_CONFIG, pushSend: sender.send, now: () => clock.t });
  [alice, bob, carol] = await seed(nweb);
});

afterEach(() => {
  nweb.cleanup();
});

async function login(name, n = nweb) {
  const b = browser(n);
  const r = await b.req('POST', '/api/auth/signin', { json: { username: name, password: PW[name] } });
  assert.equal(r.status, 200);
  return b;
}
async function subscribe(b, sub = fakeSub()) {
  const r = await b.req('POST', '/api/push/subscribe', { json: sub });
  assert.ok(r.status === 201 || r.status === 200, JSON.stringify(r.body));
  return { sub, device: r.body.device };
}
const subRows = () => nweb.db.prepare('SELECT * FROM nweb_push_sub ORDER BY id').all();
const ev = (extra = {}) => ({ senderId: bob.id, senderName: 'Bob', text: '在吗？', url: '/chat/list/~c/7', tag: 'chat:7', ...extra });

describe('/api/config 与推送关闭', () => {
  test('push 字段：开启时带公钥；私钥不在响应里', async () => {
    const r = await browser(nweb).req('GET', '/api/config');
    assert.deepEqual(r.body.push, { enabled: true, vapidPublicKey: VAPID.publicKey });
    assert.ok(!nweb.transcript.join('\n').includes(VAPID.privateKey));
  });

  test('推送关闭：登记和发送返回 push_disabled；设备管理仍可用；notify 什么都不做', async () => {
    const off = await makeSeeded({ pushSend: sender.send });
    try {
      const anon = browser(off);
      assert.deepEqual((await anon.req('GET', '/api/config')).body.push, { enabled: false, vapidPublicKey: null });
      const b = await login('alice', off);
      for (const [m, p, o] of [['POST', '/api/push/subscribe', { json: fakeSub() }], ['POST', '/api/push/test']]) {
        for (const who of [b, anon]) {
          const r = await who.req(m, p, o);
          assert.equal(r.status, 503, `${m} ${p}`);
          assert.equal(r.body.error.code, 'push_disabled');
        }
      }
      const form = new FormData();
      assert.equal((await b.req('GET', '/api/push/devices')).status, 200);
      assert.equal((await anon.req('GET', '/api/push/devices')).status, 401);
      assert.equal((await b.req('DELETE', '/api/push/devices/1')).status, 404);
      form.set('content', '照常能发');
      assert.equal((await b.req('POST', '/api/posts', { form })).status, 201);
      assert.equal((await b.req('GET', '/api/settings')).body.settings['push.posts.new'], true);
      assert.deepEqual(await off.app.push.notify(alice.id, 'chat.member', ev()), { status: 'disabled' });
      await off.app.push.idle();
      assert.equal(sender.calls.length, 0);
    } finally {
      off.cleanup();
    }
  });
});

describe('订阅与设备', () => {
  test('未登录 401；订阅、重复订阅、退订；换用户登录同一设备则改归属', async () => {
    assert.equal((await browser(nweb).req('POST', '/api/push/subscribe', { json: fakeSub() })).status, 401);
    const a = await login('alice');
    const sub = fakeSub();
    const r1 = await a.req('POST', '/api/push/subscribe', { json: sub });
    assert.equal(r1.status, 201);
    assert.deepEqual(Object.keys(r1.body.device).sort(), ['createdAt', 'device', 'id', 'lastOkAt']);
    const r2 = await a.req('POST', '/api/push/subscribe', { json: sub });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.device.id, r1.body.device.id);
    assert.equal(subRows().length, 1);
    assert.equal(subRows()[0].lang, 'en');

    // bob 在同一台设备（同一个 endpoint）上登录并订阅 → 归属改成 bob
    const b = await login('bob');
    const r3 = await b.req('POST', '/api/push/subscribe', { json: sub });
    assert.equal(r3.status, 201);
    assert.equal(subRows().length, 1);
    assert.equal(subRows()[0].user_id, bob.id);
    assert.deepEqual((await a.req('GET', '/api/push/devices')).body.items, []);

    // alice 退订这个 endpoint：已经不是她的了，不删
    assert.deepEqual((await a.req('POST', '/api/push/unsubscribe', { json: { endpoint: sub.endpoint } })).body, { ok: true, removed: false });
    assert.equal(subRows().length, 1);
    assert.deepEqual((await b.req('POST', '/api/push/unsubscribe', { json: { endpoint: sub.endpoint } })).body, { ok: true, removed: true });
    assert.equal(subRows().length, 0);
    assert.equal((await b.req('POST', '/api/push/unsubscribe', { json: {} })).status, 400);
  });

  test('订阅校验：主机不在白名单、http、密钥形状不对都拒绝', async () => {
    const a = await login('alice');
    for (const [body, code] of [
      [fakeSub('evil.example.com'), 'push_host_not_allowed'],
      [{ ...fakeSub(), endpoint: 'http://fcm.googleapis.com/fcm/send/x' }, 'push_host_not_allowed'],
      [{ ...fakeSub(), endpoint: 'https://memos:5230/api/v1/users' }, 'push_host_not_allowed'],
      [{ ...fakeSub(), keys: { p256dh: 'abc', auth: randomBytes(16).toString('base64url') } }, 'bad_subscription'],
      [{ ...fakeSub(), keys: { p256dh: fakeSub().keys.p256dh, auth: randomBytes(8).toString('base64url') } }, 'bad_subscription'],
      [{ endpoint: fakeSub().endpoint }, 'bad_subscription'],
      [[1], 'bad_subscription'],
    ]) {
      const r = await a.req('POST', '/api/push/subscribe', { json: body });
      assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(r.body.error.code, code);
    }
    assert.equal(subRows().length, 0);
    // Apple、Mozilla、Windows 的都能订
    for (const h of ['web.push.apple.com', 'updates.push.services.mozilla.com', 'wns2-par02p.notify.windows.com']) await subscribe(a, fakeSub(h));
    assert.equal(subRows().length, 3);
    // NWEB_PUSH_ALLOW_HOSTS 追加的主机
    const extra = await makeSeeded({ push: parsePushConfig({ ...PUSH_ENV, NWEB_PUSH_ALLOW_HOSTS: 'push.example.net' }), pushSend: sender.send });
    try {
      const x = await login('alice', extra);
      assert.equal((await x.req('POST', '/api/push/subscribe', { json: fakeSub('push.example.net') })).status, 201);
    } finally {
      extra.cleanup();
    }
  });

  test('每用户最多 20 台；已有的再订阅不受限；换归属也受新用户的上限', async () => {
    const a = await login('alice');
    const subs = [];
    for (let i = 0; i < MAX_DEVICES_PER_USER; i++) subs.push((await subscribe(a)).sub);
    const over = await a.req('POST', '/api/push/subscribe', { json: fakeSub() });
    assert.equal(over.status, 409);
    assert.equal(over.body.error.code, 'push_device_limit');
    assert.equal((await a.req('POST', '/api/push/subscribe', { json: subs[0] })).status, 200);
    const b = await login('bob');
    const bobSub = (await subscribe(b)).sub;
    assert.equal((await a.req('POST', '/api/push/subscribe', { json: bobSub })).status, 409);
    assert.equal(subRows().find((r) => r.endpoint === bobSub.endpoint).user_id, bob.id);
  });

  test('设备列表：只有自己的，带 UA 摘要和时间，不含 endpoint 和密钥；删除设备', async () => {
    const a = await login('alice');
    const iphone = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
    const sub = fakeSub('web.push.apple.com');
    const res = await nweb.app.request('/api/push/subscribe', {
      method: 'POST', headers: { cookie: a.cookie, 'content-type': 'application/json', 'user-agent': iphone }, body: JSON.stringify(sub),
    });
    assert.equal(res.status, 201);
    const s2 = await subscribe(a);
    const b = await login('bob');
    await subscribe(b);

    const list = await a.req('GET', '/api/push/devices');
    assert.equal(list.status, 200);
    assert.equal(list.body.nextCursor, null);
    assert.equal(list.body.items.length, 2);
    const ip = list.body.items.find((d) => d.device === 'iPhone · Safari');
    assert.ok(ip);
    assert.equal(ip.createdAt, new Date(clock.t).toISOString().replace(/\.\d{3}Z$/, '.000Z'));
    assert.equal(ip.lastOkAt, null);
    const text = JSON.stringify(list.body);
    for (const row of subRows()) for (const secret of [row.endpoint, row.p256dh, row.auth]) assert.ok(!text.includes(secret));
    assert.ok(!text.includes('fcm.googleapis') && !text.includes('push.apple'));

    // 不能删别人的
    const bobDev = (await b.req('GET', '/api/push/devices')).body.items[0];
    const r404 = await a.req('DELETE', `/api/push/devices/${bobDev.id}`);
    assert.equal(r404.status, 404);
    assert.equal(r404.body.error.code, 'device_not_found');
    assert.equal((await a.req('DELETE', '/api/push/devices/abc')).status, 404);
    assert.deepEqual((await a.req('DELETE', `/api/push/devices/${s2.device.id}`)).body, { ok: true });
    assert.equal((await a.req('GET', '/api/push/devices')).body.items.length, 1);
    assert.equal(subRows().length, 2);
  });
});

describe('notify：开关、对象、语言、预览', () => {
  test('默认全开；关掉某一项只影响这一项；数组按顺序取第一个开着的；登记表外的 kind 报错', async () => {
    const a = await login('alice');
    await subscribe(a);
    const push = nweb.app.push;
    for (const kind of ['chat.member', 'chat.notify', 'chat.assistant', 'posts.new', 'posts.comment', 'posts.mention', 'posts.reaction']) {
      const r = await push.notify(alice.id, kind, ev({ url: '/x', tag: `t:${kind}` }));
      assert.equal(r.status, 'sent', kind);
      assert.equal(sender.calls.at(-1).payload.kind, kind);
    }
    assert.equal(sender.calls.length, 7);

    assert.equal((await a.req('PUT', '/api/settings', { json: { 'push.chat.member': false, 'push.posts.mention': false } })).status, 200);
    assert.deepEqual(await push.notify(alice.id, 'chat.member', ev()), { status: 'off' });
    assert.equal((await push.notify(alice.id, 'chat.notify', ev())).status, 'sent');
    const fb = await push.notify(alice.id, ['posts.mention', 'posts.new'], ev({ url: '/p' }));
    assert.equal(fb.kind, 'posts.new');
    assert.equal((await a.req('PUT', '/api/settings', { json: { 'push.chat.member': 'no' } })).status, 400);

    await assert.rejects(push.notify(alice.id, 'chat.nope', ev()), /没有登记/);
    await assert.rejects(push.notify(alice.id, 'test', ev()), /没有登记/);
    for (const bad of ['https://evil.example/', '//evil.example/x', '/\\evil.example', '#/chat/list/~c/7', 'chat/list']) {
      await assert.rejects(push.notify(alice.id, 'chat.member', ev({ url: bad })), /站内前端路径/, bad);
    }
  });

  test('payload 结构固定；TTL、urgency 按 kind；VAPID 用配置里的', async () => {
    const a = await login('alice');
    await subscribe(a);
    clock.t = 1_800_000_123_000;
    await nweb.app.push.notify(alice.id, 'chat.member', ev());
    const c = sender.calls.at(-1);
    assert.deepEqual(c.payload, { kind: 'chat.member', title: 'Bob', body: '在吗？', url: '/chat/list/~c/7', tag: 'chat:7', ts: 1_800_000_123_000 });
    assert.equal(c.options.TTL, 86400);
    assert.equal(c.options.urgency, 'high');
    assert.equal(c.options.timeout, 10_000);
    assert.deepEqual(c.options.vapidDetails, { subject: SUBJECT, publicKey: VAPID.publicKey, privateKey: VAPID.privateKey });
    await nweb.app.push.notify(alice.id, 'posts.new', ev({ url: '/posts/' }));
    assert.equal(sender.calls.at(-1).options.TTL, 3 * 86400);
    assert.equal(sender.calls.at(-1).options.urgency, 'normal');
  });

  test('不推给发送者自己；不推给停用用户；没有设备不发', async () => {
    const b = await login('bob');
    await subscribe(b);
    assert.deepEqual(await nweb.app.push.notify(bob.id, 'chat.member', ev()), { status: 'self' });
    const a = await login('alice');
    await subscribe(a);
    nweb.setUser(alice.id, { rowStatus: 'ARCHIVED' });
    assert.deepEqual(await nweb.app.push.notify(alice.id, 'chat.member', ev()), { status: 'inactive' });
    assert.deepEqual(await nweb.app.push.notify(carol.id, 'chat.member', ev()), { status: 'no_devices' });
    assert.equal(sender.calls.length, 0);
  });

  test('push.preview 关闭：标题是服务名，正文是通用句，不含原文和群名', async () => {
    const a = await login('alice');
    await subscribe(a);
    await a.req('PUT', '/api/settings', { json: { 'push.preview': false } });
    const secretText = '银行卡密码是 4321，别告诉别人';
    for (const kind of ['chat.member', 'chat.notify', 'chat.assistant', 'posts.new', 'posts.comment', 'posts.mention', 'posts.reaction']) {
      await nweb.app.push.notify(alice.id, kind, ev({ text: secretText, chatName: '秘密小组', url: '/x' }));
      const p = sender.calls.at(-1).payload;
      // 只看字符串值：ts 是当前毫秒数，整段 JSON 里搜「4321」会被时间戳误伤
      const { strings } = leaves(p);
      assert.ok(!strings.some((s) => s.includes(secretText) || s.includes('4321') || s.includes('秘密小组')), kind);
      assert.equal(p.title, PUSH_KINDS[kind].svc === 'chat' ? 'Chat' : 'Posts', kind);
    }
    assert.equal(sender.calls[0].payload.body, 'New message from Bob');
  });

  test('按接收者的语言取词（en / zh / ja 各一）', async () => {
    const users = [['alice', 'en'], ['bob', 'zh'], ['carol', 'ja']];
    for (const [name, lang] of users) {
      const b = await login(name);
      await b.req('PUT', '/api/settings', { json: { lang, 'push.preview': false } });
      await subscribe(b);
    }
    const sender_ = { senderId: 999, senderName: 'Dan', text: 'x', url: '/posts/', tag: 'post:1' };
    const got = {};
    for (const [name, lang] of users) {
      const id = { alice: alice.id, bob: bob.id, carol: carol.id }[name];
      await nweb.app.push.notify(id, 'posts.comment', sender_);
      got[lang] = sender.calls.at(-1).payload;
    }
    assert.deepEqual([got.en.title, got.en.body], ['Posts', 'Dan commented on your post']);
    assert.deepEqual([got.zh.title, got.zh.body], ['动态', 'Dan 评论了你的动态']);
    assert.deepEqual([got.ja.title, got.ja.body], ['投稿', 'Danさんがあなたの投稿にコメントしました']);
  });
});

describe('发送结果处理', () => {
  test('410 / 404 立即删订阅；其他错误连续 5 次删；成功清零并更新 last_ok_at', async () => {
    const a = await login('alice');
    const gone = (await subscribe(a)).sub;
    const missing = (await subscribe(a)).sub;
    const flaky = (await subscribe(a)).sub;
    const good = (await subscribe(a)).sub;
    sender.outcome.set(gone.endpoint, sender.fail(410));
    sender.outcome.set(missing.endpoint, sender.fail(404));
    sender.outcome.set(flaky.endpoint, sender.fail(500));
    const row = (s) => subRows().find((r) => r.endpoint === s.endpoint);

    const r1 = await nweb.app.push.notify(alice.id, 'chat.member', ev());
    assert.deepEqual(r1, { status: 'sent', kind: 'chat.member', sent: 1, failed: 1, removed: 2 });
    assert.equal(row(gone), undefined);
    assert.equal(row(missing), undefined);
    assert.equal(row(flaky).fail_count, 1);
    assert.equal(row(good).last_ok_at, Math.floor(clock.t / 1000));

    // 再失败 3 次 → 4 次；成功一次清零
    for (let i = 0; i < 3; i++) await nweb.app.push.notify(alice.id, 'chat.member', ev());
    assert.equal(row(flaky).fail_count, 4);
    sender.outcome.delete(flaky.endpoint);
    clock.t += 5000;
    await nweb.app.push.notify(alice.id, 'chat.member', ev());
    assert.equal(row(flaky).fail_count, 0);
    assert.equal(row(flaky).last_ok_at, Math.floor(clock.t / 1000));

    // 连续 5 次失败 → 删除（超时、网络错误也算失败）
    let n = 0;
    sender.outcome.set(flaky.endpoint, () => (++n % 2 ? sender.fail(503)() : Promise.reject(new Error('ECONNRESET'))));
    for (let i = 0; i < 4; i++) await nweb.app.push.notify(alice.id, 'chat.member', ev());
    assert.equal(row(flaky).fail_count, 4);
    const last = await nweb.app.push.notify(alice.id, 'chat.member', ev());
    assert.equal(last.removed, 1);
    assert.equal(row(flaky), undefined);
    assert.ok(row(good));
  });

  test('并发上限、单条超时（直接用 createPush，超时调小）', async () => {
    const t = tempDb();
    try {
      migrate(t.db);
      const config = { push: PUSH_CONFIG, services: {}, defaultLang: 'en', postVisibility: 'workspace' };
      const settings = createSettings({ db: t.db, config });
      let active = 0;
      let peak = 0;
      const hang = new Set();
      const send = async (s) => {
        active++; peak = Math.max(peak, active);
        try {
          if (hang.has(s.endpoint)) await new Promise(() => {});
          await new Promise((r) => setTimeout(r, 5));
        } finally { active--; }
      };
      const push = createPush({ db: t.db, config, settings, send, lookupUser: async () => ({ username: 'u', disabled: false }), concurrency: 3, timeoutMs: 50 });
      for (let i = 0; i < 12; i++) push.subscribe(1, fakeSub());
      const r = await push.notify(1, 'chat.member', ev({ senderId: 2 }));
      assert.equal(r.sent, 12);
      assert.ok(peak <= 3, `并发峰值 ${peak}`);
      const slow = fakeSub();
      push.subscribe(1, slow);
      hang.add(slow.endpoint);
      const started = Date.now();
      const r2 = await push.notify(1, 'chat.member', ev({ senderId: 2 }));
      assert.equal(r2.failed, 1);
      assert.ok(Date.now() - started < 2000);
      assert.equal(t.db.prepare('SELECT fail_count FROM nweb_push_sub WHERE endpoint = ?').get(slow.endpoint).fail_count, 1);
    } finally {
      t.cleanup();
    }
  });

  test('测试接口：发给自己所有设备，不看开关；每用户每分钟 3 次', async () => {
    const a = await login('alice');
    await a.req('PUT', '/api/settings', { json: { lang: 'zh', 'push.chat.member': false, 'push.preview': false } });
    await subscribe(a);
    await subscribe(a);
    const r = await a.req('POST', '/api/push/test');
    assert.deepEqual(r.body, { sent: 2, failed: 0, removed: 0 });
    assert.deepEqual(sender.calls[0].payload, { kind: 'test', title: '测试通知', body: '这台设备已经能收到推送了。', url: '/settings/', tag: 'test', ts: clock.t });
    assert.equal((await a.req('POST', '/api/push/test')).status, 200);
    assert.equal((await a.req('POST', '/api/push/test')).status, 200);
    const limited = await a.req('POST', '/api/push/test');
    assert.equal(limited.status, 429);
    assert.equal(limited.body.error.code, 'rate_limited');
    // 别人不受影响
    const b = await login('bob');
    assert.equal((await b.req('POST', '/api/push/test')).status, 200);
    clock.t += 60_000;
    assert.equal((await a.req('POST', '/api/push/test')).status, 200);
    assert.equal(sender.calls.filter((c) => c.subscription.endpoint && c.payload.kind === 'test').length, 8);
  });

  test('测试接口带回执标识 testId（0.4.0）：原样进 payload.testId；不带时没有这个字段；格式不对 400 且不占限速；不落库、不进日志', async () => {
    const a = await login('alice');
    await subscribe(a);
    const id = 'a1B2-c3_D4e5F6g7';
    const r = await a.req('POST', '/api/push/test', { json: { testId: id } });
    assert.deepEqual(r.body, { sent: 1, failed: 0, removed: 0 });
    assert.equal(sender.calls.at(-1).payload.testId, id);
    assert.equal(sender.calls.at(-1).payload.kind, 'test');
    // 坏的：太短、太长、字符不对、不是字符串、多余的键、不是 JSON 对象——都 400 bad_request，不发、不占次数
    const before = sender.calls.length;
    for (const json of [{ testId: 'short' }, { testId: 'x'.repeat(65) }, { testId: 'has space 123' }, { testId: '<script>12' }, { testId: 12345678 }, { testId: id, extra: 1 }, [id]]) {
      const bad = await a.req('POST', '/api/push/test', { json });
      assert.deepEqual([bad.status, bad.body.error.code], [400, 'bad_request'], JSON.stringify(json));
    }
    const notJson = await nweb.app.request('/api/push/test', { method: 'POST', headers: { cookie: a.cookie, 'content-type': 'text/plain' }, body: 'testId=abc12345' });
    assert.equal(notJson.status, 400);
    assert.equal(sender.calls.length, before);
    // 不带 testId（空对象 / 不带请求体）照旧，payload 里没有 testId
    assert.equal((await a.req('POST', '/api/push/test', { json: {} })).status, 200);
    assert.ok(!('testId' in sender.calls.at(-1).payload));
    assert.equal((await a.req('POST', '/api/push/test')).status, 200);
    assert.ok(!('testId' in sender.calls.at(-1).payload));
    assert.equal((await a.req('POST', '/api/push/test', { json: { testId: id } })).status, 429); // 第 4 次（坏请求没算）
    // 不落库、不进日志
    const dump = JSON.stringify(nweb.db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((t) => nweb.db.prepare(`SELECT * FROM "${t.name}"`).all()));
    assert.ok(!dump.includes(id));
    assert.ok(!nweb.logs.some((l) => l.includes(id)));
  });
});

describe('触发点：发动态', () => {
  async function post(b, content, visibility) {
    const form = new FormData();
    form.set('content', content);
    if (visibility) form.set('visibility', visibility);
    const r = await b.req('POST', '/api/posts', { form });
    assert.equal(r.status, 201);
    return r.body.post;
  }

  test('workspace / public 动态推 posts.new 给其他启用用户；不推作者；private 不推；@ 的人收 mention', async () => {
    const a = await login('alice');
    const b = await login('bob');
    const c = await login('carol');
    for (const x of [a, b, c]) await subscribe(x);
    const dave = await nweb.addUser({ username: 'dave', password: 'dave-password-1' });
    const d = browser(nweb);
    await d.req('POST', '/api/auth/signin', { json: { username: 'dave', password: 'dave-password-1' } });
    await subscribe(d);
    nweb.setUser(dave.id, { rowStatus: 'ARCHIVED' });

    const p1 = await post(a, '周末去爬山 @carol', 'workspace');
    await nweb.app.push.idle();
    const byUser = (id) => sender.calls.filter((x) => subRows().find((r) => r.endpoint === x.subscription.endpoint)?.user_id === id);
    assert.equal(byUser(alice.id).length, 0);
    assert.equal(byUser(bob.id).length, 1);
    assert.deepEqual(byUser(bob.id)[0].payload, {
      kind: 'posts.new', title: '爱丽丝 posted in Posts', body: '周末去爬山 @carol', url: postUrl(p1.id, nweb.config.slugs), tag: `post:${p1.id}`, ts: clock.t,
    });
    assert.equal(byUser(carol.id)[0].payload.kind, 'posts.mention');
    assert.equal(byUser(carol.id)[0].payload.title, '爱丽丝 mentioned you');
    assert.equal(sender.calls.length, 2); // dave 已停用

    sender.calls.length = 0;
    await post(a, '只给自己看 @bob', 'private');
    await nweb.app.push.idle();
    assert.equal(sender.calls.length, 0);

    await post(a, '公开的', 'public');
    await nweb.app.push.idle();
    assert.equal(sender.calls.length, 2);

    // bob 关掉 posts.new 后就收不到
    sender.calls.length = 0;
    await b.req('PUT', '/api/settings', { json: { 'push.posts.new': false } });
    await post(a, '再来一条');
    await nweb.app.push.idle();
    assert.equal(sender.calls.length, 1);
  });

  test('发推送不阻塞发动态的响应；推送失败不影响发动态', async () => {
    const a = await login('alice');
    const b = await login('bob');
    const { sub } = await subscribe(b);
    let release;
    sender.outcome.set(sub.endpoint, () => new Promise((r) => { release = r; }));
    const form = new FormData();
    form.set('content', 'x');
    const r = await a.req('POST', '/api/posts', { form });
    assert.equal(r.status, 201); // 推送还挂着，响应已经回来了
    await new Promise((res) => setTimeout(res, 20));
    assert.equal(typeof release, 'function');
    release({ statusCode: 201 });
    await nweb.app.push.idle();

    sender.outcome.set(sub.endpoint, () => { throw new Error('boom'); });
    const r2 = await a.req('POST', '/api/posts', { form });
    assert.equal(r2.status, 201);
    await nweb.app.push.idle();
  });
});

test('密钥、endpoint、设备密钥不出现在任何响应和控制台输出里', async () => {
  const captured = [];
  const names = ['log', 'info', 'warn', 'error', 'debug', 'trace'];
  const saved = Object.fromEntries(names.map((n) => [n, console[n]]));
  const loud = await makeSeeded({ push: PUSH_CONFIG, pushSend: sender.send, log: (...args) => console.log(...args) });
  const subs = [];
  try {
    for (const n of names) console[n] = (...args) => captured.push(args.map(String).join(' '));
    const a = await login('alice', loud);
    const b = await login('bob', loud);
    for (const x of [a, b, a]) {
      const s = fakeSub();
      subs.push(s);
      await x.req('POST', '/api/push/subscribe', { json: s });
    }
    sender.outcome.set(subs[2].endpoint, sender.fail(410));
    await a.req('GET', '/api/config');
    await a.req('GET', '/api/push/devices');
    await a.req('POST', '/api/push/test');
    const form = new FormData();
    form.set('content', '大家好');
    await b.req('POST', '/api/posts', { form });
    await loud.app.push.idle();
    sender.outcome.set(subs[0].endpoint, () => Promise.reject(Object.assign(new Error(`fail ${subs[0].endpoint}`), { statusCode: 500, body: VAPID.privateKey })));
    await loud.app.push.notify(alice.id, 'chat.member', ev());
    await b.req('POST', '/api/push/unsubscribe', { json: { endpoint: subs[1].endpoint } });
  } finally {
    for (const n of names) console[n] = saved[n];
    loud.cleanup();
  }
  assert.ok(sender.calls.length >= 3);
  assert.ok(captured.some((l) => JSON.parse(l).event === 'push'));
  const all = captured.join('\n') + '\n' + loud.transcript.join('\n');
  const secrets = [VAPID.privateKey, ...subs.flatMap((s) => [s.endpoint, s.keys.p256dh, s.keys.auth])];
  for (const s of secrets) assert.ok(!all.includes(s), '输出里出现了秘密');
  // 会话 ID 只应出现在 Set-Cookie 里，不应出现在日志里
  assert.ok(loud.secrets.size >= 2);
  for (const s of loud.secrets) assert.ok(!captured.join('\n').includes(s), '日志里出现了会话 ID');
  for (const line of captured) {
    const o = JSON.parse(line);
    const keys = Object.keys(o).sort();
    if (o.event === 'push') assert.deepEqual(keys, ['event', 'failed', 'kind', 'removed', 'sent', 'time', 'userId']);
    else if (o.event === 'push_error') assert.deepEqual(keys, ['event', 'time']);
    else assert.deepEqual(keys, ['method', 'ms', 'path', 'status', 'time', 'userId']);
  }
});

describe('推送跳转地址：路径模式，跟着服务的 slug 走', () => {
  test('postUrl / 测试通知地址由 appUrl 生成；服务改名后地址用新 slug', async () => {
    const { appUrl, createAppUrl } = await import('../../src/app-url.mjs');
    const { parseSlugs } = await import('../../src/config.mjs');
    const slugs = parseSlugs({}, { posts: { en: 'Family Board', zh: '家庭', ja: null }, chat: null });
    assert.equal(postUrl('abc/1', slugs), '/family-board/latest/~p/abc%2F1');
    assert.equal(postUrl('x', undefined), '/posts/latest/~p/x');
    assert.equal(appUrl(slugs, 'settings'), '/settings/');
    assert.equal(createAppUrl(slugs)('chat', '/list/~c/9/'), '/chat/list/~c/9');
    assert.throws(() => appUrl(slugs, 'nope'), /未知的服务/);
  });
});
