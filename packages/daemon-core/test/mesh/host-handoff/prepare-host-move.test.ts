import { beforeEach, describe, expect, it, vi } from 'vitest';
import { issueTrustedOwnerIngressProof, markTrustedOwnerIngress } from '../../../src/commands/command-args.js';
const ownerArgs = (args: Record<string, unknown>) => markTrustedOwnerIngress(args, issueTrustedOwnerIngressProof({ source: 'standalone', ownerVerified: true }));

const flag = { on: false };
const world = { nodes: [] as Array<{ id: string; daemonId: string; workspace: string }>, checks: [] as Array<{ id: string; ok: boolean }>, afterPrep: null as null | Array<{ id: string; ok: boolean }> };
const preflight = vi.fn();
const hostRecords: Record<string, { hostDaemonId: string }> = {};
vi.mock('../../../src/mesh/mesh-host-memory.js', async (orig) => ({
    ...(await orig<typeof import('../../../src/mesh/mesh-host-memory.js')>()),
    readMeshHostRecord: (meshId: string) => hostRecords[meshId] ?? null,
    writeMeshHostRecord: () => true,
}));
vi.mock('../../../src/config/config.js', async (orig) => ({
    ...(await orig<typeof import('../../../src/config/config.js')>()),
    loadConfig: () => ({ serverUrl: 'x', experimental: { hostHandoff: flag.on } }),
    updateConfig: (patch: { experimental?: { hostHandoff?: boolean } }) => { if (patch.experimental?.hostHandoff !== undefined) flag.on = patch.experimental.hostHandoff; },
}));
vi.mock('../../../src/mesh/host-handoff/live-env.js', async (orig) => ({
    ...(await orig<typeof import('../../../src/mesh/host-handoff/live-env.js')>()),
    readLiveHandoffMesh: () => ({ nodes: world.nodes }),
    createLiveHandoffEngines: () => ({ source: { preflight }, target: {}, journal: {} }),
}));

import { __resetHostHandoffEnginesForTest, __resetPreparedMovesForTest, meshHostHandoffHandlers, prepareHostMove, preparedMoveFor, PREPARE_TARGET_VERB } from '../../../src/commands/high-family/mesh-host-handoff.js';
import { getDaemonCommandRegistry } from '../../../src/commands/router.js';

const HOST = 'daemon_mach_hostaaaaaaaaaaaa', TARGET = 'daemon_mach_targetbbbbbbbbbb';
const GOOD = [{ id: 'is_host', ok: true }, { id: 'peer_capability', ok: true }, { id: 'host_key_pinned', ok: true }];
const BAD_PAIR = [{ id: 'is_host', ok: true }, { id: 'peer_capability', ok: false }];

function ctxWith(dispatch: ReturnType<typeof vi.fn>, execute: ReturnType<typeof vi.fn>) {
    return { deps: { statusInstanceId: HOST, dispatchMeshCommand: dispatch }, components: () => ({}), execute } as never;
}

beforeEach(() => {
    flag.on = false; world.nodes = []; for (const k of Object.keys(hostRecords)) delete hostRecords[k]; preflight.mockReset(); __resetHostHandoffEnginesForTest(); __resetPreparedMovesForTest();
});

