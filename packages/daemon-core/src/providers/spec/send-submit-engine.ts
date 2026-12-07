/**
 * SendSubmitEngine — the send/queue/submit machinery of a spec-driven CLI
 * session, extracted from FsmDriver.
 *
 * ── Why this is its own module ────────────────────────────────────────────
 * `fsm-driver.ts` crossed the 2,400-line file-size gate. This block is the
 * natural seam: everything here answers one question — "this body needs to
 * reach the CLI's composer; when and how is it written?" — and it is almost
 * entirely self-contained. It owns every piece of send state (the
 * pendingSends FIFO keyed by `messageId`, the in-flight latch, the drain
 * reservation, and every write/submit timer) and borrows only a small read-only
 * view of the driver (see DriverHost).
 *
 * The FSM engine proper keeps what is genuinely its own: which node we are in,
 * how transitions fire, and `currentStatus()` — which this module CONSUMES as a
 * gate but must never compute, because a second opinion about whether the
 * session is idle is exactly the class of bug the SEND-OVERLAP work removed.
 *
 * ★ This was NOT a pure move. The methods are stateful and were rewritten to
 * read host-owned values (`adapter`, `spec`, `opts`, `readySeenOnce`,
 * `lastPtyDataAt`, `currentStateId`, `specTag()`, `currentStatus()`) through
 * `this.host` instead of `this`. Behaviour is unchanged — no gate was widened,
 * no timing constant altered, no ordering rearranged — and the guards that pin
 * this behaviour live in
 * test/providers/spec/driver-send-overlap-gate.test.ts,
 * test/providers/spec/driver-win32-submit.test.ts and
 * test/commands/send-now-agent-queue-split-write.test.ts.
 *
 * ── What is deliberately NOT here ─────────────────────────────────────────
 * `snapshotWithScrollback()` stayed on FsmDriver: it is a bare adapter
 * passthrough with no send state, and moving it would have made the host
 * interface wider for nothing.
 */
'use strict';

import { LOG } from '../../logging/logger.js';
import { type CliSpecV4, type FsmStatus } from './fsm-types.js';
import type { TerminalAdapter } from './adapter.js';
import { evaluateConditionPreview } from './fsm-evaluator.js';
import { stripAnsi, stripToolAndCodeLines } from './provider-failure-classifier.js';
import {
    WIN32_PTY_WRITE_CHUNK_CHARS,
    WIN32_PTY_WRITE_CHUNK_GAP_MS,
} from '../../cli-adapters/pty-write-chunking.js';
import {
    BRACKETED_PASTE_OPEN,
    BRACKETED_PASTE_CLOSE,
    WIN32_BRACKETED_PASTE_OPEN,
    WIN32_BRACKETED_PASTE_CLOSE,
    WIN32_SOFT_NEWLINE,
    chunkPreservingSurrogates,
    normalizeForEcho,
    resolveSubmitDelayMs,
    resolveWin32SubmitMode,
    shouldUseVerifiedSubmit,
    MID_GENERATION_SUBMIT_MIN_GAP_MS,
    type QueuedWriteOutcome,
} from './submit-policy.js';
import { chunkWin32InputMode } from './win32-input-mode.js';
import {
    SEND_IN_FLIGHT_MAX_MS,
    WIN32_SUBMIT_RESEND_GAP_MS,
    WIN32_SUBMIT_SETTLE_MS,
    WIN32_SUBMIT_SETTLE_POLL_MS,
    WIN32_ECHO_PROBE_CHARS,
    WIN32_ECHO_MAX_WAIT_MS,
    resolveMaxSubmitResends,
    resolveResendBackoffMs,
} from './submit-policy.js';

/** QUEUE-WEDGE: margin past SEND_IN_FLIGHT_MAX_MS before the latch watchdog
 *  drains, so the latch's own `>` expiry test has certainly passed. */
const LATCH_WATCHDOG_SLACK_MS = 50;
/** QUEUE-WEDGE: gap between giving up on an unconfirmed submit and writing the
 *  next queued body — one resend gap, so the last submit key has landed. */
const UNCONFIRMED_SUBMIT_DRAIN_DELAY_MS = 350;

/** A CLI's collapsed-paste chip in the composer (Claude Code / Codex). */
export const PASTE_PLACEHOLDER_RE = /\[Pasted\s*(?:text|Content)[^\]\n]*\]/i;
import { readComposer } from './composer-evidence.js';
import type { SendDisposition } from './submit-policy.js';
import type { DispatchAcknowledgementWatermark } from '../../boot/stages/mesh-runtime.js';
import { SubmitVerdictMachine, UNCONFIRMED_VERDICT_GAP_MS, PASTE_GATE_MAX_WAIT_MS, type ConsumptionProbe, type CurrentSend, type SubmitState, type SubmitVerdictObserver } from './submit-verdict.js';
export type { SubmitState, SubmitVerdict, SubmitVerdictInfo, SubmitVerdictObserver } from './submit-verdict.js';

// ── send_message serialization (SEND-OVERLAP) ────────────────────────────────
//
// Moved here with the code it describes when this engine was extracted from
// fsm-driver.ts; it is the reason every gate below exists.
//
// Live defect (2026-08-10, antigravity/darwin): one coordinator-side enqueue of a
// ~1.5KB task arrived in the worker transcript as TWO user bubbles 8.5s apart —
// the second one CORRUPTED, missing ~90 chars out of its MIDDLE while head and
// tail survived. That signature is an interleave, not an overflow: a second body
// was written into the composer while the first turn was still being consumed, so
// the two writes braided.
//
// Root cause: handleSendMessage gated only on `readySeenOnce`, a ONE-SHOT latch.
// Once the machine had ever been ready, EVERY later send went straight to the PTY
// without consulting the current FSM state — so a resend landing mid-turn was
// written on top of a `generating` turn. (The redelivery itself is now absorbed
// upstream by `messageId` — sessions/session-input-service.ts — the one dedupe
// that replaced the 1.2 s / 60 s content windows this note used to describe.)
//
// The fix is state-gated serialization, mirroring what the legacy
// provider-cli-adapter already does with pendingOutboundQueue + ptyWriteChain:
// a send that arrives while the machine is busy/approval, or while a previous
// send is still in flight, is QUEUED (never written concurrently) and drained
// when the machine returns to idle.

/**
 * The slice of FsmDriver this engine reads.
 *
 * Deliberately minimal and READ-ONLY apart from the adapter writes: every field
 * here is owned and maintained by the driver, and widening it is how an
 * extracted module quietly grows back into the class it came from. If the
 * engine ever needs to CHANGE driver state, that is a signal the seam is in the
 * wrong place — not a reason to add a setter.
 */
export interface DriverHost {
    /** The PTY/terminal the body is ultimately written to. */
    readonly adapter: TerminalAdapter;
    /** Resolved spec — `send_message` (submit key, delays) is what matters here. */
    readonly spec: CliSpecV4;
    /** Driver options; only `manifestSendDelayMs` is consulted. */
    readonly opts: { manifestSendDelayMs?: number };
    /** True once the machine has reached a ready state at least once. The
     *  first-send gate; never write a body before it. */
    readonly readySeenOnce: boolean;
    /** Wall clock of the last PTY output chunk, for the win32 settle-gate. */
    readonly lastPtyDataAt: number;
    /** Current FSM node id — used only for log context. */
    readonly currentStateId: string;
    /** Log tag identifying the spec/session. */
    specTag(): string;
    /**
     * ★ The authority on whether the session is idle / generating / at an
     * approval modal / blocked on an external human action. The engine GATES on
     * this and must never compute its own answer: two opinions about the same
     * terminal is the SEND-OVERLAP defect.
     *
     * `waiting_external` (APPROVAL-WAIT-BLINDSPOT) needs no new branch here and
     * deliberately gets none: every gate below is written as an EXPLICIT test
     * for 'idle' (may send) or 'generating' (may interrupt), so an unrecognized
     * status refuses both — which is the correct answer for a session parked at
     * a browser-login screen. Writing a prompt there would type into an auth
     * flow, and there is no turn to interrupt. The refusal even reports itself
     * accurately, since blockedReason interpolates the status verbatim
     * ("machine is waiting_external").
     */
    currentStatus(): FsmStatus;
    /** Optional hook invoked when the pre-send screen guard detects an anchored
     *  sign-in screen on a session the FSM still considers idle. */
    onPreSendAuthRequired?(): void;
}

/**
 * PRE-SEND SCREEN GUARD: evaluates the provider spec's own `to: 'signing_in'`
 * transition conditions against the live viewport (ignoring the `from` state
 * restriction) through the shared FSM condition evaluator so the pre-send guard
 * and the FSM share a single source of truth. Both the raw ANSI-stripped
 * viewport and the tool/code/fence/diff-stripped viewport must match so quoted
 * login text in tool output or code blocks cannot block a send.
 */
