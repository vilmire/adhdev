import { describe, expect, it, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'

// PARK-AUTO-UNPIN (owner 2026-11-09): a pin-derived park nobody resolved within
// PARK_AUTO_UNPIN_MS is unpinned and returned to the claimable pool.

const testTmpDir = path.join(tmpdir(), `adhdev-park-auto-unpin-test-${randomUUID().slice(0, 8)}`)
const testConfigDir = path.join(testTmpDir, '.adhdev')

vi.mock('../../src/config/config.js', () => ({
  getConfigDir: () => {
    if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true })
    return testConfigDir
  },
  loadConfig: () => ({ machineId: 'test-machine' } as any),
  getMachineId: () => ({ machineId: 'test-machine' } as any).machineId,
  getMachineNickname: () => ({ machineId: 'test-machine' } as any).machineNickname ?? null,
}))

const meshConfigMocks = vi.hoisted(() => ({
  getMesh: vi.fn(),
  getMeshByRepo: vi.fn(),
  listMeshes: vi.fn(() => [] as any[]),
}))
const detectCliMocks = vi.hoisted(() => ({ detectCLI: vi.fn(async () => ({ path: '/usr/bin/codex' })) }))

vi.mock('../../src/config/mesh-config.js', () => ({
  getMesh: meshConfigMocks.getMesh,
  getMeshByRepo: meshConfigMocks.getMeshByRepo,
  listMeshes: meshConfigMocks.listMeshes,
}))
vi.mock('../../src/detection/cli-detector.js', () => ({ detectCLI: detectCliMocks.detectCLI }))

import { triggerMeshQueue } from '../../src/mesh/mesh-events.js'
import {
  __clearMeshQueueForTests,
  __resetMeshRuntimeStoreForTests,
  claimNextTask,
  getQueue,
} from '../../src/mesh/mesh-work-queue.js'
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js'
import { __resetAutoLaunchAwaitClaimBackoffForTests } from '../../src/mesh/mesh-queue-assignment.js'
import {
  __resetTargetPinGeneratingCreditForTests,
} from '../../src/mesh/mesh-skip-notify.js'
import {
  PARK_REASON_PIN_EXPIRED,
  PARK_AUTO_UNPIN_MS,
  PARK_AUTO_UNPIN_REASON,
  PARKED_SKIP_REASON,
  PARKED_TASK_RETENTION_MS,
  PARK_RETENTION_EXPIRED_REASON,
  settleParkedQueueTask,
  taskIsParked,
} from '../../src/mesh/mesh-task-parking.js'
import { resolveTaskDeliveryEvidence } from '../../src/mesh/mesh-queue-attempt-guard.js'
import { failRetentionExpiredParkedTask } from '../../src/mesh/mesh-work-queue.js'
import { seedMeshAttempt } from '../helpers/turn-attempt-seed.js'
import { drainPendingMeshCoordinatorEvents } from '../helpers/pending-notices.js'
import { withMeshRouter } from './helpers/mesh-router-stub.js'

const NODE_ID = 'node_main'
const REMOTE_NODE_ID = 'node_remote'
const COORDINATOR_DAEMON_ID = 'test-machine'

function liveSession(meshId: string, sessionId: string, status: string, nodeId: string = NODE_ID) {
  const state = {
    instanceId: sessionId,
    status,
    workspace: `/repo/${nodeId}`,
    activeChat: null,
    settings: { meshNodeFor: meshId, meshNodeId: nodeId },
  }
  return { category: 'cli', getState: () => state }
}

function createComponents(cliInstances: any[] = []) {
  return withMeshRouter({
    instanceManager: {
      getByCategory: vi.fn((category: string) => (category === 'cli' ? cliInstances : [])),
      getInstance: vi.fn(() => undefined),
    },
    cliManager: {
      adapters: new Map(),
      handleCliCommand: vi.fn(async (command: string) =>
        command === 'launch_cli' ? { success: true, sessionId: `spawned-${randomUUID().slice(0, 6)}` } : { success: true }),
    },
    providerLoader: {
      resolveAlias: vi.fn((t: string) => t),
      isMachineProviderEnabled: vi.fn(() => true),
      setCliDetectionResults: vi.fn(),
    },
    dispatchMeshCommand: vi.fn(async () => ({ success: true })),
    statusInstanceId: 'daemon-local',
    onStatusChange: vi.fn(),
  } as any)
}

