import type { TurnAttemptRef } from '@adhdev/mesh-shared';
import type { CompletedDebouncePending } from '../cli-provider-instance-types.js';
import { nativeInputSubmittedAt, selectTurnTerminalMarker, type NativeCompletionBinding, type NativeInputWrite, type NativeTurnTerminalMarker } from '../../chat/native-turn-signal.js';

export interface CompletionBindingHost {
    instanceId: string;
    type?: string;
    adapter?: { getInteractivePromptTransport?(): string | null; getStatus?: unknown };
    providerSessionId?: string;
    generatingStartedAt: number;
    lastAcknowledgedUserInputAt: number;
    lastAcknowledgedInputDigest?: string;
    lastAcknowledgedInputMessageId?: string;
    lastAcknowledgedTurnOwner?: string;
    trackedNativeInputMessageId?: string;
    lastNativeInputWrite?: NativeInputWrite;
    disposed?: boolean;
    completingTurnTaskId?(): string | undefined;
    currentAttemptRef?(): TurnAttemptRef | null;
    currentDispatchMessageId?(): string | null;
    lastNativeTurnTerminalMarkers?: NativeTurnTerminalMarker[] | null;
}
function expectedTurnOwner(host: CompletionBindingHost): string {
    return JSON.stringify([host.completingTurnTaskId?.(), host.currentAttemptRef?.() ?? null]);
}
function acknowledgedTurnOwnerMatches(host: CompletionBindingHost): boolean {
    if (host.lastAcknowledgedTurnOwner === undefined) return true;
    return host.lastAcknowledgedTurnOwner === expectedTurnOwner(host);
}
function requiresNativeWrite(host: CompletionBindingHost, messageId?: string): boolean {
    return host.type === 'codex-cli' && host.adapter?.getInteractivePromptTransport?.() !== 'wire' && Boolean(host.currentDispatchMessageId?.()
        || (messageId && (host.trackedNativeInputMessageId === messageId || host.lastNativeInputWrite?.messageId === messageId)));
}

function boundSubmitTime(host: CompletionBindingHost, binding: NativeCompletionBinding): number | undefined {
    const owner = expectedTurnOwner(host);
    if (host.lastAcknowledgedTurnOwner !== owner) return undefined;
    const dispatchId = host.currentDispatchMessageId?.();
    if ((binding.attemptRef || host.completingTurnTaskId?.()) && (!dispatchId || dispatchId !== binding.inputMessageId)) return undefined;
    return nativeInputSubmittedAt(host.lastNativeInputWrite, binding, owner);
}

export function captureCompletionIdentity(host: CompletionBindingHost, pending: CompletedDebouncePending): void {
    if (pending.capturedAttemptRef === undefined) {
        const current = host.currentAttemptRef?.();
        pending.capturedAttemptRef = current ? { ...current } : null;
        if (host.lastAcknowledgedInputDigest && acknowledgedTurnOwnerMatches(host)) pending.capturedCompletionInput = {
            inputAt: host.lastAcknowledgedUserInputAt, inputDigest: host.lastAcknowledgedInputDigest,
            taskId: host.completingTurnTaskId?.(),
            ...(host.lastAcknowledgedInputMessageId ? { messageId: host.lastAcknowledgedInputMessageId } : {}),
        };
    }
    const input = pending.capturedCompletionInput;
    if (pending.completionBinding || !input || !host.providerSessionId || !pending.turnStartedAt
        || host.disposed || pending.turnStartedAt !== host.generatingStartedAt
        || input.inputAt !== host.lastAcknowledgedUserInputAt || input.inputDigest !== host.lastAcknowledgedInputDigest
        || (input.messageId ?? undefined) !== (host.lastAcknowledgedInputMessageId ?? undefined)
        || input.taskId !== host.completingTurnTaskId?.()
        || !acknowledgedTurnOwnerMatches(host)
        || JSON.stringify(pending.capturedAttemptRef) !== JSON.stringify(host.currentAttemptRef?.() ?? null)
        || !Number.isFinite(input.inputAt) || input.inputAt <= 0) return;
    const binding: NativeCompletionBinding = {
        sessionId: host.instanceId, nativeSessionId: host.providerSessionId,
        turnStartedAt: pending.turnStartedAt, inputAt: input.inputAt, inputDigest: input.inputDigest,
        inputMessageId: input.messageId, attemptRef: pending.capturedAttemptRef,
    };
    if (requiresNativeWrite(host, input.messageId)) {
        const submittedAt = boundSubmitTime(host, binding);
        if (submittedAt === undefined) return;
        binding.submittedAt = submittedAt;
    } else if (input.inputAt > pending.turnStartedAt) return;
    pending.completionBinding = binding;
}
export function completionIdentityCurrent(host: CompletionBindingHost, pending: CompletedDebouncePending): boolean {
    const b = pending.completionBinding;
    if (!b || host.disposed || b.sessionId !== host.instanceId || b.nativeSessionId !== host.providerSessionId
        || b.turnStartedAt !== host.generatingStartedAt || b.inputAt !== host.lastAcknowledgedUserInputAt
        || b.inputDigest !== host.lastAcknowledgedInputDigest
        || (b.inputMessageId ?? undefined) !== (host.lastAcknowledgedInputMessageId ?? undefined)
        || !acknowledgedTurnOwnerMatches(host)
        || (pending.taskId && host.completingTurnTaskId && host.completingTurnTaskId() !== pending.taskId)
        || JSON.stringify(b.attemptRef) !== JSON.stringify(host.currentAttemptRef?.() ?? null)) return false;
    if (requiresNativeWrite(host, b.inputMessageId)) {
        const submittedAt = boundSubmitTime(host, b);
        if (submittedAt === undefined || submittedAt !== b.submittedAt) return false;
    } else if (b.submittedAt !== undefined) return false;
    return true;
}
export function boundCompletionMarker(host: CompletionBindingHost, pending: CompletedDebouncePending): NativeTurnTerminalMarker | null {
    captureCompletionIdentity(host, pending);
    if (!completionIdentityCurrent(host, pending)) return null;
    const marker = selectTurnTerminalMarker(host.lastNativeTurnTerminalMarkers, pending.turnStartedAt, pending.completionBinding);
    if (marker && marker.receivedAt > Date.now()) return null;
    if (marker) {
        pending.completionBinding!.nativeTurnId = marker.turnId;
        pending.completionBinding!.nativeInputAt = marker.inputAt;
    }
    return marker;
}
