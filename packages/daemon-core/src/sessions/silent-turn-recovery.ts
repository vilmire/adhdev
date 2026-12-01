/**
 * SILENT-TURN-RECOVERY — the acting half of the silent-turn watchdog
 * (judgment: providers/completion/silent-turn-watch.ts).
 *
 * Given a `recover` verdict it
 *   1. vetoes when a worker-started process is still alive (a long quiet tool
 *      is not a hung model call) or the process table is unreadable;
 *   2. otherwise submits the ORIGINAL message once through the one input funnel
 *      with `policy: { mode: 'interrupt' }` — the funnel presses the provider's
 *      own stop key (the dashboard's interrupt path), waits for idle, then
 *      writes the body as a fresh turn, so receipts / consume-ACK / turn-ledger
 *      plain-attempt evidence stay consistent. No key sequence is invented here;
 *   3. records a `[System]` runtime notice in the session's own chat (what the
 *      owner reads) and a `monitor:silent_turn` provider event (the lifecycle
 *      fact; dropped from the server `status_event` allow-list by design).
 *
 * It never acts when the original text is unknown (images, no ack seen) or the
 * original body is still parked in the driver FIFO (resending would double it):
 * those get a notice only. A `stalled` verdict (silence again after the retry)
 * is notice only. Notices are content-free: ids, durations and outcomes — the
 * message body is never logged or put in the event.
 */

import type { OutboundMessage, SubmitOutcome } from '@adhdev/mesh-shared';
import { readSessionBackgroundProcesses, type SessionBackgroundInspection } from '../process/process-table-snapshot.js';
import { extractSessionPtyPid } from '../process/session-process-tree.js';
import { settleSilentTurn, type SilentTurnSettlement, type SilentTurnState, type SilentTurnVerdict } from '../providers/completion/silent-turn-watch.js';

/** The instance surface the recovery writes to. */
export interface SilentTurnTarget {
    instanceId: string;
    silentTurn: SilentTurnState;
    appendRuntimeSystemMessage(content: string, dedupKey: string, receivedAt?: number): void;
    pushEvent(event: { event: string; timestamp: number; [key: string]: unknown }): void;
}

export interface SilentTurnRecoveryDeps {
    input: {
        submit(msg: OutboundMessage): Promise<SubmitOutcome>;
        isParked?(sessionId: string, messageId: string): Promise<boolean>;
    };
    /** Test seam; default reads the shared process table. null = unknown. */
    inspectBackground?: (target: SilentTurnTarget, startedAfterMs: number) => Promise<Pick<SessionBackgroundInspection, 'hasLiveBackgroundProcesses'> | null>;
    clock?: () => number;
    log?: (level: 'info' | 'warn', msg: string) => void;
}

export type SilentTurnHandler = (target: SilentTurnTarget, verdict: SilentTurnVerdict) => Promise<void>;

function minutes(ms: number): string {
    return `${Math.max(1, Math.round(ms / 60_000))} min`;
}

