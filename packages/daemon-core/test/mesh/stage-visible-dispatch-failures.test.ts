// Scoped production-entry tests for visible managed stage dispatch failures:
// - definite pre-dispatch failure on send_revision (live rc.16 review_source_generated_checkout)
// - definite pre-child failure on awaiting_review / create_review_child
// - normal revision & review dispatch (happy path)
// - ambiguous observation, active writer, waiting_approval, CAS, and no automatic grant burn
// - duplicate / restart convergence and preserved known transient retry behavior
// - safe bounded external reason (no credentials / log dumps) and mesh_status projection

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';

const testTmpDir = path.join(fs.realpathSync.native(tmpdir()), `adhdev-stage-dispatch-${randomUUID().slice(0, 8)}`);
const testConfigDir = path.join(testTmpDir, '.adhdev');
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => { if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true }); return testConfigDir; },
    loadConfig: () => ({ machineId: 'host-daemon' } as any),
    getMachineId: () => 'host-daemon',
    getMachineNickname: () => null,
}));
const meshConfigMocks = vi.hoisted(() => ({ getMesh: vi.fn(), getMeshByRepo: vi.fn(), listMeshes: vi.fn(() => [] as any[]) }));
vi.mock('../../src/config/mesh-config.js', () => ({
    getMesh: meshConfigMocks.getMesh,
    getMeshByRepo: meshConfigMocks.getMeshByRepo,
    listMeshes: meshConfigMocks.listMeshes,
}));
vi.mock('../../src/config/mesh-config-routing.js', async (importOriginal) => ({
    ...(await importOriginal<any>()),
    getDifficultyBrains: vi.fn(() => undefined),
}));

import { ArtifactStore, registerSessionArtifact } from '../../src/artifacts/artifact-store.js';
import { __clearMeshQueueForTests, __resetMeshRuntimeStoreForTests, enqueueTask, getQueue } from '../../src/mesh/mesh-work-queue.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { bindMeshNoticeRuntime } from '../../src/mesh/turn-ledger/deliver.js';
import { StagePipelineRuntime } from '../../src/mesh/stage-pipeline-runtime.js';
import { __resetStageReportStashForTests, stashStageReport } from '../../src/mesh/stage-report-stash.js';
import { createProductionStagePorts, setStageArtifactRegistrar, setStagePorts } from '../../src/mesh/stage-ports-default.js';
import { setStageGeneratedRecipe } from '../../src/mesh/stage-source-generated-provider.js';
import { classifyStageEffectFailure } from '../../src/mesh/stage-effect-failures.js';
import { seedMeshAttempt } from '../helpers/turn-attempt-seed.js';
import { DaemonCommandRouter } from '../../src/commands/router.js';

const dirs: string[] = [];
let currentMesh: string | undefined;

afterEach(() => {
    if (currentMesh) __clearMeshQueueForTests(currentMesh);
    currentMesh = undefined;
    meshConfigMocks.getMesh.mockReset();
    meshConfigMocks.listMeshes.mockReturnValue([]);
    bindMeshNoticeRuntime(null);
    setStageArtifactRegistrar(null);
    setStagePorts({ selfCheck: undefined, reviewerWorkspace: undefined });
    setStageGeneratedRecipe(undefined);
    __resetStageReportStashForTests();
    __resetMeshRuntimeStoreForTests();
    dirs.splice(0).forEach(d => fs.rmSync(d, { recursive: true, force: true }));
    try { fs.rmSync(testTmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'protocol.file.allow=always', ...args], {
        cwd, stdio: 'pipe', windowsHide: true, encoding: 'utf8',
    }).trim();
}

function createRootWithOssFixture() {
    const baseDir = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), 'stage-vis-'));
    dirs.push(baseDir);
    const ossOrigin = path.join(baseDir, 'oss-origin');
    const ws = path.join(baseDir, 'workspace');
    fs.mkdirSync(ossOrigin, { recursive: true });
    fs.mkdirSync(ws, { recursive: true });

    git(ossOrigin, 'init', '-b', 'main');
    fs.writeFileSync(path.join(ossOrigin, 'src.ts'), 'export const v = 1;\n');
    git(ossOrigin, 'add', '.');
    git(ossOrigin, 'commit', '-m', 'oss base');

    git(ws, 'init', '-b', 'main');
    git(ws, 'submodule', 'add', ossOrigin, 'oss');
    fs.writeFileSync(path.join(ws, 'root.txt'), 'base\n');
    git(ws, 'add', '.');
    git(ws, 'commit', '-m', 'root base');
    const baseSha = git(ws, 'rev-parse', 'HEAD');

    const ossDir = path.join(ws, 'oss');
    fs.writeFileSync(path.join(ossDir, 'src.ts'), 'export const v = 2;\n');
    git(ossDir, 'add', '.');
    git(ossDir, 'commit', '-m', 'oss change');
    git(ws, 'add', 'oss');
    git(ws, 'commit', '-m', 'pin oss change');
    const headSha = git(ws, 'rev-parse', 'HEAD');
    return { ws, ossDir, baseSha, headSha };
}

