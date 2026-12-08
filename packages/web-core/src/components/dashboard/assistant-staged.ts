/**
 * Assistant staged writes — the owner's "held for your approval" list
 * (design docs/design/2026-10-07-assistant-layer.md §4.10.2, §11 Q8; research
 * 2026-10-08 Q8: one card per review turn, approve all / one by one / reject all).
 *
 * The daemon owns the records; this module only reads the
 * `assistant_staged_resolve {action:'list'}` answer, shapes it for display and
 * reads the resolve answer back into per-item outcomes. The verb is owner-only
 * (p2p / ws / standalone sources, never the assistant's MCP IPC) and travels on
 * the dashboard's normal command transport — never the server status path.
 *
 * Everything here is defensive: the answer crosses a process boundary from a
 * daemon whose version we do not control, so unknown shapes are dropped rather
 * than rendered half-parsed.
 */
import { ASSISTANT_VERB } from '@adhdev/mesh-shared'

export const ASSISTANT_STAGED_COMMAND = ASSISTANT_VERB.stagedResolve
export const ASSISTANT_MEMORY_LIMITS_COMMAND = 'assistant_memory_limits' as const

/** What the write changes: the assistant's own memory, the person's profile, a skill, a project note,
 * or this machine's launch default for a role (assistant / coordinator). */
export type AssistantStagedKind = 'memory' | 'user' | 'skill' | 'note' | 'launchDefault' | 'driver_activation' | 'driver_action_request' | 'session_control' | 'host_handoff' | 'project_bootstrap'
export type AssistantStagedLaunchRole = 'assistant' | 'coordinator'
export type AssistantStagedDecision = 'apply' | 'discard' | 'retry'

export interface AssistantMemoryTargetStatus {
    used: number
    budget: number
    percent: number
    usage: string
    nearLimit: boolean
    defaultBudget: number
    min: number
    max: number
}

export interface AssistantMemoryStatus {
    budgets: { memory: number; user: number }
    defaults: { memory: number; user: number }
    min: { memory: number; user: number }
    max: { memory: number; user: number }
    warningThresholdPct: number
    nearLimit: boolean
    usage: { memory: string; user: string }
    memory: AssistantMemoryTargetStatus
    user: AssistantMemoryTargetStatus
}

export interface DriverActivationPreview {
    name?: string
    providerVersion?: string
    publisher?: string
    treeDigest: string
    trust: string
    runtime: { kind: 'mcp-stdio'; command: string; args?: string[] }
    riskClass: 'low' | 'elevated'
    reasons: string[]
    declaredAccess: { network?: string[]; filesystem?: string[]; desktopControl?: boolean }
}

/** Why the daemon proposes saving a recurring request as a skill (`skillProposals[]` of the list answer). */
export interface AssistantSkillProposalEvidence {
    signalCount: number
    distinctDays: number
    spanDays: number
    /** The owner's own words (<= 120 chars), shown as the example. */
    excerpt: string
}

/** The draft of a proposed skill, editable before saving ("edit, then save"). */
export interface AssistantSkillDraft {
    name: string
    description: string
    body: string
    project?: string
}

/** A session-control / host-handoff card (`ctl-*`, 1 h TTL): ids, enums and numbers only. */
export interface AssistantStagedControl {
    project: string
    trigger: 'owner_request' | 'busy_target' | 'switch_provider' | 'quota_exhausted'
    role?: 'coordinator' | 'worker' | 'assistant'
    provider?: string
    reason?: string
    expiresAt?: number
    quota?: { fromProvider: string; fromRemainingPct?: number; toProvider: string; toRemainingPct?: number; resetsAt?: number }
    targetDaemonId?: string
}