export function createSilentTurnRecovery(deps: SilentTurnRecoveryDeps): SilentTurnHandler {
    const now = deps.clock ?? Date.now;
    const log = deps.log ?? (() => {});
    const inspect = deps.inspectBackground ?? (async (target, startedAfterMs) =>
        readSessionBackgroundProcesses(extractSessionPtyPid(target), { startedAfterMs }));

    function announce(target: SilentTurnTarget, phase: string, silentMs: number, content: string, extra: Record<string, unknown> = {}): void {
        const at = now();
        try { target.appendRuntimeSystemMessage(`[System] ${content}`, `silent_turn:${phase}:${at}`, at); }
        catch (e) { log('warn', `silent-turn notice failed for ${target.instanceId}: ${(e as Error)?.message ?? e}`); }
        try {
            target.pushEvent({ event: 'monitor:silent_turn', timestamp: at, phase, silentMs, sessionId: target.instanceId, ...extra });
        } catch (e) { log('warn', `silent-turn event failed for ${target.instanceId}: ${(e as Error)?.message ?? e}`); }
    }

    return async (target, verdict) => {
        const state = target.silentTurn;
        let settlement: SilentTurnSettlement = 'noticed';
        try {
            if (verdict.kind === 'warn') {
                const left = verdict.recoverInMs;
                announce(target, 'warn', verdict.silentMs,
                    `This session has produced no output for ${minutes(verdict.silentMs)}. It may just be reasoning; ${left ? `if it still shows no progress in about ${minutes(left)}, it will be interrupted and your last message sent again once` : 'it will be interrupted and your last message sent again once if it shows no progress'}. Press Esc yourself if you know it is stuck.`,
                    { providerType: verdict.providerType, recoverInMs: left });
                return; // notice only: no settlement, the state machine already advanced
            }
            if (verdict.kind === 'stalled') {
                announce(target, 'stalled', verdict.silentMs,
                    `This session produced no output for ${minutes(verdict.silentMs)} again after one automatic interrupt and resend. It is not being retried further; check it and press Esc or resend if it is stuck.`,
                    { providerType: verdict.providerType });
                settlement = 'noticed';
                return;
            }

            // Live worker-started processes mean a tool is running, not a hung model call.
            let background: Pick<SessionBackgroundInspection, 'hasLiveBackgroundProcesses'> | null = null;
            try { background = await inspect(target, state.input?.at ?? 0); } catch { background = null; }
            if (!background || background.hasLiveBackgroundProcesses) {
                log('info', `silent-turn ${target.instanceId}: deferred (${background ? 'live background process' : 'process table unknown'})`);
                settlement = 'deferred';
                return;
            }

            const text = verdict.text;
            let parked = false;
            if (text && verdict.originalMessageId && deps.input.isParked) {
                try { parked = await deps.input.isParked(target.instanceId, verdict.originalMessageId); } catch { parked = false; }
            }
            if (!text || parked) {
                announce(target, 'no_resend', verdict.silentMs,
                    `This session produced no output for ${minutes(verdict.silentMs)}. ${parked ? 'The message is still queued' : 'The original message is not available to resend automatically'}, so nothing was interrupted. Press Esc and resend if it is stuck.`,
                    { providerType: verdict.providerType, reason: parked ? 'parked' : 'text_unknown' });
                settlement = 'noticed';
                return;
            }

            const at = now();
            const outcome = await deps.input.submit({
                messageId: verdict.resendMessageId,
                sessionId: target.instanceId,
                input: { parts: [{ type: 'text', text }], textFallback: text },
                origin: 'api',
                policy: { mode: 'interrupt' },
                createdAt: at,
            });
            settlement = 'retried';
            if (outcome.kind === 'delivered' || outcome.kind === 'queued') {
                announce(target, 'recovered', verdict.silentMs,
                    `This session produced no output for ${minutes(verdict.silentMs)}, so the turn was interrupted and your last message was sent again once.`,
                    { providerType: verdict.providerType, resendMessageId: verdict.resendMessageId, outcome: outcome.kind });
            } else {
                const reason = outcome.kind === 'refused' ? outcome.reason : outcome.kind;
                announce(target, 'recover_failed', verdict.silentMs,
                    `This session produced no output for ${minutes(verdict.silentMs)} and the automatic interrupt and resend did not go through (${reason}). It will not be retried automatically; press Esc and resend.`,
                    { providerType: verdict.providerType, resendMessageId: verdict.resendMessageId, outcome: reason });
            }
        } catch (e) {
            log('warn', `silent-turn recovery failed for ${target.instanceId}: ${(e as Error)?.message ?? e}`);
            // A throw may come after the write: never auto-resend a second time.
            settlement = verdict.kind === 'recover' ? 'retried' : 'noticed';
            announce(target, 'recover_failed', verdict.silentMs,
                `This session produced no output for ${minutes(verdict.silentMs)} and the automatic interrupt and resend failed. It will not be retried automatically; press Esc and resend.`,
                { providerType: verdict.providerType, outcome: 'threw' });
        } finally {
            if (verdict.kind !== 'warn') settleSilentTurn(state, settlement, now());
        }
    };
}
