import { readCoordinatorMeshAssociation } from '../../session-host/coordinator-association.js';
import {
    assertTrustedBootstrapReplayTarget,
    BootstrapLaunchTargetError,
    resolveTrustedBootstrapReplayTarget,
} from '../../assistant/bootstrap-launch-target.js';
import { detectCLI } from '../../detection/cli-detector.js';
import { getAssistantRegistry } from '../../assistant/assistant-registry.js';
import { getCoordinatorForSession, registerMeshCoordinator } from '../../mesh/coordinator-registry.js';
import { parseSessionLaunchRecord } from '@adhdev/mesh-shared';
import { validateLaunchDefault } from '../../launch-defaults/validate.js';
import { createLaunchValidationPorts } from '../../launch-defaults/ports.js';
import { buildNewWorkHeldRefusal, evaluateNewWorkHold, resolveNewWorkHoldSessionMeshId } from '../../maintenance/new-work-hold.js';
/**
 * RF-ROUTER LOW family — session-host control commands.
 *
 * Extracted verbatim from DaemonCommandRouter.executeDaemonCommand. Each handler
 * reads only ctx.deps.sessionHostControl (+ cliManager for the resume/restart
 * hosted-session restore) and returns the same CommandRouterResult as before.
 * The trace/summarize helpers were `this`-free module functions in router.ts and
 * are relocated here unchanged.
 */
import type { HostedCliRuntimeDescriptor } from '../cli-manager.js';
import { recordDebugTrace } from '../../logging/debug-trace.js';
import { getSessionHostSurfaceKind, partitionSessionHostRecords } from '../../session-host/runtime-surface.js';
import type { LowFamilyContext, LowFamilyHandler } from './types.js';
import { defineCommandSpecs } from '../command-registry.js';

export function toHostedCliRuntimeDescriptor(record: any): HostedCliRuntimeDescriptor | null {
    if (!record || typeof record !== 'object') return null;
    const runtimeId = typeof record.sessionId === 'string' ? record.sessionId : '';
    const cliType = typeof record.providerType === 'string' ? record.providerType : '';
    const workspace = typeof record.workspace === 'string' ? record.workspace : '';
    if (!runtimeId || !cliType || !workspace || record.termination) return null;
    return {
        runtimeId,
        assistant: record.meta?.assistant === true ? true : undefined,
        meshCoordinatorFor: readCoordinatorMeshAssociation(record.meta?.meshCoordinatorFor),
        managedByAssistant: record.meta?.managedByAssistant === true ? true : undefined,
        bootstrapRequestId: typeof record.meta?.bootstrapRequestId === 'string' && record.meta.bootstrapRequestId.trim()
            ? String(record.meta.bootstrapRequestId).trim() : undefined,
        bootstrapDirectoryKey: typeof record.meta?.bootstrapDirectoryKey === 'string' && record.meta.bootstrapDirectoryKey.trim()
            ? String(record.meta.bootstrapDirectoryKey).trim() : undefined,
        bootstrapNodeId: typeof record.meta?.bootstrapNodeId === 'string' && record.meta.bootstrapNodeId.trim()
            ? String(record.meta.bootstrapNodeId).trim() : undefined,
        autoApproveMode: typeof record.meta?.autoApproveMode === 'string' ? record.meta.autoApproveMode : undefined,
        managedBy: typeof record.meta?.managedBy === 'string' ? record.meta.managedBy : undefined,
        runtimeKey: typeof record.runtimeKey === 'string' ? record.runtimeKey : undefined,
        displayName: typeof record.displayName === 'string' ? record.displayName : undefined,
        workspaceLabel: typeof record.workspaceLabel === 'string' ? record.workspaceLabel : undefined,
        lifecycle: typeof record.lifecycle === 'string' ? record.lifecycle as HostedCliRuntimeDescriptor['lifecycle'] : undefined,
        recoveryState: typeof record.meta?.runtimeRecoveryState === 'string'
            ? String(record.meta.runtimeRecoveryState)
            : null,
        cliType,
        workspace,
        // Restart uses the hosted spawn argv and original role intent, never newer defaults.
        launchRecord: record.meta?.launchRecord,
        cliArgs: Array.isArray(record.meta?.cliArgs) ? record.meta.cliArgs as string[] : [],
        providerSessionId: typeof record.meta?.providerSessionId === 'string'
            ? String(record.meta.providerSessionId)
            : undefined,
        // Real spawn time (PAST timestamp) of the underlying runtime — startedAt is
        // stamped on markStarted; fall back to createdAt (record creation). Threaded
        // through so an attach restores the native-history session-floor to the
        // runtime's actual birth instead of collapsing spawnedAtMs to 0 (which broke
        // the antigravity per-session birth-floor for co-located runtimes).
        startedAtMs: typeof record.startedAt === 'number' && record.startedAt > 0
            ? record.startedAt
            : (typeof record.createdAt === 'number' && record.createdAt > 0 ? record.createdAt : undefined),
    };
}

