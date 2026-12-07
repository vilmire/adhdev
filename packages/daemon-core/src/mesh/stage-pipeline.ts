// Review-in-task: the pure stage reducer (docs/design/2026-11-01-review-in-task.md §3.2, §4.4).
//
//   (plan, state, event) → { state', effects[] }
//
// No I/O, no clock, no turn-ledger writes: the turn ledger stays the single emitter of turn states
// (`npm run check:turn-single-emitter`); the runtime (stage-pipeline-runtime.ts) executes the effects.

import {
    STAGE_SELF_CHECK_MAX_BOUNCES,
    isBlockingSeverity,
    type MeshReviewReport,
    type MeshStageBlockedReason,
    type MeshStageIndependenceUsed,
    type MeshTaskStagePlan,
    type MeshTaskStageState,
} from '@adhdev/mesh-shared';

export type SelfCheckStatus = 'passed' | 'failed' | 'skipped_not_configured' | 'skipped_infra_error' | 'unavailable';

/** In-memory rollback metadata for a decide_revise_once/decide_rereview grant if pre-dispatch definitely fails. */
export interface StageGrantRollback {
    coordinatorGrant?: boolean;
    ownerDecisionId?: string;
    extraRevision?: boolean;
    roundIncremented?: boolean;
}

export type StageEvent =
    /** The implementer/reviser's attempt ended `completed` (held by the terminal choke point). */
    | { kind: 'impl_completed'; attemptId?: string; headSha?: string; hasDiff: boolean; at: string }
    | { kind: 'self_check_done'; status: SelfCheckStatus; at: string }
    | { kind: 'review_started'; childTaskId: string; reviewerSessionId?: string; at: string }
    | { kind: 'review_verdict'; childTaskId: string; report: MeshReviewReport; reviewerSessionId?: string; independenceUsed?: MeshStageIndependenceUsed; at: string }
    | { kind: 'reviewer_unavailable'; childTaskId: string; at: string }
    /** The read-lease reviewer changed the parent's checkout: its verdict is void (§11). */
    | { kind: 'reviewer_mutated_source'; childTaskId: string; at: string }
    /** Fail closed: the checkout fingerprint could not be taken, so the read-lease review cannot be verified. */
    | { kind: 'reviewer_integrity_unverifiable'; childTaskId: string; at: string }
    /** The review child could not be created for a lasting reason (e.g. its input evidence is invalid). */
    | { kind: 'review_input_failed'; detail: string; at: string; rollbackGrant?: StageGrantRollback }
    /** The revision dispatch definitely failed before enqueue/requeue mutated the queue row. */
    | { kind: 'revision_dispatch_failed'; detail: string; reason: 'self_check' | 'review'; at: string; rollbackGrant?: StageGrantRollback }
    | { kind: 'ceiling'; at: string }
    /** `ownerDecisionId`: an owner-answered decision the runtime verified, authorizing one round past the cap. */
    | { kind: 'decide_revise_once'; at: string; ownerDecisionId?: string }
    | { kind: 'decide_rereview'; at: string; ownerDecisionId?: string };

export type StageEffect =
    | { kind: 'run_self_check' }
    | { kind: 'create_review_child'; round: number; reuseSessionId?: string; rollbackGrant?: StageGrantRollback }
    | { kind: 'send_revision'; reason: 'self_check' | 'review'; round: number; rollbackGrant?: StageGrantRollback }
    | { kind: 'release'; status: 'completed' | 'blocked'; blockedReason?: MeshStageBlockedReason }
    | { kind: 'cancel_review_children' }
    | { kind: 'progress'; text: string };

export interface StageReduction { state: MeshTaskStageState; effects: StageEffect[] }

const clone = (s: MeshTaskStageState): MeshTaskStageState => JSON.parse(JSON.stringify(s));

function maxRounds(plan: MeshTaskStagePlan, state: MeshTaskStageState): number {
    return plan.maxRevisions + (state.extraRevisions ?? 0);
}

// ─── Round cap (one task, counted on its own persisted stage state) ─────
//
// Automatic budget: `plan.maxRevisions` revise rounds (default 2) and one review per round plus the
// first. The coordinator may take the task past that budget at most STAGE_COORDINATOR_GRANTS_MAX
// times (`revise_once` or `rereview`, one shared allowance); anything further needs an owner-answered
// decision item (each authorizes one more round, once). A `revise_once`/`rereview` that only resumes
// work still inside the automatic budget (a time-ceiling or reviewer-infrastructure block) is free.
// All counters live on `stageState`, which requeue, restart and a reviewer change carry unchanged.

