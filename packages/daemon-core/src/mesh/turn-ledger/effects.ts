// ---------------------------------------------------------------------------
// turn-ledger/effects — reducer effects → (in-txn rows + host writes) and
// (post-commit executors)
// ---------------------------------------------------------------------------
// Wiring-unification C2 write path (C-W2). The reducer (reducer.ts) only
// DECIDES; this module turns its `TurnEffect[]` into:
//
//   1. `turn_events` rows written inside the ledger txn — the audit trail and,
//      for mesh scopes, the durable PUBLISH QUEUE (`publish_state='pending'`
//      rows carrying a content-free `MeshTopicEntry` in `payload_json.entry`);
//   2. `mesh_queue` writes through a `TurnTxnHost` inside the SAME txn
//      (`queue_status`, `task_terminal`);
//   3. post-commit executors (`TurnLedgerPorts`) for everything that cannot be
//      transactional: bus emit, dispatch cancel + worker-bind revoke, attempt
//      ref release, redeliver, probe, and the task-terminal post-commit cleanup.
//
// Effect → store mapping (brief §4):
//   commit              → `committed` row (UNIQUE per attempt+generation: a
//                         second commit aborts the txn) + turn.committed entry
//   notify_coordinator  → `notify` row + turn.notify entry (+ append ref)
//   hold / release_hold → turn_holds (ledger.ts syncs the reducer's hold set)
//   reclaim             → `reclaim` row (audit)
//   cancel_dispatch     → `cancel_dispatch` row — THE in-txn record of the
//                         g−1 cut and its worker-bind revoke; executor post-commit
//   redeliver           → `redeliver` row; executor post-commit
//   record              → notes on the evidence row (no extra row)
//   release_attempt_ref → executor only
//   queue_status        → host: 'pending' = reclaim requeue; terminal = carried
//                         by task_terminal (one choke-point call per commit)
//   task_terminal       → host: output version + row flip in-txn, cleanup post-commit
//   bus                 → executor only
//   probe / reevaluate  → executor (probe port) / ledger re-observe
//
// Plain scope never publishes (C10-4): local-only rows, publish_state 'none'.
// ---------------------------------------------------------------------------

import {
    MESH_TOPIC_PROTOCOL_VERSION,
    projectTurnEvidenceEntry,
    type MeshTopicEntry,
    type NotifyKind,
    type SummaryRef,
    type TurnEvidence,
} from '@adhdev/mesh-shared';
import type { TurnEventInsert } from './store.js';
import type { TurnAttempt, TurnBusEvent, TurnEffect, TurnState } from './types.js';

type CommitEffect = Extract<TurnEffect, { kind: 'commit' }>;
type NotifyEffect = Extract<TurnEffect, { kind: 'notify_coordinator' }>;
type CancelDispatchEffect = Extract<TurnEffect, { kind: 'cancel_dispatch' }>;
type RedeliverEffect = Extract<TurnEffect, { kind: 'redeliver' }>;
type QueueStatusEffect = Extract<TurnEffect, { kind: 'queue_status' }>;
type TaskTerminalEffect = Extract<TurnEffect, { kind: 'task_terminal' }>;

/** Local-only completion envelope a producer may attach (never published). */
export interface TurnCompletionEnvelope {
    workerResult?: unknown;
    finalSummary?: string;
    artifacts?: unknown;
    evidence?: unknown;
    nodeId?: string;
    providerType?: string;
    completedAt?: string;
    /**
     * Deliver-time render context (C-W3): the node label and the content-free
     * completion scalars `turn-ledger/format.ts` renders from, plus any local
     * text. Stored on the evidence row's `payload_json.local` — never published.
     */
    notice?: Record<string, unknown>;
}

/** In-txn writes outside the turn tables (mesh_queue, mesh_task_outputs). */
export interface TurnTxnHost {
    /** `queue_status: 'pending'` (reclaim requeue). Terminal statuses arrive via taskTerminal. */
    requeue(e: QueueStatusEffect & { status: 'pending' }, ctx: TxnEffectContext): void;
    /** The terminal choke point (output version, row flip). Returns whether the row transitioned. */
    taskTerminal(e: TaskTerminalEffect, ctx: TxnEffectContext): { transitioned: boolean };
}

interface TxnEffectContext {
    attempt: TurnAttempt;
    evidence: TurnEvidence;
    nowMs: number;
    envelope?: TurnCompletionEnvelope;
}