export function isAnchoredSignInViewport(viewport: string, spec?: CliSpecV4): boolean {
    if (!viewport || !spec?.transitions) return false;
    // TerminalAdapter.snapshot() returns the full fixed-height PTY grid padded
    // with trailing blank rows; trim them so from_bottom sections (status_tail,
    // footer, viewport) anchor to the last visible content line just as
    // FsmDriver.reevaluate's trimBlankEnds view does.
    const stripped = stripAnsi(viewport)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/(?:\n[ \t]*)+$/, '');
    if (!stripped.trim()) return false;
    const cleaned = stripToolAndCodeLines(stripped);
    if (!cleaned.trim()) return false;

    // Evaluate the provider spec's `to: 'signing_in'` transitions on both the
    // raw ANSI-stripped viewport and the tool/code/fence/diff-stripped
    // viewport. Each spec's `signing_in` transition carries explicit vetoes for
    // settled idle composers, live busy spinners/footers, and active bottom
    // modals; if `signing_in` still matches, fail safe by blocking the send.
    for (const t of spec.transitions) {
        if (t.to !== 'signing_in' || !t.when) continue;
        if (
            evaluateConditionPreview(t.when, spec.sections, stripped).result
            && evaluateConditionPreview(t.when, spec.sections, cleaned).result
        ) {
            return true;
        }
    }
    return false;
}

const CREDENTIAL_PROMPT_LINE_RE = /(?:^|\n)[ \t]*(?:[│┃|›❯>][ \t]*)?(?:Paste (?:or type )?your [^\n]*API key\b|Enter (?:your )?(?:[A-Za-z0-9_-]+ )?API key\b|Paste or type your API key below\b|Your key will be saved to [^\n]*config\.toml|If you aren't automatically redirected,\s*paste the authorization code below:|Enter (?:the )?(?:device|verification|authorization) code\b|Verification code:\s+[A-Z0-9-]+|Preparing device code login\b)/gi;

const POST_CREDENTIAL_ACTIVE_UI_RE = /(?:^|\n)[ \t]*(?:[│┃|❯›>▶●•][ \t]*)?(?:1[.)][ \t]+(?!Sign in\b|Log in\b|Authorize\b|Enter API key\b|Paste API key\b|Provide your own API key\b|Use Gemini API key\b)\S|1[ \t]*\([●○]\)[ \t]+(?!Sign in\b|Paste your\b)\S)|(?:\? for shortcuts|Shift\+Tab:\s*mode|Ctrl\+x:\s*shortcuts|│[ \t]*>[ \t]*│)/i;

/**
 * DEFENCE IN DEPTH: detects a live credential or device-code input prompt at
 * the bottom of the viewport (with no active approval modal, ready composer,
 * or busy spinner below it), independent of FSM state transitions.
 */
export function hasCredentialInputPromptInViewport(viewport: string): boolean {
    if (!viewport) return false;
    const stripped = stripAnsi(viewport)
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/(?:\n[ \t]*)+$/, '');
    if (!stripped.trim()) return false;
    const cleaned = stripToolAndCodeLines(stripped);
    if (!cleaned.trim()) return false;

    for (const candidate of [stripped, cleaned]) {
        CREDENTIAL_PROMPT_LINE_RE.lastIndex = 0;
        let lastMatch: RegExpExecArray | null = null;
        let m: RegExpExecArray | null;
        while ((m = CREDENTIAL_PROMPT_LINE_RE.exec(candidate)) !== null) {
            lastMatch = m;
        }
        if (!lastMatch) return false;
        const tailAfterPrompt = candidate.slice(lastMatch.index + lastMatch[0].length);
        const nonEmptyTailLines = tailAfterPrompt.split('\n').filter(l => l.trim().length > 0);
        if (nonEmptyTailLines.length > 12) return false;
        if (POST_CREDENTIAL_ACTIVE_UI_RE.test(tailAfterPrompt)) return false;
    }
    return true;
}

/**
 * True when the live viewport is an anchored sign-in screen OR displays a
 * bottom-most credential/device-code input prompt. Used by auto-approve and
 * modal-press paths as defence-in-depth so no keystroke can be sent into an
 * API-key or device-code field even if a caller presents a synthetic approval.
 */
export function isSignInOrCredentialViewport(viewport: string, spec?: CliSpecV4): boolean {
    if (!viewport) return false;
    if (hasCredentialInputPromptInViewport(viewport)) return true;
    if (spec && isAnchoredSignInViewport(viewport, spec)) return true;
    return false;
}

/**
 * A body parked in the FIFO, keyed by the `OutboundMessage.messageId` it was
 * submitted under (wiring-unification D2). `text` is the BUILT body the driver
 * will write (for an image send: "<materialized path>\n<text>"), and
 * `bracketedPaste` rides along so a queued image prompt keeps its paste-wrapped
 * delivery when drained later.
 *
 * ★ The id is the ONLY identity. Before D2 the FIFO was keyed by text plus a
 * second `claimKey` (the raw dashboard text an image prompt was built from),
 * because every out-of-band caller — send-now, cancel, interrupt — only knew
 * the text the owner typed; a structured body whose claim could not match
 * produced one press → two agent turns (observed live 2026-09-23). Claims are
 * now exact `messageId` lookups, so no caller recovers identity from content.
 * A send that arrives WITHOUT an id (a provider script's `send_message`, a dev
 * tool) is parked under a driver-minted `anon:<n>` id nothing outside can
 * claim — exactly the old behaviour for an unclaimable body.
 */
export interface QueuedSendEntry { messageId: string; text: string; bracketedPaste?: boolean; }
/** A claimed entry plus where it sat, so a refused out-of-band write can put it back in place. */
export interface ClaimedQueuedSend { entry: QueuedSendEntry; index: number; }
type WriteAttempt = { messageId: string; bodyWrites: Array<Promise<boolean>>; bodyFinished: boolean; nativeWrite?: { writeCount: number; provenance: string | null; foreignInputEpoch: number }; observer?: SendWriteObserver };
export interface ConfirmedTurnSubmit { submittedAt: number; isCurrent(): boolean; }
export type SendWriteObserver = (state: 'started' | 'submitted' | 'uncertain', submit?: ConfirmedTurnSubmit) => void;

export class SendSubmitEngine {
    private writeAttempt: WriteAttempt | undefined;
    private foreignInputEpoch = 0;
    private readonly writeObservers = new Map<string, SendWriteObserver>();
    observeSendWrite(messageId: string, observer: SendWriteObserver): void { this.writeObservers.set(messageId, observer); }
    private notifyWrite(attempt: WriteAttempt, state: 'started' | 'submitted' | 'uncertain', submit?: ConfirmedTurnSubmit): void {
        attempt.observer?.(state, submit);
        if (state === 'submitted' && this.writeObservers.get(attempt.messageId) === attempt.observer) this.writeObservers.delete(attempt.messageId);
    }
    /** A recovery write: only if the session host's input stream is still the
     *  one captured at this call (review R9-1/R9-2). False = refused, or no host guard. */
    private writeKeysGuarded(text: string): Promise<boolean> {
        const write = this.host.adapter.writeIfInputUnchanged;
        if (typeof write !== 'function') return Promise.resolve(false);
        let result: Promise<boolean>;
        try { result = Promise.resolve(write.call(this.host.adapter, text)).then((ok) => ok === true, () => false); }
        catch { return Promise.resolve(false); }
        this.verdicts.noteOwnWrite();
        return result;
    }

    private writeKeys(text: string, submit = false, attempt: WriteAttempt | null | undefined = this.writeAttempt): void {
        const adapter = this.host.adapter;
        const nativeWrite = attempt?.nativeWrite;
        if (attempt && nativeWrite && nativeWrite.writeCount !== adapter.getWriteCount?.()) attempt.nativeWrite = undefined;
        const submittedAt = Date.now();
        let result: ReturnType<TerminalAdapter['send_keys']>;
        try { result = this.host.adapter.send_keys(text); }
        catch (error) {
            if (attempt) this.notifyWrite(attempt, 'uncertain');
            throw error;
        }
        this.verdicts.noteOwnWrite();
        if (!attempt) return;
        if (attempt.nativeWrite) {
            if (adapter.getWriteCount() === attempt.nativeWrite.writeCount + 1) attempt.nativeWrite.writeCount++;
            else attempt.nativeWrite = undefined;
        }
        // Promise<void> is the session-host send_input acknowledgment. Plain
        // void is an unacknowledged direct write and never becomes proof.
        const confirmed = result && typeof (result as Promise<unknown>).then === 'function'
            ? Promise.resolve(result).then(value => value !== false, () => false)
            : Promise.resolve(result === true);
        if (!submit) attempt.bodyWrites.push(confirmed);
        if (submit && !attempt.bodyFinished) {
            this.notifyWrite(attempt, 'uncertain');
            return;
        }
        if (submit) {
            const write = attempt.nativeWrite;
            const submittedWriteCount = write?.writeCount;
            const proof = write && write.provenance !== null ? {
                submittedAt,
                isCurrent: () => this.writeAttempt === attempt && this.foreignInputEpoch === write.foreignInputEpoch
                    && adapter.getWriteCount() === submittedWriteCount && adapter.inputProvenanceKey() === write.provenance,
            } : undefined;
            void Promise.all([...attempt.bodyWrites, confirmed]).then(writes => {
                if (writes.every(Boolean)) this.notifyWrite(attempt, 'submitted', proof);
                else this.notifyWrite(attempt, 'uncertain');
                // An unconfirmed body cannot be proven by another CR. A failed
                // CR with a confirmed body may still get a later submit ACK.
                if ((writes.slice(0, -1).some(written => !written) || this.win32SubmitTimer === null) && this.writeObservers.get(attempt.messageId) === attempt.observer) this.writeObservers.delete(attempt.messageId);
            });
        }
    }

