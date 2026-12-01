/**
 * `mesh_policy` — the coordinator's narrow, owner-gated policy tool (get / set). Allow-list, bounds and the
 * owner proof live in mesh/mesh-policy-change.ts; this handler only reads/applies. The apply goes through the
 * same `updateMesh` write `update_mesh` uses, so the sparse-storage and cache invalidation stay identical.
 */
import { MeshRuntimeStore } from '../../mesh/mesh-runtime-store.js';
import {
    consumeMeshPolicyDecision, meshPolicyDecisionTemplate, meshPolicyOwnerRefusal, meshPolicyView, planMeshPolicyChange,
    MESH_POLICY_ALLOWED_KEYS,
} from '../../mesh/mesh-policy-change.js';
import type { MedFamilyContext, MedFamilyHandler } from './types.js';
import { defineCommandSpecs } from '../command-registry.js';

export const meshPolicyHandlers: Record<string, MedFamilyHandler> = {
    mesh_policy: async (ctx: MedFamilyContext, args: any) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        if (!meshId) return { success: false, error: 'meshId required' };
        const action = args?.action === 'set' ? 'set' : args?.action === 'get' || args?.action === undefined ? 'get' : null;
        if (!action) return { success: false, code: 'mesh_policy_invalid', error: 'action must be "get" or "set".' };
        try {
            const { getMesh, updateMesh } = await import('../../config/mesh-config.js');
            const mesh = getMesh(meshId);
            if (!mesh) return { success: false, error: 'Mesh not found' };
            const allowed = MESH_POLICY_ALLOWED_KEYS.map(k => k.key);
            if (action === 'get') return { success: true, meshId, allowedKeys: allowed, policy: meshPolicyView(mesh.policy) };

            const plan = planMeshPolicyChange(mesh.policy, args?.policy);
            if (!plan.ok) return { success: false, code: plan.code, error: plan.error, allowedKeys: allowed };
            const noop = plan.changes.every(c => c.from === c.to);
            const dryRun = args?.dry_run !== false;
            const base = { meshId, changes: plan.changes, noop };
            if (noop) return { success: true, result: 'unchanged', dryRun, ...base, applied: false };
            if (dryRun) {
                return { success: true, result: 'proposed', dryRun: true, ...base, applied: false, ownerDecision: meshPolicyDecisionTemplate(plan.changes),
                    nextStep: 'Raise ownerDecision with mesh_mission_upsert items_add, wait for the owner to answer "Apply policy change", then call set with dry_run:false and owner_decision_id = the item id.' };
            }
            const decisionId = typeof args?.owner_decision_id === 'string' ? args.owner_decision_id.trim() : '';
            if (!decisionId) {
                return { success: false, code: 'mesh_policy_owner_authorization_required', applied: false, ...base,
                    error: 'mesh_policy_owner_authorization_required: applying a policy change needs owner_decision_id (a decision the owner answered "Apply policy change"). Run a dry run first to get the ownerDecision template.',
                    ownerDecision: meshPolicyDecisionTemplate(plan.changes) };
            }
            const store = MeshRuntimeStore.getInstance();
            const refused = meshPolicyOwnerRefusal(store, meshId, plan.changes, decisionId);
            if (refused) return { success: false, code: 'mesh_policy_owner_authorization_required', error: refused, applied: false, ...base };
            // Spend the approval before applying (same synchronous turn as the gate: no interleaving).
            consumeMeshPolicyDecision(store, meshId, decisionId);
            const updated = updateMesh(meshId, { policy: plan.patch } as any);
            if (!updated) return { success: false, error: 'Mesh not found' };
            ctx.inlineMeshCache.set(meshId, updated);
            ctx.invalidateAggregateMeshStatus(meshId);
            return { success: true, result: 'applied', dryRun: false, applied: true, ...base, policy: meshPolicyView(updated.policy) };
        } catch (e: any) {
            return { success: false, error: e.message };
        }
    },
};

export const meshPolicySpecs = defineCommandSpecs('med', meshPolicyHandlers, {
    // Coordinator MCP (ipc) and standalone only; never a mesh peer.
    mesh_policy: { sources: ['ipc', 'standalone'], meshSender: undefined, invalidates: ['daemon.metadata'] },
});
