/**
 * Provider plan quota — presentation helpers.
 *
 * Moved out of components/MeshGraph/MeshObservabilitySurface/meshSurfaceHelpers.ts
 * (pure relocation, no behavior change) so non-mesh surfaces — the machine
 * detail page, the chat session-info dialog — can format the same
 * MeshNodeFactsProviderQuota values without importing from the MeshGraph
 * subtree, which is scoped to mesh observability UI, not machine/session
 * screens. Content assembly depends on `@adhdev/mesh-shared` types (type-only)
 * plus the local absolute-time helper for reset tooltips — zero MeshGraph or
 * daemon-core coupling.
 *
 * What stayed behind in meshSurfaceHelpers.ts: collectNodeQuotaEntries and
 * collectMachineQuotaGroups, because both take mesh-status-shaped input
 * (RepoMeshNodeStatus / RepoMeshStatus) that only the mesh Status tab has —
 * a bare machine-scoped command response (get_machine_runtime_stats,
 * get_session_info) is a plain Record<string, MeshNodeFactsProviderQuota>,
 * not a mesh node/status object.
 */
import type { TFunction } from 'i18next'
import { assessQuotaFreshness, minutesUntilQuotaCheck } from '@adhdev/mesh-shared'
import type { MeshNodeFactsProviderQuota, MeshNodeFactsQuotaWindow } from '@adhdev/mesh-shared'
import { formatAbsoluteTime } from './time'

/**
 * Every user-visible word this module produces, behind one seam so the helpers
 * stay pure (no i18n import at call time) and their tests keep pinning the
 * English defaults. Surfaces pass `createQuotaTextFormatter(t)`; omitting the
 * formatter yields exactly the historical English text.
 *
 * Numbers, window prefixes (5h/7d/30d), provider product names and the
 * daemon's own error messages are NOT localized here — the first three are
 * universal notation/brands, the last is daemon-supplied text.
 */
export interface QuotaTextFormatter {
    /** "23.5% used" — `percent` is already formatted ("23.5"). */
    used(percent: string): string
    resetsNow(): string
    resetsInMinutes(minutes: number): string
    resetsInHours(hours: number, minutes: number): string
    resetsInDays(days: number, hours: number): string
    /** `nextCheckMinutes` is set only for a `stale` reading the daemon re-checks by itself. */
    cue(cue: QuotaWindowCue, nextCheckMinutes?: number): string
    /** A window whose reset boundary passed with no new reading yet. */
    windowReset(): string
    /** "184.2K tok" — `count` is already formatted. */
    usageTokens(count: string): string
    usageSessions(count: number): string
    /** Unnamed per-pool bucket fallback label. */
    pool(): string
    /** Display label for a daemon failureKind (`fallback` = the de-slugged kind). */
    failureKind(kind: string, fallback: string): string
    unavailable(): string
    unreadable(): string
    justNow(): string
    agoMinutes(minutes: number): string
    agoHours(hours: number, minutes: number): string
    agoDays(days: number, hours: number): string
    /** Antigravity: last-good numbers kept while its short-lived token is expired. */
    agyUpdatesOnNextRun(): string
    /** Antigravity: token expired and there is no earlier reading to show. */
    agyRunOnce(): string
    /** Explicit when the provider reported no usable resetsAt. */
    resetUnknown(): string
    /** Absolute local-timezone reset line — `when` is already localized. */
    resetAtAbsolute(when: string): string
}

export const ENGLISH_QUOTA_TEXT: QuotaTextFormatter = {
    used: (percent) => `${percent}% used`,
    resetsNow: () => 'resets now',
    resetsInMinutes: (m) => `resets in ${m}m`,
    resetsInHours: (h, m) => `resets in ${h}h ${m}m`,
    resetsInDays: (d, h) => `resets in ${d}d ${h}h`,
    cue: (cue, nextCheckMinutes) => (cue === 'stale' && nextCheckMinutes !== undefined
        ? `stale, next check within ~${nextCheckMinutes}m`
        : cue === 'unconfirmed' ? 'account unconfirmed' : cue),
    windowReset: () => 'reset · awaiting refresh',
    usageTokens: (count) => `${count} tok`,
    usageSessions: (count) => `${count} sess`,
    pool: () => 'pool',
    failureKind: (_kind, fallback) => fallback,
    unavailable: () => 'not available on this node',
    unreadable: () => 'could not read quota',
    justNow: () => 'just now',
    agoMinutes: (m) => `${m}m ago`,
    agoHours: (h, m) => `${h}h ${m}m ago`,
    agoDays: (d, h) => `${d}d ${h}h ago`,
    agyUpdatesOnNextRun: () => 'updates on next agy run',
    agyRunOnce: () => 'run agy once to read usage',
    resetUnknown: () => 'reset time unknown',
    resetAtAbsolute: (when) => `resets ${when}`,
}

/** Failure kinds with a translated label (`machine.quota.text.failureKind.<kind>`). */
const LOCALIZED_FAILURE_KINDS = new Set([
    'missing-credentials', 'expired-token', 'unauthorized', 'quota-exhausted', 'rate-limited', 'network',
    'server', 'parse', 'cli-unavailable', 'unsupported', 'setup-required', 'no-data', 'unknown',
])

