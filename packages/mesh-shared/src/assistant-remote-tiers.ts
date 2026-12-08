/**
 * assistant-remote-tiers — which assistant tools a REMOTE agent (ChatGPT Dots
 * and the like, through the cloud `/mcp` relay or the standalone HTTP
 * transport) may call, and at what authority level.
 * Design: docs/design/2026-11-29-assistant-external-agent-channel.md §4.1, §8b.
 *
 * This is the one table. The remote server's `tools/list`, the daemon's
 * per-verb `external_agent` source allowance and the daemon's re-check of every
 * remote call all read it. A tool that is not in the table is NEVER remote
 * (default deny); the parity test fails when a new `ASSISTANT_TOOLS` entry is in
 * neither this table nor `ASSISTANT_NEVER_REMOTE_TOOLS`.
 *
 * Tiers and OAuth scopes:
 *   read  → `assistant:read`   (inspect projects, memory search, artifacts…)
 *   work  → `assistant:work`   (send to a project coordinator, notes, schedules…)
 *   owner → `assistant:owner`  (approvals, decision answers, session control…) —
 *           additionally needs the tool in the daemon's `remoteOwnerTools`
 *           toggle list (default empty); both must hold.
 */

import { ASSISTANT_TOOLS, ASSISTANT_TOOL_VERBS, type AssistantTool, type AssistantVerb } from './assistant-protocol'
import { ASSISTANT_TOOL_DEFINITIONS, type AssistantToolSchema } from './assistant-tool-schemas'

export type AssistantRemoteTier = 'read' | 'work' | 'owner'

export const ASSISTANT_REMOTE_TIER_ORDER = ['read', 'work', 'owner'] as const

/** OAuth scope name per tier. */
export const ASSISTANT_REMOTE_SCOPE_BY_TIER: Readonly<Record<AssistantRemoteTier, string>> = {
    read: 'assistant:read',
    work: 'assistant:work',
    owner: 'assistant:owner',
}
export const ASSISTANT_REMOTE_SCOPES = ['assistant:read', 'assistant:work', 'assistant:owner'] as const
export type AssistantRemoteScope = typeof ASSISTANT_REMOTE_SCOPES[number]

export function isAssistantRemoteScope(value: unknown): value is AssistantRemoteScope {
    return typeof value === 'string' && (ASSISTANT_REMOTE_SCOPES as readonly string[]).includes(value)
}

/** Command source the server (or the standalone HTTP transport) stamps on remote-agent calls. */
export const EXTERNAL_AGENT_SOURCE = 'external_agent' as const

/** Daemon commands. The first two accept ONLY source `external_agent`; the last two are owner commands (dashboard). */
export const ASSISTANT_REMOTE_TOOLS_COMMAND = 'assistant_remote_tools' as const
export const ASSISTANT_REMOTE_CALL_COMMAND = 'assistant_remote_call' as const
export const ASSISTANT_REMOTE_POLICY_GET_COMMAND = 'assistant_remote_policy_get' as const
export const ASSISTANT_REMOTE_POLICY_SET_COMMAND = 'assistant_remote_policy_set' as const
/** The only commands the cloud transport lets carry source `external_agent` (anything else is downgraded to `ws`). */
export const EXTERNAL_AGENT_COMMANDS: readonly string[] = [ASSISTANT_REMOTE_TOOLS_COMMAND, ASSISTANT_REMOTE_CALL_COMMAND]

interface TierEntry {
    /** Tier of the tool (and of every action not listed in `actionTiers`). */
    readonly tier: AssistantRemoteTier
    /** Argument that selects the action, with a per-action tier override. */
    readonly actionArg?: string
    readonly actionTiers?: Readonly<Record<string, AssistantRemoteTier>>
}

/**
 * §4.1 table. `memory`: the tool has only write actions (add/replace/remove/
 * archive — reading is `memory_search`), so it is `work` for every action.
 * `approval_policy`: `get` is read; `set` is owner, and remotely narrowing-only
 * (the daemon refuses any widening).
 */
export const ASSISTANT_REMOTE_TIERS: Readonly<Partial<Record<AssistantTool, TierEntry>>> = {
    projects: { tier: 'read' },
    environment: { tier: 'read' },
    project_status: { tier: 'read' },
    workspace_check: { tier: 'read' },
    project_read: { tier: 'read' },
    memory_search: { tier: 'read' },
    skill_view: { tier: 'read' },
    driver_list: { tier: 'read' },
    driver_describe: { tier: 'read' },
    artifact_list: { tier: 'read' },
    artifact_read: { tier: 'read' },
    launch_defaults: { tier: 'read' },
    approval_policy: { tier: 'read', actionArg: 'action', actionTiers: { set: 'owner' } },

    project_send: { tier: 'work' },
    project_watch: { tier: 'work' },
    project_note: { tier: 'work' },
    discover_repos: { tier: 'work' },
    decision_request: { tier: 'work' },
    memory: { tier: 'work' },
    schedule: { tier: 'work' },

    assistant_action: { tier: 'owner' },
    decision_answer: { tier: 'owner' },
    session_control: { tier: 'owner' },
    file_transfer: { tier: 'owner' },
    project_move_host: { tier: 'owner' },
    skill_manage: { tier: 'owner' },
    launch_defaults_set: { tier: 'owner' },
    project_add: { tier: 'owner' },
    project_attach_remote: { tier: 'owner' },
}

