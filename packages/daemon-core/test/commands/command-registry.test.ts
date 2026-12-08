/**
 * Command registry — the migration from nine name tables + four dispatch maps
 * to spec attributes must be lossless.
 *
 * The LEGACY_* constants below are the pre-registry tables copied verbatim
 * (router.ts CHAT_COMMANDS / MESH_FORWARDABLE_SESSION_COMMANDS,
 * command-invalidations.ts, cloud adhdev-daemon.ts MANDATORY_UPDATE_BLOCKED_COMMANDS
 * + shouldFastFlushLaunchStatus, standalone index.ts SESSION_TARGET_COMMANDS,
 * handler.ts sessionScopedCommands / cdpCommands / read-or-debug fallback /
 * dispatch switch, git-commands.ts GIT_COMMAND_NAMES, and the three family
 * registries). Each test derives the same table from the registry and diffs
 * it against the golden, so no command lost or gained a behaviour.
 */
import { describe, expect, it } from 'vitest';
import {
    COMMAND_PREFIX_DEFAULTS,
    CommandRegistry,
    defineCommandSpecs,
    normalizeCommandSource,
    type CommandSpec,
} from '../../src/commands/command-registry.js';
import { getDaemonCommandRegistry } from '../../src/commands/router.js';

// ─── Legacy tables (verbatim) ──────────────────────────────────────────────

const LEGACY_CHAT_COMMANDS = [
    'send_chat', 'new_chat', 'switch_chat', 'set_mode',
    'change_model',
];

const LEGACY_MESH_FORWARDABLE_SESSION_COMMANDS = [
    'invoke_provider_script',
    'resolve_action',
    'cancel_queued_chat',
    'outgoing_receipts',
    'set_mode',
    'change_model',
    'set_conversation_prefs',
    'agent_command',
    'read_terminal',
    'send_keys',
    'interactive_prompt_response',
];

const LEGACY_MANDATORY_UPDATE_BLOCKED_COMMANDS = [
    'launch_ide',
    'launch_cli',
    'restart_ide',
    'restart_session',
    'session_host_restart_session',
];

const LEGACY_SESSION_TARGET_COMMANDS = [
    'send_chat',
    'cancel_queued_chat',
    'outgoing_receipts',
    'read_chat',
    'expand_tool_block',
    'get_chat_debug_bundle',
    'chat_history',
    'resolve_action',
    'set_cli_view_mode',
    'stop_cli',
    'restart_session',
    'agent_command',
    // Artifact viewer: the router accepts sessionId as the target alias for all artifact commands.
    'artifact_fetch', 'artifact_fetch_origin', 'artifact_index_forwarded', 'artifact_list', 'artifact_read', 'artifact_register',
    'session_artifact_fetch', 'session_artifact_list', 'session_artifact_register',
];

const LEGACY_SESSION_SCOPED_COMMANDS = [
    'read_chat',
    'get_chat_debug_bundle',
    'expand_tool_block',
    'send_chat',
    'cancel_queued_chat',
    'outgoing_receipts',
    'list_chats',
    'new_chat',
    'switch_chat',
    'set_mode',
    'change_model',
    'resolve_action',
    'select_session',
    'open_panel',
    'pty_input',
    'pty_resize',
    'invoke_provider_script',
];

const LEGACY_CDP_COMMANDS = ['send_chat', 'read_chat', 'list_chats', 'new_chat', 'switch_chat', 'set_mode', 'change_model', 'resolve_action'];

/** handler.ts `isReadOrDebugCmd` — the inactive-history fallback. */
const LEGACY_INACTIVE_HISTORY_COMMANDS = ['read_chat', 'get_chat_debug_bundle'];

function legacyShouldFastFlushLaunchStatus(commandType: string, result: { success?: unknown } | null | undefined): boolean {
    if (!result || result.success !== true) return false;
    return commandType === 'launch_cli'
        || commandType === 'launch_ide'
        || commandType === 'interactive_prompt_response';
}

const LEGACY_GIT_COMMAND_NAMES = [
    'git_status',
    'git_diff_summary',
    'git_diff_file',
    'git_snapshot_create',
    'git_snapshot_compare',
    'git_log',
    'git_checkpoint',
    'git_stash_push',
    'git_stash_pop',
    'git_checkout_files',
    'git_remote_url',
    'git_push',
];

