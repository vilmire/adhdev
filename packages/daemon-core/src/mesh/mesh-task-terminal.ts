/**
 * The single transactional terminal choke point for a queue task.
 *
 * Every genuine terminal acceptance — a turn-ledger commit (through
 * `applyTaskTerminalInTxn`), a worker `report_completion`, an operator cancel,
 * and the queue-side policy terminals (retry cap / dispatch-failure cap /
 * park-retention expiry / dependency cascade) — lands here. Inside one
 * better-sqlite3 immediate transaction it:
 *
 *   1. Replay fence: a row ALREADY in this exact terminal is a duplicate — no
 *      new output version, nothing else happens.
 *   2. Persists the normalized completion envelope as the task's next immutable
 *      output version (append-only mesh_task_outputs).
 *   3. Flips the queue row to its terminal status and ends the dispatch window.
 *
 * After the commit: the task's worker tokens expire and any undelivered
 * worker mailbox memo is discarded (neither may outlive the task).
 *
 * Downstream consequences are NOT decided here: `depends_on` dependents are
 * gated by `taskDependenciesSatisfied` at claim time, and the failure policy
 * (block notice / cancel cascade) is applied by the queue module that owns it
 * (mesh-work-queue.ts propagateDependencyFailure).
 */

import { afterBridgeCommit } from './worker-bridge-transaction.js';
import { MeshRuntimeStore } from './mesh-runtime-store.js';
import { endTaskDispatchInFlight } from './mesh-task-inflight.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';
import { expireWorkerTaskTokensForAttempt, expireWorkerTaskTokensForTask } from './worker-mcp-isolation.js';
import { discardWorkerMailboxForTask } from './worker-mailbox.js';
import { canonicalJson } from './mesh-untrusted-evidence.js';
import { sha256Hex } from '../system/hash.js';
import { isRecoveredBlockedRevision, isStageBlockLocked, isStageImplReport, shouldHoldStageTerminal } from './stage-state.js';
import { stopLightWorkerSession } from './light-session-stop.js';
import { notifyStageChildTerminal, notifyStageImplCompleted } from './stage-hooks.js';

/** Terminal statuses the choke point accepts. */
export type MeshTerminalCommitStatus = 'completed' | 'blocked' | 'failed' | 'cancelled';

/** Normalized completion envelope input. Optional for non-completion terminals. */
export interface MeshTerminalCompletionEnvelope {
    workerResult?: unknown;
    finalSummary?: string;
    artifacts?: unknown;
    evidence?: unknown;
    nodeId?: string;
    providerType?: string;
    completedAt?: string;
}

/** The terminal-writer classes that reach the choke point (provenance / logging only). */
export type MeshTerminalCommitSource =
    | 'provider_event'
    | 'stall_reconcile'
    | 'cancellation'
    /** WORKER-MCP report_completion — fenced on the turn ledger by worker-report.ts before it lands here. */
    | 'worker_tool_report'
    /** A queue-side policy terminal (retry cap / dispatch-failure cap / park-retention expiry). */
    | 'queue_policy';

interface MeshTerminalCommitInput {
    meshId: string;
    taskId: string;
    status: MeshTerminalCommitStatus;
    sessionId?: string;
    attemptId?: string;
    occurredAtMs?: number;
    source: MeshTerminalCommitSource;
    reason?: string;
    envelope?: MeshTerminalCompletionEnvelope;
}

interface MeshTerminalCommitResult {
    /** The queue row after the transition (null when the task id is unknown). */
    entry: MeshWorkQueueEntry | null;
    /** False when the task is unknown. */
    committed: boolean;
    /** True when the row was ALREADY terminal with the same status — a replayed event. */
    duplicate: boolean;
    /** True when a stage-pipeline parent's intermediate `completed` was held (row stays `assigned`). */
    held?: boolean;
}

/**
 * THE terminal-acceptance entry point for queue-side writers. Synchronous: the
 * whole state change is one immediate transaction (a nested call under a
 * caller's queue lock degrades to a savepoint).
 */
