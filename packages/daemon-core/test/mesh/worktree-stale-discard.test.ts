// ---------------------------------------------------------------------------
// mesh_cleanup_worktree_nodes — discard_stale (registered nodes) and `path`
// (unregistered worktrees). REAL git in per-test temp repos; the config dir
// (archive + ledger + retention state) is a temp root, never ~/.adhdev.
// Spawns real git → listed in vitest.git-suites.mts.
// ---------------------------------------------------------------------------
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';
import { execFileSync } from 'child_process';

const testTmpDir = join(tmpdir(), `adhdev-stale-discard-test-${randomUUID().slice(0, 8)}`);
const testConfigDir = join(testTmpDir, '.adhdev');

vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!fs.existsSync(testConfigDir)) fs.mkdirSync(testConfigDir, { recursive: true });
        return testConfigDir;
    },
    loadConfig: () => ({ machineId: 'test-host-machine' }),
    getMachineId: () => 'test-host-machine',
    getMachineNickname: () => null,
}));

import { runStaleNodeDiscard } from '../../src/mesh/worktree-stale-discard.js';
import {
    discoverUnregisteredWorktrees,
    runUnregisteredWorktreeCleanup,
} from '../../src/mesh/unregistered-worktree-cleanup.js';
import { DISCARD_STALE_MIN_AGE_MS } from '../../src/mesh/worktree-discard-archive.js';
import { __deleteWorktreeNodeRetentionStateForTests, type WorktreeRetentionDeps } from '../../src/mesh/mesh-worktree-retention.js';
import { meshWorktreeRetentionHandlers } from '../../src/commands/med-family/mesh-worktree-retention.js';
import { readLocalRecords } from '../../src/mesh/mesh-local-records.js';

const MESH_ID = 'mesh_discard_test';
const LOCAL = 'test-host-machine';
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.now();
const OLD = NOW - 30 * DAY;
const RECENT = NOW - 2 * DAY;

function git(cwd: string, args: string[], whenMs?: number): string {
    const date = whenMs ? `@${Math.floor(whenMs / 1000)} +0000` : undefined;
    return execFileSync('git', args, {
        cwd, encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
            GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
            GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
            ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
        },
    });
}

let base = '';
let wtRoot = '';
beforeEach(() => {
    fs.mkdirSync(testTmpDir, { recursive: true });
    base = join(testTmpDir, `base-${randomUUID().slice(0, 6)}`);
    wtRoot = join(testTmpDir, `wts-${randomUUID().slice(0, 6)}`);
    fs.mkdirSync(base, { recursive: true });
    fs.mkdirSync(wtRoot, { recursive: true });
    git(base, ['init', '-b', 'main']);
    fs.writeFileSync(join(base, 'a.txt'), 'a\n');
    git(base, ['add', '.']);
    git(base, ['commit', '-m', 'init'], OLD - 5 * DAY);
    __deleteWorktreeNodeRetentionStateForTests();
});
afterEach(() => {
    try { fs.rmSync(base, { recursive: true, force: true }); fs.rmSync(wtRoot, { recursive: true, force: true }); } catch { /* ignore */ }
});

function addWorktree(name: string, branch: string, commitMs: number | null): string {
    const path = join(wtRoot, name);
    git(base, ['worktree', 'add', '-b', branch, path]);
    if (commitMs !== null) {
        fs.writeFileSync(join(path, `${name}.txt`), `${name}\n`);
        git(path, ['add', '.']);
        git(path, ['commit', '-m', `work ${name}`], commitMs);
    }
    return path;
}

const BASE_NODE = { id: 'node-base', workspace: base, repoRoot: base, daemonId: LOCAL, isLocalWorktree: false };
function wtNode(id: string, workspace: string, branch: string, extra: Record<string, unknown> = {}) {
    return { id, workspace, isLocalWorktree: true, worktreeBranch: branch, clonedFromNodeId: 'node-base', daemonId: LOCAL, ...extra };
}
function meshOf(...nodes: any[]) { return { id: MESH_ID, name: MESH_ID, nodes: [{ ...BASE_NODE, workspace: base, repoRoot: base }, ...nodes] }; }

