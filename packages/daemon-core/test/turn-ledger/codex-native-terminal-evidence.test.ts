import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
vi.mock('../../src/mesh/mesh-queue-assignment.js', () => ({ getMeshWithCache: () => undefined }));
vi.mock('../../src/mesh/mesh-auto-fast-forward.js', () => ({ startContinuousAutoFastForwardScheduler: () => ({ stop() {} }) }));
vi.mock('../../src/mesh/mesh-housekeeping-tick.js', () => ({ claimPendingQueues: async () => {}, startMeshHousekeeping: () => ({ stop() {} }) }));
vi.mock('../../src/quota/refresh.js', () => ({ hydrateQuotaCacheFromDisk: () => {}, quotaProviderEnabledFromLoader: () => () => false }));
vi.mock('../../src/quota/refresh-triggers.js', async (original) => ({ ...(await original<any>()), refreshQuotaCacheOnBoot: () => {} }));
vi.mock('../../src/models/registry.js', () => ({ hydrateModelCache: () => {}, refreshDueModelDiscovery: async () => {} }));
import { readSession } from '../../src/providers/native-history/codex-cli-transcript.js';
import { executeNativeHistory } from '../../src/providers/spec/native-history-executor.js';
import { emitGeneratingCompleted } from '../../src/providers/completion/completion-flush.js';
import { createTurnEvidencePort } from '../../src/providers/turn-evidence-port.js';
import { validateReadChatResultPayload } from '../../src/providers/read-chat-contract.js';
import { selectTurnTerminalMarker, type NativeCompletionBinding } from '../../src/chat/native-turn-signal.js';
import { analyzeProbeTranscript } from '../../src/boot/stages/loops.js';
import { buildLocalProbeNativeBinding, probeEvidence } from '../../src/mesh/turn-ledger/probe.js';
import { admitTranscriptFinal } from '../../src/mesh/turn-ledger/admission.js';
import { reduce } from '../../src/mesh/turn-ledger/reducer.js';
import { presentationFromAttemptRow, presentationRowFromAttempt } from '../../src/mesh/mesh-turn-presentation.js';
import { readTurnTerminalViews } from '../../src/mesh/mesh-local-records.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { isTurnEvidence } from '@adhdev/mesh-shared';
import { POLICY, REF, ev, makeAttempt } from './fixtures.js';
import { dispatch, evd, ledgerOn, memDb, recordingHost, rowsOf } from './ledger-harness.js';
import { observeAcceptedWorkerReport } from '../../src/mesh/turn-ledger/worker-report-evidence.js';
import { readTerminalEvents, TerminalWatchStore, terminalRetryIdentity } from '../../src/assistant/terminal-watch.js';
import { pendingTerminalEvents, TerminalWatchDelivery } from '../../src/assistant/terminal-watch-runtime.js';

const START = 1_750_000_000_000;
const SID = '019feb8e-cf2d-7241-9e00-9eb1f199c5af';
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); vi.restoreAllMocks(); });
const event = (type: string, timestamp: number, payload: object = {}) => ({ type: 'event_msg', timestamp, payload: { type, ...payload } });
const message = (text: string, timestamp: number) => ({ type: 'response_item', timestamp, payload: { type: 'message', role: 'assistant', phase: 'final', content: [{ type: 'output_text', text }] } });
function readers(records: object[], acknowledgedInputDigest?: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-provenance-')); dirs.push(dir);
    const file = path.join(dir, `rollout-${SID}.jsonl`);
    const rows = [{ type: 'session_meta', timestamp: START - 2000, payload: { id: SID, cwd: dir } }, ...records];
    fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
    expect(fs.statSync(file).size).toBeLessThan(8192);
    const builtin = readSession(file, undefined, acknowledgedInputDigest)!;
    const spec = executeNativeHistory({ source: { kind: 'jsonl', path: dir, file_pattern: '*.jsonl', session_id_from: 'filename_uuid',
        message_filter: { where: "$.type == 'response_item' && $.payload.type == 'message'" },
        message_map: { role: '$.payload.role', content: '$.payload.content[0].text', timestamp_ms: '$.timestamp' } } } as any,
    { agentType: 'codex-cli', historySessionId: SID, workspace: dir, ...(acknowledgedInputDigest ? { acknowledgedInputDigest } : {}) })!;
    expect(builtin).toBeTruthy(); expect(spec).toBeTruthy();
    return [builtin, spec];
}
const start = () => event('task_started', START, { turn_id: 'new-turn' });
const complete = (id = 'new-turn', at = START + 2000, text: string | null = null) => event('task_complete', at, { turn_id: id, last_agent_message: text });
function analyze(result: ReturnType<typeof readers>[number], boundary = START, nativeBinding?: NativeCompletionBinding) {
    return analyzeProbeTranscript({ ...result, status: 'idle', messages: result.messages.map((m: any) => ({ ...m, timestamp: m.receivedAt ?? m.timestamp })) }, { turnStartedAtMs: boundary, providerType: 'codex-cli', ...(nativeBinding ? { nativeBinding } : {}) });
}
function evidence(result: ReturnType<typeof readers>[number]) {
    return probeEvidence(makeAttempt('generating', { consumedAt: START, providerType: 'codex-cli' }),
        { presence: 'present', transcript: analyze(result) }, { nowMs: START + 10_000, observedBy: 'dc', policy: POLICY })[0];
}

