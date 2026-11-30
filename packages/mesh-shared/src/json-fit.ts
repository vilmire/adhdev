/**
 * Fit a JSON result under a byte budget by dropping its BIGGEST fields first, not by cutting the text.
 *
 * Remote assistant results are capped (64 KB). Cutting the serialized text keeps whatever happens to come
 * first and loses everything after: a project's status put `ownerDecisions` (408 bytes) behind `routing`
 * (27 KB) and per-node quota (24 KB), so a remote assistant never saw the decision waiting for the owner.
 * Here each oversized field — at the top level, or inside a nested `result` object (the verb envelope
 * `{success, project, result: {...}}`) — is replaced by `{omitted: true, bytes}`, largest first, until the
 * whole fits; the names land in `omittedFields`. Small fields always survive. Only when even that is not
 * enough does it fall back to a head slice wrapped as `{truncated, originalBytes, text}`.
 *
 * Pure and dependency-free (runs in the daemon, the Worker and the browser).
 */

const encoder = new TextEncoder()
const bytesOf = (s: string): number => encoder.encode(s).length

/** Fields smaller than this are never dropped — they are the cheap, high-signal ones. */
const MIN_DROP_BYTES = 512
const TEXT_NOTE = '…[truncated: ask for a narrower result]'

export interface JsonFitResult {
    value: unknown
    /** Serialized `value`, guaranteed ≤ maxBytes. */
    text: string
    /** True when anything was dropped or cut. */
    reduced: boolean
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** Head slice of `text` wrapped so the encoded wrapper fits (binary search on the slice length). */
export function headSliceToFit(text: string, maxBytes: number, note = '…[truncated: ask for a narrower result]'): string {
    const total = bytesOf(text)
    const wrap = (n: number) => JSON.stringify({ truncated: true, originalBytes: total, text: text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '') + note })
    let lo = 0
    let hi = text.length
    while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2)
        if (bytesOf(wrap(mid)) <= maxBytes) lo = mid
        else hi = mid - 1
    }
    return wrap(lo)
}

export function fitJsonToBytes(value: unknown, maxBytes: number): JsonFitResult {
    let text: string
    try { text = JSON.stringify(value) ?? 'null' } catch { text = JSON.stringify({ truncated: true, text: 'result not serializable' }); return { value: JSON.parse(text), text, reduced: true } }
    if (bytesOf(text) <= maxBytes) return { value, text, reduced: false }

    if (isPlainObject(value)) {
        const top: Record<string, unknown> = { ...value }
        const nested = isPlainObject(top.result) ? { ...(top.result as Record<string, unknown>) } : null
        if (nested) top.result = nested
        // Every droppable field with its size, biggest first.
        const candidates: Array<{ owner: Record<string, unknown>; key: string; path: string; bytes: number }> = []
        const collect = (owner: Record<string, unknown>, prefix: string, skip?: string) => {
            for (const [key, v] of Object.entries(owner)) {
                if (key === skip) continue
                const b = bytesOf(JSON.stringify(v) ?? '')
                if (b >= MIN_DROP_BYTES) candidates.push({ owner, key, path: prefix + key, bytes: b })
            }
        }
        collect(top, '', nested ? 'result' : undefined)
        if (nested) collect(nested, 'result.')
        candidates.sort((a, b) => b.bytes - a.bytes)
        const omitted: string[] = []
        const holder = nested ?? top
        for (const c of candidates) {
            const original = c.owner[c.key]
            if (typeof original === 'string') {
                // A long text (an artifact body, a report) is worth more as its head than as a placeholder.
                c.owner[c.key] = ''
                holder.truncated = true
                holder.truncatedFields = [c.path]
                const room = maxBytes - bytesOf(JSON.stringify(top)) - bytesOf(TEXT_NOTE) - 16
                if (room > 256) {
                    let lo = 0
                    let hi = original.length
                    const fits = (n: number) => bytesOf(JSON.stringify(original.slice(0, n))) <= room
                    while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1 }
                    c.owner[c.key] = original.slice(0, lo).replace(/[\uD800-\uDBFF]$/, '') + TEXT_NOTE
                    const next = JSON.stringify(top)
                    if (bytesOf(next) <= maxBytes) return { value: top, text: next, reduced: true }
                }
                delete holder.truncated
                delete holder.truncatedFields
            }
            c.owner[c.key] = { omitted: true, bytes: c.bytes }
            omitted.push(c.path)
            holder.omittedFields = [...omitted]
            const next = JSON.stringify(top)
            if (bytesOf(next) <= maxBytes) return { value: top, text: next, reduced: true }
        }
    }
    const sliced = headSliceToFit(text, maxBytes)
    return { value: JSON.parse(sliced), text: sliced, reduced: true }
}
