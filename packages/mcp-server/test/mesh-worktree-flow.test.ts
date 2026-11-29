import assert from 'node:assert/strict';
import test from 'node:test';
import { join } from 'node:path';
import { writeFileSync, readFileSync, unlinkSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';

import { IpcTransport } from '../src/transports/ipc.js';
import { hasWorkerProtocolFooter, stripWorkerProtocolFooter } from '@adhdev/mesh-shared';
import { meshApprove, meshCheckpoint, meshCloneNode, meshFastForwardNode, meshLaunchSession, meshReadChat, meshReadDebug, meshRemoveNode, meshSendTask, meshStatus, meshListNodes, meshGitStatus, meshViewQueue, meshQueueCancel, meshQueueRequeue, meshTaskHistory, meshRefineConfig, meshChangeImpactConfig, ALL_MESH_TOOLS } from '../src/tools/mesh-tools.js';
import { resolveMeshToolHandler } from '../src/tools/mesh-tool-dispatch.js';
import { CANONICAL_MESH_TOOL_COUNT, claimNextTask, enqueueTask, getLedgerDir, getQueue, requeueTask } from '@adhdev/daemon-core';
import { __clearMeshPendingEventsForTests as clearPendingMeshCoordinatorEvents } from './helpers/pending-notices.js';
import { makeFakeTurnIpcTransport } from './fake-turn-ipc-transport.js';

import { answerTurnIpc, isTurnIpcCommand } from './helpers/turn-ledger-ipc.js';
import { seedLocalRecord } from './helpers/local-records.js';
import { heldMeshStatusResponse, holdMemberStatusOnCoordinator } from './helpers/held-node-state.js';
// meshQueueRequeue delegates the requeue to the mesh-host daemon in IpcTransport mode so
// the single-flight guard is co-located with dispatch (requeue_mesh_queue_task). This stub
// emulates the daemon handler's contract with the same requeueTask call the real handler
// runs (daemon-core mesh-queue.ts), against the same shared queue store.
function handleRequeueMeshQueueTask(args: Record<string, unknown>): { success: boolean; task?: unknown; error?: string } {
  const taskId = String(args.taskId ?? '');
  const task = requeueTask(String(args.meshId ?? ''), taskId, {
    reason: typeof args.reason === 'string' ? args.reason : undefined,
    targetNodeId: typeof args.targetNodeId === 'string' ? args.targetNodeId : undefined,
    targetSessionId: typeof args.targetSessionId === 'string' ? args.targetSessionId : undefined,
    clearTargetNode: args.clearTargetNode === true,
    clearTargetSession: args.clearTargetSession !== false,
    force: args.force === true,
  });
  if (!task) return { success: false, error: `Queue task '${taskId}' not found` };
  return { success: true, task };
}

function localWriteWorkspace(): string {
  const workspace = mkdtempSync(join(tmpdir(), 'mcp-direct-write-'));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: workspace });
  writeFileSync(join(workspace, 'file.ts'), 'export {};\n');
  return workspace;
}

test('mesh worktree tools route clone/remove to the source node daemon and refresh MCP mesh context', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const localCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command === 'remove_mesh_node') {
      localCalls.push({ command, args });
      return { success: true, removed: true };
    }
    // trigger_mesh_queue (fired by the launch below) runs coordinator-local.
    if (command === 'trigger_mesh_queue') {
      localCalls.push({ command, args });
      return { success: true, trigger: { success: true, claimed: true } };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    // MESH-LAUNCH-DUP-GUARD probes live status before launch; no existing mesh session here.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    // meshCloneNode runs the Git-aware onboarding planner as a clone preflight and
    // aborts unless it reports success. It is a preflight, not part of the routing
    // contract under test, so answer it ahead of the recorder to keep the asserted
    // calls[] indices anchored on the clone/remove commands.
    if (command === 'plan_mesh_onboarding') return { success: true, plan: { operation: 'clone_worktree' } };
    calls.push({ daemonId, command, args });
    if (command === 'clone_mesh_node') {
      // Real cloud/daemon relay responses are nested several times:
      // daemon-cloud wraps relayResult, the Durable Object wraps payload,
      // and daemon-core wraps command_result. meshCloneNode must still
      // discover and upsert the returned node into this MCP process context.
      return {
        success: true,
        result: {
          success: true,
          messageId: 'msg-relay-clone',
          result: {
            requestId: 'req-relay-clone',
            success: true,
            result: {
              success: true,
              node: {
                id: 'node-worktree',
                workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-x',
                repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-x',
                daemonId,
                userOverrides: {},
                policy: { canPush: true },
                isLocalWorktree: true,
                worktreeBranch: 'feat/x',
                clonedFromNodeId: 'node-source',
              },
              worktreePath: '/repo-parent/.adhdev-worktrees/mesh/feat-x',
              branch: 'feat/x',
            },
          },
        },
      };
    }
    if (command === 'launch_cli') {
      return { success: true, sessionId: 'session-worktree' };
    }
    if (command === 'remove_mesh_node') {
      return { success: true, removed: true };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const mesh = {
    id: 'mesh-worktree-flow',
    name: 'Worktree Flow',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [{
      id: 'node-source',
      workspace: '/repo',
      repoRoot: '/repo',
      daemonId: 'daemon-source',
      userOverrides: {},
      policy: { canPush: true },
    }],
  };
  const ctx = { mesh, transport, localDaemonId: 'daemon-coordinator' };

  const cloneText = await meshCloneNode(ctx, { source_node_id: 'node-source', branch: 'feat/x' });
  assert.equal(JSON.parse(cloneText).success, true);
  assert.ok(ctx.mesh.nodes.some(node => node.id === 'node-worktree'));
  assert.equal(calls[0].daemonId, 'daemon-source');
  assert.equal(calls[0].command, 'clone_mesh_node');
  assert.equal(calls[0].args.meshId, 'mesh-worktree-flow');
  assert.equal(calls[0].args.sourceNodeId, 'node-source');
  assert.equal(calls[0].args.branch, 'feat/x');
  assert.equal(calls[0].args.baseBranch, undefined);
  assert.equal((calls[0].args.inlineMesh as typeof mesh).id, 'mesh-worktree-flow');

  const launchText = await meshLaunchSession(ctx, { node_id: 'node-worktree', type: 'hermes-cli' });
  assert.equal(JSON.parse(launchText).sessionId, 'session-worktree');
  assert.equal(calls[1].daemonId, 'daemon-source');
  assert.equal(calls[1].command, 'launch_cli');
  assert.deepEqual(calls[1].args.settings, {
    role: 'worker',
    meshNodeFor: 'mesh-worktree-flow',
    meshNodeId: 'node-worktree',
    // Launch-source discriminator for daemon-side ledger accounting/dedup
    // (cli-manager skips its own launch append when the envelope declares one).
    meshLaunchSource: 'mesh_launch_session',
    spawnedSessionVisibility: 'visible',
    // Delegated worker sessions auto-approve by default (no policy opt-out here),
    // so the launch envelope stamps autoApprove=true; it wins over the global
    // per-provider-type autoApprove config via the settingsOverride merge.
    autoApprove: true,
    // delegatedWorkerAutoApproveSettings always emits the dangerous-mode opt-in
    // decision; with no policy opt-out it is false (dangerous modes downgrade).
    delegatedWorkerDangerousModeAllow: false,
    meshCoordinatorDaemonId: 'daemon-coordinator',
    launchedByCoordinator: true,
  });

  const removeText = await meshRemoveNode(ctx, { node_id: 'node-worktree' });
  assert.equal(JSON.parse(removeText).success, true);
  assert.ok(!ctx.mesh.nodes.some(node => node.id === 'node-worktree'));
  // launch fired trigger_mesh_queue coordinator-local (not via meshCommand),
  // so remove_mesh_node is the third meshCommand, not the fourth.
  assert.deepEqual(localCalls.map(c => c.command), ['trigger_mesh_queue', 'remove_mesh_node']);
  assert.deepEqual(localCalls[1].args, calls[2].args, 'host roster removal uses the same supported removal contract');
  assert.equal(calls[2].daemonId, 'daemon-source');
  assert.equal(calls[2].command, 'remove_mesh_node');
});

