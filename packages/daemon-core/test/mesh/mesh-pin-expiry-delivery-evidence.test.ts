import { describe, expect, it, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'

// DISPATCH-ACK-EVIDENCE. The `target_session_pin_expired` coordinator notification used to
// assert, unconditionally:
//
//   "Assume the addressed session never received this delta and is still acting on its
//    previous instructions. Re-send it to that session once it is idle."
//
// That is an inference from the absence of a coordinator-side CLAIM, and a claim proves
// nothing about the worker's inbox — "unclaimed" here means only that the queue row never
// left 'pending' within the pin TTL. Observed live 2026-08-11, four times in one session:
// the worker HAD received the delta and was already acting on it (mesh_read_terminal showed
// the work under way), so following the advice would have injected the same instruction
// twice. A duplicate injection is the more expensive error, so the notification must not
// recommend a re-send it cannot justify.
//
// The fix branches the guidance on what the durable delivery records actually witness:
//   consumed ('acked'/'completed')  → the worker started a turn for it → never re-send
//   delivered ('delivered')         → handed to the transport, no turn echo → verify first
//   no delivery row at all          → certainly not received → re-send (the original advice)

const testTmpDir = path.join(tmpdir(), `adhdev-pin-evidence-test-${randomUUID().slice(0, 8)}`)
const testConfigDir = path.join(testTmpDir, '.adhdev')

vi.mock('../../src/config/config.js', () => ({
  getConfigDir: () => {
    if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true })
    return testConfigDir
  },
  loadConfig: () => ({ machineId: 'mach_evidence_test' } as any),
  getMachineId: () => ({ machineId: 'mach_evidence_test' } as any).machineId,
  getMachineNickname: () => ({ machineId: 'mach_evidence_test' } as any).machineNickname ?? null,
}))

vi.mock('../../src/config/mesh-config.js', () => ({
  getMesh: vi.fn(),
  getMeshByRepo: vi.fn(),
  listMeshes: vi.fn(() => [] as any[]),
}))

import { notifyCoordinatorOfActionableSkip } from '../../src/mesh/mesh-skip-notify.js'
import { __clearMeshQueueForTests, __resetMeshRuntimeStoreForTests, enqueueTask } from '../../src/mesh/mesh-work-queue.js'
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js'
import { buildParkingRecord, PARKED_SKIP_REASON, PARK_REASON_PIN_EXPIRED } from '../../src/mesh/mesh-task-parking.js'
import { seedMeshAttempt } from '../helpers/turn-attempt-seed.js'
import { drainPendingMeshCoordinatorEvents } from '../helpers/pending-notices.js'

const NODE_ID = 'node_pin_evidence'
const SESSION_ID = 'sess-pinned-worker'
// notifyCoordinatorOfActionableSkip scopes the pending event to loadConfig().machineId,
// so the drain must ask for that same coordinator id.
const COORDINATOR_DAEMON_ID = 'mach_evidence_test'

function cleanup(meshId: string) {
  __clearMeshQueueForTests(meshId)
  __resetMeshRuntimeStoreForTests()
  try { fs.rmSync(testTmpDir, { recursive: true, force: true }) } catch { /* best-effort */ }
}

/** The coordinatorMessage the pin-expiry skip would surface for `taskId`. */
function notifiedMessage(meshId: string, taskId: string, reason = 'target_session_pin_expired'): string {
  notifyCoordinatorOfActionableSkip(meshId, taskId, reason, NODE_ID)
  const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
  const hit = (events || []).find(e => (e?.metadataEvent?.taskId ?? e?.taskId) === taskId)
  return String(hit?.coordinatorMessage ?? '')
}

/**
 * Seed the task's turn-ledger attempt at the delivery stage `status` names
 * (C-W8: the delivery evidence is the attempt's `delivered` / `consumed`, not
 * a mesh_session_delivery row). 'acked' == the worker started the turn.
 */
function seedDelivery(meshId: string, taskId: string, status: 'delivered' | 'acked') {
  seedMeshAttempt({
    meshId, taskId, sessionId: SESSION_ID, nodeId: NODE_ID, providerType: 'claude-cli',
    stage: status === 'acked' ? 'consumed' : 'delivered',
  })
}

