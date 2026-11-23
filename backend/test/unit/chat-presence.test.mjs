import test from 'node:test';
import assert from 'node:assert/strict';
import { createHub, PRESENCE_TTL_MS } from '../../src/chat/hub.mjs';

function setup() {
  let t = 1_000_000;
  const hub = createHub({ now: () => t, heartbeatMs: 3_600_000 });
  const { id } = hub.connect(7);
  return { hub, id, advance: (ms) => { t += ms; } };
}
const here = { conversationId: 'c1', visible: true };

test('presence：在用（active true）→ 视为在看（不推）', () => {
  const { hub, id } = setup();
  hub.setPresence(7, id, { ...here, active: true });
  assert.equal(hub.isViewing(7, 'c1'), true);
  assert.equal(hub.isViewing(7, 'c2'), false);
  hub.stop();
});

test('presence：可见但闲置（active false）→ 不算在看（照常推）', () => {
  const { hub, id } = setup();
  hub.setPresence(7, id, { ...here, active: false });
  assert.equal(hub.isViewing(7, 'c1'), false);
  hub.stop();
});

test('presence：页面隐藏 → 不算在看', () => {
  const { hub, id } = setup();
  hub.setPresence(7, id, { conversationId: 'c1', visible: false, active: true });
  assert.equal(hub.isViewing(7, 'c1'), false);
  hub.stop();
});

test('presence：旧前端不带 active → 按只看 visible 的现行为', () => {
  const { hub, id } = setup();
  hub.setPresence(7, id, here);
  assert.equal(hub.isViewing(7, 'c1'), true);
  hub.setPresence(7, id, { conversationId: 'c1', visible: false });
  assert.equal(hub.isViewing(7, 'c1'), false);
  hub.stop();
});

test('presence：超过 5 分钟没更新 → 不算在看', () => {
  const { hub, id, advance } = setup();
  hub.setPresence(7, id, { ...here, active: true });
  advance(PRESENCE_TTL_MS - 1);
  assert.equal(hub.isViewing(7, 'c1'), true);
  advance(2);
  assert.equal(hub.isViewing(7, 'c1'), false);
  hub.stop();
});

test('presence：多条连接，任一条在用就算在看（手机闲置、电脑在用 → 不推；反之不成立）', () => {
  const { hub, id } = setup();
  const b = hub.connect(7).id;
  hub.setPresence(7, id, { ...here, active: false });
  hub.setPresence(7, b, { ...here, active: true });
  assert.equal(hub.isViewing(7, 'c1'), true);
  hub.setPresence(7, b, { ...here, active: false });
  assert.equal(hub.isViewing(7, 'c1'), false);
  hub.stop();
});
