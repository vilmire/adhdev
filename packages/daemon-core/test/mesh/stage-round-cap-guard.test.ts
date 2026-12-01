// Review-in-task round cap: the work-arounds outside mesh_task_stage_decide (separate fix/review
// task, plain requeue) are refused while a stage task waits on its decision, and an owner grant is
// verified against the decision item.
import { describe, expect, it, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { tmpdir } from 'os';

const testTmpDir = path.join(tmpdir(), `adhdev-stage-cap-${randomUUID().slice(0, 8)}`);
const testConfigDir = path.join(testTmpDir, '.adhdev');
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => { if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true }); return testConfigDir; },
    loadConfig: () => ({ machineId: 'test-machine' } as any),
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));
vi.mock('../../src/config/mesh-config.js', () => ({ getMesh: vi.fn(), getMeshByRepo: vi.fn(), listMeshes: vi.fn(() => [] as any[]) }));
vi.mock('../../src/config/mesh-config-routing.js', async (importOriginal) => ({ ...(await importOriginal<any>()), getDifficultyBrains: vi.fn(() => undefined) }));

import { __clearMeshQueueForTests, __resetMeshRuntimeStoreForTests, enqueueTask, getQueueEntryById, requeueTask } from '../../src/mesh/mesh-work-queue.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { bindMeshNoticeRuntime } from '../../src/mesh/turn-ledger/deliver.js';
import { isStageRoundGrantLabel, ownerRoundGrantRefusal } from '../../src/mesh/stage-round-cap-guard.js';
import type { MeshWorkQueueEntry } from '../../src/mesh/mesh-work-queue-types.js';

