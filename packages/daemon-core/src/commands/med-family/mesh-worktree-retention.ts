/**
 * MED family — cleanup_worktree_nodes: manual plan/execute surface for the
 * lifecycle-retention Slice 2 worktree-node retention pass.
 *
 * The automatic reconcile phase (mesh-reconcile-loop PHASE 6.5) runs the same
 * logic with executeMode 'auto' (two-tick proof + grace). This wire verb backs
 * the MCP `mesh_cleanup_worktree_nodes` tool:
 *   - dry_run:true (DEFAULT) → read-only, reason-coded per-node plan. Nothing
 *     is recorded or removed; the output is identical in shape to what the
 *     automatic pass plans (dry-run parity).
 *   - dry_run:false → executes every node that passes ALL exclusion checks
 *     right now (executeMode 'manual'). Explicit operator intent bypasses the
 *     two-tick/grace waiting period but NEVER the safety exclusions, never
 *     passes force, and still re-runs the non-destructive precheck immediately
 *     before each removal.
 * Two opt-in extensions (never used by the automatic pass):
 *   - discardStale + nodeId: archive-backed discard of a stale node refused only
 *     by convergence_unproven / blocked_review (mesh/worktree-stale-discard.ts).
 *   - path: remove a git worktree of a local base repo that is NOT a mesh node
 *     (mesh/unregistered-worktree-cleanup.ts). A plain dry-run also lists
 *     `unregisteredWorktrees` for discovery.
 * Per-node reasons are never hidden: every entry carries its reasonCode (and
 * the precheck/convergence detail) so the caller can see exactly why a node
 * was skipped.
 */
import { runWorktreeNodeRetentionTick, type WorktreeRetentionDeps } from '../../mesh/mesh-worktree-retention.js';
import type { MedFamilyContext, MedFamilyHandler } from './types.js';
import { defineCommandSpecs } from '../command-registry.js';
import { runStaleNodeDiscard } from '../../mesh/worktree-stale-discard.js';
import { runOrphanHostRecordRemoval } from '../../mesh/orphan-host-record.js';
import { discoverUnregisteredWorktrees, runUnregisteredWorktreeCleanup } from '../../mesh/unregistered-worktree-cleanup.js';

function buildRetentionDeps(ctx: MedFamilyContext): WorktreeRetentionDeps {
    return {
        precheckLocalWorktreeRemovable: args => ctx.precheckLocalWorktreeRemovable(args),
        cleanupLocalWorktreeNode: args => ctx.cleanupLocalWorktreeNode(args),
        getWorktreeForceCleanupConvergence: args => ctx.getWorktreeForceCleanupConvergence(args),
        cleanupMeshSessions: args => ctx.cleanupMeshSessions(args as Parameters<MedFamilyContext['cleanupMeshSessions']>[0]),
        listSessions: async () => {
            try { return await ctx.deps.sessionHostControl?.listSessions() ?? []; } catch { return []; }
        },
        getCachedInlineMesh: meshId => ctx.getCachedInlineMesh(meshId),
        removeInlineMeshNode: (meshId, mesh, nodeId) => ctx.removeInlineMeshNode(meshId, mesh, nodeId),
        invalidateAggregateMeshStatus: meshId => ctx.invalidateAggregateMeshStatus(meshId),
    };
}

