import { describe, expect, it } from 'vitest'
import {
    buildDefaultScheduledJobs,
    dueScheduleRun,
    nextScheduleRun,
    normalizeScheduleSpec,
    normalizeScheduleUpsert,
    normalizeStoredScheduledJob,
    scheduleOccurrences,
    zonedParts,
    zonedWallTimeToUtc,
    type ScheduledJob,
    type ScheduleSpec,
} from '../src/schedules'

const iso = (ms: number) => new Date(ms).toISOString()
const job = (schedule: Partial<ScheduleSpec>, lastRunAt: Record<string, string> = {}) => ({
    schedule: { times: ['09:00'], days: 'daily' as const, timeZone: 'device', ...schedule } as ScheduleSpec,
    lastRunAt,
})
const local = (ms: number, tz: string) => {
    const p = zonedParts(ms, tz)
    const f = (n: number) => String(n).padStart(2, '0')
    return `${p.year}-${f(p.month)}-${f(p.day)} ${f(p.hour)}:${f(p.minute)}`
}

describe('wall time -> instant', () => {
    it('maps ordinary, gap and overlap local times in New York', () => {
        const ny = 'America/New_York'
        expect(iso(zonedWallTimeToUtc(ny, 2026, 6, 1, 9, 0))).toBe('2026-06-01T13:00:00.000Z')
        // 2026-03-08 02:30 does not exist: it runs at 03:30 EDT.
        expect(iso(zonedWallTimeToUtc(ny, 2026, 3, 8, 2, 30))).toBe('2026-03-08T07:30:00.000Z')
        // 2026-11-01 01:30 exists twice: the first (EDT) one wins.
        expect(iso(zonedWallTimeToUtc(ny, 2026, 11, 1, 1, 30))).toBe('2026-11-01T05:30:00.000Z')
    })
})

