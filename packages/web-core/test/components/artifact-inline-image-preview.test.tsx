// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ChatAttachmentMeta } from '@adhdev/daemon-core'
import { AttachmentBubble } from '../../src/components/attachments/AttachmentBubble'
import { isInlinePreviewableImage, INLINE_IMAGE_MAX_BYTES } from '../../src/components/attachments/ArtifactInlineImagePreview'
import { clearArtifactReadCache, type FetchArtifactCommandFn } from '../../src/hooks/useArtifactRead'

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])

function att(over: Partial<ChatAttachmentMeta> = {}): ChatAttachmentMeta {
    return {
        artifactId: 'art_img0000000000001', kind: 'image', mime: 'image/png', filename: 'shot.png', title: 'Shot',
        sizeBytes: PNG.byteLength, sha256: 'd'.repeat(64), createdAt: 1, updatedAt: 2, ...over,
    } as ChatAttachmentMeta
}

describe('inline image artifact preview', () => {
    let container: HTMLDivElement
    let root: Root | null = null
    let observers: Array<{ cb: (e: any[]) => void; disconnected: boolean }> = []
    let created: string[] = []
    let revoked: string[] = []

    beforeEach(() => {
        clearArtifactReadCache()
        observers = []; created = []; revoked = []
        ;(globalThis as any).IntersectionObserver = class {
            rec: { cb: (e: any[]) => void; disconnected: boolean }
            constructor(cb: any) { this.rec = { cb, disconnected: false }; observers.push(this.rec) }
            observe() {}
            unobserve() {}
            disconnect() { this.rec.disconnected = true }
        }
        vi.spyOn(URL, 'createObjectURL').mockImplementation(() => { const u = `blob:x/${created.length}`; created.push(u); return u })
        vi.spyOn(URL, 'revokeObjectURL').mockImplementation((u: string) => { revoked.push(u) })
        container = document.createElement('div')
        document.body.appendChild(container)
    })
    afterEach(() => {
        if (root) act(() => root?.unmount())
        root = null
        container.remove()
        vi.restoreAllMocks()
    })

    const okFetch = () => vi.fn<FetchArtifactCommandFn>().mockResolvedValue({
        success: true, artifactId: 'art_img0000000000001', sessionId: 's1', kind: 'image', mime: 'image/png',
        filename: 'shot.png', title: 'Shot', sizeBytes: PNG.byteLength, sha256: 'd'.repeat(64),
        registeredSha256: 'd'.repeat(64), sha256Changed: false, encoding: 'base64', content: Buffer.from(PNG).toString('base64'),
    })

    function mount(attachment: ChatAttachmentMeta, fetchArtifact: FetchArtifactCommandFn) {
        root = createRoot(container)
        act(() => { root!.render(<AttachmentBubble attachment={attachment} daemonId="d1" sessionId="s1" fetchArtifact={fetchArtifact} />) })
    }
    const intersect = async () => { await act(async () => { observers[0].cb([{ isIntersecting: true }]) }) }

    it('eligibility: png/jpeg/gif/webp within cap only; svg, oversize, non-image excluded', () => {
        expect(isInlinePreviewableImage(att())).toBe(true)
        for (const mime of ['image/jpeg', 'image/gif', 'image/webp']) expect(isInlinePreviewableImage(att({ mime }))).toBe(true)
        expect(isInlinePreviewableImage(att({ mime: 'image/svg+xml' }))).toBe(false)
        expect(isInlinePreviewableImage(att({ sizeBytes: INLINE_IMAGE_MAX_BYTES + 1 }))).toBe(false)
        expect(isInlinePreviewableImage(att({ kind: 'markdown', mime: 'text/markdown' }))).toBe(false)
    })

    it('does not fetch until visible, then shows a thumbnail and revokes the URL on unmount', async () => {
        const f = okFetch()
        mount(att(), f)
        expect(f).not.toHaveBeenCalled()
        expect(container.querySelector('[data-testid="artifact-inline-image"]')).toBeNull()
        await intersect()
        expect(f).toHaveBeenCalledTimes(1)
        const img = container.querySelector('[data-testid="artifact-inline-image"]') as HTMLImageElement
        expect(img.getAttribute('src')).toBe(created[0])
        act(() => root!.unmount()); root = null
        expect(revoked).toContain(created[0])
    })

    it('clicking the thumbnail opens the existing fullscreen viewer', async () => {
        mount(att(), okFetch())
        await intersect()
        await act(async () => { (container.querySelector('[data-testid="artifact-inline-image-button"]') as HTMLButtonElement).click() })
        // fullscreen viewer is portaled; chip remains
        expect(container.querySelector('[data-testid="attachment-bubble"]')).not.toBeNull()
        expect(document.body.querySelector('[role="dialog"], [data-testid^="artifact-fullscreen"]')).not.toBeNull()
    })

    it('svg and oversize images never observe or fetch (chip only)', () => {
        const f = okFetch()
        mount(att({ mime: 'image/svg+xml' }), f)
        expect(observers).toHaveLength(0)
        expect(container.querySelector('[data-testid="artifact-inline-image-host"]')).toBeNull()
        expect(f).not.toHaveBeenCalled()
    })

    it('fetch error leaves only the chip', async () => {
        const f = vi.fn<FetchArtifactCommandFn>().mockRejectedValue(new Error('boom'))
        mount(att(), f)
        await intersect()
        expect(container.querySelector('[data-testid="artifact-inline-image"]')).toBeNull()
        expect(container.querySelector('[data-testid="artifact-title"]')).not.toBeNull()
    })
})
