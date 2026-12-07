import type { OutgoingReceipt } from '../seqscribe/outgoing-receipt.js';
/**
 * Runtime-authored chat messages (verbatim move out of CliProviderInstance —
 * M-FILE-SIZE-DEBT decomposition).
 *
 * "Runtime messages" are the daemon's OWN system bubbles — session-host restart
 * / resume-failure notices and the like — as opposed to bubbles parsed off the
 * provider's PTY or read from its native transcript. This module owns their
 * append path: normalization, the per-key dedup that keeps a repeated status
 * poll from re-appending the same notice, the ChatHistoryWriter persist, and
 * the merge back into the parsed transcript for display.
 *
 * State lives ON THE HOST (the provider instance) exactly as before, so suites
 * that seed/inspect runtimeMessages directly are unchanged.
 */

import type { ChatMessage } from '../types.js';
import { buildChatMessage, buildRuntimeSystemChatMessage } from './chat-message-normalization.js';
import { ChatHistoryWriter } from '../config/chat-history.js';
import { workingDirBasename } from './working-dir.js';
import { mergeConversationMessages, prepareRuntimeMessage } from './cli-provider-transcript-merge.js';
import { ParsedIngestTimestampStamper } from './cli-provider-ingest-times.js';
import type { PtyRuntimeMetadata } from '../cli-adapters/pty-transport.js';
import type { InputEnvelope } from './contracts.js';
import { buildCliInputAckText } from './cli-provider-input-prompt.js';
import { shortHash } from '../system/hash.js';
import { USER_INPUT_ACK_DEDUP_WINDOW_MS } from './cli-provider-instance-types.js';
import { runtimeSourceAddress } from '../chat/message-source-address.js';

/** The narrow surface of CliProviderInstance this cluster reads/writes. */
export interface RuntimeMessagesHost {
    type: string;
    workingDir: string;
    instanceId: string;
    providerSessionId?: string;
    historyWriter: ChatHistoryWriter;
    adapter: { getScriptParsedStatus?: () => { title?: string } | null | undefined };
    runtimeMessages: Array<{ key: string; message: ChatMessage }>;
    parsedIngestTimestamps: ParsedIngestTimestampStamper;
    /** TASKBUBBLE-DUP dedup ledger for user-input acks — see recordAcknowledgedUserInput. */
    recentUserInputAcks: Map<string, number>;
    lastAcknowledgedUserInputAt: number;
    lastAcknowledgedInputDigest?: string;
    lastAcknowledgedInputMessageId?: string;
    lastAcknowledgedTurnOwner?: string;
    currentAttemptRef?(): import('@adhdev/mesh-shared').TurnAttemptRef | null;
    completingTurnTaskId?(): string | undefined;
}

export function maybeAppendRuntimeRecoveryMessage(
    host: RuntimeMessagesHost,
    runtime: PtyRuntimeMetadata | null,
): void {
    if (!runtime?.restoredFromStorage || !runtime.runtimeId) return;

    const recoveryState = String(runtime.recoveryState || '').trim();
    if (!recoveryState) return;

    let content = '';
    if (recoveryState === 'auto_resumed') {
        content = 'Session host restored this CLI after restart and reattached it from a saved snapshot.';
    } else if (recoveryState === 'resume_failed') {
        const errorSuffix = runtime.recoveryError ? ` Resume failed: ${runtime.recoveryError}` : '';
        content = `Session host found this CLI after restart, but automatic resume failed.${errorSuffix}`;
    } else if (recoveryState === 'host_restart_interrupted') {
        content = 'Session host found this CLI in interrupted state after restart and is attempting to resume it.';
    } else if (recoveryState === 'orphan_snapshot') {
        content = 'Session host restored the last snapshot for this CLI, but the original runtime was not resumed automatically.';
    } else {
        content = `Session host restored this CLI after restart (${recoveryState}).`;
    }

    appendRuntimeSystemMessage(
        host,
        content,
        `runtime_recovery:${runtime.runtimeId}:${recoveryState}`,
    );
}

export function appendRuntimeSystemMessage(
    host: RuntimeMessagesHost,
    content: string,
    dedupKey: string,
    receivedAt = Date.now(),
): void {
    appendRuntimeMessage(host, buildRuntimeSystemChatMessage({
        content,
        receivedAt,
        timestamp: receivedAt,
    }), dedupKey);
}

export function appendRuntimeMessage(
    host: RuntimeMessagesHost,
    message: ChatMessage,
    dedupKey: string,
): void {
    const prepared = prepareRuntimeMessage(host.runtimeMessages, message, dedupKey);
    if (!prepared) return;

    // Runtime rows are addressed by their local dedup key (design 2026-09-28
    // §3.1): the identity ledger mints a `d.*` id for the row once, and hands
    // it to the native user record that replaces a runtime echo (§3.4).
    const src = runtimeSourceAddress(dedupKey);
    host.runtimeMessages.push({
        key: dedupKey,
        message: src ? { ...prepared.message, _src: src } : prepared.message,
    });

    if (prepared.historyRow) {
        host.historyWriter.appendNewMessages(
            host.type,
            [prepared.historyRow],
            host.adapter.getScriptParsedStatus?.()?.title || workingDirBasename(host.workingDir),
            host.instanceId,
            host.providerSessionId,
        );
    }
}

export function mergeRuntimeChatMessages(
    host: RuntimeMessagesHost,
    parsedMessages: ChatMessage[],
): ChatMessage[] {
    return mergeConversationMessages(host.runtimeMessages, host.parsedIngestTimestamps.stamp(parsedMessages));
}