/**
 * Tools deliberately never exposed remotely (a new tool must land here or in the table). `staged` resolves the
 * assistant's own held writes and `remote_assistant` controls the remote door itself, both on the owner's own
 * words in a local turn (owner-words design 2026-11-30 P2e) - a remote assistant never has that authority.
 * `github_status` reads the owner's GitHub (possibly private repos) through this machine's own `gh` login;
 * it stays local until exposing that to a remote agent is an explicit owner decision.
 */
export const ASSISTANT_NEVER_REMOTE_TOOLS: readonly AssistantTool[] = ['staged', 'remote_assistant', 'github_status', 'project_bootstrap']

/**
 * Tier of one invocation. With no `args` it is the tool's BASE tier (what decides
 * `tools/list` visibility); with `args` an action-specific override applies
 * (`approval_policy` + `action: 'set'` → owner). `undefined` = not remote.
 */
export function remoteTierOf(tool: string, args?: unknown): AssistantRemoteTier | undefined {
    const entry = (ASSISTANT_REMOTE_TIERS as Record<string, TierEntry | undefined>)[tool]
    if (!entry) return undefined
    if (entry.actionArg && entry.actionTiers && args && typeof args === 'object' && !Array.isArray(args)) {
        const raw = (args as Record<string, unknown>)[entry.actionArg]
        // Normalize exactly as the handlers do (`str()` = trim): a tier lookup on the raw value would let
        // `" set"` read as the base tier here and still run as `set` in the handler (security review 2026-11-30).
        const action = typeof raw === 'string' ? raw.trim() : undefined
        if (action !== undefined && Object.prototype.hasOwnProperty.call(entry.actionTiers, action)) {
            return entry.actionTiers[action]
        }
    }
    return entry.tier
}

/** True when ANY invocation of the tool is owner tier (so it needs the daemon toggle somewhere). */
export function hasOwnerActions(tool: string): boolean {
    const entry = (ASSISTANT_REMOTE_TIERS as Record<string, TierEntry | undefined>)[tool]
    if (!entry) return false
    return entry.tier === 'owner' || Object.values(entry.actionTiers ?? {}).includes('owner')
}

/** Names of the tools with a remote tier (the tool names whose verbs accept `external_agent`). */
export function remoteTierTools(): AssistantTool[] {
    return ASSISTANT_TOOLS.filter((t) => remoteTierOf(t) !== undefined)
}

/** Daemon verbs that accept source `external_agent` — derived, never hand-listed. */
export function remoteVerbs(): AssistantVerb[] {
    return remoteTierTools().map((t) => ASSISTANT_TOOL_VERBS[t])
}

/** Owner-tier tool names (the vocabulary of the daemon's `remoteOwnerTools` toggle list). */
export function ownerTierTools(): AssistantTool[] {
    return ASSISTANT_TOOLS.filter((t) => hasOwnerActions(t) && (remoteTierOf(t) === 'owner' || t === 'approval_policy'))
}

export function scopeAllowsTier(scopes: readonly string[], tier: AssistantRemoteTier): boolean {
    return scopes.includes(ASSISTANT_REMOTE_SCOPE_BY_TIER[tier])
}

/**
 * Tools a token with `scopes` may see/call, given the daemon's owner-tool toggles.
 * A tool of tier T needs scope T; an owner-tier tool also needs a toggle.
 * `approval_policy` (read base, owner `set`) is listed on the read scope; its
 * `set` action is re-checked per call.
 */
export function toolsAllowedFor(scopes: readonly string[], enabledOwnerTools: readonly string[] = []): AssistantTool[] {
    return ASSISTANT_TOOLS.filter((tool) => {
        const tier = remoteTierOf(tool)
        if (!tier) return false
        if (scopeAllowsTier(scopes, tier)) {
            return tier !== 'owner' || enabledOwnerTools.includes(tool)
        }
        // approval_policy: an owner-scope token with the toggle on may use `set` even without `read`.
        return tool === 'approval_policy' && scopeAllowsTier(scopes, 'owner') && enabledOwnerTools.includes(tool)
    })
}

/**
 * Whether ONE invocation (tool + args) is allowed — the daemon's per-call re-check.
 * Returns the tier, or a refusal code.
 */
