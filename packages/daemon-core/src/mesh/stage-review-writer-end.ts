import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { daemonIdsEquivalent, meshNodeIdMatches, sessionIdsEquivalent } from '@adhdev/mesh-shared';
import { resolveInstanceConfigDir } from '@adhdev/session-host-core';
import { isWriterStopPending } from '../commands/mesh-writer-stop-journal.js';
import { resolveSessionHostAppName } from '../session-host/app-name.js';
import { LocalRecordStore } from './mesh-local-record-store.js';
import type { MeshRuntimeStore } from './mesh-runtime-store.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';
import type { TurnAttempt } from './turn-ledger/types.js';
import { sessionStopPending } from './mesh-session-stop-fence.js';

type WriterStore = Pick<MeshRuntimeStore, 'db' | 'turnStore'>;

export function stageReviewAttempt(store: WriterStore, row: MeshWorkQueueEntry, owner: string): TurnAttempt | undefined {
    const attempt = store.turnStore().findLatestAttemptForTask(row.meshId, row.id);
    if (attempt?.scope !== 'mesh_queue' || attempt.attemptId !== row.attemptId
        || !attempt.nodeId || !meshNodeIdMatches({ nodeId: attempt.nodeId }, row.assignedNodeId)
        || !sessionIdsEquivalent(attempt.sessionId, row.assignedSessionId)
        || !attempt.providerType || attempt.providerType !== row.assignedProviderType
        || !daemonIdsEquivalent(attempt.ownerDaemonId, owner)
        || attempt.dispatchNonce !== (row.dispatchNonce ?? null)) return undefined;
    return attempt;
}

/**
 * Resolve the authoritative failed attempt for a terminal ceiling review child.
 * A child that failed while still assigned keeps full queue-row bindings; a child
 * that exhausted reclaim budget after `requeueTaskForLedgerReclaim` has all four
 * assignment fields cleared, `requeuedAt` stamped, and `dispatchNonce` bumped.
 */
export function failedCeilingReviewAttempt(store: WriterStore, row: MeshWorkQueueEntry, owner: string): TurnAttempt | undefined {
    if (row.status !== 'failed') return undefined;
    const hasBinding = row.attemptId !== undefined || row.assignedNodeId !== undefined
        || row.assignedSessionId !== undefined || row.assignedProviderType !== undefined;
    const attempt = hasBinding
        ? stageReviewAttempt(store, row, owner)
        : store.turnStore().findLatestAttemptForTask(row.meshId, row.id);
    if (!attempt || attempt.scope !== 'mesh_queue' || attempt.meshId !== row.meshId || attempt.taskId !== row.id
        || !attempt.nodeId || !attempt.sessionId?.trim() || !attempt.providerType
        || !daemonIdsEquivalent(attempt.ownerDaemonId, owner)
        || attempt.state !== 'failed' || attempt.terminal?.outcome !== 'failed'
        || attempt.terminal.strength !== 'genuine' || attempt.terminal.reason !== 'reclaim_budget_exhausted') {
        return undefined;
    }
    if (!hasBinding) {
        const requeuedAt = typeof row.requeuedAt === 'string' ? Date.parse(row.requeuedAt) : Number.NaN;
        if (attempt.reclaimCount < 1 || attempt.generation < attempt.reclaimCount
            || !Number.isFinite(requeuedAt) || requeuedAt < attempt.acceptedAt || requeuedAt > attempt.terminal.at
            || (row.targetNodeId && !meshNodeIdMatches({ nodeId: attempt.nodeId }, row.targetNodeId))
            || (row.reviewInputScope && !meshNodeIdMatches({ nodeId: row.reviewInputScope.nodeId }, attempt.nodeId))) {
            return undefined;
        }
        if (!Number.isSafeInteger(row.dispatchNonce) || row.dispatchNonce! < 1) return undefined;
        if (attempt.dispatchNonce !== null) {
            if (!Number.isSafeInteger(attempt.dispatchNonce) || attempt.dispatchNonce < 0
                || row.dispatchNonce! <= attempt.dispatchNonce
                || row.dispatchNonce! > attempt.dispatchNonce + attempt.reclaimCount) return undefined;
        } else if (row.dispatchNonce! > attempt.reclaimCount) {
            return undefined;
        }
    }
    if (row.autoLaunch?.status === 'started'
        || (row.autoLaunch?.sessionId && !sessionIdsEquivalent(row.autoLaunch.sessionId, attempt.sessionId))) {
        return undefined;
    }
    const attempts = store.turnStore().listAttemptsForTask(row.meshId, row.id);
    if (attempts.some(other => other.attemptId !== attempt.attemptId && (
        !other.terminal || other.state === 'completed' || other.terminal.outcome === 'completed'
        || other.data.report?.outcome === 'completed'
        || (other.data.writerStop && (!other.data.writerStop.confirmed || !!other.data.writerStop.settledBy))
    ))) return undefined;
    if (store.db.prepare("SELECT 1 FROM mesh_task_outputs WHERE mesh_id = ? AND task_id = ? AND status = 'completed' LIMIT 1")
        .get(row.meshId, row.id)) return undefined;
    return attempt;
}

