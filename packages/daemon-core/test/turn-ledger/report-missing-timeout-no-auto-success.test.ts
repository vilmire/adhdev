import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';

const testTmpDir = path.join(tmpdir(), `adhdev-r13m-no-auto-success-${randomUUID().slice(0, 8)}`);
const testConfigDir = path.join(testTmpDir, '.adhdev');

vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true });
        return testConfigDir;
    },
    loadConfig: () => ({ machineId: 'test-machine' } as any),
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));
vi.mock('../../src/config/mesh-config.js', () => ({
    getMesh: vi.fn(),
    getMeshByRepo: vi.fn(),
    listMeshes: vi.fn(() => [] as any[]),
}));

import { DEFAULT_TURN_POLICY } from '../../src/mesh/turn-ledger/policy.js';
import { createTurnLedger } from '../../src/mesh/turn-ledger/ledger.js';
import { createTurnScheduler } from '../../src/mesh/turn-ledger/scheduler.js';
import { renderNotice } from '../../src/mesh/turn-ledger/deliver.js';
import { createMeshRuntimeTurnLedger } from '../../src/mesh/turn-ledger/runtime-ledger.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { __resetMeshRuntimeStoreForTests, enqueueTask, getQueue } from '../../src/mesh/mesh-work-queue.js';
import {
    __setWorkerLateReportNoticeSinkForTests,
    acceptLateWorkerCompletionReport,
    resolveRecentlyTerminalAttempt,
} from '../../src/mesh/worker-report-late.js';
import { T0, evd, fakePublisher, memDb, recordingHost, recordingPorts } from './ledger-harness.js';

const P = DEFAULT_TURN_POLICY;

function meshId(): string {
    return `mesh_r13m_${randomUUID().slice(0, 8)}`;
}

function makeRig(opts: { scope?: 'mesh_queue' | 'mesh_direct'; db?: ReturnType<typeof memDb>; startAt?: number } = {}) {
    const db = opts.db ?? memDb();
    let now = opts.startAt ?? T0;
    const publisher = fakePublisher();
    const ports = recordingPorts();
    const host = recordingHost();
    const ledger = createTurnLedger({
        db,
        selfDaemonId: 'dc',
        autoFlush: false,
        policy: P,
        now: () => now,
        publisher,
        ports,
        host,
    });
    const scheduler = createTurnScheduler({ ledger, now: () => now, policy: P });
    return {
        db,
        publisher,
        ports,
        host,
        ledger,
        scheduler,
        get now() { return now; },
        set now(v: number) { now = v; },
        advance(ms: number) { now += ms; },
    };
}

function dispatchToGenerating(r: ReturnType<typeof makeRig>, scope: 'mesh_queue' | 'mesh_direct' = 'mesh_queue', attemptId = 'a1') {
    const ref = { attemptRef: { attemptId, generation: 0 }, taskId: 't1' };
    r.ledger.observe(evd('dispatch_accepted', {
        scope,
        messageId: `msg-${attemptId}`,
        meshId: 'm1',
        nodeId: 'n1',
        providerType: 'claude-cli',
        coordinator: { daemonId: 'dc', coordinatorRunId: 'r1', sessionId: 'coord-1' },
    }, { ...ref, source: 'dispatch', observedBy: 'dc', at: r.now }));
    r.ledger.observe(evd('delivered', { messageId: `msg-${attemptId}`, outcome: 'delivered', via: 'local' }, { ...ref, source: 'input_service', at: r.now }));
    r.ledger.observe(evd('turn_started', { retro: false }, { ...ref, at: r.now }));
}

function latestNotifyRow(r: ReturnType<typeof makeRig>, attemptId = 'a1', notifyKind?: string) {
    const rawRows = r.db
        .prepare('SELECT event_id FROM turn_events WHERE attempt_id = ? AND kind = ? ORDER BY rowid ASC')
        .all(attemptId, 'notify') as Array<{ event_id: string }>;
    const rows = rawRows
        .map((row) => r.ledger.store.getEvent(row.event_id))
        .filter((row): row is NonNullable<typeof row> => row !== null);
    const filtered = notifyKind
        ? rows.filter((row) => (row.payload as { notify?: string }).notify === notifyKind)
        : rows;
    return filtered.at(-1) ?? null;
}

