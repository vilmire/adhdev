import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { MeshOverviewDetailModal } from '../../src/components/MeshGraph/MeshOverviewDetails';
import { getMeshGraphTheme } from '../../src/components/MeshGraph/meshGraphTheme'

const h = React.createElement
const meshTheme = getMeshGraphTheme('dark')

function renderDetailModal(onClose: () => void = () => {}): string {
    return renderToStaticMarkup(
        h(MeshOverviewDetailModal, {
            meshTheme,
            detail: {
                kind: 'mission' as const,
                mission: {
                    id: 'mission-1',
                    title: 'RC32 hardening',
                    status: 'active',
                    createdAt: '2026-07-30T00:00:00.000Z',
                    updatedAt: '2026-07-30T01:00:00.000Z',
                    tasks: { total: 3, completed: 1, assigned: 1, pending: 1, failed: 0, blocked: 0, cancelled: 0 },
                } as any,
            },
            onClose,
            daemonId: null,
            meshId: null,
            sendDaemonCommand: null,
            resolveNodeLabel: (nodeId: string | undefined | null) => nodeId ?? 'unknown',
        }),
    )
}

// RC32: the mesh overview DetailModal is a viewport-fit=cover fullscreen
// (100dvh) modal in the iOS installed PWA. Its sticky header previously had no
// safe-area-top padding and a 32px close button, so the ✕ rendered inside the
// system status bar and was untappable (see the RC32 evidence screenshot).
describe('MeshOverviewDetailModal safe-area close path (RC32)', () => {
    it('renders as a modal dialog with a dvh fullscreen mobile shell', () => {
        const html = renderDetailModal()

        expect(html).toContain('role="dialog"')
        expect(html).toContain('aria-modal="true"')
        expect(html).toContain('h-[100dvh]')
        expect(html).toContain('z-[var(--z-modal)]')
    })

    it('pads the sticky header below the iOS safe-area top inset', () => {
        const html = renderDetailModal()

        expect(html).toContain('pt-[calc(12px+env(safe-area-inset-top,0px))]')
    })

    it('gives the close button a >=44px tap target while preserving the 32px visual scale', () => {
        const html = renderDetailModal()

        // Outer button owns the 44px hit area; inner span owns the 32px chrome.
        expect(html).toContain('aria-label="Close detail"')
        expect(html).toContain('h-11 w-11')
        expect(html).toContain('h-8 w-8')
        // The negative margin keeps the header layout footprint unchanged.
        expect(html).toContain('-m-1.5')
    })

    it('keeps the backdrop click close path on the overlay', () => {
        const html = renderDetailModal()

        // The overlay carries the dialog role and closes on backdrop click; the
        // shell stops propagation. Rendered markup keeps both hooks.
        expect(html).toContain('fixed inset-0')
    })
})

// Task-detail completion info (docs/design/2026-09-02-blueprint-followups.md
// §1): difficulty/completing-provider render straight from the queue row;
// finalSummary is a P2P fetch-on-open, so with no command seam the panel
// falls back to the "unavailable" label rather than hanging or crashing.
describe('MeshOverviewDetailModal — queue kind completion info', () => {
    function renderQueueDetail(task: Record<string, unknown>): string {
        return renderToStaticMarkup(
            h(MeshOverviewDetailModal, {
                meshTheme,
                detail: {
                    kind: 'queue' as const,
                    task: {
                        id: 'task-1234abcd',
                        meshId: 'mesh-1',
                        message: 'Fix the flaky retry test',
                        createdAt: '2026-09-02T00:00:00.000Z',
                        updatedAt: '2026-09-02T01:00:00.000Z',
                        ...task,
                    } as any,
                },
                onClose: () => {},
                daemonId: null,
                meshId: null,
                sendDaemonCommand: null,
                resolveNodeLabel: (nodeId: string | undefined | null) => nodeId ?? 'unknown',
            }),
        )
    }

    it('renders difficulty and the completing provider from the queue row', () => {
        const html = renderQueueDetail({ status: 'completed', difficulty: 'difficult', assignedProviderType: 'claude-cli' })
        expect(html).toContain('Difficult')
        expect(html).toContain('claude-cli')
    })

    it('falls back to "unavailable" for a terminal task with no command seam to fetch finalSummary', () => {
        const html = renderQueueDetail({ status: 'completed' })
        expect(html).toContain('Final summary')
        expect(html).toContain('Final summary unavailable')
    })

    it('does not show the final-summary block for a non-terminal task', () => {
        const html = renderQueueDetail({ status: 'assigned' })
        expect(html).not.toContain('Final summary')
    })

    it('surfaces managed stage blockedReason and bounded blockedDetail immediately on the queue detail view', () => {
        const html = renderQueueDetail({
            status: 'blocked',
            stageState: {
                phase: 'done',
                round: 1,
                released: true,
                blockedReason: 'revision_dispatch_failed',
                blockedDetail: 'review_source_generated_checkout: pinned source checkout or submodule HEAD changed before revision dispatch.',
            },
        })
        expect(html).toContain('data-testid="queue-detail-stage-blocked"')
        expect(html).toContain('Revision could not be dispatched')
        expect(html).toContain('review_source_generated_checkout')
    })
})
