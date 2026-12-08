/** Owner Inbox provider decision lane; ordinary worker conversations remain hidden. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router-dom'
import { useDaemons } from '../compat'
import { useNeedsYou } from '../context/NeedsYouContext'
import { AssistantStagedWritesList } from '../components/dashboard/AssistantStagedWrites'
import { useTransport } from '../context/TransportContext'
import { deriveProviderApprovalInbox } from '../components/MeshGraph/providerApprovalInbox'
import type { ProviderApprovalTarget } from '@adhdev/mesh-shared'
import PendingApprovalsInbox, {
    buildApprovalSessionActiveTabTarget,
    type PendingApprovalAction,
    type PendingApprovalExactButton,
    type PendingApprovalItem,
} from '../components/MeshGraph/PendingApprovalsInbox'
import AppPage from '../components/ui/AppPage'
import { IconWarning } from '../components/Icons'

/** How often the "waiting for N" ages re-render. Display-only; no fetching. */
const WAIT_TICK_MS = 10_000

export default function Approvals() {
    const { t } = useTranslation('common')
    const navigate = useNavigate()
    const { ides, connectionStates, initialLoaded } = useDaemons()
    const { sendCommand } = useTransport()
    const { staged } = useNeedsYou()
    const projectPlans = (staged.items ?? []).filter(item => item.kind === 'project_bootstrap')

    // Tick only to refresh the rendered wait ages — the approval data itself is push-driven.
    const [nowMs, setNowMs] = useState(() => Date.now())
    useEffect(() => {
        const timer = setInterval(() => setNowMs(Date.now()), WAIT_TICK_MS)
        return () => clearInterval(timer)
    }, [])

    const approvals = useMemo(() => {
        return deriveProviderApprovalInbox(ides, connectionStates)
    }, [ides, connectionStates])

    const pending = approvals.filter(item => item.actionable).length + projectPlans.length
    const { refresh: refreshStaged } = staged
    useEffect(() => { void refreshStaged() }, [refreshStaged])

    const resolve = useCallback(
        async (nodeId: string, sessionId: string, action: PendingApprovalAction, approvalTarget?: ProviderApprovalTarget, exact?: PendingApprovalExactButton) => {
            if (!approvalTarget) return
            // A tapped provider button travels as the exact-button form of resolve_action:
            // the owning daemon presses it only if this episode is still live and the label
            // is one of its offered buttons with matching polarity.
            await sendCommand(nodeId, 'resolve_action', {
                action, sessionId, approvalTarget,
                ...(exact ? { button: exact.button, buttonIndex: exact.buttonIndex } : {}),
            })
        },
        [sendCommand],
    )

    const openSession = useCallback(
        (item: PendingApprovalItem) => {
            const target = buildApprovalSessionActiveTabTarget(item)
            navigate(`/dashboard?activeTab=${encodeURIComponent(target)}`)
        },
        [navigate],
    )

    return (
        <AppPage
            icon={<IconWarning size={18} />}
            title={t('approvals.pageTitle')}
            subtitle={t('approvals.pageSubtitle')}
            badge={pending ? { text: t('approvals.pending'), count: pending } : undefined}
        >
            {!initialLoaded ? (
                <div className="text-xs opacity-60 py-6 text-center">{t('approvals.loading')}</div>
            ) : (
                <>
                    <AssistantStagedWritesList state={staged} items={projectPlans} />
                    <PendingApprovalsInbox
                        approvals={approvals}
                        onResolve={resolve}
                        onOpenSession={openSession}
                        hideWhenEmpty={projectPlans.length > 0}
                        nowMs={nowMs}
                    />
                    {approvals.length === 0 && projectPlans.length === 0 && (
                        <div className="text-2xs opacity-50 text-center">{t('approvals.emptyHint')}</div>
                    )}
                </>
            )}
        </AppPage>
    )
}
