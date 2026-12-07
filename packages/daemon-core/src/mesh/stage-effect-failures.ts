// Bounded retry and structured pre-dispatch failure classification for stage effects
// (live 2026-11-07 c8b231ee; live rc.16 send_revision review_source_generated_checkout).
// The tracker dedupes identical consecutive failure texts and says when a streak is long
// enough to escalate to a stage block; the classifier narrows immediate blocking to
// allow-listed structured pre-dispatch errors with safe bounded external reasons.

import { redactCredentialString } from '../logging/credential-redactor.js';

/** Consecutive identical failures of one effect before the pipeline stops retrying and blocks the stage. */
export const STAGE_EFFECT_FAILURE_ESCALATION_THRESHOLD = 8;

const STAGE_EFFECT_DETAIL_MAX = 300;
const STAGE_EFFECT_LOG_MAX = 180;
const SAFE_CODE_RE = /^[a-z][a-z0-9_]{2,80}$/;
const LEADING_CODE_RE = /^([a-z][a-z0-9_]{2,80})(?:\s*[:.\s]|$)/;
const SAFE_ARTIFACT_DETAIL_RE = /^(review_input_artifact(?:_unauthorized|_path|_hash)):\s*(art_[a-zA-Z0-9_-]{1,64})$/;

/** Failures that represent an honest wait or already-active work, never escalated. */
const WAITING_OR_ACTIVE_CODES: ReadonlySet<string> = new Set([
    'review_input_busy',
    'stage_review_writer_checkpoint_pending',
    'stage_review_already_started',
    'stage_revision_writer_active',
]);

const isWaitingError = (detail: string): boolean => {
    const code = LEADING_CODE_RE.exec(detail)?.[1];
    return !!code && WAITING_OR_ACTIVE_CODES.has(code);
};

/**
 * Structured pre-dispatch validation errors that deterministically fail BEFORE any
 * queue dispatch mutation (requeueForRevision or enqueueReviewChild).
 * Transient, ambiguous, active-writer, or arbitrary runtime errors are NEVER in this set.
 */
const DEFINITE_PRE_DISPATCH_SHARED_CODES: ReadonlySet<string> = new Set([
    // Source-generated diff manifest & checkout verification
    'review_source_generated_checkout',
    'review_source_generated_manifest',
    'review_source_generated_chunk',
    'review_source_generated_scope',
    'review_source_generated_inventory',
    'review_source_generated_classification',
    'review_source_generated_producer',
    'review_source_generated_producer_authority',
    'review_source_generated_parity',
    'review_source_generated_retention',
    'review_source_generated_source',
    'review_source_generated_path_conflict',
    'review_source_generated_budget',
    'review_source_generated_bytes',
    'review_source_generated_git',
    'review_source_generated_provider_required',
    // Stage input artifact verification
    'review_input_artifacts_missing',
    'review_input_artifact_unauthorized',
    'review_input_artifact_unauthorized_manifest',
    'review_input_artifact_unauthorized_chunk',
    'review_input_artifact_path',
    'review_input_artifact_hash',
    'review_input_artifact_size',
    'review_input_artifact_symlink',
    'review_input_artifact_changed',
    // Diff capture & manifest verification
    'review_diff_capture_blocked',
    'review_diff_manifest_size',
    'review_diff_manifest_invalid',
    'review_diff_recursive_manifest',
    'review_diff_chunk_order',
    'review_diff_chunk_metadata',
    'review_diff_chunk_missing',
    'review_diff_chunk_hash',
    'review_diff_total_size',
    'review_diff_section',
    'review_diff_scope',
    'review_diff_whole_hash',
    'review_diff_metadata_missing',
    'review_diff_latest_missing',
    'review_diff_parent_drift',
    'review_diff_checkout_drift',
    'review_diff_registered_grant_changed',
    'review_diff_scan_budget_exceeded',
    'review_diff_scan_encoding_unsupported',
    'review_diff_scan_incomplete',
    'review_diff_scan_timeout',
    'review_diff_budget_exceeded',
    'review_diff_budget_invalid',
    'review_diff_pin_required',
    'review_diff_root_head_changed',
    'review_diff_oss_checkout',
    'review_diff_oss_head_changed',
    'review_diff_gitlink_invalid',
    'review_diff_other_gitlink_changed',
    'review_diff_checkout_changed',
    'review_diff_task_path',
    'review_diff_registration_unverified',
    'review_diff_staging_unverified',
    'review_diff_staging_unavailable',
    'review_diff_journal_unavailable',
    'secret_file_refused',
    // Checkout drift / dirty state (applies to both review & revision dispatch)
    'review_input_head_changed',
    'review_input_dirty',
    'review_input_hidden_changes',
    'review_input_submodule_limit',
    'review_input_submodule_changed',
]);