let currentMesh: string | undefined;
afterEach(() => {
    if (currentMesh) __clearMeshQueueForTests(currentMesh);
    currentMesh = undefined;
    bindMeshNoticeRuntime(null);
    __resetMeshRuntimeStoreForTests();
    try { fs.rmSync(testTmpDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});
const medium = { taskMode: 'code_change', difficulty: 'medium' } as any;
const store = () => MeshRuntimeStore.getInstance();

function blockedStageTask(): { mesh: string; id: string } {
    currentMesh = `mesh_cap_${randomUUID().slice(0, 8)}`;
    bindMeshNoticeRuntime({ notify: () => ({ eventId: 'x', queued: true }), retract: () => 0 } as any);
    const row = enqueueTask(currentMesh, 'fix provider recovery', { ...medium, review: true });
    const st = row.stageState!;
    store().updateQueueEntry({
        ...row, status: 'blocked',
        stageState: { ...st, phase: 'done', released: true, blockedReason: 'review_unresolved', round: 4, reviewRevisions: 3, coordinatorGrants: 1,
            artifacts: { diff: ['art_diff_1'], selfCheck: ['art_sc_1'], verdict: ['art_verdict_4'] } },
    } as MeshWorkQueueEntry);
    return { mesh: currentMesh, id: row.id };
}

describe('separate fix/review tasks for a blocked stage task', () => {
    it('refuses a task that names, depends on or reuses the evidence of an undecided blocked stage task', () => {
        const { mesh, id } = blockedStageTask();
        expect(() => enqueueTask(mesh, `Re-review the fix from task ${id.slice(0, 8)} and address the reviewer's findings`, medium))
            .toThrow(/^stage_decision_pending: this task targets review-in-task task .* is blocked \(review_unresolved\) after 4 review round\(s\) and 3 revise round\(s\)/);
        expect(() => enqueueTask(mesh, `Fix the open findings of ${id}`, { ...medium, review: true })).toThrow(/stage_decision_pending/);
        expect(() => enqueueTask(mesh, 'apply the reviewer findings', { ...medium, inputArtifactIds: ['art_verdict_4'] })).toThrow(/stage_decision_pending/);
        expect(() => enqueueTask(mesh, 'follow-up', { ...medium, dependsOn: [id] })).toThrow(/stage_decision_pending/);
        // Unrelated work is untouched.
        expect(enqueueTask(mesh, 'unrelated docs fix', medium).status).toBe('pending');
    });

    it('allows follow-up work once the stage task is decided', () => {
        const { mesh, id } = blockedStageTask();
        const row = getQueueEntryById(mesh, id)!;
        store().updateQueueEntry({ ...row, status: 'cancelled' } as MeshWorkQueueEntry); // abandoned
        expect(enqueueTask(mesh, `Redo ${id} with a different approach`, medium).status).toBe('pending');
    });

    it('refuses a plain requeue of an undecided blocked stage task', () => {
        const { mesh, id } = blockedStageTask();
        expect(() => requeueTask(mesh, id, { force: true })).toThrow(/^stage_decision_pending: review-in-task task .*mesh_task_stage_decide/);
        expect(getQueueEntryById(mesh, id)!.status).toBe('blocked');
    });
});

describe('owner round grant verification', () => {
    const parent = { id: 'p1', meshId: 'm1', missionId: 'mi1' } as MeshWorkQueueEntry;
    const fake = (item: unknown) => ({ missionItems: () => ({ getItem: () => item }) }) as unknown as MeshRuntimeStore;
    const answered = (patch: Record<string, unknown> = {}) => ({
        id: 'd1', kind: 'decision', state: 'answered', missionId: 'mi1', refs: [{ kind: 'task', value: 'p1' }],
        decision: { options: [{ id: 'a', label: 'Grant one more round' }, { id: 'b', label: 'Abandon it' }], answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: '2026-11-30T02:00:00Z' } }, ...patch,
    });
    it('accepts only an owner-answered decision item that names the task', () => {
        expect(ownerRoundGrantRefusal(fake(answered()), parent, 'd1')).toBeNull();
        expect(ownerRoundGrantRefusal(fake(null), parent, 'd1')).toMatch(/not a decision item/);
        expect(ownerRoundGrantRefusal(fake(answered({ state: 'open' })), parent, 'd1')).toMatch(/not been answered/);
        expect(ownerRoundGrantRefusal(fake(answered({ decision: { options: [], answer: { by: 'auto_recommended', via: 'auto', at: '' } } })), parent, 'd1')).toMatch(/not by the owner/);
        expect(ownerRoundGrantRefusal(fake(answered({ refs: [{ kind: 'task', value: 'other' }] })), parent, 'd1')).toMatch(/does not name this task/);
        expect(ownerRoundGrantRefusal(fake(answered({ missionId: 'mi2' })), parent, 'd1')).toMatch(/another mission/);
    });
    it('grant label: exact English or exact Korean only; never a prefix or a free-text suffix', () => {
        expect(isStageRoundGrantLabel('Grant one more round')).toBe(true);
        expect(isStageRoundGrantLabel('한 라운드 더 허용')).toBe(true);
        expect(isStageRoundGrantLabel('Grant one more round (한 라운드 더 허용)')).toBe(false);
        expect(isStageRoundGrantLabel('Grant one more round (but abandon)')).toBe(false);
        expect(isStageRoundGrantLabel('Grant one more round? No, abandon')).toBe(false);
        expect(isStageRoundGrantLabel('Grant one more round (no) (abandon)')).toBe(false);
        expect(isStageRoundGrantLabel('Grant one more round — abandon (x)')).toBe(false);
        expect(isStageRoundGrantLabel('한 라운드 더 허용 안 함')).toBe(false);
    });
    it('counts only the affirmative grant option, answered after the current round started', () => {
        const opts = [{ id: 'a', label: 'Grant one more round' }, { id: 'b', label: 'Abandon it' }];
        const answer = (optionId: string | undefined, at: string, text?: string) => ({ decision: { options: opts, answer: { optionId, text, by: 'owner', via: 'dashboard', at } } });
        // the owner said "no"
        expect(ownerRoundGrantRefusal(fake(answered(answer('b', '2026-11-30T02:00:00Z'))), parent, 'd1')).toMatch(/Grant one more round/);
        // a label that only starts with the grant text
        const tricky = { decision: { options: [{ id: 'a', label: 'Grant one more round? No, abandon' }], answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: '2026-11-30T02:00:00Z' } } };
        expect(ownerRoundGrantRefusal(fake(answered(tricky)), parent, 'd1')).toMatch(/Grant one more round/);
        // two options carrying the grant label
        const twice = { decision: { options: [{ id: 'a', label: 'Grant one more round' }, { id: 'b', label: 'Grant one more round' }], answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: '2026-11-30T02:00:00Z' } } };
        expect(ownerRoundGrantRefusal(fake(answered(twice)), parent, 'd1')).toMatch(/Grant one more round/);
        // free text instead of the option
        expect(ownerRoundGrantRefusal(fake(answered(answer(undefined, '2026-11-30T02:00:00Z', 'sure'))), parent, 'd1')).toMatch(/Grant one more round/);
        // an answer from before the current round (e.g. reused from an earlier block)
        const started = { ...parent, stageState: { startedAt: '2026-11-30T03:00:00Z' } } as unknown as MeshWorkQueueEntry;
        expect(ownerRoundGrantRefusal(fake(answered(answer('a', '2026-11-30T02:00:00Z'))), started, 'd1')).toMatch(/before the current review round/);
        expect(ownerRoundGrantRefusal(fake(answered(answer('a', '2026-11-30T04:00:00Z'))), started, 'd1')).toBeNull();
    });
});
