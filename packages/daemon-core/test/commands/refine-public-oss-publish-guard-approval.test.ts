// Split from the original refine-public-oss-publish-guard.test.ts (see refine-public-oss-publish-guard-fixture.ts): per-commit approval owner rule + round4 shared assertion / pattern / per-repo approval cases.
import { useSyntheticPublicPushPatterns, bindPushDestination } from '../helpers/public-push-patterns'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluatePublicPublishApproval } from '../../src/mesh/mesh-refine-gitlink-utils'
import { runMeshRefineSubmoduleReachabilityGate } from '../../src/commands/router'
import { GOOD, BAD, AUTO_PUBLISH_ON, approved, cleanups, expectGuardBlockedBeforePush, git, fixture } from './refine-public-oss-publish-guard-fixture'

afterEach(() => {
  while (cleanups.length) {
    try { rmSync(cleanups.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('★owner rule: the Refinery never publishes to a PUBLIC remote without per-commit approval', () => {
  function publicFixtureWithTwoCommits() {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'one\n' })
    const first = f.localOnly
    writeFileSync(join(f.sub, 'second.txt'), 'two\n')
    git(f.sub, ['add', 'second.txt'], GOOD)
    git(f.sub, ['commit', '-q', '-m', 'second local commit'], GOOD)
    const second = git(f.sub, ['rev-parse', 'HEAD'], GOOD)
    git(f.base, ['add', 'sub'], GOOD)
    git(f.base, ['commit', '-q', '-m', 'gitlink -> second'], GOOD)
    return { ...f, first, second, mergedTree: git(f.base, ['rev-parse', 'HEAD^{tree}'], GOOD) }
  }

  it('no approval → blocked BEFORE pushing, with every would-be-public commit listed', async () => {
    const f = publicFixtureWithTwoCommits()
    const before = f.originMain()
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, AUTO_PUBLISH_ON)
    const [entry] = gate.unreachable
    expect(gate.status).toBe('failed')
    expect(entry.autoPublishAttempted).toBe(false)
    expect(entry.autoPublishSkippedReason).toContain('publish_approval_required')
    expect(entry.publishApproval?.commits.map(c => c.sha)).toEqual([f.first, f.second])
    expect(entry.publishApproval?.commits[1]).toMatchObject({ subject: 'second local commit', author: 'vilmire <vilmire@users.noreply.github.com>', committer: 'vilmire <vilmire@users.noreply.github.com>', guardScan: 'clean', approved: false })
    expect(f.originMain()).toEqual(before)
  })

  it('the exact approved set (abbreviated SHAs allowed) → published and verified', async () => {
    const f = publicFixtureWithTwoCommits()
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, { ...AUTO_PUBLISH_ON, approvedPublishShas: [f.first.slice(0, 10), f.second] })
    expect(gate.status).toBe('passed')
    expect(f.originMain()).toContain(f.second)
  })

  it('an approved set that misses one commit → blocked, nothing pushed', async () => {
    const f = publicFixtureWithTwoCommits()
    const before = f.originMain()
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, { ...AUTO_PUBLISH_ON, approvedPublishShas: [f.second] })
    const [entry] = gate.unreachable
    expect(gate.status).toBe('failed')
    expect(entry.publishApproval?.unapproved).toEqual([f.first])
    expect(f.originMain()).toEqual(before)
  })

  it('an approved set with an EXTRA sha (stale/wrong approval) → blocked, nothing pushed', async () => {
    const f = publicFixtureWithTwoCommits()
    const before = f.originMain()
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, { ...AUTO_PUBLISH_ON, approvedPublishShas: [f.first, f.second, 'deadbeefdeadbeef'] })
    const [entry] = gate.unreachable
    expect(gate.status).toBe('failed')
    expect(entry.publishApproval?.invalidApproved).toEqual(['deadbeefdeadbeef'])
    expect(f.originMain()).toEqual(before)
  })

  it('a guard-blocked commit is reported as blocked in the approval request', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: BAD, content: 'clean\n' })
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, AUTO_PUBLISH_ON)
    expect(gate.unreachable[0].publishApproval?.commits[0].guardScan).toBe('blocked')
    expect(f.originMain()).not.toContain(f.localOnly)
  })

  it('a local private marker still requires exact public approval', async () => {
    const f = fixture({ originSubpath: 'someone/private-repo', id: GOOD, content: 'clean\n' })
    git(f.sub, ['config', 'remote.origin.adhdev-private', 'true'])
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, AUTO_PUBLISH_ON)
    expect(gate.status).toBe('failed')
    expect(gate.unreachable[0].publishApproval).toBeDefined()
    expect(f.originMain()).not.toContain(f.localOnly)
  })
})

