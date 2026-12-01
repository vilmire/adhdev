/**
 * `workspace_check` verb (commands/high-family/assistant-workspace.ts) over fake ports: a project hosted
 * here is checked in-process (local node) and over the mesh dispatch (member node, offline → unknown);
 * a project hosted elsewhere asks its host with op `workspace_check`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { assistantWorkspaceHandlers } from '../../src/commands/high-family/assistant-workspace.js';
import { createAssistantServices, setAssistantServicesForTests } from '../../src/assistant/assistant-services.js';
import { setAssistantProjectPortsForTests, type AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';
import type { LocalMeshEntry } from '../../src/repo-mesh-types.js';

const SELF = 'daemon_mach_self';
const OTHER = 'daemon_mach_other';
const GIT = { isGitRepo: true, branch: 'main', upstream: 'origin/main', upstreamStatus: 'unavailable', ahead: 0, behind: 0, staged: 0, modified: 0, untracked: 0, deleted: 0, renamed: 0, hasConflicts: false };
let dir: string;
let dispatch: ReturnType<typeof vi.fn>;
let callHost: ReturnType<typeof vi.fn>;
const meshes: LocalMeshEntry[] = [
    { id: 'mesh_a', name: 'BATRP', repoIdentity: 'github.com/o/batrp', nodes: [
        { id: 'n1', workspace: '/w/batrp', daemonId: SELF, machineNickname: 'mac' },
        { id: 'n2', workspace: '/home/dev/work/proj', daemonId: OTHER, machineNickname: 'laptop' },
    ] },
    { id: 'mesh_b', name: 'Blog', repoIdentity: 'github.com/o/blog', nodes: [{ id: 'n3', workspace: '/w/blog', daemonId: OTHER, machineNickname: 'laptop' }] },
] as unknown as LocalMeshEntry[];
const run = (args: Record<string, unknown>) => assistantWorkspaceHandlers[ASSISTANT_VERB.workspaceCheck]({} as any, args) as Promise<any>;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'adhdev-workspace-check-'));
    dispatch = vi.fn(async () => { throw new Error('p2p_daemon_offline'); });
    callHost = vi.fn(async () => ({ ok: true, result: { success: true, result: { nodes: [{ node: 'n3', status: 'issue', issue: 'workspace_missing' }] } } }));
    const ports = {
        selfDaemonId: () => SELF,
        listMeshes: () => meshes,
        isHostedHere: (m: LocalMeshEntry) => m.id === 'mesh_a',
        aliases: () => ({}),
        execute: async (cmd: string) => (cmd === 'git_status' ? { success: true, status: GIT } : { success: true, remoteUrl: 'https://github.com/o/batrp.git' }),
        remoteHost: () => ({ label: 'laptop', hostDaemonId: OTHER, hostMeshId: 'mesh_b', reachable: true }),
        callHost,
        dispatchToDaemon: dispatch,
        relay: {},
    } as unknown as AssistantProjectPorts;
    setAssistantProjectPortsForTests(() => ports);
    setAssistantServicesForTests(createAssistantServices({ configDir: dir, listMeshes: () => meshes }));
});
afterEach(() => {
    setAssistantProjectPortsForTests(null);
    setAssistantServicesForTests(null);
    rmSync(dir, { recursive: true, force: true });
});

describe('workspace_check verb', () => {
    it('a hosted project: local node ok, offline member unknown (never ok)', async () => {
        const r = await run({ project: 'mesh_a' });
        expect(r).toMatchObject({ success: true, meshId: 'mesh_a', result: { host: 'this machine' } });
        const rows = Object.fromEntries(r.result.nodes.map((n: any) => [n.node, n]));
        expect(rows.n1).toMatchObject({ status: 'ok', origin: 'github.com/o/batrp' });
        expect(rows.n2).toMatchObject({ status: 'unknown', unknownReason: 'unreachable', exists: null });
        expect(dispatch).toHaveBeenCalledWith(OTHER, 'git_status', expect.objectContaining({ workspace: '/home/dev/work/proj' }));
    });

    it('a project hosted elsewhere asks its host with op workspace_check and the machine filter', async () => {
        const r = await run({ project: 'mesh_b', machine: 'laptop' });
        expect(callHost).toHaveBeenCalledWith(expect.anything(), 'workspace_check', { machine: 'laptop' });
        expect(r.result.nodes).toEqual([{ node: 'n3', status: 'issue', issue: 'workspace_missing' }]);
        expect(dispatch).not.toHaveBeenCalled();
    });

    it('an unknown project is refused', async () => {
        expect(await run({ project: 'nope' })).toMatchObject({ success: false });
    });
});
