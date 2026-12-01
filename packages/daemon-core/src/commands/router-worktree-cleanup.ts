/**
 * Worktree / mesh-session cleanup — extracted from router.ts (behavior-preserving code move).
 *
 * These functions were `DaemonCommandRouter` methods; they now take the router
 * instance as `self`. The class keeps thin delegating wrappers (cleanupMeshSessions /
 * cleanupLocalWorktreeNode / precheckLocalWorktreeRemovable are bound into
 * MedFamilyContext; bestEffortRemoveWorktreeDir is overridden on the instance by a
 * unit test — intra-cluster calls therefore go through `self.` so instance dispatch
 * (and that test override) is preserved). No log string, error message, refusal
 * condition, or result shape changed — only physical location + `this.` → `self.`.
 */
import * as fs from 'fs';
import { homedir } from 'node:os';
import { resolve as pathResolve, dirname as pathDirname, join as pathJoin, sep as pathSep } from 'path';
import type { DaemonCommandRouter } from './router.js';
import { LOG } from '../logging/logger.js';
import { gitChildEnv } from '../git/git-locale.js';
import { resolveLinkedWorktreeSource } from '../git/linked-worktree-source.js';
import { meshNodeIdMatches, daemonIdsEquivalent } from '@adhdev/mesh-shared';
import { readStringValue } from '../mesh/mesh-node-identity.js';
import { findEndedSessionEvidence, ALREADY_ENDED_STOP_PROOF_NOTE, type SessionEndState } from '../mesh/mesh-session-end-proof.js';
import { sessionIdsEquivalent } from '@adhdev/mesh-shared';
import { reconcileWorktreeBranch } from '../mesh/mesh-worktree-branch-reconcile.js';
import { workingDirBasename } from '../providers/working-dir.js';
import { checkWorktreeChangesPatchEquivalentInRef, MeshWorktreePatchContainmentSummary } from '../mesh/mesh-refine-gates.js';
import { getSessionHostSurfaceKind } from '../session-host/runtime-surface.js';
import type { RepoMeshSessionCleanupMode } from '../repo-mesh-types.js';
import {
    applyOperatorSessionCleanupMode,
    describeCleanupRecovery,
    operatorCleanupDeleteUnsupportedFallback,
    resolveOperatorCleanupHostBootId,
} from './mesh-operator-session-cleanup.js';

/**
 * Legacy pre-home-dir worktree layout: `<repoParent>/.adhdev-worktrees/<meshName>/<branch>`.
 * Managed worktrees are now placed under `<home>/.adhdev/worktrees` (or a policy
 * override), but the cleanup guard must still recognize a worktree that was
 * physically created under the OLD base — otherwise a legacy residual node would
 * be stranded ('unexpected_path' refusal) and could never be removed. Kept as a
 * defensive back-compat candidate even though live legacy worktree nodes are
 * currently zero.
 */
const LEGACY_WORKTREE_DIR_NAME = '.adhdev-worktrees';

/**
 * Compute the set of acceptable managed worktree paths for a node, normalized.
 * The first candidate is the current base (policy override or home default) as
 * resolved by resolveWorktreePath; the second is the legacy `<repoParent>/.adhdev-worktrees`
 * layout so a worktree created before the base migration is still recognized as
 * managed. The stored `workspace` is compared against every candidate.
 */
