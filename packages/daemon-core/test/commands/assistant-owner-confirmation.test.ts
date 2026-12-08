import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

const state = { dir: '' };
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!existsSync(state.dir)) mkdirSync(state.dir, { recursive: true });
        return state.dir;
    },
    getMachineId: () => 'mach_testowner01',
    getMachineNickname: () => null,
}));
vi.mock('../../src/mesh/mesh-mission-decision-delivery.js', async (orig) => ({
    ...(await orig<typeof import('../../src/mesh/mesh-mission-decision-delivery.js')>()),
    deliverDecisionAnswer: vi.fn(async () => 'sent'),
}));

import {
    ASSISTANT_REMOTE_CALL_COMMAND,
    ASSISTANT_VERB,
    type VerifiedOwnerDecisionConfirmation,
} from '@adhdev/mesh-shared';
import { AssistantRegistry, setAssistantRegistryForTests } from '../../src/assistant/assistant-registry.js';
import { createAssistantServices, setAssistantServicesForTests } from '../../src/assistant/assistant-services.js';
import { setAssistantProjectPortsForTests, type AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';
import { resetRemoteRateLimiterForTests } from '../../src/assistant/external-agent/rate-limit.js';
import { resetOwnerConfirmationNoncesForTests } from '../../src/assistant/external-agent/owner-confirmation.js';
import { recordRemoteCreatedDecision } from '../../src/assistant/external-agent/decision-ledger.js';
import { DaemonCommandRouter } from '../../src/commands/router.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { upsertStructuredMission } from '../../src/mesh/mesh-mission-structured.js';
import { loadMeshConfig, saveMeshConfig } from '../../src/config/mesh-config-store.js';
import { quotaOverrideDecisionKey } from '../../src/mesh/mesh-quota-override.js';
import { TRANSFER_DECISION_KEY_PREFIX } from '../../src/transfer/agent-decision-key.js';
import { isOwnerOriginAnswer } from '../../src/mesh/stage-round-cap-guard.js';
import type { LocalMeshEntry } from '../../src/repo-mesh-types.js';

const SELF_DAEMON = 'daemon_mach_testowner01';
const OTHER_DAEMON = 'daemon_mach_other99999';
const OWNER_SCOPES = ['assistant:read', 'assistant:work', 'assistant:owner'];
const CLIENT = { id: 'chatgpt.com:oauth:client.json', name: 'ChatGPT' };

let meshId = '';
let otherMeshId = '';
let router: DaemonCommandRouter;

function makeMesh(id: string, name: string): LocalMeshEntry {
    return {
        id,
        name,
        repoIdentity: `github.com/acme/${name.toLowerCase()}`,
        meshHost: { role: 'host', hostDaemonId: SELF_DAEMON },
        nodes: [{ id: `n-${name}`, workspace: `/w/${name}`, daemonId: SELF_DAEMON, role: 'host' }],
    } as unknown as LocalMeshEntry;
}

function makeRouter(): DaemonCommandRouter {
    return new DaemonCommandRouter({
        commandHandler: { rejectUnknown: async () => ({ success: false }) },
        cliManager: {},
        cdpManagers: new Map(),
        providerLoader: {},
        instanceManager: { listInstanceIds: () => [] },
        detectedIdes: { value: [] },
        sessionRegistry: {},
        statusInstanceId: SELF_DAEMON,
    } as any);
}

function createDecision(
    targetMeshId: string,
    opts: {
        question?: string;
        remoteCreated?: boolean;
        dedupeKey?: string;
        allowFreeText?: boolean;
        options?: Array<{ label: string }>;
    } = {},
) {
    const r = upsertStructuredMission(
        targetMeshId,
        {
            title: 'Owner confirmation test mission',
            goal: 'Verify owner confirmation receipts',
            itemsAdd: [
                {
                    kind: 'decision',
                    question: opts.question ?? 'Approve release step?',
                    options: opts.options ?? [{ label: 'Proceed' }, { label: 'Abort' }],
                    recommended: 'a',
                    allowFreeText: opts.allowFreeText ?? true,
                    ...(opts.dedupeKey ? { dedupe_key: opts.dedupeKey } : {}),
                },
            ],
        },
        { actor: opts.remoteCreated ? 'daemon' : 'coordinator' },
    );
    const itemId = r.result.itemResults[0]!.id!;
    if (opts.remoteCreated) recordRemoteCreatedDecision(targetMeshId, itemId);
    return { missionId: r.record.id, itemId };
}

function makeProof(over: Partial<VerifiedOwnerDecisionConfirmation> = {}): VerifiedOwnerDecisionConfirmation {
    const now = Date.now();
    return {
        userId: 'user-owner-1',
        daemonId: SELF_DAEMON,
        clientId: CLIENT.id,
        meshId,
        itemId: 'mi_placeholder',
        optionId: 'a',
        expectedRevision: 0,
        nonce: `dcn_${randomUUID().replace(/-/g, '')}`,
        confirmedAt: now - 1000,
        expiresAt: now + 5 * 60 * 1000,
        ...over,
    };
}

function remoteDecisionCall(
    args: Record<string, unknown>,
    opts: {
        scopes?: string[];
        client?: { id: string; name: string };
        ownerConfirmation?: unknown;
    } = {},
) {
    return router.execute(
        ASSISTANT_REMOTE_CALL_COMMAND,
        {
            tool: 'decision_answer',
            arguments: args,
            scopes: opts.scopes ?? OWNER_SCOPES,
            client: opts.client ?? CLIENT,
            ...(opts.ownerConfirmation !== undefined ? { ownerConfirmation: opts.ownerConfirmation } : {}),
        },
        'external_agent' as any,
    );
}

beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'adhdev-owner-confirm-'));
    meshId = `mesh_owner_${randomUUID().slice(0, 8)}`;
    otherMeshId = `mesh_other_${randomUUID().slice(0, 8)}`;
    const reg = new AssistantRegistry({ configDir: state.dir });
    reg.setRemoteOwnerTools(['decision_answer']);
    setAssistantRegistryForTests(reg);
    resetRemoteRateLimiterForTests();
    resetOwnerConfirmationNoncesForTests();

    const meshes = [makeMesh(meshId, 'alpha'), makeMesh(otherMeshId, 'beta')];
    saveMeshConfig({ ...loadMeshConfig(), meshes: meshes as any });
    setAssistantServicesForTests(createAssistantServices({ configDir: state.dir, listMeshes: () => meshes }));
    setAssistantProjectPortsForTests(() => ({
        selfDaemonId: () => SELF_DAEMON,
        listMeshes: () => meshes,
        isHostedHere: () => true,
        aliases: () => ({}),
        coordinators: () => [],
        lastCoordinatorSessionId: () => null,
        queueCounts: () => ({ pending: 0, assigned: 0, failed: 0 }),
        activeMissionCount: () => 0,
        pendingApprovals: () => 0,
        relay: { openThread: vi.fn(), isThreadOpen: () => false, lastRelayAt: () => 0 },
        execute: vi.fn(async () => ({ success: true })) as any,
        remoteHost: () => null,
        callHost: vi.fn(async () => ({ ok: false, kind: 'refused', code: 'unreachable' })) as any,
        coordinatorTurns: () => ({ open: false, committed: [] }),
        meshStatusLine: () => null,
    }) as unknown as AssistantProjectPorts);
    router = makeRouter();
});