interface Calls { cleanup: any[]; removed: Array<[string, string]> }
function realDeps(calls: Calls, over: Partial<WorktreeRetentionDeps> = {}): WorktreeRetentionDeps {
    return {
        precheckLocalWorktreeRemovable: async () => ({ ok: true }),
        cleanupLocalWorktreeNode: async (args) => {
            calls.cleanup.push(args);
            const ws = (args.node as any).workspace;
            git(base, ['worktree', 'remove', '--force', ws]);
            // mirrors the router: with an unmerged branch the ref is PRESERVED even with force
            return { success: true, removedPath: ws, repoRoot: base, branchRefDeleted: false, branchRefReason: 'branch_not_merged_preserved' };
        },
        getWorktreeForceCleanupConvergence: async () => ({ allow: false, error: 'worktree HEAD is not contained in checked refs: main' }),
        listSessions: async () => [],
        ...over,
    };
}
const tickOverrides = (ledgerEntries: any[] = []) => ({
    sessions: [] as any[], queueEntries: [], directDispatches: [], ledgerEntries,
    localDaemonId: LOCAL, processCwd: '/elsewhere/daemon-home', graceMs: 48 * 3600_000,
});
function discard(mesh: any, nodeId: string, calls: Calls, execute: boolean, extra: Record<string, any> = {}, deps?: WorktreeRetentionDeps) {
    return runStaleNodeDiscard(deps ?? realDeps(calls), {
        mesh, nodeId, execute, nowMs: NOW,
        tickOverrides: tickOverrides(extra.ledgerEntries), removeNodeFromMesh: (m, n) => { calls.removed.push([m, n]); return true; },
        ...extra,
    });
}
const newCalls = (): Calls => ({ cleanup: [], removed: [] });
const branchExists = (b: string) => { try { git(base, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]); return true; } catch { return false; } };

describe('discard_stale — argument rules (wire handler)', () => {
    const ctx: any = { getMeshForCommand: async () => ({ mesh: meshOf() }), deps: {} };
    it('refused without node_id (or path)', async () => {
        const res: any = await meshWorktreeRetentionHandlers.cleanup_worktree_nodes(ctx, { meshId: MESH_ID, discardStale: true, dryRun: false });
        expect(res.success).toBe(false);
        expect(res.code).toBe('discard_requires_node_id');
    });
    it('node_id and path are mutually exclusive', async () => {
        const res: any = await meshWorktreeRetentionHandlers.cleanup_worktree_nodes(ctx, { meshId: MESH_ID, nodeId: 'x', path: '/y' });
        expect(res.code).toBe('path_and_node_id_exclusive');
    });
});