/** i18n-backed formatter (keys under `machine.quota.text.*` in the common namespace). */
export function createQuotaTextFormatter(t: TFunction): QuotaTextFormatter {
    const K = 'machine.quota.text.'
    return {
        used: (percent) => t(`${K}used`, { percent }),
        resetsNow: () => t(`${K}resetsNow`),
        resetsInMinutes: (minutes) => t(`${K}resetsInMinutes`, { minutes }),
        resetsInHours: (hours, minutes) => t(`${K}resetsInHours`, { hours, minutes }),
        resetsInDays: (days, hours) => t(`${K}resetsInDays`, { days, hours }),
        cue: (cue, nextCheckMinutes) => (cue === 'stale' && nextCheckMinutes !== undefined
            ? t(`${K}cue.staleNextCheck`, { minutes: nextCheckMinutes })
            : t(`${K}cue.${cue}`)),
        windowReset: () => t(`${K}windowReset`),
        usageTokens: (count) => t(`${K}usageTokens`, { count }),
        usageSessions: (count) => t(`${K}usageSessions`, { count }),
        pool: () => t(`${K}pool`),
        failureKind: (kind, fallback) => (LOCALIZED_FAILURE_KINDS.has(kind) ? t(`${K}failureKind.${kind}`) : fallback),
        unavailable: () => t(`${K}unavailable`),
        unreadable: () => t(`${K}unreadable`),
        justNow: () => t(`${K}justNow`),
        agoMinutes: (minutes) => t(`${K}agoMinutes`, { minutes }),
        agoHours: (hours, minutes) => t(`${K}agoHours`, { hours, minutes }),
        agoDays: (days, hours) => t(`${K}agoDays`, { days, hours }),
        agyUpdatesOnNextRun: () => t(`${K}agyUpdatesOnNextRun`),
        agyRunOnce: () => t(`${K}agyRunOnce`),
        resetUnknown: () => t(`${K}resetUnknown`),
        resetAtAbsolute: (when) => t(`${K}resetAtAbsolute`, { when }),
    }
}

/** Provider ids are wire keys ('claude-cli'); show the product name. */
const QUOTA_PROVIDER_LABELS: Record<string, string> = {
    'antigravity-cli': 'Antigravity CLI',
    'claude-cli': 'Claude Code',
    'codex-cli': 'Codex CLI',
    'cursor-cli': 'Cursor CLI',
    'grok-cli': 'Grok CLI',
    kimi: 'Kimi Code',
    opencode: 'opencode', // the project's own lowercase brand spelling
}

/** "184230" → "184.2K"; small counts stay exact. */
function formatTokenCount(count: number): string {
    if (count >= 1e9) return `${(count / 1e9).toFixed(1)}B`
    if (count >= 1e6) return `${(count / 1e6).toFixed(1)}M`
    if (count >= 1e3) return `${(count / 1e3).toFixed(1)}K`
    return String(count)
}

/**
 * The chip label for a USAGE-shaped entry — absolute tokens/cost over a
 * trailing window, from a provider with no rate-limit concept to report a
 * percentage against (opencode: a BYO-provider router whose limits belong to
 * the upstream accounts). Null when the entry carries no usage block, so
 * window-shaped providers are untouched.
 */
export function formatQuotaUsage(quota: MeshNodeFactsProviderQuota, fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT): string | null {
    const usage = quota.metadata?.usage as { days?: number;[k: string]: unknown } | undefined
    if (!usage || typeof usage.days !== 'number') return null
    const parts: string[] = []
    if (typeof usage.totalCostUsd === 'number') parts.push(`$${usage.totalCostUsd.toFixed(2)}`)
    const inTok = typeof usage.inputTokens === 'number' ? usage.inputTokens : null
    const outTok = typeof usage.outputTokens === 'number' ? usage.outputTokens : null
    if (inTok !== null || outTok !== null) {
        parts.push(fmt.usageTokens(formatTokenCount((inTok ?? 0) + (outTok ?? 0))))
    }
    if (typeof usage.sessions === 'number') parts.push(fmt.usageSessions(usage.sessions))
    if (parts.length === 0) return null
    return `${usage.days}d ${parts.join(' · ')}`
}

export function quotaProviderLabel(provider: string): string {
    return QUOTA_PROVIDER_LABELS[provider] ?? provider
}

/**
 * Tone for a usage percentage. Same 70/90 thresholds the `adhdev quota` CLI
 * uses for its bar colour, so the two surfaces agree on what "getting close"
 * means.
 */
export function quotaUsageTone(usedPercent: number): 'default' | 'good' | 'warn' | 'danger' | 'info' {
    if (!Number.isFinite(usedPercent)) return 'default'
    if (usedPercent >= 90) return 'danger'
    if (usedPercent >= 70) return 'warn'
    return 'good'
}

/** "resets in 2h 14m" ("resets now" under a minute, the reset state once it passed) — omitted when the node reported no reset time. */
export function formatQuotaReset(resetsAt: number | null | undefined, now: number = Date.now(), fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT): string | null {
    if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null
    const deltaMs = resetsAt - now
    // A reset time in the past already happened: say so, never "resets now" (owner report 2026-11-30).
    if (deltaMs <= 0) return fmt.windowReset()
    const minutes = Math.round(deltaMs / 60_000)
    if (minutes < 1) return fmt.resetsNow()
    if (minutes < 60) return fmt.resetsInMinutes(minutes)
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return fmt.resetsInHours(hours, minutes % 60)
    return fmt.resetsInDays(Math.floor(hours / 24), hours % 24)
}

/**
 * Absolute local-timezone reset timestamp for tooltips. Empty when resetsAt is
 * missing — callers must prefer {@link describeQuotaResetDetail} so unknown
 * stays explicit rather than a blank line.
 */
export function formatAbsoluteQuotaReset(resetsAt: number | null | undefined, locale?: string): string | null {
    if (typeof resetsAt !== 'number' || !Number.isFinite(resetsAt) || resetsAt <= 0) return null
    const absolute = formatAbsoluteTime(resetsAt, { locale })
    return absolute === '' ? null : absolute
}

/**
 * Reset detail for hover/focus/tap tooltips: absolute local time PLUS relative
 * remaining, or an explicit "reset time unknown" when resetsAt is absent.
 * Never invents a reset from windowMinutes alone.
 */