function legacyCommandMayAffectMeshGraphStatus(command: string): boolean {
    return command.startsWith('mesh_')
        || command === 'add_mesh_node'
        || command === 'update_mesh_node'
        || command === 'remove_mesh_node'
        || command === 'clone_mesh_node'
        || command === 'trigger_mesh_queue'
        || command === 'get_mesh_queue'
        || command === 'launch_cli'
        || command === 'stop_cli'
        || command === 'restart_session';
}

// `get_status_metadata` was in the legacy table; it is a read and intentionally no
// longer invalidates daemon.metadata (wiring-unification B4, ipc-load-audit row 8).
const LEGACY_DAEMON_METADATA_COMMANDS: ReadonlySet<string> = new Set([
    'cleanup_mesh_sessions',
    'set_conversation_prefs',
    'invoke_provider_script',
    'set_user_name',
    'set_machine_nickname',
    // Machine quota reserve edits change the node-facts reserve the dashboard shows.
    'quota_reserve_set',
    // Explicit launch-default writes change the daemon metadata capability.
    'launch_defaults_set',
    'assistant_launch_defaults_set',
    // Source-parent repair updates mesh metadata; added after the legacy migration.
    'reattach_mesh_source_parent',
    'recover_mesh_node_identity',
]);

// Formerly invalidated the retired `session.modal` topic; since its removal
// (2026-09-29) the session row in daemon.metadata carries status + modal, so
// the two commands that move them flush that lane instead (read_chat moves
// neither and invalidates nothing).
const SESSION_ROW_COMMANDS: ReadonlySet<string> = new Set([
    'resolve_action',
    'send_chat',
]);

function legacyCommandInvalidations(command: string): ReadonlySet<string> {
    if (typeof command !== 'string' || !command) return new Set();
    const topics = new Set<string>();
    if (
        LEGACY_DAEMON_METADATA_COMMANDS.has(command)
        || command.startsWith('workspace_')
        || command.startsWith('session_host_')
        || legacyCommandMayAffectMeshGraphStatus(command)
        || SESSION_ROW_COMMANDS.has(command)
    ) {
        topics.add('daemon.metadata');
    }
    if (command.startsWith('session_host_')) topics.add('session_host.diagnostics');
    if (command.startsWith('git_')) topics.add('workspace.git');
    return topics;
}

/** handler.ts dispatch switch cases. */
const LEGACY_HANDLER_COMMANDS = [
    'read_chat', 'expand_tool_block', 'get_chat_debug_bundle', 'chat_history', 'outgoing_receipts', 'send_chat', 'cancel_queued_chat',
    'list_chats', 'new_chat', 'switch_chat', 'set_mode', 'change_model', 'resolve_action',
    'cdp_eval', 'cdp_screenshot', 'screenshot', 'cdp_command_exec', 'cdp_batch', 'cdp_remote_action',
    'cdp_discover_agents', 'cdp_dom_dump', 'cdp_dom_query', 'cdp_dom_debug', 'file_read', 'file_write', 'file_list',
    'file_list_browse', 'workspace_list', 'workspace_add', 'workspace_remove', 'workspace_set_label',
    'registry_catalog', 'workspace_set_default', 'refresh_scripts', 'list_provider_availability',
    'install_provider_manifest', 'uninstall_provider_manifest', 'check_provider_updates',
    'activate_provider_updates', 'rollback_provider_update', 'list_installed_providers', 'add_provider_source',
    'remove_provider_source', 'list_provider_sources', 'set_active_provider_source', 'select_session', 'open_panel',
    'pty_input', 'pty_resize', 'read_terminal', 'send_keys', 'get_provider_settings', 'set_provider_setting',
    'get_provider_source_config', 'set_provider_source_config', 'get_ide_extensions', 'set_ide_extension',
    'invoke_provider_script', 
    'provider_clone',
];

