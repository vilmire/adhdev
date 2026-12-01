// mesh_policy — the coordinator's owner-gated policy tool. A thin wrapper: the allow-list, bounds, diff and the
// owner-decision proof are enforced by the daemon command `mesh_policy` (daemon-core mesh/mesh-policy-change.ts),
// so a coordinator cannot get a different answer by skipping this layer.

import type { MeshContext } from './mesh-tools-internal.js';
import { unwrapCommandPayload } from './mesh-session-helpers.js';

export async function meshPolicy(ctx: MeshContext, args: { action?: string; policy?: Record<string, unknown>; dry_run?: boolean; owner_decision_id?: string } = {}): Promise<string> {
    const action = args.action;
    if (action !== 'get' && action !== 'set') {
        return JSON.stringify({ success: false, code: 'invalid_action', error: `mesh_policy: invalid or missing 'action' (${JSON.stringify(action)}). Expected one of: 'get' | 'set'.` });
    }
    if (action === 'set' && (args.policy === undefined || args.policy === null)) {
        return JSON.stringify({ success: false, code: 'policy_required', error: 'mesh_policy action=set requires `policy`, e.g. {"maxNodes": 40}.' });
    }
    try {
        const result = unwrapCommandPayload(await ctx.transport.command('mesh_policy', {
            meshId: ctx.mesh.id,
            action,
            ...(action === 'set' ? {
                policy: args.policy,
                dry_run: args.dry_run !== false,
                ...(typeof args.owner_decision_id === 'string' ? { owner_decision_id: args.owner_decision_id } : {}),
            } : {}),
        }));
        return JSON.stringify(result, null, 2);
    } catch (e: any) {
        return JSON.stringify({ success: false, code: 'mesh_policy_failed', error: e?.message || String(e) }, null, 2);
    }
}
