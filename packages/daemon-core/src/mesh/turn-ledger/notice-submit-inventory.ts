/** Owned by turn.deliver. A delivery claim/queued result is not a native ACK.
 * Intent precedes submit; only the input funnel's exact native observer settles it.
 * Rows survive crash, including unavailable observers and pending native retries. */
import { randomUUID } from 'node:crypto';
import { MAINTENANCE_BOOT_NONCE } from '../../maintenance/cooperative-gate.js';
import { isApplicationAck, MAX_PROVEN_RESENDS, type ConsumeView, type InputConsumeAck } from '../../sessions/input-consume-ack.js';
import type { NoticeWriteState } from '../../sessions/session-input-service.js';
import { isPidAlive } from '../../system/process-utils.js';
import type { TurnLedger } from './ledger.js';
import { deliveryClaimId } from './store.js';

export type { NoticeWriteState } from '../../sessions/session-input-service.js';
interface NoticeCoordinates { meshId: string; writer: string; seq: number }

interface NoticeSubmitRow {
    operation_id: string;
    message_id: string;
    mesh_id: string;
    writer: string;
    seq: number;
    session_id: string;
    daemon_id: string;
    pid: number;
    boot_nonce: string;
    state: string;
    outcome: string | null;
    updated_at: number;
    revision: number;
    write_started_at: number | null;
    fifo_only: number;
    recovery: 'fifo' | 'proven_retry' | null;
}

