// mesh_cleanup_worktree_nodes — manual MCP plan/execute surface for lifecycle
// retention Slice 2. Verifies:
//   - dry-run is the DEFAULT (dryRun:true on the wire unless explicitly false),
//   - the daemon's reason-coded per-node plan passes through VERBATIM (dry-run
//     parity: per-node reasons are never hidden/remapped),
//   - execute mode splices removed nodes out of the in-memory mesh mirror,
//   - transport failures map to a coded failure (never a hidden success).
import test from 'node:test';
import assert from 'node:assert/strict';

import { meshCleanupWorktreeNodes } from '../src/tools/mesh-tools.js';

function makeCtx(daemonResult: any, calls: Array<{ verb: string; args: any }>) {
    const transport: any = {
        command: async (verb: string, args: any) => {
            calls.push({ verb, args });
            if (daemonResult instanceof Error) throw daemonResult;
            return daemonResult;
        },
        meshCommand: async (_daemonId: string, verb: string, args: any) => {
            calls.push({ verb, args });
            if (daemonResult instanceof Error) throw daemonResult;
            return daemonResult;
        },
    };
    const ctx: any = {
        mesh: {
            id: 'mesh-test',
            name: 'mesh-test',
            updatedAt: new Date().toISOString(),
            nodes: [
                { id: 'node-base', workspace: '/repo/base', isLocalWorktree: false },
                { id: 'node-wt-1', workspace: '/wt/one', isLocalWorktree: true, worktreeBranch: 'feat/a' },
                { id: 'node-wt-2', workspace: '/wt/two', isLocalWorktree: true, worktreeBranch: 'feat/b' },
            ],
        },
        transport,
        localDaemonId: 'daemon-local',
    };
    return ctx;
}

const PLAN_RESULT = {
    success: true,
    dryRun: true,
    meshId: 'mesh-test',
    graceMs: 48 * 60 * 60 * 1000,
    entries: [
        { nodeId: 'node-base', candidate: false, reasonCode: 'not_local_worktree', detail: 'base node' },
        { nodeId: 'node-wt-1', candidate: true, reasonCode: 'candidate', convergence: { allow: true, status: 'merged_to_main', source: 'node_branch_convergence' } },
        { nodeId: 'node-wt-2', candidate: false, reasonCode: 'convergence_unproven', detail: 'not contained' },
    ],
    summary: { scanned: 3, candidates: 1, skipped: 2, autoEligible: 0, removed: 0, removalFailures: 0, leaseConflicts: 0, byReason: { not_local_worktree: 1, candidate: 1, convergence_unproven: 1 } },
};

test('dry-run is the default and the reason-coded plan passes through verbatim', async () => {
    const calls: Array<{ verb: string; args: any }> = [];
    const ctx = makeCtx(PLAN_RESULT, calls);
    const raw = await meshCleanupWorktreeNodes(ctx, {});
    const result = JSON.parse(raw);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].verb, 'cleanup_worktree_nodes');
    assert.equal(calls[0].args.meshId, 'mesh-test');
    assert.equal(calls[0].args.dryRun, true, 'dry_run omitted must default to true');
    assert.equal(calls[0].args.nodeId, undefined);
    // Dry-run parity: per-node entries (with reasons) reach the caller unmodified.
    assert.deepEqual(result.entries, PLAN_RESULT.entries);
    assert.deepEqual(result.summary, PLAN_RESULT.summary);
    // Dry-run never mutates the in-memory mesh mirror.
    assert.equal(ctx.mesh.nodes.length, 3);
});

