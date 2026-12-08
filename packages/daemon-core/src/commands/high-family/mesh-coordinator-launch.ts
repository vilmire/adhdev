import { readRouterCommandIngress } from '../command-args.js';
import { verifyTrustedBootstrapLaunchTarget, type TrustedBootstrapLaunchTarget } from '../../assistant/bootstrap-launch-target.js';
import { durableHandoffAdmissionFailure, withCoordinatorTransition } from '../../mesh/host-handoff/admission.js';
import { resolveRoleLaunch, roleLaunchFailure, roleLaunchProvenance } from '../../launch-defaults/consumer.js';
/**
 * RF-ROUTER HIGH family — mesh coordinator launch.
 *
 * launch_mesh_coordinator: resolve the coordinator node + workspace, gate on Mesh
 * Host ownership, resolve the provider's MCP coordinator setup (cli_command vs
 * auto-import config), register the ADHDev mesh MCP server, build + inject the
 * coordinator system prompt, launch the CLI session and record it in the
 * coordinator registry + task ledger. Extracted verbatim from
 * executeDaemonCommand — only `this.deps`/`this.inlineMeshCache` became
 * `ctx.deps`/`ctx.inlineMeshCache`.
 */
import { dirname as pathDirname, join as pathJoin, resolve as pathResolve, sep as pathSep } from 'path';
import * as fs from 'fs';
import { execFileSync } from 'child_process';
import { LOG } from '../../logging/logger.js';
import { getConfigDir } from '../../config/config.js';
import { resolveMeshHostStatus, buildMeshHostRequiredFailure } from '../../mesh/mesh-host-ownership.js';
import { registerMeshCoordinator, getCoordinatorForSession, isCoordinatorDraining } from '../../mesh/coordinator-registry.js';
import { watchCoordinatorMcpContact, notifyCoordinatorMcpUnreachable } from '../../mesh/coordinator-mcp-watch.js';
import { getMcpSessionLastContactMs } from '../mcp-command-ingress.js';
import { localSessionReadyProbe as coordinatorReadyProbe } from '../coordinator-injection-cleanup.js';
import { meshRecord } from '../../mesh/mesh-record.js';
import { partitionSessionHostRecords } from '../../session-host/runtime-surface.js';
import { inspectMeshCoordinatorMcpServerPaths, resolveCoordinatorDisallowedToolsArgs, resolveMeshCoordinatorSetup } from '../mesh-coordinator.js';
import { normalizeMeshNodeId } from '@adhdev/mesh-shared';
import { delegatedWorkerAutoApproveSettings } from '../../repo-mesh-types.js';
import {
    readLiveMeshNodeWorkspace,
    buildMeshCoordinatorMcpServerEntry,
    getMcpServersKey,
    parseMeshCoordinatorMcpConfig,
    serializeMeshCoordinatorMcpConfig,
    isSupportedMeshCoordinatorConfigFormat,
    type MeshCoordinatorConfigFormat,
} from '../router.js';
import type { HighFamilyContext, HighFamilyHandler } from './types.js';
import { resolveCoordinatorRules, type CoordinatorRulesResolution } from '../../mesh/coordinator-rules.js';
import { defineCommandSpecs } from '../command-registry.js';
import { GROK_PROJECT_CONFIG_RELATIVE_PATH, writeGrokProjectMcpServer } from '../../mesh/grok-project-mcp-config.js';
import { ensureLocalGitExclude } from '../../git/git-local-exclude.js';
import { ensureCursorMcpToolAllow, isMcpToolAllowDeclared } from '../../mesh/mcp-tool-allow.js';

/**
 * Resolve the repo-read coordinator rules layer for this mesh (best-effort —
 * the resolver is fail-open, so this never throws). Logs the source once per
 * launch so a repo whose rules diverge from the bundled default is visible.
 */
function resolveRepoRulesBestEffort(mesh: { nodes?: Array<{ workspace?: unknown }> }): CoordinatorRulesResolution {
    const workspace = mesh.nodes?.[0]?.workspace;
    const rules = resolveCoordinatorRules(typeof workspace === 'string' ? workspace : undefined);
    if (rules.source === 'repo') {
        LOG.info('MeshCoordinator', `Coordinator rules: repo file ${rules.path}${rules.differsFromBundled ? ' (differs from bundled default)' : ' (matches bundled default)'}`);
    } else {
        LOG.info('MeshCoordinator', 'Coordinator rules: bundled default (no repo .adhdev/coordinator-rules.md)');
    }
    return rules;
}

/**
 * HOST-PIN-WRITER — idempotent launch-time backfill of the mesh host pin.
 *
 * The dashboard states that launching the host coordinator establishes the host, and
 * for a mesh that predates the create-time pin this is the moment the host becomes
 * unambiguous: a coordinator is running on a specific node. Backfilling here is what
 * makes the existing UI copy true for those meshes.
 *
 * Deliberately narrow — it fills a MISSING pin only. An already-pinned mesh is never
 * touched (no `force`), so a launch can never re-home a mesh: `setMeshHostPin` returns
 * 'host_already_pinned' / 'already_pinned_same' and writes nothing. The pin is the
 * coordinator NODE's daemon, never `resolveMeshHostStatus`'s synthesized value — that
 * value is the evaluating daemon's guess about itself (HOST-SELF-SYNTHESIS-GUARD), and
 * persisting a guess is precisely what would make an arbitrary peer permanently host.
 *
 * Best-effort: the coordinator has already launched successfully, so a config-write
 * failure must never turn a successful launch into a reported failure.
 */
async function backfillMeshHostPinAfterLaunch(opts: {
    meshId: string;
    mesh: any;
    coordinatorNode: any;
    localDaemonId?: string;
}): Promise<void> {
    try {
        const existingPin = typeof opts.mesh?.meshHost?.hostDaemonId === 'string'
            ? opts.mesh.meshHost.hostDaemonId.trim()
            : '';
        if (existingPin) return;
        // An inline (cloud-supplied) mesh is not backed by this daemon's meshes.json —
        // there is no local record to pin, and getMesh below would miss it.
        const { getMesh } = await import('../../config/mesh-config.js');
        const { setMeshHostPin } = await import('../../config/mesh-config-host-pairing.js');
        if (!getMesh(opts.meshId)) return;
        const nodeDaemonId = typeof opts.coordinatorNode?.daemonId === 'string' && opts.coordinatorNode.daemonId.trim()
            ? opts.coordinatorNode.daemonId.trim()
            : typeof opts.coordinatorNode?.daemon_id === 'string' && opts.coordinatorNode.daemon_id.trim()
                ? opts.coordinatorNode.daemon_id.trim()
                : (opts.localDaemonId || '');
        const nodeId = String(normalizeMeshNodeId(opts.coordinatorNode) || '');
        if (!nodeDaemonId && !nodeId) return;
        const result = setMeshHostPin(opts.meshId, {
            ...(nodeDaemonId ? { hostDaemonId: nodeDaemonId } : {}),
            ...(nodeId ? { hostNodeId: nodeId } : {}),
        });
        if (result?.applied) {
            LOG.info('MeshCoordinator', `Pinned mesh ${opts.meshId} host to ${result.hostDaemonId || nodeDaemonId} (node ${result.hostNodeId || nodeId}) after coordinator launch`);
        }
    } catch (error: any) {
        LOG.warn('MeshCoordinator', `Host pin backfill skipped for mesh ${opts.meshId}: ${error?.message || String(error)}`);
    }
}

/**
 * True when `configPath` resolves inside `workspace` — i.e. the MCP config we
 * are about to write is a repo-local file (.mcp.json / .cursor/mcp.json /
 * opencode.json) that the user may commit, propagating any machine-specific
 * absolute path we embed to every teammate's machine.
 */
/** True when git tracks `filePath` in `workspace` (best-effort; false on any error). */
function isGitTrackedFile(workspace: string, filePath: string): boolean {
    try {
        execFileSync('git', ['ls-files', '--error-unmatch', '--', filePath], { cwd: workspace, stdio: 'ignore', timeout: 5000, windowsHide: true });
        return true;
    } catch {
        return false;
    }
}

