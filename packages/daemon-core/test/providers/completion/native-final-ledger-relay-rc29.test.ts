import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Database from 'better-sqlite3';
vi.mock('../../../src/mesh/mesh-queue-assignment.js', () => ({ getMeshWithCache: () => undefined }));
vi.mock('../../../src/mesh/mesh-auto-fast-forward.js', () => ({ startContinuousAutoFastForwardScheduler: () => ({ stop() {} }) }));
vi.mock('../../../src/mesh/mesh-housekeeping-tick.js', () => ({ claimPendingQueues: async () => {}, startMeshHousekeeping: () => ({ stop() {} }) }));
vi.mock('../../../src/quota/refresh.js', () => ({ hydrateQuotaCacheFromDisk: () => {}, quotaProviderEnabledFromLoader: () => () => false }));
vi.mock('../../../src/quota/refresh-triggers.js', async (original) => ({ ...(await original<any>()), refreshQuotaCacheOnBoot: () => {} }));
vi.mock('../../../src/models/registry.js', () => ({ hydrateModelCache: () => {}, refreshDueModelDiscovery: async () => {} }));
import { resolveSubmitDelayMs } from '../../../src/providers/spec/submit-policy.js';
import { SendSubmitEngine } from '../../../src/providers/spec/send-submit-engine.js';
import { OutgoingReceiptStore } from '../../../src/sessions/outgoing-receipt-store.js';
import { createSessionInputService } from '../../../src/sessions/session-input-service.js';
import { buildSessionInputTarget } from '../../../src/sessions/session-input-target.js';
import { CliProviderInstance } from '../../../src/providers/cli-provider-instance.js';
import { readSession } from '../../../src/providers/native-history/codex-cli-transcript.js';
import { executeNativeHistory } from '../../../src/providers/spec/native-history-executor.js';
import { createCodexTurnProvenance } from '../../../src/providers/native-history/codex-turn-provenance.js';
import { selectTurnTerminalMarker } from '../../../src/chat/native-turn-signal.js';
import { boundCompletionMarker, captureCompletionIdentity } from '../../../src/providers/completion/native-completion-binding.js';
import { observeCancelledNativeCompletion } from '../../../src/providers/completion/cancel-recheck.js';
import { handleReadChat, __resetProviderSessionPinsForTest } from '../../../src/commands/chat-commands.js';
import { analyzeProbeTranscript } from '../../../src/boot/stages/loops.js';
import { createComponentsProbeReader, probeEvidence } from '../../../src/mesh/turn-ledger/probe.js';
import { DEFAULT_TURN_POLICY } from '../../../src/mesh/turn-ledger/policy.js';
import { presentationFromAttemptRow, presentationRowFromAttempt } from '../../../src/mesh/mesh-turn-presentation.js';
import { createTurnEvidencePort } from '../../../src/providers/turn-evidence-port.js';
import { createTurnLedger } from '../../../src/mesh/turn-ledger/ledger.js';
import { ensureTurnLedgerSchema } from '../../../src/mesh/turn-ledger/schema.js';
import { ensureAssistantRelaySchema } from '../../../src/mesh/mesh-runtime-store-schema.js';
import { AssistantRelay } from '../../../src/assistant/assistant-relay.js';
import { AssistantInputLog } from '../../../src/assistant/assistant-input-log.js';
import { SqliteAssistantRelayStore } from '../../../src/assistant/assistant-relay-sqlite-store.js';
import { recoverAttemptReport } from '../../../src/assistant/attempt-report-recovery.js';
import { fakePublisher } from '../../turn-ledger/ledger-harness.js';

const T = 1_790_000_000_000;
const INPUT = 'Synthetic requested native turn';
const BODY = 'Synthetic genuine native final.';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const resources: Array<() => void> = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T + 10_000); });
afterEach(() => { for (const f of resources.splice(0)) f(); vi.useRealTimers(); vi.restoreAllMocks(); });

function rig() {
    const db = new Database(':memory:'); ensureTurnLedgerSchema(db); ensureAssistantRelaySchema(db);
    let event: (e: any) => void = () => {};
    const bus: any[] = [];
    const submits: string[] = [];
    const reports: unknown[] = [];
    const store = new SqliteAssistantRelayStore(db);
    const ledger = createTurnLedger({ db, selfDaemonId: 'host', autoFlush: false, now: () => Date.now(), publisher: fakePublisher(),
        ports: { bus: e => { bus.push(e); event({ ...e, at: Date.now() }); } } });
    const execute = async () => ({ success: true, coverage: 'full', agent: 'codex-cli', source: 'provider-native', providerObservedStatus: 'idle',
        providerSessionId: 'native-session', messages: [{ role: 'assistant', kind: 'standard', bubbleState: 'final', receivedAt: T + 35_000, content: BODY }] });
    const relay = new AssistantRelay({ subscribe: fn => { event = fn; return () => {}; }, coordinatorMeshOf: () => 'mesh', projectSlug: () => 'synthetic',
        rehydrateAttemptReport: (_m, _s, id) => recoverAttemptReport(db, ledger.getAttempt(id), 'mesh', 'coord', execute).then(r => { reports.push(r); return r; }),
        meshWork: () => null, hasAssistant: () => true, assistantSessionId: () => 'assistant', isAssistantReady: () => true,
        submit: async (_sid, input) => { submits.push(input.text); return { kind: 'delivered' }; }, inputLog: new AssistantInputLog(), store, maxNudgeAttempts: 0 });
    relay.start(); relay.openThread('mesh');
    const opened = ledger.observe({ eventId: 'native-start', at: T + 44, source: 'fsm_edge', sessionId: 'coord', observedBy: 'host', kind: 'turn_started', retro: false });
    const id = opened.attempt!.attemptId;
    const instance = Object.create(CliProviderInstance.prototype) as any;
    let status = 'idle'; let outputAt = T + 9_999;
    Object.assign(instance, { type: 'codex-cli', instanceId: 'coord', providerSessionId: 'native-session', provider: { type: 'codex-cli', name: 'Codex', settings: {} },
        settings: {}, workingDir: '/synthetic/worktree', generatingStartedAt: T + 44, lastAcknowledgedUserInputAt: T - 10,
        lastAcknowledgedInputDigest: digest(INPUT), lastApprovalEventFingerprint: '', autoApproveBusy: false, busyEpoch: 1,
        lastNativeTurnTerminalMarkers: [], completedDebounceTimer: null, cancelledCompletionRecheck: null, cancelledCompletionRecheckTimer: null,
        completedDebouncePending: { chatTitle: 'Synthetic', duration: 10, timestamp: T + 10_000, firstObservedAt: T + 10_000,
            previousStatus: 'generating', turnStartedAt: T + 44, busyEpochAtArm: 1, lastOutputAtArm: T + 5_000 },
        adapter: { chatMessagesOwnedExternally: false, getStatus: () => ({ status, lastOutputAt: outputAt }), getPartialResponse: () => '',
            getScriptParsedStatus: () => ({ status, messages: [] }) }, shouldAutoApprove: () => false, markCurrentTurnStartupGraceCollapseSatisfied: () => {},
        readExternalCompletionMessages: () => [], pushEvent: () => {}, updateSettings: () => {},
        turnEvidencePort: createTurnEvidencePort({ observe: (e, opts) => ledger.observe(e, opts) }),
    });
    // SessionInputTarget normalizes even plain text to an InputEnvelope. Exercise that actual ACK seam.
    Object.assign(instance, { runtimeMessages: [], recentUserInputAcks: new Map(), historyWriter: { appendNewMessages() {} } });
    vi.setSystemTime(T - 10);
    instance.recordAcknowledgedUserInput({ parts: [{ type: 'text', text: INPUT }], textFallback: INPUT }, 'synthetic-input');
    vi.setSystemTime(T + 10_000);
    captureCompletionIdentity(instance, instance.completedDebouncePending);
    const provenance = createCodexTurnProvenance('native-session');
    provenance({ type: 'task_started', turn_id: 'native-turn' }, T);
    provenance({ type: 'user_message', message: INPUT }, T + 1);
    const final = () => provenance({ type: 'task_complete', turn_id: 'native-turn' }, T + 35_050,
        { outcome: 'completed', receivedAt: T + 35_050, turnId: 'native-turn', summary: BODY })!;
    resources.push(() => { relay.stop(); instance.clearCancelledCompletionRecheck(); db.close(); });
    return { db, ledger, id, relay, store, bus, submits, reports, instance, final, provenance,
        status: (s: string) => { status = s; }, output: (at: number) => { outputAt = at; } };
}
async function lateFinal(r: ReturnType<typeof rig>) {
    r.instance.flushCompletedDebounceIfFinalized(); // actual new_pty_output cancellation
    await vi.advanceTimersByTimeAsync(25_100); // timer budget exhausted, no new FSM edge
    r.instance.lastNativeTurnTerminalMarkers = [r.final()];
    if (typeof observeCancelledNativeCompletion === 'function') observeCancelledNativeCompletion(r.instance); // same seam attributed native hydration invokes
    await vi.advanceTimersByTimeAsync(2_000);
}

