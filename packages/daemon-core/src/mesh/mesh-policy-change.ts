// Coordinator-tunable mesh policy (`mesh_policy` tool): the allow-list, the diff and the owner gate.
//
// Why a gate: `update_mesh` is a general write that can touch the mesh host, coordinator and name, so no
// coordinator tool exposes it. `mesh_policy` is the narrow path: a fixed allow-list of operational keys, each
// bounded, and a write that applies only after the OWNER answered a decision item naming exactly this change
// (the same owner-origin proof stage-round-cap-guard.ts uses for the review-round grant). Nothing here is
// reachable with an agent-stamped answer, a free-text answer, or a decision about a different change.

import { MeshRuntimeStore } from './mesh-runtime-store.js';
import { isOwnerOriginAnswer } from './stage-round-cap-guard.js';
import {
    MESH_MAX_NODES_MIN, MESH_MAX_NODES_MAX,
    MESH_MAX_PARALLEL_TASKS_MIN, MESH_MAX_PARALLEL_TASKS_MAX,
    resolveMaxNodes, resolveMaxParallelTasks,
} from '../repo-mesh-types.js';

/** The exact option label an owner must pick to authorize the change (decline / free text never applies it). */
export const MESH_POLICY_APPLY_OPTION_LABEL = 'Apply policy change';
export const MESH_POLICY_DECLINE_OPTION_LABEL = 'Decline';
/** An owner approval is honoured for this long after the answer. */
export const MESH_POLICY_APPROVAL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

interface AllowedKey {
    key: 'maxNodes' | 'maxParallelTasks';
    min: number;
    max: number;
    effective(value: unknown): number;
    description: string;
}

/** Only these keys can be changed through the tool. Add a key only if it is operational, integer-bounded and already user-tunable. */
export const MESH_POLICY_ALLOWED_KEYS: readonly AllowedKey[] = [
    {
        key: 'maxNodes', min: MESH_MAX_NODES_MIN, max: MESH_MAX_NODES_MAX, effective: resolveMaxNodes,
        description: 'Most nodes (base + worktree) this project may hold; registration is refused at the limit.',
    },
    {
        key: 'maxParallelTasks', min: MESH_MAX_PARALLEL_TASKS_MIN, max: MESH_MAX_PARALLEL_TASKS_MAX, effective: resolveMaxParallelTasks,
        description: 'Global cap on write tasks running at once.',
    },
];

export function meshPolicyView(storedPolicy: unknown): Array<Record<string, unknown>> {
    const stored = storedPolicy && typeof storedPolicy === 'object' ? storedPolicy as Record<string, unknown> : {};
    return MESH_POLICY_ALLOWED_KEYS.map(k => ({
        key: k.key,
        effective: k.effective(stored[k.key]),
        isOverride: stored[k.key] !== undefined && stored[k.key] !== null,
        default: k.effective(undefined),
        min: k.min,
        max: k.max,
        description: k.description,
        resetWith: 'null',
    }));
}

export interface MeshPolicyChange { key: string; from: number; to: number; reset: boolean }
export type MeshPolicyPlan =
    | { ok: true; patch: Record<string, number | null>; changes: MeshPolicyChange[] }
    | { ok: false; code: string; error: string };

/** Validate a requested patch against the allow-list and bounds; compute the effective before/after diff. */
export function planMeshPolicyChange(storedPolicy: unknown, requested: unknown): MeshPolicyPlan {
    if (!requested || typeof requested !== 'object' || Array.isArray(requested)) {
        return { ok: false, code: 'mesh_policy_invalid', error: 'policy must be an object, e.g. {"maxNodes": 40}.' };
    }
    const stored = storedPolicy && typeof storedPolicy === 'object' ? storedPolicy as Record<string, unknown> : {};
    const patch: Record<string, number | null> = {};
    const changes: MeshPolicyChange[] = [];
    const entries = Object.entries(requested as Record<string, unknown>).filter(([, v]) => v !== undefined);
    if (!entries.length) return { ok: false, code: 'mesh_policy_invalid', error: 'policy is empty.' };
    for (const [key, value] of entries) {
        const spec = MESH_POLICY_ALLOWED_KEYS.find(k => k.key === key);
        if (!spec) {
            return {
                ok: false, code: 'mesh_policy_key_not_allowed',
                error: `policy.${key} cannot be changed through mesh_policy. Allowed keys: ${MESH_POLICY_ALLOWED_KEYS.map(k => k.key).join(', ')}. Anything else is an owner edit.`,
            };
        }
        let to: number;
        if (value === null) to = spec.effective(undefined);
        else if (typeof value === 'number' && Number.isInteger(value) && value >= spec.min && value <= spec.max) to = value;
        else {
            return {
                ok: false, code: 'mesh_policy_out_of_bounds',
                error: `policy.${key} must be a whole number from ${spec.min} to ${spec.max}, or null to reset to the default (${spec.effective(undefined)}); got ${JSON.stringify(value)}.`,
            };
        }
        patch[key] = value === null ? null : value;
        changes.push({ key, from: spec.effective(stored[key]), to, reset: value === null });
    }
    changes.sort((a, b) => a.key.localeCompare(b.key));
    return { ok: true, patch, changes };
}

