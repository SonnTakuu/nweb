// 隔离账号（示例账号，审核员用）的越界测试：
// 种几个家人和他们的动态 / 评论 / 回应 / 聊天，再种一个隔离账号和它的动态；
// 自动枚举路由表里的所有 GET 路由（不手挑），用隔离账号请求一遍，响应里不能出现任何家人的 id、用户名、显示名、正文；
// 反方向：家人（含管理员、匿名）请求一遍，响应里不能出现隔离账号的任何东西。
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login, browser, post, PNG } from './helpers.mjs';

const FAM = ['alice', 'bob', 'boss'];
const cform = (content) => { const f = new FormData(); f.set('content', content); return f; };

async function setup() {
  const nweb = makeNweb();
  const fam = {};
  for (const [name, role] of [['alice', 'user'], ['bob', 'user'], ['boss', 'admin']]) {
    fam[name] = await nweb.addUser({ username: `fam-${name}`, password: `${name}-password-1`, role, nickname: `Zq${name}Famname` });
  }
  const demo = await nweb.addUser({ username: 'demo-reviewer', password: 'demo-password-1', role: 'user', nickname: 'ReviewerDemoName' });
  nweb.store.users.setIsolated(demo.id, true);
  const demo2 = await nweb.addUser({ username: 'demo-second', password: 'demo-password-2', role: 'user', nickname: 'SecondDemoName' });
  nweb.store.users.setIsolated(demo2.id, true);
  const b = {};
  for (const name of FAM) b[name] = await login(nweb, `fam-${name}`, `${name}-password-1`);
  b.demo = await login(nweb, 'demo-reviewer', 'demo-password-1');
  b.demo2 = await login(nweb, 'demo-second', 'demo-password-2');
  b.anon = browser(nweb);

  // 家人的内容：公开、家庭可见、私密动态，评论、回应、带附件、标签、聊天、收藏。
  const famMarks = [];
  const seeds = { family: [], demo: [] };
  const mk = async (who, text, opt = {}) => {
    const r = await post(b[who], text, opt);
    assert.equal(r.status, 201, `${text}: ${JSON.stringify(r.body)}`);
    return r.body.post ?? r.body;
  };
  const p1 = await mk('alice', 'FAMTEXT-public #famtag public post', { visibility: 'public' });
  const p2 = await mk('alice', 'FAMTEXT-workspace #famtag family post', { visibility: 'workspace' });
  const p3 = await mk('bob', 'FAMTEXT-private bob secret', { visibility: 'private' });
  const p4 = await mk('bob', 'FAMTEXT-with-photo #famtag', { visibility: 'workspace', files: [{ bytes: PNG, name: 'fam.png', type: 'image/png' }] });
  const c1 = await b.bob.req('POST', `/api/posts/${p2.id}/comments`, { form: cform('FAMTEXT-comment by bob') });
  assert.equal(c1.status, 201, JSON.stringify(c1.body));
  await b.bob.req('PUT', `/api/posts/${p2.id}/reactions`, { json: { type: '👍', reacted: true } });
  seeds.family.push(p1.id, p2.id, p3.id, p4.id, c1.body.comment?.id ?? c1.body.id ?? p2.id);
  for (const a of [p4.attachments?.[0]?.id, p4.media?.[0]?.id].filter(Boolean)) seeds.family.push(a);
  // 聊天
  const dmr = await b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: fam.bob.id } });
  if (dmr.status === 200 || dmr.status === 201) {
    const conv = dmr.body.conversation;
    seeds.family.push(conv.id);
    await b.alice.req('POST', `/api/chat/conversations/${conv.id}/messages`, { json: { clientId: 'fam-client-1', kind: 'text', text: 'FAMTEXT-chat hello bob' } });
  }
  const grp = await b.alice.req('POST', '/api/chat/conversations', { json: { type: 'group', title: 'FAMTEXT-group', memberIds: [fam.bob.id] } });
  if (grp.status === 200 || grp.status === 201) seeds.family.push(grp.body.conversation.id);
  await b.alice.req('PUT', `/api/posts/${p2.id}/favorite`, {});

  // 隔离账号自己的内容（家人不能看到）
  const d1 = await mk('demo', 'DEMOTEXT-one #demotag hello', { visibility: 'workspace' });
  const d2 = await mk('demo2', 'DEMOTEXT-two from second demo', { visibility: 'workspace' });
  const d3 = await mk('demo', 'DEMOTEXT-private', { visibility: 'private' });
  const dc = await b.demo2.req('POST', `/api/posts/${d1.id}/comments`, { form: cform('DEMOTEXT-comment') });
  await b.demo.req('PUT', `/api/posts/${d1.id}/reactions`, { json: { type: '👍', reacted: true } });
  seeds.demo.push(d1.id, d2.id, d3.id, dc.body.comment?.id ?? d1.id);

  const famUserIds = Object.values(fam).map((u) => u.id);
  const demoUserIds = [demo.id, demo2.id];
  const famNames = Object.values(fam).flatMap((u) => [u.username, u.displayName]);
  const demoNames = [demo, demo2].flatMap((u) => [u.username, u.displayName]);
  return { nweb, fam, demo, demo2, b, seeds, famUserIds, demoUserIds, famNames, demoNames };
}