export function commitTaskTerminal(terminal: MeshTerminalCommitInput): MeshTerminalCommitResult {
    const store = MeshRuntimeStore.getInstance();
    const nowIso = new Date(terminal.occurredAtMs ?? Date.now()).toISOString();
    let implReport = false;
    const result = store.transaction((): MeshTerminalCommitResult => {
        const entry = store.findQueueEntryById(terminal.meshId, terminal.taskId);
        if (!entry) return { entry: null, committed: false, duplicate: false };
        if (terminal.source === 'worker_tool_report' && isRecoveredBlockedRevision(entry, terminal.attemptId)) {
            return { entry, committed: false, duplicate: false };
        }
        if (store.turnStore().findLatestAttemptForTask(terminal.meshId, terminal.taskId)?.state === 'stopping') {
            return { entry, committed: false, duplicate: false };
        }
        if (entry.status === terminal.status) return { entry, committed: true, duplicate: true };
        // Review-in-task: a review-blocked row moves only by the pipeline (queue_policy) or a decide.
        if (terminal.source !== 'queue_policy' && isStageBlockLocked(entry, terminal.status)) return { entry, committed: false, duplicate: false };
        // Review-in-task: an intermediate stage report is not the task's end — hand it to the pipeline.
        if (shouldHoldStageTerminal(entry, terminal.status)) {
            implReport = isStageImplReport(entry);
            if (!terminal.attemptId || !entry.attemptId || entry.attemptId === terminal.attemptId) {
                endTaskDispatchInFlight(terminal.meshId, terminal.taskId);
            }
            return { entry, committed: true, duplicate: false, held: true };
        }
        applyTaskTerminalSteps(store, entry, terminal, nowIso);
        return { entry, committed: true, duplicate: false };
    });
    if (result.held) {
        if (implReport) afterBridgeCommit(store.db, () => notifyStageImplCompleted(terminal.meshId, terminal.taskId, terminal.attemptId));
        return result;
    }
    // Idempotent post-commit cleanup: the replay fence re-enters with
    // duplicate:true for an already-terminal row, so this may run more than once.
    if (result.committed) afterBridgeCommit(store.db, () => afterTaskTerminalCommitted(terminal.meshId, terminal.taskId));
    return result;
}

/** Steps 2-3 on a queue row known to be non-terminal-for-this-status. Inside the caller's txn. */
function applyTaskTerminalSteps(
    store: MeshRuntimeStore,
    entry: MeshWorkQueueEntry,
    terminal: MeshTerminalCommitInput,
    nowIso: string,
    attemptNo?: number,
): void {
    persistOutputVersion(store, terminal, nowIso, attemptNo);
    entry.status = terminal.status;
    store.updateQueueEntry(entry);
    endTaskDispatchInFlight(terminal.meshId, terminal.taskId);
}

// Tasks whose queue row must not follow a ledger commit, for the duration of
// withQueueTerminalFence (process-local; ledger.observe applies its in-txn
// effects synchronously, so a scoped fence covers exactly that commit).
const terminalFences = new Map<string, number>();
const fenceKey = (meshId: string, taskId: string) => `${meshId}\u0000${taskId}`;

function terminalFenced(meshId: string, taskId: string): boolean {
    return (terminalFences.get(fenceKey(meshId, taskId)) ?? 0) > 0;
}

/**
 * Run `fn` with the task's queue row fenced from ledger terminal commits.
 * For the requeue path: closing the task's open attempt on the ledger commits
 * it `cancelled`, and that commit's `task_terminal` effect would otherwise flip
 * the row the caller is about to put back to `pending` (and cascade a
 * dependency failure onto its dependents). Only `applyTaskTerminalInTxn` (the
 * ledger effect) honours the fence — queue-side terminals are unaffected.
 */
export function withQueueTerminalFence<T>(meshId: string, taskId: string, fn: () => T): T {
    const key = fenceKey(meshId, taskId);
    terminalFences.set(key, (terminalFences.get(key) ?? 0) + 1);
    try {
        return fn();
    } finally {
        const left = (terminalFences.get(key) ?? 1) - 1;
        if (left > 0) terminalFences.set(key, left);
        else terminalFences.delete(key);
    }
}

/** A committed turn's queue consequence, as the ledger's `task_terminal` effect names it. */
interface MeshLedgerTerminalInput {
    meshId: string;
    taskId: string;
    status: MeshTerminalCommitStatus;
    sessionId?: string;
    attemptId?: string;
    /** turn_attempts.attempt_no (+1 = the output's `attempt`). */
    attemptNo?: number;
    occurredAtMs: number;
    reason?: string;
    envelope?: MeshTerminalCompletionEnvelope;
}

/**
 * Steps 2-3 for a turn the ledger ALREADY committed (the reducer is the only
 * acceptance decision). MUST run inside the ledger's transaction on the
 * MeshRuntimeStore handle (it nests as a savepoint). Post-commit work is
 * {@link afterTaskTerminalCommitted}. The replay fence is kept: a row already in
 * this terminal transitions nothing.
 */
