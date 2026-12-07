import { pinnedMeshNodeIdMatches } from '../mesh-pinned-node-identity.js';
import { isDeepStrictEqual } from 'node:util';
// ---------------------------------------------------------------------------
// turn-ledger/ledger — `ledger.observe(evidence)`: THE turn write path (C2)
// ---------------------------------------------------------------------------
// Wiring-unification Phase C2 (C-W2). Every producer that used to decide
// "done" on its own submits evidence here instead:
//
//   observe → dedupe by eventId → resolve attempt → reduce (pure) →
//   ONE mesh-runtime.db transaction:
//       attempt row + hold set + evidence row + derived turn_events rows
//       (committed / notify / reclaim / cancel_dispatch / redeliver) +
//       mesh_queue requeue / task terminal (output version + row flip)
//   → post-commit: executors (bus, cancel + worker-bind revoke, attempt-ref
//       release, redeliver, probe, task-terminal cleanup), re-evaluation of held
//       evidence, and the PUBLISH of every `pending` row as a MeshTopicEntry.
//
// The two SQLite files (mesh-runtime.db, seqscribe.db) cannot share a txn, so
// the crash window "committed but not appended" is closed by `flushPublish()`
// at boot and on the scheduler tick (`republishPending`): consumers dedupe by
// the entry's `eventId`, which is stable across republish.
//
// Ownership: a daemon reduces only attempts it OWNS (the coordinator's daemon).
// Evidence for an attempt owned elsewhere is FORWARDED (verdict `forwarded`,
// published as `turn.evidence`) and reduced by the owner's `turn.ingest`
// consumer (C-W3) through this same `observe`.
// ---------------------------------------------------------------------------

import { afterBridgeCommit } from '../worker-bridge-transaction.js';
import { createHash, randomUUID } from 'crypto';
import { daemonIdsEquivalent } from '@adhdev/mesh-shared';
import type { Database as DatabaseHandle } from 'better-sqlite3';
import {
    MESH_TOPIC_PROTOCOL_VERSION,
    isTurnEvidence,
    type MeshTopicEntry,
    type NotifyKind,
    type SummaryRef,
    type TurnEvidence,
    type TurnEvidenceOf,
} from '@adhdev/mesh-shared';
import { backgroundWorkBaselineMs, evaluateTurnEndBackgroundWork } from './background-work-guard.js';
import { DEFAULT_TURN_POLICY, type TurnPolicy } from './policy.js';
import { expireHolds, reduce, type ReduceResult } from './reducer.js';
import { TurnStore, deliveryClaimId, type TurnEventRow } from './store.js';
import {
    applyHostEffects,
    attemptPromptNeverConsumed,
    buildForwardedEvidenceEntry,
    effectEventRows,
    isPublishableAttempt,
    recordNotes,
    runPostCommitEffects,
    type CancelDispatchRequest,
    type TurnCompletionEnvelope,
    type TurnLedgerPorts,
    type TurnTxnHost,
    type TxnHostResult,
} from './effects.js';
import { type TurnAttempt, type TurnEffect } from './types.js';

/** Appends one entry; resolves with the appended coordinates. */
export interface TurnPublisherPort {
    publish(meshId: string, entry: MeshTopicEntry, opts?: { ref?: SummaryRef }): Promise<{ writer: string; seq: number }>;
}

export interface TurnLedgerLog {
    info(message: string): void;
    warn(message: string): void;
    error(message: string): void;
}

export interface TurnLedgerDeps {
    /** The mesh-runtime.db handle — the txn covers turn tables AND mesh_queue/mesh_task_outputs rows. */
    db: DatabaseHandle;
    store?: TurnStore;
    /** This daemon's id: attempts it owns are reduced here, others forwarded. */
    selfDaemonId: string;
    policy?: TurnPolicy;
    now?: () => number;
    host?: TurnTxnHost | null;
    publisher?: TurnPublisherPort | null;
    ports?: TurnLedgerPorts;
    log?: TurnLedgerLog;
    /** Publish after every committed observe (default true). Tests turn it off to drive flushes by hand. */
    autoFlush?: boolean;
    /**
     * Optional session process-tree inspector so provider-side turn_end is gated
     * on live worker background processes. SYNCHRONOUS by contract (`observe`
     * is), therefore it must be a cache read that never blocks — undefined means
     * none seen OR unknown, and the turn end then proceeds as it always did (the
     * scheduler's async probe corrects a stale answer).
     */
    inspectBackgroundProcesses?: (sessionId: string, opts: { startedAfterMs: number }) => readonly string[] | undefined;
    /**
     * Raw PTY output clock (epoch ms of the last output chunk) of a session, as a SYNCHRONOUS cache
     * read; undefined = none/unknown. Lets an expired hard_ceiling extend while output continues.
     */
    ptyOutputAt?: (sessionId: string) => number | undefined;
    /** The guard's hold for this attempt generation expired; stop gating it. */
    backgroundWorkReleased?: (attemptId: string, generation: number) => boolean;
}

export interface ObserveOptions {
    /** Local audit of the authenticated host stop receipt; never wire evidence. */
    writerStopReceipt?: Record<string, unknown>;
    /** Worker side: the attempt's owner, when it is not this daemon (from the instance's attemptRef/dispatch). */
    owner?: { daemonId: string; meshId: string };
    /** `turn.ingest`: the topic coordinates of the entry that carried this evidence. */
    src?: { writer: string; seq: number };
    /** Local-only completion envelope (worker_result etc.) for the task's output version. */
    envelope?: TurnCompletionEnvelope;
}

export type ObserveVerdict = 'applied' | 'recorded' | 'rejected' | 'forwarded' | 'duplicate';

export interface ObserveResult {
    verdict: ObserveVerdict;
    rule?: string;
    rejection?: string;
    attempt: TurnAttempt | null;
    effects: TurnEffect[];
}

export interface PublishReport {
    published: number;
    failed: number;
    /** Rows left pending (publisher missing, or a mesh blocked by a failure). */
    pending: number;
}

export interface TurnLedgerCounters {
    observed: number;
    applied: number;
    recorded: number;
    rejected: number;
    forwarded: number;
    duplicates: number;
    published: number;
    publishFailed: number;
    postCommitFailed: number;
    missingPorts: number;
}