describe('discard_stale — registered nodes', () => {
    it('dry-run reports discardEligible with reason and removes nothing', async () => {
        const ws = addWorktree('one', 'feat/one', OLD);
        const calls = newCalls();
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/one')), 'n1', calls, false);
        expect(res!.entry.reasonCode).toBe('convergence_unproven');
        expect(res!.entry.discard).toMatchObject({ requested: true, discardEligible: true, overriddenReason: 'convergence_unproven' });
        expect(res!.entry.discard!.ageDays).toBeGreaterThanOrEqual(29);
        expect(fs.existsSync(ws)).toBe(true);
        expect(calls.cleanup).toHaveLength(0);
        expect(fs.existsSync(join(testConfigDir, 'archive'))).toBe(false);
    });

    it('refused when the tip is younger than the staleness threshold', async () => {
        const ws = addWorktree('new', 'feat/new', RECENT);
        const calls = newCalls();
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/new')), 'n1', calls, true);
        expect(res!.entry.discard).toMatchObject({ discardEligible: false, refusalCode: 'discard_not_stale' });
        expect(res!.entry.execution).toMatchObject({ success: false, code: 'discard_not_stale' });
        expect(fs.existsSync(ws)).toBe(true);
        expect(calls.cleanup).toHaveLength(0);
        expect(DISCARD_STALE_MIN_AGE_MS).toBe(14 * DAY);
    });

    it.each([
        ['live session', { sessions: [{ sessionId: 's1', workspace: '__WS__', surfaceKind: 'live_runtime' }] }, 'live_session'],
        ['queue reference', { queueEntries: [{ status: 'pending', targetNodeId: 'n1' }] }, 'queue_reference'],
    ])('does not override non-overridable reason: %s', async (_label, override, reason) => {
        const ws = addWorktree('x', 'feat/x', OLD);
        const calls = newCalls();
        const patched: any = JSON.parse(JSON.stringify(override).replace('__WS__', ws));
        const res = await runStaleNodeDiscard(realDeps(calls), {
            mesh: meshOf(wtNode('n1', ws, 'feat/x')), nodeId: 'n1', execute: true, nowMs: NOW,
            tickOverrides: { ...tickOverrides(), ...patched },
        });
        expect(res!.entry.reasonCode).toBe(reason);
        expect(res!.entry.discard).toMatchObject({ discardEligible: false, refusalCode: 'discard_reason_not_overridable' });
        expect(res!.entry.execution).toBeUndefined();
        expect(fs.existsSync(ws)).toBe(true);
        expect(calls.cleanup).toHaveLength(0);
    });

    it('does not override a precheck refusal (dirty)', async () => {
        const ws = addWorktree('d', 'feat/d', OLD);
        const calls = newCalls();
        const deps = realDeps(calls, { precheckLocalWorktreeRemovable: async () => ({ ok: false, code: 'mesh_worktree_cleanup_dirty', error: 'dirty', recoveryHint: '' }) });
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/d')), 'n1', calls, true, {}, deps);
        expect(res!.entry.reasonCode).toBe('mesh_worktree_cleanup_dirty');
        expect(res!.entry.discard!.refusalCode).toBe('discard_reason_not_overridable');
        expect(fs.existsSync(ws)).toBe(true);
    });

    it('archives (verified bundle + manifest), then removes worktree, branch ref, membership and writes the ledger', async () => {
        const ws = addWorktree('two', 'feat/two', OLD);
        const calls = newCalls();
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/two')), 'n1', calls, true);
        const e = res!.entry;
        expect(e.execution).toMatchObject({ success: true, removed: true, branchRefDeleted: true });
        expect(e.discard!.discarded).toBe(true);
        const archive = e.discard!.archive!;
        expect(archive.dir).toBe(join(testConfigDir, 'archive', 'discarded-worktrees', MESH_ID));
        expect(archive.commitsAhead).toBe(1);
        expect(archive.bundles).toHaveLength(1);
        expect(fs.existsSync(archive.bundles[0])).toBe(true);
        git(base, ['bundle', 'verify', archive.bundles[0]]);
        const manifest = JSON.parse(fs.readFileSync(archive.manifest, 'utf8'));
        expect(manifest).toMatchObject({ nodeId: 'n1', branch: 'feat/two', commitsAhead: 1, overriddenReason: 'convergence_unproven' });
        expect(manifest.headSha).toMatch(/^[0-9a-f]{40}$/);
        // destructive steps
        expect(calls.cleanup[0].force).toBe(true);
        expect(fs.existsSync(ws)).toBe(false);
        expect(branchExists('feat/two')).toBe(false);
        expect(calls.removed).toEqual([[MESH_ID, 'n1']]);
        const removedRec = readLocalRecords(MESH_ID).find((r: any) => r.kind === 'node_removed' && r.nodeId === 'n1');
        expect((removedRec as any)?.payload).toMatchObject({ discarded: true, overriddenReason: 'convergence_unproven', archivePath: archive.dir });
    });

    it('overrides blocked_review (all other checks still run) and records the overridden reason', async () => {
        const ws = addWorktree('br', 'feat/br', OLD);
        const calls = newCalls();
        const ledgerEntries = [{
            id: randomUUID(), meshId: MESH_ID, timestamp: new Date(NOW).toISOString(), kind: 'task_completed', nodeId: 'n1',
            payload: { source: 'refine_mesh_node_async_job', refineJob: { jobId: 'j', status: 'completed', nodeId: 'n1' }, finalBranchConvergenceState: { status: 'blocked_review' } },
        }];
        const dry = await discard(meshOf(wtNode('n1', ws, 'feat/br')), 'n1', calls, false, { ledgerEntries });
        expect(dry!.entry.discard).toMatchObject({ discardEligible: true, overriddenReason: 'blocked_review,convergence_unproven' });
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/br')), 'n1', calls, true, { ledgerEntries });
        expect(res!.entry.execution).toMatchObject({ success: true, removed: true });
        expect(JSON.parse(fs.readFileSync(res!.entry.discard!.archive!.manifest, 'utf8')).overriddenReason).toBe('blocked_review,convergence_unproven');
        expect(fs.existsSync(ws)).toBe(false);
    });

    const unpushedPrecheck = async () => ({ ok: false as const, code: 'mesh_worktree_cleanup_unpushed_commits', error: '1 commit(s) not present on any remote', recoveryHint: '' });

    it('overrides the unpushed-commits precheck refusal: archived, removed, branch deleted', async () => {
        const ws = addWorktree('up', 'feat/up', OLD);
        const calls = newCalls();
        const deps = realDeps(calls, { precheckLocalWorktreeRemovable: unpushedPrecheck });
        const dry = await discard(meshOf(wtNode('n1', ws, 'feat/up')), 'n1', calls, false, {}, deps);
        expect(dry!.entry.discard).toMatchObject({ discardEligible: true });
        expect(dry!.entry.discard!.overriddenReason).toContain('mesh_worktree_cleanup_unpushed_commits');
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/up')), 'n1', calls, true, {}, deps);
        expect(res!.entry.execution).toMatchObject({ success: true, removed: true, branchRefDeleted: true });
        const archive = res!.entry.discard!.archive!;
        expect(archive.commitsAhead).toBe(1);
        git(base, ['bundle', 'verify', archive.bundles[0]]);
        expect(JSON.parse(fs.readFileSync(archive.manifest, 'utf8')).overriddenReason).toContain('mesh_worktree_cleanup_unpushed_commits');
        expect(fs.existsSync(ws)).toBe(false);
        expect(branchExists('feat/up')).toBe(false);
        expect(calls.removed).toEqual([[MESH_ID, 'n1']]);
    });

    it('unpushed but not stale -> discard_not_stale, nothing removed', async () => {
        const ws = addWorktree('upnew', 'feat/upnew', RECENT);
        const calls = newCalls();
        const deps = realDeps(calls, { precheckLocalWorktreeRemovable: unpushedPrecheck });
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/upnew')), 'n1', calls, true, {}, deps);
        expect(res!.entry.execution).toMatchObject({ success: false, code: 'discard_not_stale' });
        expect(fs.existsSync(ws)).toBe(true);
        expect(branchExists('feat/upnew')).toBe(true);
        expect(calls.cleanup).toHaveLength(0);
    });

    it('unpushed override does not cover a live-session refusal from the precheck', async () => {
        const ws = addWorktree('upl', 'feat/upl', OLD);
        const calls = newCalls();
        const deps = realDeps(calls, { precheckLocalWorktreeRemovable: async () => ({ ok: false, code: 'mesh_worktree_cleanup_live_session_unverified', error: 'x', recoveryHint: '' }) });
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/upl')), 'n1', calls, true, {}, deps);
        expect(res!.entry.discard!.refusalCode).toBe('discard_reason_not_overridable');
        expect(fs.existsSync(ws)).toBe(true);
    });

    it('archive failure refuses and removes nothing', async () => {
        const ws = addWorktree('af', 'feat/af', OLD);
        const calls = newCalls();
        const { defaultGitRunner } = await import('../../src/mesh/worktree-discard-archive.js');
        const runGit = async (args: string[], cwd: string) => {
            if (args[0] === 'bundle' && args[1] === 'verify') throw new Error('verify boom');
            return defaultGitRunner(args, cwd);
        };
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/af')), 'n1', calls, true, { runGit });
        expect(res!.entry.execution).toMatchObject({ success: false, code: 'discard_archive_failed' });
        expect(calls.cleanup).toHaveLength(0);
        expect(fs.existsSync(ws)).toBe(true);
        expect(branchExists('feat/af')).toBe(true);
        expect(calls.removed).toHaveLength(0);
    });

    it('a worktree that turns dirty after planning is refused by the explicit clean re-check', async () => {
        const ws = addWorktree('dirty', 'feat/dirty', OLD);
        fs.writeFileSync(join(ws, 'untracked.txt'), 'x');
        const calls = newCalls();
        const res = await discard(meshOf(wtNode('n1', ws, 'feat/dirty')), 'n1', calls, true);
        expect(res!.entry.execution).toMatchObject({ success: false, code: 'mesh_worktree_cleanup_dirty' });
        expect(fs.existsSync(ws)).toBe(true);
        expect(calls.cleanup).toHaveLength(0);
    });
});

