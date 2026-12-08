import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({ dir: '', mesh: undefined as any }));
vi.mock('../../src/config/config.js', () => ({ getConfigDir: () => state.dir, getMachineId: () => 'watch-test', getMachineNickname: () => null }));
vi.mock('../../src/config/mesh-config.js', () => ({ getMesh: (id: string) => id === 'mesh' ? state.mesh : undefined, listMeshes: () => [], getMeshByRepo: () => undefined }));
vi.mock('../../src/assistant/assistant-registry.js', () => ({ getAssistantRegistry: () => ({ read: () => ({ sessionId: 'assistant' }) }) }));
import { watchCompanion, watchCompanionSpecs } from '../../src/commands/high-family/watch-companion.js';
import { classifyDecisionCaller } from '../../src/commands/high-family/mission-decisions.js';
import { upsertStructuredMission } from '../../src/mesh/mesh-mission-structured.js';
import { answerMissionDecision } from '../../src/mesh/mesh-mission-decisions.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { setMissionChangeListener } from '../../src/mesh/mesh-mission-change-notifier.js';
import { enqueueTask } from '../../src/mesh/mesh-work-queue.js';
import { quotaOverrideAnswerGuard } from '../../src/mesh/mesh-quota-override.js';
import { DaemonCommandRouter } from '../../src/commands/router.js';

const ctx = { deps: { statusInstanceId: 'daemon-host' }, components: () => { throw new Error('offline coordinator'); } } as any;
const store = () => MeshRuntimeStore.getInstance();
const run = (args: Record<string, unknown> = {}) => watchCompanion(ctx, { _commandSource: 'watch_companion', meshId: 'mesh', deviceId: 'device', requestId: 'request', expiresAt: Date.now() + 20_000, ...args });
function ask(decision: Record<string, unknown> = {}) {
    const result = upsertStructuredMission('mesh', { title: 'Watch decision', goal: 'goal', itemsAdd: [{ kind: 'decision', question: '진행할까요?', options: [{ label: '진행' }, { label: '보류' }, { label: '추가 라운드' }], allowFreeText: true, ...decision }] }, { actor: 'coordinator' });
    const itemId = result.result.itemResults[0].id!;
    const item = store().missionItems().getItem('mesh', itemId)!;
    return { itemId, missionId: item.missionId, expectedRevision: item.decision?.answerRevision ?? 0, expectedMissionVersion: store().getMission('mesh', item.missionId)!.version };
}
beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'watch-companion-test-'));
    state.mesh = { id: 'mesh', meshHost: { role: 'host', hostDaemonId: 'daemon-host' }, nodes: [] };
    setMissionChangeListener(() => {});
});
afterEach(() => { setMissionChangeListener(null); MeshRuntimeStore.resetForTests(); rmSync(state.dir, { recursive: true, force: true }); });

