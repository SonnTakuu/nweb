// 冒烟（第四批，由 scripts/smoke.mjs 调用）：在真的 NWeb 进程上走一遍
// 访问令牌 → webhook（接收端是脚本内起在本机非回环地址上的 http 服务，校验签名）→ RSS / robots / 分享页元信息 →
// SSO（假身份提供方也是真的 http 服务：发现、授权码 + PKCE + nonce、id_token 验签）→ 禁止密码登录的保护。
// NWeb 进程要带 NWEB_OUTBOUND_HTTP=on（本机替身没有证书），并由管理员打开 webhook / SSO 的「允许指向内网」。

import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { startIdpDouble } from '../test/unit/idp-double.mjs';

export async function batch4Smoke({ base, boss, carol, client, show, lan, logs }) {
  // ---- 访问令牌 ----
  let r = await carol('POST', '/api/tokens', { json: { name: '冒烟', expiresInDays: 30, scopes: ['read'] } });
  const pat = r.body?.secret;
  const bearer = (method, path, init = {}) => fetch(base + path, { method, ...init, headers: { authorization: `Bearer ${pat}`, ...(init.headers ?? {}) } });
  const pr = await bearer('GET', '/api/posts');
  const pw = await bearer('POST', '/api/posts', { body: new FormData() });
  const pt = await bearer('GET', '/api/tokens');
  show('第四批：访问令牌（只显示一次；read 能读、不能写；不能管令牌；不建会话）', r.status === 201 && /^nweb_pat_/.test(pat ?? '') && pr.status === 200 && pw.status === 403
    && pt.status === 403 && pr.headers.getSetCookie().length === 0, `${r.status} 读 ${pr.status} 写 ${pw.status} 令牌管理 ${pt.status}`);

  // ---- webhook ----
  const got = [];
  const recv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { got.push({ url: req.url, headers: req.headers, body: Buffer.concat(chunks).toString() }); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"code":0}'); });
  });
  await new Promise((ok) => recv.listen(0, lan, ok));
  const hookUrl = `http://${lan}:${recv.address().port}/hook/smoke?k=topsecret`;
  try {
    const blocked = await carol('POST', '/api/webhooks', { json: { title: 'smoke', url: hookUrl } });
    await boss('PUT', '/api/admin/instance/nweb', { json: { webhookAllowPrivateNetwork: true } });
    r = await carol('POST', '/api/webhooks', { json: { title: 'smoke', url: hookUrl, secret: 'generate' } });
    const secret = r.body?.secret;
    const wid = r.body?.webhook?.id;
    const form = new FormData();
    form.set('content', 'webhook 冒烟 #第四批');
    form.set('visibility', 'public');
    const posted = await carol('POST', '/api/posts', { form });
    for (let i = 0; i < 100 && got.length === 0; i++) await new Promise((ok) => setTimeout(ok, 100));
    const g = got[0];
    let body = null;
    try { body = JSON.parse(g?.body ?? 'null'); } catch {}
    const sigOk = g && g.headers['x-nweb-signature'] === `sha256=${createHmac('sha256', secret ?? '').update(`${g.headers['x-nweb-timestamp']}.${g.body}`).digest('hex')}`;
    const ds = await carol('GET', `/api/webhooks/${wid}/deliveries`);
    show('第四批：webhook（内网地址默认被拒、管理员放开后可用；发动态后投递一次、签名对、0.26.2 形状的请求体；投递记录 success）',
      blocked.body?.error?.code === 'webhook_url_blocked' && r.status === 201 && sigOk && body?.activityType === 'memos.memo.created' && body?.memo?.content === 'webhook 冒烟 #第四批'
      && g?.url === '/hook/smoke?k=topsecret' && ds.body?.items?.[0]?.state === 'success',
      `拒绝 ${blocked.body?.error?.reason}；收到 ${got.length} 次；签名 ${sigOk ? '对' : '不对'}；状态 ${ds.body?.items?.[0]?.state}`);
    const t = await carol('POST', `/api/webhooks/${wid}/test`);
    const leak = logs.filter((l) => l.includes('topsecret') || l.includes('/hook/smoke') || (secret && l.includes(secret)) || l.includes('webhook 冒烟'));
    show('第四批：webhook「发送测试」当场返回结果；日志里没有地址的路径、查询串、密钥和正文', t.body?.delivery?.state === 'success' && got.length === 2 && leak.length === 0,
      `${t.body?.delivery?.state}；泄露 ${leak.length} 行`);

    // ---- RSS、robots、分享页 ----
    const pid = posted.body?.post?.id;
    const rssOff = (await fetch(`${base}/explore/rss.xml`)).status === 404; // 默认关（产品决定）
    await boss('PUT', '/api/admin/instance/nweb', { json: { rssEnabled: true } });
    const rss = await fetch(`${base}/explore/rss.xml`);
    const xml = await rss.text();
    const robots = await (await fetch(`${base}/robots.txt`)).text();
    const page = await (await fetch(`${base}/posts/latest/~p/${pid}`)).text();
    const priv = await carol('POST', '/api/posts', { form: (() => { const f = new FormData(); f.set('content', '私密不该出现'); f.set('visibility', 'private'); return f; })() });
    const pagePriv = await (await fetch(`${base}/posts/latest/~p/${priv.body?.post?.id}`)).text();
    show('第四批：RSS（只有公开动态）、robots.txt 默认 Disallow: /、公开动态的分享页带 og 元信息（私密的不带）',
      rss.status === 200 && xml.includes('webhook 冒烟') && !xml.includes('私密不该出现') && robots === 'User-agent: *\nDisallow: /\n'
      && page.includes('<meta property="og:title" content="webhook 冒烟 #第四批">') && !pagePriv.includes('og:title'),
      `${rss.status} ${rss.headers.get('content-type')}`);
  } finally {
    await new Promise((ok) => recv.close(ok));
  }

  // ---- SSO ----
  const idp = await startIdpDouble({ host: lan, clientId: 'smoke-client', clientSecret: 'smoke-idp-secret' });
  try {
    idp.users.set('sub-carol', { name: 'Carol@IdP', email: 'carol@idp.example' });
    const body = { title: '冒烟 IdP', clientId: 'smoke-client', clientSecret: 'smoke-idp-secret', issuer: idp.issuer, scopes: ['openid', 'profile'], verifyIdToken: true };
    const denied = await boss('POST', `/api/admin/idps`, { json: body }); // 内网：发现文档取不到
    await boss('PUT', '/api/admin/instance/nweb', { json: { ssoAllowPrivateNetwork: true } });
    r = await boss('POST', '/api/admin/idps', { json: body });
    const idpId = r.body?.idp?.id;
    const carolId = (await carol('GET', '/api/auth/me')).body?.user?.id;
    await boss('PUT', `/api/admin/idps/${idpId}/bindings/${carolId}`, { json: { subject: 'sub-carol' } });
    const start = await fetch(`${base}/api/auth/sso/${idpId}/start`, { redirect: 'manual' });
    const state = start.headers.getSetCookie().map((s) => s.split(';')[0]).find((s) => s.startsWith('nweb_sso='));
    const cb = idp.authorize(start.headers.get('location'), 'sub-carol');
    const back = await fetch(base + cb, { redirect: 'manual', headers: { cookie: state ?? '' } });
    const sid = back.headers.getSetCookie().map((s) => s.split(';')[0]).find((s) => s.startsWith('nweb_sid='));
    const me = await fetch(`${base}/api/auth/me`, { headers: { cookie: sid ?? '' } });
    const meBody = await me.json().catch(() => null);
    show('第四批：SSO（内网 IdP 默认被拒、放开后可配；发现补全端点；授权码 + PKCE + nonce；id_token 验签；管理员预先绑定的用户登进去）',
      denied.status === 502 && r.status === 201 && back.status === 302 && back.headers.get('location') === '/login/#sso=ok' && meBody?.user?.id === carolId,
      `${denied.status}/${r.status} → ${back.headers.get('location')}`);
    const stranger = await fetch(`${base}/api/auth/sso/${idpId}/start`, { redirect: 'manual' });
    const st2 = stranger.headers.getSetCookie().map((s) => s.split(';')[0]).find((s) => s.startsWith('nweb_sso='));
    const back2 = await fetch(base + idp.authorize(stranger.headers.get('location'), 'sub-nobody'), { redirect: 'manual', headers: { cookie: st2 ?? '' } });
    show('第四批：SSO 未绑定的 IdP 账号登不进来（不自动建号）', back2.headers.get('location') === '/login/#sso=error&code=sso_not_bound' && back2.headers.getSetCookie().every((s) => !s.startsWith('nweb_sid=')),
      back2.headers.get('location'));
    // 禁止密码登录：没有管理员绑定时拒绝打开；绑定后打开 → 普通用户密码登录 403、管理员照常
    const refuse = await boss('PUT', '/api/admin/instance/general', { json: { disallowPasswordAuth: true } });
    const bossId = (await boss('GET', '/api/auth/me')).body?.user?.id;
    await boss('PUT', `/api/admin/idps/${idpId}/bindings/${bossId}`, { json: { subject: 'sub-boss' } });
    const on = await boss('PUT', '/api/admin/instance/general', { json: { disallowPasswordAuth: true } });
    const c2 = client(base);
    const pwUser = await c2('POST', '/api/auth/signin', { json: { username: 'carol', password: 'carol-pass-123' } });
    const pwAdmin = await client(base)('POST', '/api/auth/signin', { json: { username: 'admin', password: 'recovered-pass-456' } }); // 前面离线重置过密码
    await boss('PUT', '/api/admin/instance/general', { json: { disallowPasswordAuth: false } });
    show('第四批：禁止密码登录（没有能经 SSO 登录的管理员时拒绝打开；打开后普通用户 403、管理员照常）',
      refuse.body?.error?.reason === 'no_sso_admin' && on.status === 200 && pwUser.body?.error?.code === 'password_auth_disabled' && pwAdmin.status === 200,
      `${refuse.body?.error?.reason} / ${on.status} / ${pwUser.status} / ${pwAdmin.status}`);
    const leak = logs.filter((l) => l.includes('smoke-idp-secret') || l.includes('carol@idp.example') || l.includes('sub-carol') || (pat && l.includes(pat)));
    show('第四批：日志里没有 client secret、授权码对应的用户信息、令牌', leak.length === 0, `${leak.length} 行`);
  } finally {
    await idp.close();
  }
}