export function describeQuotaResetDetail(
    resetsAt: number | null | undefined,
    now: number = Date.now(),
    fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT,
    locale?: string,
): string {
    const absolute = formatAbsoluteQuotaReset(resetsAt, locale)
    if (!absolute) return fmt.resetUnknown()
    const relative = formatQuotaReset(resetsAt, now, fmt)
    const absoluteLine = fmt.resetAtAbsolute(absolute)
    return relative ? `${absoluteLine} · ${relative}` : absoluteLine
}

/**
 * Full chip tooltip: kind hint on the first line, then absolute+relative reset
 * (or explicit unknown). Usage chips have no reset axis.
 */
export function describeQuotaChipTooltip(
    chip: QuotaDisplayChip,
    kindHint: string,
    now: number = Date.now(),
    fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT,
    locale?: string,
): string {
    if (chip.hint === 'usage') return kindHint
    return `${kindHint}\n${describeQuotaResetDetail(chip.resetsAt, now, fmt, locale)}`
}

export type QuotaWindowCue = 'refreshing' | 'stale' | 'unconfirmed'

/**
 * Has this window's own reset boundary already passed? Its usedPercent then
 * describes the PREVIOUS window — the gate already ignores it (daemon-core
 * mesh-quota-routing isWindowExpired), so the chip must not keep showing it as
 * the current usage either. Rendered as one state ("reset · awaiting refresh")
 * instead of "100.0% used · resets now · stale" (owner report 2026-09-25).
 */
export function isQuotaWindowReset(window: MeshNodeFactsQuotaWindow | null | undefined, now: number = Date.now()): boolean {
    const resetsAt = window?.resetsAt
    return typeof resetsAt === 'number' && Number.isFinite(resetsAt) && resetsAt > 0 && resetsAt <= now
}

/** Chip text (English default) for a window whose reset has passed but no new reading has arrived. */
export const QUOTA_WINDOW_RESET_TEXT = ENGLISH_QUOTA_TEXT.windowReset()

/**
 * Which freshness cue a snapshot's windows should carry.
 *
 * The decision itself is `assessQuotaFreshness` (@adhdev/mesh-shared), shared
 * with `adhdev quota` and the coordinator's `mesh_status` fold so the three
 * surfaces cannot disagree about one snapshot:
 *
 * `refreshing` — retained numbers after a transient failure with a retry
 * actually pending (the daemon will replace them by itself).
 * `stale` — numbers are present but no retry is pending: either only the user
 * can renew them (aged-out Claude statusline, expired antigravity token), or
 * the daemon has spent its retry budget / re-reads on a slower schedule (see
 * `quotaNextCheckAt`). Distinct from `refreshing` on purpose: mixing them
 * tells a reader a reading is about to update itself when it is not.
 */
export function quotaWindowCue(quota: MeshNodeFactsProviderQuota, now: number = Date.now()): QuotaWindowCue | undefined {
    return assessQuotaFreshness(quota, now).cue
}

/**
 * Unix ms by which the daemon will have looked again, for a `stale` reading the
 * daemon re-checks on its own; undefined when the user must act or none is due.
 */
export function quotaNextCheckAt(quota: MeshNodeFactsProviderQuota, now: number = Date.now()): number | undefined {
    return assessQuotaFreshness(quota, now).nextCheckAt
}

/**
 * "23.5% used" / "23.5% used · resets in 2h 14m" for one rolling window.
 *
 * `cue` marks a window that is visible but not a fresh measurement:
 *  - `true` / `'refreshing'` — last-good carry-forward after a TRANSIENT
 *    fetch failure (`metadata.lastGoodWindows`). Appends "· refreshing".
 *  - `'stale'` — numbers present but no retry is pending (Claude statusline
 *    aged out, antigravity expired token, spent retry budget). Appends
 *    "· stale"; with `nextCheckAt` (the daemon re-checks by itself) it reads
 *    "· stale, next check within ~Nm". Not the same state as refreshing.
 */
export function formatQuotaWindow(
    window: MeshNodeFactsQuotaWindow | null | undefined,
    now: number = Date.now(),
    cue: boolean | QuotaWindowCue | undefined = false,
    fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT,
    nextCheckAt?: number,
    retainedMeasuredAt?: number,
): string | null {
    if (!window || typeof window.usedPercent !== 'number' || !Number.isFinite(window.usedPercent)) return null
    const marker: QuotaWindowCue | null = cue === true || cue === 'refreshing' ? 'refreshing' : cue === 'stale' ? 'stale' : cue === 'unconfirmed' ? 'unconfirmed' : null
    if (isQuotaWindowReset(window, now)) {
        // A RETAINED reading (stale / refreshing / account-unconfirmed) keeps its
        // number and age until a newer reading arrives — the window it measured
        // has rolled over, but the owner still wants the last known usage
        // (owner requirement 2026-11-01). A fresh 'ok' reading whose window has
        // reset has nothing to retain and keeps the single awaiting-refresh state.
        if (marker !== 'stale' && marker !== 'unconfirmed') return fmt.windowReset()
        if (retainedMeasuredAt === undefined) return fmt.windowReset()
        const ago = formatQuotaFreshness(retainedMeasuredAt, now, fmt)
        const label = marker === 'stale' ? fmt.cue('stale') : fmt.cue(marker)
        return [fmt.used(window.usedPercent.toFixed(1)), label, ago].filter(Boolean).join(' · ')
    }
    const used = fmt.used(window.usedPercent.toFixed(1))
    const resets = formatQuotaReset(window.resetsAt, now, fmt)
    const base = resets ? `${used} · ${resets}` : used
    const nextCheckMinutes = marker === 'stale' && nextCheckAt !== undefined ? minutesUntilQuotaCheck(nextCheckAt, now) : undefined
    return marker ? `${base} · ${fmt.cue(marker, nextCheckMinutes)}` : base
}

