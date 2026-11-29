import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
    WORKER_PROTOCOL_FOOTER_MARKER,
    appendWorkerProtocolFooter,
    hasWorkerProtocolFooter,
    renderCoordinatorWorkerSection,
    renderWorkerProtocolFooter,
    stripWorkerProtocolFooter,
} from '../src/worker-protocol'
import type { MissionBrief } from '../src/mission-brief'

/**
 * Wiring-unification Phase H2: `renderWorkerProtocolFooter` gained an optional
 * `missionBrief` input, rendered ABOVE the marker line. These tests pin that
 * the marker-based idempotency/strip contract (pre-existing, covered in
 * `vocabularies.test.ts`) is unchanged by the addition, and cover the new
 * brief-rendering behavior itself.
 */

const BRIEF: MissionBrief = { goal: 'Ship the thing', constraints: ['no npm install'] }

describe('renderWorkerProtocolFooter — missionBrief (H2)', () => {
    it('omits any brief block when missionBrief is not provided (unchanged default behavior)', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(footer.startsWith(WORKER_PROTOCOL_FOOTER_MARKER)).toBe(true)
        expect(footer).not.toContain('Mission goal:')
    })

    it('renders the brief block strictly above the marker line', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1', missionBrief: BRIEF })
        const briefIdx = footer.indexOf('Mission goal: Ship the thing')
        const markerIdx = footer.indexOf(WORKER_PROTOCOL_FOOTER_MARKER)
        expect(briefIdx).toBeGreaterThanOrEqual(0)
        expect(markerIdx).toBeGreaterThan(briefIdx)
        expect(footer).toContain('- no npm install')
    })

    it('hasWorkerProtocolFooter is unaffected by a brief block (marker presence alone decides it)', () => {
        const withBrief = renderWorkerProtocolFooter({ taskId: 't1', missionBrief: BRIEF })
        const withoutBrief = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(hasWorkerProtocolFooter(withBrief)).toBe(true)
        expect(hasWorkerProtocolFooter(withoutBrief)).toBe(true)
        // hasWorkerProtocolFooter is a substring test on the marker alone — a
        // string that HAS a brief block prepended but no marker must still read
        // as footer-less, proving detection never keys off the brief's presence.
        expect(hasWorkerProtocolFooter('Mission goal: g\n\nno marker here')).toBe(false)
    })

    it('appendWorkerProtocolFooter with a brief is idempotent (second append is a no-op) because idempotency still keys off the marker', () => {
        const once = appendWorkerProtocolFooter('Do the thing.', { taskId: 't1', missionBrief: BRIEF })
        expect(hasWorkerProtocolFooter(once)).toBe(true)
        expect(once).toContain('Mission goal: Ship the thing')
        const twice = appendWorkerProtocolFooter(once, { taskId: 't1', missionBrief: BRIEF })
        expect(twice).toBe(once)
    })

    it('stripWorkerProtocolFooter cuts at the marker: a brief block, sitting ABOVE it, is treated as authored content and survives the strip', () => {
        // This is the deliberate placement decision (see module doc): the brief is
        // from the coordinator's point of view, like the task message itself — not
        // part of the protocol contract the marker demarcates. So stripping an
        // appended footer-with-brief does NOT recover the pre-brief authored text;
        // it recovers "authored text + brief", which is correct because the brief
        // was rendered as content above the marker, not inside the protocol block.
        const authored = 'Do the thing.'
        const withFooter = appendWorkerProtocolFooter(authored, { taskId: 't1', missionBrief: BRIEF })
        const stripped = stripWorkerProtocolFooter(withFooter)
        expect(stripped.startsWith(authored)).toBe(true)
        expect(stripped).toContain('Mission goal: Ship the thing')
        expect(stripped).not.toContain(WORKER_PROTOCOL_FOOTER_MARKER)
    })

    it('stripWorkerProtocolFooter with no brief still recovers exactly the authored text (pre-existing contract, unchanged)', () => {
        const authored = 'Do the thing.'
        const withFooter = appendWorkerProtocolFooter(authored, { taskId: 't1' })
        expect(stripWorkerProtocolFooter(withFooter)).toBe(authored)
    })
})

describe('renderCoordinatorWorkerSection — owned_paths mention (H1 integration)', () => {
    it('mentions owned_paths enforcement at claim time and touched_files comparison', () => {
        const section = renderCoordinatorWorkerSection()
        expect(section).toMatch(/owned_paths/)
        expect(section).toMatch(/claim time/)
        expect(section).toMatch(/touched_files/)
    })
})

/**
 * MCP-usage-audit items 1 and 2: the footer must state (a) that git_status/
 * git_log/git_diff need the absolute `workspace` path, (b) what to do on a
 * report_completion refusal, (c) the touched_files rule — and must validate
 * `difficulty` against the canonical set rather than rendering an internal
 * caller's bad value verbatim.
 */
