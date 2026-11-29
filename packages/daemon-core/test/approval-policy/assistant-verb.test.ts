import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, rmSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { randomUUID } from 'crypto';

// The assistant `approval_policy` tool (design 2026-11-29 §3.2b): get; narrowing always; widening only with the
// owner-chat authorization (D6 reuse); secrets_billing never; widening emits agent:approval_policy_changed.
const testConfigDir = join(tmpdir(), `adhdev-approval-verb-${randomUUID().slice(0, 8)}`, '.adhdev');
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true });
        return testConfigDir;
    },
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));
const SID = 'assistant-session-1';
vi.mock('../../src/assistant/assistant-registry.js', () => ({
    getAssistantRegistry: () => ({ read: () => ({ sessionId: SID, executionEnabled: true }), reload: () => ({ sessionId: SID, executionEnabled: true, executionRevision: 0 }) }),
}));

import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { approvalPolicyHandlers } from '../../src/commands/high-family/approval-policy.js';
import { assistantExecution } from '../../src/assistant/assistant-execution.js';
import { prepareOwnerActionChat } from '../../src/assistant/assistant-action-ingress.js';
import { __resetMcpSessionCredentialsForTest, mintMcpSessionCredential } from '../../src/commands/mcp-command-ingress.js';
import { applyApprovalPolicyChange, approvalPolicyPath, isClassEnabled } from '../../src/approval-policy/policy-store.js';
import { setApprovalPolicyPushListener } from '../../src/approval-policy/push.js';

const runtime = { getState: () => ({ type: 'claude-cli', settings: { assistant: true } }) };
const adapter = {};
const components = { instanceManager: { getInstance: (id: string) => (id === SID ? runtime : undefined) }, cliManager: { adapters: new Map([[SID, adapter]]) } };
const ctx = { components: () => components } as any;
const verb = ASSISTANT_VERB.approvalPolicy;
const call = (args: Record<string, unknown>) => approvalPolicyHandlers[verb](ctx, {
    assistantSessionId: SID, mcpSessionCredential: mintMcpSessionCredential({ sessionId: SID, isCoordinator: false }), ...args,
}) as Promise<any>;
const pushed: any[] = [];

beforeEach(() => {
    rmSync(approvalPolicyPath(), { force: true });
    assistantExecution.attest(SID, runtime, adapter, 'claude-cli', [], 'prompt_only');
    pushed.length = 0;
    setApprovalPolicyPushListener(p => pushed.push(p));
});
afterEach(() => {
    setApprovalPolicyPushListener(null);
    __resetMcpSessionCredentialsForTest();
    try { rmSync(dirname(testConfigDir), { recursive: true, force: true }); } catch { /* best effort */ }
});

/** The owner's own chat turn: the daemon mints the authorization and appends it to the text. */
function ownerSays(text: string): { authorization: string } | { refusal: any } {
    const out: any = prepareOwnerActionChat(components as any, 'p2p', SID, text);
    if (!out.success) return { refusal: out };
    const m = /\[ADHDev owner policy\] (\{.*\})/.exec(out.text);
    return m ? { authorization: JSON.parse(m[1]!).authorization } : { refusal: out };
}

