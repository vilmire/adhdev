import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { page, server } from 'vitest/browser'
import { MemoryRouter } from 'react-router-dom'
import '../../src/index.css'
import DashboardMobileChatMode from '../../src/components/dashboard/DashboardMobileChatMode'
import { NeedsYouStateProvider, useNeedsYou } from '../../src/context/NeedsYouContext'
import { TransportProvider } from '../../src/context/TransportContext'
import { useAggregatedStagedWrites } from '../../src/hooks/useAggregatedStagedWrites'
import { initI18n } from '../../src/i18n/config'

declare module 'vitest/browser' {
    interface BrowserCommands {
        projectBootstrap(action: string, args?: Record<string, unknown>): Promise<any>
    }
}

it('approves a real daemon plan from the mobile sheet and reconciles a lost reply on reconnect', async () => {
    localStorage.setItem('lang', 'en')
    initI18n()
    ;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true
    const fixture = server.commands.projectBootstrap
    const pending = await fixture('init')
    let dropReply = true
    const send = vi.fn(async (daemonId: string, command: string, args: Record<string, unknown>) => {
        if (command !== 'assistant_staged_resolve' || daemonId !== 'daemon_fixture') return {}
        const result = await fixture('owner', args)
        if (dropReply && args.decision === 'apply') {
            dropReply = false
            throw new Error('Fixture disconnected after the approval reached the daemon')
        }
        return result
    })

    function Mobile() {
        const defaults = useNeedsYou()
        const staged = useAggregatedStagedWrites({ daemonIds: ['daemon_fixture'], sendCommand: send })
        return (
            <NeedsYouStateProvider value={{ ...defaults, staged }}>
                <DashboardMobileChatMode
                    conversations={[]}
                    hiddenConversations={[]}
                    ides={[]}
                    actionLogs={[]}
                    sendDaemonCommand={send}
                    setActionLogs={vi.fn()}
                    setCliViewModeOverrides={vi.fn()}
                    isStandalone={false}
                    requestedMobileSection="chats"
                    onOpenHistory={vi.fn()}
                    onOpenRemote={vi.fn()}
                    onShowAllHiddenConversations={vi.fn()}
                    onRestoreHiddenConversation={vi.fn()}
                    liveSessionInboxState={new Map()}
                    connectionStates={{ daemon_fixture: 'connected' }}
                />
            </NeedsYouStateProvider>
        )
    }
    const host = document.createElement('div')
    host.style.cssText = 'height:100dvh;display:flex;flex-direction:column'
    document.body.append(host)
    const root = createRoot(host)
    const render = (key: string) => act(async () => root.render(
        <MemoryRouter key={key} future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
            <TransportProvider value={{ sendCommand: send }}><Mobile /></TransportProvider>
        </MemoryRouter>,
    ))

    try {
        expect(pending.result).toBe('awaiting_approval')
        expect(await fixture('evidence')).toMatchObject({ meshes: [], hasPage: false, launches: 0, messages: 0 })
        await page.viewport(390, 844)
        await render('before')
        const entry = page.getByTestId('mobile-approvals-entry')
        await expect.element(entry).toBeVisible()
        await act(async () => { (entry.element() as HTMLButtonElement).click() })
        const sheet = page.getByTestId('mobile-approvals-sheet')
        await expect.element(sheet.getByText(/Static HTML and browser JavaScript/)).toBeVisible()
        await expect.element(sheet.getByText(/No Git/)).toBeVisible()
        const approve = sheet.getByRole('button', { name: 'Approve', exact: true })
        await expect.element(approve).toBeVisible()
        await act(async () => { (approve.element() as HTMLButtonElement).click() })
        await expect.poll(async () => (await fixture('status')).result).toBe('complete')
        await fixture('reconnect')
        await render('after')
        await expect.element(page.getByTestId('mobile-approvals-entry')).not.toBeInTheDocument()
        expect(send).toHaveBeenCalledWith('daemon_fixture', 'assistant_staged_resolve', { id: pending.id, decision: 'apply' })
        expect(await fixture('status')).toMatchObject({
            initialized: true, buildVerified: true, registered: true, coordinatorSessionId: 'fixture-coordinator',
        })
        expect(await fixture('evidence')).toMatchObject({ meshes: [{ name: 'mobile-app' }], hasPage: true, launches: 1, messages: 1 })
    } finally {
        await act(async () => root.unmount())
        host.remove()
        await fixture('close')
    }
})
