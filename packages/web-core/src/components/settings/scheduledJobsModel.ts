/**
 * Model for Settings → Scheduled jobs (design 2026-11-29 §1): wire shapes the
 * daemon's `schedules_*` commands answer, the editor draft and its conversion
 * to the upsert payload. Pure, so it is testable without React.
 */
import {
    SCHEDULE_LIMITS,
    type ScheduleDays,
    type ScheduledJob,
    type ScheduleTemplate,
} from '@adhdev/mesh-shared'

export const SCHEDULE_LIST_COMMAND = 'schedules_list'
export const SCHEDULE_UPSERT_COMMAND = 'schedules_upsert'
export const SCHEDULE_DELETE_COMMAND = 'schedules_delete'
export const SCHEDULE_RESTORE_COMMAND = 'schedules_restore_defaults'
export const OWNER_TIMEZONE_REPORT_COMMAND = 'owner_timezone_report'

/** Templates in the order the "Add" picker offers them. */
export const SCHEDULE_TEMPLATE_ORDER: readonly ScheduleTemplate[] = [
    'assistant_summary', 'approval_digest', 'needs_you_digest', 'assistant_message', 'quota_digest',
]

/** Quiet hours hold back pushes only; an assistant template ignores them. */
export function templateUsesQuietHours(template: ScheduleTemplate): boolean {
    return template !== 'assistant_summary' && template !== 'assistant_message'
}

export interface ScheduledJobView extends ScheduledJob {
    nextRunAt: string | null
    nextRunLocal: string | null
    resolvedTimeZone: string
}

export interface ScheduleListBody {
    schedules: ScheduledJobView[]
    deviceTimeZone: string
    timeZoneReported: boolean
}

/** Cloud wraps the daemon reply once (`{ result }`), standalone returns it raw. */
export function unwrapScheduleBody(res: any): any {
    return res?.result && typeof res.result === 'object' ? res.result : res
}

export function parseScheduleList(res: any): ScheduleListBody | null {
    const b = unwrapScheduleBody(res)
    if (!b || b.success === false || !Array.isArray(b.schedules)) return null
    return {
        schedules: b.schedules as ScheduledJobView[],
        deviceTimeZone: typeof b.deviceTimeZone === 'string' ? b.deviceTimeZone : '',
        timeZoneReported: b.timeZoneReported === true,
    }
}

export interface JobDraft {
    id?: string
    name: string
    template: ScheduleTemplate
    enabled: boolean
    /** assistant_message */
    text: string
    /** assistant_summary */
    scope: 'followed' | 'selected'
    /** Comma-separated project names (scope "selected"). */
    projects: string
    times: string[]
    daysMode: 'daily' | 'weekdays' | 'custom'
    customDays: number[]
    tzMode: 'device' | 'fixed'
    fixedTz: string
    quietOn: boolean
    quietFrom: string
    quietTo: string
}

export function emptyDraft(template: ScheduleTemplate, name = ''): JobDraft {
    return {
        name, template, enabled: true, text: '', scope: 'followed', projects: '',
        times: ['09:00'], daysMode: 'daily', customDays: [1], tzMode: 'device', fixedTz: '',
        quietOn: false, quietFrom: '22:00', quietTo: '07:00',
    }
}

export function draftFromJob(job: ScheduledJob): JobDraft {
    const d = emptyDraft(job.template, job.name)
    d.id = job.id
    d.enabled = job.enabled
    d.times = [...job.schedule.times]
    const days: ScheduleDays = job.schedule.days
    if (days === 'daily' || days === 'weekdays') d.daysMode = days
    else { d.daysMode = 'custom'; d.customDays = [...days] }
    if (job.schedule.timeZone === 'device') d.tzMode = 'device'
    else { d.tzMode = 'fixed'; d.fixedTz = job.schedule.timeZone }
    if (job.schedule.quiet) { d.quietOn = true; d.quietFrom = job.schedule.quiet.from; d.quietTo = job.schedule.quiet.to }
    if (job.template === 'assistant_message') d.text = typeof job.params.text === 'string' ? job.params.text : ''
    if (job.template === 'assistant_summary' && job.params.scope === 'selected') {
        d.scope = 'selected'
        d.projects = Array.isArray(job.params.projects) ? (job.params.projects as string[]).join(', ') : ''
    }
    return d
}

