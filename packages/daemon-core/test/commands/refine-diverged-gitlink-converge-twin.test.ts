// Split part 2/3 (see refine-diverged-gitlink-converge-fixture.ts): published-twin regression + detached-HEAD base submodule object fetch.
import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildSubmodulePublishRequiredNextStep, collectTrivialFastForwardGitlinkResolutions, convergeDivergedSubmoduleGitlinks, rootRebaseResolvingGitlinks, runMeshRefinePatchEquivalenceGate, runMeshRefineSubmoduleReachabilityGate } from '../../src/commands/router'
import { git, initRepo, commitFile, AUTO_PUBLISH_ON, cleanups, makeTmp, setupDivergedSubmodule, setupPublishedTwinSubmodule, setupDetachedBaseSubmodule } from './refine-diverged-gitlink-converge-fixture'

afterEach(() => {
  while (cleanups.length) {
    const dir = cleanups.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('parallel-refine published-twin (Gap #1/Gap #2 regression)', () => {
  it('converges to the already-published equivalent commit instead of rewriting a same-content twin', async () => {
    const { base, wt, baseHead, branchHead, subBase, subBranch, subPublished } = setupPublishedTwinSubmodule()
    const subRepo = join(wt, 'sub')

    // Precondition: base and branch advanced the SAME submodule to genuinely
    // diverged sibling commits (neither an ancestor of the other) — the exact
    // input the stale cache misjudged.
    expect(() => git(subRepo, ['merge-base', '--is-ancestor', subBase, subBranch])).toThrow()
    expect(() => git(subRepo, ['merge-base', '--is-ancestor', subBranch, subBase])).toThrow()

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)
    expect(result.converged).toBe(true)
    expect(result.resolutions).toHaveLength(1)
    const [res] = result.resolutions
    expect(res.path).toBe('sub')
    // ★ NO rewrite: the resolution IS the already-published commit (67dab44d
    // analog). Under the old behavior this was a freshly-minted local twin.
    expect(res.rebasedCommit).toBe(subPublished)
    expect(result.gitlinks[0].action).toBe('converged_to_published')
    // The published commit descends from the base side (linear history preserved).
    expect(git(subRepo, ['merge-base', '--is-ancestor', subBase, res.rebasedCommit])).toBe('')

    // End-to-end: the gitlink-aware root rebase resolves to the published commit
    // and the patch-equivalence gate passes on the converged branch.
    const rebased = rootRebaseResolvingGitlinks(wt, baseHead, result.resolutions)
    expect(rebased.ok).toBe(true)
    const pe = await runMeshRefinePatchEquivalenceGate(base, baseHead, rebased.branchHead!)
    expect(pe.status).toBe('passed')
    expect(pe.equivalent).toBe(true)
  })

  it('still rewrites a genuinely diverged submodule when origin/main advanced with UNRELATED content', () => {
    // The maximum-risk guard: the published-equivalence check must NOT be so
    // broad that it blocks a legitimate rewrite. Here origin/main HAS moved past
    // the base side, but with content unrelated to the branch — there is no
    // equivalent twin, so the historical rebase path must run unchanged.
    const { base, wt, baseHead, branchHead, subBase, subBranch } = setupDivergedSubmodule()
    const subRepo = join(wt, 'sub')
    const submoduleOrigin = git(subRepo, ['remote', 'get-url', 'origin'])
    commitFile(submoduleOrigin, 'unrelated.txt', 'unrelated\n', 'unrelated published commit')

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)
    expect(result.converged).toBe(true)
    expect(result.resolutions).toHaveLength(1)
    const [res] = result.resolutions
    expect(result.gitlinks[0].action).toBe('rebased')
    expect(res.rebasedCommit).not.toBe(subBranch)
    // A REAL rewrite happened: a brand-new tip that descends from the base side
    // and still carries the branch's work.
    expect(git(subRepo, ['merge-base', '--is-ancestor', subBase, res.rebasedCommit])).toBe('')
    expect(git(subRepo, ['ls-tree', '-r', '--name-only', res.rebasedCommit])).toMatch(/other\.txt/)
    expect(git(subRepo, ['ls-tree', '-r', '--name-only', res.rebasedCommit])).not.toMatch(/unrelated\.txt/)
  })

  it('reachability gate points an unreachable twin at the published equivalent instead of demanding a publish', async () => {
    // Reproduce the incident's exact end state: the Refinery already rewrote the
    // branch commit into a LOCAL twin (d8e3acb7 analog) whose tree is
    // byte-identical to the published origin/main commit (67dab44d analog) but
    // which is NOT reachable from origin/main.
    const tmp = makeTmp()
    const submoduleOrigin = join(tmp, 'sub-origin')
    const base = join(tmp, 'base')

    initRepo(submoduleOrigin)
    const subMB = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'sub v1')
    const subPublished = commitFile(submoduleOrigin, 'other.txt', 'branch-line\n', 'published merge result')

    initRepo(base)
    commitFile(base, 'top.txt', 'top\n', 'root init')
    git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
    // Mint the local twin: same content as subPublished, different SHA, not pushed.
    const subRepo = join(base, 'sub')
    git(subRepo, ['checkout', '-q', '--detach', subMB])
    writeFileSync(join(subRepo, 'other.txt'), 'branch-line\n', 'utf-8')
    git(subRepo, ['add', 'other.txt'])
    git(subRepo, ['commit', '-q', '-m', 'rewritten twin'])
    const subTwin = git(subRepo, ['rev-parse', 'HEAD'])

    // The incident's three invariants, asserted on the fixture itself:
    const patchIdOf = (from: string, to: string) =>
      execFileSync('git', ['patch-id', '--stable'], {
        cwd: subRepo,
        input: git(subRepo, ['diff', '--patch', '--full-index', from, to]),
        encoding: 'utf-8',
      }).trim().split(/\s+/)[0]
    expect(patchIdOf(subMB, subTwin)).toBe(patchIdOf(subMB, subPublished))          // patch-id equal
    expect(git(subRepo, ['rev-parse', `${subTwin}^{tree}`]))
      .toBe(git(subRepo, ['rev-parse', `${subPublished}^{tree}`]))                  // tree equal
    expect(() => git(subRepo, ['merge-base', '--is-ancestor', subTwin, subPublished])).toThrow() // not an ancestor

    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'gitlink -> twin'])
    const mergedTree = git(base, ['rev-parse', 'HEAD^{tree}'])

    const gate = await runMeshRefineSubmoduleReachabilityGate(base, mergedTree)
    expect(gate.status).toBe('failed')
    expect(gate.unreachable).toHaveLength(1)
    const [entry] = gate.unreachable
    // ★ Old behavior: publishRequired:true + "push the commit". Fixed behavior:
    // converge the gitlink to the already-published equivalent.
    expect(entry.equivalentPublishedCommit).toBe(subPublished)
    expect(entry.publishRequired).toBe(false)
    expect(entry.error).toContain('converge the gitlink to the published commit')
    const nextStep = buildSubmodulePublishRequiredNextStep(gate.unreachable)
    expect(nextStep).toContain('already-published equivalent commit')
    expect(nextStep).toContain(subPublished)
    expect(nextStep).not.toContain('Ask the user for explicit approval')
  })

  it('reachability gate still demands a publish for a genuinely unpublished commit (no equivalent on origin)', async () => {
    // Guard against the equivalence check passing spuriously: a commit whose
    // content exists nowhere on origin/main keeps the historical
    // publish-required prescription, byte-for-byte.
    const tmp = makeTmp()
    const submoduleOrigin = join(tmp, 'sub-origin')
    const base = join(tmp, 'base')

    initRepo(submoduleOrigin)
    commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'sub v1')

    initRepo(base)
    commitFile(base, 'top.txt', 'top\n', 'root init')
    git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
    const subRepo = join(base, 'sub')
    writeFileSync(join(subRepo, 'local-only.txt'), 'not published\n', 'utf-8')
    git(subRepo, ['add', 'local-only.txt'])
    git(subRepo, ['commit', '-q', '-m', 'genuinely new work'])
    const localOnly = git(subRepo, ['rev-parse', 'HEAD'])
    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'gitlink -> local only'])
    const mergedTree = git(base, ['rev-parse', 'HEAD^{tree}'])

    const gate = await runMeshRefineSubmoduleReachabilityGate(base, mergedTree)
    expect(gate.status).toBe('failed')
    expect(gate.unreachable).toHaveLength(1)
    const [entry] = gate.unreachable
    expect(entry.equivalentPublishedCommit).toBeUndefined()
    expect(entry.publishRequired).toBe(true)
    expect(entry.error).toContain('Submodule remote main reachability check failed for origin/main')
    const nextStep = buildSubmodulePublishRequiredNextStep(gate.unreachable)
    expect(nextStep).toContain('Ask the user for explicit approval')
    expect(nextStep).toContain(`sub@${localOnly}`)
  })
})

