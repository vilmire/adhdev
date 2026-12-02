// Mesh tool implementations — git domain.
// Pure move out of mesh-tools.ts (no behavior change). Helpers are imported from the
// modules that define them; mesh-tools.ts is the tool barrel.

import {
    buildRemoveNodeArgs,
    collectRelatedRepoStatuses,
    commandForNode,
    findNodeWithRefresh,
    isP2pTransportUnavailableError,
    refreshMeshFromDaemon,
    syncCoordinatorDaemonMeshCache,
} from './mesh-tools-internal.js';
import { supportsMeshRelay } from '../transports/mode.js';
import { isLocalControlPlaneNode } from './mesh-node-identity.js';
import { buildCoordinatorP2pRelayFailure } from './mesh-remote-dispatch.js';
import { daemonIdsEquivalent, meshNodeIdMatches } from '@adhdev/daemon-core';
import {
    extractCloneNodePayload,
    extractGitDiff,
    extractGitStatus,
    extractSubmodules,
} from './mesh-tools-internal-core.js';
import { unwrapCommandPayload } from './mesh-session-helpers.js';
import { readNodeRuntime } from './mesh-held-node-state.js';
import type { MeshContext } from './mesh-tools-internal.js';
import type { LocalMeshNodeEntry } from '@adhdev/daemon-core';
import { recordLocal } from '../ipc/turn-commands.js';

export async function meshGitStatus(
    ctx: MeshContext,
    args: { node_id: string },
): Promise<string> {
    const node = await findNodeWithRefresh(ctx, args.node_id);

    // Determine submodule options from node policy
    const autoDiscoverSubmodules = (node.policy as any)?.autoDiscoverSubmodules !== false;
    const submoduleIgnorePaths = (node.policy as any)?.submoduleIgnorePaths || [];

    try {
        const statusResult = await commandForNode(ctx, node, 'git_status', {
            workspace: node.workspace,
            refreshUpstream: true,
            includeSubmodules: autoDiscoverSubmodules,
            submoduleIgnorePaths: submoduleIgnorePaths.length > 0 ? submoduleIgnorePaths : undefined,
        });
        const diffResult = await commandForNode(ctx, node, 'git_diff_summary', {
            workspace: node.workspace,
        });
        return JSON.stringify({
            nodeId: args.node_id,
            workspace: node.workspace,
            status: extractGitStatus(statusResult),
            diff: extractGitDiff(diffResult),
            submodules: autoDiscoverSubmodules ? extractSubmodules(statusResult, submoduleIgnorePaths) : undefined,
            relatedRepos: await collectRelatedRepoStatuses(ctx, node),
        }, null, 2);
    } catch (e: any) {
        const failure = buildCoordinatorP2pRelayFailure(e, {
            command: 'git_status',
            targetDaemonId: node.daemonId,
            nodeId: args.node_id,
        });
        return JSON.stringify({
            ...failure,
            workspace: node.workspace,
        }, null, 2);
    }
}

export async function meshReadNodeLogs(
    ctx: MeshContext,
    args: { node_id: string; grep?: string; since_ms?: number; tail_bytes?: number; date?: string; source?: 'daemon' | 'upgrade' },
): Promise<string> {
    const node = await findNodeWithRefresh(ctx, args.node_id);
    try {
        const result = await commandForNode(ctx, node, 'get_mesh_node_logs', {
            meshId: ctx.mesh.id,
            nodeId: args.node_id,
            // Roster evidence for the node daemon's mesh sender gate (daemon-core
            // commands/mesh-sender.ts): a worker daemon usually holds no roster
            // of its own, and this relay reaches it directly.
            inlineMesh: ctx.mesh,
            ...(typeof args.grep === 'string' && args.grep.trim() ? { grep: args.grep.trim() } : {}),
            ...(Number.isFinite(args.since_ms) ? { sinceMs: args.since_ms } : {}),
            ...(Number.isFinite(args.tail_bytes) ? { tailBytes: args.tail_bytes } : {}),
            ...(typeof args.date === 'string' && args.date.trim() ? { date: args.date.trim() } : {}),
            ...(args.source ? { source: args.source } : {}),
        });
        const payload = unwrapCommandPayload(result);
        return JSON.stringify(payload, null, 2);
    } catch (e: any) {
        const failure = buildCoordinatorP2pRelayFailure(e, {
            command: 'get_mesh_node_logs',
            targetDaemonId: node.daemonId,
            nodeId: args.node_id,
        });
        return JSON.stringify(failure, null, 2);
    }
}

