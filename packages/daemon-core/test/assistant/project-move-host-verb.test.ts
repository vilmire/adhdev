import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

const testConfigDir = join(tmpdir(), `adhdev-move-host-verb-${randomUUID().slice(0, 8)}`, '.adhdev');
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => { if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true }); return testConfigDir; },
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));
const assistantSession = { sid: 'assistant-session-1' };
vi.mock('../../src/assistant/assistant-registry.js', () => ({
    getAssistantRegistry: () => ({ read: () => ({ sessionId: assistantSession.sid, cliType: 'claude-cli' }), reload: () => ({ sessionId: assistantSession.sid }) }),
}));
const prepared = new Map<string, { targetDaemonId: string; targetNodeId: string }>();
const prepareHostMove = vi.fn();
const abortHostMove = vi.fn();
vi.mock('../../src/commands/high-family/mesh-host-handoff.js', async (orig) => ({
    ...(await orig<typeof import('../../src/commands/high-family/mesh-host-handoff.js')>()),
    prepareHostMove: (...a: unknown[]) => prepareHostMove(...a),
    abortHostMove: (...a: unknown[]) => abortHostMove(...a),
    hostMoveStatus: async () => ({ success: true, enabled: true, source: { handoffId: 'h1', phase: 'frozen', peerDaemonId: 'daemon_mach_target', epoch: 2 }, target: null }),
    preparedMoveFor: (meshId: string, target: string, node?: string) => { const hit = prepared.get(meshId); return hit && hit.targetDaemonId === target && (!node || hit.targetNodeId === node) ? { targetNodeId: hit.targetNodeId } : null; },
}));

import { ASSISTANT_REVIEW_TURN_VERBS, ASSISTANT_TOOLS, ASSISTANT_TOOL_VERBS, ASSISTANT_VERB, ASSISTANT_WRITE_TOOLS, remoteTierOf } from '@adhdev/mesh-shared';
import { assistantMoveHostSpecs } from '../../src/commands/high-family/assistant-move-host.js';
import { getDaemonCommandRegistry } from '../../src/commands/router.js';
import { __resetMcpSessionCredentialsForTest, mintMcpSessionCredential } from '../../src/commands/mcp-command-ingress.js';
import { createAssistantServices, getAssistantServices, setAssistantServicesForTests } from '../../src/assistant/assistant-services.js';
import { setAssistantProjectPortsForTests, type AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';
import { StagedControlStore, setStagedControlStoreForTest } from '../../src/assistant/staged-control.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import type { LocalMeshEntry } from '../../src/repo-mesh-types.js';

const SELF = 'daemon_mach_assistant00001', TARGET = 'daemon_mach_target';
let hostedHere = true;
const mesh = { id: 'mv-mesh-1', name: 'Blog', repoIdentity: 'github.com/acme/blog', meshHost: { role: 'host', hostDaemonId: SELF }, nodes: [{ id: 'n1', workspace: '/w', daemonId: SELF, role: 'host' }] } as unknown as LocalMeshEntry;
const verb = assistantMoveHostSpecs[0]!;
const run = (args: Record<string, unknown>) => verb.run({ deps: { statusInstanceId: SELF }, components: () => ({}), execute: vi.fn() } as never, args);
const authed = (extra: Record<string, unknown> = {}) => ({
    project: 'blog', assistantSessionId: assistantSession.sid,
    mcpSessionCredential: mintMcpSessionCredential({ sessionId: assistantSession.sid, isCoordinator: false }), ...extra,
});
const ownerSpoke = () => getAssistantServices().inputLog.append(assistantSession.sid, 'human');
const store = () => new StagedControlStore({ configDir: testConfigDir });

beforeEach(() => {
    hostedHere = true; prepared.clear(); prepareHostMove.mockReset(); abortHostMove.mockReset();
    if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true });
    writeFileSync(join(testConfigDir, 'meshes.json'), JSON.stringify({ meshes: [mesh] }), 'utf-8');
    setAssistantServicesForTests(createAssistantServices({ configDir: testConfigDir, listMeshes: () => [mesh] }));
    setStagedControlStoreForTest(store());
    setAssistantProjectPortsForTests(() => ({
        selfDaemonId: () => SELF, listMeshes: () => [mesh], isHostedHere: () => hostedHere, aliases: () => ({}),
        coordinators: () => [], lastCoordinatorSessionId: () => null, queueCounts: () => ({ pending: 0, assigned: 0, failed: 0 }), activeMissionCount: () => 0, pendingApprovals: () => 0,
        relay: { openThread: vi.fn(), isThreadOpen: () => false, lastRelayAt: () => 0 }, execute: vi.fn(async () => ({ success: true })) as any,
        remoteHost: () => ({ label: 'x', reachable: true }), coordinatorTurns: () => ({ open: false, committed: [] }), meshStatusLine: () => null,
    }) as unknown as AssistantProjectPorts);
});
afterEach(() => {
    setAssistantProjectPortsForTests(null); setAssistantServicesForTests(null); setStagedControlStoreForTest(null);
    __resetMcpSessionCredentialsForTest(); MeshRuntimeStore.resetForTests();
    try { rmSync(dirname(testConfigDir), { recursive: true, force: true }); } catch { /* best effort */ }
});