describe('detached-HEAD base submodule object fetch (M-REFINE-SUBMODULE-OBJECT-FETCH-GAP)', () => {
  it('auto-converges when the base-side commit is reachable from NO local branch (detached HEAD, unpublished)', () => {
    const { base, wt, baseHead, branchHead, subBase, subBranch, baseSubRepo, wtSubRepo } = setupDetachedBaseSubmodule()

    // ★ Fixture invariants — these ARE the failure condition. If any of them stops
    // holding, this test silently stops covering the regression.
    // 1. The base workspace's submodule is on a detached HEAD...
    expect(() => git(baseSubRepo, ['symbolic-ref', '-q', 'HEAD'])).toThrow()
    // 2. ...and NO local branch there points at the base-side commit, so the old
    //    `+refs/heads/*` refspec is structurally unable to fetch it.
    const baseBranchTips = git(baseSubRepo, ['for-each-ref', '--format=%(objectname)', 'refs/heads/'])
      .split('\n').map(s => s.trim()).filter(Boolean)
    expect(baseBranchTips).not.toContain(subBase)
    // 3. It is not on the submodule's origin either (no remote fallback).
    expect(() => git(baseSubRepo, ['merge-base', '--is-ancestor', subBase, 'refs/remotes/origin/main'])).toThrow()
    // 4. And it is genuinely absent from the worktree's submodule object store.
    expect(() => git(wtSubRepo, ['cat-file', '-e', `${subBase}^{commit}`])).toThrow()

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)

    // The fetch now reaches the detached commit → divergence is judged → converge runs.
    expect(result.converged).toBe(true)
    expect(result.resolutions).toHaveLength(1)
    const [res] = result.resolutions
    expect(res.path).toBe('sub')
    expect(result.gitlinks[0].action).toBe('rebased')
    // Base side is a strict ancestor of the rebased tip (linear history)...
    expect(git(wtSubRepo, ['merge-base', '--is-ancestor', subBase, res.rebasedCommit])).toBe('')
    // ...and the branch-side work survived the replay (nothing silently lost).
    expect(res.rebasedCommit).not.toBe(subBranch)
    expect(git(wtSubRepo, ['ls-tree', '-r', '--name-only', res.rebasedCommit])).toMatch(/other\.txt/)
    expect(git(wtSubRepo, ['ls-tree', '-r', '--name-only', res.rebasedCommit])).toMatch(/mod\.txt/)
  })

  it('end-to-end: the converged branch passes the patch-equivalence gate', async () => {
    const { base, wt, baseHead, branchHead } = setupDetachedBaseSubmodule()

    const converge = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)
    expect(converge.converged).toBe(true)
    const rebased = rootRebaseResolvingGitlinks(wt, baseHead, converge.resolutions)
    expect(rebased.ok).toBe(true)
    const pe = await runMeshRefinePatchEquivalenceGate(base, baseHead, rebased.branchHead!)
    expect(pe.status).toBe('passed')
    expect(pe.equivalent).toBe(true)
  })

  it('the trivial-ff collector also sees a detached, branchless base-side commit', () => {
    // Same object-availability path, other consumer. The BASE side holds the
    // commit that is unreachable from any local branch, so the collector cannot
    // answer the ancestry question without the fetch: base advanced the submodule
    // to a descendant (branch is strictly behind) → the correct resolution is the
    // BASE-side commit. Without the fetch fix the collector cannot see it and
    // returns [], and the plain root rebase then aborts on the gitlink.
    const tmp = makeTmp()
    const submoduleOrigin = join(tmp, 'sub-origin')
    const base = join(tmp, 'base')
    initRepo(submoduleOrigin)
    const s1 = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'v1')
    initRepo(base)
    commitFile(base, 'top.txt', 'top\n', 'init')
    git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'pin v1'])
    const rootMB = git(base, ['rev-parse', 'HEAD'])

    // Worktree gets its own submodule clone, pinned at s1, and advances only the root.
    const wt = join(tmp, 'wt')
    git(base, ['worktree', 'add', '-q', '--detach', wt, rootMB])
    git(wt, ['checkout', '-q', '-b', 'feat'])
    git(wt, ['submodule', 'update', '-q', '--init'])
    writeFileSync(join(wt, 'ours.txt'), 'ours\n', 'utf-8')
    git(wt, ['add', 'ours.txt'])
    git(wt, ['commit', '-q', '-m', 'branch: ours'])
    const branchHead = git(wt, ['rev-parse', 'HEAD'])

    // Base advances the submodule on a DETACHED HEAD, unpublished → s2 exists
    // only in the base workspace's submodule, reachable from no branch there.
    const baseSubRepo = join(base, 'sub')
    git(baseSubRepo, ['checkout', '-q', '--detach', s1])
    writeFileSync(join(baseSubRepo, 'mod.txt'), 'v2\n', 'utf-8')
    git(baseSubRepo, ['add', 'mod.txt'])
    git(baseSubRepo, ['commit', '-q', '-m', 'v2'])
    const s2 = git(baseSubRepo, ['rev-parse', 'HEAD'])
    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'base: bump sub v2'])
    const baseHead = git(base, ['rev-parse', 'HEAD'])

    // Fixture invariants: s2 is on no local branch of the base submodule, and is
    // absent from the worktree's submodule object store.
    const baseBranchTips = git(baseSubRepo, ['for-each-ref', '--format=%(objectname)', 'refs/heads/'])
      .split('\n').map(s => s.trim()).filter(Boolean)
    expect(baseBranchTips).not.toContain(s2)
    expect(() => git(join(wt, 'sub'), ['cat-file', '-e', `${s2}^{commit}`])).toThrow()

    const resolutions = collectTrivialFastForwardGitlinkResolutions(wt, base, baseHead, branchHead)
    // branch (s1) is an ancestor of base (s2) → resolve to the more-advanced base side.
    expect(resolutions).toEqual([{ path: 'sub', rebasedCommit: s2 }])
  })

  it('reports submodule_commit_unavailable — NOT not_diverged — when the object cannot be obtained', () => {
    // ★ The observability half of the fix. When the base-side commit is truly
    // unobtainable (the base workspace's submodule checkout is gone), the run must
    // say "could not determine", not make the positive claim "not divergent".
    // Conflating the two is what sent the coordinator chasing a stale-daemon theory.
    const { base, wt, baseHead, branchHead, subBase, baseSubRepo } = setupDetachedBaseSubmodule()

    // Remove the only source of the base-side object.
    rmSync(baseSubRepo, { recursive: true, force: true })
    expect(() => git(join(wt, 'sub'), ['cat-file', '-e', `${subBase}^{commit}`])).toThrow()

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)
    expect(result.converged).toBe(false)
    expect(result.reason).toBe('submodule_commit_unavailable')
    expect(result.reason).not.toBe('not_diverged')
    expect(result.resolutions).toHaveLength(0)
    const [entry] = result.gitlinks
    expect(entry.action).toBe('skipped_commit_unavailable')
    expect(entry.unavailable).toContain('base')
    expect(entry.path).toBe('sub')
  })

  it('still reports not_diverged for a real strict fast-forward (no false undeterminable)', () => {
    // Guard the other direction: the new reason must not swallow the genuine
    // not_diverged case. Both commits present, strict ff → unchanged wording.
    const tmp = makeTmp()
    const submoduleOrigin = join(tmp, 'sub-origin')
    const base = join(tmp, 'base')
    initRepo(submoduleOrigin)
    const s1 = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'v1')
    const s2 = commitFile(submoduleOrigin, 'mod.txt', 'v2\n', 'v2')
    initRepo(base)
    commitFile(base, 'top.txt', 'top\n', 'init')
    git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
    git(join(base, 'sub'), ['fetch', '-q', 'origin'])
    git(join(base, 'sub'), ['checkout', '-q', s1])
    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'pin v1'])
    const baseHead = git(base, ['rev-parse', 'HEAD'])
    const wt = join(tmp, 'wt')
    git(base, ['worktree', 'add', '-q', '--detach', wt, baseHead])
    git(wt, ['checkout', '-q', '-b', 'feat'])
    git(wt, ['submodule', 'update', '-q', '--init'])
    git(join(wt, 'sub'), ['fetch', '-q', 'origin'])
    git(join(wt, 'sub'), ['checkout', '-q', s2])
    git(wt, ['add', 'sub'])
    git(wt, ['commit', '-q', '-m', 'bump sub v2'])
    const branchHead = git(wt, ['rev-parse', 'HEAD'])

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)
    expect(result.converged).toBe(false)
    expect(result.reason).toBe('not_diverged')
    expect(result.gitlinks[0].action).toBe('skipped_not_diverged')
  })
})