    /** Queued send bodies — see QueuedSendEntry. */
    private pendingSends: QueuedSendEntry[] = [];
    /** True while a send is written but the FSM has not yet left idle, i.e. the
     *  composer is mid-submit. Blocks a second send from overwriting the first
     *  before the CLI has consumed it (see handleSendMessage). */
    private sendInFlight = false;
    /** Wall-clock (ms) the in-flight send was written. Bounds sendInFlight so a
     *  send the CLI never visibly consumed cannot wedge the queue forever. */
    private sendInFlightAt = 0;
    /** SEND-NOW-WRONG-ITEM: wall clock until which the autonomous FIFO drain is
     *  suspended, or 0 when it is free to run. See reserveDrain(). */
    private drainReservedUntil = 0;
    /** Counter for driver-minted ids of sends that arrived without one. */
    private anonymousSendCounter = 0;
    /** Pending queued-send drain timer, tracked so shutdown() can cancel it and
     *  a torn-down driver never writes a queued body into a dead PTY. */
    private pendingSendDrainTimer: ReturnType<typeof setTimeout> | null = null;
    /** QUEUE-WEDGE: wakes the drain when the in-flight latch is due to release.
     *  See armLatchWatchdog(). Deliberately NOT part of hasInFlightSubmit():
     *  nothing of this timer's is in the composer. */
    private latchWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
    /** SUBMIT-SILENT-FAILURE latch — see lastSubmitUnconfirmed(). */
    private submitUnconfirmed = false;
    /** Most recent win32 body write, for the submit settle-gate. */
    private lastWin32WriteAt = 0;
    private win32SubmitTimer: ReturnType<typeof setTimeout> | null = null;
    private win32WriteTimer: ReturnType<typeof setTimeout> | null = null;
    private plainSubmitTimer: ReturnType<typeof setTimeout> | null = null;
    private plainSubmitAttempt: WriteAttempt | null | undefined = null;

    /** SUBMIT-UNCONFIRMED-RECLAIM ①: the verdict on an opted-in (mesh) send — see submit-verdict.ts. */
    private readonly verdicts: SubmitVerdictMachine;

    constructor(private readonly host: DriverHost) {
        this.verdicts = new SubmitVerdictMachine({
            specTag: () => host.specTag(),
            currentStatus: () => host.currentStatus(),
            submitKey: () => host.spec.send_message?.submit_key ?? '\r',
            adapter: host.adapter,
            drawnComposer: () => host.spec.send_message?.drawn_cursor_composer,
            writeOwnKeysGuarded: (keys) => {
                const written = this.host.adapter.writeIfInputUnchanged(keys);
                this.verdicts.noteOwnWrite();
                return written;
            },
            rewrite: (send) => {
                // The re-paste carries no write receipt: its first write was acknowledged.
                // Its body and its submit key are guarded writes (review R9-2): a human
                // draft that landed after the clear must not become 'X[paste]' plus a CR.
                this.writeAttempt = undefined;
                this.sendInFlight = true;
                this.sendInFlightAt = Date.now();
                this.actuallySendMessage(send.text, send.bracketedPaste, { guardedRecovery: true });
            },
            slotTaken: () => this.sendInFlight,
            releaseSlot: () => { this.sendInFlight = false; this.armLatchWatchdog(UNCONFIRMED_SUBMIT_DRAIN_DELAY_MS); },
        });
    }

    /** SUBMIT-UNCONFIRMED-RECLAIM: observe (and opt into) the verdict on the NEXT write under `messageId`. */
    observeSubmitUnconfirmed(messageId: string, observer: SubmitVerdictObserver, confirmConsumption?: ConsumptionProbe): void { this.verdicts.observe(messageId, observer, confirmConsumption); }
    /** SUBMIT-UNCONFIRMED-RECLAIM: see SubmitState. */
    submitState(messageId: string): SubmitState { return this.verdicts.submitState(messageId, this.sendInFlight || this.hasInFlightSubmit()); }
    /** DISPATCH-ACK PRODUCER: see dispatch-acceptance-log.ts. */
    dispatchAcknowledgement(messageId: string, nonce?: number): DispatchAcknowledgementWatermark | null { return this.verdicts.dispatchAcknowledgement(messageId, nonce); }
    /** Any input into this PTY that is not the engine's own revokes composer ownership. */
    noteForeignInput(): void {
        this.foreignInputEpoch++;
        this.verdicts.noteForeignInput();
    }

    /** Number of bodies still parked, for shutdown logging. */
    get queueDepth(): number { return this.pendingSends.length; }

    /** Byte lengths of the parked bodies, for the shutdown discard log. */
    queuedLengths(): number[] { return this.pendingSends.map(s => s.text.length); }

    /** Drop every parked body. Called only from FsmDriver.shutdown(), which logs
     *  the discard loudly first — these bodies were never written. */
    discardQueued(): void { this.pendingSends.length = 0; }

    /** Cancel every armed write/submit timer. Called from FsmDriver.shutdown()
     *  so a torn-down driver never fires a CR into a dead PTY. */
    cancelTimers(): void {
        this.writeObservers.clear();
        this.verdicts.cancel();
        this.writeAttempt = undefined;
        this.plainSubmitAttempt = null;
        if (this.win32SubmitTimer) { clearTimeout(this.win32SubmitTimer); this.win32SubmitTimer = null; }
        if (this.win32WriteTimer) { clearTimeout(this.win32WriteTimer); this.win32WriteTimer = null; }
        if (this.plainSubmitTimer) { clearTimeout(this.plainSubmitTimer); this.plainSubmitTimer = null; }
        if (this.pendingSendDrainTimer) { clearTimeout(this.pendingSendDrainTimer); this.pendingSendDrainTimer = null; }
        if (this.latchWatchdogTimer) { clearTimeout(this.latchWatchdogTimer); this.latchWatchdogTimer = null; }
    }

    /** SEND-NOW-AGENT-QUEUE: see ISpecDriver.sendMessageDuringGeneration. */
    sendMessageDuringGeneration(text: string, bracketedPaste?: boolean, messageId?: string): QueuedWriteOutcome {
        // ★ win32 first, before any state is read, so the refused platform can
        // never reach a write regardless of what the FSM believes. The delayed
        // lone CR that makes this work on POSIX is the same shape ConPTY absorbs
        // as a literal newline (see writeWin32Body / scheduleVerifiedSubmit), and
        // no win32 machine was available to re-measure it.
        if (process.platform === 'win32') {
            LOG.info('FsmDriver', `[${this.host.specTag()}] mid-generation send refused — win32 split write unverified`);
            return { accepted: false, reason: 'platform_unsupported' };
        }
        if (!this.host.readySeenOnce) return { accepted: false, reason: 'not_ready' };
        // Only a GENERATING session belongs here. At idle the ordinary path is
        // strictly better (a real turn, answered now), and an approval modal is
        // not a composer at all — writing a prompt into it would answer the modal
        // with garbage. `currentStatus()` returns 'approval' for a parked session,
        // so both non-generating cases are refused by this one check.
        if (this.host.currentStatus() !== 'generating') return { accepted: false, reason: 'not_generating' };
        // SEND-OVERLAP still applies. The gate this method bypasses is the IDLE
        // requirement, not the in-flight latch: a body written on top of another
        // body's unconsumed composer line braids the two, which is the same
        // defect whether or not the agent is generating.
        if (this.isSendInFlight()) return { accepted: false, reason: 'send_in_flight' };

        LOG.info(
            'FsmDriver',
            `[${this.host.specTag()}] mid-generation split write — agent input queue (len=${text.length})`,
        );
        // ★ The in-flight latch is NOT taken. `sendInFlight` means "the composer holds a body whose submit the
        // FSM has not yet confirmed by LEAVING idle" — and this session is not at
        // idle and will not become idle on account of this write. Taking the latch
        // would therefore hold it until its SEND_IN_FLIGHT_MAX_MS self-expiry and
        // stall the ordinary FIFO drain for that whole window, blocking the very
        // queue the owner is trying to get ahead of. drainPendingSends' own
        // `status !== 'idle'` gate already prevents a concurrent write here.
        const attempt: WriteAttempt | undefined = messageId
            ? { messageId, bodyWrites: [], bodyFinished: false, observer: this.writeObservers.get(messageId) }
            : undefined;
        if (attempt) this.notifyWrite(attempt, 'started');
        this.actuallySendMessage(text, bracketedPaste, { midGeneration: true, attempt });
        return { accepted: true };
    }

