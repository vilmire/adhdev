import { createHash } from 'node:crypto';
/** File-order provenance, shared by both Codex rollout readers. Only acknowledged whole-input digests establish response-item ownership. */
import type { NativeTurnTerminalMarker } from '../../chat/native-turn-signal.js';
import type { ProviderFailure } from '@adhdev/mesh-shared';

export interface CodexOpenTurn {
    nativeSessionId?: string;
    turnId: string;
    startedAt: number;
    inputAt: number;
    inputDigest: string;
}

export function createCodexTurnProvenance(nativeSessionId?: string, acknowledgedInputDigest?: string) {
    let current: {
        id: string;
        startedAt: number;
        previousStartedAt?: number;
        errorAt?: number;
        failure?: ProviderFailure;
        inputAt?: number;
        inputDigest?: string;
        inputSource?: 'response_item' | 'user_message';
        activityBeforeInput?: boolean;
    } | undefined;
    let last: NativeTurnTerminalMarker | undefined;
    let previousStartedAt: number | undefined = 0;
    const seenTurns = new Set<string>();
    const observe = (payload: Record<string, unknown>, at: number, marker?: NativeTurnTerminalMarker): NativeTurnTerminalMarker | undefined => {
        const id = marker?.turnId ?? (typeof payload.turn_id === 'string' ? payload.turn_id.trim() : '');
        if (payload.type === 'task_started') {
            if (last) last.supersededAt = at;
            const knownStart = id && !seenTurns.has(id) && at > 0 && (previousStartedAt === undefined || at >= previousStartedAt);
            current = { id, startedAt: knownStart ? at : 0, previousStartedAt };
            if (id) seenTurns.add(id);
            // An unknown or out-of-order intervening start cannot serve as a
            // prior-turn fence for a subsequent response.
            previousStartedAt = knownStart ? at : undefined;
        }
        if (current && current.inputSource !== 'response_item' && (
            (payload.type === 'message' && payload.role === 'assistant')
            || payload.type === 'agent_message'
            || payload.type === 'function_call'
            || payload.type === 'custom_tool_call'
        )) {
            current.activityBeforeInput = true;
        }
        // response_item includes environment/context messages too. Only an
        // acknowledged whole input explicitly tagged with this native turn_id
        // establishes response_item provenance.
        if (payload.type === 'message' && payload.role === 'user' && acknowledgedInputDigest && current) {
            const meta = payload.internal_chat_message_metadata_passthrough as { turn_id?: string } | undefined;
            if (!current.id || meta?.turn_id !== current.id) return undefined;
            const blocks = Array.isArray(payload.content) ? payload.content : [];
            const text = typeof payload.content === 'string' ? payload.content
                : blocks.filter(b => b?.type === 'input_text' && typeof b.text === 'string').map(b => b.text).join('\n');
            const trimmed = text.trim();
            if (!trimmed) return undefined;
            // Provider context envelopes are not task inputs, even when emitted
            // inside the same native turn. Do not digest/bind those records.
            if (/^<(environment_context|context)>[\s\S]*<\/\1>\s*$/.test(trimmed)) return undefined;
            if (current.activityBeforeInput || current.startedAt <= 0 || at < current.startedAt) {
                current.startedAt = 0; // Late feedback or invalid ordering cannot bind this turn.
                return undefined;
            }
            const digest = createHash('sha256').update(trimmed).digest('hex');
            if (digest !== acknowledgedInputDigest || (current.inputDigest && current.inputDigest !== digest)) {
                // Any non-context user input with a different digest belongs to another prompt;
                // neither an earlier turn nor late feedback injected into it may inherit ownership.
                current.startedAt = 0;
                return undefined;
            }
            if (current.inputSource === 'response_item') {
                current.startedAt = 0;
                return undefined;
            }
            current.inputAt = at;
            current.inputDigest = digest;
            current.inputSource = 'response_item';
            return undefined;
        }
        if (payload.type === 'user_message' && current && (!id || id === current.id) && typeof payload.message === 'string') {
            const digest = createHash('sha256').update(payload.message.trim()).digest('hex');
            if (current.activityBeforeInput || current.startedAt <= 0 || at < current.startedAt) {
                current.startedAt = 0;
            } else if ((current.inputDigest && current.inputDigest !== digest) || (acknowledgedInputDigest && digest !== acknowledgedInputDigest)) {
                current.startedAt = 0;
            } else if (!current.inputAt) {
                current.inputAt = at;
                current.inputDigest = digest;
                current.inputSource = 'user_message';
            }
        }
        if (marker && current && ((id && current.id && id !== current.id) || (!id && current.id))) return { ...marker, startedAt: 0 };
        if (payload.type === 'error' && current && at < current.startedAt) {
            if (at <= 0) current.startedAt = 0; // Missing error time makes attribution ambiguous.
            else return undefined; // A delayed error from before this native start.
        }
        const error = payload.error;
        if ((payload.type === 'error' || marker) && error && typeof error === 'object') {
            const code = (error as Record<string, unknown>).codex_error_info ?? (error as Record<string, unknown>).type;
            const failure: ProviderFailure = code === 'usage_limit_exceeded' ? 'usage_limit_exceeded'
                : code === 'server_overloaded' ? 'server_overloaded'
                : code === 'auth_failed' || code === 'authentication_error' || code === 'unauthorized' ? 'auth_failed'
                : 'provider_error';
            if (current && (!id || id === current.id)) {
                current.failure = failure;
                current.errorAt = at;
            } else if (!marker && !current) {
                current = { id, startedAt: 0, failure, errorAt: at };
            } else if (marker) {
                return { ...marker, outcome: 'failed', providerFailure: failure, errorAt: at };
            }
        }
        if (!marker) return undefined;
        // A late terminal of another turn cannot inherit this turn's start or error.
        const result = { ...marker, ...(current ? { startedAt: current.startedAt, ...(Number.isFinite(current.previousStartedAt) ? { previousStartedAt: current.previousStartedAt } : {}), inputAt: current.inputAt, inputDigest: current.inputDigest, ...(current.inputSource ? { inputSource: current.inputSource } : {}) } : {}), nativeSessionId,
            ...(current?.failure && (!marker.summary || payload.error) ? { outcome: 'failed' as const, providerFailure: current.failure, errorAt: current.errorAt } : {}) };
        last = result;
        current = undefined;
        return result;
    };
    return Object.assign(observe, { openTurn: (): CodexOpenTurn | undefined =>
        current && current.id && current.startedAt > 0 && current.inputAt && current.inputDigest && !current.failure
            ? { nativeSessionId, turnId: current.id, startedAt: current.startedAt,
                inputAt: current.inputAt, inputDigest: current.inputDigest } : undefined });
}