export function createNoticeSubmitInventory(
    ledger: Pick<TurnLedger, 'store' | 'selfDaemonId'>,
    consume?: Pick<InputConsumeAck, 'read' | 'claimRetry'>,
    { pid = process.pid, bootNonce = MAINTENANCE_BOOT_NONCE, now = Date.now, pidAlive = isPidAlive } = {},
) {
    const { store, selfDaemonId } = ledger;
    const db = store.db;
    const active = new Set<string>();
    db.exec(`CREATE TABLE IF NOT EXISTS turn_notice_submit_metadata(
        operation_id TEXT PRIMARY KEY,message_id TEXT NOT NULL,mesh_id TEXT NOT NULL,writer TEXT NOT NULL,seq INTEGER NOT NULL,
        session_id TEXT NOT NULL,daemon_id TEXT NOT NULL,pid INTEGER NOT NULL,boot_nonce TEXT NOT NULL,
        state TEXT NOT NULL,outcome TEXT,revision INTEGER NOT NULL,updated_at INTEGER NOT NULL)`);
    // Keep the maintenance inventory wire shape and old rows intact.
    db.transaction(() => {
        const columns = db.pragma('table_info(turn_notice_submit_metadata)') as Array<{ name: string }>;
        if (!columns.some(c => c.name === 'fifo_only')) db.exec('ALTER TABLE turn_notice_submit_metadata ADD COLUMN fifo_only INTEGER NOT NULL DEFAULT 0');
        if (!columns.some(c => c.name === 'write_started_at')) db.exec('ALTER TABLE turn_notice_submit_metadata ADD COLUMN write_started_at INTEGER');
        if (!columns.some(c => c.name === 'recovery')) db.exec('ALTER TABLE turn_notice_submit_metadata ADD COLUMN recovery TEXT');
        db.exec(`CREATE INDEX IF NOT EXISTS ix_notice_submit_message ON turn_notice_submit_metadata(message_id);
            CREATE INDEX IF NOT EXISTS ix_notice_submit_recent ON turn_notice_submit_metadata(updated_at);
            CREATE TABLE IF NOT EXISTS turn_notice_submit_companions(
                message_id TEXT NOT NULL, operation_id TEXT NOT NULL,
                PRIMARY KEY(message_id, operation_id))`);
    }).immediate();

    const messageIdFor = ({ meshId, writer, seq }: NoticeCoordinates) => `notify:${meshId}:${writer}:${seq}`;
    const latest = db.prepare(`SELECT m.* FROM turn_notice_submit_metadata m
        WHERE m.rowid IN (SELECT rowid FROM turn_notice_submit_metadata WHERE message_id=?
                UNION ALL SELECT op.rowid FROM turn_notice_submit_companions c
                JOIN turn_notice_submit_metadata op ON op.operation_id=c.operation_id WHERE c.message_id=?)
        AND m.daemon_id=? AND m.outcome IS NOT 'duplicate'
        AND NOT (m.state='intent' AND m.outcome IS 'refused') ORDER BY m.rowid DESC LIMIT 1`);
    const latestFor = (id: string) => latest.get(id, id, selfDaemonId) as NoticeSubmitRow | undefined;
    const restored = (row: Pick<NoticeSubmitRow, 'pid' | 'boot_nonce'>) => row.pid !== pid || row.boot_nonce !== bootNonce;
    function canSubmit(entry: NoticeCoordinates, companion = false) {
        const id = messageIdFor(entry);
        if (consume?.read(id)?.state === 'consumed') return false;
        const row = latestFor(id);
        // Replays retain their own message identity and ACK row.
        return !row || (!companion && row.recovery !== null);
    }
    const insertOperation = db.transaction((operationId: string, entry: NoticeCoordinates, sessionId: string, companions: readonly NoticeCoordinates[]) => {
        if ([entry, ...companions].some((member, index) =>
            store.isDeliveryClaimed(member.meshId, member.writer, member.seq) || !canSubmit(member, index > 0))) return false;
        db.prepare(`INSERT INTO turn_notice_submit_metadata
            (operation_id,message_id,mesh_id,writer,seq,session_id,daemon_id,pid,boot_nonce,state,outcome,revision,updated_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(operationId, messageIdFor(entry), entry.meshId, entry.writer, entry.seq, sessionId, selfDaemonId, pid, bootNonce, 'intent', null, 1, now());
        const insertCompanion = db.prepare('INSERT INTO turn_notice_submit_companions VALUES(?, ?)');
        for (const companion of companions) insertCompanion.run(messageIdFor(companion), operationId);
        return true;
    }).immediate;
    function begin(entry: NoticeCoordinates, sessionId: string, companions: readonly NoticeCoordinates[] = []) {
        const operationId = randomUUID();
        if (!insertOperation(operationId, entry, sessionId, companions)) return undefined;
        const observe = (state: NoticeWriteState) => {
            if (state === 'parked') {
                db.prepare(`UPDATE turn_notice_submit_metadata SET state='queued',fifo_only=1,revision=revision+1,updated_at=?
                    WHERE operation_id=? AND state='intent' AND recovery IS NULL`).run(now(), operationId);
                return;
            }
            // A write can start before sendMessage resolves with its queued disposition.
            db.prepare(`UPDATE turn_notice_submit_metadata SET state=?,fifo_only=0,revision=revision+1,updated_at=?,write_started_at=COALESCE(write_started_at,?)
                WHERE operation_id=? AND state!='submitted' AND recovery IS NULL`).run(state, now(), now(), operationId);
        };
        const outcome = (kind: string) => {
            db.prepare(`UPDATE turn_notice_submit_metadata SET outcome=?,revision=revision+1,updated_at=?,
                    state=CASE WHEN state='intent' AND ?='queued' THEN 'queued'
                                                                WHEN state='intent' AND ? IN ('delivered','duplicate','submit_threw') THEN 'unknown' ELSE state END
                WHERE operation_id=? AND recovery IS NULL`).run(kind, now(), kind, kind, operationId);
        };
        return { operationId, observe, outcome, failed: () => outcome('submit_threw') };
    }

    const byId = db.prepare('SELECT * FROM turn_notice_submit_metadata WHERE operation_id=? AND daemon_id=? AND recovery IS NULL');
    function claimFor(row: NoticeSubmitRow) {
        const claim = store.getEvent(deliveryClaimId(row.mesh_id, row.writer, row.seq))
            ?? store.getEvent(deliveryClaimId(null, row.writer, row.seq));
        if (!claim || claim.kind !== 'delivered' || claim.meshId !== row.mesh_id || claim.sessionId !== row.session_id
                || claim.srcWriter !== row.writer || claim.srcSeq !== row.seq
                || (claim.payload.outcome !== 'delivered' && claim.payload.outcome !== 'queued')) return undefined;
        if (claim.payload.noticeOperationId === row.operation_id) return claim;
        // Pre-existing native attempts can still be checked against their exact ACK.
        if (claim.payload.noticeOperationId === undefined && latestFor(row.message_id)?.operation_id === row.operation_id
                && claim.payload.outcome === row.outcome) return claim;
        return undefined;
    }
    function pending(operationId: string) {
        const row = byId.get(operationId, selfDaemonId) as NoticeSubmitRow | undefined;
        if (!row || !Number.isSafeInteger(row.pid) || row.pid <= 0 || row.message_id !== messageIdFor({ meshId: row.mesh_id, writer: row.writer, seq: row.seq })) return undefined;
        const claim = claimFor(row);
        // A crash can occur between the trusted parked callback and recording the
        // handler's disposition. The original published notice is still in backlog.
        const parkedBeforeClaim = row.fifo_only === 1 && row.state === 'queued'
            && row.outcome === null && latestFor(row.message_id)?.operation_id === operationId
            && !store.isDeliveryClaimed(row.mesh_id, row.writer, row.seq);
        if (!claim && !parkedBeforeClaim) return undefined;
        return { row, claim, restored: restored(row) };
    }
    function recoverable(since: number) {
        // pending() validates the primary claim and rejects unrelated recipient or MCP claims.
        const rows = db.prepare(`SELECT m.operation_id FROM turn_notice_submit_metadata m
            WHERE m.daemon_id=? AND m.recovery IS NULL AND m.updated_at>=?
                    AND (m.outcome='delivered' OR m.fifo_only=1 OR (m.outcome='queued' AND m.state IN ('started','submitted','uncertain')))
                    AND NOT EXISTS (SELECT 1 FROM input_consume_ack a WHERE a.message_id=m.message_id AND a.state='consumed')
            ORDER BY m.fifo_only DESC, m.updated_at DESC LIMIT 1000`).all(selfDaemonId, since) as Array<{operation_id: string}>;
        return rows.map(row => row.operation_id);
    }
    const release = db.transaction((operationId: string, proof?: ConsumeView): boolean => {
        const item = pending(operationId);
        if (!item) return false;
        const { row, claim } = item;
        const view = consume?.read(row.message_id);
        if (!view || view.sessionId !== row.session_id || view.state === 'consumed'
                || (item.restored && pidAlive(row.pid))) return false;
        if (proof) {
            const alreadyRetriedAsCompanion = db.prepare(`SELECT 1 FROM turn_notice_submit_companions c
                    JOIN turn_notice_submit_metadata m ON m.operation_id=c.operation_id
                    WHERE c.message_id=? AND m.daemon_id=? AND m.recovery='proven_retry' LIMIT 1`).get(row.message_id, selfDaemonId);
            if (!claim || alreadyRetriedAsCompanion || proof.messageId !== row.message_id || proof.sessionId !== row.session_id || proof.state !== 'not_consumed'
                    || !consume?.claimRetry(row.message_id, proof)) return false;
        } else {
            // Only a positive FIFO receipt with an intact pre-write ACK from the same
            // dead driver boot can be replayed. Generic restored ACKs still read unknown.
            if (!item.restored || !view.restored || row.fifo_only !== 1 || row.state !== 'queued' || (row.outcome !== 'queued' && row.outcome !== null)
                    || (claim && claim.payload.noticeOperationId !== operationId)
                    || !db.prepare(`SELECT 1 FROM input_consume_ack WHERE message_id=? AND session_id=? AND state='queued'
                                                                                            AND pid=? AND boot_nonce=?`).get(row.message_id, row.session_id, row.pid, row.boot_nonce)) return false;
        }
        const companions = db.prepare(`SELECT event_id FROM turn_events WHERE kind='delivered' AND mesh_id=? AND session_id=?
            AND json_extract(payload_json, '$.noticeOperationId')=? AND event_id!=?`)
            .all(row.mesh_id, row.session_id, operationId, claim?.eventId ?? '') as Array<{event_id: string}>;
        for (const {event_id} of companions) store.releaseDeliveryClaim(event_id);
        if (claim && !store.releaseDeliveryClaim(claim.eventId)) throw new Error('Notice delivery lease changed during recovery');
        db.prepare('UPDATE turn_notice_submit_metadata SET recovery=? WHERE operation_id=?').run(proof ? 'proven_retry' : 'fifo', operationId);
        return true;
    }).immediate;

    return {
        begin, canSubmit, pending, recoverable, release,
        reopened(entry: NoticeCoordinates) { return !!latestFor(messageIdFor(entry))?.recovery; },
        hasSubmit(entry: NoticeCoordinates) { return latestFor(messageIdFor(entry)) !== undefined; },
        async handling<T>(run: () => Promise<T>): Promise<T> {
            const id = randomUUID();
            active.add(id);
            try { return await run(); }
            finally { active.delete(id); }
        },
        inventory() {
            const rows = db.prepare(`SELECT operation_id,message_id,mesh_id,writer,seq,session_id,daemon_id,pid,boot_nonce,state,outcome,revision,updated_at,recovery
                FROM turn_notice_submit_metadata ORDER BY operation_id LIMIT 100001`).all() as Array<Omit<NoticeSubmitRow, 'fifo_only' | 'write_started_at'>>;
            if (rows.length > 100000 || rows.some(r =>
                !['intent', 'started', 'submitted', 'uncertain', 'queued', 'unknown'].includes(r.state)
                || !/^[-a-f0-9]{36}$/.test(r.operation_id) || !Number.isSafeInteger(r.seq)
                || !Number.isSafeInteger(r.pid) || r.pid <= 0 || !Number.isSafeInteger(r.revision) || r.revision < 1
                || r.message_id !== messageIdFor({ meshId: r.mesh_id, writer: r.writer, seq: r.seq })
                || typeof r.session_id !== 'string' || r.daemon_id !== selfDaemonId)) {
                throw new Error('notice_submit_inventory_unknown');
            }
            // Native write and application consumption are independent. An ACK from a
            // replay can only settle the native attempt that owns the new session.
            const evidence = rows.map(r => {
                const view = consume?.read(r.message_id);
                const ack = view?.sessionId === r.session_id && latestFor(r.message_id)?.operation_id === r.operation_id ? view : undefined;
                return {
                    operationId: r.operation_id, messageId: r.message_id, sessionId: r.session_id, durableIntent: true as const,
                    nativeSubmission: r.state === 'submitted' ? 'confirmed' as const : 'unknown' as const,
                    consumed: ack?.state === 'consumed' ? 'confirmed' as const : ack?.state === 'not_consumed' ? 'refuted' as const : 'unknown' as const,
                    applicationAck: isApplicationAck(ack) ? 'confirmed' as const : 'unknown' as const,
                    restored: restored(r),
                    retry: ack?.state === 'not_consumed' && ack.retries < MAX_PROVEN_RESENDS
                        ? 'allowed_once_proven_not_consumed' as const : 'requires_exact_not_consumed_proof' as const,
                };
            });
            const pending = rows.filter(row => row.state !== 'submitted' && row.recovery === null);
            const wireRow = ({ recovery: _recovery, ...row }: typeof rows[number]) => row;
            return {
                schema: 1, evidence, daemonId: selfDaemonId, pid, bootNonce,
                active: [...active].sort(), rows: rows.map(wireRow), pending: pending.map(wireRow),
            };
        },
    };
}

export type NoticeSubmitInventory = ReturnType<typeof createNoticeSubmitInventory>;
