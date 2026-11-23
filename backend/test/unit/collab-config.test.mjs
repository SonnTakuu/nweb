import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as config from '../../src/config.mjs';

test('collab configuration is off by default and validates the enabled prerequisites and bounds', () => {
  assert.equal(typeof config.parseCollabConfig, 'function');
  assert.equal(config.parseCollabConfig({}).enabled, false);
  assert.throws(() => config.parseCollabConfig({ NWEB_COLLAB: 'on' }));
  assert.throws(() => config.parseCollabConfig({ NWEB_COLLAB: 'on', NWEB_PM_AGENT: 'pm', NWEB_COLLAB_OWNER: '0' }));
  const c = config.parseCollabConfig({ NWEB_COLLAB: 'on', NWEB_PM_AGENT: 'pm', NWEB_COLLAB_OWNER: '1' });
  assert.deepEqual({ enabled: c.enabled, ownerId: c.ownerId, intake: c.intake, leaseSec: c.leaseSec },
    { enabled: true, ownerId: 1, intake: 'inbox', leaseSec: 600 });
  assert.equal(Object.hasOwn(c, 'undoSec'), false);
  assert.equal(c.pushMergeSec, 60);
  assert.equal(config.parseCollabConfig({ NWEB_COLLAB_PUSH_MERGE_SEC: '1' }).pushMergeSec, 1);
  assert.equal(config.parseCollabConfig({ NWEB_COLLAB_PUSH_MERGE_SEC: '300' }).pushMergeSec, 300);
  for (const n of ['0', '301', '1.5']) assert.throws(() => config.parseCollabConfig({ NWEB_COLLAB_PUSH_MERGE_SEC: n }));
  assert.throws(() => config.parseCollabConfig({ NWEB_COLLAB_LEASE_SEC: '59' }));
  assert.throws(() => config.parseCollabConfig({ NWEB_COLLAB_INTAKE: 'other' }));
});
