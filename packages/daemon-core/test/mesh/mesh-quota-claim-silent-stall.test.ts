import { describe, expect, it, vi, afterEach } from 'vitest'
import * as fs from 'fs'
import * as path from 'path'
import { randomUUID } from 'crypto'
import { tmpdir } from 'os'

// QUOTA-CLAIM SILENT STALL (live 2026-11-30, review child cc237269). The coordinator launched a
// claude-cli session for a review child on the implementer's node; claude-cli had 10% weekly quota
// left against the 15% machine reserve. The claim gate refused every claim — log-only — and:
//   - no coordinator notice fired (the task's persisted hold stayed `node_has_live_session_pending_claim`,
//     already noticed once, so notifyHeldQueueTasks stayed silent);
//   - the refused claude session kept counting as a "pending claimer" for the auto-launch spawn gate,
//     so no provider with headroom was launched for ~20 minutes.

const testTmpDir = path.join(tmpdir(), `adhdev-quota-silent-stall-${randomUUID().slice(0, 8)}`)
const testConfigDir = path.join(testTmpDir, '.adhdev')

vi.mock('../../src/config/config.js', () => ({
  getConfigDir: () => {
    if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true })
    return testConfigDir
  },
  loadConfig: () => ({ machineId: 'test-machine' } as any),
  getMachineId: () => 'test-machine',
  getMachineNickname: () => null,
}))

const meshConfigMocks = vi.hoisted(() => ({
  getMesh: vi.fn(),
  getMeshByRepo: vi.fn(),
  listMeshes: vi.fn(() => [] as any[]),
}))
const detectCliMocks = vi.hoisted(() => ({ detectCLI: vi.fn(async () => ({ path: '/usr/bin/agent' })) }))
vi.mock('../../src/config/mesh-config.js', () => ({
  getMesh: meshConfigMocks.getMesh,
  getMeshByRepo: meshConfigMocks.getMeshByRepo,
  listMeshes: meshConfigMocks.listMeshes,
}))
vi.mock('../../src/detection/cli-detector.js', () => ({ detectCLI: detectCliMocks.detectCLI }))
const notifyMocks = vi.hoisted(() => ({ notices: [] as any[] }))
vi.mock('../../src/mesh/turn-ledger/deliver.js', async (importOriginal) => {
  const actual: any = await importOriginal()
  return {
    ...actual,
    notifyMeshCoordinator: (notice: any) => { notifyMocks.notices.push(notice); return true },
  }
})

// The daemon-prepared reviewer checkout is attested by the stage pipeline; this suite exercises routing,
// so the attestation is stubbed to "this node's prepared checkout".
vi.mock('../../src/mesh/stage-review-input.js', async (importOriginal) => {
  const actual: any = await importOriginal()
  return {
    ...actual,
    currentStageReviewScope: (_source: any, task: any) => task?.reviewerWorkspace
      ? { worktree: task.reviewerWorkspace.path, machineId: 'test-machine', nodeId: 'node_impl' }
      : actual.currentStageReviewScope(_source, task),
    validateStageReviewRetainedGrants: () => undefined,
  }
})

import { triggerMeshQueue } from '../../src/mesh/mesh-events.js'
import { __clearMeshQueueForTests, __resetMeshRuntimeStoreForTests, enqueueTask, getQueue } from '../../src/mesh/mesh-work-queue.js'
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js'
import { __resetAutoLaunchAwaitClaimBackoffForTests, __resetSessionClaimRefusalsForTests, awaitInFlightAutoLaunches } from '../../src/mesh/mesh-queue-assignment.js'
import { readRecentSessionClaimRefusal } from '../../src/mesh/mesh-claim-refusal.js'
import { __clearLocalRecordsForTests, readLocalRecords } from '../../src/mesh/mesh-local-records.js'
import { __resetQuotaClaimNoticesForTests, forgetQuotaClaimNotices, peekLaunchedSessionClaimBlock, peekQuotaClaimBlockForSession } from '../../src/mesh/mesh-quota-claim-notice.js'
import { resetPinCrossingForTests } from '../../src/mesh/mesh-quota-pin-crossing.js'
import { withMeshRouter } from './helpers/mesh-router-stub.js'

const NODE_ID = 'node_impl'
const D = ['medium', 'difficult']
const WS = `/repo/${NODE_ID}`

function liveSession(meshId: string, sessionId: string, status: string, providerType: string) {
  const state = {
    instanceId: sessionId, status, type: providerType, workspace: WS, activeChat: null,
    settings: { meshNodeFor: meshId, meshNodeId: NODE_ID, launchedByCoordinator: true },
  }
  return { category: 'cli', getState: () => state, updateSettings: vi.fn() }
}