export interface AssistantStagedItem {
    projectSetupApproved?: boolean
    projectSetupWorking?: boolean
    id: string
    kind: AssistantStagedKind
    /** Store verb that was held: add / replace / remove / create / patch / archive / record / forget. */
    action: string
    /** Skill name or project slug; empty for memory (the kind names the file). */
    target: string
    /** relay / review / review_tainted / human / owner (raw daemon value). */
    origin: string
    createdAt: string
    reviewTurnId?: string
    /** Proposed text for an add / create / record (and the note category or skill file, when set). */
    text?: string
    /** Replace / patch: the text being changed and its replacement. */
    diff?: { before: string; after: string }
    /** Skill only — `protected_skill`: an agent patch on a skill the owner wrote or imported. */
    reason?: string
    /** Note category / skill file path, when the write names one. */
    detail?: string
    /** Launch default only — the role whose next-launch default the proposal sets or clears. */
    role?: AssistantStagedLaunchRole
    driverActivation?: DriverActivationPreview
    /** Skill only — `reason === 'proposed_procedure'`: the evidence for the one-tap save card. */
    proposal?: AssistantSkillProposalEvidence
    /** Skill create only: the editable draft. */
    skillDraft?: AssistantSkillDraft
    control?: AssistantStagedControl
    /** Aggregated Needs-you inbox only: the machine that holds this write (set when more than one daemon is connected). */
    machine?: string
}

export interface AssistantStagedGroup {
    /** Set for a review turn's writes (batch resolve key); absent for a single write. */
    reviewTurnId?: string
    /** Epoch ms parsed from `review:<ms>`, when the id carries one. */
    reviewAt?: number
    items: AssistantStagedItem[]
}

/** Per-item resolve outcome shown under the item until it leaves the list. */
export interface AssistantStagedOutcome {
    ok: boolean
    code?: string
}

function rec(v: unknown): Record<string, any> | null {
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null
}

function s(v: unknown): string {
    return typeof v === 'string' ? v : ''
}

function num(v: unknown, fallback: number): number {
    return typeof v === 'number' && Number.isFinite(v) ? v : fallback
}

/** Cloud wraps the daemon answer once (`{success, result:{…}}`); standalone does not. */
export function unwrapStagedAnswer(raw: unknown): Record<string, any> | null {
    const r = rec(raw)
    if (!r) return null
    const inner = rec(r.result)
    return inner && (Array.isArray(inner.memory) || Array.isArray(inner.results) || 'success' in inner || rec(inner.memory)) ? inner : r
}

function base(r: Record<string, any>, kind: AssistantStagedKind, action: string, target: string): AssistantStagedItem | null {
    const id = s(r.id)
    if (!id) return null
    return {
        id,
        kind,
        action,
        target,
        origin: s(r.origin),
        createdAt: s(r.createdAt),
        ...(s(r.reviewTurnId) ? { reviewTurnId: s(r.reviewTurnId) } : {}),
    }
}

function memoryItem(r: Record<string, any>): AssistantStagedItem | null {
    const op = rec(r.op)
    if (!op) return null
    const action = s(op.action)
    const item = base(r, op.target === 'user' ? 'user' : 'memory', action, '')
    if (!item) return null
    if (action === 'add') item.text = s(op.content)
    else if (action === 'replace') item.diff = { before: s(op.match), after: s(op.content) }
    else if (action === 'remove') item.diff = { before: s(op.match), after: '' }
    // Archive move: the entry being moved down; project / archive scope: where the write lands.
    else if (action === 'archive') item.text = s(op.match)
    if (s(op.scope) && op.scope !== 'core') item.detail = s(op.scope)
    return item
}

function skillItem(r: Record<string, any>): AssistantStagedItem | null {
    const op = rec(r.op)
    if (!op) return null
    const action = s(op.action)
    const item = base(r, 'skill', action, s(op.name))
    if (!item) return null
    if (s(r.reason)) item.reason = s(r.reason)
    if (action === 'create') {
        item.text = [s(op.description), s(op.body)].filter(Boolean).join('\n\n')
        item.skillDraft = { name: s(op.name), description: s(op.description), body: s(op.body), ...(s(op.project) ? { project: s(op.project) } : {}) }
    } else if (action === 'patch') {
        if (s(op.file)) item.detail = s(op.file)
        if (typeof op.old === 'string') item.diff = { before: op.old, after: s(op.new) }
        else if (typeof op.new === 'string') item.text = op.new
        else if (typeof op.description === 'string') item.diff = { before: '', after: op.description }
    }
    return item
}

function noteItem(r: Record<string, any>): AssistantStagedItem | null {
    const op = rec(r.op)
    if (!op) return null
    const action = s(op.action)
    const item = base(r, 'note', action, s(r.project))
    if (!item) return null
    if (s(op.category)) item.detail = s(op.category)
    if (action === 'record') item.text = s(op.text)
    else if (action === 'forget') item.diff = { before: s(op.text) || s(op.noteId), after: '' }
    return item
}