/** low-family/index.ts lowFamilyRegistry keys. */
const LEGACY_LOW_FAMILY_COMMANDS = [
    'session_host_get_diagnostics', 'session_host_list_sessions', 'session_host_stop_session',
    'session_host_resume_session', 'session_host_restart_session', 'session_host_send_signal',
    'session_host_force_detach_client', 'session_host_prune_duplicate_sessions', 'session_host_acquire_write',
    'session_host_release_write', 'get_spec_debug', 'get_spec_source', 'write_spec_source', 'validate_spec',
    'eval_condition_preview', 'resolve_section_preview', 'get_mesh_refine_config_schema',
    'validate_mesh_refine_config', 'suggest_mesh_refine_config', 'get_mesh_change_impact_config_schema',
    'validate_mesh_change_impact_config', 'suggest_mesh_change_impact_config', 'get_logs', 'get_debug_trace',
    'set_user_name', 'get_status_metadata', 'refresh_provider_quota', 'get_machine_runtime_stats',
    'get_session_info', 'coordinator_prompt_preview',
    'mark_session_seen', 'delete_notification', 'mark_notification_unread', 'daemon_upgrade', 'daemon_restart',
    'set_machine_nickname', 'get_quota_account_label', 'set_quota_account_label', 'get_quota_provider_enabled',
    'set_quota_provider_enabled', 'quota_reserve_get', 'quota_reserve_set', 'get_mesh_ledger', 'get_mesh_ledger_slice', 'list_mesh_notes',
    'record_mesh_note', 'forget_mesh_note', 'get_mesh_node_logs', 'get_daemon_cpu_profile',
    // NOT a legacy-table migration: remote writer ownership attestation (2026-11-05).
    'mesh_attest_node_ownership', 'mesh_attest_remote_ownership',
    'worker_bridge_prepare', 'worker_bridge_capabilities', 'worker_bridge_delivery', 'worker_bridge_control', 'worker_bridge_status', 'worker_bridge_verify',
    'worker_resolve_task', 'worker_report_completion',
    // NOT a legacy-table migration: F7 (2026-09-25) — a remote worker daemon
    // relays a worker report to the attempt's owner daemon (mesh source only).
    'worker_report_forwarded',
    'worker_report_refusal_forwarded',
    'worker_progress_update',
    // NOT a legacy-table migration: F7 progress axis (2026-09-25) — the same
    // relay for a remote worker's progress note (mesh source only).
    'worker_progress_forwarded',
    'deposit_worker_mailbox',
    'worker_drain_mailbox', 'worker_peer_context_pull', 'ensure_transcript_subscription',
    'read_transcript_replica',
    // NOT a legacy-table migration: the keyed chat transcript's resync path
    // (design 2026-09-28 §5.2) — a reader asks the owner for one base frame.
    'request_transcript_base',
    // NOT a legacy-table migration: `get_runtime_snapshot` and `get_command_history`
    // never lived in daemon-core's low-family tables — they were a cloud-only P2P
    // special case in packages/daemon-cloud/src/cloud-command-transports.ts
    // (handleP2POnlyCommand), never routed through this registry at all. Moved onto
    // the shared registry (wiring-unification B residue cleanup, deliverable 7) so
    // standalone gains them too; `sources: ['p2p']` on both specs preserves the
    // original "sensitive, never relayed by the server" property. Listed here
    // (rather than skipped) so this test's exhaustive low-family enumeration below
    // stays accurate, with this comment as the deliberate-change record.
    'get_runtime_snapshot', 'get_command_history',
    // NOT a legacy-table migration either: the turn-ledger IPC surface
    // (wiring-unification C2 / C-W6, commands/low-family/turn-ledger-ipc.ts) —
    // the MCP server's only path to the turn ledger, mesh records, the topic
    // index and missions now that it may not open mesh-runtime.db itself
    // (check:boundaries C8). IPC-only: pinned by the `sources` test below.
    'turn_observe', 'mesh_record', 'turn_cancel', 'mesh_direct_cancel', 'operator_status', 'turn_query',
    'mesh_index_query', 'mission_upsert', 'mission_query', 'note_upsert', 'note_forget',
    // C-W9b / C-W9a: the store commands (mesh-store-ipc.ts) — records, queue
    // composites, missions list, active work, recovery hints. IPC-only too.
    'tool_call_record', 'ledger_query', 'mission_list_query', 'record_local', 'queue_query',
    'queue_enqueue', 'queue_enqueue_batch', 'queue_cancel', 'queue_requeue', 'queue_revise', 'direct_dispatch_record',
    'active_work_query', 'recovery_context_query', 'light_land', 'light_discard', 'light_continue_integration',
    // C-W9c: the stats/prune commands (mesh-stats-ipc.ts) — the last
    // mcp-server in-process daemon-core paths: task/mission stats, one prune
    // audit, orphaned-pin notify. IPC-only too.
    'task_stats_query', 'prune_stale_direct', 'orphaned_pin_notify',
    // NOT a legacy-table migration: the host side of mission reads forwarded by a non-host daemon
    // (low-family/mission-read-forward.ts, 2026-11-07). Mesh-only, meshSender 'any_member_mesh', reads only —
    // the IPC mission commands above stay local-only.
    'mission_read_relay',
    // NOT a legacy-table migration: the cooperative-maintenance actor/collection
    // surface (low-family/cooperative-maintenance.ts, rc13 cooperative old-entry
    // drain, 2026-10-14). The actor/observe/status routes are IPC + mesh with
    // meshSender 'authenticated_peer'; the two mcp_* routes are IPC + standalone.
    'cooperative_maintenance_actor_control', 'cooperative_maintenance_actor_drain',
    'cooperative_maintenance_mcp_poll', 'cooperative_maintenance_mcp_reply',
    'cooperative_maintenance_actor_observe', 'cooperative_maintenance_observe',
    'cooperative_maintenance_status',
    // Project file transfer (low-family/project-transfer.ts, 2026-10-28): 9 owner
    // commands (sources p2p + standalone) + `project_transfer_peer` (mesh,
    // meshSender 'authenticated_peer'); pinned by the sources test below.
    'project_transfer_capabilities', 'project_transfer_browse', 'project_transfer_create',
    'project_transfer_approve', 'project_transfer_revoke_approval', 'project_transfer_cancel',
    'project_transfer_list', 'project_transfer_status', 'project_transfer_set_relay', 'project_transfer_peer',
    'project_transfer_set_agent_auto_approve', 'project_transfer_revert', 'project_transfer_agent',
    // Intentional hold commands and their compatibility aliases.
    'maintenance_new_work_hold_set',
    'maintenance_new_work_hold_extend',
    'maintenance_new_work_hold_release',
    'maintenance_new_work_hold_status',
    'maintenance_new_work_hold',
    'new_work_hold_set',
    'new_work_hold_extend',
    'new_work_hold_release',
    'new_work_hold_status',
    'new_work_hold',
];

