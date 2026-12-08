/**
 * Remote assistant ("external agent") channel — daemon side.
 * Design: docs/design/2026-11-29-assistant-external-agent-channel.md §4.1, §5.1, §8b.
 *
 *   assistant_remote_tools        {scopes}                            → {success, tools: string[]}
 *   assistant_remote_call         {tool, arguments, scopes, client}   → {success, result}
 *   assistant_remote_policy_get   {}                                  → {success, ownerTools, available}
 *   assistant_remote_policy_set   {ownerTools: string[]}              → {success, ownerTools}
 *
 * ★Ingress rules (a remote agent can be prompt-injected, so the door is narrow):
 *  - The first two accept ONLY source `external_agent` — stamped by the server's relay frame (or the
 *    standalone HTTP transport). The cloud transport maps `external_agent` to `ws` for every other command,
 *    and the router refuses `external_agent` for any spec that does not name it.
 *  - `assistant_remote_call` is the ONLY place that runs an assistant verb with source `external_agent`
 *    (in-process, `ctx.execute`). The verbs accept that source only for tools that have a remote tier
 *    (mesh-shared `assistant-remote-tiers.ts`; derived in `withExternalAgentSources`).
 *  - Strict arguments: exactly the four keys; `arguments` must be a plain object without router-internal
 *    (`_…`) keys, credentials or session ids. The remote caller's tier/scope claims are RE-CHECKED here and
 *    owner-tier tools additionally against this daemon's own `remoteOwnerTools` — never only the server's copy.
 *  - Owner-tier calls: 3/min and 50/day, `assistant_action` once per 10 s per target session, and every
 *    call (success or failure) emits `agent:remote_owner_action` (tool, ok, ids — no text).
 *  - Per client 30/min + 2000/day for every call, `project_send` 6/min + 200/day (the server limits too).
 *  - Responses are capped at 64 KB (a truncation marker replaces the tail).
 */
import {
    ASSISTANT_TOOL_VERBS,
    ASSISTANT_REMOTE_CALL_COMMAND,
    ASSISTANT_REMOTE_POLICY_GET_COMMAND,
    ASSISTANT_REMOTE_POLICY_SET_COMMAND,
    ASSISTANT_REMOTE_TOOLS_COMMAND,
    EXTERNAL_AGENT_SOURCE,
    checkRemoteInvocation,
    fitJsonToBytes,
    isAssistantRemoteScope,
    isAssistantTool,
    isRemoteForbiddenArgKey,
    ownerTierTools,
    remoteDroppedArgs,
    remoteTierOf,
    toolsAllowedFor,
    type AssistantTool,
    type VerifiedOwnerDecisionConfirmation,
} from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import { isExternalAgentIngress } from '../command-args.js';
import { stripRouterInternalArgs } from '../router-internal-args.js';
import type { CommandRouterResult } from '../router.js';
import { getAssistantRegistry } from '../../assistant/assistant-registry.js';
import { sanitizeExternalClientName } from '../../assistant/external-agent/client-label.js';
import {
    parseVerifiedOwnerDecisionConfirmation,
    sanitizeConfirmationCandidate,
} from '../../assistant/external-agent/owner-confirmation.js';
import {
    REMOTE_CALL_LIMIT,
    REMOTE_OWNER_LIMIT,
    REMOTE_PROJECT_SEND_LIMIT,
    getRemoteRateLimiter,
    type RateRefusal,
} from '../../assistant/external-agent/rate-limit.js';
import { notifyRemoteOwnerAction } from '../../approval-policy/push.js';
import { wideningOf } from '../../approval-policy/policy-store.js';
import { LOG } from '../../logging/logger.js';
import { readChange } from './approval-policy.js';
import { redactCredentials } from '../../assistant/store-guards.js';
import type { HighFamilyHandler } from './types.js';

const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TOOLS_KEYS = new Set(['scopes']);
const CALL_KEYS = new Set(['tool', 'arguments', 'scopes', 'client', 'ownerConfirmation']);
const CLIENT_KEYS = new Set(['id', 'name']);
/** Response ceiling for one remote call (design §3 "응답 크기 상한 64 KB"). */
export const REMOTE_RESPONSE_MAX_BYTES = 64 * 1024;
/** Request ceiling for the `arguments` object. */
const REMOTE_ARGUMENTS_MAX_BYTES = 128 * 1024;

function refuse(code: string, error: string, extra: Record<string, unknown> = {}): CommandRouterResult {
    return { success: false, code, error, ...extra };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}