/** Additional structured pre-child validation errors specific to create_review_child. */
const DEFINITE_PRE_REVIEW_CHILD_CODES: ReadonlySet<string> = new Set([
    'review_unsupported_for_light_task',
    'review_detached_checkout_required',
    'review_detached_source',
    'review_detached_object_format',
    'review_detached_objects',
    'review_detached_path',
    'review_detached_link',
    'review_self_check_evidence_missing',
]);

/** Known non-terminal / transient / active codes whose raw text should stay a clean code token. */
const KNOWN_NON_DEFINITE_CODES: ReadonlySet<string> = new Set([
    ...WAITING_OR_ACTIVE_CODES,
    'stage_review_stale_parent',
    'review_input_local_context_required',
    'review_input_unavailable',
    'stage_revision_stale_parent',
    'stage_revision_already_dispatched',
]);

export type StageDispatchEffectKind = 'send_revision' | 'create_review_child';

export interface StageEffectFailureClassification {
    code?: string;
    /** True ONLY for allow-listed structured pre-dispatch validation errors. */
    definitePreDispatch: boolean;
    /** Safe, bounded, single-line external reason (no credentials, raw paths, or log dumps). */
    safeDetail: string;
    /** Safe, bounded single-line detail suitable for stage_progress and streak deduplication. */
    safeLogDetail: string;
}

function replaceControlCharsWithSpace(text: string): string {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        out += code < 32 || code === 127 ? ' ' : text[i];
    }
    return out;
}

