import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DEFAULT_EVENING_SCHEDULE_ID, DEFAULT_MORNING_SCHEDULE_ID, type ScheduledJob } from '@adhdev/mesh-shared';
import { ScheduleStore, migrateLegacyDigest } from '../../src/schedules/schedule-store.js';
import { ScheduleRunner, type ScheduleRunnerPorts } from '../../src/schedules/schedule-runner.js';
import { deviceTimeZone, readOwnerTimeZone, writeOwnerTimeZone } from '../../src/schedules/owner-timezone.js';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'sched-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe('ScheduleStore', () => {
    it('seeds the two defaults on first boot and not again after one is deleted', () => {
        const s = new ScheduleStore({ configDir: dir });
        expect(s.ensureSeeded()).toBe(true);
        expect(s.list().map((j) => j.id)).toEqual([DEFAULT_MORNING_SCHEDULE_ID, DEFAULT_EVENING_SCHEDULE_ID]);
        expect(s.delete(DEFAULT_EVENING_SCHEDULE_ID)).toMatchObject({ ok: true });
        expect(s.ensureSeeded()).toBe(false);
        expect(s.list().map((j) => j.id)).toEqual([DEFAULT_MORNING_SCHEDULE_ID]);
        // restore re-adds only the missing default
        expect(s.restoreDefaults().restored.map((j) => j.id)).toEqual([DEFAULT_EVENING_SCHEDULE_ID]);
        expect(s.restoreDefaults().restored).toEqual([]);
    });

    it('migrates digestHour and lastDigestAt into the morning schedule (null = disabled)', () => {
        const last = Date.parse('2026-11-28T00:00:30Z');
        const jobs = migrateLegacyDigest({ digestHour: 7, lastDigestAt: last });
        const morning = jobs.find((j) => j.id === DEFAULT_MORNING_SCHEDULE_ID)!;
        expect(morning.schedule.times).toEqual(['07:00']);
        expect(morning.enabled).toBe(true);
        expect(morning.lastRunAt).toEqual({ '07:00': new Date(last).toISOString() });
        const off = migrateLegacyDigest({ digestHour: null }).find((j) => j.id === DEFAULT_MORNING_SCHEDULE_ID)!;
        expect(off.enabled).toBe(false);
        expect(off.schedule.times).toEqual(['09:00']);
        const dflt = migrateLegacyDigest({ digestHour: undefined }).find((j) => j.id === DEFAULT_MORNING_SCHEDULE_ID)!;
        expect(dflt.schedule.times).toEqual(['09:00']);
        expect(dflt.enabled).toBe(true);
        // and it lands in the file
        const s = new ScheduleStore({ configDir: dir });
        s.ensureSeeded({ digestHour: 18, lastDigestAt: last });
        expect(s.get(DEFAULT_MORNING_SCHEDULE_ID)).toMatchObject({ schedule: { times: ['18:00'] }, lastRunAt: { '18:00': new Date(last).toISOString() } });
    });

    it('enforces the 20-job limit and validates input', () => {
        const s = new ScheduleStore({ configDir: dir });
        for (let i = 0; i < 20; i++) {
            expect(s.upsert({ name: `j${i}`, template: 'quota_digest', schedule: { times: ['10:00'] } }, 'owner')).toMatchObject({ ok: true });
        }
        expect(s.upsert({ name: 'one more', template: 'quota_digest', schedule: { times: ['10:00'] } }, 'owner')).toMatchObject({ ok: false, code: 'schedule_limit' });
        expect(s.upsert({ name: 'x', template: 'nope', schedule: { times: ['10:00'] } }, 'owner')).toMatchObject({ ok: false, code: 'schedule_limit' });
        const first = s.list()[0]!;
        expect(s.upsert({ id: first.id, schedule: { times: ['10:00', '10:10'] } }, 'owner')).toMatchObject({ ok: false, code: 'times_too_close' });
    });

    it('marks who created a job and keeps it across an update', () => {
        const s = new ScheduleStore({ configDir: dir });
        const made = s.upsert({ name: 'Mon deps', template: 'assistant_message', params: { text: 'check deps' }, schedule: { times: ['09:00'], days: [1] } }, 'assistant');
        expect(made).toMatchObject({ ok: true, created: true, job: { createdBy: 'assistant' } });
        const id = (made as { job: ScheduledJob }).job.id;
        expect(s.upsert({ id, enabled: false }, 'owner')).toMatchObject({ ok: true, created: false, job: { createdBy: 'assistant', enabled: false } });
    });

    it('moves a corrupt file aside instead of overwriting it', () => {
        const s = new ScheduleStore({ configDir: dir });
        writeFileSync(join(dir, 'schedules.json'), '{not json');
        expect(s.list()).toEqual([]);
        expect(existsSync(join(dir, 'schedules.json'))).toBe(false);
    });
});

