// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ScheduledJobsSection } from '../../../src/components/settings/ScheduledJobsSection'
import { OwnerTimezoneReporter } from '../../../src/components/settings/OwnerTimezoneReporter'
import { TransportProvider } from '../../../src/context/TransportContext'
import {
    draftFromJob, draftProblem, draftToJob, emptyDraft, formatNextRun, parseScheduleList, templateUsesQuietHours,
    type ScheduledJobView,
} from '../../../src/components/settings/scheduledJobsModel'
import en from '../../../src/i18n/locales/en/common.json'

const hoisted = vi.hoisted(() => ({ ides: [] as any[] }))
vi.mock('../../../src/context/BaseDaemonContext', () => ({ useBaseDaemons: () => ({ ides: hoisted.ides }) }))

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }

const MORNING: ScheduledJobView = {
    id: 'default-morning-summary', name: 'Morning project summary', template: 'assistant_summary', params: { scope: 'followed' },
    schedule: { times: ['09:00'], days: 'daily', timeZone: 'device' }, enabled: true, lastRunAt: {}, createdBy: 'default',
    nextRunAt: '2026-12-01T00:00:00.000Z', nextRunLocal: '2026-12-01 09:00 Asia/Seoul', resolvedTimeZone: 'Asia/Seoul',
}
const BY_ASSISTANT: ScheduledJobView = {
    id: 'sch-1', name: 'Dependency check', template: 'assistant_message', params: { text: 'check deps' },
    schedule: { times: ['09:00'], days: [1], timeZone: 'Asia/Seoul' }, enabled: true, lastRunAt: {}, createdBy: 'assistant',
    nextRunAt: '2026-12-07T00:00:00.000Z', nextRunLocal: '2026-12-07 09:00 Asia/Seoul', resolvedTimeZone: 'Asia/Seoul',
}
const listReply = (schedules: ScheduledJobView[], reported = true) => ({ success: true, schedules, deviceTimeZone: 'Asia/Seoul', timeZoneReported: reported })

describe('scheduledJobsModel', () => {
    it('round-trips a job through the editor draft', () => {
        const d = draftFromJob(BY_ASSISTANT)
        expect(d).toMatchObject({ template: 'assistant_message', text: 'check deps', daysMode: 'custom', customDays: [1], tzMode: 'fixed', fixedTz: 'Asia/Seoul' })
        expect(draftToJob(d)).toMatchObject({ id: 'sch-1', params: { text: 'check deps' }, schedule: { times: ['09:00'], days: [1], timeZone: 'Asia/Seoul', quiet: null } })
        expect(draftToJob(emptyDraft('quota_digest', 'Q'))).toMatchObject({ schedule: { days: 'daily', timeZone: 'device' } })
    })

    it('flags what the daemon would refuse; assistant templates never send quiet hours', () => {
        expect(draftProblem(emptyDraft('quota_digest', ''))).toBe('name')
        expect(draftProblem({ ...emptyDraft('quota_digest', 'Q'), times: ['09:00', '09:10'] })).toBe('times')
        expect(draftProblem(emptyDraft('assistant_message', 'M'))).toBe('message')
        expect(draftProblem({ ...emptyDraft('assistant_summary', 'S'), scope: 'selected' })).toBe('projects')
        expect(draftProblem({ ...emptyDraft('quota_digest', 'Q'), daysMode: 'custom', customDays: [] })).toBe('weekdays')
        expect(draftProblem({ ...emptyDraft('quota_digest', 'Q'), quietOn: true, quietFrom: '07:00', quietTo: '07:00' })).toBe('quiet')
        expect(draftProblem(emptyDraft('quota_digest', 'Q'))).toBeNull()
        expect(templateUsesQuietHours('assistant_message')).toBe(false)
        expect((draftToJob({ ...emptyDraft('assistant_summary', 'S'), quietOn: true }) as any).schedule.quiet).toBeNull()
    })

    it('shows the next run in the viewer zone, and unwraps the cloud reply shape', () => {
        expect(formatNextRun('2026-12-01T00:00:00.000Z', 'Asia/Seoul', 'en')).toContain('9:00')
        expect(formatNextRun('2026-12-01T00:00:00.000Z', 'America/New_York', 'en')).toContain('7:00')
        expect(formatNextRun(null, 'UTC')).toBeNull()
        expect(parseScheduleList({ success: true, result: listReply([MORNING]) })?.schedules).toHaveLength(1)
        expect(parseScheduleList({ success: false })).toBeNull()
    })
})