export async function meshFastForwardNode(
    ctx: MeshContext,
    args: { node_id: string; mode?: 'merge' | 'push'; branch?: string; execute?: boolean; dry_run?: boolean; update_submodules?: boolean; push_submodules?: boolean; approved_publish_shas?: string[] | Record<string, string[]> },
): Promise<string> {
    await refreshMeshFromDaemon(ctx);
    const node = await findNodeWithRefresh(ctx, args.node_id);
    const submoduleIgnorePaths = (node.policy as any)?.submoduleIgnorePaths || [];

    if (node.policy?.readOnly) {
        return JSON.stringify({
            success: false,
            code: 'node_read_only',
            nodeId: args.node_id,
            workspace: node.workspace,
            allowed: false,
            willRun: false,
            executed: false,
            blockingReasons: ['node_read_only'],
        }, null, 2);
    }

    // DRY-RUN-SILENTLY-IGNORED: `dry_run` is a VETO in this contract, never a
    // trigger — `execute:true` is the only thing that runs anything. A caller
    // passing `dry_run:false` on its own is plainly asking to execute, but got
    // a silent dry-run back; believing it had executed, a coordinator can then
    // report a convergence that never happened. Refuse that shape loudly
    // instead of quietly doing nothing.
    if (args.dry_run === false && args.execute !== true) {
        return JSON.stringify({
            success: false,
            code: 'dry_run_false_requires_execute',
            nodeId: args.node_id,
            workspace: node.workspace,
            allowed: false,
            willRun: false,
            executed: false,
            blockingReasons: ['dry_run_false_requires_execute'],
            error: 'dry_run:false alone does not execute — it only declines to veto. Pass execute:true to actually apply the fast-forward.',
            nextAction: `Re-run mesh_fast_forward_node(node_id: "${args.node_id}", execute: true) to apply, or omit dry_run to preview.`,
        }, null, 2);
    }

    try {
        const dryRun = args.dry_run === true || args.execute !== true;
        const result = await commandForNode(ctx, node, 'fast_forward_mesh_node', {
            meshId: ctx.mesh.id,
            nodeId: node.id,
            workspace: node.workspace,
            // Roster evidence for the node daemon's mesh sender gate (see get_mesh_node_logs).
            inlineMesh: ctx.mesh,
            mode: args.mode === 'push' ? 'push' : 'merge',
            branch: typeof args.branch === 'string' ? args.branch : undefined,
            execute: args.execute === true && args.dry_run !== true,
            dryRun,
            updateSubmodules: args.update_submodules === true,
            pushSubmodules: args.push_submodules === true,
            approvedPublishShas: args.approved_publish_shas,
            submoduleIgnorePaths: submoduleIgnorePaths.length > 0 ? submoduleIgnorePaths : undefined,
        });
        return JSON.stringify(unwrapCommandPayload(result), null, 2);
    } catch (e: any) {
        const failure = buildCoordinatorP2pRelayFailure(e, {
            command: 'fast_forward_mesh_node',
            targetDaemonId: node.daemonId,
            nodeId: args.node_id,
        });
        return JSON.stringify({
            ...failure,
            workspace: node.workspace,
            allowed: false,
            willRun: false,
            executed: false,
            blockingReasons: [failure.code || 'mesh_fast_forward_unavailable'],
        }, null, 2);
    }
}