function getWriteConflictOwnerClientId(error: unknown): string | undefined {
    const message = typeof error === 'string'
        ? error
        : error instanceof Error
            ? error.message
            : '';
    const match = /^Write owned by\s+(.+)$/.exec(message.trim());
    return match?.[1]?.trim() || undefined;
}

function summarizeSessionHostRecord(result: unknown): Record<string, unknown> {
    if (!result || typeof result !== 'object') return {};
    const record = result as Record<string, any>;
    return {
        runtimeKey: typeof record.runtimeKey === 'string' ? record.runtimeKey : undefined,
        lifecycle: typeof record.lifecycle === 'string' ? record.lifecycle : undefined,
        surfaceKind: getSessionHostSurfaceKind(record as any),
        attachedClientCount: Array.isArray(record.attachedClients) ? record.attachedClients.length : undefined,
        hasWriteOwner: !!record.writeOwner,
        writeOwnerClientId: typeof record.writeOwner?.clientId === 'string' ? record.writeOwner.clientId : undefined,
    };
}

function summarizeSessionHostRecords(result: unknown): Record<string, unknown> {
    const records = Array.isArray(result) ? result : [];
    const groups = partitionSessionHostRecords(records as any[]);
    return {
        sessionCount: records.length,
        liveRuntimeCount: groups.liveRuntimes.length,
        recoverySnapshotCount: groups.recoverySnapshots.length,
        inactiveRecordCount: groups.inactiveRecords.length,
    };
}

function summarizeSessionHostDiagnostics(result: unknown): Record<string, unknown> {
    const diagnostics = result && typeof result === 'object' ? result as Record<string, any> : {};
    const sessions = Array.isArray(diagnostics.sessions) ? diagnostics.sessions : [];
    return {
        runtimeCount: typeof diagnostics.runtimeCount === 'number' ? diagnostics.runtimeCount : undefined,
        ...summarizeSessionHostRecords(sessions),
    };
}

function summarizeSessionHostPruneResult(result: unknown): Record<string, unknown> {
    const value = result && typeof result === 'object' ? result as Record<string, any> : {};
    return {
        duplicateGroupCount: typeof value.duplicateGroupCount === 'number' ? value.duplicateGroupCount : undefined,
        prunedCount: Array.isArray(value.prunedSessionIds) ? value.prunedSessionIds.length : undefined,
        keptCount: Array.isArray(value.keptSessionIds) ? value.keptSessionIds.length : undefined,
    };
}

