/**
 * Standing approval policy verbs (docs/design/2026-11-29-standing-approval-policy.md §3.2, §3.2b).
 *
 *   approval_policy_get            owner (p2p/ws/standalone): the stored policy + the effective per-class view
 *   approval_policy_set            owner: replace classes / apply a preset (fast | careful) / per-mesh override
 *   assistant_approval_policy      the assistant's `approval_policy` tool: get, and set — NARROWING always works;
 *                                  WIDENING needs the owner's own message in this turn + `interpretedFrom` (owner-turn
 *                                  authority, design 2026-11-30), except the risky classes (W3), which need the
 *                                  daemon-issued explicit-phrase authorization (assistant-execution.ts `consumePolicy`);
 *                                  `secrets_billing` can never be turned on by anyone.
 *
 * The policy is read by the L1 forcing points (Refinery publish / push) and the L2 decision judge; this file
 * only edits it. Every change is audited (approval-policy-audit.jsonl) by the store.
 */
import { ASSISTANT_VERB, APPROVAL_CLASSES, APPROVAL_CLASSES_DEFAULT_ON, APPROVAL_CLASSES_L1, isApprovalClassRisky, type ApprovalClass } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import { readRouterCommandIngress } from '../command-args.js';
import type { CommandRouterResult } from '../router.js';
import { assistantExecution } from '../../assistant/assistant-execution.js';
import { assistantExecutionState } from '../../assistant/assistant-action-ingress.js';
import { readAssistantSessionId, ASSISTANT_TOOL_SOURCES } from './assistant-store.js';
import { authorizeAssistantDecisionCaller } from './assistant-decisions.js';
import { gateOwnerTurn } from './owner-turn-gate.js';
import {
    applyApprovalPolicyChange,
    approvalPolicyChangeKey,
    effectiveApprovalClasses,
    readApprovalPolicy,
    resolveRequestedClasses,
    wideningOf,
    type ApprovalPolicyChange,
    type ApprovalPolicySetResult,
    type ApprovalPolicySource,
} from '../../approval-policy/policy-store.js';
import { notifyApprovalPolicyChanged } from '../../approval-policy/push.js';
import type { HighFamilyHandler } from './types.js';

function fail(code: string, error: string = code, extra: Record<string, unknown> = {}): CommandRouterResult {
    return { success: false, code, error, ...extra };
}

