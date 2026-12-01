import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createMesh, getMesh } from '../../src/config/mesh-config.js'
// Load the router first so the med handler modules resolve in their real order.
import '../../src/commands/router.js'
import { meshPolicyHandlers, meshPolicySpecs } from '../../src/commands/med-family/mesh-policy.js'
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js'
import {
  consumeMeshPolicyDecision, meshPolicyDecisionQuestion, meshPolicyOwnerRefusal, planMeshPolicyChange,
  MESH_POLICY_APPROVAL_MAX_AGE_MS,
} from '../../src/mesh/mesh-policy-change.js'
import { DEFAULT_MESH_MAX_NODES, MESH_MAX_NODES_MAX } from '../../src/repo-mesh-types.js'

const NOW = Date.parse('2026-12-02T10:00:00Z')
const changes = [{ key: 'maxNodes', from: 33, to: 40, reset: false }]

function decision(patch: Record<string, unknown> = {}, answer: Record<string, unknown> = {}) {
  return {
    id: 'd1', kind: 'decision', state: 'answered',
    decision: {
      question: meshPolicyDecisionQuestion(changes),
      options: [{ id: 'a', label: 'Apply policy change' }, { id: 'b', label: 'Decline' }],
      answer: { optionId: 'a', by: 'owner', via: 'dashboard', at: '2026-12-02T09:00:00Z', ...answer },
    },
    ...patch,
  }
}
const fakeStore = (item: unknown, updateItem = vi.fn()) => ({ missionItems: () => ({ getItem: () => item, updateItem }) }) as unknown as MeshRuntimeStore

describe('planMeshPolicyChange — allow-list and bounds', () => {
  it('computes an effective before/after diff and keeps null as a reset', () => {
    const plan: any = planMeshPolicyChange({ maxNodes: 33 }, { maxNodes: 40, maxParallelTasks: null })
    expect(plan.ok).toBe(true)
    expect(plan.patch).toEqual({ maxNodes: 40, maxParallelTasks: null })
    expect(plan.changes).toEqual([
      { key: 'maxNodes', from: 33, to: 40, reset: false },
      { key: 'maxParallelTasks', from: 64, to: 64, reset: true },
    ])
    expect((planMeshPolicyChange({ maxNodes: 33 }, { maxNodes: null }) as any).changes[0]).toMatchObject({ from: 33, to: DEFAULT_MESH_MAX_NODES, reset: true })
  })

  it('rejects every key that is not on the allow-list, naming the allowed ones', () => {
    for (const key of ['meshHost', 'coordinator', 'name', 'delegatedWorkerDangerousModeAllow', 'allowSendKeysDestructive', 'requireApprovalForPush', 'slots']) {
      const plan: any = planMeshPolicyChange({}, { maxNodes: 40, [key]: true })
      expect(plan).toMatchObject({ ok: false, code: 'mesh_policy_key_not_allowed' })
      expect(plan.error).toContain('maxNodes, maxParallelTasks')
    }
  })

  it('rejects out-of-range, fractional and non-numeric values instead of clamping them', () => {
    for (const bad of [0, -1, MESH_MAX_NODES_MAX + 1, 12.5, '40', true, []]) {
      expect(planMeshPolicyChange({}, { maxNodes: bad })).toMatchObject({ ok: false, code: 'mesh_policy_out_of_bounds' })
    }
    expect(planMeshPolicyChange({}, { maxNodes: MESH_MAX_NODES_MAX })).toMatchObject({ ok: true })
    expect(planMeshPolicyChange({}, {})).toMatchObject({ ok: false })
    expect(planMeshPolicyChange({}, null)).toMatchObject({ ok: false })
  })
})

