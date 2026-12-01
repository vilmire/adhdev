/**
 * Mesh-mode dispatch registry.
 *
 * ★WHY THIS IS A TABLE AND NOT A SWITCH
 *
 * Publishing a mesh tool used to require edits in two unrelated places: the
 * `ALL_MESH_TOOLS` schema registry (what `ListTools` advertises) and a `switch`
 * in server.ts (what a `CallTool` actually runs). Nothing tied them together.
 * Adding a tool to the registry and forgetting the switch case produced a tool
 * that a coordinator can SEE and call, and that answers `Unknown tool: <name>`
 * at runtime — with no compile error and no failing test.
 *
 * Measured (2026-09-18) before this change: deleting the `mesh_record_note`
 * (now `mesh_note`) case from the switch left `tsc --noEmit` clean and all 786 mcp-server tests
 * green, while the tool stayed published. That is the silent-omission class
 * this table closes.
 *
 * The key type is `CanonicalMeshToolName` — the same dependency-free leaf list
 * (mesh-shared `mesh-tool-names.ts`) that the 6-6 consistency test already
 * pins `ALL_MESH_TOOLS`, the coordinator-prompt TOOLS table, and the barrel
 * doc comments to. Because this is a `Record<CanonicalMeshToolName, Handler>`
 * rather than a partial map, TypeScript enforces BOTH directions:
 *
 *   - a canonical tool with no handler  → TS2741 "Property 'x' is missing"
 *   - a handler for a non-canonical name → TS2353 "Object literal may only
 *     specify known properties"
 *
 * So the registry, the prompt, the docs and the executable dispatch now all
 * fail at compile time on the same list, instead of three of them agreeing
 * while the fourth silently drifts.
 *
 * ★Aliases are deliberately NOT in this table — see MESH_ALIAS_DISPATCH below.
 */
import { meshReattachSourceParent } from './mesh-tools-crud.js';
import { meshHostPairing } from './mesh-tools-host-pairing.js';
import { meshPolicy } from './mesh-tools-policy.js';
import { callDriverTool } from './driver-tools.js';
import {
    callCoordinatorArtifactList,
    callCoordinatorArtifactRead,
    callCoordinatorArtifactRegister,
} from './artifact-tools.js';
import type { CanonicalMeshToolName } from '@adhdev/daemon-core';

import type { MeshContext } from './mesh-tools.js';
import { meshLightLand, meshLightDiscard, meshLightContinueIntegration } from './mesh-tools-light.js';
import {
    meshStatus, meshRoutePreview, meshListNodes, meshSendTask, meshReadChat,
    meshEnqueueTask, meshEnqueueBatch, meshViewQueue, meshQueueCancel, meshTaskStageDecide, meshQueueRequeue, meshQueueRevise,
    meshReadDebug, meshReadTerminal, meshSendKeys,
    meshLaunchSession, meshGitStatus, meshReadNodeLogs, meshFastForwardNode, meshRestartDaemon,
    meshCheckpoint, meshApprove, meshAnswerQuestion, meshListPendingApprovals,
    meshCreateOrPlan, meshAddNode,
    meshCloneNode, meshRemoveNode, meshRetryNodeBootstrap, meshDirectCancel, meshRecoverNodeIdentity, meshCleanupWorktreeNodes, meshRefineNode,
    meshConfig, meshInitOrReinit, meshRefineBatch,
    meshCleanupSessionsOrPrune, meshTaskHistory, meshLedgerQuery,
    meshNote, meshReconcileLedger,
    meshMissionUpsert, meshMissionList, meshMissionGitEval, meshReviewInbox,
    meshReleaseUpsert, meshReleaseScope, meshReleaseList, meshReleaseRecordDeploy, meshReleaseChangelogDraft, meshFileTransfer,
    meshNodeSlots,
} from './mesh-tools.js';

/**
 * Every mesh tool reduces to the same call shape: take the mesh context and the
 * raw argument bag, return the text the MCP response carries. Tools that ignore
 * their arguments simply do not name the second parameter.
 */
type MeshToolHandler = (ctx: MeshContext, args: Record<string, any>) => Promise<string>;

/**
 * ★Exhaustive by construction. Do not widen this to `Partial<…>` or to
 * `Record<string, …>` — the whole point is that the compiler refuses an
 * incomplete table.
 */
