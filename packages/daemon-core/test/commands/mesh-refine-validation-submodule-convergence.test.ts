// Split from the original mesh-refine-validation.test.ts (see mesh-refine-validation-fixture.ts): submodule ancestor/alignment/divergence hints, cleanup partial convergence and DS1/DS2/DS3 push/base movement.
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Fixture first: keeps the original file's module load order (router before pending-notices).
import { rmTempRepo, createRouter, initGitRepo, initSubmoduleOrigin, addSubmodule, createMesh, createWorktreeWithCommit, withConfigDir, expectAccepted, waitForRefineLedger } from './mesh-refine-validation-fixture'

describe('refine_mesh_node validation gate', () => {
  beforeAll(() => {
    vi.setConfig({ testTimeout: 90000 })
  })

  it('accepts a submodule gitlink commit that is an ancestor of fetched remote main', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-submodule-main-ancestor-'))
    const repo = join(root, 'repo')
    const submoduleOrigin = join(root, 'submodule-origin')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initSubmoduleOrigin(submoduleOrigin)
      writeFileSync(join(submoduleOrigin, 'PUBLISHED_ANCESTOR.md'), 'published ancestor\n', 'utf-8')
      execFileSync('git', ['add', 'PUBLISHED_ANCESTOR.md'], { cwd: submoduleOrigin })
      execFileSync('git', ['commit', '-q', '-m', 'published ancestor commit'], { cwd: submoduleOrigin })
      const ancestorCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: submoduleOrigin, encoding: 'utf-8' }).trim()
      writeFileSync(join(submoduleOrigin, 'REMOTE_MAIN_TIP.md'), 'newer main tip\n', 'utf-8')
      execFileSync('git', ['add', 'REMOTE_MAIN_TIP.md'], { cwd: submoduleOrigin })
      execFileSync('git', ['commit', '-q', '-m', 'advance remote main'], { cwd: submoduleOrigin })
      initGitRepo(repo)
      addSubmodule(repo, submoduleOrigin, 'oss')
      const worktree = createWorktreeWithCommit(root, repo)
      execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'oss'], { cwd: worktree })
      execFileSync('git', ['fetch', 'origin', 'main'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['checkout', '-q', ancestorCommit], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['add', 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point submodule at published main ancestor'], { cwd: worktree })
      const mesh = createMesh(repo, worktree, 'node-submodule-main-ancestor')
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-submodule-main-ancestor',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-submodule-main-ancestor')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true })
      const reachabilityStage = result.refineStages.find((entry: any) => entry.stage === 'submodule_reachability')
      expect(reachabilityStage).toMatchObject({
        status: 'passed',
        checked: 1,
        unreachable: [],
      })
      expect(result.refineStages.map((entry: any) => `${entry.stage}:${entry.status}`)).toContain('submodule_reachability:passed')
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('aligns the base submodule checkout after merging a changed gitlink', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-submodule-align-'))
    const repo = join(root, 'repo')
    const submoduleOrigin = join(root, 'submodule-origin')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initSubmoduleOrigin(submoduleOrigin)
      initGitRepo(repo)
      addSubmodule(repo, submoduleOrigin, 'oss')
      const baseSubmoduleCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(repo, 'oss'), encoding: 'utf-8' }).trim()

      writeFileSync(join(submoduleOrigin, 'PUBLISHED_UPDATE.md'), 'published update\n', 'utf-8')
      execFileSync('git', ['add', 'PUBLISHED_UPDATE.md'], { cwd: submoduleOrigin })
      execFileSync('git', ['commit', '-q', '-m', 'published update'], { cwd: submoduleOrigin })
      const updatedSubmoduleCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: submoduleOrigin, encoding: 'utf-8' }).trim()

      const worktree = createWorktreeWithCommit(root, repo)
      execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'oss'], { cwd: worktree })
      execFileSync('git', ['fetch', 'origin', 'main'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['checkout', '-q', updatedSubmoduleCommit], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['add', 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point submodule at published update'], { cwd: worktree })

      execFileSync('git', ['fetch', 'origin', 'main'], { cwd: join(repo, 'oss') })
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(repo, 'oss'), encoding: 'utf-8' }).trim()).toBe(baseSubmoduleCommit)

      const mesh = createMesh(repo, worktree, 'node-submodule-align')
      const router = createRouter()
      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-submodule-align',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-submodule-align')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true })
      expect(result.submoduleAlignment).toMatchObject({
        status: 'passed',
        changedGitlinkPaths: ['oss'],
        updatedPaths: ['oss'],
        verifiedPaths: ['oss'],
      })
      expect(result.refineStages.map((entry: any) => `${entry.stage}:${entry.status}`)).toContain('submodule_alignment:passed')
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(repo, 'oss'), encoding: 'utf-8' }).trim()).toBe(updatedSubmoduleCommit)
      expect(execFileSync('git', ['status', '--short'], { cwd: repo, encoding: 'utf-8' }).trim()).toBe('')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  // DS3: a diverged submodule gitlink is auto-converged (rebased onto base) when the
  // submodule content is non-conflicting; the block below is only reached when the
  // submodule content GENUINELY conflicts, so both sides edit the SAME line of
  // README.md here. (The auto-converge success path is covered by
  // refine-diverged-gitlink-converge.test.ts.)
  it('adds an actionable hint when patch equivalence fails on a genuinely conflicting submodule divergence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-submodule-conflict-hint-'))
    const repo = join(root, 'repo')
    const submoduleOrigin = join(root, 'submodule-origin')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initSubmoduleOrigin(submoduleOrigin)
      initGitRepo(repo)
      addSubmodule(repo, submoduleOrigin, 'oss')
      const worktree = createWorktreeWithCommit(root, repo)

      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: join(repo, 'oss') })
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: join(repo, 'oss') })
      // Base side edits README.md line 1 → conflicts with the branch-side edit below,
      // so the submodule rebase cannot converge and the historical block is preserved.
      writeFileSync(join(repo, 'oss', 'README.md'), 'submodule base side edit\n', 'utf-8')
      execFileSync('git', ['add', 'README.md'], { cwd: join(repo, 'oss') })
      execFileSync('git', ['commit', '-q', '-m', 'base side submodule commit'], { cwd: join(repo, 'oss') })
      const baseSideCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(repo, 'oss'), encoding: 'utf-8' }).trim()
      execFileSync('git', ['add', 'oss'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'point base at base-side submodule commit'], { cwd: repo })
      // Keep origin/main current so resolve_refs sees the base-side submodule gitlink
      // (otherwise the divergent-gitlink conflict is computed against a stale base).
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo })

      execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--init', 'oss'], { cwd: worktree })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: join(worktree, 'oss') })
      // Branch side edits the SAME README.md line 1 differently → genuine content conflict.
      writeFileSync(join(worktree, 'oss', 'README.md'), 'submodule branch side edit\n', 'utf-8')
      execFileSync('git', ['add', 'README.md'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['commit', '-q', '-m', 'branch side submodule commit'], { cwd: join(worktree, 'oss') })
      const branchSideCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(worktree, 'oss'), encoding: 'utf-8' }).trim()
      execFileSync('git', ['add', 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point branch at branch-side submodule commit'], { cwd: worktree })

      const mesh = createMesh(repo, worktree, 'node-submodule-conflict-hint')
      const router = createRouter()
      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-submodule-conflict-hint',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-submodule-conflict-hint')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({
        success: false,
        code: 'patch_equivalence_failed',
        convergenceStatus: 'blocked_review',
      })
      expect(result.patchEquivalence.actionableHint).toMatchObject({
        kind: 'submodule_conflict',
        conflicts: [
          expect.objectContaining({
            path: 'oss',
            baseCommit: baseSideCommit,
            branchCommit: branchSideCommit,
          }),
        ],
      })
      expect(result.patchEquivalence.actionableHint.nextSteps.join('\n')).toContain('rerun mesh_refine_node')
      expect(result.refineStages.find((entry: any) => entry.stage === 'patch_equivalence')).toMatchObject({
        status: 'failed',
        actionableHint: expect.objectContaining({ kind: 'submodule_conflict' }),
      })
      expect(result.refineStages.some((entry: any) => entry.stage === 'merge')).toBe(false)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('does not treat submodule feature-branch reachability as remote main convergence', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-feature-submodule-'))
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
      writeFileSync(join(worktree, 'oss', 'FEATURE_ONLY.md'), 'feature branch only\n', 'utf-8')
      execFileSync('git', ['add', 'FEATURE_ONLY.md'], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['commit', '-q', '-m', 'feature only submodule commit'], { cwd: join(worktree, 'oss') })
      const featureOnlyCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: join(worktree, 'oss'), encoding: 'utf-8' }).trim()
      execFileSync('git', ['push', '-q', 'origin', `HEAD:refs/heads/feature-only`], { cwd: join(worktree, 'oss') })
      execFileSync('git', ['add', 'oss'], { cwd: worktree })
      execFileSync('git', ['commit', '-q', '-m', 'point submodule at feature branch commit'], { cwd: worktree })
      const mesh = createMesh(repo, worktree, 'node-feature-only-submodule')
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-feature-only-submodule',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-feature-only-submodule')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({
        success: false,
        code: 'submodule_reachability_failed',
        blockedReason: 'submodule_publish_required',
      })
      expect(result.submoduleReachability.unreachable).toEqual([
        expect.objectContaining({
          path: 'oss',
          commit: featureOnlyCommit,
          remote: 'origin',
          remoteUrl: submoduleOrigin,
          remoteReachable: false,
          remoteMainBranch: 'main',
          remoteMainReachable: false,
          publishRequired: true,
        }),
      ])
      expect(result.nextStep).toContain('submodule remote main branch')
      expect(result.refineStages.some((entry: any) => entry.stage === 'merge')).toBe(false)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('records cleanup failure as an observable partial convergence state after merge', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-cleanup-fail-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-cleanup-fail')
      delete mesh.nodes[1].worktreeBranch
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-cleanup-fail',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-cleanup-fail')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      // GHOST-FAILURE: this run MERGED — only the trailing worktree cleanup failed. The
      // ledger/notification therefore reports task_completed, because the question a
      // coordinator asks the terminal event is "did the change land?" and the answer is
      // yes. Reporting task_failed here is the ghost: it made coordinators file landed
      // work as blocked_review, or re-refine an already-merged node.
      //
      // The failure is NOT swallowed — every blocker assertion below still holds, and
      // terminalKind names the unclean state explicitly.
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: false, code: 'cleanup_failed', merged: true })
      expect(result.terminalKind).toBe('completed_with_warnings')
      expect(result.refineLanding).toMatchObject({ merged: true, converged: true })
      // The residual manual work is still reported, and the next step must NOT tell the
      // coordinator to re-run refine against an already-merged node.
      expect(result.blockerContext).toMatchObject({ stage: 'cleanup', reason: 'cleanup_failed' })
      expect(result.postMergeWarning).toContain('do not re-refine')
      expect(result.removeResult).toMatchObject({ success: false, removed: false, code: 'mesh_worktree_cleanup_missing_branch' })
      expect(result.refineStages.map((entry: any) => `${entry.stage}:${entry.status}`)).toContain('cleanup:failed')
      expect(result.finalBranchConvergenceState).toMatchObject({ status: 'merged_cleanup_failed', merged: true, removed: false })
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-cleanup-fail')).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  // ── DS1: push-before-cleanup — a push failure withholds cleanup ─────────────
  it('DS1: a push failure after merge is terminal blocked with cleanup WITHHELD (worktree + branch preserved, not counted as remote-merged)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-push-fail-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-push-fail')
      // Break the PUSH ONLY: point `remote.origin.pushurl` at a path that does not
      // exist, so `git push origin main` fails while `git fetch origin main` keeps
      // working against the real bare origin. The merge still lands on local base; DS1
      // must NOT clean up the worktree and must report merged/pushed=false.
      //
      // ★It used to `set-url` the whole remote, which broke fetch too — and the DS2
      // base-movement CAS runs a fetch BEFORE the merge. Once that CAS became
      // fail-closed (an unreachable origin is an unobtained verdict, not "the base did
      // not move"), a fetch-breaking fixture stopped exercising the push path at all:
      // the node was blocked at base_cas and never reached the merge. `pushurl` breaks
      // exactly the one operation this test is about.
      execFileSync('git', ['config', 'remote.origin.pushurl', join(root, 'does-not-exist.git')], { cwd: repo })
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true, meshId: mesh.id, nodeId: 'node-push-fail', inlineMesh: mesh,
      })
      expectAccepted(accepted, 'node-push-fail')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      // Merged locally, push failed → terminal blocked, retryable, NOT remote-converged.
      expect(result).toMatchObject({ success: false, code: 'push_failed', merged: true, mergedLocal: true, pushed: false, retryable: true })
      expect(result.finalBranchConvergenceState).toMatchObject({ status: 'merged_push_failed', merged: true, pushed: false, removed: false })
      // Cleanup was WITHHELD — the worktree node is still in the mesh, no cleanup stage ran.
      expect(mesh.nodes.some((node: any) => node.id === 'node-push-fail')).toBe(true)
      const stageNames = result.refineStages.map((e: any) => `${e.stage}:${e.status}`)
      expect(stageNames).toContain('push:failed')
      expect(stageNames.some((s: string) => s.startsWith('cleanup'))).toBe(false)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  // 2026-10-01 todo demo: main had 4 unpushed local commits and three branches
  // cut before them. The pin was always origin/main, so sync_base saw nothing to
  // rebase, base_cas refused the diverged merge as base_moved, and the automatic
  // retry re-pinned origin and failed the same way — nothing could land.
  it('lands a branch cut before unpushed local commits on the base (pins the local base)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-local-ahead-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      // A local-only commit on main after the branch was cut, touching another file.
      writeFileSync(join(repo, 'NOTES.md'), 'local only\n', 'utf-8')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'local checkpoint'], { cwd: repo })
      const localCheckpoint = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
      const mesh = createMesh(repo, worktree, 'node-local-ahead', undefined, true, { requireApprovalForPush: true })
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true, meshId: mesh.id, nodeId: 'node-local-ahead', inlineMesh: mesh,
      })
      expectAccepted(accepted, 'node-local-ahead')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      const result = (terminal.payload as any).result
      expect(result.code).not.toBe('base_moved')
      expect(result).toMatchObject({ mergedLocal: true })
      // main now has both the local checkpoint and the feature.
      execFileSync('git', ['merge-base', '--is-ancestor', localCheckpoint, 'HEAD'], { cwd: repo })
      expect(execFileSync('git', ['show', 'HEAD:packages/daemon-core/src/feature.ts'], { cwd: repo, encoding: 'utf8' })).toContain('feature = 1')
      const resolveRefs = result.refineStages.find((e: any) => e.stage === 'resolve_refs')
      expect(resolveRefs.detail?.pinnedLocalAhead ?? resolveRefs.pinnedLocalAhead).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  // ── DS1 approval path: merge lands locally, cleanup withheld (pending push) ──
  it('DS1: requireApprovalForPush leaves the merge on local base with cleanup withheld (merged_local_pending_push)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-approval-pending-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-approval', undefined, true, { requireApprovalForPush: true })
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true, meshId: mesh.id, nodeId: 'node-approval', inlineMesh: mesh,
      })
      expectAccepted(accepted, 'node-approval')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true, mergedLocal: true, pushed: false, pushReady: true })
      expect(result.finalBranchConvergenceState).toMatchObject({ status: 'merged_local_pending_push', merged: true, pushed: false, removed: false })
      // Merge landed on local base but worktree cleanup is withheld until push is approved.
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-approval')).toBe(true)
      const stageNames = result.refineStages.map((e: any) => `${e.stage}:${e.status}`)
      expect(stageNames.some((s: string) => s.startsWith('cleanup'))).toBe(false)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  // ── DS2: a diverged laggard is rebased in sync_base then merges cleanly ──────
  it('DS2: a DIVERGED laggard (ahead>0 AND behind>0) is rebased in sync_base (patch_equivalence_after_auto_rebase) and then merges; branch ancestry is linear', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-diverged-laggard-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      // Advance the BASE with a disjoint file AFTER the worktree branch was created, so the
      // branch is DIVERGED: it has its own commit (ahead) AND base has a commit it lacks
      // (behind). The old ancestor-only auto-rebase would have MISSED this (branch is not a
      // strict ancestor of base). Push so resolve_refs sees the advanced base.
      writeFileSync(join(repo, 'BASE_ADVANCE.md'), 'base advance\n', 'utf-8')
      execFileSync('git', ['add', 'BASE_ADVANCE.md'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'advance base disjointly'], { cwd: repo })
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo })
      const mesh = createMesh(repo, worktree, 'node-laggard')
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true, meshId: mesh.id, nodeId: 'node-laggard', inlineMesh: mesh,
      })
      expectAccepted(accepted, 'node-laggard')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true, pushed: true })
      // sync_base rebased the diverged laggard and recorded the ancestry-visible stage.
      const syncBase = result.refineStages.find((e: any) => e.stage === 'sync_base')
      expect(syncBase).toMatchObject({ status: 'passed', rebased: true, diverged: true })
      expect(result.refineStages.some((e: any) => e.stage === 'patch_equivalence_after_auto_rebase' && e.status === 'passed')).toBe(true)
      // Both the base advance and the feature change are present after convergence.
      expect(readFileSync(join(repo, 'BASE_ADVANCE.md'), 'utf-8')).toBe('base advance\n')
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  // ── DS3: post-push coordinator local catch-up ───────────────────────────────
  it('DS3: after auto-push, the local coordinator base checkout is fast-forwarded to the pushed commit (coordinator_catchup)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-coord-catchup-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-catchup')
      // This daemon IS the coordinator (its status id matches the source node's daemonId),
      // so requestCoordinatorLocalCatchup resolves the source node as the self-hosted
      // coordinator base and runs the guarded local fast-forward.
      const router = createRouter(undefined, undefined, 'daemon-source')

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true, meshId: mesh.id, nodeId: 'node-catchup', inlineMesh: mesh, coordinatorDaemonId: 'daemon-source',
      })
      expectAccepted(accepted, 'node-catchup')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: true, merged: true, pushed: true })
      // The coordinator base node is the source node (repoRoot === repo) hosted by this
      // daemon; refine ran the guarded local fast-forward. Since repoRoot IS the base it
      // just merged+pushed, the ff is a no-op (already_up_to_date) — the important assertion
      // is that the catch-up path RAN and produced a local_fast_forward summary.
      expect(result.coordinatorCatchup).toMatchObject({ mode: 'local_fast_forward' })
      // Base checkout is at the pushed commit (has the feature merge).
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\nfeature\n')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)
})

useSyntheticPublicPushPatterns()
