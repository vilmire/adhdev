// Read-only stage evidence is separate from source write ownership, including exact gitlinks.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { tmpdir } from 'node:os';

const testTmpDir = path.join(fs.realpathSync.native(tmpdir()), `adhdev-review-recovery-${randomUUID().slice(0, 8)}`);
const testConfigDir = path.join(testTmpDir, '.adhdev');
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => { if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true }); return testConfigDir; },
    loadConfig: () => ({ machineId: 'test-machine' } as any),
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));
const meshConfigMocks = vi.hoisted(() => ({ getMesh: vi.fn(), getMeshByRepo: vi.fn(), listMeshes: vi.fn(() => [] as any[]) }));
vi.mock('../../src/config/mesh-config.js', () => ({ getMesh: meshConfigMocks.getMesh, getMeshByRepo: meshConfigMocks.getMeshByRepo, listMeshes: meshConfigMocks.listMeshes }));
vi.mock('../../src/config/mesh-config-routing.js', async (importOriginal) => ({ ...(await importOriginal<any>()), getDifficultyBrains: vi.fn(() => undefined) }));

import { __clearMeshQueueForTests, __resetMeshRuntimeStoreForTests, enqueueTask } from '../../src/mesh/mesh-work-queue.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { bindMeshNoticeRuntime } from '../../src/mesh/turn-ledger/deliver.js';
import { initialStageState } from '../../src/mesh/stage-state.js';
import { recoverPendingStageReview, decodeStageReviewRecovery, type StageReviewRecoveryRequest } from '../../src/mesh/stage-review-recovery.js';
import { reviewRoutingRefusal } from '../../src/mesh/mesh-task-routing-contract.js';
import { meshQueueHandlers } from '../../src/commands/med-family/mesh-queue.js';
import { createProductionStagePorts, installStagePipeline, setStageArtifactRegistrar } from '../../src/mesh/stage-ports-default.js';
import { advanceSeededAttempt, seedMeshAttempt } from '../helpers/turn-attempt-seed.js';
import { beginTaskDispatchInFlight, __resetTaskDispatchInFlightForTests } from '../../src/mesh/mesh-task-inflight.js';
import type { StageRuntimePorts } from '../../src/mesh/stage-ports.js';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import { attestLocalOwnership } from '../../src/mesh/mesh-physical-ownership.js';
import { attestStageReviewInput, currentStageReviewScope, stageReviewArtifactGrants } from '../../src/mesh/stage-review-input.js';
import { artifactHandlers } from '../../src/commands/med-family/artifacts.js';
import { mintWorkerTaskToken } from '../../src/mesh/worker-mcp-isolation.js';
import { createDaemonHostRuntime } from '../../src/boot/host-runtime.js';
import { SessionOutputFanout } from '../../src/boot/session-output-fanout.js';
import { DaemonCommandRouter } from '../../src/commands/router.js';
import { createSessionLifecycleBus } from '../../src/sessions/lifecycle-bus.js';
import { meshTaskStageDecide } from '../../../mcp-server/src/tools/mesh-tools-queue-manage.js';
import { applyTaskTerminalInTxn, commitTaskTerminal } from '../../src/mesh/mesh-task-terminal.js';
import { acceptWorkerCompletionReport, acceptWorkerCompletionReportForIdentity } from '../../src/mesh/worker-report.js';
import { createMeshRuntimeTurnLedger } from '../../src/mesh/turn-ledger/runtime-ledger.js';
import { setActiveTurnLedger } from '../../src/mesh/turn-ledger/active-ledger.js';
import { registerStageDiff, stageDiffScope, stageDiffSources } from '../../src/mesh/stage-diff-stream.js';
import { createStageSourceGeneratedGit } from '../../src/mesh/stage-source-generated-git.js';
import { stageVendorReplayInputs } from '../../src/mesh/stage-vendor-replay.js';
import { previewStageSourceGenerated } from '../../src/mesh/stage-source-generated-provider.js';
import { confirmSessionStop, markSessionStopSent, reserveSessionStop } from '../../src/mesh/mesh-session-stop-fence.js';
const dirs: string[] = [];
let currentMesh: string | undefined;
afterEach(() => {
    if (currentMesh) __clearMeshQueueForTests(currentMesh);
    currentMesh = undefined; __resetTaskDispatchInFlightForTests();
    vi.unstubAllEnvs();
    meshConfigMocks.getMesh.mockReset(); meshConfigMocks.listMeshes.mockReturnValue([]);
    bindMeshNoticeRuntime(null);
    __resetMeshRuntimeStoreForTests();
    dirs.splice(0).forEach(d => fs.rmSync(d, { recursive: true, force: true }));
    try { fs.rmSync(testTmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function recoveryIngress() {
    const bus = createSessionLifecycleBus();
    const deps = { statusInstanceId: 'test-machine', bus, commandHandler: { ctx: {} } };
    const router = new DaemonCommandRouter(deps as unknown as ConstructorParameters<typeof DaemonCommandRouter>[0]);
    const components = { ...deps, router, outputFanout: new SessionOutputFanout() };
    const onCommandExecuted = vi.fn();
    const host = createDaemonHostRuntime({ components, bus } as unknown as Parameters<typeof createDaemonHostRuntime>[0], {
        kind: 'standalone', instanceId: () => deps.statusInstanceId, version: 'test',
        topicSink: { send: () => true, isDeliverable: () => true, isAlive: () => true },
        broadcastSessionOutput() {}, sendStatusEvent() {}, onMeshState() {}, onCommandExecuted,
    });
    const call = async (request: StageReviewRecoveryRequest, transportFields: Record<string, unknown> = {}) => {
        const command = vi.fn(async (name: string, args: Record<string, unknown>) =>
            host.execute(name, { ...args, ...transportFields }, 'ipc'));
        const ctx = { mesh: { id: request.meshId }, transport: { command } } as Parameters<typeof meshTaskStageDecide>[0];
        const result = JSON.parse(await meshTaskStageDecide(ctx, {
            task_id: request.parentTaskId, action: 'rereview', recovery: {
                v: request.v,
                ...(request.v === 1 ? { review_task_id: request.reviewTaskId, expected_review_revision: request.expectedReviewRevision } : {}),
                expected_parent_revision: request.expectedParentRevision,
                expected_stage_head_sha: request.expectedStageHeadSha, expected_head_sha: request.expectedHeadSha,
                expected_workspace: request.expectedWorkspace, owner_option_id: request.ownerOptionId,
                ...(request.ownerDecisionId === undefined ? {} : { owner_decision_id: request.ownerDecisionId, owner_answer_revision: request.ownerAnswerRevision }),
                difficulty: request.difficulty, reviewer_provider: request.reviewerProvider,
                ...(request.continuationTaskId === undefined ? {} : { continuation_task_id: request.continuationTaskId }),
                input_artifact_ids: request.inputArtifactIds, dry_run: request.dryRun,
                ...(request.expectedFingerprint === undefined ? {} : { expected_fingerprint: request.expectedFingerprint }),
                ...(request.expectedArtifactDigest === undefined ? {} : { expected_artifact_digest: request.expectedArtifactDigest }),
            },
        }));
        expect(command).toHaveBeenCalledExactlyOnceWith('stage_recover_mesh_review', request);
        expect(decodeStageReviewRecovery(command.mock.calls[0][1])).toEqual(request);
        return result;
    };
    const decide = async (request: StageReviewRecoveryRequest, action: 'revise_once' | 'rereview', ownerDecisionId?: string) => JSON.parse(await meshTaskStageDecide({
        mesh: { id: request.meshId }, transport: { command: (name: string, args: Record<string, unknown>) => host.execute(name, args, 'ipc') },
    } as Parameters<typeof meshTaskStageDecide>[0], { task_id: request.parentTaskId, action, owner_decision_id: ownerDecisionId }));
    return { call, decide, onCommandExecuted, stop: () => host.stop() };
}

function setup() {
    const ws = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'review-recovery-')); dirs.push(ws);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: ws, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim();
    git('init', '-q'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
    const head = git('rev-parse', 'HEAD'); currentMesh = `mesh_recover_${randomUUID()}`;
    bindMeshNoticeRuntime({ notify: () => ({ eventId: 'x', queued: true }), retract: () => 0 } as any);
    meshConfigMocks.getMesh.mockReturnValue({ id: currentMesh, repoIdentity: 'fixture/repo', meshHost: { role: 'host', hostDaemonId: 'test-machine' }, nodes: [{ id: 'node_a', daemonId: 'test-machine', workspace: ws }] });
    const store = MeshRuntimeStore.getInstance();
    const p0 = enqueueTask(currentMesh, 'implement', { taskMode: 'code_change', difficulty: 'difficult', review: true, missionId: 'mission', ownedPaths: ['oss'] });
    const c0 = enqueueTask(currentMesh, 'review', { difficulty: 'difficult', missionId: 'mission', inputArtifactIds: ['art_report'], inheritArtifacts: false, stageChild: { parentTaskId: p0.id, round: 1, review: { sourceTaskId: p0.id, independence: 'different_provider' } } });
    const state = initialStageState(new Date().toISOString());
    Object.assign(state, { phase: 'awaiting_review', round: 1, baseSha: head, stageHeads: [{ round: 1, rootSha: head }], reviewTaskIds: [c0.id], workerArtifactIds: ['art_report'], reviewFingerprint: 'old-fingerprint', selfCheck: 'passed' });
    store.updateQueueEntry({ ...p0, status: 'assigned', assignedNodeId: 'node_a', assignedSessionId: 'implementer', assignedProviderType: 'codex-cli', stageState: state });
    const parent = () => store.findQueueEntryById(currentMesh!, p0.id)!;
    const child = () => store.findQueueEntryById(currentMesh!, c0.id)!;
    const decision = { question: 'Allow this review only at medium?', options: [{ id: 'a', label: 'This review only: medium' }], answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: new Date().toISOString() }, answerRevision: 1 } as any;
    store.missionItems().insertItem({ id: 'approval', meshId: currentMesh, missionId: 'mission', kind: 'decision', state: 'answered', text: 'Task-specific approval', refs: [{ kind: 'task', value: c0.id }], decision });
    let n = 0;
    const register = (id: string, taskId: string, content: string, role = 'worker') => {
        fs.writeFileSync(path.join(ws, `${id}.md`), content);
        store.db.prepare(`INSERT INTO session_artifacts (artifact_id,session_id,task_id,mesh_id,producer_role,workspace_root,rel_path,kind,mime,title,size_bytes,sha256,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, role === 'pipeline' ? `stage:${taskId}` : 'implementer', taskId, currentMesh, role, ws, `${id}.md`, 'markdown', 'text/markdown', 'Evidence', Buffer.byteLength(content), createHash('sha256').update(content).digest('hex'), 1, 1);
        return id;
    };
    register('art_report', p0.id, 'existing report');
    const fp = { value: 'fresh-fingerprint' as string | null };
    const ports = { git: { diff: async () => 'continuation diff', fingerprint: async () => fp.value }, artifacts: { register: (i: any) => ({ ok: true as const, artifactId: register(`art_diff_${++n}`, i.taskId, i.content, 'pipeline') }) } } as Pick<StageRuntimePorts, 'git' | 'artifacts'>;
    const host = { actor: 'test-machine', repoIdentity: 'fixture/repo', machineId: 'test-machine', nodeId: 'node_a', workspace: ws };
    const request = (): StageReviewRecoveryRequest => ({ v: 1, meshId: currentMesh!, parentTaskId: p0.id, reviewTaskId: c0.id, expectedParentRevision: parent().revision ?? 0, expectedReviewRevision: child().revision ?? 0, expectedStageHeadSha: head, expectedHeadSha: head, expectedWorkspace: fs.realpathSync.native(ws), ownerDecisionId: 'approval', ownerAnswerRevision: 1, ownerOptionId: 'a', difficulty: 'medium', reviewerProvider: 'antigravity-cli', inputArtifactIds: [], dryRun: true });
    const apply = async (r = request()) => {
        const preview = await recoverPendingStageReview(r, host, ports);
        return recoverPendingStageReview({ ...r, dryRun: false, expectedFingerprint: 'fresh-fingerprint', expectedArtifactDigest: preview.artifactDigest }, host, ports);
    };
    const snapshot = () => JSON.stringify([parent(), child()]);
    return { ws, git, head, store, parent, child, decision, register, fp, ports, host, request, apply, snapshot };
}

describe('owner/CAS pending review recovery', () => {
    it('matches normalized source node identity and refuses missing or foreign assignments without writes', async () => {
        const h = setup(); const original = h.parent();
        for (const assignedNodeId of [undefined, '', 'node_foreign']) {
            h.store.updateQueueEntry({ ...original, assignedNodeId });
            const before = h.snapshot();
            await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('review_source_node_mismatch');
            expect(h.snapshot()).toBe(before);
        }
        h.store.updateQueueEntry(original);
        await expect(recoverPendingStageReview(h.request(), { ...h.host, nodeId: ' node_a ' }, h.ports)).resolves.toMatchObject({ dryRun: true });
    });
    it('dry-run is read-only; apply preserves ids/round/claim/history and changes task-scoped difficulty/grants only', async () => {
        const h = setup(); const before = h.snapshot(); const p = h.parent(); const c = h.child();
        expect(await recoverPendingStageReview(h.request(), h.host, h.ports)).toMatchObject({ fingerprint: 'fresh-fingerprint', dryRun: true, reviewRevision: 0 });
        expect(h.snapshot()).toBe(before);
        await h.apply();
        expect(h.parent()).toMatchObject({ id: p.id, status: 'assigned', assignedSessionId: p.assignedSessionId, assignedNodeId: p.assignedNodeId, difficulty: 'difficult' });
        expect(h.child()).toMatchObject({ id: c.id, status: 'pending', stageRound: 1, parentTaskId: p.id, difficulty: 'medium', targetNodeId: 'node_a', review: c.review });
        expect(h.parent().stageState!.reviewTaskIds).toEqual([c.id]);
        expect(h.parent().stageState!.reviewFingerprint).toBe('fresh-fingerprint');
        expect(h.parent().stageReviewRecoveries![0]).toMatchObject({ ownerDecisionId: 'approval', previousFingerprint: 'old-fingerprint', previousChild: { difficulty: 'difficult' } });
        expect(reviewRoutingRefusal(h.child(), h.parent(), 'antigravity-cli', { workspace: h.ws, machineId: 'test-machine' }, [h.parent()])).toBeUndefined();
        await expect(h.apply({ ...h.request(), expectedParentRevision: p.revision ?? 0, expectedReviewRevision: c.revision ?? 0 })).rejects.toThrow('stale_review_recovery_cas');
    });
    it('refuses non-owner answers, wrong task/mission/revision and ambiguous approval scope', async () => {
        const h = setup();
        for (const patch of [{ decision: { ...h.decision, answer: { ...h.decision.answer, by: 'coordinator' } } }, { decision: { ...h.decision, answer: { ...h.decision.answer, via: 'assistant' } } }, { decision: { ...h.decision, answerRevision: 2 } }, { decision: { ...h.decision, answer: { ...h.decision.answer, optionId: 'b' } } }, { refs: [{ kind: 'task', value: 'another' }] }, { refs: [{ kind: 'task', value: h.child().id }, { kind: 'task', value: 'another' }] }, { missionId: 'other' }]) {
            h.store.missionItems().updateItem(h.request().meshId, 'approval', { missionId: 'mission', refs: [{ kind: 'task', value: h.child().id }], decision: h.decision, ...patch } as any);
            await expect(h.apply()).rejects.toThrow('owner_authorization_required');
        }
        expect(h.child().difficulty).toBe('difficult');
    });
    it('refuses started/reserved/consumed reviewers and active source attempts', async () => {
        const h = setup(); const original = h.child();
        for (const patch of [{ assignedSessionId: 'reviewer' }, { attemptId: 'attempt' }, { autoLaunch: { status: 'started' } }, { dispatchTimestamp: 'now' }]) {
            h.store.updateQueueEntry({ ...original, ...patch } as any); await expect(h.apply()).rejects.toThrow('review_already_started');
        }
        h.store.updateQueueEntry(original); beginTaskDispatchInFlight(h.request().meshId, h.parent().id);
        await expect(h.apply()).rejects.toThrow('review_source_attempt_active'); __resetTaskDispatchInFlightForTests();
        seedMeshAttempt({ meshId: h.request().meshId, taskId: h.child().id, sessionId: 'reviewer', attemptId: 'old-consumed', attemptNo: 0, stage: 'completed' });
        await expect(h.apply()).rejects.toThrow('review_already_started');
    });
    it('refuses wrong cwd, changed head, unauthorized/hash-invalid artifacts, changed fingerprint and conflicting writer', async () => {
        const h = setup(); const before = h.snapshot();
        await expect(h.apply({ ...h.request(), expectedWorkspace: path.dirname(h.ws) })).rejects.toThrow('workspace_mismatch');
        await expect(h.apply({ ...h.request(), inputArtifactIds: ['missing'] })).rejects.toThrow('artifact_unauthorized');
        h.store.db.prepare('UPDATE session_artifacts SET mesh_id = ? WHERE artifact_id = ?').run('foreign', 'art_report');
        await expect(h.apply()).rejects.toThrow('artifact_unauthorized');
        h.store.db.prepare('UPDATE session_artifacts SET mesh_id = ? WHERE artifact_id = ?').run(h.request().meshId, 'art_report');
        fs.writeFileSync(path.join(h.ws, 'art_report.md'), 'tampered'); await expect(h.apply()).rejects.toThrow('artifact_hash');
        fs.writeFileSync(path.join(h.ws, 'art_report.md'), 'existing report');
        h.fp.value = 'changed'; await expect(h.apply()).rejects.toThrow('fingerprint_changed'); h.fp.value = 'fresh-fingerprint';
        h.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'changed');
        await expect(h.apply()).rejects.toThrow('head_changed'); expect(h.snapshot()).toBe(before);
    });
    it('refuses competing writer and CAS/owner-answer races without partially repairing rows', async () => {
        const h = setup(); const request = h.request();
        h.ports.git.fingerprint = async () => { const c = h.child(); c.message = 'concurrent'; h.store.updateQueueEntry(c); return 'fresh-fingerprint'; };
        await expect(h.apply(request)).rejects.toThrow('stale_review_recovery_cas');
        expect(h.child().difficulty).toBe('difficult'); expect(h.parent().stageReviewRecoveries).toBeUndefined();
        h.ports.git.fingerprint = async () => 'fresh-fingerprint';
        const writer = enqueueTask(h.request().meshId, 'writer', { taskMode: 'code_change', difficulty: 'medium' });
        h.store.updateQueueEntry({ ...writer, status: 'assigned', assignedNodeId: 'node_a' });
        await expect(h.apply()).rejects.toThrow('review_input_busy');
    });
    it('refuses owner-answer changes during preflight without writing queue rows', async () => {
        const h = setup(); const before = h.snapshot();
        h.ports.git.fingerprint = async () => {
            h.store.missionItems().updateItem(h.request().meshId, 'approval', { state: 'open' });
            return 'fresh-fingerprint';
        };
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('owner_authorization_required');
        expect(h.snapshot()).toBe(before);
    });
    it('refuses races during artifact registration and fingerprint changes after dry-run', async () => {
        const h = setup(); const before = h.snapshot(); const register = h.ports.artifacts.register;
        h.ports.artifacts.register = input => { const id = register(input); h.fp.value = 'changed-during-artifact-io'; return id; };
        await expect(h.apply()).rejects.toThrow('fingerprint_changed');
        expect(h.snapshot()).toBe(before); expect(h.parent().stageReviewRecoveries).toBeUndefined();
    });
    it('binds artifact hashes and provenance across dry-run/apply even when source fingerprint stays unchanged', async () => {
        const h = setup(); const r = h.request(); const before = h.snapshot();
        const preview = await recoverPendingStageReview(r, h.host, h.ports);
        fs.writeFileSync(path.join(h.ws, 'art_report.md'), 'changed evidence');
        h.store.db.prepare('UPDATE session_artifacts SET sha256 = ?, size_bytes = ? WHERE artifact_id = ?')
            .run(createHash('sha256').update('changed evidence').digest('hex'), Buffer.byteLength('changed evidence'), 'art_report');
        await expect(recoverPendingStageReview({ ...r, dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest }, h.host, h.ports)).rejects.toThrow('artifact_digest_changed');
        expect(h.snapshot()).toBe(before);
    });
    it('verifies generated diff hash rather than trusting a registrar receipt', async () => {
        const h = setup(); const before = h.snapshot(); const register = h.ports.artifacts.register;
        h.ports.artifacts.register = input => register({ ...input, content: 'wrong diff bytes' });
        await expect(h.apply()).rejects.toThrow('diff_hash_mismatch'); expect(h.snapshot()).toBe(before);
    });
    it('rebinds only a completed same-session continuation, preserving old head and self-check history', async () => {
        const h = setup(); const continuation = enqueueTask(h.request().meshId, 'continuation', { taskMode: 'code_change', difficulty: 'difficult', missionId: 'mission' });
        h.store.updateQueueEntry({ ...continuation, status: 'completed', assignedSessionId: 'implementer', assignedNodeId: 'node_a' }); h.register('art_continuation', continuation.id, 'new tests');
        h.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'continuation');
        const next = h.git('rev-parse', 'HEAD');
        await h.apply({ ...h.request(), expectedHeadSha: next, continuationTaskId: continuation.id, inputArtifactIds: ['art_continuation'] });
        expect(h.parent().stageState!.stageHeads.map(x => x.rootSha)).toEqual([h.head, next]);
        expect(h.parent().stageState!.round).toBe(1); expect(h.parent().stageState!.selfCheck).toBe('unavailable'); expect(h.child().inputArtifactIds).toContain('art_continuation');
    });
    it('registered owner command runs isolated v1 dry-run/apply through the runtime', async () => {
        const h = setup();
        const handle = installStagePipeline({ statusInstanceId: 'test-machine' } as any, h.ports as StageRuntimePorts);
        const ingress = recoveryIngress();
        try {
            const preview = await ingress.call(h.request());
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, dryRun: true });
            expect(await ingress.call({ ...h.request(), dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest })).toMatchObject({ success: true, dryRun: false });
            expect(h.child().difficulty).toBe('medium');
        } finally { ingress.stop(); handle.dispose(); }
    });
    it('rejects context spoofing, unknown versions, force and arbitrary difficulty', () => {
        const h = setup();
        for (const patch of [{ v: 2 }, { v: 3 }, { difficulty: 'easy' }, { force: true }, { machineId: 'spoof' }, { ownershipScope: {} }, { expectedParentRevision: -1 }]) expect(() => decodeStageReviewRecovery({ ...h.request(), ...patch })).toThrow('invalid_stage_review_recovery');
    });
});

function setupTerminalBlocked() {
    const ws = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'review-terminal-resume-')); dirs.push(ws);
    const subOrigin = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'review-terminal-sub-')); dirs.push(subOrigin);
    const gitAt = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, windowsHide: true, encoding: 'utf8', stdio: 'pipe' }).trim();
    gitAt(subOrigin, 'init', '-q');
    fs.writeFileSync(path.join(subOrigin, 'runtime.ts'), 'export const r5 = true;\n');
    gitAt(subOrigin, 'add', '.');
    gitAt(subOrigin, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'oss r5');
    const ossSha = gitAt(subOrigin, 'rev-parse', 'HEAD');
    const git = (...args: string[]) => gitAt(ws, ...args);
    git('init', '-q');
    git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subOrigin, 'oss');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'old stage head');
    const oldHead = git('rev-parse', 'HEAD');
    fs.writeFileSync(path.join(ws, 'vendor.js'), '// vendor r5\n');
    git('add', 'vendor.js');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'integrate R5 history recovery and vendor bundle');
    const currentHead = git('rev-parse', 'HEAD');
    expect(gitAt(path.join(ws, 'oss'), 'rev-parse', 'HEAD')).toBe(ossSha);

    currentMesh = `mesh_terminal_recover_${randomUUID()}`;
    bindMeshNoticeRuntime({ notify: () => ({ eventId: 'x', queued: true }), retract: () => 0 } as any);
    meshConfigMocks.getMesh.mockReturnValue({
        id: currentMesh, repoIdentity: 'fixture/repo',
        meshHost: { role: 'host', hostDaemonId: 'test-machine' },
        nodes: [
            { id: 'node_11111111111111111111111111111111', daemonId: 'test-machine', workspace: ws },
            { id: 'node_22222222222222222222222222222222', daemonId: 'test-machine', workspace: path.join(ws, 'other') },
        ],
    });
    const store = MeshRuntimeStore.getInstance();
    const p0 = enqueueTask(currentMesh, 'implement #13', {
        id: '00000000-0000-4000-8000-000000000001',
        taskMode: 'code_change', difficulty: 'difficult', review: true, missionId: 'mission_13', ownedPaths: ['oss'],
    });
    const completedChildIds = [
        '00000000-0000-4000-8000-000000000011',
        '00000000-0000-4000-8000-000000000012',
        '00000000-0000-4000-8000-000000000013',
        '00000000-0000-4000-8000-000000000014',
        '00000000-0000-4000-8000-000000000015',
    ];
    for (let i = 0; i < completedChildIds.length; i++) {
        const c = enqueueTask(currentMesh, `review round ${i + 1}`, {
            id: completedChildIds[i], difficulty: 'difficult', missionId: 'mission_13',
            inputArtifactIds: ['art_verdict_' + (i + 1)], inheritArtifacts: false,
            stageChild: { parentTaskId: p0.id, round: i + 1, review: { sourceTaskId: p0.id, independence: 'different_provider' } },
        });
        store.updateQueueEntry({
            ...c, status: 'completed',
            assignedNodeId: 'node_11111111111111111111111111111111',
            targetNodeId: 'node_11111111111111111111111111111111',
            assignedProviderType: 'codex-cli',
            assignedSessionId: `reviewer-session-${i + 1}`,
        });
    }
    let n = 0;
    const register = (id: string, taskId: string, content: string, role = 'worker', sessionId = 'fixture-implementer') => {
        fs.writeFileSync(path.join(ws, `${id}.md`), content);
        store.db.prepare(`INSERT INTO session_artifacts (artifact_id,session_id,task_id,mesh_id,producer_role,workspace_root,rel_path,kind,mime,title,size_bytes,sha256,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(id, role === 'pipeline' ? `stage:${taskId}` : sessionId, taskId, currentMesh, role, ws, `${id}.md`, 'markdown', 'text/markdown', 'Evidence', Buffer.byteLength(content), createHash('sha256').update(content).digest('hex'), 1, 1);
        return id;
    };
    for (let i = 1; i <= 5; i++) register(`art_verdict_${i}`, p0.id, `verdict r${i}`, 'pipeline');
    register('art_old_diff', p0.id, 'old diff', 'pipeline');
    register('art_old_self_check', p0.id, 'old failed self-check', 'pipeline');
    register('art_175_pass', p0.id, '175 scoped PASS evidence', 'worker', 'fixture-implementer');

    // Continuation task fbb189f7 ran in its own same-mission session and produced art_cont_fixture
    const continuation = enqueueTask(currentMesh, 'finish root integration', {
        id: '00000000-0000-4000-8000-000000000002',
        taskMode: 'code_change', difficulty: 'medium', missionId: 'mission_13',
    });
    store.updateQueueEntry({
        ...continuation, status: 'completed',
        assignedNodeId: 'node_11111111111111111111111111111111',
        assignedSessionId: 'fixture-continuation',
        assignedProviderType: 'claude-cli',
    });
    register('art_cont_fixture', continuation.id, 'fixture integration receipt', 'worker', 'fixture-continuation');

    // Audit evidence of the parent's implementer attempt in turn_attempts (even after requeueForRevision cleared parent.assigned*)
    seedMeshAttempt({
        meshId: currentMesh, taskId: p0.id, sessionId: 'fixture-implementer',
        nodeId: 'node_11111111111111111111111111111111', providerType: 'claude-cli',
        attemptId: `mesh_queue:${currentMesh}:${p0.id}:0`, attemptNo: 0, stage: 'completed',
    });

    const state = initialStageState(new Date(Date.now() - 5 * 3600_000).toISOString());
    Object.assign(state, {
        phase: 'done', round: 5, released: true, blockedReason: 'stage_pipeline_ceiling',
        baseSha: oldHead,
        stageHeads: [1, 2, 3, 4, 5].map(r => ({ round: r, rootSha: oldHead })),
        reviewTaskIds: [...completedChildIds],
        workerArtifactIds: ['art_175_pass'],
        artifacts: {
            diff: ['art_old_diff'],
            selfCheck: ['art_old_self_check'],
            verdict: ['art_verdict_1', 'art_verdict_2', 'art_verdict_3', 'art_verdict_4', 'art_verdict_5'],
        },
        lastVerdict: 'changes_requested',
        openFindingIds: ['R5-01', 'R5-02'],
        openFindings: [{ id: 'R5-01', severity: 'major', claim: 'c1' }, { id: 'R5-02', severity: 'major', claim: 'c2' }],
        selfCheck: 'failed',
        reviewFingerprint: 'old-r5-fingerprint',
    });
    // Terminal parent, retargeted for recovery with its assignment cleared.
    store.updateQueueEntry({
        ...p0, status: 'blocked',
        targetNodeId: 'node_22222222222222222222222222222222',
        assignedNodeId: undefined, assignedSessionId: undefined, assignedProviderType: undefined,
        hold: { reason: 'node_health_not_launchable', since: '2026-11-21T09:48:26.321Z', blockingTaskIds: [], detail: {} } as any,
        autoLaunch: { status: 'skipped', reason: 'node_health_not_launchable', nodeId: 'node_22222222222222222222222222222222', updatedAt: '2026-11-21T09:48:26.322Z' },
        stageState: state,
    });
    const decision = {
        question: 'Approve terminal-blocked review resume for parent 3e2 at d919/a08d?',
        options: [{ id: 'a', label: 'Approve minimal terminal-blocked review resume' }],
        answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: new Date().toISOString() },
        answerRevision: 1,
    } as any;
    store.missionItems().insertItem({
        id: 'mi_owner_fixture', meshId: currentMesh, missionId: 'mission_13',
        kind: 'decision', state: 'answered', text: 'Owner approval for terminal-blocked review resume',
        refs: [{ kind: 'task', value: p0.id }], decision,
    });
    const fp = { value: 'fp2\nfresh-d919-fingerprint' as string | null };
    const ports = {
        git: { diff: async () => 'r5 continuation diff', fingerprint: async () => fp.value },
        artifacts: { register: (i: any) => ({ ok: true as const, artifactId: register(`art_diff_r6_${++n}`, i.taskId, i.content, 'pipeline') }) },
    } as Pick<StageRuntimePorts, 'git' | 'artifacts'>;
    const host = {
        actor: 'test-machine', repoIdentity: 'fixture/repo', machineId: 'test-machine',
        nodeId: 'node_11111111111111111111111111111111', workspace: ws,
    };
    const parent = () => store.findQueueEntryById(currentMesh!, p0.id)!;
    const children = () => parent().stageState!.reviewTaskIds.map(id => store.findQueueEntryById(currentMesh!, id)!);
    const request = (): StageReviewRecoveryRequest => ({
        v: 2, meshId: currentMesh!, parentTaskId: p0.id,
        expectedParentRevision: parent().revision ?? 0,
        expectedStageHeadSha: oldHead, expectedHeadSha: currentHead,
        expectedWorkspace: fs.realpathSync.native(ws),
        ownerDecisionId: 'mi_owner_fixture', ownerAnswerRevision: 1, ownerOptionId: 'a',
        difficulty: 'medium', reviewerProvider: 'antigravity-cli',
        continuationTaskId: continuation.id,
        inputArtifactIds: ['art_cont_fixture', 'art_175_pass'],
        dryRun: true,
    });
    const apply = async (r = request()) => {
        const preview = await recoverPendingStageReview(r, host, ports);
        return recoverPendingStageReview({
            ...r, dryRun: false,
            expectedFingerprint: preview.fingerprint,
            expectedArtifactDigest: preview.artifactDigest,
        }, host, ports);
    };
    const snapshot = () => JSON.stringify(store.getQueueEntries(currentMesh!));
    return { ws, git, gitAt, oldHead, currentHead, ossSha, store, parent, children, completedChildIds, continuation, decision, register, fp, ports, host, request, apply, snapshot };
}

describe('owner/CAS terminal-blocked review resume (v2)', () => {
    it('resumes terminal blocked review at attested head: dry-run mutates 0, apply preserves 5 completed children/verdicts/heads/self-check, creates 1 round-6 child, and re-apply returns the same child', async () => {
        const h = setupTerminalBlocked();
        const before = h.snapshot();
        const priorChildrenBefore = JSON.stringify(h.completedChildIds.map(id => h.store.findQueueEntryById(h.request().meshId, id)));
        const preview = await recoverPendingStageReview(h.request(), h.host, h.ports);
        expect(preview).toMatchObject({
            success: true, v: 2, dryRun: true, round: 6,
            previousHeadSha: h.oldHead, headSha: h.currentHead,
            fingerprint: 'fp2\nfresh-d919-fingerprint',
            sourceProvenance: {
                nodeId: 'node_11111111111111111111111111111111',
                sessionId: 'fixture-implementer',
                providerType: 'claude-cli',
                via: 'turn_attempt',
            },
            preservedCompletedChildIds: h.completedChildIds,
        });
        expect(h.snapshot()).toBe(before);

        const preRev = h.parent().revision!;
        const applied = await recoverPendingStageReview({
            ...h.request(), dryRun: false,
            expectedFingerprint: preview.fingerprint,
            expectedArtifactDigest: preview.artifactDigest,
        }, h.host, h.ports) as any;
        expect(applied).toMatchObject({
            success: true, v: 2, dryRun: false, round: 6, idempotentReplay: false,
            parentRevision: preRev + 1,
        });
        expect(typeof applied.reviewTaskId).toBe('string');

        // All 5 prior completed children, their verdicts, old stageHeads, and old selfCheck artifacts are preserved unchanged
        expect(JSON.stringify(h.completedChildIds.map(id => h.store.findQueueEntryById(h.request().meshId, id)))).toBe(priorChildrenBefore);
        const p = h.parent();
        expect(p).toMatchObject({
            status: 'assigned',
            assignedNodeId: 'node_11111111111111111111111111111111',
            assignedSessionId: 'fixture-implementer',
            assignedProviderType: 'claude-cli',
            targetNodeId: 'node_11111111111111111111111111111111',
        });
        expect(p.hold).toBeUndefined();
        expect(p.autoLaunch).toBeUndefined();
        expect(p.stageState!.phase).toBe('awaiting_review');
        expect(p.stageState!.released).toBe(false);
        expect(p.stageState!.blockedReason).toBeUndefined();
        expect(p.stageState!.round).toBe(6);
        expect(p.stageState!.selfCheck).toBe('unavailable');
        expect(p.stageState!.artifacts.selfCheck).toEqual(['art_old_self_check']);
        expect(p.stageState!.artifacts.verdict).toEqual(['art_verdict_1', 'art_verdict_2', 'art_verdict_3', 'art_verdict_4', 'art_verdict_5']);
        expect(p.stageState!.stageHeads).toHaveLength(6);
        expect(p.stageState!.stageHeads.slice(0, 5).every(x => x.rootSha === h.oldHead)).toBe(true);
        expect(p.stageState!.stageHeads[5]).toEqual({ round: 6, rootSha: h.currentHead });
        expect(p.stageState!.reviewTaskIds).toEqual([...h.completedChildIds, applied.reviewTaskId]);

        const newChild = h.store.findQueueEntryById(h.request().meshId, applied.reviewTaskId)!;
        expect(newChild).toMatchObject({
            status: 'pending', readonly: true, taskMode: 'validation',
            origin: 'stage', parentTaskId: p.id, stageRole: 'review', stageRound: 6,
            difficulty: 'medium', targetNodeId: 'node_11111111111111111111111111111111',
            review: { sourceTaskId: p.id, independence: 'different_provider' },
            routingPreferences: { nodeIds: ['node_11111111111111111111111111111111'], providers: ['antigravity-cli'] },
        });
        expect(newChild.inputArtifactIds).toContain('art_cont_fixture');
        expect(newChild.inputArtifactIds).toContain('art_175_pass');
        expect(reviewRoutingRefusal(newChild, p, 'antigravity-cli', { workspace: h.ws, machineId: 'test-machine', repoIdentity: 'fixture/repo' }, [p])).toBeUndefined();
        expect(reviewRoutingRefusal(newChild, p, 'claude-cli', { workspace: h.ws, machineId: 'test-machine', repoIdentity: 'fixture/repo' }, [p])).toBe('review_independence_required');

        // Idempotent re-apply (with original expectedParentRevision OR post-apply revision) returns the exact same child without creating another
        const afterFirstApplySnapshot = h.snapshot();
        const replay1 = await recoverPendingStageReview({
            ...h.request(), expectedParentRevision: preRev, dryRun: false,
            expectedFingerprint: preview.fingerprint,
            expectedArtifactDigest: preview.artifactDigest,
        }, h.host, h.ports) as any;
        expect(replay1).toMatchObject({
            success: true, v: 2, dryRun: false, idempotentReplay: true,
            reviewTaskId: applied.reviewTaskId, round: 6,
        });
        expect(h.snapshot()).toBe(afterFirstApplySnapshot);

        const replay2 = await recoverPendingStageReview({
            ...h.request(), expectedParentRevision: p.revision!, dryRun: false,
            expectedFingerprint: preview.fingerprint,
            expectedArtifactDigest: preview.artifactDigest,
        }, h.host, h.ports) as any;
        expect(replay2).toMatchObject({
            success: true, v: 2, dryRun: false, idempotentReplay: true,
            reviewTaskId: applied.reviewTaskId, round: 6,
        });
        expect(h.parent().stageState!.reviewTaskIds).toHaveLength(6);
    });

    it('refuses unknown source provenance without borrowing reviewer child provider or accepting caller anchor strings', async () => {
        const h = setupTerminalBlocked();
        // Reject caller-supplied source anchor strings at decode boundary
        for (const extra of [{ sourceProvider: 'claude-cli' }, { assignedProviderType: 'claude-cli' }, { sourceSessionId: 'fixture-implementer' }, { sourceNodeId: h.host.nodeId }]) {
            expect(() => decodeStageReviewRecovery({ ...h.request(), ...extra } as any)).toThrow('invalid_stage_review_recovery');
        }
        // Remove parent turn_attempts and verify that completed review children (codex-cli) are never used as implementer provenance
        h.store.db.prepare('DELETE FROM turn_attempts WHERE mesh_id = ? AND task_id = ?').run(h.request().meshId, h.parent().id);
        const before = h.snapshot();
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('review_unknown_source_provenance');
        expect(h.snapshot()).toBe(before);

        // Provenance from mesh_local_records (task_dispatched) is accepted when consistent
        h.store.db.prepare(
            'INSERT INTO mesh_local_records (event_id, mesh_id, kind, node_id, session_id, provider_type, task_id, at_ms, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        ).run(
            'evt_dispatch_3e2', h.request().meshId, 'task_dispatched',
            'node_11111111111111111111111111111111', 'fixture-implementer', 'claude-cli',
            h.parent().id, Date.now(), JSON.stringify({ taskId: h.parent().id }),
        );
        await expect(recoverPendingStageReview({ ...h.request(), reviewerProvider: 'claude-cli' }, h.host, h.ports)).rejects.toThrow('review_independence_required');
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).resolves.toMatchObject({
            dryRun: true,
            sourceProvenance: { providerType: 'claude-cli', sessionId: 'fixture-implementer', via: 'local_record' },
        });
    });

    it('refuses stale CAS, non-owner decision, non-completed children, wrong head/submodule/artifact, and open writer', async () => {
        const h = setupTerminalBlocked();
        const before = h.snapshot();

        // Stale parent CAS
        await expect(recoverPendingStageReview({ ...h.request(), expectedParentRevision: (h.parent().revision ?? 0) + 1 }, h.host, h.ports)).rejects.toThrow('stale_review_recovery_cas');
        // Stage head mismatch
        await expect(recoverPendingStageReview({ ...h.request(), expectedStageHeadSha: 'a'.repeat(40) }, h.host, h.ports)).rejects.toThrow('review_stage_head_mismatch');
        // Actual checkout head mismatch
        await expect(recoverPendingStageReview({ ...h.request(), expectedHeadSha: h.oldHead }, h.host, h.ports)).rejects.toThrow('review_input_head_changed');
        // Owner decision scoped to wrong task or non-owner answer
        h.store.missionItems().updateItem(h.request().meshId, 'mi_owner_fixture', { refs: [{ kind: 'task', value: h.completedChildIds[4] }] } as any);
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('review_owner_authorization_required');
        h.store.missionItems().updateItem(h.request().meshId, 'mi_owner_fixture', { refs: [{ kind: 'task', value: h.parent().id }], decision: { ...h.decision, answerRevision: 9 } } as any);
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('review_owner_authorization_required');
        h.store.missionItems().updateItem(h.request().meshId, 'mi_owner_fixture', { refs: [{ kind: 'task', value: h.parent().id }], decision: h.decision } as any);

        // Non-completed child in history is refused by v2 (must use v1 if pending)
        const c5 = h.store.findQueueEntryById(h.request().meshId, h.completedChildIds[4])!;
        h.store.updateQueueEntry({ ...c5, status: 'pending' });
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('terminal_blocked_stage_review_required');
        h.store.updateQueueEntry(c5);

        // Missing or mismatched continuation task / artifact
        await expect(recoverPendingStageReview({ ...h.request(), continuationTaskId: undefined }, h.host, h.ports)).rejects.toThrow('review_continuation_required');
        await expect(recoverPendingStageReview({ ...h.request(), inputArtifactIds: ['art_175_pass'] }, h.host, h.ports)).rejects.toThrow('review_continuation_evidence_mismatch');

        // Submodule dirty / SHA mismatch is refused fail-closed
        fs.writeFileSync(path.join(h.ws, 'oss', 'runtime.ts'), 'dirty\n');
        await expect(recoverPendingStageReview(h.request(), h.host, h.ports)).rejects.toThrow('review_input_dirty');
        h.gitAt(path.join(h.ws, 'oss'), 'checkout', '--', 'runtime.ts');

        // Open writer on the same node is refused
        const writer = enqueueTask(h.request().meshId, 'competing writer', { taskMode: 'code_change', difficulty: 'medium' });
        h.store.updateQueueEntry({ ...writer, status: 'assigned', assignedNodeId: h.host.nodeId });
        await expect(recoverPendingStageReview({ ...h.request(), expectedParentRevision: h.parent().revision ?? 0 }, h.host, h.ports)).rejects.toThrow('review_input_busy');
        h.store.updateQueueEntry({ ...writer, status: 'completed' });

        // Verify original parent + 5 completed children were not mutated by any failed check
        expect(h.parent().status).toBe('blocked');
        expect(h.parent().stageState!.reviewTaskIds).toEqual(h.completedChildIds);
        void before;
    });

    it('registered stage_recover_mesh_review command resolves source node from audit provenance when parent.assignedNodeId was cleared', async () => {
        const h = setupTerminalBlocked();
        const handle = installStagePipeline({ statusInstanceId: 'test-machine' } as any, h.ports as StageRuntimePorts);
        const ingress = recoveryIngress();
        try {
            const preview = await ingress.call(h.request());
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, v: 2, dryRun: true, round: 6 });
            const applied = await ingress.call({
                ...h.request(), dryRun: false,
                expectedFingerprint: preview.fingerprint,
                expectedArtifactDigest: preview.artifactDigest,
            });
            expect(applied).toMatchObject({ success: true, v: 2, dryRun: false, round: 6 });
            expect(h.parent().stageState!.reviewTaskIds).toEqual([...h.completedChildIds, applied.reviewTaskId]);
        } finally { ingress.stop(); handle.dispose(); }
    });
});

