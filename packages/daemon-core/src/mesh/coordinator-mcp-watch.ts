/**
 * Coordinator MCP self-recovery (owner-words design §3.6).
 *
 * A coordinator launched without a working `adhdev-mesh` MCP connection cannot do any
 * coordinator work, and used to tell the user to run `/reload-mcp`. Instead the daemon
 * watches the freshly launched session: if it makes no MCP call within the contact
 * window after becoming ready, the daemon restarts that session once (same provider,
 * same workspace, through `restart_session`). If the restarted session is silent too,
 * the daemon stops and sends ONE owner notice. Never a loop.
 */
import { LOG } from '../logging/logger.js';

/** How long a ready coordinator may stay silent toward `adhdev-mesh` before the daemon acts. */
export const COORDINATOR_MCP_CONTACT_WINDOW_MS = 90_000;
/** Restarts the daemon attempts before it gives up and notifies the owner. */
export const COORDINATOR_MCP_MAX_RESTARTS = 1;
/** Readiness polling cadence, and the longest the daemon waits for a session to become ready. */
export const COORDINATOR_MCP_READY_POLL_MS = 2_000;
export const COORDINATOR_MCP_READY_TIMEOUT_MS = 5 * 60_000;

export interface CoordinatorMcpWatchSubject {
    meshId: string;
    sessionId: string;
    cliType: string;
    workspace?: string;
}

export interface CoordinatorMcpWatchPorts {
    now(): number;
    /** True once the session accepts input (the clock for the contact window starts here). */
    isReady(sessionId: string): boolean;
    /** True when the session made any MCP contact at or after `sinceMs`. */
    hasContactSince(sessionId: string, sinceMs: number): boolean;
    /** True when the session is gone, owner-stopped, or draining: never restart those. */
    isStoppedOrGone(sessionId: string): boolean;
    restart(subject: CoordinatorMcpWatchSubject): Promise<{ success: boolean; error?: string }>;
    notifyOwner(subject: CoordinatorMcpWatchSubject, detail: { restarts: number; restartError?: string }): void;
}

export interface CoordinatorMcpWatchHandle { cancel(): void }

/** Arm the watch for one coordinator launch. Timers are unref'd; `cancel()` clears them. */
export function watchCoordinatorMcpContact(
    subject: CoordinatorMcpWatchSubject,
    ports: CoordinatorMcpWatchPorts,
): CoordinatorMcpWatchHandle {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let cancelled = false;
    let restarts = 0;
    let armedAt = ports.now();

    const schedule = (fn: () => void, ms: number): void => {
        if (cancelled) return;
        timer = setTimeout(fn, ms);
        (timer as { unref?: () => void }).unref?.();
    };

    const awaitReady = (): void => {
        if (cancelled) return;
        if (ports.isStoppedOrGone(subject.sessionId)) return;
        if (ports.isReady(subject.sessionId)) {
            const readyAt = ports.now();
            schedule(() => { void check(readyAt); }, COORDINATOR_MCP_CONTACT_WINDOW_MS);
            return;
        }
        if (ports.now() - armedAt > COORDINATOR_MCP_READY_TIMEOUT_MS) return; // never became ready: not an MCP verdict
        schedule(awaitReady, COORDINATOR_MCP_READY_POLL_MS);
    };

    const check = async (readyAt: number): Promise<void> => {
        if (cancelled || ports.isStoppedOrGone(subject.sessionId)) return;
        // Contact counts from the (re)launch, not only from readiness: an early tools/list is contact too.
        if (ports.hasContactSince(subject.sessionId, armedAt) || ports.hasContactSince(subject.sessionId, readyAt)) return;
        if (restarts >= COORDINATOR_MCP_MAX_RESTARTS) {
            LOG.warn('MeshCoordinator', `Coordinator ${subject.sessionId} still has no MCP contact after ${restarts} restart(s); notifying the owner`);
            ports.notifyOwner(subject, { restarts });
            return;
        }
        restarts += 1;
        LOG.warn('MeshCoordinator', `Coordinator ${subject.sessionId} made no adhdev-mesh MCP call within ${COORDINATOR_MCP_CONTACT_WINDOW_MS / 1000}s of becoming ready; restarting it (attempt ${restarts})`);
        let outcome: { success: boolean; error?: string };
        try { outcome = await ports.restart(subject); } catch (e) { outcome = { success: false, error: (e as Error)?.message ?? String(e) }; }
        if (cancelled) return;
        if (!outcome.success) {
            ports.notifyOwner(subject, { restarts, ...(outcome.error ? { restartError: outcome.error } : {}) });
            return;
        }
        armedAt = ports.now();
        awaitReady();
    };

    awaitReady();
    return { cancel() { cancelled = true; if (timer) clearTimeout(timer); timer = null; } };
}

type OwnerNotifier = CoordinatorMcpWatchPorts['notifyOwner'];
let extraOwnerNotifier: OwnerNotifier | null = null;

/** Optional extra owner-notice channel (e.g. the assistant `[ADHDev notice]` relay); the mesh record is always written. */
export function setCoordinatorMcpOwnerNotifier(fn: OwnerNotifier | null): void {
    extraOwnerNotifier = fn;
}

/** Default owner notice: one published mesh record plus the optional extra channel. */
export function notifyCoordinatorMcpUnreachable(
    subject: CoordinatorMcpWatchSubject,
    detail: { restarts: number; restartError?: string },
    record: (meshId: string, kind: string, scalars: Record<string, unknown>) => void,
): void {
    const tried = detail.restarts > 0
        ? `The daemon restarted the coordinator session ${detail.restarts} time(s)${detail.restartError ? ` (restart failed: ${detail.restartError})` : ' and it still did not reach adhdev-mesh'}.`
        : 'The daemon did not restart the session.';
    try {
        record(subject.meshId, 'coordinator_mcp_unreachable', {
            sessionId: subject.sessionId,
            providerType: subject.cliType,
            payload: { workspace: subject.workspace, restarts: detail.restarts, message: `The ${subject.cliType} coordinator never connected to its adhdev-mesh tools. ${tried}` },
        });
    } catch (e) {
        LOG.warn('MeshCoordinator', `owner notice record failed: ${(e as Error)?.message ?? e}`);
    }
    try { extraOwnerNotifier?.(subject, detail); } catch { /* best effort */ }
}