function setMesh(meshId: string) {
  meshConfigMocks.getMesh.mockReturnValue({
    id: meshId,
    name: 'Pin Parking Mesh',
    policy: {},
    nodes: [
      { id: NODE_ID, workspace: `/repo/${NODE_ID}`, repoRoot: `/repo/${NODE_ID}`, policy: { providerPriority: ['codex-cli'] } },
      { id: REMOTE_NODE_ID, workspace: `/repo/${REMOTE_NODE_ID}`, daemonId: 'remote-daemon', policy: { providerPriority: ['codex-cli'] } },
    ],
  })
}

function task(meshId: string, taskId: string) {
  return getQueue(meshId).find(t => t.id === taskId)
}

/** Insert a pending row directly so createdAt (the TTL anchor) is controllable. */
function insertPendingTask(
  meshId: string,
  opts: { targetNodeId?: string; targetSessionId?: string; ageMs?: number; message?: string; parkedAgeMs?: number; parkReason?: string; requeueCount?: number },
): { id: string } {
  const id = `task_${randomUUID().slice(0, 8)}`
  const anchor = new Date(Date.now() - (opts.ageMs ?? 0)).toISOString()
  MeshRuntimeStore.getInstance().insertQueueEntry({
    id, meshId, message: opts.message ?? 'do work', status: 'pending', taskMode: 'code_change',
    targetNodeId: opts.targetNodeId, targetSessionId: opts.targetSessionId,
    ...(opts.parkedAgeMs !== undefined
      ? {
        parked: {
          reason: opts.parkReason ?? PARK_REASON_PIN_EXPIRED,
          parkedAt: new Date(Date.now() - opts.parkedAgeMs).toISOString(),
          targetSessionId: opts.targetSessionId,
          targetNodeId: opts.targetNodeId,
        },
      }
      : {}),
    ...(opts.requeueCount ? { requeueCount: opts.requeueCount } : {}),
    createdAt: anchor, updatedAt: anchor,
  } as any)
  return { id }
}

function cleanup(meshId: string) {
  __clearMeshQueueForTests(meshId)
  __resetMeshRuntimeStoreForTests()
  __resetAutoLaunchAwaitClaimBackoffForTests()
  __resetTargetPinGeneratingCreditForTests()
  meshConfigMocks.getMesh.mockReset()
  try { fs.rmSync(testTmpDir, { recursive: true, force: true }) } catch { /* best-effort */ }
}


const AGE_OVER = PARK_AUTO_UNPIN_MS + 60_000

function unpinNotices(meshId: string, taskId: string) {
  const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
  return (events || []).filter(e => e?.metadataEvent?.taskId === taskId && e?.metadataEvent?.reason === PARK_AUTO_UNPIN_REASON)
}

