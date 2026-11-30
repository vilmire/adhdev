// Split from the original mesh-refine-validation.test.ts (see mesh-refine-validation-fixture.ts): submodule gitlink reachability against remote main and opt-in auto-publication.
import { useSyntheticPublicPushPatterns, bindPushDestination } from '../helpers/public-push-patterns'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Fixture first: keeps the original file's module load order (router before pending-notices).
import { rmTempRepo, createRouter, initGitRepo, initSubmoduleOrigin, addSubmodule, createMesh, createWorktreeWithCommit, withConfigDir, expectAccepted, waitForRefineLedger } from './mesh-refine-validation-fixture'
import { drainPendingMeshCoordinatorEvents, getPendingMeshCoordinatorEvents } from '../helpers/pending-notices.js'

describe('refine_mesh_node validation gate', () => {
  beforeAll(() => {
    vi.setConfig({ testTimeout: 90000 })
  })

  it('fails before merge or cleanup when the merged tree points at an unreachable submodule gitlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-missing-submodule-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const missingCommit = '1234567890abcdef1234567890abcdef12345678'
      execFileSync('git', ['update-index', '--add', '--cacheinfo', '160000', missingCommit, 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point submodule at missing commit'], { cwd: worktree })
      const mesh = createMesh(repo, worktree, 'node-missing-submodule')
      mesh.policy.allowAutoPublishSubmoduleMainCommits = true
      const messages: string[] = []
      const router = createRouter(mesh.id, messages)

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-missing-submodule',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-missing-submodule')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({
        success: false,
        code: 'submodule_reachability_failed',
        convergenceStatus: 'blocked_review',
        publishRequired: true,
        blockedReason: 'submodule_publish_required',
      })
      expect(result.nextStep).toContain(`oss@${missingCommit}`)
      expect(result.nextStep).toContain('Ask the user for explicit approval')
      expect(result.nextStep).toContain('rerun mesh_refine_node')
      expect(result.nextStep).toContain('Do not merge the root branch')
      expect(result.nextSteps).toContain('Ask the user for explicit approval before pushing or publishing any submodule commit.')
      expect(result.unreachableSubmoduleCommits).toEqual([
        expect.objectContaining({
          path: 'oss',
          commit: missingCommit,
          autoPublishAllowed: true,
          autoPublishAttempted: false,
          autoPublishSkippedReason: expect.stringContaining('submodule checkout missing'),
          error: 'Submodule checkout missing at oss',
        }),
      ])
      expect(result.submoduleReachability).toMatchObject({
        status: 'failed',
        checked: 1,
        unreachable: [{ path: 'oss', commit: missingCommit, reachable: false, publishRequired: true }],
      })
      expect(result.finalBranchConvergenceState).toMatchObject({
        status: 'blocked_review',
        reason: 'submodule_publish_required',
        nextStep: expect.stringContaining('Do not merge the root branch'),
      })
      expect(result.refineStages.map((entry: any) => `${entry.stage}:${entry.status}`)).toContain('submodule_reachability:failed')
      const reachabilityStage = result.refineStages.find((entry: any) => entry.stage === 'submodule_reachability')
      expect(reachabilityStage).toMatchObject({
        autoPublishAllowed: true,
        autoPublishPolicySource: 'mesh.policy.allowAutoPublishSubmoduleMainCommits',
        autoPublished: [],
        autoPublishSkipped: [
          expect.objectContaining({
            path: 'oss',
            commit: missingCommit,
            reason: expect.stringContaining('submodule checkout missing'),
          }),
        ],
      })
      expect(result.refineStages.some((entry: any) => entry.stage === 'merge')).toBe(false)
      expect(result.refineStages.some((entry: any) => entry.stage === 'cleanup')).toBe(false)
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-missing-submodule')).toBe(true)
      // Queue-only delivery: peek (non-destructive) the queue for the terminal
      // refine:failed (and absence of the intermediate accepted)...
      const pendingEvents = getPendingMeshCoordinatorEvents(mesh.id)
      expect(pendingEvents.some(event =>
        event.event === 'refine:failed'
        && (event.metadataEvent as any).jobId === accepted.jobId
      )).toBe(true)
      expect(pendingEvents.some(event =>
        event.event === 'refine:accepted'
        && (event.metadataEvent as any).jobId === accepted.jobId
      )).toBe(false)
      // ...then the reconcile tick drains + injects it into the idle coordinator.
      // C-W3: the text the turn.deliver cursor submits is the deliver-time render.
      messages.push(...drainPendingMeshCoordinatorEvents(mesh.id).map(e => e.coordinatorMessage))
      expect(messages.some(message =>
        message.includes(`job_id=${accepted.jobId}`)
        && message.includes('code=submodule_reachability_failed')
        && message.includes('validation=passed')
        && message.includes('patch_equivalence=passed')
        && message.includes('merge=not_merged')
        && message.includes('convergence=blocked_review')
        && message.includes('reason=submodule_publish_required')
        && message.includes('Next step:')
        && message.includes(`oss@${missingCommit}`)
      )).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('requires submodule gitlink commits to be reachable from the configured remote main branch, not only local checkout', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-local-only-submodule-'))
    const repo = join(root, 'repo')
    const submoduleOrigin = join(root, 'submodule-origin')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initSubmoduleOrigin(submoduleOrigin)
      initGitRepo(repo)
      addSubmodule(repo, submoduleOrigin, 'oss')
      const worktree = createWorktreeWithCommit(root, repo)
      execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'oss'], { cwd: worktree })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: join(worktree, 'oss') })
      writeFileSync(join(worktree, 'oss', 'LOCAL_ONLY.md'), 'not published\n', 'utf-8')
      execFileSync('git', ['add', 'LOCAL_ONLY.md'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['commit', '-q', '-m', 'local only submodule commit'], { cwd: join(worktree, 'oss') })
      const localOnlyCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(worktree, 'oss'), encoding: 'utf-8' }).trim()
      execFileSync('git', ['fetch', join(worktree, 'oss'), localOnlyCommit], { cwd: join(repo, 'oss') })
      execFileSync('git', ['add', 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point submodule at local-only commit'], { cwd: worktree })
      const mesh = createMesh(repo, worktree, 'node-local-only-submodule')
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-local-only-submodule',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-local-only-submodule')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({
        success: false,
        code: 'submodule_reachability_failed',
        convergenceStatus: 'blocked_review',
        publishRequired: true,
        blockedReason: 'submodule_publish_required',
      })
      expect(result.submoduleReachability.unreachable).toEqual([
        expect.objectContaining({
          path: 'oss',
          commit: localOnlyCommit,
          reachable: false,
          localReachable: true,
          remote: 'origin',
          remoteUrl: submoduleOrigin,
          remoteReachable: false,
          remoteMainBranch: 'main',
          remoteMainReachable: false,
          publishRequired: true,
          error: expect.stringContaining('Submodule remote main reachability check failed for origin/main'),
        }),
      ])
      expect(result.unreachableSubmoduleCommits).toEqual([
        expect.objectContaining({
          path: 'oss',
          commit: localOnlyCommit,
          remote: 'origin',
          remoteUrl: submoduleOrigin,
          remoteReachable: false,
          remoteMainBranch: 'main',
          remoteMainReachable: false,
          error: expect.stringContaining('Submodule remote main reachability check failed for origin/main'),
        }),
      ])
      const reachabilityStage = result.refineStages.find((entry: any) => entry.stage === 'submodule_reachability')
      expect(reachabilityStage).toMatchObject({
        status: 'failed',
        unreachable: [
          expect.objectContaining({
            path: 'oss',
            commit: localOnlyCommit,
            publishRequired: true,
            remote: 'origin',
            remoteUrl: submoduleOrigin,
            remoteReachable: false,
            remoteMainBranch: 'main',
            remoteMainReachable: false,
            error: expect.stringContaining('Submodule remote main reachability check failed for origin/main'),
          }),
        ],
      })
      expect(result.nextStep).toContain(`oss@${localOnlyCommit}`)
      expect(result.nextStep).toContain('explicit approval')
      expect(result.finalBranchConvergenceState).toMatchObject({
        status: 'blocked_review',
        reason: 'submodule_publish_required',
        nextStep: expect.stringContaining('rerun mesh_refine_node'),
      })
      expect(result.refineStages.some((entry: any) => entry.stage === 'merge')).toBe(false)
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')
      expect(() => execFileSync('git', ['merge-base', '--is-ancestor', localOnlyCommit, 'main'], { cwd: submoduleOrigin })).toThrow()
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('auto-publishes unreachable submodule gitlink commits only when repo refine config opts in, then verifies origin/main reachability', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-auto-publish-submodule-'))
    const repo = join(root, 'repo')
    const submoduleOrigin = join(root, 'submodule-origin')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initSubmoduleOrigin(submoduleOrigin)
      execFileSync('git', ['config', 'receive.denyCurrentBranch', 'updateInstead'], { cwd: submoduleOrigin })
      initGitRepo(repo)
      addSubmodule(repo, submoduleOrigin, 'oss')
      // The base's submodule commit must already be on origin: the pinned
      // integration base of the root push has to equal the destination branch.
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo })
      // The submodule is the PUBLIC oss repository. Its push destination must be
      // an exact canonical URL (a bare local path has no approval identity), and
      // publishing it needs the owner's per-commit approval plus the required identity.
      bindPushDestination(join(repo, 'oss'), submoduleOrigin, 'oss')
      const worktree = createWorktreeWithCommit(root, repo)
      mkdirSync(join(worktree, '.adhdev'), { recursive: true })
      writeFileSync(join(worktree, '.adhdev', 'refine.json'), JSON.stringify({
        version: 1,
        allowAutoPublishSubmoduleMainCommits: true,
        validation: {
          required: true,
          commands: [
            { command: 'npm', args: ['run', 'typecheck'], category: 'typecheck' },
            { command: 'npm', args: ['run', 'test'], category: 'test' },
          ],
        },
      }, null, 2), 'utf-8')
      execFileSync('git', ['add', '.adhdev/refine.json'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'opt in to submodule auto publish'], { cwd: worktree })
      execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'oss'], { cwd: worktree })
      execFileSync('git', ['config', 'user.email', 'vilmire@users.noreply.github.com'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['config', 'user.name', 'vilmire'], { cwd: join(worktree, 'oss') })
      writeFileSync(join(worktree, 'oss', 'AUTO_PUBLISHED.md'), 'published by refinery\n', 'utf-8')
      execFileSync('git', ['add', 'AUTO_PUBLISHED.md'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['commit', '-q', '-m', 'auto publish submodule commit'], { cwd: join(worktree, 'oss') })
      const autoPublishedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(worktree, 'oss'), encoding: 'utf-8' }).trim()
      execFileSync('git', ['add', 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point submodule at auto-published commit'], { cwd: worktree })
      // Exact per-repository owner approvals: the public oss commit, and — because an
      // explicit approval mapping also fences the private root — every pending root commit.
      const rootPending = execFileSync('git', ['rev-list', '--reverse', 'origin/main..HEAD'], { cwd: worktree, encoding: 'utf-8' }).trim().split('\n').filter(Boolean)
      const approvedPublishShas = { root: rootPending, oss: [autoPublishedCommit] }
      const mesh = createMesh(repo, worktree, 'node-auto-publish-submodule', undefined, false)
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-auto-publish-submodule',
        inlineMesh: mesh,
        approvedPublishShas,
      })

      expectAccepted(accepted, 'node-auto-publish-submodule')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true })
      const entry = result.submoduleReachability.entries.find((candidate: any) => candidate.path === 'oss')
      expect(entry).toMatchObject({
        path: 'oss',
        commit: autoPublishedCommit,
        reachable: true,
        remote: 'origin',
        remoteUrl: submoduleOrigin,
        remoteMainBranch: 'main',
        remoteMainReachable: true,
        autoPublishAllowed: true,
        autoPublishAttempted: true,
        autoPublishSucceeded: true,
        autoPublishVerified: true,
        autoPublishRefspec: `${autoPublishedCommit}:refs/heads/main`,
        importedFromWorktree: true,
      })
      expect(entry.autoPublishRefspec.startsWith('+')).toBe(false)
      const reachabilityStage = result.refineStages.find((stage: any) => stage.stage === 'submodule_reachability')
      expect(reachabilityStage).toMatchObject({
        status: 'passed',
        autoPublishAllowed: true,
        autoPublishPolicySource: expect.stringContaining('.adhdev/refine.json'),
        autoPublished: [
          expect.objectContaining({
            path: 'oss',
            commit: autoPublishedCommit,
            remote: 'origin',
            remoteUrl: submoduleOrigin,
            remoteMainBranch: 'main',
            refspec: `${autoPublishedCommit}:refs/heads/main`,
            succeeded: true,
            verified: true,
            remoteMainReachable: true,
          }),
        ],
      })
      expect(execFileSync('git', ['merge-base', '--is-ancestor', autoPublishedCommit, 'main'], { cwd: submoduleOrigin }).toString()).toBe('')
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)
})

useSyntheticPublicPushPatterns()