/** The turn-ledger IPC commands: reachable ONLY over the local IPC source. */
const TURN_LEDGER_IPC_COMMANDS = [
    'turn_observe', 'mesh_record', 'turn_cancel', 'mesh_direct_cancel', 'operator_status', 'turn_query',
    'mesh_index_query', 'mission_upsert', 'mission_query', 'note_upsert', 'note_forget',
    // C-W9b / C-W9a: the store commands (mesh-store-ipc.ts) — records, queue
    // composites, missions list, active work, recovery hints. IPC-only too.
    'tool_call_record', 'ledger_query', 'mission_list_query', 'record_local', 'queue_query',
    'queue_enqueue', 'queue_enqueue_batch', 'queue_cancel', 'queue_requeue', 'queue_revise', 'direct_dispatch_record',
    'active_work_query', 'recovery_context_query', 'light_land', 'light_discard', 'light_continue_integration',
    // C-W9c: the stats/prune commands (mesh-stats-ipc.ts).
    'task_stats_query', 'prune_stale_direct', 'orphaned_pin_notify',
];

/** med-family/index.ts medFamilyRegistry keys. */
const LEGACY_MED_FAMILY_COMMANDS = [
    'launch_cli', 'stop_cli', 'set_cli_view_mode', 'record_provider_pty', 'set_conversation_prefs',
    'agent_command', 'list_saved_sessions', 'restart_session', 'stop_ide', 'restart_ide', 'launch_ide',
    'detect_provider', 'detect_ides', 'list_meshes', 'get_mesh', 'create_mesh', 'set_mesh_host', 'update_mesh', 'mesh_policy',
    'export_mesh_json_config', 'write_mesh_json_config', 'read_mesh_json_config', 'set_mesh_provider_defaults',
    'delete_mesh',
    'difficulty_brains_get', 'difficulty_brains_set', 'mesh_quota_routing_get', 'mesh_quota_routing_set',
    'add_mesh_node', 'update_mesh_node', 'cleanup_mesh_sessions', 'remove_mesh_node', 'clone_mesh_node',
    'retry_mesh_node_bootstrap', 'get_mesh_host_pairing', 'get_mesh_host_grant_key', 'configure_mesh_host_pairing',
    // Explicit repairs; added after the legacy migration.
    'reattach_mesh_source_parent', 'recover_mesh_node_identity', 'stage_recover_mesh_review', 'pin_mesh_host_key',
    'create_mesh_host_pairing_token', 'apply_mesh_host_join', 'join_mesh_host_pairing', 'revoke_mesh_peer', 'get_mesh_queue',
    'cancel_mesh_queue_task', 'requeue_mesh_queue_task', 'trigger_mesh_queue', 'stage_decide_mesh_task', 'mesh_init',
    'plan_mesh_refine_node', 'fast_forward_mesh_node', 'refine_mesh_node', 'refine_mesh_node_approved_runtime', 'batch_refine_mesh_nodes',
    'restart_daemon_node', 'plan_mesh_onboarding', 'cleanup_worktree_nodes', 'remove_orphan_host_record', 'mesh_route_preview',
    'mesh_task_output',
    'driver_describe', 'driver_invoke', 'driver_list', 'driver_set_enabled', 'driver_grants_get', 'driver_grants_set',
    // + owner-side verify-only identity relay for a member's driver call (mesh source only, 2026-11-08).
    'driver_worker_identity_forwarded',
    // Driver authoring (2026-10-29): worker scaffold/validate/export/install + owner import.
    'driver_scaffold', 'driver_validate', 'driver_export', 'driver_install', 'driver_import',
    // Artifact viewer additions use med-family contexts; not part of the legacy migration.
    'artifact_fetch', 'artifact_fetch_origin', 'artifact_index_forwarded', 'artifact_list', 'artifact_read', 'artifact_register',
    'session_artifact_fetch', 'session_artifact_list', 'session_artifact_register',
    // Mission git refs (design 2026-11-01-mission-git-refs): read-only containment projection + member-node probe.
    'mesh_mission_git_eval', 'mesh_ref_containment_probe', 'mesh_mission_artifact_list',
];