describe('parked pin auto-unpins after the bound', () => {
  afterEach(() => { vi.clearAllMocks(); delete process.env.ADHDEV_PARK_AUTO_UNPIN_MS })

  it('a park younger than the bound stays parked and pinned', async () => {
    const meshId = `mesh_unpin_young_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, { targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess', ageMs: AGE_OVER, parkedAgeMs: PARK_AUTO_UNPIN_MS - 60_000 })
      await triggerMeshQueue(createComponents([]), meshId)
      const after = task(meshId, t.id)!
      expect(taskIsParked(after)).toBe(true)
      expect(after.targetSessionId).toBe('remote-sess')
      expect(unpinNotices(meshId, t.id)).toHaveLength(0)
    } finally { cleanup(meshId) }
  })

  it('a park at/over the bound is unpinned, claimable by another session, retry budget untouched, notice once', async () => {
    const meshId = `mesh_unpin_old_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, { targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess', ageMs: AGE_OVER, parkedAgeMs: AGE_OVER, requeueCount: 1 })
      const components = createComponents([])
      await triggerMeshQueue(components, meshId)

      const after = task(meshId, t.id)!
      expect(taskIsParked(after)).toBe(false)
      expect(after.status).toBe('pending')
      expect(after.targetSessionId).toBeUndefined()
      expect(after.targetNodeId).toBeUndefined()
      expect(after.requeueReason).toBe(PARK_AUTO_UNPIN_REASON)
      // maxRetries defaults to 1 and requeueCount was already 1: a budget-consuming
      // requeue would have failed the row instead of reopening it.
      expect(after.requeueCount).toBe(1)

      const notices = unpinNotices(meshId, t.id)
      expect(notices).toHaveLength(1)
      expect(String(notices[0].coordinatorMessage)).toMatch(/unpinned so another worker can take it/)

      // Further ticks neither re-notify nor re-park.
      await triggerMeshQueue(components, meshId)
      expect(unpinNotices(meshId, t.id)).toHaveLength(0)

      // Any eligible session may now claim it (the pinned one included).
      expect(claimNextTask(meshId, NODE_ID, 'some-other-session', [])?.id).toBe(t.id)
    } finally { cleanup(meshId) }
  })

  it.each(['consumed', 'delivered', 'prior-generation consumption', 'completion', 'operator cancellation'] as const)('holds an overdue pin with %s evidence even when the attempt closed', async (evidence) => {
    const meshId = `mesh_unpin_evidence_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, { targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess', ageMs: AGE_OVER, parkedAgeMs: AGE_OVER })
      const stage = evidence === 'completion' ? 'completed' : evidence === 'operator cancellation' ? 'cancelled' : 'failed'
      const attempt = seedMeshAttempt({ meshId, taskId: t.id, sessionId: 'remote-sess', stage })
      if (evidence !== 'consumed') {
        const prevGeneration = evidence === 'prior-generation consumption' ? { sessionId: 'previous-sess', consumed: true } : null
        MeshRuntimeStore.getInstance().turnStore().upsertAttempt({
          ...attempt, generation: prevGeneration ? 1 : 0, prevGeneration, consumedAt: null,
          deliveredAt: evidence === 'delivered' ? attempt.deliveredAt : null,
        }, Date.now())
      }
      await triggerMeshQueue(createComponents([]), meshId)

      const after = task(meshId, t.id)!
      expect(after.status).toBe('pending')
      expect(taskIsParked(after)).toBe(true)
      expect(after.targetSessionId).toBe('remote-sess')
      expect(after.targetNodeId).toBe(REMOTE_NODE_ID)
      expect(unpinNotices(meshId, t.id)).toHaveLength(0)
    } finally { cleanup(meshId) }
  })

  it('unpins rewritten instructions when only the previous message was consumed', async () => {
    const meshId = `mesh_unpin_rewritten_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, { targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess', ageMs: AGE_OVER, parkedAgeMs: AGE_OVER })
      seedMeshAttempt({ meshId, taskId: t.id, sessionId: 'remote-sess', stage: 'failed', nowMs: Date.now() - 1000 })
      MeshRuntimeStore.getInstance().updateQueueEntry({ ...task(meshId, t.id)!, message: 'rewritten instruction' })
      await triggerMeshQueue(createComponents([]), meshId)

      const after = task(meshId, t.id)!
      expect(taskIsParked(after)).toBe(false)
      expect(after.targetSessionId).toBeUndefined()
      expect(after.targetNodeId).toBeUndefined()
      expect(after.message).toBe('rewritten instruction')
      expect(unpinNotices(meshId, t.id)).toHaveLength(1)
    } finally { cleanup(meshId) }
  })

  it('owner_hard_pin_unavailable parks are also released; non-pin (spawn-cap) parks are not', async () => {
    const meshId = `mesh_unpin_reasons_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const hard = insertPendingTask(meshId, { targetNodeId: REMOTE_NODE_ID, targetSessionId: 'gone', ageMs: AGE_OVER, parkedAgeMs: AGE_OVER, parkReason: 'owner_hard_pin_unavailable:session_absent' })
      const cap = insertPendingTask(meshId, { ageMs: AGE_OVER, parkedAgeMs: AGE_OVER, parkReason: 'auto_launch_spawn_cap_parked' })
      await triggerMeshQueue(createComponents([]), meshId)
      expect(taskIsParked(task(meshId, hard.id)!)).toBe(false)
      expect(taskIsParked(task(meshId, cap.id)!)).toBe(true)
    } finally { cleanup(meshId) }
  })

  it('ADHDEV_PARK_AUTO_UNPIN_MS=0 disables auto-unpin', async () => {
    const meshId = `mesh_unpin_off_${randomUUID().slice(0, 8)}`
    try {
      process.env.ADHDEV_PARK_AUTO_UNPIN_MS = '0'
      setMesh(meshId)
      const t = insertPendingTask(meshId, { targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess', ageMs: AGE_OVER, parkedAgeMs: AGE_OVER })
      await triggerMeshQueue(createComponents([]), meshId)
      const after = task(meshId, t.id)!
      expect(taskIsParked(after)).toBe(true)
      expect(after.targetSessionId).toBe('remote-sess')
    } finally { cleanup(meshId) }
  })

  it('legacy pre-upgrade requeue rewrite does not treat prior consumption as current-instruction delivery', async () => {
    const meshId = `mesh_unpin_legacy_rewrite_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, {
        targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess',
        ageMs: AGE_OVER, parkedAgeMs: AGE_OVER, message: 'instruction A',
      })
      seedMeshAttempt({
        meshId, taskId: t.id, sessionId: 'remote-sess', stage: 'failed',
        nowMs: Date.now() - 60_000,
      })
      // Simulate the pre-upgrade requeue rewrite shape: message + requeuedAt only
      // (no instructionUpdatedAt / revisionHistory message edit).
      const store = MeshRuntimeStore.getInstance()
      const row = store.findQueueEntryById(meshId, t.id)!
      const legacy = {
        ...row,
        message: 'instruction B',
        requeuedAt: new Date(Date.now() - 30_000).toISOString(),
      }
      delete legacy.instructionUpdatedAt
      delete legacy.revisionHistory
      store.db.prepare('UPDATE mesh_queue SET payload = ? WHERE id = ? AND mesh_id = ?')
        .run(JSON.stringify(legacy), t.id, meshId)

      expect(resolveTaskDeliveryEvidence(meshId, t.id, store.findQueueEntryById(meshId, t.id)!)).toBe('unknown')

      await triggerMeshQueue(createComponents([]), meshId)
      const after = task(meshId, t.id)!
      expect(taskIsParked(after)).toBe(true)
      expect(after.targetSessionId).toBe('remote-sess')
      expect(after.message).toBe('instruction B')

      const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
      expect((events || []).filter(e => e?.metadataEvent?.taskId === t.id
        && e?.metadataEvent?.reason === PARK_AUTO_UNPIN_REASON)).toHaveLength(0)
      const hit = (events || []).find(e => e?.metadataEvent?.taskId === t.id && e?.metadataEvent?.reason === PARKED_SKIP_REASON)
      const msg = String(hit?.coordinatorMessage || '')
      expect(msg).toMatch(/could not be verified|Delivery records could not be verified/i)
      expect(msg).not.toMatch(/already acted on/i)
      expect(msg).not.toMatch(/Do NOT re-send it\. Confirm the work/i)
    } finally { cleanup(meshId) }
  })

  it('legacy rewrite keeps unknown when older metadata revisionHistory still names A', async () => {
    // Metadata-only revisions snapshot before.message=A. After a pre-upgrade requeue
    // rewrites to B (preserving history), before.message!==B looks like a rewrite
    // boundary at t1 and would otherwise attribute A's consumed attempt to B.
    const meshId = `mesh_unpin_legacy_revhist_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t0 = Date.now()
      const t = insertPendingTask(meshId, {
        targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess',
        ageMs: AGE_OVER, parkedAgeMs: AGE_OVER, message: 'instruction A',
      })
      seedMeshAttempt({
        meshId, taskId: t.id, sessionId: 'remote-sess', stage: 'failed',
        nowMs: t0 - 60_000,
      })
      const store = MeshRuntimeStore.getInstance()
      const row = store.findQueueEntryById(meshId, t.id)!
      const legacy = {
        ...row,
        message: 'instruction B',
        requeuedAt: new Date(t0 - 30_000).toISOString(),
        revisionHistory: [{
          revision: 1,
          at: new Date(t0 - 120_000).toISOString(),
          actor: 'test',
          before: { message: 'instruction A', difficulty: 'medium' },
        }],
      }
      delete legacy.instructionUpdatedAt
      store.db.prepare('UPDATE mesh_queue SET payload = ? WHERE id = ? AND mesh_id = ?')
        .run(JSON.stringify(legacy), t.id, meshId)

      expect(resolveTaskDeliveryEvidence(meshId, t.id, store.findQueueEntryById(meshId, t.id)!)).toBe('unknown')

      await triggerMeshQueue(createComponents([]), meshId)
      const after = task(meshId, t.id)!
      expect(taskIsParked(after)).toBe(true)
      expect(after.message).toBe('instruction B')

      const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
      const hit = (events || []).find(e => e?.metadataEvent?.taskId === t.id && e?.metadataEvent?.reason === PARKED_SKIP_REASON)
      const msg = String(hit?.coordinatorMessage || '')
      expect(msg).toMatch(/could not be verified|Delivery records could not be verified/i)
      expect(msg).not.toMatch(/already acted on/i)
      expect(msg).not.toMatch(/Do NOT re-send it\. Confirm the work/i)
      expect(msg).not.toMatch(/mesh_queue_cancel/)
    } finally { cleanup(meshId) }
  })

  it('retention drop after a held consumed park withholds re-enqueue advice', () => {
    const meshId = `mesh_retention_held_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, {
        targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess',
        parkedAgeMs: PARKED_TASK_RETENTION_MS + 60_000,
      })
      seedMeshAttempt({ meshId, taskId: t.id, sessionId: 'remote-sess', stage: 'failed' })
      const before = task(meshId, t.id)!
      const outcome = settleParkedQueueTask(
        meshId,
        before,
        () => undefined,
        (m, id) => failRetentionExpiredParkedTask(m, id),
      )
      expect(outcome).toBe('swept')
      expect(task(meshId, t.id)?.status).toBe('failed')
      expect(task(meshId, t.id)?.cancelReason).toMatch(/parked_task_retention_expired/)

      const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
      const hit = (events || []).find(e => e?.metadataEvent?.reason === PARK_RETENTION_EXPIRED_REASON
        && e?.metadataEvent?.taskId === t.id)
      expect(hit).toBeTruthy()
      const msg = String(hit.coordinatorMessage)
      expect(msg).not.toMatch(/never delivered/i)
      expect(msg).not.toMatch(/mesh_enqueue_task/)
      expect(msg).toMatch(/Do NOT re-enqueue|already acted/i)
    } finally { cleanup(meshId) }
  })

  it('retention drop after operator-cancel evidence withholds re-enqueue advice', () => {
    const meshId = `mesh_retention_stopped_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const t = insertPendingTask(meshId, {
        targetNodeId: REMOTE_NODE_ID, targetSessionId: 'remote-sess',
        parkedAgeMs: PARKED_TASK_RETENTION_MS + 60_000,
      })
      seedMeshAttempt({
        meshId, taskId: t.id, sessionId: 'remote-sess', stage: 'cancelled',
        terminalReason: 'operator_cancel',
      })
      settleParkedQueueTask(
        meshId,
        task(meshId, t.id)!,
        () => undefined,
        (m, id) => failRetentionExpiredParkedTask(m, id),
      )
      const events = drainPendingMeshCoordinatorEvents(meshId, COORDINATOR_DAEMON_ID) as any[]
      const hit = (events || []).find(e => e?.metadataEvent?.taskId === t.id
        && e?.metadataEvent?.reason === PARK_RETENTION_EXPIRED_REASON)
      const msg = String(hit?.coordinatorMessage || '')
      expect(msg).toMatch(/operator cancellation/i)
      expect(msg).not.toMatch(/mesh_enqueue_task/)
      expect(msg).not.toMatch(/never delivered/i)
    } finally { cleanup(meshId) }
  })
})
