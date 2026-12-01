// Review-in-task round cap — store-backed guards (docs/design/2026-11-01-review-in-task.md §9.4).
//
// The pure cap lives in stage-pipeline.ts (stageDecideRefusal). This module covers the paths that
// sit outside the reducer: verifying an owner grant, and refusing the work-arounds a coordinator
// could use to run more rounds than the cap — a separate fix/review task that names a blocked stage
// task, or a plain requeue of it (which would re-run the worker with the review already released).

import { isOwnerAssistantIngress } from './decision-answer-ingress.js';
import { MeshRuntimeStore } from './mesh-runtime-store.js';
import { stageRoundCapStatus } from './stage-pipeline.js';
import { isStageParent } from './stage-state.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';

/** Owner answers that count as the owner's own decision (auto-answers do not). */
const OWNER_VIAS = new Set(['dashboard', 'cli', 'push']);

/** `via: 'assistant'` counts only with a daemon-stamped ingress: local owner chat, or a remote assistant with owner scope + tool enabled. */
function isOwnerOriginAnswer(answer: { by: string; via: string; ingress?: string }): boolean {
    if (answer.by !== 'owner') return false;
    if (OWNER_VIAS.has(answer.via)) return true;
    return answer.via === 'assistant' && isOwnerAssistantIngress(answer.ingress);
}

/**
 * The option label that means "authorize one more round". The owner must have picked an option with
 * this label: any other option (a "no", "abandon", …) or a free-text answer is not a grant.
 */
export const STAGE_ROUND_GRANT_OPTION_LABEL = 'Grant one more round';
/** Exact Korean equivalent, for owners whose decisions are written in Korean. */
export const STAGE_ROUND_GRANT_OPTION_LABEL_KO = '한 라운드 더 허용';

/**
 * Exact grant label, or the English label followed only by a parenthesized translation
 * ("Grant one more round (한 라운드 더 허용)"). Never a prefix match: "Grant one more round? No — abandon" is not a grant.
 */
export function isStageRoundGrantLabel(label: string): boolean {
    const l = label.trim();
    if (l === STAGE_ROUND_GRANT_OPTION_LABEL || l === STAGE_ROUND_GRANT_OPTION_LABEL_KO) return true;
    return l.startsWith(`${STAGE_ROUND_GRANT_OPTION_LABEL} (`) && l.endsWith(')') && !/[()]/.test(l.slice(STAGE_ROUND_GRANT_OPTION_LABEL.length + 2, -1));
}

/** Null when `decisionId` is an owner-answered decision item that names this stage task. */
export function ownerRoundGrantRefusal(store: MeshRuntimeStore, parent: MeshWorkQueueEntry, decisionId: string): string | null {
    const item = store.missionItems().getItem(parent.meshId, decisionId);
    const answer = item?.decision?.answer;
    const refusal = (why: string) => `stage_owner_authorization_required: decision ${decisionId} ${why}. It must be a decision item answered by the owner `
        + `(dashboard, CLI, push, or the owner's assistant) with the "${STAGE_ROUND_GRANT_OPTION_LABEL}" option (or "${STAGE_ROUND_GRANT_OPTION_LABEL_KO}", or "${STAGE_ROUND_GRANT_OPTION_LABEL} (<translation>)"), after the current round started, whose refs include {kind: "task", value: "${parent.id}"}.`;
    if (!item || item.kind !== 'decision') return refusal('is not a decision item on this mesh');
    if (item.state !== 'answered' || !answer) return refusal('has not been answered yet');
    if (!isOwnerOriginAnswer(answer)) return refusal(`was answered by ${answer.by} via ${answer.via}, not by the owner`);
    if (parent.missionId && item.missionId !== parent.missionId) return refusal('belongs to another mission');
    if (!item.refs?.some(ref => ref.kind === 'task' && ref.value === parent.id)) return refusal('does not name this task');
    // Exact label, exactly one such option: a prefix match would accept "Grant one more round? No — abandon".
    const isGrant = isStageRoundGrantLabel;
    const grantOptions = item.decision!.options.filter(o => isGrant(o.label));
    const chosen = answer.optionId ? item.decision!.options.find(o => o.id === answer.optionId) : undefined;
    if (grantOptions.length !== 1 || !chosen || chosen.id !== grantOptions[0].id) {
        return refusal(`was not answered with the "${STAGE_ROUND_GRANT_OPTION_LABEL}" option`);
    }
    const answeredAt = Date.parse(answer.at);
    const roundStartedAt = Date.parse(parent.stageState?.startedAt ?? '');
    if (Number.isFinite(roundStartedAt) && (!Number.isFinite(answeredAt) || answeredAt < roundStartedAt)) {
        return refusal('was answered before the current review round started');
    }
    return null;
}

