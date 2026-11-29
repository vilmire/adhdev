/**
 * Schedule runner (design 2026-11-29 §4): every tick, each enabled job asks
 * "is a run due now?" (pure computation in mesh-shared) and executes its
 * template through ports. A run counts as served (`lastRunAt[slot]`) when the
 * template acted, or had nothing to say (an empty digest is never pushed).
 * When the assistant is not ready yet, the run is retried on the next tick
 * until the missed-run window (1 h) closes.
 *
 * ★ CONTENT BOUNDARY: push templates hand `pushDigest` counts only; the
 * `assistant_message` text goes to the local assistant queue and nowhere else.
 */
import {
    dueScheduleRun,
    type ScheduledJob,
    type ScheduleOccurrence,
    type ScheduleTemplate,
} from '@adhdev/mesh-shared';
import { LOG } from '../logging/logger.js';

/** What a push template reports: counts and class ids, never text. */
export interface ScheduleDigestPayload {
    template: ScheduleTemplate;
    total: number;
    byClass?: Record<string, number>;
}

export interface ScheduleAssistantOutcome {
    fired: boolean;
    /** Why it did not fire (retry on the next tick). */
    reason?: string;
}

export interface ScheduleRunnerPorts {
    /** `assistant_summary`: queue the project summary for the assistant. */
    assistantSummary(now: number, opts: { projects?: readonly string[] }): ScheduleAssistantOutcome;
    /** `assistant_message`: queue the owner's fixed text for the assistant. */
    assistantMessage(now: number, input: { text: string; messageId: string }): ScheduleAssistantOutcome;
    /** Standing-approval counts since a time (`approval-policy/digest.ts` `summarizeStandingApprovals`). */
    approvalSummary(sinceMs: number): { total: number; byClass?: Record<string, number> };
    /** Unanswered owner decisions + live checks. */
    needsYouSummary(): Promise<{ total: number }> | { total: number };
    /** CLI quota counts, or null when no reading exists. */
    quotaSummary(): { total: number; byClass?: Record<string, number> } | null;
    /** Daemon-side push of a counts-only digest (`approval-policy/push.ts` `notifyScheduledDigest`). */
    pushDigest(payload: ScheduleDigestPayload): void;
    deviceTimeZone(): string;
}

export interface ScheduleRunnerStore {
    list(): ScheduledJob[];
    recordRun(id: string, slot: string, nominalAt: number): void;
}

export type ScheduleRunResult =
    | { status: 'served'; detail: string }
    | { status: 'skipped_empty' }
    | { status: 'retry'; reason: string };

export class ScheduleRunner {
    constructor(private readonly store: ScheduleRunnerStore, private readonly ports: ScheduleRunnerPorts) {}

    /** Serve every due run; returns what ran (for logs and tests). */
    async tick(now: number): Promise<Array<{ jobId: string; slot: string; result: ScheduleRunResult }>> {
        const out: Array<{ jobId: string; slot: string; result: ScheduleRunResult }> = [];
        let deviceTz: string;
        try { deviceTz = this.ports.deviceTimeZone(); } catch { deviceTz = 'UTC'; }
        for (const job of this.store.list()) {
            if (!job.enabled) continue;
            let due: ScheduleOccurrence | null;
            try { due = dueScheduleRun(job, now, deviceTz); } catch (e) {
                LOG.warn('Schedules', `could not evaluate "${job.id}": ${(e as Error)?.message ?? e}`);
                continue;
            }
            if (!due) continue;
            let result: ScheduleRunResult;
            try {
                result = await this.execute(job, due, now);
            } catch (e) {
                LOG.warn('Schedules', `"${job.id}" (${job.template}) failed: ${(e as Error)?.message ?? e}`);
                result = { status: 'retry', reason: 'error' };
            }
            if (result.status !== 'retry') {
                try { this.store.recordRun(job.id, due.slot, due.nominalAt); } catch (e) {
                    LOG.warn('Schedules', `could not record the run of "${job.id}": ${(e as Error)?.message ?? e}`);
                }
                LOG.info('Schedules', `"${job.id}" ${job.template} ${result.status === 'served' ? `served (${result.detail})` : 'skipped (nothing to report)'}`);
            }
            out.push({ jobId: job.id, slot: due.slot, result });
        }
        return out;
    }

    private async execute(job: ScheduledJob, due: ScheduleOccurrence, now: number): Promise<ScheduleRunResult> {
        const p = this.ports;
        switch (job.template) {
            case 'assistant_summary': {
                const projects = job.params.scope === 'selected' && Array.isArray(job.params.projects)
                    ? (job.params.projects as unknown[]).filter((x): x is string => typeof x === 'string')
                    : undefined;
                const r = p.assistantSummary(now, projects && projects.length > 0 ? { projects } : {});
                return r.fired ? { status: 'served', detail: 'queued for the assistant' } : { status: 'retry', reason: r.reason ?? 'not_ready' };
            }
            case 'assistant_message': {
                const text = typeof job.params.text === 'string' ? job.params.text : '';
                if (!text) return { status: 'skipped_empty' };
                const r = p.assistantMessage(now, { text, messageId: `schedule:${job.id}:${due.nominalAt}` });
                return r.fired ? { status: 'served', detail: 'queued for the assistant' } : { status: 'retry', reason: r.reason ?? 'not_ready' };
            }
            case 'approval_digest': {
                // Since the previous run of this job (never double-count), at most a day back.
                const last = Math.max(0, ...Object.values(job.lastRunAt).map((v) => Date.parse(v)).filter(Number.isFinite));
                const since = Math.max(last, due.nominalAt - 24 * 3_600_000);
                const s = p.approvalSummary(since);
                if (!s || s.total <= 0) return { status: 'skipped_empty' };
                p.pushDigest({ template: job.template, total: s.total, ...(s.byClass ? { byClass: s.byClass } : {}) });
                return { status: 'served', detail: `${s.total} approvals` };
            }
            case 'needs_you_digest': {
                const s = await p.needsYouSummary();
                if (!s || s.total <= 0) return { status: 'skipped_empty' };
                p.pushDigest({ template: job.template, total: s.total });
                return { status: 'served', detail: `${s.total} waiting` };
            }
            case 'quota_digest': {
                const s = p.quotaSummary();
                if (!s || s.total <= 0) return { status: 'skipped_empty' };
                p.pushDigest({ template: job.template, total: s.total, ...(s.byClass ? { byClass: s.byClass } : {}) });
                return { status: 'served', detail: `${s.total} providers` };
            }
            default:
                return { status: 'skipped_empty' };
        }
    }
}