describe('renderWorkerProtocolFooter — MCP usage audit (workspace/refusal/touched_files/difficulty)', () => {
    it('tells the worker git_status/git_log/git_diff need the absolute workspace path', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(footer).toMatch(/`git_status`.*`git_diff`.*`git_log`.*absolute path.*`workspace`/)
    })

    it('tells the worker what to do when report_completion is refused', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(footer).toMatch(/refused/)
        expect(footer).toContain('`validationErrors`')
        expect(footer).toContain('`hint`')
        expect(footer).toMatch(/refusal records nothing/)
    })

    it('asks the worker to register findings as artifacts and cite them in report_completion (tool footer only)', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(footer).toContain('`artifact_register`')
        expect(footer).toContain('`artifact_ids`')
        expect(footer).toMatch(/inherits them/)
        // The no-worker-MCP footer does not send the worker looking for tools it cannot call.
        expect(renderWorkerProtocolFooter({ taskId: 't1', workerMcp: false })).not.toContain('artifact_register')
    })

    it('states the touched_files rule: required on completed+code-changing, [] means nothing changed, not needed on blocked/failed', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(footer).toMatch(/`touched_files`/)
        expect(footer).toMatch(/completed/)
        expect(footer).toMatch(/\[\]/)
        expect(footer).toMatch(/omitting the field is what gets refused/)
        expect(footer).toMatch(/`blocked`\/`failed` never need it/)
        expect(footer).toMatch(/read-only task should omit it or send `\[\]`/)
    })

    it('renders a valid difficulty verbatim', () => {
        for (const difficulty of ['easy', 'medium', 'difficult', 'freeform']) {
            const footer = renderWorkerProtocolFooter({ taskId: 't1', difficulty })
            expect(footer).toContain(`difficulty ${difficulty}`)
        }
    })

    describe('with an invalid difficulty value', () => {
        let warnSpy: ReturnType<typeof vi.spyOn>

        beforeEach(() => {
            warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
        })

        afterEach(() => {
            warnSpy.mockRestore()
        })

        it('omits the difficulty phrase entirely rather than rendering "unknown (<value>)" or the raw value', () => {
            const footer = renderWorkerProtocolFooter({ taskId: 't1', difficulty: 'super-hard' })
            expect(footer).not.toContain('super-hard')
            expect(footer).not.toMatch(/unknown/i)
            expect(footer).toContain('You are a delegated worker (task t1).')
        })

        it('logs exactly one WARN naming the task and the bad value', () => {
            renderWorkerProtocolFooter({ taskId: 't42', difficulty: 'super-hard' })
            expect(warnSpy).toHaveBeenCalledTimes(1)
            const [message] = warnSpy.mock.calls[0]
            expect(message).toContain('t42')
            expect(message).toContain('super-hard')
        })

        it('falls back to the unscoped worker line when difficulty is the only scope fact and it is invalid', () => {
            const footer = renderWorkerProtocolFooter({ difficulty: 'super-hard' })
            expect(footer).toContain('You are a delegated worker.')
        })

        it('does not warn for a valid difficulty', () => {
            renderWorkerProtocolFooter({ taskId: 't1', difficulty: 'medium' })
            expect(warnSpy).not.toHaveBeenCalled()
        })
    })
})

/**
 * Audit 2026-10-07: the footer used to promise the worker tools unconditionally,
 * even to a session whose worker MCP was never delivered — a worker then went
 * looking for `report_completion` it could not call.
 */
describe('renderWorkerProtocolFooter — worker MCP availability', () => {
    it('default (availability unknown) keeps the tool variant and names the memo channel', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1' })
        expect(footer).toContain('call `report_completion` exactly once')
        expect(footer).toContain('Memos from the coordinator arrive appended to the response of whichever worker tool you call next')
    })

    it('workerMcp: true is identical to the default', () => {
        expect(renderWorkerProtocolFooter({ taskId: 't1', workerMcp: true })).toBe(renderWorkerProtocolFooter({ taskId: 't1' }))
    })

    it('workerMcp: false drops every tool claim and asks for a plain final summary', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1', taskMode: 'code_change', workerMcp: false })
        expect(footer.startsWith(WORKER_PROTOCOL_FOOTER_MARKER)).toBe(true)
        expect(footer).toContain('You are a delegated worker (task t1, mode code_change).')
        expect(footer).toContain('NO adhdev worker tools')
        expect(footer).toContain('plain final summary')
        expect(footer).not.toContain('call `report_completion`')
        expect(footer).not.toContain('progress_update` at natural checkpoints')
        expect(footer).not.toContain('Memos from the coordinator')
        expect(footer).not.toContain('validationErrors')
        expect(footer).toContain('no `mesh_*`')
    })

    it('workerMcp: false still honours enclosed handoff notes, without the handoff_notes field', () => {
        const footer = renderWorkerProtocolFooter({ taskId: 't1', enclosedHandoffNotes: 2, workerMcp: false })
        expect(footer).toContain('The 2 handoff note(s) above')
        expect(footer).not.toContain('`handoff_notes`')
    })

    it('the no-tools variant keeps the strip/idempotency contract (marker-keyed)', () => {
        const body = appendWorkerProtocolFooter('do the thing', { taskId: 't1', workerMcp: false })
        expect(appendWorkerProtocolFooter(body, { taskId: 't1', workerMcp: false })).toBe(body)
        expect(stripWorkerProtocolFooter(body)).toBe('do the thing')
    })
})

