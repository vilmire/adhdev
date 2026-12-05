// AUTOLAUNCH-TASK-RACE — the defect this module exists for, and the rationale for the
// per-task lock that lives in mesh-queue-assignment (`autoLaunchTaskInProgress`).
//
// `triggerMeshQueue` has NO mesh-level mutex and is called from five non-cooperating sites
// (the 4s reconcile timer, three fire-and-forget event triggers, and the MCP tool). Its
// per-task body is `await`-interruptible at `resolveUsableProvider` and at the `launch_cli`
// dispatch, and every duplicate-suppression gate ahead of those awaits reads state that the
// in-flight racer has not written yet:
//   - the per-task await-claim guard reads `task.autoLaunch.status === 'completed'`, which is
//     only stamped AFTER the launch returns;
//   - `nodeHasLiveSessionPendingClaim` / `liveSessionCountForNode` scan the instanceManager,
//     which the not-yet-spawned session is absent from;
//   - the per-NODE lock (`autoLaunchInProgress`) is keyed by node, so two racers that pick
//     DIFFERENT candidate nodes never collide on it.
// So two concurrent calls scanning the same pending task each ran a full launch. Both locks
// are required and neither subsumes the other (node concurrency ≠ task duplication).
//
// The symptom split on whether the task carried a `targetNodeId`:
//   - pinned   → the racers converge on the one candidate node, one claim wins and the loser's
//                session is a silent orphan: the task stays `pending` while a session sits at
//                totalMessages 0 (observed live: tasks 912c337f, 7d47d11a);
//   - unpinned → the racers pick different nodes and BOTH sessions spawn (observed: dc9f9dd3).
// Ledger proof of the overlap: one call observed node_37e5fee8 already node-locked at
// 11:22:26.133Z — before that same call had begun its own launch — which only a second
// concurrent call already inside the launch can produce.
//
// This module holds the two state-level defences behind that lock. The lock is what PREVENTS
// a duplicate launch; these two deal with what a duplicate leaves behind —
//   - sweepAutoLaunchOrphanSessions   surfaces a race-loser session nothing else reclaims;
//   - autoLaunchWriteWouldClobberWinner keeps task.autoLaunch pointing at the session that
//     actually got the work, instead of whichever racer wrote last.
// Split out of mesh-queue-assignment (a frozen file-size baseline entry) rather than grown
// inside it. It must NOT import back from mesh-queue-assignment — that module calls into this
// one, so the pair would cycle. Its idle predicate is mesh-shared's (the same one the drain uses).
import { findLocalCliInstance } from './cli-instance-lookup.js';
import type { DaemonComponents } from '../boot/daemon-components.js';
import { getMachineId } from '../config/config.js';
import { LOG } from '../logging/logger.js';
import { canonicalDaemonId, daemonIdsEquivalent, isIdleSessionState, sessionIdsEquivalent, readText, isLightWorkerSession } from '@adhdev/mesh-shared';
import { getQueue, getQueueEntryById, meshTaskNotBeforeReady } from './mesh-work-queue.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue.js';
import { notifyMeshCoordinator } from './turn-ledger/deliver.js';
import { AUTO_LAUNCH_LEDGER_DEDUP_MAX, recordAutoLaunchEvent } from './mesh-queue-observability.js';
import { readRecentSessionClaimRefusal } from './mesh-claim-refusal.js';
import { sessionHasActiveAssignment } from './mesh-scheduling-fitness.js';
import { taskIsParked } from './mesh-task-parking.js';
import { MeshRuntimeStore } from './mesh-runtime-store.js';
import { evaluateTaskOwnedPathsAdmission } from './mesh-runtime-store-claim.js';
import { DEFAULT_DELEGATED_SESSION_IDLE_TTL_MINUTES } from '../repo-mesh-types.js';

// See the AUTOLAUNCH-CLAIM-CHURN block in mesh-queue-assignment for why the await-claim window
// exists. Defined here (not imported) so this module stays free of a back-import cycle;
// mesh-queue-assignment re-exports it, which is the name the rest of the codebase uses.
export const AUTO_LAUNCH_AWAIT_CLAIM_MS = 90_000;
const AUTO_LAUNCH_AWAIT_CLAIM_BACKOFF_CAP_CYCLES = 2;

/**
 * How far a foreign timestamp may sit AHEAD of this daemon's clock before it is
 * read as clock-untrustworthy rather than merely fresh. Sized to absorb ordinary
 * write/read jitter without admitting genuine skew. Matches the ±2s future
 * tolerance mesh-completion-live-gate.ts applies to untrusted completion
 * evidence, and the bound mesh-turn-presentation.ts uses for `updated_at`.
 */
export const FOREIGN_TIMESTAMP_FUTURE_SKEW_TOLERANCE_MS = 2_000;