function createComponents(cliInstances: any[]) {
  return withMeshRouter({
    instanceManager: {
      getByCategory: vi.fn((category: string) => (category === 'cli' ? cliInstances : [])),
      getInstance: vi.fn((sid: string) => cliInstances.find(i => i.getState().instanceId === sid)),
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
      getMeta: vi.fn(() => undefined),
    },
    dispatchMeshCommand: vi.fn(async () => ({ success: true })),
    statusInstanceId: 'daemon-local',
    onStatusChange: vi.fn(),
  } as any)
}

const quota = (provider: string, weeklyUsed: number) => ({
  provider, status: 'ok',
  session: { usedPercent: 20, windowMinutes: 300, resetsAt: null },
  weekly: { usedPercent: weeklyUsed, windowMinutes: 10080, resetsAt: Date.now() + 2 * 24 * 60 * 60_000 },
  updatedAt: Date.now(), error: null,
})

/** claude-cli weekly 10% left (< 15% default reserve); codex-cli / kimi-cli as given. */
function setMesh(meshId: string, opts: { claudeWeeklyUsed?: number; kimiWeeklyUsed?: number; withKimi?: boolean } = {}) {
  const node = {
    id: NODE_ID, workspace: WS, repoRoot: WS,
    policy: { slots: [{ provider: 'claude-cli', difficulty: D }, { provider: 'codex-cli', difficulty: D }, ...(opts.withKimi === false ? [] : [{ provider: 'kimi-cli', difficulty: D }])] },
    nodeFacts: {
      schemaVersion: 1, reportedAt: Date.now(),
      quota: {
        'claude-cli': quota('claude-cli', opts.claudeWeeklyUsed ?? 90),
        'codex-cli': quota('codex-cli', 30),
        'kimi-cli': quota('kimi-cli', opts.kimiWeeklyUsed ?? 30),
      },
    },
  }
  meshConfigMocks.getMesh.mockReturnValue({ id: meshId, name: 'Silent Stall Mesh', policy: {}, nodes: [node] })
  return node
}

/** The implementer (codex-cli) finished; its review child must go to a different provider, on its node. */
function seedReviewChild(meshId: string): string {
  const now = new Date().toISOString()
  const store = MeshRuntimeStore.getInstance()
  const parentId = `impl-${randomUUID().slice(0, 6)}`
  store.insertQueueEntry({
    id: parentId, meshId, message: 'RC2 native CI fix', status: 'completed', taskMode: 'code_change',
    assignedNodeId: NODE_ID, assignedSessionId: 'impl-codex', assignedProviderType: 'codex-cli', createdAt: now, updatedAt: now,
  } as any)
  const childId = `${parentId}:review:1:0`
  store.insertQueueEntry({
    id: childId, meshId, message: 'review round 1', status: 'pending', readonly: true, taskMode: 'live_debug_readonly',
    origin: 'stage', parentTaskId: parentId, review: { sourceTaskId: parentId, independence: 'different_provider' },
    reviewerWorkspace: { path: `/tmp/reviewer-${childId}`, headSha: 'abc123' }, targetNodeId: NODE_ID,
    difficulty: 'medium', sourceCoordinatorSessionId: 'coord-session', createdAt: now, updatedAt: now,
  } as any)
  return childId
}

const launches = (components: any) => components.cliManager.handleCliCommand.mock.calls.filter((c: any[]) => c[0] === 'launch_cli')
const launchedProvider = (call: any[]) => call[1]?.cliType ?? JSON.stringify(call[1])
const quotaNotices = () => notifyMocks.notices.filter(n => n.event === 'mesh:quota_claim_blocked')

function cleanup(meshId: string) {
  __clearMeshQueueForTests(meshId)
  __clearLocalRecordsForTests(meshId)
  __resetMeshRuntimeStoreForTests()
  __resetAutoLaunchAwaitClaimBackoffForTests()
  __resetSessionClaimRefusalsForTests()
  __resetQuotaClaimNoticesForTests()
  resetPinCrossingForTests()
  notifyMocks.notices.length = 0
  meshConfigMocks.getMesh.mockReset()
  try { fs.rmSync(testTmpDir, { recursive: true, force: true }) } catch { /* best-effort */ }
}