/**
 * Where a Claude coordinator's MCP config goes. Claude takes it via
 * `--mcp-config <path>`, so it need not live in the repo: when the repo already
 * TRACKS `.mcp.json`, writing our server entry into it dirtied the base node
 * (2026-10-02 demo mesh — the coordinator then had to ask how to handle the
 * uncommitted file before any merge). Untracked or absent → unchanged path.
 */
export function resolveClaudeCoordinatorMcpConfigPath(opts: {
    configPath: string; workspace: string; meshId: string; configDir: string;
    isTracked?: (workspace: string, filePath: string) => boolean;
}): string {
    if (!isWorkspaceLocalPath(opts.configPath, opts.workspace)) return opts.configPath;
    const tracked = (opts.isTracked ?? isGitTrackedFile)(opts.workspace, opts.configPath);
    if (!tracked) return opts.configPath;
    const safeMesh = opts.meshId.replace(/[^A-Za-z0-9_-]+/g, '_');
    return pathJoin(opts.configDir, 'mcp-configs', `${safeMesh}.json`);
}

/**
 * Codex `-c` overrides carrying one MCP server entry. Values are TOML; a JSON
 * string / string array is valid TOML for them.
 */
export function buildCodexMcpServerOverrideArgs(
    serverName: string,
    server: { command: string; args: string[] },
): string[] {
    return [
        '-c', `mcp_servers.${serverName}.command=${JSON.stringify(server.command)}`,
        '-c', `mcp_servers.${serverName}.args=${JSON.stringify(server.args)}`,
    ];
}

/**
 * The context file a launch ACTUALLY wrote (declared rule or its oversize
 * fallback), with the ownership the writer settled on and the provider's
 * sentinels — so the registry's unregister fallback strips exactly that block
 * and never deletes a pre-existing file the writer refused to own.
 */
function contextFileRegistryRecord(effect: import('../mesh-coordinator.js').CoordinatorInjectionEffect | undefined): {
    contextFile?: {
        path: string;
        owned: boolean;
        open?: string;
        close?: string;
        additionalOwnedFiles?: string[];
        retainForSessionLifetime?: boolean;
        homeDir?: string;
    };
} {
    if (!effect?.contextFilePath) return {};
    return {
        contextFile: {
            path: effect.contextFilePath,
            owned: effect.contextFileOwned === true,
            ...(effect.contextFileSentinels ? { open: effect.contextFileSentinels.open, close: effect.contextFileSentinels.close } : {}),
            ...(effect.additionalOwnedFiles?.length ? { additionalOwnedFiles: effect.additionalOwnedFiles } : {}),
            ...(effect.retainContextFileForSessionLifetime ? { retainForSessionLifetime: true } : {}),
            ...(effect.contextFileHomeDir ? { homeDir: effect.contextFileHomeDir } : {}),
        },
    };
}

function isWorkspaceLocalPath(configPath: string, workspace: string): boolean {
    const resolvedConfig = pathResolve(configPath);
    const resolvedWorkspace = pathResolve(workspace);
    return resolvedConfig === resolvedWorkspace || resolvedConfig.startsWith(resolvedWorkspace + pathSep);
}

function isUnusedBootstrapFile(path: string, workspace: string, exactContents?: string): boolean {
    const root = pathResolve(workspace);
    const target = pathResolve(path);
    if (target === root || !isWorkspaceLocalPath(target, root)) return false;
    const existing = fs.lstatSync(target, { throwIfNoEntry: false });
    for (let parent = pathDirname(target); parent !== root; parent = pathDirname(parent)) {
        const entry = fs.lstatSync(parent, { throwIfNoEntry: false });
        if (entry && !entry.isDirectory()) return false;
    }
    if (!existing) return true;
    return exactContents !== undefined && existing.isFile() && fs.readFileSync(target, 'utf-8') === exactContents;
}

