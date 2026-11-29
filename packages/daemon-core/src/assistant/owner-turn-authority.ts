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
    | { ok: true; interpretedFrom: string; messageId: string; turnId: string; openedAt: number }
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
    // Bind the authority to the ACTION, not just to "the owner said something this turn": the quoted
    // owner words must express this kind of request. Otherwise a turn opened by "how is project X?"
    // could authorise a policy widening that injected project output asked for (confused deputy).
    const intent = ownerIntentFor(use.action, use.targets ?? []);
    if (intent && !intent.test(quote.quote)) {
        recordOwnerTurnUse(use, { granted: false, code: 'interpreted_from_not_this_action', interpretedFrom: quote.quote });
        return {
            ok: false,
            code: 'interpreted_from_not_this_action',
            error: 'The quoted owner words do not ask for this kind of change. Act only when the owner asked for it in this turn; otherwise ask them.',
        };
    }
    // An approval quote can be lifted out of a message that says no ("파일 보내지 마. ... 승인" →
    // quote only the approving clause). For transfer approvals the WHOLE opening message must be
    // free of reject/negation words; a mixed message goes back to the owner.
    if (use.action === 'file_transfer.approve' && transferRejectWords().test(authority.text)) {
        recordOwnerTurnUse(use, { granted: false, code: 'owner_message_mixed_intent', interpretedFrom: quote.quote });
        return {
            ok: false,
            code: 'owner_message_mixed_intent',
            error: "The owner's message also contains refusal or negation words, so it is not a clear approval of this transfer: ask them.",
        };
    }
    recordOwnerTurnUse(use, { granted: true, messageId: authority.messageId, interpretedFrom: quote.quote });
    return { ok: true, interpretedFrom: quote.quote, messageId: authority.messageId, turnId: authority.turnId, openedAt: authority.openedAt };
}

/** (session, turn, kind) -> the targets that owner turn already decided (bounded; in memory). */
const quoteBindings = new Map<string, Set<string>>();
const QUOTE_BINDINGS_MAX = 500;

function namesTarget(ownerText: string, target: string): boolean {
    const id = target.trim().toLowerCase();
    if (id.length < 6) return false;
    const text = ownerText.toLowerCase();
    return text.includes(id) || text.includes(id.slice(0, 8));
}

/**
 * Bind one owner TURN to ONE target of a single-target action (a file-transfer approval). The binding is
 * per (session, turn, kind), not per quote string: quoting a different fragment of the same message must
 * not decide a second transfer. A turn may decide several targets only when the owner's message names
 * every one of them by id. The same target again is idempotent.
 * Returns a release function, or null when the turn already decided another target it does not name.
 */
export function bindOwnerTurnQuote(scope: { sessionId: string; turnId: string; kind: string; quote: string }, target: string): (() => void) | null {
    const key = `${scope.sessionId}\u0000${scope.turnId}\u0000${scope.kind}`;
    const bound = quoteBindings.get(key);
    if (bound && !bound.has(target)) {
        const authority = ownerTurnAuthority(scope.sessionId);
        const text = authority.ok ? authority.text : '';
        if (!text || !namesTarget(text, target) || ![...bound].every((t) => namesTarget(text, t))) return null;
    }
    const set = bound ?? new Set<string>();
    const added = !set.has(target);
    set.add(target);
    if (!bound) {
        quoteBindings.set(key, set);
        if (quoteBindings.size > QUOTE_BINDINGS_MAX) quoteBindings.delete(quoteBindings.keys().next().value as string);
    }
    return () => {
        if (!added) return;
        const cur = quoteBindings.get(key);
        cur?.delete(target);
        if (cur && cur.size === 0) quoteBindings.delete(key);
    };
}

/** Test seam. */
export function resetOwnerTurnQuoteBindingsForTest(): void { quoteBindings.clear(); }

/**
 * What the owner's quoted words must express for each owner-gated action (Korean + English).
 * Deliberately broad wording per action kind, but the quote has to be ABOUT that kind of change.
 */