/**
 * Prepare one result for the remote agent (design §6): credential-pattern matches are redacted
 * (the result leaves the daemon through the relay and on to the agent's provider), then past
 * 64 KB the body is replaced by a head slice plus an explicit marker.
 */
export function capRemoteResult(result: unknown, maxBytes: number = REMOTE_RESPONSE_MAX_BYTES): unknown {
    let json: string;
    try { json = JSON.stringify(result) ?? 'null'; } catch { return { truncated: true, text: 'result not serializable' }; }
    const masked = redactCredentials(json);
    if (masked.redacted > 0) {
        json = masked.text;
        // Patterns never span a JSON quote, so this parses; fall back to text if it ever does not.
        try { result = JSON.parse(json); } catch { result = { text: json }; }
    }
    // Leave room for the {success, result} envelope. Over budget, the biggest fields are dropped first (small
    // high-signal ones such as a project's ownerDecisions survive); a head cut is only the last resort — it lost
    // the decisions at the tail of a 71 KB project_status (2026-11-30).
    return fitJsonToBytes(result, maxBytes - 1024).value;
}

function readScopes(raw: unknown): string[] | string {
    if (!Array.isArray(raw)) return 'scopes must be an array';
    if (raw.length > 8) return 'too many scopes';
    const out: string[] = [];
    for (const s of raw) {
        if (!isAssistantRemoteScope(s)) return 'unknown scope';
        if (!out.includes(s)) out.push(s);
    }
    return out;
}

const remoteTools: HighFamilyHandler = async (_ctx, rawArgs) => {
    const raw = (rawArgs ?? {}) as Record<string, unknown>;
    if (!isExternalAgentIngress(raw)) return refuse('external_agent_required', 'only a remote assistant relay may use this command');
    const args = stripRouterInternalArgs(raw) as Record<string, unknown>;
    if (Object.keys(args).some((k) => !TOOLS_KEYS.has(k))) return refuse('invalid_args', 'unexpected fields');
    const scopes = readScopes(args.scopes);
    if (typeof scopes === 'string') return refuse('invalid_args', scopes);
    return { success: true, tools: toolsAllowedFor(scopes, getAssistantRegistry().remoteOwnerTools()) };
};

function targetSessionIdOf(tool: AssistantTool, args: Record<string, unknown>): string | undefined {
    const id = tool === 'assistant_action' ? args.targetSessionId : undefined;
    return typeof id === 'string' && ID_RE.test(id) ? id : undefined;
}