/** One renderable per-pool quota bucket (antigravity's Gemini vs Claude/GPT). */
export interface QuotaBucketChip {
    /** `<pool> <window>` — e.g. "Gemini 7d". */
    label: string
    usedPercent: number
    window: MeshNodeFactsQuotaWindow
}

/** "5h" / "7d" / "30d" for the well-known window sizes, else a rounded hour/day count. */
function shortWindowLabel(windowMinutes: number): string {
    const near = (target: number) => Math.abs(windowMinutes - target) <= target * 0.1
    if (near(300)) return '5h'
    if (near(10080)) return '7d'
    if (near(43200)) return '30d'
    return windowMinutes >= 24 * 60 ? `${Math.round(windowMinutes / (24 * 60))}d` : `${Math.round(windowMinutes / 60)}h`
}

/**
 * Per-pool bucket chips for a provider whose plan has several quota pools —
 * antigravity's live shape is two groups (Gemini Models, Claude/GPT bundled
 * models) × two windows (5h, weekly). The snapshot's `session`/`weekly` axes
 * collapse those to the worst bucket per window (the routing headline), which
 * hid the healthier pool entirely; these chips carry the per-pool truth
 * (owner request 2026-08-24). Bucket names arrive as "<group> · <bucket>" —
 * the group segment becomes the pool label, with the noise words the live
 * responses append ("Models", "Limit Remaining") trimmed for chip width.
 * Returns [] when the provider reports fewer than two buckets — a single
 * bucket says nothing the axes do not.
 */
export function collectQuotaBucketChips(quota: MeshNodeFactsProviderQuota, fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT): QuotaBucketChip[] {
    const raw = quota.buckets
    if (!Array.isArray(raw) || raw.length < 2) return []
    const chips: QuotaBucketChip[] = []
    for (const bucket of raw) {
        if (!bucket || typeof bucket !== 'object') continue
        const usedPercent = Number(bucket.usedPercent)
        const windowMinutes = Number(bucket.windowMinutes)
        if (!Number.isFinite(usedPercent) || !Number.isFinite(windowMinutes) || windowMinutes <= 0) continue
        const name = typeof bucket.name === 'string' ? bucket.name : ''
        const pool = name.split('·')[0]?.trim().replace(/\s+(Models?|Bundled Models?)$/i, '').trim()
        chips.push({
            label: `${pool || fmt.pool()} ${shortWindowLabel(windowMinutes)}`,
            usedPercent,
            window: {
                usedPercent,
                windowMinutes,
                resetsAt: typeof bucket.resetsAt === 'number' ? bucket.resetsAt : null,
            },
        })
    }
    // Stable order: by pool label, then shorter window first — pools stay
    // visually grouped between refreshes.
    return chips.sort((a, b) => a.label.localeCompare(b.label))
}

/** Cursor's display-only auto/api split: ungrouped buckets named exactly auto + api. */
function isCursorBreakdown(quota: MeshNodeFactsProviderQuota): boolean {
    const raw = quota.buckets
    if (!Array.isArray(raw) || raw.length === 0) return false
    return raw.every(b => !!b && typeof b === 'object' && !(b as { group?: unknown }).group
        && (b.name === 'auto' || b.name === 'api'))
}

function cursorBreakdownChip(quota: MeshNodeFactsProviderQuota, now: number): QuotaDisplayChip | null {
    if (!isCursorBreakdown(quota)) return null
    const parts: string[] = []
    for (const [name, label] of [['auto', 'Auto'], ['api', 'API']] as const) {
        const bucket = quota.buckets!.find(b => b.name === name)
        const pct = Number(bucket?.usedPercent)
        if (bucket && Number.isFinite(pct) && !isQuotaWindowReset({ usedPercent: pct, windowMinutes: Number(bucket.windowMinutes), resetsAt: typeof bucket.resetsAt === 'number' ? bucket.resetsAt : null }, now)) parts.push(`${label} ${Math.round(pct)}%`)
    }
    if (parts.length === 0) return null
    return { key: 'breakdown', label: parts.join(' · '), usedPercent: null, hint: 'usage', tone: 'info' }
}

/**
 * Summary line for an 'ok' snapshot that carries NO usage windows at all —
 * cursor-cli's included-usage accounts are the canonical case: the fetch
 * succeeded and the account state is real, there is just no percentage window
 * to chart. Prefers the provider's own display message (cursor's
 * metadata.cursorUsage.displayMessage, e.g. "You've used 0% of your included
 * usage"); returns null when there is nothing usable, so the caller can fall
 * back to a neutral i18n line. Rendering describeQuotaFailure here — "could
 * not read quota" — misreported a healthy reading as a failure (owner-visible
 * 2026-08-24).
 */
export function describeQuotaOkWithoutWindows(quota: MeshNodeFactsProviderQuota): string | null {
    if (quota.status !== 'ok') return null
    const usage = (quota.metadata as Record<string, unknown> | undefined)?.cursorUsage
    if (usage && typeof usage === 'object') {
        const message = (usage as Record<string, unknown>).displayMessage
        if (typeof message === 'string' && message.trim() !== '') return message.trim()
    }
    return null
}

/**
 * The failure line for a non-ok provider. Prefers the daemon's own message and
 * appends failureKind when it adds information the message does not already
 * carry — the kind is the field that separates "not installed" from "expired
 * credentials" from "channel broken".
 */
