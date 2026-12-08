/**
 * "Held for your approval" — the assistant pane's compact surface for staged
 * memory / user / skill / project-note writes and launch-default proposals (design
 * 2026-10-07-assistant-layer.md §4.10.2, research 2026-10-08 Q8).
 *
 * A small "N pending" pill in the pane's top-right control bar, hidden while
 * nothing is held (or the daemon has no list verb). Clicking it opens a list:
 * each write shows its kind and target, the proposed text or a -/+ diff, where
 * it came from (relay / review / review after untrusted input) and when; a
 * review turn's writes are one card with "Approve all / Reject all" (resolved
 * together by `reviewTurnId`). A write the daemon refused on re-check stays in
 * the list with its code underneath.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { cn } from '../../lib/utils'
import { AlertBanner } from '../ui/AlertBanner'
import { RelativeTime } from '../ui/RelativeTime'
import { IconX } from '../Icons'
import { groupStagedItems, type AssistantStagedGroup, type AssistantStagedItem } from './assistant-staged'
import { useAssistantStagedWrites, type AssistantStagedWritesState } from '../../hooks/useAssistantStagedWrites'

type SendCommand = (daemonId: string, type: string, payload?: any) => Promise<any>

const KNOWN_ORIGINS = new Set(['relay', 'review', 'review_tainted', 'human', 'owner', 'driver', 'quota', 'assistant'])
const KNOWN_ACTIONS = new Set(['add', 'replace', 'remove', 'create', 'patch', 'archive', 'record', 'forget', 'set', 'clear', 'activate', 'stop', 'restart', 'switch_provider', 'start'])

export interface AssistantStagedWritesProps {
    daemonId: string | null | undefined
    /** The assistant session's status — a busy → idle edge refreshes the list. */
    status?: string
    sendCommand: SendCommand
}

/** Container: owns the fetch/resolve state for the assistant pane. */
export default function AssistantStagedWrites({ daemonId, status, sendCommand }: AssistantStagedWritesProps) {
    const state = useAssistantStagedWrites({ daemonId, enabled: !!daemonId, status, sendCommand })
    return <AssistantStagedWritesView state={state} />
}

