import { useEffect, useRef, useState } from 'react'
import type { ChatAttachmentMeta } from '@adhdev/daemon-core'
import { ALLOWED_ARTIFACT_MIMES, MAX_ARTIFACT_BYTES, type ArtifactResolvedPayload } from '../../hooks/useArtifactRead'

/** Images above this size keep only the artifact chip (the fetch path caps at the same value). */
export const INLINE_IMAGE_MAX_BYTES = MAX_ARTIFACT_BYTES

/**
 * Previewable = png/jpeg/webp/gif only. SVG is never inlined (script risk) and is
 * not in the allow-list, so it falls back to the chip.
 */
export function isInlinePreviewableImage(attachment: Pick<ChatAttachmentMeta, 'kind' | 'mime' | 'sizeBytes'>): boolean {
    if (attachment.kind !== 'image') return false
    const mime = typeof attachment.mime === 'string' ? attachment.mime.trim().toLowerCase() : ''
    if (!ALLOWED_ARTIFACT_MIMES.image.has(mime)) return false
    const size = attachment.sizeBytes
    return typeof size === 'number' && size >= 0 && size <= INLINE_IMAGE_MAX_BYTES
}

export interface ArtifactInlineImagePreviewProps {
    attachment: ChatAttachmentMeta
    /** Fetches the payload through the existing artifact_fetch path (cached, permission-checked). */
    fetchContent: () => Promise<ArtifactResolvedPayload | null>
    /** Click opens the existing artifact viewer. */
    onOpen: () => void
    label: string
}

/**
 * Bounded inline thumbnail. Fetches lazily, only once the placeholder scrolls into view;
 * without IntersectionObserver, while loading, or on any error it renders nothing so the
 * surrounding artifact chip stays the only UI.
 */
export function ArtifactInlineImagePreview({ attachment, fetchContent, onOpen, label }: ArtifactInlineImagePreviewProps) {
    const hostRef = useRef<HTMLDivElement>(null)
    const fetchRef = useRef(fetchContent)
    fetchRef.current = fetchContent
    const [src, setSrc] = useState<string | null>(null)
    const eligible = isInlinePreviewableImage(attachment)
    const { artifactId, sha256, updatedAt } = attachment

    useEffect(() => {
        setSrc(null)
        const node = hostRef.current
        if (!eligible || !node || typeof IntersectionObserver === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
        let cancelled = false
        let url: string | null = null
        let started = false
        const observer = new IntersectionObserver(entries => {
            const hit = entries[entries.length - 1]
            if (!hit?.isIntersecting || started) return
            started = true
            observer.disconnect()
            fetchRef.current().then(payload => {
                if (cancelled || !payload || payload.kind !== 'image') return
                if (!ALLOWED_ARTIFACT_MIMES.image.has(payload.mime.toLowerCase())) return
                const copy = new Uint8Array(payload.bytes.byteLength)
                copy.set(payload.bytes)
                url = URL.createObjectURL(new Blob([copy.buffer], { type: payload.mime }))
                setSrc(url)
            }).catch(() => { /* chip stays */ })
        }, { rootMargin: '120px' })
        observer.observe(node)
        return () => {
            cancelled = true
            observer.disconnect()
            if (url && typeof URL.revokeObjectURL === 'function') URL.revokeObjectURL(url)
        }
    }, [eligible, artifactId, sha256, updatedAt])

    if (!eligible) return null
    return (
        <div ref={hostRef} data-testid="artifact-inline-image-host">
            {src && (
                <button
                    type="button"
                    onClick={onOpen}
                    aria-label={label}
                    title={label}
                    data-testid="artifact-inline-image-button"
                    className="block max-w-full cursor-zoom-in overflow-hidden rounded-md border border-border-subtle bg-bg-primary/50 p-0"
                >
                    <img
                        src={src}
                        alt={attachment.title || attachment.filename}
                        data-testid="artifact-inline-image"
                        className="block h-auto max-h-60 w-auto max-w-full object-contain"
                    />
                </button>
            )}
        </div>
    )
}

export default ArtifactInlineImagePreview