export function checkRemoteInvocation(
    tool: string,
    args: unknown,
    scopes: readonly string[],
    enabledOwnerTools: readonly string[] = [],
): { ok: true; tier: AssistantRemoteTier } | { ok: false; code: 'tool_not_remote' | 'scope_denied' | 'owner_tool_disabled' } {
    const tier = remoteTierOf(tool, args)
    if (!tier) return { ok: false, code: 'tool_not_remote' }
    if (!scopeAllowsTier(scopes, tier)) return { ok: false, code: 'scope_denied' }
    if (tier === 'owner' && !enabledOwnerTools.includes(tool)) return { ok: false, code: 'owner_tool_disabled' }
    return { ok: true, tier }
}

/** Arguments a remote caller can never supply (the daemon/server fills or forbids them). */
const REMOTE_FORBIDDEN_ARG_KEYS = [
    'assistantSessionId',
    'mcpSessionCredential',
    'bind',
    'token',
    'ownerConfirmation',
    'ownerConfirmationProof',
    'confirmationProof',
    'verifiedOwnerConfirmation',
    'ownerVerified',
    'ingress',
    'via',
] as const
export function isRemoteForbiddenArgKey(key: string): boolean {
    return key.startsWith('_') || (REMOTE_FORBIDDEN_ARG_KEYS as readonly string[]).includes(key)
}

/**
 * Server-redeemed owner confirmation proof metadata stamped onto `assistant_remote_call`
 * ONLY by the authenticated server after atomic redemption of a single-use owner receipt.
 * Never accepted from agent tool `arguments`; re-verified on the daemon against live state.
 */
export interface VerifiedOwnerDecisionConfirmation {
    readonly userId: string
    readonly daemonId: string
    readonly clientId: string
    readonly meshId: string
    readonly itemId: string
    readonly optionId: string
    readonly expectedRevision: number
    readonly nonce: string
    readonly confirmedAt: number
    readonly expiresAt: number
}

/** Minimal identifier-only challenge candidate returned by the daemon on `decision_created_by_remote_agent`. */
export interface RemoteDecisionConfirmationCandidate {
    readonly meshId: string
    readonly projectSlug: string
    readonly itemId: string
    readonly optionId: string
    readonly expectedRevision: number
}

/**
 * The input schema a remote client sees for one tool. Differences from the
 * local `--assistant` schema, all because the owner-chat/owner-upload concepts
 * do not exist for a remote caller:
 *   - `assistant_action` / `approval_policy`: `authorization` is not accepted
 *     (the remote basis is scope + owner toggle, §4.1 D6 revision);
 *   - `project_send`: `attachments` is not accepted (owner chat uploads), nor `mode` / `interpretedFrom`
 *     (interrupt / steer need owner-turn authority, which a remote assistant never has);
 *   - `approval_policy`: `interpretedFrom` is not accepted (remote `set` only narrows);
 *   - `file_transfer`: `interpreted_from` is not accepted (approve / reject need owner-turn authority).
 */
export function remoteInputSchemaOf(tool: string): AssistantToolSchema['inputSchema'] | undefined {
    const def = ASSISTANT_TOOL_DEFINITIONS.find((d) => d.name === tool)
    if (!def || !remoteTierOf(tool)) return undefined
    const drop = REMOTE_DROPPED_ARGS[tool]
    if (!drop) return def.inputSchema
    const properties = { ...def.inputSchema.properties }
    for (const key of drop) delete properties[key]
    return { ...def.inputSchema, properties, required: def.inputSchema.required.filter((k) => !drop.includes(k)) }
}

const REMOTE_DROPPED_ARGS: Readonly<Record<string, readonly string[]>> = {
    assistant_action: ['authorization'],
    approval_policy: ['authorization', 'interpretedFrom'],
    // `mode` (interrupt / steer) and its quote need the owner's own message in a local turn: a remote assistant never has one.
    project_send: ['attachments', 'mode', 'interpretedFrom'],
    // approve / reject a transfer need the owner's own message in a local turn (the daemon refuses them anyway).
    file_transfer: ['interpreted_from'],
}
/** Argument keys a remote call may NOT carry for a tool (rejected, not ignored). */
export function remoteDroppedArgs(tool: string): readonly string[] {
    return REMOTE_DROPPED_ARGS[tool] ?? []
}

/**
 * Push payload for an owner-tier remote call (`agent:remote_owner_action`).
 * ★ Content boundary: tool name, outcome boolean and ids only — never an
 * argument value, a result, a client name or any free text. Built ONLY by
 * daemon-core `projectRemoteOwnerActionEvent` (an allow-list); the server
 * re-clamps it.
 */
export type RemoteOwnerActionWire = {
    tool: string
    ok: boolean
    targetSessionId?: string
    /** The remote client's id (an opaque id, used by the push's "disconnect" action). */
    clientId?: string
}