/** `provider · model · thinking`, omitting axes left to the provider default. */
export function launchSelectionText(v: unknown): string {
    const sel = rec(v)
    if (!sel || !s(sel.provider)) return ''
    return [s(sel.provider), s(sel.model), s(sel.thinkingLevel)].filter(Boolean).join(' · ')
}

/**
 * A launch-default proposal (`launchDefaults[]`, daemon kind `launch_defaults`):
 * `set` replaces the role's whole triple, `selection: null` clears it. The diff
 * shows the default it was proposed against and what approving would save.
 */
function launchDefaultItem(r: Record<string, any>): AssistantStagedItem | null {
    const role = s(r.role)
    if (role !== 'assistant' && role !== 'coordinator') return null
    const selection = rec(r.selection)
    if (r.selection !== null && !launchSelectionText(selection)) return null
    const item = base(r, 'launchDefault', selection ? 'set' : 'clear', s(r.project))
    if (!item) return null
    item.role = role
    item.diff = { before: launchSelectionText(r.previous), after: launchSelectionText(selection) }
    return item
}

const CONTROL_TRIGGERS = ['owner_request', 'busy_target', 'switch_provider', 'quota_exhausted']
const CONTROL_ROLES = ['coordinator', 'worker', 'assistant']

/** `ctl-*` cards: a session stop / restart / provider switch, or a host handoff. Unknown shapes are dropped. */
function controlItem(r: Record<string, any>): AssistantStagedItem | null {
    const kind = r.kind === 'host_handoff' ? 'host_handoff' : r.kind === 'session_control' ? 'session_control' : null
    if (!kind || !/^ctl-[a-f0-9]+$/.test(s(r.id)) || !s(r.project) || !CONTROL_TRIGGERS.includes(s(r.trigger))) return null
    const at = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? new Date(r.createdAt).toISOString() : ''
    const action = kind === 'host_handoff' ? 'start' : s(r.action)
    if (!action) return null
    const item = base({ id: r.id, origin: s(r.trigger) === 'quota_exhausted' ? 'quota' : 'assistant', createdAt: at }, kind, action, s(r.project))
    if (!item) return null
    const q = rec(r.quota)
    item.control = {
        project: s(r.project),
        trigger: s(r.trigger) as AssistantStagedControl['trigger'],
        ...(CONTROL_ROLES.includes(s(r.role)) ? { role: s(r.role) as AssistantStagedControl['role'] } : {}),
        ...(s(r.provider) ? { provider: s(r.provider) } : {}),
        ...(s(r.reason) ? { reason: s(r.reason) } : {}),
        ...(typeof r.expiresAt === 'number' ? { expiresAt: r.expiresAt } : {}),
        ...(s(r.targetDaemonId) ? { targetDaemonId: s(r.targetDaemonId) } : {}),
        ...(q && s(q.fromProvider) && s(q.toProvider) ? { quota: {
            fromProvider: s(q.fromProvider), toProvider: s(q.toProvider),
            ...(typeof q.fromRemainingPct === 'number' ? { fromRemainingPct: q.fromRemainingPct } : {}),
            ...(typeof q.toRemainingPct === 'number' ? { toRemainingPct: q.toRemainingPct } : {}),
            ...(typeof q.resetsAt === 'number' ? { resetsAt: q.resetsAt } : {}),
        } } : {}),
    }
    return item
}

function driverActivationItem(r: Record<string, any>): AssistantStagedItem | null {
    const runtime = rec(r.runtime)
    const access = rec(r.declaredAccess)
    if (r.kind !== 'driver_activation' || !s(r.type) || !s(r.treeDigest) || !s(r.trust)
        || (r.name !== undefined && !s(r.name))
        || (r.providerVersion !== undefined && !s(r.providerVersion))
        || (r.publisher !== undefined && !s(r.publisher))
        || runtime?.kind !== 'mcp-stdio' || !s(runtime.command) || !access
        || !['low', 'elevated'].includes(r.riskClass)
        || !Array.isArray(r.reasons) || r.reasons.some((v: unknown) => typeof v !== 'string')) return null
    for (const field of ['network', 'filesystem']) {
        if (access[field] !== undefined && (!Array.isArray(access[field]) || access[field].some((v: unknown) => typeof v !== 'string'))) return null
    }
    if (access.desktopControl !== undefined && typeof access.desktopControl !== 'boolean') return null
    if (runtime.args !== undefined && (!Array.isArray(runtime.args) || runtime.args.some((v: unknown) => typeof v !== 'string'))) return null
    const item = base(r, 'driver_activation', 'activate', r.type)
    if (item) {
        if (s(r.name)) item.detail = s(r.name)
        item.driverActivation = {
            ...(s(r.name) ? { name: s(r.name) } : {}),
            ...(s(r.providerVersion) ? { providerVersion: s(r.providerVersion) } : {}),
            ...(s(r.publisher) ? { publisher: s(r.publisher) } : {}),
            treeDigest: r.treeDigest,
            trust: r.trust,
            runtime,
            riskClass: r.riskClass,
            reasons: r.reasons,
            declaredAccess: access,
        } as DriverActivationPreview
    }
    return item
}

