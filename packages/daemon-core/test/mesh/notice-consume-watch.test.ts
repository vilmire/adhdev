import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setStageNoticeLookup } from '../../src/mesh/stage-notice-silence.js';
import {
    createTurnDeliverHandler, deliverNoticeBacklog, identifyNoticeForRecovery, listRecentDeliveredNotices, readCoordinatorNotices, type TurnDeliverDeps,
} from '../../src/mesh/turn-ledger/deliver.js';
import { createTurnLedger } from '../../src/mesh/turn-ledger/ledger.js';
import { createNoticeConsumeWatch } from '../../src/mesh/turn-ledger/notice-consume-watch.js';
import { createNoticeSubmitInventory } from '../../src/mesh/turn-ledger/notice-submit-inventory.js';
import { DEFAULT_TURN_POLICY } from '../../src/mesh/turn-ledger/policy.js';
import { ensureTurnLedgerSchema } from '../../src/mesh/turn-ledger/schema.js';
import { SendSubmitEngine } from '../../src/providers/spec/send-submit-engine.js';
import { createInputConsumeAck } from '../../src/sessions/input-consume-ack.js';
import { ensureInputConsumeAckSchema } from '../../src/sessions/input-consume-ack-schema.js';
import { createSessionInputService, type SessionInputTarget } from '../../src/sessions/session-input-service.js';
import { loadBetterSqlite3 } from '../../src/system/load-better-sqlite3.js';

const MESH = 'restart-mesh';
const DAEMON = 'restart-daemon';
const COORDINATOR = 'coordinator-a';
const BODY = 'Managed parent final outcome.';
const WRITER = 'writer';
let directory: string;
let seqByMesh: Map<string, number>;
let livePids: Set<number>;
let cleanups: Array<() => void>;

beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-restart-'));
    seqByMesh = new Map();
    livePids = new Set();
    cleanups = [];
});

afterEach(() => {
    for (const cleanup of cleanups.reverse()) cleanup();
    setStageNoticeLookup(null);
    vi.useRealTimers();
    fs.rmSync(directory, { recursive: true, force: true });
});

function boot(pid: number, options: {
    session?: string;
    busy?: boolean;
    routeIdle?: boolean;
    legacyObserver?: boolean;
} = {}) {
    const session = options.session ?? COORDINATOR;
    const bootNonce = `boot-${pid}`;
    livePids.add(pid);
    const Database = loadBetterSqlite3();
    const db = new Database(path.join(directory, 'turns.db'));
    ensureTurnLedgerSchema(db);
    ensureInputConsumeAckSchema(db);
    const ledger = createTurnLedger({ db, selfDaemonId: DAEMON, autoFlush: false, publisher: {
        async publish(meshId) {
            const seq = (seqByMesh.get(meshId) ?? 0) + 1;
            seqByMesh.set(meshId, seq);
            return { writer: WRITER, seq };
        },
    } });
    const ack = createInputConsumeAck({ getDb: () => db, pid, bootNonce });
    const inventory = createNoticeSubmitInventory(ledger, ack, { pid, bootNonce, pidAlive: id => livePids.has(id) });
    const abort = new AbortController();
    const writes: string[] = [];
    let status = options.busy ? 'generating' : 'idle';
    const engine = new SendSubmitEngine({
        adapter: {
            send_keys: async (bytes: string) => { writes.push(bytes); },
            snapshot: () => '',
        },
        spec: { send_message: { submit_key: '\r', delay_ms_before_submit: 0, delay_ms_per_char: 0 } },
        opts: {}, readySeenOnce: true, lastPtyDataAt: 0, currentStateId: 'test',
        specTag: () => 'notice-test', currentStatus: () => status,
    } as ConstructorParameters<typeof SendSubmitEngine>[0]);
    const exactAccepted = new Set<string>();
    const target: SessionInputTarget = {
        getStatus: () => ({ status }),
        observeSendWrite: (id, observe) => engine.observeSendWrite(id, observe),
        hasQueuedSend: id => engine.hasQueuedSend(id),
        submitState: id => exactAccepted.has(id) ? 'confirmed' : engine.submitState(id),
        sendMessage: async (body, opts) => {
            const result = engine.handleSendMessage(body, opts?.bracketedPaste, opts?.messageId);
            return result.status === 'queued' ? { status: 'queued', position: result.queueDepth } : { status: 'delivered' };
        },
    };
    const input = createSessionInputService({ resolveSession: id => id === session ? target : undefined, consumeAck: ack });
    const settle = vi.fn(input.settleConsume);
    const released = vi.fn(input.forgetSettled);
    const createWatch = () => createNoticeConsumeWatch({
        inventory, signal: abort.signal, settle, onReleased: released,
        stillParked: (id, messageId) => id === session && engine.hasQueuedSend(messageId),
    });
    const watch = createWatch();
    const deps: TurnDeliverDeps = {
        ledger, submitInventory: inventory,
        port: options.legacyObserver ? {
            submit: input.submit,
            submitNotice: (message, observe) => input.submitNotice(message, state => {
                if (state !== 'parked') observe(state);
            }),
        } : input,
        onNoticeWritten: watch.watch,
        selfDaemonIds: () => [DAEMON],
        coordinators: () => [{ sessionId: session, idle: options.routeIdle ?? status === 'idle', modalParked: false }],
        waiter: { wait: async () => { throw new Error('Unexpected waiter'); }, wake: () => {} },
        policy: { ...DEFAULT_TURN_POLICY, quietWindowMs: 0, coalesceWindowMs: 0, deliveryCeilingMs: 0 },
    };
    const deliver = createTurnDeliverHandler(deps);
    function close() {
        if (abort.signal.aborted) return;
        abort.abort();
        engine.cancelTimers();
        db.close();
        livePids.delete(pid);
    }
    cleanups.push(close);
    return {
        ack, db, ledger, engine, inventory, input, deps, released, settle, exactAccepted, writes, close,
        status(next: string) { status = next; engine.drainPendingSends(); },
        restore: (watcher = watch) => watcher.restore(0, (meshId, writer, seq) => identifyNoticeForRecovery(deps, meshId, writer, seq)),
        createWatch,
        deliver: (entry: Parameters<typeof deliver>[0]) => deliver(entry, abort.signal),
        backlog: (meshId = MESH) => deliverNoticeBacklog(deps, meshId, abort.signal),
    };
}

