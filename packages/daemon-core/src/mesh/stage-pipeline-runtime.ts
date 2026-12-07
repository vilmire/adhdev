// Review-in-task: effect executor for the stage reducer (docs/design/2026-11-01-review-in-task.md §3–§8).
// All I/O goes through StageRuntimePorts (stage-ports.ts); production wiring is stage-ports-default.ts.
// The runtime never emits turn states — it reads what the ledger already committed and writes queue rows.

import { createHash } from 'node:crypto';
import { recoverPendingStageReview, type StageReviewRecoveryHost, type StageReviewRecoveryRequest } from './stage-review-recovery.js';
import { reviewIndependenceOf, type MeshReviewReport, type MeshStageArtifactFailure, type MeshTaskStageState } from '@adhdev/mesh-shared';
import { reduceStage, stageDecideRefusal, stageRoundCapStatus, type StageEffect, type StageEvent } from './stage-pipeline.js';
import { FINGERPRINT_V2, type StageArtifactRegisterResult, type StageRuntimePorts } from './stage-ports.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';
import { dropStageReport, peekStageReport } from './stage-report-stash.js';
import { buildFinalReport, buildReviewerMessage, buildRevisionMemo } from './stage-synthesis.js';
import { isStageBlockOverwritten, isStageChild, isStageParent, selectStageInputArtifacts } from './stage-state.js';
import { independenceRefusalExceeded } from './stage-independence.js';
import { registerStageDiff } from './stage-diff-stream.js';
import { executeDecideReviseOnce, prepareStageRevisionInput } from './stage-revision-input.js';
import { classifyStageEffectFailure, sanitizeEscalationDetail, StageEffectFailureTracker } from './stage-effect-failures.js';
import { isStageReviewAdmissionCeiling, isStageReviewAdmissionHold, STAGE_REVIEW_PRIOR_CHECKPOINT_PENDING, STAGE_REVIEW_SOURCE_SETTLEMENT_PENDING } from './mesh-queue-hold.js';

const STAGE_PARENT_ENDED = new Set(['completed', 'failed', 'blocked', 'cancelled']);

const SELF_CHECK_LOG_MAX = 60_000;
/** Queue-row inline ceiling when disk recovery write fails (honest fail-closed above this). */
const INLINE_EVIDENCE_MAX = 256_000;

type StageArtifactKind = 'diff' | 'self_check' | 'review_verdict';

function holdKey(operationKey: string, sha256: string): string {
    return `${operationKey}#${sha256}`;
}

function contentSha256(content: string): string {
    return createHash('sha256').update(content, 'utf8').digest('hex');
}

export type StageArtifactFailureRecordResult = {
    /** Full evidence is reachable via recovery file and/or inlineEvidence. */
    evidenceDurable: boolean
    hold: MeshStageArtifactFailure
};

/** Persist failure by opKey+digest; never claim preserved without durable body. */
function recordStageArtifactFailure(
    ports: StageRuntimePorts,
    meshId: string,
    parentId: string,
    kind: StageArtifactKind,
    art: Extract<StageArtifactRegisterResult, { ok: false }>,
    opts: {
        operationKey: string
        inspectionStatus?: string
        /** Full admission-bounded payload (not a truncated preview). */
        fullContent: string
        ext: string
        evidencePreview?: string
    },
): StageArtifactFailureRecordResult {
    const opKey = opts.operationKey;
    const sha256 = contentSha256(opts.fullContent);
    const bytes = Buffer.byteLength(opts.fullContent, 'utf8');
    let recoveryRelPath: string | undefined;
    let recoveryWriteFailed = false;
    let inlineEvidence: string | undefined;
    const written = ports.artifacts.writeRecovery?.({
        taskId: parentId,
        operationKey: opKey,
        content: opts.fullContent,
        ext: opts.ext,
    });
    if (written?.ok) {
        recoveryRelPath = written.relPath;
    } else {
        recoveryWriteFailed = true;
        // Last-resort durable body on the queue row when disk cannot hold it.
        // review_verdict is already admission-bounded by task-stages validation — always keep the
        // accepted body (may exceed INLINE_EVIDENCE_MAX) so restart can replay instead of
        // silently replacing the reviewer. Other kinds stay under the soft inline ceiling.
        if (kind === 'review_verdict' || bytes <= INLINE_EVIDENCE_MAX) inlineEvidence = opts.fullContent;
    }
    const preserved = !!(recoveryRelPath || inlineEvidence);
    const failure: MeshStageArtifactFailure = {
        kind,
        code: art.code,
        message: art.message.slice(0, 500),
        retryable: art.retryable && preserved,
        preserved,
        operationKey: opKey,
        evidenceSha256: sha256,
        evidenceBytes: bytes,
        ...(art.details || written && !written.ok
            ? {
                details: {
                    ...(art.details ?? {}),
                    ...(written && !written.ok
                        ? {
                            recoveryWrite: {
                                code: written.code,
                                message: written.message,
                                preserved: written.preserved === true,
                                ...(written.existingSha256 ? { existingSha256: written.existingSha256 } : {}),
                            },
                        }
                        : {}),
                },
            }
            : {}),
        ...(opts.inspectionStatus ? { inspectionStatus: opts.inspectionStatus } : {}),
        ...(recoveryRelPath ? { recoveryRelPath } : {}),
        ...(inlineEvidence ? { inlineEvidence } : {}),
        ...(recoveryWriteFailed ? { recoveryWriteFailed: true } : {}),
        evidencePreview: opts.evidencePreview?.slice(0, 200)
            ?? `${kind} hold op=${opKey} sha=${sha256.slice(0, 12)}`
                + (recoveryRelPath ? ` recovery=${recoveryRelPath}` : '')
                + (inlineEvidence ? ' inline=1' : '')
                + (recoveryWriteFailed && !inlineEvidence ? ' recovery_write_failed_no_body' : ''),
        at: new Date(ports.now()).toISOString(),
    };
    const key = holdKey(opKey, sha256);
    ports.queue.mutate(meshId, parentId, (e) => {
        if (!e.stageState) return;
        const next = { ...(e.stageState.artifactFailures ?? {}) };
        next[key] = failure;
        e.stageState.artifactFailures = next;
        e.stageState.lastArtifactFailure = failure;
    });
    return { evidenceDurable: preserved, hold: failure };
}

/** Clear only holds whose operationKey AND payload digest both match. */
function clearStageArtifactFailureOp(
    ports: StageRuntimePorts,
    meshId: string,
    parentId: string,
    operationKey: string,
    contentSha: string,
): void {
    const key = holdKey(operationKey, contentSha);
    ports.queue.mutate(meshId, parentId, (e) => {
        if (!e.stageState) return;
        const next = { ...(e.stageState.artifactFailures ?? {}) };
        if (!next[key] && !(e.stageState.lastArtifactFailure?.operationKey === operationKey
            && e.stageState.lastArtifactFailure?.evidenceSha256 === contentSha)) return;
        delete next[key];
        if (Object.keys(next).length) e.stageState.artifactFailures = next;
        else delete e.stageState.artifactFailures;
        if (e.stageState.lastArtifactFailure?.operationKey === operationKey
            && e.stageState.lastArtifactFailure?.evidenceSha256 === contentSha) {
            const remaining = Object.values(next);
            if (remaining.length) e.stageState.lastArtifactFailure = remaining[remaining.length - 1];
            else delete e.stageState.lastArtifactFailure;
        }
    });
}

function clearStageArtifactFailureOpOnState(state: MeshTaskStageState, operationKey: string, contentSha: string): void {
    const key = holdKey(operationKey, contentSha);
    if (!state.artifactFailures?.[key] && !(state.lastArtifactFailure?.operationKey === operationKey
        && state.lastArtifactFailure?.evidenceSha256 === contentSha)) return;
    const next = { ...(state.artifactFailures ?? {}) };
    delete next[key];
    if (Object.keys(next).length) state.artifactFailures = next;
    else delete state.artifactFailures;
    if (state.lastArtifactFailure?.operationKey === operationKey
        && state.lastArtifactFailure?.evidenceSha256 === contentSha) {
        const remaining = Object.values(next);
        if (remaining.length) state.lastArtifactFailure = remaining[remaining.length - 1];
        else delete state.lastArtifactFailure;
    }
}

function sanitizeChildIdForOpKey(childId: string): string {
    return childId.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 48);
}

function reviewVerdictHoldsForChild(state: MeshTaskStageState, childId: string): MeshStageArtifactFailure[] {
    const needle = sanitizeChildIdForOpKey(childId);
    return Object.values(state.artifactFailures ?? {}).filter(
        (h) => h.kind === 'review_verdict' && h.operationKey.includes(needle),
    );
}

