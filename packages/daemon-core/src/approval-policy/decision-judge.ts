/**
 * L2 judge (design 2026-11-29 §3.3): may a freshly created decision be answered by the standing
 * policy? Pure over (policy lookup, decision). The caller applies the answer through the existing
 * owner answer path (`by: standing_policy`, `via: auto`, undoable).
 *
 * Auto-answering never grants a capability: the agent could have proceeded on its own. It only
 * removes the wait. So the agent's class tag is trusted, but a fixed risk-signal list closes the
 * path back to "ask" when the tag may be wrong.
 */
import {
    findApprovalRiskSignal,
    isApprovalClassAutoEligible,
    type ApprovalClass,
    type MissionDecision,
    type StandingPolicySkipReason,
} from '@adhdev/mesh-shared';
import { isClassEnabled } from './policy-store.js';

export type StandingDecisionVerdict =
    | { apply: true; approvalClass: ApprovalClass; optionId: string }
    | { apply: false; skipped?: StandingPolicySkipReason };

export function judgeStandingDecision(
    meshId: string,
    decision: Pick<MissionDecision, 'question' | 'options' | 'recommended' | 'approvalClass'>,
): StandingDecisionVerdict {
    const cls = decision.approvalClass ?? 'other';
    if (!isApprovalClassAutoEligible(cls)) return { apply: false };
    if (!isClassEnabled(meshId, cls)) return { apply: false };
    if (!decision.recommended || !decision.options.some(o => o.id === decision.recommended)) return { apply: false };
    // Eligible and enabled: only a risk signal can still keep it from being answered.
    const risk = findApprovalRiskSignal(decision.question, ...decision.options.flatMap(o => [o.label, o.detail]));
    if (risk) return { apply: false, skipped: 'risk_signal' };
    return { apply: true, approvalClass: cls, optionId: decision.recommended };
}
