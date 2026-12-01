import { describe, expect, it } from 'vitest'
import {
  SILENT_TURN_DEFAULT_NOTIFY_MS,
  SILENT_TURN_DEFAULT_THRESHOLD_MS,
  resolveSilentTurnNotifyMs,
  SILENT_TURN_MIN_THRESHOLD_MS,
  createSilentTurnState,
  noteSilentTurnInput,
  resolveSilentTurnThresholdMs,
  runSilentTurnTick,
  settleSilentTurn,
  type SilentTurnHost,
} from '../../src/providers/completion/silent-turn-watch.js'

const T = SILENT_TURN_DEFAULT_THRESHOLD_MS

function makeHost(over: Partial<{
  status: string
  screen: string
  mesh: boolean
  settings: Record<string, unknown>
  provider: { silentTurnRecovery?: boolean } | null
  transcript: { pending?: boolean; snapshot: any } | null
  alive: boolean
}> = {}) {
  const box = {
    status: over.status ?? 'generating',
    screen: over.screen ?? '• Working (0s • esc to interrupt)',
    transcript: over.transcript ?? null,
  }
  const host: SilentTurnHost = {
    instanceId: 'sess-1',
    type: 'codex-cli',
    // stage-1 notices are off by default here so the stage-2 cases below stay about the recover threshold
    settings: over.settings ?? { assistant: true, silentTurnNotifyMs: 0 },
    provider: over.provider ?? null,
    silentTurn: createSilentTurnState(),
    adapter: {
      isAlive: () => over.alive ?? true,
      getStatus: () => ({ status: box.status }),
      getTerminalScreenSnapshot: () => ({ text: box.screen }),
    },
    isMeshWorkerSession: () => over.mesh ?? false,
    probeNativeTranscriptSignals: () => box.transcript as any,
  }
  return { host, box }
}

/** Tick every 5 s from `from` to `to` (inclusive) with the elapsed-timer redraw, return the first verdict. */
function runUntil(host: SilentTurnHost, box: { screen: string }, from: number, to: number, warns?: number[]) {
  for (let t = from; t <= to; t += 5_000) {
    box.screen = `• Working (${Math.round((t - from) / 1000)}s • esc to interrupt)`
    const v = runSilentTurnTick(host, t)
    if (v?.kind === 'warn') { warns?.push(t); continue } // stage-1 notices are asserted separately
    if (v) return { v, at: t }
  }
  return null
}