const OWNER_INTENT: ReadonlyArray<[RegExp, RegExp]> = [
    [/^approval_policy\./, /승인|허락|묻지|물어보|물어봐|확인\s*(없이|안\s*받)|프리셋|자동|approv|ask(ing)?\s+(me\s+)?less|don'?t\s+ask|stop\s+asking|preset|auto/i],
    [/^staged\.approve$/, /적용|반영|저장|기억|넣어|승인|확정|apply|approve|save|keep|accept/i],
    [/^staged\.reject$/, /버려|삭제|취소|빼|지워|거절|무시|discard|reject|drop|delete|cancel|ignore/i],
    [/^remote_assistant\./, /원격|chat\s*gpt|챗\s*gpt|챗지피티|dots?\b|닷츠|외부\s*(에이전트|ai)|remote|external\s+agent|connect|연결/i],
    [/^file_transfer\.reject$/, /거절|취소|막아|안\s*돼|하지\s*마|보내지\s*마|중단|그만|reject|deny|decline|cancel|don'?t|do\s+not|stop|block|\bno\b/i],
    [/^project_send\.(interrupt|steer)$/, /멈춰|멈추|중단|그만|먼저|당장|바로|지금|바꿔|대신|끼어|stop|interrupt|first|right\s+now|instead|switch|steer|change\s+course/i],
];

/** Naming the kind of approval being changed also expresses the intent ("turn on routine publishing"). */
const APPROVAL_CLASS_WORDS: Readonly<Record<string, RegExp>> = {
    public_publish: /publish|게시|공개|배포/i,
    submodule_publish: /publish|submodule|게시|서브모듈/i,
    private_push: /push|푸시|publish|게시/i,
    worktree_lifecycle: /worktree|워크트리/i,
    process_cleanup: /process|프로세스|kill|종료|정리/i,
    maintenance_restart: /restart|재시작|maintenance|유지보수/i,
    routing_adjust: /rout|slot|슬롯|라우팅|배정|provider|프로바이더/i,
    validation_runs: /test|테스트|검증|gate|게이트|validation/i,
    unpushed_history_rewrite: /rebase|history|이력|amend|리베이스/i,
    file_transfer_routine: /transfer|전송|파일|file/i,
};

/** A file-transfer approval/rejection must be ABOUT a transfer ("send the files", "파일 보내"). */
const TRANSFER_NOUN = /전송|파일|옮기|옮겨|복사|보내|transfer|files?\b|cop(y|ies)|send|move/i;
const TRANSFER_APPROVE = /승인|허락|허용|진행|보내\s*(줘|도|세요|라|자)|해\s*(줘|도|라)|좋아|오케이|ㅇㅋ|approve|allow|go\s+ahead|proceed|accept|okay|\bok\b|\byes\b|let\s+(it|them)\s+(go|through)|fine/i;

/** The intent check for an action; for a policy widening, naming one of the target classes also counts. */
function transferRejectWords(): RegExp {
    return OWNER_INTENT.find(([p]) => p.test('file_transfer.reject'))![1];
}

export function ownerIntentFor(action: string, targets: readonly string[] = []): { test(text: string): boolean } | null {
    // Approving a transfer: about a transfer, says yes, and does not also say no ("파일 보내지 마").
    if (action === 'file_transfer.approve') {
        const reject = OWNER_INTENT.find(([p]) => p.test('file_transfer.reject'))![1];
        return { test: (text: string) => TRANSFER_NOUN.test(text) && TRANSFER_APPROVE.test(text) && !reject.test(text) };
    }
    if (action === 'file_transfer.reject') {
        const reject = OWNER_INTENT.find(([p]) => p.test('file_transfer.reject'))![1];
        return { test: (text: string) => TRANSFER_NOUN.test(text) && reject.test(text) };
    }
    let base: RegExp | null = null;
    for (const [pattern, intent] of OWNER_INTENT) if (pattern.test(action)) { base = intent; break; }
    if (!base) return null;
    if (!/^approval_policy\./.test(action)) return base;
    const classWords = targets.map(t => APPROVAL_CLASS_WORDS[t]).filter((r): r is RegExp => !!r);
    return { test: (text: string) => base!.test(text) || classWords.some(r => r.test(text)) };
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