// 枚举路由表里全部 GET 路由，把路径参数换成各种种子值。
function enumerateGets(app, seedValues) {
  const paths = new Set();
  for (const r of app.routes) {
    if (r.method !== 'GET') continue;
    const params = (r.path.match(/:[A-Za-z_]+(\{[^}]*\})?/g) ?? []).length + (r.path.includes('*') ? 1 : 0);
    const fill = (v) => r.path.replace(/:[A-Za-z_]+(\{[^}]*\})?/g, v).replace(/\*/g, v);
    if (params === 0) { paths.add(r.path); continue; }
    for (const v of seedValues) paths.add(fill(String(v)));
  }
  return [...paths].filter((p) => !/\/(events|stream)$/.test(p) || true);
}

async function fetchText(b, path) {
  const headers = {};
  if (b.cookie) headers.cookie = b.cookie;
  const res = await b.nweb.app.request(path, { method: 'GET', headers });
  const ct = res.headers.get('content-type') ?? '';
  if (ct.includes('event-stream')) { try { await res.body?.cancel(); } catch {} return { status: res.status, text: '', ct }; }
  const text = Buffer.from(await res.arrayBuffer()).toString('utf8');
  return { status: res.status, text, ct };
}

const ID_KEYS = /^(userId|authorId|creatorId|peerId|senderId|ownerId|user_id|creator_id|sender_id|memberIds|participantIds)$/;
function idHits(v, ids, out = []) {
  if (Array.isArray(v)) v.forEach((x) => idHits(x, ids, out));
  else if (v && typeof v === 'object') {
    for (const [k, y] of Object.entries(v)) {
      if (ID_KEYS.test(k)) for (const n of [].concat(y)) if (ids.includes(Number(n)) && n !== null) out.push(`${k}=${n}`);
      idHits(y, ids, out);
    }
  }
  return out;
}

async function sweep(t, who, b, { forbidText, forbidIds, seedValues }) {
  const paths = enumerateGets(t.nweb.app, seedValues);
  assert.ok(paths.length > 200, `枚举到的 GET 路径应该很多，实际 ${paths.length}`);
  const bad = [];
  let served = 0;
  for (const path of paths) {
    const r = await fetchText({ cookie: b.cookie, nweb: t.nweb }, path);
    if (r.status < 400) served += 1;
    for (const s of forbidText) if (r.text.includes(s)) bad.push(`${path} → 含 ${s}`);
    if (r.ct.includes('json')) {
      let j = null; try { j = JSON.parse(r.text); } catch {}
      if (j) for (const h of idHits(j, forbidIds)) bad.push(`${path} → 含 ${h}`);
    }
  }
  assert.deepEqual(bad, [], `${who} 越界：\n${bad.slice(0, 20).join('\n')}`);
  return { paths: paths.length, served };
}