test('mesh_launch_session includes queue trigger claim state in the response', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    // MESH-LAUNCH-DUP-GUARD probes live status before launch; no existing mesh session here.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    calls.push({ command, args });
    if (command === 'launch_cli') return { success: true, sessionId: 'session-worker-1' };
    if (command === 'trigger_mesh_queue') {
      return {
        success: true,
        trigger: {
          success: true,
          meshId: 'mesh-launch-trigger',
          pendingBefore: 1,
          assignedBefore: 0,
          pendingAfter: 1,
          assignedAfter: 0,
          claimed: false,
          newlyAssignedTasks: [],
          localIdleSessionsChecked: 0,
          remoteIdleSessionsChecked: 0,
          skippedSessions: [],
          autoLaunchStarted: false,
          noIdleMeshSessionAvailable: true,
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const result = JSON.parse(await meshLaunchSession({
    mesh: {
      id: 'mesh-launch-trigger',
      name: 'Launch Trigger Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localDaemonId: 'daemon-local',
  } as any, { node_id: 'node-local', type: 'codex-cli' }));

  assert.equal(result.success, true);
  assert.equal(result.sessionId, 'session-worker-1');
  assert.equal(result.queueTrigger.claimed, false);
  assert.equal(result.queueDispatchState, 'pending_no_idle_mesh_session');
  assert.deepEqual(calls.map(call => call.command), ['launch_cli', 'trigger_mesh_queue']);
});

test('mesh_launch_session queue guidance tells caller to WAIT (not launch another) when an auto-launch is pending', async () => {
  // ENQNAG regression: when the coordinator already auto-launched a worker session for the
  // queued task (it is booting and will claim shortly), the queue-trigger guidance must NOT
  // advise launching another managed worker — that would double-edit the worktree. The
  // trigger surfaces autoLaunchPending; the guidance must map it to a wait-state with no
  // mesh_launch_session advice.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'launch_cli') return { success: true, sessionId: 'session-worker-1' };
    if (command === 'trigger_mesh_queue') {
      return {
        success: true,
        trigger: {
          success: true,
          meshId: 'mesh-launch-trigger-pending',
          pendingBefore: 1,
          assignedBefore: 0,
          pendingAfter: 1,
          assignedAfter: 0,
          claimed: false,
          newlyAssignedTasks: [],
          localIdleSessionsChecked: 0,
          remoteIdleSessionsChecked: 0,
          skippedSessions: [{ nodeId: 'node-local', sessionId: 'session-worker-1', reason: 'session_not_idle', status: 'generating' }],
          autoLaunchStarted: false,
          autoLaunchPending: true,
          autoLaunching: { providerType: 'codex-cli', sessionId: 'auto-s1' },
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const result = JSON.parse(await meshLaunchSession({
    mesh: {
      id: 'mesh-launch-trigger-pending',
      name: 'Launch Trigger Pending Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localDaemonId: 'daemon-local',
  } as any, { node_id: 'node-local', type: 'codex-cli' }));

  assert.equal(result.queueTrigger.claimed, false);
  assert.equal(result.queueDispatchState, 'pending_waiting_for_autolaunch');
  // Must NOT advise launching another session.
  assert.ok(!/mesh_launch_session/.test(result.nextAction), 'autoLaunchPending guidance must not advise mesh_launch_session');
  assert.match(result.nextAction, /do NOT launch another/i);
  assert.equal(result.autoLaunching, true);
  assert.match(result.nextAction, /auto-launched.*codex-cli, session auto-s1/);
});

test('mesh_send_task queue response includes trigger claim state', async () => {
  const meshId = `mesh-send-trigger-${Date.now()}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'trigger_mesh_queue') {
      return {
        success: true,
        trigger: {
          success: true,
          meshId,
          pendingBefore: 1,
          assignedBefore: 0,
          pendingAfter: 0,
          assignedAfter: 1,
          claimed: true,
          newlyAssignedTasks: [{ id: 'task-1', nodeId: 'node-local', sessionId: 'session-worker-1' }],
          localIdleSessionsChecked: 1,
          remoteIdleSessionsChecked: 0,
          skippedSessions: [],
          autoLaunchStarted: false,
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };
  const result = JSON.parse(await meshSendTask({
    mesh: {
      id: meshId,
      name: 'Send Trigger Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localDaemonId: 'daemon-local',
  } as any, {
    node_id: 'node-local',
    message: 'queued task',
    difficulty: 'medium',
  }));

  assert.equal(result.success, true);
  assert.equal(result.source, 'queue');
  assert.equal(result.queueTrigger.claimed, true);
  assert.equal(result.queueDispatchState, undefined);
});

test('mesh_clone_node keeps cloned worktrees visible after list/status refresh by syncing the coordinator daemon cache', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const clonedNode = {
    id: 'node-worktree',
    workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-x',
    repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-x',
    daemonId: 'daemon-source',
    userOverrides: {},
    policy: { canPush: true },
    isLocalWorktree: true,
    worktreeBranch: 'feat/x',
    clonedFromNodeId: 'node-source',
  };
  const mesh = {
    id: 'mesh-worktree-refresh',
    name: 'Worktree Refresh',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [{
      id: 'node-source',
      workspace: '/repo',
      repoRoot: '/repo',
      daemonId: 'daemon-source',
      userOverrides: {},
      policy: { canPush: true },
    }],
  };
  const ctx = { mesh, transport };
  const localGetMeshCalls: Array<Record<string, unknown> | undefined> = [];
  let localDaemonMesh = structuredClone(mesh);

  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command !== 'get_mesh') {
      throw new Error(`unexpected direct command: ${command}`);
    }
    localGetMeshCalls.push(args);
    if (args.inlineMesh && typeof args.inlineMesh === 'object') {
      localDaemonMesh = structuredClone(args.inlineMesh as typeof mesh);
    }
    return { success: true, mesh: structuredClone(localDaemonMesh) };
  };
  transport.meshCommand = async (_daemonId, command) => {
    // Clone preflight: the Git-aware onboarding planner must report success before
    // meshCloneNode proceeds to the clone_mesh_node call this test asserts on.
    if (command === 'plan_mesh_onboarding') return { success: true, plan: { operation: 'clone_worktree' } };
    if (command !== 'clone_mesh_node') {
      throw new Error(`unexpected mesh command: ${command}`);
    }
    return {
      success: true,
      result: {
        success: true,
        result: {
          success: true,
          result: {
            success: true,
            node: clonedNode,
          },
        },
      },
    };
  };

  const cloneText = await meshCloneNode(ctx, { source_node_id: 'node-source', branch: 'feat/x' });
  assert.equal(JSON.parse(cloneText).success, true);
  assert.ok(ctx.mesh.nodes.some(node => node.id === 'node-worktree'));

  const listed = JSON.parse(await meshListNodes(ctx));
  assert.ok(listed.nodes.some((node: { nodeId: string }) => node.nodeId === 'node-worktree'));
  assert.ok(localGetMeshCalls.some(call => call && typeof call === 'object' && 'inlineMesh' in call));
});

test('mesh_list_nodes exposes explicit machine identity without treating matching usernames or paths as local', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const mesh = {
    id: 'mesh-machine-identity',
    name: 'Machine Identity',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [
      {
        id: 'node-m4',
        workspace: '/Users/dev/Work/repo',
        repoRoot: '/Users/dev/Work/repo',
        daemonId: 'daemon-m4',
        machineId: 'machine-m4',
        hostname: 'M4',
        userOverrides: {},
        policy: {},
      },
      {
        id: 'node-m1',
        workspace: '/Users/dev/Work/remote/repo',
        repoRoot: '/Users/dev/Work/remote/repo',
        daemonId: 'daemon-m1',
        machineId: 'machine-m1',
        hostname: 'M1',
        machineName: 'Remote M1',
        userOverrides: {},
        policy: {},
      },
      {
        id: 'node-unknown',
        workspace: '/unknown/repo',
        repoRoot: '/unknown/repo',
        userOverrides: {},
        policy: {},
      },
    ],
  };
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command !== 'get_mesh') throw new Error(`unexpected direct command: ${command}`);
    return { success: true, mesh: args.inlineMesh || mesh };
  };

  const listed = JSON.parse(await meshListNodes({
    mesh,
    transport,
    localDaemonId: 'daemon-m4',
    localMachineId: 'machine-m4',
    coordinatorHostname: 'M4',
  }));

  const m4 = listed.nodes.find((node: any) => node.nodeId === 'node-m4');
  const m1 = listed.nodes.find((node: any) => node.nodeId === 'node-m1');
  const unknown = listed.nodes.find((node: any) => node.nodeId === 'node-unknown');
  assert.equal(m4.machine.sameMachine, true);
  assert.equal(m4.machine.hostname, 'M4');
  assert.equal(m4.machine.locality, 'same_machine');
  assert.equal(m4.machine.coordinatorHostname, 'M4');
  assert.match(m4.machine.localityReason, /matched coordinator/);
  assert.equal(m1.machine.sameMachine, false);
  assert.equal(m1.machine.hostname, 'M1');
  assert.equal(m1.machine.machineName, 'Remote M1');
  assert.equal(m1.machine.locality, 'remote_known');
  assert.match(m1.machine.localityReason, /known remote\/other machine identity/);
  assert.deepEqual(m1.machine.identityEvidence, ['machineName:Remote M1', 'hostname:M1', 'machineId:machine-m1', 'daemonId:daemon-m1']);
  assert.equal(unknown.machine.sameMachine, false);
  assert.equal(unknown.machine.locality, 'remote_or_unknown');
  assert.equal(unknown.machine.localityReason, 'no useful machine identity evidence available');
});

test('mesh_list_nodes treats configured local coordinator node as same-machine when persisted mesh lacks identity fields', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const mesh = {
    id: 'mesh-local-coordinator-no-identity',
    name: 'Local Coordinator No Identity',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [
      {
        id: 'node-local',
        workspace: '/Users/dev/Work/adhdev',
        repoRoot: '/Users/dev/Work/adhdev',
        userOverrides: {},
        policy: {},
      },
      {
        id: 'node-remote',
        workspace: '/Users/remote/Work/adhdev',
        repoRoot: '/Users/remote/Work/adhdev',
        userOverrides: {},
        policy: {},
      },
    ],
  };
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command !== 'get_mesh') throw new Error(`unexpected direct command: ${command}`);
    return { success: true, mesh: args.inlineMesh || mesh };
  };

  const listed = JSON.parse(await meshListNodes({
    mesh,
    transport,
    localDaemonId: 'daemon_mach_local',
    localMachineId: 'mach_local',
    coordinatorHostname: 'M4',
  }));

  const local = listed.nodes.find((node: any) => node.nodeId === 'node-local');
  const remote = listed.nodes.find((node: any) => node.nodeId === 'node-remote');
  assert.equal(local.machine.sameMachine, true);
  assert.equal(local.machine.locality, 'same_machine');
  assert.equal(local.machine.localityReason, 'matched configured coordinator node');
  assert.deepEqual(local.machine.identityEvidence, [
    'localMatch:matched conf…tor node',
    'localMachineId:mach_local',
    'localDaemonId:daemon_mach_local',
  ]);
  assert.equal(remote.machine.sameMachine, false);
  assert.equal(remote.machine.locality, 'remote_or_unknown');
});

test('mesh_fast_forward_node includes node identity in local IPC command args for timeout diagnostics', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const mesh = {
    id: 'mesh-ff-diagnostics',
    name: 'FF Diagnostics',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [{
      id: 'node-local',
      workspace: '/repo-local',
      repoRoot: '/repo-local',
      daemonId: 'daemon-local',
      machineId: 'machine-local',
      userOverrides: {},
      policy: {},
    }],
  };
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    calls.push({ command, args });
    if (command === 'get_mesh') return { success: true, mesh };
    if (command === 'fast_forward_mesh_node') return { success: true, allowed: true, dryRun: true };
    throw new Error(`unexpected direct command: ${command}`);
  };

  const result = JSON.parse(await meshFastForwardNode({
    mesh,
    transport,
    localDaemonId: 'daemon-local',
    localMachineId: 'machine-local',
    coordinatorHostname: 'M4',
  }, { node_id: 'node-local' }));

  assert.equal(result.success, true);
  const ffCall = calls.find(call => call.command === 'fast_forward_mesh_node');
  assert.equal(ffCall?.args.nodeId, 'node-local');
  assert.equal(ffCall?.args.workspace, '/repo-local');
});

test('mesh_launch_session stamps delegated sessions hidden when mesh policy requests hidden spawned session visibility', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    // MESH-LAUNCH-DUP-GUARD probes live status before launch; no existing mesh session here.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    calls.push({ daemonId, command, args });
    if (command === 'launch_cli') return { success: true, sessionId: 'session-hidden' };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-hidden-visibility',
      name: 'Hidden Visibility Mesh',
      repoIdentity: 'example/repo',
      policy: { spawnedSessionVisibility: 'hidden' },
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-hidden',
        workspace: '/repo-hidden',
        repoRoot: '/repo-hidden',
        daemonId: 'daemon-hidden',
        userOverrides: {},
        policy: { canPush: true },
      }],
    },
    transport,
  };

  const launchText = await meshLaunchSession(ctx, { node_id: 'node-hidden', type: 'hermes-cli' });

  assert.equal(JSON.parse(launchText).sessionId, 'session-hidden');
  assert.equal(calls[0].command, 'launch_cli');
  assert.equal(calls[0].args.settings?.spawnedSessionVisibility, 'hidden');
  assert.equal(calls[0].args.settings?.launchedByCoordinator, true);
  assert.equal(calls[0].args.settings?.role, 'worker');
});

test('mesh_launch_session stamps coordinator daemon id for remote worker nodes even when coordinator is not a mesh node', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    // MESH-LAUNCH-DUP-GUARD probes live status before launch; no existing mesh session here.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    calls.push({ daemonId, command, args });
    if (command === 'launch_cli') return { success: true, sessionId: 'session-remote' };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-remote-worker',
      name: 'Remote Worker Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-worker',
        userOverrides: {},
        policy: { canPush: true },
      }],
    },
    transport,
  };

  const launchText = await meshLaunchSession(ctx, { node_id: 'node-remote-worker', type: 'hermes-cli' });

  assert.equal(JSON.parse(launchText).sessionId, 'session-remote');
  assert.equal(calls[0].daemonId, 'daemon-worker');
  assert.equal(calls[0].command, 'launch_cli');
  assert.equal(calls[0].args.settings?.meshCoordinatorDaemonId, 'daemon-coordinator');
  assert.equal(calls[0].args.settings?.meshNodeFor, 'mesh-remote-worker');
  assert.equal(calls[0].args.settings?.meshNodeId, 'node-remote-worker');
  assert.equal(calls[0].args.settings?.launchedByCoordinator, true);
  assert.equal(calls[0].args.settings?.role, 'worker');
});

test('mesh_launch_session returns the existing mesh-owned worker session instead of launching a duplicate (MESH-LAUNCH-DUP-GUARD)', async () => {
  // Repro: an enqueue auto-launch already spawned a worker session for this mesh+node; a
  // racing manual mesh_launch_session must NOT issue a second launch_cli (which would leave an
  // empty duplicate "채팅 2개"). The guard probes live status, finds the mesh-owned session, and
  // returns it idempotently.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-autolaunched',
              providerType: 'hermes-cli',
              status: 'generating', // still booting/working — duplicate guard must cover non-idle too
              settings: {
                meshNodeFor: 'mesh-dup-guard',
                meshNodeId: 'node-dup',
                meshCoordinatorDaemonId: 'daemon-coordinator',
                launchedByCoordinator: true,
              },
            }],
          },
        },
      };
    }
    if (command === 'launch_cli') return { success: true, sessionId: 'session-DUPLICATE' };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-dup-guard',
      name: 'Dup Guard Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-dup',
        workspace: '/repo-dup',
        repoRoot: '/repo-dup',
        daemonId: 'daemon-worker',
        userOverrides: {},
        policy: { canPush: true },
      }],
    },
    transport,
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const launch = JSON.parse(await meshLaunchSession(ctx as any, { node_id: 'node-dup', type: 'hermes-cli' }));

  // Existing session returned idempotently; NO duplicate launch.
  assert.equal(launch.success, true);
  assert.equal(launch.duplicate, true);
  assert.equal(launch.reused, true);
  assert.equal(launch.launched, false);
  assert.equal(launch.sessionId, 'session-autolaunched');
  assert.equal(launch.reason, 'mesh_launch_session_duplicate_guard');
  // launch_cli must never have been relayed.
  assert.ok(!calls.some(call => call.command === 'launch_cli'), 'duplicate guard must not issue a second launch_cli');
  assert.deepEqual(calls.map(call => call.command), ['get_status_metadata']);
});

test('mesh_launch_session duplicate guard ignores a live light-task worker session and launches (LIGHT-TASK)', async () => {
  // A light worker (settings.lightWorkspaceId) is pinned to one scratch workspace and can never
  // claim another row, so it is not "the node's worker": the guard must not hand it back.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'trigger_mesh_queue') return { success: true, trigger: { success: true, claimed: true } };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-light',
              providerType: 'hermes-cli',
              status: 'idle',
              settings: {
                meshNodeFor: 'mesh-dup-guard-light',
                meshNodeId: 'node-dup',
                meshCoordinatorDaemonId: 'daemon-coordinator',
                launchedByCoordinator: true,
                lightWorkspaceId: 'lw_example',
              },
            }],
          },
        },
      };
    }
    if (command === 'launch_cli') return { success: true, sessionId: 'session-normal' };
    throw new Error(`unexpected mesh command: ${command}`);
  };
  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-dup-guard-light',
      name: 'Dup Guard Light Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{ id: 'node-dup', workspace: '/repo-dup', repoRoot: '/repo-dup', daemonId: 'daemon-worker', userOverrides: {}, policy: { canPush: true } }],
    },
    transport,
  };
  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const launch = JSON.parse(await meshLaunchSession(ctx as any, { node_id: 'node-dup', type: 'hermes-cli' }));

  assert.notEqual(launch.duplicate, true);
  assert.notEqual(launch.sessionId, 'session-light');
  assert.ok(calls.some(call => call.command === 'launch_cli'), 'a normal worker must be launched');
});

test('mesh_launch_session force=true launches an additional session even when a mesh-owned worker session already exists', async () => {
  // A deliberate second concurrent provider/session is a legitimate request — force bypasses the
  // duplicate guard. Status is not probed; launch_cli fires.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'trigger_mesh_queue') return { success: true, trigger: { success: true, claimed: true } };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    // force=true must skip the status probe entirely — fail loudly if it runs.
    if (command === 'get_status_metadata') throw new Error('force=true must not probe status');
    if (command === 'launch_cli') return { success: true, sessionId: 'session-forced-second' };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-dup-guard-force',
      name: 'Dup Guard Force Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-dup',
        workspace: '/repo-dup',
        repoRoot: '/repo-dup',
        daemonId: 'daemon-worker',
        userOverrides: {},
        policy: { canPush: true },
      }],
    },
    transport,
  };

  const launch = JSON.parse(await meshLaunchSession(ctx as any, { node_id: 'node-dup', type: 'hermes-cli', force: true }));

  assert.equal(launch.sessionId, 'session-forced-second');
  assert.notEqual(launch.duplicate, true);
  assert.equal(calls[0].command, 'launch_cli');
  assert.ok(!calls.some(call => call.command === 'get_status_metadata'), 'force=true must skip the duplicate-guard status probe');
});

test('mesh_launch_session fails closed for remote worker nodes when coordinator daemon id is unavailable', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  let meshCalls = 0;
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    meshCalls += 1;
    throw new Error('remote launch must be blocked before relay');
  };

  const ctx = {
    mesh: {
      id: 'mesh-remote-worker-no-coordinator',
      name: 'Remote Worker Mesh No Coordinator',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-worker',
        userOverrides: {},
        policy: { canPush: true },
      }],
    },
    transport,
  };

  const launch = JSON.parse(await meshLaunchSession(ctx as any, { node_id: 'node-remote-worker', type: 'hermes-cli' }));
  assert.equal(launch.success, false);
  assert.equal(launch.code, 'mesh_coordinator_daemon_unknown');
  assert.equal(launch.nodeId, 'node-remote-worker');
  assert.equal(launch.daemonId, 'daemon-worker');
  assert.equal(meshCalls, 0);
});

test('mesh_launch_session reports recoverable worktree launch failure when daemon mesh transport is unavailable', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-worktree-launch-failure-${Date.now()}`,
      name: 'Worktree Launch Failure Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-worktree-failed',
        workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-failed',
        repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-failed',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
        isLocalWorktree: true,
        worktreeBranch: 'feat/failed',
        clonedFromNodeId: 'node-source',
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    if (command === 'launch_cli' || command === 'git_status') {
      throw new Error("P2P DataChannel command 'launch_cli' to daemon-remote timed out after 30s");
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const launchText = await meshLaunchSession(ctx, { node_id: 'node-worktree-failed', type: 'hermes-cli' });
  const launch = JSON.parse(launchText);
  assert.equal(launch.success, false);
  assert.equal(launch.recoverable, true);
  assert.equal(launch.code, 'p2p_timeout');
  assert.equal(launch.nodeId, 'node-worktree-failed');
  assert.equal(launch.daemonId, 'daemon-remote');
  assert.equal(launch.workspace, '/repo-parent/.adhdev-worktrees/mesh/feat-failed');
  assert.equal(launch.worktreeBranch, 'feat/failed');
  assert.equal(launch.cleanup?.tool, 'mesh_remove_node');
  assert.equal(launch.cleanup?.args?.node_id, 'node-worktree-failed');
  assert.equal(launch.transport, 'p2p');
  assert.equal(launch.retryRecommended, true);
  assert.match(launch.nextAction, /wait a moment.*retry/i);
  assert.match(launch.noFallbackReason, /no cloud\/WS relay fallback/i);
  assert.ok(launch.retryHint.includes('mesh_launch_session'));

  const statusText = await meshStatus(ctx);
  const status = JSON.parse(statusText);
  const nodeStatus = status.nodes.find((node: any) => node.nodeId === 'node-worktree-failed');
  assert.equal(nodeStatus.health, 'degraded');
  assert.equal(nodeStatus.launchReady, false);
  assert.equal(nodeStatus.launchBlockedReason, 'p2p_timeout');
  assert.equal(nodeStatus.degradedReason, 'worktree_launch_failed');
  assert.ok(nodeStatus.nextStepHints.some((hint: string) => hint.includes('mesh_remove_node')));
});

test('mesh_git_status preserves P2P relay recovery payload for coordinator feedback', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-git-status-relay-failure-${Date.now()}`,
      name: 'Git Status Relay Failure Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-git',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    if (command === 'git_status') {
      throw new Error("P2P DataChannel command 'git_status' to daemon-remote timed out after 30s");
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const statusText = await meshGitStatus(ctx, { node_id: 'node-remote-git' });
  const status = JSON.parse(statusText);

  assert.equal(status.success, false);
  assert.equal(status.recoverable, true);
  assert.equal(status.code, 'p2p_timeout');
  assert.equal(status.transport, 'p2p');
  assert.equal(status.retryRecommended, true);
  assert.match(status.noFallbackReason, /no cloud\/WS relay fallback/i);
  assert.equal(status.nodeId, 'node-remote-git');
  assert.equal(status.targetDaemonId, 'daemon-remote');
  assert.equal(status.command, 'git_status');
});

test('mesh_status preserves full git snapshot fields from the aggregate node status shape', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-status-full-git-${Date.now()}`,
      name: 'Status Full Git Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-full-git',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    if (command === 'get_pending_mesh_events') return { events: [] };
    // The node's git is the coordinator daemon's HELD state (member push).
    if (command === 'mesh_status') return heldMeshStatusResponse(ctx.mesh, () => ({ status: heldGit }), { observedAt: 1710000000000 });
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    throw new Error(`mesh_status must not probe a remote node live: ${command}`);
  };
  const heldGit = {
          workspace: '/repo-remote',
          repoRoot: '/repo-remote',
          isGitRepo: true,
          branch: 'main',
          headCommit: '083fe011',
          headMessage: 'fix: aggregate truth',
          upstream: 'origin/main',
          upstreamStatus: 'diverged',
          ahead: 2,
          behind: 12,
          staged: 3,
          modified: 1,
          untracked: 1,
          deleted: 1,
          renamed: 1,
          hasConflicts: false,
          conflictFiles: [],
          stashCount: 2,
          lastCheckedAt: 1710000000000,
          submodules: [
            {
              path: 'oss',
              commit: 'abc1234',
              repoPath: '/repo-remote/oss',
              dirty: false,
              outOfSync: true,
              lastCheckedAt: 1710000000001,
            },
          ],
  };

  // Full git snapshot is the verbose payload; compact (the default for LLM callers)
  // slims node.git to coordinator scalars + submodules.
  const status = JSON.parse(await meshStatus(ctx, { verbose: true } as any));
  assert.equal(status.payloadMode, 'full');
  const nodeStatus = status.nodes.find((node: any) => node.nodeId === 'node-full-git');

  assert.equal(nodeStatus.branch, 'main');
  assert.equal(nodeStatus.git.isGitRepo, true);
  assert.equal(nodeStatus.git.repoRoot, '/repo-remote');
  assert.equal(nodeStatus.git.headCommit, '083fe011');
  assert.equal(nodeStatus.git.headMessage, 'fix: aggregate truth');
  assert.equal(nodeStatus.git.upstream, 'origin/main');
  assert.equal(nodeStatus.git.upstreamStatus, 'diverged');
  assert.equal(nodeStatus.git.ahead, 2);
  assert.equal(nodeStatus.git.behind, 12);
  assert.equal(nodeStatus.git.staged, 3);
  assert.equal(nodeStatus.git.modified, 1);
  assert.equal(nodeStatus.git.untracked, 1);
  assert.equal(nodeStatus.git.deleted, 1);
  assert.equal(nodeStatus.git.renamed, 1);
  assert.equal(nodeStatus.git.stashCount, 2);
  assert.equal(nodeStatus.git.lastCheckedAt, 1710000000000);
  assert.deepEqual(nodeStatus.git.submodules, [
    {
      path: 'oss',
      commit: 'abc1234',
      repoPath: '/repo-remote/oss',
      dirty: false,
      outOfSync: true,
      lastCheckedAt: 1710000000001,
    },
  ]);
  assert.deepEqual(nodeStatus.outOfSyncSubmodules, ['oss']);
});

test('mesh_status reports a node whose coordinator refreshes keep failing as degraded/unreachable — without probing it', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-status-relay-failure-${Date.now()}`,
      name: 'Status Relay Failure Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-status',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    if (command === 'get_pending_mesh_events') return { events: [] };
    // The coordinator holds no git for this node and its background refresh fails.
    if (command === 'mesh_status') {
      return heldMeshStatusResponse(ctx.mesh, () => {
        throw new Error("P2P DataChannel command 'git_status' to daemon-remote timed out after 30s");
      });
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  const meshCommands: string[] = [];
  transport.meshCommand = async (_daemonId, command) => {
    meshCommands.push(command);
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const statusText = await meshStatus(ctx);
  const status = JSON.parse(statusText);
  const nodeStatus = status.nodes.find((node: any) => node.nodeId === 'node-remote-status');

  assert.equal(nodeStatus.health, 'degraded');
  assert.equal(nodeStatus.degradedReason, 'node_unreachable');
  assert.match(nodeStatus.error, /timed out after 30s/);
  assert.equal(typeof nodeStatus.gitObservation.unreachableSince, 'number');
  assert.equal(nodeStatus.dataFreshness.dataSource, 'unreachable');
  assert.equal(nodeStatus.dataFreshness.reachable, false);
  assert.ok(!meshCommands.includes('git_status'), 'the request path never probes the node git live');
});

// 'mesh_task_history backfills remote pending completion events into the coordinator
// ledger' retired with the remote pending-event pull (wiring-unification C-W3): a
// worker's completion reaches the coordinator as `turn.evidence` on the replicated
// `mesh.<id>.events` topic, ingested by the coordinator daemon's `turn.ingest`
// cursor — never by an MCP-side pull + re-forward (pinned in daemon-core
// test/seqscribe/mesh-turn-consumer.test.ts, 7-hop remote path).

test('mesh_task_history compact mode elides large nested payload evidence blobs but keeps them in verbose', async () => {
  clearPendingMeshCoordinatorEvents();
  const meshId = `mesh-task-history-payload-cap-${Date.now()}-${Math.random().toString(16).slice(2)}`;

  // Reproduce the reported offenders: a task_completed entry carrying a multi-KB
  // `result` evidence blob, and a node_removed entry carrying a multi-KB
  // `validationSummary` — neither was string-capped nor allowlisted, so compact
  // mode passed them through verbatim and blew the MCP token limit.
  const bigResult = {
    refineOutput: 'x'.repeat(8000),
    steps: Array.from({ length: 50 }, (_, i) => ({ step: i, detail: 'converged '.repeat(20) })),
  };
  const bigValidationSummary = {
    patchEquivalence: { ok: true, log: 'y'.repeat(6000) },
    submoduleReachability: { ok: true, refs: Array.from({ length: 40 }, (_, i) => `ref-${i}-${'z'.repeat(50)}`) },
  };

  seedLocalRecord(meshId, {
    kind: 'task_completed',
    nodeId: 'node-worker',
    sessionId: 'session-worker',
    providerType: 'hermes-cli',
    payload: {
      taskId: 'task-1',
      source: 'direct',
      success: true,
      mergedBranch: 'feat/x',
      finalSummary: 'all done '.repeat(60), // long string → capped to 300
      result: bigResult, // large nested → elided
    },
  });
  seedLocalRecord(meshId, {
    kind: 'node_removed',
    nodeId: 'node-worker',
    payload: {
      into: 'main',
      async: false,
      validationSummary: bigValidationSummary, // large nested → elided
      smallNote: 'kept', // short scalar → preserved
    },
  });

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: { id: meshId, name: 'Payload Cap Mesh', repoIdentity: 'example/repo', policy: {}, coordinator: {}, nodes: [] },
    // C-W9b: meshTaskHistory now reads via the `ledger_query` IPC command.
    transport: makeFakeTurnIpcTransport(),
  };

  try {
    // --- compact (default) ---
    const compact = JSON.parse(await meshTaskHistory(ctx as any, { tail: 12 }));
    assert.equal(compact.payloadMode, 'compact');

    const completed = compact.entries.find((e: any) => e.kind === 'task_completed' && e.sessionId === 'session-worker');
    assert.ok(completed, 'expected task_completed entry');
    // Large nested evidence is elided to a placeholder...
    assert.equal(completed.payload.result?._elided, true, 'large result blob must be elided in compact mode');
    assert.equal(completed.payload.result?._kind, 'result');
    assert.equal(typeof completed.payload.result?._bytes, 'number');
    assert.ok(completed.payload.result._bytes > 2000, 'elided placeholder records original byte size');
    assert.match(completed.payload.result._hint, /mesh_reconcile_ledger/);
    // ...while small scalars/short fields survive.
    assert.equal(completed.payload.source, 'direct');
    assert.equal(completed.payload.success, true);
    assert.equal(completed.payload.mergedBranch, 'feat/x');
    assert.ok(completed.payload.finalSummary.length <= 301, 'finalSummary still capped to 300 in compact');

    const removed = compact.entries.find((e: any) => e.kind === 'node_removed' && e.nodeId === 'node-worker');
    assert.ok(removed, 'expected node_removed entry');
    assert.equal(removed.payload.validationSummary?._elided, true, 'large validationSummary must be elided in compact mode');
    assert.equal(removed.payload.validationSummary?._kind, 'validationSummary');
    assert.equal(removed.payload.into, 'main');
    assert.equal(removed.payload.async, false);
    assert.equal(removed.payload.smallNote, 'kept');

    // The whole compact response must not carry the multi-KB blobs.
    const compactSerialized = JSON.stringify(compact);
    assert.ok(!compactSerialized.includes('x'.repeat(8000)), 'compact response must not contain the raw result blob');
    assert.ok(!compactSerialized.includes('y'.repeat(6000)), 'compact response must not contain the raw validationSummary blob');

    // --- verbose: full payloads must be untouched (no regression) ---
    const verbose = JSON.parse(await meshTaskHistory(ctx as any, { tail: 12, verbose: true }));
    assert.equal(verbose.payloadMode, 'full');
    const vCompleted = verbose.entries.find((e: any) => e.kind === 'task_completed' && e.sessionId === 'session-worker');
    assert.ok(vCompleted, 'expected task_completed entry in verbose');
    assert.deepEqual(vCompleted.payload.result, bigResult, 'verbose must return the full result blob untouched');
    assert.equal(vCompleted.payload.finalSummary, 'all done '.repeat(60), 'verbose must not truncate finalSummary');
    const vRemoved = verbose.entries.find((e: any) => e.kind === 'node_removed' && e.nodeId === 'node-worker');
    assert.deepEqual(vRemoved.payload.validationSummary, bigValidationSummary, 'verbose must return the full validationSummary blob untouched');
  } finally {
    clearPendingMeshCoordinatorEvents();
  }
});

test('mesh_send_task preserves P2P relay recovery payload for coordinator feedback', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-send-relay-failure-${Date.now()}`,
      name: 'Send Relay Failure Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-remote',
              providerType: 'hermes-cli',
              status: 'idle',
              settings: {
                meshNodeFor: ctx.mesh.id,
                meshNodeId: 'node-remote-worker',
                meshCoordinatorDaemonId: 'daemon-coordinator',
              },
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error("P2P DataChannel command 'agent_command' to daemon-remote timed out after 30s");
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const sendText = await meshSendTask(ctx, { node_id: 'node-remote-worker', session_id: 'session-remote', message: 'do work',
    task_mode: 'live_debug_readonly', // Exercise relay/session behavior without claiming remote write attestation.
    difficulty: 'medium',
});
  const send = JSON.parse(sendText);

  assert.equal(send.success, false);
  assert.equal(send.recoverable, true);
  assert.equal(send.code, 'p2p_timeout');
  assert.equal(send.transport, 'p2p');
  assert.equal(send.retryRecommended, true);
  assert.match(send.nextAction, /wait a moment.*retry/i);
  assert.match(send.noFallbackReason, /no cloud\/WS relay fallback/i);
  assert.equal(send.nodeId, 'node-remote-worker');
  assert.equal(send.sessionId, 'session-remote');
});

test('mesh_send_task does not reuse a remote live session that lacks mesh delegate metadata', async () => {
  const meshId = `mesh-remote-fresh-only-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const ctx = {
    mesh: {
      id: meshId,
      name: 'Remote Fresh Only',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-legacy-live',
              providerType: 'hermes-cli',
              status: 'idle',
              settings: {},
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      return { success: true };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const send = JSON.parse(await meshSendTask(ctx as any, { node_id: 'node-remote-worker', message: 'do work',
    task_mode: 'live_debug_readonly', // Exercise relay/session behavior without claiming remote write attestation.
    difficulty: 'medium',
}));

  assert.equal(send.success, true);
  assert.equal(send.dispatched, true);
  assert.equal(relayCalls[0].command, 'get_status_metadata');
  assert.equal(relayCalls[1].command, 'agent_command');
  assert.equal(relayCalls[1].args.targetSessionId, undefined);
  assert.equal(relayCalls[1].args.agentType, 'hermes-cli');
  assert.equal(relayCalls[1].args.cliType, 'hermes-cli');
  // Wiring-unification F1: the delivered body is the authored text plus the worker protocol footer.
  assert.equal(stripWorkerProtocolFooter(relayCalls[1].args.message), 'do work');
  assert.ok(hasWorkerProtocolFooter(relayCalls[1].args.message), 'direct remote dispatch carries the worker protocol footer');
});

test('mesh_send_task self-heals a mesh-owned remote session missing the relay anchor when a coordinatorDaemonId is resolvable', async () => {
  // Parity with the local direct-dispatch path: a session that is mesh-owned for
  // THIS mesh (meshNodeFor matches) but was never launch-stamped with
  // meshCoordinatorDaemonId must NOT be hard-blocked. Instead it should dispatch
  // with meshContext.coordinatorDaemonId so the remote router can stamp the relay
  // anchor at dispatch time (router.ts buildMeshWorkerRelayStamp).
  const meshId = `mesh-remote-explicit-session-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const ctx = {
    // localDaemonId lets resolveCoordinatorDaemonId produce an anchor to delegate.
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: meshId,
      name: 'Remote Explicit Session Mesh',
      repoIdentity: 'example/repo',
      policy: { pathOwnershipGate: 'same_checkout' },
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-legacy-live',
              providerType: 'hermes-cli',
              status: 'idle',
              // Mesh-owned for THIS mesh (meshNodeFor matches) but missing the
              // meshCoordinatorDaemonId relay anchor → self-heal at dispatch time.
              settings: { meshNodeFor: meshId },
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      return { success: true };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  // The same resolved remote target cannot accept real writes without physical
  // attestation. A read-only transport fixture below still exercises self-heal.
  const refusedWrite = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-remote-worker', session_id: 'session-legacy-live',
    message: 'write file.ts', task_mode: 'code_change', owned_paths: ['file.ts'], difficulty: 'medium',
  }));
  assert.equal(refusedWrite.code, 'ownership_unproven');
  assert.equal(refusedWrite.unknownField, 'workspace');
  assert.equal(refusedWrite.sessionId, 'session-legacy-live');
  assert.ok(!relayCalls.some(call => call.command === 'agent_command'), 'remote write refusal has no delivery side effect');
  assert.equal(getQueue(meshId).length, 0, 'refused remote write does not record dispatch');

  const send = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-remote-worker',
    session_id: 'session-legacy-live',
    message: 'do work',
    task_mode: 'live_debug_readonly', // Exercise relay/session behavior without claiming remote write attestation.
    difficulty: 'medium',
  }));

  assert.equal(send.success, true);
  assert.equal(send.dispatched, true);
  assert.equal(relayCalls[0].command, 'get_status_metadata');
  const dispatch = relayCalls.find(call => call.command === 'agent_command');
  assert.ok(dispatch, 'agent_command should have been dispatched after self-heal');
  assert.equal(dispatch!.args.targetSessionId, 'session-legacy-live');
  // The coordinator anchor must ride along so the remote router can stamp it.
  assert.equal((dispatch!.args.meshContext as any)?.coordinatorDaemonId, 'daemon-coordinator');
  assert.equal((dispatch!.args.meshContext as any)?.meshId, meshId);
});