/** A cancel the executor must carry out (local withdraw/stop or remote stop_cli). */
export interface CancelDispatchRequest {
    attemptId: string;
    generation: number;
    sessionId: string;
    dispatchNonce: number | null;
    messageId: string | null;
    meshId: string | null;
    taskId: string | null;
    nodeId: string | null;
    providerType: string | null;
    ownerDaemonId: string | null;
    stopRequestId?: string;
    inspectOnly?: boolean;
    /** Owner decision: past the force bound the host ends the session by exact compare-and-stop, tree ambiguity notwithstanding. */
    force?: boolean;
    /**
     * The owner's ledger has no sign this generation's prompt was ever taken: not consumed, no
     * activity, no liveness answer, no suspension, no report. The worker may then fall back to the
     * host's compare-and-stop when the exact native stop cannot prove its writer (see
     * neverStartedFallback in commands/mesh-writer-stop.ts). Not part of the stop capture key.
     */
    promptNeverConsumed?: boolean;
    revokeBind: boolean;
}

/** The attempt's current generation shows no sign its prompt was taken (see `promptNeverConsumed`). */
export function attemptPromptNeverConsumed(attempt: TurnAttempt | null): boolean {
    return !!attempt && attempt.consumedAt === null && attempt.lastActivityAt === null
        && attempt.lastLiveness === null && attempt.suspension === null && !attempt.data.report;
}

/** Post-commit executors. Every port is optional: an absent port is a no-op + counter. */
export interface TurnLedgerPorts {
    /** B1 bus emit of a turn phase (C-W5 projects `committed` onto the wire). */
    bus?(event: TurnBusEvent, at: number): void;
    /** Local `SessionInputService.withdraw(messageId)` / `stop_cli`, or remote `dispatchMeshCommand(..., 'stop_cli')`. */
    cancelDispatch?(request: CancelDispatchRequest): unknown | Promise<unknown>;
    /**
     * Force-end a writer whose stop stayed unsettled past `stoppingForceAfterMs`. Same envelope as
     * `cancelDispatch` with `force: true`; a `success` reply ends the stop as quiescent, anything
     * else settles the attempt as unreachable. Absent port = never forced.
     */
    forceStopWriter?(request: CancelDispatchRequest): unknown | Promise<unknown>;
    /** True when `nodeId` is no longer a member of the mesh (the writer can never be asked to stop). */
    writerNodeRemoved?(e: { meshId: string; nodeId: string }): boolean;
    /** Worker-bind + task-token revoke for a cut session (default: worker-mcp-isolation). */
    revokeWorkerBind?(request: CancelDispatchRequest): void;
    /** The instance drops its `attemptRef` (C-W5). */
    releaseAttemptRef?(e: { attemptId: string; sessionId: string }): void;
    /** Same-generation resubmit of the dispatch messageId (D's SessionInputPort). */
    redeliver?(e: RedeliverEffect & { meshId: string | null; taskId: string | null; nodeId: string | null }): void | Promise<void>;
    /** Type a nudge into the worker session (report-missing R13q/R13d); idempotent by `messageId`. */
    nudgeWorker?(e: { attemptId: string; generation: number; sessionId: string; messageId: string; text: string }): void | Promise<unknown>;
    /** Scheduler probe now (C-W4 probeDue). */
    probe?(e: { attemptId: string; sessionId: string; meshId: string | null; taskId: string | null }): void;
    /** Task-terminal post-commit: token expiry, mailbox discard. */
    afterTaskTerminal?(meshId: string, taskId: string): void;
}

// ─── row + entry construction ─────────────────────────────────────────────

export function isPublishableAttempt(attempt: TurnAttempt | null): attempt is TurnAttempt & { meshId: string } {
    return !!attempt && attempt.scope !== 'plain' && typeof attempt.meshId === 'string' && attempt.meshId.length > 0;
}

const TERMINAL_NOTIFY: ReadonlySet<NotifyKind> = new Set<NotifyKind>(['completed', 'blocked', 'failed', 'cancelled', 'stopped']);

export function commitEventId(evidenceEventId: string): string {
    return `${evidenceEventId}#committed`;
}

export function notifyEventId(evidenceEventId: string, notify: NotifyKind): string {
    return `${evidenceEventId}#notify:${notify}`;
}

