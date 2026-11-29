import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { DaemonCommandRouter, getDaemonCommandRegistry } from '../../src/commands/router.js';
import { ScheduleStore, __setScheduleStoreForTests } from '../../src/schedules/schedule-store.js';

let dir: string;
let prevEnv: string | undefined;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sched-cmd-'));
    prevEnv = process.env.ADHDEV_CONFIG_DIR;
    process.env.ADHDEV_CONFIG_DIR = dir;
    __setScheduleStoreForTests(new ScheduleStore({ configDir: dir }));
});
afterEach(() => {
    __setScheduleStoreForTests(null);
    if (prevEnv === undefined) delete process.env.ADHDEV_CONFIG_DIR; else process.env.ADHDEV_CONFIG_DIR = prevEnv;
    rmSync(dir, { recursive: true, force: true });
});

const router = () => new DaemonCommandRouter({} as any);

describe('schedule commands', () => {
    it('are registered with owner sources; the assistant tool verb with tool sources', () => {
        const reg = getDaemonCommandRegistry();
        for (const name of ['schedules_list', 'schedules_upsert', 'schedules_delete', 'schedules_restore_defaults', 'owner_timezone_report']) {
            expect([...reg.get(name)!.sources!].sort()).toEqual(['p2p', 'standalone', 'ws']);
        }
        // `schedule` is a remote work-tier tool, so the remote assistant (external_agent) may call it too.
        expect([...reg.get('assistant_schedule')!.sources!].sort()).toEqual(['external_agent', 'ipc', 'standalone']);
    });

    it('the assistant tool verb is rejected from owner transports, owner commands from ipc', async () => {
        const r = router();
        expect(await r.execute('assistant_schedule', { action: 'list' }, 'p2p')).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
        expect(await r.execute('schedules_list', {}, 'ipc')).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    });

    it('list seeds the two defaults and reports the next run in the owner zone', async () => {
        const r = router();
        expect(await r.execute('owner_timezone_report', { timeZone: 'Asia/Seoul' }, 'standalone')).toMatchObject({ success: true, timeZone: 'Asia/Seoul' });
        expect(await r.execute('owner_timezone_report', { timeZone: 'Nope/Zone' }, 'standalone')).toMatchObject({ success: false, code: 'invalid_time_zone' });
        const res: any = await r.execute('schedules_list', {}, 'standalone');
        expect(res).toMatchObject({ success: true, deviceTimeZone: 'Asia/Seoul', timeZoneReported: true });
        expect(res.schedules.map((s: any) => s.id)).toEqual(['default-morning-summary', 'default-evening-approval']);
        expect(res.schedules[0].nextRunLocal).toMatch(/^\d{4}-\d\d-\d\d 09:00 Asia\/Seoul$/);
    });

    it('upsert / delete / restore_defaults round-trip through the owner commands', async () => {
        const r = router();
        const made: any = await r.execute('schedules_upsert', { job: { name: 'Weekly deps', template: 'assistant_message', params: { text: 'check deps' }, schedule: { times: ['09:00'], days: [1], timeZone: 'Asia/Seoul' } } }, 'p2p');
        expect(made).toMatchObject({ success: true, created: true, schedule: { createdBy: 'owner', resolvedTimeZone: 'Asia/Seoul' } });
        expect(made.message).toContain('Next run:');
        expect(await r.execute('schedules_upsert', { job: { name: 'bad', template: 'assistant_message', params: {}, schedule: { times: ['09:00'] } } }, 'p2p')).toMatchObject({ success: false, code: 'invalid_params' });
        expect(await r.execute('schedules_delete', { id: made.schedule.id }, 'p2p')).toMatchObject({ success: true });
        expect(await r.execute('schedules_delete', { id: made.schedule.id }, 'p2p')).toMatchObject({ success: false, code: 'schedule_not_found' });
        await r.execute('schedules_delete', { id: 'default-evening-approval' }, 'p2p');
        expect(await r.execute('schedules_restore_defaults', {}, 'p2p')).toMatchObject({ success: true, restored: ['default-evening-approval'] });
    });

    it('the assistant tool creates jobs marked createdBy assistant and answers with a one-line message', async () => {
        const r = router();
        const made: any = await r.execute('assistant_schedule', {
            action: 'upsert', name: 'Dependency check', template: 'assistant_message', params: { text: 'check dependencies' },
            schedule: { times: ['09:00'], days: [1], timeZone: 'Asia/Seoul' },
        }, 'ipc');
        expect(made).toMatchObject({ success: true, created: true, schedule: { createdBy: 'assistant' } });
        expect(made.message).toMatch(/^Scheduled "Dependency check"\. Next run: .* Asia\/Seoul\.$/);
        const listed: any = await r.execute('assistant_schedule', { action: 'list' }, 'ipc');
        expect(listed.schedules.some((s: any) => s.createdBy === 'assistant')).toBe(true);
        expect(await r.execute('assistant_schedule', { action: 'delete', id: made.schedule.id }, 'ipc')).toMatchObject({ success: true });
        expect(await r.execute('assistant_schedule', { action: 'wat' }, 'ipc')).toMatchObject({ success: false, code: 'invalid_args' });
    });
});

describe('startScheduleLoop', () => {
    it('seeds from the legacy assistant.json digest once; a second start changes nothing', async () => {
        const { writeFileSync } = await import('fs');
        const { startScheduleLoop } = await import('../../src/schedules/schedule-runtime.js');
        const { AssistantRegistry, setAssistantRegistryForTests } = await import('../../src/assistant/assistant-registry.js');
        const last = Date.parse('2026-11-28T07:00:30Z');
        writeFileSync(join(dir, 'assistant.json'), JSON.stringify({ cliType: 'claude-cli', workspace: '/w', createdAt: 1, digestHour: 7, lastDigestAt: last }));
        setAssistantRegistryForTests(new AssistantRegistry({ configDir: dir }));
        try {
            const store = new ScheduleStore({ configDir: dir });
            startScheduleLoop({ store, tickMs: 3_600_000, firstTickDelayMs: 3_600_000 })();
            expect(store.get('default-morning-summary')).toMatchObject({ schedule: { times: ['07:00'] }, enabled: true, lastRunAt: { '07:00': new Date(last).toISOString() } });
            expect(store.list()).toHaveLength(2);
            const before = JSON.stringify(store.list());
            startScheduleLoop({ store, tickMs: 3_600_000, firstTickDelayMs: 3_600_000 })();
            expect(JSON.stringify(store.list())).toBe(before);
        } finally {
            setAssistantRegistryForTests(null);
        }
    });
});
