import { APPROVAL_CLASSES, APPROVAL_CLASSES_L1, isApprovalClassAutoEligible, isApprovalClassEnableable, type ApprovalClass } from '@adhdev/mesh-shared'

/** Owner commands (daemon: commands/high-family/approval-policy.ts). */
export const APPROVAL_POLICY_GET_COMMAND = 'approval_policy_get'
export const APPROVAL_POLICY_SET_COMMAND = 'approval_policy_set'

/** Display groups, in the order the owner reads them (design 2026-11-29 §3.7). */
export const APPROVAL_POLICY_GROUPS: ReadonlyArray<{ id: 'publish' | 'housekeeping' | 'risky' | 'judgement'; classes: readonly ApprovalClass[] }> = [
    { id: 'publish', classes: ['public_publish', 'private_push', 'submodule_publish'] },
    { id: 'housekeeping', classes: ['worktree_lifecycle', 'process_cleanup', 'maintenance_restart', 'routing_adjust', 'validation_runs', 'unpushed_history_rewrite', 'file_transfer_routine'] },
    { id: 'risky', classes: ['force_push', 'published_history_rewrite', 'prod_release', 'delete_unmerged_work', 'secrets_billing'] },
    { id: 'judgement', classes: ['design_choice', 'other'] },
]

export interface ApprovalPolicyView {
    configured: boolean
    classes: Record<ApprovalClass, boolean>
}

/** Cloud wraps the daemon reply once (`{ result }`), standalone returns it raw. */
export function unwrapApprovalBody(res: any): any {
    return res?.result && typeof res.result === 'object' ? res.result : res
}

export function parseApprovalPolicy(res: any): ApprovalPolicyView | null {
    const b = unwrapApprovalBody(res)
    if (!b || b.success === false || !b.classes || typeof b.classes !== 'object') return null
    const classes = {} as Record<ApprovalClass, boolean>
    for (const cls of APPROVAL_CLASSES) classes[cls] = b.classes[cls] === true
    return { configured: b.configured === true, classes }
}

export type ApprovalClassMode = 'toggle' | 'never_enable' | 'always_ask'

/** How the owner can interact with a class: switch it, never enable it (secrets/billing), or it is always asked (judgement). */
export function approvalClassMode(cls: ApprovalClass): ApprovalClassMode {
    if (!isApprovalClassEnableable(cls)) return 'never_enable'
    if (!isApprovalClassAutoEligible(cls)) return 'always_ask'
    return 'toggle'
}

/** Turning an L1 class OFF means the daemon itself waits for approval every time: show the warning. */
export function approvalClassOffWarns(cls: ApprovalClass): boolean {
    return (APPROVAL_CLASSES_L1 as readonly string[]).includes(cls)
}