/**
 * CLOCK-LOWER-BOUND (2026-09-21): is `foreignAtMs` inside a freshness window that
 * GRANTS AN EXEMPTION, given a clock we do not control?
 *
 * `autoLaunch.updatedAt` is a foreign timestamp — an ISO string stamped by
 * whichever node ran the launch — so it is not guaranteed to precede this
 * daemon's `now`. Node skew, an NTP step, or a replicated row can put it in the
 * future, which makes a bare `now - t < window` age NEGATIVE and the comparison
 * UNCONDITIONALLY TRUE. Every one of this predicate's call sites reads `true` as
 * "a claim is already in flight, hold off" — so a future stamp does not merely
 * blur a heuristic, it suppresses the corrective action PERMANENTLY: the window
 * never closes, the auto-launch is never retried, the duplicate-launch guard
 * never releases, and the task sits `pending` forever.
 *
 * ★The lower bound must REJECT, not clamp. `Math.max(0, age)` would score a
 * future stamp as age 0 — "stamped this very instant", the freshest possible
 * reading — which is the STRONGEST possible pass of the exemption and leaves the
 * defect exactly where it was. A negative age is not fresh evidence; it is an
 * untrustworthy-clock signal, and the safe reading of untrustworthy liveness
 * evidence is to DECLINE the exemption and let the normal retry/timeout path
 * decide.
 *
 * Mirrors the house shape already used for untrusted evidence elsewhere:
 * mesh-completion-live-gate.ts rejects `observedAt > nowMs + 2_000` outright as
 * `stale_evidence_timestamp`; mesh-stall-watchdog.ts requires a non-negative
 * `causalEvidenceAgeMs` conjunct; mesh-refine-zombie-sweep.ts gates its grace
 * window on `ageMs >= 0`.
 */
export function isWithinForeignFreshnessWindow(
    foreignAtMs: number,
    nowMs: number,
    windowMs: number,
): boolean {
    if (!Number.isFinite(foreignAtMs)) return false;
    const ageMs = nowMs - foreignAtMs;
    // Future-dated beyond ordinary jitter → the clock cannot be reconciled with
    // ours; decline the exemption rather than granting it forever.
    if (ageMs < -FOREIGN_TIMESTAMP_FUTURE_SKEW_TOLERANCE_MS) return false;
    return ageMs < windowMs;
}

/**
 * The await-claim specialisation of {@link isWithinForeignFreshnessWindow} —
 * "was this auto-launch record stamped recently enough that its session is still
 * plausibly on its way to claim?". Shared by every call site that reads
 * `autoLaunch.updatedAt` against {@link AUTO_LAUNCH_AWAIT_CLAIM_MS} so the four
 * of them cannot drift apart on the clock question.
 */
export function isAutoLaunchWithinAwaitClaimWindow(
    launchedAtMs: number,
    nowMs: number = Date.now(),
    windowMs: number = AUTO_LAUNCH_AWAIT_CLAIM_MS,
): boolean {
    return isWithinForeignFreshnessWindow(launchedAtMs, nowMs, windowMs);
}
// Local mirror of REMOTE_IDLE_SESSION_TTL_MS (mesh-event-forwarding) — kept as a copy to avoid
// a cross-module import cycle. Used when (re)registering a launched remote session as an idle
// claim candidate during the await-claim re-drive.
export const AUTO_LAUNCH_REMOTE_IDLE_TTL_MS = 5 * 60 * 1000;

function localCoordinatorDaemonId(): string | undefined {
    return canonicalDaemonId(readText(getMachineId()));
}

/**
 * True when a session is a coordinator/assistant session or explicitly marked
 * `spawnedForTaskId: null` (non-task-bound persistent session) and must never be
 * treated as an auto-launched task worker by orphan/recovery sweeps.
 */
export function isProtectedNonAutoLaunchSession(
    state: any,
    settings: Record<string, unknown> = (state?.settings as Record<string, unknown>) || {},
): boolean {
    if (settings.spawnedForTaskId === null || state?.spawnedForTaskId === null || state?.launchRecord?.spawnedForTaskId === null) {
        return true;
    }
    const role = readText(settings.meshRole || settings.role || state?.role).toLowerCase();
    if (role === 'coordinator' || role === 'assistant') return true;
    if (settings.assistant === true || settings.isAssistant === true) return true;
    if (readText(settings.meshCoordinatorFor)) return true;
    const launchedBy = readText(state?.launchRecord?.launchedBy || settings.launchedBy).toLowerCase();
    if (launchedBy === 'assistant') return true;
    return false;
}

// AUTOLAUNCH-ORPHAN-SWEEP. Per-(mesh,session) de-dup so a still-unclaimed orphan is reported
// ONCE, not on every 4s reconcile tick.
const autoLaunchOrphanNotified = new Set<string>();
// First tick at which a session was seen in the orphan condition, per (mesh,session). The
// report waits for the condition to PERSIST past the grace window below; cleared the moment
// the session stops looking orphaned.
const autoLaunchOrphanFirstSeenAtMs = new Map<string, number>();
// Grace before an orphan is reported. The sweep can otherwise fire in the very tick a task was
// legitimately assigned elsewhere: an idle session that the drain simply did not pick this pass
// momentarily matches the orphan shape, and it is a perfectly healthy worker that the next
// drain can still use. One reconcile tick is 4s, so this spans several ticks — long enough that
// only a session nothing is going to touch survives it, short enough to beat the 3-minute
// PTY-stall monitor that was the accidental discovery path live.
const AUTO_LAUNCH_ORPHAN_GRACE_MS = 30_000;

/** @internal Test-only: clear the orphan-report de-dup and grace tracking between cases. */
export function __resetAutoLaunchOrphanNotifiedForTests(): void {
    autoLaunchOrphanNotified.clear();
    autoLaunchOrphanFirstSeenAtMs.clear();
}

/** @internal Test-only: backdate a session's first-seen-orphan stamp so a case can exercise
 *  the post-grace report without sleeping out AUTO_LAUNCH_ORPHAN_GRACE_MS. */