describe('project_move_host contract', () => {
    it('is an owner-tier write tool, ipc/standalone/external_agent only, never inside a review turn', () => {
        expect(ASSISTANT_TOOLS).toContain('project_move_host');
        expect(ASSISTANT_TOOL_VERBS.project_move_host).toBe('assistant_project_move_host');
        expect(ASSISTANT_WRITE_TOOLS).toContain('project_move_host');
        expect(remoteTierOf('project_move_host')).toBe('owner');
        expect(getDaemonCommandRegistry().get('assistant_project_move_host')?.sources).toEqual(['ipc', 'standalone', 'external_agent']);
        expect(ASSISTANT_REVIEW_TURN_VERBS).not.toContain(ASSISTANT_VERB.projectMoveHost);
    });
});

describe('authority', () => {
    it('prepare / start / abort need an owner utterance this turn; status does not', async () => {
        getAssistantServices().inputLog.append(assistantSession.sid, 'relay');
        for (const op of ['prepare', 'start', 'abort']) {
            expect(await run(authed({ op, targetDaemonId: TARGET }))).toMatchObject({ success: false, code: 'owner_utterance_required' });
        }
        expect(prepareHostMove).not.toHaveBeenCalled(); expect(abortHostMove).not.toHaveBeenCalled();
        expect(await run(authed({ op: 'status' }))).toMatchObject({ success: true, move: { handoffId: 'h1', phase: 'frozen', targetDaemonId: TARGET } });
    });
    it('needs the bound assistant credential', async () => {
        ownerSpoke();
        expect(await run({ project: 'blog', op: 'prepare', targetDaemonId: TARGET, assistantSessionId: assistantSession.sid })).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
        expect(prepareHostMove).not.toHaveBeenCalled();
    });
    it('refuses a project this machine does not host', async () => {
        ownerSpoke(); hostedHere = false;
        const r: any = await run(authed({ op: 'prepare', targetDaemonId: TARGET }));
        expect(r.success).toBe(false);
        expect(prepareHostMove).not.toHaveBeenCalled();
    });
});

describe('prepare then start', () => {
    it('prepare forwards the exact target to the host-side orchestration', async () => {
        ownerSpoke();
        prepareHostMove.mockResolvedValue({ success: true, ok: true, checks: [{ id: 'is_host', ok: true }], targetNodeId: 'n-t', steps: [] });
        expect(await run(authed({ op: 'prepare', targetDaemonId: TARGET }))).toMatchObject({ success: true, ok: true, project: 'blog', meshId: mesh.id });
        expect(prepareHostMove.mock.calls[0]![1]).toEqual({ meshId: mesh.id, targetDaemonId: TARGET });
    });
    it('prepare that needs the owner says so plainly and start stays refused', async () => {
        ownerSpoke();
        prepareHostMove.mockResolvedValue({ success: false, ok: false, code: 'owner_pairing_required', needsOwner: { enableTarget: true, pairTarget: true, targetDaemonId: TARGET, targetNodeId: 'n-t', workspace: '/t' }, steps: [] });
        const r: any = await run(authed({ op: 'prepare', targetDaemonId: TARGET }));
        expect(r).toMatchObject({ success: false, result: 'needs_owner', needsOwner: { pairTarget: true } });
        expect(r.note).toContain('Enable and pair');
        expect(await run(authed({ op: 'start', targetDaemonId: TARGET }))).toMatchObject({ success: false, code: 'prepare_required' });
    });
    it('start without a passing prepare for the same target is refused and stages nothing', async () => {
        ownerSpoke();
        expect(await run(authed({ op: 'start', targetDaemonId: TARGET }))).toMatchObject({ success: false, code: 'prepare_required' });
        prepared.set(mesh.id, { targetDaemonId: 'daemon_mach_other', targetNodeId: 'n-o' });
        expect(await run(authed({ op: 'start', targetDaemonId: TARGET }))).toMatchObject({ success: false, code: 'prepare_required' });
        expect(store().list()).toEqual([]);
    });
    it('start after a passing prepare only stages the owner card (no move runs), and repeats reuse it', async () => {
        ownerSpoke();
        prepared.set(mesh.id, { targetDaemonId: TARGET, targetNodeId: 'n-t' });
        const first: any = await run(authed({ op: 'start', targetDaemonId: TARGET, interpretedFrom: 'move the blog host to the other mac' }));
        expect(first).toMatchObject({ success: true, result: 'proposed' });
        const again: any = await run(authed({ op: 'start', targetDaemonId: TARGET }));
        expect(again.stagedId).toBe(first.stagedId);
        expect(store().list()).toMatchObject([{ kind: 'host_handoff', meshId: mesh.id, targetDaemonId: TARGET, targetNodeId: 'n-t' }]);
    });
    it('abort goes to the engine', async () => {
        ownerSpoke();
        abortHostMove.mockResolvedValue({ success: true });
        expect(await run(authed({ op: 'abort' }))).toMatchObject({ success: true, result: 'done' });
        abortHostMove.mockResolvedValue({ success: false, code: 'too_late', error: 'activation already sent' });
        expect(await run(authed({ op: 'abort' }))).toMatchObject({ success: false, code: 'too_late' });
    });
});
