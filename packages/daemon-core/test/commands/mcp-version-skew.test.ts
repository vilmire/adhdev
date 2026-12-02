/**
 * Version skew between a session's long-lived MCP server and the daemon (2026-12-02): the MCP reports
 * the daemon version it started under in the IPC `mcpAuth` envelope; the daemon records it per session
 * and project_status marks sessions whose MCP is older. Content-free (two versions + a boolean).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
    __resetMcpSessionContactForTest,
    __resetMcpSessionCredentialsForTest,
    getMcpOutdatedFact,
    mintMcpSessionCredential,
    setDaemonVersionForMcp,
} from '../../src/commands/mcp-command-ingress.js';
import { attachIpcMcpAuthority, readIpcMcpAuthEnvelope } from '../../src/commands/mcp-authority-attach.js';
import { registerMeshCoordinator, unregisterMeshCoordinator } from '../../src/mesh/coordinator-registry.js';
import { projectSessionView } from '../../src/assistant/project-session-view.js';

afterEach(() => {
    for (const id of ['s1', 'coord-1']) unregisterMeshCoordinator(id);
    __resetMcpSessionCredentialsForTest();
    __resetMcpSessionContactForTest();
});

const env = (auth: unknown) => readIpcMcpAuthEnvelope({ mcpAuth: auth });
function present(sessionId: string, mcpStartedUnder?: string) {
    registerMeshCoordinator({ meshId: 'm', sessionId, workspace: '/w', startedAt: Date.now() });
    const cred = mintMcpSessionCredential({ sessionId, meshId: 'm', isCoordinator: true });
    attachIpcMcpAuthority({}, 'mesh_status', env({ sessionCredential: cred, ...(mcpStartedUnder ? { mcpStartedUnder } : {}) }));
}

describe('MCP build reported over the IPC envelope', () => {
    it('reads a bounded version string, drops junk', () => {
        expect(env({ sessionCredential: 'c', mcpStartedUnder: '1.0.83-rc.6' })).toEqual({ sessionCredential: 'c', mcpStartedUnder: '1.0.83-rc.6' });
        expect(env({ sessionCredential: 'c', mcpStartedUnder: 'v1.0.83' })).toEqual({ sessionCredential: 'c', mcpStartedUnder: '1.0.83' });
        expect(env({ sessionCredential: 'c', mcpStartedUnder: 'x y; rm -rf' })).toEqual({ sessionCredential: 'c' });
        expect(env({ sessionCredential: 'c', mcpStartedUnder: 7 })).toEqual({ sessionCredential: 'c' });
    });

    it('same build as the daemon: no fact', () => {
        setDaemonVersionForMcp('1.0.83-rc.7');
        present('s1', '1.0.83-rc.7');
        expect(getMcpOutdatedFact('s1')).toBeNull();
    });

    it('older build: fact with both versions', () => {
        setDaemonVersionForMcp('1.0.83-rc.7');
        present('s1', '1.0.83-rc.6');
        expect(getMcpOutdatedFact('s1')).toEqual({ outdated: true, mcpBuild: '1.0.83-rc.6', daemonBuild: '1.0.83-rc.7' });
    });

    it('IPC MCP that reports nothing predates the reporting: outdated, mcpBuild null', () => {
        setDaemonVersionForMcp('1.0.83-rc.7');
        present('s1');
        expect(getMcpOutdatedFact('s1')).toEqual({ outdated: true, mcpBuild: null, daemonBuild: '1.0.83-rc.7' });
    });

    it('a later credential-only frame never downgrades a reported build; a restart re-reports', () => {
        setDaemonVersionForMcp('2.0.0');
        present('s1', '2.0.0');
        present('s1');
        expect(getMcpOutdatedFact('s1')).toBeNull();
        present('s1', '1.9.0');
        expect(getMcpOutdatedFact('s1')?.mcpBuild).toBe('1.9.0');
    });

    it('unknown session or unknown daemon version: no fact', () => {
        expect(getMcpOutdatedFact('nobody')).toBeNull();
        present('s1', '1.0.0');
        expect(getMcpOutdatedFact('s1')).toBeNull(); // daemon version never set
    });
});

describe('project_status session rows', () => {
    const state = { instanceId: 'coord-1', type: 'codex-cli', status: 'idle', settings: { meshCoordinatorFor: 'project' } };
    const opts = { meshId: 'project', selfDaemonId: 'd', now: 1, localStates: [state], coordinatorSessionIds: ['coord-1'] };

    it('flags a coordinator whose MCP is outdated, with content-free fields only', () => {
        setDaemonVersionForMcp('1.0.83-rc.7');
        present('coord-1', '1.0.83-rc.6');
        const out = projectSessionView({}, { ...opts, mcpOutdatedFor: getMcpOutdatedFact });
        expect(out.sessions[0]!.mcpOutdated).toEqual({ mcpBuild: '1.0.83-rc.6', daemonBuild: '1.0.83-rc.7' });
    });

    it('omits the field when current or when no resolver is given', () => {
        setDaemonVersionForMcp('1.0.83-rc.7');
        present('coord-1', '1.0.83-rc.7');
        expect('mcpOutdated' in projectSessionView({}, { ...opts, mcpOutdatedFor: getMcpOutdatedFact }).sessions[0]!).toBe(false);
        expect('mcpOutdated' in projectSessionView({}, opts).sessions[0]!).toBe(false);
    });
});