export async function meshRestartDaemon(
    ctx: MeshContext,
    args: {
        node_id: string;
        channel?: 'stable' | 'preview';
        mode?: 'upgrade' | 'restart';
        force?: boolean;
        self_only?: boolean;
        when_idle?: boolean;
        cancel_when_idle?: boolean;
        timeout_ms?: number;
        kill_session_host?: boolean;
        allow_downgrade?: boolean;
    },
): Promise<string> {
    await refreshMeshFromDaemon(ctx);
    const node = await findNodeWithRefresh(ctx, args.node_id);

    // Observe the daemon mesh_status would read for this node BEFORE issuing
    // the lifecycle command. The restart responder separately reports the
    // daemon that actually accepted the operation; comparing the two exposes
    // a routing/track split without blocking the operator's recovery action.
    // Read from the coordinator's answer (never the member); nothing held = unknown.
    const { probe: observedProbe } = await readNodeRuntime(ctx, node);
    const meshAttachedTrack = observedProbe.daemonBuild?.track ?? 'unknown';
    const configuredDaemonId = typeof node.daemonId === 'string' && node.daemonId.trim()
        ? node.daemonId.trim()
        : 'unknown';
    const meshAttachedDaemonId = observedProbe.daemonId ?? 'unknown';

    try {
        // inlineMesh lets the owning daemon resolve this node for the
        // remote-forward guard; channel is forwarded only when explicitly set.
        // Since Phase 3 the daemon accepts-and-ignores it (the release channel
        // is a build-time identity), but forwarding keeps pre-Phase-3 daemons
        // in a mixed fleet working. The opt-in gate overrides are forwarded
        // only when set so a bare call is byte-identical to the pre-extension
        // behavior.
        const result = await commandForNode(ctx, node, 'restart_daemon_node', {
            meshId: ctx.mesh.id,
            nodeId: node.id,
            inlineMesh: ctx.mesh,
            ...(args.channel ? { channel: args.channel } : {}),
            ...(args.mode ? { mode: args.mode } : {}),
            ...(args.force === true ? { force: true } : {}),
            ...(args.self_only === true ? { selfOnly: true } : {}),
            ...(args.when_idle === true ? { whenIdle: true } : {}),
            ...(args.cancel_when_idle === true ? { cancelWhenIdle: true } : {}),
            ...(typeof args.timeout_ms === 'number' ? { timeoutMs: args.timeout_ms } : {}),
            ...(args.kill_session_host === true ? { killSessionHost: true } : {}),
            // Forwarded only when explicitly set, so the default stays "refuse
            // a downgrade" for every caller that does not opt in.
            ...(args.allow_downgrade === true ? { allowDowngrade: true } : {}),
        });
        const payload = unwrapCommandPayload(result) as Record<string, any>;
        const rawTarget = payload?.restartTargetDaemon && typeof payload.restartTargetDaemon === 'object'
            ? payload.restartTargetDaemon as Record<string, unknown>
            : {};
        const targetTrack = rawTarget.track === 'stable' || rawTarget.track === 'preview'
            ? rawTarget.track
            : 'unknown';
        const targetDaemonId = typeof rawTarget.daemonId === 'string' && rawTarget.daemonId.trim()
            ? rawTarget.daemonId.trim()
            : 'unknown';
        const targetNpmTag = typeof rawTarget.npmTag === 'string' && rawTarget.npmTag.trim()
            ? rawTarget.npmTag.trim()
            : (typeof payload?.npmTag === 'string' && payload.npmTag.trim() ? payload.npmTag.trim() : 'unknown');
        const trackMismatch = meshAttachedTrack === 'unknown' || targetTrack === 'unknown'
            ? null
            : meshAttachedTrack !== targetTrack;
        const daemonMismatch = meshAttachedDaemonId === 'unknown' || targetDaemonId === 'unknown'
            ? null
            : !daemonIdsEquivalent(meshAttachedDaemonId, targetDaemonId);
        const routingMismatch = trackMismatch === true || daemonMismatch === true;
        return JSON.stringify({
            ...payload,
            meshAttachedDaemon: {
                daemonId: meshAttachedDaemonId,
                configuredDaemonId,
                track: meshAttachedTrack,
            },
            restartTargetDaemon: {
                daemonId: targetDaemonId,
                track: targetTrack,
                npmTag: targetNpmTag,
            },
            daemonMismatch,
            trackMismatch,
            ...(routingMismatch ? {
                trackWarning: `DAEMON/TRACK MISMATCH: mesh status was answered by ${meshAttachedDaemonId} on the '${meshAttachedTrack}' track, but restart/upgrade was accepted by ${targetDaemonId} on the '${targetTrack}' track. The operation was not blocked; verify the intended daemon before interpreting version changes.`,
            } : {}),
            ...(!routingMismatch && (trackMismatch === null || daemonMismatch === null) ? {
                trackWarning: 'Daemon/track match is unknown because the mesh-attached daemon or restart target did not report enough identity. No track was inferred from the version string.',
            } : {}),
        }, null, 2);
    } catch (e: any) {
        const failure = buildCoordinatorP2pRelayFailure(e, {
            command: 'restart_daemon_node',
            targetDaemonId: node.daemonId,
            nodeId: args.node_id,
        });
        return JSON.stringify({
            ...failure,
            meshAttachedDaemon: {
                daemonId: meshAttachedDaemonId,
                configuredDaemonId,
                track: meshAttachedTrack,
            },
            restartTargetDaemon: { daemonId: 'unknown', track: 'unknown', npmTag: 'unknown' },
            daemonMismatch: null,
            trackMismatch: null,
            trackWarning: 'Restart/upgrade target track is unknown because the command was not accepted. No track was inferred from the version string.',
        }, null, 2);
    }
}

export async function meshCheckpoint(
    ctx: MeshContext,
    args: { node_id: string; message: string },
): Promise<string> {
    const node = await findNodeWithRefresh(ctx, args.node_id);

    // Policy checks
    if (node.policy?.readOnly) {
        return JSON.stringify({ error: `Node '${args.node_id}' is read-only — cannot checkpoint` });
    }

    const result = await commandForNode(ctx, node, 'git_checkpoint', {
        workspace: node.workspace,
        message: args.message,
        includeUntracked: true,
    });

    // Record the checkpoint (C-W9a: the daemon keeps the free-text message in its
    // local records; only the content-free projection reaches the events topic).
    try {
        await recordLocal(ctx.transport, { meshId: ctx.mesh.id,
            kind: 'checkpoint_created',
            nodeId: args.node_id,
            payload: {
                message: args.message,
                commit: (result as any)?.checkpoint?.commit,
                outcome: (result as any)?.checkpoint?.status || ((result as any)?.checkpoint?.noop ? 'skipped' : undefined),
                noop: (result as any)?.checkpoint?.noop === true,
                reason: (result as any)?.checkpoint?.reason,
                // B5 signal (docs/design/2026-10-07-mesh-workspace-policy.md): checkpoints
                // that committed straight to the default branch.
                ...((result as any)?.checkpoint?.onDefaultBranch === true ? { onDefaultBranch: true } : {}),
            },
        });
    } catch { /* ledger append is best-effort */ }

    return JSON.stringify(result, null, 2);
}