describe('prepareHostMove: one host-side call replaces the five manual steps', () => {
    it('picks the target\'s only node, turns the host on, enables + pairs the target through the mesh relay, and returns the passing checklist', async () => {
        world.nodes = [{ id: 'n-host', daemonId: HOST, workspace: '/h' }, { id: 'n-t', daemonId: TARGET, workspace: '/t' }];
        preflight.mockResolvedValueOnce({ ok: false, checks: BAD_PAIR }).mockResolvedValueOnce({ ok: true, checks: GOOD });
        const dispatch = vi.fn(async () => ({ success: true, pinned: true }));
        const execute = vi.fn(async () => ({ success: true, token: 'one-time-code' }));
        const out = await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET }) as any;
        expect(flag.on).toBe(true);
        expect(execute).toHaveBeenCalledWith('create_mesh_host_pairing_token', { meshId: 'm' }, 'ipc', { inProcess: true });
        expect(dispatch).toHaveBeenCalledWith(TARGET, PREPARE_TARGET_VERB, { meshId: 'm', token: 'one-time-code', targetNodeId: 'n-t', workspace: '/t' });
        expect(preflight).toHaveBeenNthCalledWith(1, { meshId: 'm', targetDaemonId: TARGET, targetNodeId: 'n-t' });
        expect(out).toMatchObject({ success: true, ok: true, targetNodeId: 'n-t' });
        expect(out.steps.map((s: any) => s.step)).toEqual(['host_enabled', 'target_prepared']);
        expect(JSON.stringify(out)).not.toContain('one-time-code');
        expect(preparedMoveFor('m', TARGET)).toEqual({ targetNodeId: 'n-t' });
    });
    it('does not pair when preflight already passes, and never marks a failed checklist as prepared', async () => {
        flag.on = true;
        world.nodes = [{ id: 'n-t', daemonId: TARGET, workspace: '/t' }];
        const dispatch = vi.fn(), execute = vi.fn();
        preflight.mockResolvedValueOnce({ ok: true, checks: GOOD });
        expect(await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET })).toMatchObject({ ok: true });
        expect(dispatch).not.toHaveBeenCalled(); expect(execute).not.toHaveBeenCalled();
        preflight.mockResolvedValueOnce({ ok: false, checks: [{ id: 'target_launchable', ok: false }] });
        expect(await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET })).toMatchObject({ ok: false });
        expect(dispatch).not.toHaveBeenCalled();
        expect(preparedMoveFor('m', TARGET)).toBeNull();
    });
    it('several nodes on the target: returns the candidates and changes nothing remote', async () => {
        world.nodes = [{ id: 'a', daemonId: TARGET, workspace: '/a' }, { id: 'b', daemonId: TARGET, workspace: '/b' }];
        const dispatch = vi.fn(), execute = vi.fn();
        const out = await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET }) as any;
        expect(out).toMatchObject({ success: false, code: 'target_node_ambiguous' });
        expect(out.candidates).toEqual([{ nodeId: 'a', workspace: '/a' }, { nodeId: 'b', workspace: '/b' }]);
        expect(dispatch).not.toHaveBeenCalled(); expect(preflight).not.toHaveBeenCalled();
        preflight.mockResolvedValue({ ok: true, checks: GOOD });
        expect(await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET, targetNodeId: 'b' })).toMatchObject({ ok: true, targetNodeId: 'b' });
        expect(await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET, targetNodeId: 'zzz' })).toMatchObject({ code: 'target_node_unknown' });
    });
    it('a target that is not a member, or cannot be prepared remotely (older build), is reported and nothing is marked prepared', async () => {
        const dispatch = vi.fn(async () => { throw new Error('unknown command'); }), execute = vi.fn(async () => ({ success: true, token: 't' }));
        expect(await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET })).toMatchObject({ success: false, code: 'target_not_member' });
        world.nodes = [{ id: 'n-t', daemonId: TARGET, workspace: '/t' }];
        preflight.mockResolvedValue({ ok: false, checks: BAD_PAIR });
        expect(await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET })).toMatchObject({ success: false, code: 'target_prepare_unsupported', needsOwner: { enableTarget: true, pairTarget: true, targetNodeId: 'n-t', workspace: '/t' } });
        expect(preparedMoveFor('m', TARGET)).toBeNull();
    });
    it('a target that answers owner_pairing_required / target_handoff_disabled yields needsOwner with no token', async () => {
        world.nodes = [{ id: 'n-t', daemonId: TARGET, workspace: '/t' }];
        preflight.mockResolvedValue({ ok: false, checks: BAD_PAIR });
        const execute = vi.fn(async () => ({ success: true, token: 'one-time-code' }));
        for (const [code, enableTarget, pairTarget] of [['owner_pairing_required', true, true], ['target_handoff_disabled', true, false]] as const) {
            const dispatch = vi.fn(async () => ({ success: false, code, enableTarget, pairTarget }));
            const out = await prepareHostMove(ctxWith(dispatch, execute), { meshId: 'm', targetDaemonId: TARGET }) as any;
            expect(out).toMatchObject({ success: false, ok: false, code, needsOwner: { enableTarget, pairTarget, targetDaemonId: TARGET, targetNodeId: 'n-t', workspace: '/t' } });
            expect(JSON.stringify(out)).not.toContain('one-time-code');
            expect(preparedMoveFor('m', TARGET)).toBeNull();
        }
    });
    it('the prepared marker names one target and expires', async () => {
        world.nodes = [{ id: 'n-t', daemonId: TARGET, workspace: '/t' }];
        preflight.mockResolvedValue({ ok: true, checks: GOOD });
        await prepareHostMove(ctxWith(vi.fn(), vi.fn()), { meshId: 'm', targetDaemonId: TARGET });
        expect(preparedMoveFor('m', 'daemon_mach_otherccccccccccc')).toBeNull();
        expect(preparedMoveFor('m', TARGET, 'other-node')).toBeNull();
        expect(preparedMoveFor('m', TARGET, 'n-t', Date.now() + 31 * 60_000)).toBeNull();
    });
});