/**
 * TASKBUBBLE-DUP: record the user-input ack bubble for a dispatched message,
 * collapsing a redelivered dispatch to a single bubble.
 *
 * Pure move out of cli-provider-instance.ts (file-size gate decomposition,
 * mission B1). Byte-identical logic; the dedup ledger and the
 * lastAcknowledgedUserInputAt stamp stay HOST-owned exactly as before, so
 * suites that seed or inspect them directly are unchanged.
 */
export function recordAcknowledgedUserInput(
    host: RuntimeMessagesHost,
    input: InputEnvelope | string,
    sourceMessageId?: string,
    receipt?: OutgoingReceipt,
): void {
    if (sourceMessageId && receipt) {
        const prior = host.runtimeMessages.find(row => (row.message.meta as Record<string, unknown> | undefined)?.sourceMessageId === sourceMessageId);
        if (prior) {
            prior.message = { ...prior.message, meta: { ...prior.message.meta, outgoingReceipt: receipt } };
            return;
        }
    }
    // (IMAGE-TRIPLE-BUBBLE ③) The ack DESCRIBES the send, it must not re-perform
    // it: running the delivery prompt builder here re-materialized every base64
    // image into a second temp file (1ms twin files per send, observed live) and
    // recorded that never-delivered temp path in the ledger. buildCliInputAckText
    // renders data images as content-free `[image: <mime>]` markers and touches
    // no filesystem. It also makes the ack content DETERMINISTIC for a given
    // envelope, which is what lets the TASKBUBBLE-DUP window below actually
    // collapse a redelivered image dispatch — the twin temp paths used to make
    // every redelivery hash differently.
    const content = typeof input === 'string'
        ? input.trim()
        : buildCliInputAckText(input).trim();
    if (!content) return;

    const receivedAt = Date.now();

    // TASKBUBBLE-DUP: collapse a redelivered dispatch to one bubble — a
    // defense-in-depth backstop behind SessionInputService's messageId dedupe
    // (which stamps each message's ack exactly once). Keyed by the message's
    // identity when it has one (wiring-unification D2): two DIFFERENT messages
    // with the same text ("continue", "continue") are two turns and both
    // bubble, while a redelivery of the SAME messageId collapses. An ack with
    // no identity (event-only callers) keeps the content key and its 60 s
    // window, exactly as before.
    const sourceId = typeof sourceMessageId === 'string' && sourceMessageId.trim() ? sourceMessageId.trim() : '';
    const ackContentKey = sourceId
        ? `id:${shortHash(`${host.instanceId}:${sourceId}`, 24)}`
        : shortHash(`${host.instanceId}:${content}`, 24);
    const lastAckAt = host.recentUserInputAcks.get(ackContentKey);
    if (lastAckAt !== undefined && receivedAt - lastAckAt <= USER_INPUT_ACK_DEDUP_WINDOW_MS) {
        // Refresh the timestamp so a steady stream of redeliveries keeps
        // collapsing, and prune stale entries to bound the map size.
        host.recentUserInputAcks.set(ackContentKey, receivedAt);
        pruneRecentUserInputAcks(host, receivedAt);
        return;
    }
    host.recentUserInputAcks.set(ackContentKey, receivedAt);
    pruneRecentUserInputAcks(host, receivedAt);

    host.lastAcknowledgedUserInputAt = receivedAt;
    host.lastAcknowledgedInputMessageId = sourceId || undefined;
    host.lastAcknowledgedTurnOwner = undefined;
    if (host.type === 'codex-cli') {
        try { host.lastAcknowledgedTurnOwner = JSON.stringify([host.completingTurnTaskId?.(), host.currentAttemptRef?.() ?? null]); }
        catch { /* No assignment proof: preserve the ACK, grant no native idle veto. */ }
    }
    host.lastAcknowledgedInputDigest = typeof input === 'string' || input.parts.every(part => part.type === 'text')
        ? shortHash(content, 64) : undefined;
    // The runtimeMessages dedupKey stays per-call unique (includes receivedAt)
    // so a genuine resend of the same text after the window appends a fresh
    // bubble; redelivery within the window is already suppressed above.
    const dedupKey = `user_input_ack:${shortHash(`${host.instanceId}:${content}:${receivedAt}${sourceId ? `:${sourceId}` : ''}`, 24)}`;
    appendRuntimeMessage(host, buildChatMessage({
        role: 'user',
        senderName: 'User',
        kind: 'standard',
        content,
        receivedAt,
        timestamp: receivedAt,
        source: 'runtime_input_ack',
        meta: {
            runtimeInputAck: true,
            provider: host.type,
            workspace: host.workingDir,
            // D1/D2: the send-side identity (`mintMessageId`) of the message this
            // ack echoes, so the dashboard reconciles its optimistic bubble with
            // the ack by id instead of by content.
            ...(sourceId ? { sourceMessageId: sourceId } : {}),
            ...(receipt ? { outgoingReceipt: receipt } : {}),
        },
    } as ChatMessage), dedupKey);
}

/** Drop user-input ack entries older than the dedup window so the map can't grow unbounded. */
export function pruneRecentUserInputAcks(host: RuntimeMessagesHost, now: number): void {
    if (host.recentUserInputAcks.size <= 1) return;
    for (const [key, at] of host.recentUserInputAcks) {
        if (now - at > USER_INPUT_ACK_DEDUP_WINDOW_MS) host.recentUserInputAcks.delete(key);
    }
}