type SharedBaseWorktree = {
    nodeId: string;
    branch?: string;
    sourceRepoRoot: string;
    baseBranch: string;
};

/**
 * SHARED-BASE-WORKTREE-ADVISORY: this is deliberately a predicate, not a
 * scheduler. A shared refine base is useful context at clone time, but the
 * refine lease and batch sequencing remain the mechanisms that serialize it.
 *
 * The key mirrors Refinery: `(source repoRoot, source checkout branch)`. In
 * particular, `base_branch` from mesh_clone_node is only a clone input and is
 * not proof of the branch Refinery will later converge against.
 */
export function buildSharedBaseWorktreeAdvisory(input: {
    sourceRepoRoot: string;
    baseBranch: string;
    worktrees: SharedBaseWorktree[];
}): { sharedBaseWorktreeAdvisory: {
    baseBranch: string;
    siblingWorktrees: Array<{ nodeId: string; branch: string | null }>;
    submoduleGitlinkWarning: string;
    convergenceGuidance: string;
} } | null {
    const siblings = input.worktrees.filter(worktree => (
        worktree.sourceRepoRoot === input.sourceRepoRoot
        && worktree.baseBranch === input.baseBranch
    ));
    if (siblings.length < 2) return null;

    return {
        sharedBaseWorktreeAdvisory: {
            baseBranch: input.baseBranch,
            siblingWorktrees: siblings.map(worktree => ({
                nodeId: worktree.nodeId,
                branch: worktree.branch || null,
            })),
            submoduleGitlinkWarning: 'If two or more siblings change a submodule gitlink, conflicts are likely.',
            convergenceGuidance: 'When converging these siblings, use mesh_refine_batch; do not repeatedly call mesh_refine_node one at a time.',
        },
    };
}

