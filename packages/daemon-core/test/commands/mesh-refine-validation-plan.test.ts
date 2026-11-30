// Split from the original mesh-refine-validation.test.ts (see mesh-refine-validation-fixture.ts): config/command guards, dry-run plans, M2-2 bootstrap staleness and P1-5 root public publishing.
import { useSyntheticPublicPushPatterns, bindPushDestination } from '../helpers/public-push-patterns'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// Fixture first: keeps the original file's module load order (router before pending-notices).
import { rmTempRepo, createRouter, initGitRepo, createMesh, createWorktreeWithCommit, withConfigDir, expectAccepted, waitForRefineLedger } from './mesh-refine-validation-fixture'
import { computeStaleInputsDigest } from '../../src/mesh/worktree-bootstrap-config'

describe('refine_mesh_node validation gate', () => {
  beforeAll(() => {
    vi.setConfig({ testTimeout: 90000 })
  })

  it('records config/command guard failures asynchronously without running unsafe commands', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-validation-injection-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const pwned = join(worktree, 'pwned')
      const mesh = createMesh(repo, worktree, 'node-injection', {
        test: [{ command: `npm run test && touch ${pwned}`, sourcePath: 'package.json', confidence: 'high' }],
      })
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-injection',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-injection')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_failed')
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: false, code: 'validation_unavailable', convergenceStatus: 'blocked_review' })
      expect(result.validationSummary.status).toBe('skipped')
      expect(result.validationSummary.rejectedCommands[0].reason).toMatch(/not allowlisted|unsafe/i)
      expect(existsSync(pwned)).toBe(false)
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-injection')).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('does not execute heuristic package scripts when repo mesh/refine config is missing', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-validation-no-config-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      writeFileSync(join(repo, 'validation.js'), 'console.error("heuristic should not run")\nprocess.exit(9)\n', 'utf-8')
      execFileSync('git', ['add', 'validation.js'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'make heuristic fail'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-no-config', {
        test: [{ command: 'npm run test', sourcePath: 'package.json', confidence: 'high' }],
      }, false)
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', {
        execute: true,
        meshId: mesh.id,
        nodeId: 'node-no-config',
        inlineMesh: mesh,
      })

      expectAccepted(accepted, 'node-no-config')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: false, code: 'validation_unavailable', convergenceStatus: 'blocked_review' })
      expect(result.validationSummary.status).toBe('skipped')
      expect(result.validationSummary.commandsRun).toEqual([])
      expect(result.validationSummary.skippedReason).toContain('No repo mesh/refine config found')
      expect(result.validationSummary.suggestedConfig.validation.commands[0]).toMatchObject({ command: 'npm run test', category: 'test' })
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')
      expect(mesh.nodes.some((node: any) => node.id === 'node-no-config')).toBe(true)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('returns a dry-run refine plan with config source and heuristic suggestions', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-plan-'))
    const repo = join(root, 'repo')
    try {
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-plan')
      const router = createRouter()

      const result: any = await router.execute('plan_mesh_refine_node', {
        meshId: mesh.id,
        nodeId: 'node-plan',
        inlineMesh: mesh,
      })

      expect(result).toMatchObject({ success: true, dryRun: true, mergeWillRun: false, cleanupWillRun: false })
      expect(result.validationPlan.source).toBe('mesh.policy.refineConfig')
      expect(result.validationPlan.sourceType).toBe('mesh_policy')
      expect(result.validationPlan.commands.map((entry: any) => entry.displayCommand)).toEqual(['npm run typecheck', 'npm run test'])
      expect(result.validationPlan.note).toContain('heuristics are suggestions only')
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')
    } finally {
      rmTempRepo(root)
    }
    // 90s like the other real-git cases here: these init real repos and run
    // an async refine job, and the beforeAll vi.setConfig does not reliably
    // reach already-collected tests (see the delivery test above).
  }, 90000)

  it('refine_mesh_node defaults to a synchronous dry-run plan (no merge) unless execute=true', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-dryrun-'))
    const repo = join(root, 'repo')
    try {
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-dryrun')
      const router = createRouter()

      // No execute / no dry_run → dry-run by default: plan only, NOT async, no merge.
      const planned: any = await router.execute('refine_mesh_node', {
        meshId: mesh.id,
        nodeId: 'node-dryrun',
        inlineMesh: mesh,
      })
      expect(planned).toMatchObject({ success: true, dryRun: true, mergeWillRun: false, cleanupWillRun: false })
      expect(planned.async).not.toBe(true)
      expect(planned.validationPlan).toBeDefined()
      // The worktree node must NOT have been merged/removed by a dry-run.
      expect(mesh.nodes.some((node: any) => node.id === 'node-dryrun')).toBe(true)
      expect(readFileSync(join(repo, 'README.md'), 'utf-8')).toBe('base\n')

      // Explicit dry_run:true (without execute) is also a plan-only response.
      const explicitDry: any = await router.execute('refine_mesh_node', {
        meshId: mesh.id,
        nodeId: 'node-dryrun',
        dryRun: true,
        inlineMesh: mesh,
      })
      expect(explicitDry).toMatchObject({ success: true, dryRun: true, mergeWillRun: false })
      expect(explicitDry.async).not.toBe(true)

      // execute:true opts into the async refine job (mirrors batch_refine_mesh_nodes).
      const executed: any = await router.execute('refine_mesh_node', {
        meshId: mesh.id,
        nodeId: 'node-dryrun',
        execute: true,
        inlineMesh: mesh,
      })
      expect(executed).toMatchObject({ success: true, async: true, status: 'accepted' })

      // `accepted` means the job was QUEUED, not finished — it goes on running
      // git in this temp repo after the assertion. Returning here would drop
      // into the `finally` while git is still writing .git/objects/pack, and
      // the recursive remove then races it:
      //
      //   ENOTEMPTY: directory not empty, rmdir '.../repo/.git/objects/pack'
      //
      // which fails a test whose assertions all passed. Every other async case
      // in this file already waits for the terminal ledger entry; this one did
      // not, because it is "about" the dry-run defaults and the execute:true
      // call is only there to contrast with them. Wait for it anyway — owning
      // the process we started is what makes the cleanup safe.
      await waitForRefineLedger(mesh.id, executed.jobId)
    } finally {
      rmTempRepo(root)
    }
    // 90s like the other real-git cases here: these init real repos and run
    // an async refine job, and the beforeAll vi.setConfig does not reliably
    // reach already-collected tests (see the delivery test above).
  }, 90000)

  it('M2-2: refine skips bootstrap when worktree_bootstrap is ready with unchanged staleInputs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-m2-cached-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      mkdirSync(join(repo, '.adhdev'), { recursive: true })
      writeFileSync(join(repo, 'bootstrap-marker.js'), "require('fs').writeFileSync(require('path').join('..', 'bootstrap-marker-ran'), 'ran')\n", 'utf-8')
      writeFileSync(join(repo, '.adhdev', 'worktree_bootstrap.json'), JSON.stringify({
        version: 1, required: true, staleInputs: ['package.json'],
        commands: [{ command: 'node bootstrap-marker.js' }],
      }), 'utf-8')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'add bootstrap config'], { cwd: repo })
      // Publish the base config commit: an unpushed local-ahead base cannot be the
      // pinned integration base of the push (the destination must equal it), so the
      // first attempt would fail push_failed and the automatic retry — not this
      // attempt — would produce the terminal result under test.
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-m2-cached')
      const node: any = mesh.nodes.find((n: any) => n.id === 'node-m2-cached')
      node.worktreeBootstrap = {
        status: 'ready', required: true, staleInputs: ['package.json'],
        staleInputsDigest: computeStaleInputsDigest(worktree, ['package.json']),
      }
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-m2-cached', inlineMesh: mesh, execute: true })
      expectAccepted(accepted, 'node-m2-cached')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result.validationSummary.bootstrap).toMatchObject({ stage: 'cached', status: 'ready', skipped: true })
      // Bootstrap was NOT re-run: the marker script never executed.
      expect(existsSync(join(worktree, '..', 'bootstrap-marker-ran'))).toBe(false)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('M2-2: refine reruns bootstrap when a staleInputs digest changed (base merge scenario)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-m2-stale-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      mkdirSync(join(repo, '.adhdev'), { recursive: true })
      writeFileSync(join(repo, 'bootstrap-marker.js'), "require('fs').writeFileSync(require('path').join('..', 'bootstrap-marker-ran'), 'ran')\n", 'utf-8')
      writeFileSync(join(repo, '.adhdev', 'worktree_bootstrap.json'), JSON.stringify({
        version: 1, required: true, staleInputs: ['package.json'],
        commands: [{ command: 'node bootstrap-marker.js' }],
      }), 'utf-8')
      execFileSync('git', ['add', '.'], { cwd: repo })
      execFileSync('git', ['commit', '-q', '-m', 'add bootstrap config'], { cwd: repo })
      // Publish the base config commit: an unpushed local-ahead base cannot be the
      // pinned integration base of the push (the destination must equal it), so the
      // first attempt would fail push_failed and the automatic retry — not this
      // attempt — would produce the terminal result under test.
      execFileSync('git', ['push', '-q', 'origin', 'main'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-m2-stale')
      const node: any = mesh.nodes.find((n: any) => n.id === 'node-m2-stale')
      // Persisted digest recorded against an older package.json — a base merge changed it since.
      node.worktreeBootstrap = {
        status: 'ready', required: true, staleInputs: ['package.json'],
        staleInputsDigest: { 'package.json': 'stale-digest-from-before-base-merge' },
      }
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-m2-stale', inlineMesh: mesh, execute: true })
      expectAccepted(accepted, 'node-m2-stale')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result.validationSummary.bootstrap.stage).toBe('ran')
      expect(result.validationSummary.bootstrap.status).toBe('ready')
      expect(result.validationSummary.bootstrap.staleReason).toContain('digest_mismatch')
      // Bootstrap actually re-ran.
      expect(existsSync(join(worktree, '..', 'bootstrap-marker-ran'))).toBe(true)
      // The re-run state was persisted back onto the node with a fresh digest.
      expect(node.worktreeBootstrap.status).toBe('ready')
      expect(node.worktreeBootstrap.staleInputsDigest['package.json']).not.toBe('stale-digest-from-before-base-merge')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)

  it('M2-2: legacy bootstrapCommands-only repos keep working and surface a deprecation warning', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-m2-legacy-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-m2-legacy')
      ;(mesh.policy.refineConfig.validation as any).bootstrapCommands = [
        { command: 'node', args: ['-e', 'require("fs").mkdirSync("node_modules", { recursive: true })'], category: 'custom' },
      ]
      const router = createRouter()

      const accepted: any = await router.execute('refine_mesh_node', { meshId: mesh.id, nodeId: 'node-m2-legacy', inlineMesh: mesh, execute: true })
      expectAccepted(accepted, 'node-m2-legacy')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      expect(terminal.kind).toBe('task_completed')
      const result = (terminal.payload as any).result
      expect(result.validationSummary.bootstrap.stage).toBe('legacy')
      expect(result.validationSummary.bootstrapCommandsRun).toHaveLength(1)
      expect(result.validationSummary.deprecationWarnings[0]).toContain('deprecated')
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)
})



