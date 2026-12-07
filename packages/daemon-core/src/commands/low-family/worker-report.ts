/**
 * WORKER-MCP LOW family — the daemon side of the worker reporting tools.
 *
 * Design SoT: docs/design/2026-08-28-worker-mcp.md §4 (B), §5 (C), §9.1.1.
 *
 * ─── Why these live in the DAEMON and not in the MCP server ──────────────
 *
 * The mcp-server process cannot do this work itself, for two independent
 * reasons, and both are structural rather than stylistic:
 *
 *  1. **The ledger.** `turn_events` and the turn reducer live in the
 *     daemon's SQLite store. Two processes writing terminal outcomes would mean
 *     two reducers, which is exactly the "two truths" the single-terminal-writer
 *     rule exists to prevent.
 *  2. **seqscribe.** `~/.adhdev/seqscribe.db` is held under a single-owner
 *     `BEGIN EXCLUSIVE` lock by the daemon; a second opener gets `ERR_DB_OWNED`.
 *     The mcp-server's seqscribe node is permanently null, so it could not
 *     append a handoff note even if it wanted to (design §9.1.1).
 *
 * ∴ the worker's report travels worker → (stdio) → mcp-server → (IPC) → daemon,
 * and the daemon is the only writer. This is the same conclusion decision F
 * reached independently for the proxy-append rule.
 *
 * ─── Authentication ─────────────────────────────────────────────────────
 *
 * Every handler here is fail-closed on identity. The caller presents a bind (or
 * a token); the daemon resolves it against state only the daemon has. Nothing
 * the caller asserts about WHICH task it is working on is trusted — there is no
 * `taskId` argument on purpose, because an argument can be wrong and a lookup
 * cannot (design §4: "워커가 taskId 를 인자로 넣지 않는다").
 */
import { rememberPreparedDelivery, validatePreparedDelivery, readPreparedDelivery } from '../../mesh/worker-bridge-prepared.js';
import { MeshRuntimeStore } from '../../mesh/mesh-runtime-store.js';
import { readBridgePolicy, bridgeIdentity, sendBridgeDelivery, findBridgeMemberDelivery, stableBridgeJson, commitLocalBridgeDelivery, BRIDGE_MAX_AGE_MS, type BridgeEnvelope } from '../../mesh/worker-bridge.js';
import { daemonIdsEquivalent, meshNodeIdMatches } from '@adhdev/mesh-shared';
import type { LowFamilyContext, LowFamilyHandler } from './types.js';
import { defineCommandSpecs } from '../command-registry.js';
import { stripRouterInternalArgs } from '../router-internal-args.js';
import { MESH_SENDER_DAEMON_ID_ARG, readMeshSender } from '../mesh-sender.js';
import { unwrapMeshRelayResult } from '../mesh-relay-result.js';
import { readMeshNodeDaemonId } from '../../mesh/mesh-node-identity.js';
import { currentMeshAttemptRef } from '../../providers/cli-provider-mesh-assignment.js';
import { LOG } from '../../logging/logger.js';
import { hashWorkerSessionBind, verifyWorkerSessionBind } from '../../runtime-defaults.js';
import { normalizeWorkerDeliveryId, recallWorkerDelivery, rememberWorkerDelivery } from '../../mesh/worker-report-idempotency.js';
import type { WorkerReportResult } from '../../mesh/worker-report.js';
import { recoverHolderAttachRollback } from '../mesh-holder-attach.js';
import type { WorkerProgressUpdateResult } from '../../mesh/worker-report-progress.js';
import type { ForwardedReportSender, ForwardedWorkerReportClaim, RemoteWorkerIdentity, WorkerAssignmentStamp } from '../../mesh/worker-report-forwarded.js';
import type { WorkerCompletionReport } from '../../mesh/worker-report-validation.js';

/**
 * F7: the owner-side command a REMOTE worker daemon relays a report through
 * (`dispatchMeshCommand` → the owner's `handleMeshCommand`, source `mesh`).
 */
export const WORKER_REPORT_FORWARD_COMMAND = 'worker_report_forwarded';
export const WORKER_REFUSAL_FORWARD_COMMAND = 'worker_report_refusal_forwarded';

/**
 * F7 (progress axis): the owner-side command a REMOTE worker daemon relays a
 * `worker_progress_update` note through — same relay, same sender
 * authorisation as {@link WORKER_REPORT_FORWARD_COMMAND}. Without it a remote
 * worker's every progress note was refused `unauthenticated` on its own daemon
 * (which holds no attempt) and lost.
 */
export const WORKER_PROGRESS_FORWARD_COMMAND = 'worker_progress_forwarded';

/**
 * rc.37 Finding A: the transport-stamped sender arg (now defined in the neutral
 * commands/mesh-sender.ts, where the router's mesh sender gate reads it too).
 * Re-exported for the forwarded worker commands' existing importers. The
 * forwarded-report handler authorises on it (the sender must own the node the
 * owner assigned the task to).
 */
export { MESH_SENDER_DAEMON_ID_ARG };

