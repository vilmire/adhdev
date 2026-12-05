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

/**
 * The cleanup display ledger can contain pre-stop intents and generic IPC
 * records. Join the host's own durable exit to either its retained incarnation
 * or the local native ledger observation. A recovered incarnation can outlive
 * runtime-file cleanup only while the original tombstone is still byte-exact.
 */
export function readStageWriterEnd(store: WriterStore, attempt: TurnAttempt, workspace: string,
    pinned?: { sha256: string; incarnation?: { startedAt: number; runtimeKey: string } }) {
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
    if (Object.keys(dead).some(key => !['sessionId', 'termination', 'updatedAt'].includes(key))
        || dead.sessionId !== id || exit?.lifecycle !== 'stopped' || exit.reason !== 'exit'
        || Object.keys(exit).some(key => !HOST_TERMINATION_KEYS.has(key)) || exit.exitCode !== 0 || (exit.signal !== null && exit.signal !== 0) || exit.requestedStop
        || !Number.isSafeInteger(exit.terminatedAt) || exit.terminatedAt < attempt.acceptedAt
        || exit.terminatedAt < (attempt.data.report?.generation === attempt.generation
            ? attempt.data.report.at : attempt.terminal.at)
        || !Number.isSafeInteger(dead.updatedAt) || dead.updatedAt < exit.terminatedAt
        || dead.updatedAt > Date.now()) return undefined;
    const sha256 = createHash('sha256').update(raw).digest('hex');
    const persisted = readHostFile(join(root, 'runtimes'), file);
    let incarnation = pinned?.sha256 === sha256 ? pinned.incarnation : undefined;
    if (persisted) {
        const record = JSON.parse(persisted.toString('utf8')).record;
        const assignment = record?.meta?.meshActiveAssignment;
        if (record?.sessionId !== id || canonicalWorkspace(record.workspace) !== checkout || record.providerType !== attempt.providerType
            || record.lifecycle !== 'stopped' || record.termination?.terminatedAt !== exit.terminatedAt
            || !Number.isSafeInteger(record.startedAt) || record.startedAt <= 0 || record.startedAt > attempt.acceptedAt
            || typeof record.runtimeKey !== 'string' || !record.runtimeKey
            || (incarnation && (incarnation.startedAt !== record.startedAt || incarnation.runtimeKey !== record.runtimeKey))
            || (assignment && (assignment.meshId !== attempt.meshId || assignment.taskId !== attempt.taskId
                || assignment.attemptId !== attempt.attemptId || assignment.generation !== attempt.generation
                || assignment.dispatchNonce !== attempt.dispatchNonce || !daemonIdsEquivalent(assignment.ownerDaemonId, attempt.ownerDaemonId)
                || !meshNodeIdMatches({ nodeId: assignment.nodeId }, attempt.nodeId ?? undefined)))) return undefined;
        incarnation = { startedAt: record.startedAt, runtimeKey: record.runtimeKey };
    }
    const ledger = new LocalRecordStore(store.db).query(attempt.meshId, { kinds: ['session_stopped'], sessionId: id });
    const native = ledger.filter(record => record.payload?.source === 'session_host_tombstone');
    if (ledger.some(record => record.payload?.intentional === true && Date.parse(record.timestamp) >= attempt.acceptedAt)
        || native.some(record => record.taskId && record.taskId !== attempt.taskId
        || !meshNodeIdMatches({ nodeId: record.nodeId }, attempt.nodeId ?? undefined) || record.providerType !== attempt.providerType
        || canonicalWorkspace(record.payload?.workspace) !== checkout || record.payload?.observedVia !== 'session_exit'
        || record.payload?.reason !== 'self_exit' || Date.parse(String(record.payload?.terminatedAt)) !== exit.terminatedAt)) return undefined;

    if (!incarnation && !native.length) return undefined;
    return { meshId: attempt.meshId, taskId: attempt.taskId, ownerDaemonId: attempt.ownerDaemonId, nodeId: attempt.nodeId,
        providerType: attempt.providerType, attemptId: attempt.attemptId, generation: attempt.generation, dispatchNonce: attempt.dispatchNonce,
        acceptedAt: attempt.acceptedAt, terminalAt: attempt.terminal.at, sessionId: id, endedAt: exit.terminatedAt, sha256, ...(incarnation ? { incarnation } : {}) };
}
