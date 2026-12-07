import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { bridgeDigest, BRIDGE_CAPABILITY_COMMAND, BRIDGE_DELIVERY_COMMAND, setBridgePolicy } from '../../src/mesh/worker-bridge.js'
import { workerReportHandlers } from '../../src/commands/low-family/worker-report.js'
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js'
import { createMeshRuntimeTurnLedger } from '../../src/mesh/turn-ledger/runtime-ledger.js'
import { setActiveTurnLedger } from '../../src/mesh/turn-ledger/active-ledger.js'
import {
  findWorkerTaskTokenForSession,
  mintWorkerSessionBind,
  mintWorkerTaskToken,
  __resetWorkerSessionBindsForTest,
  __resetWorkerTaskTokensForTest,
} from '../../src/mesh/worker-mcp-isolation.js'
import * as buildInfo from '../../src/build-info.js'
import { rememberPreparedDelivery } from '../../src/mesh/worker-bridge-prepared.js'
import { __setWorkerLateReportNoticeSinkForTests } from '../../src/mesh/worker-report-late.js'
import { __setHandoffNoteSinkForTests, WORKER_REPORT_REFUSED_EVENT_KIND } from '../../src/mesh/worker-report.js'
import { __setWorkerProgressNoticeSinkForTests } from '../../src/mesh/worker-report-progress.js'
import { WORKER_MCP_DAEMON_VERBS, isWorkerMcpDaemonVerb } from '../../src/standalone-mcp-auth.js'
import { workerBridgeHandlers } from '../../src/commands/low-family/worker-bridge.js'
import { turnLedgerIpcHandlers } from '../../src/commands/low-family/turn-ledger-ipc.js'
import { fakePublisher } from '../turn-ledger/ledger-harness.js'

// `worker_bridge_prepare` mints the delivery provenance a strict-protocol
// report is sent under, and it is reachable by a WORKER-scope MCP credential.
// These tests pin the authority that reachability implies: the verb must admit
// a worker that proves a live task identity and must refuse everything else.
// They own every byte of their state (temp dir + synthetic mesh) and never read
// the owner's config dir or a live daemon.

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn()
  setActiveTurnLedger(null)
  __resetWorkerSessionBindsForTest()
  __resetWorkerTaskTokensForTest()
  __setHandoffNoteSinkForTests(undefined)
  __setWorkerProgressNoticeSinkForTests(undefined)
  __setWorkerLateReportNoticeSinkForTests(undefined)
  vi.restoreAllMocks()
})

const MESH = 'prepare_auth_mesh'
const TASK = 'prepare_auth_task'
const SESSION = 'prepare_auth_session'
const NODE = 'prepare_auth_node'
const ATTEMPT = `mesh_direct:${TASK}`
const OWNER_DAEMON = 'daemon_mach_prepare_auth_owner'

