/**
 * The daemon-level schedule loop (design 2026-11-29 §4). One 1-minute timer
 * for the whole daemon — deliberately NOT on the assistant runtime's relay
 * tick, because push templates must run with the assistant off. Assistant
 * templates reach the assistant through `getAssistantRuntime()` on each tick
 * and simply wait (retry within the 1 h window) until it is active and ready.
 */
import { LOG } from '../logging/logger.js';
import { getAssistantRuntime } from '../assistant/assistant-runtime.js';
import { getAssistantRegistry } from '../assistant/assistant-registry.js';
import { quotaRemainingPct } from '../assistant/assistant-quota.js';
import { readQuotaCache } from '../quota/refresh.js';
import { deviceTimeZone } from './owner-timezone.js';
import { ScheduleRunner, type ScheduleRunnerPorts } from './schedule-runner.js';
import { NOOP_SCHEDULE_PUSH, getScheduleHostPorts } from './schedule-host-ports.js';
import { ScheduleStore, getScheduleStore, type LegacyDigestSetting } from './schedule-store.js';

export const SCHEDULE_TICK_MS = 60_000;
/** First tick shortly after boot, so a run missed by a restart is served promptly. */
const FIRST_TICK_DELAY_MS = 15_000;
const QUOTA_LOW_REMAINING_PCT = 20;

type RouterLike = { execute(cmd: string, args: Record<string, unknown>, source: string, opts?: Record<string, unknown>): Promise<any> };

export interface ScheduleRuntimeOptions {
    store?: ScheduleStore;
    tickMs?: number;
    firstTickDelayMs?: number;
    /** Overrides for tests / hosts; unset ports use the defaults below. */
    ports?: Partial<ScheduleRunnerPorts>;
    router?: RouterLike;
}

/** The old `assistant.json` digest setting, for the one-time migration. */
export function readLegacyDigestSetting(): LegacyDigestSetting | undefined {
    try {
        const entry = getAssistantRegistry().read();
        if (!entry) return undefined;
        return { digestHour: entry.digestHour, lastDigestAt: entry.lastDigestAt ?? null };
    } catch {
        return undefined;
    }
}

/** Counts of CLI providers by remaining quota (null: nothing measured). */
export function defaultQuotaSummary(now: number = Date.now()): { total: number; byClass: Record<string, number> } | null {
    const cache = readQuotaCache();
    if (!cache) return null;
    const byClass: Record<string, number> = { ok: 0, low: 0, exhausted: 0 };
    let total = 0;
    for (const entry of Object.values(cache)) {
        const pct = quotaRemainingPct(entry, now);
        if (pct === null) continue;
        total++;
        if (pct <= 0) byClass.exhausted!++;
        else if (pct < QUOTA_LOW_REMAINING_PCT) byClass.low!++;
        else byClass.ok!++;
    }
    return total > 0 ? { total, byClass } : null;
}

export function buildScheduleRunnerPorts(opts: ScheduleRuntimeOptions = {}): ScheduleRunnerPorts {
    const host = (): ReturnType<typeof getScheduleHostPorts> => getScheduleHostPorts();
    const assistantReady = () => {
        const rt = getAssistantRuntime();
        return rt && rt.isActive() ? rt : null;
    };
    const base: ScheduleRunnerPorts = {
        assistantSummary: (now, o) => {
            const rt = assistantReady();
            if (!rt) return { fired: false, reason: 'no_assistant' };
            const r = rt.digest.fire(now, o.projects ? { projects: o.projects } : {});
            return r.fired ? { fired: true } : { fired: false, reason: r.reason };
        },
        assistantMessage: (now, input) => {
            const rt = assistantReady();
            if (!rt) return { fired: false, reason: 'no_assistant' };
            const r = rt.digest.fire(now, { text: `[ADHDev scheduled message] ${input.text}`, messageId: input.messageId, requireFollowedProjects: false });
            return r.fired ? { fired: true } : { fired: false, reason: r.reason };
        },
        approvalSummary: (since) => host().approvalSummary?.(since) ?? { total: 0 },
        needsYouSummary: async () => {
            if (host().needsYouSummary) return host().needsYouSummary!();
            if (!opts.router) return { total: 0 };
            try {
                const r = await opts.router.execute('mission_decisions_list', { includeLiveChecks: true }, 'ipc', { inProcess: true });
                const decisions = Array.isArray(r?.ownerDecisions) ? r.ownerDecisions.length : 0;
                const checks = Array.isArray(r?.liveChecks) ? r.liveChecks.length : 0;
                return { total: decisions + checks };
            } catch (e) {
                LOG.debug('Schedules', `needs-you summary unavailable: ${(e as Error)?.message ?? e}`);
                return { total: 0 };
            }
        },
        quotaSummary: () => (host().quotaSummary ? host().quotaSummary!() : defaultQuotaSummary()),
        pushDigest: (p) => (host().pushDigest ?? NOOP_SCHEDULE_PUSH)(p),
        deviceTimeZone: () => deviceTimeZone(),
    };
    return { ...base, ...(opts.ports ?? {}) };
}

/** Seed (+ migrate) the store, then start the loop. Returns the disposer. */
export function startScheduleLoop(opts: ScheduleRuntimeOptions = {}): () => void {
    const store = opts.store ?? getScheduleStore();
    try {
        store.ensureSeeded(readLegacyDigestSetting());
    } catch (e) {
        LOG.warn('Schedules', `could not seed schedules.json: ${(e as Error)?.message ?? e}`);
    }
    const runner = new ScheduleRunner(store, buildScheduleRunnerPorts(opts));
    let running = false;
    const tick = (): void => {
        if (running) return;
        running = true;
        void runner.tick(Date.now())
            .catch((e) => LOG.warn('Schedules', `tick failed: ${(e as Error)?.message ?? e}`))
            .finally(() => { running = false; });
    };
    const first = setTimeout(tick, opts.firstTickDelayMs ?? FIRST_TICK_DELAY_MS);
    const timer = setInterval(tick, opts.tickMs ?? SCHEDULE_TICK_MS);
    (first as { unref?: () => void }).unref?.();
    (timer as { unref?: () => void }).unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
}