function acceptableManagedWorktreePaths(
    resolveWorktreePath: (repoRoot: string, meshName: string, branch: string, worktreeBaseDir?: string) => string,
    normalizePath: (value: string) => string,
    repoRoot: string,
    meshName: string,
    branch: string,
    worktreeBaseDir?: string,
    // BRANCH-REUSE TOLERANCE: a worktree DIRECTORY is named for the branch it was
    // created with and is deliberately never renamed when the branch is later
    // switched or reused. Once the stale worktreeBranch record is reconciled to
    // git truth, the derived expected path names the NEW branch while the directory
    // still names the ORIGINAL one — so this guard would refuse a genuinely managed
    // worktree it had previously accepted. Accepting the path derived from the
    // pre-reconcile branch keeps the guard's real purpose (refuse paths we never
    // created) while tolerating the rename-free reuse the design intends. Same
    // shape as the legacy-layout tolerance above.
    originalBranch?: string,
): string[] {
    const safeBranch = branch.replace(/[/\\:*?"<>|]/g, '-').replace(/^\.+|\.+$/g, '');
    const safeMeshName = meshName.replace(/[/\\:*?"<>|]/g, '-').replace(/^\.+|\.+$/g, '');
    const legacyPath = pathJoin(pathDirname(repoRoot), LEGACY_WORKTREE_DIR_NAME, safeMeshName, safeBranch);
    const reuseBranch = typeof originalBranch === 'string' ? originalBranch.trim() : '';
    const candidates = [
        resolveWorktreePath(repoRoot, meshName, branch, worktreeBaseDir),
        legacyPath,
        ...(reuseBranch && reuseBranch !== branch ? [
            resolveWorktreePath(repoRoot, meshName, reuseBranch, worktreeBaseDir),
            pathJoin(pathDirname(repoRoot), LEGACY_WORKTREE_DIR_NAME, safeMeshName,
                reuseBranch.replace(/[/\\:*?"<>|]/g, '-').replace(/^\.+|\.+$/g, '')),
        ] : []),
    ];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const c of candidates) {
        const n = normalizePath(c);
        if (!seen.has(n)) { seen.add(n); out.push(n); }
    }
    return out;
}

/** A source repo root usable for ref lookups (present on disk). */
function repoRootUsable(repoRoot: string | undefined): boolean {
    return typeof repoRoot === 'string' && repoRoot.trim().length > 0 && fs.existsSync(repoRoot.trim());
}

/** Read a mesh policy's worktreeBaseDir override, or undefined when unset/blank. */
function meshWorktreeBaseDir(mesh: any): string | undefined {
    const v = mesh?.policy?.worktreeBaseDir;
    return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/**
 * Both known build-track home dir names (see track-identity.ts). Listed
 * directly rather than imported from getTrackIdentity() for every track: the
 * set is exactly {stable, preview} and is not expected to grow silently —
 * a new track would need this list updated deliberately anyway.
 */
const TRACK_CONFIG_DIR_NAMES = ['.adhdev', '.adhdev-preview'];

/**
 * True when `actualPath` sits under `<homedir>/<any known track dir>/worktrees/`
 * but was NOT accepted by `expectedPaths` — i.e. it looks like a worktree
 * created under the OLD track-unaware base (`getDefaultWorktreeBaseDir()`
 * used to hard-code `.adhdev` regardless of build track; fixed in oss
 * c24ae254). This is a distinct legacy shape from `LEGACY_WORKTREE_DIR_NAME`
 * above (which predates the home-dir base entirely) — that shape IS in
 * `expectedPaths` and never reaches this helper. Detection only; it must
 * never be added to `expectedPaths` — recognizing the shape to explain a
 * refusal is not the same as accepting it as managed for a different track's
 * daemon, which would defeat the per-track isolation the fix restored.
 */
function looksLikeCrossTrackWorktreePath(actualPath: string, normalizePath: (value: string) => string): boolean {
    const home = normalizePath(homedir());
    return TRACK_CONFIG_DIR_NAMES.some(trackDirName => {
        const trackWorktreesDir = pathJoin(home, trackDirName, 'worktrees');
        return actualPath === normalizePath(trackWorktreesDir) || actualPath.startsWith(normalizePath(trackWorktreesDir) + pathSep);
    });
}

/**
 * Build the unexpected-path recoveryHint, adding a legacy-path escape hatch
 * when the path matches the pre-track-fix layout (see
 * looksLikeCrossTrackWorktreePath). Conditional rather than unconditional:
 * an unrelated unmanaged/unsafe path (e.g. a manually-created worktree
 * outside any ADHDev base) should not be told "this may be a legacy path" —
 * that would misdirect an operator toward force-removing something that was
 * never ADHDev-managed at all.
 */
function unexpectedPathRecoveryHint(actualPath: string, normalizePath: (value: string) => string, suffix: string): string {
    const base = 'Use git worktree list/status to inspect the path. Retry only after confirming the mesh node metadata points to an ADHDev-managed worktree.';
    const legacyHint = looksLikeCrossTrackWorktreePath(actualPath, normalizePath)
        ? " This path matches the layout used before worktree paths became build-track-aware (oss c24ae254) and is likely a legacy worktree from an older daemon version — mesh_remove_node will not remove it automatically. To clean it up: run `git worktree remove --force '" + actualPath + "'` directly, then retry mesh_remove_node so it can drop the now-missing-path node from the mesh registry."
        : '';
    return base + legacyHint + suffix;
}

/**
 * Live-occupancy probe: is a running session still attached to this worktree?
 *
 * WORKTREE-DELETED-WHILE-RUNNING (2026-08-16): `mesh_remove_node` prechecked
 * only metadata/path/branch/dirtiness, then — for a worktree, whose default
 * session cleanup mode is `stop_and_delete` — killed the session and deleted
 * the directory. Nothing anywhere in that path asked whether an agent was
 * still WORKING in it. A worker mid-task therefore had its worktree removed
 * out from under it, losing everything not already pushed (the branch was
 * unpushed, so a commit would not have saved it either).
 *
 * The retention reaper already refuses on a live session and does so
 * fail-closed (mesh-worktree-retention.ts). This brings the manual/dispatched
 * removal path to the same standard, at the precheck — which runs BEFORE the
 * destructive session cleanup, so a refusal leaves the session fully intact.
 *
 * Fail-closed on an unavailable session host: without an inventory we cannot
 * prove the worktree is idle, and the cost asymmetry is stark — a wrong
 * "occupied" only delays a cleanup, a wrong "idle" destroys live work.
 * `force:true` is the documented operator override.
 */
async function findLiveSessionOnWorktree(self: DaemonCommandRouter, node: any, nodeId: string): Promise<
    { state: 'idle' } | { state: 'occupied'; sessionId: string } | { state: 'unknown'; error: string }
> {
    const control = self.deps.sessionHostControl;
    if (!control) return { state: 'unknown', error: 'session host control unavailable' };
    let sessions: any[];
    try {
        sessions = await control.listSessions();
    } catch (e: any) {
        return { state: 'unknown', error: String(e?.message || e || 'listSessions failed') };
    }
    if (!Array.isArray(sessions)) return { state: 'unknown', error: 'session inventory was not a list' };
    for (const record of sessions) {
        // Reuse the exact node↔session matching the destructive cleanup uses, so
        // the guard can never disagree with what cleanupMeshSessions would act on.
        if (!sessionMatchesMeshNode(self, record, node, nodeId)) continue;
        // Only a live runtime blocks; stopped/failed/inactive records do not.
        if (getSessionHostSurfaceKind(record) !== 'live_runtime') continue;
        return { state: 'occupied', sessionId: String(record?.sessionId || '') };
    }
    return { state: 'idle' };
}

/**
 * Unpushed-commit probe: does the worktree branch hold commits that exist
 * nowhere else? Complements the dirty guard, which only sees UNCOMMITTED
 * changes — a worker who committed (as they are told to, precisely so work
 * survives) but has not pushed yet leaves a CLEAN `git status`, so the dirty
 * guard waves the removal through and the commits die with the directory.
 *
 * "Somewhere else" means any remote-tracking ref: if HEAD is contained in one,
 * the commits are on a remote and removing the directory loses nothing. This
 * checks reachability from remote refs rather than the branch's own configured
 * upstream, because a worktree branch typically has NO upstream configured
 * until its first push — and treating "no upstream" as "nothing to protect"
 * would invert the guard exactly when it matters most.
 *
 * Scope: only applies when the repo HAS a remote. In a repo with no remote
 * configured at all there is nowhere to push to, so every commit would read as
 * "unpushed" and the guard would block every legitimate cleanup — including in
 * purely local repos, which are a normal way to use a mesh. "Nothing to push
 * to" is not the same as "work at risk", and a guard that can never be
 * satisfied is a guard operators learn to `force` past, which would erode the
 * live-occupancy guard alongside it.
 *
 * Best-effort and fail-open on probe failure: this is an ADDITIONAL guard, and
 * the branch ref itself is preserved when unmerged, so a probe error must not
 * block an otherwise-legitimate cleanup.
 */
async function hasUnpushedWorktreeCommits(workspace: string): Promise<{ unpushed: true; count: number } | { unpushed: false }> {
    try {
        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const execFileAsync = promisify(execFile);
        const git = async (gitArgs: string[]) => {
            const { stdout } = await execFileAsync('git', gitArgs, {
                cwd: workspace, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: gitChildEnv(),
            });
            return String(stdout).trim();
        };
        // No remote configured → nothing to be "unpushed" relative to.
        if (!(await git(['remote']))) return { unpushed: false };
        const count = Number.parseInt(await git(['rev-list', '--count', 'HEAD', '--not', '--remotes']), 10);
        return Number.isFinite(count) && count > 0 ? { unpushed: true, count } : { unpushed: false };
    } catch {
        return { unpushed: false };
    }
}

export function sessionMatchesMeshNode(self: DaemonCommandRouter, record: any, node: any, nodeId: string, sessionIds?: Set<string>): boolean {
        const sessionId = typeof record?.sessionId === 'string' ? record.sessionId : '';
        if (!sessionId) return false;
        if (sessionIds?.size) return sessionIds.has(sessionId);
        const workspace = typeof node?.workspace === 'string' ? node.workspace : '';
        if (workspace && record?.workspace === workspace) return true;
        if (record?.meta?.meshNodeId === nodeId) return true;
        return false;
    }

    /**
     * Best-effort recursive removal of a managed worktree directory.
     *
     * The git-registry de-registration is the safety-critical step of worktree
     * teardown; a leftover directory must never gate dropping the node from the
     * mesh. On Windows, `fs.rmSync` can throw EINVAL/EPERM/EBUSY on submodule
     * gitlink (`.git`) files, long paths, junctions, or while a just-stopped
     * delegate session is still releasing a handle/cwd on the directory. This
     * helper absorbs those errors (never throws), with bounded retries + backoff
     * to give handles time to release, and reports whether residue remains.
     */
export async function bestEffortRemoveWorktreeDir(self: DaemonCommandRouter, dir: string): Promise<{ removed: boolean; residue: boolean; error?: string }> {
        if (!dir || !fs.existsSync(dir)) return { removed: true, residue: false };
        const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
        // EINVAL is the Windows symptom for submodule gitlink residue; the rest are
        // transient lock/permission classes. None should escape as a throw here.
        const ABSORB = new Set(['EINVAL', 'EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES', 'EMFILE', 'ENFILE']);
        let lastErr: any;
        for (let attempt = 0; attempt < 4; attempt++) {
            try {
                // maxRetries/retryDelay give fs.rmSync its own internal backoff for
                // EBUSY/EPERM/ENOTEMPTY; the outer loop extends tolerance to EINVAL.
                fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
                if (!fs.existsSync(dir)) return { removed: true, residue: false };
                lastErr = new Error('directory still present after rmSync');
            } catch (e: any) {
                lastErr = e;
                const code = typeof e?.code === 'string' ? e.code : '';
                if (code && !ABSORB.has(code)) {
                    // Unexpected error class — stay best-effort (no throw) but stop retrying.
                    break;
                }
            }
            await sleep(150 * (attempt + 1));
        }
        return fs.existsSync(dir)
            ? { removed: false, residue: true, error: String(lastErr?.message || lastErr || 'unknown rm error') }
            : { removed: true, residue: false };
    }

    /**
     * Non-destructive precheck mirroring every REFUSAL condition in
     * {@link cleanupLocalWorktreeNode} — missing workspace / source-repo / branch
     * metadata, unexpected (non-managed) path, branch mismatch — PLUS the
     * dirty-worktree guard that `removeWorktree(requireClean)` enforces
     * (`git status --porcelain`). It performs ZERO destructive actions: no
     * `git worktree remove`, no `git worktree prune`, no directory deletion.
     *
     * remove_mesh_node calls this BEFORE any session cleanup so that a refusal
     * (the common one being a dirty worktree) does not first stop/delete the
     * delegated session and orphan it — the original ordering bug. Success/skip
     * cases that the real cleanup handles idempotently (worktree path already
     * gone, git-de-registered residue) are NOT refusals and return `{ ok: true }`.
     *
     * `force:true` skips the dirty guard, preserving `removeWorktree`'s
     * `requireClean: !force` semantics. This is a read-only superset check; the
     * authoritative `requireClean` guard inside `removeWorktree` is intentionally
     * kept as a second line of defense against a precheck→execute race.
     */
export async function precheckLocalWorktreeRemovable(self: DaemonCommandRouter, args: {
        mesh: any;
        node: any;
        nodeId: string;
        force?: boolean;
    }): Promise<{ ok: true } | { ok: false; code: string; error: string; recoveryHint: string }> {
        const sessionPreservedNote = ' The delegated session was left running (not stopped) — resolve the issue and retry mesh_remove_node.';
        const workspace = typeof args.node?.workspace === 'string' ? args.node.workspace.trim() : '';
        if (!workspace) {
            return {
                ok: false,
                code: 'mesh_worktree_cleanup_missing_workspace',
                error: `Worktree node '${args.nodeId}' is missing workspace metadata`,
                recoveryHint: 'Inspect the mesh node record before removing it, or remove stale metadata manually only after confirming no managed worktree remains.' + sessionPreservedNote,
            };
        }

        // Worktree path already gone → not a refusal; the real cleanup returns a
        // skipped:true success and the node is dropped from the registry.
        if (!fs.existsSync(workspace)) return { ok: true };

        const sourceNode = args.node?.clonedFromNodeId
            ? args.mesh?.nodes?.find((n: any) => meshNodeIdMatches(n, args.node.clonedFromNodeId))
            : args.mesh?.nodes?.find((n: any) => !n.isLocalWorktree);
        let repoRoot = typeof sourceNode?.repoRoot === 'string' && sourceNode.repoRoot.trim()
            ? sourceNode.repoRoot.trim()
            : typeof sourceNode?.workspace === 'string' && sourceNode.workspace.trim()
                ? sourceNode.workspace.trim()
                : '';
        // Parent node gone / source repo unusable: fall back to the worktree's own
        // recorded source repository, only after proving it is a linked worktree of it.
        if (!repoRootUsable(repoRoot)) {
            const own = await resolveLinkedWorktreeSource(workspace);
            if (own.ok) repoRoot = own.repoRoot;
        }
        if (!repoRoot || !fs.existsSync(repoRoot)) {
            return {
                ok: false,
                code: 'mesh_worktree_cleanup_missing_source_repo',
                error: `Refusing to remove worktree '${workspace}' because the source repo root is unavailable`,
                recoveryHint: 'Run mesh_remove_node from the machine that owns the source repo, or verify the source node metadata before retrying.' + sessionPreservedNote,
            };
        }
        if (typeof args.node?.worktreeBranch !== 'string' || !args.node.worktreeBranch.trim()) {
            return {
                ok: false,
                code: 'mesh_worktree_cleanup_missing_branch',
                error: `Refusing to remove worktree '${workspace}' because worktreeBranch metadata is missing`,
                recoveryHint: 'Confirm this is an ADHDev-managed worktree before removing it manually; managed worktree nodes include worktreeBranch metadata.' + sessionPreservedNote,
            };
        }

        const { resolveWorktreePath, listWorktrees } = await import('../git/git-worktree.js');
        const normalizePath = (value: string) => {
            const resolved = pathResolve(value);
            try { return fs.realpathSync(resolved); } catch { return resolved; }
        };
        const meshName = String(args.mesh?.name || args.mesh?.id || 'mesh');
        // Back-compat: accept the current base (policy override or home default) AND
        // the legacy <repoParent>/.adhdev-worktrees layout, so a worktree created
        // before the base migration is not stranded by an 'unexpected_path' refusal.
        const expectedPaths = acceptableManagedWorktreePaths(
            resolveWorktreePath, normalizePath, repoRoot, meshName, args.node.worktreeBranch, meshWorktreeBaseDir(args.mesh),
            // The directory's own trailing segment, so a reused worktree (directory
            // named for the branch it was CREATED with) is still recognised after the
            // worktreeBranch record is reconciled to a later branch. Only ever ADDS a
            // candidate under the managed base; a path we never created still refuses.
            workingDirBasename(workspace),
        );
        const actualPath = normalizePath(workspace);
        if (!expectedPaths.includes(actualPath)) {
            return {
                ok: false,
                code: 'mesh_worktree_cleanup_unexpected_path',
                error: `Refusing to remove worktree '${workspace}' because it is not at the expected managed path '${expectedPaths[0]}'`,
                recoveryHint: unexpectedPathRecoveryHint(actualPath, normalizePath, sessionPreservedNote),
            };
        }

        const entries = await listWorktrees(repoRoot);
        const managedEntry = entries.find(entry => normalizePath(entry.path) === actualPath);
        // De-registered residue (git no longer lists it as a worktree) is an
        // idempotent recovery path in the real cleanup, NOT a refusal — neither the
        // branch-mismatch nor the dirty check applies, so let the removal proceed.
        if (!managedEntry) return { ok: true };

        // Same reconciliation as the real cleanup path (see the comment there), so
        // the read-only preflight does not predict a refusal the actual removal
        // would not hit. Mutates only the in-memory node copy for this check.
        const preflightReconcile = reconcileWorktreeBranch({
            node: args.node,
            observedBranch: managedEntry.branch,
        });
        if (preflightReconcile.patch) Object.assign(args.node, preflightReconcile.patch);
        if (managedEntry.branch && managedEntry.branch !== args.node.worktreeBranch) {
            return {
                ok: false,
                code: 'mesh_worktree_cleanup_branch_mismatch',
                error: `Refusing to remove '${workspace}' because git reports branch '${managedEntry.branch}', expected '${args.node.worktreeBranch}'`,
                recoveryHint: 'Inspect the worktree branch and mesh metadata before retrying cleanup.' + sessionPreservedNote,
            };
        }

        // Live-occupancy guard — refuse while an agent is still working in this
        // worktree. Placed BEFORE the dirty guard because it is the stronger
        // objection: a busy worktree must not be removed even when it is clean.
        // `force:true` overrides, matching every other guard here.
        if (args.force !== true) {
            const occupancy = await findLiveSessionOnWorktree(self, args.node, args.nodeId);
            if (occupancy.state === 'occupied') {
                return {
                    ok: false,
                    code: 'mesh_worktree_cleanup_live_session',
                    error: `Refusing to remove worktree '${workspace}' because session ${occupancy.sessionId} is still live in it`,
                    recoveryHint: 'Wait for the session to finish, or stop it explicitly (mesh_cleanup_sessions) before retrying mesh_remove_node. Pass force:true only if you accept losing whatever that session has not yet pushed.' + sessionPreservedNote,
                };
            }
            if (occupancy.state === 'unknown') {
                return {
                    ok: false,
                    code: 'mesh_worktree_cleanup_live_session_unverified',
                    error: `Refusing to remove worktree '${workspace}' because session liveness could not be verified: ${occupancy.error}`,
                    recoveryHint: 'Removal is refused fail-closed when the session inventory is unavailable, so a running agent is never deleted out from under itself. Restore the session host and retry, or pass force:true if you have confirmed by other means that nothing is running in this worktree.' + sessionPreservedNote,
                };
            }
        }

        // Dirty-worktree guard — a read-only mirror of removeWorktree(requireClean)
        // (`git status --porcelain` run inside the worktree). `force:true` skips it,
        // preserving the requireClean:!force semantics.
        if (args.force !== true) {
            const { execFile } = await import('node:child_process');
            const { promisify } = await import('node:util');
            const execFileAsync = promisify(execFile);
            try {
                const { stdout } = await execFileAsync('git', ['status', '--porcelain'], {
                    cwd: workspace, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: gitChildEnv(),
                });
                if (stdout.trim()) {
                    return {
                        ok: false,
                        code: 'mesh_worktree_cleanup_dirty',
                        error: `Refusing to remove dirty worktree: ${workspace}`,
                        recoveryHint: 'Commit, stash, or intentionally discard the worktree changes before retrying mesh_remove_node. The mesh registry entry is preserved until cleanup is safe.' + sessionPreservedNote,
                    };
                }
            } catch {
                // A status probe failure is not itself proof of dirtiness; defer to
                // the authoritative removeWorktree(requireClean) guard rather than
                // refusing here (which would block an otherwise-clean removal).
                return { ok: true };
            }
        }

        // Unpushed-commit guard — the dirty guard above sees only UNCOMMITTED
        // work; committed-but-unpushed commits leave a CLEAN status and would be
        // destroyed silently along with the directory.
        //
        // Ordered AFTER the dirty guard deliberately: an uncommitted-changes
        // refusal is the more specific and more actionable of the two (commit,
        // stash, or discard), and it is the long-established code that callers
        // and tests already branch on. A dirty worktree is almost always also
        // unpushed, so running this first would have silently relabelled the
        // common dirty refusal as an unpushed one.
        if (args.force !== true) {
            const unpushed = await hasUnpushedWorktreeCommits(workspace);
            if (unpushed.unpushed) {
                return {
                    ok: false,
                    code: 'mesh_worktree_cleanup_unpushed_commits',
                    error: `Refusing to remove worktree '${workspace}' because it has ${unpushed.count} commit(s) not present on any remote`,
                    recoveryHint: 'Push the branch (or confirm the commits are already landed elsewhere) before retrying mesh_remove_node. Pass force:true only if you accept discarding those commits.' + sessionPreservedNote,
                };
            }
        }

        return { ok: true };
    }

export async function cleanupLocalWorktreeNode(self: DaemonCommandRouter, args: {
        mesh: any;
        node: any;
        nodeId: string;
        force?: boolean;
    }): Promise<{ success: true; skipped?: boolean; removedPath?: string; repoRoot?: string; reason?: string; fallback?: string; forced?: boolean; convergence?: Record<string, unknown>; recovered?: boolean; residue?: boolean; residueWarning?: string; residueError?: string; branchRefDeleted?: boolean; branchRefReason?: string; branchRefForced?: boolean; branchRefWarning?: string } | { success: false; code: string; error: string; recoveryHint: string; convergence?: Record<string, unknown> }> {
        const workspace = typeof args.node?.workspace === 'string' ? args.node.workspace.trim() : '';
        if (!workspace) {
            return {
                success: false,
                code: 'mesh_worktree_cleanup_missing_workspace',
                error: `Worktree node '${args.nodeId}' is missing workspace metadata`,
                recoveryHint: 'Inspect the mesh node record before removing it, or remove stale metadata manually only after confirming no managed worktree remains.',
            };
        }

        const worktreeExists = fs.existsSync(workspace);
        const sourceNode = args.node?.clonedFromNodeId
            ? args.mesh?.nodes?.find((n: any) => meshNodeIdMatches(n, args.node.clonedFromNodeId))
            : args.mesh?.nodes?.find((n: any) => !n.isLocalWorktree);
        let repoRoot = typeof sourceNode?.repoRoot === 'string' && sourceNode.repoRoot.trim()
            ? sourceNode.repoRoot.trim()
            : typeof sourceNode?.workspace === 'string' && sourceNode.workspace.trim()
                ? sourceNode.workspace.trim()
                : '';

        if (!worktreeExists) {
            return { success: true, skipped: true, removedPath: workspace, repoRoot: repoRoot || undefined, reason: 'worktree_path_missing' };
        }
        // Parent node gone / source repo unusable: fall back to the worktree's own
        // recorded source repository, only after proving it is a linked worktree of it.
        if (!repoRootUsable(repoRoot)) {
            const own = await resolveLinkedWorktreeSource(workspace);
            if (own.ok) repoRoot = own.repoRoot;
        }
        if (!repoRoot || !fs.existsSync(repoRoot)) {
            return {
                success: false,
                code: 'mesh_worktree_cleanup_missing_source_repo',
                error: `Refusing to remove worktree '${workspace}' because the source repo root is unavailable`,
                recoveryHint: 'Run mesh_remove_node from the machine that owns the source repo, or verify the source node metadata before retrying.',
            };
        }
        if (typeof args.node?.worktreeBranch !== 'string' || !args.node.worktreeBranch.trim()) {
            return {
                success: false,
                code: 'mesh_worktree_cleanup_missing_branch',
                error: `Refusing to remove worktree '${workspace}' because worktreeBranch metadata is missing`,
                recoveryHint: 'Confirm this is an ADHDev-managed worktree before removing it manually; managed worktree nodes include worktreeBranch metadata.',
            };
        }

        const { resolveWorktreePath, listWorktrees, removeWorktree } = await import('../git/git-worktree.js');
        const normalizePath = (value: string) => {
            const resolved = pathResolve(value);
            try { return fs.realpathSync(resolved); } catch { return resolved; }
        };
        const meshName = String(args.mesh?.name || args.mesh?.id || 'mesh');
        // Back-compat: accept the current base (policy override or home default) AND
        // the legacy <repoParent>/.adhdev-worktrees layout — mirrors the precheck so a
        // legacy-located worktree is still removable rather than stranded.
        const expectedPaths = acceptableManagedWorktreePaths(
            resolveWorktreePath, normalizePath, repoRoot, meshName, args.node.worktreeBranch, meshWorktreeBaseDir(args.mesh),
            // The directory's own trailing segment, so a reused worktree (directory
            // named for the branch it was CREATED with) is still recognised after the
            // worktreeBranch record is reconciled to a later branch. Only ever ADDS a
            // candidate under the managed base; a path we never created still refuses.
            workingDirBasename(workspace),
        );
        const actualPath = normalizePath(workspace);
        if (!expectedPaths.includes(actualPath)) {
            return {
                success: false,
                code: 'mesh_worktree_cleanup_unexpected_path',
                error: `Refusing to remove worktree '${workspace}' because it is not at the expected managed path '${expectedPaths[0]}'`,
                recoveryHint: unexpectedPathRecoveryHint(actualPath, normalizePath, ''),
            };
        }

        const entries = await listWorktrees(repoRoot);
        const managedEntry = entries.find(entry => normalizePath(entry.path) === actualPath);
        if (!managedEntry) {
            // Idempotent residue recovery (NOT a refusal). By this point the path is
            // already proven ADHDev-managed: worktreeBranch metadata is present and
            // actualPath === expectedPath. Git nonetheless no longer lists it as a
            // worktree. This is the post-force-fallback re-entry state — an earlier
            // removal de-registered the worktree from git but left the directory
            // behind (commonly Windows EINVAL on submodule gitlink files). Refusing
            // here would strand the node in mesh membership forever, so prune any
            // stale registration, best-effort remove the leftover directory, and
            // report success so the caller drops the node from the mesh registry.
            try {
                const { execFile } = await import('node:child_process');
                const { promisify } = await import('node:util');
                const execFileAsync = promisify(execFile);
                await execFileAsync('git', ['worktree', 'prune'], {
                    cwd: repoRoot, encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true, env: gitChildEnv(),
                });
            } catch { /* prune is best-effort */ }
            const rm = await self.bestEffortRemoveWorktreeDir(workspace);
            return {
                success: true,
                removedPath: workspace,
                repoRoot,
                reason: 'worktree_unregistered_residue_recovered',
                recovered: true,
                ...(rm.residue ? {
                    residue: true,
                    residueWarning: `Worktree was already de-registered from git but the directory could not be fully removed (leftover residue at '${workspace}'): ${rm.error || 'unknown error'}. The node will be dropped from the mesh; remove the directory manually if needed.`,
                    residueError: rm.error,
                } : {}),
            };
        }
        // STALE-WORKTREE-BRANCH: `worktreeBranch` is stamped once at clone time and
        // was never updated afterwards, so a worktree switched (or reused) onto a
        // later branch keeps naming the original one and this guard refused forever
        // — which pinned the mesh at its node cap and blocked unrelated work.
        // Reconcile the RECORD to observed git truth first; the guard still refuses
        // anything the reconciler cannot explain. Work-loss safety does not rest on
        // this comparison: `mergeConvergence` below independently verifies merged-ness
        // and preserves the branch ref when it is not merged.
        const branchReconcile = reconcileWorktreeBranch({
            node: args.node,
            observedBranch: managedEntry.branch,
        });
        if (branchReconcile.patch) {
            Object.assign(args.node, branchReconcile.patch);
            try {
                const { meshRecord } = await import('../mesh/mesh-record.js');
                meshRecord(String(args.mesh?.id || ''), 'worktree_branch_reconciled', {
                    nodeId: args.nodeId,
                    payload: {
                        workspace,
                        recordedBranch: branchReconcile.recordedBranch,
                        observedBranch: branchReconcile.observedBranch,
                        at: 'cleanup_preflight',
                    },
                }, { local: true });
            } catch { /* ledger append is best-effort */ }
        }
        if (managedEntry.branch && managedEntry.branch !== args.node.worktreeBranch) {
            return {
                success: false,
                code: 'mesh_worktree_cleanup_branch_mismatch',
                error: `Refusing to remove '${workspace}' because git reports branch '${managedEntry.branch}', expected '${args.node.worktreeBranch}'`,
                recoveryHint: 'Inspect the worktree branch and mesh metadata before retrying cleanup.',
            };
        }

        // Always evaluate real merge convergence so we can decide whether the
        // branch ref is safe to delete after removal — even on the force path,
        // where `force_override` only authorizes the *worktree* removal and must
        // NOT be taken as proof the branch is merged (that would risk work loss).
        const mergeConvergence = await self.getWorktreeForceCleanupConvergence({ repoRoot, workspace, node: args.node });
        const forceFallbackConvergence = args.force
            ? { allow: true, status: 'force_override', source: 'caller_force_flag' }
            : mergeConvergence;

        // After the worktree is removed, delete the branch ref iff the branch is
        // fully merged into the default ref (no work loss). Otherwise preserve it
        // and surface a warning. `mergeConvergence` (NOT the force override) is the
        // authority on merged-ness.
        const deleteBranchIfMerged = async () => {
            const branch = String(args.node.worktreeBranch).trim();
            const status = mergeConvergence.allow ? (mergeConvergence.status || '') : '';
            const MERGED_STATUSES = new Set([
                'merged_to_main', 'merged_pushed', 'merged_to_default_ref', 'cleanup_candidate',
            ]);
            const PATCH_EQUIV_STATUS = 'patch_equivalent_to_default_ref';
            if (!branch) {
                return { branchRefDeleted: false, branchRefReason: 'empty_branch_name' };
            }
            if (!mergeConvergence.allow || (!MERGED_STATUSES.has(status) && status !== PATCH_EQUIV_STATUS)) {
                return {
                    branchRefDeleted: false,
                    branchRefReason: `branch_not_merged_preserved: ${mergeConvergence.error || mergeConvergence.status || 'convergence_unverified'}`,
                    branchRefWarning: `Branch ref '${branch}' was preserved (not deleted) because it is not confirmed merged into the default ref — no work was lost. Merge it (or pass a verified branchConvergence final state) and re-run cleanup, or delete it manually after confirming.`,
                };
            }
            const { deleteBranchRef } = await import('../git/git-worktree.js');
            // `-d` can detect a true fast-forward/merge; patch-equivalent landings
            // (squash/cherry-pick) are invisible to `-d`, so allow the verified `-D`
            // fallback only for the patch-equivalence status.
            const res = await deleteBranchRef(repoRoot, branch, { safeDeleteOnly: status !== PATCH_EQUIV_STATUS });
            return {
                branchRefDeleted: res.deleted,
                branchRefReason: res.reason,
                ...(res.forced ? { branchRefForced: true } : {}),
                ...(res.deleted ? {} : {
                    branchRefWarning: `Branch ref '${branch}' could not be deleted (${res.reason}); it was preserved so no work is lost.`,
                }),
            };
        };

        try {
            const result = await removeWorktree(repoRoot, workspace, {
                requireClean: !args.force,
                allowSubmoduleForceFallback: forceFallbackConvergence.allow,
            });
            const branchOutcome = await deleteBranchIfMerged();
            return {
                success: true,
                removedPath: result.removedPath,
                repoRoot,
                ...branchOutcome,
                ...(result.fallback ? {
                    fallback: result.fallback,
                    forced: result.forced,
                    reason: result.reason,
                    convergence: forceFallbackConvergence,
                } : {}),
            };
        } catch (e: any) {
            const message = String(e?.message || e || 'worktree cleanup failed');
            const dirty = message.includes('dirty worktree') || message.includes('local changes');
            const isSubmoduleGuard = /working trees containing submodules cannot be moved or removed/i.test(message);
            const submoduleForceBlocked = isSubmoduleGuard && !forceFallbackConvergence.allow;

            // Fallback path — gated on the CALLER's force/convergence authorization, not
            // on the specific error text. Previously this required the submodule-guard
            // regex, so any other removal failure (most importantly a live delegate
            // session holding a lock on the worktree directory) skipped the fallback
            // entirely and fell straight through to the generic failure below — the
            // best-effort fs removal was never once attempted for those. `.allow` is the
            // real precondition: it means the caller passed force, or convergence was
            // independently verified, so the worktree is safe to drop. Branch-ref
            // deletion still keys off `mergeConvergence` (see deleteBranchIfMerged), NOT
            // this flag, so widening the gate cannot delete an unmerged branch ref.
            // A `dirty` worktree without force still fails below: force:false leaves
            // .allow false unless convergence was verified.
            if (forceFallbackConvergence.allow && !dirty) {
                const { execFile } = await import('node:child_process');
                const { promisify } = await import('node:util');
                const execFileAsync = promisify(execFile);
                const GIT_TIMEOUT_CLEANUP = 30_000;
                const GIT_MAX_BUFFER_CLEANUP = 4 * 1024 * 1024;
                // The reason label reflects what actually blocked removal, so a
                // session-lock failure is no longer misreported as a submodule guard.
                const fallbackReason = isSubmoduleGuard
                    ? 'working_trees_containing_submodules' as const
                    : 'worktree_remove_failed' as const;
                try {
                    // git refuses to remove a worktree whose submodules are populated. Do NOT run
                    // `git submodule deinit`: it deletes the `[submodule ...]` sections from the SHARED
                    // `.git/config`, which breaks every sibling worktree. Instead delete only THIS
                    // worktree's submodule checkouts (their git dirs under `.git/worktrees/<name>/modules`
                    // go with the worktree admin dir), leaving the shared config untouched, then
                    // force-remove the worktree below. A submodule path that is, or passes through, a
                    // symlink (or is not a real directory inside the worktree) is skipped, never followed.
                    if (isSubmoduleGuard) {
                        const { stdout } = await execFileAsync('git', ['-C', workspace, 'ls-files', '--stage', '-z'], {
                            encoding: 'utf8', timeout: GIT_TIMEOUT_CLEANUP, maxBuffer: GIT_MAX_BUFFER_CLEANUP, windowsHide: true, env: gitChildEnv(),
                        });
                        const nodePath = await import('node:path');
                        const nodeFs = await import('node:fs/promises');
                        const realRoot = await nodeFs.realpath(workspace);
                        for (const entry of String(stdout).split('\0')) {
                            const m = /^160000 [0-9a-f]+ \d\t(.+)$/.exec(entry);
                            if (!m) continue;
                            const rel = nodePath.normalize(m[1]!);
                            if (nodePath.isAbsolute(rel) || rel.split(nodePath.sep).includes('..')) continue;
                            let cur = realRoot;
                            let safe = true;
                            for (const part of rel.split(nodePath.sep).filter(Boolean)) {
                                cur = nodePath.join(cur, part);
                                try {
                                    const st = await nodeFs.lstat(cur);
                                    if (st.isSymbolicLink() || !st.isDirectory()) { safe = false; break; }
                                } catch { safe = false; break; }
                            }
                            if (!safe) continue;
                            let realSub: string;
                            try { realSub = await nodeFs.realpath(cur); } catch { continue; }
                            if (realSub !== cur || !realSub.startsWith(realRoot + nodePath.sep)) continue;
                            await nodeFs.rm(realSub, { recursive: true, force: true });
                        }
                    }
                    await execFileAsync('git', ['worktree', 'remove', '--force', workspace], {
                        cwd: repoRoot, encoding: 'utf8', timeout: GIT_TIMEOUT_CLEANUP, maxBuffer: GIT_MAX_BUFFER_CLEANUP, windowsHide: true, env: gitChildEnv(),
                    });
                    const branchOutcome = await deleteBranchIfMerged();
                    return {
                        success: true,
                        removedPath: workspace,
                        repoRoot,
                        ...branchOutcome,
                        fallback: isSubmoduleGuard
                            ? 'git_worktree_remove_submodule_deinit' as const
                            : 'git_worktree_remove_force' as const,
                        forced: true,
                        reason: fallbackReason,
                        convergence: forceFallbackConvergence,
                    };
                } catch (deinitError: any) {
                    // Final fallback: the forced remove still failed — best-effort
                    // directory removal + prune. The path is already proven
                    // managed/converged here, and a leftover directory must NOT gate
                    // dropping the node from the mesh, so absorb Windows EINVAL/EPERM
                    // (and a still-held session lock) and report success with a residue
                    // warning instead of failing the whole removal.
                    const rm = await self.bestEffortRemoveWorktreeDir(workspace);
                    try {
                        await execFileAsync('git', ['worktree', 'prune'], {
                            cwd: repoRoot, encoding: 'utf8', timeout: GIT_TIMEOUT_CLEANUP, maxBuffer: GIT_MAX_BUFFER_CLEANUP, windowsHide: true, env: gitChildEnv(),
                        });
                    } catch { /* prune is best-effort */ }
                    const branchOutcome = await deleteBranchIfMerged();
                    return {
                        success: true,
                        removedPath: workspace,
                        repoRoot,
                        ...branchOutcome,
                        fallback: 'fs_rm_worktree_prune' as const,
                        forced: true,
                        reason: fallbackReason,
                        convergence: forceFallbackConvergence,
                        ...(rm.residue ? {
                            residue: true,
                            residueWarning: `Worktree was de-registered from git but the directory could not be fully removed (leftover residue at '${workspace}'): ${rm.error || 'unknown error'}; the forced remove first failed with: ${deinitError?.message || deinitError}. The node will be dropped from the mesh; remove the directory manually if needed.`,
                            residueError: rm.error,
                        } : {}),
                    };
                }
            }

            return {
                success: false,
                code: dirty
                    ? 'mesh_worktree_cleanup_dirty'
                    : submoduleForceBlocked
                        ? 'mesh_worktree_cleanup_force_fallback_blocked'
                        : 'mesh_worktree_cleanup_failed',
                error: submoduleForceBlocked
                    ? `${message}; refusing --force fallback because convergence could not be verified: ${forceFallbackConvergence.error || 'unknown convergence state'}`
                    : message,
                recoveryHint: dirty
                    ? 'Commit, stash, or intentionally discard the worktree changes before retrying mesh_remove_node. The mesh registry entry is preserved until cleanup is safe.'
                    : submoduleForceBlocked
                        ? 'Verify the worktree branch is merged/contained in the source default branch (for example origin/main) or mark the node with a safe branchConvergence final state, or pass force:true if content is confirmed already in main.'
                        : 'Inspect git worktree status/list from the source repo and retry after resolving the reported cleanup failure.',
                ...(submoduleForceBlocked ? { convergence: forceFallbackConvergence } : {}),
            };
        }
    }

export async function getWorktreeForceCleanupConvergence(self: DaemonCommandRouter, args: {
        repoRoot: string;
        workspace: string;
        node: any;
    }): Promise<{ allow: boolean; status?: string; source?: string; ref?: string; error?: string }> {
        const metadataStatus = typeof args.node?.branchConvergence?.status === 'string'
            ? args.node.branchConvergence.status
            : '';
        if (metadataStatus === 'merged_to_main' || metadataStatus === 'cleanup_candidate' || metadataStatus === 'merged_pushed') {
            return { allow: true, status: metadataStatus, source: 'node_branch_convergence' };
        }

        // Also allow when the node's last recorded refine job reached final convergence merged_pushed
        const refinedConvergence = typeof args.node?.refineState?.finalBranchConvergenceState?.status === 'string'
            ? args.node.refineState.finalBranchConvergenceState.status
            : typeof args.node?.lastRefineResult?.finalBranchConvergenceState?.status === 'string'
                ? args.node.lastRefineResult.finalBranchConvergenceState.status
                : '';
        if (refinedConvergence === 'merged_pushed' || refinedConvergence === 'merged_to_main') {
            return { allow: true, status: refinedConvergence, source: 'node_refine_state' };
        }

        const { execFile } = await import('node:child_process');
        const { promisify } = await import('node:util');
        const execFileAsync = promisify(execFile);
        const runGit = async (gitArgs: string[], cwd: string): Promise<string> => {
            const { stdout } = await execFileAsync('git', gitArgs, {
                cwd,
                encoding: 'utf8',
                timeout: 30_000,
                maxBuffer: 4 * 1024 * 1024,
                windowsHide: true,
                env: gitChildEnv(),
            });
            return String(stdout || '').trim();
        };

        // GHOST-WORKTREE-CLEANUP-DEADLOCK: when the worktree DIRECTORY is gone,
        // `git rev-parse HEAD` inside it fails with spawn ENOENT. Treating that
        // as "unproven" inverted the causality — the absence of the directory is
        // not evidence of risk, and it made a vanished worktree permanently
        // un-cleanable (the plan skipped it forever with convergence_unproven).
        //
        // The convergence question does NOT actually need the worktree: the
        // branch tip lives in the SOURCE repo's ref store. So when the workspace
        // is missing, resolve the branch tip from `repoRoot` instead and let the
        // ordinary containment/patch-equivalence checks below run unchanged.
        // This is strictly a change of WHERE the head commit is read from — it
        // never weakens the merged-ness verdict, so an unmerged branch still
        // returns allow:false and its ref is still preserved by the caller.
        const workspaceMissing = !args.workspace || !fs.existsSync(args.workspace);
        let head = '';
        const branch = typeof args.node?.worktreeBranch === 'string' ? args.node.worktreeBranch.trim() : '';
        if (workspaceMissing) {
            if (!repoRootUsable(args.repoRoot)) {
                return { allow: false, error: 'worktree path is missing and the source repo root is unavailable, so the branch tip cannot be resolved' };
            }
            if (!branch) {
                return { allow: false, error: 'worktree path is missing and worktreeBranch metadata is absent, so the branch tip cannot be resolved' };
            }
            try {
                head = await runGit(['rev-parse', '--verify', `${branch}^{commit}`], args.repoRoot);
            } catch {
                // The branch ref no longer exists in the source repo either. There
                // is no commit left that could carry unmerged work, so there is
                // nothing this node can still be holding — converged by absence.
                return { allow: true, status: 'worktree_and_branch_absent', source: 'git_branch_absent' };
            }
            if (!head) {
                return { allow: false, error: `branch '${branch}' resolved to an empty commit id` };
            }
        } else {
            try {
                head = await runGit(['rev-parse', 'HEAD'], args.workspace);
            } catch (e: any) {
                return { allow: false, error: `could not resolve worktree HEAD: ${e?.message || e}` };
            }
            if (!head) return { allow: false, error: 'worktree HEAD is empty' };
        }

        const candidateRefs: string[] = [];
        try {
            const defaultBranch = await runGit(['branch', '--show-current'], args.repoRoot);
            if (defaultBranch) {
                candidateRefs.push(defaultBranch, `origin/${defaultBranch}`);
            }
        } catch { /* fall through to common refs */ }
        candidateRefs.push('origin/main', 'origin/master', 'main', 'master');

        const seen = new Set<string>();
        const checkedRefs: string[] = [];
        const resolvedRefCommits: Array<{ ref: string; commit: string }> = [];
        for (const ref of candidateRefs) {
            if (!ref || seen.has(ref)) continue;
            seen.add(ref);
            let commit = '';
            try {
                commit = await runGit(['rev-parse', '--verify', `${ref}^{commit}`], args.repoRoot);
            } catch {
                continue;
            }
            checkedRefs.push(ref);
            resolvedRefCommits.push({ ref, commit });
            try {
                await runGit(['merge-base', '--is-ancestor', head, commit], args.repoRoot);
                return { allow: true, status: 'merged_to_default_ref', source: 'git_merge_base', ref };
            } catch {
                // Not contained in this candidate ref; keep checking other safe refs.
            }
        }

        // SHA-reachability fallback: the worktree HEAD is not an ancestor of any
        // candidate ref, but its CONTENT may already be present via cherry-pick /
        // squash / rebase (a different commit SHA carrying the same patch). The
        // Refinery accepts such patch-equivalent landings; mirror that here so the
        // cleanup guard does not falsely block a converged worktree. This is the
        // heavier merge-tree/patch-id path, so it only runs after every ancestor
        // check has already failed. Any failure stays conservative (NOT contained).
        for (const { ref, commit } of resolvedRefCommits) {
            let containment: MeshWorktreePatchContainmentSummary;
            try {
                containment = await checkWorktreeChangesPatchEquivalentInRef(args.repoRoot, commit, head);
            } catch {
                // Defensive: the helper is already exception-safe, but never let a
                // thrown error escape into an allow.
                continue;
            }
            if (containment.contained) {
                return { allow: true, status: 'patch_equivalent_to_default_ref', source: 'git_patch_equivalence', ref };
            }
        }

        return {
            allow: false,
            status: metadataStatus || undefined,
            error: checkedRefs.length
                ? `worktree HEAD is not contained in checked refs: ${checkedRefs.join(', ')}`
                : 'no default/main refs were available for convergence verification',
        };
    }

export function isCompletedHostedSession(self: DaemonCommandRouter, record: any): boolean {
        return record?.lifecycle === 'stopped' || record?.lifecycle === 'failed' || record?.lifecycle === 'interrupted';
    }

export async function recordIntentionalMeshSessionStop(self: DaemonCommandRouter, args: {
        meshId: string;
        nodeId: string;
        node: any;
        sessionId: string;
        mode: RepoMeshSessionCleanupMode;
        source: 'mesh_cleanup_sessions' | 'mesh_remove_node';
        action: 'stop_session' | 'delete_session_force';
    }): Promise<void> {
        try {
            const { meshRecord } = await import('../mesh/mesh-record.js');
            meshRecord(args.meshId, 'session_stopped', {
                nodeId: args.nodeId,
                sessionId: args.sessionId,
                payload: {
                    intentional: true,
                    reason: 'operator_cleanup',
                    intentionalStopReason: 'operator_cleanup',
                    source: args.source,
                    cleanupMode: args.mode,
                    action: args.action,
                    workspace: typeof args.node?.workspace === 'string' ? args.node.workspace : undefined,
                },
            }, { local: true });
        } catch (e: any) {
            LOG.warn('MeshCleanup', `Failed to record intentional cleanup stop for ${args.sessionId}: ${e?.message || e}`);
        }
    }

/** Is the session mid-turn? Unknown state counts as active only when the host record shows a bound task. */
function legacyStopSessionActive(self: DaemonCommandRouter, sessionId: string, record: any): boolean {
    try {
        const state = self.deps.instanceManager?.getByCategory?.('cli')
            ?.find((inst: any) => inst.getState?.().instanceId === sessionId)?.getState?.();
        if (state?.status) return state.status === 'generating' || state.status === 'starting';
    } catch { /* fall through to the host record */ }
    return !!record?.meta?.meshActiveAssignment;
}

export async function cleanupMeshSessions(self: DaemonCommandRouter, args: {
        meshId: string;
        nodeId: string;
        node: any;
        mode: RepoMeshSessionCleanupMode;
        sessionIds?: string[];
        dryRun?: boolean;
        source?: 'mesh_cleanup_sessions' | 'mesh_remove_node';
        /**
         * Opt-in orphan reclaim (default false). See SESSION-ACCUMULATION-LEAK.
         * When true, a workspace-only live_runtime session (no node binding) OR a
         * live_runtime session bound to a node absent from `liveMeshNodeIds` is
         * stopped instead of skipped by the conservative shared-daemon guard. A
         * session whose meshNodeId is STILL in `liveMeshNodeIds` (active sibling)
         * is never reclaimed — that is the shared-daemon safety this preserves.
         */
        reclaimOrphans?: boolean;
        liveMeshNodeIds?: string[];
    }): Promise<{ success: boolean; [key: string]: unknown }> {
        if (args.mode === 'preserve') {
            return { success: true, mode: 'preserve', matchedCount: 0, stoppedSessionIds: [], deletedSessionIds: [], skippedSessionIds: [] };
        }
        if (!self.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };

        const requestedSessionIds = Array.isArray(args.sessionIds)
            ? new Set(args.sessionIds.map(id => typeof id === 'string' ? id.trim() : '').filter(Boolean))
            : undefined;
        // Orphan-reclaim support (opt-in). The live-node id list lets us tell an
        // orphan (owning node gone from the mesh) apart from a still-active sibling
        // sharing this daemon. daemonIdsEquivalent (not raw ===) guards against the
        // canon-identity defect class: daemonId forms (daemon_mach_ vs mach_) and
        // normalized vs raw meshNodeId must compare equivalent, not literally equal.
        const reclaimOrphans = args.reclaimOrphans === true;
        const liveMeshNodeIds = Array.isArray(args.liveMeshNodeIds)
            ? args.liveMeshNodeIds.map(id => typeof id === 'string' ? id.trim() : '').filter(Boolean)
            : [];
        const isNodeStillLive = (candidateNodeId: string): boolean => {
            if (!candidateNodeId) return false;
            return liveMeshNodeIds.some(liveId =>
                liveId === candidateNodeId
                || meshNodeIdMatches({ id: liveId }, candidateNodeId)
                || daemonIdsEquivalent(liveId, candidateNodeId));
        };
        const reclaimedOrphanSessionIds: string[] = [];
        const sessions = await self.deps.sessionHostControl.listSessions();
        // Capture host boot once at selection — expected tuples carry this through host CAS.
        const matched = sessions.filter(record => self.sessionMatchesMeshNode(record, args.node, args.nodeId, requestedSessionIds));
        // The host boot id is only needed to bind expected tuples to matched sessions; with
        // nothing matched there is nothing to fence, so an unknown boot must not block (e.g. node removal).
        const hostBootId = args.dryRun
            ? 'dry-run'
            : (matched.length > 0 ? await resolveOperatorCleanupHostBootId(self.deps.sessionHostControl) : 'no-matched-sessions');
        if (!args.dryRun && !hostBootId) {
            return { success: false, error: 'cleanup_host_boot_unknown', retained: true };
        }
        const hasExplicitSessionIds = !!requestedSessionIds?.size;
        const stoppedSessionIds: string[] = [];
        const deletedSessionIds: string[] = [];
        const skippedSessionIds: string[] = [];
        const skippedLiveSessionIds: string[] = [];
        const skippedCoordinatorSessionIds: string[] = [];
        const skippedLiveSessionReasons: Array<{ sessionId: string; reason: string }> = [];
        const actedLiveDelegateSessionIds: string[] = [];
        const deleteUnsupportedSessionIds: string[] = [];
        const recordsRemainSessionIds: string[] = [];
        const retainedSessionIds: string[] = [];
        const errors: Array<{ sessionId: string; error: string; retained?: true; recovery?: string }> = [];
        const cleanupSource = args.source || 'mesh_cleanup_sessions';
        const markedIntentionalStopSessionIds = new Set<string>();
        const markIntentionalStop = async (sessionId: string, action: 'stop_session' | 'delete_session_force') => {
            if (args.dryRun || markedIntentionalStopSessionIds.has(sessionId)) return;
            markedIntentionalStopSessionIds.add(sessionId);
            await self.recordIntentionalMeshSessionStop({
                meshId: args.meshId,
                nodeId: args.nodeId,
                node: args.node,
                sessionId,
                mode: args.mode,
                source: cleanupSource,
                action,
            });
        };
        const refuseSession = (sessionId: string, error: string) => {
            retainedSessionIds.push(sessionId);
            const recovery = describeCleanupRecovery(error);
            errors.push({ sessionId, error, retained: true, ...(recovery ? { recovery } : {}) });
        };
        const matchedBySurfaceKind = {
            live_runtime: 0,
            recovery_snapshot: 0,
            inactive_record: 0,
        };

        for (const record of matched) {
            const surfaceKind = getSessionHostSurfaceKind(record);
            matchedBySurfaceKind[surfaceKind] += 1;
        }

        for (const record of matched) {
            const sessionId = String(record.sessionId);
            const completed = self.isCompletedHostedSession(record);
            const surfaceKind = getSessionHostSurfaceKind(record);
            const liveRuntime = surfaceKind === 'live_runtime';
            const coordinatorSession = readStringValue(record?.meta?.meshCoordinatorFor) === args.meshId;
            // A delegate session was launched by the coordinator specifically FOR this node
            // (meta.meshNodeId === this node). It is 1:1 bound to the node, even when the node
            // shares its daemon runtime with the main/other nodes. Removing the node should be
            // able to stop its own delegate session — the shared-daemon concern only applies to
            // sessions we matched by workspace alone (which could belong to the coordinator or to
            // a sibling node that is still active).
            const recordNodeId = readStringValue(record?.meta?.meshNodeId);
            const recordMeshNodeFor = readStringValue(record?.meta?.meshNodeFor);
            const delegateBoundToThisNode = !!recordNodeId
                && meshNodeIdMatches({ nodeId: recordNodeId }, args.nodeId)
                && (!recordMeshNodeFor || recordMeshNodeFor === args.meshId);
            if (!hasExplicitSessionIds && coordinatorSession) {
                skippedSessionIds.push(sessionId);
                skippedCoordinatorSessionIds.push(sessionId);
                continue;
            }
            // Only the conservative shared-daemon guard for live sessions that are NOT a delegate
            // explicitly bound to this node. Delegate-bound live sessions fall through and are
            // stopped/deleted by the mode handlers below (which already record an intentional stop).
            //
            // Worktree-removal exception: when a WORKTREE node is being removed
            // (source === 'mesh_remove_node' AND node.isLocalWorktree === true), its
            // node-binding is already gone, so a still-live session in that workspace
            // matches by workspace ALONE (recordNodeId is empty). The shared-daemon
            // concern does not apply — a worktree has a private workspace path that is
            // not shared with the base/other nodes — so leaving it skipped orphans the
            // chat after the node + worktree dir + branch are gone. Clean it instead.
            // This narrowly covers ONLY the pure workspace-only-no-binding case; a
            // session bound to ANOTHER node (recordNodeId set and != this node) is still
            // skipped (live_delegate_bound_to_other_node), and the coordinator session is
            // already protected unconditionally above.
            const matchedByWorkspaceOnly = !recordNodeId;
            const isWorktreeNodeRemoval = cleanupSource === 'mesh_remove_node' && args.node?.isLocalWorktree === true;
            const cleanWorkspaceOnlyForWorktree = isWorktreeNodeRemoval && matchedByWorkspaceOnly;
            // Opt-in orphan reclaim (SESSION-ACCUMULATION-LEAK): a live_runtime that
            // is either workspace-only (no node binding — the leaked spec-CLI case)
            // or bound to a node no longer present in the mesh is an orphan and safe
            // to stop. A session bound to a node STILL live in the mesh is an active
            // sibling on this shared daemon and is left to the normal guard. Node
            // equivalence uses isNodeStillLive (daemonIdsEquivalent under the hood),
            // never a raw === on the id form.
            const reclaimableOrphan = reclaimOrphans
                && liveRuntime
                && !delegateBoundToThisNode
                && (matchedByWorkspaceOnly || !isNodeStillLive(recordNodeId));
            if (!hasExplicitSessionIds && liveRuntime && !delegateBoundToThisNode && !cleanWorkspaceOnlyForWorktree && !reclaimableOrphan) {
                skippedSessionIds.push(sessionId);
                skippedLiveSessionIds.push(sessionId);
                const reason = recordNodeId && !meshNodeIdMatches({ nodeId: recordNodeId }, args.nodeId)
                    ? `live_delegate_bound_to_other_node:${recordNodeId}`
                    : matchedByWorkspaceOnly
                        ? 'live_session_matched_by_workspace_only_no_node_binding'
                        : 'live_session_not_bound_to_this_node';
                skippedLiveSessionReasons.push({ sessionId, reason });
                continue;
            }
            if (cleanWorkspaceOnlyForWorktree && !delegateBoundToThisNode) {
                // A workspace-only live session on a worktree being removed is treated
                // like a bound delegate for accounting (so callers can see it was acted on).
                actedLiveDelegateSessionIds.push(sessionId);
            }
            if (reclaimableOrphan && !cleanWorkspaceOnlyForWorktree && !delegateBoundToThisNode) {
                // Reclaimed orphan — surface it distinctly so callers can audit what
                // the opt-in reclaim path stopped that the normal guard would have kept.
                reclaimedOrphanSessionIds.push(sessionId);
                actedLiveDelegateSessionIds.push(sessionId);
            }
            if (!hasExplicitSessionIds && liveRuntime && delegateBoundToThisNode && args.mode === 'delete_stopped') {
                // delete_stopped never stops live runtimes by contract — even bound delegates.
                // Surface a clear reason instead of an unexplained skip so callers know to use
                // stop / stop_and_delete to release a still-running bound delegate.
                skippedSessionIds.push(sessionId);
                skippedLiveSessionIds.push(sessionId);
                skippedLiveSessionReasons.push({ sessionId, reason: 'live_delegate_preserved_by_delete_stopped_mode_use_stop_or_stop_and_delete' });
                continue;
            }
            if (!hasExplicitSessionIds && liveRuntime && delegateBoundToThisNode) {
                actedLiveDelegateSessionIds.push(sessionId);
            }
            try {
                const outcome = await applyOperatorSessionCleanupMode({
                    control: self.deps.sessionHostControl,
                    meshId: args.meshId,
                    sessionId,
                    record,
                    hostBootId: hostBootId!,
                    mode: args.mode,
                    completed,
                    dryRun: args.dryRun === true,
                    markIntentionalStop: (action) => markIntentionalStop(sessionId, action),
                    // Legacy-host exact-stop fallback: only for a session the operator NAMED, never a bulk sweep.
                    legacyHostStop: { allow: hasExplicitSessionIds, sessionActive: legacyStopSessionActive(self, sessionId, record) },
                });
                if (outcome.kind === 'stopped') stoppedSessionIds.push(sessionId);
                else if (outcome.kind === 'deleted') deletedSessionIds.push(sessionId);
                else if (outcome.kind === 'skipped') skippedSessionIds.push(sessionId);
                else if (outcome.kind === 'refused') refuseSession(sessionId, outcome.error);
                else if (outcome.kind === 'delete_unsupported') {
                    deleteUnsupportedSessionIds.push(sessionId);
                    recordsRemainSessionIds.push(sessionId);
                    if (outcome.stopped) stoppedSessionIds.push(sessionId);
                    skippedSessionIds.push(sessionId);
                }
            } catch (e: any) {
                const message = e?.message || String(e);
                if ((message.includes('Unsupported session host request: delete_session')
                    || message.includes('delete_session_if_expected'))
                    && (args.mode === 'delete_stopped' || args.mode === 'stop_and_delete')) {
                    const outcome = await operatorCleanupDeleteUnsupportedFallback({
                        control: self.deps.sessionHostControl,
                        meshId: args.meshId,
                        sessionId,
                        record,
                        hostBootId: hostBootId!,
                        mode: args.mode,
                        completed,
                        markIntentionalStop: (action) => markIntentionalStop(sessionId, action),
                    });
                    if (outcome.kind === 'refused') {
                        refuseSession(sessionId, outcome.error);
                        continue;
                    }
                    deleteUnsupportedSessionIds.push(sessionId);
                    recordsRemainSessionIds.push(sessionId);
                    if (outcome.kind === 'delete_unsupported' && outcome.stopped) stoppedSessionIds.push(sessionId);
                    skippedSessionIds.push(sessionId);
                    continue;
                }
                errors.push({ sessionId, error: message });
            }
        }

        // Explicit per-session end state for NAMED sessions (read-only). Without this, a session that
        // already ended is indistinguishable from an unknown id (both just show matchedCount 0).
        const sessionStates: SessionEndState[] = [];
        if (requestedSessionIds?.size) {
            const matchedIds = new Set(matched.map(r => String(r.sessionId)));
            const unmatchedRequested = [...requestedSessionIds].filter(id => !matchedIds.has(id));
            const endedEvidence = findEndedSessionEvidence(args.meshId, unmatchedRequested);
            for (const id of requestedSessionIds) {
                const matchedRecord = matched.find(r => String(r.sessionId) === id);
                if (matchedRecord) {
                    if (self.isCompletedHostedSession(matchedRecord)) {
                        sessionStates.push({ sessionId: id, state: 'already_ended', source: 'host_record' });
                    }
                    continue;
                }
                // Listed by the host but bound elsewhere: it is live/recorded, not ended and not unknown.
                if (sessions.some(r => sessionIdsEquivalent(String(r?.sessionId ?? ''), id))) continue;
                const evidence = endedEvidence.get(id);
                if (evidence) {
                    sessionStates.push({ sessionId: id, state: 'already_ended', endedAt: evidence.endedAt, ...(evidence.reason ? { reason: evidence.reason } : {}), source: evidence.source });
                } else {
                    sessionStates.push({ sessionId: id, state: 'unknown', detail: 'no live host record and no recorded end for this session id' });
                }
            }
        }
        const alreadyEndedSessionIds = sessionStates.filter(s => s.state === 'already_ended').map(s => s.sessionId);
        const unknownSessionIds = sessionStates.filter(s => s.state === 'unknown').map(s => s.sessionId);

        const deleteUnsupported = deleteUnsupportedSessionIds.length > 0;
        return {
            success: errors.length === 0,
            mode: args.mode,
            dryRun: args.dryRun === true,
            matchedCount: matched.length,
            matchedBySurfaceKind,
            stoppedSessionIds,
            deletedSessionIds,
            skippedSessionIds,
            skippedLiveSessionIds,
            skippedCoordinatorSessionIds,
            ...(actedLiveDelegateSessionIds.length ? { actedLiveDelegateSessionIds } : {}),
            ...(reclaimedOrphanSessionIds.length ? { reclaimedOrphanSessionIds } : {}),
            ...(skippedLiveSessionReasons.length ? { skippedLiveSessionReasons } : {}),
            ...(retainedSessionIds.length ? { retainedSessionIds, retained: true } : {}),
            ...(deleteUnsupported ? {
                deleteUnsupported: true,
                effectiveCleanup: args.mode === 'stop_and_delete' && stoppedSessionIds.length > 0
                    ? 'stopped_only_records_remain'
                    : 'delete_unsupported_records_remain',
                deleteUnsupportedSessionIds,
                recordsRemainSessionIds,
            } : {}),
            ...(errors.length ? { errors } : {}),
            ...(sessionStates.length ? { sessionStates } : {}),
            ...(alreadyEndedSessionIds.length ? { alreadyEndedSessionIds } : {}),
            ...(unknownSessionIds.length ? { unknownSessionIds } : {}),
            ...(sessionStates.length ? { stopProofNote: ALREADY_ENDED_STOP_PROOF_NOTE } : {}),
        };
    }