export function describeQuotaFailure(quota: MeshNodeFactsProviderQuota, fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT): string {
    const message = typeof quota.error === 'string' ? quota.error.trim() : ''
    const kindRaw = quota.metadata?.failureKind
    const kind = typeof kindRaw === 'string' ? kindRaw.trim() : ''
    const kindLabel = kind ? kind.replace(/[_-]+/g, ' ') : ''
    // Dedupe against the daemon's (English) message on the raw kind; display the localized one.
    const kindDisplay = kind ? fmt.failureKind(kind, kindLabel) : ''
    if (message && kindLabel && !message.toLowerCase().includes(kindLabel.toLowerCase())) {
        return `${message} (${kindDisplay})`
    }
    if (message) return message
    if (kindDisplay) return kindDisplay
    return quota.status === 'unavailable' ? fmt.unavailable() : fmt.unreadable()
}

/**
 * The display-only reading a daemon parks in `metadata.unconfirmedReading` when
 * it cannot prove the numbers belong to the current account. Used ONLY when the
 * entry itself carries no live window, and never for routing.
 */
interface UnconfirmedReading {
    measuredAt: number
    session?: MeshNodeFactsQuotaWindow | null
    weekly?: MeshNodeFactsQuotaWindow | null
    monthly?: MeshNodeFactsQuotaWindow | null
    buckets?: MeshNodeFactsProviderQuota['buckets']
}

function hasQuotaReading(quota: MeshNodeFactsProviderQuota): boolean {
    return !!quota.session || !!quota.weekly || !!quota.monthly || (Array.isArray(quota.buckets) && quota.buckets.length > 0)
}

function readUnconfirmedReading(quota: MeshNodeFactsProviderQuota): UnconfirmedReading | null {
    const held = quota.metadata?.unconfirmedReading as UnconfirmedReading | undefined
    if (!held || typeof held.measuredAt !== 'number' || !Number.isFinite(held.measuredAt)) return null
    const live = !!quota.session || !!quota.weekly || !!quota.monthly || (Array.isArray(quota.buckets) && quota.buckets.length > 0)
    if (live) return null
    const any = !!held.session || !!held.weekly || !!held.monthly || (Array.isArray(held.buckets) && held.buckets.length > 0)
    return any ? held : null
}

/** Failure kinds worth a short, visible reason in a tight cell (the full text stays in the tooltip). */
const VISIBLE_FAILURE_KINDS = new Set(['missing-credentials', 'expired-token', 'unauthorized', 'setup-required', 'quota-exhausted', 'rate-limited', 'cli-unavailable'])

/**
 * Antigravity's cached access token is short-lived and only the `agy` CLI
 * refreshes it (the daemon deliberately never does), so `expired-token` there
 * is the ordinary idle state, not a sign-in problem.
 */
function isAgyShortLivedTokenExpiry(quota: MeshNodeFactsProviderQuota): boolean {
    return quota.provider === 'antigravity-cli' && quota.status !== 'ok'
        && quota.metadata?.failureKind === 'expired-token'
}

/** "Login required" / "Access token expired" — null for generic or unknown failures. */
export function describeQuotaFailureLabel(quota: MeshNodeFactsProviderQuota, fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT): string | null {
    const kind = typeof quota.metadata?.failureKind === 'string' ? quota.metadata.failureKind.trim() : ''
    if (isAgyShortLivedTokenExpiry(quota)) return fmt.agyRunOnce()
    return kind && VISIBLE_FAILURE_KINDS.has(kind) ? fmt.failureKind(kind, kind.replace(/[_-]+/g, ' ')) : null
}

export type QuotaTone = 'default' | 'good' | 'warn' | 'danger' | 'info'

/** Which reading a display chip carries — callers map this to their own hover title. */
export type QuotaChipHint = 'session' | 'weekly' | 'monthly' | 'bucket' | 'usage'

export interface QuotaDisplayChip {
    /** Stable render key ('session' / 'weekly' / 'monthly' or the bucket label). */
    key: string
    /** Full chip text — "5h 26.0% used · resets in 2h 14m", "Gemini 7d 9.0% used". */
    label: string
    /** Finite for window/bucket chips; null for the usage chip (no percent axis). */
    usedPercent: number | null
    hint: QuotaChipHint
    /** Localized cue retained by compact labels as well as full labels. */
    freshnessLabel?: string
    /** Age of a retained (stale / unconfirmed) reading — "2d 3h ago". */
    ageLabel?: string
    /** Window-length label for an axis chip ("5h" / "7d" / "30d"); compact labels fall back to the hint default. */
    axisLabel?: string
    /** Same 70/90 thresholds as the `adhdev quota` CLI ('info' for usage chips). */
    tone: QuotaTone
    /**
     * Window reset boundary (unix ms) when the provider reported one.
     * `null` = explicitly unknown (tooltip must say so); omitted only for
     * usage chips that have no reset axis.
     */
    resetsAt?: number | null
}

export interface QuotaDisplayModel {
    /**
     * chips       — percentage windows exist (per-pool buckets, or the 5h/7d/30d axes)
     * usage       — no windows; a usage-shaped reading (opencode: tokens/cost over a trailing window)
     * okNoWindows — successful reading with no axis at all (cursor included-usage);
     *               `message` is the provider's own line, or null → caller renders its neutral i18n line
     * failure     — the machine looked and could not read it; `message` is always set
     */
    kind: 'chips' | 'usage' | 'okNoWindows' | 'failure'
    /** Freshness cue the chips already carry in their labels — exposed for callers that need it. */
    cue: QuotaWindowCue | undefined
    /** Non-empty exactly when kind === 'chips'. */
    chips: QuotaDisplayChip[]
    /** Set exactly when kind === 'usage'. */
    usageLabel: string | null
    /** okNoWindows: provider message or null; failure: never null. */
    message: string | null
    /** failure with a known, localized kind (not signed in, token expired…): a short visible label. */
    failureLabel?: string
    /**
     * Worst-of-pools headline (5h axis, else 7d, else usage) for routing-safe
     * one-number consumers. Machine Fleet / Overview / provider-row that need
     * per-pool truth must use {@link selectMachineQuotaChips} instead — they
     * must not invent a second pool when buckets are absent. Never a
     * monthly-only reading: a 30d billing axis alone is not a "how am I doing
     * right now" number.
     */
    compactChip: QuotaDisplayChip | null
}

