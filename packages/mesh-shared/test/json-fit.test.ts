import { describe, expect, it } from 'vitest'
import { fitJsonToBytes } from '../src/json-fit'

const bytes = (s: string) => new TextEncoder().encode(s).length

describe('fitJsonToBytes', () => {
    it('leaves a result under the budget untouched', () => {
        const v = { a: 1, b: 'x' }
        expect(fitJsonToBytes(v, 100)).toEqual({ value: v, text: '{"a":1,"b":"x"}', reduced: false })
    })

    it('drops the biggest fields first and keeps the small ones — the project_status case', () => {
        // Live 2026-11-30: ownerDecisions sat at byte 68 531 of a 71.6 KB status and a head cut lost it.
        const status = {
            success: true, project: 'web', meshId: 'm',
            result: {
                name: 'web', queue: { pending: 0 },
                routing: { r: 'r'.repeat(27_000) }, sessions: { s: 's'.repeat(3_600) }, nodeProviderQuota: { q: 'q'.repeat(24_000) },
                ownerDecisions: [{ itemId: 'd1', question: 'Ship it?' }], releases: { x: 'x'.repeat(1_900) },
            },
        }
        const out = fitJsonToBytes(status, 20_000)
        expect(bytes(out.text)).toBeLessThanOrEqual(20_000)
        expect(out.reduced).toBe(true)
        const r = (out.value as any).result
        expect(r.ownerDecisions).toEqual([{ itemId: 'd1', question: 'Ship it?' }])
        expect(r.queue).toEqual({ pending: 0 })
        expect(r.routing).toEqual({ omitted: true, bytes: 27_008 })
        expect(r.nodeProviderQuota).toEqual({ omitted: true, bytes: 24_008 })
        expect(r.omittedFields).toEqual(['result.routing', 'result.nodeProviderQuota'])
        expect(r.sessions).toEqual({ s: 's'.repeat(3_600) }) // dropped only as far as needed
        expect(JSON.parse(out.text)).toEqual(out.value)
    })

    it('a long text field keeps its head (an artifact body is worth more cut than omitted)', () => {
        const out = fitJsonToBytes({ success: true, name: 'a.md', text: 'x'.repeat(200_000) }, 10_000)
        expect(bytes(out.text)).toBeLessThanOrEqual(10_000)
        const v = out.value as any
        expect(v).toMatchObject({ success: true, name: 'a.md', truncated: true, truncatedFields: ['text'] })
        expect(v.text.startsWith('xxxx')).toBe(true)
        expect(v.text).toContain('truncated')
        expect(v.text.length).toBeGreaterThan(9_000)
    })

    it('falls back to a valid head slice when dropping fields is not enough (or the value is not an object)', () => {
        const out = fitJsonToBytes('z'.repeat(5_000), 1_000)
        expect(bytes(out.text)).toBeLessThanOrEqual(1_000)
        expect(out.value).toMatchObject({ truncated: true, originalBytes: 5_002 })
        const many = fitJsonToBytes({ a: Array.from({ length: 400 }, (_, i) => i) }, 300)
        expect(bytes(many.text)).toBeLessThanOrEqual(300)
    })
})
