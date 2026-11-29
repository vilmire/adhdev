/**
 * Scheduled jobs (docs/design/2026-11-29-scheduled-jobs.md): the record shape,
 * template vocabulary, limits, input normalizer and the pure "when does this
 * run next" computation shared by daemon-core (the 1-minute loop) and web-core
 * (next-run display in the viewer's time zone). Dependency-free: only `Intl`.
 *
 * Time model
 *   - A job has up to 6 local `HH:MM` slots, a day filter, a time zone
 *     (`'device'` follows the owner's most recently reported zone, or an IANA
 *     name) and optional quiet hours.
 *   - A slot that does not exist on a DST spring-forward day runs at the
 *     shifted time (02:30 -> 03:30); one that exists twice on a fall-back day
 *     runs at its first occurrence.
 *   - Quiet hours defer (never skip): an occurrence inside the window runs at
 *     the window's end.
 *   - `lastRunAt[slot]` records the NOMINAL instant of the last served slot.
 *     A slot never fires again within 20 h of it (a travel day must not send a
 *     daily job twice), and a missed run fires only if it is the latest one and
 *     less than an hour old.
 */

export const SCHEDULE_TEMPLATES = [
    'assistant_summary',
    'approval_digest',
    'needs_you_digest',
    'assistant_message',
    'quota_digest',
] as const

export type ScheduleTemplate = typeof SCHEDULE_TEMPLATES[number]

export function isScheduleTemplate(value: unknown): value is ScheduleTemplate {
    return typeof value === 'string' && (SCHEDULE_TEMPLATES as readonly string[]).includes(value)
}

/** Templates that run through the assistant (they wait for an assistant that is ready). */
export const ASSISTANT_SCHEDULE_TEMPLATES: readonly ScheduleTemplate[] = ['assistant_summary', 'assistant_message']

export const SCHEDULE_LIMITS = {
    maxJobs: 20,
    maxTimesPerJob: 6,
    /** Minimum gap between two slots of one job, in minutes. */
    minIntervalMinutes: 15,
    messageMaxChars: 1000,
    nameMaxChars: 80,
    maxProjects: 20,
} as const

/** A slot never fires again within this long of its last served instance. */
export const SCHEDULE_DUPLICATE_GUARD_MS = 20 * 60 * 60_000
/** A missed run is still served only while it is younger than this. */
export const SCHEDULE_MISSED_RUN_WINDOW_MS = 60 * 60_000

export const SCHEDULE_COMMANDS = {
    list: 'schedules_list',
    upsert: 'schedules_upsert',
    delete: 'schedules_delete',
    restoreDefaults: 'schedules_restore_defaults',
    ownerTimezoneReport: 'owner_timezone_report',
} as const

export const DEFAULT_MORNING_SCHEDULE_ID = 'default-morning-summary'
export const DEFAULT_EVENING_SCHEDULE_ID = 'default-evening-approval'

/** 0 = Sunday ... 6 = Saturday (the `Date#getUTCDay` convention). */
export type ScheduleDays = 'daily' | 'weekdays' | number[]

export interface ScheduleQuietHours { from: string; to: string }

export interface ScheduleSpec {
    /** Local `HH:MM` slots, sorted. */
    times: string[]
    days: ScheduleDays
    /** `'device'` follows the owner's reported zone; otherwise an IANA zone name. */
    timeZone: 'device' | string
    quiet?: ScheduleQuietHours
}

export type ScheduleCreatedBy = 'default' | 'owner' | 'assistant'

export interface ScheduledJob {
    id: string
    name: string
    template: ScheduleTemplate
    params: Record<string, unknown>
    schedule: ScheduleSpec
    enabled: boolean
    /** Slot (`HH:MM`) -> ISO instant of the last served nominal occurrence. */
    lastRunAt: Record<string, string>
    createdBy: ScheduleCreatedBy
}

export interface ScheduleOccurrence {
    slot: string
    /** The slot's own instant (before quiet-hours deferral); what `lastRunAt` records. */
    nominalAt: number
    /** When it actually runs (>= nominalAt). */
    at: number
}