describe('rc29 actual native completion -> reducer -> durable relay', () => {
    it('recovers new-output cancellation and 44ms native/FSM alignment after the timer budget, once', async () => {
        const r = rig();
        await lateFinal(r);
        expect(r.ledger.getAttempt(r.id)?.state).toBe('completed');
        expect(r.bus.filter(e => e.phase === 'committed')).toHaveLength(1);
        expect(r.store.listUndelivered()).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(16_000); await r.relay.idle();
        expect(r.reports).toContainEqual(expect.objectContaining({ body: BODY, completeness: 'final_native' }));
        expect(r.submits).toHaveLength(1); expect(r.submits[0]).toContain(BODY);
        expect(r.store.listDeliveredCoverage(Date.now())).toHaveLength(1);
        observeCancelledNativeCompletion(r.instance); await vi.advanceTimersByTimeAsync(5_000);
        expect(r.bus.filter(e => e.phase === 'committed')).toHaveLength(1);
        expect(r.submits).toHaveLength(1);
    });
    it.each(['session', 'native-session', 'generation', 'input', 'turn', 'busy', 'disposed', 'missing-start', 'missing-proof', 'new-turn'])('rejects %s drift without committing', async defect => {
        const r = rig(); r.instance.flushCompletedDebounceIfFinalized(); await vi.advanceTimersByTimeAsync(25_100);
        const marker = r.final();
        if (defect === 'session') r.instance.instanceId = 'other';
        if (defect === 'native-session') marker.nativeSessionId = 'other';
        if (defect === 'generation') r.instance.currentAttemptRef = () => ({ attemptId: r.id, generation: 1 });
        if (defect === 'input') r.instance.lastAcknowledgedUserInputAt++;
        if (defect === 'turn') marker.turnId = 'other';
        if (defect === 'turn') r.instance.cancelledCompletionRecheck!.pending.completionBinding.nativeTurnId = 'native-turn';
        if (defect === 'busy') r.status('waiting_approval');
        if (defect === 'disposed') r.instance.disposed = true;
        if (defect === 'missing-start') marker.startedAt = 0;
        if (defect === 'new-turn') marker.supersededAt = T + 35_060;
        r.instance.lastNativeTurnTerminalMarkers = defect === 'missing-proof' ? [] : [marker];
        observeCancelledNativeCompletion(r.instance); await vi.advanceTimersByTimeAsync(5_000);
        expect(r.ledger.getAttempt(r.id)?.state).toBe('generating');
        expect(r.store.listUndelivered()).toEqual([]); expect(r.submits).toEqual([]);
    });
    it.each(['failed', 'aborted'] as const)('%s native outcomes never commit completed', async outcome => {
        const r = rig(); r.instance.flushCompletedDebounceIfFinalized(); await vi.advanceTimersByTimeAsync(25_100);
        r.instance.lastNativeTurnTerminalMarkers = [{ ...r.final(), outcome }];
        observeCancelledNativeCompletion(r.instance); await vi.advanceTimersByTimeAsync(2_000);
        expect(r.ledger.getAttempt(r.id)?.state).toBe(outcome === 'failed' ? 'failed' : 'generating');
        expect(r.bus.some(e => e.phase === 'committed' && e.outcome === 'completed')).toBe(false);
    });
    it('preserves a blocked report as the reducer terminal outcome', async () => {
        const r = rig();
        r.ledger.observe({ eventId: 'blocked-report', kind: 'worker_report', source: 'worker_tool', observedBy: 'host', sessionId: 'coord',
            attemptRef: { attemptId: r.id, generation: 0 }, at: T + 5_000, outcome: 'blocked', hasHandoffNotes: false });
        await lateFinal(r);
        expect(r.ledger.getAttempt(r.id)?.state).toBe('blocked');
        expect(r.bus.some(e => e.phase === 'committed' && e.outcome === 'completed')).toBe(false);
    });
    it('leaves a stopping mesh writer exclusive when a native final arrives', async () => {
        const r = rig();
        r.ledger.observe({ eventId: 'mesh-dispatch', kind: 'dispatch_accepted', source: 'dispatch', observedBy: 'host', sessionId: 'coord',
            attemptRef: { attemptId: 'mesh-writer', generation: 0 }, taskId: 'task', at: T + 44, scope: 'mesh_queue', meshId: 'mesh',
            messageId: 'message', nodeId: 'node', providerType: 'codex-cli', coordinator: { daemonId: 'host', coordinatorRunId: 'run' } });
        r.ledger.observe({ eventId: 'mesh-error', kind: 'session_error', source: 'fsm_edge', observedBy: 'host', sessionId: 'coord',
            attemptRef: { attemptId: 'mesh-writer', generation: 0 }, at: T + 5_000, reason: 'provider_error' });
        r.instance.currentAttemptRef = () => ({ attemptId: 'mesh-writer', generation: 0 });
        captureCompletionIdentity(r.instance, r.instance.completedDebouncePending);
        await lateFinal(r);
        expect(r.ledger.getAttempt('mesh-writer')).toMatchObject({ state: 'stopping', generation: 0, terminal: null });
        expect(r.bus.some(e => e.attemptId === 'mesh-writer' && e.phase === 'committed')).toBe(false);
    });
    it('keeps the strict timestamp fallback and accepts an identity-bound empty completed native turn', () => {
        const r = rig(); const marker = { ...r.final(), summary: '' };
        expect(selectTurnTerminalMarker([marker], T + 44)).toBeNull();
        expect(selectTurnTerminalMarker([marker], T + 44, r.instance.completedDebouncePending.completionBinding)).toEqual(marker);
    });
});

