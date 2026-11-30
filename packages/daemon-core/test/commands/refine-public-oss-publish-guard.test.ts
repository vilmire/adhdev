// Split from the original refine-public-oss-publish-guard.test.ts (see refine-public-oss-publish-guard-fixture.ts): guard itself + round 3 destination proof / push URL regressions.
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns'
import { afterEach, describe, expect, it } from 'vitest'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runMeshRefineSubmoduleReachabilityGate } from '../../src/commands/router'
import { GOOD, BAD, AUTO_PUBLISH_ON, approved, cleanups, expectGuardBlockedBeforePush, git, fixture } from './refine-public-oss-publish-guard-fixture'

afterEach(() => {
  while (cleanups.length) {
    try { rmSync(cleanups.pop()!, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Refinery oss auto-publish runs the public-push guard itself', () => {
  it('★refuses a commit with a foreign author/committer identity — nothing reaches origin', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: BAD, content: 'clean\n' })
    const before = f.originMain()
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, approved(f))
    const [entry] = gate.unreachable
    expect(gate.status).toBe('failed')
    expectGuardBlockedBeforePush(entry, 'identity')
    expect(f.originMain()).toEqual(before)
    expect(f.originMain()).not.toContain(f.localOnly)
  })

  it('★refuses a personal home path in the pushed history even with the right identity', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: `const p = '${['C:', 'Users', 'mallory', 'repo'].join('\\\\')}'\n` })  // built at runtime: the tree scan must not see a literal leak
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, approved(f))
    const [entry] = gate.unreachable
    expect(gate.status).toBe('failed')
    expectGuardBlockedBeforePush(entry, 'personal path')
    expect(f.originMain()).not.toContain(f.localOnly)
  })

  it('a clean vilmire-noreply commit is still auto-published and verified (no over-blocking)', async () => {
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: 'clean\n' })
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, approved(f))
    expect(gate.status).toBe('passed')
    expect(f.originMain()).toContain(f.localOnly)
  })

  it('a local private marker cannot bypass public identity and approval checks', async () => {
    const f = fixture({ originSubpath: 'someone/other-repo', id: BAD, content: 'clean\n' })
    git(f.sub, ['config', 'remote.origin.adhdev-private', 'true'])
    const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, AUTO_PUBLISH_ON)
    expect(gate.status).toBe('failed')
    expect(gate.unreachable[0].publishApproval).toBeDefined()
    expect(f.originMain()).not.toContain(f.localOnly)
  })
})


describe('round 3 destination proof and push URL regressions', () => {
  it('F11: the assertion scans unpublished ancestry behind forged tracking refs', async () => {
    const { assertPublishableToPublicOss } = await import('../../src/git/public-push-guard.mjs')
    const f = fixture({ originSubpath: 'vilmire/adhdev', id: GOOD, content: ['/', 'Users', 'mallory', 'private'].join('/') })
    writeFileSync(join(f.sub, 'local-only.txt'), 'clean\n')
    git(f.sub, ['commit', '-qam', 'cleanup'], GOOD)
    const tip = git(f.sub, ['rev-parse', 'HEAD'])
    git(f.sub, ['update-ref', 'refs/remotes/origin/main', tip])
    git(f.sub, ['update-ref', 'refs/remotes/origin/forged', tip])
    await expect(assertPublishableToPublicOss(f.sub, tip)).rejects.toThrow('personal path')
  })

  for (const rewrite of ['pushurl', 'url', 'insteadOf', 'pushInsteadOf']) {
    it(`F13: a public second push destination is guarded (${rewrite})`, async () => {
      const f = fixture({ originSubpath: 'someone/other-repo', id: BAD, content: 'clean\n' })
      const publicOrigin = join(f.base, '..', 'vilmire', 'adhdev')
      mkdirSync(join(f.base, '..', 'vilmire'), { recursive: true })
      git(f.base, ['clone', '-q', '--bare', f.origin, publicOrigin])
      const alias = 'fixture-public:repo'
      if (rewrite === 'url') {
        git(f.sub, ['config', '--unset-all', 'remote.origin.pushurl'])
        git(f.sub, ['config', '--add', 'remote.origin.url', publicOrigin])
      } else {
        git(f.sub, ['config', '--add', 'remote.origin.pushurl', f.origin])
        if (rewrite === 'pushurl') git(f.sub, ['config', '--add', 'remote.origin.pushurl', publicOrigin])
        else if (rewrite === 'insteadOf') {
          git(f.sub, ['config', `url.${publicOrigin}.insteadOf`, alias])
          git(f.sub, ['config', '--add', 'remote.origin.pushurl', alias])
        } else {
          git(f.sub, ['config', '--unset-all', 'remote.origin.pushurl'])
          git(f.sub, ['config', `url.${publicOrigin}.pushInsteadOf`, alias])
          git(f.sub, ['config', '--add', 'remote.origin.url', alias])
        }
      }
      const before = f.originMain()
      const gate = await runMeshRefineSubmoduleReachabilityGate(f.base, f.mergedTree, approved(f))
      expect(gate.status).toBe('failed')
      expect(gate.unreachable[0].error).toMatch(/public-oss push guard BLOCKED|unknown push destination/)
      expect(f.originMain()).toEqual(before)
      expect(git(publicOrigin, ['rev-parse', 'main'])).toBe(before[0])
    })
  }
})

// Identity enforcement is an explicit committed policy, not a product default: declare it for these fixtures.
useSyntheticPublicPushPatterns(undefined, { identity: GOOD })
