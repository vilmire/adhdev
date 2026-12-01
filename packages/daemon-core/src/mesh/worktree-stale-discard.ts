// ---------------------------------------------------------------------------
// worktree-stale-discard — archive-backed discard of a STALE registered
// worktree node (mesh_cleanup_worktree_nodes `discard_stale`, node_id only).
//
// The retention planner refuses two situations forever: `convergence_unproven`
// (unmerged commits) and `blocked_review` (an old refine result nobody clears).
// With discard_stale an operator may override EXACTLY those two codes when the
// branch tip is >= DISCARD_STALE_MIN_AGE_DAYS old, and only after a verified
// git-bundle archive exists. Every other refusal (live session, queue
// reference, review_inflight, dirty, stash, submodule drift, coordinator/base/
// evidence node, remote node, cwd, lease, precheck codes) still refuses.
//
// What `force` means in cleanupLocalWorktreeNode (read before changing):
//   - removeWorktree gets requireClean:!force  → force SKIPS the dirty guard;
//   - the submodule force-fallback/`worktree remove --force` gate follows
//     force (allow:true);
//   - the BRANCH REF is deleted only when real merge convergence proves it
//     merged (deleteBranchIfMerged keys off mergeConvergence, NOT force) — an
//     unmerged branch ref is preserved even with force:true.
// So this flow: re-checks clean + no stash itself (force would skip it), calls
// cleanup with force:true, then deletes the branch ref explicitly (-D) because
// the archive is the safety net. Never used by the automatic reconcile pass.
// ---------------------------------------------------------------------------
import * as fs from 'fs';
import { hostname } from 'os';
import { meshNodeIdMatches } from '@adhdev/mesh-shared';
import { removeNode as removeNodeFromMeshConfig } from '../config/mesh-config.js';
import { meshRecord } from './mesh-record.js';
import {
    acquireWorktreeRetentionLease,
    releaseWorktreeRetentionLease,
    resolveSourceRepoRoot,
    runWorktreeNodeRetentionTick,
    type WorktreeRetentionDeps,
    type WorktreeRetentionPlanEntry,
    type WorktreeRetentionTickOptions,
} from './mesh-worktree-retention.js';
import { resolveWorktreeNodeRetentionLeaseMs } from './mesh-retention-config.js';
import {
    branchTipCoveredForDelete,
    createVerifiedWorktreeArchive,
    defaultGitRunner,
    DISCARD_STALE_MIN_AGE_DAYS,
    DISCARD_STALE_MIN_AGE_MS,
    getTipAge,
    type GitRunner,
} from './worktree-discard-archive.js';

export const UNPUSHED_COMMITS_CODE = 'mesh_worktree_cleanup_unpushed_commits' as const;
export const DISCARD_OVERRIDABLE_REASONS = ['convergence_unproven', 'blocked_review', UNPUSHED_COMMITS_CODE] as const;
type OverridableReason = typeof DISCARD_OVERRIDABLE_REASONS[number];

export interface StaleDiscardPlan {
    requested: true;
    /** True when execution WOULD proceed to archive + removal. */
    discardEligible: boolean;
    /** Why not eligible (discard_* code) — absent when eligible. */
    refusalCode?: string;
    detail: string;
    /** Every overridable code this discard overrides, comma-joined (e.g. 'blocked_review,convergence_unproven'). */
    overriddenReason?: string;
    tipCommittedAt?: string;
    ageDays?: number;
    minAgeDays: number;
}

export type StaleDiscardEntry = WorktreeRetentionPlanEntry & {
    discard?: StaleDiscardPlan & {
        discarded?: boolean;
        archive?: { dir: string; bundles: string[]; manifest: string; commitsAhead: number };
    };
};

export interface StaleDiscardOptions {
    mesh: any;
    nodeId: string;
    execute: boolean;
    nowMs: number;
    /** Test/prod hook passthroughs for the planning tick. */
    tickOverrides?: Partial<WorktreeRetentionTickOptions>;
    runGit?: GitRunner;
    archiveDir?: string;
    removeNodeFromMesh?: (meshId: string, nodeId: string) => boolean;
    deleteBranch?: (repoRoot: string, branch: string) => Promise<{ deleted: boolean; reason: string }>;
    owner?: string;
    leaseMs?: number;
}

