/**
 * SILENT-TURN-WATCH — judgment half of the silent-turn watchdog for CLI sessions
 * that are NOT coordinator-delegated workers (assistant sessions, plain owner
 * sessions).
 *
 * Live 2026-12-01: a codex assistant session showed "Working", the model call
 * never returned (no assistant text, no tool call, nothing in the transcript)
 * and a human had to press Esc and resend. Nothing noticed, because
 *   - StatusMonitor's no-progress fingerprint folds in lastScreenChangeAt /
 *     lastOutputAt, and codex redraws its "Working (3m 12s • esc to interrupt)"
 *     timer every second — the fingerprint never goes static;
 *   - the mesh stall watchdog (mesh-stall-watchdog.ts) is mesh-worker only and
 *     only ever NOTIFIES a coordinator.
 *
 * This module decides "silent": the session is in a working state since a user
 * input, no approval/choice is pending, and neither the animation-stripped
 * screen (normalizeScreenForFrozenCheck — spinner glyphs, digits, tip lines
 * removed, so the elapsed-timer redraw does NOT count as progress) nor the
 * native transcript advanced for the threshold. It only returns a verdict; the
 * recovery side (sessions/silent-turn-recovery.ts) acts on it — interrupt +
 * ONE resend through SessionInputService — and settles the state back here.
 *
 * Invariants:
 *   - one recovery per user message: `retried` survives the resend's own input
 *     ack (matched by `resendMessageId`), any OTHER new input starts a fresh
 *     episode;
 *   - after the retry a second silence yields a `stalled` verdict (notice only);
 *   - mesh workers are excluded (the turn ledger owns their redrive);
 *   - provider/session opt-out: `provider.silentTurnRecovery === false` or
 *     `settings.silentTurnRecovery === false`.
 */

import { classifySessionStatus, mintMessageId } from '@adhdev/mesh-shared';
import type { InputEnvelope } from '../contracts.js';
import type { SignalSnapshot } from '../spec/signal-envelope.js';
import { normalizeScreenForFrozenCheck } from './mesh-stall-watchdog.js';

/**
 * Two stages. Long silent reasoning (claude/codex show only a stripped timer while thinking) is
 * indistinguishable from a hang, so the first stage only TELLS the owner; the interrupt + resend
 * waits for the much longer recover threshold.
 *
 * Stage 1 (notify): default 4 min. Env `ADHDEV_SILENT_TURN_NOTIFY_MS` / `settings.silentTurnNotifyMs`.
 */
export const SILENT_TURN_DEFAULT_NOTIFY_MS = 240_000;
export const SILENT_TURN_NOTIFY_ENV = 'ADHDEV_SILENT_TURN_NOTIFY_MS';
/**
 * Stage 2 (recover = interrupt + resend once, then stalled-only): default 10 min.
 * Env `ADHDEV_SILENT_TURN_MS` (0 disables the whole watchdog) / `settings.silentTurnThresholdMs`.
 */
export const SILENT_TURN_DEFAULT_THRESHOLD_MS = 600_000;
export const SILENT_TURN_THRESHOLD_ENV = 'ADHDEV_SILENT_TURN_MS';
/** Lower bound so a typo cannot make the watchdog interrupt every thinking pause. */
export const SILENT_TURN_MIN_THRESHOLD_MS = 30_000;

export interface SilentTurnInput {
    /** The send-side identity of the user message, when the funnel supplied one. */
    messageId?: string;
    /** Resendable plain text; null when the input had non-text parts (images) or no text. */
    text: string | null;
    at: number;
}

export interface SilentTurnState {
    input: SilentTurnInput | null;
    /** The silence clock: last user input or last observed progress. */
    anchorAt: number;
    screenKey?: string;
    /** A recovery was started for the current input — never again for it. */
    retried: boolean;
    /** The messageId of OUR resend, so its own ack does not reset `retried`. */
    resendMessageId?: string;
    /** A verdict is out and the recovery side has not settled it yet. */
    pending: boolean;
    /** The post-retry `stalled` notice (or a notice-only outcome) was already issued. */
    noticed: boolean;
    /** The stage-1 notice was issued for the current silence; any progress clears it. */
    warned: boolean;
}