function str(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

function viewOf(meshId?: string): CommandRouterResult {
    const policy = readApprovalPolicy();
    return {
        success: true,
        // false = no policy file: every class asks (today's behavior).
        configured: policy !== null,
        classes: effectiveApprovalClasses(meshId),
        ...(meshId ? { meshId } : {}),
        global: policy?.classes ?? {},
        meshOverrides: policy?.meshOverrides ?? {},
        ...(policy?.updatedAt ? { updatedAt: policy.updatedAt, updatedBy: policy.updatedBy } : {}),
        vocabulary: { classes: [...APPROVAL_CLASSES], fastPreset: [...APPROVAL_CLASSES_DEFAULT_ON], l1: [...APPROVAL_CLASSES_L1] },
    };
}

export function readChange(args: Record<string, unknown>): ApprovalPolicyChange {
    return {
        ...(args.preset !== undefined ? { preset: args.preset as ApprovalPolicyChange['preset'] } : {}),
        ...(args.classes !== undefined ? { classes: args.classes as Record<string, unknown> } : {}),
        ...(str(args.meshId) ? { meshId: str(args.meshId) } : {}),
    };
}

function resultOf(applied: ApprovalPolicySetResult, meshId?: string): CommandRouterResult {
    if (!applied.ok) return fail(applied.code, applied.error);
    return { ...viewOf(meshId), changed: applied.changes.map(c => ({ class: c.cls, from: c.from, to: c.to, ...(c.meshId ? { meshId: c.meshId } : {}) })) };
}

const get: HighFamilyHandler = async (_ctx, args) => viewOf(str(args?.meshId) || undefined);

const set: HighFamilyHandler = async (_ctx, args) => {
    const raw = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const ingress = readRouterCommandIngress(raw);
    const source = (['p2p', 'ws', 'standalone'].includes(String(ingress?.source)) ? ingress!.source : 'p2p') as ApprovalPolicySource;
    const change = readChange(raw);
    const applied = applyApprovalPolicyChange(change, { source, by: 'owner' });
    return resultOf(applied, change.meshId);
};

const assistantPolicy: HighFamilyHandler = async (ctx, args) => {
    const raw = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
    const denied = authorizeAssistantDecisionCaller(raw, { requireOwnerUtterance: false });
    if (denied) return denied;
    const action = str(raw.action);
    if (action === 'get') return viewOf(str(raw.meshId) || undefined);
    if (action !== 'set') return fail('invalid_args', "action must be 'get' or 'set'");
    const change = readChange(raw);
    const resolved = resolveRequestedClasses(change);
    if (!resolved.ok) return fail(resolved.code, resolved.error);
    const widening = wideningOf(change);
    if (widening.length > 0) {
        if (raw.authorization === undefined) {
            // Owner-words path (design 2026-11-30 §3.1): the owner's own message in this turn + a quote of it.
            // W3: the default-off risky classes are never turned on by chat words; the dashboard or the explicit
            // `/approval-policy` phrase (authorization, below) is the only way. `secrets_billing` was refused above.
            const risky = widening.filter(isApprovalClassRisky);
            if (risky.length > 0) {
                return fail(
                    'risky_class_owner_chat_not_allowed',
                    'These classes are not turned on by chat words: ' + risky.join(', ') + '. Tell the owner they can turn them on in the dashboard approval settings, '
                    + 'or by typing `/approval-policy {"classes":{"<class>":true}}` themselves.',
                    { wouldEnable: widening, risky },
                );
            }
            const gate = gateOwnerTurn(raw, { action: 'approval_policy.widen', targets: [...widening, ...(change.meshId ? [`mesh:${change.meshId}`] : [])] });
            if (!gate.ok) return { ...gate.result, wouldEnable: widening };
        } else {
            // Compatibility: the explicit owner phrase (`/approval-policy ...`) with its daemon-issued authorization.
            const state = assistantExecutionState(ctx.components());
            if (readAssistantSessionId(raw) !== state.sessionId) return fail('assistant_session_required');
            const consent = assistantExecution.consumePolicy(raw.authorization, state, approvalPolicyChangeKey(change));
            if (!consent.success) {
                return fail(
                    'owner_authorization_required',
                    'That authorization is not valid for this change (reason: ' + consent.code + '). Use the owner\'s own words in this turn instead: pass `interpretedFrom` and no authorization '
                    + '(risky classes still need the owner to type `/approval-policy {"classes":{"<class>":true}}` themselves).',
                    { reason: consent.code, wouldEnable: widening },
                );
            }
        }
    }
    const applied = applyApprovalPolicyChange(change, { source: 'assistant', by: 'assistant' });
    if (applied.ok && applied.enabled.length > 0) {
        // Widening by the assistant is told to the owner at once (counts/class ids only — never free text).
        notifyApprovalPolicyChanged({
            ...(change.meshId ? { meshId: change.meshId } : {}),
            classesEnabled: applied.enabled as ApprovalClass[],
            classesDisabled: applied.disabled as ApprovalClass[],
            by: 'assistant',
        });
    }
    return resultOf(applied, change.meshId);
};

export const approvalPolicyHandlers = {
    approval_policy_get: get,
    approval_policy_set: set,
    [ASSISTANT_VERB.approvalPolicy]: assistantPolicy,
};

export const approvalPolicySpecs = defineCommandSpecs('high', approvalPolicyHandlers, {
    // Owner transports only. `ws` is a frame the SERVER relays, with no verified owner contract
    // (cloud-command-transports.ts); the dashboard sends these over P2P. Without this, a compromised
    // server could widen what the daemon approves on its own (security review 2026-11-30).
    approval_policy_get: { sources: ['p2p', 'standalone'] },
    approval_policy_set: { sources: ['p2p', 'standalone'] },
    [ASSISTANT_VERB.approvalPolicy]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});
