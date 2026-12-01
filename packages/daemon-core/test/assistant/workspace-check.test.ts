import { describe, expect, it } from 'vitest';
import { checkMeshWorkspaces, type WorkspaceCheckDeps } from '../../src/assistant/workspace-check.js';
import { originIdentityOf } from '../../src/assistant/workspace-health.js';

const GIT_OK = { isGitRepo: true, workspace: '/w', branch: 'main', upstream: 'origin/main', upstreamStatus: 'unavailable', ahead: 1, behind: 2, staged: 0, modified: 3, untracked: 4, deleted: 0, renamed: 0, hasConflicts: false, headMessage: 'SECRET commit message', conflictFiles: ['secret.txt'] };
const SELF = 'daemon_mach_self';
const MEMBER = 'daemon_mach_member';
const mesh = (nodes: any[]) => ({ nodes } as any);
const self = { id: 'n-self', daemonId: SELF, workspace: '/Users/me/Work/proj', machineNickname: 'mac' };
const member = { id: 'n-member', daemonId: MEMBER, workspace: '/home/dev/work/proj', machineNickname: 'laptop' };

function deps(over: Partial<WorkspaceCheckDeps> & { local?: Record<string, any>; remote?: Record<string, any> } = {}) {
    const calls: Array<{ where: string; cmd: string; args: any }> = [];
    const d: WorkspaceCheckDeps = {
        selfDaemonId: SELF,
        execute: async (cmd, args) => { calls.push({ where: 'local', cmd, args }); return (over.local ?? {})[cmd] ?? { success: false, error: 'unconfigured' }; },
        dispatch: over.dispatch ?? (async (daemonId, cmd, args) => { calls.push({ where: daemonId, cmd, args }); return { success: true, result: (over.remote ?? {})[cmd] ?? { success: false, error: 'unconfigured' } }; }),
    };
    return { d, calls };
}