describe('ScheduledJobsSection', () => {
    let container: HTMLDivElement
    let root: Root
    beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
    afterEach(() => { act(() => root.unmount()); container.remove() })
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    const MACH = [{ id: 'daemon_a', name: 'MacA', online: true }]
    const mount = async (send: any, machines = MACH) => {
        await act(async () => { root.render(<ScheduledJobsSection machines={machines} sendCommand={send} />); await flush() })
    }
    const setValue = (el: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement, value: string) => {
        const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(el, value)
        el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }))
    }

    it('lists jobs with schedule, next run and an assistant badge', async () => {
        const send = vi.fn(async () => listReply([MORNING, BY_ASSISTANT]))
        await mount(send)
        expect(send).toHaveBeenCalledWith('daemon_a', 'schedules_list', {})
        expect(q('scheduled-job-default-morning-summary')!.textContent).toContain('Morning project summary')
        expect(q('scheduled-job-when-default-morning-summary')!.textContent).toContain('09:00')
        expect(q('scheduled-job-next-default-morning-summary')!.textContent).toContain('Next run:')
        expect(q('scheduled-job-by-assistant-sch-1')).not.toBeNull()
        expect(q('scheduled-job-by-assistant-default-morning-summary')).toBeNull()
        expect(q('scheduled-jobs-tz-banner')).toBeNull()
    })

    it('shows the banner while no time zone has been reported', async () => {
        await mount(vi.fn(async () => listReply([MORNING], false)))
        expect(q('scheduled-jobs-tz-banner')!.textContent).toContain(en.settings.scheduledJobs.tzNotReported)
    })

    it('adds a job from a template: validates, then upserts and reloads', async () => {
        const send = vi.fn(async (_id: string, cmd: string) => (cmd === 'schedules_list' ? listReply([MORNING]) : { success: true, schedule: BY_ASSISTANT }))
        await mount(send)
        await act(async () => { setValue(q('scheduled-jobs-add') as HTMLSelectElement, 'assistant_message'); await flush() })
        expect(q('scheduled-job-editor')).not.toBeNull()
        // empty message is refused client-side
        await act(async () => { q('scheduled-editor-save')!.click(); await flush() })
        expect(q('scheduled-jobs-error')!.textContent).toContain(en.settings.scheduledJobs.problem.message)
        await act(async () => { setValue(q('scheduled-editor-message') as HTMLTextAreaElement, 'check deps'); await flush() })
        await act(async () => { q('scheduled-editor-day-1')?.click(); setValue(q('scheduled-editor-days-mode') as HTMLSelectElement, 'weekdays'); await flush() })
        await act(async () => { q('scheduled-editor-save')!.click(); await flush() })
        const call = send.mock.calls.find((c) => c[1] === 'schedules_upsert')!
        expect(call[2]).toMatchObject({ job: { template: 'assistant_message', params: { text: 'check deps' }, schedule: { times: ['09:00'], days: 'weekdays', timeZone: 'device', quiet: null } } })
        expect(q('scheduled-job-editor')).toBeNull()
        expect(send.mock.calls.filter((c) => c[1] === 'schedules_list')).toHaveLength(2)
    })

    it('toggles, deletes and restores defaults through the commands', async () => {
        const send = vi.fn(async (_id: string, cmd: string) => (cmd === 'schedules_list' ? listReply([MORNING]) : { success: true, restored: ['default-evening-approval'] }))
        await mount(send)
        await act(async () => { container.querySelector<HTMLElement>('[role="switch"]')!.click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'schedules_upsert', { job: { id: 'default-morning-summary', enabled: false } })
        await act(async () => { q('scheduled-job-delete-default-morning-summary')!.click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'schedules_delete', { id: 'default-morning-summary' })
        await act(async () => { q('scheduled-jobs-restore')!.click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'schedules_restore_defaults', {})
        expect(q('scheduled-jobs-notice')!.textContent).toContain('1')
    })

    it('surfaces a daemon refusal and an unreachable older daemon', async () => {
        const refuse = vi.fn(async (_id: string, cmd: string) => (cmd === 'schedules_list' ? listReply([MORNING]) : { success: false, error: 'too many times' }))
        await mount(refuse)
        await act(async () => { q('scheduled-job-edit-default-morning-summary')!.click(); await flush() })
        await act(async () => { q('scheduled-editor-save')!.click(); await flush() })
        expect(q('scheduled-jobs-error')!.textContent).toContain('too many times')
        act(() => root.unmount()); root = createRoot(container)
        await mount(vi.fn(async () => ({ success: false, code: 'UNKNOWN_COMMAND' })))
        expect(q('scheduled-jobs-load-failed')).not.toBeNull()
    })

    it('has a machine picker for several machines and queries nothing until one is chosen', async () => {
        const send = vi.fn(async () => listReply([MORNING]))
        await mount(send, [{ id: 'daemon_a', name: 'MacA', online: true }, { id: 'daemon_b', name: 'WinB', online: true }])
        expect(send).not.toHaveBeenCalled()
        expect(q('scheduled-jobs-choose')).not.toBeNull()
        await act(async () => { setValue(q('scheduled-jobs-machine') as HTMLSelectElement, 'daemon_b'); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_b', 'schedules_list', {})
    })
})

describe('OwnerTimezoneReporter', () => {
    let container: HTMLDivElement
    let root: Root
    beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
    afterEach(() => { act(() => root.unmount()); container.remove(); hoisted.ides = [] })
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const mount = async (send: any) => {
        await act(async () => { root.render(<TransportProvider value={{ sendCommand: send }}><OwnerTimezoneReporter /></TransportProvider>); await flush() })
    }

    it('reports the browser zone once to each online daemon, and again after one reconnects', async () => {
        const send = vi.fn(async () => ({ success: true }))
        hoisted.ides = [{ id: 'daemon_a', type: 'adhdev-daemon', status: 'online' }, { id: 'daemon_b', type: 'adhdev-daemon', status: 'offline' }]
        await mount(send)
        expect(send).toHaveBeenCalledTimes(1)
        expect(send).toHaveBeenCalledWith('daemon_a', 'owner_timezone_report', { timeZone: zone })
        // same state re-rendered: no repeat
        await mount(send)
        expect(send).toHaveBeenCalledTimes(1)
        // daemon_b comes online
        hoisted.ides = [{ id: 'daemon_a', type: 'adhdev-daemon', status: 'online' }, { id: 'daemon_b', type: 'adhdev-daemon', status: 'online' }]
        await mount(send)
        expect(send).toHaveBeenCalledTimes(2)
        expect(send).toHaveBeenLastCalledWith('daemon_b', 'owner_timezone_report', { timeZone: zone })
    })

    it('ignores non-daemon entries and a failing send', async () => {
        const send = vi.fn(async () => { throw new Error('no p2p yet') })
        hoisted.ides = [{ id: 'ide_1', type: 'cursor', status: 'online' }, { id: 'daemon_a', type: 'adhdev-daemon' }]
        await mount(send)
        expect(send).toHaveBeenCalledTimes(1)
    })
})