export function createSilentTurnState(): SilentTurnState {
    return { input: null, anchorAt: 0, retried: false, pending: false, noticed: false, warned: false };
}

export type SilentTurnVerdict =
    /** Stage 1: notice only, never an interrupt. */
    | { kind: 'warn'; sessionId: string; providerType: string; silentMs: number; recoverInMs: number | null }
    | {
        kind: 'recover';
        sessionId: string;
        providerType: string;
        silentMs: number;
        /** Original message to resend; null = unknown → the recovery side posts a notice only. */
        originalMessageId?: string;
        text: string | null;
        resendMessageId: string;
    }
    | { kind: 'stalled'; sessionId: string; providerType: string; silentMs: number };

/** What the recovery side reports back so the state machine can advance. */
export type SilentTurnSettlement =
    /** Live background work (a running tool) vetoed the verdict: re-arm, retry nothing. */
    | 'deferred'
    /** An interrupt + resend was attempted (delivered, queued or refused): never again for this input. */
    | 'retried'
    /** Notice posted without any action (unknown text, parked body, stalled). */
    | 'noticed';

/** The CliProviderInstance surface the judgment reads. */
export interface SilentTurnHost {
    instanceId: string;
    type: string;
    settings: Record<string, unknown>;
    provider?: { silentTurnRecovery?: boolean } | null;
    silentTurn: SilentTurnState;
    adapter: {
        isAlive?: () => boolean;
        getStatus(opts: { allowParse: boolean }): unknown;
        getTerminalScreenSnapshot?: () => { text?: string } | null | undefined;
    };
    isMeshWorkerSession(): boolean;
    probeNativeTranscriptSignals(): { snapshot: SignalSnapshot | null; pending?: boolean } | null;
}

/** Record a user input the funnel just acknowledged (the ONE place the original text is known). */
export function noteSilentTurnInput(
    state: SilentTurnState,
    input: InputEnvelope | string,
    sourceMessageId: string | undefined,
    now: number,
): void {
    const messageId = typeof sourceMessageId === 'string' && sourceMessageId.trim() ? sourceMessageId.trim() : undefined;
    // The funnel acks one message several times (accepted → submitted receipts): only the first is an input.
    if (messageId && state.input?.messageId === messageId && state.resendMessageId !== messageId) return;
    // Our own resend: keep `retried` so a second silence cannot trigger a second recovery.
    if (messageId && state.resendMessageId === messageId) {
        state.input = { ...(state.input ?? { text: null }), messageId, at: now };
        state.anchorAt = now; state.warned = false;
        state.pending = false;
        return;
    }
    let text: string | null = null;
    if (typeof input === 'string') text = input.trim() || null;
    else if (input.parts.length > 0 && input.parts.every(part => part.type === 'text')) text = input.textFallback?.trim() || null;
    state.input = { ...(messageId ? { messageId } : {}), text, at: now };
    state.anchorAt = now; state.warned = false;
    state.screenKey = undefined;
    state.retried = false;
    state.resendMessageId = undefined;
    state.pending = false;
    state.noticed = false;
}

export function settleSilentTurn(state: SilentTurnState, how: SilentTurnSettlement, now: number): void {
    state.pending = false;
    state.anchorAt = now; state.warned = false;
    if (how === 'retried') state.retried = true;
    if (how === 'noticed') state.noticed = true;
}

/** Stage-1 notify threshold in ms; 0 = no stage-1 notice. Always below the recover threshold. */
export function resolveSilentTurnNotifyMs(host: Pick<SilentTurnHost, 'settings' | 'provider'>, env: NodeJS.ProcessEnv = process.env): number {
    const recover = resolveSilentTurnThresholdMs(host, env);
    if (recover <= 0) return 0;
    const fromSettings = Number(host.settings?.silentTurnNotifyMs);
    const fromEnv = Number(env[SILENT_TURN_NOTIFY_ENV]);
    const raw = host.settings?.silentTurnNotifyMs !== undefined && Number.isFinite(fromSettings) ? fromSettings
        : env[SILENT_TURN_NOTIFY_ENV] !== undefined && Number.isFinite(fromEnv) ? fromEnv
            : SILENT_TURN_DEFAULT_NOTIFY_MS;
    if (raw <= 0) return 0;
    const notify = Math.max(SILENT_TURN_MIN_THRESHOLD_MS, raw);
    return notify < recover ? notify : 0;
}