function resolveHeldEvidenceBody(
    ports: StageRuntimePorts,
    parentId: string,
    hold: MeshStageArtifactFailure,
): string | null {
    if (hold.inlineEvidence) return hold.inlineEvidence;
    if (!ports.artifacts.readRecovery || !hold.evidenceSha256) return null;
    return ports.artifacts.readRecovery({
        taskId: parentId,
        operationKey: hold.operationKey,
        sha256: hold.evidenceSha256,
    });
}

/** True only when recovered bytes are bit-identical to the parked hold (sha + byte count). */
function recoveredEvidenceMatchesHold(body: string, hold: MeshStageArtifactFailure): boolean {
    const actualSha = contentSha256(body);
    const actualBytes = Buffer.byteLength(body, 'utf8');
    if (actualSha !== hold.evidenceSha256) return false;
    if (typeof hold.evidenceBytes === 'number' && actualBytes !== hold.evidenceBytes) return false;
    return true;
}

/** Annotate hold with structured corrupt-recovery block; never clear or replace the original digest key. */
function markCorruptReviewRecovery(
    ports: StageRuntimePorts,
    meshId: string,
    parentId: string,
    hold: MeshStageArtifactFailure,
    body: string,
): void {
    const actualSha = contentSha256(body);
    const actualBytes = Buffer.byteLength(body, 'utf8');
    const key = holdKey(hold.operationKey, hold.evidenceSha256);
    ports.queue.mutate(meshId, parentId, (e) => {
        if (!e.stageState?.artifactFailures?.[key]) return;
        const cur = e.stageState.artifactFailures[key]!;
        cur.details = {
            ...(cur.details ?? {}),
            corruptRecovery: {
                expectedSha256: hold.evidenceSha256,
                actualSha256: actualSha,
                expectedBytes: hold.evidenceBytes,
                actualBytes,
                at: new Date(ports.now()).toISOString(),
            },
        };
        e.stageState.lastArtifactFailure = cur;
    });
}

function parseHeldReviewPayload(body: string): {
    review: MeshReviewReport
    independenceUsed?: 'different_provider' | 'fresh_session_fallback'
} | null {
    try {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return null;
        const {
            round: _round,
            reviewTaskId: _reviewTaskId,
            independenceUsed,
            ...rest
        } = parsed;
        const review = rest as unknown as MeshReviewReport;
        if (!review || typeof review.verdict !== 'string' || !Array.isArray(review.findings)
            || !Array.isArray(review.checked) || !Array.isArray(review.notChecked)) return null;
        const used =
            independenceUsed === 'different_provider' || independenceUsed === 'fresh_session_fallback'
                ? independenceUsed
                : undefined;
        return { review, ...(used ? { independenceUsed: used } : {}) };
    } catch {
        return null;
    }
}

/**
 * create_review_child failures that retrying cannot fix: the required input evidence is unauthorized, gone or
 * changed. Everything else (busy checkout, missing local context, a raced parent) is retried on the next tick.
 */
function sameStageOwner(before: MeshWorkQueueEntry, after: MeshWorkQueueEntry): boolean {
    return after.status === 'assigned' && !after.stageState?.released
        && before.attemptId === after.attemptId && before.dispatchNonce === after.dispatchNonce
        && before.assignedSessionId === after.assignedSessionId && before.assignedNodeId === after.assignedNodeId
        && before.assignedProviderType === after.assignedProviderType
        && JSON.stringify(before.ownershipScope) === JSON.stringify(after.ownershipScope);
}

function sameStageSource(before: MeshWorkQueueEntry, after: MeshWorkQueueEntry): boolean {
    const st = before.stageState, current = after.stageState;
    return sameStageOwner(before, after) && !!st && !!current
        && current.phase === st.phase && current.round === st.round
        && st.baseSha === current.baseSha && st.stageHeads.at(-1)?.rootSha === current.stageHeads.at(-1)?.rootSha;
}

const isPendingBlockedRelease = (st: MeshTaskStageState): boolean => isStageReviewAdmissionCeiling(st) || (st.phase === 'done' && !!st.blockedReason);

const SOURCE_SETTLEMENT_PENDING = 'review_input_busy: source writer settlement pending';
const PRIOR_CHECKPOINT_PENDING = 'stage_review_writer_checkpoint_pending';
const reviewAdmissionHolds = {
    [SOURCE_SETTLEMENT_PENDING]: {
        reason: STAGE_REVIEW_SOURCE_SETTLEMENT_PENDING,
        resolution: 'Verify settlement evidence for the bound source writer on the mesh host.',
    },
    [PRIOR_CHECKPOINT_PENDING]: {
        reason: STAGE_REVIEW_PRIOR_CHECKPOINT_PENDING,
        resolution: 'Verify the previous reviewer checkpoint on the mesh host.',
    },
};
export class StagePipelineRuntime {
    /** Parents with an effect chain in flight (serializes per parent; events arriving meanwhile queue behind it). */
    private readonly chains = new Map<string, Promise<void>>();
    /** Prepared reviewer workspaces by review child id; released when the child ends (or is cancelled). In-memory: a daemon restart leaves them to the light-workspace sweep. */
    private readonly reviewerWorkspaces = new Map<string, { release(): Promise<void> }>();
    private readonly failures = new StageEffectFailureTracker();
    constructor(private readonly ports: StageRuntimePorts) {}

    private iso(): string { return new Date(this.ports.now()).toISOString(); }
    private key(meshId: string, taskId: string) { return `${meshId}\u0000${taskId}`; }

    /** Run `fn` after any in-flight work for this parent; resolves when done. */
    private serial(meshId: string, taskId: string, fn: () => Promise<void>): Promise<void> {
        const k = this.key(meshId, taskId);
        const next = (this.chains.get(k) ?? Promise.resolve()).then(fn, fn).catch(() => undefined);
        this.chains.set(k, next);
        void next.finally(() => { if (this.chains.get(k) === next) this.chains.delete(k); });
        return next;
    }

    /** Same per-parent chain as claims/reports/resume; v1 repairs a pending child, v2 resumes a terminal-blocked parent. */
    async recoverPendingReview(request: StageReviewRecoveryRequest, host: StageReviewRecoveryHost) {
        let result: Awaited<ReturnType<typeof recoverPendingStageReview>> | undefined;
        let error: unknown;
        await this.serial(request.meshId, request.parentTaskId, async () => {
            try {
                result = await recoverPendingStageReview(request, host, this.ports);
                if (!request.dryRun) this.failures.clear(request.meshId, request.parentTaskId);
            } catch (e) { error = e; }
        });
        if (error) throw error;
        if (!result) throw new Error('review_recovery_unavailable');
        return result;
    }

    /** Settle every in-flight chain (tests / shutdown). */
    async idle(): Promise<void> { while (this.chains.size) await Promise.all([...this.chains.values()]); }

    // ── entry points ────────────────────────────────────────────────

    /** A held `completed` terminal arrived for an implementing/revising stage parent. */
    onImplCompleted(meshId: string, parentId: string, attemptId?: string): Promise<void> {
        return this.serial(meshId, parentId, async () => {
            const parent = this.ports.queue.get(meshId, parentId);
            if (!parent || !isStageParent(parent) || parent.stageState!.released) return;
            const phase = parent.stageState!.phase;
            if (phase !== 'implementing' && phase !== 'revising') return;
            if (parent.attemptId && parent.attemptId !== attemptId) return;
            const workspace = this.ports.workspaceOf(parent);
            let head: string | null = null;
            let base = parent.stageState!.baseSha || null;
            let hasDiff = true;
            if (workspace) {
                base ??= await this.ports.git.baseSha(workspace);
                head = await this.ports.git.headSha(workspace);
                if (base && head) hasDiff = base !== head;
            }
            const stash = peekStageReport(meshId, parentId);
            if (!this.ports.git.diffStream && workspace && hasDiff && base && head) await this.registerDiff(parentId, workspace, base, head);
            await this.apply(meshId, parentId, { kind: 'impl_completed', hasDiff, ...(attemptId ? { attemptId } : {}), ...(head ? { headSha: head } : {}), at: this.iso() }, state => {
                if (base && !state.baseSha) state.baseSha = base;
                if (stash?.artifactIds?.length) state.workerArtifactIds = [...new Set([...(state.workerArtifactIds ?? []), ...stash.artifactIds])].slice(-8);
            }, current => sameStageSource(parent, current));
        });
    }

