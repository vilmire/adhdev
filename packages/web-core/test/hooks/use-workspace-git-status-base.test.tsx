// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { createElement, act } from 'react'
import { createRoot } from 'react-dom/client'

const { sendCommand, subscribe } = vi.hoisted(() => ({
  sendCommand: vi.fn(async (_daemonId: string, command: string) => {
    if (command === 'git_status') return { result: { success: true, status: { workspace: '/wt', isGitRepo: true, lastCheckedAt: 1 } } }
    return { result: { success: true, diffSummary: { workspace: '/wt', isGitRepo: true, files: [], lastCheckedAt: 1 } } }
  }),
  subscribe: vi.fn(() => () => {}),
}))
const transport = { sendCommand, sendData: () => {} }

vi.mock('../../src/context/TransportContext', () => ({
  useTransport: () => transport,
}))
vi.mock('../../src/managers/SubscriptionManager', () => ({
  subscriptionManager: { subscribe },
}))

import { useWorkspaceGitStatus } from '../../src/hooks/useWorkspaceGitStatus'

;(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true

async function mount(opts: Parameters<typeof useWorkspaceGitStatus>[0]) {
  const Probe = () => { useWorkspaceGitStatus(opts); return null }
  const root = createRoot(document.createElement('div'))
  await act(async () => { root.render(createElement(Probe)) })
  await act(async () => { await Promise.resolve() })
  return root
}

describe('useWorkspaceGitStatus review mode (baseRef)', () => {
  it('passes base to git_diff_summary and skips the live subscription', async () => {
    await mount({ daemonId: 'd1', workspace: '/wt', includeDiffSummary: true, baseRef: 'main' })
    expect(sendCommand).toHaveBeenCalledWith('d1', 'git_diff_summary', { workspace: '/wt', base: 'main' })
    expect(subscribe).not.toHaveBeenCalled()
  })

  it('keeps the working-tree behaviour (subscription, no base) without baseRef', async () => {
    sendCommand.mockClear()
    await mount({ daemonId: 'd1', workspace: '/wt', includeDiffSummary: true })
    expect(sendCommand).toHaveBeenCalledWith('d1', 'git_diff_summary', { workspace: '/wt' })
    expect(subscribe).toHaveBeenCalled()
  })
})