    /** SEND-NOW-WRONG-ITEM: see ISpecDriver.reserveDrain. */
    reserveDrain(ttlMs: number): void {
        this.drainReservedUntil = Date.now() + Math.max(0, ttlMs);
        LOG.info(
            'FsmDriver',
            `[${this.host.specTag()}] FIFO drain reserved for ${ttlMs}ms (queued=${this.pendingSends.length})`,
        );
    }

    /** SEND-NOW-WRONG-ITEM: see ISpecDriver.releaseDrain. */
    releaseDrain(): void {
        if (this.drainReservedUntil === 0) return;
        this.drainReservedUntil = 0;
        // The reservation was held across a busy→idle transition, so the frame
        // that would normally have drained is already gone. Drain now rather
        // than waiting for a PTY frame a quiet CLI may never produce — the same
        // hazard drainPendingSends' own call sites document.
        this.drainPendingSends();
    }

    /** True while an out-of-band caller still owns the next write. The TTL is a
     *  self-heal: a caller that dies mid-sequence must not wedge the queue. */
    private isDrainReserved(): boolean {
        if (this.drainReservedUntil === 0) return false;
        if (Date.now() >= this.drainReservedUntil) {
            LOG.warn('FsmDriver', `[${this.host.specTag()}] drain reservation expired — releasing`);
            this.drainReservedUntil = 0;
            return false;
        }
        return true;
    }

    /** True while a body submitted under `messageId` is still parked in the FIFO. */
    hasQueuedSend(messageId: string): boolean {
        return this.pendingSends.some(s => s.messageId === messageId);
    }

    /** The parked ids, oldest first — the FIFO order the idle drain will follow. */
    queuedMessageIds(): string[] {
        return this.pendingSends.map(s => s.messageId);
    }

    /**
     * SEND-NOW-DOUBLE-SEND: take the body parked under `messageId` out of the
     * FIFO so the out-of-band caller (send-now, interrupt, cancel) becomes its
     * ONLY delivery route, and return it — the claimer writes the entry's own
     * built body, so an attachment reference survives. `null` when nothing is
     * parked under that id (never parked, or already drained).
     */
    claimQueuedSend(messageId: string): ClaimedQueuedSend | null {
        const index = this.pendingSends.findIndex(s => s.messageId === messageId);
        if (index < 0) return null;
        const [entry] = this.pendingSends.splice(index, 1);
        LOG.info(
            'FsmDriver',
            `[${this.host.specTag()}] claimed queued send ${messageId} for out-of-band delivery `
            + `(len=${entry.text.length}, position=${index + 1}, remaining=${this.pendingSends.length})`,
        );
        return { entry, index };
    }

    /**
     * Put a claimed entry back where it was, after an out-of-band write was
     * refused and nothing was written. Then drain: the refusal is often "the
     * session is no longer generating", i.e. it is idle NOW and the frame that
     * would have drained the FIFO has already passed.
     */
    restoreQueuedSend(claimed: ClaimedQueuedSend): void {
        if (this.hasQueuedSend(claimed.entry.messageId)) return;
        const index = Math.max(0, Math.min(claimed.index, this.pendingSends.length));
        this.pendingSends.splice(index, 0, claimed.entry);
        LOG.info(
            'FsmDriver',
            `[${this.host.specTag()}] restored queued send ${claimed.entry.messageId} at position ${index + 1} (queued=${this.pendingSends.length})`,
        );
        this.drainPendingSends();
    }

    /**
     * SEND-OVERLAP gate. A send may only go straight to the PTY when the machine
     * is genuinely able to accept one: it has been ready at least once, it is
     * sitting at an idle prompt right now, and no earlier send is still in flight.
     * Anything else is queued and drained by drainPendingSends() when the machine
     * next returns to idle.
     *
     * Before the fix this consulted ONLY `readySeenOnce` — a one-shot latch — so
     * every send after the first ignored the live FSM state and could be written
     * on top of a still-generating turn, braiding the two bodies in the composer
     * (see the SEND-OVERLAP note above the constants).
     */
    handleSendMessage(text: string, bracketedPaste?: boolean, messageId?: string): SendDisposition {
        // Redelivery of the SAME message is absorbed upstream by its messageId
        // (sessions/session-input-service.ts) — this gate decides only WHEN the
        // body may be written, never WHETHER it is a duplicate.
        const ready = this.canSendNow();
        if (ready && this.beginSend(text, bracketedPaste, messageId)) return { status: 'delivered' };
        const id = messageId || `anon:${++this.anonymousSendCounter}`;
        this.pendingSends.push({ messageId: id, text, bracketedPaste });
        const reason = ready ? 'write-start observer unavailable' : this.sendBlockedReason();
        if (ready) this.drainPendingSends();
        LOG.info(
            'FsmDriver',
            `[${this.host.specTag()}] send queued — ${reason} (len=${text.length}, queued=${this.pendingSends.length})`,
        );
        return { status: 'queued', queueDepth: this.pendingSends.length, reason };
    }

    /** True when the most recent canSendNow() check blocked on an anchored
     *  sign-in viewport while the FSM still reported idle. */
    private lastPreSendAuthBlocked = false;

    private isPreSendAuthRequired(): boolean {
        let viewport = '';
        try {
            viewport = this.host.adapter?.snapshot?.() ?? '';
        } catch {
            viewport = '';
        }
        if (isAnchoredSignInViewport(viewport, this.host.spec)) {
            this.lastPreSendAuthBlocked = true;
            this.host.onPreSendAuthRequired?.();
            return true;
        }
        this.lastPreSendAuthBlocked = false;
        return false;
    }

    /** True when a send can be written to the PTY right now. */
    private canSendNow(): boolean {
        this.lastPreSendAuthBlocked = false;
        if (!this.host.readySeenOnce) return false;
        if (this.isSendInFlight()) return false;
        if (this.host.currentStateId === 'signing_in' && this.isPreSendAuthRequired()) return false;
        if (this.host.currentStatus() !== 'idle') return false;
        if (this.isPreSendAuthRequired()) return false;
        return true;
    }

    /** Human-readable reason a send was queued — logged, never used for control flow. */
    private sendBlockedReason(): string {
        if (!this.host.readySeenOnce) return 'machine not ready yet';
        const held = this.verdicts.holdReason();
        if (held) return held;
        if (this.isSendInFlight()) return `previous send still in flight (${Date.now() - this.sendInFlightAt}ms)`;
        if (this.lastPreSendAuthBlocked) return 'auth_required';
        return `machine is ${this.host.currentStatus()}`;
    }

    /** In-flight latch with its self-expiry applied, so a send the CLI never
     *  visibly consumed cannot wedge the queue permanently. */
    private isSendInFlight(): boolean {
        if (!this.sendInFlight) return false;
        // A held mesh composer has no self-expiry (submit-verdict.ts quarantine).
        if (this.verdicts.holding()) return true;
        if (Date.now() - this.sendInFlightAt > SEND_IN_FLIGHT_MAX_MS) {
            LOG.warn('FsmDriver', `[${this.host.specTag()}] in-flight send latch expired after ${SEND_IN_FLIGHT_MAX_MS}ms — releasing`);
            this.sendInFlight = false;
            return false;
        }
        return true;
    }

    /** Mark a send as in flight and write it. */
    private beginSend(text: string, bracketedPaste?: boolean, messageId?: string): boolean {
        const observer = messageId ? this.writeObservers.get(messageId) : undefined;
        this.writeAttempt = messageId ? {
            messageId, bodyWrites: [], bodyFinished: false, observer,
            ...(observer ? { nativeWrite: {
                writeCount: this.host.adapter.getWriteCount?.() ?? -1,
                provenance: this.host.adapter.inputProvenanceKey?.() ?? null,
                foreignInputEpoch: this.foreignInputEpoch,
            } } : {}),
        } : undefined;
        try {
            if (this.writeAttempt) this.notifyWrite(this.writeAttempt, 'started');
        } catch (error) {
            this.writeAttempt = undefined;
            LOG.warn('FsmDriver', `[${this.host.specTag()}] native write start could not be recorded: ${(error as Error).message}`);
            return false;
        }
        this.sendInFlight = true;
        this.sendInFlightAt = Date.now();
        this.armLatchWatchdog(SEND_IN_FLIGHT_MAX_MS + LATCH_WATCHDOG_SLACK_MS);
        this.verdicts.begin(messageId, text, bracketedPaste);
        this.actuallySendMessage(text, bracketedPaste);
        return true;
    }

