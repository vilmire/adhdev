import { startNewWorkHoldLifecycle } from '../../maintenance/new-work-hold.js';
import { maintenanceHeld, readCooperativeMaintenance, withMaintenanceAdmission } from '../../maintenance/cooperative-gate.js';
/**
 * S8 startLoops — start everything that ticks, now that every subscriber is
 * attached (wiring-unification B4). Returns the loop-stage disposer; the
 * runtime assembly lives in boot/daemon-runtime.ts.
 */

import { LOG } from '../../logging/logger.js';
import { DEFAULT_CDP_DISCOVERY_INTERVAL_MS, DEFAULT_CDP_SCAN_INTERVAL_MS } from '../../runtime-defaults.js';
import { hydrateQuotaCacheFromDisk, quotaProviderEnabledFromLoader } from '../../quota/refresh.js';
import { refreshQuotaCacheOnBoot } from '../../quota/refresh-triggers.js';
import { hydrateModelCache, refreshDueModelDiscovery } from '../../models/registry.js';
import { isShellWrapperCommand, resolveWrappedCliBinary } from '../../providers/provider-loader-support.js';
import { scheduleComposerResidueSweep } from '../composer-residue-sweep.js';
import { startEventLoopMonitor } from '../event-loop-monitor.js';
import type { Disposer } from '../daemon-components.js';
import type { MeshRuntimeStage } from './types.js';
import type { ChatMessage } from '../../types.js';
// Turn scheduler (wiring-unification C4). The transcript analysis lives in
// providers/** and mesh/** may not value-import it (check:boundaries), so the
// boot layer builds the analyzer and injects it into the probe.
import {
    countTrailingToolActivityAfterFinalAssistant,
    extractFinalAssistantSummaryEvidence,
    readChatMessageTimestampMs,
} from '../../providers/chat-message-normalization.js';
import { hasNonEmptyModalButtons } from '../../commands/read-chat-presentation.js';
import {
    providerHasNativeTurnSignal,
    selectTurnTerminalMarker,
    type NativeTurnTerminalMarker,
} from '../../chat/native-turn-signal.js';
import { extractJsonObjectFromSummary } from '../../mesh/mesh-ledger.js';
import { appendMeshHandoff } from '../../seqscribe/mesh-publisher.js';
import { getMeshWithCache } from '../../mesh/mesh-queue-assignment.js';
import { startContinuousAutoFastForwardScheduler } from '../../mesh/mesh-auto-fast-forward.js';
import { claimPendingQueues, startMeshHousekeeping } from '../../mesh/mesh-housekeeping-tick.js';
import { startHostHandoffTicker } from '../../commands/high-family/mesh-host-handoff.js';
import { resolveTurnPolicy } from '../../mesh/turn-ledger/policy.js';
import { createComponentsProbeReader, type TranscriptAnalyzer, type TranscriptObservation } from '../../mesh/turn-ledger/probe.js';
import { resolveProbeLocation } from '../../mesh/turn-ledger/targets.js';
import { readLiveHeldRuntime } from '../../mesh/mesh-node-git-refresher.js';
import { workerSessionHealthFor } from '../../mesh/turn-ledger/worker-session-health.js';
import { createTurnScheduler, startTurnScheduler } from '../../mesh/turn-ledger/scheduler.js';
import { startScheduleLoop } from '../../schedules/schedule-runtime.js';
import { setScheduleHostPorts } from '../../schedules/schedule-host-ports.js';
import { notifyScheduledDigest } from '../../approval-policy/push.js';
import { summarizeStandingApprovals } from '../../approval-policy/digest.js';
import { closeInterruptedPlainAttemptsOnBoot, createRuntimeBackgroundWorkMonitor, reconcileOrphanedPlainAttemptsOnBoot, registerProbeTranscriptAnalyzer } from './mesh-runtime.js';