const launchCoordinator: HighFamilyHandler = async (ctx: HighFamilyContext, args: any) => {
                const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
                let cliType = typeof args?.cliType === 'string' ? args.cliType.trim() : '';
                // Optional per-launch system-prompt addition. Dashboard or API
                // callers (e.g. when spawning a mesh-node-specific coordinator)
                // can pass extra context that gets appended to the rendered
                // default prompt under the "## Additional Context" section.
                // Going through buildCoordinatorSystemPrompt's userInstruction
                // stacks it after the default prompt and the mesh-level append.
                const extraSystemPrompt = typeof args?.extraSystemPrompt === 'string'
                    ? args.extraSystemPrompt.trim()
                    : '';
                // Optional per-launch approval-mode override, picked in the new-coordinator
                // dialog. Takes precedence over the repo-declared providerDefaults inside
                // delegatedWorkerAutoApproveSettings, same precedence rule as a delegated
                // worker's per-task override reserves.
                const autoApproveModeOverride = typeof args?.autoApproveMode === 'string' && args.autoApproveMode.trim()
                    ? args.autoApproveMode.trim()
                    : null;
                // Legacy (no declared modes) providers use a plain boolean toggle instead —
                // mirrors LegacyAutoApproveToggle in the workspace dialog.
                const bootstrapApprovalsOff = args?.bootstrapApprovalsOff === true && readRouterCommandIngress(args)?.inProcess;
                const bootstrapRequestId = bootstrapApprovalsOff && typeof args?.bootstrapRequestId === 'string' && args.bootstrapRequestId.trim()
                    ? args.bootstrapRequestId.trim()
                    : '';
                const expectedDaemonId = bootstrapApprovalsOff && typeof args?.expectedDaemonId === 'string'
                    ? args.expectedDaemonId.trim()
                    : '';
                const expectedDirectoryKey = bootstrapApprovalsOff && typeof args?.expectedDirectoryKey === 'string'
                    ? args.expectedDirectoryKey.trim()
                    : '';
                const legacyAutoApproveOverride = typeof args?.autoApprove === 'boolean' ? args.autoApprove : null;
                // Assistant layer (design 2026-10-07-assistant-layer.md §4.3): a
                // coordinator the assistant launches carries `managedByAssistant` so
                // its selection (and later its idle reclaim) can tell it apart from
                // a coordinator a person launched.
                const assistantStamp = {
                    ...(args?.managedByAssistant === true ? { managedByAssistant: true } : {}),
                    ...(bootstrapRequestId ? { bootstrapRequestId } : {}),
                };
                if (!meshId) return { success: false, error: 'meshId required' };

                let bootstrapLaunchAttempted = false;
                try {
                    const { buildCoordinatorSystemPrompt } = await import('../../mesh/coordinator-prompt.js');
                    const { buildMissionPromptSection } = await import('../../mesh/mesh-mission-prompt.js');
                    // M3-3: inject the active mission summary into the coordinator prompt.
                    // Best-effort — a store failure must not block coordinator launch.
                    const buildMissionSectionBestEffort = (id: string): string => {
                        try { return buildMissionPromptSection(id); } catch { return ''; }
                    };

                    // Gap1: surface recent ledger/queue activity (recent failures +
                    // queue depth) so a freshly-launched coordinator sees them
                    // without first calling mesh_task_history. All cheap local reads
                    // — no remote peer probe. Best-effort: a read failure just omits
                    // the section, never blocks launch.
                    const buildRecentActivityBestEffort = async (id: string) => {
                        try {
                            const { getLocalRecordSummary, readLocalRecords, isRefineJobRecord } = await import('../../mesh/mesh-local-records.js');
                            const { isIntentionalCleanupStopEntry } = await import('../../mesh/mesh-ledger.js');
                            const { getMeshQueueStats } = await import('../../mesh/mesh-work-queue.js');
                            const summary = getLocalRecordSummary(id);
                            const queue = getMeshQueueStats(id);
                            // Failures = the turn ledger's failed commits (+ local task_failed
                            // records, e.g. undeliverable dispatches); a cancel is not a failure.
                            const failureEntries = readLocalRecords(id, { kind: ['task_failed'], tail: 20 })
                                .filter((e) => !isIntentionalCleanupStopEntry(e) && !isRefineJobRecord(e))
                                .slice(-5);
                            const recentFailures = failureEntries.map((e) => {
                                const p = (e.payload || {}) as Record<string, unknown>;
                                const raw = typeof p.taskSummary === 'string' ? p.taskSummary
                                    : typeof p.message === 'string' ? p.message
                                    : typeof p.error === 'string' ? p.error
                                    : '';
                                const summaryText = raw.length > 160 ? `${raw.slice(0, 160)}…` : raw;
                                return {
                                    timestamp: e.timestamp,
                                    nodeId: e.nodeId,
                                    summary: summaryText,
                                };
                            });
                            return {
                                recentFailures,
                                recentFailureCount: summary.recentFailures,
                                pendingTasks: queue.pending,
                                assignedTasks: queue.assigned,
                                stalledTasks: summary.taskStalled,
                                lastActivityAt: summary.lastActivityAt,
                            };
                        } catch { return undefined; }
                    };

                    // Gap2-A: load accumulated operating notes (provider-neutral
                    // lessons) so they ride into the prompt. Newest
                    // last; cap to the most recent 20 so the section stays lean.
                    // Best-effort: a read failure just omits the section.
                    const buildOperatingNotesBestEffort = async (id: string) => {
                        try {
                            const { readOperatingNotes } = await import('../../mesh/mesh-operating-notes.js');
                            // C-W8: notes live in mesh_operating_notes (the event ledger no
                            // longer holds them — pre-migration notes were invisible here).
                            // readOperatingNotes filters out tombstoned (forgotten) notes so a
                            // retracted lesson never rides into the prompt. Newest last.
                            // Phase 2 (d): the byte-budget/count cap now bounds the injected list
                            // (selectOperatingNotesForPrompt), so read a larger candidate tail than
                            // the old fixed 20 and let injection-side ranking + budget do the
                            // bounding. Keep a sane store-read ceiling to avoid unbounded arrays.
                            const noteEntries = readOperatingNotes(id, { tail: 100 });
                            const notes = noteEntries
                                .map((e) => {
                                    const p = (e.payload || {}) as Record<string, unknown>;
                                    const text = typeof p.text === 'string' ? p.text.trim() : '';
                                    if (!text) return null;
                                    const category: 'provider_quirk' | 'pattern_to_avoid' | 'recovery_lesson' | undefined =
                                        p.category === 'provider_quirk' || p.category === 'pattern_to_avoid' || p.category === 'recovery_lesson'
                                            ? p.category
                                            : undefined;
                                    return {
                                        text,
                                        category,
                                        createdAt: typeof p.createdAt === 'string' ? p.createdAt : e.timestamp,
                                        sourceCoordinator: typeof p.sourceCoordinator === 'string' ? p.sourceCoordinator : undefined,
                                        // Operating-notes lifecycle: thread pinned/expiresAt so the
                                        // injection-side selection can honor them. Legacy notes lack
                                        // these → pinned defaults false, expiry governed by category TTL.
                                        pinned: p.pinned === true,
                                        ...(typeof p.expiresAt === 'string' ? { expiresAt: p.expiresAt } : {}),
                                        // Phase 2 (b)/(c): thread the ledger id + supersedes/subjectKey
                                        // so version-supersede targeting and same-class folding work.
                                        // Legacy notes lack them → no supersede, fold by leading [tag].
                                        id: e.id,
                                        noteId: e.id,
                                        ...(typeof p.supersedes === 'string' ? { supersedes: p.supersedes } : {}),
                                        ...(typeof p.subjectKey === 'string' ? { subjectKey: p.subjectKey } : {}),
                                    };
                                })
                                .filter((n): n is NonNullable<typeof n> => n !== null);
                            return notes.length ? notes : undefined;
                        } catch { return undefined; }
                    };

                    // Support inline mesh data from cloud (bypasses local meshes.json lookup).
                    // Bootstrap launches always read the live local mesh record so stale inline snapshots cannot bypass node checks.
                    const { getMesh } = await import('../../config/mesh-config.js');
                    let mesh: any;
                    if (!bootstrapApprovalsOff && args?.inlineMesh && typeof args.inlineMesh === 'object') {
                        mesh = args.inlineMesh;
                        // Cache cloud mesh so the MCP server can retrieve it via get_mesh
                        ctx.inlineMeshCache.set(meshId, mesh);
                    } else {
                        mesh = getMesh(meshId);
                    }
                    if (!mesh) return { success: false, error: 'Mesh not found' };
                    const meshHost = resolveMeshHostStatus(mesh);
                    if (!meshHost.canOwnCoordinator) {
                        return {
                            success: false,
                            ...buildMeshHostRequiredFailure(mesh, 'coordinator launch'),
                            meshId,
                            cliType,
                        };
                    }
                    if (!Array.isArray(mesh.nodes) || mesh.nodes.length === 0) return { success: false, error: 'No nodes in mesh' };

                    const requestedCoordinatorNodeId = typeof args?.coordinatorNodeId === 'string'
                        ? args.coordinatorNodeId.trim()
                        : '';
                    const preferredCoordinatorNodeId = requestedCoordinatorNodeId
                        || (typeof mesh.coordinator?.preferredNodeId === 'string' ? mesh.coordinator.preferredNodeId.trim() : '');
                    const coordinatorNode = preferredCoordinatorNodeId
                        ? mesh.nodes.find((node: any) => node?.id === preferredCoordinatorNodeId
                            || (!bootstrapApprovalsOff && node?.nodeId === preferredCoordinatorNodeId))
                        : mesh.nodes[0];
                    if (!coordinatorNode) {
                        return {
                            success: false,
                            code: 'mesh_coordinator_node_not_found',
                            error: `Coordinator node ${preferredCoordinatorNodeId} was not found in mesh`,
                            meshId,
                            cliType,
                        };
                    }
                    const sessionHostRecords = ctx.deps.sessionHostControl?.listSessions
                        ? await ctx.deps.sessionHostControl.listSessions().catch(() => [])
                        : [];
                    const liveMeshSessions = partitionSessionHostRecords(Array.isArray(sessionHostRecords) ? sessionHostRecords : []).liveRuntimes;
                    const expectedWorkspace = bootstrapApprovalsOff && typeof args?.expectedWorkspace === 'string'
                        ? args.expectedWorkspace.trim()
                        : '';
                    const workspace = (bootstrapApprovalsOff ? '' : readLiveMeshNodeWorkspace({
                        meshId,
                        nodeId: String(normalizeMeshNodeId(coordinatorNode) || preferredCoordinatorNodeId || ''),
                        liveSessionRecords: liveMeshSessions,
                        allowCoordinatorSession: true,
                    })) || (typeof coordinatorNode.workspace === 'string' ? coordinatorNode.workspace.trim() : '');
                    if (!workspace) return { success: false, error: 'Coordinator node workspace required', meshId, cliType };
                    const bootstrapLaunchStamp = bootstrapRequestId ? {
                        bootstrapDirectoryKey: expectedDirectoryKey,
                        bootstrapNodeId: requestedCoordinatorNodeId,
                    } : {};
                    const bootstrapLaunchTarget: TrustedBootstrapLaunchTarget | undefined = bootstrapApprovalsOff ? {
                        meshId,
                        nodeId: requestedCoordinatorNodeId,
                        expectedDaemonId,
                        localDaemonId: ctx.deps.statusInstanceId,
                        workspace: expectedWorkspace || workspace,
                        directoryKey: expectedDirectoryKey,
                        requestId: bootstrapRequestId,
                    } : undefined;
                    const verifyBootstrapLaunchTarget = () => {
                        if (!bootstrapLaunchTarget) return null;
                        const failure = verifyTrustedBootstrapLaunchTarget(bootstrapLaunchTarget, workspace);
                        return failure ? { success: false, ...failure, meshId, cliType, workspace } : null;
                    };
                    const initialBootstrapTargetFailure = verifyBootstrapLaunchTarget();
                    if (initialBootstrapTargetFailure) return initialBootstrapTargetFailure;

                    // OPSRULES — layer the repo-shared declarative mesh config
                    // (.adhdev/mesh.json in the coordinator node workspace, else
                    // the calling cwd) UNDER the machine-local mesh entry. Only the
                    // COORDINATOR zone (prompt override/append) is merged — policy is
                    // machine-local and is never sourced from the repo file. The merge
                    // is in-memory only: meshes.json on disk is never mutated. Coordinator
                    // launch needs only the mesh.json zone (coordinator + operatingNotes),
                    // so it reads that dedicated loader directly rather than the unified
                    // loadRepoSettings (which would also touch refine/bootstrap via the
                    // machine-local inline seam). The effective mesh feeds prompt
                    // building; operating notes are merged with the runtime ledger below.
                    const { loadRepoMeshJsonConfig, applyRepoMeshConfig, mergeEffectiveOperatingNotes } =
                        await import('../../config/mesh-json-config.js');
                    const repoMeshConfigLoad = loadRepoMeshJsonConfig(workspace);
                    if (repoMeshConfigLoad.sourceType === 'invalid') {
                        LOG.warn('MeshCoordinator', `Ignoring invalid ${repoMeshConfigLoad.source} (${repoMeshConfigLoad.path || '?'}): ${repoMeshConfigLoad.error}`);
                    }
                    const effectiveMesh = applyRepoMeshConfig(mesh, repoMeshConfigLoad.config);
                    const buildEffectiveOperatingNotes = async (id: string) =>
                        mergeEffectiveOperatingNotes(repoMeshConfigLoad.config?.operatingNotes, await buildOperatingNotesBestEffort(id));
                    const resolved = resolveRoleLaunch(ctx, 'coordinator', {
                        ...(args?.cliType !== undefined ? { provider: args.cliType } : {}),
                        ...(args?.initialModel !== undefined && args.initialModel !== null ? { model: args.initialModel } : {}),
                        ...(args?.initialThinkingLevel !== undefined && args.initialThinkingLevel !== null ? { thinkingLevel: args.initialThinkingLevel } : {}),
                    // A host move launches the plan as given: an axis it omits means the provider's default, not this machine's.
                    }, meshId, args?.exactLaunchSelection === true ? ['model', 'thinkingLevel'] : undefined);
                    if (!resolved.ok) return roleLaunchFailure(resolved);
                    cliType = resolved.selection.provider;
                    const initialModel = resolved.selection.model;
                    const initialThinkingLevel = resolved.selection.thinkingLevel;
                    const coordinatorLaunchProvenance = { launchedBy: 'mesh' as const,
                        ...roleLaunchProvenance('coordinator', resolved) };
                    const providerMeta = ctx.deps.providerLoader.resolve?.(cliType) || ctx.deps.providerLoader.getMeta(cliType);
                    const coordinatorSetup = resolveMeshCoordinatorSetup({
                        provider: providerMeta,
                        cliType,
                        meshId,
                        workspace,
                    });

                    if (coordinatorSetup.kind === 'unsupported') {
                        return {
                            success: false,
                            code: 'mesh_coordinator_unsupported',
                            error: coordinatorSetup.reason,
                            meshId,
                            cliType,
                            workspace,
                        };
                    }

                    if (coordinatorSetup.kind === 'manual') {
                        return {
                            success: false,
                            code: 'mesh_coordinator_manual_mcp_setup_required',
                            error: coordinatorSetup.instructions,
                            meshId,
                            cliType,
                            workspace,
                            meshCoordinatorSetup: coordinatorSetup,
                        };
                    }

                    if (bootstrapApprovalsOff) {
                        const injection = providerMeta?.meshCoordinator?.systemPromptInjection;
                        const file = injection?.mode === 'context_file' ? injection
                            : injection?.mode === 'cli_arg' || injection?.mode === 'config_override' ? injection.oversizeFallback
                            : undefined;
                        if ((coordinatorSetup.kind === 'cli_command' && cliType !== 'codex-cli')
                            || (file?.mode === 'context_file' && (!file.path || !isUnusedBootstrapFile(pathResolve(workspace, file.path), workspace)))) {
                            return { success: false, code: 'bootstrap_coordinator_setup_unavailable', error: 'This provider requires changes outside the approved starter files.' };
                        }
                    }

                    // EMBEDDED-PATH-HEALTH (mission 3e9b5d83): the setup below
                    // embeds absolute paths (node execPath + vendor mcp-server
                    // entry) into a config file the provider CLI owns. Absent
                    // teardown is INTENTIONAL — the entry must survive reboots
                    // for future coordinator sessions — so this is detection
                    // only: warn when the embedded path already dangles or sits
                    // in a volatile root (worktree scratchpad / temp dir) where
                    // it is expected to dangle later, the exact statusline
                    // failure class. A repo-local config file (.mcp.json,
                    // opencode.json) may also be COMMITTED, which would carry
                    // this machine's absolute path to teammates' machines.
                    const mcpServerPathHealth = inspectMeshCoordinatorMcpServerPaths(coordinatorSetup.mcpServer, {
                        serverName: coordinatorSetup.serverName,
                        target: coordinatorSetup.kind === 'auto_import'
                            ? `MCP config ${coordinatorSetup.configPath}`
                            : `MCP registration for ${coordinatorSetup.serverName}`,
                        repoLocal: coordinatorSetup.kind === 'auto_import'
                            && isWorkspaceLocalPath(coordinatorSetup.configPath, workspace),
                    });
                    if (mcpServerPathHealth.warning) {
                        LOG.warn('MeshCoordinator', mcpServerPathHealth.warning);
                    }

                    // ─── CLI-command MCP registration (e.g. Codex) ──────────────────
                    if (coordinatorSetup.kind === 'cli_command') {
                        // Build coordinator prompt first — fail closed on errors.
                        let cliCmdSystemPrompt = '';
                        try {
                            cliCmdSystemPrompt = buildCoordinatorSystemPrompt({ mesh: effectiveMesh, coordinatorCliType: cliType, userInstruction: extraSystemPrompt || undefined, missionSection: buildMissionSectionBestEffort(mesh.id), recentActivity: await buildRecentActivityBestEffort(mesh.id), operatingNotes: await buildEffectiveOperatingNotes(mesh.id), repoRules: resolveRepoRulesBestEffort(effectiveMesh) });
                        } catch (error: any) {
                            const message = error?.message || String(error);
                            LOG.error('MeshCoordinator', `Failed to build coordinator prompt: ${message}`);
                            return {
                                success: false,
                                code: 'mesh_coordinator_prompt_failed',
                                error: `Failed to build Repo Mesh coordinator prompt: ${message}`,
                                meshId, cliType, workspace,
                            };
                        }

                        // Run the provider's MCP registration command under a
                        // PTY. Some providers (agy, future bubbletea CLIs)
                        // refuse to run without /dev/tty, so pipe-only
                        // execFileSync silently no-ops the registration and
                        // the coordinator ends up without any mcp tools. With
                        // a real PTY the registration goes through and the
                        // exit code tells us whether it actually persisted.
                        let mcpRegistrationOk = bootstrapApprovalsOff === true;
                        let mcpRegistrationFailure: {
                            command: string;
                            output: string;
                            exitCode: number | null;
                            signal: number | null;
                            timedOut: boolean;
                        } | null = null;
                        if (!bootstrapApprovalsOff) try {
                            const { buildMeshCoordinatorRegistrationPlan, execUnderPty } = await import('../mesh-coordinator.js');
                            const registrationPlan = buildMeshCoordinatorRegistrationPlan(
                                cliType,
                                coordinatorSetup.serverName,
                                coordinatorSetup.command,
                            );
                            for (const step of registrationPlan) {
                                const renderedCommand = [step.command, ...step.args].join(' ');
                                LOG.info('MeshCoordinator', `Running MCP ${step.label} (pty): ${renderedCommand}`);
                                const ptyResult = await execUnderPty(step.command, step.args, { cwd: workspace, timeoutMs: 20_000 });
                                if (ptyResult.exitCode === 0 && !ptyResult.timedOut) {
                                    if (step.required) mcpRegistrationOk = true;
                                    continue;
                                }
                                LOG.warn('MeshCoordinator', `MCP ${step.label} failed exit=${ptyResult.exitCode} signal=${ptyResult.signal} timedOut=${ptyResult.timedOut} — output:\n${ptyResult.output.slice(-2000)}`);
                                if (step.required) {
                                    mcpRegistrationFailure = {
                                        command: renderedCommand,
                                        output: ptyResult.output.slice(-2000),
                                        exitCode: ptyResult.exitCode,
                                        signal: ptyResult.signal,
                                        timedOut: ptyResult.timedOut,
                                    };
                                    break;
                                }
                            }
                        } catch (error: any) {
                            LOG.warn('MeshCoordinator', `MCP registration command failed: ${error?.message || error}`);
                            mcpRegistrationFailure = {
                                command: coordinatorSetup.command,
                                output: error?.message || String(error),
                                exitCode: null,
                                signal: null,
                                timedOut: false,
                            };
                        }

                        if (!mcpRegistrationOk) {
                            return {
                                success: false,
                                code: 'mesh_coordinator_mcp_registration_failed',
                                error: `Could not register ${coordinatorSetup.serverName}; coordinator session was not launched`,
                                meshId,
                                cliType,
                                workspace,
                                registration: mcpRegistrationFailure,
                            };
                        }

                        // Codex gives repo-local .mcp.json precedence over its
                        // global `codex mcp add` registration. Refresh an
                        // existing ADHDev entry so a stale workspace command
                        // cannot shadow the registration we just verified.
                        // A git-TRACKED .mcp.json is never rewritten: that dirtied
                        // the base node and blocked every Refinery merge
                        // (2026-10-05 provider matrix, codex→claude). The same
                        // entry goes on argv instead, which outranks any file.
                        const codexMcpOverrideArgs: string[] = [];
                        if (bootstrapApprovalsOff || (cliType === 'codex-cli' && isGitTrackedFile(workspace, '.mcp.json'))) {
                            codexMcpOverrideArgs.push(...buildCodexMcpServerOverrideArgs(coordinatorSetup.serverName, coordinatorSetup.mcpServer));
                            LOG.info('MeshCoordinator', `${coordinatorSetup.serverName} passed as Codex -c overrides`);
                        } else if (cliType === 'codex-cli') {
                            const repoMcpConfigPath = pathJoin(workspace, '.mcp.json');
                            if (fs.existsSync(repoMcpConfigPath)) {
                                try {
                                    const repoMcpConfig = parseMeshCoordinatorMcpConfig(
                                        fs.readFileSync(repoMcpConfigPath, 'utf-8'),
                                        'claude_mcp_json',
                                    );
                                    const existingServers = repoMcpConfig.mcpServers;
                                    if (
                                        existingServers
                                        && typeof existingServers === 'object'
                                        && !Array.isArray(existingServers)
                                        && existingServers[coordinatorSetup.serverName]
                                    ) {
                                        fs.writeFileSync(repoMcpConfigPath, serializeMeshCoordinatorMcpConfig({
                                            ...repoMcpConfig,
                                            mcpServers: {
                                                ...existingServers,
                                                [coordinatorSetup.serverName]: coordinatorSetup.mcpServer,
                                            },
                                        }, 'claude_mcp_json'), 'utf-8');
                                        LOG.info('MeshCoordinator', `Refreshed repo-local ${repoMcpConfigPath} entry for ${coordinatorSetup.serverName}`);
                                    }
                                } catch (error: any) {
                                    return {
                                        success: false,
                                        code: 'mesh_coordinator_config_write_failed',
                                        error: `Could not refresh repo-local MCP config: ${error?.message || error}`,
                                        meshId,
                                        cliType,
                                        workspace,
                                    };
                                }
                            }
                        }

                        // Inject system prompt declaratively from provider.v1.json.
                        const cliCmdArgs: string[] = [...codexMcpOverrideArgs];
                        const cliCmdEnv: Record<string, string> = {};
                        let cliCmdInjectionFiles: import('../mesh-coordinator.js').CoordinatorInjectionEffect | undefined;
                        if (cliCmdSystemPrompt) {
                            const { applyMeshCoordinatorSystemPromptInjection } = await import('../mesh-coordinator.js');
                            const cliCmdPreInjectFailure = verifyBootstrapLaunchTarget();
                            if (cliCmdPreInjectFailure) return cliCmdPreInjectFailure;
                            const effect = applyMeshCoordinatorSystemPromptInjection(
                                cliCmdSystemPrompt,
                                providerMeta?.meshCoordinator?.systemPromptInjection,
                                { cliArgs: cliCmdArgs, launchEnv: cliCmdEnv, workspace, cliType },
                            );
                            if (effect.error) {
                                LOG.error('MeshCoordinator', effect.error);
                                return { success: false, code: effect.errorCode, error: effect.error, meshId, cliType, workspace };
                            }
                            cliCmdInjectionFiles = effect;
                        }
                        // Provider-declared coordinator-only launch args (e.g.
                        // cursor-agent --approve-mcps: accept the daemon-written
                        // .cursor/mcp.json without parking on the approval modal).
                        const cliCmdProviderLaunchArgs = providerMeta?.meshCoordinator?.launchArgs;
                        if (!bootstrapApprovalsOff && Array.isArray(cliCmdProviderLaunchArgs)) {
                            cliCmdArgs.push(...cliCmdProviderLaunchArgs.filter((a: unknown) => typeof a === 'string' && a.trim()));
                        }
                        // Provider-declared coordinator deny list (route, don't implement:
                        // no local sub-agents; no destructive git) — enforced by the CLI.
                        cliCmdArgs.push(...resolveCoordinatorDisallowedToolsArgs(providerMeta?.meshCoordinator?.disallowedTools, cliType));

                        const { scheduleInjectionCleanup, localSessionReadyProbe } = await import('../coordinator-injection-cleanup.js');
                        const cliCmdLaunchBoundaryFailure = verifyBootstrapLaunchTarget();
                        if (cliCmdLaunchBoundaryFailure) {
                            void scheduleInjectionCleanup(cliCmdInjectionFiles, { launched: false, label: 'coordinator cli_command' });
                            return cliCmdLaunchBoundaryFailure;
                        }
                        let cliCmdLaunch: any;
                        try {
                        bootstrapLaunchAttempted = Boolean(bootstrapRequestId);
                        cliCmdLaunch = await ctx.execute('launch_cli', {
                                cliType,
                                dir: workspace,
                                cliArgs: cliCmdArgs.length > 0 ? cliCmdArgs : undefined,
                                env: Object.keys(cliCmdEnv).length > 0 ? cliCmdEnv : undefined,
                                settings: {
                                    meshCoordinatorFor: meshId,
                                    ...assistantStamp,
                                    ...bootstrapLaunchStamp,
                                    // AUTOAPPROVE-COORD: the coordinator is a mesh session too, so it
                                    // must inherit the workspace's declarative auto-approve MODE
                                    // (.adhdev/mesh.json providerDefaults.autoApproveModes) exactly like
                                    // a delegated worker does at dispatch. Reuse the already-loaded repo
                                    // config so the launch args carry --permission-mode. NB: we deliberately
                                    // do NOT stamp launchedByCoordinator here — that flag is a WORKER-only
                                    // dangerous-mode downgrade signal (auto-approve-modes.ts); the coordinator
                                    // is the owner, not a worker. The dangerous gate is already applied inside
                                    // delegatedWorkerAutoApproveSettings via mesh/node policy.
                                    ...(bootstrapApprovalsOff ? { autoApprove: false, autoApproveMode: undefined } : delegatedWorkerAutoApproveSettings(
                                        effectiveMesh?.policy,
                                        coordinatorNode?.policy,
                                        providerMeta,
                                        repoMeshConfigLoad.config,
                                        cliType,
                                        autoApproveModeOverride,
                                        legacyAutoApproveOverride,
                                    )),
                                },
                                ...(initialModel ? { initialModel } : {}),
                                ...(initialThinkingLevel ? { initialThinkingLevel } : {}),
                                ...(bootstrapLaunchTarget ? { bootstrapTarget: bootstrapLaunchTarget } : {}),
                                ...coordinatorLaunchProvenance,
                            }, 'mesh', { inProcess: true });
                        } catch (launchError) {
                            void scheduleInjectionCleanup(cliCmdInjectionFiles, { launched: false, label: 'coordinator cli_command' });
                            throw launchError;
                        }

                        // R48 inject-then-remove: the CLI reads the context/agent file once
                        // at startup, so strip it once the session is ready (≥5 s, ≤60 s) —
                        // or at once when the launch failed, which would otherwise leave
                        // the coordinator block in the workspace for every later session.
                        void scheduleInjectionCleanup(cliCmdInjectionFiles, {
                            launched: cliCmdLaunch?.success === true,
                            isReady: localSessionReadyProbe(ctx.deps.cliManager?.adapters, cliCmdLaunch?.sessionId || cliCmdLaunch?.id),
                            label: 'coordinator cli_command',
                        });

                        if (!cliCmdLaunch?.success) {
                            return { success: false,
                                ...(typeof cliCmdLaunch?.code === 'string' && cliCmdLaunch.code ? { code: cliCmdLaunch.code } : {}),
                                error: cliCmdLaunch?.error || 'Failed to launch CLI session',
                                ...(bootstrapRequestId ? bootstrapCliFailureReceipt(cliCmdLaunch) : {}) };
                        }

                        LOG.info('MeshCoordinator', `Launched ${cliType} coordinator (cli_command) for mesh ${meshId}`);
                        const cliCmdSessionId = cliCmdLaunch.sessionId || cliCmdLaunch.id;
                        if (cliCmdSessionId) {
                            const cliCmdInjectionDecl = providerMeta?.meshCoordinator?.systemPromptInjection;
                            registerMeshCoordinator({
                                hostOwner: ctx.deps.cliManager?.deps?.getHostedBindingOwner?.(),
                                meshId,
                                sessionId: cliCmdSessionId,
                                workspace,
                                ...(bootstrapRequestId ? { bootstrapRequestId } : {}),
                                startedAt: Date.now(),
                                cliType,
                                systemPrompt: cliCmdSystemPrompt || undefined,
                                extraSystemPrompt: extraSystemPrompt || undefined,
                                injection: cliCmdInjectionDecl ? {
                                    mode: cliCmdInjectionDecl.mode,
                                    target: 'flag' in cliCmdInjectionDecl ? cliCmdInjectionDecl.flag
                                        : 'name' in cliCmdInjectionDecl ? cliCmdInjectionDecl.name
                                        : 'path' in cliCmdInjectionDecl ? cliCmdInjectionDecl.path
                                        : undefined,
                                    ...('owned' in cliCmdInjectionDecl ? { owned: cliCmdInjectionDecl.owned === true } : {}),
                                    ...contextFileRegistryRecord(cliCmdInjectionFiles),
                                } : undefined,
                            });
                        }
                        try {
                            const { meshRecord } = await import('../../mesh/mesh-record.js');
                            meshRecord(meshId, 'coordinator_started', {
                                sessionId: cliCmdSessionId,
                                providerType: cliType,
                                payload: { workspace },
                            }, { local: true });
                        } catch { /* best-effort */ }

                        await backfillMeshHostPinAfterLaunch({
                            meshId,
                            mesh,
                            coordinatorNode,
                            localDaemonId: ctx.deps.statusInstanceId,
                        });

                        return {
                            success: true,
                            meshId,
                            cliType,
                            workspace,
                            sessionId: cliCmdSessionId,
                            mcpRegistered: mcpRegistrationOk,
                            ...(expectedDirectoryKey ? { directoryKey: expectedDirectoryKey } : {}),
                            ...(bootstrapRequestId ? { bootstrapRequestId } : {}),
                            ...(mcpServerPathHealth.warning ? { mcpServerPathWarning: mcpServerPathHealth.warning } : {}),
                        };
                    }

                    const configFormat = coordinatorSetup.configFormat as MeshCoordinatorConfigFormat;
                    // Gate on the shared format list (single source next to the
                    // parse/serialize/build helpers) — a hand-maintained allowlist here
                    // silently rejected opencode_json after the format landed everywhere else.
                    if (!isSupportedMeshCoordinatorConfigFormat(configFormat)) {
                        return {
                            success: false,
                            code: 'mesh_coordinator_unsupported',
                            error: `Unsupported auto-import MCP config format: ${String(coordinatorSetup.configFormat)}`,
                            meshId,
                            cliType,
                            workspace,
                        };
                    }

                    // Build the coordinator prompt before mutating workspace config or launching.
                    // Prompt generation failures are configuration/data-shape errors; fail closed so
                    // broken mesh state is visible instead of silently launching with weaker rules.
                    let systemPrompt = '';
                    try {
                        systemPrompt = buildCoordinatorSystemPrompt({ mesh: effectiveMesh, coordinatorCliType: cliType, userInstruction: extraSystemPrompt || undefined, missionSection: buildMissionSectionBestEffort(mesh.id), recentActivity: await buildRecentActivityBestEffort(mesh.id), operatingNotes: await buildEffectiveOperatingNotes(mesh.id), repoRules: resolveRepoRulesBestEffort(effectiveMesh) });
                    } catch (error: any) {
                        const message = error?.message || String(error);
                        LOG.error('MeshCoordinator', `Failed to build coordinator prompt: ${message}`);
                        return {
                            success: false,
                            code: 'mesh_coordinator_prompt_failed',
                            error: `Failed to build Repo Mesh coordinator prompt: ${message}`,
                            meshId,
                            cliType,
                            workspace,
                        };
                    }

                    // 1. Write provider-declared MCP config for CLIs that auto-import it.
                    const { existsSync, readFileSync, writeFileSync, mkdirSync } = await import('fs');
                    const { dirname } = await import('path');
                    const mcpConfigPath = cliType === 'claude-cli'
                        ? resolveClaudeCoordinatorMcpConfigPath({ configPath: coordinatorSetup.configPath, workspace, meshId, configDir: getConfigDir() })
                        : coordinatorSetup.configPath;
                    // Merge ADHDev mesh server into existing config.
                    // Pass full mesh data as env var so the MCP server can bootstrap
                    // without depending on meshes.json or a running daemon.
                    // Entry SHAPE is format-specific (opencode's `mcp` block differs
                    // from the Claude-style {command,args}) — see
                    // buildMeshCoordinatorMcpServerEntry.
                    let mcpServerEnv: Record<string, string> | undefined;
                    if (args?.inlineMesh) {
                        const modeArgIndex = coordinatorSetup.mcpServer.args.findIndex((value: string) => value === '--mode');
                        const mcpTransport = modeArgIndex >= 0 ? coordinatorSetup.mcpServer.args[modeArgIndex + 1] : 'ipc';
                        mcpServerEnv = {
                            ADHDEV_INLINE_MESH: JSON.stringify(mesh),
                            ADHDEV_MCP_TRANSPORT: mcpTransport === 'local' ? 'local' : 'ipc',
                        };
                    }
                    const mcpServerEntry = buildMeshCoordinatorMcpServerEntry(configFormat, {
                        command: coordinatorSetup.mcpServer.command,
                        args: coordinatorSetup.mcpServer.args,
                        ...(mcpServerEnv ? { env: mcpServerEnv } : {}),
                    });
                    const mcpServersKey = getMcpServersKey(configFormat);
                    const bootstrapExpectedMcpText = bootstrapApprovalsOff
                        ? serializeMeshCoordinatorMcpConfig({ [mcpServersKey]: { [coordinatorSetup.serverName]: mcpServerEntry } }, configFormat)
                        : undefined;
                    const autoImportPreConfigFailure = verifyBootstrapLaunchTarget();
                    if (autoImportPreConfigFailure) return autoImportPreConfigFailure;
                    if (bootstrapApprovalsOff && !isUnusedBootstrapFile(mcpConfigPath, workspace, bootstrapExpectedMcpText)) {
                        return { success: false, code: 'bootstrap_coordinator_setup_unavailable', error: 'The coordinator cannot write its setup file without changing an existing or external file.' };
                    }

                    // grok has no per-launch MCP flag: in a repo that commits
                    // `.mcp.json`, write the entry to grok's project config instead
                    // (it outranks `.mcp.json` for the same server name), keeping the
                    // tracked file — and therefore the base node — clean.
                    const grokProjectConfig = !bootstrapApprovalsOff && cliType === 'grok-cli'
                        && isWorkspaceLocalPath(coordinatorSetup.configPath, workspace)
                        && isGitTrackedFile(workspace, coordinatorSetup.configPath)
                        && !isGitTrackedFile(workspace, GROK_PROJECT_CONFIG_RELATIVE_PATH);
                    if (grokProjectConfig) {
                        try {
                            const written = writeGrokProjectMcpServer(workspace, coordinatorSetup.serverName, mcpServerEntry as any);
                            LOG.info('MeshCoordinator', `Left tracked ${coordinatorSetup.configPath} untouched; wrote ${coordinatorSetup.serverName} to ${written}`);
                        } catch (error: any) {
                            const message = `Could not write grok project MCP config: ${error?.message || error}`;
                            LOG.error('MeshCoordinator', message);
                            return { success: false, code: 'mesh_coordinator_config_write_failed', error: message, meshId, cliType, workspace };
                        }
                    } else {
                        try {
                            mkdirSync(dirname(mcpConfigPath), { recursive: true });
                        } catch (error: any) {
                            const message = `Could not prepare MCP config path for automatic setup: ${error?.message || error}`;
                            LOG.error('MeshCoordinator', message);
                            return { success: false, code: 'mesh_coordinator_config_write_failed', error: message, meshId, cliType, workspace };
                        }

                        const hadExistingMcpConfig = !bootstrapApprovalsOff && existsSync(mcpConfigPath);
                        let existingMcpConfig: Record<string, any> = {};
                        let existingMcpConfigText = bootstrapApprovalsOff && existsSync(mcpConfigPath) ? bootstrapExpectedMcpText ?? '' : '';
                        if (hadExistingMcpConfig) {
                            try {
                                existingMcpConfigText = readFileSync(mcpConfigPath, 'utf-8');
                                const parsedExistingMcpConfig = parseMeshCoordinatorMcpConfig(existingMcpConfigText, configFormat);
                                existingMcpConfig = { ...existingMcpConfig, ...parsedExistingMcpConfig };
                            } catch (error: any) {
                                LOG.error('MeshCoordinator', `Failed to parse existing MCP config ${mcpConfigPath}: ${error?.message || error}`);
                                return {
                                    success: false,
                                    code: 'mesh_coordinator_config_parse_failed',
                                    error: `Failed to parse existing MCP config at ${mcpConfigPath}`,
                                };
                            }
                        }

                        const existingServers = existingMcpConfig[mcpServersKey];
                        const mcpConfig = {
                            ...existingMcpConfig,
                            [mcpServersKey]: {
                                ...(existingServers && typeof existingServers === 'object' && !Array.isArray(existingServers) ? existingServers : {}),
                                [coordinatorSetup.serverName]: mcpServerEntry,
                            },
                        };
                        try {
                            const nextMcpConfigText = serializeMeshCoordinatorMcpConfig(mcpConfig, configFormat);
                            if (nextMcpConfigText !== existingMcpConfigText) {
                                // The backup of a config we are about to change goes to the
                                // daemon's config dir, never next to it: a `.mcp.json.backup`
                                // left in the workspace (2026-10-01, every coordinator
                                // relaunch) made the repo dirty and blocked mesh convergence.
                                if (hadExistingMcpConfig) {
                                    const backupDir = pathJoin(getConfigDir(), 'mcp-config-backups');
                                    mkdirSync(backupDir, { recursive: true });
                                    const backupName = `${mcpConfigPath.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+/, '')}.${Date.now()}`;
                                    writeFileSync(pathJoin(backupDir, backupName), existingMcpConfigText, 'utf-8');
                                }
                                writeFileSync(mcpConfigPath, nextMcpConfigText, { encoding: 'utf-8', flag: bootstrapApprovalsOff ? 'wx' : 'w' });
                            }
                        } catch (error: any) {
                            const message = `Could not write MCP config for automatic setup: ${error?.message || error}`;
                            LOG.error('MeshCoordinator', message);
                            return { success: false, code: 'mesh_coordinator_config_write_failed', error: message, meshId, cliType, workspace };
                        }
                        LOG.info('MeshCoordinator', `Wrote ${mcpConfigPath} with ${coordinatorSetup.serverName} server`);
                        // An UNTRACKED workspace config stays out of `git add -A`; a tracked
                        // one is unaffected (exclude never applies to tracked paths).
                        if (!bootstrapApprovalsOff && isWorkspaceLocalPath(mcpConfigPath, workspace)) ensureLocalGitExclude(workspace, mcpConfigPath);
                        if (!bootstrapApprovalsOff && isMcpToolAllowDeclared(providerMeta?.meshCoordinator?.mcpToolAllow)) {
                            ensureCursorMcpToolAllow({ mcpConfigPath, workspace, serverNames: [coordinatorSetup.serverName] });
                        }
                    }

                    const cliArgs: string[] = [];
                    const launchEnv: Record<string, string> = {};
                    let autoImportInjectionFiles: import('../mesh-coordinator.js').CoordinatorInjectionEffect | undefined;
                    if (systemPrompt) {
                        const { applyMeshCoordinatorSystemPromptInjection } = await import('../mesh-coordinator.js');
                        const autoImportPreInjectFailure = verifyBootstrapLaunchTarget();
                        if (autoImportPreInjectFailure) return autoImportPreInjectFailure;
                        const effect = applyMeshCoordinatorSystemPromptInjection(
                            systemPrompt,
                            providerMeta?.meshCoordinator?.systemPromptInjection,
                            { cliArgs, launchEnv, workspace, cliType },
                        );
                        if (effect.error) {
                            LOG.error('MeshCoordinator', effect.error);
                            return { success: false, code: effect.errorCode, error: effect.error, meshId, cliType, workspace };
                        }
                        autoImportInjectionFiles = effect;
                    }
                    // Provider-declared coordinator-only launch args (see the
                    // cli_command branch for the rationale).
                    const autoImportProviderLaunchArgs = providerMeta?.meshCoordinator?.launchArgs;
                    if (!bootstrapApprovalsOff && Array.isArray(autoImportProviderLaunchArgs)) {
                        cliArgs.push(...autoImportProviderLaunchArgs.filter((a: unknown) => typeof a === 'string' && a.trim()));
                    }
                    // Provider-declared coordinator deny list (see the cli_command branch).
                    cliArgs.push(...resolveCoordinatorDisallowedToolsArgs(providerMeta?.meshCoordinator?.disallowedTools, cliType));
                    if (cliType === 'claude-cli') {
                        cliArgs.push('--mcp-config', mcpConfigPath);
                        // COORD-MCP-ALLOW: pre-allow the coordinator's OWN control-plane
                        // server (mcp__<serverName> = every tool of that one server) so
                        // each mesh_* call does not park on Claude Code's per-tool
                        // "Tool use" prompt. Without this, daemon PTY auto-approve is
                        // the only thing that clears those prompts, and it is
                        // deliberately suppressed while the operator attends the
                        // coordinator (manual-attendance.ts) — so a watched coordinator
                        // needed a manual approve for every mesh tool call. Scope is
                        // exactly this server: shell/file-write permissions are left to
                        // the selected auto-approve mode. `=` form keeps commander from
                        // treating the variadic flag as swallowing later args.
                        const serverName = coordinatorSetup.serverName;
                        if (!bootstrapApprovalsOff && typeof serverName === 'string' && /^[A-Za-z0-9_-]+$/.test(serverName)) {
                            cliArgs.push(`--allowedTools=mcp__${serverName}`);
                        }
                    }

                    // 3. Launch CLI session via existing cliManager.
                    // Provider-specific prompt injection remains fail-closed: Claude gets
                    // explicit CLI args.
                    const { scheduleInjectionCleanup, localSessionReadyProbe } = await import('../coordinator-injection-cleanup.js');
                    const autoImportLaunchBoundaryFailure = verifyBootstrapLaunchTarget();
                    if (autoImportLaunchBoundaryFailure) {
                        void scheduleInjectionCleanup(autoImportInjectionFiles, { launched: false, label: 'coordinator auto_import' });
                        return autoImportLaunchBoundaryFailure;
                    }
                    let launchResult: any;
                    try {
                    bootstrapLaunchAttempted = Boolean(bootstrapRequestId);
                    launchResult = await ctx.execute('launch_cli', {
                            cliType,
                            dir: workspace,
                            cliArgs: cliArgs.length > 0 ? cliArgs : undefined,
                            env: Object.keys(launchEnv).length > 0 ? launchEnv : undefined,
                            settings: {
                                meshCoordinatorFor: meshId,
                                ...assistantStamp,
                                ...bootstrapLaunchStamp,
                                // AUTOAPPROVE-COORD: inherit the workspace declarative auto-approve MODE
                                // for the coordinator session (see the cli_command branch for the full
                                // rationale). No launchedByCoordinator stamp — the coordinator is the owner.
                                ...(bootstrapApprovalsOff ? { autoApprove: false, autoApproveMode: undefined } : delegatedWorkerAutoApproveSettings(
                                    effectiveMesh?.policy,
                                    coordinatorNode?.policy,
                                    providerMeta,
                                    repoMeshConfigLoad.config,
                                    cliType,
                                    autoApproveModeOverride,
                                    legacyAutoApproveOverride,
                                )),
                            },
                            ...(initialModel ? { initialModel } : {}),
                            ...(initialThinkingLevel ? { initialThinkingLevel } : {}),
                            ...(bootstrapLaunchTarget ? { bootstrapTarget: bootstrapLaunchTarget } : {}),
                            ...coordinatorLaunchProvenance,
                        }, 'mesh', { inProcess: true });
                    } catch (launchError) {
                        void scheduleInjectionCleanup(autoImportInjectionFiles, { launched: false, label: 'coordinator auto_import' });
                        throw launchError;
                    }

                    // R48 inject-then-remove (see the cli_command branch).
                    void scheduleInjectionCleanup(autoImportInjectionFiles, {
                        launched: launchResult?.success === true,
                        isReady: localSessionReadyProbe(ctx.deps.cliManager?.adapters, launchResult?.sessionId || launchResult?.id),
                        label: 'coordinator auto_import',
                    });

                    if (!launchResult?.success) {
                        return { success: false,
                            ...(typeof launchResult?.code === 'string' && launchResult.code ? { code: launchResult.code } : {}),
                            error: launchResult?.error || 'Failed to launch CLI session',
                            ...(bootstrapRequestId ? bootstrapCliFailureReceipt(launchResult) : {}) };
                    }

                    LOG.info('MeshCoordinator', `Launched ${cliType} coordinator for mesh ${meshId} in ${workspace}`);
                    const launchSessionId = launchResult.sessionId || launchResult.id;
                    if (launchSessionId) {
                        const autoImportInjectionDecl = providerMeta?.meshCoordinator?.systemPromptInjection;
                        registerMeshCoordinator({
                                hostOwner: ctx.deps.cliManager?.deps?.getHostedBindingOwner?.(),
                            meshId,
                            sessionId: launchSessionId,
                            workspace,
                            ...(bootstrapRequestId ? { bootstrapRequestId } : {}),
                            startedAt: Date.now(),
                            cliType,
                            systemPrompt: systemPrompt || undefined,
                            extraSystemPrompt: extraSystemPrompt || undefined,
                            mcpConfigPath,
                            injection: autoImportInjectionDecl ? {
                                mode: autoImportInjectionDecl.mode,
                                target: 'flag' in autoImportInjectionDecl ? autoImportInjectionDecl.flag
                                    : 'name' in autoImportInjectionDecl ? autoImportInjectionDecl.name
                                    : 'path' in autoImportInjectionDecl ? autoImportInjectionDecl.path
                                    : undefined,
                                ...('owned' in autoImportInjectionDecl ? { owned: autoImportInjectionDecl.owned === true } : {}),
                                ...contextFileRegistryRecord(autoImportInjectionFiles),
                            } : undefined,
                        });
                    }

                    // Record coordinator launch in task ledger
                    try {
                        const { meshRecord } = await import('../../mesh/mesh-record.js');
                        meshRecord(meshId, 'coordinator_started', {
                            sessionId: launchSessionId,
                            providerType: cliType,
                            payload: { workspace },
                        }, { local: true });
                    } catch { /* ledger append is best-effort */ }

                    await backfillMeshHostPinAfterLaunch({
                        meshId,
                        mesh,
                        coordinatorNode,
                        localDaemonId: ctx.deps.statusInstanceId,
                    });

                    return {
                        success: true,
                        meshId,
                        cliType,
                        workspace,
                        sessionId: launchSessionId,
                        mcpConfigWritten: true,
                        ...(expectedDirectoryKey ? { directoryKey: expectedDirectoryKey } : {}),
                        ...(bootstrapRequestId ? { bootstrapRequestId } : {}),
                        ...(mcpServerPathHealth.warning ? { mcpServerPathWarning: mcpServerPathHealth.warning } : {}),
                    };
                } catch (e: any) {
                    LOG.error('MeshCoordinator', `Failed: ${e.message}`);
                    return { success: false, error: e.message, ...(bootstrapLaunchAttempted ? { launchUnconfirmed: true } : {}) };
                }
};

