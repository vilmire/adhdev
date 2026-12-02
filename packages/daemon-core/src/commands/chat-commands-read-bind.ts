/**
 * chat-commands-read-bind — the ONE place that decides whether a provider-native
 * read proved a conversation to be this session's own, and records the bind.
 *
 * chat_history (dashboard paging) and read_chat (remote-assistant project_read,
 * mesh reads) both need it. They used to differ: only chat_history bound an
 * unbound live codex session, so read_chat served a frozen PTY screen for
 * 15-25 min until someone opened the session in the dashboard. Both now go
 * through `decideNativeHistoryBind` so the gates cannot drift:
 *   - source must be 'provider-native' and the mapping safe;
 *   - a workspace-latest pick (codex / antigravity) binds ONLY when the owner
 *     token confirmed it (ownerConfirmed) — a bare recency pick could be a
 *     co-located replica's rollout (cross-session crosswire).
 */

import type { CommandHelpers } from './handler.js';
import type { ChatMessage } from '../types.js';
import type { ProviderModule } from '../providers/contracts.js';
import { normalizeAndFilterNativeHistory, readHistorySessionIdFromMessages } from './chat-commands-read-native-normalize.js';
import {
    effectiveReadSessionId, hasSafeNativeHistoryMapping, readCliProviderNativeHistoryAsync,
    sessionSpawnEnvFromAdapter, sessionStartedAtMsFromRegistry,
} from './chat-commands-read-native.js';
import { recordBoundProviderSessionId, resolveNativeHistoryReadSession } from './chat-commands-read-session-id.js';

export interface NativeHistoryBindDecision {
    messages: ChatMessage[];
    lookup: 'workspace' | 'session';
    historyProviderSessionId: string | undefined;
    safeMapping: boolean;
    nativeSelected: boolean;
    /** Non-empty only when ownership, mapping and source are all proven. */
    bindId: string;
}

export function decideNativeHistoryBind(
    h: CommandHelpers,
    agentStr: string,
    args: any,
    result: any,
    ctx: { effectiveHistorySessionId?: string; workspace?: string },
): NativeHistoryBindDecision {
    const lookup = result?.lookup === 'workspace' ? 'workspace' : 'session';
    const messages = Array.isArray(result?.messages)
        ? normalizeAndFilterNativeHistory(h, agentStr, args, result.messages as ChatMessage[], result?.providerSessionId)
        : [];
    const historyProviderSessionId = typeof result?.providerSessionId === 'string'
        ? result.providerSessionId
        : readHistorySessionIdFromMessages(messages) || ctx.effectiveHistorySessionId;
    // A Codex or antigravity workspace-latest read still surfaces the on-disk uuid,
    // but it is only safe to persist / trust when OWNER-token-confirmed.
    const resolved = typeof result?.providerSessionId === 'string' ? result.providerSessionId.trim() : '';
    const workspaceLookup = lookup === 'workspace';
    const ownerConfirmed = result?.ownerConfirmed === true;
    const ownerConfirmedUuid = ownerConfirmed && typeof historyProviderSessionId === 'string' && historyProviderSessionId.trim()
        ? historyProviderSessionId.trim()
        : '';
    const unconfirmedWorkspaceLatest = (agentStr === 'codex-cli' || agentStr === 'antigravity-cli')
        && workspaceLookup && !ownerConfirmedUuid;
    const safeMapping = !unconfirmedWorkspaceLatest && hasSafeNativeHistoryMapping({
        historySessionId: ownerConfirmedUuid || (workspaceLookup ? undefined : ctx.effectiveHistorySessionId),
        providerSessionId: ownerConfirmedUuid || (workspaceLookup ? undefined : historyProviderSessionId),
        workspace: ctx.workspace,
        nativeMessages: messages,
    });
    const nativeSelected = result?.source === 'provider-native' && safeMapping;
    const bindId = nativeSelected && resolved && (!workspaceLookup || ownerConfirmed) ? resolved : '';
    return { messages, lookup, historyProviderSessionId, safeMapping, nativeSelected, bindId };
}

export function applyNativeHistoryBind(h: CommandHelpers, args: any, decision: NativeHistoryBindDecision): void {
    if (decision.bindId) {
        recordBoundProviderSessionId(h, effectiveReadSessionId(h, args?.targetSessionId), decision.bindId);
    }
}

/** Re-scan at most this often per unbound session (read_chat is polled). */
export const UNBOUND_BIND_PROBE_INTERVAL_MS = 15_000;
const lastProbeAtBySession = new Map<string, number>();
export function __resetUnboundBindProbeThrottleForTest(): void { lastProbeAtBySession.clear(); }

/**
 * read_chat for a live CLI session whose provider id is not bound yet: run the
 * same owner-confirmed workspace resolution chat_history runs and, when it
 * proves the rollout is this session's own, bind it. Returns the bound id.
 * Throttled per session; a failed/unconfirmed attempt binds nothing.
 */
export async function bindUnboundLiveCliProviderSession(h: CommandHelpers, args: any, opts: {
    agentStr: string;
    provider?: ProviderModule;
    workspace?: string;
    limit?: number;
}): Promise<string | undefined> {
    const sid = effectiveReadSessionId(h, args?.targetSessionId);
    if (!sid) return undefined;
    const now = Date.now();
    const last = lastProbeAtBySession.get(sid);
    if (last !== undefined && now - last < UNBOUND_BIND_PROBE_INTERVAL_MS) return undefined;
    lastProbeAtBySession.set(sid, now);
    if (lastProbeAtBySession.size > 500) lastProbeAtBySession.delete(lastProbeAtBySession.keys().next().value!);
    const { provider, agentStr, workspace } = opts;
    if (!workspace) return undefined;
    // Same identity args as chat_history: the runtime id is dropped (runtime fallback)
    // so pin / owner-confirmed workspace resolution engages.
    const { isRuntimeFallback, pinnedProviderSessionId, effectiveHistorySessionId } =
        resolveNativeHistoryReadSession(args, sid);
    try {
        const result = await readCliProviderNativeHistoryAsync(agentStr, {
            canonicalHistory: provider?.nativeHistory,
            historySessionId: effectiveHistorySessionId,
            workspace,
            offset: 0,
            limit: Math.max(1, opts.limit ?? 5),
            excludeRecentCount: 0,
            historyBehavior: provider?.historyBehavior,
            scripts: provider?.scripts as any,
            sessionStartedAtMs: sessionStartedAtMsFromRegistry(h, args?.targetSessionId),
            envOverrides: sessionSpawnEnvFromAdapter(h, args?.targetSessionId),
            instanceId: sid,
            pinnedProviderSessionId,
            allowWorkspaceLatestFallback: !pinnedProviderSessionId && isRuntimeFallback,
        });
        const decision = decideNativeHistoryBind(h, agentStr, args, result, { effectiveHistorySessionId, workspace });
        if (!decision.bindId) return undefined;
        applyNativeHistoryBind(h, args, decision);
        lastProbeAtBySession.delete(sid);
        return decision.bindId;
    } catch {
        return undefined;
    }
}
