/**
 * Native turn-terminal signal — the provider's OWN "this turn is over" record.
 *
 * WHY THIS EXISTS
 * ---------------
 * Completion detection historically inferred turn end from MESSAGE SHAPE: "is
 * the last user-facing bubble an assistant reply with non-empty text?" That
 * question is unanswerable for a turn that legitimately ends without an
 * assistant message — a turn terminated by a tool call, or one whose reply is
 * empty. Measured on 40 local codex rollouts: of 990 completed turns, 193
 * (19.5%) carried NO assistant text. Every one of those was unjudgeable by
 * shape, so the only thing that ever released them was a timeout. That is the
 * root of the infinite-generating class and the reason five separate
 * time-based escape hatches accumulated in this engine.
 *
 * Several CLIs already answer the question directly. codex writes an explicit
 * `task_complete` event (with `turn_id` and `last_agent_message`) as the final
 * record of every turn, plus `turn_aborted` for the cancelled case; across
 * those same 40 sessions 992 of 997 turns were explicitly terminated, the 5
 * exceptions being process crashes. The signal was always there — nothing read
 * it, and the codex reader actively DROPPED the assistant-less 193 because its
 * message builder discards empty content.
 *
 * DECLARATION, NOT HARDCODING
 * ---------------------------
 * The signal is described by the provider's manifest (`nativeHistory.
 * completionSignal`), never by provider-name branching here, so a new provider
 * gains native completion by declaring where its marker lives. `nativeHistory`
 * is an open object in the v1 CLI schema (`additionalProperties: true`), so
 * this needs no schema change. Providers that ship no such record (claude-cli
 * has no turn-terminal record type at all; hermes-cli has no native transcript)
 * simply declare nothing and keep the existing shape-inference path unchanged.
 *
 * This module is pure: it resolves a declaration and reads already-parsed
 * records. It performs no IO and knows no provider names.
 */

/** Manifest-declared shape of a provider's turn-terminal record. */
export interface NativeCompletionSignalSpec {
    /** Record type marking a normally-finished turn (codex: 'task_complete'). */
    recordType: string;
    /** Optional record type marking an aborted/cancelled turn (codex: 'turn_aborted'). */
    abortRecordType?: string;
    /** Payload field carrying the turn's final text, when the provider supplies one. */
    summaryField?: string;
    /** Payload field carrying the provider's own turn identity (codex: 'turn_id'). */
    turnIdField?: string;
}

/**
 * A terminal marker as surfaced by a native-history reader. Readers emit this
 * for EVERY terminal record — including one with no summary text, which is
 * precisely the case shape inference cannot see.
 */
export interface NativeTurnTerminalMarker {
    /** When the provider recorded the turn end. */
    receivedAt: number;
    /** Provider terminal disposition, including structured native failures. */
    outcome: 'completed' | 'aborted' | 'failed';
    /** Native task_started timestamp; 0 means ambiguous turn identity. */
    startedAt?: number;
    nativeSessionId?: string;
    /** Previous task_started in rollout file order (0 for the first turn). */
    previousStartedAt?: number;
    inputAt?: number;
    inputDigest?: string;
    /** Whether input provenance came from a turn-tagged response_item or a standalone user_message event. */
    inputSource?: 'response_item' | 'user_message';
    supersededAt?: number;
    /** Timestamp of the structured error that caused this terminal. */
    errorAt?: number;
    /** Closed error cause; provider/user message text is never classified here. */
    providerFailure?: import('@adhdev/mesh-shared').ProviderFailure;
    /** The turn's final text; EMPTY STRING is valid and means a tool-terminated / empty-reply turn. */
    summary: string;
    /** Provider-native turn identity, when declared and present. */
    turnId?: string;
}

/**
 * Reads a completionSignal declaration off a provider's nativeHistory block.
 * Returns null when the provider declares none — the signal-less path.
 */
export function resolveNativeCompletionSignalSpec(
    nativeHistory: unknown,
): NativeCompletionSignalSpec | null {
    if (!nativeHistory || typeof nativeHistory !== 'object') return null;
    const declared = (nativeHistory as Record<string, unknown>).completionSignal;
    if (!declared || typeof declared !== 'object') return null;
    const spec = declared as Record<string, unknown>;
    const recordType = typeof spec.recordType === 'string' ? spec.recordType.trim() : '';
    if (!recordType) return null;
    const abortRecordType = typeof spec.abortRecordType === 'string' ? spec.abortRecordType.trim() : '';
    const summaryField = typeof spec.summaryField === 'string' ? spec.summaryField.trim() : '';
    const turnIdField = typeof spec.turnIdField === 'string' ? spec.turnIdField.trim() : '';
    return {
        recordType,
        ...(abortRecordType ? { abortRecordType } : {}),
        ...(summaryField ? { summaryField } : {}),
        ...(turnIdField ? { turnIdField } : {}),
    };
}

/**
 * Provider types whose BUILT-IN daemon-side reader surfaces turn-terminal markers even
 * when the manifest carries no `completionSignal` block.
 *
 * This exists only because codex-cli@1.1.17 is already published to the registry, so
 * adding the declaration to its provider.v1.json would drift the channel bundleDigest and
 * require a version bump + republish (a release action). Once the declaration ships in the
 * manifest this set can be emptied without touching any consumer — every call site reads
 * through providerHasNativeTurnSignal / resolveNativeCompletionSignalSpec, never a
 * provider name.
 *
 * 'kimi' is here for the same reason: the daemon's built-in spec executor already
 * extracts kimi `turn.ended` markers (extractKimiTurnTerminalMarkers,
 * spec/native-history-executor.ts), and kimi's published manifest cannot be drifted
 * without a channel version bump.
 */