/**
 * Display-only adjustment applied before axes are assembled: an
 * unconfirmed-account entry is swapped for its display-only copy. (Cursor's
 * int32-max on-demand hard limit means "no limit configured", never "unlimited
 * usage", so a spent included allowance is always shown as spent.)
 */
function prepareDisplayQuota(rawQuota: MeshNodeFactsProviderQuota) {
    const unconfirmed = readUnconfirmedReading(rawQuota)
    const quota: MeshNodeFactsProviderQuota = unconfirmed
        ? { ...rawQuota, session: unconfirmed.session ?? null, weekly: unconfirmed.weekly ?? null, monthly: unconfirmed.monthly ?? null, buckets: unconfirmed.buckets ?? [], updatedAt: unconfirmed.measuredAt }
        : rawQuota
    return { quota, unconfirmed }
}

/**
 * THE single content-assembly step for every quota display surface.
 *
 * Four dashboards render the same MeshNodeFactsProviderQuota snapshot (mesh
 * Status tab, machine Overview card, session-info dialog, installed-provider
 * row). Each used to re-derive cue/buckets/axes/usage/ok-without-windows/
 * failure on its own, and the rules drifted apart repeatedly (monthly axis,
 * neutral ok-line, bucket replacement, cue threading — all re-aligned by hand
 * on 2026-08-24). Styles may differ per surface; the CONTENT decisions all
 * live here. Consumers must not reassemble axes from the raw snapshot — the
 * drift-guard test (test/utils/quota-display-model.test.ts) pins that.
 */
export function buildQuotaDisplayModel(quota: MeshNodeFactsProviderQuota, now = Date.now(), baseFmt = ENGLISH_QUOTA_TEXT): QuotaDisplayModel {
    const cue = (readUnconfirmedReading(quota) ? 'unconfirmed' : quotaWindowCue(quota, now)) as QuotaWindowCue | undefined
    // Kept numbers from an idle-expired agy token read "updates on next agy run"
    // instead of the generic stale cue.
    // agy's token file carries no account identity, so its kept copy often sits in
    // the unconfirmed-account slot; between runs that is the same "updates on
    // next agy run" state, not an account question.
    const agyKept = isAgyShortLivedTokenExpiry(quota) && (hasQuotaReading(quota) || !!readUnconfirmedReading(quota))
    const fmt: QuotaTextFormatter = agyKept
        ? { ...baseFmt, cue: (c, n) => (c === 'stale' || c === 'unconfirmed' ? baseFmt.agyUpdatesOnNextRun() : baseFmt.cue(c, n)) }
        : baseFmt
    const { quota: shown, unconfirmed } = prepareDisplayQuota(quota)
    const nextCheckAt = cue === 'stale' ? quotaNextCheckAt(shown, now) : undefined
    const measuredAt = unconfirmed
        ? unconfirmed.measuredAt
        : (typeof shown.metadata?.lastGood?.measuredAt === 'number' ? shown.metadata.lastGood.measuredAt : shown.updatedAt)
    const ageLabel = cue === 'stale' || cue === 'unconfirmed' ? formatQuotaFreshness(measuredAt, now, fmt) : null
    // Only a reading that FAILED to refresh (or an unconfirmed account's copy) is
    // retained past its window's reset; an 'ok' reading whose window rolled over
    // is simply waiting for its next measurement.
    const retained = cue === 'unconfirmed' || (cue === 'stale' && shown.status !== 'ok') ? measuredAt : undefined
    const chipExtras = { ...(cue ? { freshnessLabel: fmt.cue(cue) } : {}), ...(ageLabel ? { ageLabel } : {}) }
    const axisChip = (window: MeshNodeFactsQuotaWindow | null | undefined, hint: 'session' | 'weekly' | 'monthly', prefix: string): QuotaDisplayChip | null => {
        const text = formatQuotaWindow(window, now, cue, fmt, nextCheckAt, retained)
        if (!text) return null
        const usedPercent = window!.usedPercent
        const reset = isQuotaWindowReset(window, now) && retained === undefined
        const resetsAt = typeof window!.resetsAt === 'number' && Number.isFinite(window!.resetsAt) ? window!.resetsAt : null
        return { key: hint, label: `${prefix} ${text}`, axisLabel: prefix, usedPercent: reset ? null : usedPercent, hint, ...chipExtras, tone: reset ? 'default' : (isQuotaWindowReset(window, now) ? 'default' : quotaUsageTone(usedPercent)), resetsAt }
    }
    const session = axisChip(shown.session, 'session', '5h')
    const weekly = axisChip(shown.weekly, 'weekly', '7d')
    const monthly = axisChip(shown.monthly, 'monthly', shown.monthly ? shortWindowLabel(Number(shown.monthly.windowMinutes)) : '30d')

    // Multi-pool providers (antigravity): the per-pool buckets REPLACE the
    // collapsed worst-of-pools axes — showing both would render the same
    // numbers twice. Fewer than two buckets keeps the axes (never invent a pool).
    const bucketChips: QuotaDisplayChip[] = (monthly && isCursorBreakdown(shown) ? [] : collectQuotaBucketChips(shown, fmt)).map(chip => {
        const reset = isQuotaWindowReset(chip.window, now)
        return {
            key: chip.label,
            label: `${chip.label} ${formatQuotaWindow(chip.window, now, cue, fmt, nextCheckAt, retained)}`,
            usedPercent: reset && retained === undefined ? null : chip.usedPercent,
            hint: 'bucket' as const,
            ...chipExtras,
            tone: reset ? 'default' as const : quotaUsageTone(chip.usedPercent),
            resetsAt: typeof chip.window.resetsAt === 'number' && Number.isFinite(chip.window.resetsAt) ? chip.window.resetsAt : null,
        }
    })
    // Cursor's included allowance is split into ungrouped "auto" / "api"
    // buckets for display only: they ride NEXT TO the headline window as one
    // info chip ("Auto 100% · API 0%") instead of replacing it.
    const breakdown = monthly ? cursorBreakdownChip(shown, now) : null
    const axisChips = [session, weekly, monthly].filter((c): c is QuotaDisplayChip => c !== null)
    const chips = breakdown
        ? [...axisChips, breakdown]
        : bucketChips.length > 0 ? bucketChips : axisChips

    // Usage-shaped provider (opencode): absolute tokens/cost, no percent
    // windows to chip. Only reached when no window rendered.
    const usageLabel = formatQuotaUsage(shown, fmt)
    const usageChip: QuotaDisplayChip | null = usageLabel
        ? { key: 'usage', label: usageLabel, usedPercent: null, hint: 'usage', tone: 'info' }
        : null

    // Per-pool providers (antigravity): the collapsed session/weekly axes are
    // the worst pool and would mislabel a healthy pool as exhausted, so the
    // one-number chip is the worst per-pool bucket chip, which names its pool.
    const worstBucketChip = bucketChips.length > 0
        ? bucketChips.reduce((worst, chip) => ((chip.usedPercent ?? -1) > (worst.usedPercent ?? -1) ? chip : worst))
        : null
    // The single compact chip is the BINDING axis: the fuller of 5h / 7d (a 5h 0%
    // next to a 7d 95% must not read as plenty of headroom). Ties keep the 5h axis.
    const worstAxisChip = session && weekly
        ? ((weekly.usedPercent ?? -1) > (session.usedPercent ?? -1) ? weekly : session)
        : session ?? weekly
    const compactChip = worstBucketChip ?? worstAxisChip ?? usageChip

    if (chips.length > 0) {
        return { kind: 'chips', cue, chips, usageLabel: null, message: null, compactChip }
    }
    if (usageChip) {
        return { kind: 'usage', cue, chips: [], usageLabel, message: null, compactChip }
    }
    if (shown.status === 'ok') {
        // 'ok' with no windows at all = a SUCCESSFUL reading whose provider has
        // no percentage axis (cursor included-usage) — its own message when it
        // has one, NEVER the failure line. null → caller's neutral i18n line.
        return { kind: 'okNoWindows', cue, chips: [], usageLabel: null, message: describeQuotaOkWithoutWindows(shown), compactChip: null }
    }
    const failureLabel = describeQuotaFailureLabel(shown, fmt)
    const message = isAgyShortLivedTokenExpiry(shown) && failureLabel ? failureLabel : describeQuotaFailure(shown, fmt)
    return { kind: 'failure', cue, chips: [], usageLabel: null, message, ...(failureLabel ? { failureLabel } : {}), compactChip: null }
}