export function __seedAutoLaunchOrphanFirstSeenForTests(meshId: string, sessionId: string, atMs: number): void {
    autoLaunchOrphanFirstSeenAtMs.set(`${meshId}::${sessionId}`, atMs);
}

// AUTOLAUNCH-ORPHAN-SWEEP. Defence layer behind the per-task lock. The lock is what STOPS a
// race-loser session from being created; this is what surfaces the ones that already exist
// (from a pre-fix daemon, or any future path that still produces one).
//
// A race-loser session is invisible to every existing recovery path: it holds no assigned task
// (so the reclaim watchdog ignores it), it is `idle` (so no stall/no-progress monitor fires),
// and nothing links it back to the task it lost. Observed live, the only thing that eventually
// noticed was an UNRELATED PTY-stall monitor three minutes later, and clearing it needed a
// manual `mesh_remove_node`.
//
// Detection: a local session stamped `autoLaunchedForQueueTaskId` that is idle, holds no
// assigned task, and whose originating task is either (a) already assigned to a DIFFERENT
// session, or (b) no longer active at all. Either way this session can never receive the work
// it was spawned for.
//
// Deliberately NOTIFY-only, never auto-stop: an idle mesh session is a reusable worker (a
// later pending task can legitimately claim it through the normal idle drain), and killing a
// session on an inference about a race would be a destructive action taken on incomplete
// evidence. Confirmed completions and idle limits are handled by the lifetime reaper.
/**
 * The accurate "who reclaims this" sentence for the orphan notice. It used to say "nothing
 * reclaims it on its own", which was only true of the orphan sweep itself — the idle
 * delegated-session reaper (mesh-idle-session-reaper.ts, 5-min cadence) stops any
 * coordinator-launched session idle past the mesh's TTL. Overstating it made coordinators
 * run manual cleanups they did not need (mission 1b2f2bb6). `undefined` = the caller did not
 * resolve the policy; fall back to the default TTL, which is what an unconfigured mesh uses.
 */
/**
 * The idle reaper's cadence, as the notice states it. Mirrors
 * `IDLE_SESSION_REAP_INTERVAL_MS` (mesh-housekeeping-tick.ts) rather than importing it:
 * that module imports the queue drain, which imports this one, so the import would cycle.
 * A test pins the two equal.
 */
export const ORPHAN_NOTICE_REAP_CADENCE_MS = 5 * 60 * 1000;

export function describeOrphanReclaim(idleTtlMinutes: number | undefined): string {
    const ttl = idleTtlMinutes ?? DEFAULT_DELEGATED_SESSION_IDLE_TTL_MINUTES;
    if (!(ttl > 0)) {
        return 'The age-based idle-session reaper is disabled for this mesh (delegatedSessionIdleTtlMinutes: 0). Completion acceptance and the configured idle cap may still stop it automatically.';
    }
    const cadenceMinutes = Math.round(ORPHAN_NOTICE_REAP_CADENCE_MS / 60_000);
    return `If it stays idle, the idle-session reaper stops it once it has been idle for ${ttl} min (checked every ${cadenceMinutes} min, so up to ~${ttl + cadenceMinutes} min). Completion acceptance and the configured idle cap may reclaim it sooner.`;
}