test('mesh_send_task blocks a mesh-owned remote session missing the relay anchor when no coordinatorDaemonId is resolvable', async () => {
  // When the session is mesh-owned but lacks the anchor AND no coordinatorDaemonId
  // can be resolved, the remote router has nothing to stamp, so completion events
  // would still be undeliverable. Fail closed rather than dispatch blind.
  const meshId = `mesh-remote-no-anchor-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const ctx = {
    // No localDaemonId / localMachineId and no coordinator node daemonId →
    // resolveCoordinatorDaemonId returns undefined.
    mesh: {
      id: meshId,
      name: 'Remote No Anchor Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-legacy-live',
              providerType: 'hermes-cli',
              status: 'idle',
              settings: { meshNodeFor: meshId },
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error('agent_command must not be dispatched without a stampable coordinator anchor');
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const send = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-remote-worker',
    session_id: 'session-legacy-live',
    message: 'do work',
    difficulty: 'medium',
  }));

  assert.equal(send.success, false);
  assert.equal(send.code, 'mesh_coordinator_daemon_unknown');
  assert.equal(send.nodeId, 'node-remote-worker');
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].command, 'get_status_metadata');
});

test('mesh_send_task fails closed when explicitly targeting a remote session owned by a different mesh (unsafe alias)', async () => {
  // A session whose meshNodeFor points at a DIFFERENT mesh is not mesh-owned here.
  // Dispatching would alias an unrelated transcript and orphan completion events,
  // so this must stay hard-blocked even though a coordinatorDaemonId is resolvable.
  const meshId = `mesh-remote-alias-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: meshId,
      name: 'Remote Alias Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-other-mesh',
              providerType: 'hermes-cli',
              status: 'idle',
              // Owned by a DIFFERENT mesh → unsafe alias for this mesh.
              settings: { meshNodeFor: `${meshId}-OTHER` },
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error('agent_command must not be sent to a foreign-mesh session');
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const send = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-remote-worker',
    session_id: 'session-other-mesh',
    message: 'do work',
    difficulty: 'medium',
  }));

  assert.equal(send.success, false);
  assert.equal(send.code, 'mesh_delegate_session_missing_relay_metadata');
  assert.equal(send.unsafeTranscriptAlias, true);
  assert.equal(send.nodeId, 'node-remote-worker');
  assert.equal(send.sessionId, 'session-other-mesh');
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].command, 'get_status_metadata');
});

