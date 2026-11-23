import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { family } from './chat-helpers.mjs';
import { parseWorkConfig } from '../../src/work/config.mjs';

export async function collabFamily({ now, ...opts } = {}) {
  const f = await family({ ...opts, now, work: parseWorkConfig({ NWEB_PM_AGENT: 'dev', NWEB_PM_ALLOW_USERS: '1' }) });
  f.nweb.config.collab = { enabled: true, ownerId: 1, intake: 'inbox', leaseSec: 600, tokens: [] };
  f.nweb.reopen();
  const issued = await f.b.boss.req('POST', '/api/admin/collab/tokens', { json: { label: '临时单测' } });
  assert.equal(issued.status, 201);
  const token = issued.body.token;
  let n = 0;
  f.pm = async (method, path, body, headers = {}) => {
    const res = await f.nweb.app.request(`/api/collab/pm${path}`, { method, headers: { authorization: `Bearer ${token}`, ...(body ? { 'content-type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  f.op = () => `test-${++n}-${randomBytes(4).toString('hex')}`;
  f.token = token;
  return f;
}
