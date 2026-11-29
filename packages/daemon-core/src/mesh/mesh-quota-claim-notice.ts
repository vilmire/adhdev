/**
 * QUOTA-CLAIM SILENT STALL (live 2026-11-30, review child cc237269): a session whose provider sits
 * under the machine quota reserve is refused at CLAIM time (mesh-queue-claim-gate.ts). That refusal
 * used to be log-only: no hold on the task, no coordinator notice, and the session kept counting as
 * "about to claim" for the auto-launch spawn gate, so no provider with headroom was launched either.
 * The coordinator reported "started a review session" and nothing happened for ~20 minutes.
 *
 * This module is the coordinator-visible half of the fix:
 *  - `notifyQuotaClaimRefused`: the FIRST refusal for a (task, provider, block reason) sends one notice
 *    right away (task, provider, remaining vs reserve, window, reset, providers with headroom).
 *  - `noteQuotaClaimReroute`: when auto-launch later starts another provider for that task, one
 *    `quota_claim_gate` ledger row with phase 'rerouted' records the move.
 *  - `peekQuotaClaimBlockForSession`: the side-effect-free verdict `mesh_launch_session` reports as
 *    `claimBlocked`, so a launch that cannot claim is never reported as "started".
 * The per-(task, provider, block class) dedupe keys are persisted in mesh-runtime.db
 * (`mesh_quota_claim_notices`, bounded to MAX_ENTRIES rows and NOTICE_DEDUPE_TTL_MS) so a daemon restart does
 * not repeat a notice the coordinator already has. The reroute memo (`lastRefusal`) stays in memory: it only
 * feeds a diagnostic ledger row. If the store cannot be opened the dedupe degrades to memory only.
 */
import { LOG } from '../logging/logger.js';
import { getMachineId } from '../config/config.js';
import type { ProviderLoader } from '../providers/provider-loader.js';
import { notifyMeshCoordinator } from './turn-ledger/deliver.js';
import { meshRecord } from './mesh-record.js';
import { evaluateProviderQuotaGate, type ProviderQuotaGateBlock } from './mesh-quota-routing.js';
import { quotaFactsContextForLiveRouting, type QuotaFactsContext } from './mesh-quota-sources.js';
import { hasQuotaOverride, providerPinOf, quotaBlockOverridable, quotaBlockPinOverridable } from './mesh-quota-override.js';
import { getQueue, getQueueEntryById, nodeSatisfiesRequiredTags, buildMeshNodeCapabilityTags } from './mesh-work-queue.js';
import type { MeshWorkQueueEntry } from './mesh-work-queue-types.js';
import { pinnedMeshNodeIdMatches } from './mesh-pinned-node-identity.js';
import { resolveNodeCapabilitySlots } from './mesh-node-slots.js';
import { isLocalAutoLaunchNode } from './mesh-candidacy-predicates.js';
import { meshNodeIdMatches, readText, reviewIndependenceOf } from '@adhdev/mesh-shared';
import type { DaemonComponents } from '../boot/daemon-components.js';
import { getMeshWithCache } from './mesh-queue-mesh-view.js';
import { MeshRuntimeStore } from './mesh-runtime-store.js';
import type { Database } from 'better-sqlite3';

const MAX_ENTRIES = 1000;
/**
 * A persisted dedupe key older than this is ignored (and pruned): a task still refused for the same reason a
 * day later gets one reminder. Quota windows are 5 h / weekly; the owner is already asked after 10 min.
 */
export const NOTICE_DEDUPE_TTL_MS = 24 * 60 * 60_000;
/** `${meshId}\u0000${taskId}\u0000${providerType}\u0000${blockClass}` → who it was for (task ids may contain ':'). */
const notified = new Map<string, { meshId: string; providerType: string }>();
/** `${meshId}:${taskId}` → the provider/reason the task's claim was last refused for (reroute ledger). */
const lastRefusal = new Map<string, { providerType: string; reason: string }>();

function bound<T>(set: Map<T, unknown>): void {
    if (set.size <= MAX_ENTRIES) return;
    const oldest = set.keys().next().value;
    if (oldest !== undefined) set.delete(oldest);
}