/** Destructive requests use the existing text preview and per-item owner resolve buttons. */
function driverActionItem(r: Record<string, any>): AssistantStagedItem | null {
    const requester = rec(r.requester)
    if (r.kind !== 'driver_action_request' || r.status !== 'pending' || !s(r.id).startsWith('driver-action-')
        || !s(r.type) || !s(r.action) || !rec(r.args) || !requester || !s(requester.taskId)
        || !/^sha256:[a-f0-9]{64}$/.test(s(r.activationDigest))
        || !Number.isFinite(new Date(r.createdAt).getTime()) || !Number.isFinite(new Date(r.expiresAt).getTime())) return null
    const item = base({ ...r, origin: 'driver', createdAt: new Date(r.createdAt).toISOString() },
        'driver_action_request', r.action, r.type)
    if (item) item.text = JSON.stringify({ type: r.type, action: r.action, args: r.args,
        resourceKey: r.resourceKey, activationDigest: r.activationDigest,
        requesterTaskId: requester.taskId, expiresAt: new Date(r.expiresAt).toISOString() }, null, 2)
    return item
}

/**
 * The list answer → items, oldest first. Returns null when the answer is not
 * a list at all (older daemon without the verb, refusal, transport error) so
 * the caller can hide the surface instead of claiming "0 pending".
 */
