import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'

// Imported through the router barrel (like the sibling refine tests) so the
// re-export chain the daemon actually uses is covered too.
import {
  isRefineGeneratedVendorBundlePath,
  REFINE_GENERATED_VENDOR_BUNDLE_PATHS,
  rootRebaseResolvingGitlinks,
} from '../../src/commands/router'

/**
 * ★The sibling-branch vendor-bundle false-block (measured twice on 2026-09-18).
 *
 * Two branches both touch daemon-core, which `mcp-server` INLINES, so each
 * commits a re-bundled copy of the vendored output. The first to land advances
 * base's bundle; the second then rebases onto a base whose generated bundle
 * differs from its own and git reports a CONTENT CONFLICT inside the emitted
 * file. sync_base aborts, and because the shared failure path re-probes the
 * patch-equivalence gate for a richer hint, the refine surfaces as
 * `patch_equivalence_failed` / `patch_equivalence_classification` — with the
 * AUTHORED source diff byte-identical.
 *
 * These tests pin both directions:
 *   1. the authored source really is conflict-free (only the bundle conflicts),
 *   2. the driver completes the rebase and reports what it auto-resolved,
 *   3. ★a non-vendor content conflict still aborts (the fix is narrow),
 *   4. ★the resolution takes the BRANCH side, and the resulting bundle is
 *      deliberately STALE — which is what makes `check:vendor` (validation
 *      stage, registered in .adhdev/refine.json) the thing that verifies it.
 */

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim()
}

function initRepo(repo: string) {
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'main'])
  git(repo, ['config', 'user.email', 'test@example.com'])
  git(repo, ['config', 'user.name', 'Test User'])
}

function writeFile(repo: string, rel: string, content: string) {
  const abs = join(repo, rel)
  mkdirSync(dirname(abs), { recursive: true })
  writeFileSync(abs, content, 'utf-8')
}

const cleanups: string[] = []

function makeTmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'refine-generated-bundle-'))
  cleanups.push(dir)
  return dir
}

