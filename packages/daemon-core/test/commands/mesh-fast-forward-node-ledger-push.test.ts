// Split part 3/3 (see mesh-fast-forward-node-fixture.ts): ledger noop checks, P2 submodule push visibility, round4 workspace public push.
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { git, configureUser, commitFile, createRemoteBackedRepo, pushRemoteCommit } from './mesh-fast-forward-node-fixture'

const recorded = vi.hoisted(() => ({ calls: [] as Array<{ meshId: string; kind: string; outcome: unknown }> }))
vi.mock('../../src/mesh/mesh-record.js', () => ({
  meshRecord: (meshId: string, kind: string, entry: { payload?: { outcome?: unknown } }) => {
    recorded.calls.push({ meshId, kind, outcome: entry?.payload?.outcome })
  },
}))

import * as publicGuard from '../../src/git/public-push-guard.mjs'
import { fastForwardMeshNode } from '../../src/mesh/mesh-fast-forward'

beforeEach(() => { recorded.calls.length = 0 })

describe('fast_forward_mesh_node ledger — noop checks are not events', () => {
  it('records NOTHING for an already-up-to-date check (63.8% of preview mesh.events rows were these)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-mesh-ff-noop-ledger-'))
    try {
      const { work } = createRemoteBackedRepo(root)
      const result: any = await fastForwardMeshNode({ workspace: work, execute: true, nodeId: 'n-even', meshId: 'mesh_noop', trigger: 'auto' } as any)
      expect(result.code).toBe('already_up_to_date')
      expect(recorded.calls).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  it('records NOTHING for a push-mode nothing_to_push check either', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-mesh-ff-noop-push-ledger-'))
    try {
      const { work } = createRemoteBackedRepo(root)
      const result: any = await fastForwardMeshNode({ workspace: work, mode: 'push', execute: true, nodeId: 'n-push', meshId: 'mesh_noop' } as any)
      expect(result.code).toBe('nothing_to_push')
      expect(recorded.calls).toEqual([])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)

  it('still records the events that ARE state changes or decisions (blocked / executed)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-mesh-ff-real-ledger-'))
    try {
      const { seed, work } = createRemoteBackedRepo(root)
      pushRemoteCommit(seed)
      writeFileSync(join(work, 'LOCAL.txt'), 'local\n', 'utf-8')
      const blocked: any = await fastForwardMeshNode({ workspace: work, execute: true, nodeId: 'n-dirty', meshId: 'mesh_real' } as any)
      expect(blocked.code).toBe('dirty_worktree')
      expect(recorded.calls).toEqual([{ meshId: 'mesh_real', kind: 'direct_fast_forward', outcome: 'blocked' }])
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)
})


describe('P2 submodule push visibility enforcement', () => {
  it.each(['known-public', 'unknown', 'throwing', 'private'])('%s destination: only proven-private submodules can be pushed', async (visibility) => {
    const root = mkdtempSync(join(tmpdir(), 'adhdev-ff-public-'))
    let classification: ReturnType<typeof vi.spyOn> | undefined
    try {
      const { work } = createRemoteBackedRepo(root)
      const child = createRemoteBackedRepo(join(root, 'child'))
      const sub = join(work, 'oss')
      git(work, ['-c', 'protocol.file.allow=always', 'submodule', 'add', child.origin, 'oss'])
      configureUser(sub)
      if (visibility === 'private') git(sub, ['config', 'remote.origin.adhdev-private', 'true'])
      const classify = publicGuard.pushDestinations
      if (visibility === 'known-public' || visibility === 'throwing') classification = vi.spyOn(publicGuard, 'pushDestinations').mockImplementation(async (repo, remote) => {
        if (repo === work) return classify(repo, remote)
        if (visibility === 'throwing') throw new Error('unreadable destination')
        return { urls: [child.origin], isPublic: true }
      })
      const before = git(child.origin, ['rev-parse', 'main'])
      commitFile(sub, 'LOCAL.md', 'submodule change\n', 'submodule change')
      git(work, ['add', '.'])
      git(work, ['commit', '-qm', 'root gitlink'])
      const rootPending = git(work, ['rev-list', 'origin/main..HEAD']).split('\n').filter(Boolean)
      const result = await fastForwardMeshNode({ workspace: work, approvedPublishShas: { oss: rootPending }, execute: true, mode: 'push', pushSubmodules: true, allowAutoPublishSubmoduleMainCommits: true })
      const entry = result.submodulePushes?.[0]
      expect(entry).toBeDefined()
      expect(entry).toMatchObject({ pushed: false, skipped: true, code: 'submodule_public_publish_requires_approval' })
      expect(git(child.origin, ['rev-parse', 'main'])).toBe(before)
    } finally {
      classification?.mockRestore()
      rmSync(root, { recursive: true, force: true })
    }
  }, 60000)
})

