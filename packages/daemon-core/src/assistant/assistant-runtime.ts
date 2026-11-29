import { captureFailureReason } from './capture-failure.js';
import { coordinatorReplyReadable, latestCoordinatorReference, remoteCoordinatorReference } from './relay-transcript-reference.js';
import { localAttemptReport } from '../commands/high-family/assistant.js';
import { TerminalWatchStore } from './terminal-watch.js';
import { TerminalWatchDelivery } from './terminal-watch-runtime.js';
/**
 * Boot wiring of the assistant layer (design docs/design/2026-10-07-assistant-layer.md
 * §4.3 "수신", §4.5, §4.8). Built by S7 (`boot/stages/mesh-runtime.ts`) next to
 * the other mesh bus subscribers; disposed in reverse order on shutdown.
 *
 * Inactive until an assistant exists: wiring only installs the project hooks.
 * `activate()` — at boot when `assistant.json` has an entry, on
 * `launch_assistant`, or on the first `project_send` / MCP-only pull — then
 * subscribes the registry and the relay to the bus and starts the 1-min relay
 * tick and the 24 h curator (both unref'd). A daemon whose owner never uses
 * the assistant carries no subscriber and no timer.
 *
 * Every port is an adapter over an existing function: the coordinator mark on
 * the live instance (`meshCoordinatorFor`), the read_chat projection (in-process
 * router call) for the relay body, `buildMeshStatusLineForNotification`, queue
 * stats + active missions, and the daemon's one send funnel
 * (`cliManager.input`, origin `assistant`, always `queue` for daemon inputs).
 * Nothing here judges turn completion — it only consumes `turn{committed}`.
 *
 * Remote-hosted projects (owner decision 2026-10-08): when the daemon has a
 * mesh transport, a second timer (`REMOTE_POLL_MS`) polls the host of every
 * open remote thread (assistant-remote-relay.ts) — the host's ledger commits
 * those coordinator turns, so they never reach this bus.
 */

import { isCarryOverMissionRecord, SESSION_STATUS_CLASS } from '@adhdev/mesh-shared';
import type { DaemonComponents } from '../boot/daemon-components.js';
import { isHostMoveFencedError } from '../mesh/host-handoff/write-fence.js';
import { LOG } from '../logging/logger.js';
import { collectCoordinatorReplies } from './assistant-relay-audit.js';
import { isAdapterEvidenceRef, verifiedNativeReportParts } from './attempt-report-recovery.js';
import { listCoordinatorsForMesh } from '../mesh/coordinator-registry.js';
import { createSessionControlRuntime, disposeSessionControlRuntime } from './session-control-runtime.js';
import { MeshRuntimeStore } from '../mesh/mesh-runtime-store.js';
import { ArtifactStore } from '../artifacts/index.js';
import { getMeshQueueStats } from '../mesh/mesh-work-queue.js';
import { getMeshMissions } from '../mesh/mesh-missions.js';
import { buildMeshStatusLineForNotification } from '../mesh/mesh-notification-status-line.js';
import { getAssistantRegistry, subscribeAssistantRegistry, type AssistantRegistry } from './assistant-registry.js';
import { InMemoryAssistantRelayStore, type AssistantRelayStore } from './assistant-relay-store.js';
import { AssistantMetricsStore, SqliteAssistantRelayStore } from './assistant-relay-sqlite-store.js';
import { MemoryArchive } from './memory/memory-archive.js';
import { MemoryNoticeCollector } from './memory/memory-notice.js';
import { DecisionPromoter, type DecisionPromotionPorts } from './memory/decision-promotion.js';
import { subscribeDecisionAnswered } from '../mesh/mesh-mission-decision-answer-notifier.js';
import { ASSISTANT_RELAY_BUS_KINDS, AssistantRelay, type AssistantPulledEvent, type AssistantRelayPorts, type MeshWorkCounts } from './assistant-relay.js';
import { getAssistantServices } from './assistant-services.js';
import { projectSlugs } from './assistant-projects.js';
import { setAssistantMemberMeshSource } from './member-meshes.js';
import { compactTranscriptTail } from './project-views.js';
import { AssistantCurator, startAssistantCuratorTimer } from './skills/skill-curator.js';
import { liveAssistantQuotaPort, resolveQuotaPoolModel, assistantReviewReserveMinPercent, type AssistantQuotaPort } from './assistant-quota.js';
import { DEFAULT_QUOTA_RESERVE } from '../quota/quota-reserve.js';
import { buildPreviousSessionNote, type PreviousSessionMessage } from './assistant-relay-format.js';
import { AssistantDigestScheduler } from './assistant-digest-scheduler.js';
import { collectMissionGitDigest, formatMissionGitDigestSection } from './mission-git-digest.js';
import { DecisionNudge, DecisionWatch, decisionSourcesFromPorts, formatDecisionDigestSection } from './decision-nudge.js';
import { AssistantReviewScheduler } from './assistant-review-scheduler.js';
import { ProcedureSignalStore } from './procedure-signal-store.js';
import { ensureStarterSkills } from './skills/starter-skills.js';
import { settleProposal } from '../commands/high-family/assistant-skill-verbs.js';
import { setAssistantHumanInputSink } from './assistant-human-input.js';
import { getAssistantProjectPorts, setAssistantRelayHooks, type AssistantProjectPorts } from './assistant-project-ports.js';
import { AssistantRemoteRelayPoller, REMOTE_POLL_MS, isSelfHealableRevocationReason } from './assistant-remote-relay.js';
import { rebuildFollowerWakeRateLimitFromStore } from '../commands/high-family/assistant-remote.js';
import { setCoordinatorMcpOwnerNotifier } from '../mesh/coordinator-mcp-watch.js';

export const ASSISTANT_RELAY_TICK_MS = 60_000;
const METRICS_PRUNE_EVERY_MS = 60 * 60_000;

export type AssistantActivationReason = 'registry' | 'launch' | 'project_send' | 'pull';