    /** A review child reached a terminal status (called from the terminal choke point's post-commit hook). */
    onChildTerminal(meshId: string, childId: string): Promise<void> {
        const child = this.ports.queue.get(meshId, childId);
        if (!child || !isStageChild(child)) return Promise.resolve();
        const parentId = child.parentTaskId!;
        return this.serial(meshId, parentId, async () => {
            let preserveCheckout = false;
            try {
                const parent = this.ports.queue.get(meshId, parentId);
                if (!parent || !isStageParent(parent)) return;
                // A parent that already ended (or was released) takes no further rounds: cancelling an orphaned
                // review child must not start a new review for a finished task.
                if (STAGE_PARENT_ENDED.has(parent.status) || parent.stageState!.released) return;
                const st = parent.stageState!;
                if (st.phase !== 'reviewing' && st.phase !== 'awaiting_review') return;
                if (!st.reviewTaskIds.includes(childId) || st.reviewTaskIds[st.reviewTaskIds.length - 1] !== childId) return; // a superseded child
                const fresh = this.ports.queue.get(meshId, childId)!;
                // A child from an earlier round already delivered its outcome; after a rereview/revision whose
                // new child could not be created it is still the last id, and must never judge the new round.
                if (typeof fresh.stageRound === 'number' && fresh.stageRound !== st.round) return;
                if (fresh.status !== 'completed' && this.ports.queue.reviewReplacementReady?.(parent) === false) {
                    preserveCheckout = true;
                    return;
                }
                const report = peekStageReport(meshId, childId);
                const independenceUsed = reviewIndependenceOf(fresh.review ?? {}) === 'fresh_session' ? 'fresh_session_fallback' as const : 'different_provider' as const;
                if (fresh.status === 'completed' && this.ports.queue.reviewInputValid?.(parent, fresh) === false) {
                    dropStageReport(meshId, childId);
                    await this.apply(meshId, parentId, { kind: 'reviewer_integrity_unverifiable', childTaskId: childId, at: this.iso() });
                    return;
                }
                // §11 (fail closed): a read-lease reviewer must leave the checkout exactly as it found it. No baseline, an
                // unreadable current fingerprint, or any difference all void the verdict. Light-workspace reviewers are exempt.
                if (!fresh.reviewerWorkspace && fresh.status === 'completed') {
                    const workspace = this.ports.workspaceOf(parent);
                    // A baseline written before the fingerprint format changed carries no version line: verify it in
                    // its own (stricter) format rather than voiding a review that was already in flight.
                    const legacyBaseline = !!st.reviewFingerprint && !st.reviewFingerprint.startsWith(`${FINGERPRINT_V2}\n`);
                    const now = workspace ? await this.safeFingerprint(workspace, legacyBaseline) : null;
                    if (!st.reviewFingerprint || st.reviewFingerprintUnavailable || !now) {
                        dropStageReport(meshId, childId);
                        await this.apply(meshId, parentId, { kind: 'reviewer_integrity_unverifiable', childTaskId: childId, at: this.iso() });
                        return;
                    }
                    if (now !== st.reviewFingerprint) {
                        dropStageReport(meshId, childId);
                        await this.apply(meshId, parentId, { kind: 'reviewer_mutated_source', childTaskId: childId, at: this.iso() });
                        return;
                    }
                }
                // Restart path: stash may be gone — replay a parked review_verdict hold before treating as unavailable.
                if (fresh.status === 'completed') {
                    const replay = await this.tryReplayHeldReviewVerdict(meshId, parentId, childId, fresh);
                    if (replay !== 'none') return;
                }
                if (fresh.status === 'completed' && report?.review) {
                    // Include child id so a replacement reviewer success cannot erase an unrecovered prior hold.
                    const verdictOpKey = `review_verdict-r${st.round}-${sanitizeChildIdForOpKey(childId)}`;
                    const verdictContent = JSON.stringify({ round: st.round, reviewTaskId: childId, independenceUsed, ...report.review }, null, 2);
                    const verdictArt = this.ports.artifacts.register({
                        meshId, ...(parent.missionId ? { missionId: parent.missionId } : {}), taskId: parentId, kind: 'review_verdict',
                        title: `Review verdict r${st.round}: ${report.review.verdict}`, ext: '.json',
                        content: verdictContent,
                        operationKey: verdictOpKey,
                    });
                    if (!verdictArt.ok) {
                        // Full review JSON via writeRecovery/inline on the queue row; never replace the reviewer.
                        const recorded = recordStageArtifactFailure(this.ports, meshId, parentId, 'review_verdict', verdictArt, {
                            inspectionStatus: report.review.verdict,
                            operationKey: verdictOpKey,
                            fullContent: verdictContent,
                            ext: '.json',
                            evidencePreview: `review_verdict=${report.review.verdict} findings=${report.review.findings?.length ?? 0}`,
                        });
                        this.ports.events.progress(
                            meshId,
                            parentId,
                            `stage: verdict artifact failed (${verdictArt.code}): ${verdictArt.message}` +
                                (recorded.evidenceDurable
                                    ? `; review evidence parked for durable replay (verdict=${report.review.verdict})`
                                    : `; recovery write failed and body not durable — recoverable block, not replacing reviewer (verdict=${report.review.verdict})`),
                        );
                        // Keep process-local stash as a best-effort secondary copy until replay succeeds.
                        return;
                    }
                    dropStageReport(meshId, childId);
                    const verdictSha = contentSha256(verdictContent);
                    await this.apply(meshId, parentId, {
                        kind: 'review_verdict', childTaskId: childId, report: report.review, independenceUsed,
                        ...(fresh.assignedSessionId ? { reviewerSessionId: fresh.assignedSessionId } : {}), at: this.iso(),
                    }, state => {
                        clearStageArtifactFailureOpOnState(state, verdictOpKey, verdictSha);
                        state.artifacts.verdict.push(verdictArt.artifactId);
                        (state as MeshTaskStageState & { reviewerProvider?: string }).reviewerProvider = fresh.assignedProviderType;
                    });
                    return;
                }
                if (fresh.status === 'cancelled' && st.phase === 'awaiting_review' && fresh.cancelReason?.startsWith('stage_')) return;
                // Unresolved review_verdict hold (even without body) must not be silently replaced.
                if (reviewVerdictHoldsForChild(st, childId).length) {
                    this.ports.events.progress(
                        meshId,
                        parentId,
                        'stage: review verdict hold still unresolved — recoverable block, not replacing reviewer',
                    );
                    return;
                }
                await this.apply(meshId, parentId, { kind: 'reviewer_unavailable', childTaskId: childId, at: this.iso() });
            } finally {
                const current = this.ports.queue.get(meshId, parentId);
                const state = current?.stageState;
                const needsReplay = state && !state.released && !STAGE_PARENT_ENDED.has(current.status)
                    && state.reviewTaskIds.at(-1) === childId && reviewVerdictHoldsForChild(state, childId).length > 0;
                if (!preserveCheckout && !needsReplay) await this.releaseReviewerWorkspace(childId, child.reviewerWorkspace?.path);
            }
        });
    }