export function buildCommittedEntry(effect: CommitEffect, attempt: TurnAttempt, eventId: string, at: number): Extract<MeshTopicEntry, { k: 'turn.committed' }> {
    return {
        v: MESH_TOPIC_PROTOCOL_VERSION,
        eventId,
        at,
        k: 'turn.committed',
        attemptId: effect.attemptId,
        generation: effect.generation,
        ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
        outcome: effect.outcome,
        strength: effect.strength,
        reason: effect.reason,
    };
}

export function buildNotifyEntry(effect: NotifyEffect, attempt: TurnAttempt, eventId: string, at: number): Extract<MeshTopicEntry, { k: 'turn.notify' }> {
    return {
        v: MESH_TOPIC_PROTOCOL_VERSION,
        eventId,
        at,
        k: 'turn.notify',
        attemptId: effect.attemptId,
        notify: effect.notify,
        targetDaemonId: effect.coordinatorDaemonId ?? attempt.ownerDaemonId,
        ...(effect.coordinatorSessionId ? { targetSessionId: effect.coordinatorSessionId } : {}),
        ...(effect.taskId ? { taskId: effect.taskId } : {}),
    };
}

/** Worker side: evidence for an attempt another daemon owns (verdict `forwarded`). */
export function buildForwardedEvidenceEntry(
    evidence: TurnEvidence,
    target: { attemptId: string; generation: number; ownerDaemonId: string },
): Extract<MeshTopicEntry, { k: 'turn.evidence' }> {
    return projectTurnEvidenceEntry(evidence, target);
}

function refOf(summary: SummaryRef | undefined): { ref: SummaryRef } | Record<string, never> {
    return summary ? { ref: summary } : {};
}

interface EffectRowsInput {
    evidence: TurnEvidence;
    /** Attempt AFTER the reduce step (null only for lane-none records). */
    attempt: TurnAttempt | null;
    effects: readonly TurnEffect[];
    nowMs: number;
    observedBy: string;
}

/**
 * The derived `turn_events` rows of one reduce step (the evidence row itself is
 * written by ledger.ts). Deterministic ids from the evidence eventId, so a
 * replayed observe collapses on the PK.
 */
export function effectEventRows(input: EffectRowsInput): TurnEventInsert[] {
    const { evidence, attempt, effects, nowMs, observedBy } = input;
    if (!attempt) return [];
    const publishable = isPublishableAttempt(attempt);
    const meshId = attempt.meshId;
    const base = {
        meshId,
        attemptId: attempt.attemptId,
        source: evidence.source,
        verdict: 'applied' as const,
        observedBy,
        atMs: evidence.at,
        recordedAt: nowMs,
    };
    const rows: TurnEventInsert[] = [];
    for (const effect of effects) {
        switch (effect.kind) {
            case 'commit': {
                const eventId = commitEventId(evidence.eventId);
                const entry = publishable ? buildCommittedEntry(effect, attempt, eventId, evidence.at) : undefined;
                rows.push({
                    ...base,
                    eventId,
                    generation: effect.generation,
                    sessionId: attempt.sessionId,
                    kind: 'committed',
                    dedupeKey: '',
                    toState: effect.outcome,
                    payload: { ...(meshId ? { meshId } : {}), outcome: effect.outcome, strength: effect.strength, reason: effect.reason, ...(entry ? { entry } : {}), ...refOf(effect.summary) },
                    publishState: publishable ? 'pending' : 'none',
                });
                break;
            }
            case 'notify_coordinator': {
                if (!publishable) break;
                const eventId = notifyEventId(evidence.eventId, effect.notify);
                const entry = buildNotifyEntry(effect, attempt, eventId, evidence.at);
                rows.push({
                    ...base,
                    eventId,
                    generation: effect.generation,
                    sessionId: attempt.sessionId,
                    kind: 'notify',
                    // One terminal notice per generation; repeatable notices are keyed by their cause.
                    dedupeKey: TERMINAL_NOTIFY.has(effect.notify) ? effect.notify : `${effect.notify}:${evidence.eventId}`,
                    payload: { meshId, notify: effect.notify, entry, ...refOf(effect.summary), ...(effect.textEventId ? { textEventId: effect.textEventId } : {}) },
                    publishState: 'pending',
                });
                break;
            }
            case 'reclaim':
                rows.push({
                    ...base,
                    eventId: `${evidence.eventId}#reclaim`,
                    generation: effect.toGeneration,
                    sessionId: attempt.sessionId,
                    kind: 'reclaim',
                    dedupeKey: `${effect.fromGeneration}->${effect.toGeneration}`,
                    payload: { ...(meshId ? { meshId } : {}), fromGeneration: effect.fromGeneration, toGeneration: effect.toGeneration, reason: effect.reason },
                    publishState: 'none',
                });
                break;
            case 'cancel_dispatch':
                rows.push({
                    ...base,
                    eventId: `${evidence.eventId}#cancel:${effect.generation}:${effect.sessionId}`,
                    generation: effect.generation,
                    sessionId: effect.sessionId,
                    kind: 'cancel_dispatch',
                    dedupeKey: `${effect.sessionId}:${evidence.eventId}`,
                    payload: {
                        ...(meshId ? { meshId } : {}),
                        messageId: effect.messageId ?? null,
                        revokeBind: effect.revokeBind === true,
                    },
                    publishState: 'none',
                });
                break;
            case 'redeliver':
                rows.push({
                    ...base,
                    eventId: `${evidence.eventId}#redeliver`,
                    generation: effect.generation,
                    sessionId: effect.sessionId,
                    kind: 'redeliver',
                    dedupeKey: evidence.eventId,
                    payload: { ...(meshId ? { meshId } : {}), messageId: effect.messageId },
                    publishState: 'none',
                });
                break;
            default:
                break;
        }
    }
    return rows;
}