    /**
     * QUEUE-WEDGE (live 2026-10-10, claude-cli/win32). The in-flight latch
     * releases in two ways — the FSM leaves idle, or the latch outlives
     * SEND_IN_FLIGHT_MAX_MS — and both were only ever NOTICED inside
     * drainPendingSends(), which the driver calls from its evaluation loop, i.e.
     * on a PTY frame. A send the CLI never consumed produces no frame: the
     * terminal sits at a quiet prompt, so the expired latch was never observed
     * and every body queued behind it stayed parked for good ("ㅇㅇ", "ㅇㅇ?"
     * behind a submit that was typed into a startup dialog; the session read
     * idle, the dashboard showed nothing wrong, and only an unrelated keystroke
     * — a frame — finally drained them).
     *
     * So the engine wakes itself: one timer, re-armed per send, that runs the
     * same drain at the moment the latch is due. It decides nothing new — the
     * drain still gates on the driver's status and on the latch — it only
     * guarantees the gate is CONSULTED when there is no frame to do it.
     */
    private armLatchWatchdog(delayMs: number): void {
        if (this.latchWatchdogTimer) clearTimeout(this.latchWatchdogTimer);
        this.latchWatchdogTimer = setTimeout(() => {
            this.latchWatchdogTimer = null;
            this.drainPendingSends();
        }, Math.max(0, delayMs));
    }

    /**
     * Release the in-flight latch and write the next queued send, if the machine
     * can take one. Called from the FSM evaluation loop, so it runs on the same
     * frame the machine reaches idle — the queue never waits for an extra PTY
     * frame that a quiet CLI would never produce (the same hazard maybeMarkReady
     * documents for the very first message).
     */
    drainPendingSends(): void {
        if (!this.host.readySeenOnce) return;
        const status = this.host.currentStatus();
        // Leaving idle is the observable proof the CLI consumed the submit.
        if (this.sendInFlight && status !== 'idle') {
            this.sendInFlight = false;
            this.verdicts.releaseOnActivity();
            this.verdicts.noteConfirmed(this.verdicts.current);
        }
        if (status !== 'idle') return;
        // SEND-NOW-WRONG-ITEM: an interrupt caller owns the next write. Draining
        // here would hand the idle prompt to whatever else is queued and re-park
        // the body the owner actually pressed — see reserveDrain().
        if (this.isDrainReserved()) {
            LOG.info(
                'FsmDriver',
                `[${this.host.specTag()}] drain held — an out-of-band send owns the next write (queued=${this.pendingSends.length})`,
            );
            return;
        }
        if (this.isSendInFlight()) return;
        if (this.pendingSends.length === 0) return;
        if (this.isPreSendAuthRequired()) return;
        const next = this.pendingSends.shift()!;
        LOG.info('FsmDriver', `[${this.host.specTag()}] draining queued send (len=${next.text.length}, remaining=${this.pendingSends.length})`);
        // Small delay for parity with the ready-gate drain: it lets the prompt
        // frame settle before the body lands.
        if (this.pendingSendDrainTimer) clearTimeout(this.pendingSendDrainTimer);
        this.verdicts.reserve(next.messageId, next.text);
        this.pendingSendDrainTimer = setTimeout(() => {
            this.pendingSendDrainTimer = null;
            if (this.host.currentStatus() !== 'idle' || this.isPreSendAuthRequired()) {
                this.pendingSends.unshift(next);
                this.sendInFlight = false;
                if (this.latchWatchdogTimer) {
                    clearTimeout(this.latchWatchdogTimer);
                    this.latchWatchdogTimer = null;
                }
                return;
            }
            if (!this.beginSend(next.text, next.bracketedPaste, next.messageId)) {
                this.pendingSends.unshift(next);
                // Keep the watchdog armed to retry the write-start journal.
            }
        }, 50);
        // Hold the latch immediately so a second drain on the very next frame
        // cannot write a second body into the same composer line.
        this.sendInFlight = true;
        this.sendInFlightAt = Date.now();
        this.armLatchWatchdog(SEND_IN_FLIGHT_MAX_MS + LATCH_WATCHDOG_SLACK_MS);
    }

    /** SUBMIT-SILENT-FAILURE: true when the most recent send exhausted its submit
     *  resend budget without the agent ever leaving the composer. A caller seeing
     *  this should treat an apparent 'generating' status as untrustworthy. */
    lastSubmitUnconfirmed(): boolean {
        return this.submitUnconfirmed;
    }

    /** ENTER-LOSS layer ①: schedule the short-body / perChar submit key through a
     *  tracked timer so the shutdown drain gate can see it and shutdown() can
     *  cancel it instead of letting it fire into a killed PTY. */
    private schedulePlainSubmit(submitKey: string, delayMs: number, receiptAttempt: WriteAttempt | null | undefined = this.writeAttempt): void {
        const attempt = receiptAttempt;
        if (this.plainSubmitTimer) {
            clearTimeout(this.plainSubmitTimer);
            this.plainSubmitTimer = null;
            if (this.plainSubmitAttempt && this.plainSubmitAttempt !== attempt) {
                this.notifyWrite(this.plainSubmitAttempt, 'uncertain');
                if (this.writeObservers.get(this.plainSubmitAttempt.messageId) === this.plainSubmitAttempt.observer) {
                    this.writeObservers.delete(this.plainSubmitAttempt.messageId);
                }
            }
        }
        this.plainSubmitAttempt = attempt;
        this.plainSubmitTimer = setTimeout(() => {
            this.plainSubmitTimer = null;
            this.plainSubmitAttempt = null;
            this.writeKeys(submitKey, true, attempt);
        }, delayMs);
    }

    /** ENTER-LOSS layer ① — see ISpecDriver.hasInFlightSubmit. A submit is in
     *  flight while any of the body-write / CR-hold / CR-resend timers is armed:
     *  the body (or part of it) is in the composer and its submit key has not yet
     *  been confirmed. Deliberately does NOT include `pendingSends` (bodies never
     *  written yet — the composer holds nothing of theirs; they are discarded with
     *  their own loud log by shutdown()) nor `sendInFlight` alone (that latch stays
     *  set until the FSM *leaves* idle, i.e. after a successful CR — waiting on it
     *  would hold shutdown for a whole turn boundary, not a submit).
     *
     *  NOTIF-IMMEDIACY (Tier 2) coverage note: a MID-GENERATION split write is
     *  covered by this predicate WITHOUT a new timer field, because
     *  actuallySendMessage's midGeneration branch schedules its separated CR
     *  through `schedulePlainSubmit` — i.e. it arms `plainSubmitTimer`, which is
     *  already listed below. This matters: mesh completion notifications now take
     *  that path, and the composer-residue defect this gate exists for (oss
     *  7cd5b777) is exactly "daemon exits between the body write and its CR". The
     *  coupling is load-bearing, so if the mid-generation branch ever stops using
     *  schedulePlainSubmit it MUST add its timer here in the same change. */
    hasInFlightSubmit(): boolean {
        return this.win32SubmitTimer !== null
            || this.win32WriteTimer !== null
            || this.plainSubmitTimer !== null
            || this.pendingSendDrainTimer !== null
            || this.verdicts.stepping();
    }

    /** ENTER-LOSS layer ① — see ISpecDriver.whenSubmitDrained. Polling rather
     *  than callback-wiring: the four timers above re-arm each other across
     *  several phases (write → echo-gate → resend net) and a poll is the only
     *  join point that needs no knowledge of which phase is active. */
    whenSubmitDrained(timeoutMs: number): Promise<boolean> {
        if (!this.hasInFlightSubmit()) return Promise.resolve(true);
        const deadline = Date.now() + Math.max(0, timeoutMs);
        return new Promise((resolve) => {
            const poll = (): void => {
                if (!this.hasInFlightSubmit()) { resolve(true); return; }
                if (Date.now() >= deadline) { resolve(false); return; }
                setTimeout(poll, 100);
            };
            setTimeout(poll, 100);
        });
    }