describe('workspace_check', () => {
    it('checks a local node in-process and reports branch, ahead/behind, dirty counts and a sanitized origin only', async () => {
        const { d, calls } = deps({ local: { git_status: { success: true, status: GIT_OK }, git_remote_url: { success: true, remoteUrl: 'https://user:tok3n@github.com/vilmire/adhdev.git', remote: 'origin' } } });
        const out = await checkMeshWorkspaces(d, mesh([self]));
        expect(out.nodes).toEqual([{
            node: 'n-self', machine: 'mac', workspace: '/Users/me/Work/proj', status: 'ok', exists: true, isGitRepo: true,
            branch: 'main', upstream: 'origin/main', upstreamStatus: 'unavailable', ahead: 1, behind: 2,
            dirty: { staged: 0, modified: 3, untracked: 4, deleted: 0, renamed: 0, conflicts: false }, origin: 'github.com/vilmire/adhdev',
        }]);
        const text = JSON.stringify(out);
        for (const leak of ['tok3n', 'SECRET', 'secret.txt']) expect(text).not.toContain(leak);
        expect(calls.every((c) => c.where === 'local')).toBe(true);
        expect(calls[0]!.args).toMatchObject({ workspace: '/Users/me/Work/proj', refreshUpstream: false });
    });

    it('asks the member daemon over the mesh dispatch and reports a deleted folder as workspace_missing', async () => {
        const { d, calls } = deps({
            local: { git_status: { success: true, status: GIT_OK }, git_remote_url: { success: true, remoteUrl: 'git@github.com:a/b.git' } },
            remote: { git_status: { success: false, reason: 'invalid_args', error: 'Workspace must be an existing directory' } },
        });
        const out = await checkMeshWorkspaces(d, mesh([self, member]));
        const row = out.nodes.find((n) => n.node === 'n-member')!;
        expect(row).toMatchObject({ status: 'issue', issue: 'workspace_missing', exists: false, isGitRepo: false, workspace: '/home/dev/work/proj', machine: 'laptop' });
        expect(JSON.stringify(row)).not.toContain('existing directory');
        expect(calls.filter((c) => c.where === MEMBER).map((c) => c.cmd)).toEqual(['git_status']);
        expect(out.nodes.find((n) => n.node === 'n-self')).toMatchObject({ status: 'ok', origin: 'github.com/a/b' });
    });

    it('a member whose dispatch fails, times out or is unsupported is unknown, never ok', async () => {
        for (const [dispatch, reason] of [
            [async () => { throw new Error('p2p_daemon_offline'); }, 'unreachable'],
            [async () => ({ success: false, error: 'Unknown command: git_status' }), 'peer_unsupported'],
            [async () => 'garbage', 'unreachable'],
        ] as const) {
            const { d } = deps({ dispatch });
            const out = await checkMeshWorkspaces(d, mesh([member]));
            expect(out.nodes[0]).toMatchObject({ status: 'unknown', unknownReason: reason, exists: null, isGitRepo: null });
            expect(out.nodes[0]).not.toHaveProperty('issue');
        }
    });

    it('without a mesh transport a member node is unknown; a node with no workspace is unknown', async () => {
        const { d } = deps();
        delete (d as any).dispatch;
        const out = await checkMeshWorkspaces(d, mesh([member, { id: 'bare', daemonId: SELF }]));
        expect(out.nodes.map((n) => [n.node, n.status, n.unknownReason])).toEqual([['n-member', 'unknown', 'no_mesh_transport'], ['bare', 'unknown', 'no_workspace']]);
    });

    it('a transient git failure is unknown, not a repo problem; not-a-repo and detached head are issues', async () => {
        const status = (git: any) => deps({ local: { git_status: { success: true, status: git } } }).d;
        const run = async (git: any) => (await checkMeshWorkspaces(status(git), mesh([self]))).nodes[0]!;
        expect(await run({ isGitRepo: false, reason: 'timeout', error: 'x' })).toMatchObject({ status: 'unknown', unknownReason: 'git_probe_failed' });
        expect(await run({ isGitRepo: false, reason: 'not_git_repo', error: 'x' })).toMatchObject({ status: 'issue', issue: 'not_a_git_repo', exists: true, isGitRepo: false });
        expect(await run({ ...GIT_OK, branch: null })).toMatchObject({ status: 'issue', issue: 'detached_head' });
    });

    it('filters by machine label / node id and reports a non-GitHub origin as non_github', async () => {
        const { d, calls } = deps({ local: { git_status: { success: true, status: GIT_OK }, git_remote_url: { success: true, remoteUrl: 'https://gitlab.com/a/b.git' } } });
        const out = await checkMeshWorkspaces(d, mesh([self, member]), { machine: 'MAC' });
        expect(out.nodes.map((n) => n.node)).toEqual(['n-self']);
        expect(out.nodes[0]!.origin).toBe('non_github');
        expect(calls.some((c) => c.where === MEMBER)).toBe(false);
        expect((await checkMeshWorkspaces(d, mesh([self, member]), { machine: 'n-member' })).nodes.map((n) => n.node)).toEqual(['n-member']);
    });
});

describe('originIdentityOf', () => {
    it('is the GitHub identity, non_github, or none — never the URL', () => {
        expect(originIdentityOf('https://x:y@github.com/o/r.git')).toBe('github.com/o/r');
        expect(originIdentityOf('git@github.com:o/r.git')).toBe('github.com/o/r');
        expect(originIdentityOf('ssh://git@example.com/o/r')).toBe('non_github');
        expect(originIdentityOf('/local/path')).toBe('non_github');
        expect(originIdentityOf('')).toBe('none');
    });
});

describe('classifyWorkspaceGit: a vanished folder is workspace_missing however it is reported', () => {
    it.each([
        [{ isGitRepo: false, reason: 'invalid_args', error: 'Workspace must be an existing directory' }, 'workspace_missing'],
        [{ isGitRepo: false, reason: 'unknown', error: 'spawn /usr/bin/git ENOENT' }, 'workspace_missing'],
        [{ isGitRepo: false, reason: 'not_a_repo', error: "fatal: cannot change to '/x/y': No such file or directory" }, 'workspace_missing'],
        [{ isGitRepo: false, reason: 'workspace_missing' }, 'workspace_missing'],
        // relayed from a member: the reason code is lost, the message survives (live 2026-12-02, Air)
        [{ isGitRepo: false, error: 'Workspace must be an existing directory' }, 'workspace_missing'],
        [{ isGitRepo: false, reason: 'git_not_installed', error: 'spawn git ENOENT' }, 'git_unavailable'],
        [{ isGitRepo: false, reason: 'not_a_repo', error: 'fatal: not a git repository' }, 'not_a_git_repo'],
    ])('%j → %s', async (git, code) => {
        const { classifyWorkspaceGit } = await import('../../src/assistant/workspace-health.js');
        expect(classifyWorkspaceGit(git)).toBe(code);
    });
});