test('explicit dry_run:false executes and splices removed nodes from the mesh mirror', async () => {
    const calls: Array<{ verb: string; args: any }> = [];
    const executeResult = {
        ...PLAN_RESULT,
        dryRun: false,
        entries: [
            { nodeId: 'node-base', candidate: false, reasonCode: 'not_local_worktree' },
            { nodeId: 'node-wt-1', candidate: true, reasonCode: 'candidate', execution: { attempted: true, success: true, removed: true, branchRefDeleted: true } },
            { nodeId: 'node-wt-2', candidate: false, reasonCode: 'live_session' },
        ],
    };
    const ctx = makeCtx(executeResult, calls);
    const raw = await meshCleanupWorktreeNodes(ctx, { dry_run: false });
    const result = JSON.parse(raw);
    assert.equal(calls[0].args.dryRun, false);
    assert.equal(result.dryRun, false);
    assert.deepEqual(result.entries, executeResult.entries, 'per-node execution outcomes must not be hidden');
    assert.deepEqual(ctx.mesh.nodes.map((n: any) => n.id), ['node-base', 'node-wt-2']);
});

test('failed executions keep the node in the mirror and surface the reason', async () => {
    const calls: Array<{ verb: string; args: any }> = [];
    const executeResult = {
        ...PLAN_RESULT,
        dryRun: false,
        entries: [
            { nodeId: 'node-base', candidate: false, reasonCode: 'not_local_worktree' },
            { nodeId: 'node-wt-1', candidate: true, reasonCode: 'execution_cleanup_failed', execution: { attempted: true, success: false, code: 'mesh_worktree_cleanup_failed', error: 'git worktree remove failed' } },
            { nodeId: 'node-wt-2', candidate: false, reasonCode: 'live_session' },
        ],
    };
    const ctx = makeCtx(executeResult, calls);
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { dry_run: false }));
    assert.equal(result.entries[1].execution.code, 'mesh_worktree_cleanup_failed');
    assert.equal(ctx.mesh.nodes.length, 3, 'no node spliced when its execution failed');
});

function makeRemoteCtx(opts: {
    cleanup: any;
    localRemove?: any;
    localThrows?: boolean;
    daemonId?: string;
}) {
    const calls: Array<{ where: string; verb: string; args?: any }> = [];
    const daemonId = opts.daemonId ?? 'daemon-remote';
    const nodes = [
        { id: 'node-wt-1', daemonId, workspace: '/wt/one', isLocalWorktree: true, worktreeBranch: 'feat/a' },
    ];
    const ctx: any = {
        mesh: { id: 'mesh-test', name: 'mesh-test', updatedAt: 't', nodes },
        localDaemonId: 'daemon-local',
        transport: {
            supportsMeshRelay: true,
            command: async (verb: string, args: any) => {
                calls.push({ where: 'local', verb, args });
                if (verb === 'get_mesh') return { success: true, mesh: { id: 'mesh-test', nodes, updatedAt: 't' } };
                if (verb === 'mesh_node_route') return { success: false };
                if (verb === 'remove_mesh_node') {
                    if (opts.localThrows) throw new Error('roster down');
                    return opts.localRemove ?? { success: true, removed: true, rosterOnly: true };
                }
                return opts.cleanup;
            },
            meshCommand: async (_daemonId: string, verb: string, args: any) => {
                calls.push({ where: 'remote', verb, args });
                return opts.cleanup;
            },
        },
    };
    return { ctx, calls };
}

test('a remote node_id cleanup removes the coordinator roster without deleting data', async () => {
    const { ctx, calls } = makeRemoteCtx({
        cleanup: {
            success: true,
            dryRun: false,
            entries: [{ nodeId: 'node-wt-1', execution: { attempted: true, success: true, removed: true } }],
        },
    });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', dry_run: false }));
    const remove = calls.find(call => call.verb === 'remove_mesh_node');
    assert.equal(remove?.where, 'local');
    assert.equal(remove?.args.rosterOnly, true);
    assert.equal(remove?.args.sessionCleanupMode, 'preserve');
    assert.equal(remove?.args.force, undefined);
    assert.deepEqual(calls.filter(call => call.verb === 'cleanup_worktree_nodes').map(call => call.where), ['remote']);
    assert.equal(result.rosterReconcile[0].status, 'removed');
    assert.deepEqual(ctx.mesh.nodes.map((node: any) => node.id), []);
});