export function parseStagedList(raw: unknown): AssistantStagedItem[] | null {
    const r = unwrapStagedAnswer(raw)
    if (!r || r.success === false) return null
    if (!Array.isArray(r.memory) && !Array.isArray(r.skills) && !Array.isArray(r.notes) && !Array.isArray(r.launchDefaults) && !Array.isArray(r.driverActivations) && !Array.isArray(r.driverActions) && !Array.isArray(r.control)) return null
    const out: AssistantStagedItem[] = []
    const take = (list: unknown, fn: (x: Record<string, any>) => AssistantStagedItem | null) => {
        if (!Array.isArray(list)) return
        for (const x of list) {
            const row = rec(x)
            const item = row ? fn(row) : null
            if (item) out.push(item)
        }
    }
    take(r.memory, memoryItem)
    take(r.skills, skillItem)
    // Save proposals: attach the daemon's evidence (how many similar requests) to their cards.
    if (Array.isArray(r.skillProposals)) {
        for (const x of r.skillProposals) {
            const ev = rec(x)
            const item = ev ? out.find(i => i.id === s(ev.stagedId)) : undefined
            if (ev && item && s(item.reason) === 'proposed_procedure') {
                item.proposal = {
                    signalCount: num(ev.signalCount, 0),
                    distinctDays: num(ev.distinctDays, 0),
                    spanDays: Math.max(1, num(ev.spanDays, 1)),
                    excerpt: s(ev.excerpt),
                }
            }
        }
    }
    take(r.notes, noteItem)
    take(r.launchDefaults, launchDefaultItem)
    take(r.driverActivations, driverActivationItem)
    take(r.driverActions, driverActionItem)
    take(r.control, controlItem)
    take(r.projectBootstraps, row => {
        if (!/^new-[a-f0-9]{64}$/.test(s(row.id)) || !s(row.text)) return null
        const item = base({ ...row, origin: 'assistant' }, 'project_bootstrap', 'start', s(row.name))
        if (item) {
            item.projectSetupApproved = row.approved === true
            item.projectSetupWorking = row.working === true
            item.text = [s(row.text), s(row.error)].filter(Boolean).join('\n\n')
        }
        return item
    })
    return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/** `review:<ms>` → ms. */
export function reviewTurnTime(reviewTurnId: string | undefined): number | undefined {
    const m = /^review:(\d+)$/.exec(reviewTurnId || '')
    const ms = m ? Number(m[1]) : NaN
    return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

/**
 * One group per review turn (its writes resolve together), every other write on
 * its own. Groups keep the order of their oldest write.
 */
export function groupStagedItems(items: ReadonlyArray<AssistantStagedItem>): AssistantStagedGroup[] {
    const groups: AssistantStagedGroup[] = []
    const byReview = new Map<string, AssistantStagedGroup>()
    for (const item of items) {
        if (!item.reviewTurnId) {
            groups.push({ items: [item] })
            continue
        }
        let g = byReview.get(item.reviewTurnId)
        if (!g) {
            const at = reviewTurnTime(item.reviewTurnId)
            g = { reviewTurnId: item.reviewTurnId, ...(at ? { reviewAt: at } : {}), items: [] }
            byReview.set(item.reviewTurnId, g)
            groups.push(g)
        }
        g.items.push(item)
    }
    return groups
}

function codeOf(r: Record<string, any> | null, fallback: string): string {
    return s(r?.code) || s(r?.result) || s(r?.error) || fallback
}

/**
 * The resolve answer → outcome per item id. A single resolve maps to `ids[0]`;
 * a review batch reads its `results[]` (one per write — a write whose re-check
 * failed stays staged and carries its own code, `staged_batch_partial`).
 */
export function parseResolveOutcomes(raw: unknown, ids: ReadonlyArray<string>): Record<string, AssistantStagedOutcome> {
    const r = unwrapStagedAnswer(raw)
    const out: Record<string, AssistantStagedOutcome> = {}
    if (r && Array.isArray(r.results)) {
        for (const x of r.results) {
            const row = rec(x)
            const id = s(row?.id)
            if (!id) continue
            out[id] = row?.success === true ? { ok: true } : { ok: false, code: codeOf(row, 'failed') }
        }
        return out
    }
    const ok = !!r && r.success !== false
    for (const id of ids) out[id] = ok ? { ok: true } : { ok: false, code: codeOf(r, 'failed') }
    return out
}

function parseTargetStatus(raw: unknown, defaultBudget: number, maxBudget: number): AssistantMemoryTargetStatus | null {
    const r = rec(raw)
    if (!r || typeof r.used !== 'number' || typeof r.budget !== 'number') return null
    const used = Math.max(0, Math.floor(r.used))
    const budget = Math.max(1, Math.floor(r.budget))
    const percent = typeof r.percent === 'number' && Number.isFinite(r.percent)
        ? Math.round(r.percent)
        : Math.round((used / budget) * 100)
    const def = num(r.defaultBudget, defaultBudget)
    const max = num(r.max, maxBudget)
    const min = num(r.min, Math.min(max, Math.max(def, used)))
    return {
        used,
        budget,
        percent,
        usage: s(r.usage) || `${percent}%`,
        nearLimit: typeof r.nearLimit === 'boolean' ? r.nearLimit : percent >= 90,
        defaultBudget: def,
        min,
        max,
    }
}

/**
 * Parse `AssistantMemoryStatus` from either `assistant_staged_resolve {action:'list'}`
 * (`memoryStatus` field) or `assistant_memory_limits` (top-level status fields).
 */
export function parseStagedMemoryStatus(raw: unknown): AssistantMemoryStatus | null {
    const outer = unwrapStagedAnswer(raw)
    if (!outer || outer.success === false) return null
    const src = rec(outer.memoryStatus) ?? outer
    const memory = parseTargetStatus(src.memory, 2200, 8800)
    const user = parseTargetStatus(src.user, 1375, 5500)
    if (!memory || !user) return null
    const warningThresholdPct = num(src.warningThresholdPct, 90)
    return {
        budgets: { memory: memory.budget, user: user.budget },
        defaults: { memory: memory.defaultBudget, user: user.defaultBudget },
        min: { memory: memory.min, user: user.min },
        max: { memory: memory.max, user: user.max },
        warningThresholdPct,
        nearLimit: typeof src.nearLimit === 'boolean' ? src.nearLimit : memory.nearLimit || user.nearLimit,
        usage: { memory: memory.usage, user: user.usage },
        memory,
        user,
    }
}