export function attemptHasWriterConflict(store: WriterStore, attempt: TurnAttempt): boolean {
    const sessionId = attempt.sessionId.trim();
    return sessionStopPending(store.db, sessionId) || isWriterStopPending(sessionId, store.db)
        || store.turnStore().listOpenAttempts().some(open => sessionIdsEquivalent(open.sessionId, sessionId)
            || (open.meshId === attempt.meshId && open.taskId === attempt.taskId))
        || !!store.db.prepare(`SELECT 1 FROM mesh_queue WHERE status = 'assigned' AND TRIM(assigned_session_id) = ?
            AND NOT (mesh_id = ? AND id = ?) LIMIT 1`).get(sessionId, attempt.meshId, attempt.taskId);
}

function readHostFile(dir: string, file: string): Buffer | undefined {
    const path = join(dir, file);
    let before;
    try { before = lstatSync(path); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
    }
    if (realpathSync.native(path) !== path || !before.isFile() || before.nlink !== 1
        || (before.mode & 0o022) !== 0 || before.size > 1024 * 1024
        || (process.getuid && before.uid !== process.getuid())) throw new Error('untrusted_session_host_record');
    const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
        const stat = fstatSync(fd);
        if (stat.dev !== before.dev || stat.ino !== before.ino || stat.size !== before.size)
            throw new Error('untrusted_session_host_record');
        const bytes = Buffer.alloc(stat.size + 1);
        let count = 0;
        while (count < bytes.length) {
            const read = readSync(fd, bytes, count, bytes.length - count, null);
            if (!read) break;
            count += read;
        }
        const after = lstatSync(path);
        if (count !== stat.size || after.dev !== stat.dev || after.ino !== stat.ino
            || after.ctimeMs !== stat.ctimeMs || after.mtimeMs !== stat.mtimeMs)
            throw new Error('untrusted_session_host_record');
        return bytes.subarray(0, count);
    } finally { closeSync(fd); }
}

function canonicalWorkspace(workspace: unknown): string | undefined {
    if (typeof workspace !== 'string' || !isAbsolute(workspace)) return undefined;
    try { return realpathSync.native(workspace); } catch { return undefined; }
}

const HOST_TERMINATION_KEYS = new Set(['lifecycle', 'reason', 'signal', 'exitCode', 'terminatedAt',
    'osPid', 'previousLifecycle', 'lastOutputAt', 'requestedStop']);
const STOP_FENCE_EXPECTED_KEYS = new Set(['sessionId', 'hostBootId', 'runtimeKey', 'startedAt',
    'taskId', 'attemptId', 'generation', 'dispatchNonce']);