export const MESH_TOOL_DISPATCH: Readonly<Record<CanonicalMeshToolName, MeshToolHandler>> = {
    driver_list: async (ctx, a) => (await callDriverTool(ctx.transport, 'driver_list', a)).text,
    driver_describe: async (ctx, a) => (await callDriverTool(ctx.transport, 'driver_describe', a)).text,
    artifact_list: (ctx, a) => callCoordinatorArtifactList(ctx, a as any),
    artifact_read: (ctx, a) => callCoordinatorArtifactRead(ctx, a as any),
    artifact_register: (ctx, a) => callCoordinatorArtifactRegister(ctx, a as any),
    mesh_status: (ctx, a) => meshStatus(ctx, a as any),
    mesh_route_preview: (ctx, a) => meshRoutePreview(ctx, a as any),
    mesh_list_nodes: (ctx) => meshListNodes(ctx),
    mesh_enqueue_task: (ctx, a) => meshEnqueueTask(ctx, a as any),
    mesh_enqueue_batch: (ctx, a) => meshEnqueueBatch(ctx, a as any),
    mesh_view_queue: (ctx, a) => meshViewQueue(ctx, a as any),
    mesh_queue_cancel: (ctx, a) => meshQueueCancel(ctx, a as any),
    mesh_task_stage_decide: (ctx, a) => meshTaskStageDecide(ctx, a as any),
    mesh_direct_cancel: (ctx, a) => meshDirectCancel(ctx, a as any),
    mesh_queue_revise: (ctx, a) => meshQueueRevise(ctx, a as any),
    mesh_recover_node_identity: (ctx, a) => meshRecoverNodeIdentity(ctx, a as any),
    mesh_light_land: (ctx, a) => meshLightLand(ctx, a as any),
    mesh_light_continue_integration: (ctx, a) => meshLightContinueIntegration(ctx, a as any),
    mesh_light_discard: (ctx, a) => meshLightDiscard(ctx, a as any),
    mesh_queue_requeue: (ctx, a) => meshQueueRequeue(ctx, a as any),
    mesh_send_task: (ctx, a) => meshSendTask(ctx, a as any),
    mesh_read_chat: (ctx, a) => meshReadChat(ctx, a as any),
    mesh_read_debug: (ctx, a) => meshReadDebug(ctx, a as any),
    mesh_read_terminal: (ctx, a) => meshReadTerminal(ctx, a as any),
    mesh_send_keys: (ctx, a) => meshSendKeys(ctx, a as any),
    mesh_launch_session: (ctx, a) => meshLaunchSession(ctx, a as any),
    mesh_git_status: (ctx, a) => meshGitStatus(ctx, a as any),
    mesh_read_node_logs: (ctx, a) => meshReadNodeLogs(ctx, a as any),
    mesh_fast_forward_node: (ctx, a) => meshFastForwardNode(ctx, a as any),
    mesh_restart_daemon: (ctx, a) => meshRestartDaemon(ctx, a as any),
    mesh_checkpoint: (ctx, a) => meshCheckpoint(ctx, a as any),
    mesh_approve: (ctx, a) => meshApprove(ctx, a as any),
    mesh_answer_question: (ctx, a) => meshAnswerQuestion(ctx, a as any),
    mesh_list_pending_approvals: (ctx, a) => meshListPendingApprovals(ctx, a as any),
    mesh_create: (ctx, a) => meshCreateOrPlan(ctx.transport, a, ctx.mesh.id),
    mesh_attach_remote: async (ctx, a) => JSON.stringify(await ctx.transport.command('attach_remote_project', { meshId: ctx.mesh.id, targetDaemonId: a.targetDaemonId })),
    mesh_host_pairing: (ctx, a) => meshHostPairing(ctx, a),
    mesh_add_node: (ctx, a) => meshAddNode(ctx.transport, { ...a, inline_mesh: ctx.mesh } as any, ctx.mesh.id),
    mesh_reattach_source_parent: (ctx, a) => meshReattachSourceParent(ctx.transport, a as any, ctx.mesh.id),
    mesh_clone_node: (ctx, a) => meshCloneNode(ctx, a as any),
    mesh_remove_node: (ctx, a) => meshRemoveNode(ctx, a as any),
    mesh_retry_node_bootstrap: (ctx, a) => meshRetryNodeBootstrap(ctx, a as any),
    mesh_cleanup_worktree_nodes: (ctx, a) => meshCleanupWorktreeNodes(ctx, a as any),
    mesh_refine_node: (ctx, a) => meshRefineNode(ctx, a as any),
    mesh_refine_batch: (ctx, a) => meshRefineBatch(ctx, a as any),
    mesh_config: (ctx, a) => meshConfig(ctx, a),
    mesh_init: (ctx, a) => meshInitOrReinit(ctx, a),
    mesh_cleanup_sessions: (ctx, a) => meshCleanupSessionsOrPrune(ctx, a),
    mesh_task_history: (ctx, a) => meshTaskHistory(ctx, a as any),
    // Deprecated alias (one release): forwards to mesh_task_history — see meshLedgerQuery.
    mesh_ledger_query: (ctx, a) => meshLedgerQuery(ctx, a as any),
    mesh_note: (ctx, a) => meshNote(ctx, a),
    mesh_reconcile_ledger: (ctx, a) => meshReconcileLedger(ctx, a as any),
    mesh_mission_upsert: (ctx, a) => meshMissionUpsert(ctx, a as any),
    mesh_mission_list: (ctx, a) => meshMissionList(ctx, a as any),
    mesh_mission_git_eval: (ctx, a) => meshMissionGitEval(ctx, a as any),
    mesh_release_upsert: (ctx, a) => meshReleaseUpsert(ctx, a as any),
    mesh_release_scope: (ctx, a) => meshReleaseScope(ctx, a as any),
    mesh_release_list: (ctx, a) => meshReleaseList(ctx, a as any),
    mesh_release_record_deploy: (ctx, a) => meshReleaseRecordDeploy(ctx, a as any),
    mesh_release_changelog_draft: (ctx, a) => meshReleaseChangelogDraft(ctx, a as any),
    mesh_file_transfer: (ctx, a) => meshFileTransfer(ctx, a),
    mesh_review_inbox: (ctx, a) => meshReviewInbox(ctx, a as any),
    mesh_node_slots: (ctx, a) => meshNodeSlots(ctx, a),
    mesh_policy: (ctx, a) => meshPolicy(ctx, a),
};

