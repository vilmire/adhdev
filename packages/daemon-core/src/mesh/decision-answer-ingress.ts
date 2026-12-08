// Daemon-stamped provenance for owner decision answers recorded through the assistant.
// Set only by the assistant decision_answer verb from the router-stamped source; never from tool input.

export const ASSISTANT_LOCAL_INGRESS = 'assistant_local';
export const ASSISTANT_REMOTE_OWNER_INGRESS = 'assistant_remote_owner';
/** Remote assistant answer backed by a server-redeemed, daemon-verified single-use owner confirmation receipt. */
export const ASSISTANT_REMOTE_OWNER_CONFIRMED_INGRESS = 'assistant_remote_owner_confirmed';

export function isOwnerAssistantIngress(ingress: unknown): boolean {
    return ingress === ASSISTANT_LOCAL_INGRESS
        || ingress === ASSISTANT_REMOTE_OWNER_INGRESS
        || ingress === ASSISTANT_REMOTE_OWNER_CONFIRMED_INGRESS;
}
