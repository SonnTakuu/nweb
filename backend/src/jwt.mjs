// OIDC id_token 的验签与声明检查（第四批，SSO 可选项）。只用 node:crypto，不加依赖。
//
// 只收非对称签名：RS256/384/512、PS256/384/512、ES256/384/512、EdDSA（Ed25519）。`none`、HS*（对称，要拿 client secret 当密钥）一律拒绝。
// 选钥匙：header.kid 对得上的那把；没有 kid 时，JWKS 里和 alg 类型相符的钥匙只有一把才用它。钥匙的 use 不是 sig、alg 和 header 不一致都不用。
// 声明（OIDC Core §3.1.3.7）：iss 等于配置的 issuer；aud 含 client_id（是数组且多于一个时 azp 必须等于 client_id）；
// exp 没过（允许 120 秒钟差）；iat 不在将来太远；nonce 等于发起登录时生成的那个。

import { createPublicKey, verify as cryptoVerify, constants as C } from 'node:crypto';

export class JwtError extends Error {
  constructor(reason) { super(`id_token 无效：${reason}`); this.reason = reason; }
}

const ALGS = {
  RS256: { hash: 'sha256', kty: 'RSA' }, RS384: { hash: 'sha384', kty: 'RSA' }, RS512: { hash: 'sha512', kty: 'RSA' },
  PS256: { hash: 'sha256', kty: 'RSA', pss: true }, PS384: { hash: 'sha384', kty: 'RSA', pss: true }, PS512: { hash: 'sha512', kty: 'RSA', pss: true },
  ES256: { hash: 'sha256', kty: 'EC', crv: 'P-256' }, ES384: { hash: 'sha384', kty: 'EC', crv: 'P-384' }, ES512: { hash: 'sha512', kty: 'EC', crv: 'P-521' },
  EdDSA: { hash: null, kty: 'OKP', crv: 'Ed25519' },
};
export const SUPPORTED_ALGS = Object.freeze(Object.keys(ALGS));

const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));

export function decodeJwt(token) {
  if (typeof token !== 'string' || token.length > 16384) throw new JwtError('format');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]*$/.test(p))) throw new JwtError('format');
  let header;
  let payload;
  try { header = b64json(parts[0]); payload = b64json(parts[1]); } catch { throw new JwtError('format'); }
  if (!header || typeof header !== 'object' || !payload || typeof payload !== 'object' || Array.isArray(payload)) throw new JwtError('format');
  return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: Buffer.from(parts[2], 'base64url') };
}

// jwks：{ keys: [JWK...] }。→ payload（只验签，不查声明）。
export function verifyJws(token, jwks) {
  const { header, payload, signingInput, signature } = decodeJwt(token);
  const spec = ALGS[header.alg];
  if (!spec) throw new JwtError('alg');
  const keys = Array.isArray(jwks?.keys) ? jwks.keys : [];
  const fits = (k) => k && k.kty === spec.kty && (!spec.crv || k.crv === spec.crv) && (!k.use || k.use === 'sig') && (!k.alg || k.alg === header.alg);
  let candidates;
  if (header.kid !== undefined) candidates = keys.filter((k) => k.kid === header.kid && fits(k));
  else { candidates = keys.filter(fits); if (candidates.length !== 1) candidates = []; }
  if (candidates.length === 0) throw new JwtError('no_key');
  const data = Buffer.from(signingInput);
  for (const jwk of candidates) {
    let key;
    try { key = createPublicKey({ key: jwk, format: 'jwk' }); } catch { continue; }
    const opts = spec.kty === 'EC' ? { key, dsaEncoding: 'ieee-p1363' } : spec.pss ? { key, padding: C.RSA_PKCS1_PSS_PADDING, saltLength: C.RSA_PSS_SALTLEN_DIGEST } : { key };
    let ok = false;
    try { ok = cryptoVerify(spec.hash, data, opts, signature); } catch { ok = false; }
    if (ok) return payload;
  }
  throw new JwtError('signature');
}

export function checkIdTokenClaims(p, { issuer, clientId, nonce, nowSec, skew = 120 }) {
  if (p.iss !== issuer) throw new JwtError('iss');
  const aud = Array.isArray(p.aud) ? p.aud : [p.aud];
  if (!aud.includes(clientId)) throw new JwtError('aud');
  if (Array.isArray(p.aud) && p.aud.length > 1 && p.azp !== clientId) throw new JwtError('azp');
  if (typeof p.exp !== 'number' || p.exp + skew < nowSec) throw new JwtError('exp');
  if (typeof p.iat === 'number' && p.iat - skew > nowSec) throw new JwtError('iat');
  if (nonce !== undefined && p.nonce !== nonce) throw new JwtError('nonce');
  if (typeof p.sub !== 'string' || !p.sub) throw new JwtError('sub');
  return p;
}