/** Record notes carried by `record` effects (stored on the evidence row). */
export function recordNotes(effects: readonly TurnEffect[]): string[] {
    return effects.filter((e): e is Extract<TurnEffect, { kind: 'record' }> => e.kind === 'record').map((e) => e.note);
}

// ─── in-txn host effects ─────────────────────────────────────────────────

export interface TxnHostResult {
    /** Tasks whose queue row transitioned to terminal in this txn (post-commit drain targets). */
    terminalTasks: Array<{ meshId: string; taskId: string }>;
}

export function applyHostEffects(host: TurnTxnHost | null, effects: readonly TurnEffect[], ctx: TxnEffectContext): TxnHostResult {
    const terminalTasks: TxnHostResult['terminalTasks'] = [];
    if (!host) return { terminalTasks };
    for (const effect of effects) {
        if (effect.kind === 'queue_status' && effect.status === 'pending') {
            host.requeue(effect as QueueStatusEffect & { status: 'pending' }, ctx);
        } else if (effect.kind === 'task_terminal') {
            const { transitioned } = host.taskTerminal(effect, ctx);
            if (transitioned) terminalTasks.push({ meshId: effect.meshId, taskId: effect.taskId });
        }
    }
    return { terminalTasks };
}

// ─── post-commit executors ───────────────────────────────────────────────

interface PostCommitCounters {
    executed: number;
    missingPort: number;
    failed: number;
}

interface PostCommitContext {
    settleWriterStop?(request: CancelDispatchRequest, receipt: unknown): void;
    attempt: TurnAttempt | null;
    nowMs: number;
    terminalTasks: TxnHostResult['terminalTasks'];
    onError(effect: TurnEffect['kind'], error: unknown): void;
    /** An executor deliberately not run (with why) — one line per skip. */
    onSkip?(effect: TurnEffect['kind'], detail: string): void;
}

/**
 * Does this cancel name a session that was never bound — the sessionless direct
 * dispatch's placeholder?
 *
 * `mesh_send_task` without a `session_id` opens the direct attempt with
 * `sessionId = taskId` as a placeholder; only a `delivered` fact re-keys it to
 * the real session (`mark_delivered`). A refused dispatch (R24 `dispatch_failed`
 * → reclaim) therefore cuts "session <taskId>" — there is no such session
 * anywhere, and the stop executor used to fail on it (live:
 * `Remote stop of stale worker <taskId>… failed: cliType required`). The
 * attempt row carries no separate "session bound" fact that survives the
 * reclaim (`deliveredAt` is reset by it, and is also null for a real session
 * whose prompt is still queued), so the placeholder identity is the signal:
 * session ids and task ids are disjoint namespaces, so a cancel naming the
 * attempt's own task id can only be the placeholder.
 */
export function isUnboundPlaceholderCancel(request: CancelDispatchRequest): boolean {
    return !!request.taskId && request.sessionId === request.taskId;
}

