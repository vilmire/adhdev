// Split part 2/2 (see mesh-refine-batch-fixture.ts): patch-equivalent skip, async execute handle, duplicate trigger reuse, sync dry-run and node-id rejection.
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
// Load order: the fixture imports the router BEFORE ../helpers/pending-notices binds its
// capturing notice runtime, exactly as the original single file did.
import { createRouter, git, initRepo, meshWith, addWorktreeNode, withConfigDir, expectAcceptedBatch, waitForCoordinatorEvent, waitForPlannedAcceptedEvent, waitForBatchLedger, executeBatchAndAwait } from './mesh-refine-batch-fixture'
import { readLocalRecords } from '../../src/mesh/mesh-local-records'

describe('batch_refine_mesh_nodes', () => {
  beforeAll(() => { vi.setConfig({ testTimeout: 120000 }) })

  it('skips a patch-equivalent sibling already landed on base (not an error)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-batch-equiv-'))
    const prev = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      const repo = join(root, 'repo')
      initRepo(repo)
      const a = addWorktreeNode(root, repo, 'node-a', 'feat/a', wt => {
        writeFileSync(join(wt, 'shared.txt'), 'shared-change\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'shared change')
      })
      // node-equiv carries the SAME content change as node-a, but applied directly
      // on base (cherry-pick style) before the batch runs — so after node-a merges,
      // node-equiv's merge-tree produces no diff vs base → skipped, not error.
      const equiv = addWorktreeNode(root, repo, 'node-equiv', 'feat/equiv', wt => {
        writeFileSync(join(wt, 'shared.txt'), 'shared-change\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'equivalent change')
      })
      const mesh = meshWith(repo, [a.node, equiv.node])
      const router = createRouter()

      const { result } = await executeBatchAndAwait(router, mesh.id, {
        nodeIds: ['node-a', 'node-equiv'], inlineMesh: mesh,
      }, ['node-a', 'node-equiv'])
      expect(result.success).toBe(true)
      const byId = Object.fromEntries(result.results.map((r: any) => [r.nodeId, r]))
      expect(byId['node-a'].convergence).toBe('merged_to_main')
      // node-equiv content is already on base after node-a → skipped as patch-equivalent.
      expect(byId['node-equiv'].convergence).toBe('skipped_patch_equivalent')
      expect(result.summary.skipped).toBe(1)
      expect(result.allConverged).toBe(true)
      expect(readFileSync(join(repo, 'shared.txt'), 'utf-8')).toBe('shared-change\n')
    } finally {
      if (prev === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prev
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('execute returns an accepted async batch handle immediately and delivers the aggregate as a terminal refine event', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-batch-async-event-'))
    const prev = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      const repo = join(root, 'repo')
      initRepo(repo)
      const a = addWorktreeNode(root, repo, 'node-a', 'feat/a', wt => {
        writeFileSync(join(wt, 'a.txt'), 'a-change\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'a change')
      })
      const b = addWorktreeNode(root, repo, 'node-b', 'feat/b', wt => {
        writeFileSync(join(wt, 'b.txt'), 'b-change\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'b change')
      })
      const mesh = meshWith(repo, [a.node, b.node])
      const router = createRouter()

      const accepted: any = await router.execute('batch_refine_mesh_nodes', { meshId: mesh.id, execute: true, inlineMesh: mesh })
      // Immediate accepted handle — no per-node results inline yet, and (new contract)
      // no target set either: the plan runs AFTER this reply.
      expectAcceptedBatch(accepted)
      expect(accepted.results).toBeUndefined()
      // The planned refine:accepted event is where order / orderingRationale / plan now
      // reach the coordinator. The batch identity rides in the refine_batch_ jobId prefix
      // (intrinsic to the handle and preserved through the forward path).
      const planned = await waitForPlannedAcceptedEvent(mesh.id, accepted.jobId)
      expect(/^refine_batch_/.test(planned.metadataEvent.jobId)).toBe(true)
      expect([...(planned.metadataEvent.result.order as string[])].sort()).toEqual(['node-a', 'node-b'])
      expect(planned.metadataEvent.result.plan).toHaveLength(2)

      // Background convergence finishes and writes a terminal ledger entry + event.
      const terminal = await waitForBatchLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = terminal.payload.result
      expect(result).toMatchObject({ batch: true, allConverged: true })
      expect(result.summary).toMatchObject({ merged: 2, blocked: 0, notMergeable: 0 })
      // Poll rather than a single drain: waitForPlannedAcceptedEvent above already
      // consumes from this same queue, so a one-shot drain here could race the emit.
      const completed = await waitForCoordinatorEvent(mesh.id, e =>
        e.event === 'refine:completed' && /^refine_batch_/.test((e.metadataEvent as any)?.jobId ?? ''))
      expect(completed).toBeTruthy()
      // Both changes are present on base.
      expect(readFileSync(join(repo, 'a.txt'), 'utf-8')).toBe('a-change\n')
      expect(readFileSync(join(repo, 'b.txt'), 'utf-8')).toBe('b-change\n')
    } finally {
      if (prev === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prev
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reuses the in-flight batch job for a duplicate execute trigger instead of spawning a second convergence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-batch-async-dup-'))
    const prev = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      const repo = join(root, 'repo')
      initRepo(repo)
      // Slow validation so the first batch job is still in flight when the
      // duplicate trigger arrives.
      writeFileSync(join(repo, 'typecheck.js'), 'setTimeout(() => process.exit(0), 600)\n', 'utf-8')
      git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'slow typecheck')
      const a = addWorktreeNode(root, repo, 'node-a', 'feat/a', wt => {
        writeFileSync(join(wt, 'a.txt'), 'a-change\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'a change')
      })
      const mesh = meshWith(repo, [a.node])
      const router = createRouter()

      const first: any = await router.execute('batch_refine_mesh_nodes', { meshId: mesh.id, execute: true, inlineMesh: mesh })
      expectAcceptedBatch(first)
      const second: any = await router.execute('batch_refine_mesh_nodes', { meshId: mesh.id, execute: true, inlineMesh: mesh })
      // Same job, flagged duplicate — no second background convergence.
      expect(second).toMatchObject({ success: true, async: true, batch: true, duplicate: true, jobId: first.jobId })

      const terminal = await waitForBatchLedger(mesh.id, first.jobId)
      expect(terminal.kind).toBe('task_completed')
      // Exactly one dispatched + one terminal ledger entry for this batch job.
      const entries = readLocalRecords(mesh.id).filter(e => (e.payload as any)?.refineJob?.batch === true)
      const dispatched = entries.filter(e => e.kind === 'task_dispatched' && (e.payload as any)?.refineJob?.jobId === first.jobId)
      const terminals = entries.filter(e => (e.kind === 'task_completed' || e.kind === 'task_failed') && (e.payload as any)?.refineJob?.jobId === first.jobId)
      expect(dispatched).toHaveLength(1)
      expect(terminals).toHaveLength(1)
    } finally {
      if (prev === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prev
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('dry-run stays synchronous (no async handle) even though execute is async', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-batch-dryrun-sync-'))
    const prev = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      const repo = join(root, 'repo')
      initRepo(repo)
      const a = addWorktreeNode(root, repo, 'node-a', 'feat/a', wt => {
        writeFileSync(join(wt, 'a.txt'), 'a\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'a')
      })
      const mesh = meshWith(repo, [a.node])
      const router = createRouter()
      const result: any = await router.execute('batch_refine_mesh_nodes', { meshId: mesh.id, dry_run: true, inlineMesh: mesh })
      expect(result).toMatchObject({ success: true, batch: true, dryRun: true })
      expect(result.async).toBeUndefined()
      expect(result.jobId).toBeUndefined()
    } finally {
      if (prev === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prev
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects non-worktree / missing requested node ids', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-batch-reject-'))
    const prev = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      const repo = join(root, 'repo')
      initRepo(repo)
      const a = addWorktreeNode(root, repo, 'node-a', 'feat/a', wt => {
        writeFileSync(join(wt, 'a.txt'), 'a\n', 'utf-8'); git(wt, 'add', '.'); git(wt, 'commit', '-q', '-m', 'a')
      })
      const mesh = meshWith(repo, [a.node])
      const router = createRouter()
      const result: any = await router.execute('batch_refine_mesh_nodes', {
        meshId: mesh.id, nodeIds: ['node-source', 'ghost'], inlineMesh: mesh,
      })
      expect(result.success).toBe(false)
      expect(result.missingNodeIds).toContain('ghost')
      expect(result.nonWorktreeNodeIds).toContain('node-source')
    } finally {
      if (prev === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prev
      rmSync(root, { recursive: true, force: true })
    }
  })
})