describe('mesh_host_handoff op prepare and the target peer verb', () => {
    it('the owner verb refuses prepare without a private owner ingress proof, and with it turns the host on', async () => {
        const owner = meshHostHandoffHandlers.mesh_host_handoff!;
        const ctx = ctxWith(vi.fn(), vi.fn());
        expect(await owner(ctx, { op: 'prepare', meshId: 'm', targetDaemonId: TARGET })).toMatchObject({ code: 'owner_auth_required' });
        expect(flag.on).toBe(false);
        expect(await owner(ctx, ownerArgs({ op: 'prepare', meshId: 'm' }))).toMatchObject({ code: 'invalid_args' });
        world.nodes = [{ id: 'n-t', daemonId: TARGET, workspace: '/t' }];
        preflight.mockResolvedValue({ ok: true, checks: GOOD });
        expect(await owner(ctx, ownerArgs({ op: 'prepare', meshId: 'm', targetDaemonId: TARGET }))).toMatchObject({ success: true, ok: true });
        expect(flag.on).toBe(true);
    });
    it('the target verb is mesh-only, accepts an authenticated peer (target has no roster yet) and pairs only with the sender', async () => {
        hostRecords.m = { hostDaemonId: HOST }; flag.on = true;
        const spec = getDaemonCommandRegistry().get(PREPARE_TARGET_VERB);
        expect(spec?.sources).toEqual(['mesh']);
        expect(spec?.meshSender).toBe('authenticated_peer');
        const verb = meshHostHandoffHandlers[PREPARE_TARGET_VERB]!;
        const dispatch = vi.fn(async () => ({ success: false, code: 'mesh_host_join_rejected', error: 'invalid pairing token' }));
        const ctx = { deps: { statusInstanceId: TARGET, dispatchMeshCommand: dispatch } } as never;
        // payload hostDaemonId is ignored: only the transport-stamped sender counts.
        const out = await verb(ctx, { meshId: 'm', token: 't', targetNodeId: 'n-t', workspace: '/t', hostDaemonId: 'daemon_evil', _meshSenderDaemonId: HOST });
        expect(out).toMatchObject({ success: false, code: 'mesh_host_join_rejected' });
        expect(dispatch).toHaveBeenCalledWith(HOST, 'apply_mesh_host_join', { meshId: 'm', token: 't', memberNode: { id: 'n-t', workspace: '/t', daemonId: TARGET, role: 'member' } });
        // A refused pairing does not change the flag either.
        expect(flag.on).toBe(true);
        expect(await verb(ctx, { meshId: 'm', token: 't', targetNodeId: 'n-t', workspace: '/t' })).toMatchObject({ success: false });
    });

    it('with no host record the target refuses owner_pairing_required: no pairing call, no record, flag untouched', async () => {
        const verb = meshHostHandoffHandlers[PREPARE_TARGET_VERB]!;
        const dispatch = vi.fn();
        const ctx = { deps: { statusInstanceId: TARGET, dispatchMeshCommand: dispatch } } as never;
        expect(await verb(ctx, { meshId: 'm', token: 't', targetNodeId: 'n-t', workspace: '/t', _meshSenderDaemonId: HOST })).toMatchObject({ success: false, code: 'owner_pairing_required', pairTarget: true, enableTarget: true });
        expect(dispatch).not.toHaveBeenCalled();
        expect(flag.on).toBe(false);
    });
    it('a matching record but host moves off here refuses target_handoff_disabled and never enables', async () => {
        const verb = meshHostHandoffHandlers[PREPARE_TARGET_VERB]!;
        const dispatch = vi.fn();
        const ctx = { deps: { statusInstanceId: TARGET, dispatchMeshCommand: dispatch } } as never;
        hostRecords.m = { hostDaemonId: HOST };
        expect(await verb(ctx, { meshId: 'm', token: 't', targetNodeId: 'n-t', workspace: '/t', _meshSenderDaemonId: HOST })).toMatchObject({ success: false, code: 'target_handoff_disabled', enableTarget: true, pairTarget: false });
        expect(dispatch).not.toHaveBeenCalled();
        expect(flag.on).toBe(false);
    });
    it('never lets a peer replace a host the target already pinned, and re-pairs only the recorded host', async () => {
        const verb = meshHostHandoffHandlers[PREPARE_TARGET_VERB]!;
        const dispatch = vi.fn(async () => ({ success: true, originGrantPublicKey: 'k', peerSecret: '' }));
        const ctx = { deps: { statusInstanceId: TARGET, dispatchMeshCommand: dispatch } } as never;
        hostRecords.m = { hostDaemonId: 'daemon_mach_realhostcccccccc' };
        expect(await verb(ctx, { meshId: 'm', token: 't', targetNodeId: 'n-t', workspace: '/t', _meshSenderDaemonId: HOST })).toMatchObject({ success: false, code: 'host_record_mismatch' });
        expect(dispatch).not.toHaveBeenCalled();
        expect(flag.on).toBe(false);
        hostRecords.m = { hostDaemonId: HOST }; flag.on = true;
        expect(await verb(ctx, { meshId: 'm', token: 't', targetNodeId: 'n-t', workspace: '/t', _meshSenderDaemonId: HOST })).toMatchObject({ success: true, pinned: true });
        expect(dispatch).toHaveBeenCalledTimes(1);
    });
});
