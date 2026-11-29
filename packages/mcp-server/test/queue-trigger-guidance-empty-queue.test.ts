import assert from 'node:assert/strict';
import test from 'node:test';

import { buildQueueTriggerGuidance } from '../src/tools/mesh-tools-internal-core.js';

// Live two-machine test (published 1.0.78): mesh_launch_session on an empty queue
// returned queueDispatchState 'pending_or_waiting_for_ready' and "The task is queued
// but this trigger did not claim it" although no task existed. An empty-queue drain
// must produce no guidance at all.
test('no guidance when the trigger saw an empty queue', () => {
  const guidance = buildQueueTriggerGuidance({
    success: true, pendingBefore: 0, assignedBefore: 0, pendingAfter: 0, assignedAfter: 0,
    claimed: false, newlyAssignedTasks: [], autoLaunchStarted: false,
  });
  assert.equal(guidance, undefined);
});

test('a still-pending task keeps the fallback guidance', () => {
  const guidance = buildQueueTriggerGuidance({
    success: true, pendingBefore: 1, assignedBefore: 0, pendingAfter: 1, assignedAfter: 0,
    claimed: false, newlyAssignedTasks: [], autoLaunchStarted: false, localIdleSessionsChecked: 1,
  });
  assert.equal(guidance?.queueDispatchState, 'pending_or_waiting_for_ready');
});

test('a failed trigger on an empty queue still reports trigger_failed', () => {
  const guidance = buildQueueTriggerGuidance({ success: false, pendingBefore: 0, pendingAfter: 0, assignedAfter: 0 });
  assert.equal(guidance?.queueDispatchState, 'trigger_failed');
});

// QUOTA-CLAIM SILENT STALL (2026-11-30): a coordinator launched a claude-cli reviewer whose weekly
// quota (10%) was under the 15% reserve and told the owner the review had started. The launch result
// must carry the refusal instead of reading as a start.
test('a launched session its quota keeps from claiming reports claim_blocked_quota, not a start', () => {
  const claimBlocked = {
    reason: 'quota_reserve', provider: 'claude-cli', gateReason: 'provider_quota_weekly_low', window: 'weekly',
    remainingPercent: 10, thresholdPercent: 15, taskIds: ['t1:review:1:0'], headroomProviders: ['antigravity-cli'],
  };
  const guidance = buildQueueTriggerGuidance({
    success: true, pendingBefore: 1, assignedBefore: 0, pendingAfter: 1, assignedAfter: 0,
    claimed: false, newlyAssignedTasks: [], autoLaunchStarted: false, claimBlocked,
  });
  assert.equal(guidance?.queueClaimed, false);
  assert.equal(guidance?.queueDispatchState, 'claim_blocked_quota');
  assert.deepEqual(guidance?.claimBlocked, claimBlocked);
  assert.match(String(guidance?.nextAction), /Do NOT report the task as started/);
  assert.match(String(guidance?.nextAction), /10\.0% weekly quota left vs the 15\.0% machine reserve/);
  assert.match(String(guidance?.nextAction), /antigravity-cli/);
});