async function notice(first: ReturnType<typeof boot>, {
    taskId = 'released-parent', notify = 'completed', meshId = MESH, owner = DAEMON,
}: { taskId?: string; notify?: 'completed' | 'blocked' | 'approval'; meshId?: string; owner?: string } = {}) {
    const { eventId } = first.ledger.notifyMeshEvent({
        meshId, event: { completed: 'mesh:task_completed', blocked: 'mesh:task_blocked', approval: 'mesh:approval_required' }[notify],
        notify, taskId, at: Date.now(), targetDaemonId: owner, targetSessionId: COORDINATOR,
        payload: { coordinatorMessage: BODY, summary: BODY },
    });
    await first.ledger.republishPending();
    const row = first.ledger.store.getEvent(eventId)!;
    const seq = row.publishedSeq!;
    return {
        entry: { meshId, writer: WRITER, seq, kind: 'turn.notify', payload: row.payload.entry, own: true },
        messageId: `notify:${meshId}:${WRITER}:${seq}`,
        claimId: `delivered:${meshId}:${WRITER}:${seq}`,
    };
}

describe('managed final notice restart convergence', () => {
    it.each(['blocked', 'approval'] as const)('keeps stage internals silent and restores the 65s %s ACK check', async (notify) => {
        setStageNoticeLookup((_mesh, task) => task === 'review-child' ? 'child' : task === 'held-parent' ? 'held_parent' : null);
        const first = boot(1001);
        for (const taskId of ['review-child', 'held-parent']) {
            const { entry, messageId } = await notice(first, { taskId });
            expect(await first.deliver(entry)).toEqual({ outcome: 'suppressed', why: 'stage_internal' });
            expect(first.ack.read(messageId)).toBeUndefined();
        }
        const { entry, messageId, claimId } = await notice(first, { notify });
        expect((await first.deliver(entry)).outcome).toBe('delivered');
        await vi.advanceTimersByTimeAsync(10_000);
        expect(first.ack.read(messageId)?.state).toBe('submitted');
        first.close();

        const second = boot(2002);
        second.restore();
        expect(second.ack.read(messageId)).toMatchObject({ state: 'unknown', restored: true, retries: 0 });
        await vi.advanceTimersByTimeAsync(54_999);
        expect(second.settle).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(second.settle).toHaveBeenCalledExactlyOnceWith(COORDINATOR, messageId);
        expect(second.ledger.store.getEvent(claimId)).not.toBeNull();
        expect(await second.backlog()).toBe(0);
        expect(second.released).not.toHaveBeenCalled();
        expect(second.ack.read(messageId)?.state).toBe('unknown');
        expect(second.writes).toEqual([]);
        second.close();

        const third = boot(3003);
        third.exactAccepted.add(messageId);
        third.restore();
        await vi.advanceTimersByTimeAsync(1);
        expect(third.ack.read(messageId)).toMatchObject({ state: 'consumed', evidence: 'engine_accepted_for_message', retries: 0 });
        expect(await third.backlog()).toBe(0);
    });

    it('holds a living FIFO, then recovers only its bound notices across two restarts', async () => {
        const first = boot(1001, { busy: true });
        const primary = await notice(first);
        const companion = await notice(first, { notify: 'blocked' });
        const otherMesh = await notice(first, { meshId: 'other-mesh', owner: 'other-daemon' });
        expect(otherMesh.entry.seq).toBe(primary.entry.seq);
        expect((await first.deliver(primary.entry)).outcome).toBe('queued');
        expect(first.engine.queuedMessageIds()).toEqual([primary.messageId]);
        first.restore();
        await vi.advanceTimersByTimeAsync(65_000);
        expect(await first.backlog()).toBe(0);
        expect(first.writes).toEqual([]);

        const second = boot(2002, { busy: true, routeIdle: true, session: 'coordinator-b' });
        second.restore();
        await vi.advanceTimersByTimeAsync(1);
        expect(second.released).not.toHaveBeenCalled();
        first.close();
        second.restore();
        await vi.advanceTimersByTimeAsync(65_000);
        expect(second.released).toHaveBeenCalledExactlyOnceWith(primary.messageId);
        expect(second.inventory.inventory().pending).toEqual([]);
        expect(second.inventory.inventory().evidence).toContainEqual(expect.objectContaining({
            messageId: primary.messageId, nativeSubmission: 'unknown', consumed: 'unknown',
        }));
        expect(second.ledger.store.getEvent(companion.claimId)).toBeNull();
        expect(await second.backlog('other-mesh')).toBe(0);
        expect(await second.backlog()).toBe(2);
        expect(second.engine.queuedMessageIds()).toEqual([primary.messageId, companion.messageId]);
        expect(second.ack.read(primary.messageId)).toMatchObject({ sessionId: 'coordinator-b', state: 'queued', retries: 0 });
        expect(second.writes).toEqual([]);
        second.close();

        const third = boot(3003);
        third.restore();
        await vi.advanceTimersByTimeAsync(1);
        expect((await Promise.all([third.backlog(), third.backlog()])).reduce((sum, n) => sum + n)).toBe(2);
        await vi.advanceTimersByTimeAsync(1_000);
        third.status('generating');
        third.status('idle');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(third.writes.filter(bytes => bytes !== '\r')).toHaveLength(2);
        expect(await third.backlog()).toBe(0);
    });

    it('spends one proven retry durably and scopes late ACKs to their bound session', async () => {
        const first = boot(1001);
        const { entry, messageId, claimId } = await notice(first);
        expect((await first.deliver(entry)).outcome).toBe('delivered');
        await vi.advanceTimersByTimeAsync(1);
        first.ack.recordNotConsumed(messageId, 'transcript_no_turn_after_composer_clear');
        first.restore(first.createWatch());
        await vi.advanceTimersByTimeAsync(64_999);
        expect(first.released).toHaveBeenCalledExactlyOnceWith(messageId);
        expect(first.ack.read(messageId)?.retries).toBe(1);
        expect(first.ledger.store.getEvent(claimId)).toBeNull();
        first.close();

        const second = boot(2002, { session: 'coordinator-b' });
        const results = await Promise.all([second.backlog(), second.backlog(), second.deliver(entry)]);
        expect(results).toContain(1);
        await vi.advanceTimersByTimeAsync(1_000);
        expect(second.writes.filter(bytes => bytes !== '\r')).toHaveLength(1);
        expect(await second.input.settleConsume(COORDINATOR, messageId)).toBeUndefined();
        expect(second.ack.read(messageId)).toMatchObject({ sessionId: 'coordinator-b', retries: 1, state: 'submitted' });
        second.ack.recordNotConsumed(messageId, 'transcript_no_turn_after_composer_clear');
        second.close();

        const third = boot(3003);
        third.restore();
        await vi.advanceTimersByTimeAsync(65_000);
        expect(third.ack.read(messageId)).toMatchObject({ state: 'not_consumed', retries: 1 });
        expect(third.ledger.store.getEvent(claimId)).not.toBeNull();
        expect(await third.backlog()).toBe(0);
        expect(third.writes).toEqual([]);
    });

    it('counts the retry of a coalesced turn against each included notice', async () => {
        const first = boot(1001);
        const primary = await notice(first);
        const companion = await notice(first, { notify: 'blocked' });
        expect((await first.deliver(primary.entry)).outcome).toBe('delivered');
        first.ack.recordNotConsumed(primary.messageId, 'transcript_no_turn_after_composer_clear');
        await vi.advanceTimersByTimeAsync(65_000);
        expect(first.released).toHaveBeenCalledExactlyOnceWith(primary.messageId);
        first.close();

        const second = boot(2002);
        expect(await second.backlog()).toBe(2);
        await vi.advanceTimersByTimeAsync(1_000);
        second.status('generating');
        second.status('idle');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(second.ack.read(companion.messageId)?.state).toBe('submitted');
        second.ack.recordNotConsumed(companion.messageId, 'transcript_no_turn_after_composer_clear');
        await vi.advanceTimersByTimeAsync(65_000);
        expect(second.ledger.store.getEvent(companion.claimId)).not.toBeNull();
        expect(second.released).not.toHaveBeenCalled();
        expect(second.writes.filter(bytes => bytes !== '\r')).toHaveLength(2);
    });

    it('journals a FIFO drain before writing and never replays that drained claim on boot', async () => {
        const first = boot(1001, { busy: true });
        const { entry, messageId, claimId } = await notice(first);
        expect((await first.deliver(entry)).outcome).toBe('queued');
        first.status('idle');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(first.ack.read(messageId)?.state).toBe('submitted');
        expect(first.engine.hasQueuedSend(messageId)).toBe(false);
        first.status('generating');
        await vi.advanceTimersByTimeAsync(65_000);
        expect(first.ack.read(messageId)?.state).toBe('consumed');
        first.close();

        const second = boot(2002);
        second.restore();
        await vi.advanceTimersByTimeAsync(65_000);
        expect(second.ledger.store.getEvent(claimId)).not.toBeNull();
        expect(second.released).not.toHaveBeenCalled();
        expect(await second.backlog()).toBe(0);
    });

    it('recovers a certified FIFO entry if the process stopped before committing its delivery claim', async () => {
        const first = boot(1001, { busy: true });
        const { entry, messageId, claimId } = await notice(first);
        const lease = first.inventory.begin(entry, COORDINATOR)!;
        expect(await first.input.submitNotice({
            messageId, sessionId: COORDINATOR, origin: 'mesh', policy: { mode: 'queue' },
            input: { parts: [{ type: 'text', text: BODY }], textFallback: BODY }, createdAt: Date.now(),
        }, lease.observe)).toMatchObject({ kind: 'queued' });
        expect(first.ledger.store.getEvent(claimId)).toBeNull();
        expect(readCoordinatorNotices(first.deps, MESH)).toEqual([]);
        expect(first.engine.hasQueuedSend(messageId)).toBe(true);
        first.close();

        const second = boot(2002);
        second.restore();
        await vi.advanceTimersByTimeAsync(1);
        expect(second.released).toHaveBeenCalledExactlyOnceWith(messageId);
        expect(await second.backlog()).toBe(1);
        expect(second.ack.read(messageId)?.retries).toBe(0);
    });

    it('leaves the FIFO parked when its durable write-start cannot be recorded', async () => {
        const first = boot(1001, { busy: true });
        const { entry, messageId } = await notice(first);
        expect((await first.deliver(entry)).outcome).toBe('queued');
        first.db.exec(`CREATE TRIGGER fixture_reject_start BEFORE UPDATE ON turn_notice_submit_metadata
            WHEN NEW.state='started' BEGIN SELECT RAISE(ABORT, 'fixture write failed'); END`);
        first.status('idle');
        await vi.advanceTimersByTimeAsync(1_000);
        expect(first.writes).toEqual([]);
        expect(first.engine.hasQueuedSend(messageId)).toBe(true);
        expect(first.ack.read(messageId)?.state).toBe('queued');
        first.db.exec('DROP TRIGGER fixture_reject_start');
        await vi.advanceTimersByTimeAsync(61_000);
        expect(first.engine.hasQueuedSend(messageId)).toBe(false);
        expect(first.writes.filter(bytes => bytes !== '\r')).toHaveLength(1);
    });

    it('preserves historical claims and a queued result without FIFO proof', async () => {
        const first = boot(1001, { busy: true, legacyObserver: true });
        const oldQueue = await notice(first);
        expect((await first.deliver(oldQueue.entry)).outcome).toBe('queued');
        const history = await notice(first, { notify: 'blocked' });
        first.ledger.claimDelivery({ writer: WRITER, seq: history.entry.seq, meshId: MESH, sessionId: COORDINATOR, outcome: 'delivered' });
        const legacyClaimId = `delivered:${WRITER}:${history.entry.seq}`;
        first.db.prepare('UPDATE turn_events SET event_id=? WHERE event_id=?').run(legacyClaimId, history.claimId);
        expect(listRecentDeliveredNotices({ ledger: first.ledger, submitInventory: first.inventory }, 0))
            .toEqual(expect.arrayContaining([
                expect.objectContaining({ claimEventId: legacyClaimId, detectOnly: false }),
                expect.objectContaining({ claimEventId: oldQueue.claimId, detectOnly: true }),
            ]));
        first.close();

        const second = boot(2002);
        second.restore();
        await vi.advanceTimersByTimeAsync(65_000);
        expect(second.ack.read(oldQueue.messageId)).toMatchObject({ state: 'unknown', restored: true });
        expect(await second.backlog()).toBe(0);
        expect(second.released).not.toHaveBeenCalled();
    });
});
