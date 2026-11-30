// Shared real-git integration fixture for mesh-refine-batch*.test.ts. The original file ran its 11 batch-refine E2E cases serially in one vitest worker (~127s); they were split across two files that run in parallel workers. Helpers moved verbatim; no assertion changed.
import { expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DaemonCommandRouter } from '../../src/commands/router'
import { readLocalRecords } from '../../src/mesh/mesh-local-records'
import { drainPendingMeshCoordinatorEvents } from '../helpers/pending-notices.js'

// ── Integration tests over real git repos (no native bindings) ─────────────

export function createRouter() {
  return new DaemonCommandRouter({
    commandHandler: { handle: async () => ({ success: false }) } as any,
    cliManager: {} as any,
    cdpManagers: new Map(),
    providerLoader: {} as any,
    instanceManager: {
      collectAllStates: () => [],
      listInstanceIds: () => [],
      getInstance: () => null,
      getByCategory: () => [],
    } as any,
    detectedIdes: { value: [] },
    sessionRegistry: {} as any,
    packageName: 'adhdev',
    statusVersion: '0.9.76',
  })
}

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' })
}

export function initRepo(repo: string) {
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'Test User')
  // Validation always passes — refine focus here is on ordering/merge convergence.
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ scripts: { typecheck: 'node typecheck.js' } }, null, 2), 'utf-8')
  writeFileSync(join(repo, 'typecheck.js'), 'process.exit(0)\n', 'utf-8')
  writeFileSync(join(repo, 'README.md'), 'base\n', 'utf-8')
  git(repo, 'add', '.')
  git(repo, 'commit', '-q', '-m', 'init')
}

export function refineConfigPolicy() {
  return {
    refineConfig: { version: 1, validation: { required: true, commands: [{ command: 'npm run typecheck', category: 'typecheck' }] } },
  }
}

// Managed worktrees now default to <home>/.adhdev/worktrees/<meshName>/<safeBranch>,
// but these tests deliberately place them at the LEGACY dirname(repoRoot)/.adhdev-worktrees
// layout to exercise the cleanup guard's back-compat path (a legacy-located worktree must
// still be recognized as managed, not refused with mesh_worktree_cleanup_unexpected_path).
export const MESH_NAME = 'Batch Mesh'

export function managedWorktreePath(repo: string, branch: string) {
  const safeBranch = branch.replace(/[/\\:*?"<>|]/g, '-')
  const safeMeshName = MESH_NAME.replace(/[/\\:*?"<>|]/g, '-')
  return join(repo, '..', '.adhdev-worktrees', safeMeshName, safeBranch)
}

export function meshWith(repo: string, nodes: any[], policy: any = {}) {
  return {
    id: `mesh-batch-${Math.abs(repo.length * 7 + nodes.length)}-${nodes.map(n => n.id).join('_')}`,
    name: MESH_NAME,
    repoIdentity: 'example/repo',
    defaultBranch: 'main',
    policy: { ...refineConfigPolicy(), ...policy },
    coordinator: {},
    nodes: [
      { id: 'node-source', workspace: repo, repoRoot: repo, daemonId: 'd', userOverrides: {}, policy: {} },
      ...nodes,
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

export function addWorktreeNode(root: string, repo: string, nodeId: string, branch: string, mutate: (wt: string) => void) {
  const wt = managedWorktreePath(repo, branch)
  git(repo, 'worktree', 'add', '-q', '-b', branch, wt)
  mutate(wt)
  return {
    node: { id: nodeId, workspace: wt, repoRoot: wt, daemonId: 'd', userOverrides: {}, policy: {}, isLocalWorktree: true, worktreeBranch: branch, clonedFromNodeId: 'node-source' },
    workspace: wt,
  }
}

export function withConfigDir(root: string) {
  process.env.ADHDEV_CONFIG_DIR = join(root, '.adhdev')
}

// Execute is async: the immediate response is an accepted batch job handle; the
// aggregate per-node results arrive in the terminal ledger entry + refine event.
/**
 * IPC-ACCEPT-ASYNC-BOUNDARY (2026-09-13): the accept reply is emitted BEFORE the plan
 * runs, so it can no longer carry the target set — `nodeIds` / `order` / `plan` are
 * resolved in the background and published on the refine:accepted event instead.
 * The accept envelope itself (identity + status) is unchanged.
 */
export function expectAcceptedBatch(result: any) {
  expect(result).toMatchObject({ success: true, async: true, batch: true, status: 'accepted' })
  expect(result.jobId).toMatch(/^refine_batch_/)
  expect(result.interactionId).toMatch(/^ix_/)
  expect(result.startedAt).toMatch(/T/)
  // The plan has not run yet at accept time — the target set is empty by contract.
  expect(result.nodeIds).toEqual([])
  expect(result.order).toEqual([])
  expect(result.plan).toBeUndefined()
  expect(result.orderingRationale).toBeUndefined()
}

/**
 * Accumulating drain: drainPendingMeshCoordinatorEvents CONSUMES, so several waiters in
 * one test would steal each other's events. Everything drained for a mesh is kept here and
 * every waiter matches against the accumulated set.
 */
export const drainedCoordinatorEvents = new Map<string, any[]>()
export function drainAccumulated(meshId: string): any[] {
  const seen = drainedCoordinatorEvents.get(meshId) ?? []
  seen.push(...drainPendingMeshCoordinatorEvents(meshId))
  drainedCoordinatorEvents.set(meshId, seen)
  return seen
}

/** Poll the accumulated coordinator events for the first one matching `predicate`. */
export async function waitForCoordinatorEvent(meshId: string, predicate: (e: any) => boolean, timeoutMs = 90000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const match = drainAccumulated(meshId).find(predicate)
    if (match) return match
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for a matching mesh coordinator event on ${meshId}`)
}

/**
 * Poll for the planned refine:accepted event — the channel that now carries the target
 * set. Returns the matching event so callers can assert order/plan on it.
 */
export function waitForPlannedAcceptedEvent(meshId: string, jobId: string, timeoutMs = 90000): Promise<any> {
  return waitForCoordinatorEvent(meshId, e =>
    e.event === 'refine:accepted'
    && (e.metadataEvent as any)?.jobId === jobId
    && (e.metadataEvent as any)?.result?.phase === 'planned',
  timeoutMs)
}

export async function waitForBatchLedger(meshId: string, jobId: string, timeoutMs = 90000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const entries = readLocalRecords(meshId)
    const terminal = entries.find(entry =>
      (entry.kind === 'task_completed' || entry.kind === 'task_failed')
      && (entry.payload as any)?.refineJob?.batch === true
      && (entry.payload as any)?.refineJob?.jobId === jobId
    )
    if (terminal) return terminal
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for batch refine job ${jobId}`)
}

// Run an async batch execute end-to-end: dispatch → assert accepted → await terminal
// ledger → return the aggregate result payload the background job produced.
export async function executeBatchAndAwait(router: any, meshId: string, args: any, expectedNodeIds: string[]): Promise<any> {
  const accepted: any = await router.execute('batch_refine_mesh_nodes', { meshId, execute: true, ...args })
  expectAcceptedBatch(accepted)
  // The target set now arrives on the planned refine:accepted event, not the accept reply.
  const planned = await waitForPlannedAcceptedEvent(meshId, accepted.jobId)
  expect([...(planned.metadataEvent.result.nodeIds as string[])].sort()).toEqual([...expectedNodeIds].sort())
  const terminal = await waitForBatchLedger(meshId, accepted.jobId)
  return { accepted, planned, terminal, result: terminal.payload.result }
}
