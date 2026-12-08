import { lstatSync, realpathSync } from 'fs';
import { daemonIdsEquivalent, meshNodeIdMatches } from '@adhdev/mesh-shared';
import type { AssistantProjectPorts } from '../../assistant/assistant-project-ports.js';
import {
    bootstrapFirstTaskMessageId,
    bootstrapFirstTaskPrompt,
    hasDurableBootstrapSubmittedReceipt,
} from '../../assistant/bootstrap-launch-target.js';
import { ensureCoordinator } from '../../assistant/coordinator-lifecycle.js';
import { runBootstrapGithub, type BootstrapExecution, type BootstrapTarget } from '../../assistant/project-bootstrap.js';
import { normalizeInputEnvelope } from '../../providers/contracts.js';
import { resolveConfigDir } from '../../config/config-dir.js';
import { outgoingInputDigest, readOutgoingReceipt } from '../../seqscribe/outgoing-receipt.js';

function fail(code: string, error: string = code) {
    return { success: false, code, error };
}

function verifyBootstrapTarget(ports: AssistantProjectPorts, meshId: string, target?: BootstrapTarget): boolean {
    if (!target) return true;
    if (!daemonIdsEquivalent(ports.selfDaemonId(), target.daemonId)) return false;
    const mesh = ports.listMeshes().find(m => m.id === meshId);
    const nodes = mesh?.nodes ?? [];
    const approvedNode = nodes.find(n => meshNodeIdMatches({ id: n.id }, target.nodeId));
    if (!approvedNode
        || approvedNode.workspace !== target.workspace
        || (approvedNode.daemonId && !daemonIdsEquivalent(approvedNode.daemonId, target.daemonId))
        || nodes.some(n => n.workspace !== target.workspace || (n.daemonId && !daemonIdsEquivalent(n.daemonId, target.daemonId)))) {
        return false;
    }
    const entry = lstatSync(target.workspace, { throwIfNoEntry: false });
    if (!entry?.isDirectory()) return false;
    try {
        return realpathSync(target.workspace) === target.workspace && `${entry.dev}:${entry.ino}` === target.directoryKey;
    } catch {
        return false;
    }
}