describe('QUOTA-CLAIM SILENT STALL — a quota-refused claim is visible and rerouted', () => {
  afterEach(() => { vi.clearAllMocks() })

  it('reproduction: review child + coordinator-launched claude session under the reserve → immediate notice and a reroute to a provider with headroom (never the implementer provider)', async () => {
    const meshId = `mesh_silent_stall_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId)
      const childId = seedReviewChild(meshId)
      const components = createComponents([liveSession(meshId, 'review-claude', 'idle', 'claude-cli')])

      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)

      // (a) the refusal reached the spawn gate instead of vanishing into a log line…
      expect(readRecentSessionClaimRefusal(meshId, 'review-claude')?.reason).toBe('quota_reserve')
      // …so the auto-launch is no longer parked behind the refused session.
      const child = getQueue(meshId).find(t => t.id === childId)!
      expect(child.autoLaunch?.reason).not.toBe('node_has_live_session_pending_claim')
      // (b) reroute: kimi-cli (headroom), never claude-cli (under reserve) nor codex-cli (implementer).
      const calls = launches(components)
      expect(calls).toHaveLength(1)
      expect(launchedProvider(calls[0])).toBe('kimi-cli')
      // (a) one immediate coordinator notice with the facts the coordinator needs.
      const notices = quotaNotices()
      expect(notices).toHaveLength(1)
      const msg = notices[0].coordinatorMessage as string
      expect(msg).toContain(childId)
      expect(msg).toContain('claude-cli')
      expect(msg).toContain('10.0% weekly')
      expect(msg).toContain('15%')
      expect(msg).toContain('kimi-cli')
      expect(msg).not.toMatch(/headroom on this node: [^.]*codex-cli/)
      expect(notices[0].targetCoordinatorSessionId).toBe('coord-session')
      expect(notices[0].metadataEvent).toMatchObject({ taskId: childId, providerType: 'claude-cli', window: 'weekly', thresholdPercent: 15, headroomProviders: ['kimi-cli'] })
      // (b) ledger trace of the reroute.
      const rerouted = readLocalRecords(meshId, { kind: ['quota_claim_gate'] }).filter(e => (e.payload as any).phase === 'rerouted')
      expect(rerouted).toHaveLength(1)
      expect(rerouted[0].payload).toMatchObject({ taskId: childId, fromProvider: 'claude-cli', toProvider: 'kimi-cli' })
    } finally {
      cleanup(meshId)
    }
  })

  it('dedupes per (task, provider, block reason): repeated ticks stay silent, a different reason notifies again', async () => {
    const meshId = `mesh_silent_stall_dedupe_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId, { withKimi: false })
      seedReviewChild(meshId)
      const components = createComponents([liveSession(meshId, 'review-claude', 'idle', 'claude-cli')])
      for (let i = 0; i < 4; i += 1) {
        await triggerMeshQueue(components, meshId)
        await awaitInFlightAutoLaunches(meshId)
      }
      expect(quotaNotices()).toHaveLength(1)
      expect(quotaNotices()[0].coordinatorMessage).toMatch(/No other eligible provider on this node has headroom/)
      // claude-cli now fully used — a different block (not a reserve block any more).
      setMesh(meshId, { withKimi: false, claudeWeeklyUsed: 100 })
      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)
      expect(quotaNotices()).toHaveLength(2)
      expect(quotaNotices()[1].coordinatorMessage).toMatch(/at its own limit/)
      // independence still holds: nothing launched codex-cli (the implementer provider) for the review.
      expect(launches(components).map(launchedProvider)).not.toContain('codex-cli')
    } finally {
      cleanup(meshId)
    }
  })

  it('the dedupe survives a daemon restart (in-memory state dropped, store reopened); a cleared gate still forgets it', async () => {
    const meshId = `mesh_silent_stall_restart_${randomUUID().slice(0, 8)}`
    try {
      // Open the store on this run's file (an earlier test's cleanup removed the dir under a still-open handle).
      __resetMeshRuntimeStoreForTests()
      setMesh(meshId, { withKimi: false })
      seedReviewChild(meshId)
      const components = createComponents([liveSession(meshId, 'review-claude', 'idle', 'claude-cli')])
      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)
      expect(quotaNotices()).toHaveLength(1)

      // Restart: every in-memory map is gone and mesh-runtime.db is reopened from disk.
      __resetQuotaClaimNoticesForTests({ keepPersisted: true })
      __resetSessionClaimRefusalsForTests()
      __resetAutoLaunchAwaitClaimBackoffForTests()
      __resetMeshRuntimeStoreForTests()
      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)
      // The drain did re-judge the refused claim (the task is still pending, still for claude-cli)…
      expect(getQueue(meshId).filter(t => t.status === 'pending')).toHaveLength(1)
      // …and stayed silent.
      expect(quotaNotices()).toHaveLength(1)

      // The gate clears → forgetQuotaClaimNotices drops the persisted key too, so the next refusal for the
      // same reason (even after another restart) is a new notice.
      forgetQuotaClaimNotices(meshId, 'claude-cli')
      __resetQuotaClaimNoticesForTests({ keepPersisted: true })
      __resetSessionClaimRefusalsForTests()
      __resetAutoLaunchAwaitClaimBackoffForTests()
      __resetMeshRuntimeStoreForTests()
      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)
      expect(quotaNotices()).toHaveLength(2)
    } finally {
      cleanup(meshId)
    }
  })

  it('a task pinned to the gated provider still waits (pin wins, no reroute) but is noticed at once', async () => {
    const meshId = `mesh_silent_stall_pin_${randomUUID().slice(0, 8)}`
    try {
      // Fully used claude-cli: a pin passes the reserve by design, never a provider at its own limit.
      setMesh(meshId, { claudeWeeklyUsed: 100 })
      const task = enqueueTask(meshId, 'pinned diagnosis', { taskMode: 'live_debug_readonly', difficulty: 'medium', requiredTags: ['provider=claude-cli'] } as any)
      const components = createComponents([liveSession(meshId, 'pinned-claude', 'idle', 'claude-cli')])

      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)

      expect(launches(components)).toHaveLength(0)
      expect(getQueue(meshId).find(t => t.id === task.id)?.status).toBe('pending')
      const notices = quotaNotices()
      expect(notices).toHaveLength(1)
      expect(notices[0].coordinatorMessage).toContain(task.id)
      expect(notices[0].coordinatorMessage).toMatch(/pinned to claude-cli/)
      expect(notices[0].metadataEvent).toMatchObject({ pinnedProvider: 'claude-cli', headroomProviders: [] })
    } finally {
      cleanup(meshId)
    }
  })

  it('an idle session of the implementer provider is not a pending claimer for its review child', async () => {
    const meshId = `mesh_silent_stall_indep_${randomUUID().slice(0, 8)}`
    try {
      setMesh(meshId, { claudeWeeklyUsed: 30 })
      const childId = seedReviewChild(meshId)
      // An idle codex-cli session can never claim the review (review_independence_required).
      const components = createComponents([liveSession(meshId, 'idle-codex', 'idle', 'codex-cli')])

      await triggerMeshQueue(components, meshId)
      await awaitInFlightAutoLaunches(meshId)

      expect(getQueue(meshId).find(t => t.id === childId)?.autoLaunch?.reason).not.toBe('node_has_live_session_pending_claim')
      const calls = launches(components)
      expect(calls).toHaveLength(1)
      expect(launchedProvider(calls[0])).not.toBe('codex-cli')
    } finally {
      cleanup(meshId)
    }
  })

  it('launch result: peekQuotaClaimBlockForSession reports claimBlocked for a session that cannot claim its task', () => {
    const meshId = `mesh_silent_stall_peek_${randomUUID().slice(0, 8)}`
    try {
      const node = setMesh(meshId)
      const childId = seedReviewChild(meshId)
      const mesh = meshConfigMocks.getMesh()
      const blocked = peekQuotaClaimBlockForSession({ meshId, nodeId: NODE_ID, sessionId: 'new-claude', providerType: 'claude-cli', node, mesh })
      expect(blocked).toMatchObject({
        reason: 'quota_reserve', provider: 'claude-cli', window: 'weekly', thresholdPercent: 15,
        taskIds: [childId], headroomProviders: ['kimi-cli'],
      })
      expect(blocked!.remainingPercent).toBeCloseTo(10, 5)
      // A provider with headroom claims normally: no claimBlocked.
      expect(peekQuotaClaimBlockForSession({ meshId, nodeId: NODE_ID, sessionId: 'new-kimi', providerType: 'kimi-cli', node, mesh })).toBeUndefined()
      // trigger_mesh_queue {launchedSession} — the shape mesh_launch_session sends.
      const components = createComponents([])
      expect(peekLaunchedSessionClaimBlock(components, meshId, { nodeId: NODE_ID, sessionId: 'new-claude', providerType: 'claude-cli' }))
        .toMatchObject({ reason: 'quota_reserve', provider: 'claude-cli', taskIds: [childId] })
      expect(peekLaunchedSessionClaimBlock(components, meshId, { nodeId: NODE_ID, sessionId: 'new-kimi', providerType: 'kimi-cli' })).toBeUndefined()
    } finally {
      cleanup(meshId)
    }
  })
})