    /**
     * Replay a parked review_verdict hold (queue inlineEvidence and/or recovery file) after stash loss.
     * Returns 'applied' | 'pending' (still held, do not replace reviewer) | 'none'.
     */
    private async tryReplayHeldReviewVerdict(
        meshId: string,
        parentId: string,
        childId: string,
        child: MeshWorkQueueEntry,
    ): Promise<'applied' | 'pending' | 'none'> {
        const parent = this.ports.queue.get(meshId, parentId);
        if (!parent?.stageState) return 'none';
        const holds = reviewVerdictHoldsForChild(parent.stageState, childId);
        if (!holds.length) return 'none';
        const hold = holds[holds.length - 1]!;
        const body = resolveHeldEvidenceBody(this.ports, parentId, hold);
        if (!body) {
            this.ports.events.progress(
                meshId,
                parentId,
                `stage: review verdict hold op=${hold.operationKey} has no durable body — recoverable block, not replacing reviewer`,
            );
            return 'pending';
        }
        // Integrity gate: never parse/register/apply bytes that do not match the parked digest.
        if (!recoveredEvidenceMatchesHold(body, hold)) {
            markCorruptReviewRecovery(this.ports, meshId, parentId, hold, body);
            this.ports.events.progress(
                meshId,
                parentId,
                `stage: review verdict hold op=${hold.operationKey} recovered body digest mismatch — corrupt recovery block, original hold preserved`,
            );
            return 'pending';
        }
        const parsed = parseHeldReviewPayload(body);
        if (!parsed) {
            this.ports.events.progress(
                meshId,
                parentId,
                `stage: review verdict hold op=${hold.operationKey} body is not replayable JSON — recoverable block, not replacing reviewer`,
            );
            return 'pending';
        }
        const independenceUsed = parsed.independenceUsed
            ?? (reviewIndependenceOf(child.review ?? {}) === 'fresh_session' ? 'fresh_session_fallback' as const : 'different_provider' as const);
        const verdictArt = this.ports.artifacts.register({
            meshId,
            ...(parent.missionId ? { missionId: parent.missionId } : {}),
            taskId: parentId,
            kind: 'review_verdict',
            title: `Review verdict r${parent.stageState.round}: ${parsed.review.verdict}`,
            ext: '.json',
            content: body,
            operationKey: hold.operationKey,
        });
        if (!verdictArt.ok) {
            // Refresh the hold (same digest) but never replace the reviewer.
            recordStageArtifactFailure(this.ports, meshId, parentId, 'review_verdict', verdictArt, {
                inspectionStatus: parsed.review.verdict,
                operationKey: hold.operationKey,
                fullContent: body,
                ext: '.json',
                evidencePreview: `review_verdict_replay=${parsed.review.verdict}`,
            });
            this.ports.events.progress(
                meshId,
                parentId,
                `stage: review verdict replay register failed (${verdictArt.code}) — hold retained for retry`,
            );
            return 'pending';
        }
        dropStageReport(meshId, childId);
        const verdictSha = hold.evidenceSha256;
        await this.apply(meshId, parentId, {
            kind: 'review_verdict',
            childTaskId: childId,
            report: parsed.review,
            independenceUsed,
            ...(child.assignedSessionId ? { reviewerSessionId: child.assignedSessionId } : {}),
            at: this.iso(),
        }, state => {
            clearStageArtifactFailureOpOnState(state, hold.operationKey, verdictSha);
            state.artifacts.verdict.push(verdictArt.artifactId);
            (state as MeshTaskStageState & { reviewerProvider?: string }).reviewerProvider = child.assignedProviderType;
        });
        return 'applied';
    }

    /** A review child was claimed (phase awaiting_review → reviewing). */
    onChildClaimed(meshId: string, childId: string): Promise<void> {
        const child = this.ports.queue.get(meshId, childId);
        if (!child || !isStageChild(child)) return Promise.resolve();
        return this.serial(meshId, child.parentTaskId!, async () => {
            await this.apply(meshId, child.parentTaskId!, {
                kind: 'review_started', childTaskId: childId, ...(child.assignedSessionId ? { reviewerSessionId: child.assignedSessionId } : {}), at: this.iso(),
            });
        });
    }

    /** Ceiling sweep + restart resume (§8.3, §8.4). Safe to call repeatedly. */
    async tick(): Promise<void> {
        await this.promoteIndependenceFallbacks();
        for (const parent of this.ports.queue.listStageParents()) {
            const st = parent.stageState!;
            // Never block the housekeeping tick on a long self-check; skip parents with work already in flight.
            if (this.chains.has(this.key(parent.meshId, parent.id))) continue;
            if (parent.status === 'assigned' && isPendingBlockedRelease(st)) {
                void this.serial(parent.meshId, parent.id, () => this.resumeOne(parent.meshId, parent.id));
                continue;
            }
            if (st.released || st.phase === 'done') continue;
            const age = this.ports.now() - Date.parse(st.startedAt);
            if (age > this.ports.pipelineCeilingMs()) {
                // Do not ceiling-block over a parked review_verdict body — resume/replay instead of replacing evidence.
                const pendingVerdict = Object.values(st.artifactFailures ?? {}).some(
                    (h) => h.kind === 'review_verdict' && !!(h.inlineEvidence || h.recoveryRelPath),
                );
                const settledLegacyHandoff = st.phase === 'awaiting_review' && st.round === 1
                    && st.selfCheck === 'passed' && st.artifacts.selfCheck.length > 0 && !st.reviewTaskIds.length && !st.artifacts.diff.length
                    && this.ports.queue.reviewWriterSettled?.(parent) === true;
                if (!pendingVerdict && !settledLegacyHandoff) {
                    void this.serial(parent.meshId, parent.id, async () => {
                        const current = this.ports.queue.get(parent.meshId, parent.id);
                        if (!current?.stageState || current.stageState.released || STAGE_PARENT_ENDED.has(current.status)
                            || this.ports.now() - Date.parse(current.stageState.startedAt) <= this.ports.pipelineCeilingMs()) return;
                        const child = this.currentReviewChild(current);
                        const wait = current.status === 'assigned' && current.stageState.phase === 'awaiting_review' && !child
                            ? this.reviewAdmissionWait(current, current.hold?.reason === STAGE_REVIEW_SOURCE_SETTLEMENT_PENDING) : undefined;
                        const hold = wait && reviewAdmissionHolds[wait];
                        await this.apply(current.meshId, current.id, { kind: 'ceiling', at: this.iso() }, state => {
                            if (hold) state.blockedDetail = `${hold.reason}: ${hold.resolution}`;
                        });
                    });
                    continue;
                }
            }
            void this.serial(parent.meshId, parent.id, () => this.resumeOne(parent.meshId, parent.id));
        }
    }

    /**
     * R2: promote a review child to the `fresh_session` fallback once it has been refused ONLY for
     * `review_independence_required` for the fallback window (tracked by stage-independence.ts).
     */
    async promoteIndependenceFallbacks(): Promise<number> {
        let promoted = 0;
        for (const parent of this.ports.queue.listStageParents()) {
            const st = parent.stageState!;
            if (parent.stagePlan!.independence !== 'fresh_session_ok' || st.phase !== 'awaiting_review') continue;
            const child = this.currentReviewChild(parent);
            if (!child || child.status !== 'pending' || child.review?.independence === 'fresh_session') continue;
            if (!independenceRefusalExceeded(child.id, this.ports.now())) continue;
            this.ports.queue.setChildIndependence(parent.meshId, child.id, 'fresh_session');
            this.ports.events.progress(parent.meshId, parent.id, 'stage: no other-provider reviewer available — falling back to a fresh same-provider session');
            promoted++;
        }
        return promoted;
    }

    private isDispatchActive(
        current: MeshWorkQueueEntry,
        effect: Extract<StageEffect, { kind: 'send_revision' | 'create_review_child' }>,
    ): boolean {
        if (this.ports.queue.stageDispatchActive?.(current, effect.kind, effect.round) === true) return true;
        if (current.assignedSessionId && this.ports.writerActivity?.(current.assignedSessionId) === 'GENERATING') return true;
        if (effect.kind === 'create_review_child' && current.stageState) {
            for (const cid of current.stageState.reviewTaskIds) {
                const c = this.ports.queue.get(current.meshId, cid);
                if (c?.stageRound === effect.round && (c.status === 'pending' || c.status === 'assigned')) return true;
            }
        }
        return false;
    }

    private async resumeOne(meshId: string, parentId: string): Promise<void> {
        const parent = this.ports.queue.get(meshId, parentId);
        if (!parent || !isStageParent(parent) || STAGE_PARENT_ENDED.has(parent.status)) return;
        const st = parent.stageState!;
        if (parent.status === 'assigned' && isPendingBlockedRelease(st)) {
            // Finish interrupted blocked release effects if the process stopped before committing the terminal.
            await this.runEffects(meshId, parentId, [{ kind: 'cancel_review_children' }, { kind: 'release', status: 'blocked', ...(st.blockedReason ? { blockedReason: st.blockedReason } : {}) }]);
        } else if (st.phase === 'self_checking') await this.runEffects(meshId, parentId, [{ kind: 'run_self_check' }]);
        else if (parent.status === 'assigned' && !st.released && st.phase === 'revising'
            && (!!st.pendingRevision || (!!parent.attemptId && !!st.handledAttemptIds?.includes(parent.attemptId)))) {
            const reason = st.pendingRevision?.reason
                ?? (st.selfCheck === 'failed' && (!st.openFindings?.length || (st.stageHeads.at(-1)?.round ?? 0) > st.round) ? 'self_check' as const : 'review' as const);
            await this.runEffects(meshId, parentId, [{ kind: 'send_revision', reason, round: st.round }]);
        } else if (st.phase === 'awaiting_review' || st.phase === 'reviewing') {
            const child = this.currentReviewChild(parent);
            if (!child) {
                // No child for THIS round yet (none at all, or only an earlier round's): create it.
                await this.runEffects(meshId, parentId, [{ kind: 'create_review_child', round: st.round }]);
            }
            else if (child.status === 'completed' || child.status === 'failed' || child.status === 'blocked' || child.status === 'cancelled') {
                void this.onChildTerminal(meshId, child.id);
            }
        }
        else if (st.phase === 'revising' && parent.status === 'assigned'
            && !!parent.attemptId && !!st.handledAttemptIds?.includes(parent.attemptId)) {
            // An assigned revising parent still holding an already-handled attemptId never
            // completed requeueForRevision (e.g. crashed before send_revision or hit a prior error).
            const reason = st.lastVerdict === 'changes_requested'
                ? 'review'
                : st.selfCheck === 'failed'
                    ? 'self_check'
                    : 'review';
            const effect: Extract<StageEffect, { kind: 'send_revision' }> = { kind: 'send_revision', reason, round: st.round };
            if (!this.isDispatchActive(parent, effect)) {
                await this.runEffects(meshId, parentId, [effect]);
            }
        }
    }

