// Shared real-git fixture for refine-diverged-gitlink-converge*.test.ts. The original single file ran 28 submodule-topology cases serially in one vitest worker (~166s); it was split by describe block into three files that run in parallel workers. Helpers moved verbatim; no assertion changed.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

// --- git helpers --------------------------------------------------------

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf-8',
  }).trim()
}

export function initRepo(repo: string) {
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test User'])
}

export function commitFile(repo: string, name: string, content: string, message: string): string {
  writeFileSync(join(repo, name), content, 'utf-8')
  git(repo, ['add', name])
  git(repo, ['commit', '-q', '-m', message])
  return git(repo, ['rev-parse', 'HEAD'])
}

/**
 * The rewrite (mint-a-new-submodule-commit) path is only reachable when the
 * Refinery is allowed to publish submodule commits to submodule origin main —
 * otherwise the pre-mint publish gate defers instead, because a minted commit
 * could never satisfy the downstream reachability gate. Tests whose SUBJECT is
 * the rebase/rewrite behaviour therefore opt into that policy explicitly; the
 * gate's own behaviour is covered by the pre-mint publish gate describe-block.
 */
export const AUTO_PUBLISH_ON = { allowAutoPublishSubmoduleMainCommits: true } as const

export const cleanups: string[] = []

export function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'refine-diverged-gitlink-'))
  cleanups.push(dir)
  return dir
}

/**
 * Build the RCA scenario: base and branch advance the SAME submodule to DIVERGED
 * sibling commits (neither an ancestor of the other), off a shared submodule
 * merge-base. This is the case the strict-ff gate correctly BLOCKS (there is no
 * fast-forward to exclude) — the auto-converge must rebase the branch-side
 * submodule commit onto the base-side one to make it fast-forwardable.
 *
 *   sub:  subMB ──> subBase   (base side, e.g. edits mod.txt)
 *              └──> subBranch (branch side, e.g. adds other.txt) — non-conflicting
 *   root: rootMB ──> baseHead   (sub->subBase + sibling.txt)
 *              └──> branchHead (sub->subBranch + ours.txt)
 * base's root repo lives at `base/`, the worktree branch at `wt/`, both sharing the
 * same object db as separate git worktrees of the same repo (so baseHead is
 * reachable from the worktree, as in production).
 */
export function setupDivergedSubmodule(opts?: { conflicting?: boolean }) {
  const tmp = makeTmp()
  const submoduleOrigin = join(tmp, 'sub-origin')
  const base = join(tmp, 'base')

  initRepo(submoduleOrigin)
  const subMB = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'sub v1')
  // base-side submodule sibling
  const subBase = commitFile(submoduleOrigin, 'mod.txt', 'v1\nbase-line\n', 'sub base edit')
  // branch-side submodule sibling off subMB — non-conflicting (touches other.txt),
  // or conflicting (edits mod.txt at the same region as subBase) when requested.
  git(submoduleOrigin, ['checkout', '-q', '-b', 'branchsub', subMB])
  const subBranch = opts?.conflicting
    ? commitFile(submoduleOrigin, 'mod.txt', 'v1\nBRANCH-CONFLICT\n', 'sub branch conflicting edit')
    : commitFile(submoduleOrigin, 'other.txt', 'branch-line\n', 'sub branch add')
  git(submoduleOrigin, ['checkout', '-q', 'main'])

  // Root base repo: pin sub at subMB (the common ancestor).
  initRepo(base)
  commitFile(base, 'top.txt', 'top\n', 'root init')
  git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
  git(join(base, 'sub'), ['fetch', '-q', 'origin'])
  git(join(base, 'sub'), ['checkout', '-q', subMB])
  git(base, ['add', 'sub'])
  git(base, ['commit', '-q', '-m', 'pin sub at merge-base'])
  const rootMB = git(base, ['rev-parse', 'HEAD'])

  // base advances: sub->subBase + a sibling root file (so root diverges too).
  writeFileSync(join(base, 'sibling.txt'), 'sibling\n', 'utf-8')
  git(base, ['add', 'sibling.txt'])
  git(join(base, 'sub'), ['checkout', '-q', subBase])
  git(base, ['add', 'sub'])
  git(base, ['commit', '-q', '-m', 'base: sub->subBase + sibling'])
  const baseHead = git(base, ['rev-parse', 'HEAD'])

  // Worktree branch off rootMB: sub->subBranch + own root file. Diverged at the root.
  const wt = join(tmp, 'wt')
  git(base, ['worktree', 'add', '-q', '--detach', wt, rootMB])
  // Initialize the submodule inside the worktree and make all sub commits available.
  git(wt, ['checkout', '-q', '-b', 'feat'])
  git(wt, ['submodule', 'update', '-q', '--init'])
  git(join(wt, 'sub'), ['fetch', '-q', 'origin'])
  git(join(wt, 'sub'), ['checkout', '-q', subBranch])
  git(wt, ['add', 'sub'])
  writeFileSync(join(wt, 'ours.txt'), 'ours\n', 'utf-8')
  git(wt, ['add', 'ours.txt'])
  git(wt, ['commit', '-q', '-m', 'branch: sub->subBranch + ours'])
  const branchHead = git(wt, ['rev-parse', 'HEAD'])

  return { base, wt, rootMB, baseHead, branchHead, subMB, subBase, subBranch, submoduleOrigin }
}