const ensuredDbs = new WeakSet<Database>();

/** The runtime store's db with the dedupe table present, or null (store unavailable → memory only). */
function noticeDb(): Database | null {
    try {
        const db = MeshRuntimeStore.getInstance().db;
        if (!ensuredDbs.has(db)) {
            db.exec(`CREATE TABLE IF NOT EXISTS mesh_quota_claim_notices (
                notice_key TEXT PRIMARY KEY, mesh_id TEXT NOT NULL, provider_type TEXT NOT NULL, notified_at INTEGER NOT NULL);
                CREATE INDEX IF NOT EXISTS ix_quota_claim_notices_provider ON mesh_quota_claim_notices(mesh_id, provider_type);
                CREATE INDEX IF NOT EXISTS ix_quota_claim_notices_age ON mesh_quota_claim_notices(notified_at)`);
            ensuredDbs.add(db);
        }
        return db;
    } catch { return null; }
}

function wasNotified(key: string, now: number): boolean {
    if (notified.has(key)) return true;
    const db = noticeDb();
    if (!db) return false;
    try {
        const row = db.prepare('SELECT mesh_id, provider_type, notified_at FROM mesh_quota_claim_notices WHERE notice_key = ?')
            .get(key) as { mesh_id: string; provider_type: string; notified_at: number } | undefined;
        if (!row || now - row.notified_at > NOTICE_DEDUPE_TTL_MS) return false;
        notified.set(key, { meshId: row.mesh_id, providerType: row.provider_type });
        bound(notified);
        return true;
    } catch { return false; }
}

function rememberNotified(key: string, meshId: string, providerType: string, now: number): void {
    notified.set(key, { meshId, providerType });
    bound(notified);
    const db = noticeDb();
    if (!db) return;
    try {
        db.transaction(() => {
            db.prepare(`INSERT INTO mesh_quota_claim_notices (notice_key, mesh_id, provider_type, notified_at) VALUES (?, ?, ?, ?)
                ON CONFLICT(notice_key) DO UPDATE SET notified_at = excluded.notified_at`).run(key, meshId, providerType, now);
            db.prepare('DELETE FROM mesh_quota_claim_notices WHERE notified_at < ?').run(now - NOTICE_DEDUPE_TTL_MS);
            db.prepare(`DELETE FROM mesh_quota_claim_notices WHERE notice_key NOT IN (
                SELECT notice_key FROM mesh_quota_claim_notices ORDER BY notified_at DESC, notice_key LIMIT ?)`).run(MAX_ENTRIES);
        })();
    } catch { /* best-effort: memory still dedupes until restart */ }
}

/**
 * Tests: drop the dedupe state. `keepPersisted` clears only the in-memory maps, which is exactly what a
 * daemon restart does.
 */
export function __resetQuotaClaimNoticesForTests(opts: { keepPersisted?: boolean } = {}): void {
    notified.clear();
    lastRefusal.clear();
    if (opts.keepPersisted) return;
    try { noticeDb()?.prepare('DELETE FROM mesh_quota_claim_notices').run(); } catch { /* store unavailable */ }
}

/** A review child that must be reviewed by a provider other than its implementer's. */
function reviewSourceProvider(meshId: string, task: MeshWorkQueueEntry): string | undefined {
    if (!task.review || reviewIndependenceOf(task.review) !== 'different_provider') return undefined;
    try { return getQueueEntryById(meshId, task.review.sourceTaskId)?.assignedProviderType || undefined; } catch { return undefined; }
}

/**
 * The pending task(s) a refused session would have claimed. Targeted rows first (pinned to this session,
 * auto-launched for it, or pinned to its node); otherwise the oldest untargeted row it could take. Rows it
 * could never claim anyway (another provider's pin, another node/session, an owner-overridden row, a review
 * by its own implementer's provider) are not "its" tasks, so they are never named in its notice.
 */