test('隔离账号：所有 GET 路由都看不到任何家人的 id、用户名、显示名、正文', async () => {
  const t = await setup();
  try {
    const seedValues = ['1', '2', '3', 'x', ...t.seeds.family, ...t.seeds.demo, ...t.famUserIds, ...t.famNames.filter((n) => /^fam-/.test(n)), t.fam.alice.username];
    const forbid = ['FAMTEXT', 'famtag', ...t.famNames];
    const r = await sweep(t, '隔离账号', t.b.demo, { forbidText: forbid, forbidIds: t.famUserIds, seedValues });
    assert.ok(r.served > 5, `隔离账号自己的接口应该能正常用，实际成功 ${r.served} 个`);
    // 自己和其他隔离账号的东西正常可见
    const list = await t.b.demo.req('GET', '/api/posts?limit=50');
    assert.equal(list.status, 200);
    const texts = list.body.items.map((p) => p.content).join('|');
    assert.match(texts, /DEMOTEXT-one/);
    assert.match(texts, /DEMOTEXT-two/);
    assert.doesNotMatch(texts, /FAMTEXT/);
    assert.equal(list.body.items.find((p) => /DEMOTEXT-private/.test(p.content))?.visibility, 'private');
    // 第二个隔离账号看不到第一个的私密动态
    const l2 = await t.b.demo2.req('GET', '/api/posts?limit=50');
    assert.doesNotMatch(l2.body.items.map((p) => p.content).join('|'), /DEMOTEXT-private/);
  } finally { t.nweb.cleanup(); }
});

test('反方向：家人（含管理员和匿名）看不到隔离账号的任何东西', async () => {
  const t = await setup();
  try {
    const seedValues = ['1', '2', '3', 'x', ...t.seeds.family, ...t.seeds.demo, ...t.demoUserIds, 'demo-reviewer', 'demo-second'];
    const forbid = ['DEMOTEXT', 'demotag', ...t.demoNames];
    for (const who of ['alice', 'boss', 'anon']) {
      await sweep(t, who, t.b[who], { forbidText: forbid, forbidIds: t.demoUserIds, seedValues });
    }
    // 家人之间照旧
    const l = await t.b.bob.req('GET', '/api/posts?limit=50');
    const texts = l.body.items.map((p) => p.content).join('|');
    assert.match(texts, /FAMTEXT-public/);
    assert.match(texts, /FAMTEXT-workspace/);
    assert.doesNotMatch(texts, /DEMOTEXT/);
  } finally { t.nweb.cleanup(); }
});

