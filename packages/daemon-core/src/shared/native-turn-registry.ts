/**
 * Neutral registry of "what does the provider's own turn lifecycle say right now".
 *
 * A provider adapter (providers/spec/native-turn-hold.ts, Codex rollout) registers a peek
 * function per session; mesh health consumers (mesh/**, which may not value-import providers/**)
 * read it here. 'unknown' = no evidence (no registration, unmapped transcript, stale transcript).
 */
export type NativeTurnState = 'open' | 'closed' | 'unknown';
const peeks = new Map<string, () => NativeTurnState>();
const rolloutIds = new Map<string, () => string | undefined>();

export function registerNativeTurnPeek(sessionId: string, peek: () => NativeTurnState, rolloutSessionId?: () => string | undefined): void {
    peeks.set(sessionId, peek);
    if (rolloutSessionId) rolloutIds.set(sessionId, rolloutSessionId);
    if (peeks.size > 200) {
        const oldest = peeks.keys().next().value!;
        peeks.delete(oldest);
        rolloutIds.delete(oldest);
    }
}
export function unregisterNativeTurnPeek(sessionId: string): void { peeks.delete(sessionId); rolloutIds.delete(sessionId); }

/**
 * Provider-native session id of the OWNER-CONFIRMED transcript the adapter's
 * turn hold resolved for this session (same instance-claim resolution the chat
 * reader uses). undefined = unmapped/ambiguous; never throws.
 */
export function nativeRolloutSessionIdFor(sessionId: string | undefined): string | undefined {
    if (!sessionId) return undefined;
    try { return rolloutIds.get(sessionId)?.() || undefined; } catch { return undefined; }
}

/** Fresh native evidence for a session; never throws. */
export function nativeTurnStateFor(sessionId: string | undefined): NativeTurnState {
    if (!sessionId) return 'unknown';
    try { return peeks.get(sessionId)?.() ?? 'unknown'; } catch { return 'unknown'; }
}