interface SetupOpts {
    writerStatus?: 'idle' | 'generating' | 'absent';
    attemptStage?: 'completed' | 'waiting_approval' | 'generating';
    attemptTerminalReason?: string;
    attemptTerminalStrength?: 'tool_report' | 'genuine';
    maxRevisions?: 0 | 1 | 2 | 3;
}

function setupProductionRuntime(opts: SetupOpts = {}) {
    const repo = createRootWithOssFixture();
    currentMesh = `mesh_vis_${randomUUID().slice(0, 8)}`;
    const mesh = {
        id: currentMesh,
        name: 'vis-mesh',
        repoIdentity: 'fixture/vis-repo',
        defaultBranch: 'main',
        nodes: [{ id: 'node_a', daemonId: 'host-daemon', workspace: repo.ws }],
    };
    meshConfigMocks.getMesh.mockReturnValue(mesh);
    meshConfigMocks.listMeshes.mockReturnValue([mesh]);

    const notices: Array<{ eventId: string; event: string; message: string; status?: string }> = [];
    const seenEventIds = new Set<string>();
    bindMeshNoticeRuntime({
        notify: (n: any) => {
            const eventId = String(n.eventId ?? '');
            const queued = !seenEventIds.has(eventId);
            seenEventIds.add(eventId);
            if (queued) {
                notices.push({
                    eventId,
                    event: String(n.event ?? ''),
                    message: String(n.coordinatorMessage ?? ''),
                    status: n.metadataEvent?.status,
                });
            }
            return { eventId, queued };
        },
        retract: () => 0,
    } as any);

    const store = MeshRuntimeStore.getInstance();
    const artifactStore = new ArtifactStore(store.db);
    setStageArtifactRegistrar((input) => registerSessionArtifact(artifactStore, {
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        path: input.path,
        taskId: input.taskId,
        meshId: input.meshId,
        ...(input.missionId ? { missionId: input.missionId } : {}),
        producerRole: input.producerRole as any,
        title: input.title,
        ...(input.originDaemonId ? { originDaemonId: input.originDaemonId } : {}),
    }).record.artifactId);
    const selfCheckState = { status: 'passed' as 'passed' | 'failed', log: 'ok' };
    setStagePorts({
        selfCheck: { run: async () => ({ status: selfCheckState.status, log: selfCheckState.log }) },
    });

    const writerState = { status: opts.writerStatus ?? 'idle' };
    const components: any = {
        statusInstanceId: 'host-daemon',
        sessionRegistry: {
            has: (id: string) => id === 'sess-impl' && writerState.status !== 'absent',
        },
        instanceManager: {
            getInstance: (id: string) => {
                if (id !== 'sess-impl' || writerState.status === 'absent') return undefined;
                return {
                    getState: () => ({
                        instanceId: 'sess-impl',
                        status: writerState.status,
                        chatStatus: writerState.status,
                        settings: { meshNodeFor: currentMesh, meshNodeId: 'node_a', providerType: 'claude-cli' },
                    }),
                };
            },
            getByCategory: () => {
                if (writerState.status === 'absent') return [];
                return [{
                    settings: { meshNodeFor: currentMesh, meshNodeId: 'node_a', providerType: 'claude-cli' },
                    getState: () => ({
                        instanceId: 'sess-impl',
                        status: writerState.status,
                        chatStatus: writerState.status,
                        settings: { meshNodeFor: currentMesh, meshNodeId: 'node_a', providerType: 'claude-cli' },
                    }),
                }];
            },
        },
    };

    const parent = enqueueTask(currentMesh, 'implement visible dispatch failure fix', {
        taskMode: 'code_change',
        difficulty: 'medium',
        review: { max_revisions: opts.maxRevisions ?? 2, independence: 'different_provider' },
    } as any);
    const attemptId = 'att-impl-1';
    const stage = opts.attemptStage ?? 'completed';
    const attempt = seedMeshAttempt({
        meshId: currentMesh,
        taskId: parent.id,
        stage,
        nodeId: 'node_a',
        sessionId: 'sess-impl',
        providerType: 'claude-cli',
        attemptId,
    });
    store.turnStore().upsertAttempt({
        ...attempt,
        ownerDaemonId: 'host-daemon',
        dispatchNonce: 1,
        ...(stage === 'completed' ? {
            terminal: {
                outcome: 'completed' as const,
                reason: (opts.attemptTerminalReason ?? 'worker_reported') as any,
                strength: opts.attemptTerminalStrength ?? 'tool_report',
                source: (opts.attemptTerminalStrength ?? 'tool_report') === 'tool_report' ? 'worker_tool' as const : 'fsm_edge' as const,
                at: Date.now(),
            },
            data: {
                ...attempt.data,
                report: { generation: attempt.generation, outcome: 'completed' as const, summary: 'implemented candidate', at: Date.now() },
            },
        } : {}),
    }, Date.now());

    const row = store.findQueueEntryById(currentMesh, parent.id)!;
    Object.assign(row, {
        status: 'assigned',
        assignedNodeId: 'node_a',
        assignedSessionId: 'sess-impl',
        assignedProviderType: 'claude-cli',
        attemptId,
        dispatchNonce: 1,
    });
    row.stageState!.baseSha = repo.baseSha;
    store.updateQueueEntry(row);

    const ports = createProductionStagePorts(components);
    const runtime = new StagePipelineRuntime(ports);
    const readParent = () => store.findQueueEntryById(currentMesh!, parent.id)!;
    const readLatestOutput = () => store.db.prepare(
        'SELECT status, envelope_json FROM mesh_task_outputs WHERE mesh_id = ? AND task_id = ? ORDER BY version DESC LIMIT 1',
    ).get(currentMesh!, parent.id) as { status: string; envelope_json: string } | undefined;

    const completeImplementAndStartReview = async () => {
        stashStageReport(currentMesh!, parent.id, { outcome: 'completed', summary: 'implemented candidate', at: Date.now() });
        await runtime.onImplCompleted(currentMesh!, parent.id, attemptId);
        await runtime.idle();
    };

    const deliverReviewChangesRequested = async () => {
        const p = readParent();
        const childId = p.stageState!.reviewTaskIds.at(-1)!;
        const child = store.findQueueEntryById(currentMesh!, childId)!;
        Object.assign(child, {
            status: 'completed',
            assignedNodeId: 'node_a',
            assignedSessionId: 'sess-rev-1',
            assignedProviderType: 'codex-cli',
        });
        store.updateQueueEntry(child);
        stashStageReport(currentMesh!, childId, {
            outcome: 'completed',
            summary: 'found a major issue',
            review: {
                verdict: 'changes_requested',
                findings: [{ id: 'F1', severity: 'major', category: 'correctness', claim: 'fix edge case', evidence: 'read src.ts' }],
                checked: ['oss/src.ts'],
                notChecked: ['perf'],
            },
            at: Date.now(),
        });
        await runtime.onChildTerminal(currentMesh!, childId);
        await runtime.idle();
    };

    const claimAndFinishRevisionWithNewCommit = async (nextAttemptId: string) => {
        // Worker claims the pending revision, commits head2 on the checkout, and settles worker_reported.
        fs.writeFileSync(path.join(repo.ws, 'root.txt'), `revised-${nextAttemptId}\n`);
        git(repo.ws, 'add', 'root.txt');
        git(repo.ws, 'commit', '-m', `revision ${nextAttemptId}`);

        const p = readParent();
        const nextNonce = p.dispatchNonce ?? 2;
        const revAttempt = seedMeshAttempt({
            meshId: currentMesh!,
            taskId: parent.id,
            stage: 'completed',
            nodeId: 'node_a',
            sessionId: 'sess-impl',
            providerType: 'claude-cli',
            attemptId: nextAttemptId,
            attemptNo: 1,
        });
        store.turnStore().upsertAttempt({
            ...revAttempt,
            ownerDaemonId: 'host-daemon',
            dispatchNonce: nextNonce,
            terminal: {
                outcome: 'completed',
                reason: 'worker_reported' as any,
                strength: 'tool_report',
                source: 'worker_tool',
                at: Date.now(),
            },
            data: {
                ...revAttempt.data,
                report: { generation: revAttempt.generation, outcome: 'completed', summary: 'revised candidate', at: Date.now() },
            },
        }, Date.now());
        Object.assign(p, {
            status: 'assigned',
            assignedNodeId: 'node_a',
            assignedSessionId: 'sess-impl',
            assignedProviderType: 'claude-cli',
            attemptId: nextAttemptId,
            dispatchNonce: nextNonce,
        });
        store.updateQueueEntry(p);

        stashStageReport(currentMesh!, parent.id, { outcome: 'completed', summary: 'revised candidate', at: Date.now() });
        await runtime.onImplCompleted(currentMesh!, parent.id, nextAttemptId);
        await runtime.idle();
    };

    return {
        meshId: currentMesh,
        mesh,
        repo,
        store,
        ports,
        runtime,
        components,
        parentId: parent.id,
        attemptId,
        notices,
        writerState,
        selfCheckState,
        readParent,
        readLatestOutput,
        completeImplementAndStartReview,
        deliverReviewChangesRequested,
        claimAndFinishRevisionWithNewCommit,
    };
}