test('mesh_send_task rejects remote coordinator session before worker relay dispatch', async () => {
  const meshId = `mesh-remote-coordinator-guard-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const ctx = {
    mesh: {
      id: meshId,
      name: 'Remote Coordinator Guard Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-worker',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['codex-cli'] },
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'coordinator-session',
              providerType: 'codex-cli',
              status: 'idle',
              settings: { meshCoordinatorFor: meshId },
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error('coordinator session must not receive worker task');
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const send = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-remote-worker',
    session_id: 'coordinator-session',
    message: 'run validation',
    task_mode: 'validation',
    difficulty: 'medium',
  }));

  assert.equal(send.success, false);
  assert.equal(send.code, 'mesh_target_session_is_coordinator');
  assert.equal(send.sessionId, 'coordinator-session');
  assert.deepEqual(relayCalls.map(call => call.command), ['get_status_metadata']);
});

test('mesh_remove_node falls back to local control-plane cleanup for degraded local worktree nodes when P2P relay is unavailable', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const directCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-remove-fallback',
      name: 'Remove Fallback Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-worktree-orphan',
        workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-orphan',
        repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-orphan',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
        isLocalWorktree: true,
        worktreeBranch: 'feat/orphan',
        clonedFromNodeId: 'node-source',
      }],
    },
    transport,
  };

  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    throw new Error("P2P DataChannel command 'remove_mesh_node' to daemon-remote timed out after 30s");
  };
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    directCalls.push({ command, args });
    if (command === 'get_mesh') return ctx.mesh;
    if (command === 'remove_mesh_node') return { success: true, removed: true, worktreeCleanup: { skipped: true, reason: 'worktree_path_missing' } };
    throw new Error(`unexpected direct command: ${command}`);
  };

  const text = await meshRemoveNode(ctx, { node_id: 'node-worktree-orphan', session_cleanup_mode: 'preserve' });
  const result = JSON.parse(text);

  assert.equal(result.success, true);
  assert.equal(result.removed, true);
  assert.equal(result.transportFallback.from, 'p2p_mesh_relay');
  assert.equal(result.transportFallback.to, 'local_control_plane');
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].command, 'remove_mesh_node');
  assert.equal(directCalls.length, 2);
  assert.equal(directCalls[0].command, 'get_mesh');
  assert.equal(directCalls[1].command, 'remove_mesh_node');
  assert.equal((directCalls[1].args.inlineMesh as any).id, 'mesh-remove-fallback');
  assert.equal(directCalls[1].args.sessionCleanupMode, 'preserve');
  assert.ok(!ctx.mesh.nodes.some(node => node.id === 'node-worktree-orphan'));
});

test('mesh_remove_node does not use local control-plane fallback for non-worktree P2P failures', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  let directCalls = 0;

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-remove-no-fallback',
      name: 'Remove No Fallback Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote-normal',
        workspace: '/repo-remote',
        repoRoot: '/repo-remote',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  transport.meshCommand = async () => {
    throw new Error("P2P DataChannel command 'remove_mesh_node' to daemon-remote timed out after 30s");
  };
  transport.command = async () => {
    directCalls += 1;
    throw new Error('direct fallback must not be used');
  };

  const text = await meshRemoveNode(ctx, { node_id: 'node-remote-normal' });
  const result = JSON.parse(text);

  assert.equal(result.success, false);
  assert.equal(result.code, 'p2p_unavailable');
  assert.equal(directCalls, 0);
  assert.ok(ctx.mesh.nodes.some(node => node.id === 'node-remote-normal'));
});

test('mesh_launch_session routes local worktree cloned from local source through local control plane without P2P relay', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const directCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];

  const ctx = {
    localDaemonId: 'daemon-local-runtime',
    localMachineId: 'mreg-local-machine',
    mesh: {
      id: 'mesh-local-worktree-launch',
      name: 'Local Worktree Launch Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        {
          id: 'node-source-local',
          workspace: '/repo',
          repoRoot: '/repo',
          daemonId: 'daemon-cloud-identity',
          machineId: 'mreg-local-machine',
          userOverrides: {},
          policy: { providerPriority: ['hermes-cli'] },
        },
        {
          id: 'node-worktree-a',
          workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-a',
          repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-a',
          daemonId: 'daemon-cloud-identity',
          userOverrides: {},
          policy: { providerPriority: ['hermes-cli'] },
          isLocalWorktree: true,
          worktreeBranch: 'feat/a',
          clonedFromNodeId: 'node-source-local',
        },
        {
          id: 'node-worktree-b',
          workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-b',
          repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-b',
          daemonId: 'daemon-cloud-identity',
          userOverrides: {},
          policy: { providerPriority: ['hermes-cli'] },
          isLocalWorktree: true,
          worktreeBranch: 'feat/b',
          clonedFromNodeId: 'node-source-local',
        },
      ],
    },
    transport,
  };

  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    throw new Error(`unexpected P2P relay for local worktree command: ${command}`);
  };
  const command = async (command: string, args: Record<string, unknown> = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    // The coordinator daemon decides locality (mesh_node_route): this daemon's
    // machine holds the source checkout and its worktrees — all served in-process.
    if (command === 'mesh_node_route') {
      return { success: true, routes: Object.fromEntries(ctx.mesh.nodes.map((n: any) => [n.id, { route: 'local', reason: 'checkout_on_this_machine' }])) };
    }
    directCalls.push({ command, args });
    if (command === 'launch_cli') {
      return { success: true, sessionId: (args as any).dir === '/repo-parent/.adhdev-worktrees/mesh/feat-a' ? 'session-a' : 'session-b' };
    }
    if (command === 'trigger_mesh_queue') return { success: true };
    throw new Error(`unexpected direct command: ${command}`);
  };
  (command as any).answersMeshNodeRoute = true;
  transport.command = command;

  const launchAText = await meshLaunchSession(ctx, { node_id: 'node-worktree-a', type: 'hermes-cli' });
  const launchBText = await meshLaunchSession(ctx, { node_id: 'node-worktree-b', type: 'hermes-cli' });
  const launchA = JSON.parse(launchAText);
  const launchB = JSON.parse(launchBText);

  assert.equal(launchA.sessionId, 'session-a');
  assert.equal(launchB.sessionId, 'session-b');
  assert.equal(relayCalls.length, 0);

  const launchCalls = directCalls.filter(call => call.command === 'launch_cli');
  assert.equal(launchCalls.length, 2);
  assert.equal(launchCalls[0].args.dir, '/repo-parent/.adhdev-worktrees/mesh/feat-a');
  assert.equal(launchCalls[1].args.dir, '/repo-parent/.adhdev-worktrees/mesh/feat-b');
  assert.equal((launchCalls[0].args.settings as any).meshNodeId, 'node-worktree-a');
  assert.equal((launchCalls[1].args.settings as any).meshNodeId, 'node-worktree-b');
});

test('mesh_launch_session still does not use local fallback when non-local worktree P2P relay is unavailable', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  let directLaunchCalls = 0;

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-launch-no-fallback',
      name: 'Launch No Fallback Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-worktree-launch-no-fallback',
        workspace: '/repo-parent/.adhdev-worktrees/mesh/feat-launch',
        repoRoot: '/repo-parent/.adhdev-worktrees/mesh/feat-launch',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
        isLocalWorktree: true,
        worktreeBranch: 'feat/launch',
        clonedFromNodeId: 'node-source',
      }],
    },
    transport,
  };

  transport.meshCommand = async (_daemonId, command) => {
    if (command === 'launch_cli' || command === 'git_status') {
      throw new Error("P2P DataChannel command 'launch_cli' to daemon-remote timed out after 30s");
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'launch_cli') directLaunchCalls += 1;
    throw new Error(`unexpected direct command: ${command}`);
  };

  const text = await meshLaunchSession(ctx, { node_id: 'node-worktree-launch-no-fallback', type: 'hermes-cli' });
  const result = JSON.parse(text);

  assert.equal(result.success, false);
  assert.equal(result.recoverable, true);
  assert.equal(result.code, 'p2p_timeout');
  assert.equal(result.transport, 'p2p');
  assert.equal(result.retryRecommended, true);
  assert.match(result.nextAction, /wait a moment.*retry/i);
  assert.match(result.noFallbackReason, /no cloud\/WS relay fallback/i);
  assert.equal(directLaunchCalls, 0);
});

test('mesh_checkpoint routes untracked checkpoint requests with the exact multiword message', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    if (command === 'git_checkpoint') {
      return {
        success: true,
        result: {
          success: true,
          checkpoint: {
            commit: 'abc123def456',
            message: 'adhdev: checkpoint checkpoint: rc21 fresh global repo mesh e2e smoke',
          },
        },
      };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    mesh: {
      id: 'mesh-checkpoint',
      name: 'Checkpoint Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-worktree',
        workspace: '/repo-parent/.adhdev-worktrees/mesh/checkpoint',
        repoRoot: '/repo-parent/.adhdev-worktrees/mesh/checkpoint',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: { canPush: true },
      }],
    },
    transport,
  };

  const checkpointText = await meshCheckpoint(ctx as any, {
    node_id: 'node-worktree',
    message: 'checkpoint: rc21 fresh global repo mesh e2e smoke',
  });

  assert.equal(JSON.parse(checkpointText).success, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].daemonId, 'daemon-source');
  assert.equal(calls[0].command, 'git_checkpoint');
  assert.deepEqual(calls[0].args, {
    workspace: '/repo-parent/.adhdev-worktrees/mesh/checkpoint',
    message: 'checkpoint: rc21 fresh global repo mesh e2e smoke',
    includeUntracked: true,
  });
});

test('mesh_launch_session explicit type overrides node providerPriority', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const localCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    // trigger_mesh_queue is coordinator-only and must run on the coordinator's
    // local IPC (transport.command), never relayed to the remote worker daemon.
    if (command === 'trigger_mesh_queue') {
      localCalls.push({ command, args });
      return { success: true, trigger: { success: true, claimed: true } };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    // MESH-LAUNCH-DUP-GUARD probes live status before launch; no existing mesh session here.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    calls.push({ daemonId, command, args });
    if (command === 'launch_cli') {
      return { success: true, sessionId: 'runtime-explicit', providerSessionId: 'provider-explicit' };
    }
    if (command === 'get_chat_debug_bundle') {
      return {
        success: true,
        result: {
          success: true,
          payload: {
            success: true,
            delivery: 'daemon_file',
            savedPath: '/tmp/adhdev-chat-debug-runtime-explicit.json',
            summary: { readChatTotalMessages: 88 },
          },
        },
      };
    }
    if (command === 'resolve_action') {
      return { success: true, buttonIndex: 0, button: 'Allow once' };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-provider-explicit',
      name: 'Provider Explicit',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-provider',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  const launchText = await meshLaunchSession(ctx as any, { node_id: 'node-provider', type: 'codex-cli' });
  const launch = JSON.parse(launchText);
  assert.equal(launch.sessionId, 'runtime-explicit');
  assert.equal(launch.resolvedProviderType, 'codex-cli');
  assert.equal(launch.providerSessionId, 'provider-explicit');
  // Only launch_cli is relayed to the remote worker daemon. trigger_mesh_queue
  // runs on the coordinator-local IPC (localCalls), not via meshCommand.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'launch_cli');
  assert.equal(calls[0].args.cliType, 'codex-cli');
  assert.deepEqual(localCalls.map(c => c.command), ['trigger_mesh_queue']);
  // The trigger names the just-launched session so the daemon can report a quota-refused claim (claimBlocked).
  assert.deepEqual(localCalls[0].args, {
    meshId: 'mesh-provider-explicit',
    launchedSession: { nodeId: 'node-provider', providerType: 'codex-cli', sessionId: 'runtime-explicit' },
  });

  const debugText = await meshReadDebug(ctx as any, { node_id: 'node-provider', session_id: 'runtime-explicit', tail: 12 });
  const debug = JSON.parse(debugText);
  assert.equal(debug.delivery, 'daemon_file');
  assert.equal(debug.savedPath, '/tmp/adhdev-chat-debug-runtime-explicit.json');
  assert.equal(calls[1].daemonId, 'daemon-source');
  assert.equal(calls[1].command, 'get_chat_debug_bundle');
  assert.deepEqual(calls[1].args, {
    sessionId: 'runtime-explicit',
    targetSessionId: 'runtime-explicit',
    workspace: '/repo',
    agentType: 'codex-cli',
    providerType: 'codex-cli',
    providerSessionId: 'provider-explicit',
    tailLimit: 12,
    delivery: 'daemon_file',
  });

  const approveText = await meshApprove(ctx as any, { node_id: 'node-provider', session_id: 'runtime-explicit', action: 'approve' });
  const approve = JSON.parse(approveText);
  assert.equal(approve.success, true);
  assert.equal(calls[2].daemonId, 'daemon-source');
  assert.equal(calls[2].command, 'resolve_action');
  assert.deepEqual(calls[2].args, {
    sessionId: 'runtime-explicit',
    targetSessionId: 'runtime-explicit',
    workspace: '/repo',
    agentType: 'codex-cli',
    providerType: 'codex-cli',
    providerSessionId: 'provider-explicit',
    action: 'approve',
  });
});

test('mesh_launch_session omitted type uses providerPriority detection and fails closed when none usable', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const localCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    // trigger_mesh_queue runs on the coordinator-local IPC, not relayed to the worker.
    if (command === 'trigger_mesh_queue') {
      localCalls.push({ command, args });
      return { success: true, trigger: { success: true, claimed: true } };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    // MESH-LAUNCH-DUP-GUARD probes live status before launch; no existing mesh session here.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    calls.push({ daemonId, command, args });
    if (command === 'detect_provider') {
      return { success: true, detected: args.providerType === 'hermes-cli', providerType: args.providerType };
    }
    if (command === 'launch_cli') {
      return { success: true, sessionId: 'runtime-auto', providerSessionId: 'provider-auto' };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const node = {
    id: 'node-provider',
    workspace: '/repo',
    repoRoot: '/repo',
    daemonId: 'daemon-source',
    userOverrides: {},
    policy: { providerPriority: ['codex-cli', 'hermes-cli'] },
  };
  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-provider-auto',
      name: 'Provider Auto',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [node],
    },
    transport,
  };

  const launchText = await meshLaunchSession(ctx as any, { node_id: 'node-provider' });
  const launch = JSON.parse(launchText);
  assert.equal(launch.sessionId, 'runtime-auto');
  assert.equal(launch.resolvedProviderType, 'hermes-cli');
  // trigger_mesh_queue is no longer relayed to the worker — it runs coordinator-local.
  assert.deepEqual(calls.map(call => call.command), ['detect_provider', 'detect_provider', 'launch_cli']);
  assert.deepEqual(localCalls.map(call => call.command), ['trigger_mesh_queue']);
  assert.equal(calls[0].args.providerType, 'codex-cli');
  assert.equal(calls[1].args.providerType, 'hermes-cli');
  assert.equal(calls[2].args.cliType, 'hermes-cli');

  calls.length = 0;
  node.policy.providerPriority = ['codex-cli'];
  const failedText = await meshLaunchSession(ctx as any, { node_id: 'node-provider' });
  const failed = JSON.parse(failedText);
  assert.equal(failed.success, false);
  assert.match(failed.error, /No usable provider detected/);
  assert.deepEqual(calls.map(call => call.command), ['detect_provider']);
});

test('mesh_status and mesh_list_nodes surface launch readiness when providerPriority is missing', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    if (command === 'git_status') {
      return { success: true, result: { success: true, result: { status: { isGitRepo: true, branch: 'main', modified: 0 } } } };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    mesh: {
      id: 'mesh-readiness',
      name: 'Readiness Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'node-missing-policy', workspace: '/repo/missing', repoRoot: '/repo/missing', daemonId: 'daemon-missing', userOverrides: {}, policy: {} },
        { id: 'node-ready-policy', workspace: '/repo/ready', repoRoot: '/repo/ready', daemonId: 'daemon-ready', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] } },
      ],
    },
    transport,
  };

  const statusText = await meshStatus(ctx as any);
  const status = JSON.parse(statusText);
  const missingStatus = status.nodes.find((node: any) => node.nodeId === 'node-missing-policy');
  const readyStatus = status.nodes.find((node: any) => node.nodeId === 'node-ready-policy');
  assert.equal(missingStatus.launchReady, false);
  assert.equal(missingStatus.launchBlockedReason, 'missing_provider_priority');
  assert.match(missingStatus.launchBlockedMessage, /pass type explicitly or configure node\.policy\.providerPriority/);
  assert.deepEqual(missingStatus.providerPriority, []);
  assert.equal(readyStatus.launchReady, true);
  assert.deepEqual(readyStatus.providerPriority, ['hermes-cli']);

  const listText = await meshListNodes(ctx as any);
  const listed = JSON.parse(listText);
  const missingList = listed.nodes.find((node: any) => node.nodeId === 'node-missing-policy');
  const readyList = listed.nodes.find((node: any) => node.nodeId === 'node-ready-policy');
  assert.equal(missingList.launchReady, false);
  assert.equal(missingList.launchBlockedReason, 'missing_provider_priority');
  assert.match(missingList.launchBlockedMessage, /pass type explicitly or configure node\.policy\.providerPriority/);
  assert.deepEqual(missingList.providerPriority, []);
  assert.equal(readyList.launchReady, true);
  assert.deepEqual(readyList.providerPriority, ['hermes-cli']);
});

test('mesh_status surfaces branch convergence follow-up for clean non-main branches and worktrees', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  // Coordinator-held git per node workspace (the daemon's node-git store).
  const heldGit = (workspace: string) => {
    if (workspace.endsWith('/main')) return { isGitRepo: true, branch: 'main', upstream: 'origin/main', upstreamStatus: 'fresh', ahead: 0, behind: 0, modified: 0 };
    if (workspace.endsWith('/feature')) return { isGitRepo: true, branch: 'fix/feature', upstream: 'origin/fix/feature', upstreamStatus: 'fresh', ahead: 0, behind: 0, modified: 0 };
    if (workspace.endsWith('/worktree')) return { isGitRepo: true, branch: 'fix/worktree', modified: 0 };
    throw new Error(`unexpected workspace: ${workspace}`);
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'mesh_status') return heldMeshStatusResponse(ctx.mesh, (node) => heldGit(String(node.workspace)));
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    mesh: {
      id: 'mesh-convergence',
      name: 'Convergence Mesh',
      repoIdentity: 'example/repo',
      defaultBranch: 'main',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'node-main', workspace: '/repo/main', repoRoot: '/repo/main', daemonId: 'daemon-main', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] } },
        { id: 'node-feature', workspace: '/repo/feature', repoRoot: '/repo/feature', daemonId: 'daemon-feature', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] } },
        { id: 'node-worktree', workspace: '/repo/worktree', repoRoot: '/repo/worktree', daemonId: 'daemon-worktree', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] }, isLocalWorktree: true, worktreeBranch: 'fix/worktree' },
      ],
    },
    transport,
  };

  const statusText = await meshStatus(ctx as any);
  const status = JSON.parse(statusText);
  const main = status.nodes.find((node: any) => node.nodeId === 'node-main');
  const feature = status.nodes.find((node: any) => node.nodeId === 'node-feature');
  const worktree = status.nodes.find((node: any) => node.nodeId === 'node-worktree');

  assert.equal(main.branchConvergence.status, 'merged_to_main');
  assert.equal(main.branchConvergence.needsConvergence, false);
  assert.equal(feature.branchConvergence.status, 'pushed_feature_branch_needs_merge');
  assert.equal(feature.branchConvergence.needsConvergence, true);
  // Compact mode drops branchConvergence.nextStep once the identical sentence is
  // already present in nextStepHints[] (mesh-compact.ts dedup) — assert on the
  // hint instead of the now-elided duplicate copy.
  assert.match(feature.nextStepHints.join(' '), /Merging is the next step only when the request or the done criteria include landing/);
  assert.doesNotMatch(feature.nextStepHints.join(' '), /do not report the task as fully complete/);
  assert.doesNotMatch(feature.nextStepHints.join(' '), /mesh_refine_node/);
  assert.equal(feature.branchConvergence.nextStep, undefined);
  assert.equal(worktree.branchConvergence.status, 'cleanup_candidate');
  assert.equal(worktree.branchConvergence.needsConvergence, true);
  assert.match(worktree.nextStepHints.join(' '), /Report cleanup_candidate/);
  assert.doesNotMatch(worktree.nextStepHints.join(' '), /mesh_refine_node/);
  assert.equal(worktree.branchConvergence.nextStep, undefined);

  assert.equal(status.branchConvergenceSummary.needsFollowUp, true);
  assert.equal(status.branchConvergenceSummary.unresolvedCount, 2);
  assert.deepEqual(
    status.branchConvergenceSummary.followUps.map((item: any) => [item.nodeId, item.status]),
    [
      ['node-feature', 'pushed_feature_branch_needs_merge'],
      ['node-worktree', 'cleanup_candidate'],
    ],
  );
  assert.ok(feature.nextStepHints.some((hint: string) => hint.includes('pushed_feature_branch_needs_merge')));
  assert.ok(worktree.nextStepHints.some((hint: string) => hint.includes('done criteria include landing')));
});

test('mesh_status blocks convergence when the held upstream freshness is unverified — without a live git probe', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const heldGit = (workspace: string) => {
    if (workspace.endsWith('/main')) return { isGitRepo: true, branch: 'main', upstream: 'origin/main', upstreamStatus: 'stale', ahead: 0, behind: 0, upstreamFetchError: 'timeout', modified: 0 };
    if (workspace.endsWith('/feature')) return { isGitRepo: true, branch: 'fix/feature', upstream: 'origin/fix/feature', upstreamStatus: 'stale', ahead: 0, behind: 0, upstreamFetchError: 'timeout', modified: 0 };
    throw new Error(`unexpected workspace: ${workspace}`);
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'mesh_status') return heldMeshStatusResponse(ctx.mesh, (node) => heldGit(String(node.workspace)));
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    mesh: {
      id: 'mesh-upstream-freshness',
      name: 'Freshness Mesh',
      repoIdentity: 'example/repo',
      defaultBranch: 'main',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [
        { id: 'node-main', workspace: '/repo/main', repoRoot: '/repo/main', daemonId: 'daemon-main', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] } },
        { id: 'node-feature', workspace: '/repo/feature', repoRoot: '/repo/feature', daemonId: 'daemon-feature', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] } },
      ],
    },
    transport,
  };

  const statusText = await meshStatus(ctx as any);
  const status = JSON.parse(statusText);
  const main = status.nodes.find((node: any) => node.nodeId === 'node-main');
  const feature = status.nodes.find((node: any) => node.nodeId === 'node-feature');

  assert.equal(main.branchConvergence.reason, 'default_branch_upstream_unverified');
  assert.equal(main.branchConvergence.status, 'blocked_review');
  assert.equal(feature.branchConvergence.reason, 'feature_branch_upstream_unverified');
  assert.equal(feature.branchConvergence.status, 'blocked_review');
  assert.deepEqual(calls.filter(call => call.command === 'git_status'), [], 'mesh_status never probes node git live');
});

test('mesh_git_status source requests refreshed upstream truth', () => {
  // meshGitStatus moved into the git-domain file when mesh-tools.ts was split into a barrel.
  const source = readFileSync(join(new URL('../src/tools/mesh-tools-git.ts', import.meta.url).pathname), 'utf8');
  assert.match(source, /refreshUpstream: true,/);
});



test('mesh_read_chat forwards cached provider metadata after launch', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    if (command === 'launch_cli') {
      return { success: true, id: 'runtime-cached', providerSessionId: 'provider-cached' };
    }
    if (command === 'read_chat') {
      return {
        success: true,
        result: {
          success: true,
          result: {
            requestId: 'msg-read-chat',
            success: true,
            source: 'mesh',
            status: 'idle',
            messages: [{ role: 'assistant', content: 'delegated result' }],
            providerSessionId: args.providerSessionId,
          },
        },
      };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: 'mesh-provider-cache',
      name: 'Provider Cache',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-provider',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  await meshLaunchSession(ctx as any, { node_id: 'node-provider', type: 'hermes-cli' });
  const readText = await meshReadChat(ctx as any, { node_id: 'node-provider', session_id: 'runtime-cached', tail: 5 });
  const readPayload = JSON.parse(readText);
  const firstReadCall = calls.find((call) => call.command === 'read_chat');
  assert.ok(firstReadCall);
  assert.equal(firstReadCall.args.agentType, 'hermes-cli');
  assert.equal(firstReadCall.args.providerType, 'hermes-cli');
  assert.equal(firstReadCall.args.providerSessionId, 'provider-cached');
  assert.equal(firstReadCall.args.workspace, '/repo');
  assert.equal(firstReadCall.args.tailLimit, 5);
  assert.equal(readPayload.success, true);
  assert.equal(readPayload.status, 'idle');
  // Default compact: the lone assistant bubble === summary, deduped to a stub (leak #1).
  assert.deepEqual(readPayload.messages, [{ role: 'assistant', content: '', _sameAsSummary: true }]);
  assert.equal(readPayload.summary, 'delegated result');
  assert.equal(readPayload.providerSessionId, 'provider-cached');

  await meshReadChat(ctx as any, { node_id: 'node-provider', session_id: 'runtime-cached', provider_session_id: 'provider-explicit-read' });
  const readCalls = calls.filter((call) => call.command === 'read_chat');
  assert.equal(readCalls[1].args.providerSessionId, 'provider-explicit-read');
});

test('mesh_read_chat resolves a completed Codex worker provider transcript instead of same-workspace coordinator history', async () => {
  const meshId = `mesh-codex-worker-transcript-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const workerSessionId = 'e76fdbbf-2a65-4498-a925-d2ffe881a433';
  const workerProviderSessionId = '019e6dcf-7e35-7c22-be8d-b230f182f7e8';
  const coordinatorSessionId = 'coordinator-root-runtime-session';
  const coordinatorProviderSessionId = '019e6dcc-9aae-7dc2-97bd-c5223e111199';

  seedLocalRecord(meshId, {
    kind: 'task_completed',
    nodeId: 'node-codex',
    sessionId: workerSessionId,
    providerType: 'codex-cli',
    payload: {
      providerSessionId: workerProviderSessionId,
      finalSummary: 'worker summary',
    },
  });
  seedLocalRecord(meshId, {
    kind: 'task_completed',
    nodeId: 'node-codex',
    sessionId: coordinatorSessionId,
    providerType: 'codex-cli',
    payload: {
      providerSessionId: coordinatorProviderSessionId,
      finalSummary: 'coordinator/root transcript',
    },
  });

  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    calls.push({ daemonId, command, args });
    if (command === 'read_chat') {
      if (args.providerSessionId !== workerProviderSessionId) {
        return {
          success: true,
          result: {
            success: true,
            status: 'idle',
            providerSessionId: coordinatorProviderSessionId,
            messages: [{ role: 'assistant', content: 'coordinator/root transcript' }],
          },
        };
      }
      return {
        success: true,
        result: {
          success: true,
          status: 'idle',
          providerSessionId: workerProviderSessionId,
          messages: [{ role: 'assistant', content: 'worker summary' }],
        },
      };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: meshId,
      name: 'Codex Worker Transcript',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-codex',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: { providerPriority: ['codex-cli'] },
      }],
    },
    transport,
  };

  const readText = await meshReadChat(ctx as any, { node_id: 'node-codex', session_id: workerSessionId, compact: true });
  const readPayload = JSON.parse(readText);
  const readCall = calls.find((call) => call.command === 'read_chat');

  assert.ok(readCall);
  assert.equal(readCall.args.targetSessionId, workerSessionId);
  assert.equal(readCall.args.providerSessionId, workerProviderSessionId);
  assert.equal(readCall.args.agentType, 'codex-cli');
  assert.equal(readCall.args.providerType, 'codex-cli');
  assert.equal(readPayload.providerSessionId, workerProviderSessionId);
  assert.equal(readPayload.summary, 'worker summary');
  assert.doesNotMatch(readText, /coordinator\/root transcript/);
});

