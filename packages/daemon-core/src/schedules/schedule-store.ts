/**
 * Scheduled jobs store — `<configDir>/schedules.json` (design 2026-11-29 §4).
 *
 * The file is re-read on every call (it is tiny and the loop ticks once a
 * minute), so the command handlers, the loop and a hand edit never see a stale
 * copy. A file that exists but does not parse is moved aside, never overwritten.
 *
 * First boot (no file): the two default schedules are written and the old
 * `assistant.json` daily digest (`digestHour` / `lastDigestAt`) is carried into
 * the morning one. After that the file is the only source — deleting a default
 * does not bring it back until `restoreDefaults()`.
 */
import { existsSync, readFileSync, renameSync } from 'fs';
import { join } from 'path';
import {
    DEFAULT_MORNING_SCHEDULE_ID,
    SCHEDULE_LIMITS,
    buildDefaultScheduledJobs,
    normalizeScheduleUpsert,
    normalizeStoredScheduledJob,
    type ScheduleCreatedBy,
    type ScheduledJob,
} from '@adhdev/mesh-shared';
import { getConfigDir } from '../config/config.js';
import { writeFileAtomic600 } from '../assistant/store-guards.js';
import { LOG } from '../logging/logger.js';

export const SCHEDULES_FILE = 'schedules.json';
const DEFAULT_DIGEST_HOUR = 9;

export interface LegacyDigestSetting {
    /** `assistant.json` `digestHour`: undefined → the old default (9), null → off. */
    digestHour?: number | null;
    lastDigestAt?: number | null;
}

export type ScheduleStoreResult<T = Record<string, never>> =
    | ({ ok: true } & T)
    | { ok: false; code: string; error: string };

let counter = 0;
function newJobId(now: number): string {
    return `sch-${now.toString(36)}-${(counter++ % 1296).toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
}

/** Morning default carrying the legacy digest hour (null → disabled) and its last send. */
export function migrateLegacyDigest(legacy: LegacyDigestSetting | undefined): ScheduledJob[] {
    const jobs = buildDefaultScheduledJobs();
    if (!legacy) return jobs;
    const morning = jobs.find((j) => j.id === DEFAULT_MORNING_SCHEDULE_ID)!;
    const hour = typeof legacy.digestHour === 'number' && Number.isInteger(legacy.digestHour) && legacy.digestHour >= 0 && legacy.digestHour <= 23
        ? legacy.digestHour
        : DEFAULT_DIGEST_HOUR;
    const slot = `${String(hour).padStart(2, '0')}:00`;
    morning.schedule = { ...morning.schedule, times: [slot] };
    if (legacy.digestHour === null) morning.enabled = false;
    if (typeof legacy.lastDigestAt === 'number' && Number.isFinite(legacy.lastDigestAt)) {
        morning.lastRunAt = { [slot]: new Date(legacy.lastDigestAt).toISOString() };
    }
    return jobs;
}

export class ScheduleStore {
    private readonly path: string;

    constructor(opts: { configDir?: string } = {}) {
        this.path = join(opts.configDir ?? getConfigDir(), SCHEDULES_FILE);
    }

    exists(): boolean {
        return existsSync(this.path);
    }

    /** Write the defaults (with the legacy digest carried over) when there is no file yet. Returns true when it seeded. */
    ensureSeeded(legacy?: LegacyDigestSetting): boolean {
        if (this.exists()) return false;
        this.write(migrateLegacyDigest(legacy));
        LOG.info('Schedules', `seeded default scheduled jobs${legacy && legacy.digestHour !== undefined ? ` (migrated digestHour=${String(legacy.digestHour)})` : ''}`);
        return true;
    }

    list(): ScheduledJob[] {
        let raw: string;
        try {
            raw = readFileSync(this.path, 'utf-8');
        } catch {
            return [];
        }
        try {
            const doc = JSON.parse(raw) as { jobs?: unknown };
            const jobs: ScheduledJob[] = [];
            for (const r of Array.isArray(doc?.jobs) ? doc.jobs : []) {
                const j = normalizeStoredScheduledJob(r);
                if (j && !jobs.some((x) => x.id === j.id)) jobs.push(j);
            }
            return jobs.slice(0, SCHEDULE_LIMITS.maxJobs);
        } catch {
            try { renameSync(this.path, `${this.path}.corrupt-${Date.now()}`); } catch { /* best effort */ }
            LOG.warn('Schedules', 'schedules.json did not parse; moved aside');
            return [];
        }
    }

    get(id: string): ScheduledJob | null {
        return this.list().find((j) => j.id === id) ?? null;
    }

    upsert(raw: unknown, createdBy: ScheduleCreatedBy, now: number = Date.now()): ScheduleStoreResult<{ job: ScheduledJob; created: boolean }> {
        const jobs = this.list();
        const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? ((raw as { id: string }).id).trim() : '';
        const existing = id ? jobs.find((j) => j.id === id) : undefined;
        if (!existing && jobs.length >= SCHEDULE_LIMITS.maxJobs) {
            return { ok: false, code: 'schedule_limit', error: `at most ${SCHEDULE_LIMITS.maxJobs} scheduled jobs` };
        }
        const res = normalizeScheduleUpsert(raw, { ...(existing ? { existing } : {}), createdBy, newId: () => newJobId(now) });
        if (!res.ok) return { ok: false, code: res.code, error: res.error };
        const next = existing ? jobs.map((j) => (j.id === existing.id ? res.value : j)) : [...jobs, res.value];
        this.write(next);
        return { ok: true, job: res.value, created: !existing };
    }

    delete(id: string): ScheduleStoreResult<{ deleted: ScheduledJob }> {
        const jobs = this.list();
        const hit = jobs.find((j) => j.id === id);
        if (!hit) return { ok: false, code: 'schedule_not_found', error: `no scheduled job "${id}"` };
        this.write(jobs.filter((j) => j.id !== id));
        return { ok: true, deleted: hit };
    }

    /** Re-add the default jobs that are missing (existing ones, even edited, are left alone). */
    restoreDefaults(): { restored: ScheduledJob[] } {
        const jobs = this.list();
        const missing = buildDefaultScheduledJobs().filter((d) => !jobs.some((j) => j.id === d.id));
        const room = Math.max(0, SCHEDULE_LIMITS.maxJobs - jobs.length);
        const add = missing.slice(0, room);
        if (add.length > 0) this.write([...jobs, ...add]);
        return { restored: add };
    }

    /** Record that `slot` of job `id` served its nominal occurrence. */
    recordRun(id: string, slot: string, nominalAt: number): void {
        const jobs = this.list();
        const hit = jobs.find((j) => j.id === id);
        if (!hit) return;
        hit.lastRunAt = { ...hit.lastRunAt, [slot]: new Date(nominalAt).toISOString() };
        this.write(jobs);
    }

    private write(jobs: ScheduledJob[]): void {
        writeFileAtomic600(this.path, `${JSON.stringify({ version: 1, jobs }, null, 2)}\n`);
    }
}

let shared: ScheduleStore | null = null;

/** The daemon's store (lazy; tests construct their own `ScheduleStore({ configDir })`). */
export function getScheduleStore(): ScheduleStore {
    shared ??= new ScheduleStore();
    return shared;
}

export function __setScheduleStoreForTests(store: ScheduleStore | null): void {
    shared = store;
}
