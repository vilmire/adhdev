import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useBaseDaemons } from '../../context/BaseDaemonContext'
import { useTransport } from '../../context/TransportContext'
import { getMachineDisplayName } from '../../utils/daemon-utils'
import { AlertBanner } from '../ui/AlertBanner'
import Button from '../ui/Button'
import { Switch } from '../ui/Switch'
import {
    APPROVAL_POLICY_GET_COMMAND,
    APPROVAL_POLICY_GROUPS,
    APPROVAL_POLICY_SET_COMMAND,
    approvalClassMode,
    approvalClassOffWarns,
    parseApprovalPolicy,
    unwrapApprovalBody,
    type ApprovalPolicyView,
} from './approvalPolicyModel'

type SendCommand = (daemonId: string, type: string, payload?: any) => Promise<any>

export interface ApprovalPolicyMachine {
    id: string
    name: string
    online: boolean
}

export interface ApprovalPolicySectionProps {
    machines?: ApprovalPolicyMachine[]
    sendCommand?: SendCommand
}

/**
 * Settings → Approval policy (docs/design/2026-11-29-standing-approval-policy.md §3.7): one switch per
 * kind of approval, plus the two presets. The policy lives on the machine that hosts the projects (its
 * daemon judges the publish gate and the agents' decision requests), so several machines get a picker.
 * Per-project overrides are daemon-supported (`meshId` on approval_policy_set) but have no UI yet.
 */