const remoteCall: HighFamilyHandler = async (ctx, rawArgs) => {
    const raw = (rawArgs ?? {}) as Record<string, unknown>;
    // Belt and braces on top of `sources`: the router-stamped source must be the relay's.
    if (!isExternalAgentIngress(raw)) return refuse('external_agent_required', 'only a remote assistant relay may use this command');
    const args = stripRouterInternalArgs(raw) as Record<string, unknown>;
    // Strict: the four keys and nothing else.
    if (Object.keys(args).some((k) => !CALL_KEYS.has(k))) return refuse('invalid_args', 'unexpected fields');
    const { tool, arguments: toolArgs, client } = args;
    if (typeof tool !== 'string' || !isAssistantTool(tool)) return refuse('tool_not_remote', 'unknown tool');
    if (!isPlainObject(toolArgs)) return refuse('invalid_args', 'arguments must be an object');
    if (!isPlainObject(client) || Object.keys(client).some((k) => !CLIENT_KEYS.has(k))
        || typeof client.id !== 'string' || !ID_RE.test(client.id) || typeof client.name !== 'string') {
        return refuse('invalid_args', 'client must be {id, name}');
    }
    const scopes = readScopes(args.scopes);
    if (typeof scopes === 'string') return refuse('invalid_args', scopes);
    const clientId = client.id;
    const clientName = sanitizeExternalClientName(client.name);

    // Reserved keys and keys the remote schema does not expose are refused, not ignored.
    const dropped = remoteDroppedArgs(tool);
    const badKey = Object.keys(toolArgs).find((k) => isRemoteForbiddenArgKey(k) || dropped.includes(k));
    if (badKey) return refuse('invalid_args', `argument '${badKey.slice(0, 40)}' is not accepted from a remote assistant`);
    if (Object.prototype.hasOwnProperty.call(toolArgs, 'confirmationReceipt')) {
        return refuse('invalid_args', 'confirmationReceipt must be redeemed by the authenticated server transport');
    }
    let ownerDecisionConfirmation: VerifiedOwnerDecisionConfirmation | undefined;
    if (args.ownerConfirmation !== undefined) {
        if (tool !== 'decision_answer') {
            return refuse('invalid_owner_confirmation', 'ownerConfirmation is only accepted for decision_answer');
        }
        const parsed = parseVerifiedOwnerDecisionConfirmation(args.ownerConfirmation, clientId);
        if (!parsed.ok) return refuse(parsed.code, parsed.error);
        ownerDecisionConfirmation = parsed.proof;
    }
    let serialized: string;
    try { serialized = JSON.stringify(toolArgs); } catch { return refuse('invalid_args', 'arguments must be JSON'); }
    if (Buffer.byteLength(serialized, 'utf8') > REMOTE_ARGUMENTS_MAX_BYTES) return refuse('arguments_too_large', 'arguments exceed 128 KB');

    const limiter = getRemoteRateLimiter();
    const limited = (r: { ok: true } | RateRefusal) => r.ok ? null : refuse('rate_limited', 'too many remote calls', { scope: r.scope, retryAfterSec: r.retryAfterSec });

    // Tier / scope / owner toggle: re-checked here against THIS daemon's own settings.
    const check = checkRemoteInvocation(tool, toolArgs, scopes, getAssistantRegistry().remoteOwnerTools());
    const tier = check.ok ? check.tier : remoteTierOf(tool, toolArgs);
    const isOwnerTier = tier === 'owner';
    const targetSessionId = targetSessionIdOf(tool, toolArgs);
    /** Owner-tier calls always tell the owner — including refusals. */
    const announce = (ok: boolean) => {
        if (!isOwnerTier) return;
        notifyRemoteOwnerAction({ tool, ok, ...(targetSessionId ? { targetSessionId } : {}), clientId });
        LOG.info('AssistantRemote', `owner-tier call tool=${tool} ok=${ok} client=${clientId}${targetSessionId ? ` session=${targetSessionId}` : ''}`);
    };
    const done = (result: CommandRouterResult): CommandRouterResult => { announce(result.success === true); return result; };

    const callLimit = limited(limiter.take(`call:${clientId}`, REMOTE_CALL_LIMIT, 'client_calls'));
    if (callLimit) return done(callLimit);
    if (!check.ok) return done(refuse(check.code, check.code === 'owner_tool_disabled' ? 'the owner has not enabled this tool for remote assistants on this machine' : 'this tool is not available with the granted scopes'));

    if (tool === 'approval_policy' && tier === 'owner') {
        // Remotely `set` may only NARROW: any class turned (or kept) ON that is not already effectively on is refused.
        if (wideningOf(readChange(toolArgs)).length > 0) return done(refuse('widening_not_allowed_remotely', 'a remote assistant can only narrow the approval policy'));
    }
    if (tool === 'project_send') {
        const sendLimit = limited(limiter.take(`send:${clientId}`, REMOTE_PROJECT_SEND_LIMIT, 'project_send'));
        if (sendLimit) return done(sendLimit);
    }
    if (isOwnerTier) {
        const ownerLimit = limited(limiter.take('owner', REMOTE_OWNER_LIMIT, 'owner_tier'));
        if (ownerLimit) return done(ownerLimit);
        if (tool === 'assistant_action') {
            const sessionLimit = limited(limiter.takeAction(`${String(toolArgs.meshId ?? '')}::${String(toolArgs.targetSessionId ?? '')}`));
            if (sessionLimit) return done(sessionLimit);
        }
    }

    let verbResult: CommandRouterResult;
    try {
        verbResult = await ctx.execute(ASSISTANT_TOOL_VERBS[tool], JSON.parse(serialized), EXTERNAL_AGENT_SOURCE, {
            inProcess: true,
            externalClient: { id: clientId, name: clientName },
            ...(ownerDecisionConfirmation ? { ownerDecisionConfirmation } : {}),
        });
    } catch (e) {
        return done(refuse('remote_call_failed', (e as Error)?.message ?? 'call failed'));
    }
    const ok = verbResult?.success === true;
    announce(ok);
    if (!ok) {
        // Hoist the refusal's public fields so no relay has to dig into `result` to say why.
        const r = (verbResult ?? {}) as Record<string, unknown>;
        const hoisted: Record<string, unknown> = {};
        for (const k of ['code', 'error', 'action', 'host'] as const) if (typeof r[k] === 'string') hoisted[k] = redactCredentials((r[k] as string).slice(0, 500)).text;
        if (r.code === 'decision_created_by_remote_agent') {
            const candidate = sanitizeConfirmationCandidate(r.confirmationCandidate);
            if (candidate) hoisted.confirmationCandidate = candidate;
        }
        return { success: false, ...hoisted, result: capRemoteResult(verbResult) };
    }
    return { success: ok, result: capRemoteResult(verbResult) };
};