test('隔离账号：不能发公开动态；家人 @ 它不会通知它；搜索、标签、统计不串', async () => {
  const t = await setup();
  try {
    const r = await post(t.b.demo, 'DEMOTEXT-pub try', { visibility: 'public' });
    assert.equal(r.status, 400);
    // 家人在动态和评论里 @ 隔离账号：它的收件箱里不会出现
    await post(t.b.alice, 'FAMTEXT-mention @demo-reviewer', { visibility: 'workspace' });
    const fp = (await t.b.alice.req('GET', '/api/posts?limit=5')).body.items[0];
    await t.b.bob.req('POST', `/api/posts/${fp.id}/comments`, { form: cform('FAMTEXT-c @demo-reviewer') });
    const inbox = await t.b.demo.req('GET', '/api/inbox');
    assert.equal(inbox.status, 200);
    assert.doesNotMatch(JSON.stringify(inbox.body), /FAMTEXT|Zq/);
    const s = await t.b.demo.req('GET', '/api/posts/search?q=FAMTEXT');
    assert.equal(s.body.items.length, 0);
    const s2 = await t.b.alice.req('GET', '/api/posts/search?q=DEMOTEXT');
    assert.equal(s2.body.items.length, 0);
    // 不在白名单里的接口一律 403
    for (const p of ['/api/users/1', '/api/admin/users', '/api/tokens', '/api/webhooks', '/api/settings/family-sharing', '/api/people-graph', '/api/agent/reco/x']) {
      const x = await t.b.demo.req('GET', p);
      assert.equal(x.status, 403, p);
    }
    // 聊天：隔离账号只看得到其他隔离账号，没有助手，不能找家人单聊；家人通讯录里没有隔离账号
    const dc = await t.b.demo.req('GET', '/api/chat/contacts');
    assert.equal(dc.status, 200);
    assert.deepEqual(dc.body.items.map((u) => u.username), ['demo-second']);
    const dm = await t.b.demo.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: t.fam.alice.id } });
    assert.ok(dm.status >= 400, `隔离账号不能找家人单聊，实际 ${dm.status}`);
    const dm2 = await t.b.alice.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: t.demo.id } });
    assert.ok(dm2.status >= 400, `家人不能找隔离账号单聊，实际 ${dm2.status}`);
    const dd = await t.b.demo.req('POST', '/api/chat/conversations', { json: { type: 'dm', userId: t.demo2.id } });
    assert.ok(dd.status === 200 || dd.status === 201, `两个隔离账号之间可以单聊，实际 ${dd.status}`);
    const sent = await t.b.demo.req('POST', `/api/chat/conversations/${dd.body.conversation.id}/messages`, { json: { clientId: 'iso-client-1', kind: 'text', text: 'DEMOTEXT-chat hi' } });
    assert.equal(sent.status, 201, JSON.stringify(sent.body));
    const seenByFam = await t.b.boss.req('GET', '/api/chat/conversations?limit=50');
    assert.doesNotMatch(JSON.stringify(seenByFam.body), /DEMOTEXT|demo-/);
    const me = await t.b.demo.req('GET', '/api/chat/me');
    assert.equal(me.body.assistant.allowed, false);
    const fc = await t.b.alice.req('GET', '/api/chat/contacts');
    assert.doesNotMatch(JSON.stringify(fc.body), /demo-/);
    const people = await t.b.demo.req('GET', '/api/chat/conversations?section=people&limit=30');
    assert.equal(people.status, 200);
    assert.deepEqual(people.body.items.map((x) => x.peer?.username).filter(Boolean), ['demo-second']);
    // 管理员的用户列表里没有隔离账号
    const users = await t.b.boss.req('GET', '/api/admin/users');
    assert.doesNotMatch(JSON.stringify(users.body), /demo-reviewer|demo-second/);
    // isFamily 对它为 false
    assert.equal(t.nweb.store.users.isFamily(t.demo.id), false);
    assert.equal(t.nweb.store.users.isFamily(t.fam.alice.id), true);
  } finally { t.nweb.cleanup(); }
});

test('命令行：建隔离账号（普通用户、标记、密码不进参数）；同名普通账号拒绝；mark 管理员拒绝', async () => {
  const { createIsolatedUser, markIsolated, listIsolated, RecoveryError } = await import('../../src/recovery.mjs');
  const { parseArgs } = await import('../../scripts/isolated-user.mjs');
  const nweb = makeNweb();
  try {
    await nweb.addUser({ username: 'fam-x', password: 'family-pass-1', role: 'user' });
    const admin = await nweb.addUser({ username: 'fam-adm', password: 'family-pass-1', role: 'admin' });
    const r = await createIsolatedUser(nweb.db, 'apple-review', 'Apple Review', 'review-pass-123', { cost: 4 });
    assert.equal(r.created, true);
    const u = nweb.store.users.getById(r.userId);
    assert.equal(u.role, 'user');
    assert.equal(nweb.store.users.isIsolated(r.userId), true);
    assert.equal((await login(nweb, 'apple-review', 'review-pass-123')) !== null, true);
    assert.equal((await createIsolatedUser(nweb.db, 'apple-review', null, 'review-pass-456', { cost: 4 })).created, false);
    await assert.rejects(createIsolatedUser(nweb.db, 'fam-x', null, 'review-pass-123', { cost: 4 }), RecoveryError);
    await assert.rejects(createIsolatedUser(nweb.db, 'short-pw', null, '123', { cost: 4 }), RecoveryError);
    assert.throws(() => markIsolated(nweb.db, 'fam-adm', true), RecoveryError);
    assert.deepEqual(listIsolated(nweb.db).map((x) => x.username), ['apple-review']);
    assert.throws(() => parseArgs(['create', 'x', '--password', 'p']), RecoveryError);
    assert.equal(nweb.store.users.isIsolated(admin.id), false);
  } finally { nweb.cleanup(); }
});
