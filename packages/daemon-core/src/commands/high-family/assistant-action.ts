import { hostname } from 'node:os';
import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import { assistantToolGate, ASSISTANT_TOOL_SOURCES, readAssistantSessionId } from './assistant-store.js';
import { assistantExecution, parseAssistantAction, createAssistantExecutionGuard, modalIdentity } from '../../assistant/assistant-execution.js';
import { isExternalAgentIngress } from '../command-args.js';
import { actionTarget, assistantExecutionState, ownerActionChoices } from '../../assistant/assistant-action-ingress.js';
import { getAssistantRegistry } from '../../assistant/assistant-registry.js';
import type { HighFamilyHandler } from './types.js';

const state: HighFamilyHandler = async (ctx, args) => {
    const s = assistantExecutionState(ctx.components());
    const daemonId = typeof ctx.deps?.statusInstanceId === 'string' ? ctx.deps.statusInstanceId : null;
    return { success: true, machine: { daemonId, hostname: hostname() }, executionEnabled: s.enabled, restriction: assistantExecution.toolRestriction() ?? 'prompt_only',
        supportedActions: ['local_pty_approve', 'local_pty_reject'], limitations: 'Local PTY provider permissions only. Remote, extension, webview and arbitrary execution are unavailable. Staged writes require owner Inbox ratification.',
        choices: ownerActionChoices(ctx.components()).map(choice => ({ ...choice, daemonId })),
        executionAvailable: readAssistantSessionId(args) === s.sessionId && assistantExecution.available(s) };
};
const settings: HighFamilyHandler = async (_ctx, args) => {
    if (typeof args?.enabled !== 'boolean') return { success: false, code: 'invalid_args', error: 'enabled boolean required' };
    const entry = getAssistantRegistry().updateSettings({ executionEnabled: args.enabled });
    return { success: !!entry, executionEnabled: entry?.executionEnabled !== false };
};
/**
 * Second authorization basis (design §4.1 D6 revision, E8): a remote assistant presses an approval
 * button on an `assistant:owner` token + daemon toggle (both enforced by `assistant_remote_call`, the only
 * in-process caller carrying the router-stamped `external_agent` source) instead of an owner-chat
 * capability. The target is still checked EXACTLY — same session, same button, same live modal — and the
 * dispatch carries an exact-modal guard, so a modal that changed after the check is not pressed.
 */
async function externalAgentAction(ctx: Parameters<HighFamilyHandler>[0], parsed: NonNullable<ReturnType<typeof parseAssistantAction>>) {
    const target = actionTarget(ctx.components(), parsed);
    if (!target) return { success: false, code: 'assistant_action_target_unavailable' };
    const expectedModalIdentity = modalIdentity(target.modal);
    return ctx.execute('resolve_action', { targetSessionId: parsed.targetSessionId, action: parsed.action,
        button: parsed.button, buttonIndex: target.buttonIndex, expectedModalIdentity,
        assistantExecutionGuard: createAssistantExecutionGuard(() => modalIdentity(actionTarget(ctx.components(), parsed)?.modal) === expectedModalIdentity) }, 'internal', { inProcess: true });
}
const action: HighFamilyHandler = async (ctx, args) => {
    const gate = assistantToolGate(ASSISTANT_VERB.action, args); if (gate) return gate;
    const parsed = parseAssistantAction({ meshId: args?.meshId, targetSessionId: args?.targetSessionId, action: args?.action, button: args?.button });
    if (!parsed || args?.promptSource !== undefined || args?.consent !== undefined) return { success: false, code: 'invalid_args' };
    if (isExternalAgentIngress(args)) return externalAgentAction(ctx, parsed);
    const s = assistantExecutionState(ctx.components());
    if (readAssistantSessionId(args) !== s.sessionId) return { success: false, code: 'assistant_session_required' };
    const target = actionTarget(ctx.components(), parsed);
    if (!target) return { success: false, code: 'assistant_action_target_unavailable' };
    const consent = assistantExecution.consume(args.authorization, s, parsed, target.modal);
    if (!consent.success) return consent;
    // Existing approval machinery, with an exact-modal guard at its last synchronous dispatch point.
    return ctx.execute('resolve_action', { targetSessionId: parsed.targetSessionId, action: parsed.action,
        button: parsed.button, buttonIndex: target.buttonIndex, expectedModalIdentity: consent.expectedModalIdentity,
        // Consent bound to an exact provider episode → the guarded exact-button
        // path re-checks modalKey/attemptId/generation before the key write.
        ...(consent.approvalTarget ? { approvalTarget: consent.approvalTarget } : {}), assistantExecutionGuard: createAssistantExecutionGuard(() => Date.now() < consent.expiresAt && !!actionTarget(ctx.components(), parsed) && assistantExecutionState(ctx.components()).policyRevision === s.policyRevision && assistantExecution.available(assistantExecutionState(ctx.components()))) }, 'internal', { inProcess: true });
};
export const assistantActionSpecs = defineCommandSpecs('high', {
    [ASSISTANT_VERB.action]: action, [ASSISTANT_VERB.executionState]: state, [ASSISTANT_VERB.executionSettings]: settings,
}, {
    [ASSISTANT_VERB.action]: { sources: [...ASSISTANT_TOOL_SOURCES] },
    [ASSISTANT_VERB.executionState]: { sources: [...ASSISTANT_TOOL_SOURCES, 'p2p', 'ws'] },
    [ASSISTANT_VERB.executionSettings]: { sources: ['p2p', 'ws', 'standalone'] },
});