function sanitizeSingleLine(text: string, maxLen: number): string {
    const clean = replaceControlCharsWithSpace(redactCredentialString(text))
        .replace(/\s+/g, ' ')
        .trim();
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function extractStructuredCode(error: unknown, rawMessage: string): string | undefined {
    const explicit = typeof (error as { code?: unknown })?.code === 'string'
        ? String((error as { code: string }).code).trim()
        : '';
    if (explicit && SAFE_CODE_RE.test(explicit)) return explicit;
    const trimmed = rawMessage.trim();
    const wrapped = /^revision_input_blocked:\s*([a-z][a-z0-9_]{2,80})(?:\s*[:.\s(]|$)/.exec(trimmed);
    if (wrapped?.[1]) return wrapped[1];
    const match = LEADING_CODE_RE.exec(trimmed);
    return match?.[1];
}

function safeGuidanceForCode(effectKind: StageDispatchEffectKind, code: string): string {
    const phase = effectKind === 'send_revision' ? 'revision dispatch' : 'review dispatch';
    const retryAction = effectKind === 'send_revision'
        ? 'Restore the pinned checkout/artifacts or decide next action (revise_once, accept, or abandon).'
        : 'Restore the pinned checkout/artifacts and request rereview.';
    if (code === 'review_source_generated_checkout') {
        return `pinned source checkout or submodule HEAD changed before ${phase}. ${retryAction}`;
    }
    if (code === 'review_source_generated_producer_authority') {
        return `signed vendor replay evidence is missing or invalid before ${phase}. ${retryAction}`;
    }
    if (code.startsWith('review_source_generated_')) {
        return `generated review input verification failed before ${phase}. ${retryAction}`;
    }
    if (code.startsWith('review_detached_')) {
        return 'detached reviewer checkout could not be prepared from the pinned source. Restore the checkout and request rereview.';
    }
    if (code === 'review_input_head_changed' || code === 'review_input_dirty'
        || code === 'review_input_hidden_changes' || code.startsWith('review_input_submodule_')) {
        return `source checkout changed or became dirty before ${phase}. ${retryAction}`;
    }
    if (code === 'secret_file_refused') {
        return `sensitive content was detected in the stage diff before ${phase}. Produce a clean revision before retrying.`;
    }
    if (code === 'review_self_check_evidence_missing') {
        return 'required self-check evidence is missing or invalid. Re-run or decide next action.';
    }
    if (code.startsWith('review_input_artifact')) {
        return `required stage input artifact failed verification before ${phase}. ${retryAction}`;
    }
    return `stage diff evidence failed verification before ${phase}. ${retryAction}`;
}

function formatSafePreDispatchDetail(effectKind: StageDispatchEffectKind, code: string, rawMessage: string): string {
    const trimmed = rawMessage.trim();
    // Preserve exact contracts relied on by recovery & existing tests.
    if (code === 'review_diff_capture_blocked') {
        return sanitizeSingleLine(trimmed, STAGE_EFFECT_DETAIL_MAX);
    }
    if (effectKind === 'create_review_child'
        && (code === 'review_input_artifacts_missing' || code === 'review_unsupported_for_light_task')) {
        return code;
    }
    const artMatch = SAFE_ARTIFACT_DETAIL_RE.exec(trimmed);
    if (artMatch && artMatch[1] === code) {
        return `${artMatch[1]}: ${artMatch[2]}`;
    }
    return sanitizeSingleLine(`${code}: ${safeGuidanceForCode(effectKind, code)}`, STAGE_EFFECT_DETAIL_MAX);
}

/**
 * Classify a stage effect error into definite pre-dispatch failure vs transient/ambiguous error,
 * producing a safe bounded external reason with zero credentials or log dumps.
 */
export function classifyStageEffectFailure(effectKind: StageDispatchEffectKind, error: unknown): StageEffectFailureClassification {
    const rawMessage = String((error as { message?: unknown })?.message ?? error ?? '');
    const code = extractStructuredCode(error, rawMessage);
    const definitePreDispatch = !!code && (
        DEFINITE_PRE_DISPATCH_SHARED_CODES.has(code)
        || (effectKind === 'create_review_child' && DEFINITE_PRE_REVIEW_CHILD_CODES.has(code))
    );
    if (definitePreDispatch && code) {
        const safeDetail = formatSafePreDispatchDetail(effectKind, code, rawMessage);
        return { code, definitePreDispatch: true, safeDetail, safeLogDetail: safeDetail };
    }
    const safeLogDetail = code && KNOWN_NON_DEFINITE_CODES.has(code)
        ? code
        : sanitizeSingleLine(rawMessage || 'stage_effect_failed', STAGE_EFFECT_LOG_MAX) || 'stage_effect_failed';
    return {
        ...(code ? { code } : {}),
        definitePreDispatch: false,
        safeDetail: safeLogDetail,
        safeLogDetail,
    };
}

export function sanitizeEscalationDetail(effectKind: string, count: number, safeLogDetail: string): string {
    return sanitizeSingleLine(`${effectKind} failed ${count}x in a row: ${safeLogDetail}`, STAGE_EFFECT_DETAIL_MAX);
}

export interface StageEffectFailureVerdict {
    /** Write the failure to the ledger (first occurrence of this streak, and the escalation itself). */
    log: boolean;
    /** The streak crossed the threshold: stop retrying and surface a blocked outcome. */
    escalate: boolean;
    count: number;
}

export class StageEffectFailureTracker {
    private readonly streaks = new Map<string, { signature: string; count: number }>();
    constructor(private readonly threshold = STAGE_EFFECT_FAILURE_ESCALATION_THRESHOLD) {}

    private key(meshId: string, parentId: string, effectKind: string) { return `${meshId}\u0000${parentId}\u0000${effectKind}`; }

    record(meshId: string, parentId: string, effectKind: string, detail: string): StageEffectFailureVerdict {
        const k = this.key(meshId, parentId, effectKind);
        const prev = this.streaks.get(k);
        const count = prev && prev.signature === detail ? prev.count + 1 : 1;
        this.streaks.set(k, { signature: detail, count });
        const escalate = count >= this.threshold && !isWaitingError(detail);
        return { log: count === 1 || escalate, escalate, count };
    }

    /** The effect succeeded (or the stage moved on): the next failure starts a fresh streak. */
    clear(meshId: string, parentId: string, effectKind?: string): void {
        if (effectKind) { this.streaks.delete(this.key(meshId, parentId, effectKind)); return; }
        const prefix = `${meshId}\u0000${parentId}\u0000`;
        for (const k of [...this.streaks.keys()]) if (k.startsWith(prefix)) this.streaks.delete(k);
    }
}