/** high-family/index.ts highFamilyRegistry keys. */
const LEGACY_HIGH_FAMILY_COMMANDS = [
    'mesh_forward_event', 'get_pending_mesh_events', 'interactive_prompt_response', 'launch_mesh_coordinator',
    'mesh_status', 'get_mesh_review_inbox',
    // Coordinator-held node state (high-family/mesh-node-state.ts): the member
    // push ingest and the coordinator-routed node git log. Fresh additions, not
    // a legacy-table migration. mesh_node_state_nudge: the coordinator's
    // explicit-refresh "push now" request to a subscribed member.
    'mesh_node_git_report', 'mesh_node_git_log', 'mesh_node_state_nudge', 'mesh_member_worktree_nodes', 'mesh_adopt_member_worktree',
    // Tool answers composed by the coordinator (high-family/mesh-status-view.ts):
    // the MCP mesh_status tool's ONE call, the direct-dispatch route decision,
    // and the same decision for every node a tool reasons over (mesh_node_route).
    'mesh_status_view', 'mesh_dispatch_route', 'mesh_node_route', 'mesh_resolve_launch_provider',
    // Assistant store verbs (high-family/assistant-store.ts, design
    // 2026-10-07-assistant-layer.md §4.4). Fresh additions; sources pinned by
    // assistant-store-sources.test.ts.
    'assistant_memory', 'assistant_memory_search', 'assistant_skill_view', 'assistant_skill_manage', 'assistant_project_note',
    'assistant_staged_resolve', 'assistant_store_admin', 'assistant_memory_limits', 'assistant_memory_digest', 'assistant_memory_undo', 'assistant_skills_list', 'assistant_import_skills', 'assistant_threads', 'assistant_thread_close',
    // Explicit daemon-owned launch defaults; fresh additions, not legacy migration.
    'launch_defaults_get', 'launch_defaults_set', 'assistant_launch_defaults', 'assistant_launch_defaults_set',
    // Assistant project verbs (high-family/assistant.ts, same design §4.2–§4.4).
    'assistant_projects', 'assistant_project_status', 'assistant_project_send',
    'assistant_project_read', 'assistant_project_add', 'assistant_project_bootstrap', 'assistant_discover_repos',
    'assistant_artifact_list', 'assistant_artifact_read',
    // GitHub issues/PRs/CI through this machine's gh login (high-family/assistant-github.ts).
    'assistant_github_status',
    // Fresh read-only checkout health per machine (high-family/assistant-workspace.ts).
    'assistant_workspace_check',
    // Owner-decision inbox verbs (high-family/assistant-decisions.ts, structured missions §6.3).
    'assistant_decision_answer', 'assistant_decision_request', 'assistant_session_control', 'assistant_file_transfer', 'assistant_project_move_host', 'assistant_quota_failover', 'assistant_switch_provider',
    // Standing approval policy (high-family/approval-policy.ts, design 2026-11-29): owner get/set + the assistant `approval_policy` verb.
    'approval_policy_get', 'approval_policy_set', 'assistant_approval_policy',
    // Scheduled jobs (high-family/schedules.ts, design 2026-11-29): owner commands + the assistant `schedule` tool verb.
    'assistant_schedule', 'assistant_staged', 'assistant_remote_assistant', 'schedules_list', 'schedules_upsert', 'schedules_delete', 'schedules_restore_defaults', 'owner_timezone_report',
    'mesh_host_handoff', 'mesh_host_handoff_ack', 'mesh_host_handoff_activate', 'mesh_host_handoff_capability', 'mesh_host_handoff_certificate', 'mesh_host_handoff_member_probe',
    'mesh_host_handoff_chunk', 'mesh_host_handoff_discard', 'mesh_host_handoff_status', 'mesh_host_handoff_prepare_target',
    // Authenticated remote project attach (high-family/remote-project-attach.ts): the
    // owner entry (assistant verb + mesh tool command), the owner settings verb, and the four server-api steps.
    'assistant_project_attach_remote', 'attach_remote_project', 'remote_project_attach_settings',
    'remote_project_prepare', 'remote_project_checkout', 'remote_project_register', 'remote_project_accept',
    // Assistant session verbs (high-family/assistant-launch.ts, same design §4.4–§4.5).
    'launch_assistant', 'assistant_pending_relays',
    // Host side of a remote-hosted assistant project (high-family/assistant-remote.ts,
    // owner decision 2026-10-08); mesh-only + roster, pinned by assistant-remote-verb.test.ts.
    'assistant_remote_project',
    'assistant_remote_project_catalog', 'assistant_remote_project_access', 'assistant_remote_follow',
    // Remote assistant (external agent) channel (high-family/assistant-external-agent.ts, design 2026-11-29): pinned by assistant-external-agent.test.ts.
    'assistant_remote_tools', 'assistant_remote_call', 'assistant_remote_policy_get', 'assistant_remote_policy_set',
    // Integrated assistant execution, environment and project-watch verbs.
    'assistant_action', 'assistant_environment', 'assistant_execution_settings',
    'assistant_execution_state', 'assistant_project_watch',
    // Owner-decision inbox (high-family/mission-decisions.ts, structured-missions design §6).
    'mission_decision_answer', 'mission_decision_push_relay_answer', 'mission_decisions_list', 'mission_live_check_resolve',
    // Release objects (design 2026-11-01-release-objects): coordinator/owner/assistant only, never a worker.
    'release_upsert', 'release_scope', 'release_list', 'release_record_deploy', 'release_changelog_draft',
    // Owner-approved Apple Watch companion ingress (high-family/watch-companion.ts).
    'watch_companion',
];

