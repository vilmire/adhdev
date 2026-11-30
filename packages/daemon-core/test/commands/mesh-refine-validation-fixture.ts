// Shared fixture for the mesh-refine-validation*.test.ts suites. The original single
// 1,875-line file ran ~30 real-git refine E2E cases serially in ONE vitest worker (324s,
// the longest file in the daemon-core suite), so it was split by group into four files
// that run in parallel workers. Helpers moved here verbatim; no assertion changed.
import { bindPushDestination } from '../helpers/public-push-patterns'
import { expect, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { DaemonCommandRouter } from '../../src/commands/router'
import { readLocalRecords } from '../../src/mesh/mesh-local-records'

/**
 * Remove a temp repo, tolerating git's background writes.
 *
 * These tests init REAL git repos, and git may still be materialising
 * `.git/objects/pack/**` (gc, index-pack) when the test body returns. A plain
 * recursive rmSync then races it and throws ENOTEMPTY on the pack directory —
 * from a `finally`, which turns a passing test into a failure. Seen on CI as:
 *
 *   ENOTEMPTY: directory not empty, rmdir '/tmp/adhdev-refine-dryrun-XXX/repo/.git/objects/pack'
 *
 * `force: true` does not help: it suppresses ENOENT, not ENOTEMPTY. Node's
 * rmSync already retries internally on Windows only, so retry explicitly here.
 * Cleanup failure is never the thing under test — after the retries we give up
 * silently and leave the temp dir to the OS rather than fail an unrelated
 * assertion.
 */
export function rmTempRepo(root: string): void {
    for (let attempt = 0; attempt < 5; attempt += 1) {
        try {
            rmSync(root, { recursive: true, force: true })
            return
        } catch {
            // Busy-wait briefly: this is sync teardown, so there is no await to
            // yield with, and the window we are waiting out is milliseconds.
            const until = Date.now() + 50
            while (Date.now() < until) { /* spin */ }
        }
    }
}

export function createRouter(meshId?: string, messages?: string[], statusInstanceId?: string) {
  const coordinator = meshId && messages
    ? {
        // status: 'idle' so the reconcile loop will drain + inject queued events
        // (queue-only delivery: injectMeshSystemMessage no longer pushes directly).
        getState: () => ({ instanceId: 'coord-refine-test', status: 'idle', settings: { meshCoordinatorFor: meshId } }),
        onEvent: (_event: string, payload: any) => messages.push(payload?.input?.text || ''),
      }
    : null
  return new DaemonCommandRouter({
    commandHandler: { handle: async () => ({ success: false }) } as any,
    cliManager: {} as any,
    cdpManagers: new Map(),
    providerLoader: {} as any,
    instanceManager: {
      collectAllStates: () => [],
      listInstanceIds: () => [],
      getInstance: () => null,
      getByCategory: (category: string) => category === 'cli' && coordinator ? [coordinator] : [],
    } as any,
    detectedIdes: { value: [] },
    sessionRegistry: {} as any,
    // A real daemon ALWAYS has a session host control plane: both production
    // wirings (daemon-cloud adhdev-daemon.ts, daemon-standalone index.ts) await
    // ensureSessionHostReady() and then pass it unconditionally into
    // initDaemonComponents; it is only reset to null on shutdown. Omitting it
    // here modelled a state no live daemon can be in, and mesh_remove_node's
    // worktree default ('stop_and_delete') then hit the
    // 'Session host control unavailable' guard and aborted removal — turning
    // every refine E2E that expects a completed run into cleanup_failed.
    // Stub shape mirrors test/commands/mesh-session-cleanup.test.ts.
    sessionHostControl: {
      listSessions: vi.fn(async () => []),
      stopSession: vi.fn(async (sessionId: string) => ({ sessionId })),
      deleteSession: vi.fn(async (sessionId: string) => ({ sessionId, deleted: true })),
      getDiagnostics: vi.fn(async () => ({})),
      resumeSession: vi.fn(async (sessionId: string) => ({ sessionId })),
      restartSession: vi.fn(async (sessionId: string) => ({ sessionId })),
      sendSignal: vi.fn(async (sessionId: string) => ({ sessionId })),
      forceDetachClient: vi.fn(async (sessionId: string) => ({ sessionId })),
      pruneDuplicateSessions: vi.fn(async () => ({ prunedSessionIds: [] })),
      acquireWrite: vi.fn(async () => ({ sessionId: 'session-write' })),
      releaseWrite: vi.fn(async () => ({ sessionId: 'session-release' })),
    } as any,
    packageName: 'adhdev',
    statusVersion: '0.9.76',
    // DS3: identify this daemon so requestCoordinatorLocalCatchup can resolve the
    // coordinator base node as self-hosted and run the guarded local fast-forward.
    ...(statusInstanceId ? { statusInstanceId } : {}),
  })
}

export function initGitRepo(repo: string) {
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  // The Refinery's integration-range scan enforces the owner identity on EVERY
  // publication, private root included (240188a5d / 74da80102), so the root
  // fixture commits — and the worktree/merge commits that share this config —
  // carry the required vilmire noreply identity.
  execFileSync('git', ['config', 'user.email', 'vilmire@users.noreply.github.com'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'vilmire'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'base\n', 'utf-8')
  writeFileSync(join(repo, 'package.json'), JSON.stringify({
    scripts: {
      test: 'node validation.js',
      typecheck: 'node typecheck.js',
    },
  }, null, 2), 'utf-8')
  writeFileSync(join(repo, 'validation.js'), 'process.exit(0)\n', 'utf-8')
  writeFileSync(join(repo, 'typecheck.js'), 'process.exit(0)\n', 'utf-8')
  execFileSync('git', ['add', '.'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo })
  // DS1/DS2: give the root repo a real `origin` remote so the auto-push path
  // (merge → push → cleanup) and the base-movement CAS (fetch origin/<base>) have a
  // real remote to talk to. Without it, the DS1 push fails and short-circuits before
  // cleanup. A bare sibling repo mirrors production (Refinery always pushes to origin).
  const originBare = `${repo}-origin.git`
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', originBare])
  execFileSync('git', ['--git-dir=' + originBare, 'config', 'remote.origin.url', 'https://github.com/vilmire/adhdev-cloud.git'])
  execFileSync('git', ['remote', 'add', 'origin', originBare], { cwd: repo })
  execFileSync('git', ['config', 'remote.origin.adhdev-private', 'true'], { cwd: repo })
  execFileSync('git', ['push', '-q', '-u', 'origin', 'main'], { cwd: repo })
  // The fixture root is the PRIVATE root repository (github.com/vilmire/adhdev-cloud):
  // only an exact canonical private push URL proves privacy (the local
  // adhdev-private marker cannot). Binding it to the public oss URL made every
  // auto-push test hit publish_approval_required. Tests that exercise a public
  // root rebind explicitly.
  bindPushDestination(repo, originBare, 'root')
}

export function initSubmoduleOrigin(repo: string) {
  mkdirSync(repo, { recursive: true })
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repo })
  writeFileSync(join(repo, 'README.md'), 'submodule base\n', 'utf-8')
  execFileSync('git', ['add', 'README.md'], { cwd: repo })
  execFileSync('git', ['commit', '-q', '-m', 'submodule init'], { cwd: repo })
}