export function AssistantStagedWritesView({ state }: { state: AssistantStagedWritesState }) {
    const { t } = useTranslation('common')
    const [open, setOpen] = useState(false)
    const rootRef = useRef<HTMLDivElement>(null)
    const count = state.items?.length ?? 0
    const memoryStatus = state.memoryStatus ?? null
    const nearLimit = memoryStatus?.nearLimit === true
    const maxNearPercent = memoryStatus
        ? Math.max(
            memoryStatus.memory.nearLimit ? memoryStatus.memory.percent : 0,
            memoryStatus.user.nearLimit ? memoryStatus.user.percent : 0,
        )
        : 0

    useEffect(() => {
        if (count === 0 && !nearLimit) setOpen(false)
    }, [count, nearLimit])

    useEffect(() => {
        if (!open) return
        const onDown = (e: PointerEvent) => {
            if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false)
        }
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setOpen(false)
        }
        window.addEventListener('pointerdown', onDown)
        window.addEventListener('keydown', onKey)
        return () => {
            window.removeEventListener('pointerdown', onDown)
            window.removeEventListener('keydown', onKey)
        }
    }, [open])

    if (count === 0 && !nearLimit) return null

    const toggle = () => {
        setOpen(v => {
            if (!v) void state.refresh()
            return !v
        })
    }

    return (
        <div
            ref={rootRef}
            className="assistant-staged relative flex items-center gap-1.5"
            data-assistant-staged-count={count}
            data-assistant-memory-near-limit={nearLimit ? 'true' : undefined}
        >
            {nearLimit && memoryStatus && (
                <button
                    type="button"
                    className={cn(
                        'chat-activity-toggle assistant-memory-warning-badge border-status-warning/50 bg-status-warning/15 text-status-warning',
                        open && 'chat-activity-toggle-active',
                    )}
                    onClick={toggle}
                    aria-expanded={open}
                    aria-haspopup="dialog"
                    data-assistant-memory-warning
                    title={t('assistantMemoryLimits.warningBody')}
                    aria-label={`${t('assistantMemoryLimits.headerBadge', { percent: maxNearPercent })} — ${t('assistantMemoryLimits.warningBody')}`}
                >
                    <span className="chat-activity-toggle-dot bg-status-warning" />
                    {t('assistantMemoryLimits.headerBadge', { percent: maxNearPercent })}
                </button>
            )}
            {count > 0 && (
                <button
                    type="button"
                    className={cn('chat-activity-toggle assistant-staged-badge', open && 'chat-activity-toggle-active')}
                    onClick={toggle}
                    aria-expanded={open}
                    aria-haspopup="dialog"
                    title={t('assistantStaged.badgeTitle')}
                    aria-label={`${t('assistantStaged.badge', { count })} — ${t('assistantStaged.badgeTitle')}`}
                >
                    <span className="chat-activity-toggle-dot" />
                    {t('assistantStaged.badge', { count })}
                </button>
            )}
            {open && (
                <div
                    role="dialog"
                    aria-label={count > 0 ? t('assistantStaged.title') : t('assistantMemoryLimits.warningTitle')}
                    className="assistant-staged-panel pointer-events-auto absolute right-0 top-full mt-1.5 flex max-h-[min(60vh,520px)] w-[min(420px,calc(100vw-24px))] flex-col overflow-hidden rounded-lg border border-border-default bg-bg-card text-xs text-text-secondary shadow-xl backdrop-blur-xl"
                >
                    <div className="flex items-center gap-2 border-b border-border-subtle px-3 py-2">
                        <span className="font-semibold text-text-primary">
                            {count > 0 ? t('assistantStaged.title') : t('assistantMemoryLimits.title')}
                        </span>
                        {count > 0 && <span className="text-text-muted">{t('assistantStaged.hint')}</span>}
                        <button type="button" className="btn-ghost ml-auto rounded p-1" onClick={() => setOpen(false)} aria-label={t('assistantStaged.close')}>
                            <IconX size={12} />
                        </button>
                    </div>
                    <div className="flex flex-col gap-2 overflow-y-auto p-2">
                        {nearLimit && memoryStatus && (
                            <AlertBanner variant="warning">
                                <div className="flex flex-col gap-1" data-assistant-memory-warning-banner>
                                    <div className="font-semibold">{t('assistantMemoryLimits.warningTitle')}</div>
                                    <div>
                                        MEMORY: {memoryStatus.memory.used.toLocaleString()} / {memoryStatus.memory.budget.toLocaleString()} ({memoryStatus.memory.percent}%)
                                        {' · '}
                                        USER: {memoryStatus.user.used.toLocaleString()} / {memoryStatus.user.budget.toLocaleString()} ({memoryStatus.user.percent}%)
                                    </div>
                                    <div>{t('assistantMemoryLimits.warningBody')}</div>
                                </div>
                            </AlertBanner>
                        )}
                        <AssistantStagedWritesList state={state} />
                    </div>
                </div>
            )}
        </div>
    )
}

export function AssistantStagedWritesList({ state, items }: { state: AssistantStagedWritesState; items?: ReadonlyArray<AssistantStagedItem> }) {
    const groups = useMemo(() => groupStagedItems(items ?? state.items ?? []), [items, state.items])
    return (
        <>
            {groups.map(group => (
                <StagedGroupCard key={group.reviewTurnId || group.items[0].id} group={group} state={state} />
            ))}
        </>
    )
}

