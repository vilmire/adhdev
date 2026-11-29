/**
 * Coordinator prompt rendering of the standing approval policy (design 2026-11-29 §3.5).
 * Pure over the effective class map; reads the live policy only through `effectiveApprovalClasses`.
 */
import { APPROVAL_CLASSES, APPROVAL_CLASSES_PUSH, isApprovalClassAutoEligible, type ApprovalClass } from '@adhdev/mesh-shared';
import { effectiveApprovalClasses } from './policy-store.js';

export interface StandingApprovalPromptLines {
    /** Rule lines to add to the Policy section (empty when no class is enabled = today's prompt). */
    lines: string[];
    /** True when the unconditional "Ask for user approval before pushing" line must be dropped. */
    pushAskSuppressed: boolean;
}

export function renderStandingApprovalLines(meshId: string | undefined, effective: Record<ApprovalClass, boolean> = effectiveApprovalClasses(meshId)): StandingApprovalPromptLines {
    const on = APPROVAL_CLASSES.filter(c => effective[c] && isApprovalClassAutoEligible(c));
    if (on.length === 0) return { lines: [], pushAskSuppressed: false };
    const ask = APPROVAL_CLASSES.filter(c => !on.includes(c) && c !== 'design_choice' && c !== 'other');
    const lines = [
        `- **Standing approvals (the owner's policy) — do NOT ask for these kinds; proceed and say what you did in your final message:** ${on.map(c => `\`${c}\``).join(', ')}. `
        + 'If you still need to record one as a decision item, set `approval_class` and a `recommended` option: it is answered immediately (`autoAnswered`) — continue in the same turn. '
        + 'The daemon keeps every guard (non-force push, identity/personal-path scans, validation) regardless; a risky wording (force, reset --hard, rm -rf, prod, secrets, tokens) is still asked.',
        `- **Ask the owner (decision item with \`approval_class\`) for these kinds:** ${ask.map(c => `\`${c}\``).join(', ')}; design / trade-off questions are asked as \`design_choice\` or \`other\` and are never auto-answered.`,
    ];
    const pushOn = (APPROVAL_CLASSES_PUSH as readonly string[]).filter(c => on.includes(c as ApprovalClass));
    // The unconditional ask-before-push line is dropped only when private pushes are standing-approved.
    return { lines, pushAskSuppressed: pushOn.includes('private_push') };
}
