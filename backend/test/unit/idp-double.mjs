// 假的 OIDC / OAuth2 身份提供方（第四批单测与冒烟共用）：发现、授权、令牌、用户信息、JWKS 五个端点。
// 令牌端点校验 client 密钥（请求体里）、redirect_uri、PKCE（S256），授权码一次性；id_token 用 RS256 签（kid = k1），带 nonce。
// handle({method, path, headers, body}) → {status, body, headers}：单测经注入的假连接直接调；startIdpDouble() 起一个真的 http 服务（冒烟用）。
// idp.authorize(授权地址, sub, {error}) 模拟用户在 IdP 那边点了「同意」，返回 NWeb 回调地址的路径部分。
// idp.opts：{ discoveryIssuer, badSig, wrongNonce, idSub, idClaims, userinfoStatus }，用来造各种失败。

import { createServer } from 'node:http';
import { generateKeyPairSync, createHash, sign as cryptoSign, randomBytes } from 'node:crypto';

const b64u = (b) => Buffer.from(b).toString('base64url');
const S256 = (v) => b64u(createHash('sha256').update(v).digest());

export function fakeIdp({ host = 'idp.example.com', address = '93.184.216.40', clientId = 'nweb-client', clientSecret = 'idp-secret-value-1', issuerBase = null } = {}) {
  const issuer = issuerBase ?? `https://${host}`;
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k1', alg: 'RS256', use: 'sig' };
  const idp = { host, address, issuer, clientId, clientSecret, users: new Map(), codes: new Map(), tokens: new Map(), log: [], opts: {} };
  const json = (status, obj) => ({ status, body: JSON.stringify(obj), headers: { 'content-type': 'application/json' } });
  idp.idToken = (claims, { key = privateKey, kid = 'k1', alg = 'RS256' } = {}) => {
    const head = b64u(JSON.stringify({ alg, kid, typ: 'JWT' }));
    const body = b64u(JSON.stringify(claims));
    return `${head}.${body}.${b64u(cryptoSign('sha256', Buffer.from(`${head}.${body}`), key))}`;
  };
  idp.handle = ({ method, path, headers, body }) => {
    const u = new URL(path, issuer);
    idp.log.push({ method, path: u.pathname, headers, body: body ? body.toString() : '' });
    if (u.pathname === '/.well-known/openid-configuration') {
      return json(200, { issuer: idp.opts.discoveryIssuer ?? issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, userinfo_endpoint: `${issuer}/userinfo`,
        jwks_uri: `${issuer}/jwks`, scopes_supported: ['openid', 'profile', 'email'], code_challenge_methods_supported: ['S256'] });
    }
    if (u.pathname === '/jwks') return json(200, { keys: [jwk] });
    if (u.pathname === '/authorize') return { status: 200, body: '<html>login</html>' };
    if (u.pathname === '/token' && method === 'POST') {
      const f = new URLSearchParams(body.toString());
      if (f.get('client_id') !== clientId || f.get('client_secret') !== clientSecret) return json(401, { error: 'invalid_client' });
      const c = idp.codes.get(f.get('code'));
      idp.codes.delete(f.get('code'));
      if (!c || f.get('redirect_uri') !== c.redirectUri || f.get('grant_type') !== 'authorization_code') return json(400, { error: 'invalid_grant' });
      if (c.challenge && S256(f.get('code_verifier') ?? '') !== c.challenge) return json(400, { error: 'invalid_grant', error_description: 'pkce' });
      const at = b64u(randomBytes(16));
      idp.tokens.set(at, c.sub);
      const now = Math.floor(Date.now() / 1000);
      const claims = { iss: issuer, aud: clientId, sub: idp.opts.idSub ?? c.sub, iat: now, exp: now + 300, nonce: idp.opts.wrongNonce ? 'nope' : c.nonce, ...(idp.opts.idClaims ?? {}) };
      const idt = idp.opts.badSig ? idp.idToken(claims, { key: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey }) : idp.idToken(claims);
      return json(200, { access_token: at, token_type: 'Bearer', expires_in: 300, id_token: idt });
    }
    if (u.pathname === '/userinfo') {
      if (idp.opts.userinfoStatus) return json(idp.opts.userinfoStatus, { error: 'x' });
      const at = String(headers.authorization ?? '').replace(/^Bearer /, '');
      const sub = idp.tokens.get(at);
      if (!sub) return json(401, { error: 'invalid_token' });
      return json(200, { sub, ...(idp.users.get(sub) ?? {}) });
    }
    return { status: 404, body: 'nf' };
  };
  // 用户在 IdP 那边点了「同意」：→ 回调地址（站内路径）
  idp.authorize = (authUrl, sub, { error } = {}) => {
    const u = new URL(authUrl);
    if (u.pathname !== '/authorize') throw new Error(`授权地址不对：${u.pathname}`);
    const p = u.searchParams;
    const redirectUri = p.get('redirect_uri');
    const back = new URL(redirectUri);
    if (error) { back.searchParams.set('error', error); back.searchParams.set('state', p.get('state')); return back.pathname + back.search; }
    const code = b64u(randomBytes(12));
    idp.codes.set(code, { sub, challenge: p.get('code_challenge'), nonce: p.get('nonce') ?? undefined, redirectUri });
    back.searchParams.set('code', code);
    back.searchParams.set('state', p.get('state'));
    return back.pathname + back.search;
  };
  return idp;
}


// 起一个真的 http 服务（冒烟用）。issuer 用 http://<host>:<port>（NWeb 那边要开 NWEB_OUTBOUND_HTTP 和 ssoAllowPrivateNetwork）。
export async function startIdpDouble({ host = '127.0.0.1', clientId, clientSecret } = {}) {
  let idp = null;
  const srv = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const r = idp.handle({ method: req.method, path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(r.status, r.headers ?? { 'content-type': 'text/plain' });
      res.end(r.body);
    });
  });
  await new Promise((r) => srv.listen(0, host, r));
  idp = fakeIdp({ host: `${host}:${srv.address().port}`, issuerBase: `http://${host}:${srv.address().port}`, clientId, clientSecret });
  idp.close = () => new Promise((r) => srv.close(r));
  return idp;
}
