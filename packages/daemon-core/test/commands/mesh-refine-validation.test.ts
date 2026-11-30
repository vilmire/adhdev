// Split from the original mesh-refine-validation.test.ts (see mesh-refine-validation-fixture.ts): async refine jobs (ledger/pending-event delivery, dependency bootstrap, duplicate and retry handling) and the completion-evidence case, kept in its original position after them.
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Fixture first: keeps the original file's module load order (router before pending-notices).
import { rmTempRepo, createRouter, initGitRepo, createMesh, createWorktreeWithCommit, withConfigDir, expectAccepted, createMeshEventComponents, waitForRefineLedger } from './mesh-refine-validation-fixture'
import { readLocalRecords } from '../../src/mesh/mesh-local-records'
import { handleMeshForwardEvent } from '../../src/mesh/mesh-events'
import { drainPendingMeshCoordinatorEvents, getPendingMeshCoordinatorEvents } from '../helpers/pending-notices.js'

describe('refine_mesh_node validation gate', () => {
  beforeAll(() => {
    vi.setConfig({ testTimeout: 90000 })
  })

  it('delivers async refine completion and failure as coordinator-visible system messages with duplicate suppression', async () => {
    // C-W3: a refine terminal is a coordinator NOTICE (turn.notify); its text is
    // rendered at deliver time by the same builder the helper uses here, and a
    // re-emit of the same terminal collapses on the notice eventId.
    const meshId = `mesh-refine-delivery-${Date.now()}`
    const messages: string[] = []
    const components = createMeshEventComponents(meshId, messages)

    const completed = handleMeshForwardEvent(components, {
      event: 'refine:completed',
      meshId,
      nodeId: 'node-delivery',
      workspace: '/tmp/node-delivery',
      jobId: 'refine_job_delivery_completed',
      status: 'completed',
      result: {
        success: true,
        merged: true,
        branch: 'feat/refine',
        into: 'main',
        validationSummary: { status: 'passed' },
      },
    })
    expect(completed).toMatchObject({ success: true, notice: 'refine:completed' })
    const first = drainPendingMeshCoordinatorEvents(meshId)
    expect(first).toHaveLength(1)
    expect(first[0]!.coordinatorMessage).toContain('completed successfully')
    expect(first[0]!.coordinatorMessage).toContain('job_id=refine_job_delivery_completed')
    expect(first[0]!.coordinatorMessage).toContain('validation=passed')

    // The same terminal again collapses on its notice eventId → nothing new.
    handleMeshForwardEvent(components, {
      event: 'refine:completed',
      meshId,
      nodeId: 'node-delivery',
      workspace: '/tmp/node-delivery',
      jobId: 'refine_job_delivery_completed',
      status: 'completed',
      result: {
        success: true,
        merged: true,
        branch: 'feat/refine',
        into: 'main',
        validationSummary: { status: 'passed' },
      },
    })
    expect(drainPendingMeshCoordinatorEvents(meshId)).toHaveLength(0)

    const failed = handleMeshForwardEvent(components, {
      event: 'refine:failed',
      meshId,
      nodeId: 'node-delivery',
      jobId: 'refine_job_delivery_failed',
      status: 'failed',
      result: { success: false, code: 'validation_failed', error: 'validation failed' },
    })
    expect(failed).toMatchObject({ success: true, notice: 'refine:failed' })
    const second = drainPendingMeshCoordinatorEvents(meshId)
    expect(second[0]!.coordinatorMessage).toContain('failed')
    expect(second[0]!.coordinatorMessage).toContain('job_id=refine_job_delivery_failed')
    expect(second[0]!.coordinatorMessage).toContain('code=validation_failed')
    expect(messages).toEqual([])
  }, 90000)

  it('buffers forwarded refine terminal events for MCP coordinators when no live CLI coordinator exists', () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-pending-delivery-'))
    const meshId = `mesh-refine-pending-${Date.now()}`
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      const messages: string[] = []
      const components = createMeshEventComponents(meshId, messages, 0)
      const forwarded = handleMeshForwardEvent(components, {
        event: 'refine:completed',
        meshId,
        nodeId: 'node-pending',
        workspace: '/tmp/node-pending',
        jobId: 'refine_job_pending_completed',
        status: 'completed',
        result: { success: true, merged: true, validationSummary: { status: 'passed' } },
      })

      expect(forwarded).toMatchObject({ success: true, notice: 'refine:completed' })
      expect(messages).toEqual([])
      const pending = drainPendingMeshCoordinatorEvents(meshId)
      expect(pending).toHaveLength(1)
      expect(pending[0]).toMatchObject({ event: 'refine:completed', meshId, nodeId: 'node-pending' })
      expect((pending[0].metadataEvent as any)).toMatchObject({
        jobId: 'refine_job_pending_completed',
        status: 'completed',
        result: { success: true, merged: true },
      })
      expect(pending[0].coordinatorMessage).toContain('Refinery async job')
      expect(pending[0].coordinatorMessage).toContain('job_id=refine_job_pending_completed')
      expect(pending[0].coordinatorMessage).toContain('merge=merged')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  })

  it('accepts refine asynchronously and records validation failure in ledger and pending events', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-validation-fail-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      writeFileSync(join(repo, 'validation.js'), 'console.error("validation failed")\nprocess.exit(7)\n', 'utf-8')
      execFileSync('git', ['add', 'validation.js'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'make validation fail'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-fail', {
        test: [{ command: 'npm run test', sourcePath: 'package.json', confidence: 'high' }],
      })
      const router = createRouter()

      const result: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-fail',
        inlineMesh: mesh,
      })

      expectAccepted(result, 'node-fail')
      const terminal = await waitForRefineLedger(mesh.id, result.jobId)
      expect(terminal.kind).toBe('task_failed')
      expect((terminal.payload as any).result).toMatchObject({ success: false, code: 'validation_failed', convergenceStatus: 'blocked_review' })
      expect((terminal.payload as any).result.validationSummary.commandsRun[0]).toMatchObject({ command: 'npm', args: ['run', 'test'], exitCode: 7, passed: false })
      expect((terminal.payload as any).result.validationSummary.commandsRun[0].stderr).toContain('validation failed')
      const events = drainPendingMeshCoordinatorEvents(mesh.id)
      const failedEvent = events.find(event => event.event === 'refine:failed' && (event.metadataEvent as any).jobId === result.jobId)
      expect(failedEvent).toBeTruthy()
      // QW2: the slim terminal event carries compact failure diagnostics so the
      // coordinator can decide next-step without pulling the full ledger record —
      // the first failing command, its exit code, and a bounded output tail.
      const slimResult = (failedEvent!.metadataEvent as any).result
      expect(slimResult).toMatchObject({ code: 'validation_failed', terminalKind: 'validation_failed' })
      expect(slimResult.validationSummary.failure).toMatchObject({
        firstFailedCommand: 'npm run test',
        exitCode: 7,
      })
      expect(slimResult.validationSummary.failure.outputTail).toContain('validation failed')
      // ...and the slim event does NOT carry the heavy per-command detail.
      expect(slimResult.validationSummary.commandsRun).toBeUndefined()
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-fail')).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('classifies missing package dependencies before running package-manager validation when no bootstrap is configured', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-missing-deps-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2), 'utf-8')
      execFileSync('git', ['add', 'package-lock.json'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'add lockfile'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-missing-deps')
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-missing-deps',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-missing-deps')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({
        success: false,
        code: 'missing_dependencies',
        convergenceStatus: 'blocked_review',
      })
      expect(result.validationSummary).toMatchObject({
        status: 'failed',
        failureKind: 'missing_dependencies',
        failureCode: 'missing_dependencies',
        bootstrapCommandsRun: [],
      })
      expect(result.validationSummary.commandsRun[0]).toMatchObject({
        displayCommand: 'npm run typecheck',
        passed: false,
        skipped: true,
        failureKind: 'missing_dependencies',
      })
      expect(result.refineStages.some((entry: any) => entry.stage === 'patch_equivalence')).toBe(false)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('runs configured bootstrap commands before package-manager validation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-bootstrap-deps-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      writeFileSync(join(repo, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: {} }, null, 2), 'utf-8')
      execFileSync('git', ['add', 'package-lock.json'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'add lockfile'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-bootstrap-deps')
      mesh.policy.refineConfig.validation.bootstrapCommands = [
        { command: 'node', args: ['-e', 'require("fs").mkdirSync("node_modules", { recursive: true })'], category: 'custom' },
      ]
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-bootstrap-deps',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-bootstrap-deps')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true })
      expect(result.validationSummary.bootstrapCommandsRun[0]).toMatchObject({
        displayCommand: 'node -e require("fs").mkdirSync("node_modules", { recursive: true })',
        passed: true,
      })
      expect(result.validationSummary.commandsRun.map((entry: any) => entry.displayCommand)).toEqual(['npm run typecheck', 'npm run test'])
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('returns before long validation completes and reuses the in-flight job for duplicate refine requests', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-async-duplicate-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      writeFileSync(join(repo, 'validation.js'), 'setTimeout(() => process.exit(0), 750)\n', 'utf-8')
      execFileSync('git', ['add', 'validation.js'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'slow validation'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-slow', {
        test: [{ command: 'npm run test', sourcePath: 'package.json', confidence: 'high' }],
      })
      const router = createRouter()

      const started = Date.now()
      const first: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-slow', inlineMesh: mesh, execute: true })
      const elapsedMs = Date.now() - started
      const second: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-slow', inlineMesh: mesh, execute: true })

      expectAccepted(first, 'node-slow')
      expect(elapsedMs).toBeLessThan(250)
      expect(second).toMatchObject({ success: true, async: true, status: 'accepted', duplicate: true, jobId: first.jobId })
      const terminal = await waitForRefineLedger(mesh.id, first.jobId)
      expect(terminal.kind).toBe('task_completed')
      expect((terminal.payload as any).result).toMatchObject({ success: true, merged: true })
      const events = drainPendingMeshCoordinatorEvents(mesh.id)
      // Once the terminal refine:completed exists for the job, the provisional
      // refine:accepted is reconciled away — the coordinator only needs the outcome.
      expect(events.some(event => event.event === 'refine:accepted' && (event.metadataEvent as any).jobId === first.jobId)).toBe(false)
      expect(events.some(event => event.event === 'refine:completed' && (event.metadataEvent as any).jobId === first.jobId)).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('starts a new async refine job after a terminal validation failure instead of returning the failed job as duplicate', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-retry-failed-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      writeFileSync(join(repo, 'validation.js'), 'console.error("validation failed")\nprocess.exit(7)\n', 'utf-8')
      execFileSync('git', ['add', 'validation.js'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'make validation fail'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-retry-failed', {
        test: [{ command: 'npm run test', sourcePath: 'package.json', confidence: 'high' }],
      })
      const router = createRouter()

      const first: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-retry-failed', inlineMesh: mesh, execute: true })
      expectAccepted(first, 'node-retry-failed')
      const firstTerminal = await waitForRefineLedger(mesh.id, first.jobId)
      expect(firstTerminal.kind).toBe('task_failed')

      const retry: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-retry-failed', inlineMesh: mesh, execute: true })
      expectAccepted(retry, 'node-retry-failed')
      expect(retry.jobId).not.toBe(first.jobId)
      expect(retry.duplicate).not.toBe(true)
      expect(retry.retryOfJobId).toBe(first.jobId)
      const retryDispatched = readLocalRecords(mesh.id).find(entry =>
        entry.kind === 'task_dispatched'
        && (entry.payload as any)?.refineJob?.jobId === retry.jobId
      )
      expect((retryDispatched?.payload as any)?.refineJob?.retryOfJobId).toBe(first.jobId)
      const events = drainPendingMeshCoordinatorEvents(mesh.id)
      expect(events.some(event => event.event === 'refine:accepted'
        && (event.metadataEvent as any).jobId === retry.jobId
        && (event.metadataEvent as any).retryOfJobId === first.jobId)).toBe(true)
      await waitForRefineLedger(mesh.id, retry.jobId)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('starts a new async refine job after a completed terminal job when the same node is reintroduced', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-retry-completed-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-retry-completed')
      const originalNode = { ...mesh.nodes[1] }
      const router = createRouter()

      const first: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-retry-completed', inlineMesh: mesh, execute: true })
      expectAccepted(first, 'node-retry-completed')
      const firstTerminal = await waitForRefineLedger(mesh.id, first.jobId)
      expect(firstTerminal.kind).toBe('task_completed')

      // 057d5def ("delete merged worktree branch ref on removal") deletes the feat/refine
      // branch ref when the first refine merges and removes its worktree, so re-adding the
      // worktree against feat/refine would fail with "fatal: invalid reference: feat/refine".
      // Recreate the branch from main (which now contains the merged feature) before re-adding
      // the worktree — the "reintroduced node" scenario this test models. -f is safe because
      // the merged worktree (and thus the branch checkout) was already removed.
      execFileSync('git', ['branch', '-f', 'feat/refine', 'main'], { cwd: repo })
      execFileSync('git', ['worktree', 'add', '-q', worktree, 'feat/refine'], { cwd: repo })
      writeFileSync(join(worktree, 'README.md'), `${readFileSync(join(worktree, 'README.md'), 'utf-8')}retry\n`, 'utf-8')
      execFileSync('git', ['add', 'README.md'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'retry change'], { cwd: worktree })
      mesh.nodes.push(originalNode)

      const retry: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-retry-completed', inlineMesh: mesh, execute: true })
      expectAccepted(retry, 'node-retry-completed')
      expect(retry.jobId).not.toBe(first.jobId)
      expect(retry.duplicate).not.toBe(true)
      expect(retry.retryOfJobId).toBe(first.jobId)
      const retryTerminal = await waitForRefineLedger(mesh.id, retry.jobId)
      expect(retryTerminal.kind).toBe('task_completed')
      expect((retryTerminal.payload as any).refineJob.retryOfJobId).toBe(first.jobId)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('records validation pass, merge, cleanup and final convergence in completion evidence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-validation-pass-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      writeFileSync(join(repo, 'SOURCE_ONLY.md'), 'source change\n', 'utf-8')
      execFileSync('git', ['add', 'SOURCE_ONLY.md'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'source-only change'], { cwd: repo })
      // Keep origin/main current with the post-worktree base commit so resolve_refs
      // (which prefers origin/<base>) sees SOURCE_ONLY as part of the base.
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo })
      const mesh = createMesh(repo, worktree)
      const messages: string[] = []
      const router = createRouter(mesh.id, messages)

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-worktree',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-worktree')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true })
      expect(result.validationSummary.status).toBe('passed')
      expect(result.validationSummary.commandsRun.map((entry: any) => `${entry.command} ${entry.args.join(' ')}`)).toEqual([
        'npm run typecheck',
        'npm run test',
      ])
      // DS2 adds sync_base + base_cas; DS1 adds a push stage before cleanup and a
      // coordinator_catchup after; assert the ordered CORE stages are present as a
      // subsequence rather than an exact list.
      const stageOrder: string[] = result.refineStages.map((entry: any) => entry.stage)
      for (const s of ['resolve_refs', 'sync_base', 'validation', 'patch_equivalence', 'submodule_reachability', 'effective_diff', 'base_cas', 'merge', 'push', 'cleanup', 'ledger']) {
        expect(stageOrder).toContain(s)
      }
      expect(stageOrder.indexOf('push')).toBeLessThan(stageOrder.indexOf('cleanup')) // DS1: push before cleanup
      expect(result.patchEquivalence).toMatchObject({ status: 'passed', equivalent: true })
      // DS1: auto-push succeeded → the merge is on origin and the change on local base.
      expect(result).toMatchObject({ pushed: true })
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
      expect(readFileSync(join(repo, 'SOURCE_ONLY.md'), 'utf-8')).toBe('source change\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-worktree')).toBe(false)
      expect(result.finalBranchConvergenceState).toMatchObject({ branch: 'main', merged: true, pushed: true, validation: 'passed', status: 'merged_pushed' })
      // Queue-only delivery: refine completion is persisted to the pending queue
      // (not pushed). Peek (non-destructive) to assert the queue carries the
      // completion and NOT the intermediate accepted event...
      const pendingEvents = getPendingMeshCoordinatorEvents(mesh.id)
      expect(pendingEvents.some(event =>
        event.event === 'refine:completed'
        && (event.metadataEvent as any).jobId === accepted.jobId
      )).toBe(true)
      expect(pendingEvents.some(event =>
        event.event === 'refine:accepted'
        && (event.metadataEvent as any).jobId === accepted.jobId
      )).toBe(false)
      // ...then the reconcile tick drains + injects it into the idle coordinator,
      // landing the coordinator-visible system message. (createMeshEventComponents
      // builds the same idle-coordinator-on-this-daemon shape the loop expects,
      // pushing injected text into the shared `messages` sink.)
      // C-W3: the text the turn.deliver cursor submits is the deliver-time render.
      messages.push(...drainPendingMeshCoordinatorEvents(mesh.id).map(e => e.coordinatorMessage))
      expect(messages.some(message =>
        message.includes(`job_id=${accepted.jobId}`)
        && message.includes('validation=passed')
        && message.includes('patch_equivalence=passed')
        && message.includes('merge=merged')
        // DS1: auto-push landed → convergence is merged_pushed.
        && message.includes('final_convergence=merged_pushed')
        && message.includes('Next step: Continue from the updated mesh state.')
      )).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)
})

useSyntheticPublicPushPatterns()