/**
 * One coordinator-granted round past the automatic budget. One is enough to let the coordinator
 * overrule a reviewer it believes is wrong (rereview) or land a near-done fix (revise_once); a
 * reviewer and implementer still disagreeing after that is a judgment call the owner must make
 * (each round is ~30–60 min of two agents' time — live 2026-11-29: four revise rounds ran ~2 h).
 */
export const STAGE_COORDINATOR_GRANTS_MAX = 1;

/** Review-driven revise rounds already sent (legacy rows: estimated from the round counter). */
export function stageRevisionsRun(state: MeshTaskStageState): number {
    if (typeof state.reviewRevisions === 'number') return state.reviewRevisions;
    return Math.max(0, state.round - (state.phase === 'revising' ? 0 : 1));
}

/** Coordinator grants already spent (legacy rows predate the counter: every revise_once was one). */
export function stageCoordinatorGrantsUsed(state: MeshTaskStageState): number {
    return state.coordinatorGrants ?? state.extraRevisions ?? 0;
}

function ownerGrants(state: MeshTaskStageState): number {
    return state.ownerGrantDecisionIds?.length ?? 0;
}

/** Hard ceiling on revise rounds: the automatic budget + the coordinator allowance + owner grants. */
export function stageRevisionCap(plan: MeshTaskStagePlan, state: MeshTaskStageState): number {
    return plan.maxRevisions + STAGE_COORDINATOR_GRANTS_MAX + ownerGrants(state);
}

/**
 * Whether this decision would run a round past the automatic budget (plus owner grants). Coordinator
 * grants are deliberately not part of the baseline: the one allowance covers one round past the
 * automatic budget of either kind, so a rereview grant does not also buy a revise round.
 */
export function stageDecisionNeedsGrant(plan: MeshTaskStagePlan, state: MeshTaskStageState, action: 'revise_once' | 'rereview'): boolean {
    if (action === 'revise_once' && state.pendingRevision) return false;
    const owner = ownerGrants(state);
    return action === 'revise_once'
        ? stageRevisionsRun(state) >= plan.maxRevisions + owner
        : state.round >= plan.maxRevisions + 1 + owner;
}

export interface StageRoundCapStatus {
    reviewRounds: number;
    revisionsRun: number;
    automaticRevisions: number;
    coordinatorGrantsUsed: number;
    coordinatorGrantsMax: number;
    ownerGrants: number;
    /** Whether a coordinator `revise_once`/`rereview` without owner_decision_id would be accepted now. */
    reviseOnceAllowed: boolean;
    rereviewAllowed: boolean;
}

export function stageRoundCapStatus(plan: MeshTaskStagePlan, state: MeshTaskStageState): StageRoundCapStatus {
    const used = stageCoordinatorGrantsUsed(state);
    const left = used < STAGE_COORDINATOR_GRANTS_MAX;
    return {
        reviewRounds: state.round, revisionsRun: stageRevisionsRun(state), automaticRevisions: plan.maxRevisions,
        coordinatorGrantsUsed: used, coordinatorGrantsMax: STAGE_COORDINATOR_GRANTS_MAX, ownerGrants: ownerGrants(state),
        reviseOnceAllowed: left || !stageDecisionNeedsGrant(plan, state, 'revise_once'),
        rereviewAllowed: left || !stageDecisionNeedsGrant(plan, state, 'rereview'),
    };
}

/**
 * Null when the coordinator may take this decision; otherwise the refusal it is shown. An owner grant
 * (verified by the runtime) is always allowed, once per decision item.
 */
export function stageDecideRefusal(
    taskId: string, plan: MeshTaskStagePlan, state: MeshTaskStageState, action: 'revise_once' | 'rereview', ownerDecisionId?: string,
): string | null {
    if (action === 'revise_once' && state.pendingRevision) return null;
    if (ownerDecisionId) {
        return state.ownerGrantDecisionIds?.includes(ownerDecisionId)
            ? `stage_owner_decision_already_used: decision ${ownerDecisionId} already authorized a round on task ${taskId}; ask the owner again for another one.`
            : null;
    }
    const cap = stageRoundCapStatus(plan, state);
    if (action === 'revise_once' ? cap.reviseOnceAllowed : cap.rereviewAllowed) return null;
    return `stage_round_cap_reached: task ${taskId} already ran ${cap.reviewRounds} review round(s) and ${cap.revisionsRun} revise round(s) `
        + `(automatic cap ${cap.automaticRevisions} revise round(s) + ${cap.coordinatorGrantsUsed}/${cap.coordinatorGrantsMax} coordinator-granted round used`
        + `${cap.ownerGrants ? ` + ${cap.ownerGrants} owner-granted` : ''}). Do not grant another round yourself and do not enqueue separate fix or review tasks for it. `
        + `Either accept or abandon it with mesh_task_stage_decide, or ask the owner: register a decision item (mesh_mission_upsert items_add [{kind: "decision", question, options, refs: [{kind: "task", value: "${taskId}"}]}]) `
        + `and, once the owner has answered it, retry ${action} with owner_decision_id set to that item id.`;
}