describe('owner time zone', () => {
    it('stores a valid report, rejects an unknown zone, and falls back to the machine zone', () => {
        expect(readOwnerTimeZone(dir)).toBeNull();
        expect(writeOwnerTimeZone('Mars/Base', 1, dir)).toBeNull();
        expect(writeOwnerTimeZone('America/New_York', 5, dir)).toMatchObject({ timeZone: 'America/New_York', reportedAt: 5 });
        expect(deviceTimeZone(dir)).toBe('America/New_York');
        expect(JSON.parse(readFileSync(join(dir, 'owner-timezone.json'), 'utf-8'))).toMatchObject({ source: 'dashboard' });
        // an unchanged report keeps the first reportedAt
        expect(writeOwnerTimeZone('America/New_York', 99, dir)!.reportedAt).toBe(5);
    });
});

function runner(store: ScheduleStore, over: Partial<ScheduleRunnerPorts> = {}) {
    const calls = { summary: vi.fn(), message: vi.fn(), push: vi.fn() };
    const ports: ScheduleRunnerPorts = {
        assistantSummary: (now, o) => { calls.summary(now, o); return { fired: true }; },
        assistantMessage: (now, i) => { calls.message(now, i); return { fired: true }; },
        approvalSummary: () => ({ total: 3, byClass: { git_push: 3 } }),
        needsYouSummary: () => ({ total: 2 }),
        quotaSummary: () => ({ total: 4, byClass: { ok: 3, low: 1 } }),
        pushDigest: (p) => calls.push(p),
        deviceTimeZone: () => 'UTC',
        ...over,
    };
    return { r: new ScheduleRunner(store, ports), calls };
}