/**
 * Quota: hydrate the last persisted snapshots, THEN the one-shot boot refresh.
 * Deferred past boot and never awaited — a ~900ms codex app-server spawn must
 * not add to startup latency. Hydration first so a restart shows its last
 * numbers immediately; the enable gate is the same authority cli-manager
 * launches on (a provider this machine cannot run is never probed).
 */
export function scheduleQuotaBootRefresh(components: MeshRuntimeStage['components']): void {
    setImmediate(() => {
        const isQuotaProviderEnabled = quotaProviderEnabledFromLoader(components.providerLoader);
        try { hydrateQuotaCacheFromDisk(process.env, isQuotaProviderEnabled); } catch { /* fail-soft: an unusable cache is just an empty one */ }
        refreshQuotaCacheOnBoot(isQuotaProviderEnabled);
    });
}

function buildModelDiscoveryTargets(
    components: Pick<MeshRuntimeStage['components'], 'providerLoader'>,
) {
    return (components.providerLoader.getAvailableProviderInfos?.() || [])
        .filter((p: any) => p?.category === 'cli' && p?.modelDiscovery)
        .filter((p: any) => p.enabled !== false)
        .map((p: any) => ({
            type: p.type,
            modelDiscovery: p.modelDiscovery,
            // A shell-wrapped spawn (antigravity-cli: `bash -c "… exec agy"`)
            // must never hand the wrapper to discovery — that ran `bash models`
            // (2026-09-25). Detection now resolves the wrapped binary, so
            // detectedPath is the real CLI; this guard covers a stale
            // detection recorded before that fix.
            binary: resolveWrappedCliBinary(p.spawn?.command, p.binary) && isShellWrapperCommand(p.detectedPath)
                ? p.binary
                : (p.detectedPath || p.binary),
            cliVersion: components.providerLoader.getDetectedCliVersion?.(p.type) ?? null,
        }));
}

/**
 * Model discovery: same shape — hydrate, then refresh only due entries (boot,
 * TTL expired, missing cliVersion, or changed cliVersion). Reads the public
 * inventory, which carries the DETECTED path, so discovery only ever runs a
 * binary detection already resolved. Discovery can raise the list above the
 * signed manifest, never below it.
 */
export function scheduleModelDiscovery(components: MeshRuntimeStage['components']): void {
    // A self-updating CLI (e.g. antigravity-cli running its own background
    // updater during `agy models`) can replace its binary seconds AFTER boot
    // discovery finishes. When Init/version detection (`detectAllVersions` →
    // `versionArchive.record`) observes a version change later in the same
    // daemon lifetime, immediately re-run model discovery for that provider
    // without waiting for the 24h TTL.
    try {
        components.providerLoader.getVersionArchive?.()?.onVersionChange?.((type: string, version: string) => {
            try {
                const target = buildModelDiscoveryTargets(components).find((t) => t.type === type);
                if (!target || target.modelDiscovery?.kind === 'none') return;
                void refreshDueModelDiscovery([{ ...target, cliVersion: version }]).catch(() => {
                    /* background; manifest lists stand */
                });
            } catch (e: any) {
                LOG.warn('Models', `model discovery version-change hook failed for ${type}: ${e?.message || e}`);
            }
        });
    } catch { /* fail-soft */ }

    setImmediate(() => {
        try { hydrateModelCache(process.env); } catch { /* fail-soft */ }
        // Background work: a throw here is uncaught inside setImmediate and would
        // take the whole daemon down (observed 2026-09-25 on a standalone boot).
        try {
            const targets = buildModelDiscoveryTargets(components);
            void refreshDueModelDiscovery(targets).catch(() => { /* background; manifest lists stand */ });
        } catch (e: any) {
            LOG.warn('Models', `model discovery scheduling failed (manifest lists stand): ${e?.message || e}`);
        }
    });
}

// ─── turn scheduler wiring (C4) ─────────────────────────────────────────────

/** Handoff entry kind for a probe-read final summary (`mesh.<id>.handoff`, text lives only there). */
export const TURN_SUMMARY_HANDOFF_KIND = 'turn.summary';