/**
 * `buildQuotaDisplayModel` pre-bound to a text formatter, so a surface keeps
 * its one-argument `buildQuotaDisplayModel(quota)` call (the drift guard in
 * test/utils/quota-display-model.test.ts pins that shape) while rendering in
 * the user's language:
 *
 *     const buildQuotaDisplayModel = bindQuotaDisplayModel(createQuotaTextFormatter(t))
 */
export function bindQuotaDisplayModel(fmt: QuotaTextFormatter) {
    return (quota: MeshNodeFactsProviderQuota, now: number = Date.now()): QuotaDisplayModel =>
        buildQuotaDisplayModel(quota, now, fmt)
}

/**
 * Which chips a machine-page surface should render.
 *
 * - `all` — Overview / full cards: every chip the model assembled.
 * - `fleet` — grid cells: per-pool buckets when present, else session/weekly/monthly axes
 *   (never falls back to a single compactChip while buckets exist).
 * - `row` — provider-settings header: per-pool buckets when present, else the
 *   worst-headline compactChip, or the monthly chip for a monthly-only plan.
 */
export function selectMachineQuotaChips(
    model: QuotaDisplayModel,
    mode: 'all' | 'fleet' | 'row',
): QuotaDisplayChip[] {
    if (model.kind === 'chips') {
        const buckets = model.chips.filter((chip) => chip.hint === 'bucket')
        if (buckets.length > 0) return buckets
        if (mode === 'all') return model.chips
        if (mode === 'fleet') {
            const axes = model.chips.filter((chip) => chip.hint === 'session' || chip.hint === 'weekly' || chip.hint === 'monthly')
            if (axes.length > 0) return axes
            return model.compactChip ? [model.compactChip] : []
        }
        return model.compactChip ? [model.compactChip] : model.chips.filter(chip => chip.hint === 'monthly')
    }
    if (model.kind === 'usage' && model.compactChip) return [model.compactChip]
    return []
}

/**
 * Several chips of one provider (Antigravity pools) usually share one freshness
 * cue and age ("updates on next agy run · 4h ago"). Repeating it on every chip
 * blows tight rows apart, so surfaces say it ONCE: labels drop it, and the note
 * is rendered after the chips. A single chip, or chips that differ, keep it inline.
 */