export function bootstrapProjectPorts(ports: AssistantProjectPorts): BootstrapExecution {
    return {
        github: runBootstrapGithub,
        async start(meshId, goal, requestId, checkpoint, target) {
            if (!verifyBootstrapTarget(ports, meshId, target)) {
                return fail('project_target_changed', 'The approved machine or project folder changed.');
            }
            const promptText = bootstrapFirstTaskPrompt(goal);
            const expectedInputDigest = outgoingInputDigest(normalizeInputEnvelope({ text: promptText }));
            const messageIdFor = (attempt: number) => bootstrapFirstTaskMessageId(meshId, requestId, attempt);
            const priorSessionId = checkpoint.sessionId;
            if (priorSessionId
                && hasDurableBootstrapSubmittedReceipt(resolveConfigDir(), {
                    meshId,
                    requestId,
                    sessionId: priorSessionId,
                    taskAttempt: checkpoint.taskAttempt,
                    goal,
                })) {
                ports.relay.openThread?.(meshId);
                return { success: true, coordinatorSessionId: priorSessionId, taskQueued: false };
            }
            let launchedReceipt: { sessionId: string; workspace: string; directoryKey?: string; bootstrapRequestId?: string } | undefined;
            const coordinator = await ensureCoordinator(meshId, {
                coordinators: (id) => ports.coordinators(id),
                hide: async (sessionId) => { await ports.execute('set_conversation_prefs', { sessionId, hidden: true }); },
                beforeLaunch() {
                    if (!verifyBootstrapTarget(ports, meshId, target)) {
                        return fail('project_target_changed', 'The approved machine or project folder changed.');
                    }
                    if (checkpoint.sessionId || checkpoint.launchPending) {
                        return fail('project_coordinator_unconfirmed', 'The earlier coordinator is not visible yet. Check its status before launching another.');
                    }
                    checkpoint.starting();
                },
                async launch(input) {
                    const result = await ports.execute('launch_mesh_coordinator', {
                        ...input,
                        bootstrapApprovalsOff: true,
                        bootstrapRequestId: requestId,
                        ...(target?.daemonId ? { expectedDaemonId: target.daemonId } : {}),
                        ...(target?.nodeId ? { coordinatorNodeId: target.nodeId } : {}),
                        ...(target?.workspace ? { expectedWorkspace: target.workspace } : {}),
                        ...(target?.directoryKey ? { expectedDirectoryKey: target.directoryKey } : {}),
                    });
                    if (result.success && typeof result.sessionId === 'string' && result.sessionId) {
                        launchedReceipt = {
                            sessionId: result.sessionId,
                            workspace: typeof result.workspace === 'string' ? result.workspace : '',
                            ...(typeof result.directoryKey === 'string' ? { directoryKey: result.directoryKey } : {}),
                            ...(typeof result.bootstrapRequestId === 'string' ? { bootstrapRequestId: result.bootstrapRequestId } : {}),
                        };
                    } else if (!result.success && !result.sessionId && result.code !== 'COMMAND_TIMEOUT' && !result.launchUnconfirmed) {
                        checkpoint.refused();
                    }
                    return result;
                },
            });
            if (!coordinator.ok) {
                if (priorSessionId && hasDurableBootstrapSubmittedReceipt(resolveConfigDir(), {
                    meshId,
                    requestId,
                    sessionId: priorSessionId,
                    taskAttempt: checkpoint.taskAttempt,
                    goal,
                })) {
                    ports.relay.openThread?.(meshId);
                    return { success: true, coordinatorSessionId: priorSessionId, taskQueued: false };
                }
                return fail(
                    coordinator.code,
                    coordinator.code === 'project_coordinator_unconfirmed'
                        ? coordinator.error
                        : 'The project is registered. The coordinator could not start.',
                );
            }
            const liveView = ports.coordinators(meshId).find(c => c.sessionId === coordinator.sessionId);
            const activeWorkspace = coordinator.launched ? launchedReceipt?.workspace : liveView?.workspace;
            const receiptMatches = coordinator.launched
                ? (launchedReceipt?.sessionId === coordinator.sessionId
                    && launchedReceipt.bootstrapRequestId === requestId
                    && (!target || (launchedReceipt.workspace === target.workspace
                        && launchedReceipt.directoryKey === target.directoryKey)))
                : ((checkpoint.launchPending || checkpoint.sessionId === coordinator.sessionId)
                    && liveView?.bootstrapRequestId === requestId
                    && (!target || (liveView.bootstrapDirectoryKey === target.directoryKey && meshNodeIdMatches({ id: liveView.bootstrapNodeId }, target.nodeId))));
            if (!coordinator.managedByAssistant
                || (checkpoint.sessionId && checkpoint.sessionId !== coordinator.sessionId)
                || !receiptMatches
                || (target?.workspace && activeWorkspace !== target.workspace)) {
                return fail('project_coordinator_changed', 'The project already has a different coordinator.');
            }
            if (!verifyBootstrapTarget(ports, meshId, target)) {
                return fail('project_target_changed', 'The approved machine or project folder changed.');
            }
            checkpoint.launched(coordinator.sessionId);
            const sendTask = (messageId: string) => ports.execute('send_chat', {
                targetSessionId: coordinator.sessionId,
                messageId,
                origin: 'assistant',
                policy: { mode: 'queue' },
                text: promptText,
            });
            const classifyDelivery = (sent: { success: boolean; [key: string]: unknown }, messageId: string) => {
                if (sent.receiptUnverified || sent.messageId !== messageId) return { kind: 'uncertain' as const };
                const receipt = readOutgoingReceipt(sent.outgoingReceipt);
                if (!receipt || receipt.messageId !== messageId || receipt.sessionId !== coordinator.sessionId
                    || receipt.inputDigest !== expectedInputDigest) {
                    return { kind: 'uncertain' as const };
                }
                if (sent.success && receipt.state === 'submitted' && receipt.proof === 'native_write_ack') {
                    return { kind: 'confirmed' as const, taskQueued: false };
                }
                if (sent.success && receipt.state === 'accepted' && receipt.proof === 'acceptance' && sent.queued === true) {
                    return { kind: 'queued' as const };
                }
                if (receipt.state === 'failed' && receipt.proof === 'not_written') {
                    return { kind: 'not_written' as const };
                }
                return { kind: 'uncertain' as const };
            };
            let messageId = messageIdFor(checkpoint.taskAttempt);
            let sent = await sendTask(messageId);
            let verdict = classifyDelivery(sent, messageId);
            if (verdict.kind === 'not_written' && sent.deduplicated === true) {
                messageId = messageIdFor(checkpoint.advanceTaskAttempt());
                sent = await sendTask(messageId);
                verdict = classifyDelivery(sent, messageId);
            }
            if (verdict.kind === 'queued') {
                return {
                    success: false,
                    code: 'project_task_queued',
                    taskQueued: true,
                    coordinatorSessionId: coordinator.sessionId,
                    error: 'The coordinator started and queued the first task in memory; retry once native delivery is confirmed.',
                };
            }
            if (verdict.kind !== 'confirmed') {
                const currentAttempt = messageId === messageIdFor(checkpoint.taskAttempt)
                    ? checkpoint.taskAttempt
                    : Number(messageId.split(':').pop() ?? checkpoint.taskAttempt);
                if (priorSessionId && sent.receiptUnverified !== true
                    && hasDurableBootstrapSubmittedReceipt(resolveConfigDir(), {
                        meshId,
                        requestId,
                        sessionId: priorSessionId,
                        taskAttempt: currentAttempt,
                        goal,
                    })) {
                    ports.relay.openThread?.(meshId);
                    return { success: true, coordinatorSessionId: priorSessionId, taskQueued: false };
                }
                return { success: false, code: 'project_task_unconfirmed', error: 'The coordinator started, but receipt of the first task could not be confirmed.' };
            }
            ports.relay.openThread?.(meshId);
            return { success: true, coordinatorSessionId: coordinator.sessionId, taskQueued: verdict.taskQueued };
        },
    };
}
