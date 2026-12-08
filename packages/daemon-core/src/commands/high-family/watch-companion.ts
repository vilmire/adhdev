/** Owner-approved watch ingress. This is NOT a generic command proxy and never
 * gains dashboard/assistant provenance. The authenticated server binds the key,
 * owner, host and mesh; ordinary REST, IPC/MCP and P2P cannot call this spec.
 */
import { daemonIdsEquivalent } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import { COMMAND_SOURCE_ARG } from '../command-args.js';
import { stripRouterInternalArgs } from '../router-internal-args.js';
import { getMesh } from '../../config/mesh-config.js';
import { resolveMeshHostStatus } from '../../mesh/mesh-host-ownership.js';
import { MeshRuntimeStore } from '../../mesh/mesh-runtime-store.js';
import { buildOwnerDecisions } from '../../mesh/mesh-mission-decisions.js';
import { findOpenQueueAttempt } from '../../mesh/mesh-queue-attempt-guard.js';
import { isTaskDispatchInFlight } from '../../mesh/mesh-task-inflight.js';
import { answerAndDeliver } from './mission-decisions.js';
import type { HighFamilyHandler } from './types.js';

const id = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(v);
const fail = (code: string) => ({ success: false, code });
const keys = new Set(['operation', 'meshId', 'deviceId', 'requestId', 'expiresAt', 'itemId', 'expectedRevision', 'expectedMissionVersion', 'optionId', 'text', 'taskId']);

export const watchCompanion: HighFamilyHandler = async (ctx, raw) => {
    if (raw?.[COMMAND_SOURCE_ARG] !== 'watch_companion') return fail('watch_auth_required');
    const args = stripRouterInternalArgs(raw) as Record<string, unknown>;
    if (Object.keys(args).some(k => !keys.has(k) && !k.startsWith('_'))
        || ![args.meshId, args.deviceId, args.requestId].every(id)
        || typeof args.expiresAt !== 'number' || !Number.isFinite(args.expiresAt)
        || args.expiresAt <= Date.now() || args.expiresAt > Date.now() + 31_000) return fail('invalid_or_expired_request');
    const meshId = args.meshId as string;
    // A member's partial replica cannot authorize a watch write or report live counts.
    const mesh = getMesh(meshId);
    const host = resolveMeshHostStatus(mesh, { localDaemonId: ctx.deps.statusInstanceId });
    if (!mesh || host.role !== 'host' || !host.hostDaemonId || !daemonIdsEquivalent(host.hostDaemonId, ctx.deps.statusInstanceId)) return fail('mesh_host_required');
    const s = MeshRuntimeStore.getInstance();
    if (args.operation === 'status') {
        const queue = s.getQueueEntries(meshId, ['pending', 'assigned']);
        const decisions = buildOwnerDecisions(meshId).map(d => ({
            itemId: d.itemId, meshId: d.meshId, missionId: d.missionId,
            question: d.question.slice(0, 160), options: d.options.map(o => ({ id: o.id, label: o.label.slice(0, 24) })),
            allowFreeText: d.allowFreeText, revision: d.revision,
            missionVersion: s.getMission(meshId, d.missionId)?.version,
            dueAt: d.dueAt, dashboardOnly: !!d.transferId || d.question.length > 160 || d.options.some(o => o.label.length > 24),
        }));
        return {
            success: true, meshId, updatedAt: new Date().toISOString(), connected: true,
            running: queue.filter(t => t.status === 'assigned').length, waiting: decisions.length,
            decisions,
            tasks: queue.filter(t => t.status === 'pending').map(t => ({
                id: t.id, revision: t.revision ?? 0, title: t.message.split('\n')[0].slice(0, 60), notBefore: t.notBefore,
            })),
        };
    }
    if (args.operation === 'answer') {
        if (!id(args.itemId) || !Number.isInteger(args.expectedRevision) || !Number.isInteger(args.expectedMissionVersion)
            || (args.optionId !== undefined && !id(args.optionId))
            || (args.text !== undefined && (typeof args.text !== 'string' || !args.text.trim() || args.text.length > 500))
            || (!args.optionId && !args.text) || (args.optionId && args.text)) return fail('invalid_args');
        const visible = buildOwnerDecisions(meshId).find(d => d.itemId === args.itemId);
        if (visible && (visible.question.length > 160 || visible.options.some(o => o.label.length > 24))) return fail('phone_required');
        return answerAndDeliver(ctx, {
            meshId, itemId: args.itemId, expectedRevision: args.expectedRevision as number,
            expectedMissionVersion: args.expectedMissionVersion as number,
            ...(args.optionId ? { optionId: args.optionId as string } : { text: args.text as string }),
        }, { by: 'owner', via: 'watch', ingress: `watch_companion:${args.deviceId}:${args.requestId}` });
    }
    if (args.operation === 'hold') {
        if (!id(args.taskId) || !Number.isInteger(args.expectedRevision)) return fail('invalid_args');
        // The existing notBefore admission gate and revision store do the real deferral.
        // Never claim to suspend a running writer; it needs a separate quiescent handoff.
        return s.transaction(() => {
            const task = s.findQueueEntryById(meshId, args.taskId as string);
            if (!task || task.status !== 'pending' || task.stageState || task.stagePlan) return fail('pending_task_required');
            if ((task.revision ?? 0) !== args.expectedRevision) return fail('stale_revision');
            if (isTaskDispatchInFlight(meshId, task.id) || findOpenQueueAttempt(s.turnStore(), meshId, task.id)) return fail('open_attempt');
            const until = new Date(Date.now() + 15 * 60_000).toISOString();
            // A duplicate/earlier request cannot shorten an existing longer hold.
            if (!task.notBefore || Date.parse(String(task.notBefore)) < Date.parse(until)) task.notBefore = until;
            s.updateQueueEntry(task);
            const missionId = task.missionId;
            if (missionId) s.missionItems().appendEvent(meshId, missionId, 'status_changed', 'owner', {
                taskId: task.id, action: 'watch_hold', until: task.notBefore, deviceId: args.deviceId, requestId: args.requestId,
            });
            return { success: true, taskId: task.id, revision: task.revision, notBefore: task.notBefore };
        });
    }
    return fail('invalid_operation');
};

export const watchCompanionSpecs = defineCommandSpecs('high', { watch_companion: watchCompanion }, {
    watch_companion: { sources: ['watch_companion'] },
});
