import { buildLocalNodeFacts } from '../mesh/node-facts.js';
import type { MeshNodeFacts } from '@adhdev/mesh-shared';
/**
 * The daemon reads/writes the assistant project verbs need
 * (commands/high-family/assistant.ts; design 2026-10-07-assistant-layer.md
 * §4.2–§4.4, §4.6), behind one port so the verbs stay testable with fakes.
 *
 * Everything here calls an existing function or command — the project
 * inventory (meshes.json + member meshes via the assistant services), `hostedMeshes`,
 * `listLocalCoordinatorSessions` + the coordinator registry, queue stats and
 * missions, and the router's own commands in-process (`launch_mesh_coordinator`,
 * `send_chat`, `read_chat`, `mesh_status_view`, `plan_mesh_onboarding`,
 * `create_mesh`, `add_mesh_node`, `set_conversation_prefs`).
 *
 * Relay hooks (thread open/refresh, last relay time, skill-attach metric) are
 * owned by the relay unit; until boot installs them with
 * `setAssistantRelayHooks`, they are no-ops and the views report `null`.
 */

import { daemonIdsEquivalent, isCarryOverMissionRecord, type FollowedRemoteProjectEntry } from '@adhdev/mesh-shared';
import type { DaemonComponents } from '../boot/daemon-components.js';
import type { LocalMeshEntry } from '../repo-mesh-types.js';
import {
    isConfirmedTerminalCoordinator,
    isLiveSessionHostRuntimeMetadata,
    type AssistantCoordinatorView,
} from './coordinator-lifecycle.js';
import { getAssistantServices } from './assistant-services.js';
import {
    callRemoteHost, describeFollowedRemoteHost, describeRemoteHost,
    type AssistantRemoteOp, type MeshTransportPort, type RemoteCallOutcome, type RemoteHostView,
} from './assistant-remote-host.js';
import { refreshMemberMeshDescriptors } from './member-meshes.js';

export interface AssistantRelayHooks {
    assistantSessionId?(): string | null;
    recordProjectRead?(result: Record<string, unknown>, caller: string): void;
    openThread?(meshId: string): void;
    closeThread?(meshId: string, opts?: { suppressPending?: boolean }): void;
    isThreadOpen?(meshId: string): boolean;
    lastRelayAt?(meshId: string): number | null;
    /**
     * Coordinator turns of this mesh that settled without their body reaching
     * the assistant (batch fold / aged-out backlog) — the `project_status`
     * backstop for a relay notice that itself went missing. A count only.
     */
    missedReports?(meshId: string): number;
    /** `assistant_metric_daily.skill_attaches` for the target mesh (§4.6). */
    recordSkillAttaches?(meshId: string, count: number): void;
    /**
     * A send to a REMOTE-hosted project was accepted by its host: the relay
     * starts polling it, from `cursor` (the host's newest committed coordinator
     * turn at send time — earlier turns are never relayed) and records
     * `coordinatorSessionId` when known.
     */
    remoteSent?(meshId: string, cursor: string | null, coordinatorSessionId?: string | null, opts?: { reset?: boolean }): void;
}

let relayHooks: AssistantRelayHooks = {};

/** Boot (relay wiring) installs the hooks; null clears them. */
export function setAssistantRelayHooks(hooks: AssistantRelayHooks | null): void {
    relayHooks = hooks ?? {};
}

export interface QueueCounts {
    pending: number;
    assigned: number;
    failed: number;
}

export type Execute = (cmd: string, args: Record<string, unknown>) => Promise<{ success: boolean; [key: string]: unknown }>;

/** A coordinator session's turns as the ledger committed them (host side of a remote relay). */
export interface CoordinatorTurns {
    /** A plain attempt is open (the coordinator is working). */
    open: boolean;
    /** Newest first; `at` = commit time on this daemon's clock. */
    committed: Array<{ attemptId: string; outcome: string; at: number }>;
}