test('mesh_read_chat compact mode filters tool/internal chatter and returns the final assistant summary', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    if (command === 'read_chat') {
      return {
        success: true,
        result: {
          success: true,
          status: 'idle',
          messages: [
            { role: 'user', content: 'do the task' },
            { role: 'assistant', kind: 'tool', content: 'terminal output bubble' },
            { role: 'tool', content: 'raw tool result' },
            { role: 'assistant', kind: 'debug', content: 'internal status trace' },
            { role: 'assistant', content: 'Final summary: implemented V1 and tests pass' },
          ],
        },
      };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const ctx = {
    mesh: {
      id: 'mesh-compact-read',
      name: 'Compact Read',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-compact',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  const readText = await meshReadChat(ctx as any, {
    node_id: 'node-compact',
    session_id: 'runtime-compact',
    compact: true,
  } as any);
  const payload = JSON.parse(readText);

  assert.equal(payload.compact, true);
  assert.equal(payload.totalMessages, 5);
  assert.equal(payload.messages.length, 2);
  // Leak #1: the final assistant bubble === summary, so its body is deduped to a
  // content-free stub; the report text lives once in `summary`.
  assert.deepEqual(payload.messages.map((m: any) => m.content), [
    'do the task',
    '',
  ]);
  assert.equal(payload.messages[payload.messages.length - 1]._sameAsSummary, true);
  assert.equal(payload.summary, 'Final summary: implemented V1 and tests pass');
  // The summary body appears exactly once across the whole payload.
  assert.equal(readText.split('Final summary: implemented V1 and tests pass').length - 1, 1);
});

test('mesh_read_chat compact removed-node recovery returns ledger summary without duplicating it in messages', async () => {
  const meshId = `mesh-removed-summary-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const longSummary = `Recovered summary ${'x'.repeat(900)}`;
  seedLocalRecord(meshId, {
    kind: 'task_completed',
    nodeId: 'node-removed',
    sessionId: 'session-finished',
    providerType: 'hermes-cli',
    payload: { providerSessionId: 'provider-finished', finalSummary: longSummary },
  });
  seedLocalRecord(meshId, {
    kind: 'node_removed',
    nodeId: 'node-removed',
    payload: { sessionCleanupMode: 'stop_and_delete' },
  });

  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') {
      return { success: true, mesh: { id: meshId, name: 'Removed Read', nodes: [], updatedAt: new Date().toISOString() } };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };

  const text = await meshReadChat({
    mesh: {
      id: meshId,
      name: 'Removed Read',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [],
    },
    transport,
  } as any, { node_id: 'node-removed', session_id: 'session-finished', compact: true });
  const payload = JSON.parse(text);

  assert.equal(payload.success, true);
  assert.equal(payload.recoveredFromLedger, true);
  assert.equal(payload.summary, longSummary);
  assert.equal(payload.messages.length, 1);
  // The recovered summary must NOT be duplicated in the message bubble (leak #1):
  // the bubble is a content-free stub flagged _sameAsSummary; body lives in summary.
  assert.equal(payload.messages[0].content, '');
  assert.equal(payload.messages[0]._sameAsSummary, true);
  // The 900-char summary appears exactly once in the serialized payload.
  assert.equal(text.split(longSummary).length - 1, 1);
  assert.equal(payload.providerSessionId, 'provider-finished');
});

test('mesh_read_chat returns recoverable completion context instead of throwing for removed node', async () => {
  const meshId = `mesh-removed-read-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  seedLocalRecord(meshId, {
    kind: 'session_launched',
    nodeId: 'node-removed',
    sessionId: 'session-finished',
    providerType: 'hermes-cli',
    payload: { providerSessionId: 'provider-finished' },
  });
  seedLocalRecord(meshId, {
    kind: 'task_completed',
    nodeId: 'node-removed',
    sessionId: 'session-finished',
    providerType: 'hermes-cli',
    payload: { providerSessionId: 'provider-finished' },
  });
  seedLocalRecord(meshId, {
    kind: 'node_removed',
    nodeId: 'node-removed',
    payload: { sessionCleanupMode: 'stop_and_delete' },
  });

  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') {
      return { success: true, mesh: { id: meshId, name: 'Removed Read', nodes: [], updatedAt: new Date().toISOString() } };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };

  const text = await meshReadChat({
    mesh: {
      id: meshId,
      name: 'Removed Read',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [],
    },
    transport,
  } as any, { node_id: 'node-removed', session_id: 'session-finished', compact: true });
  const payload = JSON.parse(text);
  assert.equal(payload.success, false);
  assert.equal(payload.recoverable, true);
  assert.equal(payload.code, 'mesh_removed_node_transcript_unavailable');
  assert.equal(payload.nodeId, 'node-removed');
  assert.equal(payload.sessionId, 'session-finished');
  assert.equal(payload.ledger.taskCompletedFound, true);
  assert.equal(payload.ledger.nodeRemovedFound, true);
  assert.equal(payload.ledger.providerSessionId, 'provider-finished');
  assert.match(payload.nextSteps[0], /provider_session_id/);
});

test('mesh_send_task dedupes rapid identical node/session/message dispatch retries', async () => {
  const meshId = `mesh-dedupe-send-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  let agentCommandCalls = 0;
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{
              id: 'session-a',
              providerType: 'hermes-cli',
              status: 'idle',
              settings: {
                meshNodeFor: meshId,
                meshNodeId: 'node-remote',
                meshCoordinatorDaemonId: 'daemon-local',
              },
            }],
          },
        },
      };
    }
    if (command === 'agent_command') {
      agentCommandCalls += 1;
      return { success: true };
    }
    throw new Error(`unexpected mesh command: ${command}`);
  };
  const ctx = {
    localDaemonId: 'daemon-local',
    mesh: {
      id: meshId,
      name: 'Dedupe Send',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-remote',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-remote',
        userOverrides: {},
        policy: { providerPriority: ['hermes-cli'] },
      }],
    },
    transport,
  };

  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const first = JSON.parse(await meshSendTask(ctx as any, { node_id: 'node-remote', session_id: 'session-a', message: 'same task',
    task_mode: 'live_debug_readonly', // Exercise relay/session behavior without claiming remote write attestation.
    difficulty: 'medium',
}));
  const second = JSON.parse(await meshSendTask(ctx as any, { node_id: 'node-remote', session_id: 'session-a', message: 'same task',
    task_mode: 'live_debug_readonly', // Exercise relay/session behavior without claiming remote write attestation.
    difficulty: 'medium',
}));

  assert.equal(first.success, true);
  assert.equal(second.success, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.dispatched, false);
  assert.equal(agentCommandCalls, 1);
});

test('mesh_view_queue annotates stale assigned tasks and historical task metadata', async () => {
  const meshId = `mesh-stale-queue-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const staleUpdatedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const completedAt = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000).toISOString();
  const queuePath = join(getLedgerDir(), `${meshId}.queue.json`);
  writeFileSync(queuePath, JSON.stringify([
    {
      id: 'task-stale-assigned',
      meshId,
      message: 'old task still assigned',
      status: 'assigned',
      targetNodeId: 'node-old',
      targetSessionId: 'session-old',
      assignedNodeId: 'node-old',
      assignedSessionId: 'session-old',
      createdAt: staleUpdatedAt,
      updatedAt: staleUpdatedAt,
    },
    {
      id: 'task-live-assigned',
      meshId,
      message: 'live old task still assigned',
      status: 'assigned',
      targetNodeId: 'node-live',
      targetSessionId: 'session-live',
      assignedNodeId: 'node-live',
      assignedSessionId: 'session-live',
      createdAt: staleUpdatedAt,
      updatedAt: staleUpdatedAt,
    },
    {
      id: 'task-completed',
      meshId,
      message: 'done task',
      status: 'completed',
      targetNodeId: 'node-old',
      createdAt: completedAt,
      updatedAt: completedAt,
    },
  ], null, 2));

  const payload = JSON.parse(await meshViewQueue({
    mesh: {
      id: meshId,
      name: 'Stale Queue',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-live',
        workspace: '/repo',
        sessions: [{ id: 'session-live', status: 'idle' }],
        policy: {},
        userOverrides: {},
      }],
    },
    // C-W9a: only the daemon's store IPC answers; every other command fails like the
    // bare `{}` transport this test used before (the live probe must not "succeed").
    transport: { command: async (c: string, a?: Record<string, unknown>) => { if (isTurnIpcCommand(c)) return answerTurnIpc(c, a ?? {}); throw new Error(`no transport for ${c}`); } } as any,
    // Historical row arrays are the verbose payload; compact (default) drops them.
  } as any, { verbose: true }));

  assert.equal(payload.success, true);
  assert.equal(payload.payloadMode, 'full');
  assert.deepEqual(payload.sourceOfTruth.activeStatuses, ['pending', 'assigned']);
  assert.deepEqual(payload.sourceOfTruth.historicalStatuses, ['completed', 'blocked', 'failed', 'cancelled']);
  assert.equal(payload.summary.totalCount, 3);
  assert.equal(payload.visibleSummary.totalCount, 3);
  // activeCounts track the raw assigned workset; staleAssignedCount is a separate diagnostic
  // (do not subtract uncertain/stale writers to make active look greener).
  assert.deepEqual(payload.activeCounts, { pending: 0, assigned: 2 });
  assert.deepEqual(payload.summary.rawActiveCounts, { pending: 0, assigned: 2 });
  assert.deepEqual(payload.historicalCounts, { completed: 1, blocked: 0, failed: 0, cancelled: 0 });
  assert.deepEqual(payload.visibleActiveCounts, { pending: 0, assigned: 2 });
  assert.deepEqual(payload.visibleHistoricalCounts, { completed: 1, blocked: 0, failed: 0, cancelled: 0 });
  assert.equal(payload.activeCount, 2);
  assert.equal(payload.historicalCount, 1);
  assert.equal(payload.staleAssignedCount, 1);
  assert.equal(payload.staleAssignedTasks[0].id, 'task-stale-assigned');
  assert.equal(payload.queueMaintenance.readOnly, true);
  assert.equal(payload.queueMaintenance.mutationPerformed, false);
  assert.equal(payload.queueMaintenance.staleAssignedCount, 1);
  assert.equal(payload.queueMaintenance.oldHistoricalRecordCount, 1);
  assert.equal(payload.queueMaintenance.cleanupCandidateCount, 2);
  assert.deepEqual(payload.queueMaintenance.cleanupCandidates.map((task: any) => task.cleanupClass).sort(), ['old_historical_record', 'stale_assigned']);
  assert.equal(payload.queue[0].taskStatus, 'assigned');
  assert.equal(payload.queue[0].activeTaskId, 'task-stale-assigned');
  assert.equal(payload.queue[0].staleAssigned, true);
  assert.equal(payload.queue[1].taskStatus, 'assigned');
  assert.equal(payload.queue[1].staleAssigned, undefined);
  assert.equal(payload.queue[2].isHistorical, true);
  assert.equal(payload.queue[2].completedAt, completedAt);

  const filteredPayload = JSON.parse(await meshViewQueue({
    mesh: payload.filter ? {
      id: meshId,
      name: 'Stale Queue',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-live',
        workspace: '/repo',
        sessions: [{ id: 'session-live', status: 'idle' }],
        policy: {},
        userOverrides: {},
      }],
    } : undefined,
    // C-W9a: only the daemon's store IPC answers; every other command fails like the
    // bare `{}` transport this test used before (the live probe must not "succeed").
    transport: { command: async (c: string, a?: Record<string, unknown>) => { if (isTurnIpcCommand(c)) return answerTurnIpc(c, a ?? {}); throw new Error(`no transport for ${c}`); } } as any,
  } as any, { status: ['failed', 'completed'], verbose: true }));
  assert.equal(filteredPayload.success, true);
  assert.deepEqual(filteredPayload.activeCounts, { pending: 0, assigned: 2 });
  assert.deepEqual(filteredPayload.visibleActiveCounts, { pending: 0, assigned: 0 });
  assert.deepEqual(filteredPayload.visibleHistoricalCounts, { completed: 1, blocked: 0, failed: 0, cancelled: 0 });
  assert.equal(filteredPayload.staleAssignedCount, 1);
  assert.equal(filteredPayload.queue.length, 1);
  assert.equal(filteredPayload.historicalQueue.length, 1);
  assert.equal(filteredPayload.historicalQueue[0].id, 'task-completed');
});

// QUEUE-GHOST-VISIBILITY: annotateQueueStaleness previously judged an 'assigned'
// task stale purely from the persisted mesh snapshot (mesh.nodes[].sessions), which
// can be out of date. mesh_view_queue now live-probes each node first and only lets
// a *verified* absence corroborate staleness for the session-mismatch branch (the
// node-missing-from-snapshot branch is untouched). These three tests pin: (1) a
// verified-live probe confirming the session is gone still flags stale (injection),
// (2) a probe that FAILS must never be treated as evidence of absence — the row
// must not be flagged stale (false-positive guard), and (3) reverting the fix (by
// simulating the old snapshot-only behavior) makes the false-positive case go red,
// proving the gate is load-bearing and not a no-op.
test('mesh_view_queue: verified-live probe confirming session gone flags the row stale', async () => {
  const meshId = `mesh-stale-verified-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const staleUpdatedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const queuePath = join(getLedgerDir(), `${meshId}.queue.json`);
  writeFileSync(queuePath, JSON.stringify([
    {
      id: 'task-verified-gone',
      meshId,
      message: 'assigned to a node whose live probe confirms the session is gone',
      status: 'assigned',
      targetNodeId: 'node-a',
      targetSessionId: 'session-gone',
      assignedNodeId: 'node-a',
      assignedSessionId: 'session-gone',
      createdAt: staleUpdatedAt,
      updatedAt: staleUpdatedAt,
    },
  ], null, 2));

  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  // Local control-plane node ⇒ commandForNode routes through transport.command.
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => { throw new Error('unexpected meshCommand'); };

  const payload = JSON.parse(await meshViewQueue({
    mesh: {
      id: meshId,
      name: 'Verified Stale Queue',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-a',
        workspace: '/repo',
        // Persisted snapshot still lists the session as present — only the live
        // probe (stubbed above to return zero sessions) knows it's gone.
        sessions: [{ id: 'session-gone', status: 'idle' }],
        policy: {},
        userOverrides: {},
      }],
    },
    transport,
  } as any, { verbose: true }));

  assert.equal(payload.success, true);
  assert.equal(payload.staleAssignedCount, 1, 'verified-live absence must flag the row stale');
  assert.equal(payload.staleAssignedTasks[0].id, 'task-verified-gone');
});

test('mesh_view_queue: a failed live probe must NOT be treated as evidence the session is gone', async () => {
  const meshId = `mesh-stale-probe-fail-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const staleUpdatedAt = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString();
  const queuePath = join(getLedgerDir(), `${meshId}.queue.json`);
  writeFileSync(queuePath, JSON.stringify([
    {
      id: 'task-probe-failed',
      meshId,
      message: 'assigned to a node whose live probe errors out (relay hiccup, offline peer, etc)',
      status: 'assigned',
      targetNodeId: 'node-a',
      targetSessionId: 'session-live',
      assignedNodeId: 'node-a',
      assignedSessionId: 'session-live',
      createdAt: staleUpdatedAt,
      updatedAt: staleUpdatedAt,
    },
  ], null, 2));

  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_status_metadata') throw new Error('simulated relay/offline-peer failure');
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => { throw new Error('unexpected meshCommand'); };

  const payload = JSON.parse(await meshViewQueue({
    mesh: {
      id: meshId,
      name: 'Probe Failure Queue',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-a',
        workspace: '/repo',
        // Persisted snapshot's session set does not include 'session-live' (e.g. it
        // was recorded under a different key), which is exactly the ambiguous case a
        // failed probe must not be allowed to resolve in favor of "stale".
        sessions: [],
        policy: {},
        userOverrides: {},
      }],
    },
    transport,
  } as any, { verbose: true }));

  assert.equal(payload.success, true);
  assert.equal(payload.staleAssignedCount, 0, 'a failed probe must not manufacture staleness evidence');
  assert.equal((payload.staleAssignedTasks || []).length, 0);
});

