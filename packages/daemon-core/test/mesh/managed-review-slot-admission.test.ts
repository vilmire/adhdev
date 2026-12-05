import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';

const testTmpDir = path.join(fs.realpathSync.native(tmpdir()), `adhdev-managed-review-slot-${randomUUID().slice(0, 8)}`);
const testConfigDir = path.join(testTmpDir, '.adhdev');

vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true });
        return testConfigDir;
    },
    loadConfig: () => ({ machineId: 'mach_local_host' } as any),
    getMachineId: () => 'mach_local_host',
    getMachineNickname: () => 'LocalHost',
}));

const meshConfigMocks = vi.hoisted(() => ({
    getMesh: vi.fn(),
    getMeshByRepo: vi.fn(),
    getMeshNodesReadonly: vi.fn(),
    listMeshes: vi.fn(() => [] as any[]),
}));
vi.mock('../../src/config/mesh-config.js', () => ({
    getMesh: meshConfigMocks.getMesh,
    getMeshByRepo: meshConfigMocks.getMeshByRepo,
    getMeshNodesReadonly: meshConfigMocks.getMeshNodesReadonly,
    listMeshes: meshConfigMocks.listMeshes,
}));

const detectCliMocks = vi.hoisted(() => ({
    detectCLI: vi.fn(async (cliType: string) => ({ path: `/usr/local/bin/${cliType}` })),
}));
vi.mock('../../src/detection/cli-detector.js', () => ({
    detectCLI: detectCliMocks.detectCLI,
}));

import { LOG } from '../../src/logging/logger.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import {
    __clearMeshQueueForTests,
    __resetMeshRuntimeStoreForTests,
    enqueueTask,
    getQueueEntryById,
    parkTaskTargetPin,
    recordTaskAutoLaunch,
} from '../../src/mesh/mesh-work-queue.js';
import { initialStageState } from '../../src/mesh/stage-state.js';
import { attestStageReviewInput, stageReviewArtifactGrants } from '../../src/mesh/stage-review-input.js';
import { maybeAutoLaunchOneQueueSession, __resetAutoLaunchAwaitClaimBackoffForTests } from '../../src/mesh/mesh-queue-autolaunch.js';
import { tryAssignQueueTask } from '../../src/mesh/mesh-queue-assignment.js';
import { nodeHasLiveSessionPendingClaim } from '../../src/mesh/mesh-candidacy-predicates.js';
import { resetRoutingDecisionLogForTests } from '../../src/mesh/mesh-routing-decision.js';
import { nodeHasActiveWriteAssignment, activeWriteAssignedCount } from '../../src/mesh/mesh-scheduling-fitness.js';
import { seedMeshAttempt } from '../helpers/turn-attempt-seed.js';
import { withMeshRouter } from './helpers/mesh-router-stub.js';

const LOCAL_DAEMON_ID = 'daemon_mach_local_host';
const BASE_NODE_ID = 'node_local_base';
const WT_NODE_ID = 'node_local_wt1';

const tempDirs: string[] = [];
let activeMeshId: string | undefined;

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        windowsHide: true,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
}

function createRepoCheckout(prefix: string): { dir: string; headSha: string } {
    const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(tmpdir()), prefix));
    tempDirs.push(dir);
    git(dir, 'init', '-q');
    fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
    git(dir, 'add', 'README.md');
    git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
    const headSha = git(dir, 'rev-parse', 'HEAD');
    return { dir: fs.realpathSync.native(dir), headSha };
}