export type CoordinatorLiveness = 'live' | 'dead' | 'unknown';

/**
 * Maximum wait for `sessionHostControl.listSessions()` during coordinator
 * liveness verification. A stalled session-host IPC probe adds at most ~1.5s
 * latency to a follower send before timing out to `'unknown'` (which preserves
 * the existing coordinator without triggering a cold wake) and runs outside
 * `withMeshRemoteAccessMutex` so owner grant/revoke/set_policy calls are never
 * delayed.
 */
export const SESSION_HOST_LIVENESS_PROBE_TIMEOUT_MS = 1_500;

export interface AssistantProjectPorts {
    selfDaemonId(): string;
    localNodeFacts?(): MeshNodeFacts;
    coordinatorSessionAuthorized?(meshId: string, sessionId: string): boolean;
    listMeshes(): LocalMeshEntry[];
    isHostedHere(mesh: LocalMeshEntry): boolean;
    aliases(): Record<string, string>;
    coordinators(meshId: string): AssistantCoordinatorView[];
    /** Verify a coordinator runtime liveness ('live' | 'dead' | 'unknown') using real session-host runtime evidence. */
    isCoordinatorLive?(sessionId: string): Promise<CoordinatorLiveness | boolean> | CoordinatorLiveness | boolean;
    /** Newest coordinator registry session of the mesh (live or not) — read_chat history fallback. */
    lastCoordinatorSessionId(meshId: string): string | null;
    queueCounts(meshId: string): QueueCounts | null;
    activeMissionCount(meshId: string): number | null;
    /** Local CLI sessions of the mesh (coordinator or worker) parked on an approval/choice. */
    pendingApprovals(meshId: string): number;
    relay: AssistantRelayHooks;
    /** The router's own command, in-process. */
    execute: Execute;
    /** Who hosts a mesh this daemon does not host, and whether it is reachable (remote relay, owner decision 2026-10-08). */
    remoteHost(mesh: LocalMeshEntry): RemoteHostView;
    /** Live mesh link to another daemon: true connected, false known down, null no evidence. */
    daemonOnline?(daemonId: string): boolean | null;
    /** Durable followed remote project references from assistant.json (never injected into meshes.json). */
    followedRemoteProjects?(): FollowedRemoteProjectEntry[];
    /** Resolve remote host view + followerAccess claim for a followed remote project. */
    followedRemoteHost?(entry: FollowedRemoteProjectEntry): RemoteHostView;
    /** Update cached observation metadata on a followed remote project. */
    updateFollowedRemoteObservation?(key: string, patch: Partial<FollowedRemoteProjectEntry>): void;
    /** Mark a followed remote project as revoked by the host. */
    markFollowedRemoteRevoked?(key: string, reason?: string): void;
    /** Verify local durable owner-binding receipt for this assistant daemon. */
    verifyOwnerBinding?(): { ok: true; bindingRevision?: number } | { ok: false; code: string; error: string };
    /**
     * Ask the hosts of member meshes known here only by id for their name /
     * repoIdentity (member-meshes.ts). Bounded; never throws. Optional (fakes).
     */
    refreshMemberMeshes?(): Promise<void>;
    /** The raw daemon↔daemon mesh dispatch (member checkouts for `workspace_check`); absent → member nodes are unknown. */
    dispatchToDaemon?(daemonId: string, command: string, args: Record<string, unknown>): Promise<unknown>;
    /** One `assistant_remote_project` call on the host. */
    callHost(target: RemoteHostView, op: AssistantRemoteOp, args: Record<string, unknown>): Promise<RemoteCallOutcome>;
    /** Host side: a coordinator session's ledger turns. */
    coordinatorTurns(sessionId: string, limit?: number): CoordinatorTurns;
    /** Host side: the content-free `[Mesh]` status line. */
    meshStatusLine(meshId: string): string | null;
    /**
     * The mesh's routing snapshot for `project_status.routing` (A7d): the same
     * `mesh_route_preview` the coordinator and the blueprint tab read. Null when
     * the mesh is unknown here or the preview failed — the view then says so
     * rather than guessing. Read-only and fetch-free: the preview never fetches
     * quota, it reads the facts/cache this daemon already holds.
     */
    routePreview(meshId: string, difficulty: string): Promise<Record<string, unknown> | null>;
    /**
     * Live CLI instance states for `project_status.sessions` (A2 session
     * visibility). Returns the states VERBATIM; the allow-list projection is
     * `projectSessionView()` in project-session-view.ts, so this port never decides the
     * content boundary. Daemon-wide and read-only here; project_status joins only positively
     * task-bound workers and registered project coordinators. The separate
     * sessionRows helper retains its daemon-wide orphan semantics.
     * Optional like `refreshMemberMeshes` so existing fakes stay valid; absent
     * ⇒ local observation is unknown; held project workers remain available.
     */
    liveSessionStates?(): unknown[];
}

