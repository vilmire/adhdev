/**
 * Orphan host record removal — the host's membership record for a worktree
 * node whose OWNER daemon positively reported it does not know that node.
 *
 * Nothing else can remove such a record: the owner has no node (so its cleanup
 * scans 0 and its remove says "not a member"), and the host's own retention
 * refuses remote-owned nodes. This pass removes ONLY the host's roster record:
 * no disk, git, session or branch action anywhere.
 *
 * The owner-absence proof is supplied by the MCP dispatcher (it probed the
 * owner in the same call); this module re-checks everything that is local to
 * the host: the node is a remote-owned worktree record, no active queue /
 * direct-dispatch reference, no live session record.
 */
import { daemonIdsEquivalent } from '@adhdev/mesh-shared';
import { removeNode as removeNodeFromMeshConfig } from '../config/mesh-config.js';
import { meshRecord } from './mesh-record.js';
import { getQueue, getActiveDirectDispatches, type DirectDispatchRecord, type MeshWorkQueueEntry } from './mesh-work-queue.js';
import { getSessionHostSurfaceKind } from '../session-host/runtime-surface.js';

export type OrphanHostRecordReason =
    | 'orphan_host_record'
    | 'orphan_not_found'
    | 'orphan_not_worktree'
    | 'orphan_owned_locally'
    | 'orphan_owner_unproven'
    | 'queue_reference'
    | 'live_session'
    | 'execution_membership_not_removed';

export interface OrphanHostRecordDeps {
    getCachedInlineMesh?(meshId: string): any | undefined;
    removeInlineMeshNode?(meshId: string, mesh: any, nodeId: string): boolean;
    invalidateAggregateMeshStatus?(meshId: string): void;
}

export interface OrphanHostRecordOptions {
    mesh: any;
    nodeId: string;
    localDaemonId?: string;
    /** Owner daemon the dispatcher probed; must match the node record's daemonId. */
    ownerDaemonId?: string;
    ownerConfirmedAbsent?: boolean;
    execute: boolean;
    /** undefined = inventory unavailable (fail-closed). */
    sessions?: any[];
    queueEntries?: MeshWorkQueueEntry[];
    directDispatches?: DirectDispatchRecord[];
    removeNodeFromMesh?: (meshId: string, nodeId: string) => boolean;
}

export interface OrphanHostRecordEntry {
    nodeId: string;
    candidate: boolean;
    reasonCode: OrphanHostRecordReason;
    detail: string;
    ownerDaemonId?: string;
    execution?: { attempted: boolean; success: boolean; removed: boolean; recordOnly: true; error?: string };
}

function sessionBelongsToNode(record: any, node: any, nodeId: string): boolean {
    if (!record || typeof record.sessionId !== 'string' || !record.sessionId) return false;
    const workspace = typeof node?.workspace === 'string' ? node.workspace : '';
    if (workspace && record.workspace === workspace) return true;
    return record?.meta?.meshNodeId === nodeId;
}

export function runOrphanHostRecordRemoval(deps: OrphanHostRecordDeps, opts: OrphanHostRecordOptions): OrphanHostRecordEntry {
    const { mesh, nodeId } = opts;
    const meshId = String(mesh?.id || '');
    const node = (Array.isArray(mesh?.nodes) ? mesh.nodes : []).find((n: any) => n?.id === nodeId);
    const entry = (candidate: boolean, reasonCode: OrphanHostRecordReason, detail: string, ownerDaemonId?: string): OrphanHostRecordEntry =>
        ({ nodeId, candidate, reasonCode, detail, ...(ownerDaemonId ? { ownerDaemonId } : {}) });
    if (!node) return entry(false, 'orphan_not_found', `Node '${nodeId}' is not in this daemon's mesh record.`);
    const ownerDaemonId = typeof node.daemonId === 'string' ? node.daemonId.trim() : '';
    if (node.isLocalWorktree !== true) return entry(false, 'orphan_not_worktree', 'Only worktree node records can be removed as orphans.', ownerDaemonId || undefined);
    if (!ownerDaemonId || (opts.localDaemonId && daemonIdsEquivalent(ownerDaemonId, opts.localDaemonId))) {
        return entry(false, 'orphan_owned_locally', 'This daemon owns the node; use the normal worktree cleanup instead.', ownerDaemonId || undefined);
    }
    if (opts.ownerConfirmedAbsent !== true || !opts.ownerDaemonId || !daemonIdsEquivalent(opts.ownerDaemonId, ownerDaemonId)) {
        return entry(false, 'orphan_owner_unproven', 'Owner daemon absence was not confirmed for this node record.', ownerDaemonId);
    }
    const queueEntries = opts.queueEntries ?? (() => { try { return getQueue(meshId, { status: ['pending', 'assigned'] }); } catch { return []; } })();
    const directDispatches = opts.directDispatches ?? (() => { try { return getActiveDirectDispatches(meshId); } catch { return []; } })();
    const queueHit = queueEntries.some(e =>
        (e.status === 'pending' || e.status === 'assigned')
        && (daemonIdsEquivalent(e.targetNodeId, nodeId) || daemonIdsEquivalent(e.assignedNodeId, nodeId)));
    const directHit = directDispatches.some(d => daemonIdsEquivalent(d.nodeId ?? undefined, nodeId));
    if (queueHit || directHit) {
        return entry(false, 'queue_reference', 'An active queue task or direct dispatch still references this node record.', ownerDaemonId);
    }
    if (opts.sessions === undefined) {
        return entry(false, 'live_session', 'Session inventory unavailable; refusing without a liveness check (fail-closed).', ownerDaemonId);
    }
    if (opts.sessions.some(r => sessionBelongsToNode(r, node, nodeId) && getSessionHostSurfaceKind(r) === 'live_runtime')) {
        return entry(false, 'live_session', 'A live session record on this host is still attached to this node.', ownerDaemonId);
    }
    const result = entry(true, 'orphan_host_record',
        `Owner daemon ${ownerDaemonId} confirmed it has no such node; only the host's membership record would be removed (no disk/git action).`, ownerDaemonId);
    if (!opts.execute) return result;

    let removed = false;
    let error: string | undefined;
    try { removed = (opts.removeNodeFromMesh ?? removeNodeFromMeshConfig)(meshId, nodeId) === true; } catch (e: any) { error = e?.message || String(e); }
    try {
        const cached = deps.getCachedInlineMesh?.(meshId);
        if (cached && deps.removeInlineMeshNode?.(meshId, cached, nodeId)) removed = true;
    } catch { /* best-effort mirror */ }
    if (!removed) {
        return {
            ...result, candidate: false, reasonCode: 'execution_membership_not_removed',
            execution: { attempted: true, success: false, removed: false, recordOnly: true, error: error || 'Node record was not present in the file registry or inline cache.' },
        };
    }
    try { deps.invalidateAggregateMeshStatus?.(meshId); } catch { /* best-effort */ }
    try {
        meshRecord(meshId, 'node_removed', {
            nodeId,
            payload: {
                worktree: true,
                source: 'orphan_host_record',
                ownerConfirmedAbsent: true,
                sessionCleanupMode: 'preserve',
                workspace: typeof node.workspace === 'string' ? node.workspace : undefined,
                daemonId: ownerDaemonId,
                worktreeBranch: typeof node.worktreeBranch === 'string' ? node.worktreeBranch : undefined,
            },
        }, { local: true });
    } catch { /* ledger append is best-effort */ }
    result.execution = { attempted: true, success: true, removed: true, recordOnly: true };
    return result;
}
