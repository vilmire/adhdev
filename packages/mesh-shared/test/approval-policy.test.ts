import { describe, expect, it } from 'vitest'
import {
    APPROVAL_CLASSES, APPROVAL_CLASSES_DEFAULT_ON, APPROVAL_RISK_SIGNALS, approvalPresetClasses, findApprovalRiskSignal,
    isApprovalClassAutoEligible, isApprovalClassEnableable, isApprovalClassRisky, normalizeApprovalClassMap, APPROVAL_CLASSES_RISKY,
} from '../src/approval-policy'

describe('approval policy vocabulary', () => {
    it('matches the design table: 17 classes, the nine default-on, the rest off', () => {
        expect([...APPROVAL_CLASSES]).toEqual([
            'public_publish', 'private_push', 'submodule_publish', 'worktree_lifecycle', 'process_cleanup', 'maintenance_restart', 'routing_adjust',
            'validation_runs', 'unpushed_history_rewrite', 'force_push', 'published_history_rewrite', 'prod_release', 'delete_unmerged_work',
            'file_transfer_routine', 'secrets_billing', 'design_choice', 'other',
        ])
        expect([...APPROVAL_CLASSES_DEFAULT_ON]).toEqual(APPROVAL_CLASSES.slice(0, 9))
    })
    it('file_transfer_routine (W6) is default-off and auto-eligible; the W3 risky set is exactly the four default-off risky classes', () => {
        expect(APPROVAL_CLASSES_DEFAULT_ON).not.toContain('file_transfer_routine')
        expect(isApprovalClassEnableable('file_transfer_routine')).toBe(true)
        expect(isApprovalClassAutoEligible('file_transfer_routine')).toBe(true)
        expect([...APPROVAL_CLASSES_RISKY]).toEqual(['force_push', 'published_history_rewrite', 'prod_release', 'delete_unmerged_work'])
        expect(isApprovalClassRisky('force_push')).toBe(true)
        expect(isApprovalClassRisky('file_transfer_routine')).toBe(false)
        expect(isApprovalClassRisky('secrets_billing')).toBe(false) // never enableable at all, a separate rule
        expect(approvalPresetClasses('fast').file_transfer_routine).toBe(false)
    })
    it('secrets_billing is never enableable; design_choice and other are never auto', () => {
        expect(isApprovalClassEnableable('secrets_billing')).toBe(false)
        expect(isApprovalClassAutoEligible('secrets_billing')).toBe(false)
        expect(isApprovalClassAutoEligible('design_choice')).toBe(false)
        expect(isApprovalClassAutoEligible('other')).toBe(false)
        expect(isApprovalClassAutoEligible('public_publish')).toBe(true)
        expect(isApprovalClassAutoEligible('force_push')).toBe(true) // eligible only if the owner ever turns it on
    })
    it('presets: fast = default-on set, careful = nothing', () => {
        const fast = approvalPresetClasses('fast')
        expect(APPROVAL_CLASSES.filter(c => fast[c])).toEqual([...APPROVAL_CLASSES_DEFAULT_ON])
        expect(Object.values(approvalPresetClasses('careful')).some(Boolean)).toBe(false)
    })
    it('normalizeApprovalClassMap drops junk and forces secrets_billing off', () => {
        expect(normalizeApprovalClassMap({ public_publish: true, nope: true, private_push: 'yes', secrets_billing: true, force_push: false }))
            .toEqual({ public_publish: true, secrets_billing: false, force_push: false })
        expect(normalizeApprovalClassMap(null)).toEqual({})
    })
    it('the fixed risk list covers the design signals and respects word boundaries', () => {
        for (const s of ['--force', 'force push', 'reset --hard', 'branch -d', 'rm -rf', 'prod', '프로드', '태그', '결제', 'secret', '토큰']) expect(APPROVAL_RISK_SIGNALS).toContain(s)
        expect(findApprovalRiskSignal('git branch -D old')).toBe('branch -d')
        expect(findApprovalRiskSignal('the product roadmap')).toBeUndefined()
        expect(findApprovalRiskSignal('ok', undefined, 'tokens rotated')).toBe('token')
    })
})