afterEach(() => {
    vi.restoreAllMocks();
    __setWorkerLateReportNoticeSinkForTests(undefined);
    __resetMeshRuntimeStoreForTests();
    try { fs.rmSync(testTmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe('R13m report_missing_timeout — no auto-success', () => {
    it('180s grace boundary: stays finalizing at -1ms, fails (not completed) at exact boundary and +1ms, releases holds/lease, and preserves candidate output', async () => {
        expect(P.reportMissingNudgeGraceMs).toBe(180_000);

        // Exact boundary (nudgeAt + 180_000)
        const r = makeRig();
        dispatchToGenerating(r, 'mesh_queue');
        r.ledger.observe(
            evd('turn_end', { strength: 'genuine', reportExpected: true }, { source: 'completion_flush_genuine', at: r.now }),
            { envelope: { finalSummary: 'Candidate output without report_completion' } },
        );

        // First expiry (awaitReportMs): R13q nudges once and re-arms await_report for 180s.
        r.advance(P.awaitReportMs);
        await r.scheduler.tick();
        const nudgeAt = r.now;
        expect(r.ledger.getAttempt('a1')).toMatchObject({ state: 'finalizing', terminal: null });
        expect(r.ports.calls.filter((c) => c === 'nudge:s1')).toHaveLength(1);
        expect(r.ledger.store.activeHolds('a1').find((h) => h.reason === 'await_report')?.until).toBe(nudgeAt + 180_000);

        // Just before 180s boundary (-1ms): still finalizing, no R13m commit.
        r.now = nudgeAt + 180_000 - 1;
        await r.scheduler.tick();
        expect(r.ledger.getAttempt('a1')).toMatchObject({ state: 'finalizing', terminal: null });
        expect(r.host.calls.filter((c) => c.startsWith('terminal:'))).toEqual([]);

        // Exact 180s boundary: R13m fires -> failed/weak/report_missing_timeout, NOT completed.
        r.now = nudgeAt + 180_000;
        await r.scheduler.tick();
        expect(r.ledger.getAttempt('a1')).toMatchObject({
            state: 'failed',
            terminal: { outcome: 'failed', strength: 'weak', reason: 'report_missing_timeout', source: 'scheduler' },
        });
        expect(r.ledger.store.activeHolds('a1')).toHaveLength(0);
        expect(r.ports.calls).toContain('release:a1');
        expect(r.host.calls).toContain('terminal:t1:failed');
        expect(r.host.calls).not.toContain('terminal:t1:completed');

        // Rendered coordinator notice truthfully reports failure + preserves candidate text + gives next action.
        const failedRow = latestNotifyRow(r, 'a1', 'failed');
        expect(failedRow).not.toBeNull();
        const rendered = renderNotice({ ledger: r.ledger }, 'm1', { notify: 'failed', attemptId: 'a1', taskId: 't1' }, failedRow);
        expect(rendered.notify).toBe('failed');
        expect(rendered.text).toContain('failed (report_missing_timeout), NOT recorded as completed');
        expect(rendered.text).toContain('Candidate output without report_completion');
        expect(rendered.text).toContain('mesh_read_chat');
        expect(rendered.text).not.toContain('accepted as completed WITHOUT a report');

        // Just after 180s boundary (+1ms) when not swept at exact boundary: also fails, never completes.
        const rAfter = makeRig();
        dispatchToGenerating(rAfter, 'mesh_direct');
        rAfter.ledger.observe(evd('turn_end', { strength: 'weak' }, { at: rAfter.now }));
        rAfter.advance(P.awaitReportMs);
        await rAfter.scheduler.tick();
        const directNudgeAt = rAfter.now;
        rAfter.now = directNudgeAt + 180_000 + 1;
        await rAfter.scheduler.tick();
        expect(rAfter.ledger.getAttempt('a1')).toMatchObject({
            state: 'failed',
            terminal: { outcome: 'failed', strength: 'weak', reason: 'report_missing_timeout', source: 'scheduler' },
        });
        expect(rAfter.ledger.store.activeHolds('a1')).toHaveLength(0);
    });

    it('timely report_completion before 180s commits completed (tool_report) and duplicate report is idempotent', async () => {
        const r = makeRig();
        dispatchToGenerating(r, 'mesh_queue');
        r.ledger.observe(evd('turn_end', { strength: 'genuine', reportExpected: true }, { source: 'completion_flush_genuine', at: r.now }));
        r.advance(P.awaitReportMs);
        await r.scheduler.tick();
        const nudgeAt = r.now;

        // Arrive 1ms before 180s expiry.
        r.now = nudgeAt + 180_000 - 1;
        const reportEv = evd('worker_report', { outcome: 'completed', hasHandoffNotes: false }, { source: 'worker_tool', at: r.now });
        const first = r.ledger.observe(reportEv);
        expect(first.attempt?.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report', reason: 'worker_reported' });
        expect(r.ledger.store.activeHolds('a1')).toHaveLength(0);

        // Duplicate report is idempotent (no second commit).
        const dup = r.ledger.observe({ ...reportEv, eventId: `${reportEv.eventId}-dup`, at: r.now + 100 });
        expect(dup.effects.some((e) => e.kind === 'commit')).toBe(false);
        expect(r.host.calls.filter((c) => c.startsWith('terminal:'))).toEqual(['terminal:t1:completed']);

        // Passing 180s afterward does not overwrite completed.
        r.now = nudgeAt + 180_000 + 5_000;
        await r.scheduler.tick();
        expect(r.ledger.getAttempt('a1')?.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report', reason: 'worker_reported' });
    });

    it('late report_completion after R13m attaches as evidence without rewriting failed, duplicate is idempotent, and a newer attempt blocks misattribution', () => {
        const mesh = meshId();
        const task = enqueueTask(mesh, 'work', { taskMode: 'code_change', difficulty: 'medium' } as any);
        const store = MeshRuntimeStore.getInstance();
        store.updateQueueEntry({
            ...getQueue(mesh).find((t) => t.id === task.id)!,
            status: 'assigned',
            assignedNodeId: 'n1',
            assignedSessionId: 's1',
            updatedAt: new Date().toISOString(),
        } as any);

        const lateNotices: string[] = [];
        __setWorkerLateReportNoticeSinkForTests((n) => { lateNotices.push(n.coordinatorMessage); });

        const clock = { at: T0 };
        const ports = recordingPorts();
        const ledger = createMeshRuntimeTurnLedger({
            selfDaemonId: 'dc',
            now: () => clock.at,
            publisher: fakePublisher(),
            ports: { bus: ports.bus, nudgeWorker: ports.nudgeWorker },
        });
        const attemptId = `att-${task.id}`;
        const ref = { attemptRef: { attemptId, generation: 0 }, taskId: task.id };
        ledger.observe(evd('dispatch_accepted', {
            scope: 'mesh_queue',
            messageId: 'msg-1',
            meshId: mesh,
            nodeId: 'n1',
            coordinator: { daemonId: 'dc', coordinatorRunId: 'r', sessionId: 'coord' },
        }, { ...ref, source: 'dispatch', observedBy: 'dc', at: clock.at }));
        ledger.observe(evd('delivered', { messageId: 'msg-1', outcome: 'delivered', via: 'local' }, { ...ref, source: 'input_service', at: clock.at }));
        ledger.observe(evd('turn_started', { retro: false }, { ...ref, at: clock.at }));
        ledger.observe(evd('turn_end', { strength: 'genuine', reportExpected: true }, { ...ref, source: 'completion_flush_genuine', at: clock.at }));

        clock.at += P.awaitReportMs;
        ledger.sweepExpiredHolds(clock.at);
        clock.at += P.reportMissingNudgeGraceMs;
        ledger.sweepExpiredHolds(clock.at);

        expect(ledger.getAttempt(attemptId)).toMatchObject({
            state: 'failed',
            terminal: { outcome: 'failed', strength: 'weak', reason: 'report_missing_timeout' },
        });
        expect(store.findQueueEntryById(mesh, task.id)?.status).toBe('failed');

        // Late report arrives within grace: accepted as evidence, does NOT flip state from failed.
        const late = resolveRecentlyTerminalAttempt(mesh, 's1', clock.at + 30_000, undefined);
        expect(late).toMatchObject({ attemptId, taskId: task.id, terminalOutcome: 'failed' });
        const lateRes = acceptLateWorkerCompletionReport(
            { token: '', meshId: mesh, taskId: task.id, attemptId, sessionId: 's1', nodeId: 'n1', terminalOutcome: late!.terminalOutcome, terminalAtMs: late!.terminalAtMs },
            { outcome: 'completed', summary: 'Finished after timeout', touchedFiles: ['a.ts'] },
            clock.at + 30_000,
        );
        expect(lateRes.accepted).toBe(true);
        expect(ledger.getAttempt(attemptId)?.state).toBe('failed');
        expect(store.findQueueEntryById(mesh, task.id)?.status).toBe('failed');
        expect(lateNotices).toHaveLength(1);
        expect(lateNotices[0]).toContain('AFTER the task was already marked failed');
        expect(lateNotices[0]).toContain('task state was NOT changed');

        // Duplicate late report is idempotent (no second coordinator notice).
        const dupLateRes = acceptLateWorkerCompletionReport(
            { token: '', meshId: mesh, taskId: task.id, attemptId, sessionId: 's1', nodeId: 'n1', terminalOutcome: late!.terminalOutcome, terminalAtMs: late!.terminalAtMs },
            { outcome: 'completed', summary: 'Finished after timeout', touchedFiles: ['a.ts'] },
            clock.at + 31_000,
        );
        expect(dupLateRes.accepted).toBe(true);
        expect(lateNotices).toHaveLength(1);

        // Once a newer attempt is opened for the same task, late resolution refuses the superseded attempt.
        const nextAttemptId = `att-${task.id}-retry`;
        ledger.observe(evd('dispatch_accepted', {
            scope: 'mesh_queue',
            attemptNo: 2,
            messageId: 'msg-2',
            meshId: mesh,
            nodeId: 'n1',
            coordinator: { daemonId: 'dc', coordinatorRunId: 'r', sessionId: 'coord' },
        }, { attemptRef: { attemptId: nextAttemptId, generation: 0 }, taskId: task.id, sessionId: 's2', source: 'dispatch', observedBy: 'dc', at: clock.at + 40_000 }));
        expect(resolveRecentlyTerminalAttempt(mesh, 's1', clock.at + 45_000, undefined)).toBeNull();
    });

    it('active writer (resumed generating) and waiting_approval (suspended) never trigger R13m', async () => {
        // Case A: worker resumes generating (turn_started -> R12r) during the 180s nudge grace.
        const r = makeRig();
        dispatchToGenerating(r, 'mesh_queue');
        r.ledger.observe(evd('turn_end', { strength: 'genuine', reportExpected: true }, { source: 'completion_flush_genuine', at: r.now }));
        r.advance(P.awaitReportMs);
        await r.scheduler.tick();
        const nudgeAt = r.now;

        r.advance(10_000);
        const resumed = r.ledger.observe(evd('turn_started', { retro: false }, { at: r.now }));
        expect(resumed.rule).toBe('R12r');
        expect(r.ledger.getAttempt('a1')?.state).toBe('generating');

        r.now = nudgeAt + 180_000 + 1_000;
        await r.scheduler.tick();
        expect(r.ledger.getAttempt('a1')).toMatchObject({ state: 'generating', terminal: null });

        // Case B: worker parked in waiting_approval (suspended).
        const rSus = makeRig();
        dispatchToGenerating(rSus, 'mesh_queue');
        rSus.ledger.observe(evd('suspension', { modal: 'approval', modalKey: 'm-approve' }, { at: rSus.now }));
        expect(rSus.ledger.getAttempt('a1')?.state).toBe('suspended');
        rSus.advance(P.awaitReportMs + P.reportMissingNudgeGraceMs + 10_000);
        await rSus.scheduler.tick();
        expect(rSus.ledger.getAttempt('a1')).toMatchObject({ state: 'suspended', terminal: null });
    });

    it('intentional owner stop (cancel) during nudge grace overrides R13m and never auto-completes', async () => {
        const r = makeRig();
        dispatchToGenerating(r, 'mesh_queue');
        r.ledger.observe(evd('turn_end', { strength: 'genuine', reportExpected: true }, { source: 'completion_flush_genuine', at: r.now }));
        r.advance(P.awaitReportMs);
        await r.scheduler.tick();
        const nudgeAt = r.now;

        // Owner intentionally cancels during the 180s nudge grace.
        r.advance(5_000);
        const cancelled = r.ledger.observe(evd('cancel', { reason: 'operator_cancel' }, { source: 'operator', at: r.now }));
        expect(cancelled.attempt?.state).toBe('stopping');
        expect(r.ledger.store.activeHolds('a1').some((h) => h.reason === 'await_report')).toBe(false);

        // Passing 180s does not fire R13m or auto-complete.
        r.now = nudgeAt + 180_000 + 1_000;
        await r.scheduler.tick();
        expect(r.ledger.getAttempt('a1')?.state).toBe('stopping');
        expect(r.ledger.getAttempt('a1')?.terminal).toBeNull();
    });

    it('restart mid-grace persists nudge and fails at 180s; restart after R13m stays failed; historical weak-completed rows are preserved untouched', async () => {
        const db = memDb();
        const r1 = makeRig({ db });
        dispatchToGenerating(r1, 'mesh_queue');
        r1.ledger.observe(evd('turn_end', { strength: 'genuine', reportExpected: true }, { source: 'completion_flush_genuine', at: r1.now }));
        r1.advance(P.awaitReportMs);
        await r1.scheduler.tick();
        const nudgeAt = r1.now;
        expect(r1.ledger.getAttempt('a1')).toMatchObject({ state: 'finalizing', terminal: null });

        // Simulate daemon restart mid-grace over the same SQLite DB.
        const r2 = makeRig({ db, startAt: nudgeAt + 180_000 - 1 });
        await r2.scheduler.tick();
        expect(r2.ledger.getAttempt('a1')).toMatchObject({ state: 'finalizing', terminal: null });

        r2.now = nudgeAt + 180_000;
        await r2.scheduler.tick();
        expect(r2.ledger.getAttempt('a1')).toMatchObject({
            state: 'failed',
            terminal: { outcome: 'failed', strength: 'weak', reason: 'report_missing_timeout', source: 'scheduler' },
        });
        expect(r2.ledger.store.activeHolds('a1')).toHaveLength(0);

        // Second restart after R13m: stays failed, 0 holds, no re-fire.
        const r3 = makeRig({ db, startAt: nudgeAt + 180_000 + 60_000 });
        await r3.scheduler.tick();
        expect(r3.ledger.getAttempt('a1')).toMatchObject({
            state: 'failed',
            terminal: { outcome: 'failed', strength: 'weak', reason: 'report_missing_timeout', source: 'scheduler' },
        });
        expect(r3.ledger.store.activeHolds('a1')).toHaveLength(0);

        // Historical weak-completed row (pre-fix) in the same DB is NOT rewritten on restart,
        // and its legacy `completed` notice remains distinguishable from new `failed` notices.
        r3.ledger.store.upsertAttempt({
            attemptId: 'a-legacy',
            scope: 'mesh_queue',
            meshId: 'm1',
            taskId: 't-legacy',
            attemptNo: 1,
            sessionId: 's-legacy',
            nodeId: 'n1',
            providerType: 'claude-cli',
            ownerDaemonId: 'dc',
            generation: 0,
            prevGeneration: null,
            dispatchNonce: null,
            messageId: 'msg-legacy',
            consumeProfile: 'default',
            maxTaskRetries: 1,
            state: 'completed',
            suspension: null,
            redriveCount: 0,
            reclaimCount: 0,
            hollowCount: 0,
            livenessFailStreak: 0,
            lastLiveness: 'alive',
            coordinator: { daemonId: 'dc', sessionId: 'coord-1' },
            acceptedAt: T0,
            deliveredAt: T0,
            consumedAt: T0,
            lastActivityAt: T0,
            weakSince: T0,
            terminal: { outcome: 'completed', reason: 'report_missing_timeout', source: 'scheduler', strength: 'weak', at: T0 + 1000 },
            notifiedAt: T0 + 1000,
            data: {},
        }, T0 + 1000);
        const r4 = makeRig({ db, startAt: T0 + 2_000_000 });
        await r4.scheduler.tick();
        expect(r4.ledger.getAttempt('a-legacy')).toMatchObject({
            state: 'completed',
            terminal: { outcome: 'completed', strength: 'weak', reason: 'report_missing_timeout', source: 'scheduler' },
        });
        const legacyRendered = renderNotice({ ledger: r4.ledger }, 'm1', { notify: 'completed', attemptId: 'a-legacy', taskId: 't-legacy' }, null);
        expect(legacyRendered.text).toContain('accepted as completed WITHOUT a report');
    });
});