    private currentReviewChild(parent: MeshWorkQueueEntry): MeshWorkQueueEntry | null {
        const stage = parent.stageState!;
        const last = stage.reviewTaskIds.at(-1);
        const child = last ? this.ports.queue.get(parent.meshId, last) : null;
        if (child && (typeof child.stageRound !== 'number' || child.stageRound === stage.round)) return child;
        return null;
    }

    private reviewAdmissionWait(parent: MeshWorkQueueEntry, needsWriterProof = false): keyof typeof reviewAdmissionHolds | undefined {
        if (this.ports.queue.reviewReplacementReady?.(parent) === false) return PRIOR_CHECKPOINT_PENDING;
        if (needsWriterProof ? !this.ports.queue.reviewWriterSettled?.(parent)
            : parent.attemptId && this.ports.queue.reviewWriterSettled?.(parent) === false) return SOURCE_SETTLEMENT_PENDING;
    }

    private updateReviewAdmissionHold(parent: MeshWorkQueueEntry, wait?: keyof typeof reviewAdmissionHolds): void {
        const next = wait && reviewAdmissionHolds[wait];
        if (next ? parent.hold && (!isStageReviewAdmissionHold(parent.hold) || parent.hold.reason === next.reason)
            : !isStageReviewAdmissionHold(parent.hold)) return;
        this.ports.queue.mutate(parent.meshId, parent.id, current => {
            if (!sameStageSource(parent, current) || current.stageState!.phase !== 'awaiting_review'
                || current.hold?.reason !== parent.hold?.reason) return;
            if (next) current.hold = { reason: next.reason, since: this.iso(), blockingTaskIds: [], detail: {
                message: 'Managed review will retry on reconciliation.',
                resolution: next.resolution,
            } };
            else delete current.hold;
        });
    }

    /** `mesh_task_stage_decide` (§9.4) on a blocked stage parent. */
    decide(meshId: string, parentId: string, action: 'accept' | 'revise_once' | 'rereview' | 'abandon', note?: string, opts?: { ownerDecisionId?: string }): Promise<{ ok: boolean; error?: string }> {
        let result: { ok: boolean; error?: string } = { ok: true };
        return this.serial(meshId, parentId, async () => {
            // serial() swallows a throw, so a refused write (writer_checkpoint_pending while the
            // attempt is still stopping) must surface here, or the caller hears success with
            // nothing changed (live 2026-11-06: c1cdb3f7 rereview).
            try {
                let parent = this.ports.queue.get(meshId, parentId);
                if (!parent || !isStageParent(parent)) { result = { ok: false, error: 'not_a_stage_task' }; return; }
                if (action === 'rereview' && parent.stageState!.blockedReason === 'stage_pipeline_ceiling'
                    && parent.stageState!.selfCheck === 'passed' && parent.assignedSessionId
                    && this.ports.writerActivity?.(parent.assignedSessionId) === 'UNKNOWN') {
                    result = { ok: false, error: 'review_ceiling_recovery_required' };
                    return;
                }
                // A late `completed` overwrote the review's `blocked` (before isStageBlockLocked):
                // restore the review's verdict so the decision runs exactly as on a blocked row.
                if (isStageBlockOverwritten(parent)) {
                    parent = this.ports.queue.mutate(meshId, parentId, e => { e.status = 'blocked'; }) ?? parent;
                    this.ports.events.progress(meshId, parentId, 'restored the review block a late completion had overwritten');
                }
                // Review is opt-in (2026-11-08): a review that never started — parked on its pin, quota-gated,
                // or waiting for a reviewer that cannot claim it — must not hold the work hostage. The
                // coordinator may accept (skip the review) or abandon such a task without the review running.
                const pendingChild = parent.status === 'assigned' && parent.stageState!.phase === 'awaiting_review'
                    ? this.ports.queue.get(meshId, parent.stageState!.reviewTaskIds.at(-1) ?? '') : null;
                // Never started = never claimed. A child already cancelled unclaimed also qualifies: rc.109 cancelled
                // the child but left the parent held (live 2026-11-08, d495d612), and a retry must finish the job.
                const reviewNeverStarted = !!pendingChild && !pendingChild.assignedSessionId
                    && (pendingChild.status === 'pending' || pendingChild.status === 'cancelled');
                if ((action === 'accept' || action === 'abandon') && reviewNeverStarted) {
                    // Release the stage row FIRST: until it is released every `completed` on a stage parent is
                    // held for the pipeline (shouldHoldStageTerminal), so the commit would silently not land.
                    const lifted = this.ports.queue.mutate(meshId, parentId, e => {
                        e.stageState!.released = true;
                        e.stageState!.phase = 'done';
                        e.stageState!.phaseSince = this.iso();
                    }) ?? parent;
                    // Settle the parent before the child, so the child's terminal hook finds a finished parent and
                    // does not react to the cancelled review (e.g. by queueing a replacement reviewer).
                    if (action === 'accept') {
                        this.ports.queue.commitParent(lifted, 'completed', { finalSummary: `Accepted by coordinator without review${note ? `: ${note}` : ''}` }, 'stage_decide:accept_unreviewed');
                        this.ports.events.implementerFinished?.(lifted);
                        dropStageReport(meshId, parentId);
                    } else {
                        this.ports.queue.cancel(meshId, parentId, `stage_decide:abandon${note ? `: ${note}` : ''}`);
                    }
                    if (pendingChild!.status === 'pending') this.ports.queue.cancel(meshId, pendingChild!.id, `stage_decide:${action}: review skipped before it started`);
                    const after = this.ports.queue.get(meshId, parentId);
                    const expected = action === 'accept' ? 'completed' : 'cancelled';
                    if (after && after.status !== expected) result = { ok: false, error: `stage_decide_not_applied: task is ${after.status}` };
                    return;
                }
                if (parent.status !== 'blocked' || !parent.stageState!.blockedReason) { result = { ok: false, error: 'stage_task_not_blocked' }; return; }
                if (action === 'accept' || action === 'abandon') {
                    if (action === 'accept') {
                        // Clearing the reason marks the block decided, so it can never be reopened as overwritten.
                        parent = this.ports.queue.mutate(meshId, parentId, e => { delete e.stageState!.blockedReason; delete e.stageState!.blockedDetail; delete e.stageState!.pendingRevision; }) ?? parent;
                        this.ports.queue.commitParent(parent, 'completed', { finalSummary: `Accepted by coordinator${note ? `: ${note}` : ''}` }, 'stage_decide:accept');
                    } else {
                        this.ports.queue.cancel(meshId, parentId, `stage_decide:abandon${note ? `: ${note}` : ''}`);
                    }
                    return;
                }
                // Round cap: one more round past the automatic budget at most, then only with an owner answer.
                // Checked before the row reopens, so a refusal leaves it blocked and decidable.
                const ownerDecisionId = opts?.ownerDecisionId?.trim() || undefined;
                if (ownerDecisionId) {
                    const denied = this.ports.queue.ownerRoundGrantRefusal
                        ? this.ports.queue.ownerRoundGrantRefusal(parent, ownerDecisionId)
                        : 'stage_owner_decision_unverifiable: this daemon cannot verify owner decisions';
                    if (denied) { result = { ok: false, error: denied }; return; }
                }
                const refusal = stageDecideRefusal(parentId, parent.stagePlan!, parent.stageState!, action, ownerDecisionId);
                if (refusal) {
                    this.ports.events.progress(meshId, parentId, `stage: ${action} refused — round cap reached`);
                    result = { ok: false, error: refusal };
                    return;
                }
                if (action === 'revise_once') {
                    result = await executeDecideReviseOnce({
                        ports: this.ports, failures: this.failures, iso: () => this.iso(),
                        meshId, parentId, parent, ownerDecisionId,
                    });
                    return;
                }
                // Persist the reopen, round and grant together so a restart sees a driveable stage.
                const reopened = await this.apply(meshId, parentId,
                    { kind: 'decide_rereview', at: this.iso(), ...(ownerDecisionId ? { ownerDecisionId } : {}) },
                    undefined, current => current.status === 'blocked' && current.revision === parent!.revision);
                if (!reopened) {
                    result = { ok: false, error: 'stage_decide_not_applied: parent changed before the decision was recorded' };
                } else {
                    const after = this.ports.queue.get(meshId, parentId);
                    if (after?.status === 'blocked' && after.stageState?.released && after.stageState?.blockedReason) {
                        result = { ok: false, error: after.stageState.blockedDetail || after.stageState.blockedReason };
                    }
                }
            } catch (e: any) { result = { ok: false, error: String(e?.message || e) }; }
        }).then(() => result);
    }

