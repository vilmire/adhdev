// Split part 3/3 (see refine-diverged-gitlink-converge-fixture.ts): pre-mint publish gate + undetermined-publication gate.
import { afterEach, describe, expect, it } from 'vitest'
import { renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { convergeDivergedSubmoduleGitlinks, describeSubmoduleConvergeDecline, rootRebaseResolvingGitlinks, runMeshRefinePatchEquivalenceGate } from '../../src/commands/router'
// Imported from the source module rather than the router barrel: these two are
// not re-exported there, and the decline-details contract does not need a wider
// public surface just to be tested.
import { SUBMODULE_PUBLISH_REQUIRED_RECOMMENDED_ACTION, buildSubmoduleConvergeDeclineDetails } from '../../src/mesh/mesh-refine-submodule-converge'
import { git, initRepo, commitFile, AUTO_PUBLISH_ON, cleanups, makeTmp, setupDivergedSubmodule, setupPublishedTwinSubmodule } from './refine-diverged-gitlink-converge-fixture'

afterEach(() => {
  while (cleanups.length) {
    const dir = cleanups.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

/**
 * ★PRE-MINT PUBLISH GATE (auto-rebase orphan gitlink incident).
 *
 * The incident: the Refinery hit a diverged gitlink whose branch-side submodule
 * commit was never pushed, rebased it anyway, and MINTED a brand-new submodule
 * commit (1bd259f0 analog) that existed on exactly one machine. The downstream
 * reachability gate then blocked the merge — as it must — but by that point the
 * branch had already been rewritten to point at an orphan, and the reported next
 * step ("rebase") re-minted a fresh orphan on every retry.
 *
 * The fix stops BEFORE the rewrite whenever minting is provably futile: the new
 * commit could never be reachable because nobody is allowed to publish it. When
 * publishing IS allowed, minting is legitimate and must still happen — that
 * distinction is what these tests pin down, alongside the untouched paths.
 */
describe('pre-mint publish gate (auto-rebase orphan gitlink)', () => {
  it('defers instead of minting when the branch-side commit is unpublished and auto-publish is OFF', () => {
    const { base, wt, baseHead, branchHead, subBranch } = setupDivergedSubmodule()
    const subRepo = join(wt, 'sub')
    const subHeadBefore = git(subRepo, ['rev-parse', 'HEAD'])
    const rootHeadBefore = git(wt, ['rev-parse', 'HEAD'])

    // Default policy = auto-publish disabled.
    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)

    expect(result.converged).toBe(false)
    expect(result.reason).toBe('submodule_publish_required')
    expect(result.resolutions).toEqual([])
    expect(result.gitlinks).toHaveLength(1)
    expect(result.gitlinks[0].action).toBe('publish_required_before_rebase')
    expect(result.gitlinks[0].path).toBe('sub')
    // The evidence a coordinator needs to act: which commit must be published.
    expect(result.gitlinks[0].branchCommit).toBe(subBranch)
    expect(result.gitlinks[0].remoteMainRef).toBeTruthy()

    // ★No rewrite happened — nothing was minted and neither HEAD moved. This is the
    // property the incident violated: the branch must be left exactly as the worker
    // left it, so the only remaining action is to publish.
    expect(git(subRepo, ['rev-parse', 'HEAD'])).toBe(subHeadBefore)
    expect(git(wt, ['rev-parse', 'HEAD'])).toBe(rootHeadBefore)
    expect(() => git(subRepo, ['rev-parse', '--verify', 'REBASE_HEAD'])).toThrow()
  })

  it('★over-correction guard: still mints when auto-publish is ON (reachability is obtainable)', () => {
    // The mesh in production runs with allowAutoPublishSubmoduleMainCommits=true.
    // Gating that case would break normal sibling convergence — the gate must be
    // scoped to "nobody will publish this", not "this is unpublished".
    const { base, wt, baseHead, branchHead, subBase, subBranch } = setupDivergedSubmodule()
    const subRepo = join(wt, 'sub')

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)

    expect(result.converged).toBe(true)
    expect(result.resolutions).toHaveLength(1)
    expect(result.gitlinks[0].action).toBe('rebased')
    // A genuinely new commit was minted, and the branch work survived it.
    expect(result.resolutions[0].rebasedCommit).not.toBe(subBranch)
    expect(git(subRepo, ['merge-base', '--is-ancestor', subBase, result.resolutions[0].rebasedCommit])).toBe('')
    expect(git(subRepo, ['ls-tree', '-r', '--name-only', result.resolutions[0].rebasedCommit])).toMatch(/other\.txt/)
    // ★Observability: the record says plainly that a commit was SYNTHESIZED and is
    // not yet on any remote — the fact the coordinator missed during the incident.
    expect(result.gitlinks[0].mintedUnpublishedCommit).toBe(true)
    expect(result.gitlinks[0].remoteMainRef).toBeTruthy()
  })

  it('★over-correction guard: never fires when a published equivalent exists (normal path, auto-publish OFF)', async () => {
    // The published-twin path resolves to an ALREADY-PUBLISHED commit, so nothing is
    // minted and no publish is owed. The gate must stay out of its way even with
    // auto-publish disabled — this is the common sibling-convergence case.
    const { base, wt, baseHead, branchHead, subPublished } = setupPublishedTwinSubmodule()

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)

    expect(result.converged).toBe(true)
    expect(result.reason).toBeUndefined()
    expect(result.gitlinks[0].action).toBe('converged_to_published')
    expect(result.resolutions[0].rebasedCommit).toBe(subPublished)
    // Nothing was synthesized, so nothing is owed a publish.
    expect(result.gitlinks[0].mintedUnpublishedCommit).toBeUndefined()

    // End-to-end: still merges cleanly.
    const rebased = rootRebaseResolvingGitlinks(wt, baseHead, result.resolutions)
    expect(rebased.ok).toBe(true)
    const pe = await runMeshRefinePatchEquivalenceGate(base, baseHead, rebased.branchHead!)
    expect(pe.status).toBe('passed')
  })

  it('★over-correction guard: never fires on a trivial fast-forward gitlink (not diverged)', () => {
    // A strict-ff gitlink never reaches the rewrite path at all, so the gate must
    // report not_diverged exactly as before — no publish demand for a pointer that
    // only moved forward.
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
    expect(result.reason).toBe('not_diverged')
    expect(result.gitlinks[0].action).toBe('skipped_not_diverged')
    expect(result.gitlinks.some(g => g.action === 'publish_required_before_rebase')).toBe(false)
  })

  it('★over-correction guard: a real content conflict still reports rebase_conflict, not publish_required', () => {
    // A conflicting submodule is unpublished too, so a gate placed carelessly would
    // shadow the more specific diagnosis. `rebase_conflict` is differently
    // actionable (resolve the conflict) and must win.
    const { base, wt, baseHead, branchHead, subBranch } = setupDivergedSubmodule({ conflicting: true })
    const subRepo = join(wt, 'sub')

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)

    expect(result.converged).toBe(false)
    expect(result.reason).toBe('rebase_conflict')
    expect(git(subRepo, ['rev-parse', 'HEAD'])).toBe(subBranch)
  })

  it('does not fire when the branch-side commit is already published on the submodule remote main', () => {
    // Unpublished-ness is the trigger, not divergence: when the branch-side commit
    // is already reachable from origin/main, a rebase of it produces a tip whose
    // history is publishable, so the gate must stay silent even with auto-publish
    // off. Built by publishing the branch-side sibling to origin/main directly.
    const tmp = makeTmp()
    const submoduleOrigin = join(tmp, 'sub-origin')
    const base = join(tmp, 'base')

    initRepo(submoduleOrigin)
    const subMB = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'sub v1')
    // The branch-side commit is published on origin/main...
    const subBranch = commitFile(submoduleOrigin, 'other.txt', 'branch-line\n', 'sub branch add (published)')
    // ...while the base side is a sibling off the merge base, unpublished on main.
    git(submoduleOrigin, ['checkout', '-q', '-b', 'basesub', subMB])
    const subBase = commitFile(submoduleOrigin, 'mod.txt', 'v1\nbase-line\n', 'sub base edit')
    git(submoduleOrigin, ['checkout', '-q', 'main'])

    initRepo(base)
    commitFile(base, 'top.txt', 'top\n', 'root init')
    git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
    git(join(base, 'sub'), ['fetch', '-q', 'origin'])
    git(join(base, 'sub'), ['checkout', '-q', subMB])
    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'pin sub at merge-base'])
    const rootMB = git(base, ['rev-parse', 'HEAD'])
    writeFileSync(join(base, 'sibling.txt'), 'sibling\n', 'utf-8')
    git(base, ['add', 'sibling.txt'])
    git(join(base, 'sub'), ['checkout', '-q', subBase])
    git(base, ['add', 'sub'])
    git(base, ['commit', '-q', '-m', 'base: sub->subBase + sibling'])
    const baseHead = git(base, ['rev-parse', 'HEAD'])

    const wt = join(tmp, 'wt')
    git(base, ['worktree', 'add', '-q', '--detach', wt, rootMB])
    git(wt, ['checkout', '-q', '-b', 'feat'])
    git(wt, ['submodule', 'update', '-q', '--init'])
    git(join(wt, 'sub'), ['fetch', '-q', 'origin'])
    git(join(wt, 'sub'), ['checkout', '-q', subBranch])
    git(wt, ['add', 'sub'])
    writeFileSync(join(wt, 'ours.txt'), 'ours\n', 'utf-8')
    git(wt, ['add', 'ours.txt'])
    git(wt, ['commit', '-q', '-m', 'branch: sub->subBranch + ours'])
    const branchHead = git(wt, ['rev-parse', 'HEAD'])

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)

    expect(result.reason).not.toBe('submodule_publish_required')
    expect(result.converged).toBe(true)
    // The rewrite ran and is NOT flagged as owing a publish.
    expect(result.gitlinks[0].mintedUnpublishedCommit).toBeUndefined()
  })
})