function StagedGroupCard({ group, state }: { group: AssistantStagedGroup; state: AssistantStagedWritesState }) {
    const { t } = useTranslation('common')
    const ids = group.items.map(i => i.id)
    const anyBusy = ids.some(id => state.busyIds.has(id))
    const failed = ids.filter(id => state.outcomes[id] && !state.outcomes[id].ok).length
    const batch = !!group.reviewTurnId && group.items.length > 1
    return (
        <div
            className="rounded-md border border-border-subtle bg-bg-secondary/40"
            data-staged-group={group.reviewTurnId || ''}
        >
            {group.reviewTurnId && (
                <div className="flex flex-wrap items-center gap-2 border-b border-border-subtle px-2.5 py-1.5">
                    <span className="font-semibold text-text-primary">
                        {t('assistantStaged.reviewGroup', { count: group.items.length })}
                    </span>
                    {group.reviewAt && <RelativeTime value={group.reviewAt} live={false} className="text-text-muted" />}
                    {batch && (
                        <span className="ml-auto flex gap-1">
                            <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                disabled={anyBusy}
                                data-staged-action="apply-all"
                                onClick={() => void state.resolve({ reviewTurnId: group.reviewTurnId!, ids }, 'apply')}
                            >
                                {t('assistantStaged.approveAll')}
                            </button>
                            <button
                                type="button"
                                className="btn btn-sm btn-secondary"
                                disabled={anyBusy}
                                data-staged-action="discard-all"
                                onClick={() => void state.resolve({ reviewTurnId: group.reviewTurnId!, ids }, 'discard')}
                            >
                                {t('assistantStaged.rejectAll')}
                            </button>
                        </span>
                    )}
                    {batch && failed > 0 && (
                        <div className="w-full text-status-error" data-staged-partial>
                            {t('assistantStaged.partial', { failed, total: group.items.length })}
                        </div>
                    )}
                </div>
            )}
            {group.items.map(item => <StagedItemRow key={item.id} item={item} state={state} />)}
        </div>
    )
}

function StagedItemRow({ item, state }: { item: AssistantStagedItem; state: AssistantStagedWritesState }) {
    const { t } = useTranslation('common')
    const busy = state.busyIds.has(item.id) || item.projectSetupWorking
    if (item.reason === 'proposed_procedure' && item.skillDraft) return <ProposedProcedureCard item={item} state={state} />
    const outcome = state.outcomes[item.id]
    const origin = KNOWN_ORIGINS.has(item.origin) ? t(`assistantStaged.origin.${item.origin}`) : item.origin
    const action = KNOWN_ACTIONS.has(item.action) ? t(`assistantStaged.action.${item.action}`) : item.action
    return (
        <div className="flex flex-col gap-1 px-2.5 py-2 [&+&]:border-t [&+&]:border-border-subtle" data-staged-item={item.id}>
            <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-accent-primary/15 px-1.5 py-px text-[10px] leading-none font-bold uppercase tracking-wide text-accent-primary">
                    {t(`assistantStaged.kind.${item.kind}`)}
                </span>
                <span className="font-medium text-text-primary">{action}</span>
                {item.role && <span className="font-medium text-text-primary" data-staged-role={item.role}>{t(`assistantStaged.role.${item.role}`)}</span>}
                {item.machine && <span className="rounded bg-bg-secondary px-1.5 py-px text-[10px] leading-none text-text-muted" data-staged-machine={item.machine}>{item.machine}</span>}
                {item.target && <span className="truncate font-mono text-text-primary" title={item.target}>{item.target}</span>}
                {item.detail && <span className="text-text-muted">· {item.detail}</span>}
            </div>
            <StagedBody item={item} />
            <div className="flex flex-wrap items-center gap-1.5 text-text-muted">
                <span data-staged-origin={item.origin}>{origin}</span>
                {item.reason === 'protected_skill' && <span>· {t('assistantStaged.protectedSkill')}</span>}
                {item.createdAt && <span>·</span>}
                {item.createdAt && <RelativeTime value={item.createdAt} live={false} />}
                <span className="ml-auto flex gap-1">
                    <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={busy}
                        data-staged-action="apply"
                        onClick={() => void state.resolve({ id: item.id }, item.projectSetupApproved ? 'retry' : 'apply')}
                    >
                        {t(item.projectSetupWorking ? 'assistantStaged.projectSetupWorking' : item.projectSetupApproved ? 'assistantStaged.retryProjectSetup' : 'assistantStaged.approve')}
                    </button>
                    <button
                        type="button"
                        className="btn btn-sm btn-secondary"
                        disabled={busy}
                        data-staged-action="discard"
                        onClick={() => void state.resolve({ id: item.id }, 'discard')}
                    >
                        {t(item.projectSetupApproved ? 'assistantStaged.dismissProjectSetup' : 'assistantStaged.reject')}
                    </button>
                </span>
            </div>
            {outcome && !outcome.ok && item.kind !== 'project_bootstrap' && (
                <div className="text-status-error" data-staged-error={outcome.code || ''}>
                    {t('assistantStaged.failed', { code: outcome.code || 'failed' })}
                </div>
            )}
        </div>
    )
}