function readNonEmpty(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/**
 * The assignment stamp THIS daemon wrote on a live worker session when it
 * received the dispatch (`attachMeshAssignment`). Read off the instance, never
 * off the caller's args.
 */
function assignmentStampReader(ctx: LowFamilyContext): (sessionId: string) => WorkerAssignmentStamp | null {
    return (sessionId: string) => {
        let settings: Record<string, any> | undefined;
        let injectedAt: number | undefined;
        try {
            const instance = ctx?.deps?.instanceManager?.getInstance?.(sessionId);
            if (instance) recoverHolderAttachRollback(instance as import('../../providers/cli-provider-instance.js').CliProviderInstance);
            const state: any = instance?.getState?.();
            settings = state?.settings && typeof state.settings === 'object' ? state.settings : undefined;
            const rawInjectedAt = (instance as { meshTaskInjectedAt?: unknown } | undefined)?.meshTaskInjectedAt;
            if (typeof rawInjectedAt === 'number' && Number.isFinite(rawInjectedAt) && rawInjectedAt > 0) {
                injectedAt = rawInjectedAt;
            }
        } catch {
            return null;
        }
        if (!settings) return null;
        const meshId = readNonEmpty(settings.meshNodeFor);
        const ownerDaemonId = readNonEmpty(settings.meshCoordinatorDaemonId);
        if (!meshId || !ownerDaemonId) return null;
        // Task + attempt markers are present while the task is live; after the
        // owner terminalizes it they are released (F7b late report) and only the
        // membership remains — the owner then resolves from its own ledger.
        const attemptRef = currentMeshAttemptRef(settings);
        const taskId = readNonEmpty(settings.meshActiveTaskId);
        const nodeId = readNonEmpty(settings.meshNodeId) || readNonEmpty(settings.meshLastNodeId);
        return {
            meshId,
            ownerDaemonId,
            ...(taskId ? { taskId } : {}),
            ...(attemptRef ? { attemptId: attemptRef.attemptId, generation: attemptRef.generation } : {}),
            ...(nodeId ? { nodeId } : {}),
            ...(injectedAt !== undefined ? { injectedAt } : {}),
        };
    };
}

/**
 * F7 (mailbox axis): the live session on THIS daemon whose assignment stamp
 * names (meshId, taskId) with ANOTHER daemon as owner — i.e. this daemon hosts
 * the worker of a remote-owned task. Read off this daemon's own instances (the
 * stamp `attachMeshAssignment` wrote on receipt of the dispatch), never off the
 * caller's args. Unknown self id ⇒ null (fail closed, as `resolveRemoteWorker`).
 */
export function findLocalWorkerOfRemoteTask(ctx: LowFamilyContext, meshId: string, taskId: string): { sessionId: string; ownerDaemonId: string } | null {
    const isSelf = selfDaemonPredicate(ctx);
    if (!isSelf || !meshId || !taskId) return null;
    let ids: string[] = [];
    try { ids = ctx?.deps?.instanceManager?.listInstanceIds?.() ?? []; } catch { ids = []; }
    const read = assignmentStampReader(ctx);
    for (const sessionId of ids) {
        const stamp = read(sessionId);
        if (stamp && stamp.meshId === meshId && stamp.taskId === taskId && !isSelf(stamp.ownerDaemonId)) {
            return { sessionId, ownerDaemonId: stamp.ownerDaemonId };
        }
    }
    return null;
}

/** This daemon's own-id predicate, or undefined when the host never told us our id. */
export function selfDaemonPredicate(ctx: LowFamilyContext): ((daemonId: string) => boolean) | undefined {
    const selfDaemonId = readNonEmpty(ctx?.deps?.statusInstanceId);
    return selfDaemonId ? (daemonId: string) => daemonIdsEquivalent(daemonId, selfDaemonId) : undefined;
}

/**
 * F7: when no LOCAL task resolves, is this a worker whose task another daemon
 * owns? Unknown self id ⇒ no (fail closed — forwarding to an id that might be
 * our own would self-dial).
 */
export async function resolveRemoteWorker(ctx: LowFamilyContext, args: any): Promise<RemoteWorkerIdentity | null> {
    const selfDaemonId = readNonEmpty(ctx?.deps?.statusInstanceId);
    if (!selfDaemonId) return null;
    const prepared = validatePreparedDelivery(MeshRuntimeStore.getInstance().db, args ?? {});
    if (prepared && !daemonIdsEquivalent(prepared.ownerDaemonId, selfDaemonId)) return prepared;
    const { resolveRemoteWorkerIdentity } = await import('../../mesh/worker-report-forwarded.js');
    return resolveRemoteWorkerIdentity({ bind: args?.bind }, {
        readAssignmentStamp: assignmentStampReader(ctx),
        isSelfDaemon: (daemonId) => daemonIdsEquivalent(daemonId, selfDaemonId),
    });
}

/**
 * The OWNER's roster answer to "which daemon owns node X?" for one mesh —
 * resolved once per forwarded report from the router's mesh view (inline cache
 * first, then local config), through the shared multi-form daemon-id reader.
 * An unresolvable mesh yields a lookup that knows no node (fail-closed:
 * `node_unresolved`).
 */
export async function ownerRosterNodeDaemonLookup(ctx: LowFamilyContext, meshId: string): Promise<(nodeId: string) => string | undefined> {
    let nodes: any[] = [];
    try {
        const record = await ctx?.getMeshForCommand?.(meshId, undefined, { preferInline: true });
        nodes = Array.isArray(record?.mesh?.nodes) ? record!.mesh.nodes : [];
    } catch {
        nodes = [];
    }
    return (nodeId: string) => {
        const node = nodes.find((n: any) => meshNodeIdMatches(n, nodeId));
        return node ? readMeshNodeDaemonId(node) : undefined;
    };
}

/**
 * ONE worker-side line per locally refused report/note — the forwarded path
 * already logs its owner-side verdict, the local path used to be silent. Names
 * the session/task when the credential resolves that far, and otherwise a short
 * hash prefix of the bind; never the bind or token itself.
 */
export function logLocalWorkerRefusal(
    what: string,
    credential: { token?: unknown; bind?: unknown },
    refusal: string,
    detail?: string,
): void {
    try {
        const bind = typeof credential.bind === 'string' ? credential.bind.trim() : '';
        const binding = bind ? verifyWorkerSessionBind(bind) : null;
        const who = binding
            ? `session ${binding.sessionId} (mesh ${binding.meshId})`
            : bind ? `bind ${hashWorkerSessionBind(bind).slice(0, 12)}` : 'a caller with no bind';
        const line = `Local ${what} from ${who} → refused ${refusal}${detail ? ` — ${detail}` : ''}`;
        // A worker checks its mailbox once more right after its completion
        // report; by then the task is terminal, so this refusal is routine.
        if (what === 'mailbox drain' && binding && detail?.includes('no assigned task')) LOG.debug('WorkerReport', line);
        else LOG.warn('WorkerReport', line);
    } catch { /* logging must never change the answer */ }
}

/** The command-layer answer for a report result — identical for local and forwarded reports. */
export function toReportResponse(result: WorkerReportResult): Record<string, unknown> & { success: boolean } {
    if (!result.accepted) {
        return {
            success: false,
            error: result.refusal,
            ...(result.detail ? { detail: result.detail } : {}),
            hint: result.refusal === 'unauthenticated'
                ? 'No live task is bound to this worker session — the task may already be terminal or reassigned.'
                : result.refusal === 'bind_unknown_after_restart'
                    ? 'This daemon does not recognise the worker session bind — it was issued before a daemon restart that did not carry it over. A retry will not help: put your result in your final message so the coordinator can read it, and say that this worker session must be relaunched (stopped and launched fresh) before it can report again.'
                    : result.refusal === 'invalid_for_task_mode'
                    ? 'Fix the touchedFiles list to match the task mode and call again.'
                    : result.refusal === 'storage_failed'
                        ? 'Nothing was recorded — call again.'
                        : result.refusal === 'stale_report'
                            ? 'This report was written for an earlier task of this session and can no longer be filed against it; nothing was recorded.'
                            : result.refusal === 'rejected_by_reducer' && result.detail?.startsWith('checkpoint_pending')
                                ? 'The completion is NOT accepted yet: this session\'s physical writer stop is unconfirmed. Nothing is completed; keep the saved report and let it be re-sent after the stop settles.'
                                : 'The completion was refused by the turn ledger; the task state is authoritative.',
        };
    }
    return {
        success: true,
        taskId: result.taskId,
        ...(result.attemptId ? { attemptId: result.attemptId } : {}),
        outcome: result.outcome,
        duplicate: result.duplicate,
        handoffNoteRecorded: result.handoffNoteRecorded,
        // ★F5: carries WHY a note did not persist, so the tool layer can
        // warn instead of printing the unconditional "stored" line.
        ...(result.handoffNoteError ? { handoffNoteError: result.handoffNoteError } : {}),
        // H1 (path ownership): present only on a declared-but-mismatched report —
        // evidence, never a refusal (the completion above already committed).
        ...(result.ownedPathsMismatch ? { ownedPathsMismatch: result.ownedPathsMismatch } : {}),
        // F7b: accepted as evidence after the ledger already terminalized the attempt.
        ...(result.late ? { late: true, terminalOutcome: result.late.terminalOutcome } : {}),
    };
}

/**
 * The answer to a report the validator refused. The refusal itself is unchanged
 * (`invalid_report` + field-level `validationErrors`, nothing committed); what is
 * added is provenance: the refusal is filed content-free against the EXACT
 * attempt the credential names (`worker_report_refused` row: allow-listed field
 * paths, summary length, delivery id) and the worker gets a `receipt` naming
 * that task/attempt/generation, so a corrected re-call — or the coordinator,
 * if the worker dies first — can tie the refusal to the turn it belonged to.
 * Never the rejected body: not in the row, not in the log, not to the Inbox.
 */
async function refuseInvalidReport(
    ctx: LowFamilyContext,
    args: any,
    errors: Array<{ field: string; message: string }>,
): Promise<Record<string, unknown> & { success: false }> {
    const answer = { success: false as const, error: 'invalid_report', validationErrors: errors };
    try {
        const { recordRefusedWorkerReport, recordRefusedWorkerReportForIdentity, safeRefusalFields, hasLocalWorkerIdentity } = await import('../../mesh/worker-report.js');
        const credential = { token: args?.token, bind: args?.bind };
        const raw = args?.report && typeof args.report === 'object' ? args.report as Record<string, unknown> : {};
        const summaryLength = typeof raw.summary === 'string' ? raw.summary.trim().length : null;
        const deliveryId = normalizeWorkerDeliveryId(args?.deliveryId);
        const fields = errors.map((e) => e.field);
        const prepared = args?.prepared ? validatePreparedDelivery(MeshRuntimeStore.getInstance().db, args) : null;
        // A stored local delivery must not acquire a different remote identity
        // from the session's later assignment, even for a rejected report.
        if (prepared ? !selfDaemonPredicate(ctx)?.(prepared.ownerDaemonId)
            : !hasLocalWorkerIdentity(credential, { isSelfDaemon: selfDaemonPredicate(ctx), reportedAtMs: args?.reportedAtMs })) {
            const remote = await resolveRemoteWorker(ctx, args);
            if (remote && remote.taskId && remote.attemptId && Number.isInteger(remote.generation)) {
                const owner = await forwardToOwner(ctx, remote, WORKER_REFUSAL_FORWARD_COMMAND, {
                    generation: remote.generation, fields: safeRefusalFields(fields), summaryLength,
                    ...(deliveryId ? { deliveryId } : {}),
                    ...(typeof args?.reportedAtMs === 'number' ? { reportedAtMs: args.reportedAtMs } : {}),
                }, 'report refusal');
                return { ...answer, ...(owner.receipt ? { receipt: owner.receipt } : { receiptPending: true }), ...(owner.error === 'worker_protocol_unsupported' || owner.error === 'forward_failed' ? { provenanceError: owner.error } : {}) };
            }
        }
        if (prepared && daemonIdsEquivalent(prepared.ownerDaemonId, ctx.deps.statusInstanceId ?? '')) {
            const db = MeshRuntimeStore.getInstance().db, self = bridgeIdentity(ctx.deps.statusInstanceId ?? '', ctx.deps.statusVersion);
            const handled = commitLocalBridgeDelivery(db, { protocol: 1, kind: 'refusal', senderDaemonId: self.daemonId, senderCommit: self.commit,
                senderVersion: self.version, ...prepared, payload: { fields: safeRefusalFields(fields), summaryLength } }, () => {
                const attempt = MeshRuntimeStore.getInstance().turnStore().getAttempt(prepared.attemptId);
                if (!attempt || attempt.generation !== prepared.generation || attempt.sessionId !== prepared.sessionId
                    // eslint-disable-next-line no-restricted-syntax -- Refusal receipt consumption requires the exact nodeId pinned by this credential's saved preparation; an alias is a different claim.
                    || attempt.meshId !== prepared.meshId || attempt.taskId !== prepared.taskId || attempt.nodeId !== prepared.nodeId
                    || !daemonIdsEquivalent(attempt.ownerDaemonId, prepared.ownerDaemonId)
                    || !daemonIdsEquivalent(attempt.ownerDaemonId, self.daemonId)) return { success: false, error: 'stale_report' };
                const receipt = recordRefusedWorkerReportForIdentity({ token: '', ...prepared }, { fields, summaryLength },
                    { generation: prepared.generation, deliveryId: prepared.deliveryId, reportedAtMs: prepared.reportedAtMs });
                return receipt?.recorded ? { ...answer, receipt } : { success: false, error: 'storage_failed', receiptPending: true };
            });
            return { ...handled, success: false };
        }
        const receipt = recordRefusedWorkerReport(
            credential,
            { fields, summaryLength, outcome: raw.outcome },
            { isSelfDaemon: selfDaemonPredicate(ctx), reportedAtMs: args?.reportedAtMs, ...(deliveryId ? { deliveryId } : {}) },
        );
        const where = receipt
            ? `task ${receipt.taskId} attempt ${receipt.attemptId} g${receipt.generation ?? '?'}${receipt.recorded ? '' : ' (audit row NOT written)'}`
            : 'no provable attempt';
        logLocalWorkerRefusal('report', credential, 'invalid_report',
            `${where}; fields=${safeRefusalFields(fields).join(',')}; summaryLength=${summaryLength ?? '-'}${deliveryId ? `; delivery=${deliveryId}` : ''}`);
        return receipt ? { ...answer, receipt } : answer;
    } catch {
        // Retain a strict prepared refusal when storage/provenance lookup fails.
        // Never turn an unconfirmed receipt into a definitive outbox answer.
        return args?.prepared ? { ...answer, receiptPending: true, provenanceError: 'storage_failed' } : answer;
    }
}

/** The command-layer answer for a progress update — identical for local and forwarded notes. */
export function toProgressResponse(result: WorkerProgressUpdateResult): Record<string, unknown> & { success: boolean } {
    if (!result.accepted) {
        return {
            success: false,
            error: result.refusal || 'unauthenticated',
            ...(result.detail ? { detail: result.detail } : {}),
        };
    }
    return {
        success: true,
        ...(result.taskId ? { taskId: result.taskId } : {}),
        // ★F3: whether the note reached the coordinator, or was recorded
        // only. The filter is at the producer, so this is the one place
        // the worker can learn which of the two happened.
        surfacedToCoordinator: result.surfacedToCoordinator === true,
    };
}

/**
 * F7: relay a validated report to the attempt's OWNER daemon over the mesh
 * command relay. Nothing is written on this (the worker's) daemon — the owner
 * holds the queue row, the attempt and the token, and its reducer is the only
 * terminal writer. The owner's answer is returned as-is, so the worker sees
 * the same result a local report would give.
 */
async function forwardReportToOwner(
    ctx: LowFamilyContext,
    remote: RemoteWorkerIdentity,
    report: WorkerCompletionReport,
    delivery: { deliveryId?: string; reportedAtMs?: unknown } = {},
): Promise<Record<string, unknown> & { success: boolean }> {
    const send = (r: WorkerCompletionReport) => forwardToOwner(ctx, remote, WORKER_REPORT_FORWARD_COMMAND, { report: r, ...(delivery.deliveryId ? { deliveryId: delivery.deliveryId } : {}), ...(typeof delivery.reportedAtMs === 'number' ? { reportedAtMs: delivery.reportedAtMs } : {}) }, `${report.outcome} report`);
    const first = await send(report);
    // Mixed-version rollout (structured missions, design 2026-10-28 §13.1): an owner daemon that
    // predates `decisionsNeeded`/`commits` refuses the whole report for an unknown field. Those two
    // are optional extras, so degrade automatically — resend ONCE without them and keep the report —
    // instead of making the worker resend. (The bridge path retains its envelope verbatim, so it is
    // not rewritten here.)
    if (first.success !== true && (report.decisionsNeeded || report.commits || report.testsRun) && onlyUnknownStructuredFieldErrors(first)) {
        const { decisionsNeeded: _d, commits: _c, testsRun: _t, ...legacy } = report;
        LOG.warn('WorkerReport', `Owner ${remote.ownerDaemonId.slice(0, 16)} does not know decisions_needed/commits (older version) — resending the ${report.outcome} report for task ${remote.taskId ?? '?'} without them`);
        return send(legacy as WorkerCompletionReport);
    }
    return first;
}

/** True when an owner's `invalid_report` refusal names only the structured-missions report fields as unknown. */
function onlyUnknownStructuredFieldErrors(answer: Record<string, unknown>): boolean {
    if (answer.error !== 'invalid_report' || !Array.isArray(answer.validationErrors) || answer.validationErrors.length === 0) return false;
    return answer.validationErrors.every((e: any) => (e?.field === 'decisionsNeeded' || e?.field === 'commits' || e?.field === 'testsRun') && /unknown field/.test(String(e?.message)));
}

/**
 * The relay itself, shared by the completion report and the progress note:
 * the claim (never trusted by the owner) + the command's own payload, one
 * worker-side log line carrying the owner's verdict and refusal reason.
 */
async function forwardToOwner(
    ctx: LowFamilyContext,
    remote: RemoteWorkerIdentity,
    command: string,
    payload: Record<string, unknown>,
    what: string,
): Promise<Record<string, unknown> & { success: boolean }> {
    const dispatch = ctx?.deps?.dispatchMeshCommand;
    if (!dispatch) {
        return {
            success: false,
            error: 'unauthenticated',
            detail: `this worker's task is owned by daemon ${remote.ownerDaemonId}, and this daemon has no mesh transport to reach it`,
            hint: 'No live task is bound to this worker session — the task may already be terminal or reassigned.',
        };
    }
    const claim: ForwardedWorkerReportClaim = {
        meshId: remote.meshId,
        sessionId: remote.sessionId,
        ...(remote.taskId ? { taskId: remote.taskId } : {}),
        ...(remote.attemptId ? { attemptId: remote.attemptId } : {}),
        ...(remote.generation !== undefined ? { generation: remote.generation } : {}),
    };
    const db = MeshRuntimeStore.getInstance().db;
    if (readBridgePolicy(db, remote.meshId)) {
        const self = bridgeIdentity(ctx.deps.statusInstanceId ?? '', ctx.deps.statusVersion);
        const kind = command === WORKER_REPORT_FORWARD_COMMAND ? 'report' : command === WORKER_PROGRESS_FORWARD_COMMAND ? 'progress' : 'refusal';
        const content = kind === 'report' ? { report: payload.report } : kind === 'progress' ? { note: payload.note } : { fields: payload.fields, summaryLength: payload.summaryLength };
        const envelope = { protocol: 1, kind, ownerDaemonId: remote.ownerDaemonId, senderDaemonId: self.daemonId,
            senderCommit: self.commit, senderVersion: self.version, ...claim, nodeId: remote.nodeId,
            deliveryId: payload.deliveryId, reportedAtMs: payload.reportedAtMs, payload: content } as BridgeEnvelope;
        const saved = typeof payload.deliveryId === 'string' ? findBridgeMemberDelivery(db, self.daemonId, payload.deliveryId) : null;
        if (saved && (saved.sessionId !== remote.sessionId || saved.meshId !== remote.meshId
            || saved.taskId !== remote.taskId || saved.attemptId !== remote.attemptId || saved.generation !== remote.generation
            // eslint-disable-next-line no-restricted-syntax -- A saved delivery must retain its original envelope nodeId byte-for-byte; equivalent node forms cannot replace that claim.
            || saved.nodeId !== remote.nodeId || !daemonIdsEquivalent(saved.ownerDaemonId, remote.ownerDaemonId)
            || saved.kind !== kind || saved.reportedAtMs !== payload.reportedAtMs
            || stableBridgeJson(saved.payload) !== stableBridgeJson(content))) return { success: false, error: 'worker_delivery_identity_conflict' };
        try { return await sendBridgeDelivery(db, saved ?? envelope, dispatch); }
        catch { return { success: false, error: 'worker_delivery_identity_conflict' }; }
    }
    let raw: unknown;
    try {
        raw = await dispatch(remote.ownerDaemonId, command, {
            ...claim,
            ...(remote.nodeId ? { nodeId: remote.nodeId } : {}),
            ...payload,
        });
    } catch (e: any) {
        LOG.warn('WorkerReport', `Forwarding ${what} for session ${remote.sessionId} (task ${remote.taskId ?? '?'}) to owner ${remote.ownerDaemonId.slice(0, 16)} failed: ${e?.message || e}`);
        return {
            success: false,
            error: 'forward_failed',
            detail: e?.message || String(e),
            hint: 'Nothing was recorded — call again.',
        };
    }
    const answer = unwrapMeshRelayResult(raw, { command, peerDaemonId: remote.ownerDaemonId });
    if (answer.error === 'relay_result_malformed') {
        return { ...answer, hint: 'Nothing was recorded — call again.' };
    }
    const line = `Forwarded ${what} for session ${remote.sessionId} (task ${remote.taskId ?? '?'} attempt ${remote.attemptId ?? '?'}) to owner ${remote.ownerDaemonId.slice(0, 16)} → ${answer.success === true ? 'accepted' : `refused (${String(answer.error)}${typeof answer.detail === 'string' && answer.detail ? ` — ${answer.detail}` : ''})`}`;
    if (answer.success === true) LOG.info('WorkerReport', line);
    else LOG.warn('WorkerReport', line);
    if (answer.success !== true && (String(answer.error).includes('request failed decode') || String(answer.error).startsWith('Unknown command:'))) return { ...answer, error: 'worker_protocol_unsupported', detail: 'Owner has not admitted this worker protocol; retry is retained.' };
    return answer;
}

export const CLAIM_KEYS = ['meshId', 'taskId', 'attemptId', 'sessionId', 'nodeId', 'generation'] as const;
const FORWARD_KEYS = new Set<string>([...CLAIM_KEYS, 'report', 'deliveryId', 'reportedAtMs']);
const PROGRESS_FORWARD_KEYS = new Set<string>([...CLAIM_KEYS, 'note', 'deliveryId', 'reportedAtMs']);

/**
 * The claim half of a forwarded request, strict: only `allowedKeys` present
 * (router-internal `_` keys stripped first), meshId + sessionId required, and a
 * present optional id must be a non-empty string.
 */
export function decodeForwardedClaim(
    args: unknown,
    allowedKeys: ReadonlySet<string>,
): { claim: ForwardedWorkerReportClaim; record: Record<string, unknown> } | null {
    const input = stripRouterInternalArgs(args);
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    for (const key of Object.keys(record)) if (!allowedKeys.has(key)) return null;
    const meshId = readNonEmpty(record.meshId);
    const sessionId = readNonEmpty(record.sessionId);
    if (!meshId || !sessionId) return null;
    // Optional consistency checks — but a present one must be a non-empty string.
    for (const key of ['taskId', 'attemptId', 'nodeId'] as const) {
        if (record[key] !== undefined && !readNonEmpty(record[key])) return null;
    }
    if (record.generation !== undefined && (!Number.isSafeInteger(record.generation) || (record.generation as number) < 0)) return null;
    const taskId = readNonEmpty(record.taskId);
    const attemptId = readNonEmpty(record.attemptId);
    return {
        claim: { meshId, sessionId, ...(taskId ? { taskId } : {}), ...(attemptId ? { attemptId } : {}), ...(record.generation !== undefined ? { generation: record.generation as number } : {}) },
        record,
    };
}

/**
 * Strict decoder for the forwarded-report request: exactly the claim fields,
 * an optional nodeId, and the report object (validated separately by the same
 * validator a local report goes through). Router-internal `_` keys stripped.
 */
export function decodeForwardedWorkerReport(args: unknown): { claim: ForwardedWorkerReportClaim; report: unknown; reportedAtMs?: unknown } | null {
    const decoded = decodeForwardedClaim(args, FORWARD_KEYS);
    if (!decoded) return null;
    const { report } = decoded.record;
    if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
    return { claim: decoded.claim, report, ...(decoded.record.reportedAtMs !== undefined ? { reportedAtMs: decoded.record.reportedAtMs } : {}) };
}

/**
 * Strict decoder for the forwarded progress request: exactly the claim fields,
 * an optional nodeId, and a non-empty `note` string (trimmed, as the local
 * update trims it). Router-internal `_` keys stripped.
 */
export function decodeForwardedWorkerProgress(args: unknown): { claim: ForwardedWorkerReportClaim; note: string; reportedAtMs?: number; deliveryId?: string } | null {
    const decoded = decodeForwardedClaim(args, PROGRESS_FORWARD_KEYS);
    if (!decoded) return null;
    const note = readNonEmpty(decoded.record.note);
    if (!note) return null;
    if (decoded.record.reportedAtMs !== undefined && !Number.isSafeInteger(decoded.record.reportedAtMs)) return null;
    if (decoded.record.deliveryId !== undefined && normalizeWorkerDeliveryId(decoded.record.deliveryId) !== decoded.record.deliveryId) return null;
    return { claim: decoded.claim, note, ...(decoded.record.reportedAtMs !== undefined ? { reportedAtMs: decoded.record.reportedAtMs as number } : {}), ...(decoded.record.deliveryId !== undefined ? { deliveryId: decoded.record.deliveryId as string } : {}) };
}

export const workerReportHandlers: Record<string, LowFamilyHandler> = {
    worker_bridge_prepare: async (ctx, args) => {
        const cached = readPreparedDelivery(MeshRuntimeStore.getInstance().db, args ?? {}, args?.deliveryId);
        if (cached) return cached.reportedAtMs === args?.reportedAtMs ? { success: true, protocol: 1, prepared: cached } : { success: false, error: 'worker_delivery_identity_conflict' };
        if (args?.resume === true) return { success: false, error: 'worker_protocol_provenance_unconfirmed' };
        const { resolveWorkerIdentity, workerIdentityPostdates } = await import('../../mesh/worker-report.js');
        const local = resolveWorkerIdentity(args);
        const remote = local ? null : await resolveRemoteWorker(ctx, { bind: args?.bind });
        const proven = local ?? remote;
        const db = MeshRuntimeStore.getInstance().db;
        const policy = proven ? readBridgePolicy(db, proven.meshId) : null;
        if (proven && !policy) return { success: true, protocol: 0, legacy: true };
        const nowMs = Date.now();
        const remotePostdates = Boolean(remote && typeof remote.injectedAt === 'number' && Number.isSafeInteger(args?.reportedAtMs) && remote.injectedAt > args.reportedAtMs);
        if (!proven || !proven.taskId || !proven.attemptId || !proven.sessionId || !proven.nodeId
            || !Number.isSafeInteger(args?.reportedAtMs) || args.reportedAtMs > nowMs + 60_000 || nowMs - args.reportedAtMs > 60_000
            || (local && workerIdentityPostdates(local, args.reportedAtMs))
            || remotePostdates) {
            // The worker's own outbox quarantines a report whose provenance was refused here
            // (`worker_delivery_quarantined`), so the daemon would otherwise never hear about
            // the rejected terminal report and the attempt would sit open forever. When the
            // credential DID prove a live attempt, file the refusal against it: the ledger
            // opens its one fixed correction hold (a corrected report inside the window is
            // accepted normally; expiry fails the attempt explicitly and the coordinator gets
            // the single terminal notice). Content-free; never marks the task successful.
            if (local) {
                try {
                    const { recordRefusedWorkerReportForIdentity } = await import('../../mesh/worker-report.js');
                    recordRefusedWorkerReportForIdentity(local, { fields: ['(root)'], summaryLength: null },
                        { deliveryId: typeof args?.deliveryId === 'string' ? args.deliveryId : undefined, reportedAtMs: args?.reportedAtMs });
                } catch { /* best effort: the refusal answer below is unchanged */ }
            } else if (remote && !remotePostdates && remote.taskId && remote.attemptId && remote.nodeId
                && typeof remote.generation === 'number' && Number.isSafeInteger(remote.generation) && remote.generation >= 0
                && !selfDaemonPredicate(ctx)?.(remote.ownerDaemonId)
                && (!policy?.ownerDaemonId || daemonIdsEquivalent(policy.ownerDaemonId, remote.ownerDaemonId))
                && (!policy?.roster || policy.roster.some((node) => meshNodeIdMatches({ id: node.nodeId }, remote.nodeId!) && daemonIdsEquivalent(node.daemonId, ctx.deps.statusInstanceId ?? '')))) {
                try {
                    const { normalizeWorkerReportedAtMs } = await import('../../mesh/worker-report.js');
                    const deliveryId = normalizeWorkerDeliveryId(args?.deliveryId);
                    const rawReportedAtMs = args?.reportedAtMs;
                    const normalizedReportedAt = Number.isSafeInteger(rawReportedAtMs)
                        ? normalizeWorkerReportedAtMs(rawReportedAtMs, nowMs)
                        : undefined;
                    // Never synthesize nowMs when the caller did not supply a valid original
                    // timestamp: the owner's acceptedAt fence relies on the caller's exact time.
                    if (deliveryId && typeof normalizedReportedAt === 'number' && normalizedReportedAt === rawReportedAtMs) {
                        await forwardToOwner(ctx, remote, WORKER_REFUSAL_FORWARD_COMMAND, {
                            generation: remote.generation,
                            fields: ['(root)'],
                            summaryLength: null,
                            deliveryId,
                            reportedAtMs: rawReportedAtMs,
                        }, 'prepare refusal');
                    }
                } catch { /* best effort: the refusal answer below is unchanged */ }
            }
            return { success: false, error: 'worker_protocol_provenance_required' };
        }
        const generation = remote?.generation ?? db.prepare('SELECT generation FROM turn_attempts WHERE attempt_id=?').get(proven.attemptId) as { generation: number } | number | undefined;
        const exactGeneration = typeof generation === 'number' ? generation : generation?.generation;
        try {
            const prepared = rememberPreparedDelivery(db, args, { meshId: proven.meshId, taskId: proven.taskId, attemptId: proven.attemptId,
                generation: exactGeneration!, sessionId: proven.sessionId, nodeId: proven.nodeId,
                ownerDaemonId: remote?.ownerDaemonId ?? ctx.deps.statusInstanceId ?? '', deliveryId: args.deliveryId, reportedAtMs: args.reportedAtMs });
            return { success: true, protocol: 1, prepared };
        } catch { return { success: false, error: 'worker_delivery_identity_conflict' }; }
    },
    /**
     * Exchange a session bind for the caller's current task identity.
     *
     * Exposed as its own command so the MCP server can answer "do I have a task
     * right now" — which is what decides whether it publishes the reporting
     * tools at all — without having to submit a report to find out.
     *
     * ★The task TOKEN is deliberately NOT returned. The caller does not need it:
     * it presents the bind again on the actual report, and the daemon re-resolves.
     * Returning the token would put a second live secret on the wire for no gain.
     */
    worker_resolve_task: async (_ctx: LowFamilyContext, args: any) => {
        try {
            const { resolveWorkerIdentity } = await import('../../mesh/worker-report.js');
            const identity = resolveWorkerIdentity({ token: args?.token, bind: args?.bind });
            if (!identity) {
                // F7: a task owned by a remote coordinator daemon is still a live task.
                const remote = await resolveRemoteWorker(_ctx, args);
                if (remote?.taskId && remote.attemptId) {
                    return {
                        success: true,
                        meshId: remote.meshId,
                        taskId: remote.taskId,
                        attemptId: remote.attemptId,
                        sessionId: remote.sessionId,
                        ...(remote.nodeId ? { nodeId: remote.nodeId } : {}),
                    };
                }
                return {
                    success: false,
                    error: 'worker_not_bound',
                    hint: 'No live task is bound to this worker session. A report is only possible while a task is assigned.',
                };
            }
            return {
                success: true,
                meshId: identity.meshId,
                taskId: identity.taskId,
                ...(identity.attemptId ? { attemptId: identity.attemptId } : {}),
                ...(identity.sessionId ? { sessionId: identity.sessionId } : {}),
                ...(identity.nodeId ? { nodeId: identity.nodeId } : {}),
            };
        } catch (e: any) {
            return { success: false, error: e?.message || String(e) };
        }
    },

    /**
     * Accept a structured completion report.
     *
     * Validation errors come back as a STRUCTURED list rather than a single
     * string so the MCP layer can hand the worker something it can act on
     * field-by-field — the retry loop is the whole reason the schema is enforced
     * at the tool layer instead of being parsed out of prose.
     */
    worker_report_completion: async (_ctx: LowFamilyContext, args: any) => {
        if (!args?.prepared) {
            const { resolveWorkerIdentity } = await import('../../mesh/worker-report.js');
            const bound = resolveWorkerIdentity(args ?? {}) ?? await resolveRemoteWorker(_ctx, args ?? {});
            if (bound && readBridgePolicy(MeshRuntimeStore.getInstance().db, bound.meshId)) return { success: false, error: 'worker_protocol_provenance_required' };
        }
        const prepared = args?.prepared ? validatePreparedDelivery(MeshRuntimeStore.getInstance().db, args) : null;
        if (args?.prepared && !prepared) return { success: false, error: 'worker_protocol_provenance_required' };
        try {
            const { acceptWorkerCompletionReport, hasLocalWorkerIdentity } = await import('../../mesh/worker-report.js');
            const { validateWorkerCompletionReport } = await import('../../mesh/worker-report-validation.js');
            const { report, errors } = validateWorkerCompletionReport(args?.report);
            if (!report) {
                return refuseInvalidReport(_ctx, args, errors);
            }
            const credential = { token: args?.token, bind: args?.bind };
            // Durable delivery (mcp-server outbox): a re-send of a report this daemon
            // already accepted — the transport timed out on the answer, not the work —
            // gets the same answer back instead of being processed a second time.
            const deliveryId = normalizeWorkerDeliveryId(args?.deliveryId);
            const replay = prepared ? undefined : recallWorkerDelivery('report', credential, deliveryId);
            if (replay) {
                LOG.info('WorkerReport', `Report delivery ${deliveryId} re-sent after it was already accepted (task ${String(replay.taskId ?? '?')}) — answered from the replay record`);
                return { ...replay, success: true, duplicate: true };
            }
            const reportedAtMs = args?.reportedAtMs;
            // F7: the task may be owned by a REMOTE coordinator daemon (queue row,
            // attempt and token all live there). No local identity + a valid
            // assignment stamp naming another owner ⇒ relay to that owner; nothing
            // is written here.
            const isSelfDaemon = selfDaemonPredicate(_ctx);
            let response: Record<string, unknown> & { success: boolean };
            // Prepared routing is immutable. A later local/remote assignment
            // must never choose which identity consumes this saved report.
            if (prepared ? !isSelfDaemon?.(prepared.ownerDaemonId) : !hasLocalWorkerIdentity(credential, { isSelfDaemon, reportedAtMs })) {
                const remote = await resolveRemoteWorker(_ctx, args);
                if (remote) {
                    response = await forwardReportToOwner(_ctx, remote, report, { deliveryId, reportedAtMs });
                    rememberWorkerDelivery('report', credential, deliveryId, response);
                    return response;
                }
            }
            const apply = () => {
                const attempt = prepared ? MeshRuntimeStore.getInstance().turnStore().getAttempt(prepared.attemptId) : null;
                if (prepared && (!attempt || attempt.generation !== prepared.generation || attempt.sessionId !== prepared.sessionId
                    // eslint-disable-next-line no-restricted-syntax -- Report receipt consumption requires the exact nodeId pinned by this credential's saved preparation; aliases cannot authorize completion.
                    || attempt.meshId !== prepared.meshId || attempt.taskId !== prepared.taskId || attempt.nodeId !== prepared.nodeId
                    || !daemonIdsEquivalent(attempt.ownerDaemonId, prepared.ownerDaemonId) || !isSelfDaemon || !isSelfDaemon(attempt.ownerDaemonId))) {
                    return { success: false, error: 'stale_report' };
                }
                return toReportResponse(acceptWorkerCompletionReport(credential, report, { isSelfDaemon, reportedAtMs, preparedIdentity: prepared ?? undefined }));
            };
            if (prepared) {
                const self = bridgeIdentity(_ctx.deps.statusInstanceId ?? '', _ctx.deps.statusVersion);
                return commitLocalBridgeDelivery(MeshRuntimeStore.getInstance().db, { protocol: 1, kind: 'report', senderDaemonId: self.daemonId, senderCommit: self.commit,
                    senderVersion: self.version, ...prepared, payload: { report } }, apply);
            }
            const result = acceptWorkerCompletionReport(credential, report, { isSelfDaemon, reportedAtMs });
            if (!result.accepted) logLocalWorkerRefusal(`${report.outcome} report`, credential, result.refusal, result.detail);
            response = toReportResponse(result);
            rememberWorkerDelivery('report', credential, deliveryId, response);
            return response;
        } catch (e: any) {
            return { success: false, error: e?.message || String(e) };
        }
    },

    [WORKER_REFUSAL_FORWARD_COMMAND]: async (_ctx: LowFamilyContext, args: any) => {
        if (readBridgePolicy(MeshRuntimeStore.getInstance().db, args?.meshId)) return { success: false, error: 'worker_protocol_provenance_required' };
        const decoded = decodeForwardedClaim(args, new Set([...CLAIM_KEYS, 'generation', 'fields', 'summaryLength', 'deliveryId', 'reportedAtMs']));
        if (!decoded || !decoded.claim.taskId || !decoded.claim.attemptId) return { success: false, error: 'invalid_refusal_envelope' };
        const raw = decoded.record;
        const { safeRefusalFields, recordRefusedWorkerReportForIdentity, normalizeWorkerReportedAtMs } = await import('../../mesh/worker-report.js');
        if (!Number.isSafeInteger(raw.generation) || (raw.generation as number) < 0 || !Array.isArray(raw.fields)
            || raw.fields.length > 16 || raw.fields.some((v) => typeof v !== 'string')
            || JSON.stringify(safeRefusalFields(raw.fields)) !== JSON.stringify(raw.fields)
            || !(raw.summaryLength === null || (Number.isSafeInteger(raw.summaryLength) && (raw.summaryLength as number) >= 0))
            || (raw.deliveryId !== undefined && normalizeWorkerDeliveryId(raw.deliveryId) !== raw.deliveryId)
            || (raw.reportedAtMs !== undefined && (!Number.isSafeInteger(raw.reportedAtMs) || typeof normalizeWorkerReportedAtMs(raw.reportedAtMs, Date.now()) !== 'number'))) {
            return { success: false, error: 'invalid_refusal_envelope' };
        }
        const { resolveForwardedWorkerIdentity } = await import('../../mesh/worker-report-forwarded.js');
        const resolved = resolveForwardedWorkerIdentity(decoded.claim, {
            senderDaemonId: readMeshSender(args), nodeDaemonId: await ownerRosterNodeDaemonLookup(_ctx, decoded.claim.meshId),
        }, Date.now(), selfDaemonPredicate(_ctx));
        if ('refused' in resolved) return { success: false, error: 'unauthenticated', detail: resolved.refused };
        const receipt = recordRefusedWorkerReportForIdentity('live' in resolved ? resolved.live : resolved.late,
            { fields: raw.fields, summaryLength: raw.summaryLength as number | null },
            { generation: raw.generation as number, deliveryId: raw.deliveryId as string | undefined, reportedAtMs: raw.reportedAtMs });
        return receipt ? { success: false, error: 'invalid_report', receipt } : { success: false, error: 'stale_report' };
    },

    /**
     * F7, OWNER side: a report a remote worker daemon relayed here (it has no
     * local attempt; this daemon owns the queue row, the attempt and the
     * token). The claim is re-resolved against this daemon's own state
     * (`resolveForwardedWorkerIdentity`) — nothing in it is trusted — and the
     * report then takes the local acceptance body verbatim.
     */
    [WORKER_REPORT_FORWARD_COMMAND]: async (_ctx: LowFamilyContext, args: any) => {
        if (readBridgePolicy(MeshRuntimeStore.getInstance().db, args?.meshId)) return { success: false, error: 'worker_protocol_provenance_required' };
        const decoded = decodeForwardedWorkerReport(args);
        if (!decoded) return { success: false, error: `${WORKER_REPORT_FORWARD_COMMAND}: request failed decode (bad shape)` };
        const { claim } = decoded;
        const senderDaemonId = readMeshSender(args);
        const claimLabel = `session ${claim.sessionId} (claimed task ${claim.taskId ?? '?'} attempt ${claim.attemptId ?? '?'}) from ${senderDaemonId ? senderDaemonId.slice(0, 20) : 'an unidentified daemon'}`;
        try {
            const { validateWorkerCompletionReport } = await import('../../mesh/worker-report-validation.js');
            const { acceptForwardedWorkerCompletionReport } = await import('../../mesh/worker-report-forwarded.js');
            const { report, errors } = validateWorkerCompletionReport(decoded.report);
            if (!report) {
                LOG.warn('WorkerReport', `Forwarded report for ${claimLabel} refused: invalid_report (${errors.length} validation error(s))`);
                return { success: false, error: 'invalid_report', validationErrors: errors };
            }
            const sender: ForwardedReportSender = {
                senderDaemonId,
                nodeDaemonId: await ownerRosterNodeDaemonLookup(_ctx, claim.meshId),
            };
            const result = acceptForwardedWorkerCompletionReport(claim, report, { sender, isSelfDaemon: selfDaemonPredicate(_ctx), reportedAtMs: decoded.reportedAtMs });
            // ONE owner-side line per forwarded report (the refusal used to be silent).
            if (result.accepted) {
                LOG.info('WorkerReport', `Forwarded ${report.outcome} report for ${claimLabel} → accepted as task ${result.taskId} attempt ${result.attemptId ?? '?'}${result.late ? ` (late, after ${result.late.terminalOutcome})` : ''}${result.duplicate ? ' (duplicate)' : ''}`);
            } else {
                LOG.warn('WorkerReport', `Forwarded ${report.outcome} report for ${claimLabel} → refused ${result.refusal}${result.detail ? ` — ${result.detail}` : ''}`);
            }
            return toReportResponse(result);
        } catch (e: any) {
            LOG.warn('WorkerReport', `Forwarded report for ${claimLabel} failed: ${e?.message || e}`);
            return { success: false, error: e?.message || String(e) };
        }
    },

    /** Record a mid-task progress note. Never terminal. */
    worker_progress_update: async (_ctx: LowFamilyContext, args: any) => {
        if (!args?.prepared) {
            const { resolveWorkerIdentity } = await import('../../mesh/worker-report.js');
            const bound = resolveWorkerIdentity(args ?? {}) ?? await resolveRemoteWorker(_ctx, args ?? {});
            if (bound && readBridgePolicy(MeshRuntimeStore.getInstance().db, bound.meshId)) return { success: false, error: 'worker_protocol_provenance_required' };
        }
        const prepared = args?.prepared ? validatePreparedDelivery(MeshRuntimeStore.getInstance().db, args) : null;
        if (args?.prepared && !prepared) return { success: false, error: 'worker_protocol_provenance_required' };
        const note = typeof args?.note === 'string' ? args.note.trim() : '';
        if (!note) return { success: false, error: 'note required' };
        try {
            const { hasLocalWorkerIdentity } = await import('../../mesh/worker-report.js');
            const { acceptWorkerProgressUpdate, acceptWorkerProgressUpdateForIdentity } = await import('../../mesh/worker-report-progress.js');
            const credential = { token: args?.token, bind: args?.bind };
            // Durable delivery: an already-accepted note re-sent after a transport timeout
            // is answered from the replay record — it must not page the coordinator twice.
            const deliveryId = normalizeWorkerDeliveryId(args?.deliveryId);
            const replay = prepared ? undefined : recallWorkerDelivery('progress', credential, deliveryId);
            if (replay) return { ...replay, success: true, duplicate: true };
            const reportedAtMs = args?.reportedAtMs;
            let response: Record<string, unknown> & { success: boolean };
            // F7 (progress axis): same routing as the completion report — no
            // local task + an assignment stamp naming another owner ⇒ relay the
            // note to that owner (it holds the attempt the row hangs off).
            if (!hasLocalWorkerIdentity(credential, { isSelfDaemon: selfDaemonPredicate(_ctx), reportedAtMs })) {
                const remote = await resolveRemoteWorker(_ctx, args);
                if (remote) {
                    response = await forwardToOwner(_ctx, remote, WORKER_PROGRESS_FORWARD_COMMAND, { note, ...(deliveryId ? { deliveryId } : {}), ...(typeof reportedAtMs === 'number' ? { reportedAtMs } : {}) }, 'progress note');
                    rememberWorkerDelivery('progress', credential, deliveryId, response);
                    return response;
                }
            }
            if (prepared) {
                const self = bridgeIdentity(_ctx.deps.statusInstanceId ?? '', _ctx.deps.statusVersion);
                return commitLocalBridgeDelivery(MeshRuntimeStore.getInstance().db, { protocol: 1, kind: 'progress', senderDaemonId: self.daemonId, senderCommit: self.commit,
                    senderVersion: self.version, ...prepared, payload: { note } }, () => {
                    const attempt = MeshRuntimeStore.getInstance().turnStore().getAttempt(prepared.attemptId);
                    if (!attempt || attempt.generation !== prepared.generation || attempt.sessionId !== prepared.sessionId) return { success: false, error: 'stale_report' };
                    if (attempt.terminal || MeshRuntimeStore.getInstance().turnStore().findLatestAttemptForTask(prepared.meshId, prepared.taskId)?.attemptId !== prepared.attemptId) return { success: false, error: 'stale_report' };
                    // eslint-disable-next-line no-restricted-syntax -- Prepared node id is an immutable snapshot of this stored attempt; require exact equality.
                    if (!daemonIdsEquivalent(attempt.ownerDaemonId, self.daemonId) || attempt.meshId !== prepared.meshId || attempt.taskId !== prepared.taskId || attempt.nodeId !== prepared.nodeId) return { success: false, error: 'unauthenticated' };
                    if (Date.now() - prepared.reportedAtMs > BRIDGE_MAX_AGE_MS || prepared.reportedAtMs > Date.now() + 60_000) return { success: false, error: 'stale_report' };
                    return toProgressResponse(acceptWorkerProgressUpdateForIdentity({ token: '', ...prepared }, note, { deliveryId }));
                });
            }
            const result = acceptWorkerProgressUpdate(credential, note, { reportedAtMs, deliveryId });
            if (!result.accepted) logLocalWorkerRefusal('progress note', credential, result.refusal ?? 'unauthenticated', result.detail);
            response = toProgressResponse(result);
            rememberWorkerDelivery('progress', credential, deliveryId, response);
            return response;
        } catch (e: any) {
            return { success: false, error: e?.message || String(e) };
        }
    },

    /**
     * F7 (progress axis), OWNER side: a progress note a remote worker daemon
     * relayed here. Authorised exactly like a forwarded completion report
     * (`resolveForwardedWorkerIdentity` with the transport-stamped sender), then
     * recorded by the local progress body.
     */
    [WORKER_PROGRESS_FORWARD_COMMAND]: async (_ctx: LowFamilyContext, args: any) => {
        if (readBridgePolicy(MeshRuntimeStore.getInstance().db, args?.meshId)) return { success: false, error: 'worker_protocol_provenance_required' };
        const decoded = decodeForwardedWorkerProgress(args);
        if (!decoded) return { success: false, error: `${WORKER_PROGRESS_FORWARD_COMMAND}: request failed decode (bad shape)` };
        const { claim, note } = decoded;
        const senderDaemonId = readMeshSender(args);
        const claimLabel = `session ${claim.sessionId} (claimed task ${claim.taskId ?? '?'} attempt ${claim.attemptId ?? '?'}) from ${senderDaemonId ? senderDaemonId.slice(0, 20) : 'an unidentified daemon'}`;
        try {
            const { acceptForwardedWorkerProgressUpdate } = await import('../../mesh/worker-report-progress.js');
            const sender: ForwardedReportSender = {
                senderDaemonId,
                nodeDaemonId: await ownerRosterNodeDaemonLookup(_ctx, claim.meshId),
            };
            const result = acceptForwardedWorkerProgressUpdate(claim, note, { sender, isSelfDaemon: selfDaemonPredicate(_ctx), reportedAtMs: decoded.reportedAtMs, deliveryId: decoded.deliveryId });
            // ONE owner-side line per forwarded progress note.
            if (result.accepted) {
                LOG.info('WorkerReport', `Forwarded progress note for ${claimLabel} → accepted for task ${result.taskId ?? '?'}${result.surfacedToCoordinator ? ' (surfaced to coordinator)' : ''}`);
            } else {
                LOG.warn('WorkerReport', `Forwarded progress note for ${claimLabel} → refused ${result.refusal ?? 'unauthenticated'}${result.detail ? ` — ${result.detail}` : ''}`);
            }
            return toProgressResponse(result);
        } catch (e: any) {
            LOG.warn('WorkerReport', `Forwarded progress note for ${claimLabel} failed: ${e?.message || e}`);
            return { success: false, error: e?.message || String(e) };
        }
    },
};

export const workerReportSpecs = defineCommandSpecs('low', workerReportHandlers, {
    worker_bridge_prepare: { sources: ['ipc', 'standalone'] },
    // Only another daemon's relay may present a forwarded report or progress
    // note (never a dashboard, the API, or a local worker MCP over IPC).
    // The router additionally requires the sender on the claimed mesh's roster;
    // the handler then requires it to own the node the task was assigned to.
    [WORKER_REFUSAL_FORWARD_COMMAND]: { sources: ['mesh'], meshSender: 'roster' },
    [WORKER_REPORT_FORWARD_COMMAND]: { sources: ['mesh'], meshSender: 'roster' },
    [WORKER_PROGRESS_FORWARD_COMMAND]: { sources: ['mesh'], meshSender: 'roster' },
}, { meshSender: 'authenticated_peer' });

Object.defineProperty(workerReportHandlers, 'artifact_index_forwarded', {
    value: async (ctx: LowFamilyContext, args: any) => {
        const { handleArtifactIndexForwarded } = await import('../med-family/artifacts.js');
        return handleArtifactIndexForwarded(ctx as any, args);
    },
    enumerable: false,
    configurable: true,
    writable: true,
});