describe('DISPATCH-ACK-EVIDENCE — pin-expiry guidance must not claim a delta was lost when it was delivered', () => {
  afterEach(() => { vi.clearAllMocks() })

  it('does NOT recommend re-sending when the worker demonstrably consumed the message', () => {
    const meshId = `mesh_pin_consumed_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'DELTA-CONSUMED', { targetNodeId: NODE_ID, taskMode: 'code_change',
    difficulty: 'medium',
})
      // 'acked' == the worker emitted agent:generating_started — it HAS the message.
      seedDelivery(meshId, task.id, 'acked')

      const msg = notifiedMessage(meshId, task.id)

      // THE ASSERTION: the false "never received it, re-send" advice is gone, and the
      // duplicate-injection hazard is called out explicitly.
      expect(msg).not.toMatch(/never received this delta/i)
      expect(msg).toMatch(/Do NOT re-send/i)
      expect(msg).toMatch(/twice/i)
    } finally {
      cleanup(meshId)
    }
  })

  it('asks the coordinator to VERIFY (not assume) when the message was delivered but unconfirmed', () => {
    const meshId = `mesh_pin_delivered_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'DELTA-DELIVERED', { targetNodeId: NODE_ID, taskMode: 'code_change',
    difficulty: 'medium',
})
      // Handed to the transport, but the worker never echoed a turn start.
      seedDelivery(meshId, task.id, 'delivered')

      const msg = notifiedMessage(meshId, task.id)

      expect(msg).not.toMatch(/never received this delta/i)
      expect(msg).toMatch(/Verify before re-sending/i)
      expect(msg).toMatch(/unconfirmed/i)
    } finally {
      cleanup(meshId)
    }
  })

  it('STILL recommends a re-send when no delivery was ever recorded (the genuine lost-delta case)', () => {
    const meshId = `mesh_pin_never_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'DELTA-NEVER', { targetNodeId: NODE_ID, taskMode: 'code_change',
    difficulty: 'medium',
})
      // No delivery row at all — nothing was ever handed to a transport.

      const msg = notifiedMessage(meshId, task.id)

      // The original, CORRECT advice must survive for the case it was written for —
      // the fix narrows the claim, it does not remove it.
      expect(msg).toMatch(/never received this delta/i)
      expect(msg).toMatch(/Re-send it to that session/i)
    } finally {
      cleanup(meshId)
    }
  })

  it('drops the false "stays pending until you resolve it" clause (the pin is already cleared)', () => {
    const meshId = `mesh_pin_closing_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'DELTA-CLOSING', { targetNodeId: NODE_ID, taskMode: 'code_change',
    difficulty: 'medium',
})

      const msg = notifiedMessage(meshId, task.id)

      // expireTaskTargetPin has already cleared the pin by the time this fires, so the row
      // is claimable by any compatible session — the old closing clause contradicted the
      // summary in the same sentence.
      expect(msg).not.toMatch(/the task stays pending until you resolve it/i)
      expect(msg).toMatch(/already been cleared/i)
    } finally {
      cleanup(meshId)
    }
  })

  it('leaves an unrelated actionable reason untouched (guidance change is scoped to pin expiry)', () => {
    const meshId = `mesh_pin_other_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'DELTA-OTHER', { targetNodeId: NODE_ID, taskMode: 'code_change',
    difficulty: 'medium',
})
      notifyCoordinatorOfActionableSkip(meshId, task.id, 'no_node_satisfies_required_tags', NODE_ID)
      const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
      const msg = String((events || []).find(e => (e?.metadataEvent?.taskId ?? e?.taskId) === task.id)?.coordinatorMessage ?? '')

      // A genuine standing blocker keeps the original closing clause.
      expect(msg).toMatch(/required capability tags/i)
      expect(msg).toMatch(/it will NOT clear on its own/i)
    } finally {
      cleanup(meshId)
    }
  })

  it('does not call a provider scan result permanently blocked while keeping missing-provider action explicit', () => {
    const meshId = `mesh_provider_scan_wording_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'PROVIDER-SCAN', { targetNodeId: NODE_ID, taskMode: 'code_change', difficulty: 'medium' })
      notifyCoordinatorOfActionableSkip(meshId, task.id, 'provider_priority_unusable: claude-cli: not detected; codex-cli: detect failed', NODE_ID)
      const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
      const msg = String((events || []).find(e => (e?.metadataEvent?.taskId ?? e?.taskId) === task.id)?.coordinatorMessage ?? '')

      expect(msg).toMatch(/current provider scan/i)
      expect(msg).toMatch(/needs action if it persists/i)
      expect(msg).toMatch(/missing, disabled, or misconfigured provider/i)
      expect(msg).toMatch(/later provider-status refresh.*can clear it/i)
      expect(msg).not.toMatch(/will NOT clear on its own/i)
      expect(msg).toMatch(/quota-gated candidates use a separate, self-resolving reason/i)
    } finally {
      cleanup(meshId)
    }
  })
})

describe('parked pin notifications', () => {
  afterEach(() => vi.unstubAllEnvs())

  it.each([
    { bound: undefined, stage: undefined, timing: /auto-unpin after 20 minutes/i, evidence: /No delivery.*ever recorded/i },
    { bound: '120000', stage: undefined, timing: /auto-unpin after 2 minutes/i, evidence: /No delivery.*ever recorded/i },
    { bound: '0', stage: undefined, timing: /auto-unpin is disabled/i, evidence: /No delivery.*ever recorded/i },
    { bound: undefined, stage: 'acked', timing: /Delivery evidence prevents auto-unpin/i, evidence: /Do NOT re-send.*mesh_queue_cancel/i },
    { bound: undefined, stage: 'delivered', timing: /Delivery evidence prevents auto-unpin/i, evidence: /unconfirmed.*Check the session/i },
  ] as const)('reports the effective timer ($bound) and delivery evidence ($stage)', ({ bound, stage, timing, evidence }) => {
    vi.stubEnv('ADHDEV_PARK_AUTO_UNPIN_MS', bound)
    const meshId = `mesh_park_evidence_${randomUUID().slice(0, 8)}`
    try {
      const task = enqueueTask(meshId, 'PARKED-DELTA', {
        targetNodeId: NODE_ID, targetSessionId: SESSION_ID, taskMode: 'code_change', difficulty: 'medium',
      })
      task.parked = buildParkingRecord(task, PARK_REASON_PIN_EXPIRED)
      MeshRuntimeStore.getInstance().updateQueueEntry(task)
      if (stage) seedDelivery(meshId, task.id, stage)

      const msg = notifiedMessage(meshId, task.id, PARKED_SKIP_REASON)
      expect(msg).toMatch(timing)
      expect(msg).not.toMatch(/no timer/i)
      expect(msg).toMatch(evidence)
    } finally {
      cleanup(meshId)
    }
  })
})
