/**
 * Low-level git readers and gitlink gates shared by the Refinery's submodule
 * paths.
 *
 * Extracted verbatim from `mesh-refine-gates.ts` (pure move — no behaviour
 * change) so that `mesh-refine-submodule-converge.ts` can use the readers
 * without importing the gates module back (which would be circular), and —
 * as of the file-size decomposition that moved `truncateValidationOutput`
 * and `runMeshRefineSubmoduleReachabilityGate` here — so `mesh-refine-gates.ts`
 * itself can stay under the repo's file-size gate. `mesh-refine-gates.ts`
 * re-exports this module wholesale (`export *`), so existing importers of
 * the gates module are unaffected; nothing here imports the gates module back.
 */
import * as fs from 'fs';
import { execFileSync } from 'node:child_process';
import { devNull } from 'node:os';
import { resolve as pathResolve } from 'path';

import { LOG } from '../logging/logger.js';

import { gitChildEnv, GIT_LOCAL_TIMEOUT_MS, GIT_NETWORK_TIMEOUT_MS } from '../git/git-locale.js';
import { checkPush as checkPublicPush, resolvePushPolicy, PublishDestinationError, pushDestinations, publicPushRepoKeys, publicPushPendingCommits, loadPublicPushPatternsForRepo, readPushIntegrationBase } from '../git/public-push-guard.mjs';
import { resolveWin32Executable } from '../cli-adapters/resolve-executable.js';
import { resolveSubmoduleDefaultBranch } from './worktree-bootstrap-config.js';
import { pushRefineryPinnedCommit } from './mesh-refine-pinned-push.js';
import { isClassEnabled } from '../approval-policy/policy-store.js';
import { describeStandingPublish, type StandingPublishApproval, type StandingPublishContext } from '../approval-policy/standing-publish.js';

export const GIT = process.platform === 'win32' ? resolveWin32Executable('git') : 'git';

/*
 * ★GIT CALL-SITE DISCIPLINE for this module — same rule, and the same reason, as
 * the sibling `mesh-refine-submodule-converge.ts` (which carries the long-form note): every
 * `execFileSync` below is SYNCHRONOUS and blocks the daemon's ENTIRE event loop
 * for its whole duration — heartbeat, status reporting and the WS bridge
 * included. Node's default `timeout: 0` means "no bound", so one unreachable
 * remote freezes the daemon indefinitely and the coordinator marks a LIVE node
 * dead.
 *
 * This module was the adjacent gap left by that fix: {@link ensureSubmoduleCommitLocal}
 * runs three `git fetch` strategies against a path that can be a network remote,
 * with `protocol.file.allow=always` set. Reproduced in exactly that shape here:
 * the strategy-3 fetch against a blackhole remote (10.255.255.1) had NOT returned
 * after 30s with `timeout: 0` and fired ZERO of the ~300 expected 100ms heartbeat
 * ticks, while the identical call with a timeout returned at its bound.
 *
 * The bounds themselves (30s network / 15s local) live in `../git/git-locale.ts`
 * beside `gitChildEnv()`, so this module and `router-refine.ts` share one value
 * and one rationale. `gitChildEnv()` is applied for the reason every other git
 * call site in this package applies it: an inherited `GIT_DIR` overrides both
 * `-C` and `cwd`, so these commands would silently read — and fetch into — a
 * DIFFERENT repository.
 */
// All ancestry decisions use real objects, including approval and containment.
const realGitEnv = () => ({ ...gitChildEnv(), GIT_NO_REPLACE_OBJECTS: '1', GIT_GRAFT_FILE: devNull });
const realGitArgs = (args: string[]) => ['--no-replace-objects', '-c', 'core.useReplaceRefs=false', ...args];

export const REFINE_PATCH_EQUIVALENCE_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

// Head+tail budget (was head-only 2000 chars — see REFINE-LOG-TRUNCATION). A
// gate command's failing assertion (e.g. "Test Files 1 failed") lands at the
// END of stdout/stderr, but a head-only cut kept only the command-startup
// prelude (sibling-daemon banners, git "empty repository" warnings) and threw
// away the verdict every time. Applied uniformly across all six call sites
// (not just the failing-gate path): the six sites mix genuine gate-command
// runs with rare exception handlers, and splitting the budget by call site
// would require guessing which callers are "hot" vs "rare" without evidence.
// A short passing output is unaffected either way (values under the budget
// are returned unmodified), so the uniform 8000 does not grow the common-case
// payload. Downstream cap: MESH_COMPLETION_SURFACE_MAX_CHARS = 16_000 in
// mesh-events-utils.ts comfortably exceeds this 8000 budget, so nothing is
// re-truncated on the way to the coordinator.
const REFINE_VALIDATION_SUMMARY_HEAD_CHARS = 2_000;
const REFINE_VALIDATION_SUMMARY_TAIL_CHARS = 6_000;
const REFINE_VALIDATION_SUMMARY_CHARS = REFINE_VALIDATION_SUMMARY_HEAD_CHARS + REFINE_VALIDATION_SUMMARY_TAIL_CHARS;

export function truncateValidationOutput(value: unknown): string {
    const text = typeof value === 'string' ? value : value == null ? '' : String(value);
    if (text.length <= REFINE_VALIDATION_SUMMARY_CHARS) return text;
    const head = text.slice(0, REFINE_VALIDATION_SUMMARY_HEAD_CHARS);
    const tail = text.slice(text.length - REFINE_VALIDATION_SUMMARY_TAIL_CHARS);
    const omitted = text.length - REFINE_VALIDATION_SUMMARY_HEAD_CHARS - REFINE_VALIDATION_SUMMARY_TAIL_CHARS;
    return `${head}\n[... ${omitted} chars omitted ...]\n${tail}`;
}

/** The gitlink (mode 160000) paths whose recorded commit differs between two refs. */
export function readChangedGitlinkPaths(repoRoot: string, fromRef: string, toRef: string): string[] {
    try {
        const output = execFileSync(GIT, ['--no-replace-objects', 'diff', '--raw', '--no-abbrev', fromRef, toRef], {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: REFINE_PATCH_EQUIVALENCE_OUTPUT_LIMIT_BYTES,
            timeout: GIT_LOCAL_TIMEOUT_MS,
            windowsHide: true,
            env: realGitEnv(),
        });
        const paths = new Set<string>();
        for (const line of output.split('\n')) {
            if (!line.trim()) continue;
            const metaAndPath = line.split('\t');
            const meta = metaAndPath[0] || '';
            const path = metaAndPath[metaAndPath.length - 1]?.trim();
            if (!path) continue;
            const parts = meta.split(/\s+/);
            if (parts[0]?.includes('160000') || parts[1]?.includes('160000')) {
                paths.add(path);
            }
        }
        return [...paths].sort();
    } catch {
        return [];
    }
}

/** The submodule commit a ref's tree records at `path`, or undefined. */
export function readTreeObject(repoRoot: string, ref: string, path: string): string | undefined {
    try {
        const output = execFileSync(GIT, ['--no-replace-objects', 'ls-tree', ref, '--', path], {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: 1024 * 1024,
            timeout: GIT_LOCAL_TIMEOUT_MS,
            windowsHide: true,
            env: realGitEnv(),
        }).trim();
        const match = output.match(/\bcommit\s+([0-9a-f]{40})\b/i);
        return match?.[1];
    } catch {
        return undefined;
    }
}

/**
 * Tri-state result of an ancestry probe: answered yes, answered no, or COULD NOT
 * BE ANSWERED. See {@link probeGitAncestry} for why the third state must exist.
 */
export type GitAncestryProbe = true | false | 'undeterminable';

/**
 * Whether every ref/object named in `refs` resolves inside `cwd`. A missing
 * object is the difference between "not an ancestor" and "we cannot tell".
 */
function gitRefsResolvable(cwd: string, refs: string[]): boolean {
    for (const ref of refs) {
        if (!ref) return false;
        try {
            execFileSync(GIT, ['--no-replace-objects', 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd, stdio: 'ignore', timeout: GIT_LOCAL_TIMEOUT_MS, windowsHide: true, env: realGitEnv() });
        } catch {
            return false;
        }
    }
    return true;
}

/**
 * `merge-base --is-ancestor` as a THREE-state probe.
 *
 * ★The two-state predecessor (`execGitOk`, in mesh-refine-gates.ts) is the
 * 2026-08-22 false-block: it ran `merge-base --is-ancestor <commit>
 * refs/remotes/origin/main` and folded EVERY non-zero exit into `false`. git
 * exits non-zero both for "no, not an ancestor" (exit 1) and for "fatal: Not a
 * valid object name" / a missing `refs/remotes/origin/main` — i.e. "we could not
 * judge". The classifier then published `reachableFromOriginMain: false`, which
 * reads as *proof of an unpublished submodule commit* and blocks the branch. In
 * that incident the commit was already on the submodule's `refs/heads/main`;
 * only the repo being probed lacked the object.
 *
 * So: resolve every ref FIRST. If any is missing → `'undeterminable'`, never
 * `false`. Only a clean exit-1 from a probe whose operands both exist is a real
 * "not an ancestor" — and that answer still blocks, exactly as before.
 */