export interface ProjectPortsContext {
    components: () => DaemonComponents;
    execute: Execute;
    selfDaemonId: string;
    /** The daemon↔daemon mesh transport (router deps); absent → remote projects are unreachable. */
    transport?: MeshTransportPort;
}

type PortsFactory = (ctx: ProjectPortsContext) => AssistantProjectPorts;
let factoryOverride: PortsFactory | null = null;

/** Tests: replace the ports (null → the default factory). */
export function setAssistantProjectPortsForTests(factory: PortsFactory | null): void {
    factoryOverride = factory;
}

export async function getAssistantProjectPorts(ctx: ProjectPortsContext): Promise<AssistantProjectPorts> {
    if (factoryOverride) return factoryOverride(ctx);
    await preloadAssistantProjectReaders();
    return createDefaultProjectPorts(ctx);
}

function readText(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

type CliInstanceLike = { getState(): any };

function cliInstances(ctx: ProjectPortsContext): CliInstanceLike[] {
    return ctx.components().instanceManager.getByCategory('cli') as unknown as CliInstanceLike[];
}

const APPROVAL_STATUSES: ReadonlySet<string> = new Set(['waiting_approval', 'waiting_choice']);

/**
 * Default ports over the live daemon. The mesh reader modules are loaded by
 * `preloadAssistantProjectReaders()` (the verbs await it once) so the reads
 * below stay synchronous; queue/mission reads are best-effort (null on failure).
 */
export function createDefaultProjectPorts(ctx: ProjectPortsContext): AssistantProjectPorts {
    const svc = getAssistantServices();
    const lazy = loadMeshReaders();
    return {
        selfDaemonId: () => ctx.selfDaemonId,
        localNodeFacts: () => buildLocalNodeFacts(),
        coordinatorSessionAuthorized: (meshId, sid) => lazy.listCoordinatorsForMesh(meshId).some(e => e.sessionId === sid),
        listMeshes: () => svc.listMeshes(),
        isHostedHere: (mesh) => (svc.isMeshHostedHere ? svc.isMeshHostedHere(mesh) : lazy.hostedMeshes(ctx.components(), [mesh]).length > 0),
        aliases: () => lazy.assistantAliases(),
        coordinators: (meshId) => {
            const components = ctx.components();
            const regEntries = new Map(lazy.listCoordinatorsForMesh(meshId).map((e) => [e.sessionId, e]));
            const settingsOf = new Map<string, Record<string, unknown>>();
            const workspaceOf = new Map<string, string>();
            const terminalIds = new Set<string>();
            for (const inst of cliInstances(ctx)) {
                const state = inst.getState?.();
                const id = readText(state?.instanceId);
                if (!id) continue;
                if (isConfirmedTerminalCoordinator(inst, components.sessionRegistry)) {
                    terminalIds.add(id);
                    continue;
                }
                if (state?.settings && typeof state.settings === 'object') settingsOf.set(id, state.settings);
                const dir = readText(state?.workspace ?? state?.dir ?? state?.cwd);
                if (dir) workspaceOf.set(id, dir);
            }
            return lazy.listLocalCoordinatorSessions(components, meshId)
                .filter((v) => !terminalIds.has(v.sessionId))
                .map((v) => {
                    const reg = regEntries.get(v.sessionId);
                    const settings = settingsOf.get(v.sessionId);
                    const workspace = workspaceOf.get(v.sessionId) || readText(reg?.workspace);
                    const bootstrapRequestId = readText(settings?.bootstrapRequestId);
                    const bootstrapDirectoryKey = readText(settings?.bootstrapDirectoryKey);
                    const bootstrapNodeId = readText(settings?.bootstrapNodeId);
                    return {
                        sessionId: v.sessionId,
                        idle: v.idle,
                        modalParked: v.modalParked,
                        managedByAssistant: settings?.managedByAssistant === true,
                        ...(workspace ? { workspace } : {}),
                        ...(bootstrapRequestId ? { bootstrapRequestId, bootstrapDirectoryKey, bootstrapNodeId } : {}),
                        ...(reg?.startedAt !== undefined ? { startedAt: reg.startedAt } : {}),
                    };
                });
        },
        isCoordinatorLive: async (sessionId): Promise<CoordinatorLiveness> => {
            const id = readText(sessionId);
            if (!id) return 'dead';
            let components: DaemonComponents | undefined;
            try {
                components = ctx.components();
            } catch {
                return 'live';
            }
            if (!components) return 'live';
            if (components.sessionRegistry?.wasInstanceTerminated?.(id)) return 'dead';

            const byCat = typeof components.instanceManager?.getByCategory === 'function'
                ? (components.instanceManager.getByCategory('cli') as unknown as CliInstanceLike[])
                : [];
            const allInstances = Array.isArray(byCat) ? byCat : [];
            const inst = (components.instanceManager?.getInstance?.(id)
                ?? allInstances.find((i) => readText(i?.getState?.()?.instanceId) === id)) as Record<string, any> | undefined;
            if (inst) {
                if (isConfirmedTerminalCoordinator(inst, components.sessionRegistry)) return 'dead';
                const state = inst.getState?.();
                const adapter = inst.adapter ?? (typeof inst.getAdapter === 'function' ? inst.getAdapter() : undefined);
                const runtimeMeta = (typeof adapter?.getRuntimeMetadata === 'function' ? adapter.getRuntimeMetadata() : undefined)
                    ?? state?.runtime;
                if (runtimeMeta && typeof runtimeMeta === 'object' && !isLiveSessionHostRuntimeMetadata(runtimeMeta)) {
                    return 'dead';
                }
            }

            const sessionHostControl = (components as any).router?.deps?.sessionHostControl
                ?? (components as any).sessionHost?.control
                ?? (components as any).sessionHostControl;
            if (sessionHostControl && typeof sessionHostControl.listSessions === 'function') {
                const timedOut = Symbol('session_host_liveness_timeout');
                let timer: ReturnType<typeof setTimeout> | undefined;
                try {
                    const records = await Promise.race([
                        Promise.resolve().then(() => sessionHostControl.listSessions()),
                        new Promise<typeof timedOut>((resolve) => {
                            timer = setTimeout(() => resolve(timedOut), SESSION_HOST_LIVENESS_PROBE_TIMEOUT_MS);
                            timer.unref?.();
                        }),
                    ]);
                    if (records === timedOut) return 'unknown';
                    if (Array.isArray(records)) {
                        const record = records.find((r: any) => readText(r?.sessionId ?? r?.runtimeId) === id);
                        if (!record || !isLiveSessionHostRuntimeMetadata(record)) return 'dead';
                        return 'live';
                    }
                    return 'unknown';
                } catch {
                    return 'unknown';
                } finally {
                    if (timer !== undefined) clearTimeout(timer);
                }
            }
            return 'live';
        },
        lastCoordinatorSessionId: (meshId) => lazy.listCoordinatorsForMesh(meshId)[0]?.sessionId ?? null,
        queueCounts: (meshId) => {
            try {
                const s = lazy.getMeshQueueStats(meshId);
                return { pending: s.pending, assigned: s.assigned, failed: s.failed };
            } catch { return null; }
        },
        activeMissionCount: (meshId) => {
            try { return lazy.getMeshMissions(meshId, ['active']).filter(m => !isCarryOverMissionRecord(m)).length; } catch { return null; }
        },
        pendingApprovals: (meshId) => {
            let n = 0;
            for (const inst of cliInstances(ctx)) {
                const state = inst.getState?.();
                const settings = state?.settings ?? {};
                if (readText(settings.meshCoordinatorFor) !== meshId && readText(settings.meshNodeFor) !== meshId) continue;
                if (APPROVAL_STATUSES.has(readText(state?.status).toLowerCase())) n++;
            }
            return n;
        },
        relay: relayHooks,
        execute: ctx.execute,
        remoteHost: (mesh) => describeRemoteHost(mesh, ctx.selfDaemonId, ctx.transport ?? {}, lazy.peerHostMeshIds),
        followedRemoteProjects: () => lazy.assistantRegistry().listFollowedRemoteProjects(),
        followedRemoteHost: (entry) => describeFollowedRemoteHost(
            entry,
            ctx.selfDaemonId,
            lazy.assistantRegistry().verifyLocalOwnerBinding(ctx.selfDaemonId),
            ctx.transport ?? {},
        ),
        updateFollowedRemoteObservation: (key, patch) => {
            lazy.assistantRegistry().updateFollowedRemoteProject(key, patch);
        },
        markFollowedRemoteRevoked: (key, reason) => {
            const code = readText(reason) || 'host_revoked';
            lazy.assistantRegistry().updateFollowedRemoteProject(key, {
                state: 'revoked',
                revokedAt: Date.now(),
                revokedReason: code,
                lastErrorCode: code,
            });
        },
        verifyOwnerBinding: () => {
            const v = lazy.assistantRegistry().verifyLocalOwnerBinding(ctx.selfDaemonId);
            return v.ok
                ? { ok: true, bindingRevision: v.receipt?.bindingRevision ?? v.binding?.bindingRevision }
                : { ok: false, code: v.code, error: v.error };
        },
        refreshMemberMeshes: () => refreshMemberMeshDescriptors(svc.listMeshes(), ctx.transport ?? {}),
        ...(typeof ctx.transport?.peerStatus === 'function' ? {
            daemonOnline: (daemonId: string) => {
                let snap: Record<string, unknown> | null = null;
                try { snap = ctx.transport!.peerStatus!(daemonId); } catch { return null; }
                const state = typeof snap?.state === 'string' ? snap.state.toLowerCase() : '';
                if (state === 'connected') return true;
                return ['disconnected', 'failed', 'closed'].includes(state) ? false : null;
            },
        } : {}),
        callHost: (target, op, args) => callRemoteHost(ctx.transport ?? {}, target, op, args),
        ...(typeof ctx.transport?.dispatch === 'function' ? { dispatchToDaemon: (daemonId, command, args) => ctx.transport!.dispatch!(daemonId, command, args) } : {}),
        coordinatorTurns: (sessionId, limit = 5) => {
            try {
                const store = lazy.turnStore();
                const open = store.findOpenAttemptForSession(sessionId);
                return {
                    open: !!open && open.scope === 'plain',
                    committed: store.listTerminalPlainAttemptsForSession(sessionId, limit)
                        .map((a) => ({ attemptId: a.attemptId, outcome: a.terminal?.outcome ?? 'completed', at: a.terminal?.at ?? a.acceptedAt })),
                };
            } catch { return { open: false, committed: [] }; }
        },
        meshStatusLine: (meshId) => {
            try { return lazy.meshStatusLine(meshId); } catch { return null; }
        },
        // A2: the SAME daemon-wide `getByCategory('cli')` read the coordinator
        // view above narrows — taken unnarrowed here on purpose.
        liveSessionStates: () => cliInstances(ctx).map((inst) => inst.getState?.()).filter((s) => !!s),
        routePreview: async (meshId, difficulty) => {
            try {
                const out = await ctx.execute('mesh_route_preview', { meshId, difficulty });
                const preview = out.success ? out.preview : null;
                return preview && typeof preview === 'object' && !Array.isArray(preview) ? preview as Record<string, unknown> : null;
            } catch { return null; }
        },
    };
}

// ── mesh readers ────────────────────────────────────────────────────────────
// Static imports would pull the mesh runtime into every importer of the
// assistant module index; the verbs load them once on first use instead.

interface MeshReaders {
    hostedMeshes: typeof import('../mesh/mesh-housekeeping-tick.js').hostedMeshes;
    listLocalCoordinatorSessions: typeof import('../mesh/mesh-event-forwarding.js').listLocalCoordinatorSessions;
    listCoordinatorsForMesh: typeof import('../mesh/coordinator-registry.js').listCoordinatorsForMesh;
    getMeshQueueStats: typeof import('../mesh/mesh-work-queue.js').getMeshQueueStats;
    getMeshMissions: typeof import('../mesh/mesh-missions.js').getMeshMissions;
    assistantRegistry: () => import('./assistant-registry.js').AssistantRegistry;
    assistantAliases: () => Record<string, string>;
    turnStore: () => import('../mesh/turn-ledger/store.js').TurnStore;
    meshStatusLine: (meshId: string) => string | null;
    /** Mesh ids of this daemon's member peer-secret records for a host (ids only — never the secret). */
    peerHostMeshIds: (hostDaemonId: string) => string[];
}

let readers: MeshReaders | null = null;

/** Load the mesh reader modules (call before the first default-ports read). */
export async function preloadAssistantProjectReaders(): Promise<void> {
    if (readers) return;
    const [hk, fwd, reg, queue, missions, registry, runtimeStore, statusLine, secrets] = await Promise.all([
        import('../mesh/mesh-housekeeping-tick.js'),
        import('../mesh/mesh-event-forwarding.js'),
        import('../mesh/coordinator-registry.js'),
        import('../mesh/mesh-work-queue.js'),
        import('../mesh/mesh-missions.js'),
        import('./assistant-registry.js'),
        import('../mesh/mesh-runtime-store.js'),
        import('../mesh/mesh-notification-status-line.js'),
        import('../mesh/transport/mesh-peer-secrets.js'),
    ]);
    readers = {
        hostedMeshes: hk.hostedMeshes,
        listLocalCoordinatorSessions: fwd.listLocalCoordinatorSessions,
        listCoordinatorsForMesh: reg.listCoordinatorsForMesh,
        getMeshQueueStats: queue.getMeshQueueStats,
        getMeshMissions: missions.getMeshMissions,
        assistantRegistry: () => registry.getAssistantRegistry(),
        assistantAliases: () => registry.getAssistantRegistry().reload()?.aliases ?? {},
        turnStore: () => runtimeStore.MeshRuntimeStore.getInstance().turnStore(),
        meshStatusLine: (meshId) => statusLine.buildMeshStatusLineForNotification(meshId),
        peerHostMeshIds: (hostDaemonId) => {
            try {
                return secrets.listPeerSecrets()
                    .filter((r) => r.role === 'member' && daemonIdsEquivalent(r.peerDaemonId, hostDaemonId))
                    .map((r) => r.meshId);
            } catch { return []; }
        },
    };
}

function loadMeshReaders(): MeshReaders {
    if (!readers) throw new Error('assistant project readers not loaded (call preloadAssistantProjectReaders first)');
    return readers;
}
