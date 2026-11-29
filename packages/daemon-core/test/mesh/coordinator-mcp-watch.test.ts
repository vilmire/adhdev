import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  COORDINATOR_MCP_CONTACT_WINDOW_MS,
  COORDINATOR_MCP_MAX_RESTARTS,
  watchCoordinatorMcpContact,
  type CoordinatorMcpWatchPorts,
} from '../../src/mesh/coordinator-mcp-watch.js'
import { getMcpSessionLastContactMs, __resetMcpSessionContactForTest, __resetMcpSessionCredentialsForTest, mintMcpSessionCredential, verifyMcpSessionCredential } from '../../src/commands/mcp-command-ingress.js'

const subject = { meshId: 'mesh_1', sessionId: 'sess_1', cliType: 'claude-cli', workspace: '/repo' }

function makePorts(over: Partial<CoordinatorMcpWatchPorts> = {}) {
  const contact = { at: null as number | null }
  const restart = vi.fn(async () => ({ success: true }))
  const notifyOwner = vi.fn()
  const ports: CoordinatorMcpWatchPorts = {
    now: () => Date.now(),
    isReady: () => true,
    hasContactSince: (_s, since) => contact.at !== null && contact.at >= since,
    isStoppedOrGone: () => false,
    restart,
    notifyOwner,
    ...over,
  }
  return { ports, contact, restart, notifyOwner }
}

describe('coordinator MCP self-recovery watch', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('does nothing when the session reaches adhdev-mesh within the window', async () => {
    const { ports, contact, restart, notifyOwner } = makePorts()
    watchCoordinatorMcpContact(subject, ports)
    await vi.advanceTimersByTimeAsync(30_000)
    contact.at = Date.now()
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 3)
    expect(restart).not.toHaveBeenCalled()
    expect(notifyOwner).not.toHaveBeenCalled()
  })

  it('restarts exactly once on silence, then notifies once after a second silent window, and never loops', async () => {
    const { ports, restart, notifyOwner } = makePorts()
    watchCoordinatorMcpContact(subject, ports)
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS + 1_000)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(restart).toHaveBeenCalledWith(subject)
    expect(notifyOwner).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS + 1_000)
    expect(notifyOwner).toHaveBeenCalledTimes(1)
    expect(notifyOwner.mock.calls[0][1]).toEqual({ restarts: COORDINATOR_MCP_MAX_RESTARTS })
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 10)
    expect(restart).toHaveBeenCalledTimes(COORDINATOR_MCP_MAX_RESTARTS)
    expect(notifyOwner).toHaveBeenCalledTimes(1)
  })

  it('contact after the restart ends the watch quietly', async () => {
    const { ports, contact, restart, notifyOwner } = makePorts()
    watchCoordinatorMcpContact(subject, ports)
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS + 1_000)
    expect(restart).toHaveBeenCalledTimes(1)
    contact.at = Date.now()
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 3)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(notifyOwner).not.toHaveBeenCalled()
  })

  it('never restarts a session the owner stopped', async () => {
    let stopped = false
    const { ports, restart, notifyOwner } = makePorts({ isStoppedOrGone: () => stopped })
    watchCoordinatorMcpContact(subject, ports)
    await vi.advanceTimersByTimeAsync(20_000)
    stopped = true
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 5)
    expect(restart).not.toHaveBeenCalled()
    expect(notifyOwner).not.toHaveBeenCalled()
  })

  it('starts the window only when the session is ready', async () => {
    let ready = false
    const { ports, restart } = makePorts({ isReady: () => ready })
    watchCoordinatorMcpContact(subject, ports)
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 2)
    expect(restart).not.toHaveBeenCalled()
    ready = true
    await vi.advanceTimersByTimeAsync(4_000 + COORDINATOR_MCP_CONTACT_WINDOW_MS)
    expect(restart).toHaveBeenCalledTimes(1)
  })

  it('a failed restart notifies the owner once with the error', async () => {
    const restart = vi.fn(async () => ({ success: false, error: 'boom' }))
    const { ports, notifyOwner } = makePorts({ restart })
    watchCoordinatorMcpContact(subject, ports)
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 4)
    expect(restart).toHaveBeenCalledTimes(1)
    expect(notifyOwner).toHaveBeenCalledTimes(1)
    expect(notifyOwner.mock.calls[0][1]).toEqual({ restarts: 1, restartError: 'boom' })
  })

  it('cancel stops everything', async () => {
    const { ports, restart } = makePorts()
    const h = watchCoordinatorMcpContact(subject, ports)
    h.cancel()
    await vi.advanceTimersByTimeAsync(COORDINATOR_MCP_CONTACT_WINDOW_MS * 3)
    expect(restart).not.toHaveBeenCalled()
  })
})

describe('MCP session contact record', () => {
  afterEach(() => { __resetMcpSessionContactForTest(); __resetMcpSessionCredentialsForTest() })

  it('records contact only on a successful credential verify', () => {
    const token = mintMcpSessionCredential({ sessionId: 'worker_1', meshId: 'mesh_1', isCoordinator: false })
    expect(getMcpSessionLastContactMs('worker_1')).toBeNull()
    expect(verifyMcpSessionCredential('wrong')).toBeNull()
    expect(getMcpSessionLastContactMs('worker_1')).toBeNull()
    expect(verifyMcpSessionCredential(token)).not.toBeNull()
    expect(getMcpSessionLastContactMs('worker_1')).toBeGreaterThan(0)
  })
})