export interface AssistantRuntime {
    readonly registry: AssistantRegistry;
    readonly relay: AssistantRelay;
    readonly store: AssistantRelayStore;
    readonly metrics: AssistantMetricsStore | null;
    /** Idle review turn trigger (§4.10.7), evaluated on the relay tick. */
    readonly review: AssistantReviewScheduler;
    /** Remote-hosted project result path (polls hosts of open remote threads). */
    readonly remotePoller: AssistantRemoteRelayPoller;
    /** Delivery of the `assistant_summary` / `assistant_message` scheduled-job templates (called by the schedule loop). */
    readonly digest: AssistantDigestScheduler;
    isActive(): boolean;
    activate(reason: AssistantActivationReason): void;
    /** MCP-only pull: activates, then claims queued relays/signals. */
    pull(callerSessionId: string | null): Promise<Array<AssistantPulledEvent & { project?: string }>>;
    /** The bound assistant session when its instance is live on this daemon. */
    liveSessionId(): string | null;
    /**
     * `ReviewTriggerInput.quotaRemainingPct` for the bound assistant's CLI
     * (null when there is no assistant or no usable quota reading).
     */
    reviewQuotaRemainingPct(now?: number): number | null;
    dispose(): void;
}

type InstanceLike = { getState?: () => any; isModalParked?: () => boolean };

/** Ready status class (the relay's delivery gate and the review's idle gate). */
function instanceReady(inst: InstanceLike | null): boolean {
    if (!inst) return false;
    if (typeof inst.isModalParked === 'function' && inst.isModalParked()) return false;
    const status = str(inst.getState?.()?.status).toLowerCase();
    return (SESSION_STATUS_CLASS as Record<string, string>)[status] === 'ready';
}

function instanceModalOpen(inst: InstanceLike | null): boolean {
    if (!inst) return false;
    if (typeof inst.isModalParked === 'function' && inst.isModalParked()) return true;
    const state = inst.getState?.();
    const status = str(state?.status).toLowerCase();
    return (SESSION_STATUS_CLASS as Record<string, string>)[status] === 'blocked' || !!state?.activeChat?.activeModal;
}

