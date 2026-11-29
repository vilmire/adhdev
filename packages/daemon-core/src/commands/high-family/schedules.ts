/**
 * Scheduled-jobs commands (design 2026-11-29 §4):
 *   schedules_list | schedules_upsert | schedules_delete | schedules_restore_defaults | owner_timezone_report
 *     — owner sources (`p2p` / `ws` / `standalone`);
 *   assistant_schedule { action: list | upsert | delete | restore_defaults, ... }
 *     — the assistant's `schedule` tool (`ipc` / `standalone`), jobs it creates carry `createdBy: 'assistant'`.
 *
 * Responses never echo `assistant_message` text outside the command reply that asked for it; nothing here
 * reaches the server (the content boundary is the loop's job — push payloads are counts only).
 */
import {
    ASSISTANT_VERB,
    SCHEDULE_COMMANDS,
    SCHEDULE_LIMITS,
    SCHEDULE_TEMPLATES,
    nextScheduleRun,
    resolveScheduleTimeZone,
    zonedParts,
    type ScheduleCreatedBy,
    type ScheduledJob,
} from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import type { CommandRouterResult } from '../router.js';
import { getAssistantServices } from '../../assistant/assistant-services.js';
import { deviceTimeZone, readOwnerTimeZone, writeOwnerTimeZone } from '../../schedules/owner-timezone.js';
import { getScheduleStore } from '../../schedules/schedule-store.js';
import { readLegacyDigestSetting } from '../../schedules/schedule-runtime.js';
import { ASSISTANT_OWNER_SOURCES, ASSISTANT_TOOL_SOURCES, assistantToolGate } from './assistant-store.js';
import type { HighFamilyHandler } from './types.js';

function fail(code: string, error: string = code): CommandRouterResult {
    return { success: false, code, error };
}

function pad(n: number): string {
    return String(n).padStart(2, '0');
}

export interface ScheduledJobView extends ScheduledJob {
    /** ISO instant of the next run (null: none within 9 days, or disabled). */
    nextRunAt: string | null;
    /** The same instant written in the job's own zone, for the owner-facing sentence. */
    nextRunLocal: string | null;
    /** The IANA zone the job's times are read in right now. */
    resolvedTimeZone: string;
}

function viewOf(job: ScheduledJob, now: number, deviceTz: string): ScheduledJobView {
    const tz = resolveScheduleTimeZone(job.schedule, deviceTz);
    const next = job.enabled ? nextScheduleRun(job, now, deviceTz) : null;
    let local: string | null = null;
    if (next) {
        const p = zonedParts(next.at, tz);
        local = `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)} ${tz}`;
    }
    return { ...job, nextRunAt: next ? new Date(next.at).toISOString() : null, nextRunLocal: local, resolvedTimeZone: tz };
}

function ensureSeeded(): void {
    try { getScheduleStore().ensureSeeded(readLegacyDigestSetting()); } catch { /* list falls back to empty */ }
}

function listPayload(now: number = Date.now()): CommandRouterResult {
    ensureSeeded();
    const reported = readOwnerTimeZone();
    const tz = deviceTimeZone();
    return {
        success: true,
        schedules: getScheduleStore().list().map((j) => viewOf(j, now, tz)),
        deviceTimeZone: tz,
        timeZoneReported: reported !== null,
        ...(reported ? { timeZoneReportedAt: reported.reportedAt } : {}),
        templates: [...SCHEDULE_TEMPLATES],
        limits: { ...SCHEDULE_LIMITS },
    };
}

function upsertImpl(raw: unknown, createdBy: ScheduleCreatedBy): CommandRouterResult {
    ensureSeeded();
    const now = Date.now();
    const res = getScheduleStore().upsert(raw, createdBy, now);
    if (!res.ok) return fail(res.code, res.error);
    const view = viewOf(res.job, now, deviceTimeZone());
    const when = view.nextRunLocal ? ` Next run: ${view.nextRunLocal}.` : res.job.enabled ? '' : ' It is switched off.';
    return {
        success: true,
        created: res.created,
        schedule: view,
        message: `${res.created ? 'Scheduled' : 'Updated'} "${res.job.name}".${when}`,
    };
}

function deleteImpl(id: unknown): CommandRouterResult {
    if (typeof id !== 'string' || !id.trim()) return fail('invalid_args', 'id is required');
    ensureSeeded();
    const res = getScheduleStore().delete(id.trim());
    if (!res.ok) return fail(res.code, res.error);
    return { success: true, deleted: res.deleted.id, message: `Deleted "${res.deleted.name}".` };
}

function restoreImpl(): CommandRouterResult {
    ensureSeeded();
    const { restored } = getScheduleStore().restoreDefaults();
    return { ...listPayload(), restored: restored.map((j) => j.id) };
}

/** Upsert body: `{ job: {...} }` (dashboard) or the job fields flat (assistant tool). */
function jobFromArgs(args: Record<string, unknown>): unknown {
    if (args.job && typeof args.job === 'object') return args.job;
    // The normalizer reads only the job's own fields; router-internal args and `action` are ignored.
    return args;
}

const list: HighFamilyHandler = async () => listPayload();
const upsert: HighFamilyHandler = async (_ctx, args) => upsertImpl(jobFromArgs(args ?? {}), 'owner');
const del: HighFamilyHandler = async (_ctx, args) => deleteImpl(args?.id);
const restore: HighFamilyHandler = async () => restoreImpl();

const timezoneReport: HighFamilyHandler = async (_ctx, args) => {
    const rec = writeOwnerTimeZone(args?.timeZone);
    if (!rec) return fail('invalid_time_zone', 'timeZone must be an IANA zone name');
    return { success: true, timeZone: rec.timeZone, reportedAt: rec.reportedAt };
};

/** The assistant's `schedule` tool. */
const assistantSchedule: HighFamilyHandler = async (_ctx, rawArgs) => {
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const gate = assistantToolGate(ASSISTANT_VERB.schedule, args, getAssistantServices());
    if (gate) return gate;
    const action = typeof args.action === 'string' ? args.action : 'list';
    switch (action) {
        case 'list': return listPayload();
        case 'upsert': return upsertImpl(jobFromArgs(args), 'assistant');
        case 'delete': return deleteImpl(args.id);
        case 'restore_defaults': return restoreImpl();
        default: return fail('invalid_args', 'action must be list, upsert, delete or restore_defaults');
    }
};

export const scheduleSpecs = defineCommandSpecs('high', {
    [SCHEDULE_COMMANDS.list]: list,
    [SCHEDULE_COMMANDS.upsert]: upsert,
    [SCHEDULE_COMMANDS.delete]: del,
    [SCHEDULE_COMMANDS.restoreDefaults]: restore,
    [SCHEDULE_COMMANDS.ownerTimezoneReport]: timezoneReport,
    [ASSISTANT_VERB.schedule]: assistantSchedule,
}, {
    [SCHEDULE_COMMANDS.list]: { sources: [...ASSISTANT_OWNER_SOURCES] },
    [SCHEDULE_COMMANDS.upsert]: { sources: [...ASSISTANT_OWNER_SOURCES] },
    [SCHEDULE_COMMANDS.delete]: { sources: [...ASSISTANT_OWNER_SOURCES] },
    [SCHEDULE_COMMANDS.restoreDefaults]: { sources: [...ASSISTANT_OWNER_SOURCES] },
    [SCHEDULE_COMMANDS.ownerTimezoneReport]: { sources: [...ASSISTANT_OWNER_SOURCES] },
    [ASSISTANT_VERB.schedule]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});