function enter(state: MeshTaskStageState, phase: MeshTaskStageState['phase'], at: string): void {
    state.phase = phase;
    state.phaseSince = at;
}

function block(state: MeshTaskStageState, reason: MeshStageBlockedReason, at: string): StageReduction {
    state.blockedReason = reason;
    enter(state, 'done', at);
    return { state, effects: [{ kind: 'cancel_review_children' }, { kind: 'release', status: 'blocked', blockedReason: reason }] };
}

function recordGrant(state: MeshTaskStageState, needsGrant: boolean, ownerDecisionId: string | undefined): void {
    // Materialize the legacy count first so an owner grant cannot be mistaken for a coordinator one.
    const used = stageCoordinatorGrantsUsed(state);
    if (ownerDecisionId) {
        state.ownerGrantDecisionIds = [...(state.ownerGrantDecisionIds ?? []), ownerDecisionId];
        state.coordinatorGrants = used;
    } else {
        state.coordinatorGrants = used + (needsGrant ? 1 : 0);
    }
}

function rollbackStageGrant(state: MeshTaskStageState, rollback?: StageGrantRollback): void {
    if (!rollback) return;
    if (rollback.ownerDecisionId && state.ownerGrantDecisionIds?.length) {
        const idx = state.ownerGrantDecisionIds.lastIndexOf(rollback.ownerDecisionId);
        if (idx >= 0) {
            state.ownerGrantDecisionIds = [
                ...state.ownerGrantDecisionIds.slice(0, idx),
                ...state.ownerGrantDecisionIds.slice(idx + 1),
            ];
        }
    }
    if (rollback.coordinatorGrant && typeof state.coordinatorGrants === 'number' && state.coordinatorGrants > 0) {
        state.coordinatorGrants -= 1;
    }
    if (rollback.extraRevision && typeof state.extraRevisions === 'number' && state.extraRevisions > 0) {
        state.extraRevisions -= 1;
    }
    if (rollback.roundIncremented && state.round > 0) {
        state.round -= 1;
    }
}