const RC15_NATIVE_SID = '019feb8e-cf2d-7241-9e00-9eb1f199c5af';
const RC15_FOREIGN_SID = '019feb8e-cf2d-7241-9e00-9eb1f199c5ff';

function writeRealCodexRollout(records: object[], nativeSid = RC15_NATIVE_SID) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-rc15-order-'));
    const workspace = path.join(dir, 'worktree');
    fs.mkdirSync(workspace, { recursive: true });
    const file = path.join(dir, `rollout-${nativeSid}.jsonl`);
    const rows = [
        { type: 'session_meta', timestamp: T - 10_000, payload: { id: nativeSid, cwd: workspace, timestamp: T - 10_000 } },
        ...records,
    ];
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
    const sourceCfg = {
        source: {
            kind: 'jsonl' as const,
            path: dir,
            file_pattern: 'rollout-*.jsonl',
            session_id_from: 'filename_uuid' as const,
            message_filter: { where: "$.type == 'response_item' && $.payload.type == 'message'" },
            message_map: { role: '$.payload.role', content: '$.payload.content[0].text', timestamp_ms: '$.timestamp' },
        },
    };
    resources.push(() => { __resetProviderSessionPinsForTest(); fs.rmSync(dir, { recursive: true, force: true }); });
    return { dir, workspace, file, sourceCfg };
}

function realOrderRecords(opts: {
    turnId?: string;
    prompt?: string;
    taskStartedAt?: number;
    responseItemAt?: number;
    finalAnswerAt?: number;
    taskCompleteAt?: number;
    body?: string;
    extraBeforeInput?: object[];
    extraAfterInput?: object[];
    extraAfterComplete?: object[];
} = {}) {
    const turnId = opts.turnId ?? 'rc15-turn-1';
    const prompt = opts.prompt ?? INPUT;
    const taskStartedAt = opts.taskStartedAt ?? T;
    const responseItemAt = opts.responseItemAt ?? T + 372;
    const finalAnswerAt = opts.finalAnswerAt ?? T + 35_000;
    const taskCompleteAt = opts.taskCompleteAt ?? T + 35_251;
    const body = opts.body ?? BODY;
    return [
        { type: 'event_msg', timestamp: taskStartedAt, payload: { type: 'task_started', turn_id: turnId } },
        { type: 'response_item', timestamp: taskStartedAt + 100, payload: { type: 'message', role: 'user',
            content: [{ type: 'input_text', text: '<environment_context>synthetic cwd</environment_context>' }],
            internal_chat_message_metadata_passthrough: { turn_id: turnId } } },
        ...(opts.extraBeforeInput ?? []),
        { type: 'response_item', timestamp: responseItemAt, payload: { type: 'message', role: 'user',
            content: [{ type: 'input_text', text: prompt }],
            internal_chat_message_metadata_passthrough: { turn_id: turnId } } },
        ...(opts.extraAfterInput ?? []),
        { type: 'response_item', timestamp: finalAnswerAt, payload: { type: 'message', role: 'assistant', phase: 'final_answer',
            content: [{ type: 'output_text', text: body }] } },
        { type: 'event_msg', timestamp: taskCompleteAt, payload: { type: 'task_complete', turn_id: turnId, last_agent_message: body } },
        ...(opts.extraAfterComplete ?? []),
    ];
}

function realReadChatAndProbe(args: {
    workspace: string;
    sourceCfg: ReturnType<typeof writeRealCodexRollout>['sourceCfg'];
    instance: any;
    sessionId: string;
    nativeSid?: string;
}) {
    const provider: any = {
        type: 'codex-cli',
        category: 'cli',
        nativeHistory: { mode: 'canonical', scripts: { readSession: 'readNativeHistory' } },
        historyBehavior: {},
        scripts: { readNativeHistory: (input: any) => executeNativeHistory(args.sourceCfg as any, input) },
    };
    const adapter: any = {
        cliType: 'codex-cli',
        cliName: 'Codex CLI',
        workingDir: args.workspace,
        getStatus: () => ({ status: 'idle', lastOutputAt: T + 35_251 }),
        getScriptParsedStatus: () => ({ status: 'idle', messages: [], providerSessionId: args.nativeSid ?? RC15_NATIVE_SID }),
        getRuntimeMetadata: () => ({ runtimeId: args.sessionId, runtimeKey: args.sessionId, spawnedAtMs: T - 10_000, spawnedEnv: {} }),
        getPartialResponse: () => '',
        isProcessing: () => false,
        isReady: () => true,
        updateRuntimeMeta: () => {},
    };
    const registryEntry = { sessionId: args.sessionId, instanceKey: args.sessionId, providerType: 'codex-cli', transport: 'pty' as const, workspace: args.workspace, spawnedAtMs: T - 10_000 };
    const instanceManager = { getInstance: (id: string) => (id === args.sessionId ? args.instance : null) };
    const sessionRegistry = { get: (id: string) => (id === args.sessionId ? registryEntry : undefined), setProviderSessionId: () => {} };
    const helpers: any = {
        getCdp: () => null,
        getProvider: () => provider,
        getProviderScript: () => null,
        evaluateProviderScript: async () => null,
        getCliAdapter: () => adapter,
        currentSession: undefined,
        agentStream: null,
        ctx: { instanceManager, sessionRegistry },
        historyWriter: { appendNewMessages: () => {} },
    };
    return createComponentsProbeReader({
        sessionRegistry,
        instanceManager,
        commandHandler: {
            handle: (cmd: string, cmdArgs: any) => {
                if (cmd !== 'read_chat') throw new Error(`unexpected cmd ${cmd}`);
                return handleReadChat(helpers, { ...cmdArgs, providerSessionId: args.nativeSid ?? RC15_NATIVE_SID, workspace: args.workspace });
            },
        },
    } as any, { analyzer: analyzeProbeTranscript });
}

const PROVIDER_STARTED_AT = T + 371;
const HOST_ACK_AT = T + 410;
const CONSUMED_AT = T + 450;
const SUBMIT_DELAY = resolveSubmitDelayMs(undefined, INPUT);