export interface MeshEventNotice {
    meshId: string;
    /** Non-turn event name (e.g. `refine:completed`); local-only, rendered at deliver time. */
    event: string;
    /** Local-only body (may hold text) — never published. */
    payload?: unknown;
    targetDaemonId: string;
    targetSessionId?: string;
    taskId?: string;
    /** Stable id (republish/dedupe key); a fresh UUID when omitted. */
    eventId?: string;
    at?: number;
    /**
     * Notify kind of the published entry (default `mesh_event`). The turn-ingest
     * consumer (C-W3) re-issues a foreign `turn.notify` addressed to this daemon
     * under its original kind, so the deliver cursor renders it as that shape.
     */
    notify?: NotifyKind;
    /** Text pointer on `mesh.<id>.handoff`, published as the entry's append `ref` (never inline). */
    ref?: SummaryRef;
    /** Attempt the notice is about (re-issued turn notices keep it for suppression/rendering). */
    attemptId?: string;
}

export interface TurnLedger {
    readonly store: TurnStore;
    /** Read-only metadata of the actual publisher promise. */
    maintenanceInventory(): {flushing:boolean;flushAgain:boolean};
    readonly selfDaemonId: string;
    /**
     * Ledger-clock time this ledger instance was created — one per daemon
     * process (boot S7). An attempt with `acceptedAt` strictly before this was
     * opened by a PREVIOUS daemon incarnation; the boot reconciliation
     * (`reconcile.ts` `closeInterruptedPlainAttempts`, run before hosted-
     * session restore) uses it to close plain attempts a restart interrupted
     * even when their session is restored live.
     */
    readonly incarnationStartedAt: number;
    observe(evidence: TurnEvidence, opts?: ObserveOptions): ObserveResult;
    /** Bounded boot/manual inspection; never issues another kill. */
    resumeStoppingWriters(attemptId?: string): Promise<void>;
    /** Attempt-less coordinator notice (`turn.notify{notify:'mesh_event'}`); replaces the legacy pending-events outbox insert. */
    notifyMeshEvent(notice: MeshEventNotice): { eventId: string; inserted: boolean };
    /** `turn.deliver` exactly-once claim: inserts the mesh-scoped deliveryClaimId row; false = already delivered. */
    claimDelivery(input: { writer: string; seq: number; meshId?: string | null; sessionId: string; outcome?: string; wakeKey?: string; noticeOperationId?: string }): boolean;
    isTerminal(attemptId: string): boolean | null;
    getAttempt(attemptId: string): TurnAttempt | null;
    openAttemptForSession(sessionId: string): TurnAttempt | null;
    /** `ExpireHoldsContext.sessionIdFor` — store-side join. */
    sessionIdFor(attemptId: string): string;
    /** Due holds as `hold_expired` evidence (the scheduler observes each). */
    expiredHoldEvidence(nowMs?: number): TurnEvidenceOf<'hold_expired'>[];
    /** Convenience for the scheduler tick: observe every due hold. */
    sweepExpiredHolds(nowMs?: number): ObserveResult[];
    /** Earliest eligible deadline; afterMs skips overdue retries without hiding future wakeups. */
    nextHoldDeadline(afterMs?: number): number | null;
    /** Publish every `pending` row (single-flight). Boot + scheduler tick call it (`republishPending`). */
    flushPublish(): Promise<PublishReport>;
    republishPending(): Promise<PublishReport>;
    pendingPublishCount(olderThanMs?: number): number;
    counters(): TurnLedgerCounters;
}

const REPORT_GATE_RULES: ReadonlySet<string> = new Set(['R9r', 'R15p', 'R12r', 'R13r', 'R13d', 'R13m', 'R13u', 'R13x', 'R13z', 'R13c', 'R17c', 'R17g', 'R9t', 'R13t']);

const DEFAULT_LOG: TurnLedgerLog = { info: () => {}, warn: () => {}, error: () => {} };
const PUBLISH_BATCH = 256;
const MAX_TOPIC_EVENT_ID = 256;

function holdAttemptId(holdId: string): string {
    const at = holdId.lastIndexOf(':');
    return at > 0 ? holdId.slice(0, at) : holdId;
}

/** Re-evaluation of held evidence (H7 / R16): the live-pending veto is cleared. */
function forceLiveFalse(evidence: TurnEvidence, eventId: string): TurnEvidence | null {
    const idle = { modal: false, adapterPending: false, trailingTool: false };
    if (evidence.kind === 'transcript_final') return { ...evidence, eventId, live: idle };
    if (evidence.kind === 'turn_end') return { ...evidence, eventId, live: idle };
    return null;
}