/** The owner-tool toggle list and the owner-tier tools it may name (shared by the dashboard command and the assistant's `remote_assistant` tool). */
export function remoteOwnerToolsView(): { ownerTools: string[]; available: AssistantTool[] } {
    return { ownerTools: getAssistantRegistry().remoteOwnerTools(), available: ownerTierTools() };
}

/**
 * Validate and store the owner-tool toggle list (replace semantics). The CALLER decides who may call this
 * (dashboard owner command, or the assistant on the owner's words when turning something on).
 */
export function applyRemoteOwnerTools(list: unknown):
    | { ok: true; before: string[]; ownerTools: string[]; enabled: string[] }
    | { ok: false; result: CommandRouterResult } {
    if (!Array.isArray(list) || list.length > 32 || !list.every((t) => typeof t === 'string')) {
        return { ok: false, result: refuse('invalid_args', 'ownerTools must be an array of tool names') };
    }
    const available = new Set<string>(ownerTierTools());
    const unknown = (list as string[]).filter((t) => !available.has(t));
    if (unknown.length > 0) return { ok: false, result: refuse('invalid_args', 'ownerTools may only name owner-tier tools', { unknown: unknown.slice(0, 8), available: ownerTierTools() }) };
    const before = getAssistantRegistry().remoteOwnerTools();
    const ownerTools = getAssistantRegistry().setRemoteOwnerTools(list as string[]);
    // Audit (tool names only): who may drive the owner's approvals is a trust decision worth a log line.
    LOG.info('AssistantRemote', `remote owner tools ${before.join(',') || '(none)'} -> ${ownerTools.join(',') || '(none)'}`);
    return { ok: true, before, ownerTools, enabled: ownerTools.filter((t) => !before.includes(t)) };
}

const policyGet: HighFamilyHandler = async () => ({ success: true, ...remoteOwnerToolsView() });

const policySet: HighFamilyHandler = async (_ctx, rawArgs) => {
    const raw = (rawArgs ?? {}) as Record<string, unknown>;
    const args = stripRouterInternalArgs(raw) as Record<string, unknown>;
    if (Object.keys(args).some((k) => k !== 'ownerTools')) return refuse('invalid_args', 'unexpected fields');
    const applied = applyRemoteOwnerTools(args.ownerTools);
    if (!applied.ok) return applied.result;
    return { success: true, ownerTools: applied.ownerTools, available: ownerTierTools() };
};

export const assistantExternalAgentHandlers = {
    [ASSISTANT_REMOTE_TOOLS_COMMAND]: remoteTools,
    [ASSISTANT_REMOTE_CALL_COMMAND]: remoteCall,
    [ASSISTANT_REMOTE_POLICY_GET_COMMAND]: policyGet,
    [ASSISTANT_REMOTE_POLICY_SET_COMMAND]: policySet,
};

/**
 * Owner commands: the dashboard only — P2P (cloud) or standalone. NOT `ws`: on the cloud daemon a
 * `ws` frame comes from the server, and these toggles are the daemon-side check that keeps a
 * compromised server from using owner-tier tools; the server must not be able to flip them
 * (the cloud dashboard sends commands over P2P only — CLAUDE.md transport policy).
 */
const OWNER_POLICY_SOURCES = ['p2p', 'standalone'] as const;

export const assistantExternalAgentSpecs = defineCommandSpecs('high', assistantExternalAgentHandlers, {
    [ASSISTANT_REMOTE_TOOLS_COMMAND]: { sources: [EXTERNAL_AGENT_SOURCE] },
    [ASSISTANT_REMOTE_CALL_COMMAND]: { sources: [EXTERNAL_AGENT_SOURCE] },
    [ASSISTANT_REMOTE_POLICY_GET_COMMAND]: { sources: [...OWNER_POLICY_SOURCES] },
    [ASSISTANT_REMOTE_POLICY_SET_COMMAND]: { sources: [...OWNER_POLICY_SOURCES] },
});