function nativeInputRig(instance: CliProviderInstance, initialStatus = 'idle', ackAt?: number) {
    let status = initialStatus;
    let provenance = 'session-host-input';
    const writes: string[] = [];
    const driver = new SendSubmitEngine({
        readySeenOnce: true,
        opts: {},
        currentStatus: () => status,
        specTag: () => 'rc15 fixture',
        spec: { send_message: { submit_key: '\r' } },
        adapter: {
            snapshot: () => '',
            send_keys: (text: string) => { writes.push(text); return Promise.resolve(); },
            getWriteCount: () => writes.length,
            inputProvenanceKey: () => provenance,
        },
    } as any);
    const target = buildSessionInputTarget({
        instance,
        adapter: {
            cliType: 'codex-cli',
            getStatus: () => ({ status }),
            observeSendWrite: (id, observer) => driver.observeSendWrite(id, observer),
            sendMessage: async (text, options) => {
                const result = driver.handleSendMessage(text, options?.bracketedPaste, options?.messageId);
                if (result.status === 'delivered') await vi.advanceTimersByTimeAsync(SUBMIT_DELAY);
                if (ackAt !== undefined) vi.setSystemTime(ackAt);
                return result.status === 'queued' ? { status: 'queued', position: result.queueDepth } : result;
            },
        },
    })!;
    const receiptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rc15-receipts-'));
    resources.push(() => fs.rmSync(receiptDir, { recursive: true, force: true }));
    const service = createSessionInputService({ resolveSession: () => target, receiptStore: new OutgoingReceiptStore(receiptDir) });
    return {
        writes,
        submit: (messageId: string) => service.submit({
            messageId, sessionId: instance.instanceId, input: { parts: [{ type: 'text', text: INPUT }], textFallback: INPUT },
            origin: messageId.startsWith('task:') ? 'mesh' : 'mcp', policy: { mode: 'queue' }, createdAt: Date.now(),
        }),
        drain: () => { status = 'idle'; driver.drainPendingSends(); },
        foreignWrite: () => { provenance = 'foreign-host-input'; },
    };
}

