import { afterEach, describe, expect, it, vi } from 'vitest'
import { ProviderInstanceManager } from '../../src/providers/provider-instance-manager.js'
import {
  createSilentTurnState, noteSilentTurnInput, runSilentTurnTick, settleSilentTurn,
  SILENT_TURN_DEFAULT_NOTIFY_MS, SILENT_TURN_DEFAULT_THRESHOLD_MS,
} from '../../src/providers/completion/silent-turn-watch.js'
import { createSilentTurnRecovery } from '../../src/sessions/silent-turn-recovery.js'

// End to end on fake timers: the manager's 5 s tick drives judgment → recovery → ONE interrupt-policy resend.
describe('silent turn through the instance manager tick', () => {
  afterEach(() => { vi.useRealTimers() })

  it('one resend for a silent turn, then a stalled notice only', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(1_700_000_000_000)
    const submits: any[] = []
    const notices: string[] = []
    let tickN = 0
    const instance: any = {
      instanceId: 'sess-1', type: 'codex-cli', category: 'cli', settings: { assistant: true }, provider: null,
      silentTurn: createSilentTurnState(),
      adapter: { isAlive: () => true, getStatus: () => ({ status: 'generating' }), getTerminalScreenSnapshot: () => ({ text: `Working (${++tickN}s • esc to interrupt)` }) },
      isMeshWorkerSession: () => false,
      probeNativeTranscriptSignals: () => null,
      appendRuntimeSystemMessage: (c: string) => notices.push(c),
      pushEvent: () => {},
      onTick: async () => {},
      checkSilentTurn(now: number) { return runSilentTurnTick(this, now) },
    }
    const input = {
      submit: vi.fn(async (msg: any) => {
        submits.push(msg)
        // the funnel acks the resend before resolving
        noteSilentTurnInput(instance.silentTurn, msg.input.textFallback, msg.messageId, Date.now())
        return { kind: 'delivered' } as const
      }),
    }
    const mgr = new ProviderInstanceManager()
    ;(mgr as any).instances.set('sess-1', instance)
    mgr.setSilentTurnHandler(createSilentTurnRecovery({ input, inspectBackground: async () => ({ hasLiveBackgroundProcesses: false }) }))
    noteSilentTurnInput(instance.silentTurn, 'hello there', 'msg_a', Date.now())
    mgr.startTicking(5_000)

    // stage 1: notice only, no interrupt
    await vi.advanceTimersByTimeAsync(SILENT_TURN_DEFAULT_NOTIFY_MS + 10_000)
    expect(submits).toHaveLength(0)
    expect(notices.filter(n => /may just be reasoning/.test(n))).toHaveLength(1)

    // stage 2: interrupt + resend once
    await vi.advanceTimersByTimeAsync(SILENT_TURN_DEFAULT_THRESHOLD_MS - SILENT_TURN_DEFAULT_NOTIFY_MS + 15_000)
    expect(submits).toHaveLength(1)
    expect(submits[0].policy.mode).toBe('interrupt')
    expect(notices.filter(n => /so the turn was interrupted/.test(n))).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(SILENT_TURN_DEFAULT_THRESHOLD_MS + 15_000)
    expect(submits).toHaveLength(1)
    expect(notices.filter(n => /not being retried further/.test(n))).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(3 * SILENT_TURN_DEFAULT_THRESHOLD_MS)
    expect(submits).toHaveLength(1)
    expect(notices).toHaveLength(3)
    mgr.stopTicking()
    void settleSilentTurn
  })
})
