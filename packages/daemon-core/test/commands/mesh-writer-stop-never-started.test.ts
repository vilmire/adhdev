import { describe, expect, it } from 'vitest';
import { stopExactMeshWriter } from '../../src/commands/mesh-writer-stop.js';
import { attemptPromptNeverConsumed, runPostCommitEffects, type CancelDispatchRequest } from '../../src/mesh/turn-ledger/effects.js';

// Live 2026-11-30 (cursor-cli worker): a dispatched prompt sat unsubmitted in the composer, so
// the attempt never consumed. The owner's exact writer stop was refused because this daemon could
// not prove the writer from its own view, the attempt sat in `stopping`, and the owner had to stop
// the session by hand (mesh_cleanup_sessions mode:"stop" — the host's compare-and-stop, which
// worked). For an attempt that never took its prompt, the exact stop now falls back to that same
// host compare-and-stop. Every refusal it makes is kept.

const base: CancelDispatchRequest = {
    sessionId: 'sess-1', meshId: 'm1', taskId: 't1', attemptId: 'a1', generation: 0, dispatchNonce: 0,
    messageId: 'task:t1:n0', nodeId: 'n1', providerType: 'cursor-cli', ownerDaemonId: 'owner', stopRequestId: 'stop-1',
    revokeBind: false,
};

const record = (meta: Record<string, unknown>) => ({ sessionId: 'sess-1', runtimeKey: 'rk-1', startedAt: 1234, lifecycle: 'running', meta });
const boundToThisAttempt = { meshNodeFor: 'm1', launchedByCoordinator: true,
    meshActiveAssignment: { taskId: 't1', attemptId: 'a1', generation: 0, dispatchNonce: 0 } };

function control(records: unknown[]) {
    const calls: Array<{ sessionId: string; expected: any }> = [];
    return { calls, listSessions: async () => records, resolveHostBootId: () => 'boot-A',
        stopSessionIfExpected: async (sessionId: string, expected: any) => { calls.push({ sessionId, expected }); return { lifecycle: 'stopping' }; } };
}

/** A live adapter whose in-memory settings no longer prove the attempt (the exact path says foreign_or_unbound_writer). */
function host(c: ReturnType<typeof control>) {
    const adapter = { cliType: 'cursor-cli', getRuntimeMetadata: () => ({}) };
    const instance = { getState: () => ({ status: 'idle', settings: { meshNodeFor: 'm1', meshNodeId: 'n1', meshCoordinatorDaemonId: 'owner' } }) };
    return { adapters: new Map([['sess-1', adapter]]),
        deps: { getInstanceManager: () => ({ getInstance: () => instance }), idleSessionLifetimeControl: c, listHostedCliRuntimes: async () => [] } } as any;
}

describe('stopExactMeshWriter — never-started attempt falls back to the host compare-and-stop', () => {
    it('stops a never-consumed attempt\'s session through the host record when the exact path cannot prove the writer', async () => {
        const c = control([record(boundToThisAttempt)]);
        const res: any = await stopExactMeshWriter(host(c), { ...base, promptNeverConsumed: true });
        expect(res).toMatchObject({ success: true, quiescent: true, stopRequestId: 'stop-1', attemptId: 'a1' });
        expect(typeof res.incarnation).toBe('string');
        expect(c.calls).toEqual([{ sessionId: 'sess-1', expected: { sessionId: 'sess-1', hostBootId: 'boot-A', runtimeKey: 'rk-1', startedAt: 1234,
            taskId: 't1', attemptId: 'a1', generation: 0, dispatchNonce: 0 } }]);
    });

    it('without the never-consumed mark the same refusal stands (a started writer keeps the exact proof)', async () => {
        const c = control([record(boundToThisAttempt)]);
        expect(await stopExactMeshWriter(host(c), base)).toMatchObject({ success: false, reason: 'foreign_or_unbound_writer' });
        expect(c.calls).toHaveLength(0);
    });

    it('an inspection never stops anything, marked or not', async () => {
        const c = control([record(boundToThisAttempt)]);
        expect(await stopExactMeshWriter(host(c), { ...base, promptNeverConsumed: true, inspectOnly: true }))
            .toMatchObject({ success: false, code: 'writer_checkpoint_pending' });
        expect(c.calls).toHaveLength(0);
    });

    it('the host still refuses a session another attempt owns, another mesh runs, or a user session that is unbound', async () => {
        for (const meta of [
            { ...boundToThisAttempt, meshActiveAssignment: { taskId: 't9', attemptId: 'other', generation: 0, dispatchNonce: 0 } },
            { ...boundToThisAttempt, meshNodeFor: 'other-mesh' },
            { meshNodeFor: 'm1' },
            { ...boundToThisAttempt, assistant: true },
        ]) {
            const c = control([record(meta)]);
            const res: any = await stopExactMeshWriter(host(c), { ...base, promptNeverConsumed: true });
            expect(res).toMatchObject({ success: false, code: 'writer_checkpoint_pending' });
            expect(res.reason).toContain('foreign_or_unbound_writer; host_fallback:foreign_or_unbound_writer');
            expect(c.calls).toHaveLength(0);
        }
    });
});

describe('the owner marks a writer stop whose attempt never took its prompt', () => {
    const attempt = (over: Record<string, unknown> = {}) => ({
        attemptId: 'a1', generation: 0, sessionId: 'sess-1', meshId: 'm1', taskId: 't1', nodeId: 'n1', providerType: 'cursor-cli',
        ownerDaemonId: 'owner', dispatchNonce: 0, messageId: 'task:t1:n0', state: 'stopping',
        consumedAt: null, lastActivityAt: null, lastLiveness: null, suspension: null, deliveredAt: 1, data: {}, ...over,
    }) as any;
    const cancelOf = (a: any) => {
        const seen: CancelDispatchRequest[] = [];
        runPostCommitEffects({ cancelDispatch: (r) => { seen.push(r); } },
            [{ kind: 'cancel_dispatch', attemptId: 'a1', generation: 0, sessionId: 'sess-1', messageId: 'task:t1:n0', stopRequestId: 'stop-1' } as any],
            { attempt: a, nowMs: 1, terminalTasks: [], onError: () => {} });
        return seen[0];
    };

    it('carries promptNeverConsumed for a delivered-but-never-consumed attempt', () => {
        expect(cancelOf(attempt())).toMatchObject({ stopRequestId: 'stop-1', promptNeverConsumed: true });
    });

    it('omits it once any sign of the turn exists', () => {
        for (const over of [{ consumedAt: 5 }, { lastActivityAt: 5 }, { lastLiveness: { verdict: 'alive' } },
            { suspension: { kind: 'approval' } }, { data: { report: { generation: 0, outcome: 'completed', eventId: 'e', at: 1 } } }]) {
            expect(attemptPromptNeverConsumed(attempt(over))).toBe(false);
            expect(cancelOf(attempt(over))).not.toHaveProperty('promptNeverConsumed');
        }
    });
});