/** Pure transition. Events that do not apply to the current phase are no-ops (idempotent replays). */
export function reduceStage(plan: MeshTaskStagePlan, prev: MeshTaskStageState, event: StageEvent): StageReduction {
    const state = clone(prev);
    const noop: StageReduction = { state: prev, effects: [] };
    if (state.phase === 'done' && event.kind !== 'decide_revise_once' && event.kind !== 'decide_rereview') return noop;

    switch (event.kind) {
        case 'impl_completed': {
            if (state.phase !== 'implementing' && state.phase !== 'revising') return noop;
            if (event.attemptId) {
                if (state.handledAttemptIds?.includes(event.attemptId)) return noop;
                state.handledAttemptIds = [...(state.handledAttemptIds ?? []), event.attemptId].slice(-16);
            }
            delete state.pendingRevision;
            if (!event.hasDiff && state.round === 0) {
                // §11: concluded "no change needed" — nothing to review.
                state.selfCheck = undefined;
                enter(state, 'done', event.at);
                return { state, effects: [{ kind: 'release', status: 'completed' }] };
            }
            if (event.headSha) state.stageHeads = [...state.stageHeads, { round: state.round + 1, rootSha: event.headSha }];
            enter(state, 'self_checking', event.at);
            return { state, effects: [{ kind: 'run_self_check' }] };
        }
        case 'self_check_done': {
            if (state.phase !== 'self_checking') return noop;
            if (event.status === 'failed') {
                if (state.selfCheckBounces >= STAGE_SELF_CHECK_MAX_BOUNCES) {
                    state.selfCheck = 'failed';
                    return block(state, 'self_check_failed', event.at);
                }
                if (typeof state.reviewRevisions !== 'number') state.reviewRevisions = stageRevisionsRun(prev);
                state.selfCheckBounces += 1;
                state.selfCheck = 'failed';
                state.pendingRevision = { reason: 'self_check', counted: true };
                enter(state, 'revising', event.at);
                return { state, effects: [{ kind: 'send_revision', reason: 'self_check', round: state.round }] };
            }
            state.selfCheck = event.status === 'passed' ? 'passed' : event.status;
            state.round += 1;
            enter(state, 'awaiting_review', event.at);
            return { state, effects: [{ kind: 'create_review_child', round: state.round, ...(state.reviewerSessionId ? { reuseSessionId: state.reviewerSessionId } : {}) }] };
        }
        case 'review_started': {
            if (state.phase !== 'awaiting_review') return noop;
            if (event.reviewerSessionId) state.reviewerSessionId = event.reviewerSessionId;
            enter(state, 'reviewing', event.at);
            return { state, effects: [] };
        }
        case 'review_verdict': {
            if (state.phase !== 'reviewing' && state.phase !== 'awaiting_review') return noop;
            const { report } = event;
            if (event.reviewerSessionId) state.reviewerSessionId = event.reviewerSessionId;
            if (event.independenceUsed) state.independenceUsed = event.independenceUsed;
            state.lastVerdict = report.verdict;
            state.reviewerFailures = 0;
            const blocking = report.findings.filter(f => isBlockingSeverity(f.severity));
            const slim = (f: MeshReviewReport['findings'][number]) => ({ id: f.id, severity: f.severity, claim: f.claim });
            if (report.verdict === 'reject_approach') {
                state.openFindings = blocking.map(slim);
                return block(state, 'review_rejected_approach', event.at);
            }
            if (report.verdict === 'approve' || report.verdict === 'approve_with_nits' || blocking.length === 0) {
                state.openFindingIds = [];
                state.openFindings = [];
                state.openNits = report.findings.filter(f => !isBlockingSeverity(f.severity)).map(slim);
                const resolved = (report.priorFindings ?? []).filter(p => p.status === 'resolved' || p.status === 'dispute_accepted').length;
                state.findingsFixed = (state.findingsFixed ?? 0) + resolved;
                enter(state, 'done', event.at);
                return { state, effects: [{ kind: 'release', status: 'completed' }] };
            }
            // changes_requested
            const resolved = (report.priorFindings ?? []).filter(p => p.status === 'resolved' || p.status === 'dispute_accepted').length;
            state.findingsFixed = (state.findingsFixed ?? 0) + resolved;
            state.openFindingIds = blocking.map(f => f.id);
            state.openFindings = blocking.map(slim);
            // Revisions used so far == round - 1; the round-N verdict may trigger revision N only while N <= max.
            if (state.round > maxRounds(plan, state) || stageRevisionsRun(state) >= stageRevisionCap(plan, state)) return block(state, 'review_unresolved', event.at);
            state.reviewRevisions = stageRevisionsRun(prev) + 1;
            state.pendingRevision = { reason: 'review', counted: true };
            enter(state, 'revising', event.at);
            return { state, effects: [{ kind: 'send_revision', reason: 'review', round: state.round }] };
        }
        case 'reviewer_unavailable': {
            if (state.phase !== 'reviewing' && state.phase !== 'awaiting_review') return noop;
            state.reviewerFailures = (state.reviewerFailures ?? 0) + 1;
            if (state.reviewerFailures >= 2) return block(state, 'review_unavailable', event.at);
            enter(state, 'awaiting_review', event.at);
            // Another reviewer, same round: never reuse the session that just failed.
            delete state.reviewerSessionId;
            return { state, effects: [{ kind: 'create_review_child', round: state.round }] };
        }
        case 'reviewer_mutated_source': {
            if (state.phase !== 'reviewing' && state.phase !== 'awaiting_review') return noop;
            return block(state, 'reviewer_mutated_source', event.at);
        }
        case 'reviewer_integrity_unverifiable': {
            if (state.phase !== 'reviewing' && state.phase !== 'awaiting_review') return noop;
            return block(state, 'reviewer_integrity_unverifiable', event.at);
        }
        case 'review_input_failed': {
            if (state.phase !== 'reviewing' && state.phase !== 'awaiting_review') return noop;
            rollbackStageGrant(state, event.rollbackGrant);
            const r = block(state, 'review_unavailable', event.at);
            r.state.blockedDetail = event.detail.slice(0, 300);
            return r;
        }
        case 'revision_dispatch_failed': {
            if (state.phase !== 'revising') return noop;
            if (event.rollbackGrant) {
                if (event.reason === 'self_check' && state.selfCheckBounces > 0) {
                    state.selfCheckBounces -= 1;
                } else if (event.reason === 'review' && typeof state.reviewRevisions === 'number' && state.reviewRevisions > 0) {
                    state.reviewRevisions -= 1;
                }
                rollbackStageGrant(state, event.rollbackGrant);
                delete state.pendingRevision;
            } else {
                if (typeof state.reviewRevisions !== 'number') state.reviewRevisions = stageRevisionsRun(prev);
                const reason = state.pendingRevision?.reason ?? event.reason;
                state.pendingRevision = { reason, counted: true };
            }
            const r = block(state, 'revision_dispatch_failed', event.at);
            r.state.blockedDetail = event.detail.slice(0, 300);
            return r;
        }
        case 'ceiling': {
            if (state.pendingRevision && typeof state.reviewRevisions !== 'number') state.reviewRevisions = stageRevisionsRun(prev);
            return block(state, 'stage_pipeline_ceiling', event.at);
        }
        case 'decide_revise_once': {
            if (state.phase !== 'done' || !state.blockedReason) return noop;
            // Defense in depth: the runtime refuses this before reopening the row.
            if (stageDecideRefusal('', plan, prev, 'revise_once', event.ownerDecisionId)) return noop;
            const resumingAuthorized = !!prev.pendingRevision;
            if (!resumingAuthorized && stageRevisionsRun(state) >= stageRevisionCap(plan, state) && !event.ownerDecisionId) return noop;
            let reason: 'self_check' | 'review' = 'review';
            let needsGrant = false;
            let addedExtra = false;
            if (resumingAuthorized) {
                reason = prev.pendingRevision!.reason;
                if (!prev.pendingRevision!.counted) {
                    if (reason === 'self_check') state.selfCheckBounces += 1;
                    else state.reviewRevisions = stageRevisionsRun(state) + 1;
                }
                state.pendingRevision = { reason, counted: true };
            } else {
                needsGrant = stageDecisionNeedsGrant(plan, state, 'revise_once');
                recordGrant(state, needsGrant, event.ownerDecisionId);
                // Only a round past the budget raises the automatic cap; a resume inside it keeps the cap.
                addedExtra = needsGrant || !!event.ownerDecisionId;
                if (addedExtra) state.extraRevisions = (state.extraRevisions ?? 0) + 1;
                state.reviewRevisions = stageRevisionsRun(state) + 1;
                state.pendingRevision = { reason: 'review', counted: true };
            }
            // An explicit decision opens a fresh ceiling window: measured from the original
            // start, a task the ceiling blocked re-blocks on the next sweep (live 2026-11-06, c1cdb3f7).
            state.startedAt = event.at;
            delete state.blockedReason;
            delete state.blockedDetail;
            state.released = false;
            enter(state, 'revising', event.at);
            const rollbackGrant: StageGrantRollback = {
                ...(needsGrant && !event.ownerDecisionId ? { coordinatorGrant: true } : {}),
                ...(event.ownerDecisionId ? { ownerDecisionId: event.ownerDecisionId } : {}),
                ...(addedExtra ? { extraRevision: true } : {}),
            };
            return {
                state,
                effects: [{
                    kind: 'send_revision', reason, round: state.round,
                    ...(!resumingAuthorized && Object.keys(rollbackGrant).length ? { rollbackGrant } : {}),
                }],
            };
        }
        case 'decide_rereview': {
            if (state.phase !== 'done' || !state.blockedReason) return noop;
            if (stageDecideRefusal('', plan, prev, 'rereview', event.ownerDecisionId)) return noop;
            delete state.pendingRevision;
            const needsGrant = stageDecisionNeedsGrant(plan, state, 'rereview');
            state.reviewRevisions = stageRevisionsRun(state);
            recordGrant(state, needsGrant, event.ownerDecisionId);
            state.startedAt = event.at;
            delete state.blockedReason;
            delete state.blockedDetail;
            delete state.reviewerSessionId;
            state.released = false;
            state.reviewerFailures = 0;
            state.round += 1;
            enter(state, 'awaiting_review', event.at);
            const rollbackGrant: StageGrantRollback = {
                ...(needsGrant && !event.ownerDecisionId ? { coordinatorGrant: true } : {}),
                ...(event.ownerDecisionId ? { ownerDecisionId: event.ownerDecisionId } : {}),
                roundIncremented: true,
            };
            return {
                state,
                effects: [{
                    kind: 'create_review_child', round: state.round,
                    rollbackGrant,
                }],
            };
        }
        default:
            return noop;
    }
}