describe('silent-turn watch judgment', () => {
  it('a silent working turn yields one recover verdict at the threshold even though the timer redraws every tick', () => {
    const { host, box } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'summarise the repo', 'msg_a', 0)
    const hit = runUntil(host, box, 0, T + 30_000)
    expect(hit?.v.kind).toBe('recover')
    expect(hit!.at).toBeGreaterThanOrEqual(T)
    expect(hit!.at).toBeLessThan(T + 10_000)
    const v = hit!.v as Extract<typeof hit.v, { kind: 'recover' }>
    expect(v.text).toBe('summarise the repo')
    expect(v.originalMessageId).toBe('msg_a')
    expect(v.resendMessageId).toMatch(/^msg_/)
    // pending: no second verdict until the actor settles
    expect(runSilentTurnTick(host, hit!.at + 5_000)).toBeNull()
  })

  it('real screen content change resets the clock', () => {
    const { host, box } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    expect(runUntil(host, box, 0, T - 10_000)).toBeNull()
    box.screen = '• I will read the files first.'
    expect(runSilentTurnTick(host, T - 5_000)).toBeNull()
    box.screen = '• I will read the files first, then list them.'
    expect(runSilentTurnTick(host, T)).toBeNull()
    // would have fired at T without the progress; now needs a fresh threshold
    expect(runSilentTurnTick(host, T + 5_000)).toBeNull()
    box.screen = '• I will read the files first, then list them.'
    expect(runSilentTurnTick(host, T + T - 5_000)).toBeNull()
    expect(runSilentTurnTick(host, T + T)?.kind).toBe('recover')
  })

  it('native transcript advancing counts as progress', () => {
    const { host, box } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    box.transcript = { snapshot: { available: true, signals: { in_turn_progress: true }, detail: {} } }
    expect(runSilentTurnTick(host, T)).toBeNull()
    expect(host.silentTurn.anchorAt).toBe(T)
    box.transcript = { snapshot: { available: true, signals: { in_turn_progress: false }, detail: {} } }
    expect(runSilentTurnTick(host, T + T)?.kind).toBe('recover')
  })

  it('a parked approval or choice is a human wait, not silence', () => {
    for (const status of ['waiting_approval', 'waiting_choice']) {
      const { host, box } = makeHost({ status })
      noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
      expect(runUntil(host, box, 0, 3 * T)).toBeNull()
      // approval answered → clock restarts from then
      box.status = 'generating'
      // the clock was held at the last blocked tick (3T); silence is counted from there
      expect(runSilentTurnTick(host, 3 * T + 5_000)).toBeNull()
      expect(runSilentTurnTick(host, 4 * T - 5_000)).toBeNull()
      expect(runSilentTurnTick(host, 4 * T)?.kind).toBe('recover')
    }
  })

  it('idle sessions and mesh workers are never judged; opt-outs disable', () => {
    const idle = makeHost({ status: 'idle' })
    noteSilentTurnInput(idle.host.silentTurn, 'go', 'msg_a', 0)
    expect(runUntil(idle.host, idle.box, 0, 3 * T)).toBeNull()

    const mesh = makeHost({ mesh: true })
    noteSilentTurnInput(mesh.host.silentTurn, 'go', 'msg_a', 0)
    expect(runUntil(mesh.host, mesh.box, 0, 3 * T)).toBeNull()

    const provOff = makeHost({ provider: { silentTurnRecovery: false } })
    noteSilentTurnInput(provOff.host.silentTurn, 'go', 'msg_a', 0)
    expect(runUntil(provOff.host, provOff.box, 0, 3 * T)).toBeNull()

    const settingOff = makeHost({ settings: { silentTurnRecovery: false } })
    noteSilentTurnInput(settingOff.host.silentTurn, 'go', 'msg_a', 0)
    expect(runUntil(settingOff.host, settingOff.box, 0, 3 * T)).toBeNull()

    const noInput = makeHost()
    expect(runUntil(noInput.host, noInput.box, 0, 3 * T)).toBeNull()
  })

  it('threshold resolution: settings > env > default, clamped, 0 disables', () => {
    const base = { settings: {}, provider: null }
    expect(resolveSilentTurnThresholdMs(base, {})).toBe(T)
    expect(resolveSilentTurnThresholdMs(base, { ADHDEV_SILENT_TURN_MS: '90000' })).toBe(90_000)
    expect(resolveSilentTurnThresholdMs({ ...base, settings: { silentTurnThresholdMs: 120_000 } }, { ADHDEV_SILENT_TURN_MS: '90000' })).toBe(120_000)
    expect(resolveSilentTurnThresholdMs(base, { ADHDEV_SILENT_TURN_MS: '1000' })).toBe(SILENT_TURN_MIN_THRESHOLD_MS)
    expect(resolveSilentTurnThresholdMs(base, { ADHDEV_SILENT_TURN_MS: '0' })).toBe(0)
  })

  it('after the retry a second silence gives ONE stalled verdict, then nothing; the resend ack does not reset retried', () => {
    const { host, box } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    const first = runUntil(host, box, 0, T + 10_000)!
    expect(first.v.kind).toBe('recover')
    const resendId = (first.v as any).resendMessageId as string
    // the funnel acks the resend, then the actor settles
    noteSilentTurnInput(host.silentTurn, 'go', resendId, first.at + 1_000)
    settleSilentTurn(host.silentTurn, 'retried', first.at + 1_000)
    expect(host.silentTurn.retried).toBe(true)
    const second = runUntil(host, box, first.at + 1_000, first.at + 1_000 + T + 10_000)!
    expect(second.v.kind).toBe('stalled')
    settleSilentTurn(host.silentTurn, 'noticed', second.at)
    expect(runUntil(host, box, second.at, second.at + 5 * T)).toBeNull()
  })

  it('a different new user input starts a fresh episode (retry allowed again)', () => {
    const { host, box } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    const first = runUntil(host, box, 0, T + 10_000)!
    settleSilentTurn(host.silentTurn, 'retried', first.at)
    noteSilentTurnInput(host.silentTurn, 'another question', 'msg_b', first.at + 1_000)
    expect(host.silentTurn.retried).toBe(false)
    const again = runUntil(host, box, first.at + 1_000, first.at + 1_000 + T + 10_000)!
    expect(again.v.kind).toBe('recover')
    expect((again.v as any).text).toBe('another question')
  })

  it('repeated acks of the same message (receipt updates) are not new inputs; image input has no resendable text', () => {
    const { host } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    host.silentTurn.anchorAt = 100
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 50_000)
    expect(host.silentTurn.anchorAt).toBe(100)
    noteSilentTurnInput(host.silentTurn, {
      parts: [{ type: 'text', text: 'look' }, { type: 'image', mimeType: 'image/png', data: 'AA==' } as any],
      textFallback: 'look',
    }, 'msg_img', 60_000)
    expect(host.silentTurn.input?.text).toBeNull()
  })

  it('a deferred settlement re-arms the clock without consuming the retry', () => {
    const { host, box } = makeHost()
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    const hit = runUntil(host, box, 0, T + 10_000)!
    settleSilentTurn(host.silentTurn, 'deferred', hit.at)
    expect(host.silentTurn.retried).toBe(false)
    expect(runSilentTurnTick(host, hit.at + 5_000)).toBeNull()
    const next = runUntil(host, box, hit.at + 5_000, hit.at + T + 10_000)!
    expect(next.v.kind).toBe('recover')
  })

  it('stage 1 fires ONE notify verdict at the notify threshold (no recover), stage 2 follows at the recover threshold', () => {
    const { host, box } = makeHost({ settings: { assistant: true } })
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    const warns: number[] = []
    const hit = runUntil(host, box, 0, T + 10_000, warns)!
    expect(warns).toHaveLength(1)
    expect(warns[0]).toBeGreaterThanOrEqual(SILENT_TURN_DEFAULT_NOTIFY_MS)
    expect(warns[0]).toBeLessThan(SILENT_TURN_DEFAULT_NOTIFY_MS + 10_000)
    expect(hit.v.kind).toBe('recover')
    expect(hit.at).toBeGreaterThanOrEqual(T)
    // stage 1 never sets pending / consumes the retry
    const { host: h2, box: b2 } = makeHost({ settings: { assistant: true } })
    noteSilentTurnInput(h2.silentTurn, 'go', 'msg_a', 0)
    let v
    for (let t = 0; t <= SILENT_TURN_DEFAULT_NOTIFY_MS + 5_000 && !v; t += 5_000) { b2.screen = `Working (${t}s)`; v = runSilentTurnTick(h2, t) }
    expect(v).toMatchObject({ kind: 'warn' })
    expect((v as any).recoverInMs).toBeGreaterThan(0)
    expect(h2.silentTurn.pending).toBe(false)
    expect(h2.silentTurn.retried).toBe(false)
  })

  it('progress between the stages cancels both and the notice can fire again for the next silence', () => {
    const { host, box } = makeHost({ settings: { assistant: true } })
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    const warns: number[] = []
    expect(runUntil(host, box, 0, SILENT_TURN_DEFAULT_NOTIFY_MS + 10_000, warns)).toBeNull()
    expect(warns).toHaveLength(1)
    // real output arrives
    const progressAt = SILENT_TURN_DEFAULT_NOTIFY_MS + 15_000
    box.screen = '• Found three files, reading them now.'
    expect(runSilentTurnTick(host, progressAt)).toBeNull()
    expect(host.silentTurn.warned).toBe(false)
    // would have recovered at T from the original anchor; must not
    expect(runUntil(host, box, progressAt + 5_000, T + 20_000, warns)).toBeNull()
    // the silence restarted at the progress point, so it warns AGAIN one notify threshold later
    expect(warns).toHaveLength(2)
    expect(warns[1]).toBeGreaterThanOrEqual(progressAt + SILENT_TURN_DEFAULT_NOTIFY_MS)
    // ...and recovers a full recover threshold after the progress, not the original anchor
    const later = runUntil(host, box, T + 25_000, progressAt + T + 20_000, warns)
    expect(later?.v.kind).toBe('recover')
    expect(later!.at).toBeGreaterThanOrEqual(progressAt + T)
    expect(warns).toHaveLength(2)
  })

  it('no stage-1 notice once the retry is spent; the post-retry silence is stalled only', () => {
    const { host, box } = makeHost({ settings: { assistant: true } })
    noteSilentTurnInput(host.silentTurn, 'go', 'msg_a', 0)
    const first = runUntil(host, box, 0, T + 10_000)!
    settleSilentTurn(host.silentTurn, 'retried', first.at)
    const warns: number[] = []
    const second = runUntil(host, box, first.at, first.at + T + 10_000, warns)!
    expect(warns).toHaveLength(0)
    expect(second.v.kind).toBe('stalled')
  })

  it('notify threshold resolution: settings > env > default; 0 or >= recover disables; follows the recover opt-out', () => {
    const base = { settings: {}, provider: null }
    expect(resolveSilentTurnNotifyMs(base, {})).toBe(SILENT_TURN_DEFAULT_NOTIFY_MS)
    expect(resolveSilentTurnNotifyMs(base, { ADHDEV_SILENT_TURN_NOTIFY_MS: '90000' })).toBe(90_000)
    expect(resolveSilentTurnNotifyMs({ ...base, settings: { silentTurnNotifyMs: 120_000 } }, { ADHDEV_SILENT_TURN_NOTIFY_MS: '90000' })).toBe(120_000)
    expect(resolveSilentTurnNotifyMs(base, { ADHDEV_SILENT_TURN_NOTIFY_MS: '0' })).toBe(0)
    expect(resolveSilentTurnNotifyMs(base, { ADHDEV_SILENT_TURN_NOTIFY_MS: String(T) })).toBe(0)
    expect(resolveSilentTurnNotifyMs({ ...base, provider: { silentTurnRecovery: false } }, {})).toBe(0)
  })
})
