import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { SCHEDULE_LIMITS, type ScheduleTemplate } from '@adhdev/mesh-shared'
import { useBaseDaemons } from '../../context/BaseDaemonContext'
import { useTransport } from '../../context/TransportContext'
import { getMachineDisplayName } from '../../utils/daemon-utils'
import { AlertBanner } from '../ui/AlertBanner'
import Button from '../ui/Button'
import { Switch } from '../ui/Switch'
import {
    SCHEDULE_DELETE_COMMAND,
    SCHEDULE_LIST_COMMAND,
    SCHEDULE_RESTORE_COMMAND,
    SCHEDULE_TEMPLATE_ORDER,
    SCHEDULE_UPSERT_COMMAND,
    browserTimeZone,
    draftFromJob,
    draftProblem,
    draftToJob,
    emptyDraft,
    formatNextRun,
    parseScheduleList,
    templateUsesQuietHours,
    timeZoneChoices,
    unwrapScheduleBody,
    type JobDraft,
    type ScheduleListBody,
    type ScheduledJobView,
} from './scheduledJobsModel'

type SendCommand = (daemonId: string, type: string, payload?: any) => Promise<any>

export interface ScheduledJobsMachine {
    id: string
    name: string
    online: boolean
}

export interface ScheduledJobsSectionProps {
    machines?: ScheduledJobsMachine[]
    sendCommand?: SendCommand
}

const WEEKDAYS = [0, 1, 2, 3, 4, 5, 6] as const

/**
 * Settings → Scheduled jobs (design 2026-11-29 §1): list with the next run in
 * the viewer's own time zone, on/off, edit, add from a template, restore the
 * default jobs. The daemon is the authority for validation and next-run
 * times; schedules live on one machine each, so several machines get a picker.
 */