describe('managed stage visible pre-dispatch failures (production entrypoints)', () => {
    it('definite send_revision failure (live rc.16 review_source_generated_checkout) blocks immediately with exact safe reason, notice, and dashboard projection', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle' });
        await h.completeImplementAndStartReview();
        expect(h.readParent().stageState!.phase).toBe('awaiting_review');
        expect(h.readParent().stageState!.reviewTaskIds).toHaveLength(1);
        const origDiffs = [...h.readParent().stageState!.artifacts.diff];

        // Round 1 reviewer requests changes -> normal send_revision requeues pending.
        await h.deliverReviewChangesRequested();
        expect(h.readParent().status).toBe('pending');

        // Genuine pre-dispatch checkout mismatch during self-check revision dispatch
        // (e.g. out-of-band checkout drift before send_revision) -> blocks immediately with exact safe reason.
        h.selfCheckState.status = 'failed';
        h.selfCheckState.log = 'unit test failed';
        const origCapture = h.ports.queue.validateRevisionCapture;
        const captureSpy = vi.spyOn(h.ports.queue, 'validateRevisionCapture').mockImplementation((p) => {
            if (origCapture) origCapture(p);
            throw new Error('review_source_generated_checkout');
        });
        await h.claimAndFinishRevisionWithNewCommit('att-impl-2');
        captureSpy.mockRestore();

        const after = h.readParent();
        expect(after.status).toBe('blocked');
        expect(after.stageState!.phase).toBe('done');
        expect(after.stageState!.released).toBe(true);
        expect(after.stageState!.blockedReason).toBe('revision_dispatch_failed');
        expect(after.stageState!.blockedDetail).toMatch(/^review_source_generated_checkout:/);
        expect(after.stageState!.blockedDetail!.length).toBeLessThanOrEqual(300);
        expect(after.stageState!.blockedDetail).not.toContain(h.repo.ws);
        // Failed send_revision retained authorized pendingRevision without losing attempt or artifacts.
        expect(after.stageState!.pendingRevision).toEqual({ reason: 'self_check', counted: true });
        expect(after.attemptId).toBe('att-impl-2');
        expect(after.stageState!.artifacts.diff).toEqual(origDiffs);
        expect(after.stageState!.artifacts.verdict).toHaveLength(1);
        expect(after.stageState!.openFindings).toHaveLength(1);

        // Authoritative output envelope & coordinator notice both carry exact reason + next action.
        const out = h.readLatestOutput();
        expect(out?.status).toBe('blocked');
        const env = JSON.parse(out!.envelope_json);
        expect(env.evidence.stage.blockedReason).toBe('revision_dispatch_failed');
        expect(env.evidence.stage.blockedDetail).toMatch(/^review_source_generated_checkout:/);
        expect(env.final_summary).toContain('blocked: revision_dispatch_failed');
        expect(env.final_summary).toContain('mesh_task_stage_decide');
        expect(h.notices).toHaveLength(1);
        expect(h.notices[0]!.status).toBe('blocked');
        expect(h.notices[0]!.message).toContain('review_source_generated_checkout');
        expect(h.notices[0]!.message).toContain('mesh_task_stage_decide');

        // Dashboard mesh_status projection through the normal DaemonCommandRouter entrypoint
        // surfaces the blocked task and its stageState reason/detail.
        const router = new DaemonCommandRouter({
            commandHandler: { handle: vi.fn(async () => ({ success: false })) } as any,
            cliManager: { restoreHostedSessions: vi.fn(async () => {}) } as any,
            cdpManagers: new Map(),
            providerLoader: {} as any,
            instanceManager: {
                ...h.components.instanceManager,
                collectAllStates: () => [],
                listInstanceIds: () => [],
            } as any,
            detectedIdes: { value: [] },
            sessionRegistry: h.components.sessionRegistry,
            sessionHostControl: { listSessions: vi.fn(async () => []) } as any,
            statusInstanceId: 'host-daemon',
        });
        const statusRes: any = await router.execute('mesh_status', { meshId: h.meshId, refresh: true });
        expect(statusRes.success).toBe(true);
        const projected = statusRes.queue.tasks.find((t: any) => t.id === h.parentId);
        expect(projected).toBeDefined();
        expect(projected.status).toBe('blocked');
        expect(projected.stageState.blockedReason).toBe('revision_dispatch_failed');
        expect(projected.stageState.blockedDetail).toMatch(/^review_source_generated_checkout:/);
    });

    it('normal send_revision dispatch succeeds cleanly when checkout and artifacts are intact', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle' });
        await h.completeImplementAndStartReview();
        await h.deliverReviewChangesRequested();

        const after = h.readParent();
        expect(after.status).toBe('pending');
        expect(after.stageState!.phase).toBe('revising');
        expect(after.stageState!.released).toBeFalsy();
        expect(after.stageState!.blockedReason).toBeUndefined();
        expect(after.stageState!.reviewRevisions).toBe(1);
        expect(after.attemptId).toBeUndefined();
        expect(after.dispatchNonce).toBe(2);
        expect(after.targetSessionId).toBe('sess-impl');
        expect(after.requeuedAt).toBeTruthy();
        expect(after.inputArtifactIds?.length).toBeGreaterThanOrEqual(2);
        expect(h.notices).toHaveLength(0);
    });

    it('definite awaiting_review pre-child failure blocks immediately before review child creation', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle' });
        // Register the diff & prepare round 1, then remove the child and force a structured pre-child failure.
        await h.completeImplementAndStartReview();
        const p = h.readParent();
        // Reset back to awaiting_review with diff already registered, then drift checkout HEAD so
        // create_review_child fails in enqueueReviewChild (outside registerStageDiff wrapper) with review_source_generated_checkout.
        const firstChild = p.stageState!.reviewTaskIds[0]!;
        h.store.db.prepare('DELETE FROM mesh_queue WHERE id = ?').run(firstChild);
        p.stageState!.reviewTaskIds = [];
        p.stageState!.phase = 'awaiting_review';
        delete p.stageReviewInput;
        h.store.updateQueueEntry(p);

        fs.writeFileSync(path.join(h.repo.ws, 'root.txt'), 'drifted-before-child\n');
        git(h.repo.ws, 'add', 'root.txt');
        git(h.repo.ws, 'commit', '-m', 'drift before review child');

        await h.runtime.tick();
        await h.runtime.idle();

        const after = h.readParent();
        expect(after.status).toBe('blocked');
        expect(after.stageState!.phase).toBe('done');
        expect(after.stageState!.released).toBe(true);
        expect(after.stageState!.blockedReason).toBe('review_unavailable');
        expect(after.stageState!.blockedDetail).toMatch(/^review_source_generated_checkout:/);
        expect(after.stageState!.reviewTaskIds).toEqual([]);
        expect(h.notices).toHaveLength(1);
        expect(h.notices[0]!.status).toBe('blocked');
    });

    it('active writer or waiting_approval attempt prevents false block and duplicate dispatch', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle' });
        await h.completeImplementAndStartReview();
        await h.deliverReviewChangesRequested();

        // Revision commits head2 + self_check fails -> send_revision would hit review_source_generated_checkout,
        // BUT the implementer writer is still actively generating.
        h.selfCheckState.status = 'failed';
        h.selfCheckState.log = 'unit test failed';
        h.writerState.status = 'generating';
        await h.claimAndFinishRevisionWithNewCommit('att-impl-2');

        const activeAfter = h.readParent();
        expect(activeAfter.status).toBe('assigned');
        expect(activeAfter.stageState!.phase).toBe('revising');
        expect(activeAfter.stageState!.blockedReason).toBeUndefined();
        expect(h.notices).toHaveLength(0);

        // Also verify waiting_approval open attempt refuses requeue and never falsely blocks.
        h.writerState.status = 'idle';
        const approvalAttempt = seedMeshAttempt({
            meshId: h.meshId,
            taskId: h.parentId,
            stage: 'waiting_approval',
            nodeId: 'node_a',
            sessionId: 'sess-impl',
            providerType: 'claude-cli',
            attemptId: 'att-approval-3',
            attemptNo: 2,
        });
        h.store.turnStore().upsertAttempt({ ...approvalAttempt, ownerDaemonId: 'host-daemon' }, Date.now());
        await h.runtime.tick();
        await h.runtime.idle();

        expect(h.readParent().status).toBe('assigned');
        expect(h.readParent().stageState!.blockedReason).toBeUndefined();
        expect(h.notices).toHaveLength(0);
    });

    it('ambiguous UNKNOWN writer observation after worker_reported neither blocks nor double-dispatches', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle' });
        await h.completeImplementAndStartReview();
        await h.deliverReviewChangesRequested();

        // Revision commits head2 + self_check fails AND writer session is unobservable (UNKNOWN without turn_end/stop/exit proof).
        h.selfCheckState.status = 'failed';
        h.selfCheckState.log = 'unit test failed';
        h.writerState.status = 'absent';
        await h.claimAndFinishRevisionWithNewCommit('att-impl-2');

        const after = h.readParent();
        expect(after.status).toBe('assigned');
        expect(after.stageState!.phase).toBe('revising');
        expect(after.stageState!.blockedReason).toBeUndefined();
        expect(h.notices).toHaveLength(0);
    });

    it('ambiguous unstructured error never blocks send_revision and redacts credentials / log dumps', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle' });
        await h.completeImplementAndStartReview();

        const syntheticToken = ['sk', 'live', 'fixture1234567890abcdef'].join('-');
        const authHeader = ['Authorization', ['Bearer', syntheticToken].join(' ')].join(': ');
        const ctrl = String.fromCharCode(0, 7, 31, 127);
        const rawErr = `SQLITE_BUSY: ${authHeader}${ctrl}\nstack line 1\nstack line 2`;
        const spy = vi.spyOn(h.ports.queue, h.ports.queue.dispatchRevision ? 'dispatchRevision' : 'requeueForRevision').mockImplementation(() => {
            throw new Error(rawErr);
        });
        await h.deliverReviewChangesRequested();
        spy.mockRestore();

        const after = h.readParent();
        expect(after.status).toBe('assigned');
        expect(after.stageState!.phase).toBe('revising');
        expect(after.stageState!.blockedReason).toBeUndefined();
        expect(h.notices).toHaveLength(0);

        const classified = classifyStageEffectFailure('send_revision', new Error(rawErr));
        expect(classified.definitePreDispatch).toBe(false);
        expect(classified.safeLogDetail).not.toContain(syntheticToken);
        expect(classified.safeLogDetail).not.toContain('\n');
        expect([...classified.safeLogDetail].every((ch) => {
            const code = ch.charCodeAt(0);
            return code >= 32 && code !== 127;
        })).toBe(true);
    });

    it('decide(revise_once) rolls back coordinator/owner grants on definite pre-dispatch failure and succeeds once checkout is restored', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle', maxRevisions: 0 });
        await h.completeImplementAndStartReview();
        await h.deliverReviewChangesRequested();

        // With maxRevisions: 0, round 1 changes_requested immediately blocks as review_unresolved.
        expect(h.readParent().status).toBe('blocked');
        expect(h.readParent().stageState!.blockedReason).toBe('review_unresolved');
        expect(h.readParent().stageState!.coordinatorGrants ?? 0).toBe(0);
        expect(h.notices).toHaveLength(1);

        // Drift checkout so decide('revise_once') hits review_source_generated_checkout before dispatch.
        fs.writeFileSync(path.join(h.repo.ws, 'root.txt'), 'drifted-before-decide\n');
        git(h.repo.ws, 'add', 'root.txt');
        git(h.repo.ws, 'commit', '-m', 'drift before decide');

        const failedDecide = await h.runtime.decide(h.meshId, h.parentId, 'revise_once');
        expect(failedDecide.ok).toBe(false);
        expect(failedDecide.error).toMatch(/^(?:review_source_generated_checkout|review_input_head_changed):/);

        const afterFail = h.readParent();
        expect(afterFail.status).toBe('blocked');
        expect(afterFail.stageState!.blockedReason).toBe('revision_dispatch_failed');
        // Coordinator grant & extraRevisions & reviewRevisions were NOT consumed!
        expect(afterFail.stageState!.coordinatorGrants ?? 0).toBe(0);
        expect(afterFail.stageState!.extraRevisions ?? 0).toBe(0);
        expect(afterFail.stageState!.reviewRevisions ?? 0).toBe(0);
        // Second block notice was delivered (not deduped by the first block's eventId!).
        expect(h.notices).toHaveLength(2);
        expect(h.notices[1]!.message).toContain('revision_dispatch_failed');

        // Restore checkout to pinned HEAD -> retry decide('revise_once') succeeds using the preserved grant.
        git(h.repo.ws, 'reset', '--hard', h.repo.headSha);
        const okDecide = await h.runtime.decide(h.meshId, h.parentId, 'revise_once');
        expect(okDecide).toEqual({ ok: true });
        expect(h.readParent().status).toBe('pending');
        expect(h.readParent().stageState!.coordinatorGrants).toBe(1);
    });

    it('restart convergence handles stranded assigned/revising rows idempotently (both broken->blocked and healthy->single pending dispatch)', async () => {
        // Case A: stranded rc.16 row with broken checkout -> fresh runtime tick() blocks once, repeat ticks are no-ops.
        const broken = setupProductionRuntime({ writerStatus: 'idle' });
        await broken.completeImplementAndStartReview();
        const pBroken = broken.readParent();
        pBroken.stageState!.phase = 'revising';
        pBroken.stageState!.lastVerdict = 'changes_requested';
        pBroken.stageState!.reviewRevisions = 1;
        broken.store.updateQueueEntry(pBroken);
        fs.writeFileSync(path.join(broken.repo.ws, 'root.txt'), 'drifted-restart\n');
        git(broken.repo.ws, 'add', 'root.txt');
        git(broken.repo.ws, 'commit', '-m', 'drift before restart');

        const restartedBroken = new StagePipelineRuntime(broken.ports);
        await restartedBroken.tick();
        await restartedBroken.idle();
        expect(broken.readParent().status).toBe('blocked');
        expect(broken.readParent().stageState!.blockedReason).toBe('revision_dispatch_failed');
        expect(broken.notices).toHaveLength(1);

        // Repeat tick is a no-op (no duplicate notice).
        await restartedBroken.tick();
        await restartedBroken.idle();
        expect(broken.notices).toHaveLength(1);

        // Clean up before Case B.
        __clearMeshQueueForTests(broken.meshId);
        __resetMeshRuntimeStoreForTests();
        setStageArtifactRegistrar(null);
        bindMeshNoticeRuntime(null);

        // Case B: stranded row with healthy checkout -> fresh runtime tick() dispatches ONCE; repeat ticks & duplicate requeue are no-ops.
        const healthy = setupProductionRuntime({ writerStatus: 'idle' });
        await healthy.completeImplementAndStartReview();
        const pHealthy = healthy.readParent();
        pHealthy.stageState!.phase = 'revising';
        pHealthy.stageState!.lastVerdict = 'changes_requested';
        pHealthy.stageState!.reviewRevisions = 1;
        healthy.store.updateQueueEntry(pHealthy);
        const beforeSnapshot = structuredClone(pHealthy);

        const restartedHealthy = new StagePipelineRuntime(healthy.ports);
        await restartedHealthy.tick();
        await restartedHealthy.idle();
        expect(healthy.readParent().status).toBe('pending');
        expect(healthy.readParent().dispatchNonce).toBe(2);

        // Repeat tick and duplicate requeueForRevision call are strict no-ops (no double nonce bump).
        await restartedHealthy.tick();
        await restartedHealthy.idle();
        healthy.ports.queue.requeueForRevision(beforeSnapshot, 'dup memo', { sameSessionId: 'sess-impl', inputArtifactIds: [] });
        expect(healthy.readParent().status).toBe('pending');
        expect(healthy.readParent().dispatchNonce).toBe(2);
        expect(getQueue(healthy.meshId, { status: ['pending'] }).filter(t => t.id === healthy.parentId)).toHaveLength(1);
    });

    it('decide(rereview) rolls back round and coordinator grant on definite pre-child failure, while review_input_busy stays retryable', async () => {
        const h = setupProductionRuntime({ writerStatus: 'idle', maxRevisions: 0 });
        await h.completeImplementAndStartReview();
        await h.deliverReviewChangesRequested();
        expect(h.readParent().status).toBe('blocked');
        expect(h.readParent().stageState!.round).toBe(1);
        expect(h.readParent().stageState!.coordinatorGrants ?? 0).toBe(0);

        // Drift checkout so decide('rereview') fails pre-child before review child creation.
        fs.writeFileSync(path.join(h.repo.ws, 'root.txt'), 'drifted-before-rereview\n');
        git(h.repo.ws, 'add', 'root.txt');
        git(h.repo.ws, 'commit', '-m', 'drift before rereview');

        const failed = await h.runtime.decide(h.meshId, h.parentId, 'rereview');
        expect(failed.ok).toBe(false);
        expect(failed.error).toMatch(/^review_diff_capture_blocked:/);
        expect(h.readParent().status).toBe('blocked');
        expect(h.readParent().stageState!.blockedReason).toBe('review_unavailable');
        expect(h.readParent().stageState!.round).toBe(1);
        expect(h.readParent().stageState!.coordinatorGrants).toBe(0);

        // Restore checkout; simulate transient review_input_busy once -> stays assigned/awaiting_review and succeeds on next tick.
        git(h.repo.ws, 'reset', '--hard', h.repo.headSha);
        let busyOnce = true;
        const origEnqueue = h.ports.queue.enqueueReviewChild;
        h.ports.queue.enqueueReviewChild = (p, spec) => {
            if (busyOnce) { busyOnce = false; throw new Error('review_input_busy'); }
            return origEnqueue(p, spec);
        };
        const busyDecide = await h.runtime.decide(h.meshId, h.parentId, 'rereview');
        expect(busyDecide).toEqual({ ok: true });
        expect(h.readParent().status).toBe('assigned');
        expect(h.readParent().stageState!.phase).toBe('awaiting_review');
        expect(h.readParent().stageState!.round).toBe(2);
        expect(h.readParent().stageState!.coordinatorGrants).toBe(1);

        await h.runtime.tick();
        await h.runtime.idle();
        expect(h.readParent().status).toBe('assigned');
        expect(h.readParent().stageState!.reviewTaskIds).toHaveLength(2);
    });
});