export function compactQuotaChipLabels(chips: readonly QuotaDisplayChip[]): { labels: string[]; sharedNote: string | null } {
    const first = chips[0]
    const shared = chips.length > 1 && !!first && (!!first.freshnessLabel || !!first.ageLabel)
        && chips.every(c => c.freshnessLabel === first.freshnessLabel && c.ageLabel === first.ageLabel)
    if (!shared) return { labels: chips.map(shortQuotaChipLabel), sharedNote: null }
    return {
        labels: chips.map(c => shortQuotaChipLabel({ ...c, freshnessLabel: undefined, ageLabel: undefined })),
        sharedNote: [first.freshnessLabel, first.ageLabel].filter(Boolean).join(' · '),
    }
}

/** Compact grid/row label — "Gemini 5h 45%", full text stays in the tooltip. */
export function shortQuotaChipLabel(chip: QuotaDisplayChip): string {
    const axis = chip.hint === 'session'
        ? '5h'
        : chip.hint === 'weekly'
            ? '7d'
            : chip.hint === 'monthly'
                ? (chip.axisLabel ?? '30d')
                : chip.key
    if (chip.usedPercent === null) return chip.hint === 'usage' ? chip.label : `${axis} —`
    if (chip.hint === 'usage') return chip.label
    return `${axis} ${chip.hint === 'monthly' && !Number.isInteger(chip.usedPercent) ? chip.usedPercent.toFixed(1) : Math.round(chip.usedPercent)}%${chip.freshnessLabel ? ` · ${chip.freshnessLabel}` : ''}${chip.ageLabel ? ` · ${chip.ageLabel}` : ''}`
}

export type ClaudeQuotaHint = 'setup' | 'refresh' | null

/** The action, if any, that resolves a failed Claude statusline reading. */
export function claudeQuotaHint(provider: string, quota: MeshNodeFactsProviderQuota): ClaudeQuotaHint {
    // Provider gating is essential: kimi also emits failure kinds used here,
    // but installing Claude's statusline wrapper is never an answer for kimi.
    if (provider !== 'claude-cli' || quota.status === 'ok') return null

    const failureKind = quota.metadata?.failureKind
    const error = typeof quota.error === 'string' ? quota.error.toLowerCase() : ''
    if (failureKind === 'setup-required') return 'setup'

    // Compatibility with older daemons, which labeled both setup failures and
    // aged-out readings `no-data`. Their actionable error text is the only
    // remaining discriminator. Check it before lastGoodWindows because an old
    // daemon can report a dangling wrapper while retaining an old snapshot.
    if (error.includes('claude:install') || error.includes('not set up') || error.includes('wrapper is missing')) {
        return 'setup'
    }

    // A retained Claude snapshot proves the capture bridge worked at least
    // once, so an aged-out reading asks for a session, never installation.
    // This alone cannot detect "dangling wrapper + old snapshot" when an old
    // daemon has already masked it with the stale message. The fallback above
    // handles older unmasked setup messages; fully resolving the masked shape
    // requires the new daemon's wrapper audit and setup-required signal.
    if (quota.metadata?.lastGoodWindows === true || failureKind === 'no-data') return 'refresh'
    return null
}

/** True only when Claude's capture bridge must be installed or repaired. */
export function shouldShowClaudeSetupHint(provider: string, quota: MeshNodeFactsProviderQuota): boolean {
    return claudeQuotaHint(provider, quota) === 'setup'
}

// formatQuotaAccount moved to @adhdev/mesh-shared (pure relocation, no behaviour
// change) so the `adhdev quota` CLI in daemon-core renders the account label
// through the SAME function these dashboards use. daemon-core cannot import
// web-core (the dependency arrow runs the other way), and a second copy in the
// CLI is exactly the drift that left the CLI showing no account at all.
export { formatQuotaAccount } from '@adhdev/mesh-shared'

export type QuotaEntry = {
    provider: string
    quota: MeshNodeFactsProviderQuota
}

/**
 * Turn a machine-scoped quota map into a stable display list.
 *
 * The machine detail page (`get_machine_runtime_stats` → `machine.quota`) and
 * the session-info dialog (`get_session_info` → `quota`) both receive a plain
 * `Record<string, MeshNodeFactsProviderQuota>` keyed by provider id, unlike the
 * mesh Status tab whose input is a RepoMeshNodeStatus. This is the shared
 * map→list step for those two.
 *
 * Returns [] for an absent/empty/malformed map, so a caller can render NOTHING
 * rather than an empty heading — "the machine never reported quota" must not be
 * dressed up as a quota display with no rows in it. Sorted by display label so
 * providers do not reshuffle between refreshes.
 */
export function collectQuotaEntries(quota: unknown): QuotaEntry[] {
    if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return []
    const entries: QuotaEntry[] = []
    for (const [provider, value] of Object.entries(quota as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) continue
        entries.push({ provider, quota: value as MeshNodeFactsProviderQuota })
    }
    return entries.sort((a, b) => quotaProviderLabel(a.provider).localeCompare(quotaProviderLabel(b.provider)))
}

/**
 * Age of the facts bundle this quota rode in on. Deliberately derived from the
 * bundle's existing `reportedAt` rather than any TTL field: refresh cadence is
 * owned by the reporting node and delivery cadence by whoever calls git_status,
 * so neither end is in a position to assert an expiry (mesh-shared node-facts.ts).
 * The reader judges age instead.
 */
export function formatQuotaFreshness(reportedAt: number | null | undefined, now: number = Date.now(), fmt: QuotaTextFormatter = ENGLISH_QUOTA_TEXT): string | null {
    if (typeof reportedAt !== 'number' || !Number.isFinite(reportedAt) || reportedAt <= 0) return null
    const ageMs = now - reportedAt
    if (ageMs < 0) return fmt.justNow()
    const minutes = Math.floor(ageMs / 60_000)
    if (minutes < 1) return fmt.justNow()
    if (minutes < 60) return fmt.agoMinutes(minutes)
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return fmt.agoHours(hours, minutes % 60)
    return fmt.agoDays(Math.floor(hours / 24), hours % 24)
}
