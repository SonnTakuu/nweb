// OpenID 用的 JWT 小工具（RS256，只用 node 自带的 crypto）。提供方签发 id_token／访问令牌，登录方与资源方（Dev 等）验签。
import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, createHash } from 'node:crypto';

export class JwtError extends Error {
  constructor(reason) { super(`jwt: ${reason}`); this.reason = reason; }
}

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const jsonB64u = (obj) => b64u(JSON.stringify(obj));

// 新的一对 RSA 密钥 → { kid, privatePem, publicJwk }。kid＝公钥的 JWK 指纹（RFC 7638）。
export function generateSigningKey() {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = publicKey.export({ format: 'jwk' });
  const kid = b64u(createHash('sha256').update(JSON.stringify({ e: jwk.e, kty: 'RSA', n: jwk.n })).digest()).slice(0, 22);
  return { kid, privatePem: privateKey.export({ format: 'pem', type: 'pkcs8' }), publicJwk: { kty: 'RSA', n: jwk.n, e: jwk.e, kid, alg: 'RS256', use: 'sig' } };
}

export function signJwt(payload, { privatePem, kid, typ = 'JWT' }) {
  const head = jsonB64u({ alg: 'RS256', typ, kid });
  const body = jsonB64u(payload);
  const sig = sign('sha256', Buffer.from(`${head}.${body}`), createPrivateKey(privatePem));
  return `${head}.${body}.${b64u(sig)}`;
}

export const looksLikeJwt = (t) => typeof t === 'string' && t.length < 8192 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t);

// 只拆不验（取 kid 之类）。
export function decodeJwt(token) {
  if (!looksLikeJwt(token)) throw new JwtError('format');
  const [h, p] = token.split('.');
  try { return { header: JSON.parse(Buffer.from(h, 'base64url')), payload: JSON.parse(Buffer.from(p, 'base64url')) }; }
  catch { throw new JwtError('format'); }
}

// 用 JWKS（{keys:[…]}）验签 → payload。只收 RS256。
export function verifyJwt(token, jwks) {
  const { header, payload } = decodeJwt(token);
  if (header.alg !== 'RS256') throw new JwtError('alg');
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const cands = keys.filter((k) => k.kty === 'RSA' && (!header.kid || k.kid === header.kid));
  if (!cands.length) throw new JwtError('kid');
  const [h, p, s] = token.split('.');
  const data = Buffer.from(`${h}.${p}`);
  const sig = Buffer.from(s, 'base64url');
  for (const k of cands) {
    let pub;
    try { pub = createPublicKey({ key: { kty: 'RSA', n: k.n, e: k.e }, format: 'jwk' }); } catch { continue; }
    if (verify('sha256', data, pub, sig)) return { header, payload };
  }
  throw new JwtError('signature');
}

// 常规声明：iss、aud（字符串或数组里含）、exp／nbf（留 60 秒钟差）、nonce。
export function checkClaims(payload, { issuer, audience, nonce, nowSec, leeway = 60 }) {
  if (issuer !== undefined && payload.iss !== issuer) throw new JwtError('iss');
  if (audience !== undefined) {
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(audience)) throw new JwtError('aud');
  }
  if (typeof payload.exp !== 'number' || payload.exp + leeway < nowSec) throw new JwtError('exp');
  if (typeof payload.nbf === 'number' && payload.nbf - leeway > nowSec) throw new JwtError('nbf');
  if (nonce !== undefined && payload.nonce !== nonce) throw new JwtError('nonce');
  if (typeof payload.sub !== 'string' || !payload.sub) throw new JwtError('sub');
  return payload;
}