export function sweepAutoLaunchOrphanSessions(
    components: DaemonComponents,
    meshId: string,
    opts: { idleTtlMinutes?: number } = {},
): void {
    let sessions: any[];
    try {
        sessions = components.instanceManager?.getByCategory?.('cli') || [];
    } catch {
        return; // best-effort: the sweep must never break the dispatch pass
    }
    if (!sessions.length) return;

    for (const inst of sessions) {
        // These stamps are the same live object returned by CLI getState().
        // Keep the full-state fences below for legacy instances and real candidates.
        const liveSettings = inst.settings;
        if (liveSettings && typeof liveSettings === 'object') {
            if (readText(liveSettings.meshNodeFor) !== meshId) continue;
            if (!readText(liveSettings.autoLaunchedForQueueTaskId)) continue;
            if (isProtectedNonAutoLaunchSession(inst, liveSettings)) continue;
        }
        let state: any;
        try { state = inst.getState(); } catch { continue; }
        const settings = (state?.settings as Record<string, unknown>) || {};
        if (isProtectedNonAutoLaunchSession(state, settings)) continue;
        // A light-task session is pinned to one task's workspace: never reported as an orphaned node worker.
        if (isLightWorkerSession({ settings: liveSettings }) || isLightWorkerSession(state)) continue;
        if (readText(settings.meshNodeFor) !== meshId) continue;
        const originTaskId = readText(settings.autoLaunchedForQueueTaskId);
        if (!originTaskId) continue;
        const sessionId = readText(state?.instanceId);
        if (!sessionId) continue;
        // Only an IDLE session can be an orphan: one that is generating/starting/awaiting
        // approval is doing something, and one that already holds an assigned task won.
        if (!isIdleSessionState(state)) continue;
        if (sessionHasActiveAssignment(meshId, sessionId)) continue;
        const originTask = getQueueEntryById(meshId, originTaskId);
        const assignedElsewhere = !!originTask
            && originTask.status === 'assigned'
            && !!readText(originTask.assignedSessionId)
            && !sessionIdsEquivalent(readText(originTask.assignedSessionId), sessionId);
        const originGone = !originTask
            || (originTask.status !== 'pending' && originTask.status !== 'assigned');
        const dedupKey = `${meshId}::${sessionId}`;
        // A still-pending origin task is NOT an orphan signal: this session is very likely the
        // launched worker on its way to claim it, which is the normal path.
        if (!assignedElsewhere && !originGone) {
            autoLaunchOrphanFirstSeenAtMs.delete(dedupKey);
            continue;
        }
        // GRACE: require the orphan condition to PERSIST. A single matching tick is not
        // evidence — a healthy idle worker the drain merely did not pick this pass looks
        // identical, and reporting it would page the coordinator about a session that is
        // about to be reused. Only a session still stranded after the window is a real orphan.
        const nowMs = Date.now();
        const firstSeenAtMs = autoLaunchOrphanFirstSeenAtMs.get(dedupKey);
        if (firstSeenAtMs === undefined) {
            autoLaunchOrphanFirstSeenAtMs.set(dedupKey, nowMs);
            // Bound memory: drop the oldest insertion (Map preserves insertion order). A
            // dropped stamp only restarts one session's grace, which is harmless.
            if (autoLaunchOrphanFirstSeenAtMs.size > AUTO_LAUNCH_LEDGER_DEDUP_MAX) {
                const oldest = autoLaunchOrphanFirstSeenAtMs.keys().next().value;
                if (oldest !== undefined) autoLaunchOrphanFirstSeenAtMs.delete(oldest);
            }
            continue;
        }
        if (nowMs - firstSeenAtMs < AUTO_LAUNCH_ORPHAN_GRACE_MS) continue;
        if (autoLaunchOrphanNotified.has(dedupKey)) continue;
        autoLaunchOrphanNotified.add(dedupKey);
        if (autoLaunchOrphanNotified.size > AUTO_LAUNCH_LEDGER_DEDUP_MAX) {
            const oldest = autoLaunchOrphanNotified.values().next().value;
            if (oldest !== undefined) autoLaunchOrphanNotified.delete(oldest);
        }
        const nodeId = readText(settings.meshNodeId) || readText(settings.nodeId);
        const detail = assignedElsewhere
            ? `task ${originTaskId} is assigned to a different session (${readText(originTask!.assignedSessionId)})`
            : `task ${originTaskId} is no longer active (${originTask ? originTask.status : 'absent from the queue'})`;
        recordAutoLaunchEvent(meshId, {
            phase: 'skipped',
            taskId: originTaskId,
            reason: 'auto_launch_orphan_session_detected',
            nodeId,
            sessionId,
        });
        const reclaim = describeOrphanReclaim(opts.idleTtlMinutes);
        LOG.warn('MeshQueue', `AUTOLAUNCH-ORPHAN-SWEEP: session ${sessionId}${nodeId ? ` on node ${nodeId}` : ''} (mesh ${meshId}) was auto-launched for task ${originTaskId} but ${detail}; it is idle with no work. ${reclaim}`);
        try {
            notifyMeshCoordinator({
                event: 'mesh:dispatch_blocked',
                meshId,
                nodeLabel: nodeId || meshId,
                ...(nodeId ? { nodeId } : {}),
                metadataEvent: {
                    source: 'mesh_auto_launch_orphan_session',
                    taskId: originTaskId,
                    sessionId,
                    reason: 'auto_launch_orphan_session_detected',
                },
                coordinatorMessage: `[System] Mesh session ${sessionId}${nodeId ? ` on node ${nodeId}` : ''} was auto-launched for task ${originTaskId}, but ${detail}. The session is idle with no work assigned; it can still claim other queued work through the normal idle drain. ${reclaim}`,
                queuedAt: Date.now(),
                ...(readText(originTask?.sourceCoordinatorSessionId)
                    ? { targetCoordinatorSessionId: readText(originTask!.sourceCoordinatorSessionId) }
                    : {}),
                ...(localCoordinatorDaemonId() ? { targetCoordinatorDaemonId: localCoordinatorDaemonId() } : {}),
            });
        } catch (e: any) {
            LOG.warn('MeshQueue', `AUTOLAUNCH-ORPHAN-SWEEP: failed to queue the coordinator notification for session ${sessionId}: ${e?.message || e}`);
        }
    }
}