export function addSubmodule(repo: string, submoduleOrigin: string, path = 'oss') {
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', submoduleOrigin, path], { cwd: repo })
  execFileSync('git', ['config', 'remote.origin.adhdev-private', 'true'], { cwd: join(repo, path) })
  execFileSync('git', ['commit', '-q', '-m', `add ${path} submodule`], { cwd: repo })
}

export function createMesh(repo: string, worktree: string, nodeId = 'node-worktree', commands: any = {
  test: [{ command: 'npm run test', sourcePath: 'package.json', confidence: 'high' }],
  typecheck: [{ command: 'npm run typecheck', sourcePath: 'package.json', confidence: 'high' }],
}, includeRefineConfig = true, opts: { requireApprovalForPush?: boolean } = {}) {
  const refineCommands = ['typecheck', 'test', 'lint', 'build'].flatMap((category: any) => {
    const entries = commands[category]
    return Array.isArray(entries) ? entries.map((entry: any) => ({ command: entry.command, category })) : []
  })
  // DS1: the auto-push path (merge → push → cleanup) needs requireApprovalForPush=false.
  // Default the test mesh to auto-push so the convergence tests exercise the full path;
  // the origin remote from initGitRepo makes the push succeed. Tests that specifically
  // exercise the approval-gated path pass { requireApprovalForPush: true }.
  const requireApprovalForPush = opts.requireApprovalForPush === true
  const basePolicy: Record<string, unknown> = { requireApprovalForPush }
  return {
    id: `mesh-${nodeId}`,
    name: 'Validation Mesh',
    repoIdentity: 'example/repo',
    defaultBranch: 'main',
    policy: includeRefineConfig
      ? { ...basePolicy, refineConfig: { version: 1, validation: { required: true, commands: refineCommands } } }
      : basePolicy,
    coordinator: {},
    projectContext: {
      version: 1,
      generatedAt: new Date().toISOString(),
      sources: [],
      repo: { identity: 'example/repo', defaultBranch: 'main', currentBranches: ['main', 'feat/refine'] },
      layout: { packageManager: 'npm', workspaceFiles: ['package.json'], packageRoots: [repo], likelyEntryPoints: [] },
      commands,
      instructions: { files: [], summary: '' },
      conventions: { pathHints: [], validationNotes: [], riskyAreas: [] },
    },
    nodes: [
      { id: 'node-source', workspace: repo, repoRoot: repo, daemonId: 'daemon-source', userOverrides: {}, policy: {} },
      { id: nodeId, workspace: worktree, repoRoot: worktree, daemonId: 'daemon-source', userOverrides: {}, policy: {}, isLocalWorktree: true, worktreeBranch: 'feat/refine', clonedFromNodeId: 'node-source' },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
}

export function createWorktreeWithCommit(root: string, repo: string) {
  const worktree = join(root, '.adhdev-worktrees', 'Validation Mesh', 'feat-refine')
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat/refine', worktree], { cwd: repo })
  // DOCS-ROOT: change a daemon-runtime package file (not just README) so the branch
  // is code-affecting (changeArea 'daemon') and the validation gate actually runs its
  // commands. A README-only branch is now classified docs-only ('none'), which skips
  // all un-scoped code validation — these tests exercise validation, so they need a
  // code change. mkdirSync recursively creates packages/daemon-core/src.
  mkdirSync(join(worktree, 'packages', 'daemon-core', 'src'), { recursive: true })
  writeFileSync(join(worktree, 'packages', 'daemon-core', 'src', 'feature.ts'), 'export const feature = 1\n', 'utf-8')
  writeFileSync(join(worktree, 'README.md'), 'base\nfeature\n', 'utf-8')
  execFileSync('git', ['add', '.'], { cwd: worktree })
  execFileSync('git', ['commit', '-q', '-m', 'feature change'], { cwd: worktree })
  return worktree
}

export function withConfigDir(root: string) {
  process.env.ADHDEV_CONFIG_DIR = join(root, '.adhdev')
}

export function expectAccepted(result: any, nodeId: string) {
  expect(result).toMatchObject({
    success: true,
    async: true,
    status: 'accepted',
    targetNodeId: nodeId,
  })
  expect(result.jobId).toMatch(/^refine_/)
  expect(result.interactionId).toMatch(/^ix_/)
  expect(result.startedAt).toMatch(/T/)
}

export function createMeshEventComponents(meshId: string, messages: string[], coordinatorCount = 1) {
  const coordinators = Array.from({ length: coordinatorCount }, (_, idx) => ({
    // status: 'idle' so the reconcile loop drains + injects queued events into them
    // (queue-only delivery — injectMeshSystemMessage no longer pushes directly).
    getState: () => ({ instanceId: `coord-${idx}`, status: 'idle', settings: { meshCoordinatorFor: meshId } }),
    onEvent: (_event: string, payload: any) => messages.push(payload?.input?.text || ''),
  }))
  return {
    cliManager: { adapters: new Map(), handleCliCommand: async () => ({ success: true }) },
    instanceManager: { getByCategory: () => coordinators },
  } as any
}

export async function waitForRefineLedger(meshId: string, jobId: string, timeoutMs = 60000): Promise<any> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const entries = readLocalRecords(meshId)
    const terminal = entries.find(entry =>
      (entry.kind === 'task_completed' || entry.kind === 'task_failed')
      && (entry.payload as any)?.refineJob?.jobId === jobId
    )
    if (terminal) return terminal
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error(`Timed out waiting for refine job ${jobId}`)
}