export function probeGitAncestry(cwd: string, ancestor: string, descendant: string): GitAncestryProbe {
    try {
        if (!fs.existsSync(cwd)) return 'undeterminable';
    } catch {
        return 'undeterminable';
    }
    if (!gitRefsResolvable(cwd, [ancestor, descendant])) return 'undeterminable';
    try {
        execFileSync(GIT, ['--no-replace-objects', 'merge-base', '--is-ancestor', ancestor, descendant], { cwd, stdio: 'ignore', timeout: GIT_LOCAL_TIMEOUT_MS, windowsHide: true, env: realGitEnv() });
        return true;
    } catch (e: any) {
        // Both operands resolved above, so exit 1 is git's real "no". Anything
        // else (signal, spawn failure, unexpected status) is not an answer.
        return e?.status === 1 ? false : 'undeterminable';
    }
}

type SubmoduleGitlinkReachability = {
    path: string;
    baseCommit?: string;
    branchCommit?: string;
    fastForward?: boolean;
    reachableFromOriginMain?: boolean;
    undeterminable?: Array<'fastForward' | 'reachableFromOriginMain'>;
    probedRepo?: string;
};

/**
 * Fast-forward + default-branch reachability for ONE changed gitlink, as
 * tri-state evidence.
 *
 * ★`probeRoot` is the refine node's WORKTREE, not the base repo. `<base>/<path>`
 * and `<worktree>/<path>` are independent checkouts with separate object stores
 * and separate remote-tracking refs; the base mirror routinely lacks the
 * branch-side submodule commit and carries a stale `origin/<defaultBranch>`.
 * Probing it is the 2026-08-22 false-block, where a commit already on the
 * submodule's default branch was reported unreachable.
 *
 * `baseRepoRoot` is still needed as the FETCH SOURCE: the base-side gitlink commit
 * may only exist in the base checkout, so — same discipline the gate body already
 * follows — {@link ensureSubmoduleCommitLocal} pulls both commits into the probed
 * store first, so a merely-absent object cannot degrade the probe.
 *
 * `defaultBranch` generalizes the previously hardcoded `origin/main` (resolve it
 * with {@link resolveSubmoduleDefaultBranch} — `.gitmodules` → local remote HEAD
 * → remote-advertised HEAD → `'main'` fallback); omitted callers keep probing
 * `origin/main`, byte-identical to the prior behavior.
 *
 * An unanswerable probe leaves its boolean UNDEFINED and records the probe name in
 * `undeterminable`; it is never reported as `false`.
 */
export function probeSubmoduleGitlinkReachability(input: {
    path: string;
    baseCommit?: string;
    branchCommit?: string;
    probeRoot: string;
    baseRepoRoot: string;
    defaultBranch?: string;
}): SubmoduleGitlinkReachability {
    const { path, baseCommit, branchCommit, probeRoot, baseRepoRoot, defaultBranch } = input;
    const submoduleRepo = pathResolve(probeRoot, path);
    const baseSubmoduleRepo = pathResolve(baseRepoRoot, path);
    if (baseCommit) ensureSubmoduleCommitLocal(submoduleRepo, baseSubmoduleRepo, baseCommit);
    if (branchCommit) ensureSubmoduleCommitLocal(submoduleRepo, baseSubmoduleRepo, branchCommit);

    let fastForward: boolean | undefined;
    let reachableFromOriginMain: boolean | undefined;
    const undeterminable: Array<'fastForward' | 'reachableFromOriginMain'> = [];
    if (branchCommit) {
        if (baseCommit) {
            const ff = probeGitAncestry(submoduleRepo, baseCommit, branchCommit);
            if (ff === 'undeterminable') undeterminable.push('fastForward');
            else fastForward = ff;
        }
        const reach = probeGitAncestry(submoduleRepo, branchCommit, `refs/remotes/origin/${defaultBranch || 'main'}`);
        if (reach === 'undeterminable') undeterminable.push('reachableFromOriginMain');
        else reachableFromOriginMain = reach;
    }
    return {
        path, baseCommit, branchCommit, fastForward, reachableFromOriginMain,
        ...(undeterminable.length ? { undeterminable } : {}),
        probedRepo: submoduleRepo,
    };
}

/**
 * ★The loud warning text for an unanswerable submodule reachability probe, or
 * undefined when every probe was answered. Kept next to {@link probeGitAncestry}
 * because it exists to preserve that function's third state all the way to the
 * operator: this means "we could not judge", NOT "the commit is unpublished" and
 * NOT "nothing to converge". The 2026-08-22 false-block was exactly this signal
 * folded into a plain `reachableFromOriginMain: false`.
 */
export function buildSubmoduleReachabilityUndeterminableWarning(
    nodeId: string,
    evidence: {
        submoduleGitlinks?: Array<{ path: string; branchCommit?: string; probedRepo?: string; undeterminable?: string[] }>;
        submoduleReachabilityUndeterminable?: boolean;
    },
): string | undefined {
    if (!evidence.submoduleReachabilityUndeterminable) return undefined;
    const entries = (evidence.submoduleGitlinks || [])
        .filter(g => (g.undeterminable || []).includes('reachableFromOriginMain'))
        .map(g => `${g.path}@${(g.branchCommit || '?').slice(0, 12)} (probed: ${g.probedRepo || 'unknown'})`)
        .join(', ');
    return `[Refinery] Could NOT determine submodule gitlink reachability from submodule origin/main for node ${nodeId} — `
        + `probe had NO ANSWER (missing commit object and/or missing refs/remotes/origin/main in the probed repo). `
        + `"undeterminable", NOT "unpublished" and NOT "nothing to converge": ${entries}`;
}

/** {@link buildSubmoduleReachabilityUndeterminableWarning}, emitted via LOG.warn when it applies. */
export function warnRefineSubmoduleUndeterminable(nodeId: string, evidence: any): void {
    const message = buildSubmoduleReachabilityUndeterminableWarning(nodeId, evidence);
    if (message) LOG.warn('Mesh', message);
}

/** Whether `commit` is a commit object present in the submodule's local object store. */
export function submoduleCommitPresent(submoduleRepoPath: string, commit: string): boolean {
    if (!commit) return false;
    try {
        execFileSync(GIT, ['--no-replace-objects', 'cat-file', '-e', `${commit}^{commit}`], { cwd: submoduleRepoPath, stdio: 'ignore', timeout: GIT_LOCAL_TIMEOUT_MS, windowsHide: true, env: realGitEnv() });
        return true;
    } catch {
        return false;
    }
}

/**
 * Best-effort: ensure `commit` exists in the submodule repo at `submoduleRepoPath`
 * by fetching it from the base repo's submodule checkout (a sibling working copy on
 * the same machine) when it is missing. Returns true when the commit is present
 * afterwards. A no-op (true) when it is already present; false when the source path
 * does not exist or every fetch strategy failed. Never throws — the caller's
 * classification then reports `undeterminable` rather than claiming "not diverged".
 *
 * ★Three strategies, in order, because ONE refspec is not enough:
 *
 *   1. `+refs/heads/*` — cheap and portable, but structurally blind to the common
 *      case. A submodule checkout is normally on a **detached HEAD**, and the base
 *      workspace routinely has NO local branch pointing at the commit its root
 *      tree records. This refspec then cannot name the object at all, and the
 *      historical single-strategy implementation silently gave up here — the exact
 *      false-block this function was extended to fix. Detached HEAD is the normal
 *      state of a submodule checkout, not an edge case.
 *   2. `HEAD` + all refs (`refs/*`) — reaches the detached-HEAD commit itself plus
 *      anything under refs/ that `refs/heads/*` missed (tags, remote-tracking refs,
 *      other worktrees' refs). Covers the case above whenever the wanted commit is
 *      the base checkout's HEAD or is reachable from any of its refs.
 *   3. The exact SHA, with `uploadpack.allowAnySHA1InWant` forced on the SOURCE
 *      side via `--upload-pack`. Some gits refuse a bare-sha want without it; we
 *      set it for this one invocation rather than mutating the base repo's config.
 *      This is the last resort that works even when the object is reachable from
 *      nothing at all in the base repo (e.g. only from its index/reflog).
 *
 * Each strategy is tried only while the commit is still missing, so the common
 * (already-present / strategy-1-suffices) path costs no extra git spawns.
 */