// ─── Helpers ───────────────────────────────────────────────────────────────

function sorted(values: Iterable<string>): string[] {
    return [...new Set(values)].sort();
}

function namesWhere(predicate: (spec: CommandSpec) => boolean): string[] {
    return sorted(getDaemonCommandRegistry().list().filter(predicate).map((spec) => spec.name));
}

const noop = async () => ({ success: true });

// ─── Tests ─────────────────────────────────────────────────────────────────

describe('CommandRegistry.build', () => {
    it('throws on a duplicate command name, naming both families', () => {
        const specs: CommandSpec[] = [
            { name: 'dup_cmd', family: 'low', run: noop },
            { name: 'other_cmd', family: 'med', run: noop },
            { name: 'dup_cmd', family: 'handler', run: noop },
        ];
        expect(() => CommandRegistry.build(specs, [])).toThrow("duplicate command 'dup_cmd' (low vs handler)");
    });

    it('builds when names are unique and resolves get/list', () => {
        const registry = CommandRegistry.build([
            { name: 'a_cmd', family: 'low', run: noop },
            { name: 'b_cmd', family: 'med', run: noop },
        ], []);
        expect(registry.get('a_cmd')?.family).toBe('low');
        expect(registry.get('missing')).toBeUndefined();
        expect(registry.list().map((spec) => spec.name)).toEqual(['a_cmd', 'b_cmd']);
    });

    it('merges prefix defaults into a spec and applies them to unregistered names', () => {
        const registry = CommandRegistry.build([
            { name: 'git_thing', family: 'git', run: noop, invalidates: ['daemon.metadata'] },
        ], COMMAND_PREFIX_DEFAULTS);
        expect(sorted(registry.get('git_thing')!.invalidates!)).toEqual(['daemon.metadata', 'workspace.git']);
        expect(sorted(registry.invalidationsFor('workspace_unknown'))).toEqual(['daemon.metadata']);
        expect(registry.invalidationsFor('plain_unknown').size).toBe(0);
    });

    it('defineCommandSpecs rejects attributes for a name the handler table does not define', () => {
        expect(() => defineCommandSpecs('low', { real_cmd: noop }, { typo_cmd: { postChat: true } }))
            .toThrow("command attributes declared for 'typo_cmd' but no low handler defines it");
    });

    it('the daemon registry builds (no duplicate command across families)', () => {
        expect(() => getDaemonCommandRegistry()).not.toThrow();
    });
});