test('a remote cleanup that did not delete the node is nondeleted and stays on the roster', async () => {
    const { ctx, calls } = makeRemoteCtx({
        cleanup: {
            success: true,
            dryRun: false,
            entries: [{ nodeId: 'node-wt-1', reasonCode: 'live_session', execution: { attempted: true, success: false, removed: false } }],
        },
    });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', dry_run: false }));
    assert.equal(calls.some(call => call.verb === 'remove_mesh_node'), false);
    assert.equal(result.rosterReconcile[0].status, 'nondeleted');
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('a failed coordinator roster removal is unremoved and does not claim the worktree was deleted', async () => {
    const { ctx } = makeRemoteCtx({
        localThrows: true,
        cleanup: {
            success: true,
            dryRun: false,
            entries: [{ nodeId: 'node-wt-1', execution: { attempted: true, success: true, removed: true, branchRefDeleted: true } }],
        },
    });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', dry_run: false }));
    assert.equal(result.success, false);
    assert.equal(result.code, 'mesh_cleanup_worktree_nodes_host_membership_unremoved');
    assert.equal(result.worktreeDeleted, false);
    assert.equal(result.entries[0].execution.removed, false);
    assert.equal(result.entries[0].execution.remoteRemoved, true);
    assert.equal(result.rosterReconcile[0].status, 'unremoved');
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('a remote dry-run does not remove the coordinator roster', async () => {
    const { ctx, calls } = makeRemoteCtx({
        cleanup: { success: true, dryRun: true, entries: [{ nodeId: 'node-wt-1', candidate: true, reasonCode: 'candidate' }] },
    });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1' }));
    assert.equal(result.dryRun, true);
    assert.equal(calls.some(call => call.verb === 'remove_mesh_node'), false);
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('a local node_id cleanup does not issue a second roster removal', async () => {
    const { ctx, calls } = makeRemoteCtx({
        daemonId: 'daemon-local',
        cleanup: {
            success: true,
            dryRun: false,
            entries: [{ nodeId: 'node-wt-1', execution: { attempted: true, success: true, removed: true } }],
        },
    });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', dry_run: false }));
    assert.equal(calls.some(call => call.verb === 'remove_mesh_node'), false);
    assert.deepEqual(calls.filter(call => call.verb === 'cleanup_worktree_nodes').map(call => call.where), ['local']);
    assert.equal(result.rosterReconcile, undefined);
    assert.equal(ctx.mesh.nodes.length, 0);
});

test('transport failure maps to a coded failure, never a hidden success', async () => {
    const calls: Array<{ verb: string; args: any }> = [];
    const ctx = makeCtx(new Error('connection refused'), calls);
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, {}));
    assert.equal(result.success, false);
    assert.equal(result.code, 'mesh_cleanup_worktree_nodes_failed');
    assert.match(result.error, /connection refused/);
});

test('discard_stale and path are forwarded on the wire (camelCase discardStale)', async () => {
    const calls: Array<{ verb: string; args: any }> = [];
    const ctx = makeCtx(PLAN_RESULT, calls);
    await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-2', dry_run: true, discard_stale: true });
    const cleanup = calls.find(c => c.verb === 'cleanup_worktree_nodes');
    assert.ok(cleanup, JSON.stringify(calls.map(c => c.verb)));
    assert.equal(cleanup!.args.discardStale, true);
    assert.equal(cleanup!.args.nodeId, 'node-wt-2');
    assert.equal(cleanup!.args.path, undefined);

    const calls2: Array<{ verb: string; args: any }> = [];
    await meshCleanupWorktreeNodes(makeCtx(PLAN_RESULT, calls2), { path: '/tmp/loose-wt' });
    assert.equal(calls2[0].verb, 'cleanup_worktree_nodes');
    assert.equal(calls2[0].args.path, '/tmp/loose-wt');
    assert.equal(calls2[0].args.discardStale, undefined);
    assert.equal(calls2[0].args.dryRun, true);
});

test('discard_stale without node_id/path is rejected before any wire call', async () => {
    const calls: Array<{ verb: string; args: any }> = [];
    const ctx = makeCtx(PLAN_RESULT, calls);
    const a = JSON.parse(await meshCleanupWorktreeNodes(ctx, { discard_stale: true, dry_run: false }));
    assert.equal(a.success, false);
    assert.equal(a.code, 'discard_requires_node_id');
    assert.equal(calls.length, 0);
});

test('node_id + path routes to that node\'s daemon with path and NO nodeId on the wire; no roster reconcile', async () => {
    const { ctx, calls } = makeRemoteCtx({
        cleanup: { success: true, dryRun: false, entries: [{ path: '/jup/loose', kind: 'unregistered_worktree', candidate: true, execution: { attempted: true, success: true, removed: true } }] },
    });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', path: '/jup/loose', dry_run: false, discard_stale: true }));
    const cleanup = calls.filter(c => c.verb === 'cleanup_worktree_nodes');
    assert.deepEqual(cleanup.map(c => c.where), ['remote']);
    assert.equal(cleanup[0].args.path, '/jup/loose');
    assert.equal('nodeId' in cleanup[0].args, false);
    assert.equal(cleanup[0].args.discardStale, true);
    assert.equal(cleanup[0].args.dryRun, false);
    assert.equal(cleanup[0].args.meshId, 'mesh-test');
    assert.equal(calls.some(c => c.verb === 'remove_mesh_node'), false);
    assert.equal(result.rosterReconcile, undefined);
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('node_id of the local machine + path, and path alone, both run locally', async () => {
    const { ctx, calls } = makeRemoteCtx({ daemonId: 'daemon-local', cleanup: { success: true, dryRun: true, entries: [] } });
    await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', path: '/loc/x' });
    assert.deepEqual(calls.filter(c => c.verb === 'cleanup_worktree_nodes').map(c => c.where), ['local']);
    const r2 = makeRemoteCtx({ cleanup: { success: true, dryRun: true, entries: [] } });
    await meshCleanupWorktreeNodes(r2.ctx, { path: '/loc/y' });
    const c2 = r2.calls.filter(c => c.verb === 'cleanup_worktree_nodes');
    assert.deepEqual(c2.map(c => c.where), ['local']);
    assert.equal('nodeId' in c2[0].args, false);
});

// ---- orphan host record (owner has no such node) ----
function makeOrphanCtx(opts: { ownerReply?: any; ownerThrows?: boolean; hostReply?: any }) {
    const calls: Array<{ where: string; verb: string; args?: any }> = [];
    const nodes = [{ id: 'node-wt-1', daemonId: 'daemon-remote', workspace: '/gone', isLocalWorktree: true, worktreeBranch: 'feat/a' }];
    const ctx: any = {
        mesh: { id: 'mesh-test', name: 'mesh-test', updatedAt: 't', nodes },
        localDaemonId: 'daemon-local',
        transport: {
            supportsMeshRelay: true,
            command: async (verb: string, args: any) => {
                calls.push({ where: 'local', verb, args });
                if (verb === 'get_mesh') return { success: true, mesh: { id: 'mesh-test', nodes, updatedAt: 't' } };
                if (verb === 'mesh_node_route') return { success: false };
                if (verb === 'remove_orphan_host_record') {
                    return opts.hostReply ?? {
                        success: true, dryRun: args.dryRun,
                        entries: [{ nodeId: 'node-wt-1', candidate: true, reasonCode: 'orphan_host_record', detail: 'd', ownerDaemonId: 'daemon-remote',
                            ...(args.dryRun ? {} : { execution: { attempted: true, success: true, removed: true, recordOnly: true } }) }],
                    };
                }
                throw new Error(`unexpected local ${verb}`);
            },
            meshCommand: async (_d: string, verb: string, args: any) => {
                calls.push({ where: 'remote', verb, args });
                if (opts.ownerThrows) throw new Error('owner offline');
                return opts.ownerReply ?? { success: true, dryRun: true, entries: [], summary: { scanned: 0, candidates: 0, skipped: 0 } };
            },
        },
    };
    return { ctx, calls };
}

test('owner reports absence: orphan_host_record is reported, nothing removed without opt-in', async () => {
    const { ctx, calls } = makeOrphanCtx({});
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1' }));
    assert.equal(result.entries[0].reasonCode, 'orphan_host_record');
    assert.equal(result.entries[0].ownerDaemonId, 'daemon-remote');
    assert.match(result.hint, /remove_orphan_record/);
    assert.equal(calls.some(c => c.verb === 'remove_orphan_host_record'), false);
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('remove_orphan_record dry-run previews on the host and keeps the roster', async () => {
    const { ctx, calls } = makeOrphanCtx({});
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', remove_orphan_record: true }));
    const local = calls.find(c => c.verb === 'remove_orphan_host_record')!;
    assert.equal(local.where, 'local');
    assert.equal(local.args.dryRun, true);
    assert.equal(local.args.ownerConfirmedAbsent, true);
    assert.equal(result.summary.removed, 0);
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('remove_orphan_record + dry_run:false removes only the host record; owner is only probed read-only', async () => {
    const { ctx, calls } = makeOrphanCtx({});
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', remove_orphan_record: true, dry_run: false }));
    const ownerCalls = calls.filter(c => c.where === 'remote');
    assert.deepEqual(ownerCalls.map(c => [c.verb, c.args.dryRun]), [['cleanup_worktree_nodes', true]]);
    assert.equal(calls.find(c => c.verb === 'remove_orphan_host_record')!.args.dryRun, false);
    assert.equal(result.summary.removed, 1);
    assert.equal(ctx.mesh.nodes.length, 0);
});

test('unreachable owner is never absence: error surfaced, no host removal', async () => {
    const { ctx, calls } = makeOrphanCtx({ ownerThrows: true });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', remove_orphan_record: true, dry_run: false }));
    assert.equal(result.success, false);
    assert.equal(calls.some(c => c.verb === 'remove_orphan_host_record'), false);
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('owner that knows the node is not treated as orphan', async () => {
    const { ctx, calls } = makeOrphanCtx({ ownerReply: { success: true, dryRun: true, entries: [{ nodeId: 'node-wt-1', candidate: false, reasonCode: 'live_session' }], summary: { scanned: 1 } } });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', remove_orphan_record: true, dry_run: false }));
    assert.equal(calls.some(c => c.verb === 'remove_orphan_host_record'), false);
    assert.equal(result.entries[0].reasonCode, 'live_session');
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('host refusal on the orphan record is surfaced and keeps the roster', async () => {
    const { ctx } = makeOrphanCtx({ hostReply: { success: true, entries: [{ nodeId: 'node-wt-1', candidate: false, reasonCode: 'queue_reference', detail: 'x' }] } });
    const result = JSON.parse(await meshCleanupWorktreeNodes(ctx, { node_id: 'node-wt-1', remove_orphan_record: true, dry_run: false }));
    assert.equal(result.entries[0].reasonCode, 'queue_reference');
    assert.equal(result.summary.removed, 0);
    assert.equal(ctx.mesh.nodes.length, 1);
});

test('remove_orphan_record without node_id is rejected before any wire call', async () => {
    const { ctx, calls } = makeOrphanCtx({});
    const r = JSON.parse(await meshCleanupWorktreeNodes(ctx, { remove_orphan_record: true }));
    assert.equal(r.code, 'remove_orphan_requires_node_id');
    assert.equal(calls.length, 0);
});