describe('unregistered worktrees (path)', () => {
    const baseOpts = () => ({ nowMs: NOW, sessions: [] as any[], processCwd: '/elsewhere/daemon-home', localDaemonId: LOCAL });
    const run = (mesh: any, path: string, execute: boolean, discardStale = false, extra: Record<string, any> = {}) =>
        runUnregisteredWorktreeCleanup({ mesh, path, execute, discardStale, ...baseOpts(), ...extra });

    it('refuses: not a worktree / main tree / registered node', async () => {
        const ws = addWorktree('reg', 'feat/reg', OLD);
        const mesh = meshOf(wtNode('n1', ws, 'feat/reg'));
        expect((await run(mesh, join(testTmpDir, 'nope'), false)).reasonCode).toBe('unregistered_path_not_a_worktree');
        expect((await run(mesh, base, false)).reasonCode).toBe('unregistered_path_main_worktree');
        expect((await run(mesh, ws, false)).reasonCode).toBe('unregistered_path_registered_node');
    });

    it('refuses: cwd inside, live session, dirty, stash', async () => {
        const p = addWorktree('u1', 'feat/u1', OLD);
        const mesh = meshOf();
        expect((await run(mesh, p, false, false, { processCwd: join(p, 'sub') })).reasonCode).toBe('unregistered_path_cwd_reference');
        expect((await run(mesh, p, false, false, { sessions: [{ sessionId: 's', workspace: join(p, 'deep'), surfaceKind: 'live_runtime' }] })).reasonCode).toBe('unregistered_path_live_session');
        expect((await run(mesh, p, false, false, { sessions: undefined })).reasonCode).toBe('unregistered_path_live_session');
        fs.writeFileSync(join(p, 'dirty.txt'), 'x');
        expect((await run(mesh, p, false)).reasonCode).toBe('unregistered_path_dirty');
        git(p, ['add', '.']);
        git(p, ['stash']);
        expect((await run(mesh, p, false)).reasonCode).toBe('unregistered_path_stash_present');
        expect(fs.existsSync(p)).toBe(true);
    });

    it('contained branch: dry-run plans, execute removes worktree + branch and records the ledger', async () => {
        const p = addWorktree('merged', 'feat/merged', OLD);
        git(base, ['merge', '--no-ff', '-m', 'merge', 'feat/merged']);
        const mesh = meshOf();
        const plan = await run(mesh, p, false);
        expect(plan).toMatchObject({ candidate: true, contained: true, containedBy: 'ancestor', needsDiscardStale: false, branch: 'feat/merged' });
        expect(plan.head).toMatch(/^[0-9a-f]{40}$/);
        expect(fs.existsSync(p)).toBe(true);
        const res = await run(mesh, p, true);
        expect(res.execution).toMatchObject({ success: true, removed: true, branchRefDeleted: true });
        expect(fs.existsSync(p)).toBe(false);
        expect(branchExists('feat/merged')).toBe(false);
        const rec = readLocalRecords(MESH_ID).find((r: any) => r.kind === 'worktree_directory_removed' && (r as any).payload?.source === 'unregistered_worktree_cleanup');
        expect(rec).toBeTruthy();
    });

    it('uncontained: execute requires discard_stale; then staleness + archive; then removed', async () => {
        const p = addWorktree('unmerged', 'feat/unmerged', OLD);
        const mesh = meshOf();
        const plan = await run(mesh, p, false);
        expect(plan).toMatchObject({ contained: false, needsDiscardStale: true });
        const noFlag = await run(mesh, p, true);
        expect(noFlag.reasonCode).toBe('unregistered_path_uncontained_requires_discard_stale');
        expect(fs.existsSync(p)).toBe(true);
        const res = await run(mesh, p, true, true);
        expect(res.execution).toMatchObject({ success: true, removed: true });
        expect(res.discard!.archive!.commitsAhead).toBe(1);
        git(base, ['bundle', 'verify', res.discard!.archive!.bundles[0]]);
        expect(fs.existsSync(p)).toBe(false);
        expect(branchExists('feat/unmerged')).toBe(false);
    });

    it('uncontained + too recent: discard_not_stale, nothing removed', async () => {
        const p = addWorktree('fresh', 'feat/fresh', RECENT);
        const res = await run(meshOf(), p, true, true);
        expect(res.execution).toMatchObject({ success: false, code: 'discard_not_stale' });
        expect(fs.existsSync(p)).toBe(true);
        expect(branchExists('feat/fresh')).toBe(true);
    });

    it('discovery lists unregistered worktrees only (not main, not registered nodes)', async () => {
        const reg = addWorktree('r', 'feat/r', OLD);
        const loose = addWorktree('l', 'feat/l', OLD);
        const list = await discoverUnregisteredWorktrees({ mesh: meshOf(wtNode('n1', reg, 'feat/r')), ...baseOpts() });
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({ branch: 'feat/l', contained: false });
        expect(list[0].path.endsWith('/l')).toBe(true);
        expect(list[0].ageDays).toBeGreaterThanOrEqual(29);
        expect(list[0]).toMatchObject({ baseNodeId: 'node-base', daemonId: LOCAL });
        expect(fs.existsSync(loose)).toBe(true);
    });

    it('forwarded path request: judged against the RECEIVING daemon id - a base repo of another machine never qualifies', async () => {
        const wt = addWorktree('fwd', 'feat/fwd', OLD);
        // The only base node of this repo belongs to a different machine than the receiver.
        const foreign = { id: 'node-base', workspace: base, repoRoot: base, daemonId: 'daemon_other_machine', isLocalWorktree: false };
        const mesh = { id: MESH_ID, name: MESH_ID, nodes: [foreign] };
        const res = await run(mesh, wt, true, true);
        expect(res.reasonCode).toBe('unregistered_path_not_a_worktree');
        expect(fs.existsSync(wt)).toBe(true);
        expect(await discoverUnregisteredWorktrees({ mesh, ...baseOpts() })).toHaveLength(0);
        // A path outside every local base repo is refused even when the mesh has a local base node.
        expect((await run(meshOf(), join(testTmpDir, 'elsewhere'), true, true)).reasonCode).toBe('unregistered_path_not_a_worktree');
    });
});