function readConfirmedStopFence(db: WriterStore['db'], meshId: string, sessionId: string) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mesh_session_stop_fences'").get()) return undefined;
    const rows = db.prepare('SELECT mesh_id, state, expected_json FROM mesh_session_stop_fences WHERE TRIM(session_id) = ?')
        .all(sessionId) as Array<{ mesh_id: string; state: string; expected_json?: string | null }>;
    if (rows.length !== 1) return undefined;
    const row = rows[0]!;
    if (row.mesh_id !== meshId || row.state !== 'stopped' || !row.expected_json) return undefined;
    let expected: Record<string, unknown>;
    try { expected = JSON.parse(row.expected_json); } catch { return undefined; }
    if (!expected || typeof expected !== 'object' || Array.isArray(expected)
        || Object.keys(expected).some(k => !STOP_FENCE_EXPECTED_KEYS.has(k))
        || typeof expected.sessionId !== 'string' || !sessionIdsEquivalent(expected.sessionId, sessionId)
        || typeof expected.hostBootId !== 'string' || !expected.hostBootId.trim()
        || typeof expected.runtimeKey !== 'string' || !expected.runtimeKey.trim()
        || !Number.isSafeInteger(expected.startedAt) || (expected.startedAt as number) <= 0) return undefined;
    const taskId = expected.taskId === null ? null
        : typeof expected.taskId === 'string' && expected.taskId.trim() ? expected.taskId : undefined;
    const attemptId = expected.attemptId === null ? null
        : typeof expected.attemptId === 'string' && expected.attemptId.trim() ? expected.attemptId : undefined;
    const generation = expected.generation === null ? null
        : Number.isSafeInteger(expected.generation) ? (expected.generation as number) : undefined;
    const dispatchNonce = expected.dispatchNonce === null ? null
        : Number.isSafeInteger(expected.dispatchNonce) ? (expected.dispatchNonce as number) : undefined;
    if (taskId === undefined || attemptId === undefined || generation === undefined || dispatchNonce === undefined) return undefined;
    return {
        hostBootId: expected.hostBootId as string,
        runtimeKey: expected.runtimeKey as string,
        startedAt: expected.startedAt as number,
        taskId, attemptId, generation, dispatchNonce,
    };
}

/**
 * The cleanup display ledger can contain pre-stop intents and requested-node
 * records that do not prove which checkout the stopped runtime used. Join the
 * host's own durable exit to its retained runtime incarnation, the local native
 * tombstone ledger observation, or (for host-confirmed mesh cleanup stops) a
 * confirmed stop fence corroborated by the host-observed runtime incarnation or
 * a previously verified byte-exact pin. A recovered incarnation can outlive
 * runtime-file cleanup only while the original tombstone is still byte-exact.
 */
export function readStageWriterEnd(store: WriterStore, attempt: TurnAttempt, workspace: string,
    pinned?: { sha256: string; incarnation?: { startedAt: number; runtimeKey: string } }) {
    return resolveStageWriterEnd(store, attempt, workspace, { pinned });
}

/** Revision dispatch checks its checkout separately. A dead-session proof is sufficient here. */
export function stageRevisionWriterEnded(store: WriterStore, attempt: TurnAttempt, workspace: string): boolean {
    return !!resolveStageWriterEnd(store, attempt, workspace, { allowConfirmedCleanupWithoutRuntime: true });
}

