import { settleQueueWriter, WRITER_UNKNOWN_ERROR } from '../../mesh/mesh-queue-retirement.js';
import { writerCancelRefusalHint } from '../../mesh/mesh-writer-stop-diagnostics.js';
import { assertNotStageChild } from '../../mesh/stage-guards.js';
import { MeshRuntimeStore } from '../../mesh/mesh-runtime-store.js';
import { projectWorkerOutcomeViews } from '../../mesh/mesh-worker-outcome-view.js';
/**
 * RF-ROUTER MED family — mesh work-queue commands.
 *
 * get_mesh_queue (view with dependency annotation), cancel_mesh_queue_task,
 * requeue_mesh_queue_task and trigger_mesh_queue. The mutating commands gate on
 * the Mesh Host owner check (ctx.requireMeshHostMutationOwner). trigger preflights
 * a preferred-node claim before the round-robin trigger. Extracted verbatim from
 * executeDaemonCommand.
 */
import { readStringValue } from '../router.js';
import type { MedFamilyContext, MedFamilyHandler } from './types.js';
import { LOG } from '../../logging/logger.js';
import type { CancelledTaskAssignment } from '../../mesh/mesh-work-queue.js';
import { defineCommandSpecs } from '../command-registry.js';
import { componentsNotReadyResult, isDaemonComponentsNotReady } from '../daemon-components-port.js';

/**
 * CANCEL-STICKY-TERMINAL (authoritative cancel): stop the worker a just-cancelled task was
 * bound to. Mirrors the transport-aware stop mesh-event-forwarding's stopStaleMeshWorker
 * performs for reclaimed workers, but runs from the command layer using ctx.deps (which the
 * pure queue-store module lacks): local adapter → stop_cli directly; otherwise resolve the
 * worker node's daemon id from mesh config and dispatch stop_cli over P2P/relay. Fully
 * best-effort — a failed stop only loses the belt-and-suspenders; the cancelled row is already
 * terminal and cannot be resurrected (updateTaskStatus terminal guard).
 */
async function stopCancelledTaskWorker(
    ctx: MedFamilyContext,
    meshId: string,
    prior: CancelledTaskAssignment,
): Promise<void> {
    const { sessionId, nodeId, providerType } = prior;
    const stopArgs: Record<string, unknown> = {
        targetSessionId: sessionId,
        ...(providerType ? { cliType: providerType } : {}),
        mode: 'hard',
        reason: 'mesh_task_cancelled',
    };
    try {
        const cliManager = ctx.deps.cliManager;
        const isLocal = cliManager?.adapters?.has?.(sessionId) === true;
        if (isLocal) {
            if (!stopArgs.cliType) {
                const localType = cliManager.adapters.get(sessionId)?.cliType;
                if (localType) stopArgs.cliType = localType;
            }
            await Promise.resolve()
                .then(() => cliManager.stopCli(stopArgs))
                .catch((e: any) => LOG.warn('MeshQueue', `Local stop of cancelled worker ${sessionId} failed: ${e?.message || e}`));
            return;
        }
        // Remote: resolve the worker node's daemon id from mesh config, then dispatch stop_cli.
        const dispatch = ctx.deps.dispatchMeshCommand;
        let daemonId: string | undefined;
        if (nodeId) {
            try {
                const [{ getMesh }, { meshNodeIdMatches }, { readMeshNodeDaemonId }] = await Promise.all([
                    import('../../config/mesh-config.js'),
                    import('@adhdev/mesh-shared'),
                    import('../../mesh/mesh-node-identity.js'),
                ]);
                const mesh = getMesh(meshId) as { nodes?: any[] } | undefined;
                const node = mesh?.nodes?.find((n: any) => meshNodeIdMatches(n, nodeId));
                daemonId = node ? readMeshNodeDaemonId(node) || undefined : undefined;
            } catch { /* best-effort resolution */ }
        }
        if (daemonId && dispatch) {
            await Promise.resolve(dispatch(daemonId, 'stop_cli', stopArgs))
                .catch((e: any) => LOG.warn('MeshQueue', `Remote stop of cancelled worker ${sessionId} on daemon ${daemonId} failed: ${e?.message || e}`));
        } else {
            LOG.warn('MeshQueue', `Cannot stop cancelled worker ${sessionId}: no local adapter and no resolvable remote daemon id (node ${nodeId ?? '?'}). Row is already terminal; if the worker completes it strand-fails harmlessly.`);
        }
    } catch (e: any) {
        LOG.warn('MeshQueue', `stopCancelledTaskWorker error for ${sessionId}: ${e?.message || e}`);
    }
}