describe('ScheduleRunner', () => {
    const at = (iso: string) => Date.parse(iso);

    it('runs the default morning and evening jobs at their times, once, and records the slot', async () => {
        const s = new ScheduleStore({ configDir: dir });
        s.ensureSeeded();
        const { r, calls } = runner(s);
        expect(await r.tick(at('2026-11-30T08:30:00Z'))).toEqual([]);
        const morning = await r.tick(at('2026-11-30T09:00:10Z'));
        expect(morning).toMatchObject([{ jobId: DEFAULT_MORNING_SCHEDULE_ID, result: { status: 'served' } }]);
        expect(calls.summary).toHaveBeenCalledTimes(1);
        expect(await r.tick(at('2026-11-30T09:01:10Z'))).toEqual([]);
        const evening = await r.tick(at('2026-11-30T21:00:05Z'));
        expect(evening).toMatchObject([{ jobId: DEFAULT_EVENING_SCHEDULE_ID, result: { status: 'served' } }]);
        expect(calls.push).toHaveBeenCalledWith({ template: 'approval_digest', total: 3, byClass: { git_push: 3 } });
        expect(s.get(DEFAULT_MORNING_SCHEDULE_ID)!.lastRunAt['09:00']).toBe('2026-11-30T09:00:00.000Z');
    });

    it('an approval digest with zero approvals sends nothing but still counts as served', async () => {
        const s = new ScheduleStore({ configDir: dir });
        s.ensureSeeded();
        const { r, calls } = runner(s, { approvalSummary: () => ({ total: 0 }) });
        const out = await r.tick(at('2026-11-30T21:00:05Z'));
        expect(out[0]!.result.status).toBe('skipped_empty');
        expect(calls.push).not.toHaveBeenCalled();
        expect(await r.tick(at('2026-11-30T21:01:05Z'))).toEqual([]);
    });

    it('retries an assistant template while the assistant is not ready, inside the 1 h window only', async () => {
        const s = new ScheduleStore({ configDir: dir });
        s.ensureSeeded();
        let ready = false;
        const { r, calls } = runner(s, { assistantSummary: () => (ready ? { fired: true } : { fired: false, reason: 'not_ready' }) });
        expect((await r.tick(at('2026-11-30T09:00:10Z')))[0]!.result).toMatchObject({ status: 'retry' });
        expect((await r.tick(at('2026-11-30T09:20:10Z')))[0]!.result).toMatchObject({ status: 'retry' });
        ready = true;
        expect((await r.tick(at('2026-11-30T09:40:10Z')))[0]!.result.status).toBe('served');
        void calls;
        // a run missed for more than an hour is dropped
        const s2 = new ScheduleStore({ configDir: mkdtempSync(join(tmpdir(), 'sched2-')) });
        s2.ensureSeeded();
        const late = runner(s2);
        expect(await late.r.tick(at('2026-11-30T10:30:00Z'))).toEqual([]);
        expect(late.calls.summary).not.toHaveBeenCalled();
    });

    it('assistant_message sends only its own text to the assistant queue, never the push port', async () => {
        const s = new ScheduleStore({ configDir: dir });
        const made = s.upsert({ name: 'Mon deps', template: 'assistant_message', params: { text: 'SECRET weekly dependency check' }, schedule: { times: ['09:00'], days: [1], timeZone: 'UTC' } }, 'owner');
        const id = (made as { job: ScheduledJob }).job.id;
        const { r, calls } = runner(s);
        // 2026-11-30 is a Monday
        const out = await r.tick(at('2026-11-30T09:00:10Z'));
        expect(out[0]!.result.status).toBe('served');
        expect(calls.message).toHaveBeenCalledWith(expect.any(Number), { text: 'SECRET weekly dependency check', messageId: `schedule:${id}:${at('2026-11-30T09:00:00Z')}` });
        expect(calls.push).not.toHaveBeenCalled();
        // Tuesday: nothing
        expect(await r.tick(at('2026-12-01T09:00:10Z'))).toEqual([]);
    });

    it('push templates carry counts only and honor quiet hours; the assistant templates ignore them', async () => {
        const s = new ScheduleStore({ configDir: dir });
        s.upsert({ name: 'Q', template: 'needs_you_digest', schedule: { times: ['23:00'], timeZone: 'UTC', quiet: { from: '22:00', to: '07:00' } } }, 'owner');
        const { r, calls } = runner(s);
        expect(await r.tick(at('2026-11-30T23:00:10Z'))).toEqual([]);
        expect((await r.tick(at('2026-12-01T07:00:10Z')))[0]!.result.status).toBe('served');
        expect(calls.push).toHaveBeenCalledWith({ template: 'needs_you_digest', total: 2 });
        for (const call of calls.push.mock.calls) expect(Object.keys(call[0]).sort()).toEqual(['template', 'total']);
    });

    it('follows the device time zone: the same job fires at 09:00 in New York after the owner reports it', async () => {
        const s = new ScheduleStore({ configDir: dir });
        s.ensureSeeded();
        let tz = 'Asia/Seoul';
        const { r } = runner(s, { deviceTimeZone: () => tz });
        // Seoul morning served at 00:00Z
        expect((await r.tick(at('2026-12-01T00:00:10Z')))[0]!.jobId).toBe(DEFAULT_MORNING_SCHEDULE_ID);
        tz = 'America/New_York';
        // New York 09:00 is 14:00Z: only 14 h after the Seoul run -> guarded
        expect(await r.tick(at('2026-12-01T14:00:10Z'))).toEqual([]);
        // the next day it fires at New York 09:00
        expect((await r.tick(at('2026-12-02T14:00:10Z')))[0]!.jobId).toBe(DEFAULT_MORNING_SCHEDULE_ID);
    });

    it('a failing template does not break the others and is retried', async () => {
        const s = new ScheduleStore({ configDir: dir });
        s.upsert({ name: 'A', template: 'approval_digest', schedule: { times: ['10:00'], timeZone: 'UTC' } }, 'owner');
        s.upsert({ name: 'B', template: 'quota_digest', schedule: { times: ['10:00'], timeZone: 'UTC' } }, 'owner');
        const { r, calls } = runner(s, { approvalSummary: () => { throw new Error('boom'); } });
        const out = await r.tick(at('2026-11-30T10:00:10Z'));
        expect(out.map((o) => o.result.status).sort()).toEqual(['retry', 'served']);
        expect(calls.push).toHaveBeenCalledTimes(1);
    });
});
