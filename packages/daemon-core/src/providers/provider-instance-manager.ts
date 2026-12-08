/**
 * ProviderInstanceManager — lifecycle management for all ProviderInstances
 *
 * Role:
 * 1. Instance create/delete
 * 2. Tick engine (periodic onTick calls)
 * 3. Collect overall state
 * 4. Event collection and propagation
 */

import type { ProviderInstance, ProviderState, ProviderEvent, InstanceContext, HotChatSessionState } from './provider-instance.js';
import type { ProviderCategory } from './contracts.js';
import { LOG } from '../logging/logger.js';
import type { SessionLifecycleBus } from '../sessions/lifecycle-bus.js';
import type { SessionEventPort } from '../sessions/session-port.js';
import type { TurnEvidencePort } from './turn-evidence-port.js';
import type { SilentTurnHandler, SilentTurnTarget } from '../sessions/silent-turn-recovery.js';

function projectHotChatSessionStatesFromProviderState(state: ProviderState): HotChatSessionState[] {
    const project = (item: ProviderState): HotChatSessionState => ({
        id: item.instanceId,
        status: item.activeChat?.status || item.status,
        unread: (item as any).unread,
        inboxBucket: (item as any).inboxBucket,
        lastMessageAt: (item as any).lastMessageAt ?? (item.activeChat as any)?.lastMessageAt,
        runtimeLifecycle: item.runtime?.lifecycle ?? null,
        runtimeSurfaceKind: item.runtime?.surfaceKind,
        runtimeRestoredFromStorage: item.runtime?.restoredFromStorage === true,
        runtimeRecoveryState: item.runtime?.recoveryState ?? null,
    });

    if (state.category === 'ide') {
        return [project(state), ...state.extensions.map(project)];
    }
    return [project(state)];
}

/**
 * Mid-turn / booting statuses (top-level or activeChat). Anything else — idle, stopped,
 * error — is not a live worker actively holding a task. Shared by both mesh stamp guards
 * (DOUBLE-DISPATCH cross-instance, SESSION-BUSY same-instance).
 */
const LIVE_WORKING_STATUSES: ReadonlySet<string> = new Set(['generating', 'waiting_approval', 'waiting_choice', 'starting', 'streaming', 'working', 'no_progress', 'long_generating']);

/** The working status an instance state reports (top-level or activeChat), or '' when it is not working. */
export function liveWorkingStatus(state: ProviderState): string {
    const status = (typeof state.status === 'string' ? state.status : '').toLowerCase();
    if (LIVE_WORKING_STATUSES.has(status)) return status;
    const chatStatus = (typeof state.activeChat?.status === 'string' ? state.activeChat.status : '').toLowerCase();
    return LIVE_WORKING_STATUSES.has(chatStatus) ? chatStatus : '';
}

export class ProviderInstanceManager {
    private instances = new Map<string, ProviderInstance>();
    private tickTimer: NodeJS.Timeout | null = null;
    private silentTurnHandler: SilentTurnHandler | null = null;
    private tickInterval = 5_000; // default 5seconds
    private bus: SessionLifecycleBus | null = null;
    private sessionEventPort: SessionEventPort | null = null;
    private turnEvidencePort: TurnEvidencePort | null = null;

 // ─── Instance manage ──────────────────────────────