export const meshQueueHandlers: Record<string, MedFamilyHandler> = {
    get_mesh_queue: async (_ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        if (!meshId) return { success: false, error: 'meshId required' };
        try {
            const { getMeshQueueStats, getQueue, describeTaskDependencyState, summarizeQueueEntryInputForView } = await import('../../mesh/mesh-work-queue.js');
            const status = Array.isArray(args?.status)
                ? args.status.map((s: any) => typeof s === 'string' ? s.trim() : '').filter(Boolean)
                : undefined;
            const requested = status?.length ? [...new Set([...status, ...(status.includes('blocked') ? ['failed'] : [])])] : undefined;
            const rawQueue = projectWorkerOutcomeViews(MeshRuntimeStore.getInstance(), meshId, getQueue(meshId, { status: requested as any }))
                .filter(task => !status?.length || status.includes(task.status));
            // M1: annotate dependency state at view time (waitingOn / dependenciesSatisfied).
            const allQueue = projectWorkerOutcomeViews(MeshRuntimeStore.getInstance(), meshId, MeshRuntimeStore.getInstance().getQueueDependencyHeads(meshId, rawQueue.flatMap(t => t.dependsOn ?? [])));
            const statusById = new Map(allQueue.map(task => [task.id, task.status]));
            const depMetaById = new Map(allQueue.map(task => [task.id, task] as const));
            // IPC load audit 2026-09-23: never echo a persisted image envelope from a view command.
            const queue = rawQueue.map(summarizeQueueEntryInputForView).map(task =>
                Array.isArray(task.dependsOn) && task.dependsOn.length > 0
                    ? { ...task, ...describeTaskDependencyState(task, statusById, depMetaById) }
                    : task);
            const summary = getMeshQueueStats(meshId);
            return {
                success: true,
                queue,
                summary,
                sourceOfTruth: {
                    kind: 'mesh_work_queue_file',
                    activeStatuses: ['pending', 'assigned'],
                    historicalStatuses: ['completed', 'failed', 'cancelled'],
                    notes: 'pending/assigned are active work; completed/failed/cancelled are historical records.',
                },
            };
        } catch (e: any) {
            return { success: false, error: e.message };
        }
    },

    cancel_mesh_queue_task: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
        if (!meshId || !taskId) return { success: false, error: 'meshId and taskId required' };
        const ownerFailure = await ctx.requireMeshHostMutationOwner(meshId, args?.inlineMesh, 'queue cancellation');
        if (ownerFailure) return ownerFailure;
        try {
            const { summarizeQueueEntryInputForView, cancelTask, takeCancelledTaskAssignment } = await import('../../mesh/mesh-work-queue.js');
            const reason = typeof args?.reason === 'string' ? args.reason : undefined;
            await settleQueueWriter(meshId, taskId, 'operator_cancel');
            const task = cancelTask(meshId, taskId, { reason });
            if (!task) return { success: false, error: `Queue task '${taskId}' not found` };
            if (task.status !== 'cancelled') return { success: false, code: 'writer_checkpoint_pending',
                error: WRITER_UNKNOWN_ERROR + writerCancelRefusalHint(task), task: summarizeQueueEntryInputForView(task) };
            // CANCEL-STICKY-TERMINAL (authoritative cancel): stop the worker that was bound to the
            // now-cancelled task. cancelTask already cleared the queue's assignment fields (so the
            // reclaim watchdog no longer sees it as a live assignment), but a still-running worker
            // keeps emitting delivery/turn signals that re-ignite reclaim. cancelTask runs in the
            // pure queue-store module (no DaemonComponents), so the transport-aware stop is done
            // here where ctx.deps holds cliManager / dispatchMeshCommand. Best-effort: a failed
            // stop only loses the belt-and-suspenders — the row is already terminal and un-revivable
            // thanks to the updateTaskStatus terminal guard.
            const prior = takeCancelledTaskAssignment(meshId, taskId);
            if (prior?.sessionId) {
                void stopCancelledTaskWorker(ctx, meshId, prior);
            }
            return { success: true, task: summarizeQueueEntryInputForView(task) };
        } catch (e: any) {
            return { success: false, error: e.message };
        }
    },

    requeue_mesh_queue_task: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
        if (!meshId || !taskId) return { success: false, error: 'meshId and taskId required' };
        const ownerFailure = await ctx.requireMeshHostMutationOwner(meshId, args?.inlineMesh, 'queue requeue');
        if (ownerFailure) return ownerFailure;
        try {
            const { summarizeQueueEntryInputForView, requeueTaskWithOutcome, getQueueEntryById } = await import('../../mesh/mesh-work-queue.js');
            const { requeueRefusalResponse } = await import('../../mesh/mesh-queue-attempt-guard.js');
            assertNotStageChild(meshId, taskId); // review-in-task §11
            if (args?.force === true) await settleQueueWriter(meshId, taskId, 'superseded');
            // CANON-IDENTITY single-flight hardening (restart-safe): the in-memory in-flight
            // mark requeueTask consults is process-local and is lost across a daemon restart.
            // Independently of that mark, if the row is still 'assigned' to a session this
            // daemon hosts that is actively generating, requeueing would flip it back to
            // pending and let a SECOND session claim the SAME task (the duplicate dispatch).
            // Refuse unless force. A genuinely dead/stale session is not generating, so this
            // observation passes and a legitimate requeue proceeds. force=true (operator
            // override) bypasses BOTH this and the in-memory guard.
            if (args?.force !== true) {
                const { isSessionActivelyGenerating } = await import('../../mesh/mesh-events.js');
                const { isHeldRemoteSessionGenerating } = await import('../../mesh/mesh-candidacy-predicates.js');
                const existing = getQueueEntryById(meshId, taskId) as { status?: string; assignedSessionId?: string } | null;
                // Local instance OR — for a worker on another daemon — the coordinator-held
                // (member-pushed) session status.
                if (existing?.status === 'assigned' && existing.assignedSessionId
                    && (isSessionActivelyGenerating(ctx.deps, existing.assignedSessionId)
                        || isHeldRemoteSessionGenerating(ctx.meshNodeGitState, meshId, existing.assignedSessionId))) {
                    return {
                        success: false,
                        error: `Task '${taskId}' is actively dispatched/generating (live session ${existing.assignedSessionId}); requeue refused to avoid a duplicate second dispatch. Pass force:true to override, or cancel and re-enqueue.`,
                        task: existing,
                    };
                }
            }
            const outcome = requeueTaskWithOutcome(meshId, taskId, {
                reason: typeof args?.reason === 'string' ? args.reason : undefined,
                targetNodeId: typeof args?.targetNodeId === 'string' ? args.targetNodeId.trim() : undefined,
                targetSessionId: typeof args?.targetSessionId === 'string' ? args.targetSessionId.trim() : undefined,
                clearTargetNode: args?.clearTargetNode === true,
                clearTargetSession: args?.clearTargetSession !== false,
                // CANON-IDENTITY: an in-flight (actively-generating) task is refused by
                // default to avoid a duplicate second dispatch; an explicit operator
                // force overrides that guard (and the retry cap).
                force: args?.force === true,
                // PIN-PARKING (edit): optional instruction rewrite, so a coordinator in
                // IPC/cloud mode has the same exit from parking as the in-process path.
                // Without this the field would be silently dropped exactly where the
                // multi-coordinator topology needs it most.
                message: typeof args?.message === 'string' ? args.message : undefined,
                ...(Array.isArray(args?.requiredTags) ? { requiredTags: args.requiredTags } : {}),
            });
            const task = outcome?.entry ?? null;
            if (!task) return { success: false, error: `Queue task '${taskId}' not found` };
            // The turn ledger refused (attempt still running, foreign owner, no ledger):
            // the row is untouched — never report that as a requeue.
            if (outcome?.refusal) return requeueRefusalResponse(taskId, outcome.refusal, task);
            // The single-flight guard returns the row UNCHANGED (still 'assigned') when it
            // refuses an in-flight requeue — surface that as a clear, non-success signal so
            // the coordinator does not believe a second dispatch was opened.
            if (task.status === 'assigned' && args?.force !== true) {
                return {
                    success: false,
                    error: `Task '${taskId}' is actively dispatched/generating; requeue refused to avoid a duplicate second dispatch. Pass force:true to override, or cancel and re-enqueue.`,
                    task,
                };
            }
            return { success: true, task: summarizeQueueEntryInputForView(task) };
        } catch (e: any) {
            return { success: false, error: e.message };
        }
    },

    /** Review-in-task §9.4: the coordinator's decision on a blocked stage task. */
    stage_decide_mesh_task: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        const taskId = typeof args?.taskId === 'string' ? args.taskId.trim() : '';
        const action = typeof args?.action === 'string' ? args.action.trim() : '';
        if (!meshId || !taskId) return { success: false, error: 'meshId and taskId required' };
        const { STAGE_DECIDE_ACTIONS } = await import('@adhdev/mesh-shared');
        if (!(STAGE_DECIDE_ACTIONS as readonly string[]).includes(action)) return { success: false, error: `action must be one of ${STAGE_DECIDE_ACTIONS.join(' | ')}` };
        const ownerFailure = await ctx.requireMeshHostMutationOwner(meshId, args?.inlineMesh, 'stage decision');
        if (ownerFailure) return ownerFailure;
        const { getInstalledStagePipeline } = await import('../../mesh/stage-ports-default.js');
        const pipeline = getInstalledStagePipeline();
        if (!pipeline) return { success: false, error: 'stage_pipeline_not_ready' };
        const note = typeof args?.note === 'string' ? args.note.slice(0, 500) : undefined;
        const ownerDecisionId = typeof args?.ownerDecisionId === 'string' && args.ownerDecisionId.trim() ? args.ownerDecisionId.trim() : undefined;
        const result = await pipeline.runtime.decide(meshId, taskId, action as 'accept' | 'revise_once' | 'rereview' | 'abandon', note, ownerDecisionId ? { ownerDecisionId } : undefined);
        return result.ok ? { success: true, taskId, action } : { success: false, error: result.error };
    },

    /** Versioned, owner-answer-bound recovery of an existing never-started review or terminal-blocked stage parent. */
    stage_recover_mesh_review: async (ctx: MedFamilyContext, args: unknown) => {
        try {
            const { decodeStageReviewRecovery, resolveRecoverySourceNodeId } = await import('../../mesh/stage-review-recovery.js');
            const request = decodeStageReviewRecovery(args);
            const denied = await ctx.requireMeshHostMutationOwner(request.meshId, undefined, 'stage review recovery');
            if (denied) return denied;
            const [{ getMesh }, { getMachineId }, { daemonIdsEquivalent, meshNodeIdMatches }, { resolveMeshHostStatus }, { getInstalledStagePipeline }] = await Promise.all([
                import('../../config/mesh-config.js'), import('../../config/config.js'), import('@adhdev/mesh-shared'),
                import('../../mesh/mesh-host-ownership.js'), import('../../mesh/stage-ports-default.js'),
            ]);
            const mesh = getMesh(request.meshId);
            const actor = ctx.deps.statusInstanceId;
            const owner = resolveMeshHostStatus(mesh, { localDaemonId: actor });
            const store = MeshRuntimeStore.getInstance();
            const parent = store.findQueueEntryById(request.meshId, request.parentTaskId);
            const sourceNodeId = resolveRecoverySourceNodeId(store, request, parent);
            const node = mesh?.nodes?.find(n => sourceNodeId ? meshNodeIdMatches({ nodeId: n.id }, sourceNodeId) : false)
                ?? (request.v === 2 ? mesh?.nodes?.find(n => n.workspace === request.expectedWorkspace) : undefined);
            const machineId = getMachineId();
            if (!mesh?.repoIdentity || !actor || owner.role !== 'host' || !owner.hostDaemonId || !daemonIdsEquivalent(owner.hostDaemonId, actor)
                || !machineId || !node?.workspace || !daemonIdsEquivalent(node.daemonId, actor)) throw new Error('authenticated_local_mesh_host_required');
            const pipeline = getInstalledStagePipeline();
            if (!pipeline) throw new Error('stage_pipeline_not_ready');
            // No automatic trigger: owner inspects the committed receipt, then uses normal queue admission once.
            return await pipeline.runtime.recoverPendingReview(request, { actor, repoIdentity: mesh.repoIdentity, machineId, nodeId: node.id, workspace: node.workspace });
        } catch (e: any) { return { success: false, error: e?.message ?? String(e) }; }
    },

    trigger_mesh_queue: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        if (!meshId) return { success: false, error: 'meshId required' };
        const ownerFailure = await ctx.requireMeshHostMutationOwner(meshId, args?.inlineMesh, 'queue trigger');
        if (ownerFailure) return ownerFailure;
        try {
            // The REAL components (S7-attached) — never `ctx.deps`: a claim through the
            // router deps had no turn ledger and dispatched without an attempt (rc.39).
            const components = ctx.components();
            const { triggerMeshQueue, tryAssignQueueTask } = await import('../../mesh/mesh-events.js');

            // Bug A fix: when preferredNodeId is provided, attempt to claim a pending
            // task for the preferred node's idle session first, before the general
            // round-robin trigger picks a different node.
            const preferredNodeId = typeof args?.preferredNodeId === 'string' ? args.preferredNodeId.trim() : '';
            if (preferredNodeId) {
                const cliInstances = ctx.deps.instanceManager.getByCategory('cli');
                // Sort: preferred node's sessions first, others after
                const sorted = [...cliInstances].sort((a, b) => {
                    const aSettings = a.getState().settings as Record<string, unknown> || {};
                    const bSettings = b.getState().settings as Record<string, unknown> || {};
                    const aNode = readStringValue(aSettings.meshNodeId, aSettings.nodeId);
                    const bNode = readStringValue(bSettings.meshNodeId, bSettings.nodeId);
                    return (aNode === preferredNodeId ? -1 : 0) - (bNode === preferredNodeId ? -1 : 0);
                });
                for (const inst of sorted) {
                    const state = inst.getState();
                    const settings = state.settings as Record<string, unknown> || {};
                    const nodeId = readStringValue(settings.meshNodeId, settings.nodeId);
                    if (!nodeId || nodeId !== preferredNodeId) continue;
                    const meshNodeFor = readStringValue(settings.meshNodeFor);
                    if (meshNodeFor !== meshId) continue;
                    const status = (readStringValue(state.status) || '').toLowerCase();
                    if (status !== 'idle') continue;
                    const sessionId = typeof state.instanceId === 'string' ? state.instanceId : '';
                    const providerType = readStringValue(state.type, settings.providerType) || '';
                    if (sessionId && providerType) {
                        tryAssignQueueTask(components, meshId, nodeId, sessionId, providerType, undefined, undefined, 'ipc_trigger_preferred_node');
                        break;
                    }
                }
            }

            const trigger = await triggerMeshQueue(components, meshId);
            // QUOTA-CLAIM SILENT STALL (c): mesh_launch_session names the session it just launched; when that
            // session's provider is under the quota reserve its claim will be refused, and the result says so.
            if (args?.launchedSession) {
                const { peekLaunchedSessionClaimBlock } = await import('../../mesh/mesh-quota-claim-notice.js');
                const claimBlocked = peekLaunchedSessionClaimBlock(components, meshId, args.launchedSession);
                if (claimBlocked) return { success: true, trigger: { ...trigger, claimBlocked } };
            }
            return { success: true, trigger };
        } catch (e: any) {
            if (isDaemonComponentsNotReady(e)) return componentsNotReadyResult(e);
            return { success: false, error: e.message };
        }
    },
};

export const meshQueueSpecs = defineCommandSpecs('med', meshQueueHandlers, {
    get_mesh_queue: { invalidates: ['daemon.metadata'] },
    stage_recover_mesh_review: { stripTransportMetadata: true },
    trigger_mesh_queue: { invalidates: ['daemon.metadata'] },
}, { meshSender: 'authenticated_peer' });