// AUTOLAUNCH-WINNER-CLOBBER. `recordTaskAutoLaunch` replaces `entry.autoLaunch` WHOLESALE, so
// whichever racer finishes LAST owns the field regardless of which one actually won the claim.
// Live consequence: the task was assigned to the winning session while `autoLaunch` named the
// ORPHAN loser — a ledger-based diagnosis reading that field is pointed at the wrong session,
// and the coordinator was in fact misled by it while diagnosing this very defect.
//
// The per-task lock above makes overlapping racers impossible going forward; this is the
// second, state-level guard for the records that still arrive out of order (a late `failed`
// from a remote dispatch whose reply lands after another path already completed, a `skipped`
// emitted by a subsequent reconcile tick before the claim flips the row out of `pending`).
//
// Rule: a non-winning write (skipped / failed, or a started/completed naming a DIFFERENT
// session) must not overwrite an in-window `completed` record that names a session. Returns
// true when the write is suppressed. The ledger event is still emitted by the caller either
// way, so nothing is lost for diagnosis — only the authoritative field is protected.
export function autoLaunchWriteWouldClobberWinner(meshId: string, taskId: string, args: {
    status: 'skipped' | 'started' | 'failed' | 'completed';
    sessionId?: string;
    nodeId?: string;
}, awaitClaimWindowMs: number): boolean {
    // A completed record naming a session IS the winner claim — always let it land.
    if (args.status === 'completed' && readText(args.sessionId)) return false;
    let existing: MeshWorkQueueEntry['autoLaunch'] | undefined;
    try {
        existing = getQueueEntryById(meshId, taskId)?.autoLaunch;
    } catch {
        return false; // never let the guard itself break the write path
    }
    const heldSessionId = existing ? readText(existing.sessionId) : '';
    if (!existing || existing.status !== 'completed' || !heldSessionId) return false;
    // Only protect the record while its await-claim window (or an active await-claim backoff
    // extension) is open. Past that the launch is no longer authoritative (driveExpiredAwaitClaim
    // owns it) and normal recording must resume, otherwise a stale winner would freeze the field
    // forever.
    // CLOCK-LOWER-BOUND: a future-dated `updatedAt` must not freeze the winner field
    // forever — see isWithinForeignFreshnessWindow.
    const heldAtMs = Date.parse(existing.updatedAt);
    const inBaseWindow = isAutoLaunchWithinAwaitClaimWindow(heldAtMs, Date.now(), awaitClaimWindowMs);
    const inBackoff = autoLaunchAwaitClaimBackoff.has(`${meshId}::${taskId}`);
    if (!inBaseWindow && !inBackoff) return false;
    // A started/completed for the SAME session is that session's own progression — allow it.
    if (sessionIdsEquivalent(readText(args.sessionId), heldSessionId)) return false;
    LOG.info('MeshQueue', `AUTOLAUNCH-WINNER-CLOBBER: suppressed a '${args.status}' autoLaunch write for task ${taskId} (mesh ${meshId}) that would have overwritten the in-window launch record for session ${heldSessionId}; the field keeps pointing at the actually-launched session.`);
    return true;
}

// The floor-wait-clock clobber guard (autoLaunchWriteWouldClobberDifficultyFloorWaitClock)
// lived here until the floor-skip path itself needed the winner guard above: it moved to
// mesh-difficulty-floor.ts — its actual domain — so THIS module no longer imports from that
// one, keeping the floor→integrity import (for autoLaunchWriteWouldClobberWinner) acyclic.

// ── await-claim window state ───────────────────────────────────────────────────────────
// Moved out of mesh-queue-assignment (frozen file-size baseline) as a pure, self-contained
// cluster: the per-task await-claim backoff map and the three read-only helpers over it.
// driveExpiredAwaitClaim itself stays in mesh-queue-assignment because it calls
// tryAssignQueueTask, which lives there — moving it would cycle the two modules.
// Per-task await-claim backoff state, keyed `${meshId}::${taskId}`. `cycles` counts how many
// times the window has been extended; `nextAttemptAtMs` rate-limits the re-drive to the backoff
// cadence so the 4s reconcile tick does not hammer it. Cleared once the task claims, the direct
// dispatch fires, or a respawn is authorized. In-memory (per process); a stale entry is harmless
// (it only defers a respawn) and self-clears on the next resolution.
interface AwaitClaimBackoffState {
    cycles: number;
    nextAttemptAtMs: number;
    admissionBlocked?: boolean;
}
// Exported as the map itself rather than behind get/set/delete accessors: its sole mutator is
// driveExpiredAwaitClaim, which must stay in mesh-queue-assignment (it calls tryAssignQueueTask
// from there), and six one-line accessors would be more surface than the map.
export const autoLaunchAwaitClaimBackoff = new Map<string, AwaitClaimBackoffState>();
export function __seedAutoLaunchAwaitClaimBackoffForTests(meshId: string, taskId: string, state: AwaitClaimBackoffState): void {
    autoLaunchAwaitClaimBackoff.set(`${meshId}::${taskId}`, { ...state });
}

// Backoff window for a given cycle count: 90 → 180 → 360s (capped at the cap-cycle multiplier).
export function awaitClaimWindowMs(cycles: number): number {
    return AUTO_LAUNCH_AWAIT_CLAIM_MS * Math.pow(2, Math.min(cycles, AUTO_LAUNCH_AWAIT_CLAIM_BACKOFF_CAP_CYCLES));
}

// Does the coordinator's remote-session view (MeshRuntimeStore remote idle sessions, populated by
// mesh event forwarding) currently show this session as a live idle claim candidate? Positive
// evidence the launched remote session is reachable — used to re-drive its claim directly instead
// of respawning. Absence is NOT proof the session is gone (the agent:ready pull may simply have
// been lost), so callers treat a false here as UNKNOWN liveness, never a definitive terminal.
export function remoteSessionAppearsLive(meshId: string, sessionId: string): boolean {
    if (!sessionId) return false;
    try {
        return MeshRuntimeStore.getInstance().getRemoteIdleSessions(meshId)
            .some(s => sessionIdsEquivalent(s.sessionId, sessionId));
    } catch {
        return false;
    }
}