export function ensureSubmoduleCommitLocal(submoduleRepoPath: string, baseSubmoduleRepoPath: string, commit: string): boolean {
    if (!commit) return false;
    const present = (): boolean => {
        try {
            execFileSync(GIT, ['--no-replace-objects', 'cat-file', '-e', `${commit}^{commit}`], { cwd: submoduleRepoPath, stdio: 'ignore', timeout: GIT_LOCAL_TIMEOUT_MS, windowsHide: true, env: realGitEnv() });
            return true;
        } catch {
            return false;
        }
    };
    if (present()) return true;
    try {
        if (!fs.existsSync(submoduleRepoPath) || !fs.existsSync(baseSubmoduleRepoPath)) return false;
    } catch {
        return false;
    }

    const strategies: string[][] = [
        // 1. All local branches (historical behaviour).
        ['fetch', '-q', baseSubmoduleRepoPath, '+refs/heads/*:refs/adhdev-refine-base/*'],
        // 2. The base checkout's detached HEAD plus every ref it has.
        ['fetch', '-q', baseSubmoduleRepoPath, 'HEAD', '+refs/*:refs/adhdev-refine-base-all/*'],
        // 3. The exact object, allowing a bare-sha want on the source side.
        ['fetch', '-q', '--upload-pack', 'git -c uploadpack.allowAnySHA1InWant=true upload-pack', baseSubmoduleRepoPath, commit],
    ];
    for (const args of strategies) {
        try {
            // ★NETWORK timeout, not local: `baseSubmoduleRepoPath` is normally a
            // sibling path on the same machine, but `git fetch` accepts any
            // transport and this call runs with `protocol.file.allow=always`, so a
            // remote-backed or network-mounted source reaches the wire. Unbounded,
            // one such source freezes the whole daemon (see the module note above).
            execFileSync(GIT, ['--no-replace-objects', '-c', 'protocol.file.allow=always', ...args], {
                cwd: submoduleRepoPath,
                stdio: ['ignore', 'ignore', 'pipe'],
                timeout: GIT_NETWORK_TIMEOUT_MS,
                windowsHide: true,
                env: realGitEnv(),
            });
        } catch { /* try the next strategy */ }
        if (present()) return true;
    }
    return false;
}

/**
 * Per-path detail for the changed gitlinks inspected by the trivial-ff
 * evaluation. Lives here (rather than in mesh-refine-gates.ts) next to the
 * probes that populate it.
 */
type GitlinkFastForwardDetail = {
    path: string;
    baseCommit?: string;
    branchCommit?: string;
    /**
     * True only when the ancestry probe ANSWERED yes. An unanswerable probe is
     * false here (it is not a proven fast-forward, so it must block) and is
     * additionally flagged via `fastForwardUndeterminable` — do not read
     * `fastForward: false` alone as "diverged".
     */
    fastForward: boolean;
    /**
     * Set when the fast-forward probe could not be answered at all (a gitlink
     * commit missing from the local submodule object store, or a missing
     * submodule checkout) — "we could not judge", NOT "these diverged".
     */
    fastForwardUndeterminable?: boolean;
};

/**
 * Check, inside a submodule repo, whether `baseCommit` is an ancestor of
 * `branchCommit` (i.e. advancing the gitlink from base→branch is a pure
 * fast-forward), as a THREE-state probe.
 *
 * ★This was the third recurrence of one class of defect (after
 * `isSubmoduleDivergedSibling` and `execGitOk`): a `cat-file -e` presence check
 * and a `merge-base --is-ancestor` answer sharing ONE `catch { return false }`.
 * git exits non-zero for two categorically different things — "no, not an
 * ancestor" (exit 1, both operands real) and "I could not look" (missing object,
 * missing checkout, spawn failure). Folding them together turns a merely-absent
 * object into a positive claim of divergence, which the trivial-ff evaluation
 * then reported as `diverged_gitlinks:<path>` — a statement about the history
 * that was never measured. It is fail-closed (nothing is wrongly merged) but it
 * MISDIAGNOSES: a coordinator reading "diverged" rebases a submodule that never
 * diverged, which is exactly the wasted work this class of fix exists to stop.
 *
 * So the presence check and the ancestry answer are separated: only a clean
 * exit-1 from a probe whose operands both resolve is a real `false`. Everything
 * else is `'undeterminable'`, and callers must keep blocking on it while
 * reporting it as "could not judge", never as "diverged". Delegates to
 * {@link probeGitAncestry}, the shared tri-state probe landed for `execGitOk`.
 */
export function probeSubmoduleFastForward(submoduleRepoPath: string, baseCommit: string, branchCommit: string): GitAncestryProbe {
    if (!baseCommit || !branchCommit) return 'undeterminable';
    if (baseCommit === branchCommit) return true;
    return probeGitAncestry(submoduleRepoPath, baseCommit, branchCommit);
}

/**
 * Two-state view of {@link probeSubmoduleFastForward} for call sites that only
 * need "is it safe to treat this gitlink as a proven fast-forward?". An
 * unanswerable probe is NOT a proven fast-forward, so it collapses to false —
 * identical to the historical behaviour, and deliberately conservative.
 *
 * ★Do NOT use this where the answer is reported to an operator as a *reason*.
 * There, use the tri-state probe so "undeterminable" stays distinguishable from
 * "diverged" — that distinction is the entire point of the tri-state.
 */
export function isSubmoduleFastForward(submoduleRepoPath: string, baseCommit: string, branchCommit: string): boolean {
    return probeSubmoduleFastForward(submoduleRepoPath, baseCommit, branchCommit) === true;
}

/**
 * ★The loud warning text for a gitlink whose fast-forward probe had NO ANSWER,
 * or undefined when every gitlink was judged. Sibling of
 * {@link buildSubmoduleReachabilityUndeterminableWarning}, and it exists for the
 * same reason: to carry the third state all the way to the operator instead of
 * letting it read as `diverged_gitlinks`. "We could not judge" is not "these
 * diverged" — the fix for the first is to fetch the missing object, the fix for
 * the second is to rebase, and telling them apart is what saves a wasted rebase.
 */
export function buildGitlinkFastForwardUndeterminableWarning(
    label: string,
    gitlinks: GitlinkFastForwardDetail[],
): string | undefined {
    const entries = gitlinks.filter(entry => entry.fastForwardUndeterminable);
    if (entries.length === 0) return undefined;
    const detail = entries
        .map(entry => `${entry.path} (base=${(entry.baseCommit || '?').slice(0, 12)} branch=${(entry.branchCommit || '?').slice(0, 12)})`)
        .join(', ');
    return `[Refinery] Could NOT determine submodule gitlink fast-forward for ${label} — `
        + `ancestry probe had NO ANSWER (a gitlink commit is missing from the local submodule object store, `
        + `or the submodule checkout is absent). "undeterminable", NOT "diverged": ${detail}`;
}

/** {@link buildGitlinkFastForwardUndeterminableWarning}, emitted via LOG.warn when it applies. */
export function warnGitlinkFastForwardUndeterminable(
    label: string,
    gitlinks: GitlinkFastForwardDetail[],
): void {
    const message = buildGitlinkFastForwardUndeterminableWarning(label, gitlinks);
    if (message) LOG.warn('Mesh', message);
}

/**
 * Outcome of the trivial-gitlink-fast-forward evaluation (implemented in
 * mesh-refine-gates.ts; the type lives here beside the probes that populate it).
 */
export type GitlinkTrivialFastForwardEvaluation = {
    /** True only when the merge-tree conflict is *fully* explained by trivial-ff gitlinks. */
    trivial: boolean;
    /**
     * Why the evaluation declined to treat the conflict as trivial (set when
     * trivial=false). ★`diverged_gitlinks:` and `undeterminable_gitlinks:` are
     * DIFFERENT claims — measured divergence vs no answer — and must stay
     * distinguishable here; that distinction is what avoids a wasted rebase.
     */
    reason?: string;
    /** Per-path detail for the changed gitlinks that were inspected. */
    gitlinks: GitlinkFastForwardDetail[];
};

/**
 * Read the set of paths that differ between two refs, tagging whether each is a
 * gitlink (submodule, mode 160000) on either side. Returns one entry per
 * changed path. Empty on error.
 */