describe('Codex native producer terminal truth', () => {
    it('owner probe native completion awaits a mesh_queue report across a resumed worker turn', async () => {
        for (const native of readers([start(), complete()])) {
            const db = memDb();
            try {
                let now = START;
                const host = recordingHost();
                const ledger = ledgerOn(db, { now: () => now, host });
                expect(ledger.observe(dispatch({ scope: 'mesh_queue' })).rule).toBe('R1');
                expect(ledger.observe(evd('delivered', { messageId: 'msg-1', outcome: 'delivered', via: 'local' }, { source: 'input_service' })).rule).toBe('R2');
                expect(ledger.observe(evd('turn_started', { retro: false }, { at: START })).rule).toBe('R4');

                now = START + 10_000;
                const read = probeEvidence(ledger.getAttempt('a1')!,
                    { presence: 'present', transcript: analyze(native) },
                    { nowMs: now, observedBy: 'dc', policy: POLICY });
                expect(read[0]).toMatchObject({ kind: 'transcript_final', source: 'coordinator_probe', nativeRead: true,
                    nativeMarker: { outcome: 'completed' }, attemptRef: { attemptId: 'a1', generation: 0 } });
                if (read[0]?.kind !== 'transcript_final') throw new Error('expected scoped native final');
                expect(admitTranscriptFinal(read[0], POLICY).kind).toBe('strong');
                expect(ledger.observe(read[0]!).rule).toBe('R15p');
                for (const item of read.slice(1)) ledger.observe(item);
                expect(ledger.getAttempt('a1')!.terminal).toBeNull();
                expect(rowsOf(db, 'committed', 'a1')).toHaveLength(0);
                expect(rowsOf(db, 'notify', 'a1')).toHaveLength(0);
                expect(host.calls).not.toContain('terminal:t1:completed');

                now += 1;
                const repeated = probeEvidence(ledger.getAttempt('a1')!,
                    { presence: 'present', transcript: analyze(native) },
                    { nowMs: now, observedBy: 'dc', policy: POLICY })[0]!;
                expect(ledger.observe(repeated).rule).toBe('R11d');
                expect(ledger.getAttempt('a1')!.terminal).toBeNull();

                now = START + 29_000; // 19 seconds after the misleading native marker.
                expect(ledger.observe(evd('turn_started', { retro: false }, { at: now })).rule).toBe('R12r');
                expect(ledger.getAttempt('a1')!.state).toBe('generating');
                now = START + 300_000;
                expect(ledger.observe(evd('turn_end', { strength: 'genuine', reportExpected: true },
                    { source: 'completion_flush_genuine', at: now })).rule).toBe('R9r');
                expect(ledger.getAttempt('a1')!.terminal).toBeNull();

                now = START + 320_000;
                const accepted = { meshId: 'm1', taskId: 't1', attemptId: 'a1', sessionId: 's1',
                    outcome: 'completed' as const, summary: 'synthetic accepted report', hasHandoffNotes: false, atMs: now };
                expect(observeAcceptedWorkerReport(ledger, accepted)?.rule).toBe('R17');
                expect(ledger.getAttempt('a1')!.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report' });
                expect(observeAcceptedWorkerReport(ledger, accepted)?.verdict).toBe('duplicate');
                expect(rowsOf(db, 'committed', 'a1')).toHaveLength(1);
                expect(rowsOf(db, 'notify', 'a1')).toHaveLength(1);
                expect(host.calls.filter(c => c === 'terminal:t1:completed')).toHaveLength(1);
            } finally { db.close(); }
        }
    });

    it('a native probe marker alone cannot weak-complete the queue task when its report wait expires', () => {
        const native = readers([start(), complete()])[0]!;
        const db = memDb();
        try {
            let now = START;
            const host = recordingHost();
            const ledger = ledgerOn(db, { now: () => now, host });
            ledger.observe(dispatch({ scope: 'mesh_queue' }));
            ledger.observe(evd('delivered', { messageId: 'msg-1', outcome: 'delivered', via: 'local' }, { source: 'input_service' }));
            ledger.observe(evd('turn_started', { retro: false }, { at: START }));
            now = START + 10_000;
            const marker = probeEvidence(ledger.getAttempt('a1')!,
                { presence: 'present', transcript: analyze(native) },
                { nowMs: now, observedBy: 'dc', policy: POLICY })[0]!;
            expect(ledger.observe(marker).rule).toBe('R15p');
            const hold = ledger.store.activeHolds('a1').find(h => h.reason === 'await_report')!;
            expect(hold.data.nativeProbeReportOnly).toBe(true);
            expect(hold.until).toBe(now + POLICY.awaitReportMs);
            now = hold.until!;
            const expiry = ledger.observe(evd('hold_expired', { holdId: hold.holdId, reason: 'await_report' },
                { source: 'scheduler', observedBy: 'dc', at: now }));
            expect(expiry.rule).toBe('R13n');
            expect(ledger.getAttempt('a1')!.terminal).toBeNull();
            expect(rowsOf(db, 'committed', 'a1')).toHaveLength(0);
            expect(rowsOf(db, 'notify', 'a1')).toHaveLength(0);
            expect(host.calls).not.toContain('terminal:t1:completed');
            now += 1;
            expect(observeAcceptedWorkerReport(ledger, { meshId: 'm1', taskId: 't1', attemptId: 'a1',
                sessionId: 's1', outcome: 'completed', summary: 'synthetic late report',
                hasHandoffNotes: false, atMs: now })?.rule).toBe('R17');
            expect(rowsOf(db, 'committed', 'a1')).toHaveLength(1);
            expect(rowsOf(db, 'notify', 'a1')).toHaveLength(1);
        } finally { db.close(); }
    });

    it('a previous-generation owner probe marker cannot adopt completion into a replacement queue attempt', () => {
        const replacement = makeAttempt('accepted', { generation: 1, sessionId: 's-new',
            prevGeneration: { sessionId: 's-old', consumed: false }, consumedAt: null });
        const marker = ev('transcript_final', { selfAttributing: false, nativeRead: true,
            nativeMarker: { outcome: 'completed' }, live: { modal: false, adapterPending: false, trailingTool: false } },
        { source: 'coordinator_probe', sessionId: 's-old', attemptRef: { attemptId: 'a1', generation: 0 } });
        const result = reduce({ attempt: replacement, holds: [], evidence: marker, policy: POLICY, nowMs: START + 10_000 });
        expect(result.rule).toBe('R28');
        expect(result.attempt?.state).toBe('accepted');
        expect(result.attempt?.terminal).toBeNull();
        expect(result.effects.some(effect => effect.kind === 'commit')).toBe(false);
    });

    it('an owner-probed native completion still closes a direct attempt', () => {
        const marker = ev('transcript_final', { selfAttributing: false, nativeRead: true,
            nativeMarker: { outcome: 'completed' }, live: { modal: false, adapterPending: false, trailingTool: false } },
        { source: 'coordinator_probe' });
        const result = reduce({ attempt: makeAttempt('generating', { scope: 'mesh_direct' }),
            holds: [], evidence: marker, policy: POLICY, nowMs: START + 10_000 });
        expect(result.rule).toBe('R14');
        expect(result.attempt?.terminal).toMatchObject({ outcome: 'completed', strength: 'genuine' });
    });

    it('owner probe attributes real rc.15 pre-ACK Codex order (-372ms task_started) only with verified binding and keeps mesh_queue report authority', () => {
        const prompt = 'Synthetic rc15 real-order task prompt';
        const promptDigest = createHash('sha256').update(prompt).digest('hex');
        const records = [
            event('task_started', START - 372, { turn_id: 'rc15-turn' }),
            { type: 'response_item', timestamp: START, payload: { type: 'message', role: 'user',
                content: [{ type: 'input_text', text: prompt }], internal_chat_message_metadata_passthrough: { turn_id: 'rc15-turn' } } },
            { type: 'response_item', timestamp: START + 1800, payload: { type: 'message', role: 'assistant', phase: 'final_answer',
                content: [{ type: 'output_text', text: 'Synthetic rc15 final answer' }] } },
            complete('rc15-turn', START + 2000, 'Synthetic rc15 final answer'),
        ];
        for (const native of readers(records, promptDigest)) {
            const db = memDb();
            try {
                let now = START - 1_500;
                const host = recordingHost();
                const ledger = ledgerOn(db, { now: () => now, host });
                expect(ledger.observe({ ...dispatch({ scope: 'mesh_queue' }), providerType: 'codex-cli', at: now } as any).rule).toBe('R1');
                expect(ledger.observe(evd('delivered', { messageId: 'msg-1', outcome: 'delivered', via: 'local' }, { source: 'input_service', at: START })).rule).toBe('R2');
                expect(ledger.observe(evd('turn_started', { retro: false }, { at: START + 40 })).rule).toBe('R4');

                now = START + 10_000;
                const attempt = ledger.getAttempt('a1')!;
                expect(presentationFromAttemptRow(presentationRowFromAttempt(attempt, now), now)).toMatchObject({
                    authority: 'turn_reducer', status: 'generating', stage: 'generating', terminalOutcome: null,
                });

                // Without binding, the strict unbound cutoff still declines (R16a native_marker_absent; no generic time tolerance).
                const unboundEv = probeEvidence(attempt, { presence: 'present', transcript: analyze(native, START + 40) },
                    { nowMs: now, observedBy: 'dc', policy: POLICY })[0]!;
                expect(unboundEv.kind).toBe('transcript_final');
                expect(ledger.observe(unboundEv).rule).toBe('R16a');
                expect(ledger.getAttempt('a1')!.state).toBe('generating');

                const ref = { attemptId: 'a1', generation: 0 };
                const owner = JSON.stringify(['t1', ref]);
                const live = {
                    type: 'codex-cli', instanceId: 's1', providerSessionId: SID, lastAcknowledgedUserInputAt: START + 20,
                    lastAcknowledgedInputDigest: promptDigest, lastAcknowledgedInputMessageId: 'msg-1',
                    lastAcknowledgedTurnOwner: owner, currentDispatchMessageId: () => 'msg-1',
                    currentAttemptRef: () => ref, completingTurnTaskId: () => 't1',
                    lastNativeInputWrite: {
                        messageId: 'msg-1', inputDigest: promptDigest, owner, nativeSessionId: SID,
                        submit: { submittedAt: START - 900, isCurrent: () => true },
                    },
                };
                const payload = { providerSessionId: SID };

                // An earlier native start cannot inherit the confirmed submit of a later dispatch.
                const preDispatchBinding = buildLocalProbeNativeBinding(
                    { ...attempt, acceptedAt: START - 150 },
                    { ...live, lastNativeInputWrite: {
                        ...live.lastNativeInputWrite, submit: { submittedAt: START - 100, isCurrent: () => true },
                    } },
                    payload,
                );
                expect(preDispatchBinding).toBeDefined();
                expect(analyze(native, START + 40, preDispatchBinding).nativeMarker).toBeUndefined();
                expect(buildLocalProbeNativeBinding(
                    attempt, { ...live, lastAcknowledgedInputMessageId: 'msg-manual-other' }, payload,
                )).toBeUndefined();

                const binding = buildLocalProbeNativeBinding(attempt, live, payload);
                expect(binding).toBeDefined();
                const boundObs = analyze(native, START + 40, binding);
                expect(boundObs.nativeMarker).toMatchObject({ outcome: 'completed', turnId: 'rc15-turn', startedAt: START - 372, receivedAt: START + 2000 });
                const boundEv = probeEvidence(attempt, { presence: 'present', transcript: boundObs },
                    { nowMs: now + 1, observedBy: 'dc', policy: POLICY })[0]!;
                expect(boundEv.kind).toBe('transcript_final');
                expect(admitTranscriptFinal(boundEv as any, POLICY).kind).toBe('strong');
                expect(ledger.observe(boundEv).rule).toBe('R15p');
                const finalizingAttempt = ledger.getAttempt('a1')!;
                expect(finalizingAttempt).toMatchObject({ state: 'finalizing', terminal: null });
                expect(presentationFromAttemptRow(presentationRowFromAttempt(finalizingAttempt, now + 1), now + 1)).toMatchObject({
                    authority: 'turn_reducer', status: 'finalizing', stage: 'finalizing', terminalOutcome: null,
                });
                // R13n expiry still cannot auto-succeed without an accepted report_completion.
                const hold = ledger.store.activeHolds('a1').find(h => h.reason === 'await_report')!;
                expect(hold.data.nativeProbeReportOnly).toBe(true);
                now = hold.until!;
                expect(ledger.observe(evd('hold_expired', { holdId: hold.holdId, reason: 'await_report' },
                    { source: 'scheduler', observedBy: 'dc', at: now })).rule).toBe('R13n');
                expect(ledger.getAttempt('a1')!.terminal).toBeNull();
                expect(host.calls).not.toContain('terminal:t1:completed');

                // Accepted report_completion retains final authority -> Dashboard reaches idle/completed.
                now += 1;
                expect(observeAcceptedWorkerReport(ledger, { meshId: 'm1', taskId: 't1', attemptId: 'a1', sessionId: 's1',
                    outcome: 'completed', summary: 'synthetic accepted report', hasHandoffNotes: false, atMs: now })?.rule).toBe('R17');
                const committed = ledger.getAttempt('a1')!;
                expect(committed.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report' });
                expect(presentationFromAttemptRow(presentationRowFromAttempt(committed, now), now)).toMatchObject({
                    authority: 'turn_reducer', status: 'idle', stage: 'completed', terminalOutcome: 'completed',
                });
            } finally { db.close(); }
        }
    });

    for (const [code, failure] of [['usage_limit_exceeded', 'usage_limit_exceeded'], ['server_overloaded', 'server_overloaded'], ['authentication_error', 'auth_failed']] as const) {
        it(`${code}: both real readers reject old final + failed null completion and commit truthful task_failed`, () => {
            for (const result of readers([message('old completed result', START - 1000), start(), event('error', START + 1000, { error: { type: code } }), complete()])) {
                const marker = selectTurnTerminalMarker(result.turnTerminalMarkers, START)!;
                expect(marker).toMatchObject({ outcome: 'failed', summary: '', turnId: 'new-turn', startedAt: START, errorAt: START + 1000, providerFailure: failure });
                expect(analyze(result).finalAssistantAt).toBeUndefined();
                expect(validateReadChatResultPayload({ id: SID, title: 'fixture', status: 'idle', messages: [], turnTerminalMarkers: result.turnTerminalMarkers }, 'fixture').turnTerminalMarkers).toEqual(result.turnTerminalMarkers);
                for (const weak of [false, true]) {
                    const emitted: any[] = [];
                    emitGeneratingCompleted({ type: 'codex-cli', instanceId: 's1', settings: {}, busyEpoch: 1, lastCompletionSummary: null, lastEmittedCompletion: null, pushEvent: () => {}, updateSettings: () => {},
                        currentAttemptRef: () => ({ attemptId: 'a1', generation: 1 }),
                        turnEvidencePort: createTurnEvidencePort({ observe: (e) => { emitted.push(e); } }) },
                    { chatTitle: 'fixture', timestamp: START + 2000, duration: 2, completionDiagnostic: { nativeTurnOutcome: marker.outcome, nativeProviderFailure: marker.providerFailure, nativeMarker: { outcome: marker.outcome, turnId: marker.turnId, receivedAt: marker.receivedAt, startedAt: marker.startedAt, errorAt: marker.errorAt }, ...(weak ? { blockReason: 'missing_final_assistant' } : {}) } });
                    expect(emitted).toHaveLength(1);
                    expect(isTurnEvidence(emitted[0])).toBe(true);
                    expect(emitted[0]).toMatchObject({ nativeOutcome: 'failed', providerFailure: failure, attemptRef: { attemptId: 'a1', generation: 1 } });
                    expect(reduce({ attempt: makeAttempt('generating'), holds: [], evidence: emitted[0], policy: POLICY, nowMs: START + 10_000 }).attempt?.state).toBe('failed');
                }
                const retro = probeEvidence(makeAttempt('delivered', { deliveredAt: START, consumedAt: null }), { presence: 'present', transcript: analyze(result) }, { nowMs: START + 10_000, observedBy: 'dc', policy: POLICY });
                expect(retro).toEqual([expect.objectContaining({ kind: 'turn_started', retro: true })]);
                const e = evidence(result);
                expect(isTurnEvidence(e)).toBe(true);
                expect(e).toMatchObject({ kind: 'turn_end', nativeOutcome: 'failed', nativeMarker: { turnId: 'new-turn', startedAt: START, errorAt: START + 1000, receivedAt: START + 2000 }, providerFailure: failure, attemptRef: { attemptId: 'a1', generation: 1 } });
                const r = reduce({ attempt: makeAttempt('generating', { consumedAt: START }), holds: [], evidence: e, policy: POLICY, nowMs: START + 10_000 });
                expect(r.attempt?.terminal).toMatchObject({ outcome: 'failed', reason: `provider_${failure}`, strength: 'genuine' });
                expect(r.effects).toContainEqual(expect.objectContaining({ kind: 'task_terminal', outcome: 'failed' }));
                expect(admitTranscriptFinal(ev('transcript_final', { nativeRead: true, selfAttributing: false, nativeMarker: { outcome: 'failed' }, live: { modal: false, adapterPending: false, trailingTool: false } }) as any, POLICY).kind).toBe('decline');
                const db = memDb();
                try {
                    vi.spyOn(MeshRuntimeStore, 'getInstance').mockReturnValue({ db } as any);
                    const ledger = ledgerOn(db, { now: () => START + 10_000 });
                    ledger.observe(dispatch({ scope: 'mesh_queue' }));
                    ledger.observe(evd('turn_started', { retro: false }, { at: START }));
                    ledger.observe({ ...e, attemptRef: { attemptId: 'a1', generation: 0 } });
                    expect(readTurnTerminalViews('m1')).toEqual([expect.objectContaining({ kind: 'task_failed', payload: expect.objectContaining({ reason: `provider_${failure}` }) })]);
                } finally { vi.restoreAllMocks(); db.close(); }
            }
        });
    }
    it('valid empty success and genuine final/legacy marker remain accepted; quoted errors are ordinary output', () => {
        for (const records of [[start(), complete()], [start(), event('error', START + 1000, { error: { type: 'server_overloaded' } }), complete('new-turn', START + 2000, 'Recovered and done')], [start(), message('quote: usage_limit_exceeded server_overloaded authentication_error', START + 1000), complete()], [complete('legacy', START + 2000, 'Done')]]) {
            for (const result of readers(records)) {
                expect(selectTurnTerminalMarker(result.turnTerminalMarkers, START)?.outcome).toBe('completed');
                const r = reduce({ attempt: makeAttempt('generating', { scope: 'plain', consumedAt: START }), holds: [], evidence: evidence(result), policy: POLICY, nowMs: START + 10_000 });
                expect(r.attempt?.state).toBe('completed');
            }
        }
    });
    it('turn mismatch and late old terminal cannot prove a new attempt or retry ended', () => {
        for (const result of readers([start(), complete('old-turn')])) {
            expect(selectTurnTerminalMarker(result.turnTerminalMarkers, START)).toBeNull();
            expect(evidence(result).kind).not.toBe('transcript_final');
        }
        for (const result of readers([start(), complete('new-turn', START + 20_000)])) expect(selectTurnTerminalMarker(result.turnTerminalMarkers, START + 10_000)).toBeNull();
    });
    it('a retry resets errors; late previous-generation failures never mutate the new attempt', () => {
        for (const result of readers([start(), event('error', START + 1000, { error: { type: 'server_overloaded' } }), complete(), event('task_started', START + 3000, { turn_id: 'retry' }), complete('retry', START + 4000)])) {
            expect(selectTurnTerminalMarker(result.turnTerminalMarkers, START + 3000)?.outcome).toBe('completed');
        }
        const r = reduce({ attempt: makeAttempt('generating'), holds: [], evidence: ev('turn_end', { strength: 'genuine', nativeOutcome: 'failed', providerFailure: 'server_overloaded' }, { sessionId: 's0', attemptRef: { attemptId: 'a1', generation: 0 } }), policy: POLICY, nowMs: START });
        expect(r.attempt?.state).toBe('generating'); expect(r.attempt?.terminal).toBeNull();
    });
    it('a parked modal holds a failed native terminal without inventing a completion', () => {
        for (const result of readers([start(), event('error', START + 1000, { error: { type: 'usage_limit_exceeded' } }), complete()])) {
            const observation = { ...analyze(result), activeModal: true };
            const e = probeEvidence(makeAttempt('generating', { consumedAt: START }), { presence: 'present', transcript: observation }, { nowMs: START + 10_000, observedBy: 'dc', policy: POLICY })[0];
            const r = reduce({ attempt: makeAttempt('generating'), holds: [], evidence: e, policy: POLICY, nowMs: START + 10_000 });
            expect(r.attempt?.terminal).toBeNull();
            expect(r.holds).toContainEqual(expect.objectContaining({ reason: 'live_pending' }));
        }
    });
    it('unknown errors and unscoped failures fail closed; old quoted output never taints a new empty turn', () => {
        for (const result of readers([start(), event('error', START + 1000, { error: { type: 'unknown_failure' } }), complete()])) expect(evidence(result)).toMatchObject({ kind: 'turn_end', providerFailure: 'provider_error' });
        for (const result of readers([event('error', START - 1000, { error: { type: 'usage_limit_exceeded' } }), complete()])) expect(selectTurnTerminalMarker(result.turnTerminalMarkers, START)).toBeNull();
        for (const result of readers([message('quoted server_overloaded', START - 1000), start(), event('error', START - 500, { error: { type: 'server_overloaded' } }), complete()])) expect(selectTurnTerminalMarker(result.turnTerminalMarkers, START)?.outcome).toBe('completed');
    });
    it('a prior worker-result JSON bubble cannot self-attribute to the new turn', () => {
        for (const result of readers([message('{"status":"completed","summary":"old"}', START - 1000), start()])) {
            expect(analyze(result)).toMatchObject({ selfAttributing: false });
            expect(analyze(result).finalSummary).toBeUndefined();
            expect(evidence(result).kind).not.toBe('transcript_final');
        }
    });
    it('an accepted report_completion tool_report retains authority over the failed null terminal', () => {
        const report = reduce({ attempt: makeAttempt('generating', { consumedAt: START }), holds: [], evidence: ev('worker_report', { outcome: 'completed', summary: REF, hasHandoffNotes: true }, { source: 'worker_tool' }), policy: POLICY, nowMs: START });
        for (const result of readers([start(), event('error', START + 1000, { error: { type: 'usage_limit_exceeded' } }), complete()])) {
            const r = reduce({ attempt: report.attempt, holds: [], evidence: evidence(result), policy: POLICY, nowMs: START + 10_000 });
            expect(r.attempt?.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report', reason: 'worker_reported' });
        }
    });
});

describe('combined Codex producer to assistant terminal watch', () => {
    function emitToLedger(result: ReturnType<typeof readers>[number], ledger: ReturnType<typeof ledgerOn>, attemptId: string) {
        const marker = selectTurnTerminalMarker(result.turnTerminalMarkers, START)!;
        const emitted: any[] = [];
        const legacyWire = vi.fn();
        emitGeneratingCompleted({ type: 'codex-cli', instanceId: 's1', settings: {}, busyEpoch: 1, lastCompletionSummary: null, lastEmittedCompletion: null,
            pushEvent: legacyWire, updateSettings: () => {}, currentAttemptRef: () => ({ attemptId, generation: 0 }),
            turnEvidencePort: createTurnEvidencePort({ observe: (e, opts) => { emitted.push(e); ledger.observe(e, opts); } }) },
        { chatTitle: 'fixture', timestamp: marker.receivedAt, duration: 2, finalSummary: marker.summary,
            completionDiagnostic: { nativeTurnOutcome: marker.outcome, nativeProviderFailure: marker.providerFailure,
                nativeMarker: { outcome: marker.outcome, turnId: marker.turnId, receivedAt: marker.receivedAt, startedAt: marker.startedAt, errorAt: marker.errorAt } } });
        expect(emitted).toHaveLength(1);
        expect(isTurnEvidence(emitted[0])).toBe(true);
        expect(legacyWire).not.toHaveBeenCalled();
        return emitted[0];
    }

    it.each(['usage_limit_exceeded', 'server_overloaded', 'authentication_error'])('%s failed null + prior final reaches only failed watch notices; recreation preserves exact ordering and receipts', async code => {
        for (const result of readers([message('old completed result', START - 1000), start(), event('error', START + 1000, { error: { type: code } }), complete()])) {
            const db = memDb();
            try {
                const ledger = ledgerOn(db, { now: () => START + 10_000 });
                ledger.observe(dispatch({ scope: 'mesh_queue' }));
                ledger.observe(evd('turn_started', { retro: false }, { at: START }));
                const emitted = emitToLedger(result, ledger, 'a1');
                expect(emitted.nativeOutcome).toBe('failed');
                expect(ledger.getAttempt('a1')?.terminal).toMatchObject({ outcome: 'failed', strength: 'genuine' });
                // A new attempt must ignore the old generation's successful evidence.
                ledger.observe({ ...dispatch({ attemptId: 'a2', scope: 'mesh_queue' }), messageId: 'msg-2', attemptNo: 2 } as any);
                ledger.observe(evd('turn_started', { retro: false }, { at: START + 3000, attemptRef: { attemptId: 'a2', generation: 0 } }));
                ledger.observe({ ...emitted, eventId: 'stale-old-generation', nativeOutcome: 'completed', providerFailure: undefined,
                    attemptRef: { attemptId: 'a2', generation: 1 } });
                expect(ledger.getAttempt('a2')?.terminal).toBeNull();
                const empty = readers([event('task_started', START + 3000, { turn_id: 'new-turn' }), complete('new-turn', START + 4000)])[0];
                emitToLedger(empty, ledger, 'a2');
                expect(ledger.getAttempt('a2')?.terminal?.outcome).toBe('completed');
                expect(readTurnTerminalViews('m1', { db, oldestFirst: true }).map(v => v.kind)).toEqual(['task_failed', 'task_completed']);
                const store = new TerminalWatchStore(db);
                const sub: any = store.subscribe('m1', 'task', 't1', 'assistant');
                const ports: any = { listMeshes: () => [{ id: 'm1' }], isHostedHere: () => true,
                    execute: vi.fn(async () => ({ success: true, messages: [], hasMore: false })) };
                const events = await pendingTerminalEvents(store, ports, store.get(sub.watchId)!);
                expect(events.map(e => [e.eventId, e.outcome, e.strength])).toEqual([['a1#committed', 'failed', 'genuine'], ['a2#committed', 'completed', 'genuine']]);
                expect(store.receipts(sub.watchId)).toEqual([]); // pending MCP-style reads never consume
                let recipient = 'old-assistant';
                const sent: { sid: string; id: string; text: string }[] = [];
                const first = new TerminalWatchDelivery(store, async () => ports, () => recipient, () => true,
                    async (sid, id, text) => { sent.push({ sid, id, text }); return false; });
                await first.tick();
                expect(sent).toHaveLength(1);
                expect(JSON.parse(sent[0].text.slice(sent[0].text.indexOf('{')))).toMatchObject({ eventId: 'a1#committed', kind: 'task_failed', outcome: 'failed', sessionId: 's1' });
                expect(sent[0].text).not.toContain('old completed result');
                expect(store.receipts(sub.watchId)).toEqual([]);
                const intent = store.intent(sub.watchId, 'a1#committed')!;
                const retryIdentity = terminalRetryIdentity(intent);
                recipient = 'new-assistant';
                const recreated = new TerminalWatchStore(db);
                const resumed = new TerminalWatchDelivery(recreated, async () => ports, () => recipient, () => true,
                    async (sid, id, text) => { sent.push({ sid, id, text }); return true; });
                await resumed.tick(); await resumed.tick();
                expect(sent).toHaveLength(2); // only one uncertainty notice, later terminal remains ordered behind it
                expect(sent[1]).toMatchObject({ sid: 'new-assistant' });
                expect(sent[1].text).toContain(retryIdentity);
                expect(sent[1].text).not.toContain(intent.token);
                expect(recreated.receipts(sub.watchId)).toEqual([]);
                expect(ports.execute.mock.calls.every((c: any) => c[1].targetSessionId === 'old-assistant')).toBe(true);
                recreated.retryDelivery(sub.watchId, 'a1#committed'); // command-level exact retry checks covered by terminal-producers
                await resumed.tick(); await resumed.tick();
                expect(sent.slice(2).map(s => [s.sid, s.id])).toEqual([
                    ['new-assistant', `assistant-terminal:${sub.watchId}:a1#committed`],
                    ['new-assistant', `assistant-terminal:${sub.watchId}:a2#committed`],
                ]);
                expect(recreated.receipts(sub.watchId)).toEqual(['a1#committed', 'a2#committed']);
                expect(readTerminalEvents(db, 'm1', 'task', 't1', 0, recreated.receipts(sub.watchId))).toEqual([]);
            } finally { db.close(); }
        }
    });

    it('an accepted tool report retains completed watch authority; previous final alone cannot create a terminal notice', () => {
        for (const result of readers([message('{"status":"completed","summary":"old"}', START - 1000), start()])) {
            const db = memDb();
            try {
                const ledger = ledgerOn(db, { now: () => START + 10_000 });
                ledger.observe(dispatch()); ledger.observe(evd('turn_started', { retro: false }, { at: START }));
                ledger.observe(evidence(result));
                expect(readTerminalEvents(db, 'm1', 'task', 't1', 0, [])).toEqual([]);
                ledger.observe(evd('worker_report', { outcome: 'completed', summary: REF, hasHandoffNotes: true }, { source: 'worker_tool', at: START + 1000 }));
                for (const failed of readers([start(), event('error', START + 1000, { error: { type: 'usage_limit_exceeded' } }), complete()])) emitToLedger(failed, ledger, 'a1');
                expect(readTerminalEvents(db, 'm1', 'task', 't1', 0, [])).toEqual([expect.objectContaining({ eventId: 'a1#committed', outcome: 'completed', strength: 'tool_report' })]);
            } finally { db.close(); }
        }
    });
});