export function quotaClaimCandidateTasks(meshId: string, nodeId: string, sessionId: string, providerType: string): MeshWorkQueueEntry[] {
    const claimable = getQueue(meshId, { status: ['pending'] }).filter(task => {
        const pin = providerPinOf(task);
        if (pin && pin !== providerType) return false;
        if (hasQuotaOverride(task)) return false;
        if (task.targetSessionId && task.targetSessionId !== sessionId) return false;
        if (task.targetNodeId && !pinnedMeshNodeIdMatches(task.targetNodeId, nodeId)) return false;
        return reviewSourceProvider(meshId, task) !== providerType;
    });
    const targeted = claimable.filter(task => task.targetSessionId === sessionId
        || task.autoLaunch?.sessionId === sessionId
        || (!!task.targetNodeId && pinnedMeshNodeIdMatches(task.targetNodeId, nodeId)));
    if (targeted.length) return targeted;
    const first = claimable.find(task => !task.targetSessionId && !task.targetNodeId);
    return first ? [first] : [];
}

/** Providers configured on the node that could take this task and have quota headroom right now. */
export function quotaHeadroomProviders(args: {
    meshId: string; node: any; mesh: any; task: MeshWorkQueueEntry; blockedProvider: string;
    quotaContext: QuotaFactsContext | null | undefined; now?: number;
}): string[] {
    const { meshId, node, mesh, task, blockedProvider } = args;
    if (providerPinOf(task)) return [];
    const reviewSource = reviewSourceProvider(meshId, task);
    const providers = [...new Set(resolveNodeCapabilitySlots(node, meshId).map(slot => slot.provider))];
    return providers.filter(provider => {
        if (provider === blockedProvider || provider === reviewSource) return false;
        if (task.requiredTags?.length && !nodeSatisfiesRequiredTags(task.requiredTags, buildMeshNodeCapabilityTags(node, provider))) return false;
        try {
            return !evaluateProviderQuotaGate(node, provider, mesh?.policy?.quotaRouting ?? null, args.now ?? Date.now(), args.quotaContext);
        } catch { return false; }
    });
}

function describeBlock(providerType: string, block: ProviderQuotaGateBlock): string {
    const left = `${block.remainingPercent.toFixed(1)}% ${block.window} quota left`;
    return quotaBlockOverridable(block)
        ? `${providerType} has ${left}, under the machine quota reserve of ${block.thresholdPercent}% (${block.reason})`
        : `${providerType} is at its own limit (${left}, ${block.reason})`;
}

/**
 * The claim gate refused `sessionId` (provider `providerType`) for `block`. Notify the coordinator once per
 * (task, provider, block reason) for every task that session would have claimed. Returns the notified ids.
 */