describe('assistant approval_policy verb', () => {
    it('get works without authorization and reports configured=false on a fresh machine', async () => {
        const r = await call({ action: 'get' });
        expect(r).toMatchObject({ success: true, configured: false });
        expect(Object.values(r.classes).every(v => v === false)).toBe(true);
    });

    it('widening with NEITHER an authorization NOR the owner\'s words this turn is refused and writes nothing', async () => {
        const r = await call({ action: 'set', classes: { public_publish: true } });
        expect(r).toMatchObject({ success: false, code: 'no_owner_utterance', wouldEnable: ['public_publish'] });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(false);
        expect(existsSync(approvalPolicyPath())).toBe(false);
        expect(pushed).toHaveLength(0);
    });

    it('a sticky mesh override true is widening even while the class is globally on (no self-widening)', async () => {
        applyApprovalPolicyChange({ classes: { public_publish: true } }, { source: 'p2p', by: 'owner' } as const);
        expect(isClassEnabled('mesh-1', 'public_publish')).toBe(true);
        const r = await call({ action: 'set', meshId: 'mesh-1', classes: { public_publish: true } });
        expect(r).toMatchObject({ success: false, code: 'no_owner_utterance', wouldEnable: ['public_publish'] });
        // The owner later turns the class off globally: nothing the assistant wrote keeps it on for mesh-1.
        applyApprovalPolicyChange({ classes: { public_publish: false } }, { source: 'p2p', by: 'owner' } as const);
        expect(isClassEnabled('mesh-1', 'public_publish')).toBe(false);
    });

    it('a forged or wrong-change authorization is refused', async () => {
        expect(await call({ action: 'set', classes: { public_publish: true }, authorization: 'f'.repeat(64) })).toMatchObject({ success: false, code: 'owner_authorization_required' });
        const own: any = ownerSays('/approval-policy {"classes":{"private_push":true}}');
        expect(await call({ action: 'set', classes: { public_publish: true }, authorization: own.authorization })).toMatchObject({ success: false, code: 'owner_authorization_required', reason: 'consent_target_or_action_mismatch' });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(false);
    });

    it('widening WITH the owner-chat authorization applies once, audits and pushes counts only', async () => {
        const own: any = ownerSays('/approval-policy {"classes":{"public_publish":true}}');
        expect(own.authorization).toMatch(/^[0-9a-f]{64}$/);
        const r = await call({ action: 'set', classes: { public_publish: true }, authorization: own.authorization });
        expect(r).toMatchObject({ success: true, changed: [{ class: 'public_publish', from: false, to: true }] });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(true);
        expect(pushed).toEqual([{ kind: 'policy_changed', policy: { classesEnabled: ['public_publish'], classesDisabled: [], by: 'assistant' } }]);
        // single use
        expect(await call({ action: 'set', classes: { public_publish: true, private_push: true }, authorization: own.authorization })).toMatchObject({ success: false });
    });

    it('the fast preset phrase mints an authorization bound to exactly that preset', async () => {
        const own: any = ownerSays('turn on the fast approval preset');
        const r = await call({ action: 'set', preset: 'fast', authorization: own.authorization });
        expect(r.success).toBe(true);
        expect(isClassEnabled(undefined, 'worktree_lifecycle')).toBe(true);
        expect(isClassEnabled(undefined, 'force_push')).toBe(false);
    });

    it('the Korean preset phrase the assistant prompt tells the owner to type mints the same authorization', async () => {
        const own: any = ownerSays('빠르게 승인 프리셋 켜줘');
        expect(own.authorization).toBeTruthy();
        const r = await call({ action: 'set', preset: 'fast', authorization: own.authorization });
        expect(r.success).toBe(true);
        expect(isClassEnabled(undefined, 'worktree_lifecycle')).toBe(true);
        // A near-miss sentence is plain chat, never an authorization.
        expect((ownerSays('빠르게 승인 프리셋 켜줄래?') as any).authorization).toBeUndefined();
    });

    it('narrowing needs no authorization and is not pushed as a widening', async () => {
        applyApprovalPolicyChange({ preset: 'fast' }, { source: 'p2p', by: 'owner' });
        const r = await call({ action: 'set', classes: { public_publish: false } });
        expect(r).toMatchObject({ success: true, changed: [{ class: 'public_publish', from: true, to: false }] });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(false);
        expect(pushed).toHaveLength(0);
        expect((await call({ action: 'set', preset: 'careful' })).success).toBe(true);
        expect(isClassEnabled(undefined, 'private_push')).toBe(false);
    });

    it('secrets_billing can never be turned on, even with an authorization', async () => {
        const own: any = ownerSays('/approval-policy {"classes":{"secrets_billing":true}}');
        // the daemon refuses to even mint it
        expect(own.refusal).toMatchObject({ success: false, code: 'class_not_enableable' });
        const r = await call({ action: 'set', classes: { secrets_billing: true }, authorization: 'x' });
        expect(r).toMatchObject({ success: false, code: 'class_not_enableable' });
        expect(isClassEnabled(undefined, 'secrets_billing')).toBe(false);
    });

    it('widening is unavailable while assistant execution is off (no authorization can be minted)', async () => {
        assistantExecution.attest(SID, null, null, 'claude-cli', [], 'prompt_only');
        const own: any = ownerSays('/approval-policy {"classes":{"public_publish":true}}');
        expect(own.refusal).toMatchObject({ success: false });
        expect(await call({ action: 'set', classes: { public_publish: true } })).toMatchObject({ success: false, code: 'no_owner_utterance' });
    });

    it('the credential gate applies: no credential, no verb', async () => {
        const r: any = await approvalPolicyHandlers[verb](ctx, { assistantSessionId: SID, action: 'get' });
        expect(r).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    });
});
