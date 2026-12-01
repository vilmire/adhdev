import { describe, expect, it, vi } from 'vitest'
import type { OutboundMessage, SubmitOutcome } from '@adhdev/mesh-shared'
import { createSilentTurnRecovery, type SilentTurnTarget } from '../../src/sessions/silent-turn-recovery.js'
import { createSilentTurnState, noteSilentTurnInput, type SilentTurnVerdict } from '../../src/providers/completion/silent-turn-watch.js'

function setup(opts: { outcome?: SubmitOutcome; parked?: boolean; background?: { hasLiveBackgroundProcesses: boolean } | null; submitThrows?: boolean } = {}) {
  const submitted: OutboundMessage[] = []
  const notices: string[] = []
  const events: any[] = []
  const target: SilentTurnTarget = {
    instanceId: 'sess-1',
    silentTurn: createSilentTurnState(),
    appendRuntimeSystemMessage: (content) => { notices.push(content) },
    pushEvent: (e) => { events.push(e) },
  }
  const input = {
    submit: vi.fn(async (msg: OutboundMessage): Promise<SubmitOutcome> => {
      submitted.push(msg)
      if (opts.submitThrows) throw new Error('boom')
      return opts.outcome ?? { kind: 'delivered', route: 'interrupt', interrupt: { keyName: 'Escape', confidence: 'proven' } }
    }),
    isParked: vi.fn(async () => opts.parked === true),
  }
  const inspectBackground = vi.fn(async () => opts.background === undefined ? { hasLiveBackgroundProcesses: false } : opts.background)
  const handler = createSilentTurnRecovery({ input, inspectBackground, clock: () => 1_000_000 })
  noteSilentTurnInput(target.silentTurn, 'summarise the repo', 'msg_a', 0)
  const recover = (over: Partial<Extract<SilentTurnVerdict, { kind: 'recover' }>> = {}): SilentTurnVerdict => {
    target.silentTurn.pending = true
    target.silentTurn.resendMessageId = 'msg_resend'
    return { kind: 'recover', sessionId: 'sess-1', providerType: 'codex-cli', silentMs: 240_000, originalMessageId: 'msg_a', text: 'summarise the repo', resendMessageId: 'msg_resend', ...over }
  }
  return { handler, target, input, submitted, notices, events, recover, inspectBackground }
}

describe('silent-turn recovery', () => {
  it('interrupts and resends once through the input funnel, with a notice and a lifecycle event', async () => {
    const s = setup()
    await s.handler(s.target, s.recover())
    expect(s.submitted).toHaveLength(1)
    expect(s.submitted[0]).toMatchObject({
      messageId: 'msg_resend',
      sessionId: 'sess-1',
      policy: { mode: 'interrupt' },
      input: { textFallback: 'summarise the repo' },
    })
    expect(s.notices).toHaveLength(1)
    expect(s.notices[0]).toMatch(/^\[System\] .*sent again once/)
    expect(s.notices[0]).not.toContain('summarise the repo')
    expect(s.events).toEqual([expect.objectContaining({ event: 'monitor:silent_turn', phase: 'recovered', outcome: 'delivered' })])
    expect(JSON.stringify(s.events)).not.toContain('summarise the repo')
    expect(s.target.silentTurn.retried).toBe(true)
    expect(s.target.silentTurn.pending).toBe(false)
  })

  it('unknown message text → notice only, nothing interrupted or resent', async () => {
    const s = setup()
    await s.handler(s.target, s.recover({ text: null }))
    expect(s.input.submit).not.toHaveBeenCalled()
    expect(s.notices).toHaveLength(1)
    expect(s.events[0]).toMatchObject({ phase: 'no_resend', reason: 'text_unknown' })
    expect(s.target.silentTurn.noticed).toBe(true)
  })

  it('the original body still parked in the driver FIFO → notice only (resend would double it)', async () => {
    const s = setup({ parked: true })
    await s.handler(s.target, s.recover())
    expect(s.input.submit).not.toHaveBeenCalled()
    expect(s.events[0]).toMatchObject({ phase: 'no_resend', reason: 'parked' })
  })

  it('a live worker-started process vetoes the recovery and re-arms without consuming the retry', async () => {
    const s = setup({ background: { hasLiveBackgroundProcesses: true } })
    await s.handler(s.target, s.recover())
    expect(s.input.submit).not.toHaveBeenCalled()
    expect(s.notices).toHaveLength(0)
    expect(s.target.silentTurn.retried).toBe(false)
    expect(s.target.silentTurn.pending).toBe(false)
    expect(s.target.silentTurn.anchorAt).toBe(1_000_000)
  })

  it('an unreadable process table also defers (never interrupt blind)', async () => {
    const s = setup({ background: null })
    await s.handler(s.target, s.recover())
    expect(s.input.submit).not.toHaveBeenCalled()
    expect(s.target.silentTurn.retried).toBe(false)
  })

  it('a refused interrupt is reported, consumed (no auto retry) and never resent', async () => {
    const s = setup({ outcome: { kind: 'refused', reason: 'idle_timeout' } })
    await s.handler(s.target, s.recover())
    expect(s.input.submit).toHaveBeenCalledTimes(1)
    expect(s.events[0]).toMatchObject({ phase: 'recover_failed', outcome: 'idle_timeout' })
    expect(s.target.silentTurn.retried).toBe(true)
  })

  it('a throwing submit is reported and still consumes the single retry', async () => {
    const s = setup({ submitThrows: true })
    await s.handler(s.target, s.recover())
    expect(s.events[0]).toMatchObject({ phase: 'recover_failed', outcome: 'threw' })
    expect(s.target.silentTurn.retried).toBe(true)
    expect(s.target.silentTurn.pending).toBe(false)
  })

  it('stalled after the retry → notice only, no submit', async () => {
    const s = setup()
    s.target.silentTurn.retried = true
    s.target.silentTurn.pending = true
    await s.handler(s.target, { kind: 'stalled', sessionId: 'sess-1', providerType: 'codex-cli', silentMs: 250_000 })
    expect(s.input.submit).not.toHaveBeenCalled()
    expect(s.events[0]).toMatchObject({ phase: 'stalled' })
    expect(s.notices[0]).toMatch(/not being retried further/)
    expect(s.target.silentTurn.noticed).toBe(true)
  })

  it('stage-1 warn posts a content-free notice and event only: no submit, no settlement', async () => {
    const s = setup()
    s.target.silentTurn.warned = true
    await s.handler(s.target, { kind: 'warn', sessionId: 'sess-1', providerType: 'codex-cli', silentMs: 240_000, recoverInMs: 360_000 })
    expect(s.input.submit).not.toHaveBeenCalled()
    expect(s.inspectBackground).not.toHaveBeenCalled()
    expect(s.notices).toHaveLength(1)
    expect(s.notices[0]).toMatch(/^\[System\] .*may just be reasoning.*interrupted and your last message sent again once/)
    expect(s.notices[0]).not.toContain('summarise the repo')
    expect(s.events).toEqual([expect.objectContaining({ event: 'monitor:silent_turn', phase: 'warn', recoverInMs: 360_000 })])
    expect(s.target.silentTurn.retried).toBe(false)
    expect(s.target.silentTurn.noticed).toBe(false)
    expect(s.target.silentTurn.warned).toBe(true)
  })
})