describe('meshPolicyOwnerRefusal — the owner gate', () => {
  it('accepts exactly an owner answer "Apply policy change" for this change', () => {
    expect(meshPolicyOwnerRefusal(fakeStore(decision()), 'm', changes, 'd1', NOW)).toBeNull()
    // The owner's assistant counts only with a daemon-stamped owner ingress.
    expect(meshPolicyOwnerRefusal(fakeStore(decision({}, { via: 'assistant', ingress: 'assistant_local' })), 'm', changes, 'd1', NOW)).toBeNull()
  })

  it('refuses everything else', () => {
    const refuse = (item: unknown, ch = changes) => meshPolicyOwnerRefusal(fakeStore(item), 'm', ch, 'd1', NOW)
    expect(refuse(null)).toMatch(/not a decision item/)
    expect(refuse(decision({ state: 'open' }))).toMatch(/not been answered/)
    expect(refuse(decision({}, { by: 'auto_recommended', via: 'auto' }))).toMatch(/not by the owner/)
    expect(refuse(decision({}, { by: 'standing_policy', via: 'auto' }))).toMatch(/not by the owner/)
    expect(refuse(decision({}, { via: 'assistant' }))).toMatch(/not by the owner/)
    expect(refuse(decision({}, { optionId: 'b' }))).toMatch(/not answered with/)
    expect(refuse(decision({}, { optionId: undefined, text: 'Apply policy change' }))).toMatch(/not answered with/)
    expect(refuse(decision(), [{ key: 'maxNodes', from: 33, to: 64, reset: false }])).toMatch(/different change/)
    expect(refuse(decision(), [{ key: 'maxNodes', from: 32, to: 40, reset: false }])).toMatch(/different change/)
    expect(meshPolicyOwnerRefusal(fakeStore(decision()), 'm', changes, 'd1', NOW + MESH_POLICY_APPROVAL_MAX_AGE_MS + 1_000_000)).toMatch(/24h/)
    const dup = decision(); dup.decision.options.push({ id: 'c', label: 'Apply policy change' })
    expect(refuse(dup)).toMatch(/not answered with/)
    // a consumed approval is never accepted again (replay)
    expect(refuse(decision({ dedupeKey: 'mesh_policy_applied:d1' }))).toMatch(/already used/)
  })

  it('consume re-keys the item so it cannot be found by dedupe again', () => {
    const updateItem = vi.fn()
    consumeMeshPolicyDecision(fakeStore(null, updateItem), 'm', 'd1')
    expect(updateItem).toHaveBeenCalledWith('m', 'd1', { dedupeKey: 'mesh_policy_applied:d1' })
  })
})

