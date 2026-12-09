// Immich 单测公用：NWeb（真代码）↔ Immich 替身（immich-double.mjs）。
// 家里两个人 dad / mom 互为伙伴（各自绑定自己的 Immich 账号），外加管理员 boss 和一个没绑定的 kid。

import assert from 'node:assert/strict';
import { startImmichDouble, seedFamily } from './immich-double.mjs';
import { makeNweb, browser } from './helpers.mjs';
import { createNetGuard } from '../../src/media/net-guard.mjs';

export const PW = { boss: 'boss-nweb-password', dad: 'dad-nweb-password', mom: 'mom-nweb-password', kid: 'kid-nweb-password' };
export const IM_PW = { dad: 'immich-dad-secret-pw', mom: 'immich-mom-secret-pw', stranger: 'immich-stranger-secret-pw' };
const IM_EMAIL = { dad: 'owner-a@example.invalid', mom: 'owner-b@example.invalid' };

// 替身跑在 127.0.0.1：注入一个允许回环、其余规则不变的地址守卫。
export const testGuard = () => createNetGuard({ allowLoopback: true, selfHosts: ['nweb.test'] });

export async function setupImmich({ seed = true, nwebOpts = {} } = {}) {
  const im = await startImmichDouble();
  const fam = seed ? seedFamily(im) : null;
  const nweb = makeNweb({ media: { embyUrlDefault: null, readState: 'local' }, mediaGuard: testGuard(), features: { family: true }, ...nwebOpts });
  const users = {
    boss: await nweb.addUser({ username: 'boss', password: PW.boss, role: 'admin' }),
    dad: await nweb.addUser({ username: 'dad', password: PW.dad }),
    mom: await nweb.addUser({ username: 'mom', password: PW.mom }),
    kid: await nweb.addUser({ username: 'kid', password: PW.kid }),
  };
  const t = { im, fam, nweb, users };

  t.login = async (name) => {
    const b = browser(nweb);
    const r = await b.req('POST', '/api/auth/signin', { json: { username: name, password: PW[name] } });
    assert.equal(r.status, 200, `login ${name}`);
    return b;
  };
  // 管理员：连上 Immich（可选：把照片来源切到 Immich）。
  t.connect = async ({ source = true, withPartners, readState } = {}) => {
    const admin = await t.login('boss');
    const r = await admin.req('PUT', '/api/admin/media/immich', { json: { url: im.url } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    if (source) {
      const s = await admin.req('PUT', '/api/admin/media/photos', { json: { source: 'immich', ...(withPartners === undefined ? {} : { withPartners }), ...(readState ? { readState } : {}) } });
      assert.equal(s.status, 200, JSON.stringify(s.body));
    }
    return admin;
  };
  // 成员：登录 NWeb 并用邮箱密码绑定自己的 Immich 账号。
  t.bound = async (name) => {
    const b = await t.login(name);
    const r = await b.req('PUT', '/api/immich/binding', { json: { email: IM_EMAIL[name], password: IM_PW[name] } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return b;
  };
  // 家庭照片测试按需打开真正的 NWeb 家人共享：先把爸爸、妈妈放进关系图，
  // 再写一条相识线和显式 library 档位。默认不调用，未配置的关系仍是 posts。
  // 走真实路由而不是直接灌表，确保 fixture 覆盖账号节点、关系和缓存失效。
  t.grantFamilyLibrary = async ({ from = 'dad', to = 'mom', level = 'library', date = '2000-01-01' } = {}) => {
    // 共享档位只对两个已绑定的 NWeb/Immich 身份生效；只绑定观察者的一方
    // 也由 fixture 明确补齐，不把未绑定账号误当成家庭照片主人。
    for (const name of new Set([from, to])) {
      if (!t.nweb.db.prepare('SELECT 1 FROM nweb_immich_binding WHERE user_id = ?').get(t.users[name].id)) await t.bound(name);
    }
    const actor = await t.login(from);
    const graph = async () => {
      const r = await actor.req('GET', '/api/people-graph');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    let current = await graph();
    const nodeFor = (name) => current.nodes.find((n) => n.userId === t.users[name].id) ?? null;
    for (const name of [from, to]) {
      if (!nodeFor(name)) {
        const r = await (await t.login(name)).req('POST', '/api/people-graph/persons', { json: { userId: t.users[name].id } }); // 账户节点只能本人（或管理员）建
        assert.equal(r.status, 201, JSON.stringify(r.body));
        current = await graph();
      }
    }
    const a = nodeFor(from), b = nodeFor(to);
    assert.ok(a && b, '家庭照片 fixture 需要爸爸和妈妈的 NWeb 账号节点');
    const linked = current.edges.some((edge) => edge.kind === 'partner' &&
      ((edge.fromId === a.id && edge.toId === b.id) || (edge.fromId === b.id && edge.toId === a.id)));
    if (!linked) {
      const r = await actor.req('POST', '/api/people-graph/edges', { json: { kind: 'partner', fromId: a.id, toId: b.id, date, dateKind: 'met' } });
      assert.equal(r.status, 201, JSON.stringify(r.body));
    }
    const share = await actor.req('PUT', `/api/settings/family-sharing/${t.users[to].id}`, { json: { level } });
    assert.equal(share.status, 200, JSON.stringify(share.body));
    return { actor, nodes: { from: a, to: b }, level: share.body.item.level };
  };
  // 原始响应（图片、流）。
  t.raw = async (b, path, headers = {}) => {
    const res = await nweb.app.request(path, { headers: { cookie: b.cookie, ...headers } });
    const buf = Buffer.from(await res.arrayBuffer());
    nweb.transcript.push(JSON.stringify([...res.headers]) + '\n' + buf.toString('latin1'));
    return { res, buf, text: buf.toString('utf8') };
  };
  // 响应、日志、库里都不能出现：Immich 的密码、临时登录令牌、API Key，也不能出现 Immich 的地址。
  // 地址只允许出现在管理员设置页的返回里（AdminMedia.immich.url，带 minVersion 的那种响应）。
  t.assertNoSecrets = () => {
    const all = [...nweb.transcript, ...nweb.logs].join('\n');
    for (const s of im.state.secrets) assert.ok(!all.includes(s), '响应或日志里出现了 Immich 的密码、登录令牌或 API Key');
    const nonAdmin = [...nweb.transcript.filter((x) => !x.includes('"minVersion"')), ...nweb.logs].join('\n');
    assert.ok(!nonAdmin.includes(im.url), '给成员的响应或日志里出现了 Immich 的地址');
    const dump = JSON.stringify(nweb.db.prepare('SELECT * FROM nweb_instance_setting').all()) + JSON.stringify(nweb.db.prepare('SELECT * FROM nweb_immich_binding').all())
      + JSON.stringify(nweb.db.prepare('SELECT * FROM nweb_photo_protect').all());
    for (const s of im.state.secrets) assert.ok(!dump.includes(s), '库里出现了明文的密码、登录令牌或 API Key');
    assert.ok(im.state.requests.every((q) => !q.hasUrlKey), 'API Key 出现在了请求地址里');
  };
  t.teardown = async () => { await nweb.app.photoSets?.idle?.(); nweb.cleanup(); await im.close(); };
  return t;
}
