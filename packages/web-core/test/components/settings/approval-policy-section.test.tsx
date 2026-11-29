// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { ApprovalPolicySection } from '../../../src/components/settings/ApprovalPolicySection'
import { TransportProvider } from '../../../src/context/TransportContext'
import { APPROVAL_CLASSES } from '@adhdev/mesh-shared'
import { approvalClassMode, approvalClassOffWarns, APPROVAL_POLICY_GROUPS, parseApprovalPolicy } from '../../../src/components/settings/approvalPolicyModel'
import en from '../../../src/i18n/locales/en/common.json'

const hoisted = vi.hoisted(() => ({ ides: [] as any[] }))
vi.mock('../../../src/context/BaseDaemonContext', () => ({ useBaseDaemons: () => ({ ides: hoisted.ides }) }))
void TransportProvider

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const view = (on: string[] = [], configured = true) => ({
    success: true, configured,
    classes: Object.fromEntries(APPROVAL_CLASSES.map((c) => [c, on.includes(c)])),
})

describe('approvalPolicyModel', () => {
    it('groups cover every class exactly once', () => {
        const all = APPROVAL_POLICY_GROUPS.flatMap((g) => [...g.classes])
        expect([...all].sort()).toEqual([...APPROVAL_CLASSES].sort())
    })
    it('modes: secrets_billing never, design_choice/other always asked, the rest toggle; L1 classes warn when off', () => {
        expect(approvalClassMode('secrets_billing')).toBe('never_enable')
        expect(approvalClassMode('design_choice')).toBe('always_ask')
        expect(approvalClassMode('other')).toBe('always_ask')
        expect(approvalClassMode('public_publish')).toBe('toggle')
        expect(approvalClassOffWarns('public_publish')).toBe(true)
        expect(approvalClassOffWarns('worktree_lifecycle')).toBe(false)
    })
    it('parses the wrapped and the raw reply, refuses a failure', () => {
        expect(parseApprovalPolicy({ result: view(['private_push']) })).toMatchObject({ configured: true, classes: { private_push: true, public_publish: false } })
        expect(parseApprovalPolicy(view([], false))).toMatchObject({ configured: false })
        expect(parseApprovalPolicy({ success: false })).toBeNull()
        expect(parseApprovalPolicy(null)).toBeNull()
    })
})

describe('locale parity for the approval policy strings', () => {
    const localesDir = join(__dirname, '../../../src/i18n/locales')
    const shape = (o: any, prefix = ''): string[] => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? shape(v, `${prefix}${k}.`) : [`${prefix}${k}`])).sort()
    it('every shipped locale has exactly the English key set, and a label + description for every class', () => {
        const base = shape((en as any).settings.approvalPolicy)
        for (const c of APPROVAL_CLASSES) {
            expect((en as any).settings.approvalPolicy.classes[c].label).toBeTruthy()
            expect((en as any).settings.approvalPolicy.classes[c].description).toBeTruthy()
        }
        for (const loc of ['ko', 'ja', 'zh-CN', 'es']) {
            const j = JSON.parse(readFileSync(join(localesDir, loc, 'common.json'), 'utf-8'))
            expect(shape(j.settings.approvalPolicy), loc).toEqual(base)
        }
    })
})

describe('ApprovalPolicySection', () => {
    let container: HTMLDivElement
    let root: Root
    beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
    afterEach(() => { act(() => root.unmount()); container.remove() })
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    const MACH = [{ id: 'daemon_a', name: 'MacA', online: true }]
    const mount = async (send: any, machines = MACH) => {
        await act(async () => { root.render(<ApprovalPolicySection machines={machines} sendCommand={send} />); await flush() })
    }

    it('loads the policy and renders a row per class; secrets_billing and judgement classes have no switch', async () => {
        const send = vi.fn(async () => view(['public_publish']))
        await mount(send)
        expect(send).toHaveBeenCalledWith('daemon_a', 'approval_policy_get', {})
        for (const c of APPROVAL_CLASSES) expect(q(`approval-policy-row-${c}`), c).not.toBeNull()
        expect(q('approval-policy-row-public_publish')!.querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('true')
        expect(q('approval-policy-row-private_push')!.querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('false')
        expect(q('approval-policy-row-secrets_billing')!.querySelector('[role="switch"]')).toBeNull()
        expect(q('approval-policy-never-secrets_billing')).not.toBeNull()
        expect(q('approval-policy-row-design_choice')!.querySelector('[role="switch"]')).toBeNull()
        expect(q('approval-policy-ask-other')).not.toBeNull()
        // an L1 class that is off carries the wait warning, an enabled one does not
        expect(q('approval-policy-warn-private_push')).not.toBeNull()
        expect(q('approval-policy-warn-public_publish')).toBeNull()
    })

    it('shows the unconfigured note until a policy exists', async () => {
        await mount(vi.fn(async () => view([], false)))
        expect(q('approval-policy-unconfigured')).not.toBeNull()
    })

    it('a switch sends one class; presets send the preset; the reply replaces the view', async () => {
        const send = vi.fn(async (_id: string, cmd: string, payload: any) => (cmd === 'approval_policy_get' ? view([]) : view(payload.classes ? Object.keys(payload.classes) : ['public_publish', 'private_push'])))
        await mount(send)
        await act(async () => { q('approval-policy-row-worktree_lifecycle')!.querySelector<HTMLElement>('[role="switch"]')!.click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'approval_policy_set', { classes: { worktree_lifecycle: true } })
        expect(q('approval-policy-row-worktree_lifecycle')!.querySelector('[role="switch"]')!.getAttribute('aria-checked')).toBe('true')
        await act(async () => { q('approval-policy-preset-fast')!.click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'approval_policy_set', { preset: 'fast' })
        await act(async () => { q('approval-policy-preset-careful')!.click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'approval_policy_set', { preset: 'careful' })
    })

    it('surfaces a refusal and an older daemon that does not know the command', async () => {
        const refuse = vi.fn(async (_id: string, cmd: string) => (cmd === 'approval_policy_get' ? view([]) : { success: false, error: 'nope' }))
        await mount(refuse)
        await act(async () => { q('approval-policy-preset-fast')!.click(); await flush() })
        expect(q('approval-policy-error')!.textContent).toContain('nope')
        act(() => root.unmount()); root = createRoot(container)
        await mount(vi.fn(async () => ({ success: false, code: 'UNKNOWN_COMMAND' })))
        expect(q('approval-policy-load-error')).not.toBeNull()
    })

    it('a machine picker appears for several machines and an offline machine says so', async () => {
        const send = vi.fn(async () => view([]))
        await mount(send, [{ id: 'a', name: 'A', online: true }, { id: 'b', name: 'B', online: false }])
        expect(q('approval-policy-machine')).not.toBeNull()
        expect(q('approval-policy-choose')).not.toBeNull()
        expect(send).not.toHaveBeenCalled()
        act(() => root.unmount()); root = createRoot(container)
        await mount(send, [{ id: 'b', name: 'B', online: false }])
        expect(q('approval-policy-offline')).not.toBeNull()
        await mount(send, [])
        expect(q('approval-policy-no-machines')).not.toBeNull()
    })
})