/** A stage parent the review released as blocked that nobody decided yet. */
function isUndecidedStageBlock(row: MeshWorkQueueEntry): boolean {
    return row.status === 'blocked' && isStageParent(row) && !!row.stageState!.released && !!row.stageState!.blockedReason;
}

function describeBlock(row: MeshWorkQueueEntry): string {
    const st = row.stageState!;
    const cap = stageRoundCapStatus(row.stagePlan!, st);
    return `${row.id} is blocked (${st.blockedReason}) after ${cap.reviewRounds} review round(s) and ${cap.revisionsRun} revise round(s)`;
}

function mentions(message: string, id: string): boolean {
    if (message.includes(id)) return true;
    // Coordinators usually cite the 8-char short id ("task 0baea832").
    const short = id.slice(0, 8);
    return short.length === 8 && /^[0-9a-f]{8}$/i.test(short) && new RegExp(`(^|[^0-9A-Za-z])${short}($|[^0-9A-Za-z])`, 'i').test(message);
}

/**
 * Refuse a new task that targets an undecided blocked stage task — by dependency, by its stage
 * artifacts, or by naming its id. Such a task is the "separate fix / re-review task" the coordinator
 * rules forbid, and it would restart the rounds the cap just stopped.
 */
export function assertNoUndecidedStageSourceReference(
    meshId: string, ref: { message: string; dependsOn: string[]; inputArtifactIds: string[] },
): void {
    let blocked: MeshWorkQueueEntry[];
    try { blocked = MeshRuntimeStore.getInstance().getQueueEntries(meshId, ['blocked']).filter(isUndecidedStageBlock); } catch { return; }
    for (const row of blocked) {
        const st = row.stageState!;
        const artifacts = new Set([...st.artifacts.diff, ...st.artifacts.selfCheck, ...st.artifacts.verdict]);
        const hit = ref.dependsOn.includes(row.id) || ref.inputArtifactIds.some(a => artifacts.has(a)) || mentions(ref.message, row.id);
        if (!hit) continue;
        throw new Error(`stage_decision_pending: this task targets review-in-task task ${describeBlock(row)}, waiting on your mesh_task_stage_decide. `
            + 'Do not enqueue separate fix, re-fix or re-review tasks for it: decide it with mesh_task_stage_decide (accept | abandon, or revise_once/rereview while its round cap allows), '
            + 'or ask the owner with a decision item. Once it is accepted or abandoned you may enqueue follow-up work.');
    }
}

/** A plain requeue of an undecided blocked stage task would re-run the worker outside the review. */
export function assertStageParentRequeueAllowed(meshId: string, taskId: string): void {
    const row = MeshRuntimeStore.getInstance().findQueueEntryById(meshId, taskId);
    if (!row || !isUndecidedStageBlock(row)) return;
    throw new Error(`stage_decision_pending: review-in-task task ${describeBlock(row)}. A requeue would re-run it outside its review; `
        + 'decide it with mesh_task_stage_decide (accept | revise_once | rereview | abandon) instead.');
}