    private actuallySendMessage(text: string, bracketedPaste?: boolean, opts?: { midGeneration?: boolean; attempt?: WriteAttempt; guardedRecovery?: boolean }): void {
        const attempt = opts?.midGeneration ? (opts.attempt ?? null) : this.writeAttempt;
        const sm = this.host.spec.send_message;
        this.submitUnconfirmed = false;
        const perChar = sm.delay_ms_per_char ?? 0;
        const beforeSubmit = resolveSubmitDelayMs(sm.delay_ms_before_submit, text, this.host.opts.manifestSendDelayMs);

        // POSIX-IMAGE-PASTE gate — see the long note at the wrapInPaste branch
        // below. Hoisted above the mid-generation early return because BOTH send
        // shapes need the same answer: an image body loses its attachments if it
        // reaches the CLI as literal text, and that is true whether the session
        // was idle or generating when the owner pressed send.
        const wrapInPaste = process.platform !== 'win32'
            && ((bracketedPaste === true && sm.posix_bracketed_paste_for_images === true)
                || sm.posix_bracketed_paste_text === true);

        // SUBMIT-UNCONFIRMED-RECLAIM (review R9-2): the one recovery re-paste.
        // Body and submit key both go through the host's input-unchanged write.
        // A refusal (human text landed) writes nothing further — no paste, no CR.
        if (opts?.guardedRecovery) {
            const body = wrapInPaste ? `${BRACKETED_PASTE_OPEN}${text}${BRACKETED_PASTE_CLOSE}` : text;
            const pasteGate = sm.posix_bracketed_paste_text === true && this.verdicts.isObserved(this.verdicts.current);
            void this.writeKeysGuarded(body).then((ok) => {
                if (!ok) { this.verdicts.abortRecovery('the session host refused the recovery re-paste because input changed'); return; }
                if (this.verdicts.current?.phase === 'done') return;
                this.markBodyWrite();
                this.scheduleVerifiedSubmit(sm.submit_key, beforeSubmit, text, { ...(pasteGate ? { pasteGate: true } : { skipEchoGate: true }), guarded: true });
            });
            return;
        }

        // SEND-NOW-AGENT-QUEUE: a mid-generation write takes the PLAIN split path
        // — body write, timed gap, submit key — and never the echo-verified one,
        // for two reasons that both come from the session being busy:
        //
        //  (a) The echo-gate releases its CR only once the screen has been QUIET
        //      for WIN32_SUBMIT_SETTLE_MS. A generating agent streams output
        //      continuously, so that condition is not merely slow to satisfy —
        //      it is structurally false for the whole turn. The CR would be held
        //      until the WIN32_ECHO_MAX_WAIT_MS (20s) blind-fire backstop, which
        //      for a "Send now" press is indistinguishable from the button doing
        //      nothing.
        //  (b) The verified-resend net re-fires the submit key while the FSM
        //      reads 'idle'. Here it never does, so the net cannot help anyway,
        //      and its SUBMIT-NOT-CONFIRMED error branch would be evaluated
        //      against a status that means something else entirely.
        //
        // The plain path is also exactly the shape that was measured to work:
        // send_keys(text), a >=SUBMIT_DELAY_FLOOR_MS gap, send_keys(submit_key).
        // perChar typing simulation is skipped — it would stretch the body write
        // across the very turn boundary we are racing.
        if (opts?.midGeneration) {
            // SEND-NOW-PASTE-LOSS (live 2026-09-23, darwin): this branch received
            // `bracketedPaste` and ignored it, writing an image body as literal
            // text so claude-cli never converted the paths into attachments — the
            // owner's picture arrived as a filename. The idle drain never had the
            // bug because it reaches the wrapInPaste branch below; only send-now
            // lost it. The body is therefore wrapped with the SAME gate and the
            // SAME markers as that branch — this is not a second paste concept.
            //
            // ★ The split structure is preserved exactly: the wrapping changes
            // only the BODY bytes, and the submit key remains its own later
            // write. The paste CLOSE marker is not a submit — the CR still is.
            const body = wrapInPaste ? `${BRACKETED_PASTE_OPEN}${text}${BRACKETED_PASTE_CLOSE}` : text;
            this.writeKeys(body, false, attempt);
            if (attempt) attempt.bodyFinished = true;
            // ★ The CR MUST be a separate, later write. An atomic `text + '\r'`
            // is the retired force-inject shape and is NOT consumed mid-turn
            // (see ISpecDriver.sendMessageDuringGeneration for the A/B).
            // schedulePlainSubmit is used unconditionally — never the
            // `beforeSubmit === 0` immediate branch below — so the gap always
            // exists even if a spec declares no delay.
            this.schedulePlainSubmit(sm.submit_key, Math.max(beforeSubmit, MID_GENERATION_SUBMIT_MIN_GAP_MS), attempt);
            return;
        }

        // POSIX-IMAGE-PASTE (multi-image attachment loss): a body carrying
        // materialized image paths is wrapped in a bracketed-paste region when the
        // spec opts in (send_message.posix_bracketed_paste_for_images). Live A/B
        // against claude-cli v2.1.220 (2026-08-26) showed the raw-write path loses
        // every image but the last: the CLI only converts image paths to real
        // attachments when a single input burst clears its ~800-char
        // heuristic-paste threshold, so a short body attaches NONE and a body split
        // across pipe chunks attaches only the burst's tail. The bracketed-paste
        // region routes the whole body through the CLI's real paste handler, which
        // attaches EVERY image path in it (verified: imagePasteIds [1, 2] on the
        // recorded user turn). The echo-gate is skipped for the wrapped body: the
        // composer renders paste chips ([Image #N]) instead of the literal text, so
        // the raw body can never echo and the gate would stall to its blind-fire
        // backstop. The verified-resend net still runs, covering a CR that lands
        // while the CLI's async image ingestion is still in flight.
        //
        // (The `wrapInPaste` gate itself is computed at the top of this method so
        // the mid-generation branch above can consult the same answer.)
        if (wrapInPaste) {
            this.writeKeys(`${BRACKETED_PASTE_OPEN}${text}${BRACKETED_PASTE_CLOSE}`, false, attempt);
            if (attempt) attempt.bodyFinished = true;
            this.markBodyWrite();
            // SUBMIT-UNCONFIRMED-RECLAIM: an opted-in mesh dispatch of a text
            // paste waits for its own chip on the input row (submit-verdict.ts)
            // — the rendered body is its proof later. Every other send keeps
            // the ungated first CR.
            const pasteGate = sm.posix_bracketed_paste_text === true && this.verdicts.isObserved(this.verdicts.current);
            this.scheduleVerifiedSubmit(sm.submit_key, beforeSubmit, text, pasteGate ? { pasteGate: true } : { skipEchoGate: true });
            return;
        }

        // win32 ConPTY submit: the text and the submit key (CR) must NOT be
        // combined into one PTY write — Ink-based TUIs (claude-cli) treat a
        // single write that carries text + a trailing CR as a bracketed/multi-line
        // paste and absorb the CR as a literal newline. So we write the text on
        // its own, then resend the submit key on a fixed cadence, VERIFYING after
        // each that the agent actually left the idle composer (status flipped away
        // from 'idle'). This handles the nondeterministic multiline
        // paste-accumulation window where a variable number of CRs is needed; a
        // fixed double-CR fails for multiline (see WIN32_SUBMIT_* above). perChar
        // typing simulation is skipped on win32; correctness of submission wins
        // over the typing visual there.
        if (process.platform === 'win32') {
            this.writeWin32Body(text);
            this.scheduleVerifiedSubmit(sm.submit_key, beforeSubmit, text);
            return;
        }

        // POSIX-ENTER-DROP: a large body takes the same echo-verified submit the
        // win32 path uses. The body itself is written exactly as before (one write,
        // no bracketed paste — POSIX composers do not need it and wrapping would be
        // an unvalidated behaviour change); only the CR is now effect-verified
        // instead of blind-timed. Short bodies keep the original immediate path.
        if (perChar === 0 && shouldUseVerifiedSubmit(text)) {
            this.writeKeys(text, false, attempt);
            if (attempt) attempt.bodyFinished = true;
            this.markBodyWrite();
            this.scheduleVerifiedSubmit(sm.submit_key, beforeSubmit, text);
            return;
        }

        if (perChar === 0) {
            this.writeKeys(text, false, attempt);
            if (attempt) attempt.bodyFinished = true;
            if (beforeSubmit > 0) this.schedulePlainSubmit(sm.submit_key, beforeSubmit);
            else this.writeKeys(sm.submit_key, true, attempt);
            return;
        }
        let i = 0;
        const iv = setInterval(() => {
            if (i >= text.length) {
                clearInterval(iv);
                if (attempt) attempt.bodyFinished = true;
                this.schedulePlainSubmit(sm.submit_key, beforeSubmit, attempt);
                return;
            }
            this.writeKeys(text[i], false, attempt);
            i += 1;
        }, perChar);
    }


    /** Record a win32 body write so the settle-gate counts it as input activity
     *  even before the echo arrives. */
    private markBodyWrite(): void {
        this.lastWin32WriteAt = Date.now();
    }

    /** Most recent win32 input activity — a write we issued OR a PTY output chunk
     *  (echo). The submit settle-gate waits for this to go quiet. */
    private lastWin32InputActivityAt(): number {
        return Math.max(this.host.lastPtyDataAt, this.lastWin32WriteAt);
    }