 /**
 * Instance add and initialize
 */
    async addInstance(
        id: string,
        instance: ProviderInstance,
        context: InstanceContext,
        options?: {
            publishAfterInit?: boolean;
            beforePublish?: () => Promise<void> | void;
            onPublish?: () => void;
            onCleanupBeforeDispose?: () => void;
            abortSignal?: AbortSignal;
        },
    ): Promise<void> {
        const deferPublish = Boolean(options?.publishAfterInit || options?.beforePublish);
        let published = !deferPublish;
        let aborted = false;
        let disposed = false;
        const isLive = () => published && !aborted && !disposed;
        const cleanupProvisionalInstance = () => {
            aborted = true;
            if (disposed || published) return;
            disposed = true;
            try { options?.onCleanupBeforeDispose?.(); } catch { /* noop */ }
            try { instance.dispose(); } catch { /* noop */ }
        };
        const abortSignal = deferPublish ? options?.abortSignal : undefined;
        let onAbort: (() => void) | undefined;
        if (deferPublish && abortSignal) {
            if (abortSignal.aborted) {
                cleanupProvisionalInstance();
                throw abortSignal.reason ?? new Error('Aborted');
            }
            onAbort = () => cleanupProvisionalInstance();
            abortSignal.addEventListener('abort', onAbort, { once: true });
        }
        const detachAbortListener = () => {
            if (abortSignal && onAbort) {
                abortSignal.removeEventListener('abort', onAbort);
                onAbort = undefined;
            }
        };
        if (!deferPublish) {
            if (this.instances.has(id)) {
                LOG.warn('InstanceMgr', `[InstanceManager] Instance ${id} already exists, disposing old one`);
                this.instances.get(id)!.dispose();
            }
            this.instances.set(id, instance);
        }
        const resolveLifecyclePort = () => this.sessionEventPort ?? context.lifecycle ?? null;
        const resolveTurnEvidencePort = () => this.turnEvidencePort ?? context.turnEvidence ?? null;
        const lifecyclePort: SessionEventPort | undefined = deferPublish
            ? ((this.sessionEventPort || context.lifecycle) ? {
                status: (sessionId, prev, next, cause, providerType) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.status(sessionId, prev, next, cause, providerType);
                },
                modal: (sessionId, modal) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.modal(sessionId, modal);
                },
                prompt: (sessionId, prompt, transport) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.prompt(sessionId, prompt, transport);
                },
                signal: (sessionId, detail) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.signal(sessionId, detail);
                },
                providerEvent: (sessionId, event) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.providerEvent(sessionId, event);
                },
                exited: (sessionId, termination, runtimeSettings) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.exited(sessionId, termination, runtimeSettings);
                },
                launchRecord: (sessionId) => {
                    if (!isLive()) return undefined;
                    return resolveLifecyclePort()?.launchRecord?.(sessionId);
                },
                observeLaunchModel: (sessionId, value, observedAt, opts) => {
                    if (!isLive()) return;
                    resolveLifecyclePort()?.observeLaunchModel?.(sessionId, value, observedAt, opts);
                },
            } : undefined)
            : (this.sessionEventPort ?? context.lifecycle);
        const turnEvidencePort: TurnEvidencePort | undefined = deferPublish
            ? ((this.turnEvidencePort || context.turnEvidence) ? {
                observe: (evidence, opts) => {
                    if (!isLive()) return;
                    resolveTurnEvidencePort()?.observe(evidence, opts);
                },
                confirmConsumption: (sessionId, sinceMs, opts) => {
                    if (!isLive()) return Promise.resolve('unknown');
                    const confirm = resolveTurnEvidencePort()?.confirmConsumption;
                    return confirm ? confirm(sessionId, sinceMs, opts) : Promise.resolve('unknown');
                },
            } : undefined)
            : (this.turnEvidencePort ?? context.turnEvidence);
        try {
            await instance.init({
                ...context,
                ...(lifecyclePort ? { lifecycle: lifecyclePort } : {}),
                ...(turnEvidencePort ? { turnEvidence: turnEvidencePort } : {}),
                emitProviderEvent: (event) => {
                    if (!isLive()) return;
                    this.emitProviderEvent(instance.type, id, event);
                },
            });
            if (deferPublish && (aborted || abortSignal?.aborted)) {
                throw abortSignal?.reason ?? new Error('Aborted');
            }
            if (options?.beforePublish) {
                await options.beforePublish();
            }
            if (deferPublish && (aborted || abortSignal?.aborted)) {
                throw abortSignal?.reason ?? new Error('Aborted');
            }
            if (deferPublish) {
                detachAbortListener();
                options?.onPublish?.();
            }
        } catch (error) {
            detachAbortListener();
            if (deferPublish) {
                cleanupProvisionalInstance();
            }
            throw error;
        }
        if (deferPublish) {
            if (this.instances.has(id)) {
                LOG.warn('InstanceMgr', `[InstanceManager] Instance ${id} already exists, disposing old one`);
                this.instances.get(id)!.dispose();
            }
            this.instances.set(id, instance);
            published = true;
        }
    }

 /**
 * Instance remove
 */
    removeInstance(id: string): void {
        const instance = this.instances.get(id);
        if (instance) {
            instance.dispose();
            this.instances.delete(id);
        }
    }

    removeByCategory(
        category: ProviderCategory,
        options: { dispose?: boolean } = {},
    ): number {
        const dispose = options.dispose !== false;
        let removed = 0;
        for (const [id, instance] of this.instances) {
            if (instance.category !== category) continue;
            if (dispose) {
                try {
                    instance.dispose();
                } catch {
                    // noop
                }
            }
            this.instances.delete(id);
            removed += 1;
        }
        return removed;
    }

 /**
 * Import by Instance ID
 */
    getInstance(id: string): ProviderInstance | undefined {
        return this.instances.get(id);
    }

 /**
 * Per-category Instance list
 */
    getByCategory(category: ProviderCategory): ProviderInstance[] {
        return [...this.instances.values()].filter(i => i.category === category);
    }

 /**
 * All Instance count
 */
    get size(): number {
        return this.instances.size;
    }

 /**
 * All Instance IDs (for iteration without exposing the private Map)
 */
    listInstanceIds(): string[] {
        return [...this.instances.keys()];
    }

 // ─── State collect ────────────────────────────────

 /**
 * all Instance's current status collect. Provider events do not ride this
 * drain any more: every instance delivers them through its lifecycle port at
 * push time (wiring-unification B5).
 */
    collectAllStates(): ProviderState[] {
        const states: ProviderState[] = [];
        for (const [id, instance] of this.instances) {
            try {
                const state = instance.getState();
                // Phase E: the registry-owned launch record rides the state (CLI only).
                if (state.category === 'cli') {
                    const launch = this.sessionEventPort?.launchRecord?.(state.instanceId);
                    if (launch) state.launch = launch;
                }
                states.push(state);
            } catch (e) {
                LOG.warn('InstanceMgr', `[InstanceManager] Failed to collect state from ${id}: ${(e as Error).message}`);
            }
        }
        return states;
    }

    collectHotChatSessionStates(): HotChatSessionState[] {
        const sessions: HotChatSessionState[] = [];
        for (const [id, instance] of this.instances) {
            try {
                const projected = instance.getHotChatSessionState?.();
                if (Array.isArray(projected)) {
                    sessions.push(...projected.filter((session): session is HotChatSessionState => !!session?.id));
                    continue;
                }
                if (projected?.id) {
                    sessions.push(projected);
                    continue;
                }

                // Fallback for provider types that have not implemented the cheap
                // projection yet. CLI implements getHotChatSessionState() because
                // its full getState() may run rich transcript parsing.
                const state = instance.getState();
                sessions.push(...projectHotChatSessionStatesFromProviderState(state));
            } catch (e) {
                LOG.warn('InstanceMgr', `[InstanceManager] Failed to collect hot chat metadata from ${id}: ${(e as Error).message}`);
            }
        }
        return sessions;
    }

 /**
 * Per-category status collect
 */
    collectStatesByCategory(category: ProviderCategory): ProviderState[] {
        return this.collectAllStates().filter(s => s.category === category);
    }

 // ─── Tick engine ─────────────────────────────────

 /**
 * Start tick — periodically call all Instance.onTick() call
 */
    /** SILENT-TURN-WATCH: the daemon-level actor for verdicts from `instance.checkSilentTurn` (set at S5 command-plane boot). */
    setSilentTurnHandler(handler: SilentTurnHandler | null): void {
        this.silentTurnHandler = handler;
    }

    startTicking(intervalMs?: number): void {
        if (this.tickTimer) return;
        this.tickInterval = intervalMs || this.tickInterval;

        this.tickTimer = setInterval(async () => {
            const now = Date.now();
            for (const [id, instance] of this.instances) {
                // MESH-STALL-WATCH (feature 1: STALL detection): a status-agnostic
                // watchdog for coordinator-spawned mesh worker sessions, driven by
                // THIS existing 5s tick (no separate timer). Cheap (reads the
                // adapter's raw-output clock only) and a no-op for non-mesh /
                // non-CLI instances, so it runs before the per-instance onTick.
                try {
                    instance.checkMeshWorkerStall?.(now);
                } catch (e) {
                    LOG.warn('InstanceMgr', `[InstanceManager] Mesh stall check failed for ${id}: ${(e as Error).message}`);
                }
                try {
                    const verdict = instance.checkSilentTurn?.(now);
                    if (verdict && this.silentTurnHandler) {
                        void this.silentTurnHandler(instance as unknown as SilentTurnTarget, verdict).catch((e: Error) => {
                            LOG.warn('InstanceMgr', `[InstanceManager] Silent-turn recovery failed for ${id}: ${e?.message ?? e}`);
                        });
                    }
                } catch (e) {
                    LOG.warn('InstanceMgr', `[InstanceManager] Silent-turn check failed for ${id}: ${(e as Error).message}`);
                }
                try {
                    await instance.onTick();
                } catch (e) {
                    LOG.warn('InstanceMgr', `[InstanceManager] Tick failed for ${id}: ${(e as Error).message}`);
                }
            }
        }, this.tickInterval);
    }

 /**
 * Stop tick
 */
    stopTicking(): void {
        if (this.tickTimer) {
            clearInterval(this.tickTimer);
            this.tickTimer = null;
        }
    }

 // ─── event ────────────────────────────────────

    /**
     * Forward every provider event to the lifecycle bus as the transitional
     * `provider_event` (wiring-unification B1). Pass null to detach.
     */
    attachBus(bus: SessionLifecycleBus | null): void {
        this.bus = bus;
    }

    /**
     * Port injected as `InstanceContext.lifecycle` into instances added from now
     * on, and handed to already-live instances through their optional setter.
     */
    setSessionEventPort(port: SessionEventPort | null): void {
        this.sessionEventPort = port;
        for (const [id, instance] of this.instances) {
            try {
                instance.setSessionEventPort?.(port);
            } catch (e) {
                LOG.warn('InstanceMgr', `[InstanceManager] setSessionEventPort failed for ${id}: ${(e as Error)?.message ?? e}`);
            }
        }
    }

    /**
     * Port injected as `InstanceContext.turnEvidence` into instances added from
     * now on, and handed to already-live instances through their optional
     * setter (wiring-unification C5, mirrors `setSessionEventPort`).
     */
    setTurnEvidencePort(port: TurnEvidencePort | null): void {
        this.turnEvidencePort = port;
        for (const [id, instance] of this.instances) {
            try {
                instance.setTurnEvidencePort?.(port);
            } catch (e) {
                LOG.warn('InstanceMgr', `[InstanceManager] setTurnEvidencePort failed for ${id}: ${(e as Error)?.message ?? e}`);
            }
        }
    }

    /**
     * Publish one enriched provider event on the bus (the transitional
     * `provider_event`). Every consumer is a bus subscriber since B5 — the
     * status-event emitter, mesh forwarding, quota refresh, dev SSE — each
     * isolated in its own try/catch by the bus itself.
     */
    private dispatchProviderEvent(payload: ProviderEvent & { providerType: string }): void {
        if (!this.bus) return;
        const sessionId = typeof payload.targetSessionId === 'string' && payload.targetSessionId
            ? payload.targetSessionId
            : String(payload.instanceId ?? '');
        this.bus.emit({ kind: 'provider_event', sessionId, at: Date.now(), event: payload });
    }

    emitProviderEvent(providerType: string, instanceId: string, event: ProviderEvent): void {
        const payload = {
            ...event,
            providerType,
            instanceId: typeof event.instanceId === 'string' && event.instanceId.trim()
                ? event.instanceId
                : instanceId,
            targetSessionId: typeof event.targetSessionId === 'string' && event.targetSessionId.trim()
                ? event.targetSessionId
                : instanceId,
        } as ProviderEvent & { providerType: string };
        this.dispatchProviderEvent(payload);
    }

 /**
 * Forward event to specific Instance
 */
    sendEvent(id: string, event: string, data?: any): void {
        this.instances.get(id)?.onEvent(event, data);
    }

 /**
 * Broadcast event to all Instances
 */
    broadcast(event: string, data?: any): void {
        for (const instance of this.instances.values()) {
            instance.onEvent(event, data);
        }
    }

 /**
  * Update settings for all instances of a given provider type.
  * Called when user changes settings from dashboard.
  */
    updateInstanceSettings(providerType: string, settings: Record<string, any>): number {
        let updated = 0;
        for (const instance of this.instances.values()) {
            if (instance.type === providerType && typeof instance.updateSettings === 'function') {
                instance.updateSettings(settings);
                updated++;
            }
        }
        return updated;
    }

    /** Stamp a mesh assignment on a single instance (used by mesh_send_task
     *  --direct so the worker's completion event has a coordinator routing
     *  marker in state.settings). Returns `{ stamped: true }` when the stamp was
     *  applied, or `{ stamped: false, reason }` when it was refused — the instance
     *  was missing / has no attach method, or the DOUBLE-DISPATCH idempotence guard
     *  fired (the same task is already running on another live session here).
     *
     *  DUP-CLAIM-REBIND: when the guard fires, the id of the live session that already
     *  holds the task is returned as `holderSessionId`. The coordinator needs it to
     *  REBIND its turn-ledger attempt onto the real worker instead of cancelling the
     *  attempt — the guard already resolved that instance, so surfacing it here keeps
     *  the caller from having to parse it back out of an error string. */
    attachMeshAssignmentToInstance(instanceId: string, assignment: { meshId: string; nodeId?: string; taskId?: string; dispatchNonce?: number; attemptId?: string; attemptGeneration?: number; coordinatorDaemonId?: string; coordinatorSessionId?: string }): { stamped: boolean; reason?: string; holderSessionId?: string; currentTaskId?: string; currentAttemptId?: string } {
        const inst = this.instances.get(instanceId);
        if (!inst || typeof inst.attachMeshAssignment !== 'function') {
            LOG.warn('MeshDispatch', `attachMeshAssignment skipped: instance ${instanceId} ${inst ? 'has no attach method' : 'not found'}`);
            return { stamped: false, reason: inst ? 'instance_has_no_attach_method' : 'instance_not_found' };
        }
        // DOUBLE-DISPATCH stamp idempotence guard (defense in depth): refuse to stamp this
        // (meshId, taskId) onto a SECOND instance when a DIFFERENT, still-live and actively
        // working instance already holds the exact same task. Two sessions carrying one taskId
        // double-execute the work (the auto-launch race RCA: a delayed claim by the original
        // session plus the new session's post-boot claim sequentially stamp the same task —
        // the atomic claim only blocks SIMULTANEOUS claims). A stale/dead/idle prior holder is
        // NOT a conflict — a legitimate re-dispatch after a dispatch failure must still stamp.
        if (assignment.taskId) {
            const conflict = this.findLiveWorkingTaskHolder(assignment.meshId, assignment.taskId, instanceId);
            if (conflict) {
                LOG.warn('MeshDispatch', `attachMeshAssignment refused: task ${assignment.taskId} (mesh ${assignment.meshId}) is already being worked by live session ${conflict} — skipping duplicate stamp on ${instanceId}`);
                return { stamped: false, reason: 'task_already_stamped_on_live_instance', holderSessionId: conflict };
            }
        }
        // SESSION-BUSY stamp guard (preview rc.37): refuse to stamp a DIFFERENT task onto
        // THIS instance while it is still working the task it is stamped with. The stamp is
        // the worker's only record of which task/attempt its turn evidence and reports
        // belong to; overwriting it mid-turn made the running task's reports name the new
        // task (and the new body queued behind the running turn, executing as turn 2). The
        // same task (redelivery / nonce bump) and an idle / stopped instance keep today's
        // behaviour — only "busy AND a different task" is refused, before anything is
        // written, so the caller can fail the dispatch instead of delivering it.
        if (assignment.taskId) {
            const busy = this.readBusyWithOtherTask(inst, assignment.taskId);
            if (busy) {
                LOG.warn('MeshDispatch', `attachMeshAssignment refused on ${instanceId}: session is busy (${busy.status}) with task ${busy.currentTaskId} attempt ${busy.currentAttemptId || '?'} — not stamping incoming task ${assignment.taskId} attempt ${assignment.attemptId || '?'}`);
                return {
                    stamped: false,
                    reason: 'session_busy_with_task',
                    currentTaskId: busy.currentTaskId,
                    ...(busy.currentAttemptId ? { currentAttemptId: busy.currentAttemptId } : {}),
                };
            }
        }
        inst.attachMeshAssignment(assignment);
        LOG.info('MeshDispatch', `stamped mesh assignment on ${instanceId}: mesh=${assignment.meshId} node=${assignment.nodeId || ''} task=${assignment.taskId || ''} attempt=${assignment.attemptId || '?'}${typeof assignment.attemptGeneration === 'number' ? `/g${assignment.attemptGeneration}` : ''} coordinator=${assignment.coordinatorDaemonId || ''}`);
        return { stamped: true };
    }

    /**
     * DOUBLE-DISPATCH support: the id of another LIVE, actively-working instance that already
     * holds (meshId, taskId), or null. "Live working" = stamped with this exact mesh+task AND
     * currently mid-turn / booting toward it (generating / waiting on approval-or-choice /
     * starting) — NOT idle, stopped, or errored. A stale/dead/idle holder is deliberately
     * ignored so a legitimate re-dispatch (e.g. after a dispatch failure) is never blocked.
     * The instance being stamped (excludeInstanceId) is skipped so re-stamping the same
     * session stays idempotent. O(n) over instances — the count is small.
     */
    private findLiveWorkingTaskHolder(meshId: string, taskId: string, excludeInstanceId: string): string | null {
        for (const [id, inst] of this.instances) {
            if (id === excludeInstanceId) continue;
            let state: ProviderState;
            try {
                state = inst.getState();
            } catch {
                continue;
            }
            const settings = (state.settings as Record<string, unknown>) || {};
            if (settings.meshNodeFor !== meshId) continue;
            if (settings.meshActiveTaskId !== taskId) continue;
            if (liveWorkingStatus(state)) return id;
        }
        return null;
    }

    /**
     * SESSION-BUSY support: when `inst` is stamped with a task OTHER than `incomingTaskId`
     * and is still working it (the same mid-turn / booting status set the DOUBLE-DISPATCH
     * guard uses — one busy definition for both stamp guards), the task + attempt it is
     * working. Null when the instance is free to take the new stamp: no current task, the
     * same task, or not working (idle / stopped / error — a stale stamp left by a missed
     * detach must not wedge the session forever).
     */
    private readBusyWithOtherTask(inst: ProviderInstance, incomingTaskId: string): { currentTaskId: string; currentAttemptId?: string; status: string } | null {
        let state: ProviderState;
        try {
            state = inst.getState();
        } catch {
            return null;
        }
        const settings = (state.settings as Record<string, unknown>) || {};
        const currentTaskId = typeof settings.meshActiveTaskId === 'string' ? settings.meshActiveTaskId.trim() : '';
        if (!currentTaskId || currentTaskId === incomingTaskId.trim()) return null;
        const status = liveWorkingStatus(state);
        if (!status) return null;
        const currentAttemptId = typeof settings.meshActiveAttemptId === 'string' && settings.meshActiveAttemptId.trim()
            ? settings.meshActiveAttemptId.trim()
            : undefined;
        return { currentTaskId, ...(currentAttemptId ? { currentAttemptId } : {}), status };
    }

    /** Clear a mesh assignment after the dispatched task reaches a terminal
     *  state (generating_completed / stopped / failed). */
    detachMeshAssignmentFromInstance(instanceId: string): boolean {
        const inst = this.instances.get(instanceId);
        if (!inst || typeof inst.detachMeshAssignment !== 'function') return false;
        inst.detachMeshAssignment();
        return true;
    }

    refreshProviderDefinitions(resolveProvider: (providerType: string) => unknown): number {
        let refreshed = 0;
        for (const instance of this.instances.values()) {
            if (typeof instance.refreshProviderDefinition !== 'function') continue;
            const provider = resolveProvider(instance.type);
            if (!provider || typeof provider !== 'object') continue;
            instance.refreshProviderDefinition(provider as any);
            refreshed += 1;
        }
        return refreshed;
    }

 // ─── cleanup ──────────────────────────────────────

 /**
 * All terminate
 */
    disposeAll(): void {
        this.stopTicking();
        for (const instance of this.instances.values()) {
            try { instance.dispose(); } catch { }
        }
        this.instances.clear();
    }
}