describe('nextScheduleRun', () => {
    it('daily 09:00 follows the device zone, and the zone changing moves the next run', () => {
        const now = Date.parse('2026-06-01T01:00:00Z') // 10:00 in Seoul, 21:00 previous day in New York
        const j = job({ times: ['09:00'] })
        const seoul = nextScheduleRun(j, now, 'Asia/Seoul')!
        expect(local(seoul.at, 'Asia/Seoul')).toBe('2026-06-02 09:00')
        const ny = nextScheduleRun(j, now, 'America/New_York')!
        expect(local(ny.at, 'America/New_York')).toBe('2026-06-01 09:00')
        // A fixed zone ignores the device zone.
        const fixed = nextScheduleRun(job({ timeZone: 'Asia/Seoul' }), now, 'America/New_York')!
        expect(fixed.at).toBe(seoul.at)
    })

    it('travel day: Seoul 09:00 already served, then arriving in New York does not fire a second time', () => {
        const served = Date.parse('2026-06-01T00:00:00Z') // Seoul 09:00 on the 1st
        const j = job({}, { '09:00': iso(served) })
        // Landed in New York at 10:00 local the same calendar day (14:00Z): New York 09:00 was 5 h after the Seoul run.
        const now = Date.parse('2026-06-01T14:00:00Z')
        expect(dueScheduleRun(j, now, 'America/New_York')).toBeNull()
        const next = nextScheduleRun(j, now, 'America/New_York')!
        expect(local(next.at, 'America/New_York')).toBe('2026-06-02 09:00')
        // And the way back: New York 09:00 served, now in Seoul, the 10 h-later Seoul 09:00 is skipped too.
        const served2 = Date.parse('2026-06-02T13:00:00Z')
        const back = job({}, { '09:00': iso(served2) })
        const next2 = nextScheduleRun(back, Date.parse('2026-06-02T14:00:00Z'), 'Asia/Seoul')!
        expect(local(next2.at, 'Asia/Seoul')).toBe('2026-06-04 09:00')
    })

    it('DST gap day: 02:30 runs at 03:30; overlap day: 01:30 runs once, at the first occurrence', () => {
        const ny = 'America/New_York'
        const gap = nextScheduleRun(job({ times: ['02:30'] }), Date.parse('2026-03-08T00:00:00Z'), ny)!
        expect(iso(gap.at)).toBe('2026-03-08T07:30:00.000Z')
        expect(local(gap.at, ny)).toBe('2026-03-08 03:30')
        const list = scheduleOccurrences(job({ times: ['01:30'] }).schedule, ny, Date.parse('2026-11-01T00:00:00Z'), Date.parse('2026-11-01T23:59:00Z'))
        expect(list.map((o) => iso(o.at))).toEqual(['2026-11-01T05:30:00.000Z'])
    })

    it('weekdays skip the weekend; a weekday list picks only those days', () => {
        // 2026-06-05 is a Friday; Fri 10:00 -> next weekday run is Monday 06-08.
        const fri = Date.parse('2026-06-05T10:00:00+09:00')
        const next = nextScheduleRun(job({ days: 'weekdays', timeZone: 'Asia/Seoul' }), fri, 'UTC')!
        expect(local(next.at, 'Asia/Seoul')).toBe('2026-06-08 09:00')
        const mon = nextScheduleRun(job({ days: [1], timeZone: 'Asia/Seoul' }), Date.parse('2026-06-08T10:00:00+09:00'), 'UTC')!
        expect(local(mon.at, 'Asia/Seoul')).toBe('2026-06-15 09:00')
        const sunSat = nextScheduleRun(job({ days: [6, 0], timeZone: 'Asia/Seoul' }), fri, 'UTC')!
        expect(local(sunSat.at, 'Asia/Seoul')).toBe('2026-06-06 09:00')
    })

    it('several times pick the nearest slot', () => {
        const j = job({ times: ['08:00', '12:30', '21:00'], timeZone: 'UTC' })
        expect(local(nextScheduleRun(j, Date.parse('2026-06-01T09:00:00Z'), 'UTC')!.at, 'UTC')).toBe('2026-06-01 12:30')
        expect(local(nextScheduleRun(j, Date.parse('2026-06-01T22:00:00Z'), 'UTC')!.at, 'UTC')).toBe('2026-06-02 08:00')
    })

    it('quiet hours defer to the end of the window, also across midnight', () => {
        const j = job({ times: ['23:00'], timeZone: 'UTC', quiet: { from: '22:00', to: '07:00' } })
        const n = nextScheduleRun(j, Date.parse('2026-06-01T12:00:00Z'), 'UTC')!
        expect(local(n.nominalAt, 'UTC')).toBe('2026-06-01 23:00')
        expect(local(n.at, 'UTC')).toBe('2026-06-02 07:00')
        const early = job({ times: ['03:00'], timeZone: 'UTC', quiet: { from: '22:00', to: '07:00' } })
        expect(local(nextScheduleRun(early, Date.parse('2026-06-01T12:00:00Z'), 'UTC')!.at, 'UTC')).toBe('2026-06-02 07:00')
        // Outside the window nothing moves; a same-day window defers within the day.
        const outside = job({ times: ['09:00'], timeZone: 'UTC', quiet: { from: '22:00', to: '07:00' } })
        expect(local(nextScheduleRun(outside, Date.parse('2026-06-01T00:00:00Z'), 'UTC')!.at, 'UTC')).toBe('2026-06-01 09:00')
        const lunch = job({ times: ['12:30'], timeZone: 'UTC', quiet: { from: '12:00', to: '13:00' } })
        expect(local(nextScheduleRun(lunch, Date.parse('2026-06-01T00:00:00Z'), 'UTC')!.at, 'UTC')).toBe('2026-06-01 13:00')
    })

    it('a deferred run does not make the next day look like a duplicate (guard is on the nominal slot)', () => {
        const j = job({ times: ['23:00'], timeZone: 'UTC', quiet: { from: '22:00', to: '07:00' } })
        const first = nextScheduleRun(j, Date.parse('2026-06-01T12:00:00Z'), 'UTC')!
        const served = { '23:00': iso(first.nominalAt) }
        const next = nextScheduleRun({ ...j, lastRunAt: served }, first.at + 1, 'UTC')!
        expect(local(next.nominalAt, 'UTC')).toBe('2026-06-02 23:00')
    })
})

describe('quiet hours by template', () => {
    it('hold push templates but not assistant templates', () => {
        const base = job({ times: ['23:00'], timeZone: 'UTC', quiet: { from: '22:00', to: '07:00' } })
        const now = Date.parse('2026-06-01T12:00:00Z')
        expect(local(nextScheduleRun({ ...base, template: 'approval_digest' }, now, 'UTC')!.at, 'UTC')).toBe('2026-06-02 07:00')
        expect(local(nextScheduleRun({ ...base, template: 'assistant_message' }, now, 'UTC')!.at, 'UTC')).toBe('2026-06-01 23:00')
    })
})