    /**
     * Write the message body to the PTY for win32, paced into bounded chunks. A
     * single unbounded ConPTY write can overflow the input pipe and drop leading
     * bytes; splitting it with a short inter-chunk gap keeps the console input
     * buffer from overflowing. Small bodies still go out in a single write. Each
     * write advances lastWin32WriteAt so the submit settle-gate keeps waiting until
     * the final segment is out and echoed.
     *
     * FIX-B-v2: a body that contains an embedded newline cannot be written raw —
     * on the real win32 Ink/ConPTY composer each '\n' SUBMITS the preceding line as
     * its own entry, truncating the prompt to only the tail fragment. So a
     * newline-bearing body is rewritten so its embedded newlines never submit:
     *   - 'paste' (default): wrap the body in a bracketed-paste (ESC[200~ … ESC[201~)
     *     — the composer takes the whole thing, newlines and all, as pasted text.
     *   - 'soft_newline': replace each embedded newline with a non-submitting
     *     Shift+Enter (CSI-u) so the body is typed as one multi-line entry.
     * The trailing submit CR is NOT written here — it stays separate and is fired
     * later by scheduleVerifiedSubmit (concern (A)). The bracketed-paste markers are
     * written as their own atomic segments (never chunked), so chunking can never
     * split ESC[200~ / ESC[201~ mid-sequence regardless of body length.
     */
    private writeWin32Body(text: string): void {
        const attempt = this.writeAttempt;
        if (this.win32WriteTimer) { clearTimeout(this.win32WriteTimer); this.win32WriteTimer = null; }

        const hasNewline = /\r?\n/.test(text);
        const mode = resolveWin32SubmitMode();
        // Spec opt-in: non-ASCII as win32-input-mode key records (see win32-input-mode.ts).
        // The encoder's chunker keeps each record group whole, so it replaces the
        // surrogate-safe split one-for-one; ASCII framing below is unaffected.
        const chunkBody = this.host.spec.send_message.win32_input_mode_non_ascii === true
            ? chunkWin32InputMode
            : chunkPreservingSurrogates;

        // Build the ordered list of segments to write. Bracketed-paste markers are
        // their OWN segments so chunking only ever splits the body, never a marker.
        let segments: string[];
        if (!hasNewline) {
            // Single-line: unchanged behaviour — just (chunk and) write the body.
            segments = chunkBody(text, WIN32_PTY_WRITE_CHUNK_CHARS);
        } else if (mode === 'soft_newline') {
            // Rewrite embedded newlines as non-submitting soft-newlines, THEN chunk.
            // The soft-newline sequence (ESC[27;2;13~) contains no '\n', so it is
            // never re-interpreted as a submit, and chunking it like ordinary text is
            // safe (a split mid-sequence is avoided below by chunking the whole
            // rewritten string — see the marker-safety note for paste; for soft_newline
            // the only ESC seq is short and self-contained, so we keep it simple and
            // chunk the rewritten body, accepting that the 1024-char chunk boundary is
            // astronomically unlikely to land inside a 9-byte CSI-u seq — and even if
            // it did, ConPTY reassembles the byte stream, the composer parses the full
            // sequence across the boundary).
            const rewritten = text.split(/\r?\n/).join(WIN32_SOFT_NEWLINE);
            segments = chunkBody(rewritten, WIN32_PTY_WRITE_CHUNK_CHARS);
        } else {
            // paste: [OPEN marker] [body chunks…] [CLOSE marker]. Markers are atomic
            // segments — never merged with body bytes — so they cannot be split.
            segments = [
                WIN32_BRACKETED_PASTE_OPEN,
                ...chunkBody(text, WIN32_PTY_WRITE_CHUNK_CHARS),
                WIN32_BRACKETED_PASTE_CLOSE,
            ];
        }

        if (segments.length <= 1) {
            this.markBodyWrite();
            this.writeKeys(segments[0] ?? text, false, attempt);
            if (attempt) attempt.bodyFinished = true;
            return;
        }
        let idx = 0;
        const writeNext = (): void => {
            this.win32WriteTimer = null;
            if (idx >= segments.length) return;
            this.markBodyWrite();
            this.writeKeys(segments[idx], false, attempt);
            idx += 1;
            if (idx < segments.length) {
                this.win32WriteTimer = setTimeout(writeNext, WIN32_PTY_WRITE_CHUNK_GAP_MS);
            } else if (attempt) attempt.bodyFinished = true;
        };
        writeNext();
    }

    /** The input row holds only a collapsed-paste chip: the pasted body was never submitted, whatever the FSM says. */
    private pasteChipStillInComposer(): boolean {
        try {
            const read = readComposer(this.host.adapter, this.host.spec.send_message?.drawn_cursor_composer);
            return read.kind === 'chip' && PASTE_PLACEHOLDER_RE.test(read.text);
        } catch { return false; }
    }