export function buildDefaultScheduledJobs(): ScheduledJob[] {
    return [
        {
            id: DEFAULT_MORNING_SCHEDULE_ID,
            name: 'Morning project summary',
            template: 'assistant_summary',
            params: { scope: 'followed' },
            schedule: { times: ['09:00'], days: 'daily', timeZone: 'device' },
            enabled: true,
            lastRunAt: {},
            createdBy: 'default',
        },
        {
            id: DEFAULT_EVENING_SCHEDULE_ID,
            name: 'Evening auto-approval summary',
            template: 'approval_digest',
            params: {},
            schedule: { times: ['21:00'], days: 'daily', timeZone: 'device' },
            enabled: true,
            lastRunAt: {},
            createdBy: 'default',
        },
    ]
}

// ─── time zone arithmetic (Intl only) ───────────────────────────────

const DAY_MS = 86_400_000
const formatters = new Map<string, Intl.DateTimeFormat>()

function formatterFor(timeZone: string): Intl.DateTimeFormat {
    let f = formatters.get(timeZone)
    if (!f) {
        f = new Intl.DateTimeFormat('en-US', {
            timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric',
        })
        formatters.set(timeZone, f)
    }
    return f
}

export function isValidTimeZone(value: unknown): value is string {
    if (typeof value !== 'string' || !value || value.length > 80) return false
    try {
        formatterFor(value)
        return true
    } catch {
        return false
    }
}

export interface ZonedParts { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number }

export function zonedParts(ms: number, timeZone: string): ZonedParts {
    const out: Record<string, number> = {}
    for (const p of formatterFor(timeZone).formatToParts(new Date(ms))) {
        if (p.type !== 'literal') out[p.type] = Number(p.value)
    }
    const hour = out.hour === 24 ? 0 : out.hour!
    const weekday = new Date(Date.UTC(out.year!, out.month! - 1, out.day!)).getUTCDay()
    return { year: out.year!, month: out.month!, day: out.day!, hour, minute: out.minute!, second: out.second!, weekday }
}

/** Offset of `timeZone` from UTC at instant `ms`, in ms (east positive). */
function offsetMs(timeZone: string, ms: number): number {
    const p = zonedParts(ms, timeZone)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000
}

/**
 * The instant of civil time `y-m-d h:mi` in `timeZone`. A time that does not
 * exist (spring-forward gap) resolves with the pre-transition offset, i.e. to
 * the shifted wall time; a time that exists twice resolves to the first one.
 */
export function zonedWallTimeToUtc(timeZone: string, year: number, month: number, day: number, hour: number, minute: number): number {
    const guess = Date.UTC(year, month - 1, day, hour, minute)
    const before = offsetMs(timeZone, guess - DAY_MS)
    const after = offsetMs(timeZone, guess + DAY_MS)
    const valid: number[] = []
    for (const o of new Set([before, after])) {
        const t = guess - o
        if (offsetMs(timeZone, t) === o) valid.push(t)
    }
    if (valid.length > 0) return Math.min(...valid)
    return guess - before
}

function civilDatePlus(year: number, month: number, day: number, plusDays: number): { year: number; month: number; day: number; weekday: number } {
    const d = new Date(Date.UTC(year, month - 1, day + plusDays))
    return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), weekday: d.getUTCDay() }
}

// ─── slots, days, quiet hours ───────────────────────────────────────

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/

export function parseScheduleTime(value: unknown): number | null {
    if (typeof value !== 'string') return null
    const m = TIME_RE.exec(value)
    return m ? Number(m[1]) * 60 + Number(m[2]) : null
}

function dayMatches(days: ScheduleDays, weekday: number): boolean {
    if (days === 'daily') return true
    if (days === 'weekdays') return weekday >= 1 && weekday <= 5
    return days.includes(weekday)
}

/** The zone a job's wall-clock times are read in. */
export function resolveScheduleTimeZone(spec: Pick<ScheduleSpec, 'timeZone'>, deviceTimeZone: string): string {
    return spec.timeZone === 'device' ? deviceTimeZone : spec.timeZone
}

/**
 * Occurrences whose run time falls in `[fromMs, toMs]`, sorted by run time,
 * quiet-hours deferral applied. No duplicate guard (see `nextScheduleRun` /
 * `dueScheduleRun`).
 */