afterEach(() => {
  while (cleanups.length) {
    const dir = cleanups.pop()!
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

/** The vendored mcp-server bundle, as addressed from the cloud monorepo root. */
const BUNDLE_JS = 'packages/daemon-cloud/vendor/mcp-server/index.js'
const BUNDLE_MAP = 'packages/daemon-cloud/vendor/mcp-server/index.js.map'

/**
 * Build the two-sibling scenario and leave `main` advanced to sibling A.
 * Returns the repo plus base/branch heads. Sibling B is on branch `sibB`.
 */
function buildSiblingScenario(opts: { alsoConflictSource?: boolean; conflictMap?: boolean } = {}) {
  const repo = join(makeTmp(), 'root')
  initRepo(repo)

  // --- base -------------------------------------------------------------
  writeFile(repo, 'src/shared.ts', 'export const shared = 0\n')
  writeFile(repo, BUNDLE_JS, 'bundle v0\n')
  writeFile(repo, BUNDLE_MAP, '{"version":3,"mappings":"AAAA;v0"}\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'base'])
  const baseZero = git(repo, ['rev-parse', 'HEAD'])

  // --- sibling A: lands first, regenerating the bundle -------------------
  git(repo, ['checkout', '-q', '-b', 'sibA'])
  writeFile(repo, 'src/a.ts', 'export const a = 1\n')
  if (opts.alsoConflictSource) {
    // A genuine authored conflict on the SAME source line as sibling B.
    writeFile(repo, 'src/shared.ts', 'export const shared = 111\n')
  }
  writeFile(repo, BUNDLE_JS, 'bundle vA\n')
  if (opts.conflictMap) writeFile(repo, BUNDLE_MAP, '{"version":3,"mappings":"AAAA;vA-DIFFERENT"}\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'sibA'])

  // --- sibling B: branched off the SAME base, also regenerating ----------
  git(repo, ['checkout', '-q', baseZero])
  git(repo, ['checkout', '-q', '-b', 'sibB'])
  writeFile(repo, 'src/b.ts', 'export const b = 2\n')
  if (opts.alsoConflictSource) {
    writeFile(repo, 'src/shared.ts', 'export const shared = 222\n')
  }
  writeFile(repo, BUNDLE_JS, 'bundle vB\n')
  writeFile(repo, BUNDLE_MAP, '{"version":3,"mappings":"AAAA;vB-ALSO-DIFFERENT"}\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-q', '-m', 'sibB'])

  // --- main advances to sibling A (it merged first) -----------------------
  git(repo, ['checkout', '-q', 'main'])
  git(repo, ['merge', '-q', '--ff-only', 'sibA'])
  const baseHead = git(repo, ['rev-parse', 'HEAD'])

  git(repo, ['checkout', '-q', 'sibB'])
  return { repo, baseHead }
}

describe('generated vendor bundle path policy', () => {
  it('matches the emitted bundle dirs and NOT the seqscribe submodule', () => {
    expect(isRefineGeneratedVendorBundlePath(BUNDLE_JS)).toBe(true)
    expect(isRefineGeneratedVendorBundlePath(BUNDLE_MAP)).toBe(false)
    expect(isRefineGeneratedVendorBundlePath('oss/packages/daemon-standalone/vendor/mcp-server/index.js')).toBe(true)
    // As addressed from inside the oss submodule checkout (its own root IS oss).
    expect(isRefineGeneratedVendorBundlePath('packages/daemon-standalone/vendor/mcp-server/index.js')).toBe(true)

    // ★`oss/vendor/seqscribe` is a git SUBMODULE, not build output. A blanket
    // `vendor/**` rule would have swallowed it; gitlinks must keep going through
    // the gitlink convergence machinery instead of being resolved to a side.
    expect(isRefineGeneratedVendorBundlePath('oss/vendor/seqscribe')).toBe(false)
    expect(isRefineGeneratedVendorBundlePath('vendor/seqscribe')).toBe(false)
    // Authored source is never a generated bundle.
    expect(isRefineGeneratedVendorBundlePath('oss/packages/daemon-core/src/mesh/mesh-refine-gates.ts')).toBe(false)
  })

  it('normalizes win32 separators (git emits "/" but callers may pass native paths)', () => {
    expect(isRefineGeneratedVendorBundlePath(BUNDLE_JS.replace(/\//g, '\\'))).toBe(true)
  })

  /**
   * ★Counts the scanned set rather than trusting the list looks right. Every
   * entry must be verified by a check-vendor-drift gate — an unverified entry
   * would be auto-resolved and never checked for staleness.
   */
  it('lists exactly the vendor dirs the drift gates verify', () => {
    // ★This package is built in TWO checkout shapes and the gate must hold in both.
    //
    //   - nested (proprietary `adhdev-cloud`): this file sits at
    //     `<root>/oss/packages/daemon-core/test/commands/`, so BOTH drift scripts
    //     exist — `<root>/scripts/…` and `<root>/oss/scripts/…`.
    //   - standalone (public `vilmire/adhdev`, which is what oss CI checks out):
    //     `oss/` IS the root, so only `<ossRoot>/scripts/…` exists. There is no
    //     proprietary root above it, and walking up five levels leaves the
    //     checkout entirely.
    //
    // The old five-level walk-up assumed the nested shape unconditionally, so oss
    // CI died on `ENOENT /home/runner/work/adhdev/scripts/check-vendor-drift.mjs`
    // while the same test passed locally (measured 2026-09-18). That is the
    // "OSS tests must not read proprietary sources" class: the ROOT script is
    // cloud-only (its three entries are all `packages/daemon-cloud/vendor/…`) and
    // is legitimately absent from the public repo.
    const ossRoot = join(__dirname, '..', '..', '..', '..')
    const cloudRoot = join(ossRoot, '..')

    const readVendorPaths = (script: string): string[] => {
      const src = readFileSync(script, 'utf-8')
      const block = /const VENDOR_PATHS = \[([\s\S]*?)\]/.exec(src)
      expect(block, `VENDOR_PATHS not found in ${script}`).toBeTruthy()
      return [...block![1].matchAll(/'([^']+)'/g)].map(m => m[1])
    }

    // The oss-side gate is present in BOTH shapes, so it is always asserted.
    const ossVerified = readVendorPaths(join(ossRoot, 'scripts', 'check-vendor-drift.mjs'))
    expect(ossVerified.length).toBe(2)
    for (const p of ossVerified) {
      expect(isRefineGeneratedVendorBundlePath(`${p}/index.js`)).toBe(true)
      expect(isRefineGeneratedVendorBundlePath(`oss/${p}/index.js`)).toBe(true)
    }

    // The root-side gate exists only in the nested checkout. When it is there the
    // FULL count is still asserted exactly — nothing is relaxed in the shape that
    // can check it; the standalone shape simply has nothing to read.
    // The list still has to account for EVERY entry in both shapes, so split it on
    // the one thing that identifies a cloud entry without reading the cloud repo:
    // its `packages/daemon-cloud/` prefix. The counts below stay exact — the
    // standalone shape loses the ability to cross-check the cloud entries against
    // the real script, not the ability to count them.
    const cloudEntries = REFINE_GENERATED_VENDOR_BUNDLE_PATHS.filter(p => p.startsWith('packages/daemon-cloud/'))
    const ossEntries = REFINE_GENERATED_VENDOR_BUNDLE_PATHS.filter(p => !p.startsWith('packages/daemon-cloud/'))
    // 3 cloud copies + 2 oss copies in both spellings = 7 entries, in either shape.
    expect(cloudEntries.length).toBe(3)
    expect(ossEntries.length).toBe(ossVerified.length * 2)
    expect(REFINE_GENERATED_VENDOR_BUNDLE_PATHS.length).toBe(cloudEntries.length + ossVerified.length * 2)

    const rootScript = join(cloudRoot, 'scripts', 'check-vendor-drift.mjs')
    if (!existsSync(rootScript)) return // standalone: the cloud gate is not in this repo to read

    // Nested only: cross-check the cloud entries against the gate that verifies them.
    const rootVerified = readVendorPaths(rootScript)
    expect(rootVerified.length).toBe(cloudEntries.length)
    expect([...rootVerified].sort()).toEqual([...cloudEntries].sort())
    for (const p of rootVerified) expect(isRefineGeneratedVendorBundlePath(`${p}/index.js`)).toBe(true)
  })
})

describe('sync_base rebase over a regenerated vendor bundle', () => {
  it('★reproduces the false-block: only the generated bundle conflicts, the source does not', () => {
    const { repo, baseHead } = buildSiblingScenario({ conflictMap: true })

    // Undriven `git rebase` — the pre-fix behaviour.
    let failed = false
    try {
      execFileSync('git', ['rebase', baseHead], { cwd: repo, stdio: 'pipe' })
    } catch {
      failed = true
    }
    expect(failed, 'plain rebase must abort on the bundle conflict (the reported defect)').toBe(true)

    const conflicts = git(repo, ['diff', '--name-only', '--diff-filter=U'])
      .split('\n').map(s => s.trim()).filter(Boolean)
    expect(conflicts).toEqual([BUNDLE_JS, BUNDLE_MAP])

    // ★The authored source applied cleanly — the block is purely generated output.
    expect(conflicts.every(p => p.startsWith('packages/daemon-cloud/vendor/'))).toBe(true)

    try { execFileSync('git', ['rebase', '--abort'], { cwd: repo, stdio: 'ignore' }) } catch { /* ignore */ }
  })

  it('aborts when a vendor source map needs explicit conflict resolution', () => {
    const { repo, baseHead } = buildSiblingScenario({ conflictMap: true })
    const branch = git(repo, ['rev-parse', 'HEAD'])
    const result = rootRebaseResolvingGitlinks(repo, baseHead, [])
    expect(result.ok).toBe(false)
    expect(result.reason).toBe('non_gitlink_conflict')
    expect(result.conflictPaths).toContain(BUNDLE_MAP)
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(branch)
    expect(git(repo, ['status', '--porcelain'])).toBe('')
  })

  it('★resolves the bundle conflict, completes the rebase, and reports what it resolved', () => {
    const { repo, baseHead } = buildSiblingScenario()

    // Zero gitlink resolutions — exactly the reported case (no submodule divergence).
    const result = rootRebaseResolvingGitlinks(repo, baseHead, [])

    expect(result.ok, `rebase should complete; reason=${result.reason}`).toBe(true)
    expect(result.resolvedGeneratedBundlePaths).toEqual([BUNDLE_JS])

    // No rebase left in progress, nothing unmerged.
    expect(git(repo, ['diff', '--name-only', '--diff-filter=U'])).toBe('')
    expect(git(repo, ['status', '--porcelain'])).toBe('')

    // Base is now a strict ancestor: the branch is linear on top of it.
    expect(git(repo, ['merge-base', baseHead, 'HEAD'])).toBe(baseHead)

    // ★Both siblings' authored source survived the rebase.
    expect(readFileSync(join(repo, 'src/a.ts'), 'utf-8')).toContain('a = 1')
    expect(readFileSync(join(repo, 'src/b.ts'), 'utf-8')).toContain('b = 2')

    // ★No conflict markers were committed into the bundle.
    const bundle = readFileSync(join(repo, BUNDLE_JS), 'utf-8')
    expect(bundle).not.toContain('<<<<<<<')
    expect(bundle).not.toContain('>>>>>>>')
  })

  it('★takes the BRANCH side, leaving a bundle that is stale-by-design for check:vendor to catch', () => {
    const { repo, baseHead } = buildSiblingScenario()
    const result = rootRebaseResolvingGitlinks(repo, baseHead, [])
    expect(result.ok).toBe(true)

    // The branch's own bundle won — NOT base's, and not a hand-merge of the two.
    expect(readFileSync(join(repo, BUNDLE_JS), 'utf-8')).toBe('bundle vB\n')

    // ★This is deliberately STALE: the tree now holds BOTH siblings' source, so a
    // bundle rebuilt from it would be neither 'vA' nor 'vB'. That staleness is real
    // and is exactly what `check:vendor` rebuilds-and-diffs to catch in the
    // validation stage, which runs after sync_base and before patch_equivalence.
    // The safety claim is NOT "the bundle is right"; it is "a wrong bundle cannot
    // reach main, because a separate registered gate rebuilds it".
    expect(readFileSync(join(repo, 'src/a.ts'), 'utf-8')).toContain('a = 1')
    expect(readFileSync(join(repo, 'src/b.ts'), 'utf-8')).toContain('b = 2')
  })

  it('★still aborts on a genuine authored conflict (the fix is narrow, not a blanket -X theirs)', () => {
    const { repo, baseHead } = buildSiblingScenario({ alsoConflictSource: true })

    const result = rootRebaseResolvingGitlinks(repo, baseHead, [])

    expect(result.ok, 'a real source conflict must NOT be auto-resolved').toBe(false)
    expect(result.reason).toBe('non_gitlink_conflict')
    expect(result.conflictPaths).toContain('src/shared.ts')

    // Fail-safe: the rebase was aborted, leaving the worktree clean for review.
    expect(git(repo, ['status', '--porcelain'])).toBe('')
    expect(git(repo, ['rev-parse', 'HEAD'])).toBe(git(repo, ['rev-parse', 'sibB']))
  })
})

it('the Refinery vendor gate rejects map-only drift for HEAD and the prospective tree', () => {
  const repo = join(makeTmp(), 'vendor-gate')
  initRepo(repo)
  const scripts = join(__dirname, '..', '..', '..', '..', 'scripts')
  for (const script of ['check-vendor-drift.mjs', 'vendor-drift-target.mjs']) {
    writeFile(repo, 'scripts/' + script, readFileSync(join(scripts, script), 'utf8'))
  }
  writeFile(repo, 'scripts/build-if-stale.mjs', 'export const buildWorkspacesIfStale = async () => {};\n')
  writeFile(repo, 'scripts/vendor-build-chain.mjs', 'export const vendorBuildChainFor = () => [];\n')
  writeFile(repo, 'scripts/pinned-dep-base.mjs', 'export const VENDOR_COMMIT_BUILD_ENV = "FIXTURE_BUILD";\n')
  const vendor = 'packages/daemon-standalone/vendor/mcp-server/index.js'
  const map = vendor + '.map'
  writeFile(repo, 'package.json', JSON.stringify({ private: true, workspaces: ['packages/daemon-standalone'] }))
  writeFile(repo, 'packages/daemon-standalone/package.json', JSON.stringify({
    name: 'fixture', scripts: { 'bundle:vendor': 'node bundle.mjs' },
  }))
  writeFile(repo, 'packages/daemon-standalone/bundle.mjs',
    'import { copyFileSync } from "node:fs"; copyFileSync("fresh.map", "vendor/mcp-server/index.js.map");\n')
  writeFile(repo, vendor, 'runtime bytes\n')
  writeFile(repo, map, '{"version":3,"mappings":"AAAA"}\r\n')
  writeFile(repo, 'packages/daemon-standalone/fresh.map', '{"version":3,"mappings":"AAAA"}\n')
  git(repo, ['add', '-A'])
  git(repo, ['commit', '-qm', 'Commit stale map'])
  const runGate = (...args: string[]) => execFileSync(process.execPath, ['scripts/check-vendor-drift.mjs', ...args], {
    cwd: repo, stdio: 'pipe',
  })
  expect(runGate).toThrow(/vendored copy\/copies are stale/)
  expect(runGate.bind(null, '--tree', git(repo, ['rev-parse', 'HEAD^{tree}']))).toThrow(/vendored copy\/copies are stale/)
  git(repo, ['add', map])
  expect(runGate.bind(null, '--tree', git(repo, ['write-tree']))).not.toThrow()
  git(repo, ['commit', '-qm', 'Regenerate source map'])
  expect(runGate).not.toThrow()
})