function bootstrapCliFailureReceipt(result: { success?: boolean; code?: string; sessionId?: string; id?: string } | undefined) {
    return result?.success !== false || result.code === 'COMMAND_TIMEOUT' || result.sessionId || result.id
        ? { launchUnconfirmed: true }
        : {};
}

/** Self-recovery for a coordinator whose adhdev-mesh MCP never connects (design 2026-11-30 §3.6). */
function armCoordinatorMcpWatch(
    ctx: HighFamilyContext,
    subject: { meshId: string; sessionId: string; cliType: string; workspace?: string },
): void {
    if (!subject.cliType) return;
    watchCoordinatorMcpContact(subject, {
        now: () => Date.now(),
        isReady: () => coordinatorReadyProbe(ctx.deps.cliManager?.adapters, subject.sessionId)?.() === true
            && !!ctx.deps.cliManager?.adapters?.get(subject.sessionId),
        hasContactSince: (sessionId, sinceMs) => (getMcpSessionLastContactMs(sessionId) ?? 0) >= sinceMs,
        isStoppedOrGone: (sessionId) => !getCoordinatorForSession(sessionId) || isCoordinatorDraining(sessionId),
        restart: async (s) => {
            const out: any = await ctx.execute('restart_session', { cliType: s.cliType, targetSessionId: s.sessionId }, 'ipc', { inProcess: true });
            return out?.success === false ? { success: false, error: String(out.error || out.code || 'restart_failed') } : { success: true };
        },
        notifyOwner: (s, detail) => notifyCoordinatorMcpUnreachable(s, detail, (meshId, kind, scalars) => { meshRecord(meshId, kind, scalars as any, { local: true }); }),
    });
}

export const meshCoordinatorLaunchHandlers: Record<string, HighFamilyHandler> = {
    launch_mesh_coordinator: async (ctx, args) => {
        const meshId = typeof args?.meshId === 'string' ? args.meshId.trim() : '';
        try {
            return await withCoordinatorTransition(meshId, async () => {
                const refused = durableHandoffAdmissionFailure(meshId);
                if (refused) return refused;
                const launched: any = await launchCoordinator(ctx, args);
                if (launched?.success === true && typeof launched.sessionId === 'string' && launched.sessionId) {
                    armCoordinatorMcpWatch(ctx, { meshId, sessionId: launched.sessionId, cliType: String(launched.cliType || ''), workspace: launched.workspace });
                }
                return launched;
            });
        } catch (e) {
            return {
                success: false, code: 'coordinator_transition_busy', error: (e as Error).message,
                ...(args?.bootstrapApprovalsOff === true && readRouterCommandIngress(args)?.inProcess ? { launchUnconfirmed: true } : {}),
            };
        }
    },
};

export const meshCoordinatorLaunchSpecs = defineCommandSpecs('high', meshCoordinatorLaunchHandlers, {}, { meshSender: 'authenticated_peer' });
