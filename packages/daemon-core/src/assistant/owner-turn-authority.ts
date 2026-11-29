/**
 * Owner-turn authority — "the owner's own words in this turn are the approval"
 * (docs/design/2026-11-30-owner-words-authorization.md §2.2).
 *
 * One judgement shared by every owner-gated assistant action:
 *   - `ownerTurnAuthority(sessionId)`: the assistant's CURRENT turn is open and was
 *     opened by a human message (the assistant input log: `openedBy` human /
 *     human_unverified — the rule `requireOwnerUtterance` in
 *     commands/high-family/assistant-decisions.ts has always used). Turn-scoped, not
 *     single-use: several actions may use it until the turn commits (closeTurn).
 *   - `verifyInterpretedFrom(authority, quote)`: the quote the assistant passes must be a
 *     whitespace-normalised substring of the message that OPENED the turn, so the model
 *     cannot invent the owner's words.
 *
 * Sources that never grant: the server-stamped `ws` command source, `external_agent`
 * (remote assistants — refused by the command-layer gate), and every non-human input
 * (relay / notice / review / digest / progress...). A turn those opened has
 * `openedBy !== human`, so it has no authority however a human line joins it later.
 *
 * Every use (granted or refused) is appended to `owner-turn-authority.jsonl` under the
 * config dir: action, target ids, interpretedFrom, message id, time.
 */
import { join } from 'path';
import { getConfigDir } from '../config/config.js';
import { getAssistantServices } from './assistant-services.js';
import { appendJsonLine600 } from './store-guards.js';

export const OWNER_TURN_AUDIT_FILE = 'owner-turn-authority.jsonl';
/** Longest quote stored in the audit line. */
const AUDIT_QUOTE_MAX_CHARS = 500;
/** A quote shorter than this must be the WHOLE message (so "a" cannot match everything). */
const QUOTE_MIN_CHARS = 4;
/** Longest accepted `interpretedFrom`. */
export const INTERPRETED_FROM_MAX_CHARS = 1000;

export type OwnerTurnDenial =
    | 'no_session'
    | 'no_turn'
    | 'turn_closed'
    | 'not_owner_turn'
    | 'server_stamped'
    | 'no_opening_message';

export type OwnerTurnAuthority =
    | { ok: true; sessionId: string; turnId: string; messageId: string; text: string; openedAt: number; unverified: boolean }
    | { ok: false; sessionId: string; code: OwnerTurnDenial };

export interface OwnerTurnOptions {
    /**
     * Accept a turn whose opening input carried the server-stamped `ws` source, and one whose opening
     * entry is no longer in the bounded log. ONLY the decision-answer gate (historical behaviour) sets
     * this; every settings action leaves it false.
     */
    lenient?: boolean;
}

/** The authority of the assistant session's current turn. Pure read of the input log. */
export function ownerTurnAuthority(sessionId: string | null | undefined, opts: OwnerTurnOptions = {}): OwnerTurnAuthority {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) return { ok: false, sessionId: '', code: 'no_session' };
    const log = getAssistantServices().inputLog;
    const turn = log.currentTurn(sid);
    if (!turn) return { ok: false, sessionId: sid, code: 'no_turn' };
    if (!turn.open) return { ok: false, sessionId: sid, code: 'turn_closed' };
    if (turn.openedBy !== 'human' && turn.openedBy !== 'human_unverified') return { ok: false, sessionId: sid, code: 'not_owner_turn' };
    const opening = log.openingEntry(sid);
    if (!opening) {
        if (!opts.lenient) return { ok: false, sessionId: sid, code: 'no_opening_message' };
        return { ok: true, sessionId: sid, turnId: turn.turnId, messageId: '', text: '', openedAt: 0, unverified: turn.openedBy === 'human_unverified' };
    }
    if (opening.serverStamped && !opts.lenient) return { ok: false, sessionId: sid, code: 'server_stamped' };
    return {
        ok: true, sessionId: sid, turnId: turn.turnId, messageId: opening.messageId ?? '',
        text: opening.text ?? '', openedAt: opening.at, unverified: turn.openedBy === 'human_unverified',
    };
}

function normalizeWs(s: string): string {
    return s.normalize('NFC').replace(/\s+/g, ' ').trim();
}

export type InterpretedFromCheck =
    | { ok: true; quote: string }
    | { ok: false; code: 'interpreted_from_required' | 'interpreted_from_not_in_owner_message' | 'interpreted_from_unverifiable' };