    /**
     * win32 submit. Two phases:
     *
     *  Phase 1 (echo-gate): hold the first CR until the body text is CONFIRMED in the
     *  composer (its whitespace-collapsed tail appears in the rendered screen) AND the
     *  PTY output is then quiet for WIN32_SUBMIT_SETTLE_MS (the full, possibly multi-KB
     *  / multiline body has finished arriving). This replaces a bare output-quiet
     *  settle: an early write that races claude's boot is buffered, not dropped, so the
     *  screen can go quiet with the body NOT YET in the composer — a quiet-only gate
     *  would then fire a CR into an empty composer (no submit). Waiting on the echo
     *  closes that. Honors an initial minimum delay and a generous WIN32_ECHO_MAX_WAIT_MS
     *  last-resort blind fire so a body that truly never confirms still submits (carried
     *  by phase 2) rather than hanging. A settled session echoes immediately → no delay.
     *
     *  Phase 2 (verified resend — unchanged): send the submit key, wait a gap, and
     *  if the FSM is still 'idle' (the CR was absorbed as a multiline-paste
     *  newline) resend, up to WIN32_SUBMIT_MAX_RESENDS. The first CR always fires
     *  (a stale/edge status never suppresses it); resends are gated on still being
     *  idle and stop the instant the agent leaves idle (submitted → generating /
     *  approval). This preserves the win32 lone-CR-swallow handling.
     */
    private scheduleVerifiedSubmit(submitKey: string, initialDelayMs: number, body: string, opts?: { skipEchoGate?: boolean; pasteGate?: boolean; guarded?: boolean }): void {
        const writeAttempt = this.writeAttempt;
        const send: CurrentSend | null = this.verdicts.current;
        if (this.win32SubmitTimer) { clearTimeout(this.win32SubmitTimer); this.win32SubmitTimer = null; }
        const startedAt = Date.now();
        // BLANK-ENTER-PILEUP: per-provider resend budget (default unchanged at
        // WIN32_SUBMIT_MAX_RESENDS=14) — see CliSpecV4.send_message.max_submit_resends.
        const maxResends = resolveMaxSubmitResends(this.host.spec.send_message?.max_submit_resends);

        // FULL-BODY echo confirmation. A tail-only probe (slice(-N)) was insufficient
        // for multi-line prompts: a multiline body echoes line-by-line, so its TAIL can
        // appear in the composer (and the screen settle) while the HEAD / middle is still
        // arriving. Releasing the first CR on the tail alone then submits a PARTIAL body:
        // the early CR commits whatever has accumulated and the remainder is lost, so only
        // the trailing segment survives (a cross-machine worker receiving only the
        // prompt's boilerplate suffix). We now require BOTH the head probe AND the tail
        // probe to be present in the echo before releasing the CR.
        //
        // Crucially, the head check runs against snapshotWithScrollback(), NOT the visible
        // viewport: a tall body scrolls its leading lines off-screen (the very reason the
        // original gate used the tail), so the head is only ever observable in the
        // scrollback-inclusive buffer. The tail check stays on the visible snapshot (the
        // cursor / body end is always on screen). Both present ⇒ the whole body, head
        // through tail, has echoed — not just its end with a still-streaming middle.
        // Single-line / short bodies have overlapping head and tail probes and the
        // scrollback buffer is a superset of the viewport, so behaviour is unchanged. The
        // WIN32_ECHO_MAX_WAIT_MS blind-fire backstop below still bounds the wait so a body
        // that never fully confirms cannot hang.
        const normBody = normalizeForEcho(body);
        const headProbe = normBody.slice(0, WIN32_ECHO_PROBE_CHARS);
        const tailProbe = normBody.slice(-WIN32_ECHO_PROBE_CHARS);
        const bodyEchoed = (): boolean => {
            if (!normBody) return true;
            // Tail on the visible viewport (cursor end is always on screen); head on the
            // scrollback-inclusive buffer (leading lines of a tall body scroll off-screen).
            const visible = normalizeForEcho(this.host.adapter.snapshot());
            // A long or multi-line body is collapsed by the CLI into a paste chip
            // ("[Pasted text #1 +6 lines]" in Claude Code, "[Pasted Content 7572
            // chars]" in Codex), so the literal text never echoes and every such
            // send — mesh notices, task prompts — sat out the full blind-fire wait
            // (20 s) before submitting (2026-10-03). The chip IS the body arriving.
            if (PASTE_PLACEHOLDER_RE.test(visible)) return true;
            if (!visible.includes(tailProbe)) return false;
            if (this.host.spec.send_message?.echo_confirm === 'tail') return true;
            const full = normalizeForEcho(this.host.adapter.snapshotWithScrollback());
            return full.includes(headProbe);
        };

        // BLANK-ENTER-PILEUP: the resend loop used to fire the SAME fast flat
        // cadence whether the echo-gate had actually CONFIRMED the body or was
        // giving up blind — but those are different failure classes. A confirmed
        // body with no state transition means the CR itself was likely swallowed
        // (a real "enter dropped"), which a fast resend can plausibly fix. A body
        // that never echoed at all means the CLI probably never ingested it yet
        // (agy took ~29s for 4485 chars, far past the old 4.9s resend horizon) —
        // resending fast there does not make the CLI ingest faster, it just spends
        // the whole budget as blank Enter presses into a composer that either has
        // nothing yet or is still mid-arrival. So an unconfirmed fire uses the
        // SAME attempt budget but backed-off cadence (resolveResendBackoffMs),
        // giving the slow-ingesting CLI more wall-clock time to catch up between
        // attempts instead of spraying them in under 5 seconds.
        const fire = (attempt: number, bodyConfirmed: boolean): void => {
            this.win32SubmitTimer = null;
            const continueAfterKey = (): void => {
            if (attempt + 1 >= maxResends) {
                if (this.verdicts.isObserved(send) && this.verdicts.current === send) {
                    // SUBMIT-UNCONFIRMED-RECLAIM ①: an opted-in mesh dispatch is
                    // judged one gap later, so the last key gets its chance — see
                    // submit-verdict.ts. Every other send keeps main's give-up below.
                    this.verdicts.awaitVerdict(send);
                    this.win32SubmitTimer = setTimeout(() => { this.win32SubmitTimer = null; this.verdicts.judge(send); }, UNCONFIRMED_VERDICT_GAP_MS);
                    return;
                }
                // SUBMIT-SILENT-FAILURE detection. We have spent the entire resend
                // budget and the FSM never left 'idle' — the body is sitting unsent in
                // the composer. This is precisely the state that previously presented
                // to the coordinator as runtimeInputAck:true + status generating + zero
                // assistant output: work that looks in-flight but will never progress.
                // Say so loudly; a silent give-up is what made the live defect cost an
                // owner-side manual Enter to notice.
                if (this.host.currentStatus() === 'idle' || this.pasteChipStillInComposer()) {
                    this.submitUnconfirmed = true;
                    LOG.error(
                        'FsmDriver',
                        `[${this.host.specTag()}] SUBMIT NOT CONFIRMED after ${maxResends} submit-key attempts ` +
                        `(len=${body.length}, echoed=${bodyEchoed()}, waited=${Date.now() - startedAt}ms). ` +
                        'The message is likely still sitting unsent in the composer — the agent is NOT working on it.',
                    );
                    // QUEUE-WEDGE: this send is over — nothing will ever confirm
                    // it. Holding its latch until the 30 s expiry only delays the
                    // bodies queued behind it, and on a quiet terminal nothing
                    // would notice the expiry at all (see armLatchWatchdog). Give
                    // the slot back now and let the next queued body take its own
                    // verified attempt.
                    this.sendInFlight = false;
                    if (this.pendingSends.length > 0) {
                        LOG.warn(
                            'FsmDriver',
                            `[${this.host.specTag()}] releasing the in-flight slot after an unconfirmed submit — `
                            + `${this.pendingSends.length} queued send(s) will be attempted next`,
                        );
                    }
                    this.armLatchWatchdog(UNCONFIRMED_SUBMIT_DRAIN_DELAY_MS);
                }
                return;
            }
            const gapMs = bodyConfirmed
                ? WIN32_SUBMIT_RESEND_GAP_MS
                : resolveResendBackoffMs(attempt, WIN32_SUBMIT_RESEND_GAP_MS);
            this.win32SubmitTimer = setTimeout(() => {
                // Left the idle composer → it submitted; stop resending. A busy FSM is NOT
                // proof while our paste chip still sits in the input row (cursor-cli live
                // 2026-11-30: the task stayed as `[Pasted text #1 +148 lines]` while the FSM
                // read busy): keep pressing the submit key within the same bounded budget.
                if (this.host.currentStatus() !== 'idle' && !this.pasteChipStillInComposer()) {
                    this.win32SubmitTimer = null;
                    if (this.verdicts.isObserved(send)) this.verdicts.noteConfirmed(send);
                    if (attempt > 0) {
                        LOG.warn('FsmDriver', `[${this.host.specTag()}] submit confirmed only after ${attempt + 1} attempts (len=${body.length})`);
                    }
                    return;
                }
                // Re-check confirmation on every attempt, not just the first: the
                // body may echo in LATER while resends are already underway (a slow
                // CLI that is still ingesting), at which point remaining attempts
                // should speed back up to the fast cadence.
                if (opts?.pasteGate && send) this.verdicts.noteRendered(send);
                fire(attempt + 1, bodyConfirmed || bodyEchoed());
            }, gapMs);
            };
            if (opts?.guarded) {
                if (!send || !this.verdicts.noteRendered(send)) {
                    this.verdicts.abortRecovery('the recovery paste is no longer the sole rendered composer content before the submit key');
                    return;
                }
                void this.writeKeysGuarded(submitKey).then((ok) => {
                    if (!ok) { this.verdicts.abortRecovery('the session host refused the submit key because input changed'); return; }
                    continueAfterKey();
                });
                return;
            }
            this.writeKeys(submitKey, true, writeAttempt);
            continueAfterKey();
        };

        // Echo-gate: hold the first CR until the body is CONFIRMED in the composer, not
        // merely until output goes quiet — a quiet screen with a not-yet-arrived body is
        // the exact empty-submit failure this replaces. The body is NOT re-written: on
        // the session-host IPC transport an early write is buffered, not dropped, so it
        // lands once claude's stdin reader wires up (just late on a slow/contended boot);
        // re-writing would risk a duplicated body when several buffered writes drain
        // together. So we simply WAIT for the echo. The hard upper bound only fires a
        // blind CR if the body never confirms at all (resend net carries it), set
        // generously so a slow boot still lands its body first.
        const waitForEcho = (): void => {
            this.win32SubmitTimer = null;
            const now = Date.now();
            const quietFor = now - this.lastWin32InputActivityAt();
            const waited = now - startedAt;
            const settled = quietFor >= WIN32_SUBMIT_SETTLE_MS;
            // skipEchoGate (POSIX bracketed-paste image bodies): the composer renders
            // paste chips instead of the literal body, so the body can never echo —
            // waiting on it would stall to the blind-fire backstop for no gain. The
            // initial delay still applies (first tick fires after initialDelayMs), and
            // the verified-resend net below carries a CR eaten mid-paste.
            // Default: body present in the composer AND output quiet (full body
            // arrived) → submit.
            // pasteGate (an opted-in mesh text paste): "present" is this send's own
            // chip/body on the exact input row (submit-verdict.ts noteRendered).
            if (opts?.pasteGate) {
                if (send && this.verdicts.noteRendered(send) && settled) { fire(0, true); return; }
            } else if (opts?.skipEchoGate ? true : (bodyEchoed() && settled)) { fire(0, true); return; }
            // Last-resort blind fire so a body that truly never confirms cannot hang.
            if (waited >= (opts?.pasteGate ? PASTE_GATE_MAX_WAIT_MS : WIN32_ECHO_MAX_WAIT_MS)) {
                // A recovery re-paste must never blind-submit over text we did not
                // just prove is ours (review R9-2: 'X[paste chip]' then a CR).
                if (opts?.guarded) {
                    if (send && this.verdicts.noteRendered(send)) { fire(0, true); return; }
                    LOG.warn('FsmDriver', `[${this.host.specTag()}] re-paste was not seen on the input row after ${waited}ms (len=${body.length}) — not submitting`);
                    this.verdicts.abortRecovery('the re-paste was not seen on the input row; not submitting');
                    return;
                }
                LOG.warn(
                    'FsmDriver',
                    `[${this.host.specTag()}] body never confirmed in composer after ${waited}ms (len=${body.length}) — ` +
                    'firing submit key blind; resend net will back off and verify rather than fast-fire.',
                );
                fire(0, false);
                return;
            }
            this.win32SubmitTimer = setTimeout(waitForEcho, WIN32_SUBMIT_SETTLE_POLL_MS);
        };

        if (initialDelayMs > 0) this.win32SubmitTimer = setTimeout(waitForEcho, initialDelayMs);
        else waitForEcho();
    }
}