    // ── reducer driver ──────────────────────────────────────────────

    private async apply(meshId: string, parentId: string, event: StageEvent, pre?: (s: MeshTaskStageState) => void, expected?: (row: MeshWorkQueueEntry) => boolean): Promise<boolean> {
        let effects: StageEffect[] = [];
        const persisted = this.ports.queue.mutate(meshId, parentId, e => {
            if (!e.stagePlan || !e.stageState || (expected && !expected(e))) return;
            const r = reduceStage(e.stagePlan, e.stageState, event);
            if (r.state === e.stageState) return;
            effects = r.effects;
            e.stageState = r.state;
            if (event.kind === 'decide_revise_once' || event.kind === 'decide_rereview') e.status = 'assigned';
            pre?.(e.stageState);
            if (event.kind === 'review_verdict' || event.kind === 'review_started') { /* ids recorded by create_review_child */ }
        });
        if (!persisted || !effects.length) return false;
        await this.runEffects(meshId, parentId, effects);
        return true;
    }

    private async runEffects(meshId: string, parentId: string, effects: StageEffect[]): Promise<void> {
        for (const effect of effects) {
            const parent = this.ports.queue.get(meshId, parentId);
            if (!parent || !isStageParent(parent)) return;
            try {
                await this.runEffect(parent, effect);
                if (effect.kind === 'create_review_child') this.updateReviewAdmissionHold(parent);
                this.failures.clear(meshId, parentId, effect.kind);
            }
            catch (e: any) {
                if (effect.kind === 'send_revision' || effect.kind === 'create_review_child') {
                    const rawDetail = String(e?.message || e);
                    if (effect.kind === 'create_review_child') {
                        const wait = rawDetail === SOURCE_SETTLEMENT_PENDING || rawDetail === PRIOR_CHECKPOINT_PENDING ? rawDetail : undefined;
                        this.updateReviewAdmissionHold(parent, wait);
                    }
                    const classified = classifyStageEffectFailure(effect.kind, e);
                    const verdict = this.failures.record(meshId, parentId, effect.kind, classified.safeLogDetail);
                    // One ledger row per failure streak (not per retry); escalation below adds the closing row.
                    if (verdict.log && !verdict.escalate) {
                        this.ports.events.progress(meshId, parentId, `stage effect ${effect.kind} failed: ${classified.safeLogDetail}`);
                    }
                    const current = this.ports.queue.get(meshId, parentId);
                    const preDispatchConfirmed = !!current && sameStageSource(parent, current) && !this.isDispatchActive(current, effect);
                    if (effect.kind === 'send_revision') {
                        // Only structured pre-dispatch errors with confirmed idle/unstarted dispatch transition to blocked.
                        if (classified.definitePreDispatch && preDispatchConfirmed) {
                            await this.apply(meshId, parentId, {
                                kind: 'revision_dispatch_failed', detail: classified.safeDetail, reason: effect.reason, at: this.iso(),
                                ...(effect.rollbackGrant ? { rollbackGrant: effect.rollbackGrant } : {}),
                            }, undefined, row => sameStageSource(parent, row));
                            this.failures.clear(meshId, parentId);
                        }
                    } else if (classified.definitePreDispatch && preDispatchConfirmed) {
                        // A reviewer whose required evidence/checkout is invalid would otherwise retry silently forever:
                        // block immediately with the safe bounded reason instead.
                        await this.apply(meshId, parentId, {
                            kind: 'review_input_failed', detail: classified.safeDetail, at: this.iso(),
                            ...(effect.rollbackGrant ? { rollbackGrant: effect.rollbackGrant } : {}),
                        }, undefined, row => sameStageSource(parent, row));
                        this.failures.clear(meshId, parentId);
                    } else if (verdict.escalate && preDispatchConfirmed) {
                        // The same error N ticks in a row is not transient: block the stage via the normal release/notice path.
                        const text = sanitizeEscalationDetail(effect.kind, verdict.count, classified.safeLogDetail);
                        this.ports.events.progress(meshId, parentId, `stage effect ${effect.kind} gave up: ${text}`);
                        await this.apply(meshId, parentId, {
                            kind: 'review_input_failed', detail: text, at: this.iso(),
                            ...(effect.rollbackGrant ? { rollbackGrant: effect.rollbackGrant } : {}),
                        }, undefined, row => sameStageSource(parent, row));
                        this.failures.clear(meshId, parentId);
                    }
                    continue;
                }
                const detail = String(e?.message || e);
                const verdict = this.failures.record(meshId, parentId, effect.kind, detail);
                if (verdict.log && !verdict.escalate) this.ports.events.progress(meshId, parentId, `stage effect ${effect.kind} failed: ${detail}`);
            }
        }
    }