function cancelRequest(effect: CancelDispatchEffect, attempt: TurnAttempt | null): CancelDispatchRequest {
    return {
        attemptId: effect.attemptId,
        generation: effect.generation,
        sessionId: effect.sessionId,
        messageId: effect.messageId ?? null,
        meshId: attempt?.meshId ?? null,
        taskId: attempt?.taskId ?? null,
        nodeId: attempt?.nodeId ?? null,
        providerType: attempt?.providerType ?? null,
        ownerDaemonId: attempt?.ownerDaemonId ?? null,
        dispatchNonce: attempt?.dispatchNonce ?? null,
        ...(effect.stopRequestId ? { stopRequestId: effect.stopRequestId } : {}),
        ...(effect.stopRequestId && attemptPromptNeverConsumed(attempt) ? { promptNeverConsumed: true } : {}),
        revokeBind: effect.revokeBind === true,
    };
}

/**
 * Run the non-transactional half of a committed step. Never throws: a failing
 * executor is reported through `ctx.onError` and counted — the ledger state it
 * follows is already durable, and every executor is idempotent or bounded
 * (cancel/revoke/release/redeliver are keyed by messageId/session).
 */
export function runPostCommitEffects(ports: TurnLedgerPorts, effects: readonly TurnEffect[], ctx: PostCommitContext): PostCommitCounters {
    const counters: PostCommitCounters = { executed: 0, missingPort: 0, failed: 0 };
    const run = (kind: TurnEffect['kind'], fn: (() => unknown) | undefined): void => {
        if (!fn) { counters.missingPort++; return; }
        try {
            const result = fn();
            if (result && typeof (result as Promise<unknown>).then === 'function') {
                (result as Promise<unknown>).then(undefined, (error: unknown) => { counters.failed++; ctx.onError(kind, error); });
            }
            counters.executed++;
        } catch (error) {
            counters.failed++;
            ctx.onError(kind, error);
        }
    };
    const attempt = ctx.attempt;
    for (const effect of effects) {
        switch (effect.kind) {
            case 'bus':
                run('bus', ports.bus ? () => ports.bus!(effect.event, ctx.nowMs) : undefined);
                break;
            case 'cancel_dispatch': {
                const request = cancelRequest(effect, attempt);
                // Revoke first: the cut worker must not report through the MCP in the
                // window before its cancel lands. Kept for an unbound placeholder too:
                // the direct arm mints the task token keyed to the placeholder
                // session at attempt creation, and this revoke is what expires it.
                if (request.revokeBind) run('cancel_dispatch', ports.revokeWorkerBind ? () => ports.revokeWorkerBind!(request) : undefined);
                if (isUnboundPlaceholderCancel(request)) {
                    // No session ever took this generation — nothing to withdraw or stop.
                    ctx.onSkip?.('cancel_dispatch', `attempt ${request.attemptId} g${request.generation} was never delivered to a session (placeholder session = task ${request.taskId}); no worker to stop`);
                    break;
                }
                run('cancel_dispatch', ports.cancelDispatch ? () => {
                    const result = ports.cancelDispatch!(request);
                    if (request.stopRequestId) return Promise.resolve(result).then(receipt => ctx.settleWriterStop?.(request, receipt));
                    return result;
                } : undefined);
                break;
            }
            case 'release_attempt_ref':
                run('release_attempt_ref', ports.releaseAttemptRef ? () => ports.releaseAttemptRef!({ attemptId: effect.attemptId, sessionId: effect.sessionId }) : undefined);
                break;
            case 'redeliver':
                run('redeliver', ports.redeliver ? () => ports.redeliver!({ ...effect, meshId: attempt?.meshId ?? null, taskId: attempt?.taskId ?? null, nodeId: attempt?.nodeId ?? null }) : undefined);
                break;
            case 'nudge_worker':
                run('nudge_worker', ports.nudgeWorker ? () => ports.nudgeWorker!({ attemptId: effect.attemptId, generation: effect.generation,
                    sessionId: effect.sessionId, messageId: effect.messageId, text: effect.text }) : undefined);
                break;
            case 'probe':
                run('probe', ports.probe ? () => ports.probe!({ attemptId: effect.attemptId, sessionId: effect.sessionId, meshId: attempt?.meshId ?? null, taskId: attempt?.taskId ?? null }) : undefined);
                break;
            default:
                break;
        }
    }
    for (const task of ctx.terminalTasks) {
        run('task_terminal', ports.afterTaskTerminal ? () => ports.afterTaskTerminal!(task.meshId, task.taskId) : undefined);
    }
    return counters;
}

/** States after which an attempt still owns a session (for the open-session constraint). */
export function isOpenState(state: TurnState): boolean {
    return state !== 'completed' && state !== 'blocked' && state !== 'failed' && state !== 'cancelled';
}