describe('owner recovery of inputs before the first review child', () => {
    function setupBeforeChild(mode: 'root' | 'oss' | 'unsigned' = 'root') {
        const ws = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'review-before-child-')));
        dirs.push(ws);
        const git = (...args: string[]) => execFileSync('git', args, { cwd: ws, encoding: 'utf8', stdio: 'pipe' }).trim();
        git('init', '-q');
        if (mode !== 'root') {
            const upstream = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'review-before-child-oss-')));
            dirs.push(upstream);
            const ossGit = (...args: string[]) => execFileSync('git', args, { cwd: upstream, stdio: 'pipe' });
            ossGit('init', '-q');
            fs.writeFileSync(path.join(upstream, 'source.txt'), 'OSS source\n');
            ossGit('add', 'source.txt');
            ossGit('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'OSS base');
            git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', upstream, 'oss');
        }
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'base');
        const base = git('rev-parse', 'HEAD');
        fs.writeFileSync(path.join(ws, 'feature.txt'), 'recoverable change\n');
        if (mode === 'unsigned') {
            const vendorDir = path.join(ws, 'packages', 'daemon-cloud', 'vendor', 'mcp-server');
            fs.mkdirSync(vendorDir, { recursive: true });
            fs.writeFileSync(path.join(vendorDir, 'index.js'), 'generated output\n');
        }
        git('add', '.');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'feature');
        const head = git('rev-parse', 'HEAD');
        const meshId = currentMesh = `mesh_before_child_${randomUUID()}`;
        const nodeId = 'node_11111111111111111111111111111111';
        const mesh = { id: meshId, repoIdentity: 'fixture/repo', meshHost: { role: 'host', hostDaemonId: 'test-machine' },
            nodes: [{ id: nodeId, daemonId: 'test-machine', workspace: ws }] };
        meshConfigMocks.getMesh.mockReturnValue(mesh);
        bindMeshNoticeRuntime({ notify: () => ({ eventId: 'x', queued: true }), retract: () => 0 } as any);
        const store = MeshRuntimeStore.getInstance();
        const task = enqueueTask(meshId, 'implement', { taskMode: 'code_change', difficulty: 'difficult', review: true, missionId: 'mission' });
        const acceptedAt = Date.now() - 10_000;
        const impl = seedMeshAttempt({ meshId, taskId: task.id, stage: 'completed', nodeId, sessionId: 'impl',
            providerType: 'codex-cli', nowMs: acceptedAt });
        store.turnStore().upsertAttempt({ ...impl, ownerDaemonId: 'test-machine' }, acceptedAt);
        const at = new Date().toISOString();
        const ownershipScope = attestLocalOwnership({ workspace: ws, machineId: 'test-machine', nodeId,
            repoIdentity: mesh.repoIdentity, phase: 'source', paths: { paths: [] } });
        store.updateQueueEntry({ ...task, status: 'blocked', ownershipScope, attemptId: impl.attemptId,
            assignedNodeId: nodeId, assignedSessionId: 'impl', assignedProviderType: 'codex-cli',
            stageState: { ...initialStageState(at), round: 2, phase: 'done', released: true, baseSha: base,
                stageHeads: [{ round: 1, rootSha: head }], handledAttemptIds: [impl.attemptId], selfCheck: 'passed',
                blockedReason: 'review_unavailable', blockedDetail: 'review_input_artifacts_missing' } });
        const dir = path.join(testConfigDir, 'stage-artifacts', task.id);
        fs.mkdirSync(dir, { recursive: true });
        const retainedFile = path.join(dir, `self_check-${(acceptedAt + 100).toString(36)}.md`);
        const body = '# Self-check (passed)\n\nOriginal retained evidence.\n';
        fs.writeFileSync(retainedFile, body);
        store.missionItems().insertItem({ id: 'recover-owner-answer', meshId, missionId: 'mission', kind: 'decision',
            state: 'answered', text: 'Resume review', refs: [{ kind: 'task', value: task.id }],
            decision: { question: 'Resume review?', options: [{ id: 'a', label: 'Resume' }], answerRevision: 1,
                answer: { optionId: 'a', by: 'owner', via: 'dashboard', at } } });
        const workerState = { status: 'idle' };
        const components = { statusInstanceId: 'test-machine',
            instanceManager: { getInstance: () => workerState.status === 'reaped' ? undefined : ({ category: 'cli', getState: () => workerState }),
                getByCategory: () => [] } } as any;
        const ports = createProductionStagePorts(components);
        setStageArtifactRegistrar(input => new ArtifactStore(MeshRuntimeStore.getInstance().db).register(input).record.artifactId);
        const handle = installStagePipeline(components, ports);
        const ctx = { deps: components, requireMeshHostMutationOwner: async () => null } as any;
        const parent = () => MeshRuntimeStore.getInstance().findQueueEntryById(meshId, task.id)!;
        const request: StageReviewRecoveryRequest = { v: 2, meshId, parentTaskId: task.id, expectedParentRevision: parent().revision!,
            expectedStageHeadSha: head, expectedHeadSha: head, expectedWorkspace: ws, ownerDecisionId: 'recover-owner-answer',
            ownerAnswerRevision: 1, ownerOptionId: 'a', difficulty: 'medium', reviewerProvider: 'claude-cli', inputArtifactIds: [], dryRun: true };
        const call = (patch: Partial<StageReviewRecoveryRequest> = {}) => meshQueueHandlers.stage_recover_mesh_review(ctx, { ...request, ...patch }) as Promise<any>;
        const dispose = () => { handle.dispose(); setStageArtifactRegistrar(null); };
        return { ws, git, mesh, nodeId, store, parent, request, call, retainedFile, body, dispose, workerState, impl, ports };
    }

    async function ceilingFixture(h: ReturnType<typeof setupBeforeChild>, failedChild: boolean, recordedWorkspace = h.ws) {
        vi.stubEnv('ADHDEV_CONFIG_DIR', testConfigDir);
        vi.stubEnv('ADHDEV_SESSION_HOST_NAME', 'review-fixture');
        h.workerState.status = 'reaped';
        const parent = h.parent();
        const endAt = h.impl.acceptedAt + 200;
        const hostRoot = path.join(testConfigDir, 'session-host', 'review-fixture');
        const dir = path.join(hostRoot, 'tombstones');
        fs.mkdirSync(dir, { recursive: true });
        const stopPath = path.join(dir, 'impl.json');
        const dead = { sessionId: 'impl', updatedAt: endAt, termination: {
            lifecycle: 'stopped', reason: 'exit', signal: 0, exitCode: 0, terminatedAt: endAt,
        } };
        const writeStop = () => fs.writeFileSync(stopPath, JSON.stringify(dead));
        writeStop();
        const st = parent.stageState!;
        st.blockedReason = 'stage_pipeline_ceiling';
        delete st.blockedDetail;
        st.round = 1;
        // Exercise an implementer report whose PTY exit was independently recorded.
        const impl = h.store.turnStore().getAttempt(h.impl.attemptId)!;
        h.store.turnStore().upsertAttempt({ ...impl, dispatchNonce: 7, terminal: {
            ...impl.terminal!, reason: 'worker_reported', source: 'worker_tool', strength: 'tool_report',
        } }, endAt);
        parent.dispatchNonce = 7;
        parent.ownedPaths = { paths: [] };
        if (!failedChild) {
            h.store.localRecordStore().insert({ eventId: 'native-end', meshId: parent.meshId, nodeId: h.nodeId,
                sessionId: 'impl', providerType: 'codex-cli', kind: 'session_stopped', atMs: endAt,
                payload: { source: 'session_host_tombstone', observedVia: 'session_exit', reason: 'self_exit',
                    workspace: recordedWorkspace, terminatedAt: new Date(endAt).toISOString() } });
        }
        let failedId: string | undefined;
        const runtimePath = path.join(hostRoot, 'runtimes', 'impl.json');
        if (failedChild) {
            fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
            fs.writeFileSync(runtimePath, JSON.stringify({ record: { sessionId: 'impl', lifecycle: 'stopped', providerType: 'codex-cli',
                startedAt: h.impl.acceptedAt - 10, runtimeKey: 'implementer-runtime', workspace: recordedWorkspace, termination: dead.termination } }));
            const selfCheck = h.ports.artifacts.register({ meshId: parent.meshId, taskId: parent.id, missionId: parent.missionId,
                kind: 'self_check', title: 'Passed', ext: '.md', content: h.body, operationKey: 'self_check-r0-b0' });
            if (!selfCheck.ok) throw new Error(selfCheck.code);
            st.artifacts.selfCheck.push(selfCheck.artifactId);
            const diff = await registerStageDiff({ git: h.ports.git, artifacts: h.ports.artifacts, workspace: h.ws,
                base: st.baseSha, head: h.request.expectedHeadSha, meshId: parent.meshId, taskId: parent.id,
                missionId: parent.missionId, round: 1, originDaemonId: 'test-machine', operationKey: 'historical-diff' });
            st.artifacts.diff.push(diff.artifactId);
            const grants = stageReviewArtifactGrants(h.store, parent, [selfCheck.artifactId, diff.artifactId]);
            const failed = enqueueTask(parent.meshId, 'prior independent review', { difficulty: 'medium',
                inputArtifactIds: grants.map(grant => grant.id), stageChild: { parentTaskId: parent.id, round: 1,
                    review: { sourceTaskId: parent.id, independence: 'different_provider' } } });
            const reviewer = seedMeshAttempt({ meshId: parent.meshId, taskId: failed.id, stage: 'failed', nodeId: h.nodeId,
                sessionId: 'failed-reviewer', providerType: 'claude-cli', terminalReason: 'reclaim_budget_exhausted' });
            h.store.turnStore().upsertAttempt({ ...reviewer, ownerDaemonId: 'test-machine', data: { writerStop: {
                requestId: 'stop-proof', reason: 'reclaim_budget_exhausted', requestedAt: endAt, tries: 1, escalated: false, confirmed: true,
            } } }, Date.now());
            h.store.updateQueueEntry({ ...failed, status: 'failed', assignedNodeId: h.nodeId, assignedSessionId: reviewer.sessionId,
                assignedProviderType: 'claude-cli', attemptId: reviewer.attemptId });
            st.reviewTaskIds.push(failed.id);
            parent.stageReviewInput = attestStageReviewInput(parent, { ...h.mesh, workspace: h.ws, machineId: 'test-machine', nodeId: h.nodeId }, grants);
            parent.stageReviewInput.childTaskId = failedId = failed.id;
        }
        st.phaseSince = new Date().toISOString();
        h.store.updateQueueEntry(parent);
        const ownerDecisionId = 'ceiling-owner-answer';
        h.store.missionItems().insertItem({ id: ownerDecisionId, meshId: parent.meshId, missionId: 'mission', kind: 'decision',
            state: 'answered', text: 'Resume independent review', refs: [{ kind: 'task', value: parent.id }],
            decision: { question: 'Resume independent review?', options: [{ id: 'a', label: 'Grant one more round' }], answerRevision: 1,
                answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: new Date().toISOString() } } });
        const request = { ...h.request, ownerDecisionId, expectedParentRevision: h.parent().revision! };
        const { ownerDecisionId: _owner, ownerAnswerRevision: _answer, ...inspect } = request;
        return { request, inspect, failedId, writeStop, stopPath, hostRoot, endAt, runtimePath };
    }

    it('resumes an approved stage revision after confirmed writer cleanup removed the runtime file', async () => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const f = await ceilingFixture(h, false);
            const parent = h.parent();
            const attempt = h.store.turnStore().getAttempt(h.impl.attemptId)!;
            const reportAt = attempt.acceptedAt + 80;
            const terminalAt = reportAt + 10;
            const completed = { ...attempt, consumedAt: attempt.acceptedAt + 50,
                terminal: { ...attempt.terminal!, source: 'completion_flush_genuine', at: terminalAt },
                data: { report: { generation: attempt.generation, outcome: 'completed', eventId: 'writer-report', at: reportAt } },
            } as const;
            h.store.turnStore().upsertAttempt(completed, terminalAt);
            parent.stageState = { ...parent.stageState!, round: 9, reviewRevisions: 8, blockedReason: 'review_unresolved',
                lastVerdict: 'changes_requested', stageHeads: [{ round: 9, rootSha: f.request.expectedHeadSha }] };
            h.store.updateQueueEntry(parent);
            h.store.db.prepare('DELETE FROM mesh_local_records WHERE event_id = ?').run('native-end');
            h.store.localRecordStore().insert({ eventId: 'cleanup-intent', meshId: parent.meshId, nodeId: h.nodeId,
                sessionId: attempt.sessionId, kind: 'session_stopped', atMs: f.endAt - 5,
                payload: { source: 'mesh_cleanup_sessions', intentional: true, reason: 'operator_cleanup',
                    action: 'stop_session', workspace: h.ws } });
            const expected = { sessionId: attempt.sessionId, hostBootId: 'fixture-host:1000', runtimeKey: 'writer-runtime',
                startedAt: attempt.acceptedAt + 20, taskId: null, attemptId: null, generation: null, dispatchNonce: null };
            const stopId = reserveSessionStop(h.store.db, parent.meshId, attempt.sessionId, undefined, expected);
            markSessionStopSent(h.store.db, attempt.sessionId, stopId);
            const dead = JSON.parse(fs.readFileSync(f.stopPath, 'utf8'));
            dead.termination.requestedStop = 'stop';
            const writeTombstone = (value = dead) => fs.writeFileSync(f.stopPath, JSON.stringify(value));
            writeTombstone();
            expect(fs.existsSync(f.runtimePath)).toBe(false);

            const active = (row = h.parent()) => h.ports.queue.stageDispatchActive!(row, 'send_revision', 9);
            // A stop intent and clean exit do not settle an outstanding stop RPC.
            const refused = await ingress.decide(f.request, 'revise_once', f.request.ownerDecisionId);
            expect(refused).toMatchObject({ success: false, error: expect.stringContaining('stage_revision_writer_active') });
            expect(h.parent()).toMatchObject({ status: 'blocked', stageState: { reviewRevisions: 8 } });
            expect(h.parent().stageState!.ownerGrantDecisionIds ?? []).not.toContain(f.request.ownerDecisionId);
            confirmSessionStop(h.store.db, attempt.sessionId, stopId);

            expect(active(), 'operator cleanup').toBe(false);
            const updateCleanup = (nodeId: string | null, workspace?: string) => h.store.db.prepare(
                'UPDATE mesh_local_records SET node_id = ?, payload_json = ? WHERE event_id = ?',
            ).run(nodeId, JSON.stringify({ source: 'mesh_cleanup_sessions', intentional: true, reason: 'operator_cleanup',
                action: 'stop_session', workspace }), 'cleanup-intent');
            updateCleanup(null);
            expect(active(), 'automatic cleanup without node or checkout metadata').toBe(false);
            h.store.localRecordStore().insert({ eventId: 'cleanup-retry', meshId: parent.meshId,
                sessionId: attempt.sessionId, kind: 'session_stopped', atMs: f.endAt - 2,
                payload: { source: 'mesh_cleanup_sessions', intentional: true, reason: 'operator_cleanup', action: 'stop_session' } });
            expect(active(), 'retried automatic cleanup').toBe(false);
            expect(h.ports.queue.stageDispatchActive!(h.parent(), 'create_review_child', 9), 'review still needs checkout proof').toBe(true);
            updateCleanup('foreign-node');
            expect(active(), 'conflicting cleanup node even with a matching retry').toBe(true);
            updateCleanup(null, testConfigDir);
            expect(active(), 'conflicting cleanup checkout even with a matching retry').toBe(true);
            updateCleanup(null);

            fs.unlinkSync(f.stopPath);
            expect(active(), 'unknown host exit').toBe(true);
            writeTombstone({ ...dead, termination: { ...dead.termination, terminatedAt: reportAt } });
            expect(active(), 'exit predates terminal attempt and cleanup intent').toBe(true);
            writeTombstone();

            h.workerState.status = 'generating';
            expect(active(), 'locally generating').toBe(true);
            h.workerState.status = 'reaped';
            fs.mkdirSync(path.dirname(f.runtimePath), { recursive: true });
            fs.writeFileSync(f.runtimePath, JSON.stringify({ record: { sessionId: attempt.sessionId, lifecycle: 'running' } }));
            expect(active(), 'replacement runtime').toBe(true);
            fs.unlinkSync(f.runtimePath);
            expect(active({ ...h.parent(), assignedSessionId: 'replacement-session' }), 'replacement queue binding').toBe(true);

            const updateFence = (value: object) => h.store.db.prepare('UPDATE mesh_session_stop_fences SET expected_json = ? WHERE stop_id = ?')
                .run(JSON.stringify(value), stopId);
            const bound = { ...expected, taskId: parent.id, attemptId: attempt.attemptId, generation: 0, dispatchNonce: parent.dispatchNonce };
            updateFence({ ...bound, generation: 1 });
            expect(active(), 'other stop generation').toBe(true);
            updateFence({ ...bound, dispatchNonce: 1 });
            expect(active(), 'other stop dispatch').toBe(true);
            updateFence(expected);
            h.store.turnStore().upsertAttempt({ ...completed, consumedAt: null }, terminalAt);
            expect(active(), 'unbound fence without consumption').toBe(true);
            updateFence(bound);
            expect(active(), 'exact attempt-bound fence without runtime or consumption').toBe(false);
            updateFence(expected);
            h.store.turnStore().upsertAttempt({ ...completed, prevGeneration: { sessionId: 'prior-writer', consumed: true } }, terminalAt);
            expect(active(), 'prior writer with unsettled provenance').toBe(true);
            h.store.turnStore().upsertAttempt({ ...completed, data: { report: { ...completed.data.report, generation: 1 } } }, terminalAt);
            expect(active(), 'stale report generation').toBe(true);
            h.store.turnStore().upsertAttempt({ ...completed, terminal: null, state: 'generating' }, terminalAt);
            expect(active(), 'open writer attempt').toBe(true);
            h.store.turnStore().upsertAttempt({ ...completed, state: 'failed', terminal: {
                ...completed.terminal, outcome: 'failed', reason: 'reclaim_budget_exhausted',
            } }, terminalAt);
            expect(active({ ...h.parent(), attemptId: 'another-attempt' }), 'unrelated failed attempt').toBe(true);
            h.store.db.prepare('DELETE FROM turn_attempts WHERE attempt_id = ?').run(attempt.attemptId);
            expect(active(), 'missing writer attempt').toBe(true);
            h.store.turnStore().upsertAttempt(completed, terminalAt);

            // The final transaction must recheck dispatch activity after revision preflight.
            const dispatch = h.ports.queue.dispatchRevision!;
            const dispatchRace = vi.spyOn(h.ports.queue, 'dispatchRevision').mockImplementation((...args) => {
                beginTaskDispatchInFlight(parent.meshId, parent.id);
                try { return dispatch(...args); }
                finally { __resetTaskDispatchInFlightForTests(); }
            });
            try {
                expect(await ingress.decide(f.request, 'revise_once', f.request.ownerDecisionId)).toMatchObject({
                    success: false, error: expect.stringContaining('stage_revision_writer_active'),
                });
                expect(h.parent().stageState!.ownerGrantDecisionIds ?? []).not.toContain(f.request.ownerDecisionId);
            } finally { dispatchRace.mockRestore(); }

            const result = await ingress.decide(f.request, 'revise_once', f.request.ownerDecisionId);
            expect(result, JSON.stringify(result)).toMatchObject({ success: true });
            expect(h.parent()).toMatchObject({ status: 'pending', targetNodeId: h.nodeId, dispatchNonce: 8,
                stageState: { phase: 'revising', round: 9, reviewRevisions: 9, ownerGrantDecisionIds: [f.request.ownerDecisionId] } });
            expect(h.parent().assignedSessionId).toBeUndefined();
            expect(h.parent().targetSessionId).toBeUndefined();
            expect(h.store.turnStore().getAttempt(attempt.attemptId)).toEqual(completed);
        } finally { ingress.stop(); h.dispose(); }
    });

    it.each([false, true])('reopens a ceiling parent via public IPC and claims after restart (prior failed child: %s)', async failed => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const alias = path.join(testConfigDir, 'source-alias');
            fs.symlinkSync(h.ws, alias, process.platform === 'win32' ? 'junction' : 'dir');
            h.mesh.nodes[0].workspace = alias;
            const f = await ceilingFixture(h, failed, failed ? alias : h.ws);
            const before = h.parent();
            const childBefore = f.failedId ? h.store.findQueueEntryById(h.mesh.id, f.failedId) : null;
            const ledgerBefore = f.failedId ? h.store.turnStore().listAttemptsForTask(h.mesh.id, f.failedId) : [];
            const catalog = () => new ArtifactStore(MeshRuntimeStore.getInstance().db).listBySession(`stage:${before.id}`);
            const evidence = catalog();
            expect(await ingress.decide(f.request, 'rereview')).toMatchObject({ error: 'review_ceiling_recovery_required' });
            const preview = await ingress.call(f.inspect);
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, dryRun: true, ownerAuthorizationRequired: true,
                preservedFailedChildIds: f.failedId ? [f.failedId] : [], round: failed ? 2 : 1, writerEndedAt: f.endAt });
            expect(h.parent()).toEqual(before);
            expect(catalog()).toEqual(evidence);
            const apply = { ...f.request, dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest };
            expect(await ingress.call({ ...apply, ownerDecisionId: 'missing-owner' })).toMatchObject({ error: 'review_owner_authorization_required' });
            expect(await ingress.call({ ...apply, ownerDecisionId: h.request.ownerDecisionId })).toMatchObject({ error: 'review_owner_ceiling_grant_required' });
            const results = await Promise.all([ingress.call(apply), ingress.call(apply)]);
            const committed = results.filter(result => result.success && !result.idempotentReplay);
            expect(committed, JSON.stringify(results)).toHaveLength(1);
            const [applied] = committed;
            expect(await ingress.call(apply)).toMatchObject({ success: true, idempotentReplay: true, reviewTaskId: applied.reviewTaskId });
            if (failed) fs.unlinkSync(f.runtimePath);
            __resetMeshRuntimeStoreForTests();
            const store = MeshRuntimeStore.getInstance();
            expect(await ingress.call(apply)).toMatchObject({ success: true, idempotentReplay: true, reviewTaskId: applied.reviewTaskId });
            expect(h.parent().stageState).toMatchObject({ phase: 'awaiting_review', selfCheck: 'passed',
                reviewTaskIds: f.failedId ? [f.failedId, applied.reviewTaskId] : [applied.reviewTaskId] });
            if (f.failedId) {
                expect(store.findQueueEntryById(h.mesh.id, f.failedId)).toEqual(childBefore);
                expect(store.turnStore().listAttemptsForTask(h.mesh.id, f.failedId)).toEqual(ledgerBefore);
            }
            const context = { workspace: h.ws, machineId: 'test-machine', repoIdentity: h.mesh.repoIdentity,
                reviewWriterActivity: () => 'UNKNOWN' as const };
            expect(store.claimNextQueueTask(h.mesh.id, h.nodeId, 'wrong-reviewer', [], { physicalContext: context, providerType: 'codex-cli' })).toBeNull();
            expect(store.claimNextQueueTask(h.mesh.id, h.nodeId, 'impl', [], { physicalContext: context, providerType: 'claude-cli' })).toBeNull();
            expect(store.claimNextQueueTask(h.mesh.id, h.nodeId, 'fresh-reviewer', [], { physicalContext: context, providerType: 'claude-cli' }))
                .toMatchObject({ id: applied.reviewTaskId, assignedSessionId: 'fresh-reviewer' });
        } finally { ingress.stop(); h.dispose(); }
    });

    it('replays a detached OSS ceiling, releases the unused concurrent checkout and claims the committed child', async () => {
        const h = setupBeforeChild('unsigned');
        const ingress = recoveryIngress();
        try {
            const f = await ceilingFixture(h, false);
            installFixtureReplay(h);
            const preview = await ingress.call(f.inspect);
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, dryRun: true });
            const apply = { ...f.request, dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest };
            const prepare = h.ports.reviewerWorkspace.prepare;
            const prepared: string[] = [];
            let releaseBarrier!: () => void;
            const bothPrepared = new Promise<void>(resolve => { releaseBarrier = resolve; });
            vi.spyOn(h.ports.reviewerWorkspace, 'prepare').mockImplementation(async request => {
                const ws = await prepare(request);
                if (!ws) throw new Error('fixture checkout missing');
                prepared.push(ws.path);
                if (prepared.length === 2) releaseBarrier();
                await bothPrepared;
                return ws;
            });
            const host = { actor: 'test-machine', machineId: 'test-machine', repoIdentity: h.mesh.repoIdentity,
                nodeId: h.nodeId, workspace: h.ws };
            // Bypass runtime serialization only to exercise the losing CAS after both attempts allocated a checkout.
            const results = await Promise.all([
                recoverPendingStageReview(apply, host, h.ports),
                recoverPendingStageReview(apply, host, h.ports),
            ]);
            expect(results.map(result => 'idempotentReplay' in result && result.idempotentReplay).sort()).toEqual([false, true]);
            const [first, second] = results;
            if (!('reviewTaskId' in first) || !('reviewTaskId' in second)) throw new Error('missing recovery receipt');
            expect(second.reviewTaskId).toBe(first.reviewTaskId);
            const childId = first.reviewTaskId!;
            expect(h.parent().stageState!.reviewTaskIds).toEqual([childId]);
            const child = h.store.findQueueEntryById(h.mesh.id, childId)!;
            const workspace = child.reviewerWorkspace!.path;
            expect(prepared.filter(dir => fs.existsSync(dir))).toEqual([workspace]);

            __resetMeshRuntimeStoreForTests();
            const store = MeshRuntimeStore.getInstance();
            expect(await ingress.call(apply)).toMatchObject({ success: true, idempotentReplay: true, reviewTaskId: childId, workspace: h.ws });
            expect(h.ports.reviewerWorkspace.prepare).toHaveBeenCalledTimes(2);
            const detachedGit = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
            detachedGit('switch', '-c', 'invalid-review-branch');
            expect(await ingress.call(apply)).toMatchObject({ error: 'review_detached_checkout_required' });
            detachedGit('checkout', '--detach', h.request.expectedHeadSha);

            const sessionId = 'fresh-detached-reviewer';
            store.updateQueueEntry({ ...child, autoLaunch: { status: 'started', sessionId, nodeId: h.nodeId,
                providerType: 'claude-cli', updatedAt: new Date().toISOString() } });
            const opts = { stageReviewerTaskId: childId, providerType: 'claude-cli', physicalContext: {
                workspace, machineId: 'test-machine', repoIdentity: h.mesh.repoIdentity, reviewWriterActivity: () => 'UNKNOWN' as const,
            } };
            expect(store.claimNextQueueTask(h.mesh.id, h.nodeId, sessionId, [], opts)).toMatchObject({
                id: childId, assignedSessionId: sessionId, reviewInputScope: { worktree: workspace },
            });
        } finally { ingress.stop(); h.dispose(); }
    });

    it('refuses ceiling evidence with unknown, replaced, stopping or misbound writers', async () => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const f = await ceilingFixture(h, false);
            fs.unlinkSync(f.stopPath);
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            f.writeStop();
            vi.stubEnv('ADHDEV_SESSION_HOST_NAME', 'wrong-host');
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            vi.stubEnv('ADHDEV_SESSION_HOST_NAME', 'review-fixture');
            fs.writeFileSync(f.stopPath, JSON.stringify({ ...JSON.parse(fs.readFileSync(f.stopPath, 'utf8')), signature: 'forged' }));
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            f.writeStop();
            h.workerState.status = 'generating';
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_writer_not_reaped' });
            h.workerState.status = 'reaped';
            const dir = path.join(f.hostRoot, 'runtimes');
            fs.mkdirSync(dir);
            const runtime = path.join(dir, 'impl.json');
            fs.writeFileSync(runtime, JSON.stringify({ record: { sessionId: 'impl', lifecycle: 'running' } }));
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            fs.unlinkSync(runtime);
            const impl = h.store.turnStore().getAttempt(h.impl.attemptId)!;
            h.store.turnStore().upsertAttempt({ ...impl, dispatchNonce: 8 }, Date.now());
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_attempt_mismatch' });
            h.store.turnStore().upsertAttempt(impl, Date.now());
            const later = seedMeshAttempt({ meshId: h.mesh.id, taskId: 'rebound-task', nodeId: h.nodeId, sessionId: 'impl', stage: 'completed' });
            expect(later.acceptedAt).toBeGreaterThan(f.endAt);
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            expect(h.parent().stageState!.reviewTaskIds).toEqual([]);
        } finally { ingress.stop(); h.dispose(); }
    });

    it('preserves a settled prior verdict and rejects an unsettled failed reviewer or live reader', async () => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const f = await ceilingFixture(h, true);
            const parent = h.parent();
            const failed = h.store.findQueueEntryById(parent.meshId, f.failedId!)!;
            const failedAttempt = h.store.turnStore().getAttempt(failed.attemptId!)!;
            const activity = vi.spyOn(h.ports, 'writerActivity').mockImplementation(id => id === failedAttempt.sessionId ? 'GENERATING' : 'UNKNOWN');
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_prior_evidence_unsettled' });
            activity.mockRestore();
            h.store.turnStore().upsertAttempt({ ...failedAttempt, data: { writerStop: {
                ...failedAttempt.data.writerStop!, confirmed: false,
            } } }, Date.now());
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_prior_evidence_unsettled' });
            h.store.turnStore().upsertAttempt(failedAttempt, Date.now());
            h.store.updateQueueEntry({ ...failed, status: 'assigned' });
            expect(await ingress.call(f.inspect)).toMatchObject({ error: 'review_prior_evidence_unsettled' });
            h.store.updateQueueEntry(failed);

            const settled = enqueueTask(parent.meshId, 'earlier review', { difficulty: 'medium', stageChild: {
                parentTaskId: parent.id, round: 1, review: { sourceTaskId: parent.id, independence: 'different_provider' },
            } });
            const attempt = seedMeshAttempt({ meshId: parent.meshId, taskId: settled.id, stage: 'completed',
                nodeId: h.nodeId, sessionId: 'settled-reviewer', providerType: 'claude-cli', nowMs: f.endAt + 10 });
            h.store.turnStore().upsertAttempt({ ...attempt, ownerDaemonId: 'test-machine' }, f.endAt + 10);
            h.store.updateQueueEntry({ ...settled, status: 'completed', assignedNodeId: h.nodeId, assignedSessionId: attempt.sessionId,
                assignedProviderType: 'claude-cli', attemptId: attempt.attemptId });
            const findings = [{ id: 'prior-finding', severity: 'major', claim: 'Needs a fix' }] as const;
            const verdict = h.ports.artifacts.register({ meshId: parent.meshId, taskId: parent.id, missionId: parent.missionId,
                kind: 'review_verdict', title: 'Changes requested', ext: '.json', operationKey: 'prior-verdict',
                content: JSON.stringify({ round: 1, reviewTaskId: settled.id, verdict: 'changes_requested', findings }) });
            if (!verdict.ok) throw new Error(verdict.code);
            parent.stageState!.reviewTaskIds.unshift(settled.id);
            parent.stageState!.artifacts.verdict.push(verdict.artifactId);
            parent.stageState!.lastVerdict = 'changes_requested';
            parent.stageState!.openFindingIds = ['prior-finding'];
            parent.stageState!.openFindings = [...findings];
            h.store.updateQueueEntry(parent);
            const expectedParentRevision = h.parent().revision!;
            const preview = await ingress.call({ ...f.inspect, expectedParentRevision });
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, preservedCompletedChildIds: [settled.id],
                preservedFailedChildIds: [failed.id] });
            const applied = await ingress.call({ ...f.request, expectedParentRevision, dryRun: false,
                expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest });
            expect(applied, JSON.stringify(applied)).toMatchObject({ success: true });
            expect(h.parent().stageState).toMatchObject({ lastVerdict: 'changes_requested', openFindings: findings,
                artifacts: { verdict: [verdict.artifactId] }, reviewTaskIds: [settled.id, failed.id, applied.reviewTaskId] });
            expect(h.store.findQueueEntryById(parent.meshId, applied.reviewTaskId)?.inputArtifactIds).toContain(verdict.artifactId);
        } finally { ingress.stop(); h.dispose(); }
    });

    it('accepts auto-launched incarnation and host-confirmed cleanup stop only with host-observed checkout proof, refusing cleanup-intent-only stops', async () => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const alias = path.join(testConfigDir, 'cleanup-alias');
            fs.symlinkSync(h.ws, alias, process.platform === 'win32' ? 'junction' : 'dir');
            h.mesh.nodes[0].workspace = alias;
            const foreignWs = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'review-foreign-ws-')));
            dirs.push(foreignWs);
            const f = await ceilingFixture(h, false);
            const acceptedAt = h.impl.acceptedAt;
            const startedAt = acceptedAt + 50;
            const consumedAt = acceptedAt + 100;
            const finishedAt = acceptedAt + 150;
            const endAt = Date.now() - 1000;
            const impl = h.store.turnStore().getAttempt(h.impl.attemptId)!;
            h.store.turnStore().upsertAttempt({
                ...impl,
                acceptedAt,
                consumedAt,
                terminal: { ...impl.terminal!, at: finishedAt },
                data: { report: { generation: impl.generation, outcome: 'completed', eventId: 'report-1', at: finishedAt } },
            }, finishedAt);
            const parent = h.parent();
            parent.stageState!.phaseSince = new Date(endAt + 500).toISOString();
            h.store.updateQueueEntry(parent);
            const expectedParentRevision = h.parent().revision!;
            const inspect = { ...f.inspect, expectedParentRevision };
            const request = { ...f.request, expectedParentRevision };
            // Clear the self-exit native ledger row from ceilingFixture so every check below proves exact runtime/fence joins.
            h.store.db.prepare("DELETE FROM mesh_local_records WHERE mesh_id = ? AND kind = 'session_stopped' AND session_id = ?")
                .run(parent.meshId, 'impl');

            // 1) Auto-launched session: record.startedAt is stamped after attempt.acceptedAt, before consumedAt/finishedAt.
            const selfExitDead = {
                sessionId: 'impl',
                updatedAt: endAt,
                termination: { lifecycle: 'stopped', reason: 'exit', signal: 0, exitCode: 0, terminatedAt: endAt },
            };
            fs.writeFileSync(f.stopPath, JSON.stringify(selfExitDead));
            fs.mkdirSync(path.dirname(f.runtimePath), { recursive: true });
            const writeRuntime = (patch: Record<string, unknown> = {}) => fs.writeFileSync(f.runtimePath, JSON.stringify({
                record: {
                    sessionId: 'impl', lifecycle: 'stopped', providerType: 'codex-cli',
                    startedAt, runtimeKey: 'auto-launched-runtime', workspace: alias,
                    termination: selfExitDead.termination, ...patch,
                },
            }));
            const exactAssignment = {
                meshId: impl.meshId, taskId: impl.taskId, attemptId: impl.attemptId,
                generation: impl.generation, dispatchNonce: impl.dispatchNonce,
                ownerDaemonId: impl.ownerDaemonId, nodeId: impl.nodeId,
            };
            const setImplConsumedAt = (nextConsumedAt: number | null) => h.store.turnStore().upsertAttempt({
                ...impl,
                acceptedAt,
                consumedAt: nextConsumedAt,
                terminal: { ...impl.terminal!, at: finishedAt },
                data: { report: { generation: impl.generation, outcome: 'completed', eventId: 'report-1', at: finishedAt } },
            }, finishedAt);
            writeRuntime();
            const autoPreview = await ingress.call(inspect);
            expect(autoPreview, JSON.stringify(autoPreview)).toMatchObject({ success: true, dryRun: true, writerEndedAt: endAt });
            // Negative control: a reincarnated runtime started after prompt consumption is refused even with assignment metadata.
            writeRuntime({ startedAt: consumedAt + 1 });
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            writeRuntime({ startedAt: consumedAt + 1, meta: { meshActiveAssignment: exactAssignment } });
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            // Negative & positive controls when consumedAt is null: keep acceptance-time bound unless exact runtime-to-attempt binding is present.
            setImplConsumedAt(null);
            writeRuntime({ startedAt });
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            writeRuntime({ startedAt, meta: { meshActiveAssignment: { ...exactAssignment, attemptId: 'other-attempt' } } });
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            writeRuntime({ startedAt, meta: { meshActiveAssignment: exactAssignment } });
            expect(await ingress.call(inspect)).toMatchObject({ success: true, dryRun: true, writerEndedAt: endAt });
            writeRuntime({ startedAt: acceptedAt - 10 });
            expect(await ingress.call(inspect)).toMatchObject({ success: true, dryRun: true, writerEndedAt: endAt });
            setImplConsumedAt(consumedAt);
            // Negative control: orphan_snapshot with no tombstone and no termination is refused.
            fs.unlinkSync(f.stopPath);
            writeRuntime({ termination: undefined, meta: { restoredFromStorage: true, runtimeRecoveryState: 'orphan_snapshot' } });
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_source_stop_unproven' });

            // 2) Explicitly selected cleanup via the production cleanupMeshSessions producer where the host runtime
            //    used a foreign checkout: the intent stamps the requested node's workspace, yet after runtime cleanup
            //    no host-observed checkout proof remains -> must stay refused with review_source_stop_unproven.
            fs.unlinkSync(f.runtimePath);
            const cleanupRouter = new DaemonCommandRouter({
                statusInstanceId: 'test-machine',
                sessionHostControl: {
                    resolveHostBootId: () => 'hs:1000',
                    listSessions: async () => [{
                        sessionId: 'impl', runtimeKey: 'auto-launched-runtime', startedAt,
                        providerType: 'codex-cli', workspace: foreignWs, lifecycle: 'running',
                        surfaceKind: 'live_runtime', meta: {},
                    }],
                    stopSessionIfExpected: async () => ({ sessionId: 'impl', lifecycle: 'stopped' }),
                },
            } as unknown as ConstructorParameters<typeof DaemonCommandRouter>[0]);
            const cleanupResult = await cleanupRouter.cleanupMeshSessions({
                meshId: parent.meshId, nodeId: h.nodeId, node: h.mesh.nodes[0],
                mode: 'stop', sessionIds: ['impl'], source: 'mesh_cleanup_sessions',
            });
            expect(cleanupResult).toMatchObject({ success: true, stoppedSessionIds: ['impl'] });
            const cleanupEndAt = Date.now();
            const cleanupDead = {
                sessionId: 'impl',
                updatedAt: cleanupEndAt,
                termination: {
                    lifecycle: 'stopped', reason: 'exit', signal: 0, exitCode: 0,
                    terminatedAt: cleanupEndAt, previousLifecycle: 'stopping', requestedStop: 'stop',
                },
            };
            fs.writeFileSync(f.stopPath, JSON.stringify(cleanupDead));
            const updatedParent = h.parent();
            updatedParent.stageState!.phaseSince = new Date(cleanupEndAt).toISOString();
            h.store.updateQueueEntry(updatedParent);
            h.store.missionItems().updateItem(parent.meshId, request.ownerDecisionId!, {
                decision: {
                    question: 'Resume independent review?',
                    options: [{ id: 'a', label: 'Grant one more round' }],
                    answerRevision: 1,
                    answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: new Date(cleanupEndAt).toISOString() },
                },
            });
            const revAfterCleanup = h.parent().revision!;
            const inspectAfterCleanup = { ...f.inspect, expectedParentRevision: revAfterCleanup };
            const requestAfterCleanup = { ...f.request, expectedParentRevision: revAfterCleanup };
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });
            // Negative control: retained runtime from the foreign checkout also stays refused.
            writeRuntime({ workspace: foreignWs, termination: cleanupDead.termination });
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });

            // 3) Host-requested clean stop (requestedStop: 'stop') WITH host-observed canonical checkout runtime:
            writeRuntime({ workspace: alias, termination: cleanupDead.termination });
            // Negative control: manual host stop without a confirmed mesh stop fence stays refused.
            h.store.db.prepare('DELETE FROM mesh_session_stop_fences WHERE session_id = ?').run('impl');
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });

            const expectedFence = {
                sessionId: 'impl', hostBootId: 'hs:1000', runtimeKey: 'auto-launched-runtime',
                startedAt, taskId: null, attemptId: null, generation: null, dispatchNonce: null,
            };
            const stopId = reserveSessionStop(h.store.db, parent.meshId, 'impl', undefined, expectedFence);
            markSessionStopSent(h.store.db, 'impl', stopId);
            // Negative control: pending (unconfirmed) stop fence is refused as writer not reaped.
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_writer_not_reaped' });
            confirmSessionStop(h.store.db, 'impl', stopId);

            // Negative control: non-stop requestedStop ('restart') is refused even with retained runtime + confirmed fence.
            fs.writeFileSync(f.stopPath, JSON.stringify({
                ...cleanupDead,
                termination: { ...cleanupDead.termination, requestedStop: 'restart' },
            }));
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });
            fs.writeFileSync(f.stopPath, JSON.stringify(cleanupDead));

            // Negative control: fence expected_json bound to a foreign task is refused.
            h.store.db.prepare('UPDATE mesh_session_stop_fences SET expected_json = ? WHERE session_id = ?')
                .run(JSON.stringify({ ...expectedFence, taskId: 'foreign-task', attemptId: 'foreign-attempt', generation: 0, dispatchNonce: 1 }), 'impl');
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });
            h.store.db.prepare('UPDATE mesh_session_stop_fences SET expected_json = ? WHERE session_id = ?')
                .run(JSON.stringify(expectedFence), 'impl');

            // Regression: when consumedAt is null, a post-acceptance unbound runtime + all-null stop fence is refused,
            // while an exact attempt-bound stop fence for that canonical-checkout runtime is accepted.
            setImplConsumedAt(null);
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });
            h.store.db.prepare('UPDATE mesh_session_stop_fences SET expected_json = ? WHERE session_id = ?')
                .run(JSON.stringify({
                    ...expectedFence,
                    taskId: impl.taskId,
                    attemptId: impl.attemptId,
                    generation: impl.generation,
                    dispatchNonce: impl.dispatchNonce,
                }), 'impl');
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ success: true, dryRun: true, writerEndedAt: cleanupEndAt });
            h.store.db.prepare('UPDATE mesh_session_stop_fences SET expected_json = ? WHERE session_id = ?')
                .run(JSON.stringify(expectedFence), 'impl');
            setImplConsumedAt(consumedAt);

            // Negative control: pre-finish intentional cleanup record in the attempt window stays refused.
            h.store.localRecordStore().insert({
                eventId: 'cleanup-prefinish', meshId: parent.meshId, nodeId: h.nodeId, sessionId: 'impl',
                kind: 'session_stopped', atMs: finishedAt - 1,
                payload: {
                    intentional: true, reason: 'operator_cleanup', source: 'mesh_cleanup_sessions',
                    cleanupMode: 'stop', action: 'stop_session', workspace: alias,
                },
            });
            expect(await ingress.call(inspectAfterCleanup)).toMatchObject({ error: 'review_source_stop_unproven' });
            h.store.db.prepare("DELETE FROM mesh_local_records WHERE event_id = 'cleanup-prefinish'").run();

            // Positive case: confirmed stop fence + clean requestedStop:'stop' tombstone + host-observed canonical checkout runtime
            // succeeds through production decoder -> recovery entrypoint, then survives post-exit runtime removal via byte-exact pin on replay/claim.
            const beforeApply = h.parent();
            const preview = await ingress.call(inspectAfterCleanup);
            expect(preview, JSON.stringify(preview)).toMatchObject({
                success: true, v: 2, dryRun: true, ownerAuthorizationRequired: true, round: 1, writerEndedAt: cleanupEndAt,
            });
            expect(h.parent()).toEqual(beforeApply);
            const apply = { ...requestAfterCleanup, dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest };
            const applied = await ingress.call(apply);
            expect(applied, JSON.stringify(applied)).toMatchObject({ success: true, dryRun: false, idempotentReplay: false });
            // Remove the runtime file after apply: byte-exact pin + confirmed fence + byte-exact tombstone still prove replay & claim.
            fs.unlinkSync(f.runtimePath);
            __resetMeshRuntimeStoreForTests();
            const store = MeshRuntimeStore.getInstance();
            const replayed = await ingress.call(apply);
            expect(replayed, JSON.stringify(replayed)).toMatchObject({ success: true, idempotentReplay: true, reviewTaskId: applied.reviewTaskId });
            const context = { workspace: h.ws, machineId: 'test-machine', repoIdentity: h.mesh.repoIdentity, reviewWriterActivity: () => 'UNKNOWN' as const };
            expect(store.claimNextQueueTask(h.mesh.id, h.nodeId, 'fresh-reviewer', [], { physicalContext: context, providerType: 'claude-cli' }))
                .toMatchObject({ id: applied.reviewTaskId, assignedSessionId: 'fresh-reviewer' });
        } finally { ingress.stop(); h.dispose(); }
    });

    it('accepts a reclaim-cleared failed terminal reviewer with confirmed writerStop and rejects unsettled or tampered failed children', async () => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const f = await ceilingFixture(h, true);
            const parent = h.parent();
            const failed = h.store.findQueueEntryById(parent.meshId, f.failedId!)!;
            const attempt = h.store.turnStore().getAttempt(failed.attemptId!)!;
            const acceptedAt = f.endAt + 10;
            const requeuedAt = new Date(acceptedAt + 10).toISOString();
            const terminalAt = acceptedAt + 50;
            // Reproduce the exact production state after requeueTaskForLedgerReclaim + reclaim_budget_exhausted.
            const reclaimedAttempt = {
                ...attempt,
                acceptedAt,
                generation: 3,
                reclaimCount: 3,
                dispatchNonce: 1,
                prevGeneration: { sessionId: attempt.sessionId, consumed: false },
                terminal: { ...attempt.terminal!, at: terminalAt },
                data: {
                    writerStop: {
                        requestId: 'stop-proof-reclaimed',
                        reason: 'assigned_stranded_dispatch_unconfirmed' as const,
                        requestedAt: terminalAt - 5,
                        tries: 1,
                        escalated: false,
                        confirmed: true,
                    },
                },
            };
            h.store.turnStore().upsertAttempt(reclaimedAttempt, terminalAt);
            const reclaimedChild = {
                ...failed,
                status: 'failed' as const,
                targetNodeId: h.nodeId,
                dispatchNonce: 4,
                requeuedAt,
                requeueReason: 'assigned_stranded_dispatch_unconfirmed',
                autoLaunch: { status: 'skipped' as const, reason: 'node_has_live_session_pending_claim', nodeId: h.nodeId, updatedAt: requeuedAt },
            };
            delete reclaimedChild.attemptId;
            delete reclaimedChild.assignedNodeId;
            delete reclaimedChild.assignedSessionId;
            delete reclaimedChild.assignedProviderType;
            h.store.updateQueueEntry(reclaimedChild);
            const expectedParentRevision = h.parent().revision!;
            const inspect = { ...f.inspect, expectedParentRevision };
            const request = { ...f.request, expectedParentRevision };

            // Positive dry-run: settled reclaimed-then-failed child is accepted and preserved.
            const childBefore = h.store.findQueueEntryById(parent.meshId, failed.id)!;
            const ledgerBefore = h.store.turnStore().listAttemptsForTask(parent.meshId, failed.id);
            const preview = await ingress.call(inspect);
            expect(preview, JSON.stringify(preview)).toMatchObject({
                success: true, v: 2, dryRun: true, ownerAuthorizationRequired: true,
                round: 2, preservedFailedChildIds: [failed.id], preservedCompletedChildIds: [],
            });

            // Negative controls: each unsettled or inconsistent shape stays refused with review_prior_evidence_unsettled.
            const expectUnsettledChild = async (childPatch: Partial<typeof reclaimedChild>, attemptPatch: Partial<typeof reclaimedAttempt> = {}) => {
                h.store.turnStore().upsertAttempt({ ...reclaimedAttempt, ...attemptPatch }, terminalAt);
                h.store.updateQueueEntry({ ...reclaimedChild, ...childPatch });
                expect(await ingress.call(inspect)).toMatchObject({ error: 'review_prior_evidence_unsettled' });
                h.store.turnStore().upsertAttempt(reclaimedAttempt, terminalAt);
                h.store.updateQueueEntry(reclaimedChild);
            };
            await expectUnsettledChild({}, { reclaimCount: 0 });
            await expectUnsettledChild({ dispatchNonce: 1 });
            await expectUnsettledChild({ dispatchNonce: 5 });
            await expectUnsettledChild({ dispatchNonce: undefined });
            await expectUnsettledChild({ dispatchNonce: undefined }, { dispatchNonce: null });
            await expectUnsettledChild({ dispatchNonce: 0 }, { dispatchNonce: null });
            await expectUnsettledChild({ dispatchNonce: 4 }, { dispatchNonce: null });
            await expectUnsettledChild({ requeuedAt: undefined });
            await expectUnsettledChild({ requeuedAt: new Date(terminalAt + 10).toISOString() });
            await expectUnsettledChild({ assignedSessionId: attempt.sessionId });
            await expectUnsettledChild({ targetNodeId: 'node_foreign' });
            await expectUnsettledChild({ autoLaunch: { status: 'started', sessionId: 'other-reviewer', nodeId: h.nodeId, updatedAt: requeuedAt } });
            await expectUnsettledChild({}, { data: { writerStop: { ...reclaimedAttempt.data.writerStop, settledBy: 'unreachable_bound' } } });
            await expectUnsettledChild({}, { terminal: { ...reclaimedAttempt.terminal, reason: 'hard_ceiling' } });

            // Negative control: distinct previous-generation session still GENERATING stays refused.
            h.store.turnStore().upsertAttempt({ ...reclaimedAttempt, prevGeneration: { sessionId: 'prior-gen-reviewer', consumed: true } }, terminalAt);
            const activity = vi.spyOn(h.ports, 'writerActivity').mockImplementation(id => id === 'prior-gen-reviewer' ? 'GENERATING' : 'UNKNOWN');
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_prior_evidence_unsettled' });
            activity.mockRestore();
            h.store.turnStore().upsertAttempt(reclaimedAttempt, terminalAt);

            // Narrowed refusal: when the failed reviewer IS settled but the source writer only has an orphan_snapshot
            // (no host exit tombstone), dry-run narrows cleanly from review_prior_evidence_unsettled to review_source_stop_unproven.
            const savedTombstone = fs.readFileSync(f.stopPath, 'utf8');
            const savedRuntime = fs.readFileSync(f.runtimePath, 'utf8');
            fs.unlinkSync(f.stopPath);
            fs.writeFileSync(f.runtimePath, JSON.stringify({
                record: {
                    ...JSON.parse(savedRuntime).record,
                    termination: undefined,
                    meta: { restoredFromStorage: true, runtimeRecoveryState: 'orphan_snapshot' },
                },
            }));
            expect(await ingress.call(inspect)).toMatchObject({ error: 'review_source_stop_unproven' });
            fs.writeFileSync(f.stopPath, savedTombstone);
            fs.writeFileSync(f.runtimePath, savedRuntime);

            // Re-preview after negative-control mutations (which bumped failed-child revision in SQLite) before applying.
            const applyPreview = await ingress.call(inspect);
            expect(applyPreview, JSON.stringify(applyPreview)).toMatchObject({
                success: true, v: 2, dryRun: true, ownerAuthorizationRequired: true,
                round: 2, preservedFailedChildIds: [failed.id], preservedCompletedChildIds: [],
            });
            const childBeforeApply = h.store.findQueueEntryById(parent.meshId, failed.id)!;
            const ledgerBeforeApply = h.store.turnStore().listAttemptsForTask(parent.meshId, failed.id);
            // Apply, restart replay, and independent claim preserve the failed child immutably.
            const apply = { ...request, dryRun: false, expectedFingerprint: applyPreview.fingerprint, expectedArtifactDigest: applyPreview.artifactDigest };
            const applied = await ingress.call(apply);
            expect(applied, JSON.stringify(applied)).toMatchObject({ success: true, dryRun: false, round: 2 });
            __resetMeshRuntimeStoreForTests();
            const store = MeshRuntimeStore.getInstance();
            const replayed = await ingress.call(apply);
            expect(replayed, JSON.stringify(replayed)).toMatchObject({ success: true, idempotentReplay: true, reviewTaskId: applied.reviewTaskId });
            expect(store.findQueueEntryById(parent.meshId, failed.id)).toEqual(childBeforeApply);
            expect(store.turnStore().listAttemptsForTask(parent.meshId, failed.id)).toEqual(ledgerBeforeApply);
            const context = { workspace: h.ws, machineId: 'test-machine', repoIdentity: h.mesh.repoIdentity, reviewWriterActivity: () => 'UNKNOWN' as const };
            expect(store.claimNextQueueTask(h.mesh.id, h.nodeId, 'fresh-reviewer', [], { physicalContext: context, providerType: 'claude-cli' }))
                .toMatchObject({ id: applied.reviewTaskId, assignedSessionId: 'fresh-reviewer' });
        } finally { ingress.stop(); h.dispose(); }
    });

    function installFixtureReplay(h: ReturnType<typeof setupBeforeChild>) {
        const parent = h.parent();
        const base = parent.stageState!.baseSha;
        const head = h.request.expectedHeadSha;
        const scope = stageDiffScope({ meshId: parent.meshId, taskId: parent.id, missionId: parent.missionId,
            round: 1, originDaemonId: 'test-machine', base, head }, stageDiffSources(h.ws, base, head, h.ports.git));
        expect(() => previewStageSourceGenerated(scope)).toThrow('review_source_generated_producer_authority');
        const objects = createStageSourceGeneratedGit(h.git('rev-parse', '--absolute-git-dir'), h.git('-C', 'oss', 'rev-parse', '--absolute-git-dir'));
        const directory = path.join(testConfigDir, 'stage-vendor-replay');
        fs.mkdirSync(path.join(directory, 'outputs'), { recursive: true, mode: 0o700 });
        const keys = generateKeyPairSync('ed25519');
        const write = (file: string, bytes: string | Buffer) => fs.writeFileSync(file, bytes, { mode: 0o600 });
        const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
        write(path.join(directory, 'authority.pem'), keys.publicKey.export({ type: 'spki', format: 'pem' }));
        for (const [side, rootSha] of [['before', base], ['after', head]] as const) {
            const snapshot = path.join(directory, rootSha);
            fs.mkdirSync(snapshot, { mode: 0o700 });
            const input = stageVendorReplayInputs(objects, scope, side);
            const outputs = input.outputs.map(({ repo, path: file, oid, mode }) => {
                const bytes = objects.blob(repo, oid, 1024);
                const sha256 = sha(bytes);
                write(path.join(directory, 'outputs', sha256), bytes);
                return { repo, path: file, mode, sha256, bytes: bytes.length };
            });
            const log = 'Offline replay fixture\n';
            const raw = Buffer.from(JSON.stringify({ version: 1, recipe: 'adhdev-combined-vendor', rootSha,
                inputGraphSha256: input.inputGraphSha256, configSha256: input.configSha256,
                toolchainSha256: sha('fixture toolchain'), buildLogSha256: sha(log), outputs }));
            write(path.join(snapshot, 'build.log'), log);
            write(path.join(snapshot, 'receipt.json'), raw);
            write(path.join(snapshot, 'receipt.sig'), sign(null, raw, keys.privateKey));
        }
        expect(previewStageSourceGenerated(scope).inventory.filter(entry => entry.kind === 'generated')).toHaveLength(1);
    }

    it('resumes the first independent review after the official input-recovery revision reports blocked', async () => {
        const h = setupBeforeChild('unsigned');
        const ingress = recoveryIngress();
        try {
            const initial = h.parent();
            const selfCheck = h.ports.artifacts.register({ meshId: initial.meshId, taskId: initial.id, missionId: initial.missionId,
                kind: 'self_check', title: 'Self-check: passed', ext: '.md', content: h.body, operationKey: 'self_check-r0-b0' });
            if (!selfCheck.ok) throw new Error(selfCheck.code);
            h.store.updateQueueEntry({ ...initial, status: 'assigned', ownershipScope: undefined,
                stageState: { ...initial.stageState!, round: 1, artifacts: { ...initial.stageState!.artifacts, selfCheck: [selfCheck.artifactId] },
                    blockedDetail: 'review_diff_capture_blocked: review_source_generated_producer_authority.' } });
            expect(commitTaskTerminal({ meshId: h.mesh.id, taskId: initial.id, status: 'blocked', source: 'queue_policy',
                reason: 'stage_blocked', envelope: { finalSummary: 'Implemented.\nblocked: review_unavailable — review_diff_capture_blocked: review_source_generated_producer_authority.',
                    evidence: { stage: { phase: 'done', rounds: 1, blockedReason: 'review_unavailable' } } } }).committed).toBe(true);
            expect(await ingress.decide(h.request, 'revise_once')).toMatchObject({ success: true });
            const pending = h.parent();
            expect(pending).toMatchObject({ status: 'pending', stageState: { phase: 'revising', round: 1, reviewRevisions: 1, selfCheck: 'passed' } });
            const attempt = seedMeshAttempt({ meshId: h.mesh.id, taskId: initial.id, attemptNo: 1,
                nodeId: h.nodeId, sessionId: 'impl', providerType: 'codex-cli', stage: 'generating' });
            const dispatchNonce = pending.dispatchNonce! + 1;
            h.store.turnStore().upsertAttempt({ ...attempt, ownerDaemonId: 'test-machine', dispatchNonce }, attempt.acceptedAt);
            h.store.updateQueueEntry({ ...pending, status: 'assigned', attemptId: attempt.attemptId, dispatchNonce,
                assignedNodeId: h.nodeId, assignedSessionId: 'impl', assignedProviderType: 'codex-cli' });
            const ledger = createMeshRuntimeTurnLedger({ selfDaemonId: 'test-machine', publisher: null });
            setActiveTurnLedger(ledger);
            const binding = { meshId: h.mesh.id, taskId: initial.id, sessionId: 'impl', nodeId: h.nodeId, attemptId: attempt.attemptId };
            const { token } = mintWorkerTaskToken(binding);
            const identity = { ...binding, token };
            const blocked = { outcome: 'blocked' as const, summary: 'Source receipt unavailable.', blockers: ['Restore source replay authority.'] };
            expect(acceptWorkerCompletionReport({ token: identity.token }, blocked)).toMatchObject({ accepted: true });
            expect(ledger.observe({ kind: 'turn_end', strength: 'genuine', reportExpected: true, source: 'completion_flush_genuine',
                eventId: 'revision-idle', at: Date.now(), observedBy: 'test-machine', sessionId: attempt.sessionId,
                attemptRef: { attemptId: attempt.attemptId, generation: attempt.generation } }).rule).toBe('R9t');
            expect(h.store.turnStore().getAttempt(attempt.attemptId)).toMatchObject({ state: 'blocked',
                terminal: { outcome: 'blocked', reason: 'worker_reported', source: 'completion_flush_genuine' } });
            const before = h.parent();
            expect(before).toMatchObject({ status: 'blocked', stageState: { phase: 'revising', round: 1, selfCheckBounces: 0, selfCheck: 'passed', reviewTaskIds: [] } });
            expect(before.stageState!.blockedReason).toBeUndefined();
            expect(await ingress.decide(h.request, 'rereview')).toMatchObject({ success: false, error: 'stage_task_not_blocked' });
            installFixtureReplay(h);
            const request = () => ({ ...h.request, reviewerProvider: 'antigravity-cli', expectedParentRevision: h.parent().revision! });
            const initialPreview = await ingress.call(request());
            expect(initialPreview, JSON.stringify(initialPreview)).toMatchObject({ success: true, round: 1, inputArtifactIds: [] });
            expect(h.parent()).toEqual(before);
            expect(await ingress.call({ ...request(), ownerAnswerRevision: 2 })).toMatchObject({ error: 'review_owner_authorization_required' });
            expect(await ingress.call({ ...request(), expectedParentRevision: before.revision! - 1 })).toMatchObject({ error: 'stale_review_recovery_cas' });
            expect(await ingress.call({ ...request(), reviewerProvider: 'codex-cli' })).toMatchObject({ error: 'review_independence_required' });
            h.workerState.status = 'generating';
            expect(await ingress.call(request())).toMatchObject({ error: 'review_input_busy' });
            h.workerState.status = 'idle';
            const openWriter = seedMeshAttempt({ meshId: h.mesh.id, taskId: 'competing-writer', nodeId: h.nodeId,
                sessionId: 'other-writer', stage: 'generating' });
            expect(await ingress.call(request())).toMatchObject({ error: 'review_input_busy' });
            advanceSeededAttempt(openWriter.attemptId, 'completed');
            h.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'head drift');
            expect(await ingress.call(request())).toMatchObject({ error: 'review_input_head_changed' });
            h.git('checkout', '--detach', h.request.expectedHeadSha);

            const update = async (patch: Partial<typeof before>, error: string) => {
                h.store.updateQueueEntry({ ...before, ...patch });
                expect(await ingress.call(request())).toMatchObject({ error });
                h.store.updateQueueEntry(before);
            };
            await update({ attemptId: h.impl.attemptId }, 'review_source_attempt_mismatch');
            await update({ dispatchNonce: dispatchNonce - 1 }, 'review_source_attempt_mismatch');
            await update({ targetNodeId: 'other-node' }, 'review_source_attempt_mismatch');
            await update({ stageState: { ...before.stageState!, selfCheckBounces: 1 } }, 'terminal_blocked_stage_review_required');
            await update({ stageState: { ...before.stageState!, openFindingIds: ['finding'] } }, 'terminal_blocked_stage_review_required');
            await update({ stageState: { ...before.stageState!, lastVerdict: 'approve' } }, 'terminal_blocked_stage_review_required');
            const existing = enqueueTask(h.mesh.id, 'existing child', { difficulty: 'medium', stageChild: {
                parentTaskId: before.id, round: 1, review: { sourceTaskId: before.id, independence: 'different_provider' },
            } });
            for (const status of ['assigned', 'completed'] as const) {
                h.store.updateQueueEntry({ ...existing, status });
                await update({ stageState: { ...before.stageState!, reviewTaskIds: [existing.id] } }, 'terminal_blocked_stage_review_required');
            }
            expect(await ingress.call(request())).toMatchObject({ error: 'terminal_blocked_stage_review_required' });
            h.store.db.prepare('DELETE FROM mesh_queue WHERE mesh_id = ? AND id = ?').run(h.mesh.id, existing.id);
            const snapshot = h.store.getQueueEntries(h.mesh.id);
            const checkPath = path.join(path.dirname(h.retainedFile), 'self_check-r0-b0.md');
            fs.writeFileSync(checkPath, `${h.body}changed`);
            expect(await ingress.call(request())).toMatchObject({ error: expect.stringContaining('review_input_artifact_hash') });
            fs.writeFileSync(checkPath, h.body);
            const preview = await ingress.call(request());
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, round: 1, inputArtifactIds: [] });
            expect(h.store.getQueueEntries(h.mesh.id)).toEqual(snapshot);
            expect(new ArtifactStore(h.store.db).listBySession(`stage:${before.id}`).map(row => row.artifactId)).toEqual([selfCheck.artifactId]);

            const apply = { ...request(), dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest };
            const results = await Promise.all([ingress.call(apply), ingress.call(apply)]);
            const [applied] = results.filter(result => result.success);
            expect(results.filter(result => result.success)).toHaveLength(1);
            expect(applied, JSON.stringify(applied)).toMatchObject({ success: true, round: 1 });
            expect(results.find(result => !result.success)).toMatchObject({ success: false });
            const parent = h.parent();
            expect(parent).toMatchObject({ status: 'assigned', stageState: { phase: 'awaiting_review', round: 1,
                reviewRevisions: 1, selfCheckBounces: 0, selfCheck: 'passed', stageHeads: before.stageState!.stageHeads,
                artifacts: { selfCheck: [selfCheck.artifactId] }, reviewTaskIds: [applied.reviewTaskId] } });
            const child = h.store.findQueueEntryById(h.mesh.id, applied.reviewTaskId)!;
            expect(child).toMatchObject({ status: 'pending', readonly: true, difficulty: 'medium', stageRound: 1,
                review: { independence: 'different_provider', sourceTaskId: parent.id } });
            const context = { workspace: child.reviewerWorkspace!.path, machineId: 'test-machine', reviewWriterActivity: () => 'IDLE_CONFIRMED' as const };
            expect(child.routingPreferences?.providers).toEqual(['antigravity-cli']);
            expect(child.inputArtifactIds).toContain(selfCheck.artifactId);
            expect(reviewRoutingRefusal(child, parent, 'antigravity-cli', context, [], 'reviewer', h.store, h.store)).toBeUndefined();
            expect(reviewRoutingRefusal(child, parent, 'codex-cli', context, [], 'reviewer', h.store, h.store)).toBe('review_independence_required');
            expect(await ingress.call(apply)).toMatchObject({ success: false });
            expect(acceptWorkerCompletionReportForIdentity(identity, blocked, {})).toMatchObject({ accepted: false });
            expect(applyTaskTerminalInTxn({ meshId: h.mesh.id, taskId: parent.id, attemptId: attempt.attemptId,
                status: 'blocked', occurredAtMs: Date.now() })).toMatchObject({ transitioned: false });
            expect(h.parent()).toEqual(parent);
        } finally { setActiveTurnLedger(null); ingress.stop(); h.dispose(); }
    });

    it('routes public pre-child recovery through the host and keeps owner, CAS and strict DTO refusals', async () => {
        const h = setupBeforeChild();
        const ingress = recoveryIngress();
        try {
            const before = h.store.getQueueEntries(h.mesh.id);
            const preview = await ingress.call(h.request);
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, v: 2, dryRun: true, inputArtifactIds: [], interactionId: expect.any(String) });
            expect(preview.interactionId).not.toBe('');

            const spoofedMetadata = { _interactionId: ' ', _commandSource: 'p2p', _meshSenderDaemonId: 'test-machine' };
            const badOwner = await ingress.call({ ...h.request, ownerAnswerRevision: h.request.ownerAnswerRevision + 1 }, spoofedMetadata);
            expect(badOwner).toMatchObject({ success: false, error: 'review_owner_authorization_required' });
            expect(badOwner.interactionId).toBeTruthy();
            expect(badOwner.interactionId).not.toBe(spoofedMetadata._interactionId);
            expect(ingress.onCommandExecuted).toHaveBeenLastCalledWith(expect.objectContaining({ source: 'ipc', interactionId: badOwner.interactionId }));
            expect(await ingress.call({ ...h.request, expectedParentRevision: h.request.expectedParentRevision + 1 })).toMatchObject({ success: false, error: 'stale_review_recovery_cas' });

            for (const extra of [{ force: true }, { _unknownBusinessField: true }]) {
                expect(await ingress.call(h.request, extra)).toMatchObject({ success: false, error: 'invalid_stage_review_recovery' });
            }
            meshConfigMocks.getMesh.mockReturnValue({ ...h.mesh, meshHost: { role: 'member', hostDaemonId: 'other-daemon' } });
            expect(await ingress.call(h.request, spoofedMetadata)).toMatchObject({ success: false, code: 'mesh_host_required' });
            expect(h.store.getQueueEntries(h.mesh.id)).toEqual(before);
        } finally { ingress.stop(); h.dispose(); }
    });

    it.each(['root', 'oss'] as const)('reopens a %s parent with one independent child and readable inputs after SQLite reopen', async mode => {
        const h = setupBeforeChild(mode);
        try {
            const before = h.parent();
            const preview = await h.call();
            expect(preview, JSON.stringify(preview)).toMatchObject({ success: true, dryRun: true, round: 2, inputArtifactIds: [] });
            expect(h.parent()).toEqual(before);
            const payload = { dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest };
            const applied = await h.call(payload);
            expect(applied, JSON.stringify(applied)).toMatchObject({ success: true, dryRun: false, round: 2 });
            expect(await h.call(payload)).toMatchObject({ success: false });
            expect(fs.readFileSync(h.retainedFile, 'utf8')).toBe(h.body);
            __resetMeshRuntimeStoreForTests();
            const parent = h.parent();
            const store = MeshRuntimeStore.getInstance();
            expect(parent).toMatchObject({ status: 'assigned', stageState: { phase: 'awaiting_review', selfCheck: 'passed',
                released: false, reviewTaskIds: [applied.reviewTaskId] } });
            const child = store.findQueueEntryById(parent.meshId, applied.reviewTaskId)!;
            expect(child).toMatchObject({ readonly: true, status: 'pending', origin: 'stage', stageRole: 'review', stageRound: 2,
                review: { independence: 'different_provider', sourceTaskId: parent.id } });
            const reviewerWorkspace = child.reviewerWorkspace?.path ?? h.ws;
            if (mode === 'oss') expect(reviewerWorkspace).not.toBe(h.ws);
            expect(currentStageReviewScope(parent, child)?.worktree).toBe(reviewerWorkspace);
            expect(reviewRoutingRefusal(child, parent, 'codex-cli', undefined)).toBe('review_independence_required');
            const attempt = seedMeshAttempt({ meshId: parent.meshId, taskId: child.id, stage: 'consumed', nodeId: h.nodeId,
                sessionId: 'reviewer', providerType: 'claude-cli' });
            store.updateQueueEntry({ ...child, status: 'assigned', assignedSessionId: 'reviewer',
                assignedNodeId: h.nodeId, assignedProviderType: 'claude-cli', attemptId: attempt.attemptId });
            const { token } = mintWorkerTaskToken({ ...attempt, meshId: parent.meshId, taskId: child.id, nodeId: h.nodeId });
            const ctx = { deps: { statusInstanceId: 'test-machine', sessionRegistry: { get: () => ({ workspace: reviewerWorkspace }) } },
                getMeshForCommand: async () => h.mesh } as any;
            const read = (artifactId: string) => artifactHandlers.artifact_read(ctx, { token, artifactId });
            expect(await read(parent.stageState!.artifacts.selfCheck[0])).toMatchObject({ success: true, content: expect.stringContaining('Original retained evidence') });
            const diffId = parent.stageState!.artifacts.diff[0];
            if (mode === 'oss') {
                expect(await read(diffId)).toMatchObject({ success: true, content: expect.stringContaining('adhdev-stage-source-generated') });
                const chunkId = child.inputArtifactIds!.find(id => id !== diffId && id !== parent.stageState!.artifacts.selfCheck[0])!;
                expect(await read(chunkId)).toMatchObject({ success: true, content: expect.stringContaining('+recoverable change') });
            } else {
                expect(await read(diffId)).toMatchObject({ success: true, content: expect.stringContaining('+recoverable change') });
            }
            expect(await read('ungranted')).toMatchObject({ success: false });
            const foreign = mintWorkerTaskToken({ ...attempt, meshId: parent.meshId, taskId: child.id,
                nodeId: h.nodeId, sessionId: 'other-worker' });
            expect(await artifactHandlers.artifact_read(ctx, { token: foreign.token, artifactId: diffId })).toMatchObject({ success: false });
        } finally { h.dispose(); }
    });

    it('refuses generated output without the installed host attestation and leaves formal inputs absent', async () => {
        const h = setupBeforeChild('unsigned');
        try {
            const before = h.parent();
            expect(await h.call()).toMatchObject({ error: 'review_source_generated_producer_authority' });
            expect(h.parent()).toEqual(before);
            expect(new ArtifactStore(h.store.db).listBySession(`stage:${before.id}`)).toEqual([]);
        } finally { h.dispose(); }
    });

    it('fails closed for missing or changed evidence, stale attempts, dirty checkout, foreign scope, wrong round, and duplicate children', async () => {
        const h = setupBeforeChild();
        try {
            const original = h.parent();
            const preview = await h.call();
            expect(preview.success, JSON.stringify(preview)).toBe(true);
            expect(await h.call({ expectedWorkspace: path.dirname(h.ws) })).toMatchObject({ error: 'review_workspace_mismatch' });
            expect(await h.call({ expectedHeadSha: 'a'.repeat(40) })).toMatchObject({ success: false });
            h.git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'head drift');
            expect(await h.call()).toMatchObject({ error: 'review_input_head_changed' });
            h.git('checkout', '--detach', h.request.expectedHeadSha);
            expect(await h.call({ inputArtifactIds: ['art_worker_markdown'] })).toMatchObject({ success: false });
            expect(await h.call({ expectedParentRevision: h.request.expectedParentRevision + 1 })).toMatchObject({ error: 'stale_review_recovery_cas' });
            fs.writeFileSync(path.join(h.ws, 'feature.txt'), 'dirty');
            expect(await h.call()).toMatchObject({ error: 'review_input_dirty' });
            fs.writeFileSync(path.join(h.ws, 'feature.txt'), 'recoverable change\n');
            fs.writeFileSync(h.retainedFile, h.body + 'changed');
            expect(await h.call({ dryRun: false, expectedFingerprint: preview.fingerprint, expectedArtifactDigest: preview.artifactDigest }))
                .toMatchObject({ error: 'review_artifact_digest_changed' });
            fs.renameSync(h.retainedFile, h.retainedFile + '.missing');
            expect(await h.call()).toMatchObject({ error: 'review_self_check_evidence_missing' });
            fs.renameSync(h.retainedFile + '.missing', h.retainedFile);
            const update = async (patch: Partial<typeof original>, error: string) => {
                h.store.updateQueueEntry({ ...original, ...patch });
                expect(await h.call({ expectedParentRevision: h.parent().revision })).toMatchObject({ error });
                h.store.updateQueueEntry(original);
            };
            await update({ stageState: { ...original.stageState!, round: 3 } }, 'terminal_blocked_stage_review_required');
            await update({ status: 'assigned' }, 'terminal_blocked_stage_review_required');
            await update({ attemptId: 'older-attempt' }, 'review_source_attempt_mismatch');
            await update({ assignedSessionId: 'other-worker' }, 'review_source_attempt_mismatch');
            await update({ ownershipScope: { ...original.ownershipScope!, repoIdentity: 'foreign/repo' } }, 'review_workspace_mismatch');
            enqueueTask(original.meshId, 'unexpected child', { difficulty: 'medium', stageChild: { parentTaskId: original.id, round: 2,
                review: { sourceTaskId: original.id, independence: 'different_provider' } } });
            expect(await h.call({ expectedParentRevision: h.parent().revision })).toMatchObject({ error: 'terminal_blocked_stage_review_required' });
            expect(h.parent().stageState!.reviewTaskIds).toEqual([]);
        } finally { h.dispose(); }
    });
});