export function localSessionAppearsLive(components: DaemonComponents, meshId: string, sessionId: string): boolean {
    if (!sessionId) return false;
    try {
        const inst = findLocalCliInstance(components, sessionId);
        if (!inst) return false;
        return [inst].some((inst: any) => {
            try {
                const state = inst.getState?.();
                const sid = readText(state?.instanceId);
                if (!sid || !sessionIdsEquivalent(sid, sessionId)) return false;
                const settings = (state?.settings as Record<string, unknown>) || {};
                if (isProtectedNonAutoLaunchSession(state, settings)) return false;
                if (isLightWorkerSession(state)) return false; // never a free worker of the node
                const sessionMeshId = readText(settings.meshNodeFor);
                if (sessionMeshId && sessionMeshId !== meshId) return false;
                return isIdleSessionState(state) && !sessionHasActiveAssignment(meshId, sid);
            } catch {
                return false;
            }
        });
    } catch {
        return false;
    }
}

/** True when a LOCAL CLI session with this id exists and is an assistant / coordinator / null-spawn session. */
export function localSessionIsProtected(components: DaemonComponents, sessionId: string): boolean {
    if (!sessionId) return false;
    try {
        const inst = findLocalCliInstance(components, sessionId);
        const state = inst?.getState?.();
        if (!state) return false;
        return isProtectedNonAutoLaunchSession(state, (state.settings as Record<string, unknown>) || {});
    } catch {
        return false;
    }
}

const ADMISSION_BLOCKED_CLAIM_REASONS = new Set([
    'owned_paths_conflict',
    'not_before_delayed',
    'task_parked',
    'node_busy_with_active_assignment',
    'node_active_task_conflict',
    'parallel_cap_reached',
    'code_change_cap_reached',
]);

export function isTaskKnownAdmissionBlocked(
    meshId: string,
    task: MeshWorkQueueEntry,
    sessionId?: string,
    nowMs: number = Date.now(),
): { blocked: boolean; reason?: string; detail?: string } {
    if (taskIsParked(task)) {
        return { blocked: true, reason: 'task_parked' };
    }
    if (!meshTaskNotBeforeReady(task, nowMs)) {
        return { blocked: true, reason: 'not_before_delayed' };
    }
    let ownedPathsVerifiedClear = false;
    try {
        const ownedAdmission = evaluateTaskOwnedPathsAdmission(MeshRuntimeStore.getInstance(), meshId, task);
        if (!ownedAdmission.allowed) {
            return {
                blocked: true,
                reason: 'owned_paths_conflict',
                ...(ownedAdmission.detail ? { detail: ownedAdmission.detail } : {}),
            };
        }
        ownedPathsVerifiedClear = true;
    } catch { /* best-effort check */ }
    if (sessionId) {
        const recent = readRecentSessionClaimRefusal(meshId, sessionId, nowMs);
        // A cached owned_paths_conflict refusal is stale once the live check above has
        // cleared THIS task: honouring it would hold the released task in backoff until
        // the refusal TTL lapses instead of re-driving it immediately.
        const staleOwnedPathsRefusal = recent?.reason === 'owned_paths_conflict' && ownedPathsVerifiedClear;
        if (recent && !staleOwnedPathsRefusal && ADMISSION_BLOCKED_CLAIM_REASONS.has(recent.reason)) {
            return {
                blocked: true,
                reason: recent.reason,
            };
        }
    }
    return { blocked: false };
}

// (A) Respawn-guard remote-awareness. The session ids of pending tasks whose auto-launch record
// targets `nodeId` (status started/completed with a sessionId) and is still inside its await-claim
// window — the base 90s window OR an active backoff extension. Such a session is ALREADY on its way
// to claim even when it is REMOTE (invisible to this daemon's instanceManager), so counting it
// suppresses a duplicate launch that would otherwise spawn a ghost.
export function inWindowAutoLaunchSessionIdsForNode(
    meshId: string,
    nodeId: string,
    opts?: { forTask?: Pick<MeshWorkQueueEntry, 'id' | 'reviewerWorkspace'> },
): string[] {
    const nowMs = Date.now();
    const out: string[] = [];
    for (const task of getQueue(meshId, { status: ['pending'] as any })) {
        if (taskIsParked(task)) continue;
        if (opts?.forTask) {
            if (opts.forTask.reviewerWorkspace) {
                if (task.id !== opts.forTask.id) continue;
            } else if (task.reviewerWorkspace) {
                continue;
            }
        }
        const al = task.autoLaunch;
        const sid = al ? readText(al.sessionId) : '';
        if (!al || (al.status !== 'started' && al.status !== 'completed') || !sid) continue;
        if (!daemonIdsEquivalent(al.nodeId, nodeId)) continue;
        const launchedAtMs = Date.parse(al.updatedAt);
        const inBaseWindow = isAutoLaunchWithinAwaitClaimWindow(launchedAtMs, nowMs);
        const inBackoff = autoLaunchAwaitClaimBackoff.has(`${meshId}::${task.id}`);
        if (inBaseWindow || inBackoff) out.push(sid);
    }
    return out;
}

/** @internal Reset hook shared with mesh-queue-assignment's __resetAutoLaunchAwaitClaimBackoffForTests. */
export function __clearAwaitClaimBackoffForTests(): void {
    autoLaunchAwaitClaimBackoff.clear();
}