function registerParentArtifact(
    store: MeshRuntimeStore,
    meshId: string,
    parentTaskId: string,
    workspace: string,
    artifactId: string,
    relPath: string,
    content: string,
    producerRole: 'pipeline' | 'worker' = 'pipeline',
): string {
    const filePath = path.join(workspace, relPath);
    fs.writeFileSync(filePath, content);
    store.db.prepare(
        `INSERT INTO session_artifacts (artifact_id,session_id,task_id,mesh_id,producer_role,workspace_root,rel_path,kind,mime,title,size_bytes,sha256,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
        artifactId,
        producerRole === 'pipeline' ? `stage:${parentTaskId}` : 'impl-session',
        parentTaskId,
        meshId,
        producerRole,
        workspace,
        relPath,
        'markdown',
        'text/markdown',
        'Review evidence',
        Buffer.byteLength(content),
        createHash('sha256').update(content).digest('hex'),
        Date.now(),
        Date.now(),
    );
    return artifactId;
}

function createSlots() {
    return [
        {
            provider: 'antigravity-cli',
            model: 'gemini-4-neon-high',
            difficulty: ['difficult'],
            maxParallel: 2,
        },
        {
            provider: 'antigravity-cli',
            model: 'gemini-4-flash',
            difficulty: ['easy', 'medium'],
            maxParallel: 2,
        },
        {
            provider: 'codex-cli',
            model: 'gpt-5.6-sol',
            difficulty: ['difficult'],
            maxParallel: 2,
        },
    ];
}

interface FixtureOpts {
    localSessions?: any[];
}

function buildFixture(opts: FixtureOpts = {}) {
    const meshId = `mesh_review_slot_${randomUUID().slice(0, 8)}`;
    activeMeshId = meshId;
    const baseRepo = createRepoCheckout('review-slot-base-');
    const wtRepo = createRepoCheckout('review-slot-wt-');
    const reviewerCheckoutRoot = path.join(testConfigDir, 'stage-review-checkouts');
    fs.mkdirSync(reviewerCheckoutRoot, { recursive: true });
    const reviewerDir = path.join(fs.realpathSync.native(reviewerCheckoutRoot), `rev-${randomUUID().slice(0, 8)}`);
    fs.mkdirSync(reviewerDir, { recursive: true });
    git(reviewerDir, 'init', '-q');
    fs.writeFileSync(path.join(reviewerDir, 'README.md'), '# fixture\n');
    git(reviewerDir, 'add', 'README.md');
    git(reviewerDir, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'init');
    const reviewerHeadSha = git(reviewerDir, 'rev-parse', 'HEAD');
    const reviewerWorkspacePath = fs.realpathSync.native(reviewerDir);

    const slots = createSlots();
    const baseNode = {
        id: BASE_NODE_ID,
        name: 'Local Base',
        daemonId: LOCAL_DAEMON_ID,
        machineId: 'mach_local_host',
        workspace: baseRepo.dir,
        repoRoot: baseRepo.dir,
        isLocal: true,
        status: 'online',
        health: 'online',
        launchReady: true,
        policy: { maxConcurrentSessions: 6, slots },
    };
    const wtNode = {
        id: WT_NODE_ID,
        name: 'Local WT1',
        daemonId: LOCAL_DAEMON_ID,
        machineId: 'mach_local_host',
        workspace: wtRepo.dir,
        repoRoot: wtRepo.dir,
        isLocal: true,
        isLocalWorktree: true,
        clonedFromNodeId: BASE_NODE_ID,
        status: 'online',
        health: 'online',
        launchReady: true,
        policy: { maxConcurrentSessions: 6, slots },
    };
    const mesh = {
        id: meshId,
        name: 'Managed Review Slot Mesh',
        repoIdentity: 'fixture/managed-review',
        policy: { maxParallelTasks: 6 },
        nodes: [baseNode, wtNode],
    };
    meshConfigMocks.getMesh.mockReturnValue(mesh);
    meshConfigMocks.getMeshNodesReadonly.mockReturnValue(mesh.nodes);

    const store = MeshRuntimeStore.getInstance();

    // Parent task implemented on codex-cli -> its review child must run on a different provider (antigravity-cli).
    const sourceParent = enqueueTask(meshId, 'Implement feature', {
        taskMode: 'code_change',
        difficulty: 'difficult',
        review: true,
        missionId: 'mission_slot_repro',
        ownedPaths: ['README.md'],
    });
    const reviewChild = enqueueTask(meshId, 'Independent review of feature', {
        taskMode: 'live_debug_readonly',
        readonly: true,
        difficulty: 'difficult',
        missionId: 'mission_slot_repro',
        targetNodeId: BASE_NODE_ID,
        inputArtifactIds: ['art_selfcheck'],
        inheritArtifacts: false,
        stageChild: {
            parentTaskId: sourceParent.id,
            round: 1,
            review: { sourceTaskId: sourceParent.id, independence: 'different_provider' },
            reviewerWorkspace: { path: reviewerWorkspacePath, headSha: reviewerHeadSha },
        },
    });
    const nowIso = new Date().toISOString();
    const sourceStageState = initialStageState(nowIso);
    Object.assign(sourceStageState, {
        phase: 'awaiting_review',
        round: 1,
        baseSha: reviewerHeadSha,
        stageHeads: [{ round: 1, rootSha: reviewerHeadSha }],
        reviewTaskIds: [reviewChild.id],
        selfCheck: 'passed',
        artifacts: { diff: [], selfCheck: ['art_selfcheck'], verdict: [] },
    });
    const artDir = path.join(testTmpDir, `arts-${randomUUID().slice(0, 6)}`);
    fs.mkdirSync(artDir, { recursive: true });
    registerParentArtifact(store, meshId, sourceParent.id, artDir, 'art_selfcheck', 'self-check.md', 'all checks passed');

    const parentWithState = {
        ...sourceParent,
        status: 'assigned' as const,
        assignedNodeId: BASE_NODE_ID,
        assignedSessionId: 'sess_codex_impl',
        assignedProviderType: 'codex-cli',
        assignedModel: 'gpt-5.6-sol',
        stageState: sourceStageState,
    };
    const grants = stageReviewArtifactGrants(store, parentWithState, ['art_selfcheck']);
    const stageReviewInput = attestStageReviewInput(
        parentWithState,
        {
            repoIdentity: mesh.repoIdentity,
            machineId: 'mach_local_host',
            nodeId: BASE_NODE_ID,
            workspace: reviewerWorkspacePath,
        },
        grants,
    );
    store.updateQueueEntry({
        ...parentWithState,
        stageReviewInput: { ...stageReviewInput, childTaskId: reviewChild.id },
    });

    // Live session registry backed by a mutable list so launched sessions register and can claim immediately.
    const liveSessions: any[] = [...(opts.localSessions ?? [])];
    const adapters = new Map<string, any>();
    const launchCalls: any[] = [];
    const sendChatCalls: any[] = [];

    const components: any = withMeshRouter({
        instanceManager: {
            getByCategory: vi.fn((cat: string) => (cat === 'cli' ? liveSessions : [])),
            getInstance: vi.fn((id: string) => liveSessions.find(s => s.getState()?.instanceId === id)),
        },
        cliManager: {
            adapters,
            handleCliCommand: vi.fn(async (command: string, args: any) => {
                if (command === 'launch_cli') {
                    launchCalls.push(args);
                    const sessionId = `spawned-rev-${launchCalls.length}`;
                    const spawnedState = {
                        instanceId: sessionId,
                        status: 'idle',
                        type: args.cliType,
                        workspace: args.dir,
                        model: args.initialModel,
                        activeChat: null,
                        settings: { ...(args.settings || {}), providerType: args.cliType },
                    };
                    liveSessions.push({
                        category: 'cli',
                        settings: spawnedState.settings,
                        getState: () => spawnedState,
                    });
                    adapters.set(sessionId, {
                        workingDir: args.dir,
                        isReady: () => true,
                        getPid: () => process.pid,
                        sendMessage: vi.fn(async (text: string) => { sendChatCalls.push({ sessionId, text }); }),
                    });
                    return { success: true, sessionId };
                }
                if (command === 'send_chat') {
                    sendChatCalls.push(args);
                    return { success: true };
                }
                return { success: true };
            }),
        },
        providerLoader: {
            resolveAlias: vi.fn((t: string) => t),
            isMachineProviderEnabled: vi.fn(() => true),
            setCliDetectionResults: vi.fn(),
            getMeta: vi.fn((t: string) => ({ id: t, supportsAutoApprove: true })),
        },
        router: {
            getCachedInlineMesh: () => mesh,
        },
        dispatchMeshCommand: vi.fn(async () => ({ success: true })),
        statusInstanceId: LOCAL_DAEMON_ID,
        onStatusChange: vi.fn(),
    });

    return {
        meshId,
        mesh,
        store,
        baseNode,
        wtNode,
        baseRepo,
        wtRepo,
        reviewerWorkspacePath,
        reviewerHeadSha,
        sourceParent: () => getQueueEntryById(meshId, sourceParent.id)!,
        reviewChild: () => getQueueEntryById(meshId, reviewChild.id)!,
        liveSessions,
        adapters,
        launchCalls,
        sendChatCalls,
        components,
    };
}

function seedParkedAntigravityStageParent(
    store: MeshRuntimeStore,
    meshId: string,
    nodeId: string,
    opts: { phase?: 'self_checking' | 'awaiting_review' | 'reviewing'; openAttemptState?: 'generating' | 'stopping' } = {},
) {
    const task = enqueueTask(meshId, 'Other parked stage parent', {
        taskMode: 'code_change',
        difficulty: 'difficult',
        review: true,
        missionId: 'mission_other',
    });
    const nowIso = new Date().toISOString();
    const st = initialStageState(nowIso);
    Object.assign(st, { phase: opts.phase ?? 'awaiting_review', round: 1 });
    store.updateQueueEntry({
        ...task,
        status: 'assigned',
        assignedNodeId: nodeId,
        assignedSessionId: `sess_parked_${task.id.slice(0, 6)}`,
        assignedProviderType: 'antigravity-cli',
        assignedModel: 'gemini-4-neon-high',
        stageState: st,
    });
    if (opts.openAttemptState) {
        const seeded = seedMeshAttempt({
            meshId,
            taskId: task.id,
            nodeId,
            sessionId: `sess_parked_${task.id.slice(0, 6)}`,
            providerType: 'antigravity-cli',
            stage: 'generating',
        });
        store.updateQueueEntry({
            ...getQueueEntryById(meshId, task.id)!,
            attemptId: seeded.attemptId,
        });
        if (opts.openAttemptState === 'stopping') {
            store.turnStore().upsertAttempt({ ...seeded, state: 'stopping' }, Date.now());
        }
    }
    return getQueueEntryById(meshId, task.id)!;
}

function seedActiveAntigravityTask(
    store: MeshRuntimeStore,
    meshId: string,
    nodeId: string,
    model = 'gemini-4-neon-high',
) {
    const task = enqueueTask(meshId, 'Active worker task', {
        taskMode: 'code_change',
        difficulty: 'difficult',
    });
    store.updateQueueEntry({
        ...task,
        status: 'assigned',
        assignedNodeId: nodeId,
        assignedSessionId: `sess_active_${task.id.slice(0, 6)}`,
        assignedProviderType: 'antigravity-cli',
        assignedModel: model,
    });
    return getQueueEntryById(meshId, task.id)!;
}

function makeLocalSession(args: {
    meshId: string;
    nodeId: string;
    sessionId: string;
    providerType?: string;
    model?: string;
    workspace: string;
    status?: string;
    stageReviewerCheckout?: boolean;
    autoLaunchedForQueueTaskId?: string;
}) {
    const model = args.model ?? 'gemini-4-neon-high';
    const settings: Record<string, unknown> = {
        meshNodeFor: args.meshId,
        meshNodeId: args.nodeId,
        providerType: args.providerType ?? 'antigravity-cli',
        initialModel: model,
        ...(args.stageReviewerCheckout ? { stageReviewerCheckout: true } : {}),
        ...(args.autoLaunchedForQueueTaskId ? { autoLaunchedForQueueTaskId: args.autoLaunchedForQueueTaskId } : {}),
    };
    const state = {
        instanceId: args.sessionId,
        status: args.status ?? 'idle',
        type: args.providerType ?? 'antigravity-cli',
        controlValues: { model },
        workspace: args.workspace,
        activeChat: null,
        settings,
    };
    return { category: 'cli', settings, getState: () => state };
}

afterEach(() => {
    vi.restoreAllMocks();
    if (activeMeshId) __clearMeshQueueForTests(activeMeshId);
    activeMeshId = undefined;
    __resetMeshRuntimeStoreForTests();
    __resetAutoLaunchAwaitClaimBackoffForTests();
    resetRoutingDecisionLogForTests();
    meshConfigMocks.getMesh.mockReset();
    meshConfigMocks.getMeshNodesReadonly.mockReset();
    meshConfigMocks.listMeshes.mockReturnValue([]);
    for (const dir of tempDirs.splice(0)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
    }
    try { fs.rmSync(testTmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

describe('managed review slot admission (repro + regressions)', () => {
    it('admits and claims isolated managed review when sibling worktree holds a settled parked stage parent (generating=0) with slotCap=2 providerCap=4', async () => {
        const fx = buildFixture();
        // A parked stage parent on sibling worktree WT_NODE_ID ran antigravity-cli/gemini-4-neon-high
        // and already settled into awaiting_review (no open/stopping turn attempt; generating=0).
        const parkedParent = seedParkedAntigravityStageParent(fx.store, fx.meshId, WT_NODE_ID, { phase: 'awaiting_review' });

        // The parked stage parent MUST still retain its worktree write-isolation lock and global write count.
        expect(nodeHasActiveWriteAssignment(fx.meshId, WT_NODE_ID)).toBe(true);
        expect(activeWriteAssignedCount(fx.meshId)).toBeGreaterThanOrEqual(2);

        const infoSpy = vi.spyOn(LOG, 'info');
        const progressed = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(progressed).toBe(true);

        // Dedicated stageReviewerCheckout session launched into the exact isolated reviewerWorkspace.
        expect(fx.launchCalls).toHaveLength(1);
        expect(fx.launchCalls[0].cliType).toBe('antigravity-cli');
        expect(fx.launchCalls[0].initialModel).toBe('gemini-4-neon-high');
        expect(fx.launchCalls[0].dir).toBe(fx.reviewerWorkspacePath);
        expect(fx.launchCalls[0].settings?.stageReviewerCheckout).toBe(true);
        expect(fx.launchCalls[0].settings?.autoLaunchedForQueueTaskId).toBe(fx.reviewChild().id);

        // And the launched dedicated session actually claimed the review task.
        const claimed = fx.reviewChild();
        expect(claimed.status).toBe('assigned');
        expect(claimed.assignedProviderType).toBe('antigravity-cli');
        expect(claimed.assignedModel).toBe('gemini-4-neon-high');
        expect(claimed.assignedSessionId).toBe('spawned-rev-1');

        // No ROUTING DECISION / SLOT MODEL GUARD contradiction logged.
        const guardLines = infoSpy.mock.calls.filter(c => String(c[1]).includes('SLOT MODEL GUARD'));
        expect(guardLines).toHaveLength(0);
        // Parked parent row remained intact and assigned.
        expect(getQueueEntryById(fx.meshId, parkedParent.id)?.status).toBe('assigned');
    });

    it('keeps router and launch guard consistent and refuses readonly review when slotCap=2 has 1 REAL active occupant (readonlySlotBudget(2)=1)', async () => {
        const fx = buildFixture();
        // A real active (non-parked) antigravity-cli/gemini-4-neon-high task on sibling worktree.
        seedActiveAntigravityTask(fx.store, fx.meshId, WT_NODE_ID, 'gemini-4-neon-high');

        const infoSpy = vi.spyOn(LOG, 'info');
        const progressed = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(progressed).toBe(false);
        expect(fx.launchCalls).toHaveLength(0);
        expect(fx.reviewChild().status).toBe('pending');

        // Router MUST NOT contradict the guard by reporting capacity.available=true for the saturated readonly slot.
        const routingLines = infoSpy.mock.calls.filter(c => String(c[1]).startsWith('ROUTING DECISION'));
        for (const [, line] of routingLines) {
            expect(String(line)).not.toContain('"capacity":{"available":true');
        }
    });

    it('still counts a parked stage parent whose writer attempt is still stopping/open', async () => {
        const fx = buildFixture();
        seedParkedAntigravityStageParent(fx.store, fx.meshId, WT_NODE_ID, {
            phase: 'awaiting_review',
            openAttemptState: 'stopping',
        });

        const progressed = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(progressed).toBe(false);
        expect(fx.launchCalls).toHaveLength(0);
        expect(fx.reviewChild().status).toBe('pending');
    });

    it('still counts a real in-flight eligible pendingLaunchReservation of another task, while ignoring parked/self reservations', async () => {
        const fx = buildFixture();
        // Another eligible pending task currently mid-launch on antigravity-cli/gemini-4-neon-high.
        const otherPending = enqueueTask(fx.meshId, 'In-flight reservation', {
            taskMode: 'code_change',
            difficulty: 'difficult',
        });
        recordTaskAutoLaunch(fx.meshId, otherPending.id, {
            status: 'completed',
            nodeId: WT_NODE_ID,
            providerType: 'antigravity-cli',
            model: 'gemini-4-neon-high',
            sessionId: 'in-flight-other-sess',
        });

        // Against slotCap=2 (readonly budget 1), the real in-flight reservation MUST block the readonly review.
        const blockedByRealReservation = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(blockedByRealReservation).toBe(false);
        expect(fx.launchCalls).toHaveLength(0);

        // Once that other pending task is parked (no longer claimable), its stale reservation must NOT block.
        const parkedOther = parkTaskTargetPin(fx.meshId, otherPending.id, {
            reason: 'owner_hard_pin_unavailable:dead',
            allowUntargeted: true,
        });
        expect(parkedOther).not.toBeNull();
        // Also seed a stale 'started' self-reservation on the review child itself; it must not block itself.
        recordTaskAutoLaunch(fx.meshId, fx.reviewChild().id, {
            status: 'started',
            nodeId: BASE_NODE_ID,
            providerType: 'antigravity-cli',
            model: 'gemini-4-neon-high',
        });

        const progressedAfterPark = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(progressedAfterPark).toBe(true);
        expect(fx.launchCalls).toHaveLength(1);
        expect(fx.reviewChild().status).toBe('assigned');
    });

    it('does NOT let an ordinary unassigned Antigravity session block dedicated stageReviewerCheckout launch (and ordinary session still cannot claim)', async () => {
        const fx = buildFixture();
        const ordinarySession = makeLocalSession({
            meshId: fx.meshId,
            nodeId: BASE_NODE_ID,
            sessionId: 'ordinary-antigravity-1',
            providerType: 'antigravity-cli',
            model: 'gemini-4-neon-high',
            workspace: fx.baseRepo.dir,
            status: 'idle',
        });
        fx.liveSessions.push(ordinarySession);
        fx.adapters.set('ordinary-antigravity-1', {
            workingDir: fx.baseRepo.dir,
            isReady: () => true,
            getPid: () => process.pid,
        });

        // Ordinary session cannot claim an isolated reviewerWorkspace task.
        const ordinaryClaimed = tryAssignQueueTask(
            fx.components,
            fx.meshId,
            BASE_NODE_ID,
            'ordinary-antigravity-1',
            'antigravity-cli',
            undefined,
            undefined,
            'idle_drain',
        );
        expect(ordinaryClaimed).toBe(false);
        expect(fx.reviewChild().status).toBe('pending');

        // Yet nodeHasLiveSessionPendingClaim must NOT treat the ordinary session as a pending claimer for the review.
        expect(nodeHasLiveSessionPendingClaim(fx.components, fx.meshId, BASE_NODE_ID, fx.reviewChild(), fx.baseNode)).toBe(false);

        // Auto-launch must proceed to spawn the dedicated stageReviewerCheckout session and claim the review.
        const progressed = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(progressed).toBe(true);
        expect(fx.launchCalls).toHaveLength(1);
        expect(fx.launchCalls[0].dir).toBe(fx.reviewerWorkspacePath);
        expect(fx.launchCalls[0].settings?.stageReviewerCheckout).toBe(true);
        expect(fx.reviewChild().status).toBe('assigned');
        expect(fx.reviewChild().assignedSessionId).toBe('spawned-rev-1');
    });

    it('ONLY blocks duplicate launch when a dedicated stageReviewerCheckout session for THIS review task is already live', async () => {
        const fx = buildFixture();
        const reviewId = fx.reviewChild().id;

        // A dedicated reviewer session for a DIFFERENT task does NOT block this review.
        const foreignReviewer = makeLocalSession({
            meshId: fx.meshId,
            nodeId: BASE_NODE_ID,
            sessionId: 'dedicated-rev-other',
            workspace: fx.reviewerWorkspacePath,
            stageReviewerCheckout: true,
            autoLaunchedForQueueTaskId: 'some-other-review-task',
        });
        fx.liveSessions.push(foreignReviewer);
        expect(nodeHasLiveSessionPendingClaim(fx.components, fx.meshId, BASE_NODE_ID, fx.reviewChild(), fx.baseNode)).toBe(false);

        // An ordinary task on the same node is NOT blocked by a dedicated reviewer session either.
        const ordinaryTask = enqueueTask(fx.meshId, 'Ordinary follow-up', {
            taskMode: 'code_change',
            difficulty: 'difficult',
            targetNodeId: BASE_NODE_ID,
        });
        expect(nodeHasLiveSessionPendingClaim(fx.components, fx.meshId, BASE_NODE_ID, ordinaryTask, fx.baseNode)).toBe(false);

        // Now attach THIS review's own dedicated live session matching task.autoLaunch.sessionId.
        const ownReviewer = makeLocalSession({
            meshId: fx.meshId,
            nodeId: BASE_NODE_ID,
            sessionId: 'dedicated-rev-own',
            workspace: fx.reviewerWorkspacePath,
            stageReviewerCheckout: true,
            autoLaunchedForQueueTaskId: reviewId,
        });
        fx.liveSessions.push(ownReviewer);
        // Backdate updatedAt past the 90s await-claim window so screenNodeForAutoLaunch is reached directly.
        const oldIso = new Date(Date.now() - 120_000).toISOString();
        fx.store.updateQueueEntry({
            ...fx.reviewChild(),
            autoLaunch: {
                status: 'completed',
                nodeId: BASE_NODE_ID,
                providerType: 'antigravity-cli',
                model: 'gemini-4-neon-high',
                sessionId: 'dedicated-rev-own',
                updatedAt: oldIso,
            },
        });

        expect(nodeHasLiveSessionPendingClaim(fx.components, fx.meshId, BASE_NODE_ID, fx.reviewChild(), fx.baseNode)).toBe(true);
    });

    it('enforces real providerCap=4 saturation (readonlySlotBudget(4)=3) across sibling model slots on the daemon', async () => {
        const fx = buildFixture();
        // 3 real active tasks on the sibling model slot (gemini-4-flash) saturate providerCap=4 for readonly (4-1=3).
        seedActiveAntigravityTask(fx.store, fx.meshId, WT_NODE_ID, 'gemini-4-flash');
        seedActiveAntigravityTask(fx.store, fx.meshId, WT_NODE_ID, 'gemini-4-flash');
        seedActiveAntigravityTask(fx.store, fx.meshId, WT_NODE_ID, 'gemini-4-flash');

        const infoSpy = vi.spyOn(LOG, 'info');
        const progressed = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(progressed).toBe(false);
        expect(fx.launchCalls).toHaveLength(0);
        expect(fx.reviewChild().status).toBe('pending');

        const routingLines = infoSpy.mock.calls.filter(c => String(c[1]).startsWith('ROUTING DECISION'));
        for (const [, line] of routingLines) {
            expect(String(line)).not.toContain('"capacity":{"available":true');
        }
    });

    it('does not let an unrelated in-window auto-launch on the same node block an isolated review, while preserving reviewer independence and artifact fencing', async () => {
        const fx = buildFixture();
        // Another ordinary pending task has an in-window auto-launch on BASE_NODE_ID (codex-cli).
        const otherOrdinary = enqueueTask(fx.meshId, 'Unrelated ordinary pending task', {
            taskMode: 'code_change',
            difficulty: 'difficult',
            targetNodeId: BASE_NODE_ID,
        });
        recordTaskAutoLaunch(fx.meshId, otherOrdinary.id, {
            status: 'completed',
            nodeId: BASE_NODE_ID,
            providerType: 'codex-cli',
            model: 'gpt-5.6-sol',
            sessionId: 'in-window-ordinary-sess',
        });

        // Must NOT trigger node_has_live_session_pending_claim for the isolated review child.
        expect(nodeHasLiveSessionPendingClaim(fx.components, fx.meshId, BASE_NODE_ID, fx.reviewChild(), fx.baseNode)).toBe(false);

        // Reviewer independence is preserved: if only the implementer's provider (codex-cli) is declared, launch is refused.
        fx.baseNode.policy.slots = [
            { provider: 'codex-cli', model: 'gpt-5.6-sol', difficulty: ['difficult'], maxParallel: 2 },
        ];
        const refusedForIndependence = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(refusedForIndependence).toBe(false);
        expect(fx.launchCalls).toHaveLength(0);
        expect(fx.reviewChild().autoLaunch?.reason).toBe('review_independence_required');

        // Restore eligible Antigravity slot, then corrupt the retained artifact grant -> launch must fail closed.
        fx.baseNode.policy.slots = createSlots();
        fx.store.db.prepare('DELETE FROM session_artifacts WHERE artifact_id = ?').run('art_selfcheck');
        const refusedForArtifact = await maybeAutoLaunchOneQueueSession(fx.components, fx.meshId, fx.mesh);
        expect(refusedForArtifact).toBe(false);
        expect(fx.launchCalls).toHaveLength(0);
        expect(fx.reviewChild().status).toBe('pending');
    });
});