test('mesh_view_queue: reverting the live-probe gate (snapshot-only staleness) makes the probe-failure case red', () => {
  // This test does not call the fixed meshViewQueue path — it directly re-derives
  // the OLD (pre-fix) staleness verdict from the same fixture as the false-positive
  // test above, to prove that test is not vacuously green. Before the fix,
  // annotateQueueStaleness only had `mesh.nodes[].sessions` (no live-verified
  // evidence) to go on, so a persisted snapshot with an empty session list WOULD
  // flag the row stale — i.e. exactly the false positive the fix prevents.
  const task = {
    id: 'task-probe-failed',
    status: 'assigned',
    assignedNodeId: 'node-a',
    assignedSessionId: 'session-live',
    updatedAt: new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(),
  };
  const meshSnapshot = {
    nodes: [{ id: 'node-a', sessions: [] }],
  };
  // Re-implement the pre-fix predicate inline (nodeId present in snapshot, but the
  // snapshot's session set for that node does not contain the assigned session).
  const nodeIds = new Set(meshSnapshot.nodes.map(n => n.id));
  const nodeSessionIds = new Map(meshSnapshot.nodes.map(n => [n.id, new Set((n.sessions || []).map((s: any) => s.id))]));
  const oldStaleReason = (() => {
    if (task.assignedNodeId && nodeIds.size > 0 && !nodeIds.has(task.assignedNodeId)) {
      return 'assigned node is not present in the current mesh snapshot';
    }
    if (task.assignedNodeId && task.assignedSessionId && nodeSessionIds.has(task.assignedNodeId)
      && !nodeSessionIds.get(task.assignedNodeId)!.has(task.assignedSessionId)) {
      return 'assigned session is not live on the assigned node';
    }
    return undefined;
  })();
  assert.equal(oldStaleReason, 'assigned session is not live on the assigned node',
    'sanity check: the pre-fix predicate WOULD have flagged this as stale, confirming the fix (verified-only) is load-bearing');
});

test('mesh_view_queue: startup race — a just-assigned task whose worker session has not registered yet is NOT flagged stale', async () => {
  // Remote launch is async: the queue row is stamped with assignedNodeId/assignedSessionId
  // at dispatch time, but the worker session may not have registered with the daemon yet
  // (relay + provider boot latency). A live probe run inside that window can legitimately
  // come back verified-empty for a perfectly healthy task. The startup grace window must
  // hold this off, even though the probe IS verified (unlike the false-positive test above,
  // which covers a FAILED probe).
  const meshId = `mesh-stale-startup-race-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const justAssignedAt = new Date().toISOString(); // dispatched "now" — well inside the grace window
  const queuePath = join(getLedgerDir(), `${meshId}.queue.json`);
  writeFileSync(queuePath, JSON.stringify([
    {
      id: 'task-just-dispatched',
      meshId,
      message: 'freshly dispatched to a worker whose session has not registered yet',
      status: 'assigned',
      targetNodeId: 'node-a',
      targetSessionId: 'session-not-yet-registered',
      assignedNodeId: 'node-a',
      assignedSessionId: 'session-not-yet-registered',
      createdAt: justAssignedAt,
      updatedAt: justAssignedAt,
    },
  ], null, 2));

  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    // Verified probe, but the new session genuinely hasn't shown up yet.
    if (command === 'get_status_metadata') return { success: true, status: { sessions: [] } };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => { throw new Error('unexpected meshCommand'); };

  const payload = JSON.parse(await meshViewQueue({
    mesh: {
      id: meshId,
      name: 'Startup Race Queue',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-a',
        workspace: '/repo',
        sessions: [],
        policy: {},
        userOverrides: {},
      }],
    },
    transport,
  } as any, { verbose: true }));

  assert.equal(payload.success, true);
  assert.equal(payload.staleAssignedCount, 0, 'a just-dispatched task must survive the startup grace window even with a verified-empty probe');
});

test('mesh_clone_node upserts clone returned through payload-wrapped live relay shape before immediate resolver use', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const staleSourceNode = { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} };
  const cloneNode = {
    id: 'node-live-worktree',
    workspace: '/repo-parent/.adhdev-worktrees/mesh/smoke-live-shape',
    repoRoot: '/repo-parent/.adhdev-worktrees/mesh/smoke-live-shape',
    daemonId: 'daemon-source',
    userOverrides: {},
    policy: {},
    isLocalWorktree: true,
    worktreeBranch: 'smoke/live-shape',
    clonedFromNodeId: 'node-source',
  };

  let daemonMeshNodes = [staleSourceNode];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') {
      return {
        success: true,
        mesh: {
          id: 'mesh-live-payload-relay',
          name: 'Live Payload Relay',
          nodes: daemonMeshNodes,
          updatedAt: new Date().toISOString(),
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    // Clone preflight (Git-aware onboarding planner) runs before clone_mesh_node;
    // answer it ahead of the recorder so the asserted calls[] stay on the clone path.
    if (command === 'plan_mesh_onboarding') return { success: true, plan: { operation: 'clone_worktree' } };
    calls.push({ daemonId, command, args });
    if (command === 'clone_mesh_node') {
      daemonMeshNodes = [staleSourceNode, cloneNode];
      return {
        success: true,
        result: {
          success: true,
          messageId: 'msg-live-clone',
          // Fresh cloud relay command_result payloads can expose the daemon
          // command payload under payload instead of another result key.
          payload: {
            requestId: 'req-live-clone',
            success: true,
            source: 'mesh',
            payload: {
              success: true,
              node: cloneNode,
              worktreePath: cloneNode.workspace,
              branch: 'smoke/live-shape',
            },
          },
        },
      };
    }
    if (command === 'git_status') return {
      success: true,
      result: { success: true, result: { status: { isGitRepo: true, branch: 'smoke/live-shape', modified: 0 } } },
    };
    if (command === 'git_diff_summary') return {
      success: true,
      result: { success: true, result: { diffSummary: { files: [], totalInsertions: 0, totalDeletions: 0 } } },
    };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const mesh = {
    id: 'mesh-live-payload-relay',
    name: 'Live Payload Relay',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [staleSourceNode],
  };
  const ctx = { mesh, transport };

  const cloneText = await meshCloneNode(ctx as any, { source_node_id: 'node-source', branch: 'smoke/live-shape' });
  assert.equal(JSON.parse(cloneText).success, true);
  assert.ok(ctx.mesh.nodes.some(node => node.id === 'node-live-worktree'), 'clone response node should be live-upserted into ctx.mesh');

  const statusText = await meshGitStatus(ctx as any, { node_id: 'node-live-worktree' });
  const status = JSON.parse(statusText);
  assert.equal(status.nodeId, 'node-live-worktree', 'immediate mesh_git_status should resolve returned clone node without relying on stale get_mesh');
  assert.equal(status.status.branch, 'smoke/live-shape');
  assert.deepEqual(status.diff.files, []);
  assert.equal(calls[0].command, 'clone_mesh_node');
  assert.equal(calls[1].command, 'git_status');
  assert.equal(calls[2].command, 'git_diff_summary');
});

test('mesh_git_status and mesh_remove_node refresh ctx.mesh from daemon cache when node was added by clone in another MCP process', async () => {
  // Simulates the live bug: clone_mesh_node ran in a different MCP server process,
  // so the new node exists in the daemon's inlineMeshCache but not in this process's ctx.mesh.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const newNode = {
    id: 'node-worktree-new',
    workspace: '/repo/.adhdev-worktrees/mesh/test-branch',
    repoRoot: '/repo/.adhdev-worktrees/mesh/test-branch',
    daemonId: 'daemon-source',
    userOverrides: {},
    policy: {},
    isLocalWorktree: true,
    worktreeBranch: 'test/branch',
    clonedFromNodeId: 'node-source',
  };

  const meshCommands: string[] = [];
  // Daemon has the new node in its cache (get_mesh returns it)
  transport.command = async (cmd, args = {}) => {
    if (cmd === 'remove_mesh_node') {
      assert.equal(args.nodeId, 'node-worktree-new');
      assert.equal(args.meshId, 'mesh-stale');
      return { success: true, removed: true };
    }
    if (isTurnIpcCommand(cmd)) return answerTurnIpc(cmd, args ?? {} as Record<string, unknown>);
    if (cmd === 'get_mesh') {
      return {
        success: true,
        mesh: {
          id: 'mesh-stale',
          name: 'Stale Mesh',
          nodes: [
            { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} },
            newNode,
          ],
          updatedAt: new Date().toISOString(),
        },
      };
    }
    // The coordinator daemon holds the clone's git (mesh_status reads it, no live probe).
    if (cmd === 'mesh_status') {
      return heldMeshStatusResponse({ nodes: [newNode] }, () => ({
        isGitRepo: true, branch: 'test/branch', staged: 0, modified: 1, untracked: 0, deleted: 0, renamed: 0,
        hasConflicts: false, conflictFiles: [],
      }));
    }
    throw new Error(`unexpected direct command: ${cmd}`);
  };
  transport.meshCommand = async (daemonId, command) => {
    meshCommands.push(command);
    if (command === 'git_status') return {
      success: true,
      result: {
        success: true,
        result: {
          status: {
            workspace: '/repo/.adhdev-worktrees/mesh/test-branch',
            repoRoot: '/repo/.adhdev-worktrees/mesh/test-branch',
            isGitRepo: true,
            branch: 'test/branch',
            staged: 0,
            modified: 1,
            untracked: 0,
            deleted: 0,
            renamed: 0,
            hasConflicts: false,
            conflictFiles: [],
          },
        },
      },
    };
    if (command === 'git_diff_summary') return {
      success: true,
      result: {
        success: true,
        result: {
          diffSummary: { files: [{ path: 'changed.ts', status: 'modified' }], totalInsertions: 2, totalDeletions: 0 },
        },
      },
    };
    if (command === 'remove_mesh_node') return { success: true, removed: true };
    throw new Error(`unexpected mesh command: ${command}`);
  };

  // ctx.mesh does NOT have node-worktree-new (stale snapshot from process start)
  const mesh = {
    id: 'mesh-stale',
    name: 'Stale Mesh',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [
      { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} },
    ],
  };
  const ctx = { mesh, transport };

  // mesh_status and mesh_list_nodes should refresh too; coordinators rely on
  // these surfaces to see/select a clone created by a previous MCP process.
  const statusText = await meshStatus(ctx as any);
  const status = JSON.parse(statusText);
  const statusNode = status.nodes.find((n: any) => n.nodeId === 'node-worktree-new');
  assert.ok(statusNode, 'mesh_status should include refreshed worktree node');
  assert.equal(statusNode.health, 'dirty', 'mesh_status derives health from the coordinator-held git');
  assert.ok(!meshCommands.includes('git_status'), 'mesh_status must not probe the node git live');
  assert.equal(statusNode.branch, 'test/branch');
  assert.equal(statusNode.isDirty, true);
  assert.equal(statusNode.uncommittedChanges, 1);
  assert.ok(ctx.mesh.nodes.some(n => n.id === 'node-worktree-new'), 'ctx.mesh refreshed by mesh_status');

  const listText = await meshListNodes(ctx as any);
  const listed = JSON.parse(listText);
  assert.ok(listed.nodes.some((n: any) => n.nodeId === 'node-worktree-new'), 'mesh_list_nodes should include refreshed worktree node');

  // mesh_git_status on the new node should refresh and succeed
  const { meshGitStatus, meshRemoveNode } = await import('../src/tools/mesh-tools.js');
  const gitStatusText = await meshGitStatus(ctx, { node_id: 'node-worktree-new' });
  const gitStatus = JSON.parse(gitStatusText);
  assert.equal(gitStatus.nodeId, 'node-worktree-new', 'git_status should succeed after mesh refresh');
  assert.equal(gitStatus.status.branch, 'test/branch', 'git_status should unwrap nested relayed status payload');
  assert.equal(gitStatus.status.modified, 1);
  assert.deepEqual(gitStatus.diff.files, [{ path: 'changed.ts', status: 'modified' }]);
  // ctx.mesh should now include the new node
  assert.ok(ctx.mesh.nodes.some(n => n.id === 'node-worktree-new'), 'ctx.mesh refreshed with new node');

  // mesh_remove_node on the new node should also succeed
  const removeText = await meshRemoveNode(ctx, { node_id: 'node-worktree-new' });
  assert.equal(JSON.parse(removeText).success, true, 'remove_node should succeed after mesh refresh');
  assert.ok(!ctx.mesh.nodes.some(n => n.id === 'node-worktree-new'), 'node removed from ctx.mesh after remove');
  assert.ok(meshCommands.includes('remove_mesh_node'), 'remove_mesh_node relayed to daemon');
});

test('stale local worktree hits are revalidated against get_mesh before mesh_git_status uses them', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const directCommands: string[] = [];
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    directCommands.push(command);
    if (command === 'get_mesh') {
      return {
        success: true,
        mesh: {
          id: 'mesh-stale-removed',
          name: 'Stale Removed Mesh',
          nodes: [
            { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} },
          ],
          updatedAt: new Date().toISOString(),
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('meshCommand should not run for a removed worktree node');
  };

  const mesh = {
    id: 'mesh-stale-removed',
    name: 'Stale Removed Mesh',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [
      {
        id: 'node-worktree-stale',
        workspace: '/repo/.adhdev-worktrees/mesh/stale',
        repoRoot: '/repo/.adhdev-worktrees/mesh/stale',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: {},
        isLocalWorktree: true,
        worktreeBranch: 'stale',
        clonedFromNodeId: 'node-source',
      },
      { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} },
    ],
  };
  const ctx = { mesh, transport };

  await assert.rejects(
    () => meshGitStatus(ctx as any, { node_id: 'node-worktree-stale' }),
    /not a member of mesh 'Stale Removed Mesh'/,
  );
  assert.deepEqual(directCommands, ['get_mesh']);
  assert.deepEqual(ctx.mesh.nodes.map(node => node.id), ['node-source']);
});

test('stale local worktree hits are revalidated before mesh_read_chat falls back to missing-node recovery', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') {
      return {
        success: true,
        mesh: {
          id: 'mesh-stale-read-chat',
          name: 'Stale Read Chat Mesh',
          nodes: [
            { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} },
          ],
          updatedAt: new Date().toISOString(),
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('meshCommand should not run for a removed worktree node');
  };

  const mesh = {
    id: 'mesh-stale-read-chat',
    name: 'Stale Read Chat Mesh',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [
      {
        id: 'node-worktree-stale',
        workspace: '/repo/.adhdev-worktrees/mesh/stale',
        repoRoot: '/repo/.adhdev-worktrees/mesh/stale',
        daemonId: 'daemon-source',
        userOverrides: {},
        policy: {},
        isLocalWorktree: true,
        worktreeBranch: 'stale',
        clonedFromNodeId: 'node-source',
      },
      { id: 'node-source', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-source', userOverrides: {}, policy: {} },
    ],
  };
  const ctx = { mesh, transport };

  const chatText = await meshReadChat(ctx as any, { node_id: 'node-worktree-stale', session_id: 'sess-stale', compact: true });
  const chat = JSON.parse(chatText);
  assert.equal(chat.success, false);
  assert.equal(chat.code, 'mesh_removed_node_transcript_unavailable');
  assert.deepEqual(ctx.mesh.nodes.map(node => node.id), ['node-source']);
});

test('mesh status and git status include explicitly configured related repo freshness', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const calls: Array<{ command: string; workspace?: unknown }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    calls.push({ command, workspace: args.workspace });
    // The coordinator daemon composes mesh_status from ITS roster (it reads the
    // related repos of the nodes it serves), so its get_mesh answers.
    if (command === 'get_mesh') {
      return { success: true, mesh };
    }
    if (command === 'git_status') {
      const workspace = String(args.workspace);
      if (workspace === '/provider/repo') {
        return {
          success: true,
          status: {
            workspace,
            repoRoot: workspace,
            isGitRepo: true,
            branch: 'main',
            ahead: 1,
            behind: 2,
            modified: 1,
            staged: 0,
            untracked: 0,
            deleted: 0,
            renamed: 0,
            hasConflicts: false,
            conflictFiles: [],
            headCommit: 'abc1234',
            headMessage: 'fix(provider): sample',
          },
        };
      }
      return {
        success: true,
        status: {
          workspace,
          repoRoot: workspace,
          isGitRepo: true,
          branch: 'main',
          ahead: 0,
          behind: 0,
          modified: 0,
          staged: 0,
          untracked: 0,
          deleted: 0,
          renamed: 0,
          hasConflicts: false,
          conflictFiles: [],
          headCommit: 'root123',
          headMessage: 'root commit',
        },
      };
    }
    if (command === 'git_diff_summary') {
      return { success: true, diffSummary: { files: [], totalInsertions: 0, totalDeletions: 0 } };
    }
    throw new Error(`unexpected command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected mesh command');
  };

  const mesh = {
    id: 'mesh-related',
    name: 'Related Repo Mesh',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [
      {
        id: 'node-main',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-main',
        userOverrides: {},
        policy: {
          relatedRepos: [{ label: 'providers', workspace: '/provider/repo' }],
        },
      },
    ],
  };
  const ctx = { mesh, transport, localDaemonId: 'daemon-main' };

  const status = JSON.parse(await meshStatus(ctx as any));
  assert.equal(status.nodes[0].relatedRepos[0].label, 'providers');
  assert.equal(status.nodes[0].relatedRepos[0].branch, 'main');
  assert.equal(status.nodes[0].relatedRepos[0].ahead, 1);
  assert.equal(status.nodes[0].relatedRepos[0].behind, 2);
  assert.equal(status.nodes[0].relatedRepos[0].dirty, true);
  assert.equal(status.nodes[0].relatedRepos[0].head, 'abc1234');
  assert.equal(status.nodes[0].relatedRepos[0].lastCommitSummary, 'fix(provider): sample');

  const listed = JSON.parse(await meshListNodes(ctx as any));
  assert.deepEqual(listed.nodes[0].relatedRepos, [{ label: 'providers', workspace: '/provider/repo' }]);

  const gitStatus = JSON.parse(await meshGitStatus(ctx as any, { node_id: 'node-main' }));
  assert.equal(gitStatus.relatedRepos[0].label, 'providers');
  assert.ok(calls.some(call => call.command === 'git_status' && call.workspace === '/provider/repo'));
});

