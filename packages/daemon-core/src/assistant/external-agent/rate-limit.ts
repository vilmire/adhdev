/**
 * In-daemon rate limits for remote assistant calls — the second layer behind the
 * server's own limits (design §8 E4, §4.1 E8). In-memory sliding windows: a daemon
 * restart resets them, which is acceptable for a backstop (the server limits are the
 * durable layer).
 *
 *   every remote call           per client   30 / minute, 2000 / day
 *   project_send                per client    6 / minute,  200 / day
 *   owner-tier call             per daemon    3 / minute,   50 / day
 *   assistant_action            per target session: at most once per 10 s
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export interface RateRule { perMinute: number; perDay: number }

export const REMOTE_CALL_LIMIT: RateRule = { perMinute: 30, perDay: 2000 };
export const REMOTE_PROJECT_SEND_LIMIT: RateRule = { perMinute: 6, perDay: 200 };
export const REMOTE_OWNER_LIMIT: RateRule = { perMinute: 3, perDay: 50 };
export const REMOTE_ACTION_SAME_SESSION_MS = 10_000;

export type RateRefusal = { ok: false; code: 'rate_limited'; scope: string; retryAfterSec: number };

export class RemoteRateLimiter {
    private readonly hits = new Map<string, number[]>();
    private readonly lastAction = new Map<string, number>();

    constructor(private readonly now: () => number = Date.now) {}

    /** Count one hit against `key`/`rule`; refuses (without counting) when either window is full. */
    take(key: string, rule: RateRule, scope: string): { ok: true } | RateRefusal {
        const t = this.now();
        const list = (this.hits.get(key) ?? []).filter((at) => t - at < DAY_MS);
        const inMinute = list.filter((at) => t - at < MINUTE_MS);
        if (inMinute.length >= rule.perMinute) {
            this.hits.set(key, list);
            return { ok: false, code: 'rate_limited', scope, retryAfterSec: Math.max(1, Math.ceil((MINUTE_MS - (t - inMinute[0]!)) / 1000)) };
        }
        if (list.length >= rule.perDay) {
            this.hits.set(key, list);
            return { ok: false, code: 'rate_limited', scope, retryAfterSec: Math.max(1, Math.ceil((DAY_MS - (t - list[0]!)) / 1000)) };
        }
        list.push(t);
        this.hits.set(key, list);
        if (this.hits.size > 2000) this.prune(t);
        return { ok: true };
    }

    /** `assistant_action` on the same target session at most once per 10 s. */
    takeAction(sessionKey: string): { ok: true } | RateRefusal {
        const t = this.now();
        const last = this.lastAction.get(sessionKey);
        if (last !== undefined && t - last < REMOTE_ACTION_SAME_SESSION_MS) {
            return { ok: false, code: 'rate_limited', scope: 'assistant_action_same_session', retryAfterSec: Math.max(1, Math.ceil((REMOTE_ACTION_SAME_SESSION_MS - (t - last)) / 1000)) };
        }
        this.lastAction.set(sessionKey, t);
        if (this.lastAction.size > 500) {
            for (const [k, at] of this.lastAction) if (t - at >= REMOTE_ACTION_SAME_SESSION_MS) this.lastAction.delete(k);
        }
        return { ok: true };
    }

    reset(): void {
        this.hits.clear();
        this.lastAction.clear();
    }

    private prune(t: number): void {
        for (const [k, list] of this.hits) {
            if (!list.some((at) => t - at < DAY_MS)) this.hits.delete(k);
        }
    }
}

let shared: RemoteRateLimiter | null = null;
/** The daemon-wide limiter (tests build their own with an injected clock). */
export function getRemoteRateLimiter(): RemoteRateLimiter {
    return (shared ??= new RemoteRateLimiter());
}
export function resetRemoteRateLimiterForTests(): void {
    shared = null;
}