export function ScheduledJobsSection({ machines: machinesProp, sendCommand: sendProp }: ScheduledJobsSectionProps = {}) {
    const { t, i18n } = useTranslation('common')
    const baseDaemons = useBaseDaemons()
    const transport = useTransport()
    const sendRef = useRef<SendCommand>(sendProp ?? transport.sendCommand)
    sendRef.current = sendProp ?? transport.sendCommand

    const machines = useMemo<ScheduledJobsMachine[]>(() => {
        if (machinesProp) return machinesProp
        return (baseDaemons?.ides ?? [])
            .filter((d: any) => d?.type === 'adhdev-daemon' && typeof d?.id === 'string')
            .map((d: any) => ({ id: d.id as string, name: getMachineDisplayName(d, { fallbackId: d.id }), online: (d.status ?? 'online') !== 'offline' }))
    }, [machinesProp, baseDaemons?.ides])

    const [pickedId, setPickedId] = useState('')
    const machineId = machines.length === 1 ? machines[0]!.id : pickedId
    const online = machines.find((m) => m.id === machineId)?.online === true

    const [list, setList] = useState<ScheduleListBody | null>(null)
    const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
    const [error, setError] = useState('')
    const [notice, setNotice] = useState('')
    const [draft, setDraft] = useState<JobDraft | null>(null)
    const [saving, setSaving] = useState(false)
    const [addTemplate, setAddTemplate] = useState('')
    const viewerTz = useMemo(() => browserTimeZone(), [])
    const zones = useMemo(() => timeZoneChoices(draft?.fixedTz), [draft?.fixedTz])

    const refresh = useCallback(async () => {
        if (!machineId || !online) return
        setLoadState((s) => (s === 'ready' ? s : 'loading'))
        try {
            const parsed = parseScheduleList(await sendRef.current(machineId, SCHEDULE_LIST_COMMAND, {}))
            if (!parsed) throw new Error('bad_reply')
            setList(parsed)
            setLoadState('ready')
        } catch {
            setLoadState('error')
        }
    }, [machineId, online])

    useEffect(() => {
        setList(null); setDraft(null); setError(''); setNotice('')
        setLoadState('idle')
        void refresh()
    }, [refresh])

    const run = useCallback(async (type: string, payload: Record<string, unknown>): Promise<any | null> => {
        if (!machineId) return null
        try {
            const body = unwrapScheduleBody(await sendRef.current(machineId, type, payload))
            if (!body || body.success === false) {
                setError(typeof body?.error === 'string' && body.error ? body.error : t('settings.scheduledJobs.saveFailed'))
                return null
            }
            return body
        } catch (e) {
            setError((e as Error)?.message || t('settings.scheduledJobs.saveFailed'))
            return null
        }
    }, [machineId, t])

    const toggleEnabled = async (job: ScheduledJobView, enabled: boolean) => {
        setError(''); setNotice('')
        if (await run(SCHEDULE_UPSERT_COMMAND, { job: { id: job.id, enabled } })) await refresh()
    }

    const remove = async (job: ScheduledJobView) => {
        setError(''); setNotice('')
        if (await run(SCHEDULE_DELETE_COMMAND, { id: job.id })) { if (draft?.id === job.id) setDraft(null); await refresh() }
    }

    const restore = async () => {
        setError(''); setNotice('')
        const body = await run(SCHEDULE_RESTORE_COMMAND, {})
        if (body) {
            setNotice(t('settings.scheduledJobs.restoredCount', { count: Array.isArray(body.restored) ? body.restored.length : 0 }))
            await refresh()
        }
    }

    const save = async () => {
        if (!draft) return
        const problem = draftProblem(draft)
        if (problem) { setError(t(`settings.scheduledJobs.problem.${problem}`)); return }
        setSaving(true); setError(''); setNotice('')
        const body = await run(SCHEDULE_UPSERT_COMMAND, { job: draftToJob(draft) })
        setSaving(false)
        if (body) { setDraft(null); await refresh() }
    }

    if (machines.length === 0) {
        return <div className="text-xs text-text-muted px-3.5 py-3 rounded-xl border border-border-subtle bg-bg-glass" data-testid="scheduled-jobs-no-machines">{t('settings.scheduledJobs.noMachines')}</div>
    }

    const patch = (p: Partial<JobDraft>) => setDraft((d) => (d ? { ...d, ...p } : d))
    const describeDays = (job: ScheduledJobView): string => {
        const d = job.schedule.days
        if (d === 'daily') return t('settings.scheduledJobs.daysDaily')
        if (d === 'weekdays') return t('settings.scheduledJobs.daysWeekdays')
        return d.map((n) => t(`settings.scheduledJobs.weekday.${n}`)).join(' ')
    }
    const describeZone = (job: ScheduledJobView): string => job.schedule.timeZone === 'device'
        ? t('settings.scheduledJobs.zoneDevice', { zone: job.resolvedTimeZone })
        : job.schedule.timeZone

    return (
        <div className="flex flex-col gap-3" data-testid="scheduled-jobs-section">
            {machines.length > 1 && (
                <label className="flex flex-col gap-1 text-xs">{t('settings.scheduledJobs.machine')}
                    <select className="input" value={pickedId} onChange={(e) => setPickedId(e.target.value)} data-testid="scheduled-jobs-machine">
                        <option value="">—</option>
                        {machines.map((m) => <option key={m.id} value={m.id} disabled={!m.online}>{m.name}</option>)}
                    </select>
                </label>
            )}
            {!machineId && <div className="text-xs text-text-muted" data-testid="scheduled-jobs-choose">{t('settings.scheduledJobs.chooseMachine')}</div>}
            {machineId && !online && <div className="text-xs text-text-muted" data-testid="scheduled-jobs-offline">{t('settings.scheduledJobs.offline')}</div>}
            {error && <div data-testid="scheduled-jobs-error"><AlertBanner variant="error" onDismiss={() => setError('')}>{error}</AlertBanner></div>}
            {notice && <div className="text-xs text-text-muted" data-testid="scheduled-jobs-notice">{notice}</div>}

            {machineId && online && loadState === 'loading' && <div className="text-xs text-text-muted">{t('settings.scheduledJobs.loading')}</div>}
            {machineId && online && loadState === 'error' && (
                <div data-testid="scheduled-jobs-load-failed">
                    <AlertBanner variant="warning">{t('settings.scheduledJobs.loadFailed')}</AlertBanner>
                    <Button size="sm" className="mt-2" onClick={() => void refresh()}>{t('settings.scheduledJobs.retry')}</Button>
                </div>
            )}

            {list && online && (
                <>
                    {!list.timeZoneReported && (
                        <div data-testid="scheduled-jobs-tz-banner">
                            <AlertBanner variant="info">{t('settings.scheduledJobs.tzNotReported')}</AlertBanner>
                        </div>
                    )}
                    {list.timeZoneReported && (
                        <div className="text-2xs text-text-muted" data-testid="scheduled-jobs-tz-line">{t('settings.scheduledJobs.tzLine', { zone: list.deviceTimeZone })}</div>
                    )}

                    {list.schedules.length === 0 && <div className="text-xs text-text-muted" data-testid="scheduled-jobs-empty">{t('settings.scheduledJobs.empty')}</div>}
                    <ul className="flex flex-col gap-2 m-0 p-0 list-none">
                        {list.schedules.map((job) => {
                            const next = formatNextRun(job.nextRunAt, viewerTz, i18n.language)
                            return (
                                <li key={job.id} className="rounded-xl border border-border-subtle bg-bg-glass px-3.5 py-3 flex flex-col gap-1" data-testid={`scheduled-job-${job.id}`}>
                                    <div className="flex items-center justify-between gap-3">
                                        <div className="min-w-0">
                                            <span className="font-medium text-sm">{job.name}</span>
                                            {job.createdBy === 'assistant' && <span className="ml-2 text-2xs text-text-muted" data-testid={`scheduled-job-by-assistant-${job.id}`}>{t('settings.scheduledJobs.byAssistant')}</span>}
                                        </div>
                                        <Switch checked={job.enabled} onChange={(v) => void toggleEnabled(job, v)} aria-label={t('settings.scheduledJobs.enabledToggle', { name: job.name })} />
                                    </div>
                                    <div className="text-2xs text-text-muted">{t(`settings.scheduledJobs.template.${job.template}.name`)}</div>
                                    <div className="text-xs text-text-muted" data-testid={`scheduled-job-when-${job.id}`}>
                                        {job.schedule.times.join(', ')} · {describeDays(job)} · {describeZone(job)}
                                        {job.schedule.quiet && templateUsesQuietHours(job.template) ? ` · ${t('settings.scheduledJobs.quietShort', { from: job.schedule.quiet.from, to: job.schedule.quiet.to })}` : ''}
                                    </div>
                                    <div className="text-xs" data-testid={`scheduled-job-next-${job.id}`}>
                                        {job.enabled && next ? t('settings.scheduledJobs.nextRun', { when: next }) : job.enabled ? t('settings.scheduledJobs.nextRunNone') : t('settings.scheduledJobs.off')}
                                    </div>
                                    <div className="flex gap-2 mt-1">
                                        <Button size="sm" onClick={() => { setError(''); setNotice(''); setDraft(draftFromJob(job)) }} data-testid={`scheduled-job-edit-${job.id}`}>{t('settings.scheduledJobs.edit')}</Button>
                                        <Button size="sm" variant="danger" onClick={() => void remove(job)} data-testid={`scheduled-job-delete-${job.id}`}>{t('settings.scheduledJobs.delete')}</Button>
                                    </div>
                                </li>
                            )
                        })}
                    </ul>

                    <div className="flex flex-wrap items-center gap-2">
                        <select className="input w-auto" value={addTemplate} onChange={(e) => {
                            const tpl = e.target.value as ScheduleTemplate
                            setAddTemplate('')
                            if (!tpl) return
                            setError(''); setNotice('')
                            setDraft(emptyDraft(tpl, t(`settings.scheduledJobs.template.${tpl}.name`)))
                        }} disabled={list.schedules.length >= SCHEDULE_LIMITS.maxJobs} data-testid="scheduled-jobs-add">
                            <option value="">{t('settings.scheduledJobs.add')}</option>
                            {SCHEDULE_TEMPLATE_ORDER.map((tpl) => <option key={tpl} value={tpl}>{t(`settings.scheduledJobs.template.${tpl}.name`)}</option>)}
                        </select>
                        <Button size="sm" onClick={() => void restore()} data-testid="scheduled-jobs-restore">{t('settings.scheduledJobs.restoreDefaults')}</Button>
                    </div>
                </>
            )}

            {draft && online && (
                <div className="rounded-xl border border-accent bg-bg-glass px-3.5 py-3 flex flex-col gap-3" data-testid="scheduled-job-editor">
                    <div className="text-sm font-medium">{draft.id ? t('settings.scheduledJobs.editor.editTitle') : t('settings.scheduledJobs.editor.newTitle')}</div>
                    <div className="text-2xs text-text-muted">{t(`settings.scheduledJobs.template.${draft.template}.description`)}</div>

                    <label className="flex flex-col gap-1 text-xs">{t('settings.scheduledJobs.editor.name')}
                        <input className="input" value={draft.name} maxLength={SCHEDULE_LIMITS.nameMaxChars} onChange={(e) => patch({ name: e.target.value })} data-testid="scheduled-editor-name" />
                    </label>

                    {draft.template === 'assistant_message' && (
                        <label className="flex flex-col gap-1 text-xs">{t('settings.scheduledJobs.editor.message')}
                            <textarea className="input" rows={3} value={draft.text} maxLength={SCHEDULE_LIMITS.messageMaxChars} onChange={(e) => patch({ text: e.target.value })} placeholder={t('settings.scheduledJobs.editor.messagePlaceholder')} data-testid="scheduled-editor-message" />
                            <span className="text-2xs text-text-muted">{draft.text.length}/{SCHEDULE_LIMITS.messageMaxChars}</span>
                        </label>
                    )}

                    {draft.template === 'assistant_summary' && (
                        <div className="flex flex-col gap-1 text-xs">
                            <span>{t('settings.scheduledJobs.editor.summaryScope')}</span>
                            <label className="flex items-center gap-2"><input type="radio" checked={draft.scope === 'followed'} onChange={() => patch({ scope: 'followed' })} data-testid="scheduled-editor-scope-followed" />{t('settings.scheduledJobs.editor.scopeFollowed')}</label>
                            <label className="flex items-center gap-2"><input type="radio" checked={draft.scope === 'selected'} onChange={() => patch({ scope: 'selected' })} data-testid="scheduled-editor-scope-selected" />{t('settings.scheduledJobs.editor.scopeSelected')}</label>
                            {draft.scope === 'selected' && (
                                <input className="input" value={draft.projects} onChange={(e) => patch({ projects: e.target.value })} placeholder={t('settings.scheduledJobs.editor.projectsPlaceholder')} data-testid="scheduled-editor-projects" />
                            )}
                        </div>
                    )}

                    <div className="flex flex-col gap-1 text-xs">
                        <span>{t('settings.scheduledJobs.editor.times')}</span>
                        {draft.times.map((time, i) => (
                            <div key={i} className="flex items-center gap-2">
                                <input type="time" className="input w-auto" value={time} onChange={(e) => patch({ times: draft.times.map((x, j) => (j === i ? e.target.value : x)) })} data-testid={`scheduled-editor-time-${i}`} />
                                {draft.times.length > 1 && <Button size="sm" variant="ghost" onClick={() => patch({ times: draft.times.filter((_, j) => j !== i) })} data-testid={`scheduled-editor-time-remove-${i}`}>{t('settings.scheduledJobs.editor.removeTime')}</Button>}
                            </div>
                        ))}
                        {draft.times.length < SCHEDULE_LIMITS.maxTimesPerJob && (
                            <div><Button size="sm" onClick={() => patch({ times: [...draft.times, '12:00'] })} data-testid="scheduled-editor-time-add">{t('settings.scheduledJobs.editor.addTime')}</Button></div>
                        )}
                    </div>

                    <div className="flex flex-col gap-1 text-xs">
                        <span>{t('settings.scheduledJobs.editor.days')}</span>
                        <select className="input w-auto" value={draft.daysMode} onChange={(e) => patch({ daysMode: e.target.value as JobDraft['daysMode'] })} data-testid="scheduled-editor-days-mode">
                            <option value="daily">{t('settings.scheduledJobs.daysDaily')}</option>
                            <option value="weekdays">{t('settings.scheduledJobs.daysWeekdays')}</option>
                            <option value="custom">{t('settings.scheduledJobs.daysCustom')}</option>
                        </select>
                        {draft.daysMode === 'custom' && (
                            <div className="flex flex-wrap gap-2">
                                {WEEKDAYS.map((n) => (
                                    <label key={n} className="flex items-center gap-1">
                                        <input type="checkbox" checked={draft.customDays.includes(n)} onChange={(e) => patch({ customDays: e.target.checked ? [...draft.customDays, n] : draft.customDays.filter((x) => x !== n) })} data-testid={`scheduled-editor-day-${n}`} />
                                        {t(`settings.scheduledJobs.weekday.${n}`)}
                                    </label>
                                ))}
                            </div>
                        )}
                    </div>

                    <div className="flex flex-col gap-1 text-xs">
                        <span>{t('settings.scheduledJobs.editor.timeZone')}</span>
                        <label className="flex items-center gap-2"><input type="radio" checked={draft.tzMode === 'device'} onChange={() => patch({ tzMode: 'device' })} data-testid="scheduled-editor-tz-device" />{t('settings.scheduledJobs.editor.tzDevice')}</label>
                        <label className="flex items-center gap-2"><input type="radio" checked={draft.tzMode === 'fixed'} onChange={() => patch({ tzMode: 'fixed', fixedTz: draft.fixedTz || viewerTz || list?.deviceTimeZone || 'UTC' })} data-testid="scheduled-editor-tz-fixed" />{t('settings.scheduledJobs.editor.tzFixed')}</label>
                        {draft.tzMode === 'fixed' && (
                            <select className="input w-auto" value={draft.fixedTz} onChange={(e) => patch({ fixedTz: e.target.value })} data-testid="scheduled-editor-tz-select">
                                {zones.map((z) => <option key={z} value={z}>{z}</option>)}
                            </select>
                        )}
                    </div>

                    {templateUsesQuietHours(draft.template) ? (
                        <div className="flex flex-col gap-1 text-xs">
                            <label className="flex items-center gap-2"><input type="checkbox" checked={draft.quietOn} onChange={(e) => patch({ quietOn: e.target.checked })} data-testid="scheduled-editor-quiet-on" />{t('settings.scheduledJobs.editor.quiet')}</label>
                            {draft.quietOn && (
                                <div className="flex items-center gap-2">
                                    <input type="time" className="input w-auto" value={draft.quietFrom} onChange={(e) => patch({ quietFrom: e.target.value })} data-testid="scheduled-editor-quiet-from" />
                                    <span>→</span>
                                    <input type="time" className="input w-auto" value={draft.quietTo} onChange={(e) => patch({ quietTo: e.target.value })} data-testid="scheduled-editor-quiet-to" />
                                </div>
                            )}
                            <span className="text-2xs text-text-muted">{t('settings.scheduledJobs.editor.quietHint')}</span>
                        </div>
                    ) : (
                        <div className="text-2xs text-text-muted" data-testid="scheduled-editor-quiet-assistant-note">{t('settings.scheduledJobs.editor.quietAssistantNote')}</div>
                    )}

                    <div className="flex gap-2">
                        <Button variant="primary" size="sm" disabled={saving} onClick={() => void save()} data-testid="scheduled-editor-save">{saving ? t('settings.scheduledJobs.editor.saving') : t('settings.scheduledJobs.editor.save')}</Button>
                        <Button size="sm" onClick={() => setDraft(null)} data-testid="scheduled-editor-cancel">{t('settings.scheduledJobs.editor.cancel')}</Button>
                    </div>
                </div>
            )}
        </div>
    )
}

