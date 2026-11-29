/**
 * Command-layer gate for owner-gated assistant actions that run on "the owner's words this turn"
 * (docs/design/2026-11-30-owner-words-authorization.md §2.2). Layered like the decision verbs:
 *   1. a remote assistant (`external_agent` ingress) NEVER has owner-turn authority;
 *   2. the caller must be the bound assistant session, proven by its own MCP session credential
 *      (`authorizeAssistantDecisionCaller`, no owner-utterance requirement of its own);
 *   3. the assistant's current turn was opened by the owner's own (non-server-stamped) message and
 *      `interpretedFrom` quotes that message (`checkOwnerTurnAction`), audited either way.
 */
import { isExternalAgentIngress } from '../command-args.js';
import type { CommandRouterResult } from '../router.js';
import { getAssistantRegistry } from '../../assistant/assistant-registry.js';
import { checkOwnerTurnAction, type OwnerTurnUse } from '../../assistant/owner-turn-authority.js';
import { authorizeAssistantDecisionCaller } from './assistant-decisions.js';

export type OwnerTurnGateResult =
    | { ok: true; interpretedFrom: string; messageId: string; sessionId: string; turnId: string; openedAt: number }
    | { ok: false; result: CommandRouterResult };

export function gateOwnerTurn(args: unknown, use: OwnerTurnUse): OwnerTurnGateResult {
    const raw = (args && typeof args === 'object' && !Array.isArray(args)) ? args as Record<string, unknown> : {};
    if (isExternalAgentIngress(raw)) {
        return { ok: false, result: { success: false, code: 'owner_turn_required', error: 'a remote assistant never has the owner\'s authority: this needs the owner\'s own message in a local chat' } };
    }
    const denied = authorizeAssistantDecisionCaller(raw, { requireOwnerUtterance: false });
    if (denied) return { ok: false, result: denied };
    const sid = String(getAssistantRegistry().read()?.sessionId ?? '').trim();
    const checked = checkOwnerTurnAction(sid, raw.interpretedFrom, use);
    if (!checked.ok) return { ok: false, result: { success: false, code: checked.code, error: checked.error } };
    return { ok: true, interpretedFrom: checked.interpretedFrom, messageId: checked.messageId, sessionId: sid, turnId: checked.turnId, openedAt: checked.openedAt };
}