function rig() {
  const dir = mkdtempSync(join(tmpdir(), 'worker-prepare-auth-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  const store = new MeshRuntimeStore(join(dir, 'owner.db'))
  cleanup.push(() => store.close())
  vi.spyOn(MeshRuntimeStore, 'getInstance').mockImplementation(() => store)

  const publisher = fakePublisher()
  const ledger = createMeshRuntimeTurnLedger({ selfDaemonId: OWNER_DAEMON, publisher })
  setActiveTurnLedger(ledger)
  __setHandoffNoteSinkForTests(() => {})
  __setWorkerProgressNoticeSinkForTests(() => {})

  const iso = new Date().toISOString()
  store.insertQueueEntry({
    id: TASK, meshId: MESH, message: 'synthetic', status: 'assigned',
    assignedSessionId: SESSION, assignedNodeId: NODE, createdAt: iso, updatedAt: iso,
  })
  let seq = 0
  const observe = (body: any) => ledger.observe({
    eventId: `prepare-auth-${++seq}`, at: Date.now(), source: 'dispatch', observedBy: OWNER_DAEMON,
    sessionId: SESSION, attemptRef: { attemptId: ATTEMPT, generation: 0 }, ...body,
  })
  observe({ kind: 'dispatch_accepted', scope: 'mesh_direct', meshId: MESH, taskId: TASK, nodeId: NODE, messageId: 'm', providerType: 'claude-cli' })
  observe({ kind: 'delivered', messageId: 'm', outcome: 'delivered', via: 'p2p' })
  observe({ kind: 'turn_started', retro: false, source: 'fsm_edge' })
  observe({ kind: 'turn_end', strength: 'genuine', reportExpected: true, source: 'completion_flush_genuine' })

  // Strict bridge policy on: without it the handler answers protocol 0 /
  // legacy and never reaches the provenance gate we are pinning.
  setBridgePolicy(store.db, {
    meshId: MESH, rolloutId: 'prepare-auth-rollout', frozen: true,
    builds: [{ commit: 'b'.repeat(40), version: '1.0.82-bridge' }],
  })

  const token = mintWorkerTaskToken({ meshId: MESH, taskId: TASK, sessionId: SESSION, attemptId: ATTEMPT, nodeId: NODE }).token
  const bind = mintWorkerSessionBind({ meshId: MESH, sessionId: SESSION, nodeId: NODE }).bind

  const prepare = (args: any) => workerReportHandlers.worker_bridge_prepare(
    { deps: { statusInstanceId: OWNER_DAEMON, statusVersion: '1.0.82-bridge', instanceManager: { getInstance: () => undefined } } } as any,
    args,
  )
  return { store, token, bind, prepare, ledger, publisher }
}

describe('worker_bridge_prepare is reachable by a worker credential and gates on proven identity', () => {
  it('is admitted by the worker-scope gate, because the worker toolset must call it to report', () => {
    // The outbox calls this verb before every strict-protocol send; a worker
    // credential that cannot reach it gets its report quarantined as
    // `provenance_unavailable_at_creation` and silently never delivered.
    expect(isWorkerMcpDaemonVerb('worker_bridge_prepare')).toBe(true)
    expect(WORKER_MCP_DAEMON_VERBS).toContain('worker_bridge_prepare')
  })

  it('admits a worker proving a live task token and returns the exact bound identity', async () => {
    const r = rig()
    const reportedAtMs = Date.now()
    const answer: any = await r.prepare({ token: r.token, deliveryId: 'token-happy', reportedAtMs })
    expect(answer).toMatchObject({ success: true, protocol: 1 })
    // The claim is the daemon's own resolution, not caller-supplied data.
    expect(answer.prepared).toMatchObject({
      meshId: MESH, taskId: TASK, attemptId: ATTEMPT, sessionId: SESSION,
      nodeId: NODE, ownerDaemonId: OWNER_DAEMON, deliveryId: 'token-happy', reportedAtMs,
    })
  })

  it('admits a worker proving a live session bind', async () => {
    const r = rig()
    const answer: any = await r.prepare({ bind: r.bind, deliveryId: 'bind-happy', reportedAtMs: Date.now() })
    expect(answer).toMatchObject({ success: true, protocol: 1 })
    expect(answer.prepared).toMatchObject({ meshId: MESH, taskId: TASK, attemptId: ATTEMPT, sessionId: SESSION, nodeId: NODE })
  })

  it('refuses a caller presenting no credential at all', async () => {
    const r = rig()
    expect(await r.prepare({ deliveryId: 'no-credential', reportedAtMs: Date.now() }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
  })

  it.each([
    ['a forged task token', (r: ReturnType<typeof rig>) => ({ token: `${r.token}tampered` })],
    ['a forged session bind', (r: ReturnType<typeof rig>) => ({ bind: `${r.bind}tampered` })],
    ['a bind this daemon never minted', () => ({ bind: 'wsb_0000000000000000000000000000000000000000000000000000000000000000' })],
    ['a non-string credential', () => ({ token: { nested: 'object' } as any })],
  ])('refuses %s', async (_label, credential) => {
    const r = rig()
    expect(await r.prepare({ ...credential(r), deliveryId: 'forged', reportedAtMs: Date.now() }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
  })

  it('refuses a credential whose session holds no assigned task', async () => {
    const r = rig()
    // A bind for a DIFFERENT session: live mint, but nothing is assigned to it,
    // so it cannot borrow this task's provenance.
    const foreign = mintWorkerSessionBind({ meshId: MESH, sessionId: 'unrelated_session', nodeId: NODE }).bind
    expect(await r.prepare({ bind: foreign, deliveryId: 'foreign-session', reportedAtMs: Date.now() }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
  })

  it.each([
    ['a far-future timestamp', () => Date.now() + 600_000],
    ['a stale timestamp', () => Date.now() - 600_000],
    ['a non-integer timestamp', () => 1.5 as number],
  ])('refuses %s even with a valid credential', async (_label, at) => {
    const r = rig()
    expect(await r.prepare({ token: r.token, deliveryId: 'bad-clock', reportedAtMs: at() }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
  })

  it('a refused prepare for a proven live attempt does not leave it open forever: correction hold, then one explicit failure', async () => {
    const r = rig()
    let clock = Date.now() + 200_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const written = clock - 90_000 // after dispatch, but older than the 60 s prepare window
    // The worker's terminal report is quarantined worker-side after this refusal; the daemon must still learn of it.
    expect(await r.prepare({ token: r.token, deliveryId: 'quarantined-1', reportedAtMs: written }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    const attempt = r.ledger.getAttempt(ATTEMPT)!
    expect(attempt.terminal).toBeNull()
    expect(attempt.data.reportCorrection).toMatchObject({ generation: 0 })
    // A repeated refusal for the same delivery neither renews the window nor multiplies the evidence.
    const until = attempt.data.reportCorrection!.until
    await r.prepare({ token: r.token, deliveryId: 'quarantined-1', reportedAtMs: written })
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection!.until).toBe(until)
    const notifies = () => r.store.db.prepare("SELECT payload_json FROM turn_events WHERE kind='notify'").all() as any[]
    expect(notifies()).toHaveLength(0) // no false 'running'/progress notice while the hold is open
    clock = until + 1
    expect(r.ledger.sweepExpiredHolds(clock).map(x => x.rule)).toContain('R13c')
    expect(r.ledger.getAttempt(ATTEMPT)!.terminal).toMatchObject({ outcome: 'failed', reason: 'report_correction_expired' })
    expect(r.store.findQueueEntryById(MESH, TASK)?.status).toBe('failed')
    // Exactly one terminal notice reaches the coordinator; a second sweep adds none.
    expect(notifies()).toHaveLength(1)
    r.ledger.sweepExpiredHolds(clock + 60_000)
    expect(notifies()).toHaveLength(1)
  })

  it('final output without report_completion: one candidate notice with the next action, no auto-success, no re-execution', async () => {
    const r = rig() // rig already ends the turn with reportExpected (await_report hold)
    const hold = r.ledger.store.activeHolds(ATTEMPT).find(h => h.reason === 'await_report')!
    expect(hold).toBeTruthy()
    let clock = hold.until! + 1
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const notifies = () => r.store.db.prepare("SELECT payload_json FROM turn_events WHERE kind='notify'").all().map((x: any) => JSON.parse(x.payload_json).notify)
    r.ledger.observe({ eventId: 'b1-alive', at: clock, source: 'coordinator_probe', observedBy: OWNER_DAEMON, sessionId: SESSION,
      attemptRef: { attemptId: ATTEMPT, generation: 0 }, kind: 'liveness', result: 'alive', probeStartedAtMs: clock })
    r.ledger.sweepExpiredHolds(clock)
    const a = r.ledger.getAttempt(ATTEMPT)!
    expect(a.terminal).toBeNull() // an idle/alive probe is not a task verdict
    expect(a.generation).toBe(0) // not re-dispatched
    expect(notifies().filter(n => n === 'candidate')).toHaveLength(1)
    clock += 1_000
    r.ledger.sweepExpiredHolds(clock)
    expect(notifies().filter(n => n === 'candidate')).toHaveLength(1) // never a second page for the same attempt
  })

  it('a refusal that cannot be attributed to a live attempt (no credential) opens nothing', async () => {
    const r = rig()
    await r.prepare({ deliveryId: 'anon', reportedAtMs: Date.now() })
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toBeUndefined()
  })

  it('cannot read or overwrite another credential\'s prepared delivery', async () => {
    const r = rig()
    const reportedAtMs = Date.now()
    const mine: any = await r.prepare({ token: r.token, deliveryId: 'shared-id', reportedAtMs })
    expect(mine).toMatchObject({ success: true, protocol: 1 })

    // The store is keyed by a hash of the caller's OWN credential, so a second
    // worker reusing the same deliveryId neither sees nor clobbers the first
    // row — it is resolved on its own merits.
    const other: any = await r.prepare({ bind: r.bind, deliveryId: 'shared-id', reportedAtMs })
    expect(other).toMatchObject({ success: true, protocol: 1 })

    // Re-reading with the original credential still yields the original claim.
    const reread: any = await r.prepare({ token: r.token, deliveryId: 'shared-id', reportedAtMs })
    expect(reread.prepared).toEqual(mine.prepared)
  })

  it('refuses a replay that reuses a deliveryId under a new timestamp', async () => {
    const r = rig()
    expect(await r.prepare({ token: r.token, deliveryId: 'replayed', reportedAtMs: Date.now() }))
      .toMatchObject({ success: true, protocol: 1 })
    expect(await r.prepare({ token: r.token, deliveryId: 'replayed', reportedAtMs: Date.now() + 1 }))
      .toMatchObject({ success: false, error: 'worker_delivery_identity_conflict' })
  })

  it('refuses a resume for a delivery it never prepared, rather than inventing provenance', async () => {
    const r = rig()
    expect(await r.prepare({ token: r.token, deliveryId: 'never-prepared', reportedAtMs: Date.now(), resume: true }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_unconfirmed' })
  })
})


describe('direct-dispatch creation and report provenance through actual IPC', () => {
  const ctx: any = { deps: { statusInstanceId: OWNER_DAEMON, statusVersion: '1.0.82-bridge', instanceManager: { getInstance: () => undefined } } }
  async function open(r: ReturnType<typeof rig>, suffix: string) {
    const taskId = `direct-${suffix}`, sessionId = `direct-session-${suffix}`
    // mesh_send_task pre-records its assigned queue row before the IPC open.
    const iso = new Date().toISOString()
    r.store.insertQueueEntry({ id: taskId, meshId: MESH, message: 'synthetic direct dispatch', status: 'assigned',
      assignedSessionId: sessionId, assignedNodeId: NODE, createdAt: iso, updatedAt: iso })
    const evidence: any = { eventId: taskId, at: Date.now(), source: 'dispatch', observedBy: OWNER_DAEMON,
      sessionId, taskId, kind: 'dispatch_accepted', scope: 'mesh_direct', meshId: MESH, nodeId: NODE, messageId: taskId }
    const answer: any = await turnLedgerIpcHandlers.turn_observe(ctx, { v: 1, evidence })
    return { taskId, sessionId, evidence, answer }
  }

  it('atomically records exact creation evidence; storage failure and retry never leave a phantom attempt or token', async () => {
    const r = rig()
    r.store.db.exec("CREATE TRIGGER refuse_direct_creation BEFORE INSERT ON turn_events WHEN NEW.event_id='direct-crash' BEGIN SELECT RAISE(ABORT, 'synthetic creation failure'); END")
    const first = await open(r, 'crash')
    expect(first.answer.success).toBe(false)
    expect(r.ledger.store.getAttempt('mesh_direct:direct-crash')).toBeNull()
    expect(findWorkerTaskTokenForSession(MESH, first.taskId, first.sessionId)).toBeNull()
    r.store.db.exec('DROP TRIGGER refuse_direct_creation')
    const retried: any = await turnLedgerIpcHandlers.turn_observe(ctx, { v: 1, evidence: first.evidence })
    expect(retried).toMatchObject({ success: true, verdict: 'applied' })
    const token = findWorkerTaskTokenForSession(MESH, first.taskId, first.sessionId)
    expect(token?.attemptId).toBe(retried.attemptRef.attemptId)
    const event = r.ledger.store.getEvent(first.taskId)!
    expect(event.payload.evidence).toMatchObject(first.evidence)
    expect(event.attemptId).toBe(retried.attemptRef.attemptId)
    expect(event.generation).toBe(0)
    expect(event.verdict).toBe('applied')
    expect(r.ledger.getAttempt(retried.attemptRef.attemptId)).toMatchObject({ ownerDaemonId: OWNER_DAEMON, acceptedAt: first.evidence.at })
    const duplicate: any = await turnLedgerIpcHandlers.turn_observe(ctx, { v: 1, evidence: first.evidence })
    expect(duplicate, JSON.stringify(duplicate)).toMatchObject({ success: true, verdict: 'recorded', attemptRef: retried.attemptRef })
    for (const field of ['taskId', 'sessionId', 'nodeId', 'meshId'] as const) {
      expect(await turnLedgerIpcHandlers.turn_observe(ctx, { v: 1, evidence: { ...first.evidence, [field]: 'wrong-identity' } })).toMatchObject({ success: false })
    }
    expect(findWorkerTaskTokenForSession(MESH, first.taskId, first.sessionId)?.token).toBe(token?.token)
  })

  it.each([false, true])('retains exact report provenance after idle expiry (report-only=%s), accepts once and refuses tampering', async reportOnly => {
    const r = rig(), d = await open(r, `delivery-${reportOnly}`)
    expect(d.answer.success).toBe(true)
    const attemptId = d.answer.attemptRef.attemptId
    const token = findWorkerTaskTokenForSession(MESH, d.taskId, d.sessionId, attemptId)!.token
    const observe = (body: any) => r.ledger.observe({ eventId: `${d.taskId}:${body.kind}`, at: Date.now(), source: 'fsm_edge',
      sessionId: d.sessionId, observedBy: OWNER_DAEMON, attemptRef: { attemptId, generation: 0 }, ...body })
    if (!reportOnly) {
      observe({ kind: 'delivered', messageId: d.taskId, outcome: 'delivered', via: 'local' })
      observe({ kind: 'turn_started', retro: false })
      observe({ kind: 'turn_end', strength: 'genuine', reportExpected: true })
      const hold = r.ledger.store.activeHolds(attemptId).find(h => h.reason === 'await_report')!
      const clock = vi.spyOn(Date, 'now').mockReturnValue(hold.until! + 1)
      observe({ kind: 'liveness', result: 'alive', probeStartedAtMs: Date.now() })
      const expiry = observe({ kind: 'hold_expired', holdId: hold.holdId, reason: 'await_report', source: 'scheduler' })
      expect(expiry.attempt?.terminal).toBeNull()
      expect(r.ledger.store.getAttempt(attemptId)?.state).toBe('finalizing')
      clock.mockRestore()
    }
    const reportedAtMs = Date.now(), deliveryId = `direct-report-${reportOnly}`
    const prepared: any = await r.prepare({ token, deliveryId, reportedAtMs })
    expect(prepared).toMatchObject({ success: true, protocol: 1, prepared: { attemptId, generation: 0, sessionId: d.sessionId, taskId: d.taskId, nodeId: NODE, ownerDaemonId: OWNER_DAEMON } })
    // A lost preparation acknowledgement can resume only this stored claim.
    expect(await r.prepare({ token, deliveryId, reportedAtMs, resume: true })).toEqual(prepared)
    const args = { token, deliveryId, reportedAtMs, prepared: prepared.prepared,
      report: { outcome: 'completed', summary: 'Synthetic direct report.', touchedFiles: [] } }
    for (const field of ['ownerDaemonId', 'attemptId', 'sessionId', 'nodeId', 'generation'] as const) {
      const forged = { ...prepared.prepared, [field]: field === 'generation' ? 1 : 'wrong-identity' }
      expect(await workerReportHandlers.worker_report_completion(ctx, { ...args, prepared: forged })).toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    }
    const accepted = await workerReportHandlers.worker_report_completion(ctx, args)
    expect(accepted, JSON.stringify(accepted)).toMatchObject({ success: true })
    expect(r.ledger.store.getAttempt(attemptId)?.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report', reason: 'worker_reported' })
    expect(await workerReportHandlers.worker_report_completion(ctx, args)).toEqual(accepted)
    expect(await r.prepare({ token, deliveryId: 'uncaptured-resume', reportedAtMs, resume: true })).toMatchObject({ success: false, error: 'worker_protocol_provenance_unconfirmed' })
  })

  it.each(['generation', 'ownerDaemonId', 'meshId', 'taskId', 'nodeId', 'sessionId'] as const)('a saved creation/preparation never authorizes a changed %s', async field => {
    const r = rig(), d = await open(r, 'generation-fence')
    const attemptId = d.answer.attemptRef.attemptId
    const token = findWorkerTaskTokenForSession(MESH, d.taskId, d.sessionId, attemptId)!.token
    const reportedAtMs = Date.now(), deliveryId = 'direct-generation-report'
    const prepared: any = await r.prepare({ token, reportedAtMs, deliveryId })
    expect(prepared.success).toBe(true)
    const original = r.ledger.getAttempt(attemptId)!
    // Simulate the persisted cut that a successor daemon loads after a crash.
    r.ledger.store.upsertAttempt({ ...original, [field]: field === 'generation' ? 1 : 'successor-owner' }, Date.now())
    expect(await turnLedgerIpcHandlers.turn_observe(ctx, { v: 1, evidence: d.evidence })).toMatchObject({ success: false })
    expect(await r.prepare({ token, reportedAtMs, deliveryId, resume: true })).toEqual(prepared)
    expect(await workerReportHandlers.worker_report_completion(ctx, {
      token, reportedAtMs, deliveryId, prepared: prepared.prepared,
      report: { outcome: 'completed', summary: 'Synthetic stale generation.', touchedFiles: [] },
    })).toMatchObject({ success: false })
    expect(r.ledger.getAttempt(attemptId)?.terminal).toBeNull()
    expect(findWorkerTaskTokenForSession(MESH, d.taskId, d.sessionId, attemptId)?.token).toBe(token)
  })

})


describe('prepared report consumption binds the exact resolved identity', () => {
  const report = { outcome: 'completed', summary: 'Created for this exact attempt.', touchedFiles: [] }
  const context = (dispatchMeshCommand = vi.fn()) => ({ deps: { statusInstanceId: OWNER_DAEMON,
    statusVersion: '1.0.82-bridge', dispatchMeshCommand, instanceManager: { getInstance: () => undefined } } } as any)
  function successor(r: ReturnType<typeof rig>, sessionId = SESSION) {
    r.ledger.observe({ eventId: 'consume-end-a', at: Date.now(), source: 'worker_tool', observedBy: OWNER_DAEMON,
      sessionId: SESSION, attemptRef: { attemptId: ATTEMPT, generation: 0 }, kind: 'worker_report', outcome: 'completed', hasHandoffNotes: false })
    const taskId = 'consume-task-b', attemptId = `mesh_direct:${taskId}`, iso = new Date(Date.now()).toISOString()
    r.store.insertQueueEntry({ id: taskId, meshId: MESH, message: 'synthetic successor', status: 'assigned',
      assignedSessionId: sessionId, assignedNodeId: NODE, createdAt: iso, updatedAt: iso })
    const opened = r.ledger.observe({ eventId: taskId, at: Date.now(), source: 'dispatch', observedBy: OWNER_DAEMON,
      sessionId, kind: 'dispatch_accepted', scope: 'mesh_direct', meshId: MESH, taskId, nodeId: NODE, messageId: taskId })
    expect(opened.attempt?.attemptId).toBe(attemptId)
    const token = mintWorkerTaskToken({ meshId: MESH, taskId, sessionId, attemptId, nodeId: NODE }).token
    return { taskId, attemptId, token }
  }
  async function preparedA(r: ReturnType<typeof rig>, credential = { bind: r.bind }) {
    const args = { ...credential, deliveryId: 'consume-report-a', reportedAtMs: Date.now() }
    const prepared: any = await r.prepare(args)
    expect(prepared.success).toBe(true)
    return { ...args, prepared: prepared.prepared, report }
  }
  function untouched(r: ReturnType<typeof rig>, b: ReturnType<typeof successor>) {
    expect(r.store.findQueueEntryById(MESH, b.taskId)?.status).toBe('assigned')
    expect(r.ledger.getAttempt(b.attemptId)?.terminal).toBeNull()
    expect(r.store.turnStore().listWorkerEventsForTask(MESH, b.taskId, 'worker_tool_report')).toEqual([])
  }

  it('refuses old prepared A on same-clock bind rollover, leaving B untouched; exact B and receipt replay work', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1793050000000)
    const r = rig(), args = await preparedA(r), b = successor(r), ctx = context()
    expect(await workerReportHandlers.worker_report_completion(ctx, args)).toMatchObject({ success: false, error: 'stale_report' })
    untouched(r, b)
    expect(ctx.deps.dispatchMeshCommand).not.toHaveBeenCalled()
    const exact: any = await r.prepare({ bind: r.bind, deliveryId: 'consume-report-b', reportedAtMs: Date.now() })
    const bArgs = { ...args, deliveryId: 'consume-report-b', prepared: exact.prepared }
    const accepted = await workerReportHandlers.worker_report_completion(ctx, bArgs)
    expect(accepted).toMatchObject({ success: true, taskId: b.taskId, attemptId: b.attemptId })
    expect(await workerReportHandlers.worker_report_completion(ctx, bArgs)).toEqual(accepted)
  })

  it('cannot borrow prepared bind A with a different valid task token B', async () => {
    const r = rig(), args = await preparedA(r), b = successor(r, 'consume-other-session')
    // A timestamp is not an identity fence, including when B predates the report clock.
    const current = r.ledger.getAttempt(b.attemptId)!
    r.ledger.store.upsertAttempt({ ...current, acceptedAt: args.reportedAtMs }, Date.now())
    expect(await workerReportHandlers.worker_report_completion(context(), { ...args, token: b.token })).toMatchObject({ success: false })
    untouched(r, b)
  })

  it('does not reroute a locally prepared A through a later remote assignment', async () => {
    const r = rig(), args = await preparedA(r)
    __resetWorkerTaskTokensForTest()
    const ctx = context()
    ctx.deps.instanceManager.getInstance = () => ({ getState: () => ({ settings: { meshNodeFor: MESH, meshNodeId: NODE,
      meshActiveTaskId: 'remote-b', meshActiveAttemptId: 'remote-attempt-b', meshActiveAttemptGeneration: 0,
      meshCoordinatorDaemonId: 'daemon_mach_remote_b' } }) })
    expect(await workerReportHandlers.worker_report_completion(ctx, args)).toMatchObject({ success: false })
    expect(ctx.deps.dispatchMeshCommand).not.toHaveBeenCalled()
    expect(r.ledger.getAttempt(ATTEMPT)?.terminal).toBeNull()
  })

  it('rechecks the claim inside receipt consumption after a pre-transaction identity mutation', async () => {
    const r = rig(), args = await preparedA(r), original = r.ledger.getAttempt(ATTEMPT)!
    const transaction = r.store.db.transaction.bind(r.store.db)
    let changed = false
    vi.spyOn(r.store.db, 'transaction').mockImplementation(((fn: any) => {
      if (!changed) { changed = true; r.ledger.store.upsertAttempt({ ...original, generation: 1 }, Date.now()) }
      return transaction(fn)
    }) as any)
    expect(await workerReportHandlers.worker_report_completion(context(), args)).toMatchObject({ success: false, error: 'stale_report' })
    expect(r.ledger.getAttempt(ATTEMPT)?.terminal).toBeNull()
    expect(r.store.turnStore().listWorkerEventsForTask(MESH, TASK, 'worker_tool_report')).toEqual([])
  })

  it('keeps a legitimate prepared late A report and a corrected report on their original attempt', async () => {
    const r = rig(), args = await preparedA(r)
    __setWorkerLateReportNoticeSinkForTests(null)
    const invalid: any = await workerReportHandlers.worker_report_completion(context(), { ...args, report: { outcome: 'completed', summary: '' } })
    expect(invalid).toMatchObject({ success: false, error: 'invalid_report' })
    expect(r.ledger.getAttempt(ATTEMPT)?.terminal).toBeNull()
    // A refusal is its own immutable delivery; correction uses a new delivery id.
    const corrected: any = await r.prepare({ bind: r.bind, deliveryId: 'consume-corrected-a', reportedAtMs: Date.now() })
    const correctedArgs = { ...args, deliveryId: 'consume-corrected-a', reportedAtMs: corrected.prepared.reportedAtMs, prepared: corrected.prepared }
    const accepted = await workerReportHandlers.worker_report_completion(context(), correctedArgs)
    expect(accepted).toMatchObject({ success: true, taskId: TASK })
    expect(await workerReportHandlers.worker_report_completion(context(), correctedArgs)).toEqual(accepted)
    const late: any = await workerReportHandlers.worker_report_completion(context(), args)
    // The original refused delivery remains a refusal, never a substituted task receipt.
    expect(late).toMatchObject({ success: false })
  })

  it('accepts a prepared report arriving after genuine A completion without changing the terminal', async () => {
    const r = rig(), args = await preparedA(r)
    __setWorkerLateReportNoticeSinkForTests(null)
    const ended = r.ledger.observe({ eventId: 'consume-late-a', at: Date.now(), source: 'worker_tool', observedBy: OWNER_DAEMON,
      sessionId: SESSION, attemptRef: { attemptId: ATTEMPT, generation: 0 }, kind: 'worker_report', outcome: 'completed', hasHandoffNotes: false })
    const terminal = ended.attempt?.terminal
    const accepted = await workerReportHandlers.worker_report_completion(context(), args)
    expect(accepted).toMatchObject({ success: true, taskId: TASK, attemptId: ATTEMPT, late: true, terminalOutcome: 'completed' })
    expect(r.ledger.getAttempt(ATTEMPT)?.terminal).toEqual(terminal)
    expect(await workerReportHandlers.worker_report_completion(context(), args)).toEqual(accepted)
  })

  it('the owner refuses a forwarded A envelope after same-clock rollover without touching B', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1793050000000)
    const r = rig(), args = await preparedA(r), b = successor(r), sender = 'daemon_mach_remote_member'
    vi.spyOn(buildInfo, 'getDaemonBuildInfo').mockReturnValue({ commit: 'b'.repeat(40), version: '1.0.82-bridge' } as any)
    const envelope = { protocol: 1, kind: 'report', senderDaemonId: sender, senderCommit: 'b'.repeat(40),
      senderVersion: '1.0.82-bridge', ...args.prepared, payload: { report } }
    const ctx = context(vi.fn(async (_peer: string, command: string, payload: any) => {
      expect(command).toBe(BRIDGE_CAPABILITY_COMMAND)
      return { success: true, protocol: 1, meshId: MESH, nonce: payload.nonce, rolloutId: 'prepare-auth-rollout',
        daemonId: sender, commit: 'b'.repeat(40), version: '1.0.82-bridge' }
    }))
    ctx.getMeshForCommand = async () => ({ mesh: { nodes: [{ id: NODE, daemonId: sender }] } })
    const refused: any = await workerBridgeHandlers[BRIDGE_DELIVERY_COMMAND](ctx, { meshId: MESH, envelope, _meshSenderDaemonId: sender })
    expect(refused).toMatchObject({ success: false })
    untouched(r, b)
  })

  it('forwards only the stored remote A claim across stamp rollover and rejects a conflicting saved envelope', async () => {
    const r = rig(), remoteOwner = 'daemon_mach_remote_a'
    vi.spyOn(buildInfo, 'getDaemonBuildInfo').mockReturnValue({ commit: 'b'.repeat(40), version: '1.0.82-bridge' } as any)
    const prepared = { meshId: MESH, taskId: 'remote-a', attemptId: 'remote-attempt-a', generation: 0,
      sessionId: SESSION, nodeId: NODE, ownerDaemonId: remoteOwner, deliveryId: 'consume-remote-a', reportedAtMs: Date.now() }
    rememberPreparedDelivery(r.store.db, { bind: r.bind }, prepared)
    const dispatch = vi.fn(async (owner: string, command: string, payload: any) => {
      expect(owner).toBe(remoteOwner)
      if (command === BRIDGE_CAPABILITY_COMMAND) return { success: true, protocol: 1, meshId: MESH, nonce: payload.nonce,
        rolloutId: 'prepare-auth-rollout', daemonId: owner, commit: 'b'.repeat(40), version: '1.0.82-bridge' }
      expect(command).toBe(BRIDGE_DELIVERY_COMMAND)
      const e = payload.envelope
      expect(e).toMatchObject(prepared)
      return { success: true, taskId: e.taskId, attemptId: e.attemptId, deliveryReceipt: { protocol: 1, digest: bridgeDigest(e),
        deliveryId: e.deliveryId, ownerDaemonId: e.ownerDaemonId, senderDaemonId: e.senderDaemonId,
        taskId: e.taskId, attemptId: e.attemptId, generation: e.generation, sessionId: e.sessionId } }
    })
    const ctx = context(dispatch)
    ctx.deps.instanceManager.getInstance = () => ({ getState: () => ({ settings: { meshNodeFor: MESH, meshNodeId: NODE,
      meshActiveTaskId: 'remote-b', meshActiveAttemptId: 'remote-attempt-b', meshActiveAttemptGeneration: 1,
      meshCoordinatorDaemonId: 'daemon_mach_remote_b' } }) })
    const args = { bind: r.bind, deliveryId: prepared.deliveryId, reportedAtMs: prepared.reportedAtMs, prepared, report }
    const accepted = await workerReportHandlers.worker_report_completion(ctx, args)
    expect(accepted).toMatchObject({ success: true, taskId: prepared.taskId, attemptId: prepared.attemptId })
    expect(await workerReportHandlers.worker_report_completion(ctx, args)).toEqual(accepted)
    expect(dispatch).toHaveBeenCalledTimes(2)
    // A same-id saved envelope must not substitute its different attempt on retry.
    r.store.db.prepare("UPDATE worker_bridge_delivery SET envelope_json=json_set(envelope_json,'$.attemptId','wrong-saved-attempt') WHERE side='member'").run()
    dispatch.mockClear()
    expect(await workerReportHandlers.worker_report_completion(ctx, args)).toMatchObject({ success: false, error: 'worker_delivery_identity_conflict' })
    expect(dispatch).not.toHaveBeenCalled()
  })
})

describe('remote worker_bridge_prepare refusal forwarding', () => {
  const MEMBER_DAEMON = 'daemon_mach_prepare_remote_member'
  const COMMIT = 'b'.repeat(40)
  const VERSION = '1.0.82-bridge'

  function remoteRig(opts: {
    policyOwnerDaemonId?: string
    policyRoster?: Array<{ nodeId: string; daemonId: string }>
    stampOverrides?: Record<string, unknown>
    injectedAt?: number
  } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'worker-prepare-remote-'))
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
    const owner = new MeshRuntimeStore(join(dir, 'owner.db'))
    const member = new MeshRuntimeStore(join(dir, 'member.db'))
    cleanup.push(() => owner.close(), () => member.close())
    let current = owner
    vi.spyOn(MeshRuntimeStore, 'getInstance').mockImplementation(() => current)
    vi.spyOn(buildInfo, 'getDaemonBuildInfo').mockReturnValue({ commit: COMMIT, version: VERSION } as any)

    const publisher = fakePublisher()
    const ledger = createMeshRuntimeTurnLedger({ selfDaemonId: OWNER_DAEMON, publisher })
    setActiveTurnLedger(ledger)
    __setHandoffNoteSinkForTests(() => {})
    __setWorkerProgressNoticeSinkForTests(() => {})

    const iso = new Date().toISOString()
    owner.insertQueueEntry({
      id: TASK, meshId: MESH, message: 'synthetic remote task', status: 'assigned',
      assignedSessionId: SESSION, assignedNodeId: NODE, createdAt: iso, updatedAt: iso,
    })
    let seq = 0
    const observe = (body: any) => ledger.observe({
      eventId: `remote-prepare-${++seq}`, at: Date.now(), source: 'dispatch', observedBy: OWNER_DAEMON,
      sessionId: SESSION, attemptRef: { attemptId: ATTEMPT, generation: 0 }, ...body,
    })
    observe({ kind: 'dispatch_accepted', scope: 'mesh_direct', meshId: MESH, taskId: TASK, nodeId: NODE, messageId: 'rm', providerType: 'claude-cli' })
    observe({ kind: 'delivered', messageId: 'rm', outcome: 'delivered', via: 'p2p' })
    observe({ kind: 'turn_started', retro: false, source: 'fsm_edge' })
    observe({ kind: 'turn_end', strength: 'genuine', reportExpected: true, source: 'completion_flush_genuine' })

    const policy = {
      meshId: MESH,
      rolloutId: 'prepare-remote-rollout',
      frozen: true,
      builds: [{ commit: COMMIT, version: VERSION }],
      ...(opts.policyOwnerDaemonId ? { ownerDaemonId: opts.policyOwnerDaemonId } : {}),
      ...(opts.policyRoster ? { roster: opts.policyRoster } : {}),
    }
    setBridgePolicy(owner.db, policy)
    setBridgePolicy(member.db, policy)

    current = member
    const bind = mintWorkerSessionBind({ meshId: MESH, sessionId: SESSION, nodeId: NODE }).bind
    const packets: Array<{ target: string; command: string; args: any }> = []
    const ownerCtx: any = {
      deps: {
        statusInstanceId: OWNER_DAEMON,
        statusVersion: VERSION,
        instanceManager: { getInstance: () => undefined },
        dispatchMeshCommand: async (target: string, command: string, args: any) => {
          current = member
          try {
            return await workerBridgeHandlers[command](memberCtx, { ...args, _meshSenderDaemonId: OWNER_DAEMON })
          } finally {
            current = owner
          }
        },
      },
      getMeshForCommand: async () => ({ mesh: { id: MESH, nodes: [{ id: NODE, daemonId: MEMBER_DAEMON }] } }),
    }
    const baseSettings: Record<string, unknown> = {
      meshNodeFor: MESH,
      meshNodeId: NODE,
      meshActiveTaskId: TASK,
      meshActiveAttemptId: ATTEMPT,
      meshActiveAttemptGeneration: 0,
      meshCoordinatorDaemonId: OWNER_DAEMON,
      ...opts.stampOverrides,
    }
    const memberCtx: any = {
      deps: {
        statusInstanceId: MEMBER_DAEMON,
        statusVersion: VERSION,
        instanceManager: {
          getInstance: (id: string) => (id === SESSION ? {
            ...(opts.injectedAt !== undefined ? { meshTaskInjectedAt: opts.injectedAt } : {}),
            getState: () => ({ settings: baseSettings }),
          } : undefined),
        },
        dispatchMeshCommand: async (target: string, command: string, args: any) => {
          packets.push({ target, command, args })
          current = owner
          try {
            const handler = workerBridgeHandlers[command] ?? workerReportHandlers[command]
            return await handler(ownerCtx, { ...args, _meshSenderDaemonId: MEMBER_DAEMON })
          } finally {
            current = member
          }
        },
      },
    }
    const prepare = (args: any) => workerReportHandlers.worker_bridge_prepare(memberCtx, args)
    const ownerBridgeDeliver = async (args: any) => {
      current = owner
      try { return await workerBridgeHandlers[BRIDGE_DELIVERY_COMMAND](ownerCtx, args) }
      finally { current = member }
    }
    const sweepOwnerHolds = (atMs: number) => {
      current = owner
      try { return ledger.sweepExpiredHolds(atMs) }
      finally { current = member }
    }
    const ownerNotifies = () => owner.db.prepare("SELECT payload_json FROM turn_events WHERE kind='notify'").all() as any[]
    const ownerRefusals = () => owner.turnStore().listWorkerEventsForTask(MESH, TASK, WORKER_REPORT_REFUSED_EVENT_KIND)
    return { owner, member, ledger, bind, packets, memberCtx, ownerCtx, prepare, ownerBridgeDeliver, sweepOwnerHolds, ownerNotifies, ownerRefusals }
  }

  it('forwards verified remote prepare refusal to exact owner attempt, opens correction hold, expires to explicit failed with one notice', async () => {
    const r = remoteRig({
      policyOwnerDaemonId: OWNER_DAEMON,
      policyRoster: [{ nodeId: NODE, daemonId: MEMBER_DAEMON }],
    })
    let clock = Date.now() + 200_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const written = clock - 90_000 // after dispatch, outside the 60s prepare window

    expect(await r.prepare({ bind: r.bind, deliveryId: 'remote-quarantined-1', reportedAtMs: written }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })

    const deliveryPacket = r.packets.find((p) => p.command === BRIDGE_DELIVERY_COMMAND)
    expect(deliveryPacket).toBeTruthy()
    expect(deliveryPacket!.target).toBe(OWNER_DAEMON)
    expect(deliveryPacket!.args.envelope).toMatchObject({
      kind: 'refusal', meshId: MESH, taskId: TASK, attemptId: ATTEMPT, generation: 0,
      sessionId: SESSION, nodeId: NODE, ownerDaemonId: OWNER_DAEMON, deliveryId: 'remote-quarantined-1', reportedAtMs: written,
      payload: { fields: ['(root)'], summaryLength: null },
    })
    expect(JSON.stringify(deliveryPacket!.args)).not.toContain(r.bind)
    expect(r.ownerRefusals()).toHaveLength(1)

    const attempt = r.ledger.getAttempt(ATTEMPT)!
    expect(attempt.terminal).toBeNull()
    expect(attempt.data.reportCorrection).toMatchObject({ generation: 0 })
    const until = attempt.data.reportCorrection!.until

    // Replaying the same refused prepare is idempotent: no duplicate refusal row, no deadline extension.
    expect(await r.prepare({ bind: r.bind, deliveryId: 'remote-quarantined-1', reportedAtMs: written }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    expect(r.ownerRefusals()).toHaveLength(1)
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection!.until).toBe(until)
    expect(r.ownerNotifies()).toHaveLength(0)

    clock = until + 1
    expect(r.sweepOwnerHolds(clock).map((x) => x.rule)).toContain('R13c')
    expect(r.ledger.getAttempt(ATTEMPT)!.terminal).toMatchObject({ outcome: 'failed', reason: 'report_correction_expired' })
    expect(r.owner.findQueueEntryById(MESH, TASK)?.status).toBe('failed')
    expect(r.ownerNotifies()).toHaveLength(1)
    r.sweepOwnerHolds(clock + 60_000)
    expect(r.ownerNotifies()).toHaveLength(1)
    await r.ledger.flushPublish()
  })

  it('allows a valid corrected remote report inside the correction window after a refused remote prepare', async () => {
    const r = remoteRig()
    let clock = Date.now() + 200_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const written = clock - 90_000

    expect(await r.prepare({ bind: r.bind, deliveryId: 'remote-refused-before-fix', reportedAtMs: written }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toMatchObject({ generation: 0 })

    // Corrected fresh prepare + completion inside the correction window succeeds normally.
    const prepared: any = await r.prepare({ bind: r.bind, deliveryId: 'remote-corrected-ok', reportedAtMs: clock })
    expect(prepared).toMatchObject({ success: true, protocol: 1 })
    const accepted = await workerReportHandlers.worker_report_completion(r.memberCtx, {
      bind: r.bind, deliveryId: 'remote-corrected-ok', reportedAtMs: clock, prepared: prepared.prepared,
      report: { outcome: 'completed', summary: 'Corrected remote completion.', touchedFiles: [] },
    })
    expect(accepted).toMatchObject({ success: true, taskId: TASK, attemptId: ATTEMPT })
    expect(r.ledger.getAttempt(ATTEMPT)!.terminal).toMatchObject({ outcome: 'completed', strength: 'tool_report' })
    await r.ledger.flushPublish()
  })

  it('refuses unverified credentials, incomplete stamps, mismatched policy owner/roster, and postdated remote stamps without forwarding', async () => {
    const r = remoteRig({
      policyOwnerDaemonId: OWNER_DAEMON,
      policyRoster: [{ nodeId: NODE, daemonId: MEMBER_DAEMON }],
    })
    const stale = Date.now() - 90_000
    const foreign = mintWorkerSessionBind({ meshId: MESH, sessionId: 'unrelated_remote_session', nodeId: NODE }).bind
    for (const args of [
      { deliveryId: 'remote-no-cred', reportedAtMs: stale },
      { bind: `${r.bind}tampered`, deliveryId: 'remote-forged-bind', reportedAtMs: stale },
      { bind: foreign, deliveryId: 'remote-foreign-bind', reportedAtMs: stale },
      { bind: r.bind, deliveryId: 'remote-too-old', reportedAtMs: Date.now() - 3 * 60 * 60 * 1000 },
    ]) {
      expect(await r.prepare(args)).toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    }
    expect(r.packets).toHaveLength(0)
    expect(r.ownerRefusals()).toHaveLength(0)

    // Incomplete stamp (no attemptId) must not forward.
    const noAttempt = remoteRig({ stampOverrides: { meshActiveAttemptId: undefined } })
    expect(await noAttempt.prepare({ bind: noAttempt.bind, deliveryId: 'remote-no-attempt', reportedAtMs: stale }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    expect(noAttempt.packets).toHaveLength(0)

    // Stamp whose owner disagrees with pinned bridge policy ownerDaemonId must not forward.
    const wrongOwner = remoteRig({ policyOwnerDaemonId: 'daemon_mach_other_owner' })
    expect(await wrongOwner.prepare({ bind: wrongOwner.bind, deliveryId: 'remote-wrong-owner', reportedAtMs: stale }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    expect(wrongOwner.packets).toHaveLength(0)

    // Remote task rollover (meshTaskInjectedAt > reportedAtMs): refused and never forwarded against the newer task.
    const now = Date.now()
    const rolled = remoteRig({ injectedAt: now })
    expect(await rolled.prepare({ bind: rolled.bind, deliveryId: 'remote-rollover-1', reportedAtMs: now - 10_000 }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    expect(rolled.packets).toHaveLength(0)
    expect(rolled.ownerRefusals()).toHaveLength(0)
    expect(rolled.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toBeUndefined()

    // Even without local injectedAt, a report written BEFORE the owner attempt was accepted is definitively refused as stale_report without quarantining member delivery.
    const preDispatch = remoteRig()
    expect(await preDispatch.prepare({ bind: preDispatch.bind, deliveryId: 'remote-pre-dispatch', reportedAtMs: Date.now() - 90_000 }))
      .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    expect(preDispatch.ownerRefusals()).toHaveLength(0)
    expect(preDispatch.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toBeUndefined()
    const quarantinedRows = preDispatch.member.db.prepare("SELECT * FROM worker_bridge_delivery WHERE state='quarantined'").all()
    expect(quarantinedRows).toEqual([])
    await r.ledger.flushPublish()
  })

  it('never substitutes nowMs or forwards a refusal for missing, malformed, or future-skewed reportedAtMs on an assigned remote session', async () => {
    const r = remoteRig({
      policyOwnerDaemonId: OWNER_DAEMON,
      policyRoster: [{ nodeId: NODE, daemonId: MEMBER_DAEMON }],
    })
    const clock = Date.now() + 200_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    for (const [idx, reportedAtMs] of [
      [1, undefined],
      [2, null],
      [3, 'not-a-number'],
      [4, 1.5],
      [5, clock - 90_000.5],
      [6, 0],
      [7, -1_000],
      [8, clock + 600_000],
    ] as const) {
      expect(await r.prepare({ bind: r.bind, deliveryId: `remote-bad-time-${idx}`, reportedAtMs }))
        .toMatchObject({ success: false, error: 'worker_protocol_provenance_required' })
    }
    expect(r.packets).toHaveLength(0)
    expect(r.ownerRefusals()).toHaveLength(0)
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toBeUndefined()
    await r.ledger.flushPublish()
  })

  it('preserves replay after a transient owner attempt lookup failure instead of caching stale_report', async () => {
    const r = remoteRig({
      policyOwnerDaemonId: OWNER_DAEMON,
      policyRoster: [{ nodeId: NODE, daemonId: MEMBER_DAEMON }],
    })
    const clock = Date.now() + 200_000
    vi.spyOn(Date, 'now').mockImplementation(() => clock)
    const written = clock - 90_000
    const envelope = {
      protocol: 1,
      kind: 'refusal' as const,
      ownerDaemonId: OWNER_DAEMON,
      senderDaemonId: MEMBER_DAEMON,
      senderCommit: COMMIT,
      senderVersion: VERSION,
      meshId: MESH,
      nodeId: NODE,
      taskId: TASK,
      sessionId: SESSION,
      attemptId: ATTEMPT,
      generation: 0,
      deliveryId: 'remote-transient-lookup-1',
      reportedAtMs: written,
      payload: { fields: ['(root)'], summaryLength: null },
    }
    // Fail only the refusal-recording lookup inside recordRefusedWorkerReportForIdentity
    // (after resolveForwardedWorkerIdentity succeeds on its own getAttempt call).
    const turns = r.owner.turnStore()
    const origGetAttempt = turns.getAttempt.bind(turns)
    let calls = 0
    vi.spyOn(turns, 'getAttempt').mockImplementation((id: string) => {
      calls += 1
      if (calls === 2) throw new Error('SQLITE_BUSY: synthetic transient lookup failure')
      return origGetAttempt(id)
    })

    // First delivery hits transient lookup error -> must return storage_failed and NOT commit a stale_report receipt.
    const first: any = await r.ownerBridgeDeliver({
      meshId: MESH, envelope, _meshSenderDaemonId: MEMBER_DAEMON,
    })
    expect(first).toMatchObject({ success: false, error: 'storage_failed' })
    expect(first.deliveryReceipt).toBeUndefined()
    expect(r.owner.db.prepare("SELECT * FROM worker_bridge_delivery WHERE side='owner'").all()).toEqual([])
    expect(r.ownerRefusals()).toHaveLength(0)
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toBeUndefined()

    // Same-envelope replay once the transient error clears must record the refusal and open the correction hold.
    const replay: any = await r.ownerBridgeDeliver({
      meshId: MESH, envelope, _meshSenderDaemonId: MEMBER_DAEMON,
    })
    expect(replay).toMatchObject({
      success: false,
      error: 'invalid_report',
      receipt: { taskId: TASK, attemptId: ATTEMPT, generation: 0, deliveryId: envelope.deliveryId, recorded: true },
      deliveryReceipt: { protocol: 1, deliveryId: envelope.deliveryId, taskId: TASK, attemptId: ATTEMPT, generation: 0 },
    })
    expect(r.ownerRefusals()).toHaveLength(1)
    expect(r.ledger.getAttempt(ATTEMPT)!.data.reportCorrection).toMatchObject({ generation: 0 })
    await r.ledger.flushPublish()
  })
})
