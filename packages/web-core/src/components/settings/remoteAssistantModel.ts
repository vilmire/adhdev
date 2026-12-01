/**
 * Remote assistant (external agents such as ChatGPT) — owner-tier tool model for the settings UI
 * (docs/design/2026-11-29-assistant-external-agent-channel.md §4.1, §8b).
 *
 * INTEGRATION: the authoritative tier table is `@adhdev/mesh-shared` `assistant-remote-tiers.ts`.
 * web-core must not value-import it until that module is exported, so this list mirrors the owner
 * tier; a parity test should be pointed at the mesh-shared table once it lands.
 */

export const REMOTE_ASSISTANT_POLICY_GET_COMMAND = 'assistant_remote_policy_get'
export const REMOTE_ASSISTANT_POLICY_SET_COMMAND = 'assistant_remote_policy_set'

/** Owner-tier tools, in display order. All default OFF on the daemon. */
export const REMOTE_OWNER_TOOLS = [
    'assistant_action',
    'decision_answer',
    'session_control',
    'file_transfer',
    'project_move_host',
    'project_add',
    'project_attach_remote',
    'launch_defaults_set',
    'skill_manage',
    'approval_policy',
] as const

export type RemoteOwnerTool = typeof REMOTE_OWNER_TOOLS[number]

export function unwrapRemotePolicyBody(res: any): any {
    return res?.result && typeof res.result === 'object' ? res.result : res
}

/** Parse a get/set reply into the enabled owner tools, or null when the reply is a failure. */
export function parseRemoteOwnerPolicy(res: any): RemoteOwnerTool[] | null {
    const b = unwrapRemotePolicyBody(res)
    if (!b || b.success === false || !Array.isArray(b.ownerTools)) return null
    const on = new Set<string>(b.ownerTools.filter((x: unknown): x is string => typeof x === 'string'))
    return REMOTE_OWNER_TOOLS.filter((tool) => on.has(tool))
}