export function readChangedPathKinds(repoRoot: string, fromRef: string, toRef: string): Array<{ path: string; isGitlink: boolean }> {
    try {
        const output = execFileSync(GIT, ['--no-replace-objects', 'diff', '--raw', '--no-abbrev', fromRef, toRef], {
            cwd: repoRoot,
            encoding: 'utf8',
            maxBuffer: REFINE_PATCH_EQUIVALENCE_OUTPUT_LIMIT_BYTES,
            timeout: GIT_LOCAL_TIMEOUT_MS,
            windowsHide: true,
            env: realGitEnv(),
        });
        const result: Array<{ path: string; isGitlink: boolean }> = [];
        const seen = new Set<string>();
        for (const line of output.split('\n')) {
            if (!line.trim()) continue;
            const metaAndPath = line.split('\t');
            const meta = metaAndPath[0] || '';
            const path = metaAndPath[metaAndPath.length - 1]?.trim();
            if (!path || seen.has(path)) continue;
            seen.add(path);
            const parts = meta.split(/\s+/);
            const isGitlink = !!(parts[0]?.includes('160000') || parts[1]?.includes('160000'));
            result.push({ path, isGitlink });
        }
        return result;
    } catch {
        return [];
    }
}

/**
 * Tri-state result of "is this commit contained in the remote's default branch?".
 *
 * `absent` means git ANSWERED no. `undeterminable` means we never got an answer.
 * Collapsing the two is the 2026-08-23 false-publish: see
 * {@link verifyRemoteBranchContainsCommit}.
 */
type RemoteContainmentVerdict =
    | { state: 'contained' }
    | { state: 'absent' | 'undeterminable'; error: any };

/**
 * Fetch the remote branch, then ask whether `commit` is an ancestor of it — as a
 * THREE-state verdict.
 *
 * ★The two-state predecessor (inline in `runMeshRefineSubmoduleReachabilityGate`)
 * is the 2026-08-23 false-publish. It ran `fetch origin` and `merge-base
 * --is-ancestor` under ONE shared `catch`, so every failure of EITHER collapsed
 * to the same value. The caller read that value as "the commit is not on
 * origin/main": it set `publishRequired: true` and, when
 * `allowAutoPublishSubmoduleMainCommits` was enabled, performed a real `git
 * push`. A failed fetch — offline, auth rejected, remote deleted, DNS, timeout —
 * was therefore indistinguishable from a genuine "not published", and could
 * publish a commit on evidence that was never obtained. The in-code comment even
 * asserted "Only the ancestry-only verdict reaches here", which the shared catch
 * made false.
 *
 * So the fetch is judged FIRST and separately, and both ancestry operands are
 * resolved before the comparison — same discipline as {@link probeGitAncestry}.
 * When we do not know, the answer is `'undeterminable'` and the safe default is
 * to NOT push. Only a successful fetch followed by a clean exit-1 from
 * `--is-ancestor` is a real "no", and that still blocks and still prescribes a
 * publish, exactly as before.
 *
 * `runGit` is injected so the caller keeps its own exec policy (timeouts,
 * maxBuffer, windowsHide) rather than this module imposing one.
 */
export async function verifyRemoteBranchContainsCommit(
    runGit: (cwd: string, args: string[]) => Promise<string>,
    submodulePath: string,
    commit: string,
    branch = 'main',
): Promise<RemoteContainmentVerdict> {
    const readGit = (cwd: string, args: string[]) => runGit(cwd, ['--no-replace-objects', '-c', 'core.useReplaceRefs=false', ...args]);
    try {
        await readGit(submodulePath, ['-c', 'protocol.file.allow=always', 'fetch', 'origin', `refs/heads/${branch}:refs/remotes/origin/${branch}`]);
    } catch (fetchError: any) {
        // The remote was never consulted — no ancestry verdict exists.
        return { state: 'undeterminable', error: fetchError };
    }
    const remoteRef = `refs/remotes/origin/${branch}`;
    // ★The REMOTE ref must resolve. If `refs/remotes/origin/<branch>` does not
    // exist even after a successful fetch (branch absent on the remote, refspec
    // wrote nothing), there is no set to test membership in — `--is-ancestor`
    // would fail for a reason that is not "not an ancestor". Undeterminable.
    try {
        await readGit(submodulePath, ['rev-parse', '--verify', '--quiet', `${remoteRef}^{commit}`]);
    } catch (resolveError: any) {
        return { state: 'undeterminable', error: resolveError };
    }
    // ★The CANDIDATE commit is checked separately, and its absence is a
    // DETERMINATE 'absent' — not undeterminable. The gate probes the base
    // checkout, whose object store legitimately lacks a commit that lives only
    // in the node's worktree or only on a remote feature branch. We just
    // fetched origin/<branch>; if the object is still not here, it is
    // demonstrably not in origin/<branch> either — which is exactly the
    // publish-required verdict this gate exists to produce. Reporting it as
    // "we could not tell" would over-correct the fetch fix into a fail-open
    // hole. Pinned by mesh-refine-validation.test.ts "does not treat submodule
    // feature-branch reachability as remote main convergence".
    //
    // It must be a separate probe because `merge-base --is-ancestor` exits 128
    // (fatal: not a valid object) for a missing candidate, which is
    // indistinguishable by exit code from a genuine spawn/environment failure.
    try {
        await readGit(submodulePath, ['rev-parse', '--verify', '--quiet', `${commit}^{commit}`]);
    } catch (missingCandidate: any) {
        return { state: 'absent', error: missingCandidate };
    }
    try {
        await readGit(submodulePath, ['merge-base', '--is-ancestor', commit, remoteRef]);
        return { state: 'contained' };
    } catch (ancestryError: any) {
        // Both operands resolved above, so exit 1 is git's real "no". Anything
        // else (signal, spawn failure) is not an answer.
        return ancestryError?.code === 1
            ? { state: 'absent', error: ancestryError }
            : { state: 'undeterminable', error: ancestryError };
    }
}

/** Outcome of one Refinery stage. Moved here with the reachability shapes
 *  that reference it (pure move); re-exported by mesh-refine-gates.ts. */
export type MeshRefineStageStatus = 'passed' | 'failed' | 'skipped';

/* ── submodule reachability: result shapes + operator prose ──────────────────
 * Moved here (pure move) from mesh-refine-gates.ts alongside
 * verifyRemoteBranchContainsCommit, which produces the verdicts these shapes
 * carry. Both were previously module-private types in the gates file; they are
 * exported now that they live in the shared module, and mesh-refine-gates.ts
 * re-exports them via its `export *` barrel, so every existing import path
 * keeps working unchanged.
 */

export type MeshRefineSubmoduleReachabilityEntry = {
    path: string;
    commit: string;
    reachable: boolean;
    publishRequired?: boolean;
    /**
     * Gap #2 (parallel-refine twin): set when the gitlink commit is NOT reachable
     * from origin/<default> but a commit with an IDENTICAL tree already is — a
     * sibling job published the same content under a different SHA. Publishing
     * this commit would mint duplicate history; the remedy is to converge the
     * gitlink to this published commit, so `publishRequired` is false.
     */
    equivalentPublishedCommit?: string;
    autoPublishAllowed?: boolean;
    autoPublishAttempted?: boolean;
    autoPublishSucceeded?: boolean;
    autoPublishVerified?: boolean;
    autoPublishRefspec?: string;
    autoPublishSkippedReason?: string;
    /**
     * ★Set when the destination is a PUBLIC remote and the commits that would become
     * public (the union of actual push destinations’ pending commits) are not all covered by the caller's
     * `approvedPublishShas`. Nothing was pushed. Carries everything the coordinator
     * must show the owner before approving.
     */
    publishApproval?: MeshRefinePublishApprovalRequest;
    importedFromWorktree?: boolean;
    checkedLocal?: boolean;
    localReachable?: boolean;
    remote?: string;
    remoteUrl?: string;
    remoteReachable?: boolean;
    remoteMainBranch?: string;
    remoteMainReachable?: boolean;
    /**
     * ★Set when remote-main containment COULD NOT BE JUDGED — the `fetch` failed
     * (offline / auth / remote gone / timeout) or an operand did not resolve, so
     * the remote was never actually consulted. Distinct from
     * `remoteMainReachable: false`, which means git answered "not an ancestor".
     * An undetermined verdict is NOT evidence the commit is unpublished, so it
     * never sets `publishRequired` and never permits the auto-publish push;
     * `remoteMainReachable` is left UNDEFINED rather than false.
     */
    remoteMainUndeterminable?: boolean;
    fetchedFromOrigin?: boolean;
    error?: string;
    publishStdout?: string;
    publishStderr?: string;
};

type MeshRefineSubmoduleReachabilitySummary = {
    status: MeshRefineStageStatus;
    checked: number;
    unreachable: MeshRefineSubmoduleReachabilityEntry[];
    entries: MeshRefineSubmoduleReachabilityEntry[];
    durationMs: number;
    autoPublishAllowed?: boolean;
    autoPublishPolicySource?: string;
    publicRepoCount?: number;
    error?: string;
};