describe('P1-5 root public publishing', () => {
  it('refuses the root push without per-commit approval even when auto-push is enabled', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-refine-public-root-'))
    const repo = join(root, 'repo')
    const previousConfigDir = process.env.ADHDEV_CONFIG_DIR
    try {
      withConfigDir(root)
      initGitRepo(repo)
      mkdirSync(join(repo, '.adhdev'), { recursive: true })
      writeFileSync(join(repo, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FixtureHostZ'] }))
      execFileSync('git', ['add', '.adhdev'], { cwd: repo })
      execFileSync('git', ['commit', '-qm', 'configure patterns'], { cwd: repo })
      execFileSync('git', ['push', 'origin', 'main'], { cwd: repo })
      execFileSync('git', ['config', '--unset', 'remote.origin.adhdev-private'], { cwd: repo })
      // This test is about a PUBLIC root destination: bind the push URL to the public oss repository.
      bindPushDestination(repo, `${repo}-origin.git`, 'oss')
      const remoteBefore = execFileSync('git', ['rev-parse', 'origin/main'], { cwd: repo, encoding: 'utf8' }).trim()
      execFileSync('git', ['config', 'user.name', 'vilmire'], { cwd: repo })
      execFileSync('git', ['config', 'user.email', 'vilmire@users.noreply.github.com'], { cwd: repo })
      const worktree = createWorktreeWithCommit(root, repo)
      const mesh = createMesh(repo, worktree, 'node-public-root')
      const router = createRouter()
      const accepted: any = await router.execute('refine_mesh_node', { execute: true, meshId: mesh.id, nodeId: 'node-public-root', inlineMesh: mesh })
      expectAccepted(accepted, 'node-public-root')
      const terminal = await waitForRefineLedger(mesh.id, accepted.jobId)
      const result = (terminal.payload as any).result
      expect(result).toMatchObject({ success: false, code: 'publish_approval_required', pushed: false })
      expect(result.publishApprovalRequired[0].commits.length).toBeGreaterThan(0)
      expect(execFileSync('git', ['--git-dir=' + repo + '-origin.git', 'rev-parse', 'main'], { encoding: 'utf8' }).trim()).toBe(remoteBefore)
      expect(mesh.nodes.some((node: any) => node.id === 'node-public-root')).toBe(true)
      expect(result.refineStages.some((stage: any) => stage.stage === 'cleanup')).toBe(false)
      const approvedPublishShas = result.publishApprovalRequired[0].commits.map((commit: any) => commit.sha)
      expect(result.publishApprovalRequired[0].commits.every((commit: any) => commit.guardScan === 'clean')).toBe(true)
      const retry: any = await router.execute('refine_mesh_node', { execute: true, meshId: mesh.id, nodeId: 'node-public-root', inlineMesh: mesh, approvedPublishShas })
      expectAccepted(retry, 'node-public-root')
      const published = (await waitForRefineLedger(mesh.id, retry.jobId)).payload.result as any
      expect(published).toMatchObject({ success: true, pushed: true })
      expect(execFileSync('git', ['--git-dir=' + repo + '-origin.git', 'rev-parse', 'main'], { encoding: 'utf8' }).trim()).not.toBe(remoteBefore)
    } finally {
      if (previousConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR
      else process.env.ADHDEV_CONFIG_DIR = previousConfigDir
      rmTempRepo(root)
    }
  }, 90000)
})

useSyntheticPublicPushPatterns()