async function traceSessionHostAction<T>(
    action: string,
    args: any,
    run: () => Promise<T>,
    summarizeResult?: (result: T) => Record<string, unknown>,
): Promise<T> {
    const interactionId = typeof args?._interactionId === 'string' ? args._interactionId : undefined;
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : undefined;
    const requestedPayload: Record<string, unknown> = { action };
    if (sessionId) requestedPayload.sessionId = sessionId;
    if (typeof args?.clientId === 'string') requestedPayload.clientId = args.clientId;
    if (typeof args?.signal === 'string') requestedPayload.signal = args.signal;
    if (typeof args?.providerType === 'string') requestedPayload.providerType = args.providerType;
    if (typeof args?.workspace === 'string') requestedPayload.workspace = args.workspace;
    if (typeof args?.dryRun === 'boolean') requestedPayload.dryRun = args.dryRun;

    recordDebugTrace({
        interactionId,
        category: 'session_host',
        stage: 'action_requested',
        level: 'info',
        sessionId,
        payload: requestedPayload,
    });

    try {
        const result = await run();
        recordDebugTrace({
            interactionId,
            category: 'session_host',
            stage: 'action_result',
            level: 'info',
            sessionId,
            payload: {
                ...requestedPayload,
                success: true,
                ...(summarizeResult ? summarizeResult(result) : {}),
            },
        });
        return result;
    } catch (error: any) {
        recordDebugTrace({
            interactionId,
            category: 'session_host',
            stage: 'action_failed',
            level: 'error',
            sessionId,
            payload: {
                ...requestedPayload,
                error: error?.message || String(error),
                failureKind: getWriteConflictOwnerClientId(error) ? 'write_conflict' : 'request_failed',
                conflictOwnerClientId: getWriteConflictOwnerClientId(error),
            },
        });
        throw error;
    }
}

/** Restart replays the session host's own argv/env/record, never machine defaults.
 * CLI restart shares this path for hosted roles so private HOME/MCP bindings survive. */