/**
 * read_chat payload → the scalars the probe maps to evidence. Same extractors
 * the deleted PHASE-4 synth / assigned-row poll used (final assistant scoped to
 * the turn start, trailing tool count, newest bubble, parked modal, native
 * markers — present-even-as-[] means a native read happened).
 */
export const analyzeProbeTranscript: TranscriptAnalyzer = (payload, ctx) => {
    const messages = Array.isArray(payload.messages) ? payload.messages as ChatMessage[] : [];
    const turnStartedAtMs = ctx.turnStartedAtMs;
    const evidence = extractFinalAssistantSummaryEvidence(messages, undefined,
        typeof turnStartedAtMs === 'number' ? { turnStartedAtMs } : undefined);
    const finalAssistantAt = evidence.transcriptMessageAt ? Date.parse(evidence.transcriptMessageAt) : Number.NaN;
    let newestActivityAt: number | undefined;
    let newestAgentActivityAt: number | undefined;
    for (const msg of messages) {
        const ts = readChatMessageTimestampMs(msg);
        if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
        // The user's own input (the dispatched prompt, a refreshed `updatedAt` on its bubble) is
        // not the worker's progress: counting it let an unsubmitted pasted prompt keep a quiet
        // worker "active" forever (cursor-cli live 2026-11-30).
        if (msg?.role === 'user' || msg?.role === 'system') continue;
        if (newestActivityAt === undefined || ts > newestActivityAt) newestActivityAt = ts;
        if (typeof turnStartedAtMs === 'number' && ts < turnStartedAtMs) continue;
        if (newestAgentActivityAt === undefined || ts > newestAgentActivityAt) newestAgentActivityAt = ts;
    }
    const markersPresent = 'turnTerminalMarkers' in payload && Array.isArray(payload.turnTerminalMarkers);
    const nativeRead = markersPresent && providerHasNativeTurnSignal({ type: ctx.providerType });
    const marker = nativeRead && ctx.nativeBinding !== null
        ? selectTurnTerminalMarker(
            payload.turnTerminalMarkers as readonly NativeTurnTerminalMarker[],
            turnStartedAtMs,
            ctx.nativeBinding,
        )
        : null;
    if (marker && (newestAgentActivityAt === undefined || marker.receivedAt > newestAgentActivityAt)) newestAgentActivityAt = marker.receivedAt;
    const finalThisTurn = Number.isFinite(finalAssistantAt)
        && typeof turnStartedAtMs === 'number' && finalAssistantAt >= turnStartedAtMs;
    const finalSummary = finalThisTurn ? evidence.finalSummary || '' : '';
    // Self-attributing = the summary parses as a worker-result JSON object (the
    // ledger's `final_summary_json` source) — the provider emitted it for THIS turn.
    const selfAttributing = !!finalSummary && !!extractJsonObjectFromSummary(finalSummary);
    const observed = typeof payload.providerObservedStatus === 'string' && payload.providerObservedStatus.trim()
        ? payload.providerObservedStatus
        : payload.status;
    const out: TranscriptObservation = {
        ...(payload.stale === true ? { stale: true } : {}),
        ...(typeof payload.unavailableReason === 'string' ? { unavailableReason: payload.unavailableReason } : {}),
        providerObservedStatus: typeof observed === 'string' ? observed.trim().toLowerCase() : '',
        activeModal: hasNonEmptyModalButtons(payload.activeModal),
        selfAttributing,
        trailingActivity: countTrailingToolActivityAfterFinalAssistant(messages),
        nativeRead,
        ...(finalThisTurn ? { finalAssistantAt } : {}),
        ...(finalSummary ? { finalSummary } : {}),
        ...(newestActivityAt !== undefined ? { newestActivityAt } : {}),
        ...(newestAgentActivityAt !== undefined ? { newestAgentActivityAt } : {}),
        ...(marker?.providerFailure ? { nativeFailure: marker.providerFailure } : {}),
        ...(marker ? { nativeMarker: { outcome: marker.outcome, receivedAt: marker.receivedAt,
            ...(marker.startedAt !== undefined ? { startedAt: marker.startedAt } : {}),
            ...(marker.errorAt !== undefined ? { errorAt: marker.errorAt } : {}), ...(marker.turnId ? { turnId: marker.turnId } : {}) } } : {}),
    };
    return out;
};
registerProbeTranscriptAnalyzer(analyzeProbeTranscript);