/**
 * Hidden aliases (Part 8-4 and its change-impact symmetric) plus the flag-gated
 * `mesh_notify_worker`.
 *
 * ★These are kept OUT of MESH_TOOL_DISPATCH on purpose, and the separation is
 * load-bearing rather than stylistic: they are exactly the names that are
 * dispatchable but NOT published in `ALL_MESH_TOOLS`. Folding them into the
 * canonical table would require the table's key type to be wider than
 * `CanonicalMeshToolName`, which is the one property that makes the table
 * self-checking. Keeping them separate lets the canonical table stay exact
 * while these stay callable.
 *
 * Aliases forward to the merged mesh_config handler with `kind` + `mode`
 * injected, so a pre-consolidation caller keeps working. `mesh_notify_worker` is
 * not an alias — it is handled in server.ts because its behaviour depends on a
 * runtime flag read, not on a fixed argument rewrite.
 *
 * ★The names retired by the 2026-09-26 consolidation (mesh-shared
 * RETIRED_MESH_TOOLS) are deliberately NOT here: they answer with an error that
 * names the replacement (validate-tool-args.ts), never a silent forward.
 */
export const MESH_ALIAS_DISPATCH: Readonly<Record<string, MeshToolHandler>> = {
    mesh_refine_config_schema: (ctx, a) => meshConfig(ctx, { ...a, kind: 'refine', mode: 'schema' }),
    mesh_validate_refine_config: (ctx, a) => meshConfig(ctx, { ...a, kind: 'refine', mode: 'validate' }),
    mesh_suggest_refine_config: (ctx, a) => meshConfig(ctx, { ...a, kind: 'refine', mode: 'suggest' }),
    mesh_change_impact_config_schema: (ctx, a) => meshConfig(ctx, { ...a, kind: 'change_impact', mode: 'schema' }),
    mesh_validate_change_impact_config: (ctx, a) => meshConfig(ctx, { ...a, kind: 'change_impact', mode: 'validate' }),
    mesh_suggest_change_impact_config: (ctx, a) => meshConfig(ctx, { ...a, kind: 'change_impact', mode: 'suggest' }),
};

/** Resolve a CallTool name to its handler, or undefined for an unknown tool. */
export function resolveMeshToolHandler(name: string): MeshToolHandler | undefined {
    return (MESH_TOOL_DISPATCH as Record<string, MeshToolHandler>)[name] ?? MESH_ALIAS_DISPATCH[name];
}