it('P1-5: the shared root publication assertion still runs the identity guard after approval', async () => {
  const { assertRefineryPublishApproved } = await import('../../src/mesh/mesh-refine-gitlink-utils')
  const f = fixture({ originSubpath: 'vilmire/adhdev', id: BAD, content: 'clean\n' })
  const refusal = await assertRefineryPublishApproved(f.sub, f.localOnly, 'main', [f.localOnly]).then(() => undefined, (e: any) => e)
  expect(refusal?.message).toContain('publish_approval_required')
  expect(refusal?.approval?.unapproved).toEqual([])
  expect(refusal?.approval?.commits).toEqual([expect.objectContaining({ sha: f.localOnly, guardScan: 'blocked', guardDetails: expect.arrayContaining([expect.stringContaining('identity')]) })])
  expect(f.originMain()).not.toContain(f.localOnly)
})

it('round4 P2-A: missing private pattern config refuses an approved public publish', async () => {
  const f = fixture({ originSubpath: 'public', id: GOOD, content: 'clean\n' })
  const privateRoot = process.env.ADHDEV_PRIVATE_ROOT!
  const policy = join(privateRoot, '.adhdev/public-push-patterns.json')
  const { readFileSync } = await import('node:fs')
  const saved = readFileSync(policy)
  try {
    git(privateRoot, ['rm', '-q', '.adhdev/public-push-patterns.json'], GOOD)
    git(privateRoot, ['commit', '-qm', 'Remove synthetic policy'], GOOD)
    const request = await evaluatePublicPublishApproval(f.sub, f.localOnly, 'main', [f.localOnly])
    expect(request).toBeDefined()
    expect(request?.commits.some(c => c.guardScan === 'error')).toBe(true)
  } finally {
    mkdirSync(join(privateRoot, '.adhdev'), { recursive: true })
    writeFileSync(policy, saved)
    git(privateRoot, ['add', '.adhdev'], GOOD)
    git(privateRoot, ['commit', '-qm', 'Restore synthetic policy'], GOOD)
  }
})

it('round4 P2-A: configured fleet patterns reach the in-process scanner', async () => {
  const f = fixture({ originSubpath: 'public', id: GOOD, content: 'connect FleetFixtureZ\n' })
  mkdirSync(join(f.base, '.adhdev'), { recursive: true })
  writeFileSync(join(f.base, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FleetFixtureZ'] }))
  mkdirSync(join(f.sub, '.adhdev'), { recursive: true })
  writeFileSync(join(f.sub, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['other'], knownHosts: ['OtherHostZ'] }))
  const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, approved(f))
  expect(gate.status).toBe('failed')
  expectGuardBlockedBeforePush(gate.unreachable[0], 'personal path')
  expect(f.originMain()).not.toContain(f.localOnly)
})

it('round4 P2-B: per-repo approvals permit two public repos; a flat array refuses both before push', async () => {
  const f = fixture({ originSubpath: 'public', id: GOOD, content: 'first\n' })
  mkdirSync(join(f.base, '.adhdev'), { recursive: true })
  writeFileSync(join(f.base, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FleetFixtureZ'] }))
  git(f.base, ['config', 'remote.origin.url', 'https://github.com/vilmire/adhdev-cloud'])
  const other = fixture({ originSubpath: 'other', id: GOOD, content: 'second\n' })
  git(f.base, ['submodule', 'add', '-q', other.origin, 'second'], GOOD)
  const second = join(f.base, 'second')
  git(second, ['config', 'remote.origin.adhdev-private', 'false'])
  bindPushDestination(second, other.origin, 'adhdev-providers')
  git(second, ['fetch', other.sub, other.localOnly])
  git(second, ['checkout', '--detach', other.localOnly])
  git(f.base, ['add', 'second'], GOOD)
  git(f.base, ['commit', '-q', '-m', 'second pointer'], GOOD)
  const tree = git(f.base, ['rev-parse', 'HEAD^{tree}'])
  const flat = await runMeshRefineSubmoduleReachabilityGate(f.base, tree, { ...AUTO_PUBLISH_ON, approvedPublishShas: [f.localOnly] })
  expect(flat.status).toBe('failed')
  expect(f.originMain()).not.toContain(f.localOnly)
  const mapped = await runMeshRefineSubmoduleReachabilityGate(f.base, tree, { ...AUTO_PUBLISH_ON, approvedPublishShas: { oss: [f.localOnly], 'adhdev-providers': [other.localOnly] } })
  expect(mapped.status).toBe('passed')
  expect(f.originMain()).toContain(f.localOnly)
  expect(other.originMain()).toContain(other.localOnly)
// Builds two public fixture repos plus a superproject with real git (13 s alone); under a
// full-suite load it exceeded the 30 s default, so it gets an explicit budget.
}, 60_000)

// Identity enforcement is an explicit committed policy, not a product default: declare it for these fixtures.
useSyntheticPublicPushPatterns(undefined, { identity: GOOD })