describe('renderWorkerProtocolFooter — light workspace', () => {
    const light = { workspace: '/opt/lw/abc', baseSha: 'a'.repeat(40), ownedPaths: ['src/a.ts', 'src/b/**'] }
    it('renders the light rules in both the tools and no-tools variants and keeps the marker first', () => {
        for (const workerMcp of [undefined, false] as const) {
            const footer = renderWorkerProtocolFooter({ taskId: 't1', light, workerMcp })
            expect(footer.startsWith(WORKER_PROTOCOL_FOOTER_MARKER)).toBe(true)
            expect(footer).toContain('temporary light workspace at `/opt/lw/abc`')
            expect(footer).toContain('do not push')
            expect(footer).toContain('Do not run `npm install`')
            expect(footer).toContain('src/a.ts, src/b/**')
            expect(footer).toContain('testsRun')
        }
    })
    it('adds nothing without the light input', () => {
        expect(renderWorkerProtocolFooter({ taskId: 't1' })).not.toContain('light workspace')
    })
})

describe('footer: commit on the current branch', () => {
    const RULE = 'Commit your change on the branch that is currently checked out'
    it('renders only when asked, in both the tool and the no-tools variants', () => {
        expect(renderWorkerProtocolFooter({ taskId: 't1' })).not.toContain(RULE)
        expect(renderWorkerProtocolFooter({ taskId: 't1', commitOnCurrentBranch: true })).toContain(RULE)
        expect(renderWorkerProtocolFooter({ taskId: 't1', commitOnCurrentBranch: true, workerMcp: false })).toContain(RULE)
        expect(renderWorkerProtocolFooter({ commitOnCurrentBranch: true })).toContain('do not create or switch'.replace('do', 'Do'))
    })
    it('yields to the light-workspace variant', () => {
        const light = { workspace: '/w', baseSha: 'abc', ownedPaths: [] }
        expect(renderWorkerProtocolFooter({ light, commitOnCurrentBranch: true })).not.toContain(RULE)
    })
})

describe('worker footer — literal shell paths rule', () => {
    it('is rendered for tool, no-tool, light and review footers', async () => {
        const { WORKER_SHELL_LITERAL_PATHS_RULE: RULE } = await import('../src/worker-protocol')
        expect(renderWorkerProtocolFooter()).toContain(RULE)
        expect(renderWorkerProtocolFooter({ workerMcp: false })).toContain(RULE)
        expect(renderWorkerProtocolFooter({ light: { workspace: '/w', baseSha: 'abc', ownedPaths: [] } })).toContain(RULE)
        expect(renderWorkerProtocolFooter({ stage: { role: 'review', round: 1, maxRevisions: 2 } })).toContain(RULE)
        expect(RULE).toMatch(/shell variables/)
    })
})

describe('worker footer — no local sub-agents rule', () => {
    it('is rendered for tool, no-tool, light and review footers', async () => {
        const { WORKER_NO_LOCAL_SUBAGENTS_RULE: RULE } = await import('../src/worker-protocol')
        expect(renderWorkerProtocolFooter()).toContain(RULE)
        expect(renderWorkerProtocolFooter({ workerMcp: false })).toContain(RULE)
        expect(renderWorkerProtocolFooter({ light: { workspace: '/w', baseSha: 'abc', ownedPaths: [] } })).toContain(RULE)
        expect(renderWorkerProtocolFooter({ stage: { role: 'review', round: 1, maxRevisions: 2 } })).toContain(RULE)
        expect(RULE).toMatch(/sub-agents/)
    })
})

describe('reviewer footer — where a review report goes', () => {
    it('tells the reviewer to write no files and keep the whole review in report_completion', () => {
        const text = renderWorkerProtocolFooter({ stage: { role: 'review', round: 1, maxRevisions: 2 } })
        expect(text).toMatch(/Do not write any file for the review/)
        expect(text).toMatch(/reviewer_mutated_source/)
        expect(text).toMatch(/`review` field of `report_completion`/)
    })
})

describe('implementer stage footer — completed, not blocked, when the code is committed', () => {
    it('tells the implementer the review starts only after a completed report', () => {
        const text = renderWorkerProtocolFooter({ stage: { role: 'implement', round: 1, maxRevisions: 2 } })
        expect(text).toMatch(/report outcome `completed`/)
        expect(text).toMatch(/never report `blocked` because the review has not run yet/)
    })
})