export function scheduleOccurrences(spec: ScheduleSpec, timeZone: string, fromMs: number, toMs: number): ScheduleOccurrence[] {
    const out: ScheduleOccurrence[] = []
    const start = zonedParts(fromMs, timeZone)
    const spanDays = Math.ceil((toMs - fromMs) / DAY_MS)
    const quietFrom = spec.quiet ? parseScheduleTime(spec.quiet.from) : null
    const quietTo = spec.quiet ? parseScheduleTime(spec.quiet.to) : null
    const quiet = quietFrom !== null && quietTo !== null && quietFrom !== quietTo
    // Deferral can move a run by up to a day, so look a couple of days back.
    for (let k = -2; k <= spanDays + 2; k++) {
        const date = civilDatePlus(start.year, start.month, start.day, k)
        if (!dayMatches(spec.days, date.weekday)) continue
        for (const slot of spec.times) {
            const minutes = parseScheduleTime(slot)
            if (minutes === null) continue
            const nominalAt = zonedWallTimeToUtc(timeZone, date.year, date.month, date.day, Math.floor(minutes / 60), minutes % 60)
            let at = nominalAt
            if (quiet) {
                const local = zonedParts(nominalAt, timeZone)
                const mins = local.hour * 60 + local.minute
                const wraps = quietFrom! > quietTo!
                const inside = wraps ? (mins >= quietFrom! || mins < quietTo!) : (mins >= quietFrom! && mins < quietTo!)
                if (inside) {
                    const endDate = wraps && mins >= quietFrom!
                        ? civilDatePlus(local.year, local.month, local.day, 1)
                        : { year: local.year, month: local.month, day: local.day }
                    at = zonedWallTimeToUtc(timeZone, endDate.year, endDate.month, endDate.day, Math.floor(quietTo! / 60), quietTo! % 60)
                }
            }
            if (at >= fromMs && at <= toMs) out.push({ slot, nominalAt, at })
        }
    }
    return out.sort((a, b) => a.at - b.at || a.slot.localeCompare(b.slot))
}

/** True when this slot was served less than 20 h before the occurrence (or after it). */
export function isDuplicateOccurrence(lastRunAt: Record<string, string> | undefined, occ: Pick<ScheduleOccurrence, 'slot' | 'nominalAt'>): boolean {
    const last = lastRunAt?.[occ.slot]
    if (!last) return false
    const t = Date.parse(last)
    if (!Number.isFinite(t)) return false
    return occ.nominalAt - t < SCHEDULE_DUPLICATE_GUARD_MS
}

/** `template` is optional so a bare spec can be evaluated; assistant templates ignore quiet hours. */
type JobTiming = Pick<ScheduledJob, 'schedule' | 'lastRunAt'> & { template?: ScheduleTemplate }

/**
 * Quiet hours hold back PUSH templates only. An assistant template is queued
 * for the assistant at its time (its own reply push honors the owner's
 * notification settings), so its spec is evaluated without the window.
 */
export function effectiveScheduleSpec(template: ScheduleTemplate | undefined, spec: ScheduleSpec): ScheduleSpec {
    if (!template || !ASSISTANT_SCHEDULE_TEMPLATES.includes(template) || !spec.quiet) return spec
    const { quiet: _quiet, ...rest } = spec
    return rest
}

/** The next run strictly after `nowMs` (null: no times or no matching day within 9 days). */
export function nextScheduleRun(job: JobTiming, nowMs: number, deviceTimeZone: string): ScheduleOccurrence | null {
    const tz = resolveScheduleTimeZone(job.schedule, deviceTimeZone)
    const list = scheduleOccurrences(effectiveScheduleSpec(job.template, job.schedule), tz, nowMs + 1, nowMs + 9 * DAY_MS)
    return list.find((o) => !isDuplicateOccurrence(job.lastRunAt, o)) ?? null
}

/**
 * The run to serve now: the latest occurrence whose run time has passed and is
 * less than an hour old, unless that slot was already served. Older missed
 * runs are dropped (never replayed in a burst).
 */
export function dueScheduleRun(job: JobTiming, nowMs: number, deviceTimeZone: string): ScheduleOccurrence | null {
    const tz = resolveScheduleTimeZone(job.schedule, deviceTimeZone)
    const list = scheduleOccurrences(effectiveScheduleSpec(job.template, job.schedule), tz, nowMs - SCHEDULE_MISSED_RUN_WINDOW_MS, nowMs)
    const latest = list[list.length - 1]
    // The latest occurrence served already: nothing older counts as "missed".
    return latest && !isDuplicateOccurrence(job.lastRunAt, latest) ? latest : null
}