export const meshWorktreeRetentionHandlers: Record<string, MedFamilyHandler> = {
    cleanup_worktree_nodes: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        if (!meshId) return { success: false, error: 'meshId required' };
        try {
            const meshRecord = await ctx.getMeshForCommand(meshId, args?.inlineMesh, { preferInline: true });
            const mesh = meshRecord?.mesh;
            if (!mesh) return { success: false, error: `mesh '${meshId}' not found` };

            const dryRun = args?.dryRun !== false && args?.dry_run !== false;
            const nodeId = typeof args?.nodeId === 'string' && args.nodeId.trim() ? args.nodeId.trim() : undefined;
            const pathArg = typeof args?.path === 'string' && args.path.trim() ? args.path.trim() : undefined;
            const discardStale = args?.discardStale === true || args?.discard_stale === true;
            const nowMs = Date.now();
            if (nodeId && pathArg) return { success: false, code: 'path_and_node_id_exclusive', error: 'node_id and path are mutually exclusive' };
            if (discardStale && !nodeId && !pathArg) {
                return { success: false, code: 'discard_requires_node_id', error: 'discard_stale requires node_id (or path for an unregistered worktree); it is never applied mesh-wide' };
            }
            const deps = buildRetentionDeps(ctx);
            const listLiveSessions = async (): Promise<any[] | undefined> => {
                try { return await ctx.deps.sessionHostControl?.listSessions() ?? undefined; } catch { return undefined; }
            };

            if (pathArg) {
                const entry = await runUnregisteredWorktreeCleanup({
                    mesh, nowMs, path: pathArg, execute: !dryRun, discardStale, sessions: await listLiveSessions(),
                });
                return {
                    success: true, dryRun, meshId, entries: [entry],
                    summary: {
                        scanned: 1, candidates: entry.candidate ? 1 : 0, skipped: entry.candidate ? 0 : 1,
                        removed: entry.execution?.success && entry.execution.removed ? 1 : 0,
                        removalFailures: entry.execution && !entry.execution.success ? 1 : 0,
                        byReason: { [entry.reasonCode]: 1 },
                    },
                };
            }

            if (discardStale && nodeId) {
                const res = await runStaleNodeDiscard(deps, { mesh, nodeId, execute: !dryRun, nowMs });
                if (!res) return { success: false, error: `node '${nodeId}' not found in mesh '${meshId}'` };
                const e = res.entry;
                return {
                    success: true, dryRun, meshId, entries: [e],
                    summary: {
                        scanned: 1, candidates: e.candidate ? 1 : 0, skipped: e.candidate ? 0 : 1,
                        removed: e.execution?.success && e.execution.removed ? 1 : 0,
                        removalFailures: e.execution && !e.execution.success ? 1 : 0,
                        byReason: { [e.reasonCode]: 1 },
                    },
                };
            }
            const result = await runWorktreeNodeRetentionTick(deps, {
                mesh,
                nowMs,
                // Manual invocations are single-pass: the tickId is unique per
                // call so a repeated dry-run never accumulates a proof, and a
                // manual execute does not need one (executeMode 'manual').
                tickId: `manual-${nowMs}-${Math.random().toString(36).slice(2, 10)}`,
                execute: !dryRun,
                executeMode: 'manual',
                // A dry-run is purely observational — it must NOT advance the
                // durable two-pass proof it reports on.
                recordPasses: !dryRun,
                ...(nodeId ? { onlyNodeId: nodeId } : {}),
            });
            // Discovery: a plain mesh-wide dry-run also lists local-base-repo
            // worktrees that are not mesh nodes (bounded; advisory).
            // node_id of a BASE node = "this machine": discover that machine's list too
            // (the request is routed to the node's daemon; it lists only its own repos).
            const targetNode = nodeId ? (Array.isArray(mesh.nodes) ? mesh.nodes : []).find((n: any) => n?.id === nodeId) : undefined;
            const machineScoped = !!targetNode && targetNode.isLocalWorktree !== true;
            const unregisteredWorktrees = dryRun && !discardStale && (!nodeId || machineScoped)
                ? await discoverUnregisteredWorktrees({ mesh, nowMs })
                : undefined;
            return {
                success: true,
                dryRun: result.dryRun,
                meshId: result.meshId,
                graceMs: result.graceMs,
                entries: result.entries,
                summary: result.summary,
                ...(unregisteredWorktrees ? { unregisteredWorktrees } : {}),
            };
        } catch (e: any) {
            return { success: false, error: e?.message || String(e) };
        }
    },
};

export const meshWorktreeRetentionSpecs = defineCommandSpecs('med', meshWorktreeRetentionHandlers, {}, { meshSender: 'authenticated_peer' });

export const orphanHostRecordHandlers: Record<string, MedFamilyHandler> = {
    /**
     * Host-local roster-only removal of an orphan worktree node record (owner
     * daemon confirmed it does not know the node). Callers: local MCP/CLI only
     * (see spec `sources`); the dispatcher supplies the owner-absence proof.
     */
    remove_orphan_host_record: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        const nodeId = typeof args?.nodeId === 'string' ? args.nodeId.trim() : '';
        if (!meshId || !nodeId) return { success: false, error: 'meshId and nodeId required' };
        try {
            const meshRecord = await ctx.getMeshForCommand(meshId, undefined, { preferInline: true });
            const mesh = meshRecord?.mesh;
            if (!mesh) return { success: false, error: `mesh '${meshId}' not found` };
            const dryRun = args?.dryRun !== false && args?.dry_run !== false;
            let sessions: any[] | undefined;
            try { sessions = await ctx.deps.sessionHostControl?.listSessions() ?? undefined; } catch { sessions = undefined; }
            const entry = runOrphanHostRecordRemoval(buildRetentionDeps(ctx), {
                mesh, nodeId, execute: !dryRun, sessions,
                localDaemonId: ctx.deps.statusInstanceId,
                ownerDaemonId: typeof args?.ownerDaemonId === 'string' ? args.ownerDaemonId : undefined,
                ownerConfirmedAbsent: args?.ownerConfirmedAbsent === true,
            });
            const removed = entry.execution?.removed === true;
            return {
                success: true, dryRun, meshId, entries: [entry],
                summary: {
                    scanned: 1, candidates: entry.candidate ? 1 : 0, skipped: entry.candidate ? 0 : 1,
                    removed: removed ? 1 : 0, removalFailures: entry.execution && !entry.execution.success ? 1 : 0,
                    byReason: { [entry.reasonCode]: 1 },
                },
            };
        } catch (e: any) {
            return { success: false, error: e?.message || String(e) };
        }
    },
};

export const orphanHostRecordSpecs = defineCommandSpecs('med', orphanHostRecordHandlers, {}, { sources: ['ipc', 'standalone', 'api'] });