function str(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

export interface AssistantRuntimeOptions {
    registry?: AssistantRegistry;
    store?: AssistantRelayStore;
    metrics?: AssistantMetricsStore | null;
    /** Recurring-procedure signals (defaults to the mesh runtime DB's tables when `store` is not injected). */
    signals?: ProcedureSignalStore | null;
    tickMs?: number;
    /** Quota reading for the review-turn gate; defaults to the daemon's live quota cache. */
    quota?: AssistantQuotaPort;
    /** Remote-hosted project poll cadence (default `REMOTE_POLL_MS`). */
    remotePollMs?: number;
    /**
     * Memory archive tier. Unset: opened over `mesh-runtime.db` when the runtime
     * opens its own stores (production); tests that inject a relay `store` get
     * none unless they pass one. `null` = none.
     */
    memoryArchive?: MemoryArchive | null;
    /** Reads a decision item for preference promotion; defaults to the mission item store. */
    decisionItems?: DecisionPromotionPorts['readItem'];
}

type RuntimeComponents = Pick<DaemonComponents, 'instanceManager' | 'router' | 'cliManager' | 'bus'>
    & Partial<Pick<DaemonComponents, 'dispatchMeshCommand' | 'getMeshPeerConnectionStatus' | 'statusInstanceId'>>;

let current: AssistantRuntime | null = null;

/** The wired runtime (null before S7 or after shutdown). */
export function getAssistantRuntime(): AssistantRuntime | null {
    return current;
}

function openStores(): { store: AssistantRelayStore; metrics: AssistantMetricsStore | null; signals: ProcedureSignalStore | null } {
    try {
        const db = MeshRuntimeStore.getInstance().db;
        return { store: new SqliteAssistantRelayStore(db), metrics: new AssistantMetricsStore(db), signals: new ProcedureSignalStore(db) };
    } catch (e) {
        LOG.warn('Assistant', `relay store unavailable, using in-memory rows (no restart backlog): ${(e as Error)?.message ?? e}`);
        return { store: new InMemoryAssistantRelayStore(), metrics: null, signals: null };
    }
}

/** Live instance lookup (best-effort). */
function instanceOf(components: Pick<DaemonComponents, 'instanceManager'>, sessionId: string): InstanceLike | null {
    try {
        return (components.instanceManager.getInstance(sessionId) as unknown as InstanceLike) ?? null;
    } catch {
        return null;
    }
}

export function buildAssistantRelayPorts(
    components: Pick<DaemonComponents, 'instanceManager' | 'router' | 'cliManager' | 'bus'>,
    deps: {
        registry: AssistantRegistry; store: AssistantRelayStore; metrics: AssistantMetricsStore | null; sawCaller: () => boolean;
        onReviewDelivered?: (sessionId: string, messageId: string, at: number) => void;
        onInputsSubmitted?: (sessionId: string, messageIds: readonly string[], at: number) => void;
    },
): AssistantRelayPorts {
    const { registry, store, metrics } = deps;
    const svc = getAssistantServices();
    const projectPorts = () => getAssistantProjectPorts({ components: () => components as DaemonComponents, selfDaemonId: str((components as any).statusInstanceId),
        execute: (cmd, args) => components.router.execute(cmd, args, 'ipc', { inProcess: true }),
        transport: { dispatch: (components as any).dispatchMeshCommand, peerStatus: (components as any).getMeshPeerConnectionStatus } });
    return {
        subscribe: (handler) => components.bus.on(ASSISTANT_RELAY_BUS_KINDS, handler, { name: 'assistant.relay' }),
        coordinatorMeshOf: (sessionId) => str(instanceOf(components, sessionId)?.getState?.()?.settings?.meshCoordinatorFor) || null,
        projectSlug: (meshId) => projectSlugs(svc.listMeshes()).get(meshId)
            ?? registry.listFollowedRemoteProjects().find((e) => e.meshId === meshId && e.state === 'followed')?.slug
            ?? null,
        rehydrateAttemptReport: async (meshId, sessionId, attemptId) => {
            const ports = await projectPorts();
            const mesh = ports.listMeshes().find(m => m.id === meshId);
            if (mesh && ports.isHostedHere(mesh)) {
                const report = await localAttemptReport(ports, meshId, sessionId, attemptId);
                return {
                    body: report.body,
                    completeness: report.completeness === 'final_native' ? 'final_native' as const
                        : report.completeness === 'final_adapter' ? 'final_adapter' as const : 'envelope_unverified' as const,
                    source: report.source,
                    ...(report.reason ? { reason: captureFailureReason(report.reason) } : {}),
                    ...(report.parts ? { parts: report.parts } : {}),
                };
            }
            const followed = !mesh
                ? (ports.followedRemoteProjects?.() ?? registry.listFollowedRemoteProjects()).find((e) => e.meshId === meshId && e.state === 'followed')
                : undefined;
            const target = mesh ? ports.remoteHost(mesh) : (followed && ports.followedRemoteHost ? ports.followedRemoteHost(followed) : null);
            if (!target || !target.reachable) return { body: null, completeness: 'envelope_unverified', reason: 'remote_unreachable' };
            const out = await ports.callHost(target, 'report', { coordinatorSessionId: sessionId, attemptId });
            if (!out.ok) return { body: null, completeness: 'envelope_unverified', reason: 'remote_unreachable' };
            const result = out.result.result as { body?: unknown; completeness?: unknown; source?: unknown; reason?: unknown; parts?: unknown; provenance?: {
                version?: unknown; attemptId?: unknown; coordinatorSessionId?: unknown; generation?: unknown; evidenceRef?: unknown;
            } } | undefined;
            if (result && (result.body === null || result.body === undefined)) return {
                body: null, completeness: 'envelope_unverified', reason: captureFailureReason(result.reason),
            };
            const proof = result?.provenance;
            // v1 rows are the rc16 truncated capture. A host that omits completeness
            // is unverified too. Neither is treated as an exact native window.
            const versionOk = proof?.version === 2 || proof?.version === 1;
            if (typeof result?.body !== 'string' || !versionOk || proof?.attemptId !== attemptId
                || proof?.coordinatorSessionId !== sessionId || !Number.isSafeInteger(proof?.generation) || Number(proof?.generation) < 0
                || typeof proof?.evidenceRef !== 'string' || proof.evidenceRef.length === 0 || proof.evidenceRef.length > 2048) return { body: null, completeness: 'envelope_unverified', reason: 'remote_provenance_unverified' };
            const nativeParts = proof?.version === 2 && result.completeness === 'final_native'
                ? verifiedNativeReportParts(result.body, result.parts, proof.evidenceRef, Number(proof.generation)) : null;
            const adapterVerified = !nativeParts && proof?.version === 2 && result.completeness === 'final_adapter'
                && isAdapterEvidenceRef(proof.evidenceRef, result.body, Number(proof.generation));
            const completeness = nativeParts ? 'final_native' as const : adapterVerified ? 'final_adapter' as const : 'envelope_unverified' as const;
            const parts = nativeParts ? nativeParts.map(({ at, chars }) => ({ at, chars }))
                : adapterVerified && Array.isArray(result.parts) ? result.parts as Array<{ at: number; chars: number }> : undefined;
            return { body: result.body, completeness, ...(result.reason ? { reason: captureFailureReason(result.reason) } : {}), ...(typeof result.source === 'string' ? { source: result.source } : {}), ...(parts ? { parts } : {}) };
        },
        auditCoordinatorReplies: async (sinceMs) => {
            const ports = await projectPorts();
            const coordinatorSessions = ports.listMeshes().filter(mesh => ports.isHostedHere(mesh)).flatMap(mesh =>
                listCoordinatorsForMesh(mesh.id).filter(c => ports.coordinatorSessionAuthorized?.(mesh.id, c.sessionId) !== false));
            // The relay owns the failure fence. Converting rejection to [] here
            // would incorrectly advance its successful-audit watermark.
            return collectCoordinatorReplies({
                db: MeshRuntimeStore.getInstance().db, sinceMs, now: Date.now(), coordinatorSessions,
                isAuthorized: (meshId, sessionId) => !!meshId && ports.listMeshes().some(m => m.id === meshId && ports.isHostedHere(m))
                    && ports.coordinatorSessionAuthorized?.(meshId, sessionId) !== false,
                execute: (cmd, args) => components.router.execute(cmd, args, 'ipc', { inProcess: true }),
            });
        },
        canReadCoordinatorReply: async (reply) => {
            if (!reply.messageId) return false;
            const ports = await projectPorts();
            if (!reply.meshId || ports.coordinatorSessionAuthorized?.(reply.meshId, reply.sessionId) === false
                || !ports.listMeshes().some(mesh => mesh.id === reply.meshId && ports.isHostedHere(mesh))) return false;
            return coordinatorReplyReadable(ports.execute, reply);
        },
        readCoordinatorReference: async (meshId, sessionId) => {
            const ports = await projectPorts();
            const mesh = ports.listMeshes().find(mesh => mesh.id === meshId);
            if (mesh && ports.isHostedHere(mesh)) {
                if (ports.coordinatorSessionAuthorized?.(meshId, sessionId) === false) return null;
                return latestCoordinatorReference(ports.execute, sessionId);
            }
            const followed = !mesh
                ? (ports.followedRemoteProjects?.() ?? registry.listFollowedRemoteProjects()).find((e) => e.meshId === meshId && e.state === 'followed')
                : undefined;
            const host = mesh ? ports.remoteHost(mesh) : (followed && ports.followedRemoteHost ? ports.followedRemoteHost(followed) : null);
            if (!host || !host.reachable) return null;
            const out = await ports.callHost(host, 'read', { tail: 10 });
            if (!out.ok) return null;
            const result = out.result.result as { coordinatorSessionId?: unknown; messages?: unknown } | undefined;
            // The relay already knows this session from the host's committed
            // attempt. A remote payload cannot substitute a different session.
            if (result?.coordinatorSessionId !== sessionId || !Array.isArray(result.messages)) return null;
            return remoteCoordinatorReference(result.messages, sessionId);
        },
        onRelayGap: (_klass, at) => metrics?.bump('relay_gaps', '', at),
        readCoordinatorTail: async (sessionId) => {
            const chat = await components.router.execute('read_chat', { targetSessionId: sessionId, limit: 40 }, 'ipc', { inProcess: true });
            if (!chat?.success) return null;
            // Bypass compactTranscriptTail's 4,000 char limit by passing Infinity,
            // so compactRelayBody can properly apply its 4,096 char limit + explicit warning.
            const messages = (compactTranscriptTail(chat, 20, Infinity).messages as Array<{ role: string; text: string }>) ?? [];
            for (let i = messages.length - 1; i >= 0; i--) if (messages[i]!.role === 'assistant') return messages[i]!.text;
            return null;
        },
        meshStatusLine: (meshId) => buildMeshStatusLineForNotification(meshId),
        newArtifacts: (meshId, sinceMs, limit) => {
            // Workers on other machines index their artifacts on this host, so the
            // local store covers the whole project.
            const fresh = new ArtifactStore(MeshRuntimeStore.getInstance().db).listByMesh(meshId, { limit: 200 })
                .filter(r => typeof r.createdAt === 'number' && r.createdAt > sinceMs)
                .sort((a, b) => a.createdAt - b.createdAt);
            const shown = fresh.slice(-limit);
            return {
                artifacts: shown.map(r => ({ artifactId: r.artifactId, name: r.relPath.split('/').pop() || r.relPath, title: r.title ?? null, createdAt: r.createdAt })),
                more: fresh.length - shown.length,
            };
        },
        meshWork: (meshId): MeshWorkCounts | null => {
            try {
                const q = getMeshQueueStats(meshId);
                return { activeMissions: getMeshMissions(meshId, ['active']).filter(m => !isCarryOverMissionRecord(m)).length, pending: q.pending, assigned: q.assigned };
            } catch {
                return null;
            }
        },
        hasAssistant: () => registry.read() !== null || deps.sawCaller(),
        assistantSessionId: () => registry.read()?.sessionId ?? null,
        isAssistantReady: (sessionId) => instanceReady(instanceOf(components, sessionId)),
        isParked: (sessionId, messageId) => components.cliManager.input.isParked(sessionId, messageId),
        submit: (sessionId, input) => components.cliManager.input.submit({
            messageId: input.messageId,
            sessionId,
            input: { parts: [{ type: 'text', text: input.text }], textFallback: input.text },
            origin: 'assistant',
            policy: input.policy,
            createdAt: Date.now(),
        }),
        inputLog: svc.inputLog,
        store,
        onRelayDelivered: (meshIds, at) => {
            registry.markFirstRelay(at);
            for (const m of meshIds) metrics?.bump('relays', m, at);
        },
        ...(deps.onReviewDelivered ? { onReviewDelivered: deps.onReviewDelivered } : {}),
        ...(deps.onInputsSubmitted ? { onInputsSubmitted: deps.onInputsSubmitted } : {}),
    };
}

/**
 * S7: build the runtime. Installs the project hooks immediately; the bus
 * subscribers and timers start on `activate()` (now, when `assistant.json`
 * already has an entry).
 */
export function wireAssistantRuntime(
    components: RuntimeComponents,
    opts: AssistantRuntimeOptions = {},
): AssistantRuntime {
    const registry = opts.registry ?? getAssistantRegistry();
    const opened = opts.store ? { store: opts.store, metrics: opts.metrics ?? null, signals: opts.signals ?? null } : openStores();
    const { store, metrics, signals } = opened;
    rebuildFollowerWakeRateLimitFromStore();
    let sawCaller = false;
    let mcpRecipient: string | null = null;
    let review: AssistantReviewScheduler | null = null;
    let terminalWatchStore: TerminalWatchStore | null = null;
    const relay = new AssistantRelay(buildAssistantRelayPorts(components, {
        registry, store, metrics, sawCaller: () => sawCaller,
        onReviewDelivered: (sid, messageId, at) => review?.onDelivered(sid, messageId, at),
        onInputsSubmitted: (sid, ids, at) => {
            for (const id of ids) {
                const match = /^assistant-terminal:([a-f0-9]{64}):(.+)$/.exec(id);
                if (!match) continue;
                const intent = terminalWatchStore?.intent(match[1]!, match[2]!);
                if (intent?.recipient_session_id === sid) terminalWatchStore?.acknowledge(match[1]!, match[2]!, at);
            }
        },
    }));
    const quota = opts.quota ?? liveAssistantQuotaPort;
    const liveSessionId = (): string | null => {
        const sid = registry.read()?.sessionId ?? null;
        return sid && instanceOf(components, sid) ? sid : null;
    };
    const reviewQuotaRemainingPct = (now: number): number | null => {
        const cliType = registry.read()?.cliType;
        if (!cliType) return null;
        // Pool-aware quota (antigravity): judge by the pool of the model the
        // live session actually runs; unknown model → worst-of-all (fail closed).
        const sid = registry.read()?.sessionId;
        let model: string | undefined;
        try { model = sid ? resolveQuotaPoolModel(instanceOf(components, sid)?.getState?.()) : undefined; } catch { /* unknown */ }
        return quota.remainingPct(cliType, now, model);
    };
    const reviewReserveMinPercent = (): number => {
        const cliType = registry.read()?.cliType;
        if (!cliType) return DEFAULT_QUOTA_RESERVE.assistantReviewMinPercent;
        const sid = registry.read()?.sessionId;
        let model: string | undefined;
        try { model = sid ? resolveQuotaPoolModel(instanceOf(components, sid)?.getState?.()) : undefined; } catch { /* unknown */ }
        return assistantReviewReserveMinPercent(cliType, model);
    };
    review = new AssistantReviewScheduler({
        liveSessionId,
        isReady: (sid) => instanceReady(instanceOf(components, sid)),
        modalOpen: (sid) => instanceModalOpen(instanceOf(components, sid)),
        idleSince: (sid) => {
            const t = registry.read()?.lastTurnState;
            return t && t.sessionId === sid && t.state === 'idle' ? t.at : null;
        },
        reviewTurnSetting: () => registry.read()?.reviewTurn ?? null,
        reviewAts: () => registry.read()?.reviewAts ?? [],
        quotaRemainingPct: reviewQuotaRemainingPct,
        reserveMinPercent: () => reviewReserveMinPercent(),
        inputLog: getAssistantServices().inputLog,
        relayBusy: () => relay.hasPendingInput(),
        isQueued: (messageId) => relay.isQueued(messageId),
        enqueue: (input) => relay.enqueueInput(input),
        recordDelivered: (at) => {
            registry.recordReview(at);
            metrics?.bump('review_turns', '', at);
        },
        reviewCandidates: (now) => (signals?.reviewCandidates(now, getAssistantServices().skills.list()) ?? [])
            .map((c) => ({ id: c.clusterId, signalCount: c.signalCount, distinctDays: c.distinctDays, excerpt: c.excerpt })),
    });
    const reviewScheduler = review;
    const digestScheduler = new AssistantDigestScheduler({
        liveSessionId,
        isReady: (sid) => instanceReady(instanceOf(components, sid)),
        modalOpen: (sid) => instanceModalOpen(instanceOf(components, sid)),
        followsProjects: () => store.openThreads().length > 0,
        relayBusy: () => relay.hasPendingInput(),
        enqueue: (input) => relay.enqueueInput(input),
        decisionSection: (now) => formatDecisionDigestSection(decisionWatch.snapshot(), now),
        // Only meshes whose missions live in THIS daemon's store yield entries (a member holds none).
        missionGitSection: () => formatMissionGitDigestSection(getAssistantServices().listMeshes().map(m => ({ project: m.name, digest: collectMissionGitDigest(m.id) }))),
    });

    // Meshes this daemon is a member of (no meshes.json record here): the
    // router's inline cache of the hosts' records joins the inventory.
    setAssistantMemberMeshSource({
        selfDaemonId: () => str(components.statusInstanceId),
        inlineMeshes: () => {
            const cache = (components.router as { inlineMeshCache?: Map<string, unknown> } | undefined)?.inlineMeshCache;
            return cache instanceof Map ? [...cache.values()] : [];
        },
    });

    // Remote-hosted projects: poll each open remote thread's host (the
    // project ports resolve host, reachability and the call; loaded once).
    let projectPorts: AssistantProjectPorts | null = null;
    const loadProjectPorts = async (): Promise<AssistantProjectPorts> => {
        projectPorts ??= await getAssistantProjectPorts({
            components: () => components as DaemonComponents,
            execute: (cmd, args) => components.router.execute(cmd, args, 'ipc', { inProcess: true }),
            selfDaemonId: str(components.statusInstanceId),
            transport: {
                ...(components.dispatchMeshCommand ? { dispatch: components.dispatchMeshCommand } : {}),
                ...(components.getMeshPeerConnectionStatus ? { peerStatus: components.getMeshPeerConnectionStatus } : {}),
            },
        });
        return projectPorts;
    };
    // Owner decisions waiting (structured missions §6.1): one nudge per new batch + the digest's decision block.
    const decisionWatch = new DecisionWatch(decisionSourcesFromPorts(loadProjectPorts));
    const decisionNudge = new DecisionNudge(decisionWatch, {
        liveSessionId,
        isReady: (sid) => instanceReady(instanceOf(components, sid)),
        modalOpen: (sid) => instanceModalOpen(instanceOf(components, sid)),
        relayBusy: () => relay.hasPendingInput(),
        enqueue: (input) => relay.enqueueInput(input),
    });
    let decisionRefreshing = false;
    let lastDecisionRefresh = 0;
    const DECISION_REFRESH_EVERY_MS = 15_000;
    const remotePoller = new AssistantRemoteRelayPoller({
        openThreads: () => store.openThreads().map((t) => ({
            meshId: t.meshId,
            lastSendAt: t.lastSendAt,
            ...(t.lastCursor !== undefined ? { lastCursor: t.lastCursor } : {}),
            ...(t.coordinatorSessionId !== undefined ? { coordinatorSessionId: t.coordinatorSessionId } : {}),
        })),
        remoteTarget: async (meshId) => {
            const ports = projectPorts ?? await loadProjectPorts();
            if (!ports) return null;
            const mesh = ports.listMeshes().find((m) => m.id === meshId);
            if (mesh) {
                if (ports.isHostedHere(mesh)) return null;
                return ports.remoteHost(mesh);
            }
            const followed = (ports.followedRemoteProjects?.() ?? registry.listFollowedRemoteProjects())
                .find((e) => e.meshId === meshId && e.state === 'followed');
            if (!followed || !ports.followedRemoteHost) return null;
            return ports.followedRemoteHost(followed);
        },
        poll: async (target, args) => (await loadProjectPorts()).callHost(target, 'poll', args),
        staleRevoked: async () => {
            const ports = projectPorts ?? await loadProjectPorts();
            if (!ports?.followedRemoteHost) return [];
            return (ports.followedRemoteProjects?.() ?? registry.listFollowedRemoteProjects())
                .filter((e) => e.state === 'revoked' && isSelfHealableRevocationReason(e.revokedReason ?? e.lastErrorCode))
                .map((e) => ({ key: e.key, meshId: e.meshId, target: ports.followedRemoteHost!(e) }));
        },
        onAccessRecovered: (key) => {
            const stale = registry.getFollowedRemoteProject(key)
                ?? registry.listFollowedRemoteProjects().find((e) => e.key === key);
            if (!stale || stale.state !== 'revoked' || !isSelfHealableRevocationReason(stale.revokedReason ?? stale.lastErrorCode)) {
                return;
            }
            const cur = stale.lastCursor ?? null;
            const sid = stale.coordinatorSessionId ?? null;
            registry.updateFollowedRemoteProject(stale.key, {
                state: 'followed',
                revokedAt: undefined,
                revokedReason: undefined,
                lastErrorCode: undefined,
            });
            relay.openThread(stale.meshId);
            store.setThreadCursor?.(stale.meshId, cur, sid, { reset: true });
            remotePoller.noteSent(stale.meshId, cur, sid, { reset: true });
        },
        onAccessRefused: (meshId, code) => {
            const followed = registry.listFollowedRemoteProjects().find((e) => e.meshId === meshId && e.state === 'followed');
            if (followed) registry.updateFollowedRemoteProject(followed.key, { lastErrorCode: str(code) || 'host_refused' });
        },
        relay,
        onCursorUpdated: (meshId, cursor, coordinatorSessionId, observed, opts) => {
            store.setThreadCursor?.(meshId, cursor, coordinatorSessionId, opts);
            const followed = registry.listFollowedRemoteProjects().find((e) => e.meshId === meshId && e.state === 'followed');
            if (followed) {
                const nextCoordinatorSessionId = coordinatorSessionId !== undefined
                    ? (coordinatorSessionId !== null
                        ? coordinatorSessionId
                        : (observed && observed.coordinatorMissing === false ? (followed.coordinatorSessionId ?? null) : null))
                    : (observed?.coordinatorMissing ? null : followed.coordinatorSessionId ?? null);
                const prevCoordinatorSessionId = followed.coordinatorSessionId ?? null;
                const sessionChanged = Boolean(
                    opts?.reset
                    || (prevCoordinatorSessionId !== nextCoordinatorSessionId && (prevCoordinatorSessionId !== null || nextCoordinatorSessionId !== null)),
                );
                // `observed` is only passed after a successful host poll: access works again,
                // so an earlier refusal code (e.g. remote_access_denied) must not keep showing
                // on a healthy follow. A real refusal sets it again on the next refused poll.
                // coordinator_replaced is informational and cleared by its own acknowledgement.
                const clearStaleError = Boolean(observed && followed.lastErrorCode && followed.lastErrorCode !== 'coordinator_replaced');
                registry.updateFollowedRemoteProject(followed.key, {
                    lastCursor: cursor ?? (sessionChanged || nextCoordinatorSessionId === null ? null : followed.lastCursor ?? null),
                    coordinatorSessionId: nextCoordinatorSessionId,
                    ...(clearStaleError ? { lastErrorCode: undefined } : {}),
                    ...(observed
                        ? {
                            lastObserved: {
                                ...followed.lastObserved,
                                observedAt: new Date().toISOString(),
                                ...(observed.coordinatorState ? { coordinatorState: observed.coordinatorState } : {}),
                                ...(typeof observed.coordinatorMissing === 'boolean' ? { coordinatorMissing: observed.coordinatorMissing } : {}),
                                ...(observed.summary ? { summary: observed.summary } : {}),
                            },
                        }
                        : {}),
                });
            }
        },
        onAccessRevoked: (keyOrMeshId, code) => {
            const followed = registry.getFollowedRemoteProject(keyOrMeshId)
                ?? registry.listFollowedRemoteProjects().find((e) => e.key === keyOrMeshId)
                ?? registry.listFollowedRemoteProjects().find((e) => e.meshId === keyOrMeshId && e.state === 'followed')
                ?? registry.listFollowedRemoteProjects().find((e) => e.meshId === keyOrMeshId && e.state === 'revoked');
            if (followed) {
                const reason = str(code) || 'host_revoked';
                registry.updateFollowedRemoteProject(followed.key, {
                    state: 'revoked',
                    revokedAt: Date.now(),
                    revokedReason: reason,
                    lastErrorCode: reason,
                });
            }
        },
    });
    let terminalDelivery: TerminalWatchDelivery | null = null;
    try {
        terminalWatchStore = new TerminalWatchStore(MeshRuntimeStore.getInstance().db);
        terminalDelivery = new TerminalWatchDelivery(terminalWatchStore, loadProjectPorts, liveSessionId,
            sid => instanceReady(instanceOf(components, sid)) && !relay.hasPendingInput(), async (sid, messageId, text) => {
                // Reuse relay batching, busy gates and delivery-time input attribution.
                if (!relay.isQueued(messageId)) relay.enqueueInput({ source: 'relay', text, messageId, forSessionId: sid });
                // Uncertainty metadata has no terminal receipt; dedupe its enqueue in memory.
                if (messageId.startsWith('assistant-terminal-uncertain:')) return true;
                return false; // durable intent stays pending until onInputsSubmitted or exact native evidence
            });
    } catch (e) { LOG.warn('Assistant', `terminal watch store unavailable: ${(e as Error).message}`); }
    const remoteTick = (): void => {
        void loadProjectPorts()
            .then(() => remotePoller.tick())
            .catch((e) => LOG.warn('Assistant', `remote relay poll failed: ${(e as Error)?.message ?? e}`));
    };

    // Memory changes the assistant did not make itself (owner approval/undo/edit, promotion, hand edit)
    // reach the live session as one `[ADHDev memory]` input per tick (memory design §3.6).
    const memoryNotice = new MemoryNoticeCollector(getAssistantServices().memory, {
        liveSessionId,
        enqueue: (input) => relay.enqueueInput(input),
    });
    const stopMemoryNotice = memoryNotice.start();

    let active = false;
    let disposed = false;
    const offs: Array<() => void> = [stopMemoryNotice];
    let tickTimer: ReturnType<typeof setInterval> | null = null;
    let ticking = false;
    let lastMetricsPrune = 0;

    const tick = (): void => {
        if (ticking) return;
        ticking = true;
        try {
            const now = Date.now();
            relay.tick(now);
            void sessionControl.tick();
            void terminalDelivery?.tick().catch(e => LOG.warn('Assistant', `terminal watch delivery failed: ${(e as Error).message}`));
            const r = reviewScheduler.evaluate(now);
            if (r.fired) LOG.info('Assistant', `idle review turn queued (${r.messageId})`);
            // The daily digest is a scheduled job now (schedules/): the schedule loop calls `runtime.digest.fire`.
            if (liveSessionId() && now - lastDecisionRefresh >= DECISION_REFRESH_EVERY_MS && !decisionRefreshing) {
                lastDecisionRefresh = now;
                decisionRefreshing = true;
                void decisionWatch.refresh()
                    .catch((e) => LOG.debug('Assistant', `decision refresh failed: ${(e as Error)?.message ?? e}`))
                    .finally(() => { decisionRefreshing = false; });
            }
            const dn = decisionNudge.evaluate(now);
            if (dn.fired) LOG.info('Assistant', `decision nudge queued (${dn.messageId})`);
            const mn = memoryNotice.evaluate();
            if (mn.fired) LOG.info('Assistant', `memory notice queued (${mn.messageId}, ${mn.changes} change${mn.changes === 1 ? '' : 's'})`);
            if (metrics && now - lastMetricsPrune >= METRICS_PRUNE_EVERY_MS) {
                lastMetricsPrune = now;
                metrics?.prune(now);
                signals?.prune(now);
            }
        } catch (e) {
            // A project another daemon now hosts refuses writes here by design; nothing to retry or report.
            if (isHostMoveFencedError(e)) LOG.debug('Assistant', 'relay tick skipped a write on a project this daemon no longer hosts');
            else LOG.warn('Assistant', `relay tick failed: ${(e as Error)?.message ?? e}`);
        } finally {
            ticking = false;
        }
    };

    // Session control: deferred self-switch, quota-failover tick, daily counters (design 2026-11-01).
    const sessionControl = createSessionControlRuntime({
        components, registry, metrics,
        enqueueNotice: (sessionId, text, messageId) => relay.enqueueInput({ source: 'relay', text, messageId, forSessionId: sessionId }),
        openThreadMeshIds: () => store.openThreads().map(t => t.meshId),
    });
    offs.push(() => disposeSessionControlRuntime());

    // A coordinator that never reached its adhdev-mesh tools even after the daemon's own restart
    // (mesh/coordinator-mcp-watch.ts): tell the owner through the assistant instead of asking them to
    // run a command (design 2026-11-30-owner-words-authorization §3.6). Ids and counts only.
    setCoordinatorMcpOwnerNotifier((subject, detail) => {
        const sid = registry.read()?.sessionId ?? null;
        if (!sid) return;
        const tried = detail.restarts > 0 ? `the daemon already restarted it ${detail.restarts} time(s)${detail.restartError ? ' and the restart failed' : ''}` : 'no restart was attempted';
        relay.enqueueInput({
            source: 'relay',
            text: `[ADHDev notice] The ${subject.cliType} coordinator of project mesh ${subject.meshId} could not connect to its project tools; ${tried}. Tell the owner in one line and offer to start a fresh coordinator (session_control).`,
            messageId: `coord-mcp-${subject.sessionId}-${detail.restarts}`,
            forSessionId: sid,
        });
    });
    offs.push(() => setCoordinatorMcpOwnerNotifier(null));

    const activate = (reason: AssistantActivationReason): void => {
        if (reason === 'project_send' || reason === 'pull') sawCaller = true;
        if (active || disposed) return;
        active = true;
        offs.push(subscribeAssistantRegistry(components.bus, registry));
        // After each finished assistant turn, keep its last exchanges for the
        // next session's [ADHDev previous session] note (read while alive: a
        // dead session's history is not readable for every CLI).
        let contextInFlight = false;
        offs.push(components.bus.on(['turn'], (event) => {
            if (event.kind === 'turn' && event.phase === 'committed' && registry.read()?.sessionId === event.sessionId) sessionControl.onTurnCommitted(event.sessionId);
            if (event.kind !== 'turn' || event.phase !== 'committed' || contextInFlight) return;
            if (registry.read()?.sessionId !== event.sessionId) return;
            contextInFlight = true;
            void (async () => {
                try {
                    const chat = await components.router.execute('read_chat', { targetSessionId: event.sessionId, limit: 40 }, 'ipc', { inProcess: true });
                    if (!chat?.success) return;
                    const messages = (compactTranscriptTail(chat, 20, 2000).messages as PreviousSessionMessage[]) ?? [];
                    const text = buildPreviousSessionNote(messages);
                    if (text) registry.recordContext(event.sessionId, text, Date.now());
                } catch (e) {
                    LOG.debug('Assistant', `context snapshot failed: ${(e as Error)?.message ?? e}`);
                } finally {
                    contextInFlight = false;
                }
            })();
        }, { name: 'assistant.context' }));
        // The assistant must not be able to stop the daemon from booting.
        try { relay.start(); } catch (e) { LOG.error('Assistant', `relay did not start: ${(e as Error)?.message ?? e}`); }
        sessionControl.restorePending();
        offs.push(() => relay.stop());
        tickTimer = setInterval(tick, opts.tickMs ?? ASSISTANT_RELAY_TICK_MS);
        (tickTimer as { unref?: () => void }).unref?.();
        offs.push(() => { if (tickTimer) clearInterval(tickTimer); tickTimer = null; });
        if (components.dispatchMeshCommand) {
            const remoteTimer = setInterval(remoteTick, opts.remotePollMs ?? REMOTE_POLL_MS);
            (remoteTimer as { unref?: () => void }).unref?.();
            offs.push(() => clearInterval(remoteTimer));
        }
        const svc = getAssistantServices();
        try {
            const starter = ensureStarterSkills(svc.skills);
            if (starter.installed.length) LOG.info('Assistant', `starter skills installed: ${starter.installed.join(', ')}`);
        } catch (e) {
            LOG.warn('Assistant', `starter skills not installed: ${(e as Error)?.message ?? e}`);
        }
        const curator = startAssistantCuratorTimer(new AssistantCurator(svc.skills, svc.memory, undefined, () => {
            // Projects that still exist: meshes (hosted here or members) and followed remote projects.
            const refs = new Set<string>(svc.listMeshes().map((m) => m.id));
            for (const f of registry.listFollowedRemoteProjects()) refs.add(f.meshId);
            return refs;
        }), {
            onError: (e) => LOG.warn('Assistant', `curator pass failed: ${(e as Error)?.message ?? e}`),
        });
        offs.push(() => curator.stop());
        LOG.info('Assistant', `assistant layer active (${reason})`);
    };

    // M7 sink for the store verbs (applied / owner-approved review writes).
    const services = getAssistantServices();
    // Memory archive tier (SQLite + FTS5) over the same mesh-runtime.db.
    let ownedArchive: MemoryArchive | null = null;
    if (opts.memoryArchive !== undefined) ownedArchive = opts.memoryArchive;
    else if (!opts.store) {
        try { ownedArchive = new MemoryArchive(MeshRuntimeStore.getInstance().db, Date.now, () => services.memory.lessonTtlMs()); }
        catch (e) { LOG.warn('Assistant', `memory archive unavailable: ${(e as Error)?.message ?? e}`); }
    }
    if (ownedArchive) services.memory.attachArchive(ownedArchive);
    // Owner decisions answered the same way three times become a preference (memory design §3.8).
    const stopPromotion: Array<() => void> = [];
    if (ownedArchive) {
        const promoter = new DecisionPromoter(ownedArchive.db, services.memory, {
            readItem: opts.decisionItems ?? ((meshId, itemId) => MeshRuntimeStore.getInstance().missionItems().getItem(meshId, itemId)),
        });
        stopPromotion.push(promoter.start());
        stopPromotion.push(subscribeDecisionAnswered((ev) => {
            try { promoter.onAnswer(ev); } catch (e) { LOG.warn('Assistant', `decision promotion failed: ${(e as Error)?.message ?? e}`); }
        }));
    }
    services.reviewMetrics = metrics ? { creditReviewWrite: (id, kind, at) => metrics.creditReviewWrite(id, kind, at) } : null;
    // Procedure skills (design 2026-11-01): skill counters, recurring-request signals, proposal bookkeeping.
    services.skillMetrics = metrics ? { bump: (col, meshId, at, n) => metrics.bump(col, meshId, at, n), rows: (since) => metrics.rows(since) } : null;
    services.procedureSignals = signals;
    services.skills.onStagedSettled = (rec, how) => settleProposal(services, rec.id, how);
    const recordOwnerInput = (r: { sessionIds: readonly string[]; messageId: string; outcome: { kind: string }; unverified?: boolean; text?: string }): void => {
        const sid = liveSessionId() ?? registry.read()?.sessionId ?? null;
        if (!signals || !sid || !r.text || r.unverified || !r.sessionIds.includes(sid)) return;
        if (r.outcome.kind !== 'delivered' && r.outcome.kind !== 'queued') return;
        signals.record({ text: r.text, source: 'owner_input', meshId: '', turnKey: r.messageId });
    };

    // Dashboard chat (at delivery) and dashboard terminal submit keys (at the
    // PTY write) into the assistant session → input log (human).
    setAssistantHumanInputSink({
        chat: (r) => {
            relay.recordHumanSubmit(r.sessionIds, r.messageId, r.outcome, r.unverified === true && r.source === 'ipc', {
                ...(typeof r.text === 'string' ? { text: r.text } : {}),
                // The server-stamped `ws` source never grants owner-turn authority (design 2026-11-30 §2.2).
                ...(r.source === 'ws' ? { serverStamped: true } : {}),
            });
            try { recordOwnerInput(r); } catch { /* instrumentation only */ }
        },
        terminal: (r) => relay.recordHumanTerminalInput(r.sessionIds, r.data, r.unverified === true && r.source === 'ipc', r.source === 'ws'),
    });

    setAssistantRelayHooks({
        openThread: (meshId) => {
            activate('project_send');
            relay.openThread(meshId);
            metrics?.bump('assistant_sends', meshId, Date.now());
        },
        closeThread: (meshId, closeOpts) => {
            relay.closeThread(meshId, closeOpts);
        },
        isThreadOpen: (meshId) => store.isThreadOpen(meshId),
        lastRelayAt: (meshId) => relay.lastRelayAtFor(meshId),
        assistantSessionId: () => liveSessionId() ?? mcpRecipient,
        recordProjectRead: (result, caller) => {
            if (caller && caller === (liveSessionId() ?? mcpRecipient)) relay.recordProjectRead(result, caller);
        },
        missedReports: (meshId) => relay.missedReportsFor(meshId),
        recordSkillAttaches: (meshId, count) => metrics?.bump('skill_attaches', meshId, Date.now(), count),
        remoteSent: (meshId, cursor, coordinatorSessionId, resetOpts) => remotePoller.noteSent(meshId, cursor, coordinatorSessionId, resetOpts),
    });

    const runtime: AssistantRuntime = {
        registry,
        relay,
        store,
        metrics,
        review: reviewScheduler,
        remotePoller,
        digest: digestScheduler,
        isActive: () => active,
        activate,
        async pull(callerSessionId) {
            const live = liveSessionId();
            if (live && callerSessionId !== live) return [];
            if (callerSessionId) mcpRecipient = callerSessionId;
            activate('pull');
            const slugs = projectSlugs(getAssistantServices().listMeshes());
            const followed = registry.listFollowedRemoteProjects();
            const events = await relay.pullPending(callerSessionId);
            return events.map((e) => {
                const activeFollowed = followed.find((f) => f.meshId === e.meshId && f.state === 'followed')
                    ?? followed.find((f) => f.meshId === e.meshId);
                const slug = e.meshId
                    ? (slugs.get(e.meshId) ?? activeFollowed?.slug)
                    : undefined;
                return slug ? { ...e, project: slug } : e;
            });
        },
        liveSessionId,
        reviewQuotaRemainingPct(now = Date.now()) {
            return reviewQuotaRemainingPct(now);
        },
        dispose() {
            if (disposed) return;
            disposed = true;
            setAssistantRelayHooks(null);
            setAssistantHumanInputSink(null);
            setAssistantMemberMeshSource(null);
            if (services.reviewMetrics && getAssistantServices() === services) services.reviewMetrics = null;
            if (getAssistantServices() === services) {
                services.skillMetrics = null;
                services.procedureSignals = null;
                services.skills.onStagedSettled = null;
            }
            for (const off of stopPromotion) off();
            if (ownedArchive && services.memory.archive === ownedArchive) services.memory.attachArchive(null);
            for (const off of offs.reverse()) {
                try { off(); } catch { /* noop */ }
            }
            if (current === runtime) current = null;
        },
    };

    if (registry.read() !== null) activate('registry');
    current = runtime;
    return runtime;
}