export function notifyQuotaClaimRefused(args: {
    meshId: string; nodeId: string; sessionId: string; providerType: string; block: ProviderQuotaGateBlock;
    node: any; mesh: any; providerLoader?: ProviderLoader | null; trigger?: string; now?: number;
}): string[] {
    const { meshId, nodeId, sessionId, providerType, block } = args;
    const out: string[] = [];
    let tasks: MeshWorkQueueEntry[] = [];
    try { tasks = quotaClaimCandidateTasks(meshId, nodeId, sessionId, providerType); } catch { return out; }
    if (!tasks.length) return out;
    let quotaContext: QuotaFactsContext | null = null;
    try { quotaContext = quotaFactsContextForLiveRouting(args.mesh, isLocalAutoLaunchNode, args.providerLoader as any); } catch { /* fail open: headroom unknown */ }
    for (const task of tasks) {
        lastRefusal.delete(`${meshId}:${task.id}`);
        lastRefusal.set(`${meshId}:${task.id}`, { providerType, reason: block.reason });
        bound(lastRefusal);
        // A reserve block and the same window at the provider's own limit are different facts for the
        // coordinator (a pin passes only the former), so the block class is part of the dedupe key.
        const blockClass = `${block.reason}|${quotaBlockPinOverridable(block) ? 'reserve' : 'limit'}`;
        const key = [meshId, task.id, providerType, blockClass].join('\u0000');
        if (wasNotified(key, args.now ?? Date.now())) continue;
        const pin = providerPinOf(task);
        const headroom = quotaHeadroomProviders({ meshId, node: args.node, mesh: args.mesh, task, blockedProvider: providerType, quotaContext, now: args.now });
        const reset = block.resetsAt ? ` Resets ${new Date(block.resetsAt).toISOString()}.` : ' Reset time unknown.';
        const next = pin
            ? ` The task is pinned to ${pin} by required_tags, so it keeps waiting for this provider${quotaBlockPinOverridable(block) ? '' : ' (a pin never passes a provider at its own limit)'}; the owner is asked after 10 min. Drop the pin (cancel and re-enqueue) to let another provider take it.`
            : headroom.length
                ? ` Providers with headroom on this node: ${headroom.join(', ')} — auto-launch starts one of them for this task; do not report the task as started until it is claimed.`
                : ' No other eligible provider on this node has headroom: the task stays pending until a reset (owner decision after 10 min).';
        const coordinatorMessage = `[System] Queue task ${task.id} was NOT claimed by session ${sessionId} on node ${nodeId}: ${describeBlock(providerType, block)}.${reset}${next}`;
        let queued = false;
        try {
            const daemonId = String(getMachineId() || '').trim();
            queued = notifyMeshCoordinator({
                event: 'mesh:quota_claim_blocked',
                meshId,
                eventId: `quota-claim-blocked:${meshId}:${task.id}:${providerType}:${blockClass.replace('|', '.')}`,
                nodeLabel: nodeId,
                nodeId,
                coordinatorMessage,
                queuedAt: args.now ?? Date.now(),
                ...(daemonId ? { targetCoordinatorDaemonId: daemonId } : {}),
                ...(task.sourceCoordinatorSessionId ? { targetCoordinatorSessionId: task.sourceCoordinatorSessionId } : {}),
                metadataEvent: {
                    source: 'quota_claim_gate', taskId: task.id, sessionId, providerType,
                    reason: block.reason, window: block.window, remainingPercent: block.remainingPercent,
                    thresholdPercent: block.thresholdPercent, ...(block.resetsAt ? { resetsAt: block.resetsAt } : {}),
                    headroomProviders: headroom, ...(pin ? { pinnedProvider: pin } : {}),
                    ...(args.trigger ? { trigger: args.trigger } : {}),
                },
            } as any);
        } catch (e: any) {
            LOG.warn('MeshQueue', `Failed to notify coordinator of quota claim refusal for task ${task.id}: ${e?.message || e}`);
        }
        // A notice that could not be queued (no runtime yet) is retried on the next refusal.
        if (queued) { rememberNotified(key, meshId, providerType, args.now ?? Date.now()); out.push(task.id); }
    }
    return out;
}

/** The gate cleared for `providerType`: its next refusal is a new one and notifies again. */
export function forgetQuotaClaimNotices(meshId: string, providerType: string): void {
    for (const [key, entry] of notified) if (entry.meshId === meshId && entry.providerType === providerType) notified.delete(key);
    // Runs on every passing claim check: a read first, so the common "nothing to forget" case writes nothing.
    try {
        const db = noticeDb();
        if (db?.prepare('SELECT 1 FROM mesh_quota_claim_notices WHERE mesh_id = ? AND provider_type = ? LIMIT 1').get(meshId, providerType)) {
            db.prepare('DELETE FROM mesh_quota_claim_notices WHERE mesh_id = ? AND provider_type = ?').run(meshId, providerType);
        }
    } catch { /* best-effort */ }
}

/**
 * Auto-launch picked `toProvider` for `taskId`. When that task's claim was last refused for another provider's
 * quota, record the reroute once (ledger `quota_claim_gate`, phase 'rerouted').
 */
export function noteQuotaClaimReroute(meshId: string, taskId: string, toProvider: string, nodeId?: string): boolean {
    const key = `${meshId}:${taskId}`;
    const refused = lastRefusal.get(key);
    if (!refused || refused.providerType === toProvider) return false;
    lastRefusal.delete(key);
    try {
        meshRecord(meshId, 'quota_claim_gate', {
            ...(nodeId ? { nodeId } : {}),
            providerType: toProvider,
            taskId,
            payload: { phase: 'rerouted', taskId, fromProvider: refused.providerType, toProvider, reason: refused.reason, ...(nodeId ? { nodeId } : {}) },
        }, { local: true });
    } catch { /* best-effort diagnostics */ }
    LOG.info('MeshQueue', `QUOTA GATE: task ${taskId} rerouted from ${refused.providerType} (${refused.reason}) to ${toProvider}${nodeId ? ` on node ${nodeId}` : ''}`);
    return true;
}