function discardFail(entry: StaleDiscardEntry, code: string, detail: string, execute: boolean): void {
    entry.discard = { ...(entry.discard as StaleDiscardPlan), discardEligible: false, refusalCode: code, detail };
    if (execute) entry.execution = { attempted: true, success: false, code, error: detail };
}

async function assessStaleness(
    runGit: GitRunner, mesh: any, node: any, nowMs: number,
): Promise<{ ok: true; committedAt: string; ageDays: number } | { ok: false; detail: string; committedAt?: string; ageDays?: number }> {
    const workspace = typeof node?.workspace === 'string' ? node.workspace.trim() : '';
    const branch = typeof node?.worktreeBranch === 'string' ? node.worktreeBranch.trim() : '';
    let age;
    if (workspace && fs.existsSync(workspace)) {
        age = await getTipAge(runGit, workspace, 'HEAD', nowMs);
    } else {
        const repoRoot = resolveSourceRepoRoot(mesh, node);
        age = branch && repoRoot ? await getTipAge(runGit, repoRoot, `refs/heads/${branch}`, nowMs) : { ok: false as const, error: 'no worktree directory and no branch to read a tip date from' };
    }
    if (!age.ok) return { ok: false, detail: `Cannot prove the branch is stale: ${age.error}` };
    const committedAt = new Date(age.committedAtMs!).toISOString();
    if (age.ageMs! < DISCARD_STALE_MIN_AGE_MS) {
        return { ok: false, committedAt, ageDays: age.ageDays, detail: `Branch tip is ${age.ageDays} day(s) old; discard requires at least ${DISCARD_STALE_MIN_AGE_DAYS}.` };
    }
    return { ok: true, committedAt, ageDays: age.ageDays! };
}

/**
 * Plan (and, when execute, perform) an archive-backed discard of one node.
 * Returns the single plan entry decorated with `discard` (+ `execution`).
 * Returns undefined when the node is not in the mesh.
 */