describe('dueScheduleRun', () => {
    const j = job({ times: ['09:00'], timeZone: 'UTC' })
    it('fires inside the slot minute and shortly after (missed within an hour)', () => {
        expect(dueScheduleRun(j, Date.parse('2026-06-01T09:00:20Z'), 'UTC')?.slot).toBe('09:00')
        expect(dueScheduleRun(j, Date.parse('2026-06-01T09:50:00Z'), 'UTC')?.slot).toBe('09:00')
    })
    it('does not replay a run missed more than an hour ago, nor before the slot', () => {
        expect(dueScheduleRun(j, Date.parse('2026-06-01T10:01:00Z'), 'UTC')).toBeNull()
        expect(dueScheduleRun(j, Date.parse('2026-06-01T08:59:00Z'), 'UTC')).toBeNull()
    })
    it('fires once: a served slot is not due again', () => {
        const now = Date.parse('2026-06-01T09:10:00Z')
        const due = dueScheduleRun(j, now, 'UTC')!
        expect(dueScheduleRun({ ...j, lastRunAt: { '09:00': iso(due.nominalAt) } }, now + 60_000, 'UTC')).toBeNull()
    })
    it('only the last of several missed slots is served', () => {
        const two = job({ times: ['09:00', '09:20'], timeZone: 'UTC' })
        const now = Date.parse('2026-06-01T09:30:00Z')
        const due = dueScheduleRun(two, now, 'UTC')!
        expect(due.slot).toBe('09:20')
        expect(dueScheduleRun({ ...two, lastRunAt: { '09:20': iso(due.nominalAt) } }, now + 60_000, 'UTC')).toBeNull()
    })
})

describe('normalization', () => {
    it('sorts times and enforces limits', () => {
        const ok = normalizeScheduleSpec({ times: ['21:00', '09:00'], days: [3, 1], timeZone: 'Asia/Seoul' })
        expect(ok).toEqual({ ok: true, value: { times: ['09:00', '21:00'], days: [1, 3], timeZone: 'Asia/Seoul' } })
        expect(normalizeScheduleSpec({ times: ['09:00', '09:10'] })).toMatchObject({ ok: false, code: 'times_too_close' })
        expect(normalizeScheduleSpec({ times: ['1:00'] })).toMatchObject({ ok: false, code: 'invalid_times' })
        expect(normalizeScheduleSpec({ times: ['01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00'] })).toMatchObject({ ok: false, code: 'too_many_times' })
        expect(normalizeScheduleSpec({ times: ['09:00'], timeZone: 'Mars/Base' })).toMatchObject({ ok: false, code: 'invalid_time_zone' })
        expect(normalizeScheduleSpec({ times: ['09:00'], quiet: { from: '08:00', to: '08:00' } })).toMatchObject({ ok: false, code: 'invalid_quiet' })
    })

    it('validates template params (message text <= 1000)', () => {
        const mk = (raw: unknown) => normalizeScheduleUpsert(raw, { createdBy: 'owner', newId: () => 'job1' })
        expect(mk({ name: 'Mon deps', template: 'assistant_message', params: { text: 'check deps' }, schedule: { times: ['09:00'], days: [1] } })).toMatchObject({ ok: true })
        expect(mk({ name: 'x', template: 'assistant_message', params: { text: 'a'.repeat(1001) }, schedule: { times: ['09:00'] } })).toMatchObject({ ok: false, code: 'invalid_params' })
        expect(mk({ name: 'x', template: 'assistant_message', schedule: { times: ['09:00'] } })).toMatchObject({ ok: false })
        expect(mk({ name: 'x', template: 'nope', schedule: { times: ['09:00'] } })).toMatchObject({ ok: false, code: 'invalid_template' })
    })

    it('an update merges and keeps createdBy and last runs of kept slots', () => {
        const [morning] = buildDefaultScheduledJobs() as [ScheduledJob, ScheduledJob]
        const existing = { ...morning, lastRunAt: { '09:00': '2026-06-01T00:00:00.000Z' } }
        const upd = normalizeScheduleUpsert({ id: existing.id, schedule: { quiet: { from: '22:00', to: '07:00' } } }, { existing, createdBy: 'assistant', newId: () => 'z' })
        expect(upd).toMatchObject({ ok: true, value: { createdBy: 'default', lastRunAt: { '09:00': '2026-06-01T00:00:00.000Z' }, schedule: { times: ['09:00'], quiet: { from: '22:00', to: '07:00' } } } })
        const moved = normalizeScheduleUpsert({ id: existing.id, schedule: { times: ['10:00'], quiet: null } }, { existing, createdBy: 'owner', newId: () => 'z' })
        expect(moved).toMatchObject({ ok: true, value: { lastRunAt: {} } })
        expect((moved as { value: ScheduledJob }).value.schedule.quiet).toBeUndefined()
    })

    it('drops an unusable stored record', () => {
        expect(normalizeStoredScheduledJob({ id: 'a', name: 'n', template: 'bogus', schedule: { times: ['09:00'] } })).toBeNull()
        expect(normalizeStoredScheduledJob(buildDefaultScheduledJobs()[0])).not.toBeNull()
    })
})