/** The decision question that binds an owner approval to exactly this change (before -> after). */
export function meshPolicyDecisionQuestion(changes: readonly MeshPolicyChange[]): string {
    return `Apply mesh policy change: ${changes.map(c => `${c.key} ${c.from} -> ${c.to}${c.reset ? ' (reset to default)' : ''}`).join(', ')}?`;
}

/** What the coordinator passes to `mesh_mission_upsert items_add` to ask the owner. */
export function meshPolicyDecisionTemplate(changes: readonly MeshPolicyChange[]) {
    return {
        kind: 'decision',
        question: meshPolicyDecisionQuestion(changes),
        options: [{ label: MESH_POLICY_APPLY_OPTION_LABEL }, { label: MESH_POLICY_DECLINE_OPTION_LABEL }],
        allow_free_text: false,
        urgency: 'blocking',
        approval_class: 'other',
    };
}

/** Null when `decisionId` is an owner-answered "Apply policy change" decision for exactly `changes`, fresh and unused. */
export function meshPolicyOwnerRefusal(
    store: MeshRuntimeStore, meshId: string, changes: readonly MeshPolicyChange[], decisionId: string, nowMs: number = Date.now(),
): string | null {
    const refusal = (why: string) => `mesh_policy_owner_authorization_required: decision ${decisionId} ${why}. Raise it with mesh_mission_upsert items_add using `
        + `the ownerDecision template from the dry run; once the owner answers "${MESH_POLICY_APPLY_OPTION_LABEL}", retry with owner_decision_id.`;
    const item = store.missionItems().getItem(meshId, decisionId);
    const answer = item?.decision?.answer;
    if (!item || item.kind !== 'decision' || !item.decision) return refusal('is not a decision item on this mesh');
    if (typeof item.dedupeKey === 'string' && item.dedupeKey.startsWith(MESH_POLICY_CONSUMED_PREFIX)) return refusal('was already used to apply a policy change (single use)');
    if (item.state !== 'answered' || !answer) return refusal('has not been answered yet');
    if (!isOwnerOriginAnswer(answer)) return refusal(`was answered by ${answer.by} via ${answer.via}, not by the owner`);
    if (item.decision.question !== meshPolicyDecisionQuestion(changes)) return refusal('asks about a different change (or the current values moved since it was asked)');
    const apply = item.decision.options.filter(o => o.label === MESH_POLICY_APPLY_OPTION_LABEL);
    if (apply.length !== 1 || !answer.optionId || answer.optionId !== apply[0].id) return refusal(`was not answered with the "${MESH_POLICY_APPLY_OPTION_LABEL}" option`);
    const at = Date.parse(answer.at);
    if (!Number.isFinite(at) || nowMs - at > MESH_POLICY_APPROVAL_MAX_AGE_MS) return refusal('was answered more than 24h ago');
    return null;
}

export const MESH_POLICY_CONSUMED_PREFIX = 'mesh_policy_applied:';

/**
 * Single-use: mark the item consumed (the gate above refuses marked items) and re-key it so a re-ask of the
 * same question creates a fresh item. Callers consume BEFORE applying, synchronously after the gate, so two
 * concurrent calls cannot both spend one approval; a failed apply leaves it spent (fail closed — ask again).
 */
export function consumeMeshPolicyDecision(store: MeshRuntimeStore, meshId: string, decisionId: string): void {
    store.missionItems().updateItem(meshId, decisionId, { dedupeKey: `${MESH_POLICY_CONSUMED_PREFIX}${decisionId}` });
}