test('local IPC mesh_send_task with explicit session resolves providerType from live status before direct dispatch when cache is cold', async () => {
  const workspace = localWriteWorkspace();
  const meshId = `mesh-ipc-send-${Date.now()}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const directCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command) && command !== 'turn_observe') return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    directCalls.push({ command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        status: {
          sessions: [{
            id: 'session-hermes',
            workspace,
            providerType: 'hermes-cli',
            providerSessionId: 'provider-1',
            settings: { meshNodeFor: meshId },
          }],
        },
      };
    }
    if (command === 'agent_command') {
      if (!args.agentType || !args.action) {
        throw new Error('agentType and action required');
      }
      return { success: true };
    }
    // C-W6c: the direct-dispatch write path now opens a turn_observe attempt via
    // IPC before the inject (best-effort — see openDirectDispatchAttempt). This
    // fixture has no turn ledger responder, so it answers as the real daemon
    // would when the ledger is unarmed: a structured rejection, not a throw that
    // would look like "no daemon reachable" to the client's classifier.
    if (command === 'turn_observe') {
      return { success: false, error: 'turn ledger unavailable: no active turn ledger (test fixture)', code: 'turn_ledger_unavailable' };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const mesh = {
    id: meshId,
    name: 'IPC Send Task Mesh',
    repoIdentity: 'example/repo',
    policy: {},
    coordinator: {},
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    nodes: [{
      id: 'node-local',
      workspace,
      repoRoot: workspace,
      daemonId: 'daemon-local',
      userOverrides: {},
      policy: {},
    }],
  };
  const ctx = { mesh, transport, localMachineId: 'machine-local', localDaemonId: 'daemon-local' };

  const text = await meshSendTask(ctx as any, {
    node_id: 'node-local',
    session_id: 'session-hermes',
    message: 'run targeted task',
    owned_paths: ['file.ts'],
    difficulty: 'medium',
  });
  const result = JSON.parse(text);
  assert.equal(result.success, true);
  assert.equal(result.dispatched, true);
  // C-W6c: get_status_metadata, then a best-effort turn_observe(dispatch_accepted)
  // opened BEFORE the inject (so its attemptRef can be threaded into meshContext),
  // then the workspace admission read and agent_command inject — 4 calls total. This fixture's
  // turn_observe answers turn_ledger_unavailable (no attemptRef), so the
  // post-inject turn_observe(delivered) short-circuits (nothing to attach the
  // delivery to) and is never sent — matching openDirectDispatchAttempt/
  // observeDirectDispatchOutcome's contract that a null attemptRef is a no-op.
  // Filter to agent_command specifically rather than index into the raw list,
  // so a future turn_observe addition doesn't reshuffle indices.
  // (The route question — mesh_dispatch_route, answered by the fake daemon from its roster — is not a dispatch step.)
  const dispatchSteps = directCalls.filter(c => c.command !== 'mesh_dispatch_route' && c.command !== 'get_mesh');
  assert.equal(directCalls.filter(c => c.command === 'mesh_dispatch_route').length, 1);
  // Default pathOwnershipGate 'off': no write-admission workspace recheck (owner 2026-11-08, opt-in only).
  assert.equal(dispatchSteps.length, 3);
  assert.equal(dispatchSteps.filter(c => c.command === 'get_status_metadata').length, 1, 'only the provider-type lookup; no ownership recheck when the gate is off');
  assert.equal(dispatchSteps[0].command, 'get_status_metadata');
  assert.equal(directCalls.filter(c => c.command === 'turn_observe').length, 1);
  const agentCommandCall = directCalls.find(c => c.command === 'agent_command');
  assert.ok(agentCommandCall, 'agent_command was dispatched');
  assert.equal(agentCommandCall.args.targetSessionId, 'session-hermes');
  assert.equal(agentCommandCall.args.agentType, 'hermes-cli');
  assert.equal(agentCommandCall.args.cliType, 'hermes-cli');
  assert.equal(agentCommandCall.args.action, 'send_chat');
  assert.equal(stripWorkerProtocolFooter(agentCommandCall.args.message), 'run targeted task');
  assert.ok(hasWorkerProtocolFooter(agentCommandCall.args.message), 'direct local dispatch carries the worker protocol footer');

  // MISSIONLESS-DIRECT-DISPATCH-NO-ATTEMPT (oss a79686f2): recordDirectDispatchTask now
  // runs for every direct dispatch, not just mission-attributed ones, so it materialises
  // one row for this task. The point of this assertion is that the task was DISPATCHED
  // directly rather than left for the queue to assign, so assert that shape rather than
  // an empty queue: the row is already 'assigned' to the target session and nothing is
  // sitting in 'pending' awaiting a claim.
  const queued = getQueue(meshId);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].id, result.taskId);
  assert.equal(queued[0].status, 'assigned');
  assert.equal(queued[0].assignedSessionId, 'session-hermes');
  assert.equal(queued.filter((entry: any) => entry.status === 'pending').length, 0);
});

test('local IPC mesh_send_task rejects coordinator session as worker target', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const directCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    directCalls.push({ command, args });
    if (command === 'get_status_metadata') {
      return {
        success: true,
        status: {
          sessions: [{
            id: 'coordinator-session',
            providerType: 'codex-cli',
            settings: { meshCoordinatorFor: 'mesh-coordinator-guard' },
          }],
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error('coordinator session must not receive worker task');
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const ctx = {
    mesh: {
      id: 'mesh-coordinator-guard',
      name: 'Coordinator Guard Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localDaemonId: 'daemon-local',
  };

  const result = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-local',
    session_id: 'coordinator-session',
    message: 'implement a code change',
    task_mode: 'code_change',
    difficulty: 'medium',
  }));

  assert.equal(result.success, false);
  assert.equal(result.code, 'mesh_target_session_is_coordinator');
  assert.equal(result.sessionId, 'coordinator-session');
  assert.match(result.error, /visible worker session/);
  assert.deepEqual(directCalls.map(call => call.command), ['get_status_metadata']);
});

test('local IPC mesh_send_task preserves retryable agent busy diagnostics from direct dispatch', async () => {
  const workspace = localWriteWorkspace();
  const meshId = `mesh-ipc-busy-${Date.now()}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_status_metadata') {
      return {
        success: true,
        status: {
          sessions: [{
            id: 'session-hermes',
            workspace,
            providerType: 'hermes-cli',
            settings: { meshNodeFor: meshId },
          }],
        },
      };
    }
    if (command === 'agent_command') {
      return {
        success: false,
        code: 'agent_runtime_busy',
        reason: 'agent_runtime_busy',
        retryable: true,
        retryRecommended: true,
        status: 'generating',
        error: "CLI agent 'hermes-cli' is currently generating; retry after the current turn finishes.",
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const ctx = {
    mesh: {
      id: meshId,
      name: 'IPC Busy Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace,
        repoRoot: workspace,
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localMachineId: 'machine-local', localDaemonId: 'daemon-local',
  };

  const result = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-local',
    session_id: 'session-hermes',
    message: 'run targeted task',
    owned_paths: ['file.ts'],
    difficulty: 'medium',
  }));

  assert.equal(result.success, false);
  assert.equal(result.code, 'agent_runtime_busy');
  assert.equal(result.retryable, true);
  assert.equal(result.retryRecommended, true);
  assert.equal(result.status, 'generating');
  assert.equal(result.nodeId, 'node-local');
  assert.equal(result.sessionId, 'session-hermes');
});

test('mesh queue management tools cancel and requeue stale assignments without deleting entries', async () => {
  const meshId = `mesh-queue-admin-${Date.now()}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command === 'trigger_mesh_queue') return { success: true };
    if (command === 'requeue_mesh_queue_task') return handleRequeueMeshQueueTask(args);
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };
  const ctx = {
    mesh: {
      id: meshId,
      name: 'Queue Admin Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-admin',
        workspace: '/repo-admin',
        repoRoot: '/repo-admin',
        daemonId: 'daemon-admin',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  } as any;

  const cancelTarget = enqueueTask(meshId, 'cancel stale task', { targetNodeId: 'node-admin', targetSessionId: 'dead-session',
    difficulty: 'medium',
});
  const assigned = enqueueTask(meshId, 'requeue stale task', { targetNodeId: 'node-admin', targetSessionId: 'dead-session',
    difficulty: 'medium',
});
  claimNextTask(meshId, 'node-admin', 'dead-session');

  const cancelResult = JSON.parse(await meshQueueCancel(ctx, { task_id: cancelTarget.id, reason: 'dead session' }));
  assert.equal(cancelResult.success, true);
  assert.equal(cancelResult.task.status, 'cancelled');

  const requeueResult = JSON.parse(await meshQueueRequeue(ctx, { task_id: assigned.id, reason: 'retry fresh session' }));
  assert.equal(requeueResult.success, true);
  assert.equal(requeueResult.task.status, 'pending');
  assert.equal(requeueResult.task.assignedSessionId, undefined);
  assert.equal(requeueResult.task.targetSessionId, undefined);

  const queue = getQueue(meshId);
  assert.equal(queue.find(task => task.id === cancelTarget.id)?.status, 'cancelled');
  assert.equal(queue.find(task => task.id === assigned.id)?.status, 'pending');
});

test('local direct mesh_send_task rejects unmanaged session missing mesh delegation metadata', async () => {
  const meshId = `mesh-unmanaged-guard-${Date.now()}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_status_metadata') {
      return {
        success: true,
        status: {
          // Session has no meshNodeFor/meshCoordinatorFor/launchedByCoordinator — unmanaged
          sessions: [{ id: 'session-unmanaged', providerType: 'claude-code' }],
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error('unmanaged session must not receive worker task — unsafe_transcript_alias risk');
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const ctx = {
    mesh: {
      id: meshId,
      name: 'Unmanaged Guard Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localDaemonId: 'daemon-local',
  };

  const result = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-local',
    session_id: 'session-unmanaged',
    message: 'implement a code change',
    task_mode: 'code_change',
    difficulty: 'medium',
  }));

  assert.equal(result.success, false);
  assert.equal(result.code, 'mesh_target_session_unmanaged');
  assert.equal(result.sessionId, 'session-unmanaged');
  assert.equal(result.unsafeTranscriptAlias, true);
  assert.match(result.error, /meshNodeFor/);
  assert.match(result.nextAction, /mesh_launch_session/);
});

test('local direct mesh_send_task rejects coordinator session as unsafe target', async () => {
  const meshId = `mesh-coordinator-local-guard-${Date.now()}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_status_metadata') {
      return {
        success: true,
        status: {
          sessions: [{
            id: 'session-coordinator',
            providerType: 'claude-code',
            settings: { meshCoordinatorFor: meshId },
          }],
        },
      };
    }
    if (command === 'agent_command') {
      throw new Error('coordinator session must not receive worker task');
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const ctx = {
    mesh: {
      id: meshId,
      name: 'Coordinator Local Guard Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo',
        repoRoot: '/repo',
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localDaemonId: 'daemon-local',
  };

  const result = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-local',
    session_id: 'session-coordinator',
    message: 'run validation',
    task_mode: 'validation',
    difficulty: 'medium',
  }));

  assert.equal(result.success, false);
  assert.equal(result.code, 'mesh_target_session_is_coordinator');
  assert.equal(result.sessionId, 'session-coordinator');
  assert.match(result.error, /visible worker session/);
});

test('local direct mesh_send_task allows proper mesh delegate session with meshNodeFor', async () => {
  const workspace = localWriteWorkspace();
  const meshId = `mesh-delegate-allowed-${Date.now()}`;
  const agentCommandCalls: Array<Record<string, unknown>> = [];
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command === 'get_status_metadata') {
      return {
        success: true,
        status: {
          sessions: [{
            id: 'session-worker',
            workspace,
            providerType: 'claude-code',
            settings: { meshNodeFor: meshId },
          }],
        },
      };
    }
    if (command === 'agent_command') {
      agentCommandCalls.push(args);
      return { success: true };
    }
    if (command === 'trigger_mesh_queue') return { success: true };
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  const ctx = {
    mesh: {
      id: meshId,
      name: 'Delegate Allowed Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace,
        repoRoot: workspace,
        daemonId: 'daemon-local',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
    localMachineId: 'machine-local', localDaemonId: 'daemon-local',
  };

  const result = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-local',
    session_id: 'session-worker',
    message: 'implement the feature',
    task_mode: 'code_change',
    owned_paths: ['file.ts'],
    difficulty: 'medium',
  }));

  assert.equal(result.success, true);
  assert.equal(result.dispatched, true);
  assert.equal(result.source, 'direct');
  assert.equal(result.sessionId, 'session-worker');
  assert.equal(agentCommandCalls.length, 1);
  assert.equal(agentCommandCalls[0]?.targetSessionId, 'session-worker');
});

test('mesh tool registry documents the exposed mesh tools including queue cancel/requeue, read-debug, remote node log fetch, direct fast-forward, daemon restart, worktree clone/remove/refine, batch refine, unified refine config, unified change-impact config, mesh init onboarding, session cleanup, stale-direct prune, reconcile-ledger, review inbox, operating-note recording, and mission upsert/list', () => {
  // Count binds to the mesh-shared canonical registry (the SSOT the 6-6 consistency
  // test in mesh-tools-schema.test.ts set-compares against) instead of a hardcoded
  // number, so tool additions/removals can no longer silently drift this assertion.
  assert.equal(ALL_MESH_TOOLS.length, CANONICAL_MESH_TOOL_COUNT);
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_note'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_reconcile_ledger'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_init'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_restart_daemon'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_review_inbox'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_mission_upsert'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_mission_list'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_read_debug'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_read_node_logs'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_fast_forward_node'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_clone_node'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_remove_node'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_refine_node'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_refine_batch'));
  // Part 8-4 consolidated the three refine-config tools into one mode-dispatched tool, and
  // the 2026-09-26 consolidation folded it (with change-impact + mesh.json) into mesh_config.
  const configTool = ALL_MESH_TOOLS.find(tool => tool.name === 'mesh_config');
  assert.ok(configTool);
  assert.deepEqual((configTool!.inputSchema.properties as any).kind.enum, ['refine', 'change_impact', 'mesh_json']);
  assert.deepEqual((configTool!.inputSchema.properties as any).mode.enum, ['schema', 'validate', 'suggest']);
  assert.deepEqual(configTool!.inputSchema.required, ['kind']);
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_refine_config'));
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_change_impact_config'));
  // The former standalone names are no longer published in the manifest (they survive only
  // as hidden dispatch aliases).
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_refine_config_schema'));
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_validate_refine_config'));
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_suggest_refine_config'));
  // The former standalone names are no longer published in the manifest (they survive only
  // as hidden dispatch aliases).
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_change_impact_config_schema'));
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_validate_change_impact_config'));
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_suggest_change_impact_config'));
  // mesh_refine_plan was a pure alias of mesh_refine_node's default dry-run; removed 2026-10-08.
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_refine_plan'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_cleanup_sessions'));
  assert.ok(!ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_prune_stale_direct'));
  assert.ok(((ALL_MESH_TOOLS.find(tool => tool.name === 'mesh_cleanup_sessions')!.inputSchema.properties as any).mode.enum as string[]).includes('prune_stale_direct'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_queue_cancel'));
  assert.ok(ALL_MESH_TOOLS.some(tool => tool.name === 'mesh_queue_requeue'));
});

test('mesh_config kind=refine dispatches each mode to the matching daemon-core refine-config command', async () => {
  // Part 8-4: the unified tool must route mode=schema|validate|suggest to the same
  // low-family commands the former standalone tools called — internal command API unchanged.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const issued: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    issued.push({ command, args });
    return { success: true, echoedCommand: command };
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-refine-config-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: 'Refine Config Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo-local',
        repoRoot: '/repo-local',
        daemonId: 'daemon-coordinator',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  await meshRefineConfig(ctx as any, { mode: 'schema' });
  await meshRefineConfig(ctx as any, { mode: 'validate' });
  await meshRefineConfig(ctx as any, { mode: 'suggest' });

  assert.deepEqual(issued.map(c => c.command), [
    'get_mesh_refine_config_schema',
    'validate_mesh_refine_config',
    'suggest_mesh_refine_config',
  ]);

  // Missing/invalid mode is a hard error (mode is required on the manifest).
  await assert.rejects(() => meshRefineConfig(ctx as any, {} as any), /invalid or missing 'mode'/);
  await assert.rejects(() => meshRefineConfig(ctx as any, { mode: 'bogus' } as any), /invalid or missing 'mode'/);
});

test('hidden refine-config aliases forward to the unified handler with the correct mode', async () => {
  // Part 8-4: mesh_refine_config_schema / _validate / _suggest are dropped from the manifest
  // but remain dispatchable, forwarding to mesh_config (kind=refine) with a fixed mode.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const issued: string[] = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    issued.push(command);
    return { success: true };
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-refine-alias-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: 'Refine Alias Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo-local',
        repoRoot: '/repo-local',
        daemonId: 'daemon-coordinator',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  // Through the real alias dispatch table: each old name forwards to mesh_config with its fixed kind + mode.
  await resolveMeshToolHandler('mesh_refine_config_schema')!(ctx as any, {});
  await resolveMeshToolHandler('mesh_validate_refine_config')!(ctx as any, { config: { commands: {} } });
  await resolveMeshToolHandler('mesh_suggest_refine_config')!(ctx as any, {});

  assert.deepEqual(issued, [
    'get_mesh_refine_config_schema',
    'validate_mesh_refine_config',
    'suggest_mesh_refine_config',
  ]);
});

test('mesh_config kind=change_impact dispatches each mode to the matching daemon-core change-impact command', async () => {
  // Symmetric to Part 8-4: the unified tool must route mode=schema|validate|suggest to the same
  // low-family commands the former standalone tools called — internal command API unchanged.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const issued: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    issued.push({ command, args });
    return { success: true, echoedCommand: command };
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-change-impact-config-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: 'Change Impact Config Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo-local',
        repoRoot: '/repo-local',
        daemonId: 'daemon-coordinator',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  await meshChangeImpactConfig(ctx as any, { mode: 'schema' });
  await meshChangeImpactConfig(ctx as any, { mode: 'validate' });
  await meshChangeImpactConfig(ctx as any, { mode: 'suggest' });

  assert.deepEqual(issued.map(c => c.command), [
    'get_mesh_change_impact_config_schema',
    'validate_mesh_change_impact_config',
    'suggest_mesh_change_impact_config',
  ]);

  // Missing/invalid mode is a hard error (mode is required on the manifest).
  await assert.rejects(() => meshChangeImpactConfig(ctx as any, {} as any), /invalid or missing 'mode'/);
  await assert.rejects(() => meshChangeImpactConfig(ctx as any, { mode: 'bogus' } as any), /invalid or missing 'mode'/);
});

test('hidden change-impact-config aliases forward to the unified handler with the correct mode', async () => {
  // Symmetric to Part 8-4: mesh_change_impact_config_schema / _validate / _suggest are dropped
  // from the manifest but remain dispatchable, forwarding to mesh_config
  // (kind=change_impact) with a fixed mode.
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const issued: string[] = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    issued.push(command);
    return { success: true };
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-change-impact-alias-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: 'Change Impact Alias Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo-local',
        repoRoot: '/repo-local',
        daemonId: 'daemon-coordinator',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  // Through the real alias dispatch table: each old name forwards to mesh_config with its fixed kind + mode.
  await resolveMeshToolHandler('mesh_change_impact_config_schema')!(ctx as any, {});
  await resolveMeshToolHandler('mesh_validate_change_impact_config')!(ctx as any, { config: { rules: [] } });
  await resolveMeshToolHandler('mesh_suggest_change_impact_config')!(ctx as any, {});

  assert.deepEqual(issued, [
    'get_mesh_change_impact_config_schema',
    'validate_mesh_change_impact_config',
    'suggest_mesh_change_impact_config',
  ]);
});

// 2026-09-26 tool consolidation: refine / change_impact / mesh_json are one
// published tool. Drive all three kinds end-to-end through the real dispatch table
// and confirm each reaches the same daemon command its pre-merge tool issued.
test('mesh_config through dispatch routes every kind to its pre-merge daemon command', async () => {
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const issued: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    issued.push({ command, args });
    return { success: true };
  };
  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: `mesh-config-merged-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      name: 'Merged Config Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{ id: 'node-local', workspace: '/repo-local', repoRoot: '/repo-local', daemonId: 'daemon-coordinator', userOverrides: {}, policy: {} }],
    },
    transport,
  };
  const handler = resolveMeshToolHandler('mesh_config')!;
  await handler(ctx as any, { kind: 'refine', mode: 'validate' });
  await handler(ctx as any, { kind: 'change_impact', mode: 'suggest' });
  await handler(ctx as any, { kind: 'mesh_json', write: false });
  assert.deepEqual(issued.map(c => c.command), [
    'validate_mesh_refine_config',
    'suggest_mesh_change_impact_config',
    'write_mesh_json_config',
  ]);
  // The discriminator is consumed by the dispatcher, never forwarded to the daemon.
  assert.equal(issued.some(c => 'kind' in c.args), false);
  assert.equal(issued[2].args.write, false);
});