describe('rc.15 actual Codex order (-372ms task_started before response_item/ACK) across both official surfaces', () => {
    it.each(['builtin', 'spec'] as const)('raw %s reader -> provider bound selector -> reducer -> Dashboard idle -> durable relay', async readerKind => {
        const rollout = writeRealCodexRollout(realOrderRecords());
        const inputDigest = digest(INPUT);
        const parsed = readerKind === 'builtin'
            ? readSession(rollout.file, undefined, inputDigest)!
            : executeNativeHistory(rollout.sourceCfg as any, { agentType: 'codex-cli', historySessionId: RC15_NATIVE_SID, workspace: rollout.workspace, acknowledgedInputDigest: inputDigest })!;
        expect(parsed.turnTerminalMarkers).toHaveLength(1);
        const marker = parsed.turnTerminalMarkers![0]!;
        expect(marker).toMatchObject({ nativeSessionId: RC15_NATIVE_SID, turnId: 'rc15-turn-1', startedAt: T, inputAt: T + 372, inputDigest, inputSource: 'response_item', receivedAt: T + 35_251, outcome: 'completed', summary: BODY });

        // Unbound selector keeps the strict cutoff (no generic time tolerance window).
        expect(selectTurnTerminalMarker([marker], T + 372)).toBeNull();

        const r = rig();
        const db = new Database(':memory:'); ensureTurnLedgerSchema(db); resources.push(() => db.close());
        const bus: any[] = [];
        const ledger = createTurnLedger({ db, selfDaemonId: 'host', autoFlush: false, now: () => Date.now(), publisher: fakePublisher(),
            ports: { bus: e => bus.push(e) } });
        const opened = ledger.observe({ eventId: 'rc15-plain-start', at: CONSUMED_AT, source: 'fsm_edge', sessionId: 'coord', observedBy: 'host', kind: 'turn_started', retro: false });
        const attemptId = opened.attempt!.attemptId;
        expect(presentationFromAttemptRow(presentationRowFromAttempt(ledger.getAttempt(attemptId)!, T + 372), T + 372)).toMatchObject({
            authority: 'turn_reducer', status: 'generating', stage: 'generating', terminalOutcome: null,
        });

        const instance = Object.create(CliProviderInstance.prototype) as any;
        Object.assign(instance, {
            type: 'codex-cli', instanceId: 'coord', providerSessionId: RC15_NATIVE_SID,
            provider: { type: 'codex-cli', name: 'Codex', settings: {} }, settings: {}, workingDir: rollout.workspace,
            generatingStartedAt: PROVIDER_STARTED_AT, lastAcknowledgedUserInputAt: 0, lastAcknowledgedInputDigest: undefined,
            lastApprovalEventFingerprint: '', autoApproveBusy: false, busyEpoch: 1,
            lastNativeTurnTerminalMarkers: [], completedDebounceTimer: null, cancelledCompletionRecheck: null, cancelledCompletionRecheckTimer: null,
            completedDebouncePending: { chatTitle: 'RC15', duration: 35, timestamp: T + 35_300, firstObservedAt: T + 35_300,
                previousStatus: 'generating', turnStartedAt: PROVIDER_STARTED_AT, busyEpochAtArm: 1, lastOutputAtArm: T + 35_251 },
            adapter: { chatMessagesOwnedExternally: true, getStatus: () => ({ status: 'idle', lastOutputAt: T + 35_300 }),
                getPartialResponse: () => '', getScriptParsedStatus: () => ({ status: 'idle', messages: [] }) },
            shouldAutoApprove: () => false, markCurrentTurnStartupGraceCollapseSatisfied: () => {},
            readExternalCompletionMessages: () => [], pushEvent: () => {}, updateSettings: () => {},
            runtimeMessages: [], recentUserInputAcks: new Map(), historyWriter: { appendNewMessages() {} },
            turnEvidencePort: createTurnEvidencePort({ observe: (e, opts) => ledger.observe(e, opts) }),
        });
        resources.push(() => instance.clearCancelledCompletionRecheck());
        vi.setSystemTime(T - 500);
        const input = nativeInputRig(instance, 'idle', HOST_ACK_AT);
        expect(await input.submit('rc15-msg')).toMatchObject({ kind: 'delivered' });
        expect(input.writes).toEqual([INPUT, '\r']);
        expect(instance.lastAcknowledgedUserInputAt).toBe(HOST_ACK_AT);
        vi.setSystemTime(T + 35_300);
        captureCompletionIdentity(instance, instance.completedDebouncePending);
        instance.lastNativeTurnTerminalMarkers = parsed.turnTerminalMarkers;
        expect(boundCompletionMarker(instance, instance.completedDebouncePending)).toEqual(marker);

        instance.flushCompletedDebounceIfFinalized();
        await vi.advanceTimersByTimeAsync(25_100);
        observeCancelledNativeCompletion(instance);
        await vi.advanceTimersByTimeAsync(2_000);

        const committed = ledger.getAttempt(attemptId)!;
        expect(committed).toMatchObject({ state: 'completed', terminal: { outcome: 'completed', strength: 'genuine' } });
        expect(presentationFromAttemptRow(presentationRowFromAttempt(committed, Date.now()), Date.now())).toMatchObject({
            authority: 'turn_reducer', status: 'idle', stage: 'completed', terminalOutcome: 'completed',
        });
        expect(bus.filter(e => e.phase === 'committed')).toHaveLength(1);
        expect(r.ledger.getAttempt(r.id)?.state).toBe('generating'); // independent fixture untouched
    });

    it.each(['immediate', 'FIFO drain'] as const)('owner probe and provider bind the %s mesh dispatch and preserve report authority', async (route) => {
        const rollout = writeRealCodexRollout(realOrderRecords());
        const db = new Database(':memory:'); ensureTurnLedgerSchema(db); resources.push(() => db.close());
        const ledger = createTurnLedger({ db, selfDaemonId: 'host', autoFlush: false, now: () => Date.now(), publisher: fakePublisher() });
        const attemptId = 'mesh-rc15';
        const ref = { attemptId, generation: 0 };
        expect(ledger.observe({ eventId: 'rc15-dispatch', kind: 'dispatch_accepted', source: 'dispatch', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, taskId: 'task-rc15', at: T - 5_000, scope: 'mesh_queue', meshId: 'mesh-1',
            messageId: 'task:task-rc15:n0', nodeId: 'node-1', providerType: 'codex-cli', coordinator: { daemonId: 'host', coordinatorRunId: 'run' } }).rule).toBe('R1');
        expect(ledger.observe({ eventId: 'rc15-delivered', kind: 'delivered', source: 'input_service', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: T + 372, messageId: 'task:task-rc15:n0', outcome: 'delivered', via: 'local' }).rule).toBe('R2');
        expect(ledger.observe({ eventId: 'rc15-consumed', kind: 'turn_started', source: 'fsm_edge', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: CONSUMED_AT, retro: false }).rule).toBe('R4');

        const instance = Object.create(CliProviderInstance.prototype) as any;
        Object.assign(instance, {
            type: 'codex-cli', instanceId: 'worker-1', providerSessionId: RC15_NATIVE_SID,
            settings: { meshActiveTaskId: 'task-rc15', meshActiveDispatchNonce: 0, meshActiveAttemptId: attemptId, meshActiveAttemptGeneration: 0 },
            generatingStartedAt: route === 'FIFO drain' ? CONSUMED_AT : PROVIDER_STARTED_AT, workingDir: rollout.workspace, runtimeMessages: [], recentUserInputAcks: new Map(),
            historyWriter: { appendNewMessages() {} }, adapter: { getStatus: () => ({ status: 'idle', lastOutputAt: T + 35_251 }) },
            getState: () => ({ status: 'idle' }),
            completingTurnTaskId: () => 'task-rc15',
            currentAttemptRef: () => ({ attemptId, generation: 0 }),
        });
        const queued = route === 'FIFO drain';
        vi.setSystemTime(queued ? T - 1_000 : T - 500 - SUBMIT_DELAY);
        const input = nativeInputRig(instance, queued ? 'generating' : 'idle', queued ? undefined : HOST_ACK_AT);
        expect(await input.submit('task:task-rc15:n0')).toMatchObject({ kind: queued ? 'queued' : 'delivered' });
        if (queued) {
            expect(input.writes).toEqual([]);
            expect(instance.lastAcknowledgedUserInputAt).toBe(T - 1_000);
            vi.setSystemTime(T - 550 - SUBMIT_DELAY);
            input.drain();
            await vi.advanceTimersByTimeAsync(50 + SUBMIT_DELAY);
        }
        expect(input.writes).toEqual([INPUT, '\r']);
        expect(instance.lastNativeInputWrite?.submit?.submittedAt).toBe(T - 500);
        expect(instance.lastAcknowledgedUserInputAt).toBe(queued ? T - 1_000 : HOST_ACK_AT);
        vi.setSystemTime(T + 60_000);

        const reader = realReadChatAndProbe({ workspace: rollout.workspace, sourceCfg: rollout.sourceCfg, instance, sessionId: 'worker-1' });
        const attempt = ledger.getAttempt(attemptId)!;
        expect(presentationFromAttemptRow(presentationRowFromAttempt(attempt, Date.now()), Date.now())).toMatchObject({
            authority: 'turn_reducer', status: 'generating', stage: 'generating', terminalOutcome: null,
        });

        instance.lastNativeTurnTerminalMarkers = readSession(rollout.file, undefined, digest(INPUT))!.turnTerminalMarkers;
        const pending = { turnStartedAt: instance.generatingStartedAt, taskId: 'task-rc15' } as any;
        expect(boundCompletionMarker(instance, pending)?.turnId).toBe('rc15-turn-1');
        const read = await reader.read(attempt, { kind: 'local' }, []);
        expect(read.transcript?.nativeRead).toBe(true);
        expect(read.transcript?.nativeMarker).toMatchObject({ outcome: 'completed', turnId: 'rc15-turn-1', startedAt: T, receivedAt: T + 35_251 });
        const events = probeEvidence(attempt, read, { nowMs: Date.now(), observedBy: 'host', policy: DEFAULT_TURN_POLICY });
        expect(events[0]).toMatchObject({ kind: 'transcript_final', nativeRead: true, nativeMarker: { outcome: 'completed', turnId: 'rc15-turn-1' } });
        const applied = ledger.observe(events[0]!);
        expect(applied.rule).toBe('R15p');
        const finalizing = ledger.getAttempt(attemptId)!;
        expect(finalizing).toMatchObject({ state: 'finalizing', terminal: null });
        expect(presentationFromAttemptRow(presentationRowFromAttempt(finalizing, Date.now()), Date.now())).toMatchObject({
            authority: 'turn_reducer', status: 'finalizing', stage: 'finalizing', terminalOutcome: null,
        });

        // Separate report_completion authority: expiry hits R13n (no auto-success), accepted report commits R17 -> Dashboard idle/completed.
        const hold = ledger.store.activeHolds(attemptId).find(h => h.reason === 'await_report')!;
        expect(hold.data.nativeProbeReportOnly).toBe(true);
        vi.setSystemTime(hold.until!);
        expect(ledger.observe({ eventId: 'rc15-hold-exp', kind: 'hold_expired', source: 'scheduler', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: Date.now(), holdId: hold.holdId, reason: 'await_report' }).rule).toBe('R13n');
        expect(ledger.getAttempt(attemptId)?.terminal).toBeNull();

        vi.setSystemTime(hold.until! + 1_000);
        expect(ledger.observe({ eventId: 'rc15-report', kind: 'worker_report', source: 'worker_tool', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: Date.now(), outcome: 'completed', hasHandoffNotes: false }).rule).toBe('R17');
        const completed = ledger.getAttempt(attemptId)!;
        expect(completed).toMatchObject({ state: 'completed', terminal: { outcome: 'completed', strength: 'tool_report' } });
        expect(presentationFromAttemptRow(presentationRowFromAttempt(completed, Date.now()), Date.now())).toMatchObject({
            authority: 'turn_reducer', status: 'idle', stage: 'completed', terminalOutcome: 'completed',
        });
    });

    it('provider bound surface on mesh_queue with -372ms task_started enters R9r finalizing and preserves R13q/R13m report_missing_timeout without auto-success', async () => {
        const rollout = writeRealCodexRollout(realOrderRecords());
        const inputDigest = digest(INPUT);
        const parsed = readSession(rollout.file, undefined, inputDigest)!;
        const db = new Database(':memory:'); ensureTurnLedgerSchema(db); resources.push(() => db.close());
        const nudges: string[] = [];
        const ledger = createTurnLedger({ db, selfDaemonId: 'host', autoFlush: false, now: () => Date.now(), publisher: fakePublisher(),
            ports: { nudgeWorker: e => nudges.push(e.sessionId) } });
        const attemptId = 'mesh-rc15-r13m';
        const ref = { attemptId, generation: 0 };
        ledger.observe({ eventId: 'r13m-disp', kind: 'dispatch_accepted', source: 'dispatch', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, taskId: 'task-r13m', at: T - 5_000, scope: 'mesh_queue', meshId: 'mesh-1',
            messageId: 'task:task-r13m:n0', nodeId: 'node-1', providerType: 'codex-cli', coordinator: { daemonId: 'host', coordinatorRunId: 'run' } });
        ledger.observe({ eventId: 'r13m-del', kind: 'delivered', source: 'input_service', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: T + 372, messageId: 'task:task-r13m:n0', outcome: 'delivered', via: 'local' });
        ledger.observe({ eventId: 'r13m-cons', kind: 'turn_started', source: 'fsm_edge', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: CONSUMED_AT, retro: false });

        const host = Object.assign(Object.create(CliProviderInstance.prototype), {
            type: 'codex-cli', instanceId: 'worker-1', providerSessionId: RC15_NATIVE_SID, workingDir: rollout.workspace,
            generatingStartedAt: PROVIDER_STARTED_AT, lastAcknowledgedUserInputAt: 0, lastAcknowledgedInputDigest: undefined,
            meshTaskInjectedAt: T - 5_000,
            adapter: { getScriptParsedStatus: () => ({ title: 'RC15' }) },
            runtimeMessages: [], recentUserInputAcks: new Map(), historyWriter: { appendNewMessages() {} },
            completingTurnTaskId: () => 'task-r13m',
            currentAttemptRef: () => ref,
            currentDispatchMessageId: () => 'task:task-r13m:n0',
            lastNativeTurnTerminalMarkers: parsed.turnTerminalMarkers ?? [],
        });
        vi.setSystemTime(T - 500);
        const input = nativeInputRig(host, 'idle', HOST_ACK_AT);
        expect(await input.submit('task:task-r13m:n0')).toMatchObject({ kind: 'delivered' });
        vi.setSystemTime(T + 35_300);
        const pending: any = { turnStartedAt: PROVIDER_STARTED_AT, taskId: 'task-r13m' };
        captureCompletionIdentity(host, pending);
        const marker = boundCompletionMarker(host, pending);
        expect(marker).toMatchObject({ turnId: 'rc15-turn-1', startedAt: T, inputAt: T + 372, receivedAt: T + 35_251, outcome: 'completed' });

        // Provider genuine turn_end with reportExpected=true -> R9r finalizing (Dashboard leaves generating, awaits report_completion).
        const r9r = ledger.observe({ eventId: 'r13m-end', kind: 'turn_end', source: 'completion_flush_genuine', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: marker!.receivedAt, strength: 'genuine', reportExpected: true,
            nativeOutcome: marker!.outcome, nativeMarker: { outcome: marker!.outcome, turnId: marker!.turnId, receivedAt: marker!.receivedAt, startedAt: marker!.startedAt } });
        expect(r9r.rule).toBe('R9r');
        expect(presentationFromAttemptRow(presentationRowFromAttempt(ledger.getAttempt(attemptId)!, Date.now()), Date.now())).toMatchObject({
            authority: 'turn_reducer', status: 'finalizing', stage: 'finalizing', terminalOutcome: null,
        });

        // First expiry -> R13q nudge; second expiry after 180s grace -> R13m failed/report_missing_timeout (never auto-completed).
        const firstHold = ledger.store.activeHolds(attemptId).find(h => h.reason === 'await_report')!;
        vi.setSystemTime(firstHold.until!);
        expect(ledger.observe({ eventId: 'r13m-exp1', kind: 'hold_expired', source: 'scheduler', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: Date.now(), holdId: firstHold.holdId, reason: 'await_report' }).rule).toBe('R13q');
        expect(nudges).toEqual(['worker-1']);
        const secondHold = ledger.store.activeHolds(attemptId).find(h => h.reason === 'await_report')!;
        expect(secondHold.until).toBe(Date.now() + 180_000);
        vi.setSystemTime(secondHold.until!);
        expect(ledger.observe({ eventId: 'r13m-exp2', kind: 'hold_expired', source: 'scheduler', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: ref, at: Date.now(), holdId: secondHold.holdId, reason: 'await_report' }).rule).toBe('R13m');
        const failed = ledger.getAttempt(attemptId)!;
        expect(failed).toMatchObject({ state: 'failed', terminal: { outcome: 'failed', strength: 'weak', reason: 'report_missing_timeout' } });
        expect(presentationFromAttemptRow(presentationRowFromAttempt(failed, Date.now()), Date.now())).toMatchObject({
            authority: 'turn_reducer', status: 'error', stage: 'failed', terminalOutcome: 'failed', terminalReason: 'report_missing_timeout',
        });
    });

    it.each([
        'queued-ack-before-any-pty-write',
        'queued-with-newer-foreign-turn',
        'foreign-pty-input-after-dispatch',
        'second-native-start-after-submit',
        'other-turn-different-prompt',
        'duplicate-prompt-prior-turn',
        'duplicate-prompt-later-turn',
        'predispatch-native-start-overlapping-ack',
        'untagged-user-message-event-only',
        'different-submission-message-id-same-assignment',
        'missing-ack-owner-stamp-provider',
        'different-generation',
        'stale-superseded-marker',
        'replayed-onto-new-attempt',
        'cross-session-marker',
        'unbound-marker-no-ack',
        'late-feedback-after-foreign-input',
        'late-feedback-after-assistant-activity',
        'late-feedback-after-bound-input',
        'pty-idle-only-no-terminal-marker',
    ] as const)('blocks false attribution on BOTH surfaces for %s', async scenario => {
        const inputDigest = digest(INPUT);
        let records: object[];
        let rolloutSid = RC15_NATIVE_SID;
        let instanceSid = RC15_NATIVE_SID;
        let attemptGeneration = 0;
        let instanceGeneration = 0;
        let attemptAcceptedAt = T - 500;
        const ackAt = HOST_ACK_AT;
        const initialSendStatus = scenario.startsWith('queued-') ? 'generating' : 'idle';
        let skipAck = false;
        const dispatchMessageId = 'task:task-rc15:n0';
        let ackMessageId = dispatchMessageId;
        let clearAckOwner = false;

        switch (scenario) {
            case 'queued-ack-before-any-pty-write':
                records = realOrderRecords();
                break;
            case 'queued-with-newer-foreign-turn':
                // Even when strict timestamp selection would accept this foreign turn.
                records = realOrderRecords({ taskStartedAt: CONSUMED_AT, responseItemAt: CONSUMED_AT + 10 });
                break;
            case 'foreign-pty-input-after-dispatch':
                records = realOrderRecords();
                break;
            case 'second-native-start-after-submit':
                records = [
                    { type: 'event_msg', timestamp: T - 100, payload: { type: 'task_started', turn_id: 'intervening-turn' } },
                    ...realOrderRecords(),
                ];
                break;
            case 'other-turn-different-prompt':
                records = realOrderRecords({ turnId: 'other-turn', prompt: 'Different earlier prompt' });
                break;
            case 'duplicate-prompt-prior-turn':
                // Prior turn with IDENTICAL prompt text started and received its user input BEFORE our ACK,
                // even though its task_complete landed AFTER our turn started.
                records = realOrderRecords({ turnId: 'dup-prior', prompt: INPUT, taskStartedAt: T - 2_000, responseItemAt: T - 1_628, taskCompleteAt: T + 35_251 });
                break;
            case 'duplicate-prompt-later-turn':
                // A later turn with IDENTICAL prompt text started AFTER our turnStartedAt.
                records = realOrderRecords({ turnId: 'dup-later', prompt: INPUT, taskStartedAt: T + 5_000, responseItemAt: T + 5_372, taskCompleteAt: T + 35_251 });
                break;
            case 'predispatch-native-start-overlapping-ack':
                // Round-2 counterexample (rc15-provider-predispatch-native-start): prior native turn started
                // BEFORE current dispatch accepted/injected, while its same-digest response_item and task_complete
                // overlap the new ACK (prior start=T-1000, dispatch=T-500, response_item=ACK=T+372, complete=T+35251).
                attemptAcceptedAt = T - 500;
                records = realOrderRecords({ turnId: 'prior-turn', prompt: INPUT, taskStartedAt: T - 1_000, responseItemAt: T + 372, taskCompleteAt: T + 35_251 });
                break;
            case 'untagged-user-message-event-only':
                // Round-2 counterexample (rc15-untagged-input-proves-terminal): pre-ACK task_started with ONLY
                // an untagged event_msg user_message (no turn-tagged response_item) and task_complete.
                records = [
                    { type: 'event_msg', timestamp: T, payload: { type: 'task_started', turn_id: 'event-only-turn' } },
                    { type: 'event_msg', timestamp: T + 372, payload: { type: 'user_message', message: INPUT } },
                    { type: 'event_msg', timestamp: T + 35_251, payload: { type: 'task_complete', turn_id: 'event-only-turn', last_agent_message: BODY } },
                ];
                break;
            case 'different-submission-message-id-same-assignment':
                // Round-2 counterexample (rc15-dispatch-ack-source-unverified): same session, same active
                // task/attempt/generation, but ACK came from a manual/steering submission rather than dispatch.
                ackMessageId = 'msg-manual-steering-other';
                records = realOrderRecords();
                break;
            case 'missing-ack-owner-stamp-provider':
                clearAckOwner = true;
                records = realOrderRecords();
                break;
            case 'different-generation':
                records = realOrderRecords();
                attemptGeneration = 1;
                instanceGeneration = 0;
                break;
            case 'stale-superseded-marker':
                records = realOrderRecords({
                    extraAfterComplete: [{ type: 'event_msg', timestamp: T + 36_000, payload: { type: 'task_started', turn_id: 'rc15-turn-2' } }],
                });
                break;
            case 'replayed-onto-new-attempt':
                records = realOrderRecords({ taskStartedAt: T - 10_000, responseItemAt: T - 9_628, taskCompleteAt: T - 5_000 });
                attemptAcceptedAt = T - 1_000;
                break;
            case 'cross-session-marker':
                records = realOrderRecords();
                rolloutSid = RC15_FOREIGN_SID;
                instanceSid = RC15_NATIVE_SID;
                break;
            case 'unbound-marker-no-ack':
                records = realOrderRecords();
                skipAck = true;
                break;
            case 'late-feedback-after-foreign-input':
                records = realOrderRecords({
                    extraBeforeInput: [{ type: 'response_item', timestamp: T + 150, payload: { type: 'message', role: 'user',
                        content: [{ type: 'input_text', text: 'Original turn prompt' }],
                        internal_chat_message_metadata_passthrough: { turn_id: 'rc15-turn-1' } } }],
                });
                break;
            case 'late-feedback-after-assistant-activity':
                records = realOrderRecords({
                    extraBeforeInput: [{ type: 'response_item', timestamp: T + 150, payload: { type: 'message', role: 'assistant',
                        content: [{ type: 'output_text', text: 'Working on earlier step' }] } }],
                });
                break;
            case 'late-feedback-after-bound-input':
                records = realOrderRecords({
                    extraAfterInput: [{ type: 'response_item', timestamp: T + 1_000, payload: { type: 'message', role: 'user',
                        content: [{ type: 'input_text', text: 'Late user steering feedback' }],
                        internal_chat_message_metadata_passthrough: { turn_id: 'rc15-turn-1' } } }],
                });
                break;
            case 'pty-idle-only-no-terminal-marker':
                records = [
                    { type: 'event_msg', timestamp: T, payload: { type: 'task_started', turn_id: 'rc15-turn-1' } },
                    { type: 'response_item', timestamp: T + 372, payload: { type: 'message', role: 'user',
                        content: [{ type: 'input_text', text: INPUT }],
                        internal_chat_message_metadata_passthrough: { turn_id: 'rc15-turn-1' } } },
                    { type: 'response_item', timestamp: T + 35_000, payload: { type: 'message', role: 'assistant', phase: 'final_answer',
                        content: [{ type: 'output_text', text: BODY }] } },
                ];
                break;
        }

        const rollout = writeRealCodexRollout(records, rolloutSid);
        const builtin = readSession(rollout.file, undefined, skipAck ? undefined : inputDigest)!;
        const spec = executeNativeHistory(rollout.sourceCfg as any, {
            agentType: 'codex-cli', historySessionId: rolloutSid, workspace: rollout.workspace,
            ...(skipAck ? {} : { acknowledgedInputDigest: inputDigest }),
        })!;

        // Surface 1: Provider bound selector must reject across both readers.
        for (const parsed of [builtin, spec]) {
            const host = Object.assign(Object.create(CliProviderInstance.prototype), {
                type: 'codex-cli', instanceId: 'worker-1', providerSessionId: instanceSid, workingDir: rollout.workspace,
                generatingStartedAt: CONSUMED_AT, lastAcknowledgedUserInputAt: 0, lastAcknowledgedInputDigest: undefined,
                meshTaskInjectedAt: attemptAcceptedAt,
                adapter: { getScriptParsedStatus: () => ({ title: 'RC15' }) },
                runtimeMessages: [], recentUserInputAcks: new Map(), historyWriter: { appendNewMessages() {} },
                completingTurnTaskId: () => 'task-rc15',
                currentAttemptRef: () => ({ attemptId: 'mesh-rc15', generation: instanceGeneration }),
                currentDispatchMessageId: () => dispatchMessageId,
                lastNativeTurnTerminalMarkers: parsed.turnTerminalMarkers ?? [],
            });
            if (!skipAck) {
                vi.setSystemTime(attemptAcceptedAt);
                const input = nativeInputRig(host, initialSendStatus, ackAt);
                expect(await input.submit(ackMessageId)).toMatchObject({
                    kind: initialSendStatus === 'idle' ? 'delivered' : 'queued',
                });
                if (initialSendStatus !== 'idle') {
                    expect(input.writes).toEqual([]);
                    expect(host.lastAcknowledgedInputMessageId).toBe(ackMessageId);
                }
                if (scenario === 'foreign-pty-input-after-dispatch') input.foreignWrite();
                if (clearAckOwner) host.lastAcknowledgedTurnOwner = undefined;
            }
            if (attemptGeneration !== instanceGeneration) {
                host.currentAttemptRef = () => ({ attemptId: 'mesh-rc15', generation: attemptGeneration });
            }
            vi.setSystemTime(T + 60_000);
            const pending: any = { turnStartedAt: CONSUMED_AT, taskId: 'task-rc15' };
            captureCompletionIdentity(host, pending);
            expect(boundCompletionMarker(host, pending)).toBeNull();
        }

        // Surface 2: Daemon owner probe must NOT admit or leave generating.
        const db = new Database(':memory:'); ensureTurnLedgerSchema(db); resources.push(() => db.close());
        const ledger = createTurnLedger({ db, selfDaemonId: 'host', autoFlush: false, now: () => Date.now(), publisher: fakePublisher(),
            ports: { cancelDispatch: request => ({ ...request, success: true, quiescent: true, incarnation: 'rc15-fixture' }) } });
        const attemptId = `mesh-${scenario}`;
        const dispatchRef = { attemptId, generation: 0 };
        ledger.observe({ eventId: `disp-${scenario}`, kind: 'dispatch_accepted', source: 'dispatch', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: dispatchRef, taskId: 'task-rc15', at: attemptAcceptedAt, scope: 'mesh_queue', meshId: 'mesh-1',
            messageId: dispatchMessageId, nodeId: 'node-1', providerType: 'codex-cli', coordinator: { daemonId: 'host', coordinatorRunId: 'run' } });
        if (attemptGeneration === 1) {
            // Reclaim to generation 1 so attempt.generation !== instance's g0 ACK.
            ledger.observe({ eventId: `reclaim-${scenario}`, kind: 'dispatch_failed', source: 'dispatch', observedBy: 'host',
                sessionId: 'worker-1', attemptRef: dispatchRef, at: attemptAcceptedAt + 100, workerAbsent: true, reason: 'worker_absent' });
            await ledger.resumeStoppingWriters();
            expect(ledger.getAttempt(attemptId)).toMatchObject({ state: 'accepted', generation: 1 });
            ledger.observe({ eventId: `reaccept-${scenario}`, kind: 'dispatch_accepted', source: 'dispatch', observedBy: 'host',
                sessionId: 'worker-1', attemptRef: { attemptId, generation: 1 }, taskId: 'task-rc15', at: attemptAcceptedAt + 200, scope: 'mesh_queue', meshId: 'mesh-1',
                messageId: 'task:task-rc15:n1', nodeId: 'node-1', providerType: 'codex-cli', coordinator: { daemonId: 'host', coordinatorRunId: 'run' } });
        }
        const liveRef = { attemptId, generation: attemptGeneration };
        expect(ledger.observe({ eventId: `del-${scenario}`, kind: 'delivered', source: 'input_service', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: liveRef, at: T + 372, messageId: dispatchMessageId, outcome: 'delivered', via: 'local' }).rule).toBe('R2');
        expect(ledger.observe({ eventId: `cons-${scenario}`, kind: 'turn_started', source: 'fsm_edge', observedBy: 'host',
            sessionId: 'worker-1', attemptRef: liveRef, at: CONSUMED_AT, retro: false }).rule).toBe('R4');

        const probeInstance = Object.create(CliProviderInstance.prototype) as any;
        Object.assign(probeInstance, {
            type: 'codex-cli', instanceId: 'worker-1', providerSessionId: instanceSid,
            settings: { meshActiveTaskId: 'task-rc15', meshActiveDispatchNonce: 0, meshActiveAttemptId: attemptId, meshActiveAttemptGeneration: instanceGeneration },
            meshTaskInjectedAt: attemptAcceptedAt, workingDir: rollout.workspace, runtimeMessages: [], recentUserInputAcks: new Map(),
            historyWriter: { appendNewMessages() {} }, adapter: { getStatus: () => ({ status: 'idle', lastOutputAt: T + 35_251 }) },
            getState: () => ({ status: 'idle' }),
            completingTurnTaskId: () => 'task-rc15',
            currentAttemptRef: () => ({ attemptId, generation: instanceGeneration }),
        });
        if (!skipAck) {
            vi.setSystemTime(attemptAcceptedAt);
            const input = nativeInputRig(probeInstance, initialSendStatus, ackAt);
            expect(await input.submit(ackMessageId)).toMatchObject({
                kind: initialSendStatus === 'idle' ? 'delivered' : 'queued',
            });
            if (initialSendStatus !== 'idle') {
                expect(input.writes).toEqual([]);
                expect(probeInstance.lastAcknowledgedInputMessageId).toBe(ackMessageId);
            }
            if (scenario === 'foreign-pty-input-after-dispatch') input.foreignWrite();
            if (clearAckOwner) probeInstance.lastAcknowledgedTurnOwner = undefined;
        }
        vi.setSystemTime(T + 60_000);

        const reader = realReadChatAndProbe({
            workspace: rollout.workspace, sourceCfg: rollout.sourceCfg, instance: probeInstance,
            sessionId: 'worker-1', nativeSid: rolloutSid,
        });
        const attempt = ledger.getAttempt(attemptId)!;
        const read = await reader.read(attempt, { kind: 'local' }, []);
        expect(read.transcript?.nativeMarker).toBeUndefined();
        for (const evItem of probeEvidence(attempt, read, { nowMs: Date.now(), observedBy: 'host', policy: DEFAULT_TURN_POLICY })) {
            ledger.observe(evItem);
        }
        const after = ledger.getAttempt(attemptId)!;
        expect(after.state).toBe('generating');
        expect(after.terminal).toBeNull();
    });

    it('rejects markers with inconsistent timestamp order (inputAt < startedAt) even on bound selection', () => {
        const inputDigest = digest(INPUT);
        const reversed = {
            nativeSessionId: RC15_NATIVE_SID,
            turnId: 'reversed-turn',
            previousStartedAt: 0,
            startedAt: T + 50,
            inputAt: T,
            inputDigest,
            inputSource: 'response_item' as const,
            receivedAt: T + 500,
            outcome: 'completed' as const,
            summary: BODY,
        };
        expect(selectTurnTerminalMarker([reversed], T + 100, {
            sessionId: 'worker-1',
            nativeSessionId: RC15_NATIVE_SID,
            turnStartedAt: T + 100,
            inputAt: T,
            inputDigest,
            inputMessageId: 'task:task-rc15:n0',
            submittedAt: T - 100,
            attemptRef: { attemptId: 'mesh-rc15', generation: 0 },
        })).toBeNull();
    });
});