// ─── input normalization ────────────────────────────────────────────

export type ScheduleResult<T> = { ok: true; value: T } | { ok: false; code: string; error: string }

function bad<T>(code: string, error: string): ScheduleResult<T> {
    return { ok: false, code, error }
}

function isRecord(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v)
}

export function normalizeScheduleDays(raw: unknown): ScheduleResult<ScheduleDays> {
    if (raw === 'daily' || raw === 'weekdays') return { ok: true, value: raw }
    if (Array.isArray(raw)) {
        const days = [...new Set(raw)]
        if (days.length > 0 && days.every((d) => typeof d === 'number' && Number.isInteger(d) && d >= 0 && d <= 6)) {
            return { ok: true, value: (days as number[]).sort((a, b) => a - b) }
        }
    }
    return bad('invalid_days', 'days must be "daily", "weekdays" or a non-empty list of weekdays 0 (Sunday) to 6')
}

export function normalizeScheduleSpec(raw: unknown): ScheduleResult<ScheduleSpec> {
    if (!isRecord(raw)) return bad('invalid_schedule', 'schedule must be an object')
    const timesRaw = raw.times
    if (!Array.isArray(timesRaw) || timesRaw.length === 0) return bad('invalid_times', 'schedule.times needs at least one HH:MM time')
    if (timesRaw.length > SCHEDULE_LIMITS.maxTimesPerJob) return bad('too_many_times', `at most ${SCHEDULE_LIMITS.maxTimesPerJob} times per job`)
    const mins: number[] = []
    for (const t of timesRaw) {
        const m = parseScheduleTime(t)
        if (m === null) return bad('invalid_times', `"${String(t)}" is not an HH:MM time (24-hour)`)
        mins.push(m)
    }
    const sorted = [...new Set(mins)].sort((a, b) => a - b)
    if (sorted.length !== mins.length) return bad('invalid_times', 'duplicate times')
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i]! - sorted[i - 1]! < SCHEDULE_LIMITS.minIntervalMinutes) {
            return bad('times_too_close', `times must be at least ${SCHEDULE_LIMITS.minIntervalMinutes} minutes apart`)
        }
    }
    // Wrap-around gap (last -> first next day).
    if (sorted.length > 1 && sorted[0]! + 1440 - sorted[sorted.length - 1]! < SCHEDULE_LIMITS.minIntervalMinutes) {
        return bad('times_too_close', `times must be at least ${SCHEDULE_LIMITS.minIntervalMinutes} minutes apart`)
    }
    const days = normalizeScheduleDays(raw.days === undefined ? 'daily' : raw.days)
    if (!days.ok) return days
    const tzRaw = raw.timeZone === undefined ? 'device' : raw.timeZone
    if (tzRaw !== 'device' && !isValidTimeZone(tzRaw)) return bad('invalid_time_zone', `unknown time zone "${String(tzRaw)}"`)
    const spec: ScheduleSpec = {
        times: sorted.map((m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`),
        days: days.value,
        timeZone: tzRaw as string,
    }
    if (raw.quiet !== undefined && raw.quiet !== null) {
        const q = raw.quiet
        if (!isRecord(q)) return bad('invalid_quiet', 'quiet must be { from, to }')
        const from = parseScheduleTime(q.from)
        const to = parseScheduleTime(q.to)
        if (from === null || to === null || from === to) return bad('invalid_quiet', 'quiet.from and quiet.to must be different HH:MM times')
        spec.quiet = { from: q.from as string, to: q.to as string }
    }
    return { ok: true, value: spec }
}

export function normalizeScheduleParams(template: ScheduleTemplate, raw: unknown): ScheduleResult<Record<string, unknown>> {
    const p = isRecord(raw) ? raw : {}
    if (template === 'assistant_message') {
        const text = typeof p.text === 'string' ? p.text.trim() : ''
        if (!text) return bad('invalid_params', 'assistant_message needs params.text')
        if (text.length > SCHEDULE_LIMITS.messageMaxChars) return bad('invalid_params', `params.text is limited to ${SCHEDULE_LIMITS.messageMaxChars} characters`)
        return { ok: true, value: { text } }
    }
    if (template === 'assistant_summary') {
        if (p.scope === 'selected') {
            const projects = Array.isArray(p.projects) ? p.projects.filter((x): x is string => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim().slice(0, 100)) : []
            if (projects.length === 0) return bad('invalid_params', 'scope "selected" needs params.projects')
            return { ok: true, value: { scope: 'selected', projects: [...new Set(projects)].slice(0, SCHEDULE_LIMITS.maxProjects) } }
        }
        return { ok: true, value: { scope: 'followed' } }
    }
    return { ok: true, value: {} }
}

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/

export interface ScheduleUpsertContext {
    existing?: ScheduledJob
    /** Who is writing; kept from `existing` on an update. */
    createdBy: ScheduleCreatedBy
    /** Id for a new job that supplied none. */
    newId: () => string
}

/**
 * Build the stored record from an upsert request. An update (matching `id`)
 * merges: omitted fields keep their value, `schedule` merges key-wise
 * (`quiet: null` clears the quiet hours).
 */
export function normalizeScheduleUpsert(raw: unknown, ctx: ScheduleUpsertContext): ScheduleResult<ScheduledJob> {
    if (!isRecord(raw)) return bad('invalid_args', 'job must be an object')
    const prev = ctx.existing
    const id = prev?.id ?? (typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : ctx.newId())
    if (!ID_RE.test(id)) return bad('invalid_id', 'id must be 1-64 letters, digits, "-" or "_"')
    const nameRaw = raw.name !== undefined ? raw.name : prev?.name
    const name = typeof nameRaw === 'string' ? nameRaw.trim() : ''
    if (!name) return bad('invalid_name', 'name is required')
    if (name.length > SCHEDULE_LIMITS.nameMaxChars) return bad('invalid_name', `name is limited to ${SCHEDULE_LIMITS.nameMaxChars} characters`)
    const template = raw.template !== undefined ? raw.template : prev?.template
    if (!isScheduleTemplate(template)) return bad('invalid_template', `template must be one of ${SCHEDULE_TEMPLATES.join(', ')}`)
    const sameTemplate = prev?.template === template
    const params = normalizeScheduleParams(template, raw.params !== undefined ? raw.params : (sameTemplate ? prev?.params : {}))
    if (!params.ok) return params
    let scheduleIn: unknown = raw.schedule
    if (prev) {
        const patch = isRecord(raw.schedule) ? raw.schedule : {}
        const merged: Record<string, unknown> = { ...prev.schedule, ...patch }
        if (patch.quiet === null) delete merged.quiet
        scheduleIn = merged
    }
    const spec = normalizeScheduleSpec(scheduleIn)
    if (!spec.ok) return spec
    const enabledRaw = raw.enabled !== undefined ? raw.enabled : (prev?.enabled ?? true)
    if (typeof enabledRaw !== 'boolean') return bad('invalid_enabled', 'enabled must be a boolean')
    // Slots no longer scheduled forget their last run.
    const lastRunAt: Record<string, string> = {}
    for (const slot of spec.value.times) {
        const v = prev?.lastRunAt?.[slot]
        if (v) lastRunAt[slot] = v
    }
    return {
        ok: true,
        value: { id, name, template, params: params.value, schedule: spec.value, enabled: enabledRaw, lastRunAt, createdBy: prev?.createdBy ?? ctx.createdBy },
    }
}

/** Re-validate a record read from disk; returns null for an unusable one. */
export function normalizeStoredScheduledJob(raw: unknown): ScheduledJob | null {
    if (!isRecord(raw)) return null
    const createdBy = raw.createdBy === 'default' || raw.createdBy === 'assistant' ? raw.createdBy : 'owner'
    const res = normalizeScheduleUpsert(raw, { createdBy, newId: () => '' })
    if (!res.ok) return null
    const lastRunAt: Record<string, string> = {}
    if (isRecord(raw.lastRunAt)) {
        for (const slot of res.value.schedule.times) {
            const v = raw.lastRunAt[slot]
            if (typeof v === 'string' && Number.isFinite(Date.parse(v))) lastRunAt[slot] = v
        }
    }
    return { ...res.value, lastRunAt, createdBy }
}