// AUTOLAUNCH-CLAIM-CHURN. The await-claim window for a launched (remote) session has expired
// without a claim. Instead of a blind respawn, re-drive the claim for the EXISTING session,
// backing off when its liveness is unknown, and only respawning when it is provably unclaimable.
// Returns a directive for the caller:
//   - 'claimed'  — the re-drive claimed/dispatched the task into the existing session (progress).
//   - 'fallback' — the post-cap direct dispatch delivered the task into the existing session.
//   - 'backoff'  — liveness unknown or task admission-blocked; the window was extended (or is still cooling down). No launch.
//   - 'respawn'  — the session is provably gone/unclaimable; the caller may launch a fresh one.
// Moved here from mesh-queue-assignment (a frozen file-size baseline entry). It mutates the
// await-claim backoff state that already lives in THIS module, so this is its natural home; the
// only reason it lived there was its call to tryAssignQueueTask. That call is now INJECTED
// (`assignQueueTask`), which keeps the dependency pointing one way — mesh-queue-assignment
// imports this module, never the reverse — and leaves the behavior identical.
export function driveExpiredAwaitClaim(
    components: DaemonComponents,
    meshId: string,
    task: MeshWorkQueueEntry,
    ctx: { sessionId: string; nodeId: string; providerType: string },
    assignQueueTask: (components: DaemonComponents, meshId: string, nodeId: string, sessionId: string, providerType: string) => boolean,
): 'claimed' | 'fallback' | 'backoff' | 'respawn' {
    const { sessionId, nodeId, providerType } = ctx;
    const backoffKey = `${meshId}::${task.id}`;
    const nowMs = Date.now();
    const state = autoLaunchAwaitClaimBackoff.get(backoffKey) || { cycles: 0, nextAttemptAtMs: 0 };
    const admissionBlock = isTaskKnownAdmissionBlocked(meshId, task, sessionId, nowMs);
    if (admissionBlock.blocked) {
        if (!state.nextAttemptAtMs || nowMs >= state.nextAttemptAtMs || !state.admissionBlocked) {
            const cycles = Math.max(1, state.cycles || 1);
            autoLaunchAwaitClaimBackoff.set(backoffKey, {
                cycles,
                nextAttemptAtMs: nowMs + awaitClaimWindowMs(cycles),
                admissionBlocked: true,
            });
            recordAutoLaunchEvent(meshId, {
                phase: 'skipped',
                taskId: task.id,
                reason: admissionBlock.reason || 'awaiting_launched_session_claim_backoff',
                nodeId,
                sessionId,
            });
        }
        return 'backoff';
    }
    const blockerJustReleased = state.admissionBlocked === true;
    // Rate-limit re-drive attempts to the backoff cadence so the 4s reconcile tick does not hammer
    // a still-cooling-down window. The initial (no-state) expiry or a newly released admission
    // blocker proceeds immediately so the existing idle session can claim without waiting out
    // the old backoff window.
    if (!blockerJustReleased && state.nextAttemptAtMs && nowMs < state.nextAttemptAtMs) return 'backoff';

    // An assistant / coordinator / null-spawn session is never a worker. If a stale
    // auto-launch record points at one, the cap fallback and the released-blocker
    // re-drive below would force a task into it; refuse and let a real worker launch.
    if (localSessionIsProtected(components, sessionId)) {
        autoLaunchAwaitClaimBackoff.delete(backoffKey);
        recordAutoLaunchEvent(meshId, { phase: 'skipped', taskId: task.id, reason: 'await_claim_session_protected', nodeId, sessionId });
        return 'respawn';
    }
    const effectiveCycles = blockerJustReleased ? 0 : state.cycles;
    const atCap = effectiveCycles >= AUTO_LAUNCH_AWAIT_CLAIM_BACKOFF_CAP_CYCLES;
    const remoteLive = remoteSessionAppearsLive(meshId, sessionId);
    const localLive = localSessionAppearsLive(components, meshId, sessionId);
    const live = remoteLive || localLive;

    // (B) Re-drive when the remote/local view shows the session live; (C) after the backoff cap, force the
    // same direct dispatch unconditionally. Both funnel through tryAssignQueueTask, which
    // idempotently (re)registers the session, delivers the task message (send_chat), and marks the
    // row assigned — the exact operation a coordinator performs manually via mesh_send_task. (D)
    // The setRemoteIdleSession re-register makes this robust to a dropped agent:ready for remote sessions.
    if ((live || atCap || blockerJustReleased) && nodeId && providerType) {
        if (!localLive) {
            try {
                MeshRuntimeStore.getInstance().setRemoteIdleSession(meshId, nodeId, sessionId, providerType, nowMs + AUTO_LAUNCH_REMOTE_IDLE_TTL_MS);
            } catch { /* best-effort re-register */ }
        }
        const assigned = assignQueueTask(components, meshId, nodeId, sessionId, providerType);
        if (assigned) {
            autoLaunchAwaitClaimBackoff.delete(backoffKey);
            const isFallback = atCap && !live;
            recordAutoLaunchEvent(meshId, {
                phase: 'completed',
                taskId: task.id,
                reason: isFallback ? 'await_claim_direct_dispatch_fallback' : 'await_claim_redriven',
                nodeId,
                sessionId,
            });
            // Content-free progress line (ids only).
            LOG.info('MeshQueue', `Auto-launch await-claim ${isFallback ? 'direct-dispatch fallback' : 're-drive'} claimed task ${task.id} into existing session ${sessionId} on node ${nodeId} (mesh ${meshId})`);
            return isFallback ? 'fallback' : 'claimed';
        }
        const postAttemptBlock = isTaskKnownAdmissionBlocked(meshId, task, sessionId, Date.now());
        if (postAttemptBlock.blocked || localLive) {
            const cycles = Math.max(1, effectiveCycles || 1);
            autoLaunchAwaitClaimBackoff.set(backoffKey, {
                cycles,
                nextAttemptAtMs: nowMs + awaitClaimWindowMs(cycles),
                ...(postAttemptBlock.blocked ? { admissionBlocked: true } : {}),
            });
            recordAutoLaunchEvent(meshId, {
                phase: 'skipped',
                taskId: task.id,
                reason: postAttemptBlock.reason || 'awaiting_launched_session_claim_backoff',
                nodeId,
                sessionId,
            });
            return 'backoff';
        }
        if (atCap) {
            // The forced dispatch could not claim — the session is genuinely gone/unclaimable.
            // Authorize a fresh respawn (ghosts were already prevented through the backoff window).
            autoLaunchAwaitClaimBackoff.delete(backoffKey);
            return 'respawn';
        }
    }
    // Liveness unknown (or live-but-not-claimable) and not at cap → extend the window with backoff.
    const cycles = Math.min(effectiveCycles + 1, AUTO_LAUNCH_AWAIT_CLAIM_BACKOFF_CAP_CYCLES);
    autoLaunchAwaitClaimBackoff.set(backoffKey, { cycles, nextAttemptAtMs: nowMs + awaitClaimWindowMs(cycles) });
    recordAutoLaunchEvent(meshId, { phase: 'skipped', taskId: task.id, reason: 'awaiting_launched_session_claim_backoff', nodeId, sessionId });
    return 'backoff';
}