describe('daemon command registry — golden diff against the legacy tables', () => {
    it('dispatch families: exactly the legacy family maps, handler switch and git allow-list', () => {
        expect(namesWhere((s) => s.family === 'low')).toEqual(sorted(LEGACY_LOW_FAMILY_COMMANDS));
        expect(namesWhere((s) => s.family === 'med')).toEqual(sorted(LEGACY_MED_FAMILY_COMMANDS));
        expect(namesWhere((s) => s.family === 'high')).toEqual(sorted(LEGACY_HIGH_FAMILY_COMMANDS));
        expect(namesWhere((s) => s.family === 'handler')).toEqual(sorted(LEGACY_HANDLER_COMMANDS));
        expect(namesWhere((s) => s.family === 'git')).toEqual(sorted(LEGACY_GIT_COMMAND_NAMES));
        expect(getDaemonCommandRegistry().list()).toHaveLength(
            LEGACY_LOW_FAMILY_COMMANDS.length + LEGACY_MED_FAMILY_COMMANDS.length + LEGACY_HIGH_FAMILY_COMMANDS.length
            + LEGACY_HANDLER_COMMANDS.length + LEGACY_GIT_COMMAND_NAMES.length,
        );
    });

    it('CHAT_COMMANDS == postChat', () => {
        expect(namesWhere((s) => s.postChat === true)).toEqual(sorted(LEGACY_CHAT_COMMANDS));
    });

    it('MESH_FORWARDABLE_SESSION_COMMANDS == forwardToOwner', () => {
        expect(namesWhere((s) => s.forwardToOwner === true)).toEqual(sorted(LEGACY_MESH_FORWARDABLE_SESSION_COMMANDS));
    });

    it('MANDATORY_UPDATE_BLOCKED_COMMANDS == blockedDuringMandatoryUpdate', () => {
        expect(namesWhere((s) => s.blockedDuringMandatoryUpdate === true)).toEqual(sorted(LEGACY_MANDATORY_UPDATE_BLOCKED_COMMANDS));
    });

    it('SESSION_TARGET_COMMANDS == session.aliasSessionId', () => {
        expect(namesWhere((s) => s.session?.aliasSessionId === true)).toEqual(sorted(LEGACY_SESSION_TARGET_COMMANDS));
    });

    it('sessionScopedCommands == session.scope required; cdpCommands == session.requireRoute', () => {
        expect(namesWhere((s) => s.session?.scope === 'required')).toEqual(sorted(LEGACY_SESSION_SCOPED_COMMANDS));
        expect(namesWhere((s) => s.session?.requireRoute === true)).toEqual(sorted(LEGACY_CDP_COMMANDS));
        expect(namesWhere((s) => s.session?.allowInactiveHistory === true)).toEqual(sorted(LEGACY_INACTIVE_HISTORY_COMMANDS));
    });

    it('shouldFastFlushLaunchStatus == fastFlush (the host still requires success)', () => {
        const allNames = getDaemonCommandRegistry().list().map((s) => s.name);
        expect(namesWhere((s) => s.fastFlush === true))
            .toEqual(sorted(allNames.filter((name) => legacyShouldFastFlushLaunchStatus(name, { success: true }))));
    });

    it('commandInvalidations + commandMayAffectMeshGraphStatus == invalidationsFor, for every registered name', () => {
        const registry = getDaemonCommandRegistry();
        const mismatches: string[] = [];
        for (const spec of registry.list()) {
            const expected = sorted(legacyCommandInvalidations(spec.name));
            const actual = sorted(registry.invalidationsFor(spec.name));
            if (JSON.stringify(expected) !== JSON.stringify(actual)) {
                mismatches.push(`${spec.name}: legacy=${expected.join('|')} registry=${actual.join('|')}`);
            }
        }
        expect(mismatches).toEqual([]);
    });

    it('invalidationsFor matches the legacy table for unregistered names too (prefix rules)', () => {
        const registry = getDaemonCommandRegistry();
        for (const name of [
            'workspace_future', 'session_host_future', 'git_future', 'mesh_future', 'meshless_thing',
            'get_command_history', 'get_runtime_snapshot', 'totally_unknown', '',
        ]) {
            expect(sorted(registry.invalidationsFor(name)), name || '(empty)').toEqual(sorted(legacyCommandInvalidations(name)));
        }
    });
});