function readNodeString(node: LocalMeshNodeEntry, ...keys: string[]): string | undefined {
    for (const key of keys) {
        const value = (node as any)[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
}

async function buildSharedBaseWorktreeAdvisoryForClone(
    ctx: MeshContext,
    clonedNode: LocalMeshNodeEntry,
): Promise<ReturnType<typeof buildSharedBaseWorktreeAdvisory>> {
    const worktrees = (ctx.mesh.nodes as LocalMeshNodeEntry[])
        .filter(node => readNodeString(node, 'clonedFromNodeId', 'cloned_from_node_id'));
    // A single worktree cannot share a base. This also keeps the first clone
    // entirely unchanged: no advisory status probe is sent.
    if (worktrees.length < 2) return null;

    const clonedNodeId = readNodeString(clonedNode, 'id', 'nodeId', 'node_id');
    if (!clonedNodeId || !worktrees.some(node => meshNodeIdMatches(node as any, clonedNodeId))) return null;

    const sources = new Map<string, LocalMeshNodeEntry>();
    for (const worktree of worktrees) {
        const sourceId = readNodeString(worktree, 'clonedFromNodeId', 'cloned_from_node_id');
        if (!sourceId) continue;
        const source = (ctx.mesh.nodes as LocalMeshNodeEntry[])
            .find(node => meshNodeIdMatches(node as any, sourceId));
        const sourceRepoRoot = source && readNodeString(source, 'repoRoot', 'repo_root', 'workspace');
        if (source && sourceRepoRoot) sources.set(sourceId, source);
    }

    const sourceBranches = new Map<string, string>();
    for (const [sourceId, source] of sources) {
        try {
            const status = extractGitStatus(await commandForNode(ctx, source, 'git_status', {
                workspace: source.workspace,
            }));
            if (typeof status?.branch === 'string' && status.branch.trim()) {
                sourceBranches.set(sourceId, status.branch.trim());
            }
        } catch {
            // Advisory-only: inability to inspect a source checkout must never
            // turn a successful clone into a failed one.
        }
    }

    const clonedSourceId = readNodeString(clonedNode, 'clonedFromNodeId', 'cloned_from_node_id');
    const clonedSource = clonedSourceId ? sources.get(clonedSourceId) : undefined;
    const sourceRepoRoot = clonedSource && readNodeString(clonedSource, 'repoRoot', 'repo_root', 'workspace');
    const baseBranch = clonedSourceId ? sourceBranches.get(clonedSourceId) : undefined;
    if (!sourceRepoRoot || !baseBranch) return null;

    const resolvedWorktrees: SharedBaseWorktree[] = [];
    for (const worktree of worktrees) {
        const sourceId = readNodeString(worktree, 'clonedFromNodeId', 'cloned_from_node_id');
        const source = sourceId ? sources.get(sourceId) : undefined;
        const repoRoot = source && readNodeString(source, 'repoRoot', 'repo_root', 'workspace');
        const sourceBaseBranch = sourceId ? sourceBranches.get(sourceId) : undefined;
        const nodeId = readNodeString(worktree, 'id', 'nodeId', 'node_id');
        if (!nodeId || !repoRoot || !sourceBaseBranch) continue;
        resolvedWorktrees.push({
            nodeId,
            branch: readNodeString(worktree, 'worktreeBranch', 'worktree_branch', 'branch'),
            sourceRepoRoot: repoRoot,
            baseBranch: sourceBaseBranch,
        });
    }

    return buildSharedBaseWorktreeAdvisory({ sourceRepoRoot, baseBranch, worktrees: resolvedWorktrees });
}

/**
 * The clone RPC above went straight to the member that owns the source checkout, so the
 * coordinator daemon's own clone handler (which persists a forwarded clone) never ran: the
 * node would live only in the coordinator's in-memory cache. Ask the coordinator daemon to
 * learn it from its owner (it verifies with the owner, never on this process's word).
 * Best-effort: the dispatch-time self-heal retries the same adoption.
 */
async function adoptRemoteCloneOnHost(ctx: MeshContext, node: any): Promise<void> {
    const ownerDaemonId = readNodeString(node, 'daemonId', 'daemon_id');
    const nodeId = readNodeString(node, 'id', 'nodeId', 'node_id');
    if (!ownerDaemonId || !nodeId || isLocalControlPlaneNode(ctx, node)) return;
    try {
        await ctx.transport.command('mesh_adopt_member_worktree', { meshId: ctx.mesh.id, nodeId, ownerDaemonId });
    } catch {
        /* best-effort */
    }
}

export async function meshCloneNode(
    ctx: MeshContext,
    args: { source_node_id: string; branch: string; base_branch?: string; task_id?: string; reason?: string },
): Promise<string> {
    const sourceNode = await findNodeWithRefresh(ctx, args.source_node_id);

    const planned = unwrapCommandPayload(await commandForNode(ctx, sourceNode, 'plan_mesh_onboarding', {
        workspace: sourceNode.workspace,
        meshId: ctx.mesh.id,
        inlineMesh: ctx.mesh,
        operation: 'clone_worktree',
        branch: args.branch,
    }));
    if (!planned?.success) {
        return JSON.stringify({
            success: false,
            dry_run: true,
            code: planned?.code || 'onboarding_blocked',
            error: planned?.error || 'Worktree clone preflight failed',
            action: planned?.action,
            raw: planned,
        }, null, 2);
    }

    const cloneArgs = {
        meshId: ctx.mesh.id,
        sourceNodeId: args.source_node_id,
        branch: args.branch,
        baseBranch: args.base_branch,
        // The daemon's clone-after-idle-reminder guard reads these; without them
        // a coordinator could only satisfy it by enqueueing first, leaving the
        // task untargeted long enough for the base node to claim it (2026-10-02).
        ...(args.task_id ? { taskId: args.task_id } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
        inlineMesh: ctx.mesh,
    };

    const preExistingNodeIds = new Set(
        (Array.isArray(ctx.mesh.nodes) ? ctx.mesh.nodes : [])
            .map((n) => (typeof n?.id === 'string' ? n.id.trim() : ''))
            .filter(Boolean),
    );

    const isCloneTimeout = (candidate: unknown): boolean => {
        if (candidate && typeof candidate === 'object') {
            const obj = candidate as Record<string, unknown>;
            if (obj.ipcTimeout === true || obj.code === 'REQUEST_TIMEOUT' || obj.code === 'IPC_TIMEOUT') {
                return true;
            }
            if (typeof obj.error === 'string' && isCloneTimeout(obj.error)) return true;
            if (typeof obj.message === 'string' && isCloneTimeout(obj.message)) return true;
            return false;
        }
        if (typeof candidate !== 'string') return false;
        const text = candidate.trim();
        return (
            /^Daemon IPC \S+ timed out after \d+s \(requestId=[^)]+\)$/.test(text)
            || /^Command 'clone_mesh_node' timed out after \d+s \(standalone daemon did not respond\)$/.test(text)
            || /^P2P mesh command 'clone_mesh_node' to \S+ timed out after \d+ms$/.test(text)
        );
    };

    const recoverBackgroundCloneFromTimeout = async (timeoutReason: string): Promise<Record<string, unknown>> => {
        let recoveredNode: LocalMeshNodeEntry | undefined;
        try {
            const refreshed = unwrapCommandPayload(await ctx.transport.command('get_mesh', { meshId: ctx.mesh.id })) as any;
            const candidateNodes: LocalMeshNodeEntry[] = Array.isArray(refreshed?.mesh?.nodes)
                ? refreshed.mesh.nodes
                : [];
            recoveredNode = candidateNodes.find((n) => {
                const nodeId = typeof n?.id === 'string' ? n.id.trim() : '';
                if (!nodeId || preExistingNodeIds.has(nodeId)) return false;
                const wtBranch = readNodeString(n, 'worktreeBranch', 'worktree_branch', 'branch');
                if (wtBranch !== args.branch) return false;
                const clonedFrom = readNodeString(n, 'clonedFromNodeId', 'cloned_from_node_id');
                if (!clonedFrom) return false;
                return meshNodeIdMatches(sourceNode as any, clonedFrom) || clonedFrom === args.source_node_id;
            });
        } catch {
            // Best-effort recovery probe only.
        }
        if (!recoveredNode) {
            return {
                success: false,
                accepted: false,
                status: 'unknown',
                code: 'clone_timeout_unverified',
                meshId: ctx.mesh.id,
                sourceNodeId: args.source_node_id,
                branch: args.branch,
                error: `clone_mesh_node timed out (${timeoutReason}) and get_mesh shows no newly registered node for branch '${args.branch}' cloned from '${args.source_node_id}'.`,
                action: 'Verify with mesh_status whether the worktree node finished registering in the background before retrying mesh_clone_node.',
            };
        }
        return {
            success: true,
            async: true,
            status: 'accepted',
            recoveredFromTimeout: true,
            meshId: ctx.mesh.id,
            sourceNodeId: args.source_node_id,
            branch: args.branch,
            node: recoveredNode,
            worktreePath: recoveredNode.workspace,
            worktreeSetup: {
                status: 'running',
                message: 'Worktree node was registered in the background after the synchronous clone RPC timed out.',
            },
        };
    };

    let result: any;
    try {
        result = await commandForNode(ctx, sourceNode, 'clone_mesh_node', cloneArgs);
        const unwrapped = unwrapCommandPayload(result) as any;
        if (unwrapped?.success === false && isCloneTimeout(unwrapped)) {
            result = await recoverBackgroundCloneFromTimeout(String(unwrapped.error || unwrapped.code || 'timeout'));
        }
    } catch (error: any) {
        if (isCloneTimeout(error)) {
            result = await recoverBackgroundCloneFromTimeout(error?.message || String(error));
        } else {
            throw error;
        }
    }
    const clonePayload = extractCloneNodePayload(result);
    let sharedBaseWorktreeAdvisory: ReturnType<typeof buildSharedBaseWorktreeAdvisory> | null = null;
    if (clonePayload?.success && clonePayload.node?.id) {
        const existingIndex = ctx.mesh.nodes.findIndex(n => n.id === clonePayload.node.id);
        if (existingIndex >= 0) ctx.mesh.nodes[existingIndex] = clonePayload.node;
        else ctx.mesh.nodes.push(clonePayload.node);
        ctx.mesh.updatedAt = new Date().toISOString();
        await syncCoordinatorDaemonMeshCache(ctx);
        await adoptRemoteCloneOnHost(ctx, clonePayload.node);
        try {
            sharedBaseWorktreeAdvisory = await buildSharedBaseWorktreeAdvisoryForClone(ctx, clonePayload.node);
        } catch {
            // The clone has already succeeded and its membership/cache update is
            // durable. An advisory can only add information, never change that.
        }
    }
    // Carry the preflight's advisories onto the clone result. The dirty-source case is
    // the important one: the clone SUCCEEDS but is created from HEAD, so uncommitted
    // work in the source is not in it. Dropping the warning here would silently hide
    // the one thing the operator needs to know about an otherwise-successful clone.
    const planWarnings = Array.isArray(planned?.warnings) ? planned.warnings : [];
    if (result && typeof result === 'object') {
        return JSON.stringify({
            ...result,
            ...(planWarnings.length ? { warnings: planWarnings } : {}),
            ...(sharedBaseWorktreeAdvisory || {}),
        }, null, 2);
    }
    return JSON.stringify(result, null, 2);
}

export async function meshRemoveNode(
    ctx: MeshContext,
    args: { node_id: string; session_cleanup_mode?: string; force?: boolean },
): Promise<string> {
    const node = await findNodeWithRefresh(ctx, args.node_id);

    const removeArgs = buildRemoveNodeArgs(ctx, args.node_id, args.session_cleanup_mode, args.force === true);
    let result: any;
    let transportFallback: Record<string, unknown> | undefined;
    try {
        result = await commandForNode(ctx, node, 'remove_mesh_node', removeArgs);
    } catch (e: any) {
        if (supportsMeshRelay(ctx.transport) && (node as any).isLocalWorktree && isP2pTransportUnavailableError(e)) {
            result = await ctx.transport.command('remove_mesh_node', removeArgs);
            transportFallback = {
                from: 'p2p_mesh_relay',
                to: 'local_control_plane',
                reason: e?.message || String(e),
            };
        } else {
            return JSON.stringify({
                success: false,
                code: isP2pTransportUnavailableError(e) ? 'p2p_unavailable' : 'mesh_remove_node_failed',
                error: e?.message || String(e),
                recoveryHint: isP2pTransportUnavailableError(e)
                    ? 'If this is an ADHDev-managed local worktree, retry from a coordinator connected to the daemon that owns the worktree; dashboard command/data-plane traffic still requires P2P.'
                    : 'Inspect mesh_status and retry after resolving the reported failure.',
            }, null, 2);
        }
    }
    // The coordinator daemon is the roster authority. A remote owner only drops its own copy,
    // so the coordinator's membership must be removed too or the node stays listed.
    let hostMembership: Record<string, unknown> | undefined;
    if (result?.success && result.removed !== false && !transportFallback && !isLocalControlPlaneNode(ctx, node)) {
        try {
            const local: any = await ctx.transport.command('remove_mesh_node', removeArgs);
            hostMembership = { removed: local?.success === true && local.removed !== false, ...(local?.error ? { error: local.error } : {}) };
        } catch (e: any) {
            hostMembership = { removed: false, error: e?.message || String(e) };
        }
        if (hostMembership.removed !== true) {
            return JSON.stringify({ ...result, success: false, removed: false, code: 'mesh_remove_node_host_membership_failed', hostMembership }, null, 2);
        }
    }
    if (result?.success && result.removed !== false) {
        const idx = ctx.mesh.nodes.findIndex(n => n.id === args.node_id);
        if (idx >= 0) {
            ctx.mesh.nodes.splice(idx, 1);
            ctx.mesh.updatedAt = new Date().toISOString();
        }
    }
    return JSON.stringify({ ...(result || {}), ...(transportFallback ? { transportFallback } : {}), ...(hostMembership ? { hostMembership } : {}) }, null, 2);
}

/**
 * mesh_cleanup_worktree_nodes — manual plan/execute surface for lifecycle
 * retention Slice 2 (safe automatic removal of converged local worktree
 * nodes). Dry-run by default: the daemon returns the SAME reason-coded
 * per-node plan the automatic reconcile pass builds (dry-run parity), with no
 * per-node reasons hidden. dry_run:false executes currently-eligible nodes
 * only — never forced, precheck re-run before each removal.
 */
export async function meshCleanupWorktreeNodes(
    ctx: MeshContext,
    args: { node_id?: string; dry_run?: boolean; discard_stale?: boolean; path?: string; remove_orphan_record?: boolean },
): Promise<string> {
    const dryRun = args?.dry_run !== false;
    const orphanMode = args?.remove_orphan_record === true;
    if (orphanMode && (!args?.node_id || args?.path || args?.discard_stale === true)) {
        return JSON.stringify({ success: false, code: 'remove_orphan_requires_node_id', error: 'remove_orphan_record requires node_id and cannot be combined with path or discard_stale' }, null, 2);
    }
    if (args?.discard_stale === true && !args?.node_id && !args?.path) {
        return JSON.stringify({ success: false, code: 'discard_requires_node_id', error: 'discard_stale requires node_id (or path for an unregistered worktree)' }, null, 2);
    }
    const wireArgs: Record<string, unknown> = {
        meshId: ctx.mesh.id,
        dryRun,
        // path mode: node_id only selects the machine to route to; the wire carries
        // path (never nodeId) so the receiving daemon runs an unregistered-path request.
        ...(args?.path ? { path: args.path } : args?.node_id ? { nodeId: args.node_id } : {}),
        ...(args?.discard_stale === true ? { discardStale: true } : {}),
    };
    let result: any;
    let routedRemote = false;
    let ownerDaemonId = '';
    try {
        if (args?.node_id) {
            const node = await findNodeWithRefresh(ctx, args.node_id);
            ownerDaemonId = node.daemonId || '';
            routedRemote = !args?.path && supportsMeshRelay(ctx.transport)
                && !!node.daemonId
                && !isLocalControlPlaneNode(ctx, node);
            // Orphan mode only PROBES the owner (never executes there): the record removal below is host-local.
            result = await commandForNode(ctx, node, 'cleanup_worktree_nodes', orphanMode ? { ...wireArgs, dryRun: true } : wireArgs);
        } else {
            result = await ctx.transport.command('cleanup_worktree_nodes', wireArgs);
        }
    } catch (e: any) {
        return JSON.stringify({
            success: false,
            code: isP2pTransportUnavailableError(e) ? 'p2p_unavailable' : 'mesh_cleanup_worktree_nodes_failed',
            error: e?.message || String(e),
            recoveryHint: 'Inspect mesh_status and retry after resolving the reported failure; per-node reasons are never hidden in a successful plan.',
        }, null, 2);
    }
    // Orphan host record: the owner daemon was reached and POSITIVELY reports it does not know the node
    // (successful reply, no entry for it, scanned 0). Errors/timeouts threw above and are never absence.
    let orphanNote: Record<string, unknown> | undefined;
    if (routedRemote && args?.node_id && !args?.path && args?.discard_stale !== true && result?.success === true
        && Array.isArray(result.entries) && Number(result.summary?.scanned) === 0
        && !result.entries.some((item: any) => item?.nodeId === args.node_id)) {
        let entry: any = {
            nodeId: args.node_id,
            candidate: true,
            reasonCode: 'orphan_host_record',
            detail: `Owner daemon ${ownerDaemonId} is reachable and does not know this node; only this host's membership record remains.`,
            ownerDaemonId,
        };
        let hostResult: any;
        if (orphanMode) {
            try {
                hostResult = await ctx.transport.command('remove_orphan_host_record', {
                    meshId: ctx.mesh.id, nodeId: args.node_id, dryRun, ownerDaemonId, ownerConfirmedAbsent: true,
                });
            } catch (e: any) {
                return JSON.stringify({ success: false, code: 'mesh_orphan_record_removal_failed', error: e?.message || String(e), entries: [entry] }, null, 2);
            }
            if (!hostResult?.success) {
                return JSON.stringify({ success: false, code: 'mesh_orphan_record_removal_failed', error: hostResult?.error || 'host refused', entries: [entry] }, null, 2);
            }
            if (Array.isArray(hostResult.entries) && hostResult.entries[0]) entry = hostResult.entries[0];
        }
        const removed = entry?.execution?.success === true && entry.execution.removed === true;
        result = {
            ...result,
            dryRun,
            entries: [entry],
            summary: {
                ...result.summary, scanned: 1, candidates: entry.candidate ? 1 : 0, skipped: entry.candidate ? 0 : 1,
                removed: removed ? 1 : 0, removalFailures: entry.execution && !entry.execution.success ? 1 : 0,
                byReason: { [entry.reasonCode]: 1 },
            },
        };
        orphanNote = orphanMode
            ? undefined
            : { orphanHostRecord: true, hint: 'Owner has no such node. To drop this host-only record, rerun with remove_orphan_record:true (dry_run:false to execute; record only, no disk/git action).' };
        if (removed) {
            const idx = ctx.mesh.nodes.findIndex(n => n.id === args.node_id);
            if (idx >= 0) { ctx.mesh.nodes.splice(idx, 1); ctx.mesh.updatedAt = new Date().toISOString(); }
        }
        return JSON.stringify({ ...result, ...(orphanNote || {}) }, null, 2);
    }
    if (orphanMode && result && typeof result === 'object') {
        // Not an orphan (owner knows the node, or it is local): nothing removed, plan shown as-is.
        return JSON.stringify({ ...result, orphanRecordSkipped: 'owner_knows_node_or_local' }, null, 2);
    }
    // A remote owner's cleanup drops that daemon's copy only. The coordinator
    // roster is a separate record. Reconcile it with rosterOnly so this step
    // cannot delete a worktree, a session, or other data. A dry-run never does.
    const rosterReconcile: Array<Record<string, unknown>> = [];
    if (!dryRun && routedRemote && args?.node_id && result?.success && Array.isArray(result.entries)) {
        const entry = result.entries.find((item: any) => item?.nodeId === args.node_id);
        const remoteRemoved = entry?.execution?.success === true && entry?.execution?.removed === true;
        if (!remoteRemoved) {
            rosterReconcile.push({ nodeId: args.node_id, status: 'nondeleted' });
        } else {
            const removeArgs = {
                meshId: ctx.mesh.id,
                nodeId: args.node_id,
                sessionCleanupMode: 'preserve',
                rosterOnly: true,
                inlineMesh: ctx.mesh,
            };
            let hostMembership: Record<string, unknown>;
            try {
                const local: any = await ctx.transport.command('remove_mesh_node', removeArgs);
                hostMembership = {
                    removed: local?.success === true && local.removed !== false,
                    ...(local?.error ? { error: local.error } : {}),
                };
            } catch (e: any) {
                hostMembership = { removed: false, error: e?.message || String(e) };
            }
            if (hostMembership.removed !== true) {
                if (entry?.execution && typeof entry.execution === 'object') {
                    entry.execution = {
                        ...entry.execution,
                        removed: false,
                        remoteRemoved: true,
                        worktreeDeleted: false,
                        roster: 'unremoved',
                    };
                }
                rosterReconcile.push({
                    nodeId: args.node_id,
                    status: 'unremoved',
                    hostMembership,
                    worktreeDeleted: false,
                });
                return JSON.stringify({
                    ...result,
                    success: false,
                    removed: false,
                    code: 'mesh_cleanup_worktree_nodes_host_membership_unremoved',
                    hostMembership,
                    rosterReconcile,
                    worktreeDeleted: false,
                }, null, 2);
            }
            rosterReconcile.push({ nodeId: args.node_id, status: 'removed', hostMembership });
        }
    }
    // Splice executed removals out of the in-memory mesh mirror (same pattern
    // as mesh_remove_node) so follow-up tool calls see current membership.
    if (!dryRun && result?.success && Array.isArray(result.entries)) {
        let changed = false;
        for (const entry of result.entries) {
            if (entry?.execution?.success && entry.execution.removed) {
                const idx = ctx.mesh.nodes.findIndex(n => n.id === entry.nodeId);
                if (idx >= 0) { ctx.mesh.nodes.splice(idx, 1); changed = true; }
            }
        }
        if (changed) ctx.mesh.updatedAt = new Date().toISOString();
    }
    const payload = result ?? { success: false, error: 'no response from daemon' };
    if (rosterReconcile.length > 0 && payload && typeof payload === 'object') {
        return JSON.stringify({ ...payload, rosterReconcile }, null, 2);
    }
    return JSON.stringify(payload, null, 2);
}