// AUTOLAUNCH-REMOTE-CLAIM (M-MESH-INFRA-0829 defect 5-c). The LOCAL auto-launch path waits for
// readiness then calls tryAssignQueueTask. The REMOTE path waited the same 15s for agent:ready
// to land in remote_idle_sessions and then returned WITHOUT claiming, hoping the event/reconcile
// path would fire. Live (rc.43, 2026-08-30): antigravity-cli session e55126a4 launched on
// node_de3c0072 and never emitted agent:ready (only monitor:no_progress 3 min later); the 15s
// wait timed out; the task stayed pending with an empty TUI prompt. Providers with
// emitsPtyTurnEvents:false have no other life signal, so "the claim still fires via the normal
// event path" was a lie for that class.
//
// This helper is the remote counterpart of the local post-wait claim. It:
//   1. Refuses to claim when generating_started has been observed for the session (fail-closed:
//      a truly mid-turn worker must not be injected into).
//   2. Registers the session as a remote-idle candidate with a FRESH expiresAt
//      (now + AUTO_LAUNCH_REMOTE_IDLE_TTL_MS) so getRemoteIdleSessions' `expires_at > now`
//      filter cannot drop a just-spawned row — the 5-b expiry-filter reverse-effect.
//   3. Calls the injected assignQueueTask (tryAssignQueueTask). Bootstrap/quota/ff gates
//      inside that funnel stay fail-closed; a refused claim leaves the registered idle row
//      for the 4s drain / bootstrap-complete refire to retry.
type RemoteAutoLaunchClaimResult = 'claimed' | 'registered' | 'skipped_generating' | 'no_session';

const remoteGeneratingSessions = new Set<string>();
function remoteGeneratingKey(meshId: string, sessionId: string): string {
    return `${meshId}::${sessionId}`;
}

export function markRemoteSessionGenerating(meshId: string, sessionId: string): void {
    if (!meshId || !sessionId) return;
    remoteGeneratingSessions.add(remoteGeneratingKey(meshId, sessionId));
}

export function markRemoteSessionIdle(meshId: string, sessionId: string): void {
    if (!meshId || !sessionId) return;
    remoteGeneratingSessions.delete(remoteGeneratingKey(meshId, sessionId));
}

export function isRemoteSessionMarkedGenerating(meshId: string, sessionId: string): boolean {
    if (!meshId || !sessionId) return false;
    return remoteGeneratingSessions.has(remoteGeneratingKey(meshId, sessionId));
}

/** @internal Test-only: clear the generating-mark set between cases. */
export function __resetRemoteGeneratingMarksForTests(): void {
    remoteGeneratingSessions.clear();
}

export function claimAfterRemoteAutoLaunch(
    components: DaemonComponents,
    meshId: string,
    nodeId: string,
    sessionId: string | undefined,
    providerType: string,
    assignQueueTask: (components: DaemonComponents, meshId: string, nodeId: string, sessionId: string, providerType: string) => boolean,
): RemoteAutoLaunchClaimResult {
    if (!sessionId) return 'no_session';
    if (isRemoteSessionMarkedGenerating(meshId, sessionId)) {
        LOG.info('MeshQueue', `Remote auto-launch claim skipped for session ${sessionId} on node ${nodeId} (mesh ${meshId}): generating_started observed — fail-closed, will not inject into a mid-turn worker`);
        return 'skipped_generating';
    }
    try {
        MeshRuntimeStore.getInstance().setRemoteIdleSession(
            meshId,
            nodeId,
            sessionId,
            providerType,
            Date.now() + AUTO_LAUNCH_REMOTE_IDLE_TTL_MS,
        );
    } catch { /* best-effort register; claim may still proceed with the explicit session id */ }
    const assigned = assignQueueTask(components, meshId, nodeId, sessionId, providerType);
    if (assigned) {
        try {
            MeshRuntimeStore.getInstance().deleteRemoteIdleSession(meshId, nodeId, sessionId);
        } catch { /* best-effort */ }
        return 'claimed';
    }
    return 'registered';
}