/** The `{ job }` body of `schedules_upsert` (server-side validation is the authority). */
export function draftToJob(d: JobDraft): Record<string, unknown> {
    const params: Record<string, unknown> = {}
    if (d.template === 'assistant_message') params.text = d.text.trim()
    if (d.template === 'assistant_summary') {
        if (d.scope === 'selected') {
            params.scope = 'selected'
            params.projects = d.projects.split(',').map((s) => s.trim()).filter(Boolean)
        } else params.scope = 'followed'
    }
    const days: ScheduleDays = d.daysMode === 'custom' ? [...d.customDays].sort((a, b) => a - b) : d.daysMode
    return {
        ...(d.id ? { id: d.id } : {}),
        name: d.name.trim(),
        template: d.template,
        params,
        enabled: d.enabled,
        schedule: {
            times: d.times,
            days,
            timeZone: d.tzMode === 'device' ? 'device' : d.fixedTz,
            // null clears quiet hours on an update; a push-only setting, so never sent for assistant templates.
            quiet: d.quietOn && templateUsesQuietHours(d.template) ? { from: d.quietFrom, to: d.quietTo } : null,
        },
    }
}

/** Client-side checks for instant feedback; null = looks fine (the daemon re-validates). */
export function draftProblem(d: JobDraft): 'name' | 'times' | 'message' | 'projects' | 'weekdays' | 'timeZone' | 'quiet' | null {
    if (!d.name.trim()) return 'name'
    if (d.times.length === 0 || d.times.length > SCHEDULE_LIMITS.maxTimesPerJob || d.times.some((t) => !/^([01]\d|2[0-3]):[0-5]\d$/.test(t))) return 'times'
    const mins = d.times.map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))).sort((a, b) => a - b)
    for (let i = 1; i < mins.length; i++) if (mins[i]! - mins[i - 1]! < SCHEDULE_LIMITS.minIntervalMinutes) return 'times'
    if (new Set(mins).size !== mins.length) return 'times'
    if (d.template === 'assistant_message' && (!d.text.trim() || d.text.length > SCHEDULE_LIMITS.messageMaxChars)) return 'message'
    if (d.template === 'assistant_summary' && d.scope === 'selected' && !d.projects.split(',').some((s) => s.trim())) return 'projects'
    if (d.daysMode === 'custom' && d.customDays.length === 0) return 'weekdays'
    if (d.tzMode === 'fixed' && !d.fixedTz) return 'timeZone'
    if (d.quietOn && templateUsesQuietHours(d.template) && d.quietFrom === d.quietTo) return 'quiet'
    return null
}

/** The viewer's own zone (what the dashboard reports to the daemon). */
export function browserTimeZone(): string | null {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
        return typeof tz === 'string' && tz ? tz : null
    } catch {
        return null
    }
}

const FALLBACK_ZONES = [
    'UTC', 'Asia/Seoul', 'Asia/Tokyo', 'Asia/Shanghai', 'Asia/Singapore', 'Asia/Kolkata', 'Europe/London', 'Europe/Berlin',
    'Europe/Paris', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles', 'Australia/Sydney',
]

export function timeZoneChoices(current?: string): string[] {
    let zones: string[] = FALLBACK_ZONES
    try {
        const all = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone')
        if (all && all.length > 0) zones = all.includes('UTC') ? all : ['UTC', ...all]
    } catch { /* keep the fallback */ }
    return current && !zones.includes(current) ? [current, ...zones] : zones
}

/** Next-run instant written in the VIEWER's time zone (not the job's). */
export function formatNextRun(iso: string | null, viewerTimeZone: string | null, locale?: string): string | null {
    if (!iso) return null
    const ms = Date.parse(iso)
    if (!Number.isFinite(ms)) return null
    try {
        return new Intl.DateTimeFormat(locale, {
            dateStyle: 'medium', timeStyle: 'short', ...(viewerTimeZone ? { timeZone: viewerTimeZone } : {}),
        }).format(new Date(ms))
    } catch {
        return new Date(ms).toLocaleString()
    }
}