export function buildSubmodulePublishRequiredNextStep(entries: MeshRefineSubmoduleReachabilityEntry[]): string {
    // ★An undetermined remote-main probe is NOT a publish candidate: we never
    // consulted the remote, so "push this commit" is a prescription written from
    // absent evidence. It gets its own instruction — fix the remote access and
    // re-run — and is excluded from the approve-a-push list below.
    const undeterminable = entries.filter(entry => entry.remoteMainUndeterminable);
    const decided = entries.filter(entry => !entry.remoteMainUndeterminable);
    const convergeable = decided.filter(entry => entry.equivalentPublishedCommit);
    const publishable = decided.filter(entry => !entry.equivalentPublishedCommit);
    const parts: string[] = [];
    if (undeterminable.length > 0) {
        const refs = undeterminable
            .map(entry => `${entry.path}@${entry.commit}`)
            .join(', ');
        parts.push(`Submodule remote main containment could not be determined for (${refs}) — the submodule remote was not successfully consulted (network, auth, or a missing remote). This is NOT evidence that the commit is unpublished, so do not push it: restore access to the submodule remote and rerun mesh_refine_node to obtain a real verdict.`);
    }
    if (convergeable.length > 0) {
        const refs = convergeable
            .map(entry => `${entry.path}: ${entry.commit} → ${entry.equivalentPublishedCommit}`)
            .join(', ');
        parts.push(`Converge the submodule gitlink(s) to the already-published equivalent commit(s) (${refs}): a commit with an identical tree already exists on the submodule remote main branch, so publishing the local same-content twin is wrong. Retarget the gitlink to the published commit, commit the root pointer update, then rerun mesh_refine_node.`);
    }
    if (publishable.length > 0) {
        const refs = publishable
            .map(entry => `${entry.path}@${entry.commit}`)
            .join(', ');
        parts.push(`Ask the user for explicit approval to push/publish the unreachable submodule commit(s) (${refs}) to the configured submodule remote main branch, then rerun mesh_refine_node.`);
    }
    parts.push('Do not merge the root branch until every submodule gitlink commit is reachable from submodule origin/main.');
    return parts.join(' ');
}

export type MeshRefinePublishCandidate = {
    sha: string;
    subject: string;
    author: string;
    committer: string;
    /** 'clean' or 'blocked' (identity / personal-path violations) from the public-push guard. */
    guardScan: 'clean' | 'blocked' | 'error';
    guardDetails: string[];
    approved: boolean;
};

export type MeshRefinePublishApprovalRequest = {
    remoteUrls: string[];
    remoteRef: string;
    commits: MeshRefinePublishCandidate[];
    unapproved: string[];
    /** Approved SHAs that match no commit about to become public (stale or wrong approval). */
    extraApproved: string[];
    /** Invalid or ambiguous approvals are never authority to publish. */
    invalidApproved?: string[];
    error?: string;
};

/**
 * ★Owner rule: the Refinery never publishes to a PUBLIC remote's main on its own
 * authority. Private destinations retain their existing policy when no approval
 * mapping was supplied. An explicit mapping constrains private destinations too.
 * Otherwise returns the request to show the owner. Fail-closed: if the push URLs
 * cannot be read the destination is treated as public. The approved set must EQUAL
 * the pending set: a missing commit was never approved, and an extra SHA means the
 * owner approved a different history than the one about to be published.
 */
export type PublicPublishApprovals = readonly string[] | Record<string, readonly string[]>;

export { describeStandingPublish, type StandingPublishApproval, type StandingPublishContext } from '../approval-policy/standing-publish.js';

export function approvalsForRepo(approvals: PublicPublishApprovals | undefined, repoKey: string, publicRepoCount = 1): readonly string[] | undefined {
    if (Array.isArray(approvals)) return publicRepoCount === 1 ? approvals : undefined;
    const value = (approvals as Record<string, readonly string[]> | undefined)?.[repoKey];
    return Array.isArray(value) && value.every(v => typeof v === 'string') ? value : undefined;
}

export async function evaluatePublicPublishApproval(
    submodulePath: string,
    commit: string,
    branch: string,
    approvedShas: PublicPublishApprovals | undefined,
    remoteName = 'origin',
    patternRepo = submodulePath,
    publicRepoCount = 1,
    standing?: StandingPublishContext,
): Promise<MeshRefinePublishApprovalRequest | undefined> {
    const destinations = await resolvePushPolicy(submodulePath, remoteName);
    const keyed = destinations.keyed;
    // Explicit approval mapping also fences the private root. It is authority
    // for these exact commits, never permission to manufacture a merge SHA.
    if (!destinations.isPublic && approvedShas === undefined) return undefined;
    const groups = new Map<string, string[]>();
    for (const { url, repoKey } of keyed) groups.set(repoKey, [...(groups.get(repoKey) || []), url]);
    const requests: MeshRefinePublishApprovalRequest[] = [];
    for (const [key, urls] of groups) {
        const request = await evaluatePublicPublishApprovalForDestinations(submodulePath, commit, branch,
            approvalsForRepo(approvedShas, key, Math.max(publicRepoCount, groups.size)), remoteName, patternRepo, { urls, isPublic: destinations.isPublic }, standing);
        if (request) requests.push(request);
    }
    if (!requests.length) return undefined;
    return {
        remoteUrls: requests.flatMap(request => request.remoteUrls), remoteRef: `refs/heads/${branch}`,
        commits: requests.flatMap(request => request.commits),
        unapproved: [...new Set(requests.flatMap(request => request.unapproved))],
        extraApproved: [...new Set(requests.flatMap(request => request.extraApproved))],
        invalidApproved: [...new Set(requests.flatMap(request => request.invalidApproved || []))],
        ...(requests.some(request => request.error) ? { error: requests.map(request => request.error).filter(Boolean).join('; ') } : {}),
    };
}

async function evaluatePublicPublishApprovalForDestinations(
    submodulePath: string, commit: string, branch: string, approvedShas: readonly string[] | undefined,
    remoteName: string, patternRepo: string, destinations: { urls: string[]; isPublic: boolean },
    standing?: StandingPublishContext,
): Promise<MeshRefinePublishApprovalRequest | undefined> {
    const { execFile } = await import('node:child_process');
    const run = async (args: string[], input?: string): Promise<string> => {
        let child: ReturnType<typeof execFile>;
        const result = new Promise<string>((resolve, reject) => {
            child = execFile(GIT, args, {
                cwd: submodulePath, encoding: 'utf8', timeout: GIT_LOCAL_TIMEOUT_MS, windowsHide: true, env: realGitEnv(),
                maxBuffer: REFINE_PATCH_EQUIVALENCE_OUTPUT_LIMIT_BYTES,
            }, (error, stdout) => error ? reject(error) : resolve(String(stdout || '')));
            child.stdin?.on('error', () => {});
            child.stdin?.end(input);
        });
        return result;
    };
    let evidenceError = '';
    let pending: string[];
    try {
        if (!destinations) throw new Error('push destination could not be read');
        pending = await publicPushPendingCommits(submodulePath, commit, `refs/heads/${branch}`, destinations.urls);
    } catch (e: any) {
        evidenceError = e?.message || String(e);
        pending = (await run(realGitArgs(['rev-list', commit]))).trim().split('\n').filter(Boolean);
    }
    const log = pending.length ? await run(realGitArgs(['log', '--reverse', '--no-walk=unsorted', '--format=%H%x00%an <%ae>%x00%cn <%ce>%x00%s%x00', '--stdin']), pending.join('\n') + '\n') : '';
    const fields = log.split('\0');
    const rows: Array<{ sha: string; author: string; committer: string; subject: string }> = [];
    for (let i = 0; i + 3 < fields.length; i += 4) {
        rows.push({ sha: fields[i].replace(/^\n+/, ''), author: fields[i + 1], committer: fields[i + 2], subject: fields[i + 3] });
    }

    const violationsBySha = new Map<string, string[]>();
    let scanError = '';
    let standingBase: string | undefined;
    try {
        for (const remoteUrl of destinations.isPublic ? destinations.urls : []) {
            const integrationBase = await readPushIntegrationBase(submodulePath, remoteUrl, `refs/heads/${branch}`);
            standingBase = integrationBase;
            const { violations } = await checkPublicPush(
                [{ localRef: commit, localSha: commit, remoteRef: `refs/heads/${branch}`, remoteSha: '0'.repeat(40) }],
                { cwd: submodulePath, remoteName, remoteUrl, patterns: await loadPublicPushPatternsForRepo(patternRepo), integrationBase },
            );
            for (const v of violations) {
                const list = violationsBySha.get(v.sha) || [];
                list.push(v.kind === 'identity' ? `identity: ${v.detail}` : `${v.file}:${v.line} personal path: ${v.detail}`);
                violationsBySha.set(v.sha, list);
            }
        }
    } catch (e: any) { scanError = e?.message || String(e); }

    const entries = (approvedShas || []).map(s => String(s).trim().toLowerCase());
    const approved = new Set<string>();
    const invalidApproved: string[] = [];
    const extraApproved: string[] = [];
    for (const entry of entries) {
        const matches = rows.filter(row => row.sha.startsWith(entry));
        if (!/^[0-9a-f]{7,64}$/.test(entry)) { invalidApproved.push(entry); continue; }
        try {
            // --disambiguate covers the repository, including non-pending commits
            // and other objects; a prefix must be unique there as well.
            const objects = (await run(realGitArgs(['rev-parse', `--disambiguate=${entry}`]))).trim().split('\n').filter(Boolean);
            if (objects.length !== 1 || matches.length > 1) { invalidApproved.push(entry); continue; }
            const full = (await run(realGitArgs(['rev-parse', '--verify', `${objects[0]}^{commit}`]))).trim();
            if (matches.length !== 1 || matches[0].sha !== full) { extraApproved.push(entry); continue; }
            approved.add(full);
        } catch { invalidApproved.push(entry); }
    }
    const commits: MeshRefinePublishCandidate[] = rows.map(row => {
        const details = violationsBySha.get(row.sha) || [];
        return {
            ...row,
            guardScan: scanError ? 'error' : details.length ? 'blocked' : 'clean',
            guardDetails: scanError ? [scanError] : details,
            approved: approved.has(row.sha),
        };
    });
    const unapproved = commits.filter(c => !c.approved).map(c => c.sha);
    // ★L1 standing policy: no owner-approved SHAs for this destination, the class is on, and every
    // guard above came back clean (evidence read, scans ran with zero findings). Never for a
    // supplied approval list (an explicit list stays authoritative and is checked exactly).
    if (standing && destinations.isPublic && !(approvedShas && approvedShas.length) && commits.length > 0
        && !evidenceError && !scanError && violationsBySha.size === 0 && isClassEnabled(standing.meshId, standing.cls)) {
        standing.onApproved?.({ cls: standing.cls, approvedBy: 'standing_policy', ...(standingBase ? { base: standingBase } : {}), target: commit, commits: commits.length, remoteRef: `refs/heads/${branch}` });
        return undefined;
    }
    if (!evidenceError && !scanError && violationsBySha.size === 0 && invalidApproved.length === 0 && unapproved.length === 0 && extraApproved.length === 0) return undefined;
    return { remoteUrls: destinations?.urls || [], remoteRef: `refs/heads/${branch}`, commits, unapproved, extraApproved, invalidApproved, ...((evidenceError || scanError) ? { error: evidenceError || scanError } : {}) };
}