export async function runStaleNodeDiscard(
    deps: WorktreeRetentionDeps,
    opts: StaleDiscardOptions,
): Promise<{ entry: StaleDiscardEntry; meshId: string } | undefined> {
    const mesh = opts.mesh;
    const meshId = String(mesh?.id || mesh?.name || '');
    const runGit = opts.runGit ?? defaultGitRunner;
    const nodes: any[] = Array.isArray(mesh?.nodes) ? mesh.nodes : [];
    const node = nodes.find(n => meshNodeIdMatches(n, opts.nodeId));
    if (!node) return undefined;

    // Read-only plan evaluated past blocked_review; every other check still runs.
    const plan = await runWorktreeNodeRetentionTick(deps, {
        mesh, nowMs: opts.nowMs, tickId: `discard-plan-${opts.nowMs}-${Math.random().toString(36).slice(2, 8)}`,
        execute: false, executeMode: 'manual', recordPasses: false, onlyNodeId: opts.nodeId,
        overrideBlockedReview: true, overrideUnpushedCommits: true,
        ...(opts.tickOverrides ?? {}),
    });
    const entry: StaleDiscardEntry = plan.entries[0] ?? { nodeId: opts.nodeId, candidate: false, reasonCode: 'probe_failed', detail: 'no plan entry produced' };
    const base: StaleDiscardPlan = { requested: true, discardEligible: false, detail: '', minAgeDays: DISCARD_STALE_MIN_AGE_DAYS };

    const overriddenCodes: OverridableReason[] = [
        ...(entry.blockedReviewOverridden ? ['blocked_review' as const] : []),
        ...(entry.unpushedOverridden ? [UNPUSHED_COMMITS_CODE as typeof UNPUSHED_COMMITS_CODE] : []),
        ...(entry.reasonCode === 'convergence_unproven' ? ['convergence_unproven' as const] : []),
    ];
    const overridden = overriddenCodes.length ? overriddenCodes.join(',') : undefined;
    if (!overridden) {
        entry.discard = {
            ...base,
            refusalCode: entry.candidate ? 'discard_not_needed' : 'discard_reason_not_overridable',
            detail: entry.candidate
                ? 'Node is already converged; use the regular dry_run:false removal (no discard needed).'
                : `Reason '${entry.reasonCode}' is not overridable; only ${DISCARD_OVERRIDABLE_REASONS.join(' / ')} can be discarded.`,
        };
        return { entry, meshId };
    }
    entry.discard = { ...base, overriddenReason: overridden };

    const stale = await assessStaleness(runGit, mesh, node, opts.nowMs);
    if (!stale.ok) {
        entry.discard = { ...entry.discard, ...(stale.committedAt ? { tipCommittedAt: stale.committedAt } : {}), ...(stale.ageDays !== undefined ? { ageDays: stale.ageDays } : {}) };
        discardFail(entry, 'discard_not_stale', stale.detail, opts.execute);
        return { entry, meshId };
    }
    entry.discard = {
        ...entry.discard, discardEligible: true, tipCommittedAt: stale.committedAt, ageDays: stale.ageDays,
        detail: `Eligible for archive-backed discard: overrides '${overridden}', branch tip is ${stale.ageDays} day(s) old.`,
    };
    if (!opts.execute) return { entry, meshId };

    // ── Execute ──────────────────────────────────────────────────────────────
    const nodeId = entry.nodeId;
    const owner = opts.owner ?? `${hostname()}:${process.pid}:worktree-discard`;
    const leaseMs = opts.leaseMs ?? resolveWorktreeNodeRetentionLeaseMs();
    if (!acquireWorktreeRetentionLease({ meshId, nodeId, owner, nowMs: opts.nowMs, leaseMs })) {
        discardFail(entry, 'lease_held', 'Another retention pass holds an unexpired removal lease for this node.', true);
        return { entry, meshId };
    }
    try {
        // Race guard: same non-destructive precheck (live session, dirty, unpushed, path).
        const precheck = await deps.precheckLocalWorktreeRemovable({ mesh, node, nodeId });
        if (precheck.ok === false && !(entry.unpushedOverridden && precheck.code === UNPUSHED_COMMITS_CODE)) {
            entry.reasonCode = 'execution_precheck_refused';
            discardFail(entry, precheck.code, precheck.error, true);
            return { entry, meshId };
        }
        // force:true below skips the dirty guard — re-verify clean + no stash ourselves.
        const workspace = typeof node?.workspace === 'string' ? node.workspace.trim() : '';
        if (workspace && fs.existsSync(workspace)) {
            try {
                if ((await runGit(['status', '--porcelain'], workspace)).trim()) {
                    discardFail(entry, 'mesh_worktree_cleanup_dirty', `Refusing to discard dirty worktree: ${workspace}`, true);
                    return { entry, meshId };
                }
                if ((await runGit(['stash', 'list'], workspace)).trim()) {
                    discardFail(entry, 'stash_present', 'The worktree has stash entries; refusing to discard.', true);
                    return { entry, meshId };
                }
            } catch (e: any) {
                discardFail(entry, 'probe_failed', `Clean re-check failed (fail-closed): ${e?.message || e}`, true);
                return { entry, meshId };
            }
        }

        const repoRoot = resolveSourceRepoRoot(mesh, node);
        const archive = await createVerifiedWorktreeArchive({
            meshId, label: nodeId, nodeId, branch: node?.worktreeBranch, repoRoot, workspace,
            overriddenReason: overridden, nowMs: opts.nowMs, runGit, archiveDir: opts.archiveDir,
        });
        if (archive.ok === false) {
            discardFail(entry, archive.code, archive.error, true);
            return { entry, meshId };
        }
        const archiveInfo = { dir: archive.dir, bundles: archive.bundles.map(b => b.file), manifest: archive.manifest, commitsAhead: archive.commitsAhead };
        entry.discard = { ...entry.discard, archive: archiveInfo };

        if (deps.cleanupMeshSessions) {
            try { await deps.cleanupMeshSessions({ meshId, nodeId, node, mode: 'delete_stopped', source: 'mesh_remove_node' }); } catch { /* best-effort */ }
        }
        const cleanup = await deps.cleanupLocalWorktreeNode({ mesh, node, nodeId, force: true });
        if (cleanup.success === false) {
            entry.reasonCode = 'execution_cleanup_failed';
            discardFail(entry, cleanup.code, cleanup.error, true);
            return { entry, meshId };
        }

        const branch = typeof node?.worktreeBranch === 'string' ? node.worktreeBranch.trim() : '';
        let branchRefDeleted = cleanup.branchRefDeleted === true;
        let branchRefReason: string | undefined = typeof cleanup.branchRefReason === 'string' ? cleanup.branchRefReason : undefined;
        const branchRepo = (typeof cleanup.repoRoot === 'string' && cleanup.repoRoot) || repoRoot;
        const covered = !branchRefDeleted && branch && branchRepo
            ? await branchTipCoveredForDelete(runGit, branchRepo, branch, archive.headSha, archive.defaultRef)
            : { ok: true as const };
        if (covered.ok === false) {
            branchRefReason = covered.reason;
        } else if (!branchRefDeleted && branch && branchRepo) {
            const del = opts.deleteBranch
                ? await opts.deleteBranch(branchRepo, branch)
                : await (await import('../git/git-worktree.js')).deleteBranchRef(branchRepo, branch, { safeDeleteOnly: false });
            branchRefDeleted = del.deleted;
            branchRefReason = del.reason;
        }

        if (cleanup.skipped !== true) {
            try {
                meshRecord(meshId, 'worktree_directory_removed', {
                    nodeId,
                    payload: {
                        source: 'worktree_stale_discard',
                        workspace: typeof cleanup.removedPath === 'string' ? cleanup.removedPath : workspace || undefined,
                        worktreeBranch: branch || undefined,
                        forced: true,
                        discarded: true,
                        archivePath: archive.dir,
                        overriddenReason: overridden,
                        residue: cleanup.residue === true ? true : undefined,
                    },
                }, { local: true });
            } catch { /* best-effort */ }
        }

        const removeNodeFromMesh = opts.removeNodeFromMesh ?? ((mid: string, nid: string) => removeNodeFromMeshConfig(mid, nid));
        let removed = false;
        try { removed = removeNodeFromMesh(meshId, nodeId) === true; } catch (e: any) {
            entry.reasonCode = 'execution_membership_not_removed';
            discardFail(entry, 'execution_membership_not_removed', `Membership removal threw: ${e?.message || e}`, true);
            return { entry, meshId };
        }
        try {
            const cached = deps.getCachedInlineMesh?.(meshId);
            if (cached && deps.removeInlineMeshNode && deps.removeInlineMeshNode(meshId, cached, nodeId)) removed = true;
        } catch { /* best-effort mirror */ }
        if (!removed) {
            entry.reasonCode = 'execution_membership_not_removed';
            discardFail(entry, 'execution_membership_not_removed', 'Node was not present in the file registry or inline cache; the worktree was already discarded and archived.', true);
            return { entry, meshId };
        }
        try { deps.invalidateAggregateMeshStatus?.(meshId); } catch { /* best-effort */ }

        try {
            meshRecord(meshId, 'node_removed', {
                nodeId,
                payload: {
                    worktree: true,
                    source: 'worktree_stale_discard',
                    sessionCleanupMode: 'delete_stopped',
                    workspace: workspace || undefined,
                    daemonId: typeof node?.daemonId === 'string' ? node.daemonId : undefined,
                    worktreeBranch: branch || undefined,
                    branchRefDeleted: branchRefDeleted ? true : undefined,
                    branchRefReason,
                    forced: true,
                    discarded: true,
                    archivePath: archive.dir,
                    overriddenReason: overridden,
                },
            }, { local: true });
        } catch { /* best-effort */ }

        entry.discard = { ...entry.discard, discarded: true };
        entry.execution = {
            attempted: true, success: true, removed: true,
            ...(cleanup.skipped ? { skipped: true } : {}),
            ...(cleanup.residue ? { residue: true } : {}),
            branchRefDeleted,
            ...(branchRefReason ? { branchRefReason } : {}),
        };
        return { entry, meshId };
    } finally {
        releaseWorktreeRetentionLease({ meshId, nodeId, owner });
    }
}