export function createTurnLedger(deps: TurnLedgerDeps): TurnLedger {
    // This capability exists only around a validated reply from the locally
    // configured stop port. Received topics and operator evidence cannot mint it.
    const confirmedStops = new Set<string>();
    // Subset of the above whose quiescence came from the force-end bound (recorded as settledBy 'forced').
    const forcedStops = new Set<string>();
    // Same capability shape for a bounded-unreachable settlement (see settleUnreachableWriter).
    const unreachableSettles = new Map<string, 'unreachable_bound' | 'node_removed'>();
    const store = deps.store ?? new TurnStore(deps.db);
    const policy = deps.policy ?? DEFAULT_TURN_POLICY;
    const now = deps.now ?? (() => Date.now());
    const log = deps.log ?? DEFAULT_LOG;
    const incarnationStartedAt = now();
    const ports = deps.ports ?? {};
    const autoFlush = deps.autoFlush !== false;
    const counters: TurnLedgerCounters = {
        observed: 0, applied: 0, recorded: 0, rejected: 0, forwarded: 0, duplicates: 0,
        published: 0, publishFailed: 0, postCommitFailed: 0, missingPorts: 0,
    };

    const txn = <T>(fn: () => T): T => deps.db.transaction(fn).immediate();

    // In-memory backoff for repeated unsettled writer-stop inspections (per attempt + stop request).
    const stopInspectBackoff = new Map<string, { unsettled: number; nextDueAt: number }>();
    const stopInspectDelayMs = (unsettled: number): number =>
        unsettled <= 3 ? 0 : Math.min(STOP_INSPECT_BACKOFF_CAP_MS, STOP_INSPECT_BACKOFF_BASE_MS * 2 ** (unsettled - 4));

    function settleWriterStop(request: CancelDispatchRequest, receipt: unknown, forced = false): void {
        const r = receipt as Record<string, unknown> | null;
        const current = store.getAttempt(request.attemptId);
        if (!r || r.success !== true || r.quiescent !== true || typeof r.incarnation !== 'string' || !r.incarnation
            || current?.state !== 'stopping' || current.generation !== request.generation
            || current.sessionId !== request.sessionId || current.data.writerStop?.requestId !== request.stopRequestId
            || current.meshId !== request.meshId || current.taskId !== request.taskId || !pinnedMeshNodeIdMatches(current.nodeId, request.nodeId)
            || current.providerType !== request.providerType || current.dispatchNonce !== request.dispatchNonce
            // This is the exact authenticated stop reply, not daemon membership:
            // aliases, missing fields and changed generations must all refuse.
            || !isDeepStrictEqual(
                [r.stopRequestId, r.attemptId, r.generation, r.sessionId, r.meshId, r.taskId, r.nodeId, r.dispatchNonce, r.providerType, r.ownerDaemonId],
                [request.stopRequestId, request.attemptId, request.generation, request.sessionId, request.meshId, request.taskId, request.nodeId, request.dispatchNonce, request.providerType, request.ownerDaemonId],
            )) return;
        // Absence evidence is a point-in-time census of ONE session-host incarnation:
        // it must name that host's boot id. A receipt without it (older host/daemon)
        // stays pending — fail-closed; a mixed fleet settles only after both sides update.
        const evidence = r.evidence as Record<string, unknown> | undefined;
        if (evidence?.kind === 'host_session_absent'
            && (typeof evidence.hostBootId !== 'string' || !evidence.hostBootId.trim())) return;
        const eventId = `writer_settled:${request.stopRequestId}:${randomUUID()}`;
        confirmedStops.add(eventId);
        if (forced) forcedStops.add(eventId);
        try {
            const settled = observe({ eventId, kind: 'operator_status', source: 'scheduler', at: now(),
                observedBy: deps.selfDaemonId, sessionId: request.sessionId,
                attemptRef: { attemptId: request.attemptId, generation: request.generation },
                status: 'failed', reason: 'operator_update' }, { writerStopReceipt: r });
            if (settled.rule === 'writer_settled') ports.revokeWorkerBind?.(request);
        } finally { confirmedStops.delete(eventId); forcedStops.delete(eventId); }
    }

    /**
     * Past `stoppingForceAfterMs` a stopping attempt must end: ask the host to force-stop the writer
     * and settle either way. A success settles as quiescent (the stored terminal outcome is kept, a
     * reclaim cause requeues); anything else settles through the unreachable path. One coordinator
     * notice per stop request. Returns true when the attempt left `stopping`.
     */
    async function forceSettle(a: TurnAttempt, base: CancelDispatchRequest): Promise<boolean> {
        const stop = a.data.writerStop;
        if (!stop || !ports.forceStopWriter) return false;
        const request: CancelDispatchRequest = { ...base, inspectOnly: false, force: true };
        let receipt: unknown;
        let forceError: unknown;
        try { receipt = await ports.forceStopWriter(request); }
        catch (error) { forceError = error; }
        const answer = receipt as Record<string, unknown> | null | undefined;
        let ended = false;
        if (answer && typeof answer === 'object' && answer.success === true) {
            settleWriterStop(request, { ...request, ...answer, success: true, quiescent: true,
                incarnation: typeof answer.incarnation === 'string' && answer.incarnation ? answer.incarnation
                    : createHash('sha256').update(`forced:${stop.requestId}`).digest('hex') }, true);
            ended = store.getAttempt(a.attemptId)?.state !== 'stopping';
        }
        const how = ended ? 'forced_stop' : 'forced_unreachable';
        if (!ended) {
            log.warn(`turn-ledger: forced stop of ${a.attemptId} not confirmed (${forceError ? String(forceError) : String(answer?.reason ?? 'refused')}); settling`);
            ended = settleUnreachable(a, 'unreachable_bound');
        }
        if (a.meshId && a.ownerDaemonId) {
            try {
                notifyMeshEvent({ meshId: a.meshId, event: 'writer_stop_forced', targetDaemonId: a.ownerDaemonId,
                    ...(a.taskId ? { taskId: a.taskId } : {}),
                    attemptId: a.attemptId, eventId: `writer_forced:${stop.requestId}`,
                    payload: { sessionId: a.sessionId, how, afterMs: now() - stop.requestedAt } });
            } catch (error) { log.warn(`turn-ledger: forced-stop notice failed: ${String(error)}`); }
        }
        return ended;
    }

    // First time (this process) a stopping attempt's writer node was seen unreachable; any
    // reachable sample resets it. In memory on purpose: a restart restarts the bound.
    const unreachableSince = new Map<string, number>();
    const removedSeen = new Set<string>();

    /** Did this stop inspection fail to reach the writer node (vs. reaching it and it not being quiescent yet)? */
    function inspectionUnreachable(outcome: { error?: unknown; receipt?: unknown }): boolean {
        if (outcome.error !== undefined) return true;
        const r = outcome.receipt as Record<string, unknown> | null | undefined;
        if (!r || typeof r !== 'object') return true;
        if (r.success === true) return false;
        return r.code === 'writer_checkpoint_pending'
            && (r.reason === 'worker_host_unresolved' || r.reason === 'strict_stop_peer_capability_unconfirmed' || r.reason === 'uncaptured_legacy_stop_identity');
    }

    /** Settle a stopping attempt whose writer node is gone/unreachable past the bound. Returns true when it settled. */
    function settleUnreachable(a: TurnAttempt, mode: 'unreachable_bound' | 'node_removed'): boolean {
        const stop = a.data.writerStop;
        if (!stop) return false;
        const eventId = `writer_unreachable:${stop.requestId}`;
        unreachableSettles.set(eventId, mode);
        try {
            const settled = observe({ eventId, kind: 'operator_status', source: 'scheduler', at: now(),
                observedBy: deps.selfDaemonId, sessionId: a.sessionId,
                attemptRef: { attemptId: a.attemptId, generation: a.generation },
                status: 'failed', reason: 'operator_update' });
            if (settled.rule !== 'writer_unreachable_settled') return false;
            // The returning node must not be able to keep reporting into a settled attempt.
            ports.revokeWorkerBind?.({ attemptId: a.attemptId, generation: a.generation, sessionId: a.sessionId, meshId: a.meshId,
                taskId: a.taskId, nodeId: a.nodeId, dispatchNonce: a.dispatchNonce, providerType: a.providerType,
                ownerDaemonId: a.ownerDaemonId, messageId: a.messageId, revokeBind: true, stopRequestId: stop.requestId });
            log.warn(`turn-ledger: stopping attempt ${a.attemptId} settled as writer_unreachable (${mode})`);
            return true;
        } finally { unreachableSettles.delete(eventId); }
    }

    function resolveAttempt(evidence: TurnEvidence): TurnAttempt | null {
        if (evidence.attemptRef) return store.getAttempt(evidence.attemptRef.attemptId);
        if (evidence.kind === 'dispatch_accepted') return store.getAttempt(`${evidence.scope}:${evidence.eventId}`);
        if (evidence.kind === 'hold_expired') return store.getAttempt(holdAttemptId(evidence.holdId));
        if (evidence.taskId) return store.findLatestAttemptForTask(null, evidence.taskId);
        return store.findOpenAttemptForSession(evidence.sessionId);
    }

    function evidenceRow(evidence: TurnEvidence, result: { verdict: ObserveVerdict; rule?: string; rejection?: string; fromState: string | null; toState: string | null; attempt: TurnAttempt | null; notes: string[] }, nowMs: number, opts: ObserveOptions, publish?: { meshId: string; entry: MeshTopicEntry }) {
        const attempt = result.attempt;
        const meshId = publish?.meshId ?? attempt?.meshId ?? opts.owner?.meshId ?? null;
        return {
            eventId: evidence.eventId,
            meshId,
            attemptId: attempt?.attemptId ?? evidence.attemptRef?.attemptId ?? null,
            generation: attempt?.generation ?? evidence.attemptRef?.generation ?? null,
            sessionId: evidence.sessionId,
            kind: evidence.kind,
            source: evidence.source,
            verdict: result.verdict === 'duplicate' ? 'recorded' as const : result.verdict,
            rule: result.rule ?? null,
            rejection: result.rejection ?? null,
            dedupeKey: evidence.eventId,
            fromState: result.fromState,
            toState: result.toState,
            payload: {
                ...(meshId ? { meshId } : {}),
                evidence,
                ...(opts.writerStopReceipt ? { writerStopReceipt: opts.writerStopReceipt } : {}),
                ...(result.notes.length > 0 ? { notes: result.notes } : {}),
                ...(opts.envelope ? { local: { envelope: opts.envelope } } : {}),
                ...(publish ? { entry: publish.entry } : {}),
            },
            observedBy: evidence.observedBy,
            srcWriter: opts.src?.writer ?? null,
            srcSeq: opts.src?.seq ?? null,
            publishState: publish ? 'pending' as const : 'none' as const,
            atMs: evidence.at,
            recordedAt: nowMs,
        };
    }

    interface Step { evidence: TurnEvidence; result: ReduceResult; host: TxnHostResult }

    /**
     * R9t/R13t commit a report R17g recorded earlier: the task's output version
     * takes the REPORT's local envelope (the primary evidence), not the idle
     * edge's / scheduler's that happened to trigger the commit.
     */
    function recordedReportEnvelope(attempt: TurnAttempt | null, evidence: TurnEvidence): TurnCompletionEnvelope | undefined {
        const report = attempt?.data.report;
        if (!attempt?.terminal || evidence.kind === 'worker_report' || !report || report.generation !== attempt.generation) return undefined;
        if (attempt.terminal.reason !== 'worker_reported') return undefined;
        const local = store.getEvent(report.eventId)?.payload.local;
        const envelope = local && typeof local === 'object' ? (local as { envelope?: unknown }).envelope : undefined;
        return envelope && typeof envelope === 'object' ? envelope as TurnCompletionEnvelope : undefined;
    }

    /** The report gate (R9r/R12r/R13r, R17g/R9t/R13t) is rare and load-bearing for diagnosis: always INFO. */
    function logReportGate(rule: string | undefined, attempt: TurnAttempt | null): void {
        if (!attempt || !rule || !REPORT_GATE_RULES.has(rule)) return;
        const who = `attempt ${attempt.attemptId} g${attempt.generation} (task ${attempt.taskId ?? '?'}, session ${attempt.sessionId})`;
        if (rule === 'R17g') log.info(`turn-ledger: worker report recorded while ${who} is still generating — awaiting the idle edge (await_end hold ${Math.round(policy.awaitEndMs / 1000)}s)`);
        else if (rule === 'R9t') log.info(`turn-ledger: idle edge after the worker report — ${who} committed from the report`);
        else if (rule === 'R13t') log.info(`turn-ledger: no idle edge within ${Math.round(policy.awaitEndMs / 1000)}s of the worker report — ${who} committed from the report`);
        else if (rule === 'R9r') log.info(`turn-ledger: idle end of ${who} awaits the worker report (await_report hold ${Math.round(policy.awaitReportMs / 1000)}s)`);
        else if (rule === 'R15p') log.info(`turn-ledger: transcript of ${who} reads finished but the worker has not ended its turn — awaiting the worker report (await_report hold ${Math.round(policy.awaitReportMs / 1000)}s)`);
        else if (rule === 'R12r') log.info(`turn-ledger: false idle: worker resumed — ${who} back to generating (falseIdleCount=${attempt.data.falseIdleCount ?? 0})`);
        else if (rule === 'R17c') log.info(`turn-ledger: invalid report for ${who} has a fixed correction deadline ${attempt.data.reportCorrection?.until ?? '?'}`);
        else if (rule === 'R13m') log.info(`turn-ledger: ${who} still filed no report after the nudge — failed (report_missing_timeout), not completed`);
        else if (rule === 'R13d') log.info(`turn-ledger: direct worker ${who} has no accepted report — incomplete; recover report_completion for this attempt`);
        else if (rule === 'R13c') log.info(`turn-ledger: correction deadline of ${who} expired — failed, no report recovery accepted`);
        else if (rule === 'R13z') log.info(`turn-ledger: probe deadline of ${who} expired without a fresh observation — failed inconclusive, not completed`);
        else if (rule === 'R13u') log.info(`turn-ledger: weak/await_report window of ${who} expired with liveness ${attempt.lastLiveness ?? '?'} — re-probing instead of committing (deferral ${attempt.data.unconfirmedEndDeferral?.count ?? 0})`);
        else if (rule === 'R13x') log.info(`turn-ledger: weak/await_report window of ${who} expired and liveness stayed ${attempt.lastLiveness ?? '?'} — failed (weak_end_liveness_unconfirmed), not completed`);
        else log.info(`turn-ledger: no worker report within ${Math.round(policy.awaitReportMs / 1000)}s — ${who} committed weak`);
    }

    /**
     * One reduce + persist step inside the caller's txn. Returns every step it
     * applied (a superseded plain attempt is a nested step) for the post-commit half.
     */
    function applyStep(evidence: TurnEvidence, attempt: TurnAttempt | null, opts: ObserveOptions, nowMs: number, nested = false): Step[] {
        const steps: Step[] = [];
        const holds = attempt ? store.activeHolds(attempt.attemptId) : [];
        let triggerBackgroundWorkProbe = false;
        if (
            attempt &&
            attempt.scope !== 'plain' &&
            (evidence.kind === 'turn_end' || evidence.kind === 'transcript_final') &&
            !(evidence.kind === 'turn_end' && (evidence.providerFailure || evidence.nativeOutcome === 'failed')) &&
            !(evidence.kind === 'transcript_final' && evidence.nativeMarker?.outcome === 'failed')
        ) {
            const released = deps.backgroundWorkReleased?.(attempt.attemptId, attempt.generation) === true;
            const bgDecision = evaluateTurnEndBackgroundWork({
                attempt,
                finalSummary: opts.envelope?.finalSummary,
                liveBackgroundProcesses: released
                    ? undefined
                    : deps.inspectBackgroundProcesses?.(evidence.sessionId, { startedAfterMs: backgroundWorkBaselineMs(attempt) }),
                ...(released ? { released: true } : {}),
            });
            if (!bgDecision.complete) {
                triggerBackgroundWorkProbe = true;
                const base = {
                    eventId: evidence.eventId,
                    at: evidence.at,
                    source: evidence.source,
                    sessionId: evidence.sessionId,
                    observedBy: evidence.observedBy,
                    ...(evidence.attemptRef ? { attemptRef: evidence.attemptRef } : {}),
                    ...(evidence.taskId ? { taskId: evidence.taskId } : {}),
                };
                if (attempt.state === 'finalizing') {
                    evidence = {
                        ...base,
                        at: Math.max(evidence.at, (attempt.weakSince ?? 0) + 1),
                        kind: 'turn_started',
                        retro: true,
                    };
                } else {
                    evidence = {
                        ...base,
                        kind: 'liveness',
                        result: 'alive',
                        probeStartedAtMs: evidence.at,
                    };
                }
            }
        }
        // A generating worker holding a live (unreleased) background process is working, not hung:
        // the stall ceiling re-arms instead of reclaiming (the background guard releases a truly idle one).
        const stallWithLiveBackgroundWork = !!attempt && evidence.kind === 'hold_expired' && evidence.reason === 'stall_ceiling'
            && deps.backgroundWorkReleased?.(attempt.attemptId, attempt.generation) !== true
            && (deps.inspectBackgroundProcesses?.(evidence.sessionId, { startedAfterMs: backgroundWorkBaselineMs(attempt) })?.length ?? 0) > 0;
        const hardCeilingActive = !!attempt && evidence.kind === 'hold_expired' && evidence.reason === 'hard_ceiling'
            && (() => { const at = deps.ptyOutputAt?.(evidence.sessionId); return typeof at === 'number' && nowMs - at <= policy.hardCeilingActivityGraceMs; })();
        let result = reduce({ attempt, holds, evidence, policy, nowMs, stopConfirmed: confirmedStops.has(evidence.eventId),
            ...(stallWithLiveBackgroundWork ? { backgroundWorkLive: true } : {}),
            ...(hardCeilingActive ? { hardCeilingActive: true } : {}),
            ...(forcedStops.has(evidence.eventId) ? { writerForced: true } : {}),
            ...(unreachableSettles.has(evidence.eventId) ? { writerUnreachable: unreachableSettles.get(evidence.eventId)! } : {}) });
        if (triggerBackgroundWorkProbe && attempt) {
            result = {
                ...result,
                effects: [
                    ...result.effects,
                    { kind: 'probe', attemptId: attempt.attemptId, sessionId: attempt.sessionId },
                ],
            };
        }
        const opened = !attempt && result.attempt && result.verdict === 'applied';
        // The daemon that reduces an attempt into existence owns it (the reducer
        // stamps observedBy, which for ingested evidence is the remote observer).
        if (opened && result.attempt) result = { ...result, attempt: { ...result.attempt, ownerDaemonId: deps.selfDaemonId } };
        // A superseded plain turn is closed, not stopped: its session is the one
        // receiving the new dispatch.
        if (nested) result = { ...result, effects: result.effects.filter((e) => e.kind !== 'cancel_dispatch') };

        // ≤1 open attempt per session (ux_turn_attempts_open_session). A plain
        // attempt yields to a dispatch (superseded); an open mesh attempt refuses it.
        // Checked whenever an open attempt LANDS on a session: when it is opened,
        // and when an applied step moves it onto another session (`delivered`
        // to the session that took the prompt, `session_rebound`) — without the
        // second case a delivery onto a session with an open plain turn tripped
        // the unique index instead of superseding the plain turn.
        const moved = !!attempt && !!result.attempt && result.verdict === 'applied'
            && !result.attempt.terminal && result.attempt.sessionId !== attempt.sessionId;
        if ((opened || moved) && result.attempt && !nested) {
            const conflicting = store.findOpenAttemptForSession(result.attempt.sessionId);
            if (conflicting && conflicting.attemptId !== result.attempt.attemptId) {
                if (conflicting.scope === 'plain') {
                    const supersede: TurnEvidence = {
                        eventId: `${evidence.eventId}#supersede:${conflicting.attemptId}`,
                        at: evidence.at, source: 'dispatch', sessionId: conflicting.sessionId, observedBy: evidence.observedBy,
                        attemptRef: { attemptId: conflicting.attemptId, generation: conflicting.generation },
                        kind: 'cancel', reason: 'superseded',
                    };
                    steps.push(...applyStep(supersede, conflicting, {}, nowMs, true));
                } else {
                    log.warn(`turn-ledger: refused ${evidence.kind} ${evidence.eventId} — session ${conflicting.sessionId} already holds open attempt ${conflicting.attemptId}`);
                    result = { attempt: null, holds: [], effects: [{ kind: 'record', note: 'open_attempt_conflict' }], verdict: 'rejected', rejection: 'illegal_transition' };
                }
            }
        }

        const next = result.attempt;
        if (result.verdict === 'applied' && next) {
            store.upsertAttempt(next, nowMs);
            store.syncHolds(next.attemptId, result.holds, nowMs);
        }
        const inserted = store.recordEvidence(evidenceRow(evidence, {
            verdict: result.verdict,
            ...(result.rule ? { rule: result.rule } : {}),
            ...(result.rejection ? { rejection: result.rejection } : {}),
            fromState: attempt?.state ?? null,
            toState: next?.state ?? null,
            attempt: next ?? attempt,
            notes: recordNotes(result.effects),
        }, nowMs, opts));
        if (!inserted) {
            // The PK check above ran outside this txn; a concurrent observe of the
            // same eventId got here first. Abort: the other call owns the effects.
            throw new DuplicateEvidence(evidence.eventId);
        }
        const subject = next ?? attempt;
        if (result.verdict === 'rejected' || !subject) {
            steps.push({ evidence, result, host: { terminalTasks: [] } });
            return steps;
        }

        // Derived rows for applied AND recorded verdicts (R27's late_completion
        // notice and R28a's cancel ride a recorded verdict).
        for (const row of effectEventRows({ evidence, attempt: subject, effects: result.effects, nowMs, observedBy: evidence.observedBy })) {
            if (!store.insertEvent(row)) {
                // UNIQUE(attempt, generation, kind, dedupe): a second `committed` row
                // for one generation is the exactly-one-commit invariant breaking.
                if (row.kind === 'committed') throw new Error(`turn-ledger invariant: second commit for ${subject.attemptId} g${row.generation}`);
            }
        }
        const envelope = recordedReportEnvelope(next, evidence) ?? opts.envelope;
        const host = result.verdict === 'applied' && next
            ? applyHostEffects(deps.host ?? null, result.effects, { attempt: next, evidence, nowMs, ...(envelope ? { envelope } : {}) })
            : { terminalTasks: [] };
        steps.push({ evidence, result, host });
        return steps;
    }

    function forward(evidence: TurnEvidence, owner: { daemonId: string; meshId: string }, nowMs: number, opts: ObserveOptions): ObserveResult {
        const ref = evidence.attemptRef;
        if (!ref) {
            txn(() => store.insertEvent(evidenceRow(evidence, { verdict: 'rejected', rejection: 'no_attempt', fromState: null, toState: null, attempt: null, notes: ['forward_without_attempt_ref'] }, nowMs, opts)));
            counters.rejected++;
            return { verdict: 'rejected', rejection: 'no_attempt', attempt: null, effects: [] };
        }
        const entry = buildForwardedEvidenceEntry(evidence, { attemptId: ref.attemptId, generation: ref.generation, ownerDaemonId: owner.daemonId });
        txn(() => store.insertEvent(evidenceRow(evidence, { verdict: 'forwarded', fromState: null, toState: null, attempt: null, notes: [] }, nowMs, opts, { meshId: owner.meshId, entry })));
        counters.forwarded++;
        if (autoFlush) afterBridgeCommit(deps.db, () => { void flushPublish(); });
        return { verdict: 'forwarded', attempt: null, effects: [] };
    }

    function observe(evidence: TurnEvidence, opts: ObserveOptions = {}): ObserveResult {
        counters.observed++;
        if (!isTurnEvidence(evidence)) {
            counters.rejected++;
            log.error(`turn-ledger: refused malformed evidence (${String((evidence as { kind?: unknown })?.kind)}) — fails the mesh-shared content guard`);
            return { verdict: 'rejected', rejection: 'invalid_evidence', attempt: null, effects: [] };
        }
        if (store.hasEvent(evidence.eventId)) {
            counters.duplicates++;
            return { verdict: 'duplicate', attempt: null, effects: [] };
        }
        const nowMs = now();
        const attempt = resolveAttempt(evidence);
        // Reduce only what this daemon owns; forward the rest to the owner.
        const ownerDaemonId = attempt ? attempt.ownerDaemonId : opts.owner?.daemonId;
        const ownerMeshId = attempt?.meshId ?? opts.owner?.meshId;
        if (ownerDaemonId && !daemonIdsEquivalent(ownerDaemonId, deps.selfDaemonId) && ownerMeshId) {
            return forward(evidence, { daemonId: ownerDaemonId, meshId: ownerMeshId }, nowMs, opts);
        }

        let steps: Step[];
        try {
            steps = txn(() => applyStep(evidence, attempt, opts, nowMs));
        } catch (error) {
            if (error instanceof DuplicateEvidence) {
                counters.duplicates++;
                return { verdict: 'duplicate', attempt: null, effects: [] };
            }
            throw error;
        }
        const { result } = steps[steps.length - 1]!;
        if (result.verdict === 'applied') counters.applied++;
        else if (result.verdict === 'recorded') counters.recorded++;
        else counters.rejected++;

        // ── post-commit (nested supersede steps first, in apply order) ──
        let publish = false;
        for (const step of steps) {
            if (step.result.verdict === 'rejected') continue;
            logReportGate(step.result.rule, step.result.attempt);
            afterBridgeCommit(deps.db, () => {
            const post = runPostCommitEffects(ports, step.result.effects, {
                settleWriterStop,
                attempt: step.result.attempt,
                nowMs,
                terminalTasks: step.host.terminalTasks,
                onError: (kind, error) => {
                    counters.postCommitFailed++;
                    log.error(`turn-ledger: post-commit ${kind} failed for ${step.evidence.eventId}: ${error instanceof Error ? error.message : String(error)}`);
                },
                onSkip: (kind, detail) => {
                    log.info(`turn-ledger: post-commit ${kind} skipped for ${step.evidence.eventId}: ${detail}`);
                },
            });
            counters.missingPorts += post.missingPort;
            });
            if (isPublishableAttempt(step.result.attempt)) publish = true;
            for (const effect of step.result.effects) {
                if (effect.kind !== 'reevaluate' || !effect.evidenceId) continue;
                const held = store.getEvent(effect.evidenceId)?.payload.evidence;
                const again = isTurnEvidence(held) ? forceLiveFalse(held, `${effect.evidenceId}#reeval:${step.evidence.eventId}`) : null;
                if (again) observe(again, opts);
            }
        }
        if (autoFlush && publish) afterBridgeCommit(deps.db, () => { void flushPublish(); });
        return {
            verdict: result.verdict,
            ...(result.rule ? { rule: result.rule } : {}),
            ...(result.rejection ? { rejection: result.rejection } : {}),
            attempt: result.attempt,
            effects: result.effects,
        };
    }

    function notifyMeshEvent(notice: MeshEventNotice): { eventId: string; inserted: boolean } {
        const eventId = notice.eventId ?? `mesh_event:${randomUUID()}`;
        const at = notice.at ?? now();
        const notifyKind: NotifyKind = notice.notify ?? 'mesh_event';
        const entry: MeshTopicEntry = {
            v: MESH_TOPIC_PROTOCOL_VERSION,
            eventId,
            at,
            k: 'turn.notify',
            ...(notice.attemptId ? { attemptId: notice.attemptId } : {}),
            notify: notifyKind,
            targetDaemonId: notice.targetDaemonId,
            ...(notice.targetSessionId ? { targetSessionId: notice.targetSessionId } : {}),
            ...(notice.taskId ? { taskId: notice.taskId } : {}),
        };
        const inserted = txn(() => store.insertEvent({
            eventId,
            meshId: notice.meshId,
            attemptId: notice.attemptId ?? null,
            generation: null,
            sessionId: notice.targetSessionId ?? '',
            kind: 'notify',
            source: 'mesh_event',
            verdict: 'applied',
            dedupeKey: eventId,
            payload: {
                meshId: notice.meshId,
                notify: notifyKind,
                event: notice.event,
                entry,
                ...(notice.ref ? { ref: notice.ref } : {}),
                ...(notice.payload !== undefined ? { local: { payload: notice.payload } } : {}),
            },
            publishState: 'pending',
            atMs: at,
            recordedAt: now(),
        }));
        if (inserted && autoFlush) afterBridgeCommit(deps.db, () => { void flushPublish(); });
        return { eventId, inserted };
    }

    function claimDelivery(input: { writer: string; seq: number; meshId?: string | null; sessionId: string; outcome?: string; wakeKey?: string; noticeOperationId?: string }): boolean {
        const nowMs = now();
        return txn(() => store.insertEvent({
            eventId: deliveryClaimId(input.meshId, input.writer, input.seq),
            meshId: input.meshId ?? null,
            attemptId: null,
            generation: null,
            sessionId: input.sessionId,
            kind: 'delivered',
            source: 'input_service',
            verdict: 'recorded',
            dedupeKey: input.meshId ? `${input.meshId}:${input.writer}:${input.seq}` : `${input.writer}:${input.seq}`,
            payload: { ...(input.meshId ? { meshId: input.meshId } : {}), ...(input.outcome ? { outcome: input.outcome } : {}), ...(input.wakeKey ? { wakeKey: input.wakeKey } : {}), ...(input.noticeOperationId ? { noticeOperationId: input.noticeOperationId } : {}) },
            srcWriter: input.writer,
            srcSeq: input.seq,
            publishState: 'none',
            atMs: nowMs,
            recordedAt: nowMs,
        }));
    }

    // ── publish (C7-1) ───────────────────────────────────────────────────

    let flushing: Promise<PublishReport> | null = null;
    let flushAgain = false;

    function publishable(row: TurnEventRow): { meshId: string; entry: MeshTopicEntry; ref?: SummaryRef } | null {
        const entry = row.payload.entry as MeshTopicEntry | undefined;
        const meshId = row.meshId ?? (typeof row.payload.meshId === 'string' ? row.payload.meshId : null);
        if (!entry || !meshId) return null;
        const ref = row.payload.ref as SummaryRef | undefined;
        return { meshId, entry: compactEntryEventId(entry), ...(ref ? { ref } : {}) };
    }

    // Rows written before the id fix (and any future long producer id) carry an
    // eventId over the topic's 256-char identifier limit: shorten it deterministically
    // (stable across retries) instead of leaving the row refused forever.
    function compactEntryEventId(entry: MeshTopicEntry): MeshTopicEntry {
        if (typeof entry.eventId !== 'string' || entry.eventId.length <= MAX_TOPIC_EVENT_ID) return entry;
        const digest = createHash('sha1').update(entry.eventId).digest('hex').slice(0, 16);
        return { ...entry, eventId: `${entry.eventId.slice(0, MAX_TOPIC_EVENT_ID - 17)}#${digest}` } as MeshTopicEntry;
    }

    async function drain(): Promise<PublishReport> {
        const report: PublishReport = { published: 0, failed: 0, pending: 0 };
        const publisher = deps.publisher;
        if (!publisher) {
            report.pending = store.countPendingPublish();
            return report;
        }
        // Per-mesh head-of-line: one failed append blocks only its own mesh for
        // this pass, so a sealed/broken topic cannot reorder or starve others.
        const blocked = new Set<string>();
        for (;;) {
            flushAgain = false;
            const rows = store.pendingPublish(PUBLISH_BATCH);
            let progressed = 0;
            for (const row of rows) {
                const target = publishable(row);
                if (!target) {
                    log.error(`turn-ledger: pending row ${row.eventId} has no publishable entry — left pending`);
                    continue;
                }
                if (blocked.has(target.meshId)) continue;
                try {
                    const id = await publisher.publish(target.meshId, target.entry, target.ref ? { ref: target.ref } : undefined);
                    store.markPublished(row.eventId, id.writer, id.seq);
                    report.published++;
                    counters.published++;
                    progressed++;
                } catch (error) {
                    if ((error as { code?: unknown } | null)?.code === 'content_guard') {
                        // Permanent: the entry itself is invalid, retrying cannot help and would
                        // head-of-line block the mesh. Park the row as local-only and say so once.
                        store.markPublishRefused(row.eventId);
                        report.failed++;
                        counters.publishFailed++;
                        log.error(`turn-ledger: publish refused permanently mesh=${target.meshId} eventId=${row.eventId.slice(0, 120)}: entry fails the content-boundary guard — row parked as local-only (publish_state=none)`);
                        continue;
                    }
                    blocked.add(target.meshId);
                    report.failed++;
                    counters.publishFailed++;
                    log.error(`turn-ledger: publish failed mesh=${target.meshId} eventId=${row.eventId}: ${error instanceof Error ? error.message : String(error)} — stays pending`);
                }
            }
            if (!flushAgain && (rows.length < PUBLISH_BATCH || progressed === 0)) break;
        }
        report.pending = store.countPendingPublish();
        return report;
    }

    function flushPublish(): Promise<PublishReport> {
        if (flushing) {
            flushAgain = true;
            return flushing;
        }
        // A flush requested after drain() left its loop but before `flushing`
        // cleared (two observes in one tick) must not be lost: re-drain while
        // one was requested. (C-W3: without this a commit observed in the same
        // tick as its predecessor stayed `pending` until the next tick's republish.)
        flushing = (async () => {
            let report: PublishReport;
            do {
                flushAgain = false;
                report = await drain();
            } while (flushAgain);
            return report;
        })().finally(() => { flushing = null; });
        return flushing;
    }

    return {
        maintenanceInventory:()=>({flushing:flushing!==null,flushAgain}),
        store,
        selfDaemonId: deps.selfDaemonId,
        incarnationStartedAt,
        observe,
        async resumeStoppingWriters(attemptId?: string) {
            const nowMs = now();
            const stillStopping = new Set<string>();
            for (const a of store.listOpenAttempts({ ownerDaemonId: deps.selfDaemonId })) {
                if ((attemptId && a.attemptId !== attemptId) || a.state !== 'stopping' || !a.data.writerStop) continue;
                const backoffKey = `${a.attemptId}:${a.data.writerStop.requestId}`;
                stillStopping.add(backoffKey);
                // Bounded wait: past the force bound the stop is forced and settled, never retried again.
                if (ports.forceStopWriter && policy.stoppingForceAfterMs > 0
                    && nowMs - a.data.writerStop.requestedAt >= policy.stoppingForceAfterMs) {
                    const base: CancelDispatchRequest = { attemptId: a.attemptId, generation: a.generation,
                        sessionId: a.sessionId, meshId: a.meshId, taskId: a.taskId, nodeId: a.nodeId,
                        dispatchNonce: a.dispatchNonce, providerType: a.providerType, ownerDaemonId: a.ownerDaemonId,
                        messageId: a.messageId, revokeBind: false, stopRequestId: a.data.writerStop.requestId };
                    if (await forceSettle(a, base)) {
                        stopInspectBackoff.delete(backoffKey); unreachableSince.delete(backoffKey); removedSeen.delete(backoffKey);
                        continue;
                    }
                }
                // Repeated unsettled inspections back off; an explicit attempt is probed now.
                const backoff = stopInspectBackoff.get(backoffKey);
                if (!attemptId && backoff && nowMs < backoff.nextDueAt) continue;
                const request: CancelDispatchRequest = { attemptId: a.attemptId, generation: a.generation,
                    sessionId: a.sessionId, meshId: a.meshId, taskId: a.taskId, nodeId: a.nodeId,
                    dispatchNonce: a.dispatchNonce,
                    providerType: a.providerType, ownerDaemonId: a.ownerDaemonId, messageId: a.messageId,
                    revokeBind: false, stopRequestId: a.data.writerStop.requestId, inspectOnly: true,
                    ...(attemptPromptNeverConsumed(a) ? { promptNeverConsumed: true } : {}) };
                let outcome: { error?: unknown; receipt?: unknown } = {};
                try {
                    let receipt = await ports.cancelDispatch?.(request);
                    // The bounded tries can all die in a transport outage or a restart of the
                    // writer's daemon. Once the writer answers that no exact stop ever reached
                    // it, send one: inspecting alone can never settle a live writer.
                    if ((receipt as { reason?: unknown } | null | undefined)?.reason === 'exact_stop_never_attempted') {
                        log.warn(`turn-ledger: exact stop never reached the writer of ${a.attemptId}; sending it now`);
                        receipt = await ports.cancelDispatch?.({ ...request, inspectOnly: false });
                        const answer = receipt as { success?: unknown; reason?: unknown } | null | undefined;
                        if (answer?.success !== true) log.warn(`turn-ledger: exact stop of ${a.attemptId} refused by the writer's host: ${String(answer?.reason ?? 'no reason given')}`);
                    }
                    outcome = { receipt }; settleWriterStop(request, receipt);
                }
                catch (error) { outcome = { error }; log.warn(`writer checkpoint remains pending: ${String(error)}`); }
                if (store.getAttempt(a.attemptId)?.state === 'stopping') {
                    const removed = !!a.meshId && !!a.nodeId && ports.writerNodeRemoved?.({ meshId: a.meshId, nodeId: a.nodeId }) === true;
                    if (removed) {
                        // Two consecutive sightings: a transiently incomplete membership cache must not settle a live writer.
                        if (!removedSeen.has(backoffKey)) removedSeen.add(backoffKey);
                        else if (settleUnreachable(a, 'node_removed')) { unreachableSince.delete(backoffKey); removedSeen.delete(backoffKey); continue; }
                    }
                    else if (removedSeen.delete(backoffKey), inspectionUnreachable(outcome)) {
                        const since = unreachableSince.get(backoffKey) ?? nowMs;
                        unreachableSince.set(backoffKey, since);
                        if (policy.stoppingUnreachableMaxMs > 0 && nowMs - since >= policy.stoppingUnreachableMaxMs
                            && settleUnreachable(a, 'unreachable_bound')) { unreachableSince.delete(backoffKey); continue; }
                    } else unreachableSince.delete(backoffKey);
                    const unsettled = (backoff?.unsettled ?? 0) + 1;
                    stopInspectBackoff.set(backoffKey, { unsettled, nextDueAt: now() + stopInspectDelayMs(unsettled) });
                } else stopInspectBackoff.delete(backoffKey);
            }
            if (!attemptId) {
                for (const key of [...stopInspectBackoff.keys()]) if (!stillStopping.has(key)) stopInspectBackoff.delete(key);
                for (const key of [...unreachableSince.keys()]) if (!stillStopping.has(key)) unreachableSince.delete(key);
                for (const key of [...removedSeen]) if (!stillStopping.has(key)) removedSeen.delete(key);
            }
        },
        notifyMeshEvent,
        claimDelivery,
        isTerminal: (attemptId) => store.isTerminal(attemptId),
        getAttempt: (attemptId) => store.getAttempt(attemptId),
        openAttemptForSession: (sessionId) => store.findOpenAttemptForSession(sessionId),
        sessionIdFor: (attemptId) => store.sessionIdForAttempt(attemptId),
        expiredHoldEvidence: (nowMs = now()) => expireHolds(store.dueHolds(nowMs, 500, deps.selfDaemonId), nowMs, {
            observedBy: deps.selfDaemonId,
            sessionIdFor: (attemptId) => store.sessionIdForAttempt(attemptId),
        }),
        sweepExpiredHolds(nowMs = now()) {
            return expireHolds(store.dueHolds(nowMs, 500, deps.selfDaemonId), nowMs, {
                observedBy: deps.selfDaemonId,
                sessionIdFor: (attemptId) => store.sessionIdForAttempt(attemptId),
            }).map((evidence) => observe(evidence));
        },
        nextHoldDeadline: (afterMs) => store.nextHoldDeadline(deps.selfDaemonId, afterMs),
        flushPublish,
        republishPending: flushPublish,
        pendingPublishCount: (olderThanMs) => store.countPendingPublish(olderThanMs),
        counters: () => ({ ...counters }),
    };
}

const STOP_INSPECT_BACKOFF_BASE_MS = 60_000;
const STOP_INSPECT_BACKOFF_CAP_MS = 600_000;

class DuplicateEvidence extends Error {
    constructor(eventId: string) {
        super(`duplicate evidence ${eventId}`);
    }
}

