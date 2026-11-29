// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { RemoteAssistantOwnerToolsSection } from '../../../src/components/settings/RemoteAssistantOwnerToolsSection'
import { REMOTE_OWNER_TOOLS, parseRemoteOwnerPolicy } from '../../../src/components/settings/remoteAssistantModel'
import en from '../../../src/i18n/locales/en/common.json'
import { ownerTierTools } from '@adhdev/mesh-shared'

const hoisted = vi.hoisted(() => ({ ides: [] as any[] }))
vi.mock('../../../src/context/BaseDaemonContext', () => ({ useBaseDaemons: () => ({ ides: hoisted.ides }) }))

const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
const reply = (on: string[]) => ({ success: true, ownerTools: on })

describe('remoteAssistantModel', () => {
    it('parses wrapped and raw replies in display order, refuses failures', () => {
        expect(parseRemoteOwnerPolicy({ result: reply(['file_transfer', 'assistant_action', 'bogus']) })).toEqual(['assistant_action', 'file_transfer'])
        expect(parseRemoteOwnerPolicy(reply([]))).toEqual([])
        expect(parseRemoteOwnerPolicy({ success: false })).toBeNull()
        expect(parseRemoteOwnerPolicy(null)).toBeNull()
    })
})

describe('locale parity for the remote assistant strings', () => {
    const localesDir = join(__dirname, '../../../src/i18n/locales')
    const shape = (o: any, prefix = ''): string[] => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? shape(v, `${prefix}${k}.`) : [`${prefix}${k}`])).sort()
    it('every owner tool has a label + description and all locales share the English key set', () => {
        const ra = (en as any).settings.remoteAssistant
        for (const tool of REMOTE_OWNER_TOOLS) {
            expect(ra.ownerTools.tools[tool].label, tool).toBeTruthy()
            expect(ra.ownerTools.tools[tool].description, tool).toBeTruthy()
        }
        const base = shape(ra)
        for (const loc of ['ko', 'ja', 'zh-CN', 'es']) {
            const j = JSON.parse(readFileSync(join(localesDir, loc, 'common.json'), 'utf-8'))
            expect(shape(j.settings.remoteAssistant), loc).toEqual(base)
        }
    })
})

describe('RemoteAssistantOwnerToolsSection', () => {
    let container: HTMLDivElement
    let root: Root
    beforeEach(() => { container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container) })
    afterEach(() => { act(() => root.unmount()); container.remove() })
    const q = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`)
    const sw = (tool: string) => q(`remote-owner-tool-${tool}`)!.querySelector<HTMLElement>('[role="switch"]')!
    const MACH = [{ id: 'daemon_a', name: 'MacA', online: true }]
    const mount = async (send: any, props: any = {}) => {
        await act(async () => { root.render(<RemoteAssistantOwnerToolsSection machines={MACH} sendCommand={send} {...props} />); await flush() })
    }

    it('loads the policy; every owner tool is a row, all off by default, with a warning', async () => {
        const send = vi.fn(async () => reply([]))
        await mount(send)
        expect(send).toHaveBeenCalledWith('daemon_a', 'assistant_remote_policy_get', {})
        for (const tool of REMOTE_OWNER_TOOLS) expect(sw(tool).getAttribute('aria-checked'), tool).toBe('false')
        expect(container.textContent).toContain('without asking you first')
    })

    it('toggling sends the whole enabled list and reflects the reply', async () => {
        const send = vi.fn(async (_id: string, cmd: string, p: any) => (cmd === 'assistant_remote_policy_get' ? reply(['decision_answer']) : reply(p.ownerTools)))
        await mount(send)
        expect(sw('decision_answer').getAttribute('aria-checked')).toBe('true')
        await act(async () => { sw('session_control').click(); await flush() })
        expect(send).toHaveBeenCalledWith('daemon_a', 'assistant_remote_policy_set', { ownerTools: ['decision_answer', 'session_control'] })
        expect(sw('session_control').getAttribute('aria-checked')).toBe('true')
        await act(async () => { sw('decision_answer').click(); await flush() })
        expect(send).toHaveBeenLastCalledWith('daemon_a', 'assistant_remote_policy_set', { ownerTools: ['session_control'] })
    })

    it('surfaces a refusal and an old daemon', async () => {
        const send = vi.fn(async (_id: string, cmd: string) => (cmd === 'assistant_remote_policy_get' ? reply([]) : { success: false, error: 'nope' }))
        await mount(send)
        await act(async () => { sw('project_add').click(); await flush() })
        expect(q('remote-owner-tools-error')!.textContent).toContain('nope')
        act(() => root.unmount()); root = createRoot(container)
        await mount(vi.fn(async () => ({ success: false, code: 'UNKNOWN_COMMAND' })))
        expect(q('remote-owner-tools-load-error')).not.toBeNull()
    })

    it('a controlled machineId hides the picker; offline and standalone note render', async () => {
        const send = vi.fn(async () => reply([]))
        await mount(send, { machines: [{ id: 'a', name: 'A', online: true }, { id: 'b', name: 'B', online: false }], machineId: 'a' })
        expect(q('remote-owner-tools-machine')).toBeNull()
        expect(send).toHaveBeenCalledWith('a', 'assistant_remote_policy_get', {})
        act(() => root.unmount()); root = createRoot(container)
        await mount(send, { machines: [{ id: 'b', name: 'B', online: false }], machineId: 'b', standalone: true })
        expect(q('remote-owner-tools-offline')).not.toBeNull()
        expect(q('remote-owner-tools-standalone-note')).not.toBeNull()
    })
})

describe('owner tool list parity', () => {
    it('the dashboard lists exactly the daemon owner-tier tools (mesh-shared tier table)', () => {
        expect([...REMOTE_OWNER_TOOLS].sort()).toEqual([...ownerTierTools()].sort())
    })
})