/**
 * The quote must occur (whitespace-normalised) in the message that opened the authorised turn.
 * A turn whose opening text is unknown (raw terminal typing, a truncated log) cannot be quoted:
 * `interpreted_from_unverifiable` — the owner can repeat the request in chat.
 */
export function verifyInterpretedFrom(authority: OwnerTurnAuthority, interpretedFrom: unknown): InterpretedFromCheck {
    const quote = typeof interpretedFrom === 'string' ? normalizeWs(interpretedFrom) : '';
    if (!quote || quote.length > INTERPRETED_FROM_MAX_CHARS) return { ok: false, code: 'interpreted_from_required' };
    if (!authority.ok) return { ok: false, code: 'interpreted_from_not_in_owner_message' };
    const message = normalizeWs(authority.text);
    if (!message) return { ok: false, code: 'interpreted_from_unverifiable' };
    const needsWhole = quote.length < Math.min(QUOTE_MIN_CHARS, message.length);
    const matches = needsWhole ? quote === message : message.includes(quote);
    return matches ? { ok: true, quote } : { ok: false, code: 'interpreted_from_not_in_owner_message' };
}

let auditDirOverride: string | null = null;
/** Test seam: redirect the audit file to a scratch directory. */
export function setOwnerTurnAuditDirForTest(dir: string | null): void {
    auditDirOverride = dir;
}
export function ownerTurnAuditPath(): string {
    return join(auditDirOverride ?? getConfigDir(), OWNER_TURN_AUDIT_FILE);
}

export interface OwnerTurnUse {
    action: string;
    targets?: readonly string[];
}

/** Append one audit line (best-effort: a full disk must not fail the owner's request). */
export function recordOwnerTurnUse(
    use: OwnerTurnUse,
    outcome: { granted: true; messageId: string; interpretedFrom: string } | { granted: false; code: string; interpretedFrom?: string },
    nowMs: number = Date.now(),
): void {
    try {
        const quote = typeof outcome.interpretedFrom === 'string' ? outcome.interpretedFrom.slice(0, AUDIT_QUOTE_MAX_CHARS) : undefined;
        appendJsonLine600(ownerTurnAuditPath(), {
            t: new Date(nowMs).toISOString(),
            action: use.action,
            ...(use.targets?.length ? { targets: use.targets.slice(0, 32) } : {}),
            granted: outcome.granted,
            ...(outcome.granted ? { messageId: outcome.messageId } : { code: outcome.code }),
            ...(quote ? { interpretedFrom: quote } : {}),
        });
    } catch { /* best-effort */ }
}

/**
 * Authority + quote check + audit in one call: the full gate an owner-gated assistant action
 * runs. Callers (commands layer) have already proven the bound assistant session.
 */
export function checkOwnerTurnAction(
    sessionId: string,
    interpretedFrom: unknown,
    use: OwnerTurnUse,
):
    | { ok: true; interpretedFrom: string; messageId: string }
    | { ok: false; code: string; error: string } {
    const authority = ownerTurnAuthority(sessionId);
    if (!authority.ok) {
        recordOwnerTurnUse(use, { granted: false, code: authority.code });
        return { ok: false, code: 'no_owner_utterance', error: refusalText(authority.code) };
    }
    const quote = verifyInterpretedFrom(authority, interpretedFrom);
    if (!quote.ok) {
        recordOwnerTurnUse(use, { granted: false, code: quote.code, ...(typeof interpretedFrom === 'string' ? { interpretedFrom } : {}) });
        return { ok: false, code: quote.code, error: quoteRefusalText(quote.code) };
    }
    recordOwnerTurnUse(use, { granted: true, messageId: authority.messageId, interpretedFrom: quote.quote });
    return { ok: true, interpretedFrom: quote.quote, messageId: authority.messageId };
}

function refusalText(code: OwnerTurnDenial): string {
    return code === 'server_stamped'
        ? 'This owner message reached the daemon through the server relay, which never grants owner authority. Ask the owner to send it from the dashboard chat.'
        : 'No owner message is behind this call: this action works only on the owner\'s own message that opened the current turn '
        + '(not a relay, notice, review or digest). Ask the owner, then act when they reply.';
}

function quoteRefusalText(code: string): string {
    if (code === 'interpreted_from_required') return 'interpretedFrom is required: quote the owner\'s words from this turn exactly as written.';
    if (code === 'interpreted_from_unverifiable') return 'The owner\'s message that opened this turn cannot be quoted back (typed in a terminal, or too old). Ask the owner to say it again in chat.';
    return 'interpretedFrom must be the owner\'s words, quoted exactly from the message that opened this turn.';
}