    private async runEffect(parent: MeshWorkQueueEntry, effect: StageEffect): Promise<void> {
        const { meshId, id } = parent;
        const st = parent.stageState!;
        switch (effect.kind) {
            case 'progress': this.ports.events.progress(meshId, id, effect.text); return;
            case 'cancel_review_children':
                for (const cid of st.reviewTaskIds) {
                    const c = this.ports.queue.get(meshId, cid);
                    if (c && (c.status === 'pending' || c.status === 'assigned')) this.ports.queue.cancel(meshId, cid, 'stage_parent_closed');
                    await this.releaseReviewerWorkspace(cid, this.ports.queue.get(meshId, cid)?.reviewerWorkspace?.path);
                }
                return;
            case 'run_self_check': {
                this.ports.events.progress(meshId, id, 'stage: self-check');
                const workspace = this.ports.workspaceOf(parent);
                let result: { status: import('./stage-pipeline.js').SelfCheckStatus; log: string };
                if (!workspace) result = { status: 'unavailable', log: 'no workspace resolvable for the stage parent' };
                // A worker on another machine's node: its checkout is not on this disk. Opening the path here fails and
                // used to read as "uncommitted changes", blocking a clean remote worker (2026-12-01). Not checkable here.
                else if (this.ports.git.workspacePresent && !this.ports.git.workspacePresent(workspace)) result = { status: 'unavailable', log: `workspace ${workspace} is not on this machine (remote node); self-check cannot run here` };
                else if (!(await this.ports.git.isClean(workspace))) result = { status: 'failed', log: 'uncommitted changes: commit all work before reporting' };
                else {
                    try { result = await this.ports.selfCheck.run({ meshId, taskId: id, workspace, baseSha: st.baseSha, profile: 'fast' }); }
                    catch (e: any) { result = { status: 'skipped_infra_error', log: `self-check runner error: ${e?.message || e}` }; }
                }
                const current = this.ports.queue.get(meshId, id);
                if (!current || !sameStageSource(parent, current)) return;
                const checkedHead = st.stageHeads.at(-1)?.rootSha;
                if (this.ports.git.diffStream && workspace && checkedHead && await this.ports.git.headSha(workspace) !== checkedHead) {
                    result = { status: 'failed', log: 'committed HEAD changed during self-check' };
                }
                const selfCheckOpKey = `self_check-r${st.round}-b${st.selfCheckBounces}`;
                const selfCheckContent = `# Self-check (${result.status})\n\n${result.log.slice(-SELF_CHECK_LOG_MAX)}\n`;
                const art = this.ports.artifacts.register({
                    meshId, ...(parent.missionId ? { missionId: parent.missionId } : {}), taskId: id, kind: 'self_check',
                    title: `Self-check: ${result.status}`, ext: '.md', content: selfCheckContent,
                    // Stable per bounce cycle: same-bytes retry is a no-op; content change conflicts; next bounce gets a new key.
                    operationKey: selfCheckOpKey,
                });
                if (!art.ok) {
                    // Full admission-bounded log via writeRecovery; clear only matching op+digest on later success.
                    // Never upgrade a failed check to skipped_infra_error (that would skip revision/block).
                    const recorded = recordStageArtifactFailure(this.ports, meshId, id, 'self_check', art, {
                        inspectionStatus: result.status,
                        operationKey: selfCheckOpKey,
                        fullContent: selfCheckContent,
                        ext: '.md',
                        evidencePreview: `self_check=${result.status} bytes=${Buffer.byteLength(selfCheckContent, 'utf8')}`,
                    });
                    this.ports.events.progress(
                        meshId,
                        id,
                        `stage: self-check artifact failed (${art.code}): ${art.message}` +
                            (result.status === 'failed' ? '; preserving failed self-check status' : '') +
                            (recorded.evidenceDurable
                                ? `; hold recorded (retryable=${recorded.hold.retryable})`
                                : '; recovery write failed and body not durable — fail-closed pending retry'),
                    );
                    // Without durable evidence, do not emit self_check_done (would advance while discarding the body).
                    if (!recorded.evidenceDurable) return;
                    const status =
                        result.status === 'failed' || result.status === 'unavailable'
                            ? result.status
                            : 'skipped_infra_error';
                    await this.apply(meshId, id, { kind: 'self_check_done', status, at: this.iso() }, undefined, current => sameStageSource(parent, current));
                    return;
                }
                clearStageArtifactFailureOp(this.ports, meshId, id, selfCheckOpKey, contentSha256(selfCheckContent));
                // A restart in self_checking may not have registered the round diff yet.
                const head = st.stageHeads.at(-1)?.rootSha;
                if (!this.ports.git.diffStream && workspace && st.baseSha && head && !st.artifacts.diff.length) await this.registerDiff(id, workspace, st.baseSha, head);
                await this.apply(meshId, id, { kind: 'self_check_done', status: result.status, at: this.iso() }, s => { s.artifacts.selfCheck.push(art.artifactId); }, current => sameStageSource(parent, current));
                return;
            }
            case 'create_review_child': {
                if (parent.status !== 'assigned' || st.released || st.round !== effect.round
                    || (st.phase !== 'awaiting_review' && st.phase !== 'reviewing')) return;
                // A persisted child owns its original baseline; retries must never refresh a started review.
                if (st.reviewTaskIds.some(cid => { const c = this.ports.queue.get(meshId, cid); return c?.stageRound === effect.round && (c.status === 'pending' || c.status === 'assigned'); })) return;
                const wait = this.reviewAdmissionWait(parent);
                if (wait) throw new Error(wait);
                const workspace = this.ports.workspaceOf(parent);
                const head = st.stageHeads[st.stageHeads.length - 1]?.rootSha ?? '';
                const plan = parent.stagePlan!;
                const child0 = st.reviewTaskIds.length;
                const reviewId = `${id}:review:${effect.round}:${child0}`;
                if (this.ports.git.diffStream && this.ports.queue.reviewDiffCurrent
                    && !this.ports.queue.reviewDiffCurrent(parent)) {
                    if (!this.ports.queue.reviewWriterSettled?.(parent)) throw new Error(SOURCE_SETTLEMENT_PENDING);
                    const originDaemonId = this.ports.artifactOrigin?.();
                    if (!workspace || !head || !st.baseSha || !originDaemonId) throw new Error('review_diff_capture_blocked: missing committed checkout or origin evidence. Restore the pinned source and request rereview.');
                    try {
                        this.ports.queue.validateReviewCapture?.(parent);
                        const operationKey = `diff-stage-${contentSha256(JSON.stringify([st.baseSha, head, effect.round])).slice(0, 40)}`;
                        const artifactId = this.ports.queue.findCapturedReviewDiff?.(parent, operationKey)
                            ?? (await registerStageDiff({
                                git: this.ports.git, artifacts: this.ports.artifacts, workspace, head, base: st.baseSha,
                                meshId, taskId: id, missionId: parent.missionId, round: effect.round, originDaemonId,
                                operationKey, sourceGenerated: this.ports.sourceGenerated,
                            })).artifactId;
                        let linked = false;
                        this.ports.queue.mutate(meshId, id, current => {
                            if (!sameStageSource(parent, current) || (current.revision ?? 0) !== (parent.revision ?? 0)
                                || !this.ports.queue.reviewWriterSettled?.(current)) return;
                            if (this.ports.now() - Date.parse(st.startedAt) > this.ports.pipelineCeilingMs()) {
                                current.stageState!.startedAt = this.iso();
                            }
                            if (!current.stageState!.artifacts.diff.includes(artifactId)) current.stageState!.artifacts.diff.push(artifactId);
                            linked = true;
                        });
                        if (!linked) throw new Error('stage_review_stale_parent');
                    } catch (error) {
                        if ((error as Error)?.message === 'stage_review_stale_parent') throw error;
                        const code = (error as { code?: string })?.code ?? (error as Error)?.message;
                        const reason = code && /^[a-z][a-z0-9_]+$/.test(code) ? code : 'review_diff_producer_failed';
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
                            ? 'Restore signed vendor replay evidence for the pinned base and head, then request rereview.'
                            : reason === 'secret_file_refused'
                                ? 'Request a clean source revision before review.'
                                : 'Restore committed checkout or artifact admission, then request rereview.';
                        throw new Error(`review_diff_capture_blocked: ${reason}${evidence}. ${next}`);
                    }
                    // Read the persisted manifest and grants through the ordinary enqueue path.
                    return this.runEffect(this.ports.queue.get(meshId, id)!, effect);
                }
                const required = this.ports.queue.requiresDetachedReview?.(parent) ?? false;
                const ws = workspace && head
                    ? await this.ports.reviewerWorkspace.prepare({ meshId, parentTaskId: id, reviewTaskId: reviewId, round: effect.round, rootSha: head, required, baseSha: st.baseSha, sourceWorkspace: workspace })
                    : null;
                if (required && !ws) throw new Error('review_detached_checkout_required');
                // Light parents: keep the lasting refusal unless a host-prepared reviewer workspace
                // is attested against a confirmed committed source candidate (Contract B). Enqueue
                // still refuses light+review; only this attested stage path may proceed.
                if (parent.light) {
                    const cand = parent.lightResult?.sourceCandidate;
                    const attested = !!ws && cand?.readiness === 'verified_source_candidate'
                        && !!cand.rootCandidateSha && cand.rootCandidateSha === head
                        && ws.headSha === head;
                    if (!attested) throw new Error('review_unsupported_for_light_task');
                }
                // Reuse the prior reviewer only when it can actually claim this round: a session below the
                // review's difficulty floor would sit pinned, never claim, and park the review after the TTL.
                const reviewDifficulty = parent.difficulty === 'difficult' ? 'difficult' as const : 'medium' as const;
                const reuse = !ws && effect.reuseSessionId && this.ports.queue.sessionAlive(effect.reuseSessionId)
                    && (this.ports.queue.sessionMeetsDifficulty?.(meshId, effect.reuseSessionId, reviewDifficulty) ?? true) ? effect.reuseSessionId : undefined;
                const stash = peekStageReport(meshId, id);
                const msg = buildReviewerMessage({
                    originalMessage: st.originalMessage ?? parent.message, implementerSummary: stash?.summary ?? '(see artifacts)', round: effect.round,
                    maxRevisions: plan.maxRevisions, selfCheck: st.selfCheck, priorOpenFindingIds: st.openFindingIds, ...(ws ? { workspace: ws.path } : {}),
                    baseSha: st.baseSha || '(unknown)', headSha: head || '(unknown)',
                });
                const inputs = selectStageInputArtifacts(st);
                // §11 (fail closed): a read-lease reviewer works IN the parent's checkout. Take the baseline fingerprint
                // BEFORE the child exists so it cannot act first; retry once, else flag it unavailable (the verdict is then never accepted).
                const readLease = !ws;
                let fingerprint: string | null = null;
                if (readLease && workspace) {
                    fingerprint = await this.safeFingerprint(workspace);
                    if (!fingerprint) fingerprint = await this.safeFingerprint(workspace);
                }
                let child: MeshWorkQueueEntry;
                try {
                    // The reads above are async (reviewer workspace, fingerprint) and other writers touch the row
                    // meanwhile; a snapshot taken before them is stale by construction, so every retry would be
                    // refused `stage_review_stale_parent`. Re-read right before the (synchronous, locked) enqueue;
                    // the port still refuses when the stage genuinely moved on (phase/round/released).
                    const current = this.ports.queue.get(meshId, id);
                    if (!current || !sameStageSource(parent, current)
                        || JSON.stringify(selectStageInputArtifacts(current.stageState!)) !== JSON.stringify(inputs)) {
                        throw new Error('stage_review_stale_parent');
                    }
                    child = this.ports.queue.enqueueReviewChild(current, {
                        round: effect.round, message: msg, inputArtifactIds: inputs,
                        independence: 'different_provider',
                        ...(readLease && fingerprint ? { reviewFingerprint: fingerprint } : {}),
                        ...(reuse ? { targetSessionId: reuse } : {}),
                        ...(ws ? { reviewerWorkspace: { path: ws.path, headSha: ws.headSha } } : {}),
                    });
                } catch (e) {
                    if (ws) await ws.release().catch(() => undefined);
                    throw e;
                }
                if (ws) {
                    if (child.reviewerWorkspace?.path === ws.path) this.reviewerWorkspaces.set(child.id, ws);
                    else await ws.release().catch(() => undefined);
                }
                this.ports.queue.mutate(meshId, id, e => {
                    if (e.stageState!.reviewTaskIds.includes(child.id)) return; // production persisted child + baseline atomically
                    e.stageState!.reviewTaskIds.push(child.id);
                    delete e.stageState!.reviewFingerprint;
                    delete e.stageState!.reviewFingerprintUnavailable;
                    if (readLease) { if (fingerprint) e.stageState!.reviewFingerprint = fingerprint; else e.stageState!.reviewFingerprintUnavailable = true; }
                });
                this.ports.events.progress(meshId, id, `stage: review round ${effect.round} queued`);
                return;
            }
            case 'send_revision': {
                if (parent.status !== 'assigned' || st.released || st.phase !== 'revising') return;
                if (!st.pendingRevision && parent.attemptId && st.handledAttemptIds?.length && !st.handledAttemptIds.includes(parent.attemptId)) return;
                const prepared = await prepareStageRevisionInput(this.ports, parent, effect.round);
                const current = this.ports.queue.get(meshId, id);
                if (!current || !sameStageSource(parent, current)) throw new Error('stage_revision_stale_parent');
                const memo = buildRevisionMemo({
                    reason: effect.reason, round: effect.round, findings: current.stageState!.openFindings ?? [],
                    verdictArtifactIds: current.stageState!.artifacts.verdict.slice(-1),
                    selfCheckLog: effect.reason === 'self_check' ? 'see self-check artifact: ' + (current.stageState!.artifacts.selfCheck.slice(-1)[0] ?? '') : undefined,
                });
                const sameSessionId = this.ports.queue.sessionAlive(current.assignedSessionId) ? current.assignedSessionId : undefined;
                if (this.ports.queue.dispatchRevision) {
                    this.ports.queue.dispatchRevision(current, memo, {
                        ...(sameSessionId ? { sameSessionId } : {}),
                        inputArtifactIds: prepared.inputArtifactIds,
                        expectedRevision: current.revision,
                        expectedStatus: 'assigned',
                        ...(prepared.capturedDiffId ? { capturedDiffId: prepared.capturedDiffId } : {}),
                    });
                } else {
                    if (prepared.capturedDiffId) {
                        this.ports.queue.mutate(meshId, id, e => {
                            if (!e.stageState!.artifacts.diff.includes(prepared.capturedDiffId!)) e.stageState!.artifacts.diff.push(prepared.capturedDiffId!);
                        });
                    }
                    this.ports.queue.mutate(meshId, id, e => { e.stageState!.originalMessage ??= e.message; });
                    this.ports.queue.requeueForRevision(this.ports.queue.get(meshId, id)!, memo, {
                        ...(sameSessionId ? { sameSessionId } : {}),
                        inputArtifactIds: prepared.inputArtifactIds,
                    });
                    this.ports.queue.mutate(meshId, id, e => { delete e.stageState?.pendingRevision; });
                }
                this.ports.events.progress(meshId, id, `stage: revising (${effect.reason})`);
                return;
            }
            case 'release': {
                const pendingBlocked = effect.status === 'blocked' && isPendingBlockedRelease(st);
                if (pendingBlocked && parent.status !== 'assigned') return;
                const skipped = st.round === 0 && effect.status === 'completed';
                const summary = peekStageReport(meshId, id)?.summary ?? 'Stage task finished.';
                const text = buildFinalReport({
                    outcome: effect.status, implementerSummary: summary, state: st, plan: parent.stagePlan, skippedNoDiff: skipped, blockedDetail: st.blockedDetail,
                    reviewerProvider: (st as MeshTaskStageState & { reviewerProvider?: string }).reviewerProvider,
                });
                let released = false;
                const lifted = this.ports.queue.mutate(meshId, id, e => {
                    if (pendingBlocked && (e.status !== 'assigned' || e.stageState?.phaseSince !== st.phaseSince
                        || e.stageState?.round !== st.round || e.stageState?.blockedDetail !== st.blockedDetail)) return;
                    e.stageState!.released = true;
                    if (isStageReviewAdmissionHold(e.hold)) delete e.hold;
                    released = true;
                });
                if (!lifted || !released) return;
                this.ports.queue.commitParent(lifted, effect.status, { finalSummary: text, evidence: { stage: { phase: 'done', rounds: st.round, lastVerdict: st.lastVerdict, blockedReason: st.blockedReason, ...(st.blockedDetail ? { blockedDetail: st.blockedDetail } : {}), ...(parent.stagePlan ? { roundCap: stageRoundCapStatus(parent.stagePlan, st) } : {}) } } }, `stage_${effect.status}`);
                if (pendingBlocked && this.ports.queue.get(meshId, id)?.status !== effect.status) return;
                this.ports.events.notifyParentTerminal(lifted, effect.status, text);
                if (effect.status === 'completed') this.ports.events.implementerFinished?.(lifted);
                dropStageReport(meshId, id);
                return;
            }
        }
    }

