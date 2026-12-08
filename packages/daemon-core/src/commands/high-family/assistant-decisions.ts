/**
 * Assistant verbs of the owner-decision inbox (structured-missions design
 * 2026-10-28 §5.2, §6.3, §6.4):
 *
 *   assistant_decision_answer   { project, answers[] | itemId+…, interpretedFrom }
 *   assistant_decision_request  { project, missionId?, question, options[], … }
 *
 * `decision_answer` records the OWNER's words as answers (`via: 'assistant'`).
 * Who may call it, strongest first:
 *   1. Only the assistant MCP server publishes the tool (coordinator / worker
 *      tool sets are untouched — their published counts are test-pinned).
 *   2. The daemon verb needs the bound assistant's MCP session credential
 *      (`mcpSessionCredential`, minted at assistant launch, never a coordinator
 *      or worker credential) AND the matching assistant session id.
 *   3. The assistant's CURRENT turn must have been opened by a human input
 *      (assistant input log): a turn started only by relays / notices cannot
 *      answer — "never answer without an owner utterance".
 *   4. `interpretedFrom` (the owner's words) is mandatory on every answer, and
 *      the record keeps it next to `via: 'assistant'`, so each answer is
 *      auditable and undoable.
 * A remote followed project's answer is relayed (`decision_answer` op) and
 * recorded on the host; the host's coordinator is notified by the existing
 * decision-delivery path.
 */
import { ASSISTANT_VERB, daemonIdsEquivalent, type RemoteDecisionConfirmationCandidate } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import {
    isExternalAgentIngress,
    readExternalAgentClient,
    readRouterCommandIngress,
    readVerifiedOwnerDecisionConfirmation,
} from '../command-args.js';
import { recordRemoteCreatedDecision, wasDecisionCreatedByRemote } from '../../assistant/external-agent/decision-ledger.js';
import { consumeOwnerConfirmationNonce } from '../../assistant/external-agent/owner-confirmation.js';
import { verifyMcpSessionCredential } from '../mcp-command-ingress.js';
import type { CommandRouterResult } from '../router.js';
import { getAssistantRegistry } from '../../assistant/assistant-registry.js';
import { getAssistantServices } from '../../assistant/assistant-services.js';
import { ownerTurnAuthority } from '../../assistant/owner-turn-authority.js';
import { MeshRuntimeStore } from '../../mesh/mesh-runtime-store.js';
import { quotaOverrideAnswerGuard } from '../../mesh/mesh-quota-override.js';
import { transferIdFromDecisionKey } from '../../transfer/agent-decision-key.js';
import { ASSISTANT_TOOL_SOURCES, readAssistantSessionId } from './assistant-store.js';
import { assistantVerb, callRemote, fail, remoteBody, remoteFailure, resolveProject } from './assistant.js';
import {
    ASSISTANT_LOCAL_INGRESS,
    ASSISTANT_REMOTE_OWNER_CONFIRMED_INGRESS,
    ASSISTANT_REMOTE_OWNER_INGRESS,
} from '../../mesh/decision-answer-ingress.js';
import { applyDecisionAnswers, parseDecisionAnswers, registerDecisionRequest, type DecisionAnswerInput } from './assistant-decisions-core.js';

