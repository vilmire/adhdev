import { createHash } from 'node:crypto';
import type { MeshTaskStageState } from '@adhdev/mesh-shared';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';
import type { StageRuntimePorts } from './stage-ports.js';
import { registerStageDiff } from './stage-diff-stream.js';
import { selectStageInputArtifacts } from './stage-state.js';
import { reduceStage, type StageEvent } from './stage-pipeline.js';
import { buildFinalReport, buildRevisionMemo } from './stage-synthesis.js';
import { peekStageReport } from './stage-report-stash.js';
import { classifyStageEffectFailure, type StageEffectFailureTracker } from './stage-effect-failures.js';

export function formatRevisionInputError(error: unknown): string {
    const raw = String((error as Error)?.message || error);
    if (raw.startsWith('revision_input_blocked:') || raw === 'stage_revision_stale_parent'
        || raw.startsWith('stage_decide_not_applied:') || /^review_input_busy\b/.test(raw)) {
        return raw;
    }
    const code = (error as { code?: string })?.code ?? raw;
    const reason = code && /^[a-z][a-z0-9_]+$/.test(code) ? code : '';
    const details = (error as { details?: Record<string, unknown> })?.details;
    let evidence = '';
    if ((reason === 'artifact_storage_budget_exceeded' || reason === 'review_diff_budget_invalid') && details && typeof details === 'object') {
        const parts: string[] = [];
        if (typeof details.scope === 'string' && /^[a-z0-9_]+$/.test(details.scope)) parts.push(`scope=${details.scope}`);
        if (typeof details.reason === 'string' && /^[a-z0-9_]+$/.test(details.reason)) parts.push(`reason=${details.reason}`);
        for (const [k, label] of [['currentBytes', 'usage'], ['deltaBytes', 'delta'], ['limitBytes', 'limit'], ['freeBytes', 'free'], ['reserveBytes', 'reserve'], ['minBytes', 'min'], ['maxBytes', 'max']] as const) {
            const v = details[k];
            if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) parts.push(`${label}=${v}`);
        }
        if (parts.length) evidence = ` (${parts.join(', ')})`;
    }
    const next = reason.startsWith('review_source_generated_producer')
        ? 'Restore signed vendor replay evidence for the pinned base and head, then retry revise_once.'
        : reason === 'review_source_generated_parity'
            ? 'Rebuild generated outputs to match signed vendor replay evidence for the pinned head, then retry revise_once.'
            : reason === 'review_input_dirty' || reason === 'review_input_hidden_changes'
                ? 'Clean or commit tracked changes in the registered checkout, then retry revise_once.'
                : reason === 'review_input_local_context_required'
                    ? 'Run revision dispatch on the mesh host that owns the registered writer checkout, then retry revise_once.'
                    : reason === 'secret_file_refused'
                        ? 'Remove secret-shaped content from the source diff before retrying revise_once.'
                        : reason === 'artifact_storage_budget_exceeded' || reason === 'review_diff_budget_invalid'
                            ? 'Restore artifact storage headroom, then retry revise_once.'
                            : 'Restore the registered checkout to the pinned stage head and verified stage evidence, then retry revise_once.';
    return `revision_input_blocked: ${reason || raw}${evidence}. ${next}`;
}

export async function prepareStageRevisionInput(
    ports: StageRuntimePorts,
    parent: MeshWorkQueueEntry,
    round: number,
): Promise<{ capturedDiffId?: string; inputArtifactIds: string[] }> {
    const st = parent.stageState!;
    let capturedDiffId: string | undefined;
    try {
        if (ports.git.diffStream && ports.queue.revisionDiffCurrent) {
            if (!ports.queue.revisionDiffCurrent(parent)) {
                const validatedWorkspace = ports.queue.validateRevisionCapture?.(parent);
                const workspace = validatedWorkspace || ports.workspaceOf(parent);
                const head = st.stageHeads.at(-1)?.rootSha ?? '';
                const originDaemonId = ports.artifactOrigin?.();
                if (!workspace || !head || !st.baseSha || !originDaemonId) {
                    throw new Error('review_diff_pin_required');
                }
                const operationKey = `diff-stage-${createHash('sha256').update(JSON.stringify([st.baseSha, head, round]), 'utf8').digest('hex').slice(0, 40)}`;
                capturedDiffId = ports.queue.findCapturedReviewDiff?.(parent, operationKey)
                    ?? (await registerStageDiff({
                        git: ports.git, artifacts: ports.artifacts, workspace, head, base: st.baseSha,
                        meshId: parent.meshId, taskId: parent.id, missionId: parent.missionId, round, originDaemonId,
                        operationKey, sourceGenerated: ports.sourceGenerated,
                    })).artifactId;
            } else if (st.artifacts.diff.length > 0) {
                ports.queue.validateRevisionCapture?.(parent);
            }
        }
        const nextDiff = capturedDiffId && !st.artifacts.diff.includes(capturedDiffId)
            ? [...st.artifacts.diff, capturedDiffId]
            : st.artifacts.diff;
        const inputArtifactIds = [
            ...selectStageInputArtifacts({ ...st, artifacts: { ...st.artifacts, diff: nextDiff } }),
            ...(st.workerArtifactIds ?? []).slice(-4),
        ];
        ports.queue.validateRevisionInput?.(parent, inputArtifactIds, capturedDiffId);
        return { ...(capturedDiffId ? { capturedDiffId } : {}), inputArtifactIds };
    } catch (error) {
        throw new Error(formatRevisionInputError(error));
    }
}

