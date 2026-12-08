/**
 * Daemon command registry spec assembly — extracted from `./router.ts`
 * (behavior-preserving pure move).
 *
 * Evaluated lazily via `buildDaemonCommandSpecs()` when `getDaemonCommandRegistry()`
 * first builds the registry, preserving the family-module import-cycle invariant.
 */

import { remoteVerbs } from '@adhdev/mesh-shared';
import type { CommandSpec } from './command-registry.js';
import { handlerSpecs, gitSpecs } from './handler-specs.js';
import { sessionHostSpecs } from './low-family/session-host.js';
import { specProviderDevSpecs } from './low-family/spec-providerdev.js';
import { refineConfigSpecs } from './low-family/refine-config.js';
import { diagnosticsSpecs } from './low-family/diagnostics.js';
import { statusMetaSpecs } from './low-family/status-meta.js';
import { projectTransferSpecs } from './low-family/project-transfer.js';
import { coordinatorPromptSpecs } from './low-family/coordinator-prompt.js';
import { notificationSpecs } from './low-family/notification.js';
import { daemonLifecycleSpecs } from './low-family/daemon-lifecycle.js';
import { quotaReserveSpecs } from './low-family/quota-reserve-commands.js';
import { meshLedgerSpecs } from './low-family/mesh-ledger.js';
import { turnLedgerIpcSpecs } from './low-family/turn-ledger-ipc.js';
import { missionReadRelaySpecs } from './low-family/mission-read-forward.js';
import { meshNodeLogsSpecs } from './low-family/mesh-node-logs.js';
import { meshOwnershipAttestSpecs } from './low-family/mesh-ownership-attest.js';
import { workerReportSpecs } from './low-family/worker-report.js';
import { workerBridgeSpecs } from './low-family/worker-bridge.js';
import { cooperativeMaintenanceSpecs } from './low-family/cooperative-maintenance.js';
import { maintenanceHoldSpecs } from './low-family/maintenance-hold.js';
import { workerMailboxSpecs } from './low-family/worker-mailbox.js';
import { workerPeerContextSpecs } from './low-family/worker-peer-context.js';
import { transcriptReplicaSpecs } from './low-family/transcript-replica.js';
import { cliAgentSpecs } from './med-family/cli-agent.js';
import { ideSpecs } from './med-family/ide.js';
import { meshCrudSpecs } from './med-family/mesh-crud.js';
import { meshPolicySpecs } from './med-family/mesh-policy.js';
import { meshHostPairingSpecs } from './med-family/mesh-host-pairing.js';
import { meshQueueSpecs } from './med-family/mesh-queue.js';
import { fastForwardSpecs } from './med-family/fast-forward.js';
import { meshRestartSpecs } from './med-family/mesh-restart.js';
import { meshOnboardingSpecs } from './med-family/mesh-onboarding.js';
import { meshWorktreeRetentionSpecs, orphanHostRecordSpecs } from './med-family/mesh-worktree-retention.js';
import { meshTaskViewCommandSpecs } from './med-family/mesh-task-view-commands.js';
import { meshMissionGitCommandSpecs } from './med-family/mesh-mission-git-commands.js';
import { meshMissionArtifactCommandSpecs } from './med-family/mesh-mission-artifact-commands.js';
import { meshEventsSpecs } from './high-family/mesh-events.js';
import { meshCoordinatorLaunchSpecs } from './high-family/mesh-coordinator-launch.js';
import { meshStatusSpecs } from './high-family/mesh-status.js';
import { meshNodeStateSpecs } from './high-family/mesh-node-state.js';
import { meshStatusViewSpecs } from './high-family/mesh-status-view.js';
import { assistantStoreSpecs } from './high-family/assistant-store.js';
import { driverSpecs } from './med-family/drivers.js';
import { driverAuthoringSpecs } from './med-family/driver-authoring.js';
import { artifactSpecs } from './med-family/artifacts.js';
import { assistantProjectSpecs } from './high-family/assistant.js';
import { assistantDecisionSpecs } from './high-family/assistant-decisions.js';
import { assistantGithubSpecs } from './high-family/assistant-github.js';
import { assistantWorkspaceSpecs } from './high-family/assistant-workspace.js';
import { assistantFileTransferSpecs } from './high-family/assistant-file-transfer.js';
import { assistantMoveHostSpecs } from './high-family/assistant-move-host.js';
import { scheduleSpecs } from './high-family/schedules.js';
import { assistantSessionControlSpecs } from './high-family/assistant-session-control.js';
import { meshHostHandoffSpecs } from './high-family/mesh-host-handoff.js';
import { assistantActionSpecs } from './high-family/assistant-action.js';
import { assistantThreadSpecs } from './high-family/assistant-threads.js';
import { assistantWatchSpecs } from './high-family/assistant-watch.js';
import { missionDecisionSpecs } from './high-family/mission-decisions.js';
import { watchCompanionSpecs } from './high-family/watch-companion.js';
import { missionLiveCheckSpecs } from './high-family/mission-live-check.js';
import { meshReleaseSpecs } from './high-family/mesh-release-commands.js';
import { missionDecisionPushRelaySpecs } from './high-family/mission-decision-push-relay.js';
import { assistantRemoteSpecs } from './high-family/assistant-remote.js';
import { assistantLaunchSpecs } from './high-family/assistant-launch.js';
import { launchDefaultsSpecs } from './high-family/launch-defaults.js';
import { approvalPolicySpecs } from './high-family/approval-policy.js';
import { assistantExternalAgentSpecs } from './high-family/assistant-external-agent.js';
import { assistantOwnerWordsSpecs } from './high-family/assistant-owner-words.js';