export interface QuotaClaimBlocked {
    reason: 'quota_reserve' | 'quota_exhausted';
    provider: string;
    gateReason: string;
    window: string;
    remainingPercent: number;
    thresholdPercent: number;
    resetsAt?: number;
    taskIds: string[];
    headroomProviders: string[];
}

/**
 * Side-effect-free: would a freshly launched session of `providerType` on `nodeId` be refused its claim by the
 * quota gate? Mirrors evaluateQuotaClaimGateForAssignment (pin passes the reserve, owner override passes an
 * overridable block). Undefined when the claim would proceed or nothing is pending for it.
 */
export function peekQuotaClaimBlockForSession(args: {
    meshId: string; nodeId: string; sessionId?: string; providerType: string; model?: string;
    node: any; mesh: any; providerLoader?: ProviderLoader | null; now?: number;
}): QuotaClaimBlocked | undefined {
    const { meshId, nodeId, providerType, node, mesh } = args;
    if (!node || !providerType) return undefined;
    let quotaContext: QuotaFactsContext | null = null;
    try { quotaContext = quotaFactsContextForLiveRouting(mesh, isLocalAutoLaunchNode, args.providerLoader as any); } catch { /* fail open */ }
    const block = evaluateProviderQuotaGate(node, providerType, mesh?.policy?.quotaRouting ?? null, args.now ?? Date.now(), quotaContext, { model: args.model });
    if (!block) return undefined;
    const pending = getQueue(meshId, { status: ['pending'] });
    if (quotaBlockPinOverridable(block) && pending.some(task => providerPinOf(task) === providerType)) return undefined;
    if (quotaBlockOverridable(block) && pending.some(task => hasQuotaOverride(task) && (!providerPinOf(task) || providerPinOf(task) === providerType))) return undefined;
    const tasks = quotaClaimCandidateTasks(meshId, nodeId, args.sessionId ?? '', providerType);
    if (!tasks.length) return undefined;
    const headroom = [...new Set(tasks.flatMap(task => quotaHeadroomProviders({ meshId, node, mesh, task, blockedProvider: providerType, quotaContext, now: args.now })))];
    return {
        reason: quotaBlockPinOverridable(block) ? 'quota_reserve' : 'quota_exhausted',
        provider: providerType,
        gateReason: block.reason,
        window: block.window,
        remainingPercent: block.remainingPercent,
        thresholdPercent: block.thresholdPercent,
        ...(block.resetsAt ? { resetsAt: block.resetsAt } : {}),
        taskIds: tasks.map(task => task.id),
        headroomProviders: headroom,
    };
}

/**
 * `trigger_mesh_queue {launchedSession}` (mesh_launch_session): the session the coordinator just launched is
 * still booting, so the drain has not judged it yet. Report up front when its provider's quota will refuse
 * its claim, so the launch result is never read as "started". Undefined when it already claimed or would.
 */
export function peekLaunchedSessionClaimBlock(components: DaemonComponents, meshId: string, launched: unknown): QuotaClaimBlocked | undefined {
    const raw = launched && typeof launched === 'object' ? launched as Record<string, unknown> : null;
    const nodeId = readText(raw?.nodeId);
    const providerType = readText(raw?.providerType);
    const sessionId = readText(raw?.sessionId);
    if (!nodeId || !providerType) return undefined;
    if (sessionId && getQueue(meshId, { status: ['assigned'] }).some(task => task.assignedSessionId === sessionId)) return undefined;
    const mesh = getMeshWithCache(components, meshId);
    const node = mesh?.nodes?.find((n: any) => meshNodeIdMatches(n, nodeId));
    if (!node) return undefined;
    return peekQuotaClaimBlockForSession({
        meshId, nodeId, providerType, node, mesh, providerLoader: components.providerLoader,
        ...(sessionId ? { sessionId } : {}),
        ...(readText(raw?.model) ? { model: readText(raw?.model) } : {}),
    });
}