export async function executeDecideReviseOnce(opts: {
    ports: StageRuntimePorts;
    failures: StageEffectFailureTracker;
    iso: () => string;
    meshId: string;
    parentId: string;
    parent: MeshWorkQueueEntry;
    ownerDecisionId?: string;
}): Promise<{ ok: boolean; error?: string }> {
    const { ports, failures, iso, meshId, parentId, parent, ownerDecisionId } = opts;
    const recordRefusal = (error: unknown) => {
        const classified = classifyStageEffectFailure('send_revision', error);
        const refusalText = classified.definitePreDispatch ? classified.safeDetail : formatRevisionInputError(error);
        let updated: MeshWorkQueueEntry | null = null;
        ports.queue.mutate(meshId, parentId, current => {
            if (current.status !== 'blocked' || !current.stageState?.blockedReason) return;
            if (classified.definitePreDispatch) {
                current.stageState.blockedReason = 'revision_dispatch_failed';
                current.stageState.phaseSince = iso();
            }
            current.stageState.blockedDetail = refusalText.slice(0, 300);
            updated = current;
        });
        ports.events.progress(meshId, parentId, `stage: revise_once refused — ${refusalText}`);
        if (classified.definitePreDispatch && updated) {
            const u = updated as MeshWorkQueueEntry;
            const st = u.stageState!;
            const summary = peekStageReport(meshId, parentId)?.summary ?? 'Stage task finished.';
            const text = buildFinalReport({
                outcome: 'blocked', implementerSummary: summary, state: st, plan: u.stagePlan, skippedNoDiff: false, blockedDetail: st.blockedDetail,
                reviewerProvider: (st as MeshTaskStageState & { reviewerProvider?: string }).reviewerProvider,
            });
            ports.events.notifyParentTerminal(u, 'blocked', text);
        }
        return refusalText;
    };
    let prepared: { capturedDiffId?: string; inputArtifactIds: string[] };
    try {
        prepared = await prepareStageRevisionInput(ports, parent, parent.stageState!.round);
    } catch (e: any) {
        return { ok: false, error: recordRefusal(e) };
    }
    const event: StageEvent = { kind: 'decide_revise_once', at: iso(), ...(ownerDecisionId ? { ownerDecisionId } : {}) };
    const reviseReason = parent.stageState!.pendingRevision?.reason ?? 'review';
    const memo = buildRevisionMemo({
        reason: reviseReason, round: parent.stageState!.round, findings: parent.stageState!.openFindings ?? [],
        verdictArtifactIds: parent.stageState!.artifacts.verdict.slice(-1),
        selfCheckLog: reviseReason === 'self_check' ? 'see self-check artifact: ' + (parent.stageState!.artifacts.selfCheck.slice(-1)[0] ?? '') : undefined,
    });
    const sameSessionId = ports.queue.sessionAlive(parent.assignedSessionId) ? parent.assignedSessionId : undefined;
    if (ports.queue.dispatchRevision) {
        try {
            ports.queue.dispatchRevision(parent, memo, {
                ...(sameSessionId ? { sameSessionId } : {}),
                inputArtifactIds: prepared.inputArtifactIds,
                expectedRevision: parent.revision,
                expectedStatus: 'blocked',
                ...(prepared.capturedDiffId ? { capturedDiffId: prepared.capturedDiffId } : {}),
                applyStageState: e => {
                    if (!e.stagePlan || !e.stageState) return null;
                    const r = reduceStage(e.stagePlan, e.stageState, event);
                    return r.state === e.stageState ? null : r.state;
                },
            });
        } catch (e: any) {
            if (String(e?.message || e) === 'stage_revision_stale_parent') {
                return { ok: false, error: 'stage_decide_not_applied: parent changed before the decision was recorded' };
            }
            return { ok: false, error: recordRefusal(e) };
        }
        failures.clear(meshId, parentId, 'send_revision');
        ports.events.progress(meshId, parentId, `stage: revising (${reviseReason})`);
        return { ok: true };
    }
    const prevStatus = parent.status;
    const prevState = structuredClone(parent.stageState!);
    let applied = false;
    ports.queue.mutate(meshId, parentId, e => {
        if (!e.stagePlan || !e.stageState || e.status !== 'blocked' || e.revision !== parent.revision) return;
        const r = reduceStage(e.stagePlan, e.stageState, event);
        if (r.state === e.stageState) return;
        if (prepared.capturedDiffId && !r.state.artifacts.diff.includes(prepared.capturedDiffId)) {
            r.state.artifacts.diff.push(prepared.capturedDiffId);
        }
        r.state.originalMessage ??= e.message;
        e.stageState = r.state;
        e.status = 'assigned';
        applied = true;
    });
    if (!applied) {
        return { ok: false, error: 'stage_decide_not_applied: parent changed before the decision was recorded' };
    }
    try {
        ports.queue.requeueForRevision(ports.queue.get(meshId, parentId)!, memo, {
            ...(sameSessionId ? { sameSessionId } : {}),
            inputArtifactIds: prepared.inputArtifactIds,
        });
    } catch (e: any) {
        ports.queue.mutate(meshId, parentId, e => {
            e.status = prevStatus;
            e.stageState = prevState;
        });
        return { ok: false, error: recordRefusal(e) };
    }
    ports.queue.mutate(meshId, parentId, e => { delete e.stageState?.pendingRevision; });
    failures.clear(meshId, parentId, 'send_revision');
    ports.events.progress(meshId, parentId, `stage: revising (${reviseReason})`);
    return { ok: true };
}