/**
 * The REAL incident this regression suite pins down (parallel-refine twin):
 *
 *   oss origin/main = 83ea6c68
 *   A worker merged the branch → 67dab44d, ff-pushed to origin/main (published)
 *   The Refinery rewrote the branch commit 9586a8d8 onto 83ea6c68 → d8e3acb7
 *     · patch-id(d8e3acb7) == patch-id(9586a8d8)   (byte-identical diff)
 *     · tree(d8e3acb7)     == tree(67dab44d)       (byte-identical content)
 *     · d8e3acb7 is NOT an ancestor of 67dab44d
 *   → old behavior: submodule_publish_required (WRONG — publishing the twin
 *     mints duplicate history)
 *   → fixed behavior: converge the gitlink to the already-published 67dab44d.
 *
 * Submodule graph built here (analog SHAs):
 *
 *   subMB ──> subBase ──(merge branchsub)──> subPublished   (origin/main)
 *     └──> subBranch
 *
 * where tree(merge-tree(subBase, subBranch)) == tree(subPublished).
 */
export function setupPublishedTwinSubmodule() {
  const tmp = makeTmp()
  const submoduleOrigin = join(tmp, 'sub-origin')
  const base = join(tmp, 'base')

  initRepo(submoduleOrigin)
  const subMB = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'sub v1')
  const subBase = commitFile(submoduleOrigin, 'mod.txt', 'v1\nbase-line\n', 'sub base edit')
  git(submoduleOrigin, ['checkout', '-q', '-b', 'branchsub', subMB])
  const subBranch = commitFile(submoduleOrigin, 'other.txt', 'branch-line\n', 'sub branch add')
  // The sibling worker merges the branch onto main and pushes → the published twin.
  git(submoduleOrigin, ['checkout', '-q', 'main'])
  git(submoduleOrigin, ['merge', '-q', '--no-ff', 'branchsub', '-m', 'merge branchsub'])
  const subPublished = git(submoduleOrigin, ['rev-parse', 'HEAD'])

  // Root base repo: pin sub at subMB (the common ancestor), then advance to subBase.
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

  // Worktree branch off rootMB: sub->subBranch + own root file.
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

  return { base, wt, baseHead, branchHead, subMB, subBase, subBranch, subPublished }
}