/**
 * Source `external_agent` (a remote assistant) is accepted by exactly the assistant
 * verbs that have a remote tier in mesh-shared's tier table — derived here, never
 * hand-listed per verb. Only the in-process `assistant_remote_call` handler can reach
 * them with that source (the cloud transport downgrades it to `ws` everywhere else).
 */
export function withExternalAgentSources(specs: readonly CommandSpec[]): CommandSpec[] {
    const tiered = new Set<string>(remoteVerbs());
    return specs.map((spec) => tiered.has(spec.name) && spec.sources && !spec.sources.includes('external_agent')
        ? { ...spec, sources: [...spec.sources, 'external_agent'] }
        : spec);
}

export function buildDaemonCommandSpecs(): CommandSpec[] {
    return withExternalAgentSources(buildBaseCommandSpecs());
}

function buildBaseCommandSpecs(): CommandSpec[] {
    return [
        ...sessionHostSpecs,
        ...specProviderDevSpecs,
        ...refineConfigSpecs,
        ...diagnosticsSpecs,
        ...statusMetaSpecs,
        ...projectTransferSpecs,
        ...coordinatorPromptSpecs,
        ...notificationSpecs,
        ...daemonLifecycleSpecs,
        ...quotaReserveSpecs,
        ...meshLedgerSpecs,
        ...turnLedgerIpcSpecs,
        ...missionReadRelaySpecs,
        ...meshNodeLogsSpecs,
        ...meshOwnershipAttestSpecs,
        ...workerReportSpecs,
        ...workerBridgeSpecs,
        ...cooperativeMaintenanceSpecs,
        ...maintenanceHoldSpecs,
        ...workerMailboxSpecs,
        ...workerPeerContextSpecs,
        ...transcriptReplicaSpecs,
        ...cliAgentSpecs,
        ...ideSpecs,
        ...meshCrudSpecs,
        ...meshPolicySpecs,
        ...meshHostPairingSpecs,
        ...meshQueueSpecs,
        ...fastForwardSpecs,
        ...meshRestartSpecs,
        ...meshOnboardingSpecs,
        ...meshWorktreeRetentionSpecs,
        ...orphanHostRecordSpecs,
        ...meshTaskViewCommandSpecs,
        ...meshMissionGitCommandSpecs,
        ...meshMissionArtifactCommandSpecs,
        ...meshEventsSpecs,
        ...meshCoordinatorLaunchSpecs,
        ...meshStatusSpecs,
        ...meshNodeStateSpecs,
        ...meshStatusViewSpecs,
        ...assistantStoreSpecs,
        ...driverSpecs,
        ...driverAuthoringSpecs,
        ...artifactSpecs,
        ...assistantProjectSpecs,
        ...assistantDecisionSpecs,
        ...assistantGithubSpecs,
        ...assistantWorkspaceSpecs,
        ...assistantFileTransferSpecs,
        ...assistantMoveHostSpecs,
        ...scheduleSpecs,
        ...assistantSessionControlSpecs,
        ...meshHostHandoffSpecs,
        ...assistantActionSpecs,
        ...assistantThreadSpecs,
        ...assistantWatchSpecs,
        ...missionDecisionSpecs,
        ...watchCompanionSpecs,
        ...missionLiveCheckSpecs,
        ...meshReleaseSpecs,
        ...missionDecisionPushRelaySpecs,
        ...assistantRemoteSpecs,
        ...assistantLaunchSpecs,
        ...launchDefaultsSpecs,
        ...approvalPolicySpecs,
        ...assistantExternalAgentSpecs,
        ...assistantOwnerWordsSpecs,
        ...handlerSpecs,
        ...gitSpecs,
    ];
}