/**
 * ★UNDETERMINED-PUBLICATION GATE (shared-catch class, finding #2).
 *
 * The pre-mint publish gate asks "is the branch-side commit already published?"
 * That question used to be answered two-state: `isCommitReachableFromRemoteMain`
 * returned a bare `false` for "git said no", for "no origin main ref resolves",
 * AND for "the probe failed". Upstream of it, the submodule `git fetch origin`
 * error was swallowed entirely, so a failed fetch left `refs/remotes/origin/*`
 * stale or absent and every derived answer was read off state the remote never
 * confirmed.
 *
 * A `false` means `willMintUnpublishedCommit`, and with auto-publish enabled
 * that runs `checkout --detach` + `rebase` — MINTING a submodule commit. So a
 * transient network failure could synthesize a commit on the claim that the
 * content was unpublished, when it may already be on origin. That minted commit
 * is then what the reachability gate sees and can be pushed.
 *
 * Contract pinned here: when we could not consult the remote we do NOT mint —
 * regardless of the auto-publish policy — and we say we could not tell rather
 * than claiming a publish is required.
 *
 * ★Every fixture's `origin` is a LOCAL path that is renamed away. No test here
 * reaches a network, and none can push.
 */
describe('undetermined-publication gate (fetch failure must not mint a commit)', () => {
  it('★does NOT mint when the submodule fetch fails, even with auto-publish ON', () => {
    // The core regression. Auto-publish ON is the production configuration and
    // the one where the old code would have rebased.
    const { base, wt, baseHead, branchHead, subBranch, submoduleOrigin } = setupDivergedSubmodule()
    const subRepo = join(wt, 'sub')
    const subHeadBefore = git(subRepo, ['rev-parse', 'HEAD'])
    const rootHeadBefore = git(wt, ['rev-parse', 'HEAD'])
    const subObjectsBefore = git(subRepo, ['rev-list', '--all']).split('\n').length

    // Break the remote: origin now points at a path that does not exist, so
    // `git fetch origin` fails and no remote-tracking ref can be refreshed.
    // Also drop the stale remote-tracking refs so nothing can be read off them.
    renameSync(submoduleOrigin, `${submoduleOrigin}-moved`)
    for (const ref of ['refs/remotes/origin/main', 'refs/remotes/origin/branchsub']) {
      try { git(subRepo, ['update-ref', '-d', ref]) } catch { /* may not exist */ }
    }

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)

    expect(result.converged).toBe(false)
    expect(result.reason).toBe('submodule_publication_undeterminable')
    expect(result.resolutions).toEqual([])
    expect(result.gitlinks).toHaveLength(1)
    expect(result.gitlinks[0].action).toBe('publication_undeterminable')
    // The evidence: the remote was never successfully consulted.
    expect(result.gitlinks[0].remoteFetched).toBe(false)

    // ★Nothing was minted and neither HEAD moved.
    expect(git(subRepo, ['rev-parse', 'HEAD'])).toBe(subHeadBefore)
    expect(git(subRepo, ['rev-parse', 'HEAD'])).toBe(subBranch)
    expect(git(wt, ['rev-parse', 'HEAD'])).toBe(rootHeadBefore)
    expect(git(subRepo, ['rev-list', '--all']).split('\n').length).toBe(subObjectsBefore)
    expect(() => git(subRepo, ['rev-parse', '--verify', 'REBASE_HEAD'])).toThrow()
  })

  it('★does NOT mint when the fetch fails and auto-publish is OFF either', () => {
    const { base, wt, baseHead, branchHead, submoduleOrigin } = setupDivergedSubmodule()
    const subRepo = join(wt, 'sub')
    const subHeadBefore = git(subRepo, ['rev-parse', 'HEAD'])
    renameSync(submoduleOrigin, `${submoduleOrigin}-moved`)
    for (const ref of ['refs/remotes/origin/main', 'refs/remotes/origin/branchsub']) {
      try { git(subRepo, ['update-ref', '-d', ref]) } catch { /* may not exist */ }
    }

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead)

    expect(result.converged).toBe(false)
    // ★Reported as "could not tell", NOT as the positive "publish is required"
    // claim — we have no evidence the commit is unpublished.
    expect(result.reason).toBe('submodule_publication_undeterminable')
    expect(git(subRepo, ['rev-parse', 'HEAD'])).toBe(subHeadBefore)
  })

  it('★tells the operator to restore remote access, not to publish', () => {
    const { base, wt, baseHead, branchHead, submoduleOrigin } = setupDivergedSubmodule()
    renameSync(submoduleOrigin, `${submoduleOrigin}-moved`)
    for (const ref of ['refs/remotes/origin/main', 'refs/remotes/origin/branchsub']) {
      try { git(join(wt, 'sub'), ['update-ref', '-d', ref]) } catch { /* may not exist */ }
    }

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)
    const message = describeSubmoduleConvergeDecline('node-x', result.reason, result.gitlinks)

    expect(message).toBeTruthy()
    expect(message).toContain('Could NOT determine')
    expect(message).toContain('restore access to the submodule remote')
    // ★Must not read as the publish prescription — that is the wrong remedy here.
    expect(message).not.toContain('NEXT STEP: publish')
  })

  it('★over-correction guard: a REACHABLE remote with a genuinely unpublished commit still behaves exactly as before', () => {
    // The remote is intact and the probe answers "no" for real, so the historical
    // verdict must survive untouched: publish-required with auto-publish OFF...
    const off = setupDivergedSubmodule()
    const resultOff = convergeDivergedSubmoduleGitlinks(off.wt, off.base, off.baseHead, off.branchHead)
    expect(resultOff.converged).toBe(false)
    expect(resultOff.reason).toBe('submodule_publish_required')
    expect(resultOff.gitlinks[0].action).toBe('publish_required_before_rebase')

    // ...and a real mint with auto-publish ON.
    const on = setupDivergedSubmodule()
    const resultOn = convergeDivergedSubmoduleGitlinks(on.wt, on.base, on.baseHead, on.branchHead, AUTO_PUBLISH_ON)
    expect(resultOn.converged).toBe(true)
    expect(resultOn.gitlinks[0].action).toBe('rebased')
    expect(resultOn.gitlinks[0].mintedUnpublishedCommit).toBe(true)
    expect(resultOn.resolutions).toHaveLength(1)
  })

  it('★over-correction guard: a real content conflict still reports rebase_conflict, not undeterminable', () => {
    // The conflict path is more specific and differently actionable; the new gate
    // defers to it exactly as the publish gate does.
    const { base, wt, baseHead, branchHead, submoduleOrigin } = setupDivergedSubmodule({ conflicting: true })
    renameSync(submoduleOrigin, `${submoduleOrigin}-moved`)

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)

    expect(result.converged).toBe(false)
    expect(result.reason).toBe('rebase_conflict')
  })

  it('★over-correction guard: a submodule with NO origin at all is not "undeterminable"', () => {
    // ★The regression this pins: an unreachable remote and a MISSING one produce
    // byte-identical `git fetch` output, so gating purely on "the fetch failed"
    // swept up every local-only submodule topology — a repo that never had an
    // origin was told its publication verdict could not be obtained, when in fact
    // there is no published history to be unpublished against and nothing will
    // ever be pushed. That is a determinate answer, not a missing one.
    //
    // It is not hypothetical: it broke two passing tests in
    // refine-single-node-auto-retry.test.ts, whose fixture builds exactly this
    // shape (`git init` with no remote).
    const { base, wt, baseHead, branchHead } = setupDivergedSubmodule()
    const subRepo = join(wt, 'sub')
    // Remove the remote outright, and any refs it left behind, so the only thing
    // distinguishing this from an outage is the absence of the remote itself.
    git(subRepo, ['remote', 'remove', 'origin'])
    for (const ref of ['refs/remotes/origin/main', 'refs/remotes/origin/branchsub']) {
      try { git(subRepo, ['update-ref', '-d', ref]) } catch { /* may not exist */ }
    }

    const result = convergeDivergedSubmoduleGitlinks(wt, base, baseHead, branchHead, AUTO_PUBLISH_ON)

    expect(result.reason).not.toBe('submodule_publication_undeterminable')
    // With auto-publish ON and no remote to contradict it, the historical
    // behaviour is a normal converge.
    expect(result.converged).toBe(true)
    expect(result.gitlinks[0].action).toBe('rebased')
  })

  it('★the undetermined decline carries its own next step — not the publish prescription', () => {
    // The stage record is what the coordinator reads. Before this, the new reason
    // fell through `buildSubmoduleConvergeDeclineDetails` to `{}`, so an
    // undetermined decline arrived with NO recommendedAction at all — leaving the
    // "just retry the rebase" instinct that the publish gate exists to prevent.
    const undetermined = buildSubmoduleConvergeDeclineDetails('submodule_publication_undeterminable', true)
    expect(undetermined.recommendedAction).toBeTruthy()
    expect(undetermined.recommendedAction).toContain('Restore access to the submodule remote')
    expect(undetermined.recommendedAction).toContain('Do NOT publish')
    // ★It must NOT be the publish action: that asserts a finding nobody obtained.
    expect(undetermined.recommendedAction).not.toBe(SUBMODULE_PUBLISH_REQUIRED_RECOMMENDED_ACTION)
    // ★And it must not claim an auto-publish verdict either — the axis is irrelevant
    // when the question was never answered.
    expect(undetermined.autoPublishAllowed).toBeUndefined()

    // The positive finding keeps its own, unchanged prescription.
    const publishRequired = buildSubmoduleConvergeDeclineDetails('submodule_publish_required', true)
    expect(publishRequired.recommendedAction).toBe(SUBMODULE_PUBLISH_REQUIRED_RECOMMENDED_ACTION)
    expect(publishRequired.autoPublishAllowed).toBe(true)
  })
})