/**
 * Build the DETACHED-HEAD OBJECT-FETCH scenario — the exact production shape that
 * false-blocked a sibling batch at `patch_equivalence_classification` while all 19
 * validation gates passed and the content merged cleanly.
 *
 * Two properties matter, and both are the normal state of a real submodule:
 *
 *   (a) the worktree's submodule and the base workspace's submodule are SEPARATE
 *       clones — they do not share an object store, so the base-side commit is
 *       genuinely absent from the worktree until it is fetched;
 *   (b) the base workspace's submodule is on a **detached HEAD** and **no local
 *       branch points at the base-side commit**, and that commit was never pushed
 *       to origin.
 *
 * Under (b) the historical `+refs/heads/*:refs/adhdev-refine-base/*` refspec could
 * not name the object at all, so the fetch brought back nothing, the ancestry
 * check saw a missing commit, and the run reported `not_diverged` → defer →
 * blocked_review. Auto-converge never got its chance even though a rebase would
 * have succeeded with zero conflicts.
 *
 *   sub:  subMB ──> subBase   (base side — detached, NO branch, NOT on origin)
 *              └──> subBranch (branch side, non-conflicting)
 */
export function setupDetachedBaseSubmodule() {
  const tmp = makeTmp()
  const submoduleOrigin = join(tmp, 'sub-origin')
  const base = join(tmp, 'base')

  initRepo(submoduleOrigin)
  const subMB = commitFile(submoduleOrigin, 'mod.txt', 'v1\n', 'sub v1')

  // Root base repo pinned at the submodule merge-base.
  initRepo(base)
  commitFile(base, 'top.txt', 'top\n', 'root init')
  git(base, ['submodule', 'add', '-q', submoduleOrigin, 'sub'])
  git(base, ['add', 'sub'])
  git(base, ['commit', '-q', '-m', 'pin sub at merge-base'])
  const rootMB = git(base, ['rev-parse', 'HEAD'])

  // The worktree is created BEFORE the base-side submodule commit exists and gets
  // its own independent clone of the submodule, so (a) holds.
  const wt = join(tmp, 'wt')
  git(base, ['worktree', 'add', '-q', '--detach', wt, rootMB])
  git(wt, ['checkout', '-q', '-b', 'feat'])
  git(wt, ['submodule', 'update', '-q', '--init'])

  // base side: commit INSIDE the base workspace's submodule on a detached HEAD.
  const baseSubRepo = join(base, 'sub')
  git(baseSubRepo, ['checkout', '-q', '--detach', subMB])
  writeFileSync(join(baseSubRepo, 'mod.txt'), 'v1\nbase-line\n', 'utf-8')
  git(baseSubRepo, ['add', 'mod.txt'])
  git(baseSubRepo, ['commit', '-q', '-m', 'sub base edit (detached, unpublished)'])
  const subBase = git(baseSubRepo, ['rev-parse', 'HEAD'])
  git(base, ['add', 'sub'])
  writeFileSync(join(base, 'sibling.txt'), 'sibling\n', 'utf-8')
  git(base, ['add', 'sibling.txt'])
  git(base, ['commit', '-q', '-m', 'base: sub->subBase + sibling'])
  const baseHead = git(base, ['rev-parse', 'HEAD'])

  // branch side: an independent, non-conflicting submodule commit off subMB.
  const wtSubRepo = join(wt, 'sub')
  git(wtSubRepo, ['checkout', '-q', '--detach', subMB])
  writeFileSync(join(wtSubRepo, 'other.txt'), 'branch-line\n', 'utf-8')
  git(wtSubRepo, ['add', 'other.txt'])
  git(wtSubRepo, ['commit', '-q', '-m', 'sub branch add'])
  const subBranch = git(wtSubRepo, ['rev-parse', 'HEAD'])
  git(wt, ['add', 'sub'])
  writeFileSync(join(wt, 'ours.txt'), 'ours\n', 'utf-8')
  git(wt, ['add', 'ours.txt'])
  git(wt, ['commit', '-q', '-m', 'branch: sub->subBranch + ours'])
  const branchHead = git(wt, ['rev-parse', 'HEAD'])

  return { base, wt, baseHead, branchHead, subMB, subBase, subBranch, baseSubRepo, wtSubRepo }
}