function resolveStageWriterEnd(store: WriterStore, attempt: TurnAttempt, workspace: string, options: {
    pinned?: { sha256: string; incarnation?: { startedAt: number; runtimeKey: string } };
    allowConfirmedCleanupWithoutRuntime?: boolean;
}) {
    const { pinned } = options;
    if (!attempt.meshId || !attempt.taskId || !attempt.terminal || attempt.state !== 'completed'
        || attempt.terminal.outcome !== 'completed' || !['genuine', 'tool_report'].includes(attempt.terminal.strength)
        || attempt.data.writerStop?.settledBy || (attempt.data.writerStop && !attempt.data.writerStop.confirmed)
        || attemptHasWriterConflict(store, attempt)) return undefined;
    const checkout = canonicalWorkspace(workspace);
    if (!checkout) return undefined;
    const id = attempt.sessionId.trim();
    const app = resolveSessionHostAppName();
    if (!/^[\w-]+$/.test(id) || !/^[\w-]+$/.test(app)) return undefined;

    // A later binding, including a terminal turn or a reclaim away from this id,
    // prevents joining an unscoped historical host exit to this attempt.
    if (store.db.prepare(`SELECT 1 FROM turn_attempts WHERE attempt_id != ? AND
        (TRIM(session_id) = ? OR TRIM(prev_gen_session_id) = ?) AND
        (accepted_at >= ? OR terminal_at >= ? OR terminal_outcome IS NULL) LIMIT 1`)
        .get(attempt.attemptId, id, id, attempt.acceptedAt, attempt.acceptedAt)) return undefined;
    if (attempt.prevGeneration && sessionIdsEquivalent(attempt.prevGeneration.sessionId, id)) return undefined;

    const root = join(realpathSync.native(resolveInstanceConfigDir(process.env)), 'session-host', app);
    const file = `${id}.json`;
    const raw = readHostFile(join(root, 'tombstones'), file);
    if (!raw) return undefined;
    const dead = JSON.parse(raw.toString('utf8'));
    const exit = dead.termination;
    const finishedAt = attempt.data.report?.generation === attempt.generation
        ? attempt.data.report.at : attempt.terminal.at;
    const maxStartedAt = attempt.consumedAt !== null
        ? Math.min(attempt.consumedAt, finishedAt)
        : finishedAt;
    const unboundStartedUpperBound = attempt.consumedAt !== null
        ? maxStartedAt
        : Math.min(attempt.acceptedAt, finishedAt);
    const requestedStop = exit?.requestedStop;
    if (Object.keys(dead).some(key => !['sessionId', 'termination', 'updatedAt'].includes(key))
        || dead.sessionId !== id || exit?.lifecycle !== 'stopped' || exit.reason !== 'exit'
        || Object.keys(exit).some(key => !HOST_TERMINATION_KEYS.has(key)) || exit.exitCode !== 0 || (exit.signal !== null && exit.signal !== 0)
        || (requestedStop !== undefined && requestedStop !== 'stop')
        || !Number.isSafeInteger(exit.terminatedAt) || exit.terminatedAt < attempt.acceptedAt
        || exit.terminatedAt < finishedAt
        || !Number.isSafeInteger(dead.updatedAt) || dead.updatedAt < exit.terminatedAt
        || dead.updatedAt > Date.now()) return undefined;
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const persisted = readHostFile(join(root, 'runtimes'), file);
    let incarnation = pinned?.sha256 === sha256 ? pinned.incarnation : undefined;
    let runtimeCorroborated = false;
    let runtimeBoundToAttempt = false;
    let runtimeStartedAt: number | undefined;
    if (persisted) {
        const record = JSON.parse(persisted.toString('utf8')).record;
        const assignment = record?.meta?.meshActiveAssignment;
        const hasAssignment = assignment !== undefined && assignment !== null;
        if (record?.sessionId !== id || canonicalWorkspace(record.workspace) !== checkout || record.providerType !== attempt.providerType
            || record.lifecycle !== 'stopped' || record.termination?.terminatedAt !== exit.terminatedAt
            || !Number.isSafeInteger(record.startedAt) || record.startedAt <= 0 || record.startedAt > maxStartedAt
            || typeof record.runtimeKey !== 'string' || !record.runtimeKey
            || (incarnation && (incarnation.startedAt !== record.startedAt || incarnation.runtimeKey !== record.runtimeKey))
            || (hasAssignment && (typeof assignment !== 'object' || Array.isArray(assignment)
                || assignment.meshId !== attempt.meshId || assignment.taskId !== attempt.taskId
                || assignment.attemptId !== attempt.attemptId || assignment.generation !== attempt.generation
                || assignment.dispatchNonce !== attempt.dispatchNonce || !daemonIdsEquivalent(assignment.ownerDaemonId, attempt.ownerDaemonId)
                || !attempt.nodeId || !meshNodeIdMatches({ nodeId: assignment.nodeId }, attempt.nodeId)))) return undefined;
        incarnation = { startedAt: record.startedAt, runtimeKey: record.runtimeKey };
        runtimeCorroborated = true;
        runtimeBoundToAttempt = hasAssignment;
        runtimeStartedAt = record.startedAt;
    }
    const ledger = new LocalRecordStore(store.db).query(attempt.meshId, { kinds: ['session_stopped'], sessionId: id });
    const native = ledger.filter(record => record.payload?.source === 'session_host_tombstone');
    if (requestedStop === 'stop') {
        const fence = readConfirmedStopFence(store.db, attempt.meshId, id);
        if (!fence || fence.startedAt > maxStartedAt) return undefined;
        const fenceBoundToAttempt = fence.taskId !== null;
        if (fenceBoundToAttempt) {
            if (fence.taskId !== attempt.taskId || fence.attemptId !== attempt.attemptId
                || fence.generation !== attempt.generation || fence.dispatchNonce !== attempt.dispatchNonce) return undefined;
        } else if (fence.attemptId !== null || fence.generation !== null || fence.dispatchNonce !== null) {
            return undefined;
        }
        if (incarnation && (incarnation.startedAt !== fence.startedAt || incarnation.runtimeKey !== fence.runtimeKey)) return undefined;
        incarnation = { startedAt: fence.startedAt, runtimeKey: fence.runtimeKey };
        if (native.length) return undefined;
        const windowLedger = ledger.filter(record => Date.parse(record.timestamp) >= attempt.acceptedAt);
        const validCleanup = (record: (typeof ledger)[number]) => {
            const at = Date.parse(record.timestamp);
            return record.payload?.intentional === true
                && record.payload?.reason === 'operator_cleanup'
                && record.payload?.source === 'mesh_cleanup_sessions'
                && record.payload?.action === 'stop_session'
                && (!record.taskId || record.taskId === attempt.taskId)
                && (!record.providerType || record.providerType === attempt.providerType)
                && at >= finishedAt && at <= dead.updatedAt
                && (!record.nodeId || meshNodeIdMatches({ nodeId: record.nodeId }, attempt.nodeId ?? undefined))
                && (record.payload?.workspace === undefined || canonicalWorkspace(record.payload.workspace) === checkout);
        };
        if (windowLedger.some(record => !validCleanup(record))) return undefined;
        const pinnedCorroborated = pinned?.sha256 === sha256
            && pinned.incarnation?.startedAt === fence.startedAt
            && pinned.incarnation?.runtimeKey === fence.runtimeKey;
        // Old cleanup fences may be unbound: cleanup selected the session after its turn
        // released the assignment. For dispatch, join the stop to that turn by its
        // consumed session, the fence's incarnation window and a pre-stop intent.
        // Automatic cleanup omits checkout metadata and retries can log multiple intents.
        const terminalAt = attempt.terminal.at;
        const report = attempt.data.report;
        const consumedAt = attempt.consumedAt;
        const cleanupCorroborated = options.allowConfirmedCleanupWithoutRuntime && !persisted
            && !attempt.prevGeneration
            && (fenceBoundToAttempt || (consumedAt !== null && consumedAt >= attempt.acceptedAt && consumedAt <= finishedAt))
            && (attempt.terminal.strength !== 'tool_report' || report?.generation === attempt.generation)
            && (!report || (report.generation === attempt.generation && report.outcome === 'completed'
                && report.at >= attempt.acceptedAt && report.at <= terminalAt))
            && windowLedger.some(record => {
                const at = Date.parse(record.timestamp);
                return at >= terminalAt && at <= exit.terminatedAt;
            });
        if (!runtimeCorroborated && !pinnedCorroborated && !cleanupCorroborated) return undefined;
        if (fence.startedAt > unboundStartedUpperBound && !runtimeBoundToAttempt && !fenceBoundToAttempt && !pinnedCorroborated) {
            return undefined;
        }
    } else {
        if (runtimeCorroborated && runtimeStartedAt! > unboundStartedUpperBound && !runtimeBoundToAttempt) return undefined;
        if (ledger.some(record => record.payload?.intentional === true && Date.parse(record.timestamp) >= attempt.acceptedAt)
            || native.some(record => record.taskId && record.taskId !== attempt.taskId
            || !meshNodeIdMatches({ nodeId: record.nodeId }, attempt.nodeId ?? undefined) || record.providerType !== attempt.providerType
            || canonicalWorkspace(record.payload?.workspace) !== checkout || record.payload?.observedVia !== 'session_exit'
            || record.payload?.reason !== 'self_exit' || Date.parse(String(record.payload?.terminatedAt)) !== exit.terminatedAt)) return undefined;

        if (!incarnation && !native.length) return undefined;
    }
    return { meshId: attempt.meshId, taskId: attempt.taskId, ownerDaemonId: attempt.ownerDaemonId, nodeId: attempt.nodeId,
        providerType: attempt.providerType, attemptId: attempt.attemptId, generation: attempt.generation, dispatchNonce: attempt.dispatchNonce,
        acceptedAt: attempt.acceptedAt, terminalAt: attempt.terminal.at, sessionId: id, endedAt: exit.terminatedAt, sha256, ...(incarnation ? { incarnation } : {}) };
}
