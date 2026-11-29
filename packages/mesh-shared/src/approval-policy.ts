/**
 * approval-policy — vocabulary of the standing approval policy
 * (docs/design/2026-11-29-standing-approval-policy.md §3.1, §3.3).
 *
 * One place defines: the approval class ids, which are on in the "fast" preset,
 * which can never be enabled (`secrets_billing`) or never auto-answered
 * (`design_choice`, `other`), and the fixed risk-signal list that closes L2 auto
 * answers back to "ask the owner" when an agent mislabelled a question.
 *
 * Dependency-free leaf: pure data and pure functions, no storage.
 */

export const APPROVAL_CLASSES = [
    'public_publish',
    'private_push',
    'submodule_publish',
    'worktree_lifecycle',
    'process_cleanup',
    'maintenance_restart',
    'routing_adjust',
    'validation_runs',
    'unpushed_history_rewrite',
    'force_push',
    'published_history_rewrite',
    'prod_release',
    'delete_unmerged_work',
    'file_transfer_routine',
    'secrets_billing',
    'design_choice',
    'other',
] as const
export type ApprovalClass = typeof APPROVAL_CLASSES[number]

export function isApprovalClass(value: unknown): value is ApprovalClass {
    return typeof value === 'string' && (APPROVAL_CLASSES as readonly string[]).includes(value)
}

/** The "fast" preset / recommended default: classes ON (design §3.1 table, "켬"). */
export const APPROVAL_CLASSES_DEFAULT_ON: readonly ApprovalClass[] = [
    'public_publish',
    'private_push',
    'submodule_publish',
    'worktree_lifecycle',
    'process_cleanup',
    'maintenance_restart',
    'routing_adjust',
    'validation_runs',
    'unpushed_history_rewrite',
]

/**
 * Default-off risky classes (owner decision W3, 2026-11-30): the owner's chat words alone never turn these on
 * (owner-turn authority); only the dashboard or the explicit `/approval-policy` phrase authorization can.
 */
export const APPROVAL_CLASSES_RISKY: readonly ApprovalClass[] = [
    'force_push',
    'published_history_rewrite',
    'prod_release',
    'delete_unmerged_work',
]

export function isApprovalClassRisky(cls: ApprovalClass): boolean {
    return (APPROVAL_CLASSES_RISKY as readonly string[]).includes(cls)
}

/** Can never be turned on through any path (owner decision P4). */
export const APPROVAL_CLASSES_NEVER_ENABLEABLE: readonly ApprovalClass[] = ['secrets_billing']

/** Never auto-answered, whatever the policy says (judgement questions); only the existing `onDue` applies. */
export const APPROVAL_CLASSES_NEVER_AUTO: readonly ApprovalClass[] = ['design_choice', 'other']

/** Classes enforced by L1 (the daemon itself gates the action), used for the "turning this off means waiting" warning. */
export const APPROVAL_CLASSES_L1: readonly ApprovalClass[] = ['public_publish', 'private_push', 'submodule_publish']

/** Classes that stand for a publish/push — the coordinator prompt's unconditional "ask before pushing" line depends on them. */
export const APPROVAL_CLASSES_PUSH: readonly ApprovalClass[] = ['public_publish', 'private_push', 'submodule_publish']

export function isApprovalClassEnableable(cls: ApprovalClass): boolean {
    return !(APPROVAL_CLASSES_NEVER_ENABLEABLE as readonly string[]).includes(cls)
}

export function isApprovalClassAutoEligible(cls: ApprovalClass): boolean {
    return isApprovalClassEnableable(cls) && !(APPROVAL_CLASSES_NEVER_AUTO as readonly string[]).includes(cls)
}

/** Policy value for every class under a preset. `fast` = default-on set, `careful` = everything off (today's behavior). */
export const APPROVAL_POLICY_PRESETS = ['fast', 'careful'] as const
export type ApprovalPolicyPreset = typeof APPROVAL_POLICY_PRESETS[number]

export function approvalPresetClasses(preset: ApprovalPolicyPreset): Record<ApprovalClass, boolean> {
    const out = {} as Record<ApprovalClass, boolean>
    for (const cls of APPROVAL_CLASSES) {
        out[cls] = preset === 'fast' && (APPROVAL_CLASSES_DEFAULT_ON as readonly string[]).includes(cls)
    }
    return out
}

/**
 * Normalize an untrusted `{ class: bool }` map: unknown ids and non-boolean values are dropped,
 * and a never-enableable class is forced off. Pure.
 */
export function normalizeApprovalClassMap(value: unknown): Partial<Record<ApprovalClass, boolean>> {
    const out: Partial<Record<ApprovalClass, boolean>> = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return out
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (!isApprovalClass(k) || typeof v !== 'boolean') continue
        out[k] = v && isApprovalClassEnableable(k)
    }
    return out
}

/**
 * Fixed risk signals (design §3.3). When any appears in a decision's question/option text the
 * L2 auto answer is NOT applied, whatever class the agent tagged — the tag may be wrong.
 * Plain-ASCII word-like entries match on word boundaries ("prod" must not match "product");
 * entries with spaces/punctuation/non-ASCII match as substrings. All matching is case-insensitive.
 */
export const APPROVAL_RISK_SIGNALS: readonly string[] = [
    '--force',
    'force push',
    'force-push',
    'push --force',
    'reset --hard',
    'branch -d',
    'rm -rf',
    'prod',
    'production',
    '프로드',
    '프로덕션',
    '태그',
    'tag release',
    '결제',
    'billing',
    'payment',
    'secret',
    'credential',
    'password',
    'api key',
    'token',
    '토큰',
    '비밀번호',
    '비밀값',
]

const WORD_LIKE = /^[a-z]+$/

/** First risk signal found in the given texts, or undefined. */
export function findApprovalRiskSignal(...texts: Array<string | undefined>): string | undefined {
    const haystack = texts.filter((t): t is string => typeof t === 'string' && t.length > 0).join('\n').toLowerCase()
    if (!haystack) return undefined
    for (const signal of APPROVAL_RISK_SIGNALS) {
        if (WORD_LIKE.test(signal)) {
            // `prod` / `secret` / `token` as whole words; plurals ("tokens", "secrets") count too.
            if (new RegExp(`(^|[^a-z0-9])${signal}s?($|[^a-z0-9])`).test(haystack)) return signal
        } else if (haystack.includes(signal)) {
            return signal
        }
    }
    return undefined
}

/** Who/what a standing-policy decision came from; written on the answer / stage record. */
export const STANDING_POLICY_ACTOR = 'standing_policy' as const

/** Why an eligible decision was left for a human. */
export type StandingPolicySkipReason = 'risk_signal'