afterEach(() => {
    setAssistantProjectPortsForTests(null);
    setAssistantServicesForTests(null);
    setAssistantRegistryForTests(null);
    resetRemoteRateLimiterForTests();
    resetOwnerConfirmationNoncesForTests();
    MeshRuntimeStore.resetForTests();
    rmSync(state.dir, { recursive: true, force: true });
});

describe('assistant_remote_call -> assistant_decision_answer owner confirmation proof', () => {
    it('agent-only remote-created decision stays refused with decision_created_by_remote_agent and safe confirmationCandidate', async () => {
        const { itemId } = createDecision(meshId, { remoteCreated: true });
        const res: any = await remoteDecisionCall({
            project: 'alpha',
            itemId,
            optionId: 'a',
            interpretedFrom: 'owner said proceed in external chat',
        });
        expect(res.success).toBe(false);
        expect(res.code).toBe('decision_created_by_remote_agent');
        expect(res.confirmationCandidate).toEqual({
            meshId,
            projectSlug: 'alpha',
            itemId,
            optionId: 'a',
            expectedRevision: 0,
        });
        expect(MeshRuntimeStore.getInstance().missionItems().getItem(meshId, itemId)!.state).toBe('open');
    });

    it('coordinator-origin decision preserves existing external_agent answer behavior with assistant_remote_owner ingress and supports expectedRevision CAS', async () => {
        const { itemId } = createDecision(meshId, { remoteCreated: false });
        // Stale expectedRevision fails closed via CAS.
        const stale: any = await remoteDecisionCall({
            project: 'alpha',
            itemId,
            optionId: 'a',
            expectedRevision: 5,
            interpretedFrom: 'owner chose a',
        });
        expect(stale.success).toBe(false);
        expect(stale.result.result.answers[0]).toMatchObject({ ok: false, code: 'stale_revision' });

        // Exact expectedRevision succeeds with honest assistant_remote_owner provenance.
        const ok: any = await remoteDecisionCall({
            project: 'alpha',
            itemId,
            optionId: 'a',
            expectedRevision: 0,
            interpretedFrom: 'owner chose a',
        });
        expect(ok.success).toBe(true);
        const saved = MeshRuntimeStore.getInstance().missionItems().getItem(meshId, itemId)!;
        expect(saved.state).toBe('answered');
        expect(saved.decision!.answer).toMatchObject({
            optionId: 'a',
            by: 'owner',
            via: 'assistant',
            ingress: 'assistant_remote_owner',
        });
    });

    it('verified owner confirmation succeeds for exact remote-created decision and records honest assistant_remote_owner_confirmed provenance', async () => {
        const { itemId } = createDecision(meshId, { remoteCreated: true });
        const proof = makeProof({ itemId, optionId: 'a', expectedRevision: 0 });
        const res: any = await remoteDecisionCall(
            { project: 'alpha', itemId, optionId: 'a', expectedRevision: 0, interpretedFrom: 'owner confirmed option a' },
            { ownerConfirmation: proof },
        );
        expect(res.success).toBe(true);
        const saved = MeshRuntimeStore.getInstance().missionItems().getItem(meshId, itemId)!;
        expect(saved.state).toBe('answered');
        expect(saved.decision!.answer).toMatchObject({
            optionId: 'a',
            by: 'owner',
            via: 'assistant',
            ingress: 'assistant_remote_owner_confirmed',
        });
        // Never impersonates dashboard or cli; still recognized as owner-origin assistant where permitted.
        expect(saved.decision!.answer!.via).toBe('assistant');
        expect(['dashboard', 'cli']).not.toContain(saved.decision!.answer!.via);
        expect(isOwnerOriginAnswer(saved.decision!.answer!)).toBe(true);
    });

    it('fails closed on daemon/client/project/decision/option/revision mismatch, free-text, undo, batch, expiry, replay, and forged keys', async () => {
        const { itemId } = createDecision(meshId, { remoteCreated: true });
        const { itemId: item2 } = createDecision(meshId, { question: 'Second question?', remoteCreated: true });

        const callFresh = (args: Record<string, unknown>, opts: Parameters<typeof remoteDecisionCall>[1] = {}) => {
            resetRemoteRateLimiterForTests();
            return remoteDecisionCall(args, opts);
        };

        // Wrong daemon
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ daemonId: OTHER_DAEMON, itemId }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Wrong client (transport check)
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ clientId: 'other.client', itemId }) },
        )).toMatchObject({ success: false, code: 'invalid_owner_confirmation' });

        // Wrong project / mesh
        expect(await callFresh(
            { project: 'beta', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ meshId, itemId }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Wrong decision itemId
        expect(await callFresh(
            { project: 'alpha', itemId: item2, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ itemId }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Wrong optionId
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'b', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ itemId, optionId: 'a' }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Free-text tampering alongside optionId
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', text: 'extra command', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ itemId, optionId: 'a' }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Undo tampering
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', undo: true, interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ itemId, optionId: 'a' }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Multi-answer batch smuggling
        expect(await callFresh(
            {
                project: 'alpha',
                answers: [
                    { itemId, optionId: 'a', interpretedFrom: 'ok' },
                    { itemId: item2, optionId: 'a', interpretedFrom: 'sneak' },
                ],
            },
            { ownerConfirmation: makeProof({ itemId, optionId: 'a' }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Wrong expectedRevision vs proof
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', expectedRevision: 1, interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ itemId, optionId: 'a', expectedRevision: 0 }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_mismatch' });

        // Expired proof
        const now = Date.now();
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: makeProof({ itemId, confirmedAt: now - 120_000, expiresAt: now - 1000 }) },
        )).toMatchObject({ success: false, code: 'owner_confirmation_expired' });

        // Raw confirmationReceipt in daemon arguments refused (must be redeemed by server)
        expect(await callFresh({
            project: 'alpha',
            itemId,
            optionId: 'a',
            interpretedFrom: 'ok',
            confirmationReceipt: 'dcr_' + 'A'.repeat(43),
        })).toMatchObject({ success: false, code: 'invalid_args' });

        // Forged underscore / internal proof keys in agent arguments refused
        for (const forgedKey of ['_ownerConfirmation', 'ownerConfirmation', 'confirmationProof', 'verifiedOwnerConfirmation', 'ingress', 'via', 'ownerVerified']) {
            expect(await callFresh({
                project: 'alpha',
                itemId,
                optionId: 'a',
                interpretedFrom: 'ok',
                [forgedKey]: makeProof({ itemId }),
            }), forgedKey).toMatchObject({ success: false, code: 'invalid_args' });
        }

        // Nonce replay defense-in-depth on daemon side
        const proof = makeProof({ itemId, optionId: 'a', expectedRevision: 0 });
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: proof },
        )).toMatchObject({ success: true });
        expect(await callFresh(
            { project: 'alpha', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: proof },
        )).toMatchObject({ success: false, code: 'owner_confirmation_replayed' });
    });

    it('preserves local-only guards (transfer and quota override) even with a verified owner confirmation proof', async () => {
        const transfer = createDecision(meshId, {
            question: 'Approve file transfer?',
            remoteCreated: true,
            dedupeKey: `${TRANSFER_DECISION_KEY_PREFIX}${'a'.repeat(32)}`,
        });
        // Agent-only refusal returns local-only error with NO confirmationCandidate
        const transferAgentOnly: any = await remoteDecisionCall({
            project: 'alpha',
            itemId: transfer.itemId,
            optionId: 'a',
            interpretedFrom: 'approve transfer',
        });
        expect(transferAgentOnly.success).toBe(false);
        expect(transferAgentOnly.code).toBe('transfer_decision_dashboard_only');
        expect(transferAgentOnly.confirmationCandidate).toBeUndefined();

        // Even if a proof were somehow presented, answerMissionDecision still refuses because via === 'assistant'
        const transferConfirmed: any = await remoteDecisionCall(
            { project: 'alpha', itemId: transfer.itemId, optionId: 'a', interpretedFrom: 'approve transfer' },
            { ownerConfirmation: makeProof({ itemId: transfer.itemId, optionId: 'a' }) },
        );
        expect(transferConfirmed.success).toBe(false);
        expect(transferConfirmed.result.result.answers[0]).toMatchObject({ ok: false, code: 'transfer_decision_dashboard_only' });
        expect(MeshRuntimeStore.getInstance().missionItems().getItem(meshId, transfer.itemId)!.state).toBe('open');

        // Quota override non-wait option ('b' = Run anyway / Switch to ...)
        const quota = createDecision(meshId, {
            question: 'Task waits on quota. Run anyway?',
            remoteCreated: true,
            dedupeKey: quotaOverrideDecisionKey('task_q1'),
            options: [{ label: 'Wait for reset' }, { label: 'Run anyway' }],
        });
        resetRemoteRateLimiterForTests();
        const quotaAgentOnly: any = await remoteDecisionCall({
            project: 'alpha',
            itemId: quota.itemId,
            optionId: 'b',
            interpretedFrom: 'run anyway',
        });
        expect(quotaAgentOnly.success).toBe(false);
        expect(quotaAgentOnly.code).toBe('quota_override_owner_only');
        expect(quotaAgentOnly.confirmationCandidate).toBeUndefined();

        const quotaConfirmed: any = await remoteDecisionCall(
            { project: 'alpha', itemId: quota.itemId, optionId: 'b', interpretedFrom: 'run anyway' },
            { ownerConfirmation: makeProof({ itemId: quota.itemId, optionId: 'b' }) },
        );
        expect(quotaConfirmed.success).toBe(false);
        expect(quotaConfirmed.result.result.answers[0]).toMatchObject({ ok: false, code: 'quota_override_owner_only' });
        expect(MeshRuntimeStore.getInstance().missionItems().getItem(meshId, quota.itemId)!.state).toBe('open');
    });

    it('fails closed when decision_answer is not enabled in remoteOwnerTools or ownerConfirmation is sent for another tool', async () => {
        const { itemId } = createDecision(meshId, { remoteCreated: true });
        const proof = makeProof({ itemId, optionId: 'a' });

        // ownerConfirmation on non-decision_answer tool refused
        const wrongTool: any = await router.execute(
            ASSISTANT_REMOTE_CALL_COMMAND,
            {
                tool: 'projects',
                arguments: {},
                scopes: OWNER_SCOPES,
                client: CLIENT,
                ownerConfirmation: proof,
            },
            'external_agent' as any,
        );
        expect(wrongTool).toMatchObject({ success: false, code: 'invalid_owner_confirmation' });

        // remoteOwnerTools toggled OFF -> still refused even with ownerConfirmation
        const reg = new AssistantRegistry({ configDir: state.dir });
        reg.setRemoteOwnerTools([]);
        setAssistantRegistryForTests(reg);
        const disabled: any = await remoteDecisionCall(
            { project: 'alpha', itemId, optionId: 'a', interpretedFrom: 'ok' },
            { ownerConfirmation: proof },
        );
        expect(disabled).toMatchObject({ success: false, code: 'owner_tool_disabled' });
        expect(MeshRuntimeStore.getInstance().missionItems().getItem(meshId, itemId)!.state).toBe('open');
    });
});