/** Approval errors carry the same evidence as the submodule terminal result. */
export class PublicPublishApprovalRequired extends Error {
    constructor(public readonly approval: MeshRefinePublishApprovalRequest) {
        super('publish_approval_required: publication requires approved_publish_shas exactly matching pending commits and the applicable guard policy');
    }
}

export type PublishPreflightResult = { ok: true } | { ok: false; code: string; error: string; approval?: MeshRefinePublishApprovalRequest };
/** Shared by planning and execution. Never pushes or changes approval authority. */
export async function preflightRefineryPublish(...args: Parameters<typeof assertRefineryPublishApproved>): Promise<PublishPreflightResult> {
    try { await assertRefineryPublishApproved(...args); return { ok: true }; }
    catch (error) {
        if (error instanceof PublicPublishApprovalRequired) return { ok: false, code: 'publish_approval_required', error: error.message, approval: error.approval };
        if (error instanceof PublishDestinationError) return { ok: false, code: error.code, error: error.message };
        return { ok: false, code: 'publish_preflight_failed', error: 'publication evidence or guard policy could not be verified' };
    }
}

export type RefineryIntegrationScan = { base: string; target: string; checked: number; policy: 'public' | 'private'; identityFindings: number; pathFindings: number };
export async function assertRefineryPublishApproved(repo: string, commit: string, branch: string, approvedShas?: PublicPublishApprovals, remoteName = 'origin', repoKey?: string, publicRepoCount = 1, publication: { integrationBase?: string; onScan?: (scan: RefineryIntegrationScan) => void; standing?: StandingPublishContext } = {}): Promise<void> {
    const keys = await publicPushRepoKeys(repo, remoteName);
    if (repoKey !== undefined && keys.some(destination => repoKey !== destination.repoKey)) throw new Error('public publish repository key mismatch');
    const request = await evaluatePublicPublishApproval(repo, commit, branch, approvedShas, remoteName, repo, publicRepoCount, publication.standing);
    if (request) throw new PublicPublishApprovalRequired(request);
    const destinations = await resolvePushPolicy(repo, remoteName);
    if (destinations.isPublic || publication.integrationBase !== undefined) {
        const patterns = await loadPublicPushPatternsForRepo(repo);
        for (const remoteUrl of destinations.urls) {
            const remoteRef = `refs/heads/${branch}`;
            const base = publication.integrationBase ?? await readPushIntegrationBase(repo, remoteUrl, remoteRef);
            await publicPushPendingCommits(repo, commit, remoteRef, [remoteUrl], base);
            const scan = await checkPublicPush([{ localRef: commit, localSha: commit, remoteRef, remoteSha: base }], { cwd: repo, remoteName, remoteUrl, patterns, integrationBase: base });
            const identityFindings = scan.violations.filter((v: any) => v.kind === 'identity').length;
            const pathFindings = scan.violations.length - identityFindings;
            publication.onScan?.({ base, target: commit, checked: scan.checked, policy: destinations.isPublic ? 'public' : 'private', identityFindings, pathFindings });
            if (identityFindings || (destinations.isPublic && pathFindings)) throw new Error(`integration range guard blocked: ${scan.checked} commits, ${identityFindings} identity and ${pathFindings} path findings (${destinations.isPublic ? 'public' : 'private'} policy)`);
            // Recheck the pinned branch after the potentially long scan. Normal
            // non-force Git push additionally uses receive-pack's ref CAS.
            await publicPushPendingCommits(repo, commit, remoteRef, [remoteUrl], base);
        }
    }
}