    private async releaseReviewerWorkspace(childId: string, persistedPath?: string): Promise<void> {
        const ws = this.reviewerWorkspaces.get(childId);
        if (!ws) {
            if (persistedPath) await this.ports.reviewerWorkspace.release?.(persistedPath).catch(() => undefined);
            return;
        }
        this.reviewerWorkspaces.delete(childId);
        try { await ws.release(); } catch { /* the light-workspace sweep reclaims leftovers */ }
    }

    private async safeFingerprint(workspace: string, legacy = false): Promise<string | null> {
        try { return (await this.ports.git.fingerprint(workspace, legacy ? { legacy: true } : undefined)) || null; } catch { return null; }
    }

    private async registerDiff(parentId: string, workspace: string, base: string, head: string): Promise<void> {
        const parent = this.findParentById(parentId);
        if (!parent) return;
        let diff = '';
        diff = await this.ports.git.diff(workspace, base, head);
        const diffOpKey = `diff-${base.slice(0, 12)}-${head.slice(0, 12)}`;
        const registered = this.ports.artifacts.register({
            meshId: parent.meshId, ...(parent.missionId ? { missionId: parent.missionId } : {}), taskId: parentId, kind: 'diff',
            title: `Diff ${base.slice(0, 8)}..${head.slice(0, 8)}`, ext: '.diff', content: diff,
            operationKey: diffOpKey,
        });
        if (!registered.ok) {
            const recorded = recordStageArtifactFailure(this.ports, parent.meshId, parentId, 'diff', registered, {
                operationKey: diffOpKey,
                fullContent: diff,
                ext: '.diff',
                evidencePreview: `diff bytes=${Buffer.byteLength(diff, 'utf8')}`,
            });
            this.ports.events.progress(
                parent.meshId,
                parentId,
                `stage: diff artifact failed (${registered.code}): ${registered.message}` +
                    (recorded.evidenceDurable
                        ? `; hold recorded (retryable=${recorded.hold.retryable})`
                        : '; recovery write failed and body not durable — fail-closed pending retry'),
            );
            return;
        }
        clearStageArtifactFailureOp(this.ports, parent.meshId, parentId, diffOpKey, contentSha256(diff));
        this.ports.queue.mutate(parent.meshId, parentId, e => {
            e.stageState!.artifacts.diff.push(registered.artifactId);
        });
    }

    private findParentById(parentId: string): MeshWorkQueueEntry | null {
        return this.ports.queue.listStageParents().find(p => p.id === parentId) ?? null;
    }
}

export { selectStageInputArtifacts } from './stage-state.js';

export type { MeshReviewReport };
