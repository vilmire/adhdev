import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useBaseDaemons } from '../../context/BaseDaemonContext'
import { useTransport } from '../../context/TransportContext'
import { getMachineDisplayName } from '../../utils/daemon-utils'
import { AlertBanner } from '../ui/AlertBanner'
import Button from '../ui/Button'
import { Switch } from '../ui/Switch'
import {
    REMOTE_ASSISTANT_POLICY_GET_COMMAND,
    REMOTE_ASSISTANT_POLICY_SET_COMMAND,
    REMOTE_OWNER_TOOLS,
    parseRemoteOwnerPolicy,
    unwrapRemotePolicyBody,
    type RemoteOwnerTool,
} from './remoteAssistantModel'

type SendCommand = (daemonId: string, type: string, payload?: any) => Promise<any>

export interface RemoteAssistantMachine {
    id: string
    name: string
    online: boolean
}

export interface RemoteAssistantOwnerToolsSectionProps {
    machines?: RemoteAssistantMachine[]
    sendCommand?: SendCommand
    /** Controlled machine (cloud: the machine picked for the remote assistant). Hides the picker. */
    machineId?: string
    /** Standalone has no OAuth server — show the "needs the cloud dashboard" note instead of the cloud wording. */
    standalone?: boolean
}

/**
 * Owner-tier tools a connected external agent may use without asking. Every switch defaults OFF on
 * the daemon (`assistant_remote_policy_*`). Commands travel over the normal transport — P2P in the
 * cloud dashboard — never through the server.
 */
export function RemoteAssistantOwnerToolsSection({ machines: machinesProp, sendCommand: sendProp, machineId: controlledId, standalone = false }: RemoteAssistantOwnerToolsSectionProps = {}) {
    const { t } = useTranslation('common')
    const baseDaemons = useBaseDaemons()
    const transport = useTransport()
    const sendRef = useRef<SendCommand>(sendProp ?? transport.sendCommand)
    sendRef.current = sendProp ?? transport.sendCommand

    const machines = useMemo<RemoteAssistantMachine[]>(() => {
        if (machinesProp) return machinesProp
        return (baseDaemons?.ides ?? [])
            .filter((d: any) => d?.type === 'adhdev-daemon' && typeof d?.id === 'string')
            .map((d: any) => ({ id: d.id as string, name: getMachineDisplayName(d, { fallbackId: d.id }), online: (d.status ?? 'online') !== 'offline' }))
    }, [machinesProp, baseDaemons?.ides])

    const [pickedId, setPickedId] = useState('')
    const machineId = controlledId !== undefined ? controlledId : machines.length === 1 ? machines[0]!.id : pickedId
    const online = machines.find((m) => m.id === machineId)?.online === true

    const [enabled, setEnabled] = useState<RemoteOwnerTool[] | null>(null)
    const [loadState, setLoadState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle')
    const [error, setError] = useState('')
    const [busy, setBusy] = useState(false)

    const refresh = useCallback(async () => {
        if (!machineId || !online) return
        setLoadState((s) => (s === 'ready' ? s : 'loading'))
        try {
            const parsed = parseRemoteOwnerPolicy(await sendRef.current(machineId, REMOTE_ASSISTANT_POLICY_GET_COMMAND, {}))
            if (!parsed) throw new Error('bad_reply')
            setEnabled(parsed)
            setLoadState('ready')
        } catch {
            setLoadState('error')
        }
    }, [machineId, online])

    useEffect(() => {
        setEnabled(null); setError('')
        setLoadState('idle')
        void refresh()
    }, [refresh])

    const toggle = async (tool: RemoteOwnerTool, next: boolean) => {
        if (!machineId || !enabled) return
        const ownerTools = REMOTE_OWNER_TOOLS.filter((x) => (x === tool ? next : enabled.includes(x)))
        setBusy(true); setError('')
        try {
            const res = await sendRef.current(machineId, REMOTE_ASSISTANT_POLICY_SET_COMMAND, { ownerTools })
            const body = unwrapRemotePolicyBody(res)
            if (!body || body.success === false) setError(typeof body?.error === 'string' && body.error ? body.error : t('settings.remoteAssistant.saveFailed'))
            else setEnabled(parseRemoteOwnerPolicy(body) ?? ownerTools)
        } catch (e) {
            setError((e as Error)?.message || t('settings.remoteAssistant.saveFailed'))
        } finally {
            setBusy(false)
        }
    }

    return (
        <div className="flex flex-col gap-3" data-testid="remote-owner-tools-section">
            <div className="text-xs font-semibold text-text-secondary">{t('settings.remoteAssistant.ownerTools.title')}</div>
            <AlertBanner variant="warning">{t('settings.remoteAssistant.ownerTools.warning')}</AlertBanner>
            {standalone && <p className="text-xs text-text-muted m-0" data-testid="remote-owner-tools-standalone-note">{t('settings.remoteAssistant.standaloneNote')}</p>}

            {controlledId === undefined && machines.length === 0 && (
                <div className="text-xs text-text-muted" data-testid="remote-owner-tools-no-machines">{t('settings.remoteAssistant.noMachines')}</div>
            )}
            {controlledId === undefined && machines.length > 1 && (
                <label className="flex flex-col gap-1 text-xs">{t('settings.remoteAssistant.machine')}
                    <select className="input" value={pickedId} onChange={(e) => setPickedId(e.target.value)} data-testid="remote-owner-tools-machine">
                        <option value="">—</option>
                        {machines.map((m) => <option key={m.id} value={m.id} disabled={!m.online}>{m.name}</option>)}
                    </select>
                </label>
            )}
            {!machineId && machines.length > 0 && <div className="text-xs text-text-muted" data-testid="remote-owner-tools-choose">{t('settings.remoteAssistant.chooseMachine')}</div>}
            {machineId && !online && <div className="text-xs text-text-muted" data-testid="remote-owner-tools-offline">{t('settings.remoteAssistant.offline')}</div>}
            {online && loadState === 'loading' && <div className="text-xs text-text-muted" data-testid="remote-owner-tools-loading">{t('settings.remoteAssistant.loading')}</div>}
            {online && loadState === 'error' && (
                <div data-testid="remote-owner-tools-load-error">
                    <AlertBanner variant="error">{t('settings.remoteAssistant.loadError')} <Button variant="ghost" size="sm" onClick={() => void refresh()}>{t('settings.remoteAssistant.retry')}</Button></AlertBanner>
                </div>
            )}
            {error && <div data-testid="remote-owner-tools-error"><AlertBanner variant="error" onDismiss={() => setError('')}>{error}</AlertBanner></div>}

            {online && enabled && REMOTE_OWNER_TOOLS.map((tool) => (
                <div key={tool} className="flex items-start justify-between gap-3 px-3.5 py-2.5 rounded-xl border border-border-subtle bg-bg-glass" data-testid={`remote-owner-tool-${tool}`}>
                    <div className="min-w-0">
                        <div className="text-sm text-text-primary">{t(`settings.remoteAssistant.ownerTools.tools.${tool}.label`)}</div>
                        <div className="text-xs text-text-muted">{t(`settings.remoteAssistant.ownerTools.tools.${tool}.description`)}</div>
                    </div>
                    <Switch
                        checked={enabled.includes(tool)}
                        busy={busy}
                        onChange={(next) => void toggle(tool, next)}
                        aria-label={t(`settings.remoteAssistant.ownerTools.tools.${tool}.label`)}
                    />
                </div>
            ))}
        </div>
    )
}