export async function runMeshRefineSubmoduleReachabilityGate(
    repoRoot: string,
    mergedTree: string,
    options: { allowAutoPublishSubmoduleMainCommits?: boolean; autoPublishPolicySource?: string; worktreeRoot?: string; approvedPublishShas?: PublicPublishApprovals; rootCommit?: string; rootBranch?: string; beforePublish?: (workspace: string, commit: string, branch: string, base: string) => Promise<void>;
        /** Standing approval policy (L1): the mesh whose `submodule_publish` class may stand in for per-commit approval. */
        standingPolicy?: { meshId?: string } } = {},
): Promise<MeshRefineSubmoduleReachabilitySummary> {
    const startedAt = Date.now();
    const entries: MeshRefineSubmoduleReachabilityEntry[] = [];
    try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const execFileAsync = promisify(execFile);
        const runGit = async (cwd: string, args: string[]): Promise<string> => {
            const { stdout } = await execFileAsync(GIT, realGitArgs(args), {
                cwd,
                encoding: 'utf8',
                timeout: GIT_NETWORK_TIMEOUT_MS,
                maxBuffer: REFINE_PATCH_EQUIVALENCE_OUTPUT_LIMIT_BYTES,
                windowsHide: true,
                env: realGitEnv(),
            });
            return String(stdout || '');
        };
        // ★Tri-state (see verifyRemoteBranchContainsCommit): a failed fetch is
        // 'undeterminable', NOT the same value as git's "not an ancestor". The
        // shared-catch predecessor could push on a fetch failure.
        const verifyRemoteMainContainsCommit = (submodulePath: string, commit: string, branch = 'main') =>
            verifyRemoteBranchContainsCommit(runGit, submodulePath, commit, branch);
        const publishCommitToRemoteMain = async (submodulePath: string, commit: string, branch = 'main'): Promise<{ stdout: string; stderr: string; refspec: string }> => {
            const integrationScans: RefineryIntegrationScan[] = [];
            const refspec = `${commit}:refs/heads/${branch}`;
            // ★Public-oss push guard (owner rule 2026-10-22). This push does not depend on
            // the repo's pre-push hook being installed (an installed daemon has no root
            // scripts, and a fresh worktree may never have run setup-hooks): identity +
            // full-history personal-path scan run HERE, fail-closed, before anything is sent.
            // A throw lands in the caller's publishError path, so the publish is refused.
            // Public and unknown destinations, including providers, require the same guard.
            const integrationBase = (await runGit(submodulePath, ['rev-parse', `refs/remotes/origin/${branch}^{commit}`])).trim();
            let standingApproval: StandingPublishApproval | undefined;
            await assertRefineryPublishApproved(submodulePath, commit, branch, options.approvedPublishShas, 'origin', undefined, publicRepoCount, {
                integrationBase,
                onScan: scan => { integrationScans.push(scan); },
                ...(options.standingPolicy ? { standing: { cls: 'submodule_publish' as const, meshId: options.standingPolicy.meshId, onApproved: (info: StandingPublishApproval) => { standingApproval = info; } } } : {}),
            });
            await options.beforePublish?.(submodulePath, commit, branch, integrationBase);
            const { stdout, stderr } = await pushRefineryPinnedCommit(submodulePath, commit, branch, integrationBase);
            // Recorded only now that the push went through (planning calls never reach here).
            const standingNote = standingApproval ? `standing-approval: ${JSON.stringify(describeStandingPublish(standingApproval, options.standingPolicy?.meshId))}\n` : '';
            return { stdout: `${standingNote}integration-range: ${JSON.stringify(integrationScans)}\n${String(stdout || '')}`, stderr: String(stderr || ''), refspec };
        };
        const importCommitFromWorktreeSubmodule = async (submodulePath: string, worktreeSubmodulePath: string, commit: string): Promise<boolean> => {
            if (!fs.existsSync(worktreeSubmodulePath)) return false;
            try {
                await runGit(worktreeSubmodulePath, ['cat-file', '-e', `${commit}^{commit}`]);
            } catch {
                return false;
            }
            await runGit(submodulePath, ['-c', 'protocol.file.allow=always', 'fetch', worktreeSubmodulePath, commit]);
            await runGit(submodulePath, ['cat-file', '-e', `${commit}^{commit}`]);
            return true;
        };
        /**
         * Gap #2 (parallel-refine twin): a gitlink commit can be unreachable from
         * origin/<default> yet have an EQUIVALENT commit already published there —
         * a sibling job merged the same content and pushed it (same tree, different
         * SHA; real case: local twin d8e3acb7 vs published 67dab44d, identical
         * trees). Publishing the twin would mint duplicate history; the remedy is
         * to converge the gitlink to the published commit. Detected by tree
         * equality against recent commits on the freshly-fetched remote ref.
         * Fail-safe: any git error (commit not local, ref missing) returns
         * undefined and the historical publish-required path runs unchanged.
         *
         * ★Per-candidate errors are caught PER CANDIDATE, not by the outer catch.
         * A single unreadable tree object used to abort the whole loop and report
         * "no twin", silently discarding every remaining candidate — and "no twin"
         * is what permits the auto-publish push below. A partial enumeration
         * failure must not be reported as a complete negative; skip the bad
         * candidate and keep looking.
         */
        const findEquivalentPublishedCommit = async (submodulePath: string, commit: string, remoteRef: string): Promise<string | undefined> => {
            try {
                const targetTree = (await runGit(submodulePath, ['rev-parse', `${commit}^{tree}`])).trim();
                if (!targetTree) return undefined;
                const candidates = (await runGit(submodulePath, ['rev-list', '--max-count=100', remoteRef]))
                    .split('\n').map(s => s.trim()).filter(Boolean);
                for (const candidate of candidates) {
                    let tree = '';
                    try {
                        tree = (await runGit(submodulePath, ['rev-parse', `${candidate}^{tree}`])).trim();
                    } catch {
                        continue; // unreadable candidate — keep scanning the rest
                    }
                    if (tree && tree === targetTree) return candidate;
                }
            } catch { /* no equivalence evidence */ }
            return undefined;
        };

        const treeOutput = await runGit(repoRoot, ['ls-tree', '-r', '-z', mergedTree]);
        const gitlinks = treeOutput
            .split('\0')
            .filter(Boolean)
            .map(record => {
                const match = /^160000\s+commit\s+([0-9a-f]{40})\t(.+)$/.exec(record);
                return match ? { commit: match[1], path: match[2] } : null;
            })
            .filter((entry): entry is { commit: string; path: string } => !!entry);

        let publicRepoCount = 0;
        if (Array.isArray(options.approvedPublishShas)) {
            // Only count an actual pending root publication. Missing/unreadable
            // destination or advertisement evidence must abort the entire batch.
            if (options.rootCommit) {
                const destination = await pushDestinations(repoRoot);
                if (destination.isPublic && (await publicPushPendingCommits(repoRoot, options.rootCommit, `refs/heads/${options.rootBranch || 'main'}`, destination.urls)).length) publicRepoCount++;
            }
            for (const link of gitlinks) {
                const repo = pathResolve(repoRoot, link.path);
                const destination = await pushDestinations(repo);
                if (destination.isPublic) {
                    const branch = await resolveSubmoduleDefaultBranch({ submoduleRepoPath: repo, superprojectWorkspace: repoRoot, submodulePath: link.path });
                    if ((await publicPushPendingCommits(repo, link.commit, `refs/heads/${branch}`, destination.urls)).length) publicRepoCount++;
                }
            }
        }

        for (const gitlink of gitlinks) {
            const submodulePath = pathResolve(repoRoot, gitlink.path);
            const entry: MeshRefineSubmoduleReachabilityEntry = {
                path: gitlink.path,
                commit: gitlink.commit,
                reachable: false,
                ...(options.allowAutoPublishSubmoduleMainCommits === true ? { autoPublishAllowed: true, autoPublishAttempted: false } : {}),
            };
            // Resolved lazily once the submodule checkout/remote are confirmed; defaults
            // to 'main' so error messages emitted before resolution stay byte-identical
            // to the pre-generalization behavior on a main-default repo.
            let submoduleDefaultBranch = 'main';
            try {
                if (!fs.existsSync(submodulePath)) {
                    entry.error = `Submodule checkout missing at ${gitlink.path}`;
                    entry.publishRequired = true;
                    if (options.allowAutoPublishSubmoduleMainCommits === true) {
                        entry.autoPublishAllowed = true;
                        entry.autoPublishAttempted = false;
                        entry.autoPublishSkippedReason = `submodule checkout missing at ${gitlink.path}; cannot perform non-force push to origin/main`;
                    }
                    entries.push(entry);
                    continue;
                }

                entry.checkedLocal = true;
                try {
                    await runGit(submodulePath, ['cat-file', '-e', `${gitlink.commit}^{commit}`]);
                    entry.localReachable = true;
                } catch {
                    entry.localReachable = false;
                    if (options.allowAutoPublishSubmoduleMainCommits === true && options.worktreeRoot) {
                        try {
                            const imported = await importCommitFromWorktreeSubmodule(submodulePath, pathResolve(options.worktreeRoot, gitlink.path), gitlink.commit);
                            if (imported) {
                                entry.localReachable = true;
                                entry.importedFromWorktree = true;
                            }
                        } catch (importError: any) {
                            entry.autoPublishSkippedReason = `candidate commit was not present in the source checkout and could not be imported from worktree submodule: ${truncateValidationOutput(importError?.stderr || importError?.message || String(importError))}`;
                        }
                    }
                    // Probe the submodule remote before allowing cleanup/completion.
                }

                try {
                    entry.remote = 'origin';
                    let remoteUrl = '';
                    try {
                        remoteUrl = (await runGit(submodulePath, ['remote', 'get-url', 'origin'])).trim();
                        if (!remoteUrl) throw new Error('origin remote has no URL');
                        entry.remoteUrl = remoteUrl;
                    } catch {
                        entry.error = 'Submodule remote reachability check failed: no configured origin remote';
                        entry.publishRequired = true;
                        if (options.allowAutoPublishSubmoduleMainCommits === true) {
                            entry.autoPublishAllowed = true;
                            entry.autoPublishAttempted = false;
                            entry.autoPublishSkippedReason = 'submodule origin remote is not configured; cannot perform non-force push to origin/main';
                        }
                        entries.push(entry);
                        continue;
                    }
                    // Generalize the submodule's default branch (F18): '.gitmodules'
                    // branch → local remote HEAD → remote-advertised HEAD → 'main'. On a
                    // main-default submodule this resolves to 'main' and every ref target
                    // below is byte-identical to the prior hardcoded path.
                    submoduleDefaultBranch = await resolveSubmoduleDefaultBranch({
                        submoduleRepoPath: submodulePath,
                        superprojectWorkspace: repoRoot,
                        submodulePath: gitlink.path,
                    });
                    entry.remoteMainBranch = submoduleDefaultBranch;
                    const verdict = await verifyRemoteMainContainsCommit(submodulePath, gitlink.commit, submoduleDefaultBranch);
                    if (verdict.state === 'contained') {
                        entry.fetchedFromOrigin = true;
                        entry.remoteReachable = true;
                        entry.remoteMainReachable = true;
                        entry.reachable = true;
                    } else if (verdict.state === 'undeterminable') {
                        // ★We never obtained an answer (fetch failed, or an operand
                        // did not resolve). This is NOT evidence the commit is
                        // unpublished, so it must not prescribe — much less perform
                        // — a publish. Leave `remoteMainReachable` UNDEFINED rather
                        // than false, and keep `publishRequired` false so the
                        // auto-publish push cannot fire on absent evidence. The gate
                        // still FAILS (reachable stays false), so the merge blocks;
                        // the operator is told we could not judge, not that the
                        // commit needs pushing.
                        const e: any = verdict.error;
                        entry.remoteMainUndeterminable = true;
                        entry.publishRequired = false;
                        const details = truncateValidationOutput(e?.stderr || e?.message || String(e));
                        entry.error = `Submodule remote main reachability for origin/${submoduleDefaultBranch} could not be determined (the remote was not successfully consulted): ${details}. This is not evidence that ${gitlink.commit} is unpublished — resolve the remote access problem and re-run; Refinery will not publish on an undetermined verdict.`;
                        if (options.allowAutoPublishSubmoduleMainCommits === true) {
                            entry.autoPublishAllowed = true;
                            entry.autoPublishAttempted = false;
                            entry.autoPublishSkippedReason = `remote main containment for origin/${submoduleDefaultBranch} could not be determined, so Refinery will not push — a failed fetch is not proof the commit is unpublished`;
                        }
                    } else {
                        const e: any = verdict.error;
                        entry.remoteReachable = false;
                        entry.remoteMainReachable = false;
                        // Gap #2: before prescribing "publish", check whether the freshly
                        // fetched origin/<default> already carries an EQUIVALENT commit
                        // (identical tree) — the parallel-refine twin case. Publishing a
                        // same-content twin is wrong; converging the gitlink to the
                        // published commit is the remedy. Only the ancestry-only verdict
                        // ("not an ancestor", on a fetch that SUCCEEDED) reaches here —
                        // the undeterminable branch above intercepts every case where the
                        // remote was not actually consulted — so this is exactly the stale
                        // / twin misjudgment the publish prescription got wrong.
                        const equivalentPublished = await findEquivalentPublishedCommit(submodulePath, gitlink.commit, `refs/remotes/origin/${submoduleDefaultBranch}`);
                        if (equivalentPublished) {
                            entry.equivalentPublishedCommit = equivalentPublished;
                            entry.publishRequired = false;
                            entry.error = `Submodule commit ${gitlink.commit} is not reachable from origin/${submoduleDefaultBranch}, but an equivalent commit ${equivalentPublished} (identical tree) is already published there; converge the gitlink to the published commit instead of publishing a same-content twin.`;
                            if (options.allowAutoPublishSubmoduleMainCommits === true) {
                                entry.autoPublishAllowed = true;
                                entry.autoPublishAttempted = false;
                                entry.autoPublishSkippedReason = `an equivalent commit (${equivalentPublished}) is already published on origin/${submoduleDefaultBranch}; publishing a same-content twin is wrong — converge the gitlink to the published commit instead`;
                            }
                        } else {
                            entry.publishRequired = true;
                            const details = truncateValidationOutput(e?.stderr || e?.message || String(e));
                            entry.error = `Submodule remote main reachability check failed for origin/${submoduleDefaultBranch}: ${details}`;
                            const publishApproval = options.allowAutoPublishSubmoduleMainCommits === true && entry.localReachable === true
                                ? await evaluatePublicPublishApproval(submodulePath, gitlink.commit, submoduleDefaultBranch, options.approvedPublishShas, 'origin', repoRoot, publicRepoCount, options.standingPolicy ? { cls: 'submodule_publish', meshId: options.standingPolicy.meshId } : undefined)
                                : undefined;
                            if (publishApproval) {
                                // ★Public remote without per-commit owner approval: stop BEFORE pushing.
                                entry.autoPublishAllowed = true;
                                entry.autoPublishAttempted = false;
                                entry.publishApproval = publishApproval;
                                entry.autoPublishSkippedReason = `publish_approval_required: ${publishApproval.commits.length} commit(s) would become public on ${entry.remoteUrl || 'origin'} ${publishApproval.remoteRef}; ${publishApproval.unapproved.length} not covered and ${publishApproval.extraApproved.length} extra in approved_publish_shas (the set must equal the pending commits)`;
                            } else if (options.allowAutoPublishSubmoduleMainCommits === true && entry.localReachable === true) {
                                entry.autoPublishAllowed = true;
                                entry.autoPublishAttempted = true;
                                try {
                                    const publish = await publishCommitToRemoteMain(submodulePath, gitlink.commit, submoduleDefaultBranch);
                                    entry.autoPublishRefspec = publish.refspec;
                                    entry.publishStdout = truncateValidationOutput(publish.stdout);
                                    entry.publishStderr = truncateValidationOutput(publish.stderr);
                                    entry.autoPublishSucceeded = true;
                                    // The verify is now tri-state and no longer throws, so
                                    // check it explicitly — treating a non-'contained'
                                    // verdict as success would make post-publish
                                    // verification vacuous.
                                    const postPublish = await verifyRemoteMainContainsCommit(submodulePath, gitlink.commit, submoduleDefaultBranch);
                                    if (postPublish.state !== 'contained') {
                                        entry.autoPublishVerified = false;
                                        const postDetails = truncateValidationOutput(
                                            (postPublish as { error: any }).error?.stderr
                                            || (postPublish as { error: any }).error?.message
                                            || String((postPublish as { error: any }).error),
                                        );
                                        if (postPublish.state === 'undeterminable') entry.remoteMainUndeterminable = true;
                                        else entry.remoteMainReachable = false;
                                        entry.error = `Submodule auto-publish to origin/${submoduleDefaultBranch} reported success but post-publish verification did not confirm containment (${postPublish.state}): ${postDetails}`;
                                    } else {
                                        entry.fetchedFromOrigin = true;
                                        entry.remoteReachable = true;
                                        entry.remoteMainReachable = true;
                                        entry.autoPublishVerified = true;
                                        entry.publishRequired = false;
                                        entry.reachable = true;
                                        entry.error = undefined;
                                    }
                                } catch (publishError: any) {
                                    entry.autoPublishSucceeded = false;
                                    entry.autoPublishVerified = false;
                                    const publishDetails = truncateValidationOutput(publishError?.stderr || publishError?.message || String(publishError));
                                    entry.error = `Submodule auto-publish to origin/${submoduleDefaultBranch} failed or could not be verified: ${publishDetails}`;
                                }
                            } else if (options.allowAutoPublishSubmoduleMainCommits === true) {
                                entry.autoPublishAllowed = true;
                                entry.autoPublishAttempted = false;
                                entry.autoPublishSkippedReason = entry.autoPublishSkippedReason
                                    || `candidate commit is not reachable in the source checkout or worktree submodule, so Refinery cannot push it to origin/${submoduleDefaultBranch}`;
                            }
                        }
                    }
                } catch (e: any) {
                    entry.remoteReachable = false;
                    entry.remoteMainReachable = false;
                    entry.publishRequired = true;
                    const details = truncateValidationOutput(e?.stderr || e?.message || String(e));
                    entry.error = `Submodule remote main reachability check failed for origin/${submoduleDefaultBranch}: ${details}`;
                }
            } catch (e: any) {
                entry.error = truncateValidationOutput(e?.message || String(e));
                entry.publishRequired = true;
            }
            entries.push(entry);
        }

        const unreachable = entries.filter(entry => !entry.reachable);
        return {
            status: unreachable.length ? 'failed' : 'passed',
            checked: entries.length,
            publicRepoCount,
            unreachable: unreachable.map(entry => ({ ...entry, publishRequired: entry.publishRequired !== false })),
            entries: entries.map(entry => entry.reachable ? entry : { ...entry, publishRequired: entry.publishRequired !== false }),
            durationMs: Date.now() - startedAt,
            autoPublishAllowed: options.allowAutoPublishSubmoduleMainCommits === true,
            autoPublishPolicySource: options.autoPublishPolicySource,
        };
    } catch (e: any) {
        // ★`!== false`, not a hard `true`: an entry that already reached a
        // determined verdict of "no publish needed" — the twin case, or an
        // undetermined remote-main probe — must keep it. Overwriting those with
        // `true` because a LATER gitlink threw would resurrect the publish
        // prescription this gate exists to withhold.
        const unreachable = entries.filter(entry => !entry.reachable).map(entry => ({ ...entry, publishRequired: entry.publishRequired !== false }));
        return {
            status: 'failed',
            checked: entries.length,
            unreachable,
            entries: entries.map(entry => entry.reachable ? entry : { ...entry, publishRequired: entry.publishRequired !== false }),
            durationMs: Date.now() - startedAt,
            autoPublishAllowed: options.allowAutoPublishSubmoduleMainCommits === true,
            autoPublishPolicySource: options.autoPublishPolicySource,
            error: truncateValidationOutput(e?.message || String(e)),
        };
    }
}