test('mesh_status marks coordinator sessions for this mesh as self so the calling coordinator can identify them', async () => {
  const meshId = `mesh-self-coordinator-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: meshId,
      name: 'Self Coordinator Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo-local',
        repoRoot: '/repo-local',
        daemonId: 'daemon-coordinator',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    if (command === 'get_pending_mesh_events') return { events: [] };
    if (command === 'git_status') {
      return { success: true, status: { workspace: '/repo-local', repoRoot: '/repo-local', isGitRepo: true, branch: 'main' } };
    }
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [
              // Coordinator session for THIS mesh — must be reported as self.
              {
                id: 'session-coordinator-self',
                providerType: 'claude-cli',
                status: 'generating',
                coordinator: { meshId, role: 'coordinator' },
              },
              // Coordinator session for a different mesh — must NOT be marked self.
              {
                id: 'session-other-mesh-coordinator',
                providerType: 'claude-cli',
                status: 'idle',
                coordinator: { meshId: 'some-other-mesh', role: 'coordinator' },
              },
              // Plain delegated worker session — must NOT be marked self.
              {
                id: 'session-worker',
                providerType: 'hermes-cli',
                status: 'idle',
              },
            ],
          },
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    throw new Error(`unexpected mesh command: ${command}`);
  };

  // Default compact: per-node session arrays are folded to a summary, but the
  // self-coordinator marker must survive in the top-level coordinatorSessions /
  // selfIdentification and in the per-node sessionSummary.selfCoordinatorSessionIds.
  const status = JSON.parse(await meshStatus(ctx as any));

  const nodeStatus = status.nodes.find((n: any) => n.nodeId === 'node-local');
  assert.ok(nodeStatus, 'expected node-local in status');
  assert.equal(nodeStatus.sessions, undefined, 'compact mode folds the per-node sessions array');
  assert.ok(nodeStatus.sessionSummary, 'compact mode keeps a per-node sessionSummary');
  assert.equal(nodeStatus.sessionSummary.total, 3);
  assert.deepEqual(nodeStatus.sessionSummary.selfCoordinatorSessionIds, ['session-coordinator-self']);

  // N×M dedup: the daemon-wide session list appears once under daemonSessions.
  assert.ok(status.daemonSessions, 'expected top-level daemonSessions map');
  assert.ok(status.daemonSessions['daemon-coordinator'], 'expected daemon-coordinator entry');
  assert.equal(status.daemonSessions['daemon-coordinator'].total, 3, 'daemonSessions folds to a summary by default');

  assert.ok(Array.isArray(status.coordinatorSessions), 'expected top-level coordinatorSessions array');
  assert.equal(status.coordinatorSessions.length, 1, 'only sessions matching this mesh should appear');
  assert.equal(status.coordinatorSessions[0].sessionId, 'session-coordinator-self');
  assert.equal(status.coordinatorSessions[0].nodeId, 'node-local');
  assert.equal(status.coordinatorSessions[0].providerType, 'claude-cli');
  assert.equal(status.selfIdentification?.meshId, meshId);

  // includeSessions=true restores the full per-node session array with markers.
  const detailed = JSON.parse(await meshStatus(ctx as any, { includeSessions: true }));
  const detailedNode = detailed.nodes.find((n: any) => n.nodeId === 'node-local');
  assert.ok(Array.isArray(detailedNode.sessions), 'includeSessions=true restores the per-node sessions array');
  const selfSession = detailedNode.sessions.find((s: any) => s.id === 'session-coordinator-self');
  assert.ok(selfSession, 'expected self coordinator session');
  assert.equal(selfSession.isSelfCoordinator, true, 'coordinator session for this mesh must be marked self');
  assert.equal(selfSession.role, 'coordinator');

  const otherMeshSession = detailedNode.sessions.find((s: any) => s.id === 'session-other-mesh-coordinator');
  assert.ok(otherMeshSession, 'expected other-mesh coordinator session');
  assert.equal(otherMeshSession.isSelfCoordinator, undefined, 'coordinator for a different mesh must not be marked self');

  const workerSession = detailedNode.sessions.find((s: any) => s.id === 'session-worker');
  assert.ok(workerSession, 'expected worker session');
  assert.equal(workerSession.isSelfCoordinator, undefined, 'plain worker must not be marked self');

  // includeSessions=true also emits the full session arrays under daemonSessions.
  assert.ok(Array.isArray(detailed.daemonSessions['daemon-coordinator']), 'includeSessions=true emits full daemonSessions arrays');
  assert.equal(detailed.daemonSessions['daemon-coordinator'].length, 3);
});

test('mesh_status omits coordinatorSessions when no self coordinator session is present', async () => {
  const meshId = `mesh-no-self-coordinator-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };

  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: meshId,
      name: 'No Self Coordinator Mesh',
      repoIdentity: 'example/repo',
      policy: {},
      coordinator: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      nodes: [{
        id: 'node-local',
        workspace: '/repo-local',
        repoRoot: '/repo-local',
        daemonId: 'daemon-coordinator',
        userOverrides: {},
        policy: {},
      }],
    },
    transport,
  };

  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    if (command === 'get_pending_mesh_events') return { events: [] };
    if (command === 'git_status') {
      return { success: true, status: { workspace: '/repo-local', repoRoot: '/repo-local', isGitRepo: true, branch: 'main' } };
    }
    if (command === 'get_status_metadata') {
      return {
        success: true,
        result: {
          success: true,
          status: {
            sessions: [{ id: 'session-worker', providerType: 'hermes-cli', status: 'idle' }],
          },
        },
      };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (_daemonId, command) => {
    throw new Error(`unexpected mesh command: ${command}`);
  };

  const status = JSON.parse(await meshStatus(ctx as any));
  assert.equal(status.coordinatorSessions, undefined, 'coordinatorSessions should be absent when no self coordinator');
  assert.equal(status.selfIdentification, undefined, 'selfIdentification should be absent when no self coordinator');
});

test('mesh_status compact payload does not grow O(nodes × sessions) when nodes share a daemon', async () => {
  const meshId = `mesh-nxm-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  // Five daemon-wide sessions reported by the shared coordinator daemon.
  const sharedSessions = Array.from({ length: 5 }, (_, i) => ({
    id: `session-${i}`,
    providerType: i % 2 === 0 ? 'claude-cli' : 'hermes-cli',
    status: i === 0 ? 'generating' : i === 4 ? 'awaiting_approval' : 'idle',
  }));

  const makeCtx = (nodeCount: number) => {
    const transport = new IpcTransport() as IpcTransport & {
      command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
      meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
    transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
      if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
      if (command === 'get_pending_mesh_events') return { events: [] };
      if (command === 'git_status') {
        return { success: true, status: { workspace: '/repo', repoRoot: '/repo', isGitRepo: true, branch: 'main' } };
      }
      // Daemon-wide probe: every node sharing this daemon gets the SAME list.
      if (command === 'get_status_metadata') {
        return { success: true, result: { success: true, status: { sessions: sharedSessions } } };
      }
      throw new Error(`unexpected direct command: ${command}`);
    };
    transport.meshCommand = async (_daemonId, command) => {
      throw new Error(`unexpected mesh command: ${command}`);
    };
    const ctx: any = {
      localDaemonId: 'daemon-shared',
      mesh: {
        id: meshId,
        name: 'NxM Mesh',
        repoIdentity: 'example/repo',
        policy: {},
        coordinator: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nodes: Array.from({ length: nodeCount }, (_, i) => ({
          id: `node-${i}`,
          workspace: `/wt-${i}`,
          repoRoot: `/wt-${i}`,
          daemonId: 'daemon-shared',
          userOverrides: {},
          policy: {},
        })),
      },
      transport,
    };
    return ctx;
  };

  const fourNodes = JSON.parse(await meshStatus(makeCtx(4) as any));

  // Sessions are emitted exactly once per daemon, not once per node.
  assert.equal(Object.keys(fourNodes.daemonSessions).length, 1, 'one shared daemon → one daemonSessions key');
  assert.equal(fourNodes.daemonSessions['daemon-shared'].total, 5);
  assert.deepEqual(fourNodes.daemonSessions['daemon-shared'].byStatus, {
    generating: 1, idle: 3, awaiting_approval: 1,
  });

  // Each node carries only a compact summary, never the full 5-session array.
  for (const node of fourNodes.nodes) {
    assert.equal(node.sessions, undefined, 'compact node must not carry the full sessions array');
    assert.equal(node.sessionSummary.total, 5);
  }

  // Direct dedup proof: the full session arrays must appear exactly once across
  // the whole compact payload, not once per node. Count literal session ids.
  const compactText = JSON.stringify(fourNodes);
  const fullText = JSON.stringify(JSON.parse(await meshStatus(makeCtx(4) as any, { includeSessions: true })));
  const occurrences = (haystack: string, needle: string) => haystack.split(needle).length - 1;
  // "session-0".."session-4" each repeated for all 4 nodes in the un-folded shape.
  for (let i = 0; i < 5; i++) {
    assert.equal(
      occurrences(compactText, `"id":"session-${i}"`), 0,
      `compact must not emit per-node session objects (session-${i})`,
    );
  }
  // With includeSessions=true the per-node arrays return AND duplicate across the
  // 4 nodes, so the un-folded payload is strictly larger despite identical data.
  // The saving scales with session size; here the small fixture still shrinks.
  assert.ok(
    compactText.length < fullText.length,
    `dedup did not shrink payload: compact=${compactText.length} full=${fullText.length}`,
  );
  // The full shape duplicates each session id once per node (4×) plus once in
  // daemonSessions (=5); the compact shape emits each id zero times. This is the
  // core N×M guarantee.
  const fullSession0 = occurrences(fullText, '"id":"session-0"');
  assert.ok(fullSession0 >= 4, `un-folded shape duplicates the session per node (got ${fullSession0}, proves the N×M source)`);
});

test('mesh_queue_requeue passes the task target node as preferredNodeId to trigger_mesh_queue', async () => {
  const meshId = `mesh-requeue-preferred-${Date.now()}`;
  const queuePath = join(getLedgerDir(), `${meshId}.queue.json`);
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const triggerCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command === 'trigger_mesh_queue') {
      triggerCalls.push({ command, args });
      return { success: true, trigger: { success: true, claimed: false } };
    }
    if (command === 'requeue_mesh_queue_task') return handleRequeueMeshQueueTask(args);
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  try {
    // A task routed to a specific (remote) node, then requeued.
    const task = enqueueTask(meshId, 'targeted work', { targetNodeId: 'node-remote',
    difficulty: 'medium',
});
    const ctx = {
      mesh: {
        id: meshId,
        name: 'Requeue Preferred Mesh',
        repoIdentity: 'example/repo',
        policy: {},
        coordinator: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nodes: [{ id: 'node-remote', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-remote', userOverrides: {}, policy: {} }],
      },
      transport,
      localDaemonId: 'daemon-coordinator',
    } as any;

    // keep_target_session keeps the persisted targetNodeId intact through the requeue.
    const result = JSON.parse(await meshQueueRequeue(ctx, { task_id: task.id }));
    assert.equal(result.success, true);

    // The fire-and-forget trigger must carry preferredNodeId = the task's target node
    // so router.ts's preferred-node tier claims it on that node's idle session first.
    assert.equal(triggerCalls.length, 1);
    assert.equal(triggerCalls[0].args.meshId, meshId);
    assert.equal(triggerCalls[0].args.preferredNodeId, 'node-remote');
  } finally {
    try { unlinkSync(queuePath); } catch { /* best-effort */ }
  }
});

test('mesh_queue_requeue omits preferredNodeId when the task has no target node', async () => {
  const meshId = `mesh-requeue-no-target-${Date.now()}`;
  const queuePath = join(getLedgerDir(), `${meshId}.queue.json`);
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const triggerCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
  transport.command = async (command, args = {}) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, args ?? {} as Record<string, unknown>);
    if (command === 'trigger_mesh_queue') {
      triggerCalls.push({ command, args });
      return { success: true, trigger: { success: true, claimed: false } };
    }
    if (command === 'requeue_mesh_queue_task') return handleRequeueMeshQueueTask(args);
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async () => {
    throw new Error('unexpected remote mesh command');
  };

  try {
    const task = enqueueTask(meshId, 'untargeted work', { difficulty: 'medium' });
    const ctx = {
      mesh: {
        id: meshId,
        name: 'Requeue No Target Mesh',
        repoIdentity: 'example/repo',
        policy: {},
        coordinator: {},
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        nodes: [{ id: 'node-a', workspace: '/repo', repoRoot: '/repo', daemonId: 'daemon-a', userOverrides: {}, policy: {} }],
      },
      transport,
      localDaemonId: 'daemon-coordinator',
    } as any;

    const result = JSON.parse(await meshQueueRequeue(ctx, { task_id: task.id }));
    assert.equal(result.success, true);
    assert.equal(triggerCalls.length, 1);
    assert.equal(triggerCalls[0].args.meshId, meshId);
    assert.equal('preferredNodeId' in triggerCalls[0].args, false);
  } finally {
    try { unlinkSync(queuePath); } catch { /* best-effort */ }
  }
});

test('mesh_send_task admits a remote write once the remote machine attests its checkout', async () => {
  // REMOTE-OWNERSHIP: the host cannot attest a member's path on its own disk, so the
  // write is admitted with the scope the member returned through the daemon.
  const meshId = `mesh-remote-attested-write-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const transport = new IpcTransport() as IpcTransport & {
    command: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    meshCommand: (daemonId: string, command: string, args?: Record<string, unknown>) => Promise<unknown>;
  };
  const relayCalls: Array<{ daemonId: string; command: string; args: Record<string, unknown> }> = [];
  const attestCalls: Array<Record<string, unknown>> = [];
  const ctx = {
    localDaemonId: 'daemon-coordinator',
    mesh: {
      id: meshId, name: 'Remote Attested Write Mesh', repoIdentity: 'example/repo', policy: { pathOwnershipGate: 'same_checkout' }, coordinator: {},
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
      nodes: [{ id: 'node-remote-worker', workspace: '/repo-remote', repoRoot: '/repo-remote', daemonId: 'daemon-remote', userOverrides: {}, policy: { providerPriority: ['hermes-cli'] } }],
    },
    transport,
  };
  transport.command = async (command, __ipcArgs?: Record<string, unknown>) => {
    if (isTurnIpcCommand(command)) return answerTurnIpc(command, __ipcArgs ?? {});
    if (command === 'get_mesh') return { success: true, mesh: ctx.mesh };
    if (command === 'mesh_attest_remote_ownership') {
      attestCalls.push(__ipcArgs ?? {});
      return { success: true, scope: {
        version: 1, repoIdentity: 'example/repo', machineId: 'remote-machine', nodeId: 'node-remote-worker', worktree: '/repo-remote',
        worktreeIdentity: '1:2', gitDir: '/repo-remote/.git', commonGitDir: '/repo-remote/.git', phase: 'source',
        gitResources: { index: '/repo-remote/.git/index', refs: '/repo-remote/.git/refs', hooks: '/repo-remote/.git/hooks', config: '/repo-remote/.git/config' },
        resources: [], declaration: [{ path: 'file.ts', subtree: false }],
      } };
    }
    throw new Error(`unexpected direct command: ${command}`);
  };
  transport.meshCommand = async (daemonId, command, args = {}) => {
    relayCalls.push({ daemonId, command, args });
    if (command === 'get_status_metadata') {
      return { success: true, result: { success: true, status: { sessions: [{ id: 'session-remote-writer', providerType: 'hermes-cli', status: 'idle', settings: { meshNodeFor: meshId } }] } } };
    }
    if (command === 'agent_command') return { success: true };
    throw new Error(`unexpected mesh command: ${command}`);
  };
  holdMemberStatusOnCoordinator(ctx.transport, ctx.mesh, (ctx as any).localDaemonId);

  const send = JSON.parse(await meshSendTask(ctx as any, {
    node_id: 'node-remote-worker', session_id: 'session-remote-writer',
    message: 'write file.ts', task_mode: 'code_change', owned_paths: ['file.ts'], difficulty: 'medium',
  }));
  assert.equal(send.success, true, JSON.stringify(send));
  assert.equal(attestCalls.length, 1);
  assert.equal(attestCalls[0].nodeId, 'node-remote-worker');
  assert.equal(attestCalls[0].sessionId, 'session-remote-writer');
  assert.deepEqual(attestCalls[0].ownedPaths, [{ path: 'file.ts', subtree: false }]);
  assert.ok(relayCalls.some(call => call.command === 'agent_command'), 'the attested remote write is delivered');
});