/** `components` after S7: the ledger, its late-bound probe port and the notice wiring are typed fields. */
type TurnWiredComponents = MeshRuntimeStage['components'];

/** Start the one turn-lifecycle timer, the housekeeping timer and the auto-ff cadence (P-β, unchanged). */
export function startTurnLoops(components: TurnWiredComponents, env: NodeJS.ProcessEnv = process.env): void {
    const policy = resolveTurnPolicy(env);
    const ledger = components.turnLedger ?? null;
    if (ledger) {
        const selfDaemonId = ledger.selfDaemonId;
        const reader = createComponentsProbeReader(components, {
            analyzer: analyzeProbeTranscript,
            // Remote presence / status ONLY from the coordinator-held runtime (member
            // push). Nothing live held → ask the member to push (a rate-limited nudge),
            // never a per-daemon get_status_metadata read.
            readHeldSessions: (attempt, daemonId) => {
                const held = readLiveHeldRuntime(components.router?.meshNodeGitState, { meshId: attempt.meshId, nodeId: attempt.nodeId, daemonId });
                return held ? { sessions: held.runtime.sessions, observedAt: held.observedAt, ...(held.runtime.sessionsTruncated ? { truncated: true } : {}) } : null;
            },
            requestHeldPush: (attempt, daemonId, workspace) => {
                if (!attempt.meshId || !attempt.nodeId || !workspace) return;
                components.router?.meshNodeGitRefresher?.nudge({ meshId: attempt.meshId, nodeId: attempt.nodeId, daemonId, workspace });
            },
        });
        components.turnScheduler = startTurnScheduler({
            ledger,
            policy,
            bus: components.bus,
            sessionHealth: workerSessionHealthFor(components),
            // The SAME monitor the ledger's evidence gate consults (wireTurnLedger),
            // so a release decided here also stands the ledger gate down.
            backgroundWork: components.meshTurn?.backgroundWork ?? createRuntimeBackgroundWorkMonitor(components),
            probe: {
                reader,
                locate: (attempt) => resolveProbeLocation({
                    sessionRegistry: components.sessionRegistry,
                    instanceManager: components.instanceManager,
                    resolveMesh: (meshId) => getMeshWithCache(components, meshId),
                }, attempt, selfDaemonId),
                handoff: (attempt, observation) => appendMeshHandoff(attempt.meshId!, TURN_SUMMARY_HANDOFF_KIND, {
                    attemptId: attempt.attemptId,
                    generation: attempt.generation,
                    source: 'coordinator_probe',
                    text: observation.finalSummary ?? '',
                }),
            },
            claim: () => claimPendingQueues(components),
            deliverBacklog: () => components.meshTurn?.deliverBacklog(),
            log: {
                info: (m) => LOG.info('TurnScheduler', m),
                warn: (m) => LOG.warn('TurnScheduler', m),
                error: (m) => LOG.error('TurnScheduler', m),
            },
        });
        components.turnProbePort?.bind(components.turnScheduler);
        LOG.info('TurnScheduler', `Turn scheduler started (tick ${policy.tickMs}ms)`);
    } else {
        // Without a ledger nothing can reduce evidence: holds are never swept and
        // the claim net would be the only turn-side timer. Run the claim from the
        // housekeeping tick so queued work is still dispatched, and say so.
        LOG.warn('TurnScheduler', 'No turn ledger on components — turn scheduler NOT started (hold expiry, probes and republish are off); queue claim runs on the housekeeping tick');
    }
    components.meshHousekeeping = startMeshHousekeeping(components, policy.tickMs, { claim: !ledger });
    // P6 (2026-09-23 IPC-load audit): continuous auto fast-forward keeps its OWN
    // scheduler, never awaited by any tick.
    components.autoFastForwardScheduler = startContinuousAutoFastForwardScheduler(components);
}