export async function restartHostedSession(deps: LowFamilyContext['deps'], args: any) {
    const holdEval = evaluateNewWorkHold({ meshId: resolveNewWorkHoldSessionMeshId(args, deps.instanceManager) });
    if (holdEval.held) {
        return buildNewWorkHeldRefusal(holdEval.hold, { command: 'session_host_restart_session', surface: 'router_command' });
    }
    if (!deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
    const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
    if (!sessionId) return { success: false, error: 'sessionId required' };
    const current = deps.sessionHostControl.listSessions
        ? (await deps.sessionHostControl.listSessions()).find(item => item.sessionId === sessionId) : undefined;
    if (!current) return { success: false, code: 'restart_selection_unavailable', error: 'Hosted launch record unavailable; restart refused.' };
    const launch = parseSessionLaunchRecord(current.meta?.launchRecord);
    const settings = deps.instanceManager?.getInstance(sessionId)?.getState().settings;
    const assistant = launch?.roleLaunch?.role === 'assistant' || launch?.launchedBy === 'assistant'
        || settings?.assistant === true || current.meta?.assistant === true || getAssistantRegistry().read()?.sessionId === sessionId;
    const coordinator = launch?.roleLaunch?.role === 'coordinator' || !!settings?.meshCoordinatorFor
        || !!current.meta?.meshCoordinatorFor || !!getCoordinatorForSession(sessionId);
    if ((assistant || coordinator) && !launch) return { success: false, code: 'restart_selection_unavailable',
        error: 'The role session has no recorded launch selection; restart refused.' };
    if (launch && (assistant || coordinator)) {
        const selection = launch.roleLaunch?.selection ?? { provider: launch.providerType,
            ...(launch.model.requested ? { model: launch.model.requested } : {}),
            ...(launch.thinkingLevel.requested ? { thinkingLevel: launch.thinkingLevel.requested } : {}) };
        const detected = await detectCLI(selection.provider, deps.providerLoader);
        if (!detected) return { success: false, code: 'restart_selection_unavailable',
            error: `Recorded provider '${selection.provider}' is not installed; restart refused.` };
        const valid = validateLaunchDefault(assistant ? 'assistant' : 'coordinator', selection,
            createLaunchValidationPorts({ deps }, undefined, detected.version));
        if (!valid.ok) return { success: false, code: 'restart_selection_unavailable',
            error: `Recorded provider '${launch.providerType}' cannot restart: ${valid.issue.reason}` };
    }
    const savedCoordinator = getCoordinatorForSession(sessionId);
    const owner = (deps.cliManager as { deps?: { getHostedBindingOwner?: () => { namespace?: string; clientId?: string } } })?.deps?.getHostedBindingOwner?.();
    const replayEvidence = {
        sessionId,
        workspace: current.workspace,
        expectedWorkspaceIdentity: (current as { expectedWorkspaceIdentity?: string }).expectedWorkspaceIdentity,
        meta: current.meta,
        settings,
        coordinatorEntry: savedCoordinator,
        namespace: owner?.namespace,
        localDaemonId: deps.statusInstanceId,
    };
    const revalidateBootstrapReplay = () => assertTrustedBootstrapReplayTarget(replayEvidence);
    let isBootstrapSession = false;
    try {
        isBootstrapSession = resolveTrustedBootstrapReplayTarget(replayEvidence) !== null;
        revalidateBootstrapReplay();
    } catch (error) {
        if (error instanceof BootstrapLaunchTargetError) {
            return { success: false, code: error.code, error: error.message };
        }
        throw error;
    }
    let record: any;
    try {
        record = await traceSessionHostAction('session_host_restart_session', args, async () => {
            let nextRecord: any;
            if (isBootstrapSession
                && typeof deps.sessionHostControl!.stopSession === 'function'
                && typeof deps.sessionHostControl!.resumeSession === 'function') {
                // Two-phase bootstrap restart: wait for the old PTY to exit, then revalidate
                // the live mesh/node/directory binding right before writing resume_session
                // (after any reconnect) so binding changes during shutdown cannot spawn a new PTY.
                if (['running', 'starting', 'stopping'].includes(current.lifecycle)) {
                    let latest = await deps.sessionHostControl!.stopSession(sessionId, { waitForExit: true, reason: 'restart' });
                    if (latest
                        && ['running', 'starting', 'stopping'].includes(latest.lifecycle)
                        && typeof deps.sessionHostControl!.listSessions === 'function') {
                        const deadline = Date.now() + 5_000;
                        while (Date.now() < deadline && latest && ['running', 'starting', 'stopping'].includes(latest.lifecycle)) {
                            await new Promise((resolve) => setTimeout(resolve, 25));
                            latest = (await deps.sessionHostControl!.listSessions()).find(item => item.sessionId === sessionId);
                        }
                    }
                    if (latest && ['running', 'starting', 'stopping'].includes(latest.lifecycle)) {
                        throw new BootstrapLaunchTargetError('project_coordinator_changed', 'Previous bootstrap coordinator did not exit in time; respawn refused.');
                    }
                }
                revalidateBootstrapReplay();
                nextRecord = await deps.sessionHostControl!.resumeSession(sessionId, { beforeWrite: revalidateBootstrapReplay });
            } else {
                revalidateBootstrapReplay();
                nextRecord = isBootstrapSession
                    ? await deps.sessionHostControl!.restartSession(sessionId, { beforeWrite: revalidateBootstrapReplay })
                    : await deps.sessionHostControl!.restartSession(sessionId);
            }
            const hosted = toHostedCliRuntimeDescriptor(nextRecord);
            if (hosted) {
                // Drop the stopped predecessor's binding first, or restore skips the record and the
                // predecessor's auto-clean erases the key (live 2026-11-08). Termination unregisters a
                // coordinator synchronously, so its entry is put back before the restore re-attaches it.
                deps.cliManager.releaseForHostedRestart?.(sessionId);
                if (savedCoordinator) registerMeshCoordinator(savedCoordinator);
                await deps.cliManager.restoreHostedSessions([hosted]);
            }
            return nextRecord;
        }, (result) => ({
            ...summarizeSessionHostRecord(result),
            restoredHostedSession: !!toHostedCliRuntimeDescriptor(result),
        }));
    } catch (error) {
        if (error instanceof BootstrapLaunchTargetError) {
            return { success: false, code: error.code, error: error.message };
        }
        throw error;
    }
    // Never report success for a restart that left nothing attached.
    if (deps.cliManager.isSessionAttached && !deps.cliManager.isSessionAttached(sessionId)) {
        return { success: false, code: 'restart_rebind_failed', error: `Session ${sessionId} restarted in the session host but did not re-attach here.`, record };
    }
    return { success: true, record };
}

export const sessionHostHandlers: Record<string, LowFamilyHandler> = {
    session_host_get_diagnostics: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const diagnostics = await traceSessionHostAction('session_host_get_diagnostics', args, () => ctx.deps.sessionHostControl!.getDiagnostics({
            includeSessions: args?.includeSessions !== false,
            limit: Number(args?.limit) || undefined,
        }), (result) => ({
            includeSessions: args?.includeSessions !== false,
            limit: Number(args?.limit) || undefined,
            ...summarizeSessionHostDiagnostics(result),
        }));
        return { success: true, diagnostics };
    },

    session_host_list_sessions: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessions = await traceSessionHostAction('session_host_list_sessions', args, () => ctx.deps.sessionHostControl!.listSessions(), (records) => summarizeSessionHostRecords(records));
        return { success: true, sessions };
    },

    session_host_stop_session: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        if (!sessionId) return { success: false, error: 'sessionId required' };
        const record = await traceSessionHostAction('session_host_stop_session', args, () => ctx.deps.sessionHostControl!.stopSession(sessionId), (result) => summarizeSessionHostRecord(result));
        return { success: true, record };
    },

    session_host_resume_session: async (ctx: LowFamilyContext, args: any) => {
        const holdEval = evaluateNewWorkHold({ meshId: resolveNewWorkHoldSessionMeshId(args, ctx.deps.instanceManager) });
        if (holdEval.held) {
            return buildNewWorkHeldRefusal(holdEval.hold, { command: 'session_host_resume_session', surface: 'router_command' });
        }
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        if (!sessionId) return { success: false, error: 'sessionId required' };
        const current = ctx.deps.sessionHostControl.listSessions
            ? (await ctx.deps.sessionHostControl.listSessions()).find(item => item.sessionId === sessionId) : undefined;
        const owner = (ctx.deps.cliManager as { deps?: { getHostedBindingOwner?: () => { namespace?: string; clientId?: string } } })?.deps?.getHostedBindingOwner?.();
        const settings = ctx.deps.instanceManager?.getInstance(sessionId)?.getState().settings;
        const replayEvidence = {
            sessionId,
            workspace: current?.workspace,
            expectedWorkspaceIdentity: (current as { expectedWorkspaceIdentity?: string } | undefined)?.expectedWorkspaceIdentity,
            meta: current?.meta,
            settings,
            coordinatorEntry: getCoordinatorForSession(sessionId),
            namespace: owner?.namespace,
            localDaemonId: ctx.deps.statusInstanceId,
        };
        const revalidateBootstrapReplay = () => assertTrustedBootstrapReplayTarget(replayEvidence);
        let isBootstrapSession = false;
        try {
            isBootstrapSession = resolveTrustedBootstrapReplayTarget(replayEvidence) !== null;
            revalidateBootstrapReplay();
        } catch (error) {
            if (error instanceof BootstrapLaunchTargetError) {
                return { success: false, code: error.code, error: error.message };
            }
            throw error;
        }
        let record: any;
        try {
            record = await traceSessionHostAction('session_host_resume_session', args, async () => {
                revalidateBootstrapReplay();
                const nextRecord = isBootstrapSession
                    ? await ctx.deps.sessionHostControl!.resumeSession(sessionId, { beforeWrite: revalidateBootstrapReplay })
                    : await ctx.deps.sessionHostControl!.resumeSession(sessionId);
                const hosted = toHostedCliRuntimeDescriptor(nextRecord);
                if (hosted) {
                    await ctx.deps.cliManager.restoreHostedSessions([hosted]);
                }
                return nextRecord;
            }, (result) => ({
                ...summarizeSessionHostRecord(result),
                restoredHostedSession: !!toHostedCliRuntimeDescriptor(result),
            }));
        } catch (error) {
            if (error instanceof BootstrapLaunchTargetError) {
                return { success: false, code: error.code, error: error.message };
            }
            throw error;
        }
        return { success: true, record };
    },

    session_host_restart_session: (ctx, args) => restartHostedSession(ctx.deps, args),

    session_host_send_signal: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        const signal = typeof args?.signal === 'string' ? args.signal : '';
        if (!sessionId) return { success: false, error: 'sessionId required' };
        if (!signal) return { success: false, error: 'signal required' };
        const record = await traceSessionHostAction('session_host_send_signal', args, () => ctx.deps.sessionHostControl!.sendSignal(sessionId, signal), (result) => summarizeSessionHostRecord(result));
        return { success: true, record };
    },

    session_host_force_detach_client: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        const clientId = typeof args?.clientId === 'string' ? args.clientId : '';
        if (!sessionId) return { success: false, error: 'sessionId required' };
        if (!clientId) return { success: false, error: 'clientId required' };
        const record = await traceSessionHostAction('session_host_force_detach_client', args, () => ctx.deps.sessionHostControl!.forceDetachClient(sessionId, clientId), (result) => summarizeSessionHostRecord(result));
        return { success: true, record };
    },

    session_host_prune_duplicate_sessions: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const result = await traceSessionHostAction('session_host_prune_duplicate_sessions', args, () => ctx.deps.sessionHostControl!.pruneDuplicateSessions({
            providerType: typeof args?.providerType === 'string' ? args.providerType : undefined,
            workspace: typeof args?.workspace === 'string' ? args.workspace : undefined,
            dryRun: args?.dryRun === true,
        }), (value) => summarizeSessionHostPruneResult(value));
        return { success: true, result };
    },

    session_host_acquire_write: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        const clientId = typeof args?.clientId === 'string' ? args.clientId : '';
        const ownerType = args?.ownerType === 'agent' ? 'agent' : 'user';
        if (!sessionId) return { success: false, error: 'sessionId required' };
        if (!clientId) return { success: false, error: 'clientId required' };
        const record = await traceSessionHostAction('session_host_acquire_write', args, () => ctx.deps.sessionHostControl!.acquireWrite({
            sessionId,
            clientId,
            ownerType,
            force: args?.force !== false,
        }), (result) => ({
            ...summarizeSessionHostRecord(result),
            ownerType,
        }));
        return { success: true, record };
    },

    session_host_release_write: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        const clientId = typeof args?.clientId === 'string' ? args.clientId : '';
        if (!sessionId) return { success: false, error: 'sessionId required' };
        if (!clientId) return { success: false, error: 'clientId required' };
        const record = await traceSessionHostAction('session_host_release_write', args, () => ctx.deps.sessionHostControl!.releaseWrite({
            sessionId,
            clientId,
        }), (result) => summarizeSessionHostRecord(result));
        return { success: true, record };
    },

    /**
     * `get_runtime_snapshot`: a PTY snapshot for a CLI session, over the
     * session-host control plane. Moved off cloud's `cloud-command-transports.ts`
     * P2P-only special case (wiring-unification B residue cleanup, deliverable
     * 7) onto the shared command registry — `sources: ['p2p']` below preserves
     * the original "never relayed by the server" property.
     */
    get_runtime_snapshot: async (ctx: LowFamilyContext, args: any) => {
        if (!ctx.deps.sessionHostControl) return { success: false, error: 'Session host control unavailable' };
        const sessionId = typeof args?.sessionId === 'string' ? args.sessionId : '';
        if (!sessionId) return { success: false, error: 'sessionId is required' };
        if (typeof ctx.deps.sessionHostControl.getSnapshot !== 'function') {
            return { success: false, error: 'Runtime snapshot unavailable', code: 'CLI_RUNTIME_UNAVAILABLE' };
        }
        const sinceSeq = typeof args?.sinceSeq === 'number' ? args.sinceSeq : undefined;
        const result = await traceSessionHostAction('get_runtime_snapshot', args, () => ctx.deps.sessionHostControl!.getSnapshot!(sessionId, sinceSeq), (value) => ({
            hasResult: !!value,
            truncated: value?.truncated,
        }));
        if (!result) return { success: false, error: 'Runtime snapshot unavailable' };
        return { success: true, result };
    },
};

export const sessionHostSpecs = defineCommandSpecs('low', sessionHostHandlers, {
    session_host_restart_session: { blockedDuringMandatoryUpdate: true },
    get_runtime_snapshot: { sources: ['p2p'] },
}, { meshSender: 'authenticated_peer' });