/**
 * "Save this procedure as a skill?" — a recurring request the assistant drafted
 * a skill for (design 2026-11-01-procedure-skills.md §5.4). One tap saves it,
 * "edit" changes the text first, "no" drops it and does not ask again for 90 days.
 */
function ProposedProcedureCard({ item, state }: { item: AssistantStagedItem; state: AssistantStagedWritesState }) {
    const { t } = useTranslation('common')
    const draft = item.skillDraft!
    const busy = state.busyIds.has(item.id)
    const outcome = state.outcomes[item.id]
    const [editing, setEditing] = useState(false)
    const [description, setDescription] = useState(draft.description)
    const [body, setBody] = useState(draft.body)
    const ev = item.proposal
    const field = 'w-full rounded border border-border-default bg-bg-secondary px-2 py-1 font-mono text-[11px] leading-4 text-text-primary'
    return (
        <div className="flex flex-col gap-1.5 px-2.5 py-2 [&+&]:border-t [&+&]:border-border-subtle" data-staged-item={item.id} data-staged-proposal>
            <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded bg-accent-primary/15 px-1.5 py-px text-[10px] leading-none font-bold uppercase tracking-wide text-accent-primary">{t('assistantStaged.kind.skill')}</span>
                <span className="font-medium text-text-primary">{t('assistantStaged.proposedProcedureTitle')}</span>
                <span className="truncate font-mono text-text-primary" title={draft.name}>{draft.name}</span>
            </div>
            {ev && ev.signalCount > 0 && (
                <div className="text-text-muted" data-proposal-evidence>
                    {t('assistantStaged.proposedProcedureEvidence', { count: ev.signalCount, days: ev.spanDays })}
                    {ev.excerpt && <span className="italic"> · “{ev.excerpt}”</span>}
                </div>
            )}
            {editing ? (
                <div className="flex flex-col gap-1">
                    <input className={field} value={description} onChange={e => setDescription(e.target.value)} aria-label={t('assistantStaged.proposedProcedureDescription')} data-proposal-input="description" />
                    <textarea className={cn(field, 'min-h-32')} value={body} onChange={e => setBody(e.target.value)} aria-label={t('assistantStaged.proposedProcedureBody')} data-proposal-input="body" />
                </div>
            ) : (
                <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-bg-secondary px-2 py-1 font-mono text-[11px] leading-snug text-text-primary">
                    {item.text}
                </div>
            )}
            <div className="flex flex-wrap items-center justify-end gap-1">
                {editing ? (
                    <>
                        <button type="button" className="btn btn-sm btn-primary" disabled={busy || !description.trim() || !body.trim() || !state.saveEditedSkill}
                            data-staged-action="save-edited" onClick={() => void state.saveEditedSkill?.(item.id, { ...draft, description, body })}>
                            {t('assistantStaged.proposedProcedureSaveEdited')}
                        </button>
                        <button type="button" className="btn btn-sm btn-secondary" disabled={busy} data-staged-action="cancel-edit" onClick={() => setEditing(false)}>
                            {t('assistantStaged.proposedProcedureCancel')}
                        </button>
                    </>
                ) : (
                    <>
                        <button type="button" className="btn btn-sm btn-primary" disabled={busy} data-staged-action="apply" onClick={() => void state.resolve({ id: item.id }, 'apply')}>
                            {t('assistantStaged.proposedProcedureSave')}
                        </button>
                        {state.saveEditedSkill && (
                            <button type="button" className="btn btn-sm btn-secondary" disabled={busy} data-staged-action="edit" onClick={() => setEditing(true)}>
                                {t('assistantStaged.proposedProcedureEdit')}
                            </button>
                        )}
                        <button type="button" className="btn btn-sm btn-secondary" disabled={busy} data-staged-action="discard" onClick={() => void state.resolve({ id: item.id }, 'discard')}>
                            {t('assistantStaged.proposedProcedureDismiss')}
                        </button>
                    </>
                )}
            </div>
            {outcome && !outcome.ok && (
                <div className="text-status-error" data-staged-error={outcome.code || ''}>
                    {t('assistantStaged.failed', { code: outcome.code || 'failed' })}
                </div>
            )}
        </div>
    )
}