export function ApprovalPolicySection({ machines: machinesProp, sendCommand: sendProp }: ApprovalPolicySectionProps = {}) {
    const { t } = useTranslation('common')
    const baseDaemons = useBaseDaemons()
    const transport = useTransport()
    const sendRef = useRef<SendCommand>(sendProp ?? transport.sendCommand)
    sendRef.current = sendProp ?? transport.sendCommand

    const machines = useMemo<ApprovalPolicyMachine[]>(() => {
        if (machinesProp) return machinesProp
        return (baseDaemons?.ides ?? [])
            .filter((d: any) => d?.type === 'adhdev-daemon' && typeof d?.id === 'string')
            .map((d: any) => ({ id: d.id as string, name: getMachineDisplayName(d, { fallbackId: d.id }), online: (d.status ?? 'online') !== 'offline' }))
    }, [machinesProp, baseDaemons?.ides])

    const [pickedId, setPickedId] = useState('')
    const machineId = machines.length === 1 ? machines[0]!.id : pickedId
    const online = machines.find((m) => m.id === machineId)?.online === true

    const [view, setView] = useState<ApprovalPolicyView | null>(null)
    const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)

    const refresh = useCallback(async () => {
        if (!machineId || !online) return
        setLoadState((s) => (s === 'ready' ? s : 'loading'))
        try {
            const parsed = parseApprovalPolicy(await sendRef.current(machineId, APPROVAL_POLICY_GET_COMMAND, {}))
            if (!parsed) throw new Error('bad_reply')
            setView(parsed)
            setLoadState('ready')
        } catch {
            setLoadState('error')
        }
    }, [machineId, online])

    useEffect(() => {
        setView(null); setError('')
        setLoadState('idle')
        void refresh()
    }, [refresh])

    const apply = async (payload: Record<string, unknown>) => {
        if (!machineId) return
        setBusy(true); setError('')
        try {
            const body = unwrapApprovalBody(await sendRef.current(machineId, APPROVAL_POLICY_SET_COMMAND, payload))
            if (!body || body.success === false) setError(typeof body?.error === 'string' && body.error ? body.error : t('settings.approvalPolicy.saveFailed'))
            else {
                const parsed = parseApprovalPolicy(body)
                if (parsed) setView(parsed)
                else await refresh()
            }
        } catch (e) {
            setError((e as Error)?.message || t('settings.approvalPolicy.saveFailed'))
        } finally {
            setBusy(false)
        }
    }

    if (machines.length === 0) {
        return <div className="text-xs text-text-muted px-3.5 py-3 rounded-xl border border-border-subtle bg-bg-glass" data-testid="approval-policy-no-machines">{t('settings.approvalPolicy.noMachines')}</div>
    }

    return (
        <div className="flex flex-col gap-3" data-testid="approval-policy-section">
            {machines.length > 1 && (
                <label className="flex flex-col gap-1 text-xs">{t('settings.approvalPolicy.machine')}
                    <select className="input" value={pickedId} onChange={(e) => setPickedId(e.target.value)} data-testid="approval-policy-machine">
                        <option value="">—</option>
                        {machines.map((m) => <option key={m.id} value={m.id} disabled={!m.online}>{m.name}</option>)}
                    </select>
                </label>
            )}
            {!machineId && <div className="text-xs text-text-muted" data-testid="approval-policy-choose">{t('settings.approvalPolicy.chooseMachine')}</div>}
            {machineId && !online && <div className="text-xs text-text-muted" data-testid="approval-policy-offline">{t('settings.approvalPolicy.offline')}</div>}
            {online && loadState === 'loading' && <div className="text-xs text-text-muted" data-testid="approval-policy-loading">{t('settings.approvalPolicy.loading')}</div>}
            {online && loadState === 'error' && (
                <div data-testid="approval-policy-load-error">
                    <AlertBanner variant="error">{t('settings.approvalPolicy.loadError')} <Button variant="ghost" size="sm" onClick={() => void refresh()}>{t('settings.approvalPolicy.retry')}</Button></AlertBanner>
                </div>
            )}
            {error && <div data-testid="approval-policy-error"><AlertBanner variant="error" onDismiss={() => setError('')}>{error}</AlertBanner></div>}

            {online && view && (
                <>
                    {!view.configured && <p className="text-xs text-text-muted m-0" data-testid="approval-policy-unconfigured">{t('settings.approvalPolicy.unconfigured')}</p>}
                    <div className="flex flex-wrap gap-2" data-testid="approval-policy-presets">
                        <Button variant="primary" size="sm" disabled={busy} onClick={() => void apply({ preset: 'fast' })} data-testid="approval-policy-preset-fast" title={t('settings.approvalPolicy.presetFastHint')}>{t('settings.approvalPolicy.presetFast')}</Button>
                        <Button variant="secondary" size="sm" disabled={busy} onClick={() => void apply({ preset: 'careful' })} data-testid="approval-policy-preset-careful" title={t('settings.approvalPolicy.presetCarefulHint')}>{t('settings.approvalPolicy.presetCareful')}</Button>
                    </div>
                    <p className="text-xs text-text-muted m-0">{t('settings.approvalPolicy.presetsHint')}</p>

                    {APPROVAL_POLICY_GROUPS.map((group) => (
                        <div key={group.id} className="flex flex-col gap-1.5" data-testid={`approval-policy-group-${group.id}`}>
                            <div className="text-xs font-semibold text-text-secondary">{t(`settings.approvalPolicy.group.${group.id}`)}</div>
                            {group.classes.map((cls) => {
                                const mode = approvalClassMode(cls)
                                const on = view.classes[cls] === true
                                return (
                                    <div key={cls} className="flex items-start justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-border-subtle bg-bg-glass" data-testid={`approval-policy-row-${cls}`}>
                                        <div className="min-w-0">
                                            <div className="text-sm text-text-primary">{t(`settings.approvalPolicy.classes.${cls}.label`)}</div>
                                            <div className="text-xs text-text-muted">{t(`settings.approvalPolicy.classes.${cls}.description`)}</div>
                                            {mode === 'never_enable' && <div className="text-xs text-text-muted mt-0.5" data-testid={`approval-policy-never-${cls}`}>{t('settings.approvalPolicy.neverEnable')}</div>}
                                            {mode === 'always_ask' && <div className="text-xs text-text-muted mt-0.5" data-testid={`approval-policy-ask-${cls}`}>{t('settings.approvalPolicy.alwaysAsk')}</div>}
                                            {mode === 'toggle' && !on && approvalClassOffWarns(cls) && <div className="text-xs text-text-muted mt-0.5" data-testid={`approval-policy-warn-${cls}`}>{t('settings.approvalPolicy.offWarning')}</div>}
                                        </div>
                                        {mode === 'toggle' && (
                                            <Switch
                                                checked={on}
                                                busy={busy}
                                                onChange={(next) => void apply({ classes: { [cls]: next } })}
                                                aria-label={t(`settings.approvalPolicy.classes.${cls}.label`)}
                                            />
                                        )}
                                    </div>
                                )
                            })}
                        </div>
                    ))}
                </>
            )}
        </div>
    )
}