describe('watch decision ingress (real mission store)', () => {
    it('has a dedicated source; ordinary owner commands cannot impersonate watch', async () => {
        expect(watchCompanionSpecs[0].sources).toEqual(['watch_companion']);
        for (const source of ['ipc', 'api', 'p2p', 'push_relay', 'external_agent', 'mesh', 'ws', 'internal', 'standalone', 'ext']) {
            expect(await run({ operation: 'status', _commandSource: source })).toMatchObject({ success: false, code: 'watch_auth_required' });
        }
        expect(classifyDecisionCaller({ _commandSource: 'watch_companion', via: 'watch' })).toMatchObject({ ok: false });
        expect(classifyDecisionCaller({ _commandSource: 'p2p', via: 'watch' })).toMatchObject({ ok: false });
        const router = new DaemonCommandRouter({ commandHandler: { rejectUnknown: async () => ({ success: false }) }, cliManager: {}, cdpManagers: new Map(), providerLoader: {}, instanceManager: { listInstanceIds: () => [] }, detectedIdes: { value: [] }, sessionRegistry: {}, statusInstanceId: 'daemon-host' } as any);
        for (const source of ['api', 'ipc', 'mesh', 'p2p', 'ws']) {
            expect(await router.execute('watch_companion', {}, source)).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
        }
        expect(await router.execute('send_chat', {}, 'watch_companion')).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    });
    it('answers exact decisions with watch provenance and never overwrites an answered item on duplicate/reordered tap', async () => {
        const d = ask();
        const args = { operation: 'answer', itemId: d.itemId, expectedRevision: d.expectedRevision, expectedMissionVersion: d.expectedMissionVersion, optionId: 'b' };
        expect(await run(args)).toMatchObject({ success: true, action: 'answered' });
        const saved = store().missionItems().getItem('mesh', d.itemId)!;
        expect(saved.decision?.answer).toMatchObject({ by: 'owner', via: 'watch', optionId: 'b', ingress: 'watch_companion:device:request' });
        expect(await run(args)).toMatchObject({ success: false, code: 'decision_not_open' });
        expect(await run({ ...args, optionId: 'a', requestId: 'later' })).toMatchObject({ success: false, code: 'decision_not_open' });
        expect(store().missionItems().listEvents('mesh', d.missionId, { types: ['decision_answered'] })).toHaveLength(1);
    });
    it('accepts allowed short text and rejects wrong owner origins, revision and expiry', async () => {
        const d = ask();
        const args = { operation: 'answer', ...d, text: '로그를 먼저 확인해 주세요.' };
        delete (args as any).missionId;
        expect(await run({ ...args, expectedRevision: 8 })).toMatchObject({ success: false, code: 'stale_revision' });
        expect(await run({ ...args, expiresAt: Date.now() - 1 })).toMatchObject({ success: false, code: 'invalid_or_expired_request' });
        expect(await run({ ...args, via: 'dashboard' })).toMatchObject({ success: false });
        expect(await run(args)).toMatchObject({ success: true });
        expect(store().missionItems().getItem('mesh', d.itemId)?.decision?.answer?.text).toBe('로그를 먼저 확인해 주세요.');
    });
    it('fails closed after prompt edits, decision due time or a dashboard answer', async () => {
        const d = ask();
        store().missionItems().bumpVersion('mesh', d.missionId);
        expect(await run({ operation: 'answer', itemId: d.itemId, expectedRevision: 0, expectedMissionVersion: d.expectedMissionVersion, optionId: 'a' })).toMatchObject({ code: 'stale_revision' });
        const expired = ask({ question: 'Expired decision', dueAt: new Date(Date.now() - 1000).toISOString() });
        expect(await run({ operation: 'answer', itemId: expired.itemId, expectedRevision: 0, expectedMissionVersion: expired.expectedMissionVersion, optionId: 'a' })).toMatchObject({ code: 'decision_expired' });
        answerMissionDecision({ meshId: 'mesh', itemId: d.itemId, optionId: 'c' }, { by: 'owner', via: 'dashboard' });
        expect(await run({ operation: 'answer', itemId: d.itemId, expectedRevision: 0, expectedMissionVersion: d.expectedMissionVersion, optionId: 'a' })).toMatchObject({ code: 'decision_not_open' });
    });
    it('rejects another mesh and a member host, and does not broaden special-owner guards', async () => {
        expect(await run({ operation: 'status', meshId: 'another' })).toMatchObject({ code: 'mesh_host_required' });
        state.mesh.meshHost.role = 'member';
        expect(await run({ operation: 'status' })).toMatchObject({ code: 'mesh_host_required' });
        state.mesh.meshHost.role = 'host';
        // Existing special guard is tested at the shared decision function, not bypassed in watch handler.
        const d = ask({ dedupe_key: 'project-transfer:0123456789abcdef0123456789abcdef' });
        const item = store().missionItems().getItem('mesh', d.itemId)!;
        expect(await run({ operation: 'answer', itemId: d.itemId, expectedRevision: 0, expectedMissionVersion: d.expectedMissionVersion, optionId: 'a' })).toMatchObject({ code: 'transfer_decision_dashboard_only' });
        expect(quotaOverrideAnswerGuard('k:quota-override:task', 'watch', 'b')).not.toBeNull();
        expect(classifyDecisionCaller({ _commandSource: 'ipc', via: 'watch' })).toMatchObject({ ok: false });
        expect(item.state).toBe('open');
    });
    it('holds the selected real pending task through notBefore+revision, rejects stale/active/stage tasks', async () => {
        const task = enqueueTask('mesh', 'Pending work', { difficulty: 'medium' });
        expect(await run({ operation: 'hold', taskId: task.id, expectedRevision: task.revision ?? 0 })).toMatchObject({ success: true });
        const held = store().findQueueEntryById('mesh', task.id)!;
        expect(Date.parse(String(held.notBefore))).toBeGreaterThan(Date.now() + 14 * 60_000);
        expect(await run({ operation: 'hold', taskId: task.id, expectedRevision: task.revision ?? 0 })).toMatchObject({ code: 'stale_revision' });
        store().updateQueueEntry({ ...held, status: 'assigned', assignedSessionId: 'session' });
        expect(await run({ operation: 'hold', taskId: task.id, expectedRevision: held.revision })).toMatchObject({ code: 'pending_task_required' });
        expect(await run({ operation: 'hold', taskId: 'missing', expectedRevision: 0 })).toMatchObject({ code: 'pending_task_required' });
    });
    it('requires phone continuation when the watch projection cannot show a full question or option', async () => {
        const d = ask({ question: '긴 질문'.repeat(80) });
        const snapshot = await run({ operation: 'status' }) as any;
        expect(snapshot.decisions.find((v: any) => v.itemId === d.itemId).dashboardOnly).toBe(true);
        expect(snapshot.decisions[0].question.length).toBeLessThanOrEqual(160);
        expect(await run({ operation: 'answer', itemId: d.itemId, expectedRevision: 0, expectedMissionVersion: d.expectedMissionVersion, optionId: 'a' })).toMatchObject({ code: 'phone_required' });
        expect(store().missionItems().getItem('mesh', d.itemId)?.state).toBe('open');
    });
});