function StagedBody({ item }: { item: AssistantStagedItem }) {
    const { t } = useTranslation('common')
    const pre = 'max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded bg-bg-secondary px-2 py-1 font-mono text-[11px] leading-snug'
    if (item.kind === 'driver_activation') return <DriverActivationBody item={item} />
    if (item.control) return <ControlBody item={item} />
    if (item.diff) {
        return (
            <div className={pre}>
                {item.diff.before && <div className="text-status-error">{prefixLines('- ', item.diff.before)}</div>}
                {item.diff.after && <div className="text-status-online">{prefixLines('+ ', item.diff.after)}</div>}
            </div>
        )
    }
    if (item.text) return <div className={cn(pre, 'text-text-primary')}>{item.text}</div>
    if (item.action === 'archive') return null
    return <div className="italic text-text-muted">{t('assistantStaged.noText')}</div>
}

/** Session-control / host-handoff card: what will happen to which session, and why it waits for the owner. */
function ControlBody({ item }: { item: AssistantStagedItem }) {
    const { t } = useTranslation('common')
    const c = item.control!
    const lines: string[] = []
    if (item.kind === 'host_handoff') lines.push(t('assistantStaged.control.handoff'))
    else if (c.quota) lines.push(t('assistantStaged.control.quota', { from: c.quota.fromProvider, to: c.quota.toProvider, fromPct: c.quota.fromRemainingPct ?? 0, toPct: c.quota.toRemainingPct ?? '?' }))
    else if (item.action === 'switch_provider') lines.push(t('assistantStaged.control.switch', { role: t(`assistantStaged.role.${c.role ?? 'coordinator'}`), to: c.provider ?? '' }))
    else lines.push(t('assistantStaged.control.simple', { action: t(`assistantStaged.action.${item.action}`), role: t(`assistantStaged.role.${c.role ?? 'coordinator'}`) }))
    if (c.trigger === 'busy_target') lines.push(t('assistantStaged.control.busy'))
    if (c.quota?.resetsAt) lines.push(t('assistantStaged.control.resets', { at: new Date(c.quota.resetsAt).toLocaleString() }))
    if (c.expiresAt) lines.push(t('assistantStaged.control.expires', { at: new Date(c.expiresAt).toLocaleTimeString() }))
    return (
        <div className="rounded bg-bg-secondary px-2 py-1" data-staged-control={c.trigger}>
            {lines.map((line, i) => <div key={i}>{line}</div>)}
        </div>
    )
}

/** Driver consent is displayed separately from memory/skill text diffs. */
function DriverActivationBody({ item }: { item: AssistantStagedItem }) {
    const { t } = useTranslation('common')
    const driver = item.driverActivation
    if (!driver) return null
    const rows: Array<[string, string]> = [
        ...(driver.name ? [['name', driver.name] as [string, string]] : []),
        ...(driver.publisher ? [['publisher', driver.publisher] as [string, string]] : []),
        ...(driver.providerVersion ? [['providerVersion', driver.providerVersion] as [string, string]] : []),
        ['trust', driver.trust],
        ['digest', driver.treeDigest],
        ['command', JSON.stringify([driver.runtime.command, ...(driver.runtime.args ?? [])])],
        ['risk', t(`assistantStaged.driverActivation.${driver.riskClass}`)],
        ['network', JSON.stringify(driver.declaredAccess.network ?? [])],
        ['filesystem', JSON.stringify(driver.declaredAccess.filesystem ?? [])],
        ['desktopControl', String(driver.declaredAccess.desktopControl ?? false)],
    ]
    return (
        <div className="rounded bg-bg-secondary px-2 py-1" data-driver-activation>
            <div className="font-medium" data-driver-access-advisory>{t('assistantStaged.driverActivation.advisory')}</div>
            <dl className="break-words">
                {rows.map(([key, value]) => <div key={key}><dt className="inline font-medium">{t(`assistantStaged.driverActivation.${key}`)}: </dt><dd className="inline">{value}</dd></div>)}
            </dl>
            {driver.reasons.length > 0 && <ul className="list-inside list-disc">{driver.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>}
        </div>
    )
}

function prefixLines(prefix: string, text: string): string {
    return text.split('\n').map(line => prefix + line).join('\n')
}

