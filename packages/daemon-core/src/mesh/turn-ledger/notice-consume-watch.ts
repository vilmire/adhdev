/** Restore the consume check from the native attempt and its durable delivery claim. */
import type { NotifyKind } from '@adhdev/mesh-shared';
import type { ConsumeView } from '../../sessions/input-consume-ack.js';
import type { NoticeSubmitInventory } from './notice-submit-inventory.js';

const CONSUME_WATCHED_NOTIFY: ReadonlySet<NotifyKind> = new Set([
    'approval', 'choice', 'blocked', 'failed', 'late_completion', 'completed', 'candidate', 'no_progress',
]);

// The driver's 60s in-flight latch plus slack.
const LATCH_EXPIRY_PLUS_SLACK_MS = 65_000;

export interface NoticeConsumeWatchDeps {
    inventory: Pick<NoticeSubmitInventory, 'pending' | 'recoverable' | 'release'>;
    settle(sessionId: string, messageId: string): Promise<ConsumeView | undefined>;
    stillParked(sessionId: string, messageId: string): boolean;
    sessionTurnedSince?(sessionId: string, sinceMs: number): boolean;
    onReleased(messageId: string): void;
    delayMs?: number;
    now?: () => number;
    signal?: AbortSignal;
    admit?: (run: () => Promise<void>) => Promise<void>;
    log?: { warn(m: string): void };
}

export function createNoticeConsumeWatch(deps: NoticeConsumeWatchDeps) {
    const delayMs = deps.delayMs ?? LATCH_EXPIRY_PLUS_SLACK_MS;
    const now = deps.now ?? Date.now;
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const lastChecked = new Map<string, number>();

    deps.signal?.addEventListener('abort', () => {
        for (const timer of timers.values()) clearTimeout(timer);
        timers.clear();
    }, { once: true });

    async function check(operationId: string): Promise<void> {
        if (deps.signal?.aborted) return;
        const item = deps.inventory.pending(operationId);
        if (!item) return;
        const { row, claim } = item;
        const parked = () => deps.stillParked(row.session_id, row.message_id);
        if (parked()) return;
        const view = await deps.settle(row.session_id, row.message_id);
        if (deps.signal?.aborted || parked() || !view || view.sessionId !== row.session_id || view.state === 'consumed') return;
        const fifoOnly = item.restored && row.fifo_only === 1 && row.state === 'queued';
        if (!fifoOnly && (!claim || view.state !== 'not_consumed' || deps.sessionTurnedSince?.(row.session_id, claim.recordedAt))) return;
        if (deps.inventory.release(operationId, fifoOnly ? undefined : view)) {
            deps.onReleased(row.message_id);
            deps.log?.warn(`notice ${row.message_id} returned to backlog (${fifoOnly ? 'restored FIFO' : 'proven unconsumed'})`);
        }
    }

    function watch(operationId: string, notify: NotifyKind): void {
        if (deps.signal?.aborted || timers.has(operationId)) return;
        const item = deps.inventory.pending(operationId);
        if (!item) return;
        const { row } = item;
        const fifoOnly = row.fifo_only === 1 && row.state === 'queued';
        if (fifoOnly ? !item.restored : !CONSUME_WATCHED_NOTIFY.has(notify)) return;
        if (row.outcome === 'queued' && !fifoOnly && !['started', 'submitted', 'uncertain'].includes(row.state)) return;

        const due = fifoOnly ? now() : Math.max(item.claim?.recordedAt ?? 0, row.write_started_at ?? 0) + delayMs;
        const checked = lastChecked.get(operationId);
        const wait = Math.max(0, due - now(), checked === undefined ? 0 : checked + delayMs - now());
        const timer = setTimeout(() => {
            const run = async () => {
                lastChecked.set(operationId, now());
                await check(operationId);
            };
            void (deps.admit ? deps.admit(run) : run()).catch(error => {
                deps.log?.warn(`notice recovery check failed: ${(error as Error).message}`);
            }).finally(() => timers.delete(operationId));
        }, wait);
        timers.set(operationId, timer);
        timer.unref?.();
    }

    function restore(since: number, identify: (meshId: string, writer: string, seq: number) => NotifyKind | undefined): void {
        for (const [id, at] of lastChecked) {
            if (at < since) lastChecked.delete(id);
        }
        for (const id of deps.inventory.recoverable(since)) {
            const item = deps.inventory.pending(id);
            if (!item) continue;
            const { row } = item;
            const notify = identify(row.mesh_id, row.writer, row.seq);
            if (notify) watch(id, notify);
        }
    }

    return { restore, watch };
}
