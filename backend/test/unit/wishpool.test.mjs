// 许愿池（T-373）：Home 当宿主——宿主面（会话）赞助、connect 面许愿／存券／兑换、系统通知写进收件箱 kind=wishpool。
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { makeNweb, login } from './helpers.mjs';

let nweb, A, B, C, ids;
beforeEach(async () => {
  nweb = makeNweb({ oidcProvider: { enabled: true, brand: 'TYDD', clients: [] } });
  const a = await nweb.addUser({ username: 'alice', password: 'alice-password-1', nickname: 'Alice' });
  const b = await nweb.addUser({ username: 'bob', password: 'bob-password-1', nickname: 'Bob' });
  const c = await nweb.addUser({ username: 'carol', password: 'carol-password-1', nickname: 'Carol' });
  ids = { a: String(a.id), b: String(b.id), c: String(c.id) };
  A = await login(nweb, 'alice', 'alice-password-1'); B = await login(nweb, 'bob', 'bob-password-1'); C = await login(nweb, 'carol', 'carol-password-1');
});
afterEach(() => nweb.cleanup());
const W = '/api/connect/v1/wishpool';
const inboxWish = async (who) => (await who.req('GET', '/api/inbox')).body.items.filter((n) => n.type === 'system' && n.system.kind === 'wishpool');

test('产品负责人的例子：5000 日元，2000/50＋3000/20，存 70 张，兑换；状态 funded→redeemed，收件箱有 wishpool 通知', async () => {
  let r = await A.req('POST', `${W}/pools`, { json: { name: '西冷牛排', desc: '周末煎', yen: 5000, viewers: [ids.b, ids.c], color: 'peach', clientId: 'wp-00000001' } });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.pool.id;
  assert.equal(r.body.pool.status, 'open');
  // 被选中的家人在系统通知里收到「新许愿池」
  const nb = await inboxWish(B);
  assert.equal(nb.length, 1);
  assert.equal(nb[0].system.ref, `${id}:new`);
  assert.match(nb[0].system.title, /^新许愿池，寻找天使赞助人：Alice想要「西冷牛排」，大约 5000 日元$/);
  assert.equal((await inboxWish(A)).length, 0);
  // 赞助只在宿主面；许愿人不能给自己的愿望赞助
  assert.equal((await A.req('POST', `/api/wishpool/pools/${id}/sponsorships`, { json: { yen: 100, coupons: 1, clientId: 'sp-00000000' } })).status, 403);
  r = await B.req('POST', `/api/wishpool/pools/${id}/sponsorships`, { json: { yen: 2000, coupons: 50, clientId: 'sp-00000001' } });
  assert.equal(r.status, 201);
  assert.equal(r.body.pool.status, 'open');
  assert.equal((await B.req('DELETE', `/api/wishpool/pools/${id}/sponsorships/${r.body.sponsorship.id}`)).status, 405);
  r = await C.req('POST', `/api/wishpool/pools/${id}/sponsorships`, { json: { yen: 3000, coupons: 20, clientId: 'sp-00000002' } });
  assert.equal(r.body.pool.status, 'funded');
  assert.equal((await B.req('POST', `/api/wishpool/pools/${id}/sponsorships`, { json: { yen: 1, coupons: 1, clientId: 'sp-00000003' } })).body.error.code, 'already_funded');
  assert.equal((await A.req('GET', `${W}/pools/${id}`)).body.pool.status, 'funded');
  assert.equal((await A.req('GET', `${W}/pools/${id}`)).body.pool.priceCoupons, 70);
  assert.equal((await inboxWish(A)).length, 1);   // 已凑满
  // 存 70 张、兑换
  assert.equal((await A.req('POST', `${W}/pools/${id}/redeem`)).body.error.code, 'not_full');
  assert.equal((await A.req('POST', `${W}/pools/${id}/deposits`, { json: { coupons: 70, clientId: 'dp-00000001' } })).status, 201);
  r = await A.req('POST', `${W}/pools/${id}/redeem`);
  assert.equal(r.status, 200);
  assert.equal(r.body.pool.status, 'redeemed');
  assert.equal(r.body.card.priceCoupons, 70);
  assert.deepEqual((await A.req('GET', `${W}/cards`)).body.items.map((c) => c.id), [r.body.card.id]);
  assert.deepEqual((await B.req('GET', `${W}/shares?state=pending`)).body.items.map((s) => s.coupons), [50]);
  assert.ok((await inboxWish(B)).some((n) => n.system.ref === `${id}:redeemed`));
  // 用卡 → 每位赞助人收到「请兑现」
  assert.equal((await A.req('POST', `${W}/cards/${r.body.card.id}/use`)).body.pool.status, 'used');
  assert.ok((await inboxWish(C)).some((n) => n.system.title === 'Alice用了心愿卡「西冷牛排」，请兑现你答应的 3000 日元'));
  // 通知可读、可标已读（沿用收件箱）
  const [first] = await inboxWish(B);
  assert.equal((await B.req('PUT', `/api/inbox/${first.id}`, { json: { read: true } })).status, 200);
});

test('不相干的人看不到；没登录 401；没开 OIDC 时 connect 面不存在、宿主面仍在', async () => {
  const r = await A.req('POST', `${W}/pools`, { json: { name: 'x', yen: 100, viewers: [ids.b], clientId: 'wp-00000002' } });
  const id = r.body.pool.id;
  assert.equal((await C.req('GET', `/api/wishpool/pools/${id}`)).status, 404);
  assert.equal((await nweb.app.request(`/api/wishpool/pools/${id}`)).status, 401);
  assert.equal((await nweb.app.request(`${W}/pools`)).status, 401);
  assert.equal((await B.req('GET', '/api/wishpool/pools?role=sponsor')).body.items.length, 1);
  const off = makeNweb();
  try {
    assert.equal((await off.app.request(`${W}/pools`)).status, 404);
    assert.equal((await off.app.request('/api/wishpool/pools?role=sponsor')).status, 401);
  } finally { off.cleanup(); }
});

test('notify 同时写收件箱和聊天「系统通知」会话；同一人同一池同一事件重发不重复', async () => {
  const r = await A.req('POST', `${W}/pools`, { json: { name: '西冷牛排', yen: 5000, viewers: [ids.b], clientId: 'wp-00000003' } });
  const id = r.body.pool.id;
  const cards = async () => {
    const msgs = (await B.req('GET', '/api/chat/conversations/notify/messages')).body.items;
    return msgs.filter((m) => m.kind === 'card' && m.card.source === 'wishpool');
  };
  assert.equal((await inboxWish(B)).length, 1);
  let cs = await cards();
  assert.equal(cs.length, 1);
  assert.match(cs[0].card.title, /^新许愿池，寻找天使赞助人：Alice想要「西冷牛排」/);
  assert.deepEqual(cs[0].card.action, { url: `/wishpool/${id}`, label: '打开' });
  // 同一事件重发：卡片不重复
  nweb.app.chat.notifySystem([Number(ids.b)], { source: 'wishpool', title: cs[0].card.title, action: cs[0].card.action }, { clientId: `wp-${id}-new-${ids.b}` });
  assert.equal((await cards()).length, 1);
});
