import { describe, expect, it, vi } from 'vitest';

const recorded: any[] = [];
vi.mock('../../src/mesh/mesh-record.js', () => ({ meshRecord: (...a: any[]) => { recorded.push(a); } }));

import { runOrphanHostRecordRemoval } from '../../src/mesh/orphan-host-record.js';

const mesh = () => ({
    id: 'm1',
    nodes: [
        { id: 'wt1', isLocalWorktree: true, daemonId: 'daemon-air', workspace: '/gone/wt1', worktreeBranch: 'fix/x' },
        { id: 'wtLocal', isLocalWorktree: true, daemonId: 'daemon-host', workspace: '/here/wt' },
        { id: 'base', isLocalWorktree: false, daemonId: 'daemon-air', workspace: '/b' },
    ],
});
const base = {
    localDaemonId: 'daemon-host', ownerDaemonId: 'daemon-air', ownerConfirmedAbsent: true,
    sessions: [] as any[], queueEntries: [] as any[], directDispatches: [] as any[],
};

describe('runOrphanHostRecordRemoval', () => {
    it('dry-run reports candidate, removes nothing', () => {
        const removeNodeFromMesh = vi.fn(() => true);
        const e = runOrphanHostRecordRemoval({}, { mesh: mesh(), nodeId: 'wt1', execute: false, removeNodeFromMesh, ...base });
        expect(e.reasonCode).toBe('orphan_host_record');
        expect(e.candidate).toBe(true);
        expect(removeNodeFromMesh).not.toHaveBeenCalled();
    });

    it('execute removes record, mirrors cache, invalidates status, ledgers node_removed(orphan_host_record)', () => {
        recorded.length = 0;
        const removeNodeFromMesh = vi.fn(() => true);
        const removeInlineMeshNode = vi.fn(() => true);
        const invalidateAggregateMeshStatus = vi.fn();
        const e = runOrphanHostRecordRemoval({ getCachedInlineMesh: () => ({}), removeInlineMeshNode, invalidateAggregateMeshStatus },
            { mesh: mesh(), nodeId: 'wt1', execute: true, removeNodeFromMesh, ...base });
        expect(e.execution).toMatchObject({ success: true, removed: true, recordOnly: true });
        expect(removeNodeFromMesh).toHaveBeenCalledWith('m1', 'wt1');
        expect(removeInlineMeshNode).toHaveBeenCalled();
        expect(invalidateAggregateMeshStatus).toHaveBeenCalledWith('m1');
        expect(recorded[0][1]).toBe('node_removed');
        expect(recorded[0][2].payload).toMatchObject({ source: 'orphan_host_record', ownerConfirmedAbsent: true });
    });

    it.each([
        ['active queue ref', { queueEntries: [{ status: 'pending', targetNodeId: 'wt1' }] }, 'queue_reference'],
        ['direct dispatch ref', { directDispatches: [{ nodeId: 'wt1' }] }, 'queue_reference'],
        ['live session', { sessions: [{ sessionId: 's', workspace: '/gone/wt1', lifecycle: 'running', surfaceKind: 'live_runtime' }] }, 'live_session'],
        ['session inventory unavailable', { sessions: undefined }, 'live_session'],
        ['owner not confirmed', { ownerConfirmedAbsent: false }, 'orphan_owner_unproven'],
        ['owner id mismatch', { ownerDaemonId: 'daemon-other' }, 'orphan_owner_unproven'],
    ])('refuses: %s', (_n, over, code) => {
        const removeNodeFromMesh = vi.fn(() => true);
        const e = runOrphanHostRecordRemoval({}, { mesh: mesh(), nodeId: 'wt1', execute: true, removeNodeFromMesh, ...base, ...(over as any) });
        expect(e.reasonCode).toBe(code);
        expect(removeNodeFromMesh).not.toHaveBeenCalled();
    });

    it('refuses locally-owned, base, and unknown nodes', () => {
        const run = (nodeId: string) => runOrphanHostRecordRemoval({}, { mesh: mesh(), nodeId, execute: true, ...base }).reasonCode;
        expect(run('wtLocal')).toBe('orphan_owned_locally');
        expect(run('base')).toBe('orphan_not_worktree');
        expect(run('nope')).toBe('orphan_not_found');
    });

    it('reports a failed config removal without claiming success', () => {
        const e = runOrphanHostRecordRemoval({}, { mesh: mesh(), nodeId: 'wt1', execute: true, removeNodeFromMesh: () => false, ...base });
        expect(e.reasonCode).toBe('execution_membership_not_removed');
        expect(e.execution?.success).toBe(false);
    });
});