export function applyTaskTerminalInTxn(input: MeshLedgerTerminalInput): { entry: MeshWorkQueueEntry | null; transitioned: boolean } {
    const store = MeshRuntimeStore.getInstance();
    return store.transaction(() => {
        const entry = store.findQueueEntryById(input.meshId, input.taskId);
        if (!entry) return { entry: null, transitioned: false };
        if (isRecoveredBlockedRevision(entry, input.attemptId)) return { entry, transitioned: false };
        if (entry.status === input.status) return { entry, transitioned: false };
        if (isStageBlockLocked(entry, input.status)) return { entry, transitioned: false };
        if (shouldHoldStageTerminal(entry, input.status)) {
            if (!input.attemptId || !entry.attemptId || entry.attemptId === input.attemptId) {
                endTaskDispatchInFlight(input.meshId, input.taskId);
            }
            if (isStageImplReport(entry)) afterBridgeCommit(store.db, () => notifyStageImplCompleted(input.meshId, input.taskId, input.attemptId));
            return { entry, transitioned: false };
        }
        // The commit closes an attempt the queue is retiring to re-dispatch the
        // task (requeue supersede): the attempt ends, the row does not.
        // Only the row transition is fenced: the closed attempt's own worker tokens
        // still expire, or a same-session retry would exchange the stale one.
        if (terminalFenced(input.meshId, input.taskId)) {
            const attemptId = input.attemptId;
            if (attemptId) afterBridgeCommit(store.db, () => expireWorkerTaskTokensForAttempt(input.meshId, input.taskId, attemptId));
            return { entry, transitioned: false };
        }
        const terminal: MeshTerminalCommitInput = {
            meshId: input.meshId,
            taskId: input.taskId,
            status: input.status,
            ...(input.sessionId ? { sessionId: input.sessionId } : {}),
            ...(input.attemptId ? { attemptId: input.attemptId } : {}),
            occurredAtMs: input.occurredAtMs,
            source: 'provider_event',
            ...(input.reason ? { reason: input.reason } : {}),
            ...(input.envelope ? { envelope: input.envelope } : {}),
        };
        applyTaskTerminalSteps(store, entry, terminal, new Date(input.occurredAtMs).toISOString(), input.attemptNo);
        return { entry, transitioned: true };
    });
}

/**
 * Post-commit half of a task terminal: token expiry and mailbox discard. A token
 * cannot outlive the task it authorizes, and an undelivered memo for a terminal
 * task can never be delivered. Best-effort and idempotent.
 */
export function afterTaskTerminalCommitted(meshId: string, taskId: string): void {
    try { expireWorkerTaskTokensForTask(meshId, taskId); } catch { /* a stale token still fails the causal checks */ }
    try { discardWorkerMailboxForTask(meshId, taskId); } catch { /* best-effort */ }
    notifyStageChildTerminal(meshId, taskId);
    // A cancelled light task never reaches result capture, which is what normally ends its worker session.
    // stopLightWorkerSession re-reads the row and acts only if it is a light row that is cancelled at that moment.
    void stopLightWorkerSession(meshId, taskId, ['cancelled']);
}

/** Insert the next immutable output version for this task. */
function persistOutputVersion(
    store: MeshRuntimeStore,
    terminal: MeshTerminalCommitInput,
    nowIso: string,
    attemptNo?: number,
): void {
    const latest = store.getLatestTaskOutput(terminal.taskId);
    const version = (latest?.version ?? 0) + 1;
    let attemptSeq = attemptNo !== undefined ? attemptNo + 1 : 1;
    if (attemptNo === undefined) {
        try {
            const attempt = store.turnStore().findLatestAttemptForTask(terminal.meshId, terminal.taskId);
            if (attempt) attemptSeq = attempt.attemptNo + 1;
        } catch { /* task without a ledger attempt — version still persists */ }
    }
    const envelopeJson = canonicalJson({
        task_id: terminal.taskId,
        attempt: attemptSeq,
        status: terminal.status,
        worker_result: terminal.envelope?.workerResult,
        final_summary: terminal.envelope?.finalSummary,
        artifacts: terminal.envelope?.artifacts,
        evidence: terminal.envelope?.evidence,
        completed_at: terminal.envelope?.completedAt ?? nowIso,
        source: {
            node_id: terminal.envelope?.nodeId,
            session_id: terminal.sessionId,
            provider_type: terminal.envelope?.providerType,
        },
    });
    store.insertTaskOutput({
        taskId: terminal.taskId,
        version,
        meshId: terminal.meshId,
        attempt: attemptSeq,
        status: terminal.status,
        envelopeJson,
        digest: sha256Hex(envelopeJson),
        createdAt: nowIso,
    });
}
