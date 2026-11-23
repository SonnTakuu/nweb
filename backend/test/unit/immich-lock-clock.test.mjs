import test from 'node:test';
import assert from 'node:assert/strict';
import { createImmichLockService, LOCK_TTL_MS } from '../../src/media/immich-lock.mjs';
import { MediaError } from '../../src/media/service.mjs';
import { SourceError } from '../../src/media/source.mjs';

test('locked grant follows upstream pin expiry, renews only after elevated status, and logs out expired source', async () => {
  let clock = Date.parse('2026-11-20T00:00:00.000Z');
  let elevated = false;
  let pinConfigured = false;
  let pinExpiresAt = 0;
  let sessionExpiresAt = clock + LOCK_TTL_MS * 2;
  const calls = [];
  const source = {
    async authStatus(auth) {
      calls.push(['status', auth]);
      if (!auth.bearer) return { isElevated: false, password: true, pinCode: pinConfigured, expiresAt: new Date(sessionExpiresAt).toISOString(), pinExpiresAt: null };
      if (clock >= sessionExpiresAt) {
        throw new SourceError('unauthorized');
      }
      if (elevated && pinExpiresAt - clock <= 5 * 60 * 1000) pinExpiresAt = clock + 5 * 60 * 1000;
      return { isElevated: elevated, password: true, pinCode: pinConfigured, expiresAt: new Date(sessionExpiresAt).toISOString(), pinExpiresAt: elevated ? new Date(pinExpiresAt).toISOString() : null };
    },
    async setupPinCode() { pinConfigured = true; },
    async login() { calls.push(['login']); return { accessToken: 'bearer-1', userId: 'im-user' }; },
    async unlockSession(auth) { calls.push(['unlock', auth]); elevated = true; pinExpiresAt = clock + LOCK_TTL_MS; },
    async lockSession(auth) { calls.push(['lock', auth]); elevated = false; pinExpiresAt = 0; },
    async logout(token) { calls.push(['logout', token]); },
    async lockedBuckets(auth) { calls.push(['buckets', auth]); return []; },
    async lockedBucket() { return []; },
  };
  const viewer = { userId: 1, me: 'im-user', serverId: 'server-a', cred: { apiKey: 'key-a' }, src: source };
  const immich = {
    viewer: () => viewer,
    binding: { summary: () => ({ email: 'dad@family.test' }) },
    call: (fn) => fn(),
  };
  const lock = createImmichLockService({ immich, now: () => clock });
  const sessionHash = 'a'.repeat(64);
  await lock.setupPin(1, sessionHash, '123456');
  const unlocked = await lock.unlock(1, sessionHash, { pinCode: '123456', password: 'immich-password' });
  assert.equal(unlocked.unlocked, true);
  const first = await lock.buckets(1, sessionHash);
  assert.deepEqual(first, { buckets: [], total: 0 });
  assert.ok(calls.some(([kind, auth]) => kind === 'buckets' && auth?.bearer === 'bearer-1'));

  // The native status call is authoritative near expiry; the service does not
  // create a local grace window while the upstream session is un-elevated.
  clock += LOCK_TTL_MS - 60_000;
  await lock.buckets(1, sessionHash);
  assert.ok(pinExpiresAt > clock, 'native status renewed the five-minute window');
  elevated = false;
  await assert.rejects(lock.buckets(1, sessionHash), (err) => err instanceof MediaError && err.code === 'locked_session_required');

  // A native login-session expiry closes the grant through its original source,
  // not through whichever source the user might bind later.
  sessionExpiresAt = clock - 1;
  await assert.rejects(lock.buckets(1, sessionHash), (err) => err instanceof MediaError && err.code === 'locked_reauth_required');
  assert.ok(calls.some(([kind, token]) => kind === 'logout' && token === 'bearer-1'));
});



