// Shared fixture for refine-public-oss-publish-guard*.test.ts. The original single file ran 27 real-git cases serially in one vitest worker (~206s, a top critical-path file); it was split by describe block into three files that run in parallel workers. Helpers moved verbatim; no assertion changed.
import { bindPushDestination } from '../helpers/public-push-patterns'
import { expect } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * ★Owner rule 2026-10-22: nothing is pushed to the PUBLIC oss remote unless author +
 * committer are the vilmire noreply identity and the full pushed history is free of
 * personal paths. The repo's pre-push hook may be absent (installed daemon, fresh
 * worktree), so the Refinery's own `git push origin <commit>:refs/heads/main`
 * runs the checker itself, fail-closed, before sending anything.
 *
 * Local bare origins are explicitly public via remote.origin.adhdev-private=false.
 * Tests exercising private behavior explicitly override that local setting.
 */

export const GOOD = { name: 'vilmire', email: 'vilmire@users.noreply.github.com' }
export const BAD = { name: 'Test User', email: 'test@example.com' }
export const AUTO_PUBLISH_ON = { allowAutoPublishSubmoduleMainCommits: true } as const
// A PUBLIC remote additionally needs the owner's per-commit approval; these tests exercise the guard BEHIND it.
export const approved = (f: { localOnly: string }) => ({ ...AUTO_PUBLISH_ON, approvedPublishShas: [f.localOnly] })
export const cleanups: string[] = []
// Since 74da80102 the approval evaluator runs the public-push guard itself and a
// guard violation is part of the approval request: a blocked commit is refused
// BEFORE any push is attempted, even when its SHA is approved.
export function expectGuardBlockedBeforePush(entry: any, detail: string) {
  expect(entry.autoPublishAttempted).toBe(false)
  expect(entry.autoPublishSucceeded).toBeUndefined()
  expect(entry.autoPublishSkippedReason).toContain('publish_approval_required')
  expect(entry.publishApproval?.unapproved).toEqual([])
  expect(entry.publishApproval?.commits.some((c: any) => c.guardScan === 'blocked' && c.guardDetails.some((d: string) => d.includes(detail)))).toBe(true)
}

export function git(cwd: string, args: string[], id = BAD): string {
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...args], {
    cwd,
    encoding: 'utf-8',
    env: { ...process.env, GIT_AUTHOR_NAME: id.name, GIT_AUTHOR_EMAIL: id.email, GIT_COMMITTER_NAME: id.name, GIT_COMMITTER_EMAIL: id.email },
  }).trim()
}

export function fixture(opts: { originSubpath: string; id: typeof GOOD; content: string }) {
  const tmp = mkdtempSync(join(tmpdir(), 'refine-public-guard-'))
  cleanups.push(tmp)
  const origin = join(tmp, opts.originSubpath)
  mkdirSync(origin, { recursive: true })
  git(origin, ['init', '-q', '--bare', '-b', 'main'])
  const seed = join(tmp, 'seed')
  mkdirSync(seed)
  git(seed, ['init', '-q', '-b', 'main'], GOOD)
  writeFileSync(join(seed, 'mod.txt'), 'v1\n')
  git(seed, ['add', '.'], GOOD)
  git(seed, ['commit', '-q', '-m', 'seed'], GOOD)
  git(seed, ['push', '-q', origin, 'main'], GOOD)
  const base = join(tmp, 'base')
  mkdirSync(base)
  git(base, ['init', '-q', '-b', 'main'], GOOD)
  writeFileSync(join(base, 'top.txt'), 'top\n')
  git(base, ['add', '.'], GOOD)
  git(base, ['commit', '-q', '-m', 'root'], GOOD)
  git(base, ['submodule', 'add', '-q', origin, 'sub'], GOOD)
  mkdirSync(join(base, '.adhdev'), { recursive: true })
  writeFileSync(join(base, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FleetFixtureZ'] }))
  const sub = join(base, 'sub')
  git(sub, ['config', 'remote.origin.adhdev-private', 'false'])
  writeFileSync(join(sub, 'local-only.txt'), opts.content)
  git(sub, ['add', 'local-only.txt'], opts.id)
  git(sub, ['commit', '-q', '-m', 'sub local only'], opts.id)
  const localOnly = git(sub, ['rev-parse', 'HEAD'], opts.id)
  git(base, ['add', 'sub'], GOOD)
  git(base, ['commit', '-q', '-m', 'gitlink -> local only'], GOOD)
  const mergedTree = git(base, ['rev-parse', 'HEAD^{tree}'], GOOD)
  bindPushDestination(sub, origin, opts.originSubpath.endsWith('adhdev-providers') ? 'adhdev-providers' : 'oss')
  const originMain = () => execFileSync('git', ['rev-list', 'main'], { cwd: origin, encoding: 'utf-8' }).split('\n').filter(Boolean)
  return { base, sub, origin, mergedTree, localOnly, originMain }
}
