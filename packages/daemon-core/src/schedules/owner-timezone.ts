/**
 * Owner time zone (scheduled-jobs design §2): the dashboard reports the
 * browser's IANA zone whenever it opens; "follow my device" schedules use the
 * most recent report. `<configDir>/owner-timezone.json`:
 * `{ timeZone, reportedAt, source: 'dashboard' }`. Never reported → the
 * daemon machine's own zone (the pre-schedules behaviour).
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { isValidTimeZone } from '@adhdev/mesh-shared';
import { getConfigDir } from '../config/config.js';
import { writeFileAtomic600 } from '../assistant/store-guards.js';

export const OWNER_TIMEZONE_FILE = 'owner-timezone.json';

export interface OwnerTimeZoneRecord {
    timeZone: string;
    reportedAt: number;
    source: 'dashboard';
}

export function machineTimeZone(): string {
    try {
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        if (isValidTimeZone(tz)) return tz;
    } catch { /* fall through */ }
    return 'UTC';
}

export function readOwnerTimeZone(configDir: string = getConfigDir()): OwnerTimeZoneRecord | null {
    try {
        const path = join(configDir, OWNER_TIMEZONE_FILE);
        if (!existsSync(path)) return null;
        const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<OwnerTimeZoneRecord>;
        if (!raw || !isValidTimeZone(raw.timeZone) || typeof raw.reportedAt !== 'number') return null;
        return { timeZone: raw.timeZone, reportedAt: raw.reportedAt, source: 'dashboard' };
    } catch {
        return null;
    }
}

/** Persist a report; returns false (and writes nothing) for an unknown zone name. */
export function writeOwnerTimeZone(timeZone: unknown, now: number = Date.now(), configDir: string = getConfigDir()): OwnerTimeZoneRecord | null {
    if (!isValidTimeZone(timeZone)) return null;
    const prev = readOwnerTimeZone(configDir);
    // An unchanged zone is a no-op: the dashboard reports on every load.
    if (prev && prev.timeZone === timeZone) return prev;
    const rec: OwnerTimeZoneRecord = { timeZone, reportedAt: now, source: 'dashboard' };
    writeFileAtomic600(join(configDir, OWNER_TIMEZONE_FILE), `${JSON.stringify(rec, null, 2)}\n`);
    return rec;
}

/** The zone "follow my device" schedules read their times in. */
export function deviceTimeZone(configDir?: string): string {
    return readOwnerTimeZone(configDir)?.timeZone ?? machineTimeZone();
}