/** Recover threshold for this session in ms; 0 = watchdog disabled. */
export function resolveSilentTurnThresholdMs(host: Pick<SilentTurnHost, 'settings' | 'provider'>, env: NodeJS.ProcessEnv = process.env): number {
    if (host.provider?.silentTurnRecovery === false || host.settings?.silentTurnRecovery === false) return 0;
    const fromSettings = Number(host.settings?.silentTurnThresholdMs);
    const fromEnv = Number(env[SILENT_TURN_THRESHOLD_ENV]);
    const raw = Number.isFinite(fromSettings) && host.settings?.silentTurnThresholdMs !== undefined ? fromSettings
        : env[SILENT_TURN_THRESHOLD_ENV] !== undefined && Number.isFinite(fromEnv) ? fromEnv
            : SILENT_TURN_DEFAULT_THRESHOLD_MS;
    if (raw <= 0) return 0;
    return Math.max(SILENT_TURN_MIN_THRESHOLD_MS, raw);
}

/** One watchdog tick (driven by the instance manager's existing 5 s loop). */
export function runSilentTurnTick(host: SilentTurnHost, now: number): SilentTurnVerdict | null {
    const state = host.silentTurn;
    if (!state || host.isMeshWorkerSession()) return null;
    if (!state.input || state.pending) return null;
    const threshold = resolveSilentTurnThresholdMs(host);
    if (threshold <= 0) return null;
    if (typeof host.adapter.isAlive === 'function' && !host.adapter.isAlive()) return null;

    let status: unknown;
    try { status = (host.adapter.getStatus({ allowParse: false }) as { status?: unknown } | undefined)?.status; }
    catch { return null; }
    // Only a WORKING turn can be silent. A parked approval/choice ('blocked') is a human wait,
    // an idle/dead/starting session has no turn: both just restart the clock.
    if (classifySessionStatus(status) !== 'working') {
        state.anchorAt = now; state.warned = false;
        state.screenKey = undefined;
        return null;
    }

    // Progress axis 1: animation-stripped screen. The elapsed-timer redraw changes only digits.
    let text: string | undefined;
    try { text = host.adapter.getTerminalScreenSnapshot?.()?.text; } catch { text = undefined; }
    if (typeof text === 'string' && text.trim()) {
        const key = normalizeScreenForFrozenCheck(text);
        if (state.screenKey !== undefined && key !== state.screenKey) { state.anchorAt = now; state.warned = false; }
        state.screenKey = key;
    }
    // Progress axis 2: the native transcript is advancing (tool/assistant records while the screen is quiet).
    try {
        const transcript = host.probeNativeTranscriptSignals();
        if (transcript?.pending) { state.anchorAt = now; state.warned = false; }
        else if (transcript?.snapshot?.available === true && transcript.snapshot.signals.in_turn_progress === true) { state.anchorAt = now; state.warned = false; }
    } catch { /* an unreadable transcript is not proof of silence nor of progress */ }

    const silentMs = now - state.anchorAt;
    if (silentMs < threshold) {
        // Stage 1: tell the owner once per silence, before any interrupt, only while the retry is still unspent.
        const notifyMs = resolveSilentTurnNotifyMs(host);
        if (notifyMs > 0 && silentMs >= notifyMs && !state.warned && !state.retried && !state.noticed) {
            state.warned = true;
            return { kind: 'warn', sessionId: host.instanceId, providerType: host.type, silentMs, recoverInMs: threshold - silentMs };
        }
        return null;
    }

    if (state.noticed) return null; // every notice is issued once per user input
    if (!state.retried) {
        state.pending = true;
        state.resendMessageId = mintMessageId(now);
        return {
            kind: 'recover',
            sessionId: host.instanceId,
            providerType: host.type,
            silentMs,
            ...(state.input.messageId ? { originalMessageId: state.input.messageId } : {}),
            text: state.input.text,
            resendMessageId: state.resendMessageId,
        };
    }
    state.pending = true;
    return { kind: 'stalled', sessionId: host.instanceId, providerType: host.type, silentMs };
}