export function stopTurnLoops(components: TurnWiredComponents): void {
    try { components.turnProbePort?.bind(null); } catch { /* noop */ }
    try { components.turnScheduler?.stop(); } catch { /* noop */ }
    try { components.meshHousekeeping?.stop(); } catch { /* noop */ }
    try { components.autoFastForwardScheduler?.stop(); } catch { /* noop */ }
}

export async function startLoops(s7: MeshRuntimeStage): Promise<Disposer> {
    const { cfg, components } = s7;
    if (maintenanceHeld()) {
        if(s7.components?.turnLedger&&!s7.components.turnScheduler)s7.components.turnScheduler=createTurnScheduler({ledger:s7.components.turnLedger});
        if (cfg.restoreHostedSessions) {
            try { await s7.cliManager.observeHeldHostedSessions('held-boot-observation'); }
            catch (e) { LOG.warn('Maintenance', `Held observation unavailable: ${String(e)}`); }
        }
        // Verification transports boot, work producers do not. Restart re-enters
        // closed until a fresh boot-bound whole-fleet release certificate arrives.
        let stopped = false, starting = false, dispose: Disposer | undefined, failedEpoch: number | undefined;
        const timer = setInterval(() => {
            try {
                if (dispose && maintenanceHeld()) { dispose(); dispose = undefined; starting = false; }
                if (stopped || starting || maintenanceHeld() || failedEpoch === readCooperativeMaintenance()?.epoch) return;
                starting = true;
                void startLoops(s7).then(d => { if (stopped) d(); else dispose = d; }).catch(e => { try { failedEpoch = readCooperativeMaintenance()?.epoch; } catch { failedEpoch = Number.NaN; } starting = false; LOG.error('Maintenance', String(e)); });
            } catch { /* Corrupt/missing enrollment stays closed. */ }
        }, 250);
        timer.unref?.();
        return () => { stopped = true; clearInterval(timer); dispose?.(); };
    }

    return withMaintenanceAdmission(async () => {
    const enrolled = readCooperativeMaintenance();
    if (enrolled) {
        if (!cfg.restoreHostedSessions) throw new Error('maintenance_restore_required');
        // Promotion failure must precede every producer and orphan/binding
        // cleanup. An incomplete inventory is never an empty successful restore.
        await s7.cliManager.restoreHostedSessions();
    }

    // Plain attempts a restart interrupted (assistant-layer design 2026-10-07,
    // appendix B item 2): close every open plain attempt the previous
    // incarnation opened BEFORE restore, so a session restored live cannot
    // fold its next turn into the stale attempt (R32). First in S8, before any
    // loop or session can emit turn evidence. No liveness needed —
    // the attempt predates this process, so this process can never see it end.
    try { closeInterruptedPlainAttemptsOnBoot(components as TurnWiredComponents); } catch (e: any) {
        LOG.warn('TurnLedger', `Interrupted-plain-attempt reconciliation failed: ${e?.message || e}`);
    }

    s7.cdpInitializer.startPeriodicScan(cfg.cdpScanIntervalMs ?? DEFAULT_CDP_SCAN_INTERVAL_MS);
    s7.cdpInitializer.startDiscovery(DEFAULT_CDP_DISCOVERY_INTERVAL_MS);
    s7.poller.start();
    s7.instanceManager.startTicking(cfg.tickIntervalMs ?? 5_000);
    // Turn lifecycle timer + mesh housekeeping + auto-ff cadence (C4). Started
    // before hosted-session restore: a restored session's `registered` edge and
    // any hold that expired while the daemon was down are both just a tick.
    const stopNewWorkHold = startNewWorkHoldLifecycle(components);
    const stopHostHandoff = startHostHandoffTicker(components);
    startTurnLoops(components as TurnWiredComponents);
    // Scheduled jobs (design 2026-11-29): daemon-level 1-minute loop, independent of the assistant runtime.
    // Digest push + standing-approval summary come from approval-policy/ (the push leg is a no-op
    // until the status layer registers its server listener, e.g. standalone has none).
    setScheduleHostPorts({
        pushDigest: (p) => notifyScheduledDigest(p),
        approvalSummary: (since) => summarizeStandingApprovals(since),
    });
    const stopSchedules = startScheduleLoop({ router: s7.router as never });

    let disposed = false;
    const restoreAbort = new AbortController();
    const afterRestore = () => {
        if (disposed || ['pending', 'failed'].includes(s7.cliManager?.hostedRestoreState)) return;
        try { reconcileOrphanedPlainAttemptsOnBoot(components as TurnWiredComponents); } catch (e: any) {
            LOG.warn('TurnLedger', `Orphaned-plain-attempt reconciliation failed: ${e?.message || e}`);
        }
        components.composerResidueSweep = scheduleComposerResidueSweep(components);
    };
    // Subscribers are attached (S7). Keep assistant admission pending while
    // recovery runs, but let the host open its command/verification transports.
    // Maintenance promotion above retains its stricter awaited barrier.
    let restoreStart: ReturnType<typeof setImmediate> | undefined;
    if (cfg.restoreHostedSessions && !enrolled) {
        restoreStart = setImmediate(() => {
            void (async () => {
                for (let attempt = 1; attempt <= 2; attempt++) {
                    if (disposed) return;
                    try {
                        await s7.cliManager.restoreHostedSessions(undefined, restoreAbort.signal);
                        break;
                    } catch (e: any) {
                        if (disposed) return;
                        LOG.warn('Init', `Hosted session restore failed (attempt ${attempt}/2): ${e?.message || e}`);
                    }
                }
                afterRestore();
            })().catch(e => LOG.warn('Init', `Background hosted recovery failed: ${String(e)}`));
        });
    } else afterRestore();

    scheduleQuotaBootRefresh(components);
    scheduleModelDiscovery(components);
    // Resume refine jobs interrupted by a previous daemon restart.
    setImmediate(() => void s7.router.resumePendingRefineJobsOnStartup());
    // Event-loop-lag heartbeat (logger installed in S1).
    components.eventLoopMonitor = startEventLoopMonitor();
    // Re-arm persisted restart_daemon_node whenIdle schedules.
    setImmediate(() => s7.router.resumeDeferredRestartsOnStartup());
    // Member side: restore the node-state push subscriptions this daemon held
    // before it restarted, so its coordinators learn the new process's state
    // (build, sessions, git) as soon as the mesh transport is up — the host's
    // noteMeshTransportReady / peer-open pushes it; the pusher's next check tick
    // covers a host that wires neither.
    setImmediate(() => { void s7.router.resumeMeshNodeStatePushOnStartup(); });
    return () => {
        if (disposed) return;
        disposed = true;
        restoreAbort.abort();
        if (restoreStart) clearImmediate(restoreStart);
        s7.poller.stop();
        try { s7.instanceManager.stopTicking(); } catch { /* noop */ }
        s7.cdpInitializer.stop();
        stopNewWorkHold();
        stopHostHandoff();
        stopSchedules();
        stopTurnLoops(components as TurnWiredComponents);
        try { s7.router.meshNodeStatePusher.stop(); } catch { /* noop */ }
        try { s7.router.localMeshNodeGitWatch.stop(); } catch { /* noop */ }
        try { components.composerResidueSweep?.stop(); } catch { /* noop */ }
        try { components.eventLoopMonitor?.stop(); } catch { /* noop */ }
    };
    });
}