const BUILTIN_TURN_SIGNAL_PROVIDER_TYPES: ReadonlySet<string> = new Set(['codex-cli', 'kimi']);

/**
 * Whether this provider can answer "did the turn end?" authoritatively — either by
 * manifest declaration (the generic path a new provider uses) or via a built-in reader.
 *
 * False for claude-cli (its transcript has no turn-terminal record type at all) and
 * hermes-cli (no native transcript), which stay on message-shape inference.
 */
export function providerHasNativeTurnSignal(
    provider: { type?: string; nativeHistory?: unknown } | null | undefined,
): boolean {
    if (!provider) return false;
    if (resolveNativeCompletionSignalSpec(provider.nativeHistory)) return true;
    const type = typeof provider.type === 'string' ? provider.type.trim() : '';
    return !!type && BUILTIN_TURN_SIGNAL_PROVIDER_TYPES.has(type);
}

/**
 * Selects the terminal marker that proves THIS turn ended: the newest marker that
 * post-dates the turn start, mirroring the FALSE-IDLE turn-boundary rule so a PRIOR
 * turn's terminal record can never satisfy the gate for a new one — the
 * ANTIGRAVITY-PREMATURE-COMPLETION failure mode.
 *
 * With no known turn start the marker is REJECTED rather than accepted: an unscoped
 * terminal record is exactly the stale-tail evidence the turn-boundary guards exist
 * to refuse.
 */
export function selectTurnTerminalMarker(
    markers: readonly NativeTurnTerminalMarker[] | null | undefined,
    turnStartedAt: number | undefined,
    binding?: NativeCompletionBinding,
): NativeTurnTerminalMarker | null {
    if (!Array.isArray(markers) || markers.length === 0) return null;

    const startedAt = typeof turnStartedAt === 'number' && Number.isFinite(turnStartedAt) && turnStartedAt > 0
        ? turnStartedAt
        : 0;
    if (!startedAt) return null;

    if (binding) {
        if (binding.turnStartedAt !== startedAt || !binding.sessionId || !binding.nativeSessionId
            || !binding.inputDigest || !Number.isFinite(binding.inputAt) || binding.inputAt <= 0) return null;
        const submittedAt = binding.submittedAt;
        if (submittedAt === undefined && binding.inputAt > startedAt) return null;
        if (submittedAt !== undefined
            && !(Number.isFinite(submittedAt) && submittedAt > 0 && submittedAt <= startedAt)) return null;

        const matches = markers.filter(m => {
            if (m.nativeSessionId !== binding.nativeSessionId) return false;
            if (!m.turnId || (binding.nativeTurnId && m.turnId !== binding.nativeTurnId)) return false;
            if (m.inputDigest !== binding.inputDigest) return false;
            if (!Number.isFinite(m.inputAt) || (binding.nativeInputAt !== undefined && m.inputAt !== binding.nativeInputAt)) return false;
            if (!Number.isFinite(m.startedAt) || m.startedAt! <= 0 || m.startedAt! > m.inputAt! || m.startedAt! > startedAt) return false;
            if (!Number.isFinite(m.receivedAt) || m.inputAt! > m.receivedAt || m.receivedAt < startedAt || m.supersededAt !== undefined) return false;
            if (submittedAt === undefined) return m.startedAt! >= binding.inputAt && m.inputAt! >= binding.inputAt;
            // The submitted body can only own the first native turn started
            // after its submit key. The tagged response item has to belong to
            // that turn and already exist by ACK or observed consumption.
            return m.startedAt! >= submittedAt && m.previousStartedAt !== undefined
                && m.previousStartedAt >= 0 && m.previousStartedAt < submittedAt
                && m.inputSource === 'response_item' && m.inputAt! <= Math.max(binding.inputAt, startedAt);
        });
        return matches.length === 1 ? matches[0]! : null;
    }
    for (let i = markers.length - 1; i >= 0; i--) {
        const m = markers[i];
        if (!m) continue;
        if (!Number.isFinite(m.receivedAt) || m.receivedAt < startedAt) continue;
        if (m.startedAt !== undefined && (!Number.isFinite(m.startedAt) || m.startedAt < startedAt)) continue;
        return m;
    }
    return null;
}

/** Bound only from this instance's acknowledged input and captured attempt, never a time tolerance. */
export interface NativeCompletionBinding {
    sessionId: string;
    nativeSessionId: string;
    turnStartedAt: number;
    inputAt: number;
    inputDigest: string;
    nativeTurnId?: string;
    /** Exact source messageId of the ACK that established this binding. */
    inputMessageId?: string;
    /** Timestamp of an acknowledged PTY submit for this exact input. */
    submittedAt?: number;
    nativeInputAt?: number;
    attemptRef: import('@adhdev/mesh-shared').TurnAttemptRef | null;
}


export interface NativeInputWrite {
    messageId: string;
    inputDigest: string;
    nativeSessionId?: string;
    owner: string;
    submit?: { submittedAt: number; isCurrent(): boolean };
}

export function nativeInputSubmittedAt(
    write: NativeInputWrite | undefined,
    binding: NativeCompletionBinding,
    owner: string,
): number | undefined {
    if (!binding.inputMessageId || !write || write.messageId !== binding.inputMessageId
        || write.inputDigest !== binding.inputDigest || write.owner !== owner
        || (write.nativeSessionId && write.nativeSessionId !== binding.nativeSessionId)
        || !write.submit || !Number.isFinite(write.submit.submittedAt) || write.submit.submittedAt <= 0
        || write.submit.submittedAt > binding.turnStartedAt || !write.submit.isCurrent()) return undefined;
    return write.submit.submittedAt;
}