it('round4 P1-C: workspace public push refuses without exact approval, then scans approved commits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adhdev-ff-public-'))
  try {
    const { origin, work } = createRemoteBackedRepo(root)
    git(work, ['config', 'remote.origin.adhdev-private', 'false'])
    const before = git(origin, ['rev-parse', 'main'])
    git(work, ['config', 'user.name', 'Other'])
    git(work, ['config', 'user.email', 'other@example.com'])
    commitFile(work, 'new.txt', 'clean\n', 'new change')
    const tip = git(work, ['rev-parse', 'HEAD'])
    const denied = await fastForwardMeshNode({ workspace: work, mode: 'push', execute: true })
    expect(denied.success).toBe(false)
    expect(denied.operationError).toContain('publish_approval_required')
    expect(git(origin, ['rev-parse', 'main'])).toBe(before)
    mkdirSync(join(work, '.adhdev'), { recursive: true })
    writeFileSync(join(work, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FixtureHostZ'] }))
    git(work, ['add', '.adhdev'])
    git(work, ['commit', '-q', '-m', 'configure patterns'])
    const cfg = git(work, ['rev-parse', 'HEAD'])
    const scanned = await fastForwardMeshNode({ workspace: work, mode: 'push', execute: true, approvedPublishShas: [tip, cfg] })
    expect(scanned.success).toBe(false)
    // The exact approval is accepted, but the guard scan inside the approval
    // evaluator blocks the foreign identity before anything is pushed.
    expect(scanned.operationError).toContain('publish_approval_required')
    expect(scanned.publishApproval?.unapproved).toEqual([])
    expect(scanned.publishApproval?.extraApproved).toEqual([])
    expect(scanned.publishApproval?.commits).toContainEqual(expect.objectContaining({ sha: tip, approved: true, guardScan: 'blocked', guardDetails: expect.arrayContaining([expect.stringContaining('identity')]) }))
    expect(git(origin, ['rev-parse', 'main'])).toBe(before)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

it('round4 P1-C: exact mapped approval permits a clean public workspace push and extra SHAs refuse', async () => {
  const root = mkdtempSync(join(tmpdir(), 'adhdev-ff-approved-'))
  try {
    const { origin, work } = createRemoteBackedRepo(root)
    git(work, ['config', 'remote.origin.adhdev-private', 'false'])
    git(work, ['config', 'user.name', 'vilmire'])
    git(work, ['config', 'user.email', 'vilmire@users.noreply.github.com'])
    mkdirSync(join(root, '.adhdev'), { recursive: true })
    writeFileSync(join(root, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FixtureHostZ'] }))
    commitFile(work, 'new.txt', 'clean\n', 'clean public change')
    const tip = git(work, ['rev-parse', 'HEAD'])
    const extra = await fastForwardMeshNode({ workspace: work, mode: 'push', execute: true, approvedPublishShas: [tip, 'abcdef0'] })
    expect(extra.success).toBe(false)
    expect(extra.operationError).toContain('publish_approval_required')
    const approved = await fastForwardMeshNode({ workspace: work, mode: 'push', execute: true, approvedPublishShas: { oss: [tip] } })
    expect(approved.success, approved.operationError).toBe(true)
    expect(git(origin, ['rev-parse', 'main'])).toBe(tip)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

// Explicit committed identity policy (product default is none) so the
// foreign-identity control in the P1-C case still blocks.
useSyntheticPublicPushPatterns(undefined, { identity: { name: 'vilmire', email: 'vilmire@users.noreply.github.com' } })