function str(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

/** The bound assistant session, proven by its own MCP session credential. Returns a refusal, or null. */
export function authorizeAssistantDecisionCaller(args: unknown, opts: { requireOwnerUtterance: boolean }): CommandRouterResult | null {
    const raw = (args && typeof args === 'object' && !Array.isArray(args)) ? args as Record<string, unknown> : {};
    // A remote assistant: tier, scope and the owner-tool toggle were enforced by `assistant_remote_call` (the only
    // in-process caller that can carry this router-stamped source). That is the second authorization basis
    // (design §4.1 E8); no owner utterance or bound-session credential exists on this path.
    if (isExternalAgentIngress(raw) && raw.bind === undefined && raw.token === undefined) return null;
    const ingress = readRouterCommandIngress(raw);
    if (ingress && (ingress.source !== 'ipc' || ingress.inProcess || ingress.hasForgedProvenanceFields || ingress.hasRevokedOwnerProof)) {
        return fail('COMMAND_SOURCE_REJECTED', 'owner decisions are handled by the bound assistant session only');
    }
    if (raw.bind !== undefined || raw.token !== undefined) {
        return fail('COMMAND_SOURCE_REJECTED', 'worker credentials cannot use assistant decision verbs');
    }
    const boundSid = str(getAssistantRegistry().read()?.sessionId);
    const callerSid = readAssistantSessionId(raw);
    if (!boundSid || !callerSid || callerSid !== boundSid) {
        return fail('COMMAND_SOURCE_REJECTED', 'this verb requires the bound assistant session');
    }
    const scope = verifyMcpSessionCredential(raw.mcpSessionCredential);
    if (!scope || scope.isCoordinator || scope.sessionId !== boundSid) {
        return fail('COMMAND_SOURCE_REJECTED', 'this verb requires the bound assistant session credential');
    }
    if (opts.requireOwnerUtterance) {
        const log = getAssistantServices().inputLog;
        // `human_unverified` = the owner's dashboard chat on a daemon with no owner
        // authentication (standalone default). Accepting it HERE adds no authority:
        // on such a daemon any local process can already answer as the owner via
        // `mission_decision_answer` over ipc / `adhdev decide`. Owner actions and
        // store writes never accept it (classifyWriteOrigin ignores that kind).
        // Lenient: this gate has always accepted a server-stamped `ws` turn; settings
        // actions use the strict `checkOwnerTurnAction` instead.
        const humanTurn = ownerTurnAuthority(boundSid, { lenient: true }).ok;
        if (!humanTurn && log.writeContext(boundSid).origin !== 'human' && !isUnverifiedHumanWrite(boundSid)) {
            return fail(
                'no_owner_utterance',
                'No owner message is behind this call: decisions are answered only on the owner\'s own words in the current turn. Ask the owner, then answer when they reply.',
            );
        }
    }
    return null;
}

/** The most recent delivered input is an unverified dashboard human (the equivalent of writeContext origin `human`). */
function isUnverifiedHumanWrite(sessionId: string): boolean {
    const entries = getAssistantServices().inputLog.entries(sessionId);
    return entries[entries.length - 1]?.source === 'human_unverified';
}

/** A decision a remote assistant created may not be answered by a remote assistant (design §6). Null = allowed. */
export function refuseRemoteSelfAnswer(args: unknown, meshId: string, answers: ReadonlyArray<{ itemId: string }>): CommandRouterResult | null {
    if (!isExternalAgentIngress(args)) return null;
    if (!answers.some((a) => wasDecisionCreatedByRemote(meshId, a.itemId))) return null;
    return fail('decision_created_by_remote_agent', 'this decision was created by a remote assistant; only the owner (or the local assistant on the owner\'s words) can answer it');
}

/**
 * Inspect a single locally-hosted decision when `refuseRemoteSelfAnswer` fires:
 * - Never offer confirmation for local-only guarded decisions (transfer / quota override) or stale revisions.
 * - Offer an identifier-only confirmation candidate only for a valid concrete option choice (no free-text, no undo).
 */
function evaluateLocalConfirmationCandidate(
    meshId: string,
    projectSlug: string,
    answers: readonly DecisionAnswerInput[],
): { refusal?: CommandRouterResult; candidate?: RemoteDecisionConfirmationCandidate } {
    if (answers.length !== 1) return {};
    const a = answers[0]!;
    const item = MeshRuntimeStore.getInstance().missionItems().getItem(meshId, a.itemId);
    if (!item || item.kind !== 'decision' || !item.decision) return {};
    const d = item.decision;
    if (transferIdFromDecisionKey(item.dedupeKey)) {
        return {
            refusal: fail(
                'transfer_decision_dashboard_only',
                'a file-transfer approval is not answered with decision_answer: approve or reject the transfer itself (file_transfer action approve/reject), or from the dashboard',
            ),
        };
    }
    if (a.undo !== true && a.optionId) {
        const quotaRefusal = quotaOverrideAnswerGuard(item.dedupeKey, 'assistant', a.optionId);
        if (quotaRefusal) return { refusal: fail(quotaRefusal.code, quotaRefusal.error) };
    }
    if (item.state !== 'open' && item.state !== 'answered') return {};
    const currentRevision = d.answerRevision ?? (d.answer ? 1 : 0);
    if (a.expectedRevision !== undefined && a.expectedRevision !== currentRevision) {
        return {
            refusal: fail(
                'stale_revision',
                `this decision changed (revision ${currentRevision}, you saw ${a.expectedRevision}) - reload it and decide again`,
            ),
        };
    }
    if (a.undo === true || a.text !== undefined || !a.optionId || !d.options.some((o) => o.id === a.optionId)) {
        return {};
    }
    return {
        candidate: {
            meshId,
            projectSlug,
            itemId: a.itemId,
            optionId: a.optionId,
            expectedRevision: currentRevision,
        },
    };
}

const decisionAnswer = assistantVerb(ASSISTANT_VERB.decisionAnswer, async (ports, args, ctx) => {
    const denied = authorizeAssistantDecisionCaller(args, { requireOwnerUtterance: true });
    if (denied) return denied;
    const answers = parseDecisionAnswers(args);
    if (typeof answers === 'string') return fail('invalid_args', answers);
    const p = await resolveProject(ports, args.project);
    if (!p.ok) return p.result;
    const meshId = p.mesh.id;
    const isRemote = isExternalAgentIngress(args);
    const ownerConfirmation = isRemote ? readVerifiedOwnerDecisionConfirmation(args) : undefined;
    let effectiveAnswers: DecisionAnswerInput[] = answers;
    let verifiedOwnerConfirmed = false;

    if (ownerConfirmation) {
        const nowMs = Date.now();
        if (ownerConfirmation.expiresAt <= nowMs) {
            return { ...fail('owner_confirmation_expired', 'owner confirmation has expired'), project: p.slug, meshId };
        }
        const selfDaemonId = ports.selfDaemonId();
        if (!selfDaemonId || !daemonIdsEquivalent(ownerConfirmation.daemonId, selfDaemonId)) {
            return { ...fail('owner_confirmation_mismatch', 'owner confirmation does not match this daemon'), project: p.slug, meshId };
        }
        const callerClient = readExternalAgentClient(args);
        if (!callerClient || callerClient.id !== ownerConfirmation.clientId) {
            return { ...fail('owner_confirmation_mismatch', 'owner confirmation does not match this remote client'), project: p.slug, meshId };
        }
        if (ownerConfirmation.meshId !== meshId) {
            return { ...fail('owner_confirmation_mismatch', 'owner confirmation does not match this project'), project: p.slug, meshId };
        }
        if (answers.length !== 1) {
            return { ...fail('owner_confirmation_mismatch', 'owner confirmation applies to a single decision answer only'), project: p.slug, meshId };
        }
        const a = answers[0]!;
        if (
            a.undo === true
            || a.text !== undefined
            || a.itemId !== ownerConfirmation.itemId
            || a.optionId !== ownerConfirmation.optionId
        ) {
            return { ...fail('owner_confirmation_mismatch', 'owner confirmation does not match the decision or option'), project: p.slug, meshId };
        }
        if (a.expectedRevision !== undefined && a.expectedRevision !== ownerConfirmation.expectedRevision) {
            return { ...fail('owner_confirmation_mismatch', 'owner confirmation revision does not match expectedRevision'), project: p.slug, meshId };
        }
        if (!consumeOwnerConfirmationNonce(ownerConfirmation.nonce, ownerConfirmation.expiresAt, nowMs)) {
            return { ...fail('owner_confirmation_replayed', 'owner confirmation has already been used'), project: p.slug, meshId };
        }
        effectiveAnswers = [{ ...a, expectedRevision: ownerConfirmation.expectedRevision }];
        verifiedOwnerConfirmed = true;
    } else {
        // A decision a remote assistant created may not be answered by a remote assistant without verified owner confirmation (design §6).
        const selfAnswer = refuseRemoteSelfAnswer(args, meshId, answers);
        if (selfAnswer) {
            if (!p.remote) {
                const check = evaluateLocalConfirmationCandidate(meshId, p.slug, answers);
                if (check.refusal) return { ...check.refusal, project: p.slug, meshId };
                if (check.candidate) {
                    return { ...selfAnswer, project: p.slug, meshId, confirmationCandidate: check.candidate };
                }
            }
            return { ...selfAnswer, project: p.slug, meshId };
        }
    }

    let body: Record<string, unknown>;
    if (p.remote) {
        const out = await callRemote(ports, { ...p, remote: p.remote }, 'decision_answer', { answers: effectiveAnswers });
        if (!out.ok) return remoteFailure({ project: p.slug, meshId }, p.remote, out, ports, p.followedRemote);
        body = { ...remoteBody(out), host: p.remote.label, via: 'relay' };
    } else {
        const ingress = isRemote
            ? (verifiedOwnerConfirmed ? ASSISTANT_REMOTE_OWNER_CONFIRMED_INGRESS : ASSISTANT_REMOTE_OWNER_INGRESS)
            : ASSISTANT_LOCAL_INGRESS;
        const done = await applyDecisionAnswers(ctx, meshId, effectiveAnswers, ingress);
        body = { ...done, host: 'this machine' };
    }
    const lines = Array.isArray(body.lines) ? body.lines : [];
    const allOk = body.allOk !== false;
    return {
        success: allOk,
        ...(allOk ? {} : { code: 'decision_answer_failed', error: 'one or more answers were not recorded — see answers[]' }),
        project: p.slug,
        meshId,
        lines,
        result: body,
    };
});

const decisionRequest = assistantVerb(ASSISTANT_VERB.decisionRequest, async (ports, args) => {
    const denied = authorizeAssistantDecisionCaller(args, { requireOwnerUtterance: false });
    if (denied) return denied;
    if (!str(args.question)) return fail('invalid_args', 'question is required');
    const p = await resolveProject(ports, args.project);
    if (!p.ok) return p.result;
    const meshId = p.mesh.id;
    const payload = {
        question: args.question, options: args.options, context: args.context, missionId: args.missionId,
        recommended: args.recommended, urgency: args.urgency, dueAt: args.dueAt, onDue: args.onDue, allowFreeText: args.allowFreeText,
        approvalClass: args.approvalClass,
    };
    if (p.remote) {
        const clean = Object.fromEntries(Object.entries(payload).filter(([, v]) => v !== undefined));
        const out = await callRemote(ports, { ...p, remote: p.remote }, 'decision_request', clean);
        if (!out.ok) return remoteFailure({ project: p.slug, meshId }, p.remote, out, ports, p.followedRemote);
        const body = remoteBody(out);
        if (body.success !== false && isExternalAgentIngress(args) && str(body.itemId)) recordRemoteCreatedDecision(meshId, str(body.itemId));
        return body.success === false
            ? fail(str(body.code) || 'decision_rejected', str(body.error) || 'decision_rejected', { project: p.slug, meshId })
            : { success: true, project: p.slug, meshId, result: { ...body, host: p.remote.label, via: 'relay' } };
    }
    const done = registerDecisionRequest(meshId, payload as Record<string, unknown>);
    if (done.success !== true) return fail(str(done.code) || 'decision_rejected', str(done.error) || 'decision_rejected', { project: p.slug, meshId });
    if (isExternalAgentIngress(args) && str(done.itemId)) recordRemoteCreatedDecision(meshId, str(done.itemId));
    return { success: true, project: p.slug, meshId, result: done };
});

export const assistantDecisionHandlers = {
    [ASSISTANT_VERB.decisionAnswer]: decisionAnswer,
    [ASSISTANT_VERB.decisionRequest]: decisionRequest,
};

export const assistantDecisionSpecs = defineCommandSpecs('high', assistantDecisionHandlers, {
    [ASSISTANT_VERB.decisionAnswer]: { sources: [...ASSISTANT_TOOL_SOURCES] },
    [ASSISTANT_VERB.decisionRequest]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});