describe('outgoing_receipts command contract', () => {
    it('is read-only session-owner receipt replay — not postChat, not requireRoute, not inactive-history', () => {
        const spec = getDaemonCommandRegistry().get('outgoing_receipts');
        expect(spec).toMatchObject({
            family: 'handler',
            forwardToOwner: true,
            meshSender: 'session_coordinator',
            session: { scope: 'required', aliasSessionId: true },
        });
        expect(spec?.postChat).not.toBe(true);
        expect(spec?.session?.requireRoute).not.toBe(true);
        expect(spec?.session?.allowInactiveHistory).not.toBe(true);
        expect(spec?.invalidates ?? []).toEqual([]);
        // Must not silently join mutation/chat-affecting tables.
        expect(namesWhere((s) => s.postChat === true)).not.toContain('outgoing_receipts');
        expect(namesWhere((s) => s.session?.requireRoute === true)).not.toContain('outgoing_receipts');
    });
});

describe('turn-ledger IPC commands (C-W6)', () => {
    it('are low-family specs restricted to the ipc source — never ws / p2p / mesh / api', () => {
        for (const name of TURN_LEDGER_IPC_COMMANDS) {
            const spec = getDaemonCommandRegistry().get(name);
            expect(spec?.family, name).toBe('low');
            expect(spec?.sources, name).toEqual(['ipc', 'standalone']);
        }
    });
});

describe('project transfer commands', () => {
    it('owner commands are p2p + standalone only; the peer op is mesh-only with an authenticated sender', () => {
        const owner = ['capabilities', 'browse', 'create', 'approve', 'revoke_approval', 'cancel', 'list', 'status', 'set_relay', 'set_agent_auto_approve', 'revert'].map((n) => `project_transfer_${n}`);
        for (const name of owner) {
            const spec = getDaemonCommandRegistry().get(name);
            expect(spec?.family, name).toBe('low');
            expect(spec?.sources, name).toEqual(['p2p', 'standalone']);
        }
        const peer = getDaemonCommandRegistry().get('project_transfer_peer');
        expect(peer?.family).toBe('low');
        expect(peer?.sources).toEqual(['mesh']);
        expect(peer?.meshSender).toBe('authenticated_peer');
        // no other attribute is pinned for these commands
        for (const name of [...owner, 'project_transfer_peer']) {
            const { run: _r, ...rest } = getDaemonCommandRegistry().get(name) as unknown as Record<string, unknown>;
            expect(Object.keys(rest).sort(), name).toEqual(name === 'project_transfer_peer' ? ['family', 'meshSender', 'name', 'sources'] : ['family', 'name', 'sources']);
        }
    });
});

describe('normalizeCommandSource', () => {
    it('keeps mesh / ipc / internal as real sources alongside the transport sources', () => {
        for (const source of ['ws', 'p2p', 'ext', 'api', 'standalone', 'ipc', 'mesh', 'internal']) {
            expect(normalizeCommandSource(source)).toBe(source);
        }
    });

    it('maps anything else to unknown', () => {
        for (const source of ['', 'dashboard', 'MESH', undefined, null, 42]) {
            expect(normalizeCommandSource(source)).toBe('unknown');
        }
    });
});

describe('approval policy owner commands (security review 2026-11-30)', () => {
    it('accept owner transports only — never the server-relayed ws frame', () => {
        for (const name of ['approval_policy_get', 'approval_policy_set']) {
            const spec = getDaemonCommandRegistry().get(name);
            expect(spec?.sources, name).toEqual(['p2p', 'standalone']);
            expect(spec?.sources, name).not.toContain('ws');
        }
    });
});
