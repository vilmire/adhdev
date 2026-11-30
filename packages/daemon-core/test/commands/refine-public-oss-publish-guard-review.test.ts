// Split from the original refine-public-oss-publish-guard.test.ts (see refine-public-oss-publish-guard-fixture.ts): review approval regressions (P1-1..P1-4).
import { useSyntheticPublicPushPatterns, bindPushDestination } from '../helpers/public-push-patterns'
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { evaluatePublicPublishApproval } from '../../src/mesh/mesh-refine-gitlink-utils'
import { runMeshRefineSubmoduleReachabilityGate } from '../../src/commands/router'
import { GOOD, BAD, AUTO_PUBLISH_ON, approved, cleanups, expectGuardBlockedBeforePush, git, fixture } from './refine-public-oss-publish-guard-fixture'

afterEach(() => {
  while (cleanups.length) {
    try { rmSync(cleanups.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('review approval regressions', () => {
  function rawCommit(sub: string, parents: string[], message: string) {
    return [`tree ${git(sub, ['rev-parse', 'HEAD^{tree}'])}`, ...parents.map(p => `parent ${p}`),
      `author ${GOOD.name} <${GOOD.email}> 1700000000 +0000`, `committer ${GOOD.name} <${GOOD.email}> 1700000000 +0000`, '', message, ''].join('\n')
  }
  function store(sub: string, raw: string) {
    return execFileSync('git', ['hash-object', '-w', '-t', 'commit', '--stdin'], { cwd: sub, input: raw, encoding: 'utf8' }).trim()
  }
  it('P1-1: a colliding seven-hex approval cannot approve two pending commits', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'clean\n' })
    const seen = new Map<string, string>()
    let a = '', b = '', prefix = ''
    const template = rawCommit(f.sub, [f.localOnly], 'nonce ')
    for (let i = 0; i < 200000; i++) {
      const raw = template + i
      const sha = createHash('sha1').update(`commit ${Buffer.byteLength(raw)}\0`).update(raw).digest('hex')
      prefix = sha.slice(0, 7)
      if (seen.has(prefix)) { a = store(f.sub, seen.get(prefix)!); b = store(f.sub, raw); break }
      seen.set(prefix, raw)
    }
    expect(a).not.toBe('')
    const merge = store(f.sub, rawCommit(f.sub, [a, b], 'merge collision'))
    const request = await evaluatePublicPublishApproval(f.sub, merge, 'main', [f.localOnly, prefix, merge])
    expect(request).toBeDefined()
    expect(request!.unapproved).toEqual(expect.arrayContaining([a, b]))
    expect((await evaluatePublicPublishApproval(f.sub, a, 'main', [f.localOnly, prefix]))?.unapproved).toContain(a)
  })
  it.each(['replace', 'graft'])('P1-2: %s cannot hide an unapproved ancestor', async (mode) => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'first\n' })
    const origin = git(f.sub, ['rev-parse', 'origin/main'])
    const tip = store(f.sub, rawCommit(f.sub, [f.localOnly], 'second'))
    if (mode === 'replace') git(f.sub, ['replace', tip, store(f.sub, rawCommit(f.sub, [origin], 'replacement'))])
    else writeFileSync(git(f.sub, ['rev-parse', '--git-path', 'info/grafts']).startsWith('/') ? git(f.sub, ['rev-parse', '--git-path', 'info/grafts']) : join(f.sub, git(f.sub, ['rev-parse', '--git-path', 'info/grafts'])), `${tip} ${origin}\n`)
    const request = await evaluatePublicPublishApproval(f.sub, tip, 'main', [tip])
    expect(request?.unapproved).toContain(f.localOnly)
  })
  it('P1-3: fresh fetch mirror cannot prove possession at another push destination', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'first\n' })
    const mirror = join(f.base, '..', 'mirror.git')
    git(f.sub, ['clone', '-q', '--bare', f.sub, mirror])
    git(f.sub, ['remote', 'set-url', 'origin', mirror])
    bindPushDestination(f.sub, f.origin, 'oss')
    git(f.sub, ['fetch', 'origin', 'main:refs/remotes/origin/main'])
    const tip = store(f.sub, rawCommit(f.sub, [f.localOnly], 'second'))
    const request = await evaluatePublicPublishApproval(f.sub, tip, 'main', [tip])
    expect(request?.unapproved).toContain(f.localOnly)
  })
  it('P1-3: multiple push destinations require the union of pending commits', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'first\n' })
    const mirror = join(f.base, '..', 'mirror.git')
    git(f.sub, ['clone', '-q', '--bare', f.sub, mirror])
    git(f.sub, ['remote', 'set-url', 'origin', mirror])
    bindPushDestination(f.sub, mirror, 'oss')
    const secondUrl = bindPushDestination(f.sub, f.origin, 'oss', 'second', 'ssh://git@github.com/vilmire/adhdev.git')
    git(f.sub, ['config', '--add', 'remote.origin.pushurl', secondUrl])
    git(f.sub, ['fetch', 'origin', 'main:refs/remotes/origin/main'])
    const tip = store(f.sub, rawCommit(f.sub, [f.localOnly], 'second'))
    expect((await evaluatePublicPublishApproval(f.sub, tip, 'main', [tip]))?.unapproved).toContain(f.localOnly)
    expect(await evaluatePublicPublishApproval(f.sub, tip, 'main', [f.localOnly, tip])).toBeUndefined()
  })
  it('P1-3: an unreadable push destination refuses even a complete approval', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'clean\n' })
    bindPushDestination(f.sub, join(f.base, 'missing'), 'oss')
    expect(await evaluatePublicPublishApproval(f.sub, f.localOnly, 'main', [f.localOnly])).toBeDefined()
  })
  it('P1-4: unknown local destinations need approval; providers also runs the identity guard', async () => {
    const unknown = fixture({ originSubpath: 'unknown/repo', id: GOOD, content: 'clean\n' })
    git(unknown.sub, ['config', '--unset', 'remote.origin.adhdev-private'])
    git(unknown.sub, ['config', '--unset-all', 'remote.origin.pushurl'])
    expect((await runMeshRefineSubmoduleReachabilityGate(unknown.base, unknown.mergedTree, AUTO_PUBLISH_ON)).entries[0].autoPublishAttempted).toBe(false)
    const providers = fixture({ originSubpath: 'vilmire/adhdev-providers', id: BAD, content: 'clean\n' })
    const gate = await runMeshRefineSubmoduleReachabilityGate(providers.base, providers.mergedTree, approved(providers))
    expect(gate.status).toBe('failed')
    expectGuardBlockedBeforePush(gate.entries[0], 'identity')
    expect(providers.originMain()).not.toContain(providers.localOnly)
  })
})

// Identity enforcement is an explicit committed policy, not a product default: declare it for these fixtures.
useSyntheticPublicPushPatterns(undefined, { identity: GOOD })