describe('mesh_policy daemon command', () => {
  let configDir: string
  let previous: string | undefined
  beforeEach(() => {
    previous = process.env.ADHDEV_CONFIG_DIR
    configDir = mkdtempSync(join(tmpdir(), 'mesh-policy-tool-'))
    process.env.ADHDEV_CONFIG_DIR = configDir
  })
  afterEach(() => {
    vi.restoreAllMocks()
    if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR
    else process.env.ADHDEV_CONFIG_DIR = previous
    rmSync(configDir, { recursive: true, force: true })
  })
  const ctx = () => ({ inlineMeshCache: new Map(), invalidateAggregateMeshStatus: vi.fn() }) as any
  const run = (args: any, c = ctx()) => meshPolicyHandlers.mesh_policy(c, args) as Promise<any>
  function stubStore(item: unknown) {
    const updateItem = vi.fn()
    vi.spyOn(MeshRuntimeStore, 'getInstance').mockReturnValue(fakeStore(item, updateItem))
    return updateItem
  }
  function mesh() { return createMesh({ name: 'P', repoIdentity: 'github.com/acme/p', policy: { maxNodes: 33 } as any }) }

  it('is registered for the coordinator MCP and standalone only, never a mesh peer', () => {
    const spec = meshPolicySpecs.find(s => s.name === 'mesh_policy')!
    expect(spec.sources).toEqual(['ipc', 'standalone'])
  })

  it('get returns the effective value, default and bounds for the allow-list only', async () => {
    const m = mesh()
    const res = await run({ meshId: m.id, action: 'get' })
    expect(res).toMatchObject({ success: true, allowedKeys: ['maxNodes', 'maxParallelTasks'] })
    expect(res.policy.find((p: any) => p.key === 'maxNodes')).toMatchObject({ effective: 33, isOverride: true, default: DEFAULT_MESH_MAX_NODES, min: 1, max: MESH_MAX_NODES_MAX })
    expect(res.policy.map((p: any) => p.key)).toEqual(['maxNodes', 'maxParallelTasks'])
  })

  it('set defaults to a dry run: proposed diff + owner decision template, nothing written', async () => {
    const m = mesh()
    const res = await run({ meshId: m.id, action: 'set', policy: { maxNodes: 40 } })
    expect(res).toMatchObject({ success: true, result: 'proposed', dryRun: true, applied: false, changes: [{ key: 'maxNodes', from: 33, to: 40 }] })
    expect(res.ownerDecision).toMatchObject({ kind: 'decision', question: 'Apply mesh policy change: maxNodes 33 -> 40?', allow_free_text: false })
    expect(res.ownerDecision.options.map((o: any) => o.label)).toEqual(['Apply policy change', 'Decline'])
    expect((getMesh(m.id)!.policy as any).maxNodes).toBe(33)
  })

  it('set with dry_run:false but no owner decision is refused and writes nothing', async () => {
    const m = mesh()
    const res = await run({ meshId: m.id, action: 'set', policy: { maxNodes: 40 }, dry_run: false })
    expect(res).toMatchObject({ success: false, code: 'mesh_policy_owner_authorization_required', applied: false })
    expect((getMesh(m.id)!.policy as any).maxNodes).toBe(33)
  })

  it('set refuses an agent-answered / unanswered / mismatched decision', async () => {
    const m = mesh()
    for (const item of [decision({}, { by: 'auto_recommended', via: 'auto' }), decision({ state: 'open' }), decision({}, { optionId: 'b' })]) {
      stubStore(item)
      const res = await run({ meshId: m.id, action: 'set', policy: { maxNodes: 40 }, dry_run: false, owner_decision_id: 'd1' })
      expect(res).toMatchObject({ success: false, code: 'mesh_policy_owner_authorization_required', applied: false })
    }
    expect((getMesh(m.id)!.policy as any).maxNodes).toBe(33)
  })

  it('set applies with an owner-approved decision, consumes it, and refreshes the caches', async () => {
    const m = mesh()
    const updateItem = stubStore(decision({ id: 'd1' }, { at: new Date().toISOString() }))
    const c = ctx()
    const res = await run({ meshId: m.id, action: 'set', policy: { maxNodes: 40 }, dry_run: false, owner_decision_id: 'd1' }, c)
    expect(res).toMatchObject({ success: true, result: 'applied', applied: true })
    expect((getMesh(m.id)!.policy as any).maxNodes).toBe(40)
    expect(res.policy.find((p: any) => p.key === 'maxNodes').effective).toBe(40)
    expect(updateItem).toHaveBeenCalledWith(m.id, 'd1', { dedupeKey: 'mesh_policy_applied:d1' })
    expect(c.invalidateAggregateMeshStatus).toHaveBeenCalledWith(m.id)
    expect(c.inlineMeshCache.get(m.id)).toBeTruthy()
  })

  it('null resets to the default once approved; a no-op change is reported unchanged without a decision', async () => {
    const m = mesh()
    stubStore(decision({}, { at: new Date().toISOString() }))
    const noop = await run({ meshId: m.id, action: 'set', policy: { maxNodes: 33 }, dry_run: false })
    expect(noop).toMatchObject({ success: true, result: 'unchanged', applied: false })
    const q = meshPolicyDecisionQuestion([{ key: 'maxNodes', from: 33, to: DEFAULT_MESH_MAX_NODES, reset: true }])
    stubStore({ ...decision(), decision: { ...decision().decision, question: q, answer: { ...decision().decision.answer, at: new Date().toISOString() } } })
    const res = await run({ meshId: m.id, action: 'set', policy: { maxNodes: null }, dry_run: false, owner_decision_id: 'd1' })
    expect(res).toMatchObject({ success: true, result: 'applied' })
    expect((getMesh(m.id)!.policy as any).maxNodes).toBeUndefined()
  })

  it('rejects non-allow-listed keys and out-of-bounds values before any gate', async () => {
    const m = mesh()
    expect(await run({ meshId: m.id, action: 'set', policy: { meshHost: { hostDaemonId: 'x' } } })).toMatchObject({ success: false, code: 'mesh_policy_key_not_allowed' })
    expect(await run({ meshId: m.id, action: 'set', policy: { maxNodes: 9999 } })).toMatchObject({ success: false, code: 'mesh_policy_out_of_bounds' })
    expect(await run({ meshId: 'nope', action: 'get' })).toMatchObject({ success: false })
    expect(await run({ meshId: m.id, action: 'bogus' })).toMatchObject({ success: false, code: 'mesh_policy_invalid' })
  })
})
