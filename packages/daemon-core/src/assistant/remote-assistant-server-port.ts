/**
 * Port: the account-level "allow remote assistant connections for this machine" setting lives on the
 * server (D1), not on the daemon. The assistant's `remote_assistant` tool (action `set_server_access`,
 * owner-words design 2026-11-30 P2d / W4) reaches it through this port.
 *
 * The cloud daemon (daemon-cloud) registers a function that sends the daemon -> server
 * `remote_assistant_settings` message (the server applies it to the user that owns THIS daemon only, and
 * only for this daemon). A host with no server leg (standalone, tests) registers nothing, and the tool answers
 * `not_available_on_this_daemon`. Dependency-free on purpose.
 */

export interface RemoteAssistantServerRequest {
    /** true = allow remote assistant connections for this machine, false = stop them. */
    enabled: boolean;
}

export interface RemoteAssistantServerResult {
    ok: boolean;
    /** Refusal code when `ok` is false (e.g. `plan_not_allowed`, `server_unreachable`). */
    code?: string;
    error?: string;
    /** The address the owner pastes on the ChatGPT side, when the server returns one. */
    mcpUrl?: string;
}

export type RemoteAssistantServerFn = (req: RemoteAssistantServerRequest) => Promise<RemoteAssistantServerResult>;

let port: RemoteAssistantServerFn | null = null;

/** Host wiring (daemon-cloud). Returns an unregister function; passing a function replaces any earlier one. */
export function registerRemoteAssistantServerPort(fn: RemoteAssistantServerFn): () => void {
    port = fn;
    return () => { if (port === fn) port = null; };
}

/** The registered port, or null on a daemon with no server leg. */
export function getRemoteAssistantServerPort(): RemoteAssistantServerFn | null {
    return port;
}

/** Test seam. */
export function clearRemoteAssistantServerPortForTest(): void {
    port = null;
}
