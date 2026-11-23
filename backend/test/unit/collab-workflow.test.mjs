import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workflowV1, makeSteps, nextStep } from '../../src/collab/workflow-v1.mjs';

test('workflow templates copy the 17 steps and skip excluded steps', () => {
  assert.equal(workflowV1.steps.length, 17);
  assert.equal(workflowV1.flows.full.length, 17);
  const steps = makeSteps('full');
  assert.equal(steps[0].state, 'done');
  assert.equal(steps[1].state, 'cur');
  steps[2].state = 'skipped';
  assert.equal(nextStep(steps, 'intake').key, 'plan');
  assert.equal(makeSteps('decide').some(s => s.key === 'trial'), false);
  assert.throws(() => makeSteps('unknown'));
});
