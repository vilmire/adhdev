import './setup-env.js';
import test from 'node:test'
import assert from 'node:assert/strict'
import { SESSION_HOST_SUPPORTED_REQUEST_TYPES } from '@adhdev/session-host-core'
import { SessionHostServer } from '../src/server.js'

test('advertises delete_session as a supported request type for cleanup compatibility probes', async () => {
  const server = new SessionHostServer({ appName: `adhdev-capabilities-${process.pid}` })

  const response = await server.handleRequest({
    type: 'get_host_diagnostics',
    payload: { includeSessions: false },
  })

  assert.equal(response.success, true)
  assert.ok((response.result as any).supportedRequestTypes.includes('delete_session'))
  assert.deepEqual((response.result as any).supportedRequestTypes, [...SESSION_HOST_SUPPORTED_REQUEST_TYPES])
})


test('advertises guarded attach and rejects a stale pin before granting a socket subscription or registry capability', async () => {
  const server = new SessionHostServer({ appName: `adhdev-guarded-attach-${process.pid}` }) as any;
  const initial = server.registry.createSession({ sessionId: 'retained', providerType: 'test', category: 'cli', workspace: '/fixture',
    launchCommand: { command: 'fixture', args: [] }, clientId: 'replacement-writer', clientType: 'daemon' });
  server.registry.restoreSession({ ...initial, startedAt: 456, lifecycle: 'running' });
  server.registry.acquireWrite({ sessionId: 'retained', clientId: 'replacement-writer', ownerType: 'agent', force: false });
  const before = server.registry.getSession('retained');
  const diagnostics = await server.handleRequest({ type: 'get_host_diagnostics', payload: { includeSessions: false } });
  assert.ok(diagnostics.result.supportedRequestTypes.includes('attach_session_if_incarnation'));
  const replies: any[] = [];
  const socket = { destroyed: false, writable: true, write: (data: string) => { replies.push(JSON.parse(data)); } };
  await server.handleIncomingRequest(socket, { kind: 'request', requestId: 'stale-pin', request: {
    type: 'attach_session_if_incarnation', payload: { sessionId: 'retained', clientId: 'stale-daemon', clientType: 'daemon',
      expectedIncarnation: { sessionId: 'retained', runtimeKey: initial.runtimeKey, startedAt: 123 } },
  } });
  assert.equal(replies[0].response.success, false);
  assert.match(replies[0].response.error, /incarnation changed/);
  assert.equal(server.socketSessions.has(socket), false);
  assert.deepEqual(server.registry.getSession('retained'), before);
  // A successful guarded attach subscribes only after the atomic comparison.
  server.schedulePersist = () => {};
  const accepted = server.handleIncomingRequest(socket, { kind: 'request', requestId: 'valid-pin', request: {
    type: 'attach_session_if_incarnation', payload: { sessionId: 'retained', clientId: 'replacement-writer', clientType: 'daemon',
      expectedIncarnation: { sessionId: 'retained', runtimeKey: initial.runtimeKey, startedAt: 456 } },
  } });
  // Subscription is synchronous with validation, before the response await.
  assert.equal(server.socketSessions.get(socket)?.has('retained'), true);
  await accepted;
  assert.equal(replies[1].response.success, true);
  assert.equal(server.socketSessions.get(socket)?.has('retained'), true);
  assert.equal(server.registry.getSession('retained').writeOwner.clientId, 'replacement-writer');
});

test('create_session_if_workspace_identity, resume_session, and restart_session refuse a replaced workspace pin', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-host-ws-id-')));
  const workspace = path.join(root, 'approved-project');
  fs.mkdirSync(workspace, { mode: 0o700 });
  const stat = fs.lstatSync(workspace);
  const expectedWorkspaceIdentity = `${stat.dev}:${stat.ino}`;
  const moved = path.join(root, 'moved-aside');
  try {
    const server = new SessionHostServer({ appName: `adhdev-ws-pin-${process.pid}` }) as any;
    const diagnostics = await server.handleRequest({ type: 'get_host_diagnostics', payload: { includeSessions: false } });
    assert.ok(diagnostics.result.supportedRequestTypes.includes('create_session_if_workspace_identity'));

    // 1. Fresh pinned create refuses a missing pin and refuses a replaced workspace without creating a record or subscribing.
    const missingPin = await server.handleRequest({
      type: 'create_session_if_workspace_identity',
      payload: {
        sessionId: 'ws-missing-pin',
        providerType: 'claude-cli',
        category: 'cli',
        workspace,
        expectedWorkspaceIdentity: '',
        launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-not-run'] },
        clientId: 'daemon_test',
        clientType: 'daemon',
      },
    });
    assert.equal(missingPin.success, false);
    assert.match(String(missingPin.error), /project_path_exists/);

    // Seed a pinned record before replacing the workspace, then verify update_session_meta(replace=true) cannot clear the pin.
    const seeded = server.registry.createSession({
      sessionId: 'ws-replay-session',
      providerType: 'claude-cli',
      category: 'cli',
      workspace,
      expectedWorkspaceIdentity,
      launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-not-run'] },
      clientId: 'daemon_test',
      clientType: 'daemon',
      meta: { bootstrapDirectoryKey: expectedWorkspaceIdentity },
    });
    assert.equal(seeded.expectedWorkspaceIdentity, expectedWorkspaceIdentity);
    server.registry.updateSessionMeta('ws-replay-session', {}, true);
    assert.equal(server.registry.getSession('ws-replay-session')?.expectedWorkspaceIdentity, expectedWorkspaceIdentity);

    // Replace the physical workspace directory at the same path.
    fs.renameSync(workspace, moved);
    fs.mkdirSync(workspace, { mode: 0o700 });

    const replies: any[] = [];
    const socket = { destroyed: false, writable: true, write: (data: string) => { replies.push(JSON.parse(data)); } };
    await server.handleIncomingRequest(socket, {
      kind: 'request',
      requestId: 'pinned-create',
      request: {
        type: 'create_session_if_workspace_identity',
        payload: {
          sessionId: 'ws-pin-session',
          providerType: 'claude-cli',
          category: 'cli',
          workspace,
          expectedWorkspaceIdentity,
          launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-not-run'] },
          clientId: 'daemon_test',
          clientType: 'daemon',
        },
      },
    });
    assert.equal(replies[0].response.success, false);
    assert.match(String(replies[0].response.error), /project_path_exists/);
    assert.equal(server.socketSessions.has(socket), false);
    assert.equal(server.registry.getSession('ws-pin-session'), null);
    assert.equal(server.runtimes.size, 0);

    // 2. Hosted resume_session and restart_session both enforce the pinned workspace identity and refuse to spawn.
    const resumeResponse = await server.handleRequest({
      type: 'resume_session',
      payload: { sessionId: 'ws-replay-session' },
    });
    assert.equal(resumeResponse.success, false);
    assert.match(String(resumeResponse.error), /project_path_exists/);
    assert.equal(server.runtimes.size, 0);

    const restartResponse = await server.handleRequest({
      type: 'restart_session',
      payload: { sessionId: 'ws-replay-session' },
    });
    assert.equal(restartResponse.success, false);
    assert.match(String(restartResponse.error), /project_path_exists/);
    assert.equal(server.runtimes.size, 0);

    // 3. stop_session with waitForExit=true handles an already-stopped pinned session cleanly and storage accepts expectedWorkspaceIdentity.
    const alreadyStopped = await server.handleRequest({
      type: 'stop_session',
      payload: { sessionId: 'ws-replay-session', waitForExit: true, reason: 'restart' },
    });
    assert.equal(alreadyStopped.success, true);
    assert.equal((alreadyStopped.result as any).expectedWorkspaceIdentity, expectedWorkspaceIdentity);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('direct host resume_session and restart_session refuse bootstrap replay with intact directory when node changes, and markStarted clears predecessor termination', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'session-host-boot-replay-')));
  const workspace = path.join(root, 'approved-app');
  const otherWorkspace = path.join(root, 'other-app');
  fs.mkdirSync(workspace, { mode: 0o700 });
  fs.mkdirSync(otherWorkspace, { mode: 0o700 });
  const stat = fs.lstatSync(workspace);
  const dirKey = `${stat.dev}:${stat.ino}`;
  const planId = `new-${'e'.repeat(64)}`;
  const meshId = `mesh_${'e'.repeat(32)}`;
  const nodeId = 'node_boot_direct_1';
  const daemonId = 'daemon_mach_direct_replay';
  const prevConfigDir = process.env.ADHDEV_CONFIG_DIR;
  process.env.ADHDEV_CONFIG_DIR = root;
  try {
    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ machineId: 'mach_direct_replay' }));
    const journalDir = path.join(root, 'assistant', 'project-bootstrap');
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(journalDir, `${planId}.json`), JSON.stringify({
      id: planId,
      plan: { name: 'approved-app', path: workspace, machine: 'fixture', daemonId, goal: 'Build.', stack: 'static-web', git: { mode: 'none' } },
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      state: 'complete',
      parent: `${fs.lstatSync(root).dev}:${fs.lstatSync(root).ino}`,
      directory: dirKey,
      meshId,
      coordinatorNodeId: nodeId,
      coordinatorSessionId: 'direct-replay-coord',
    }));
    const writeMeshes = (nodes: Array<Record<string, unknown>>) => {
      fs.writeFileSync(path.join(root, 'meshes.json'), JSON.stringify({
        meshes: [{
          id: meshId,
          name: 'approved-app',
          repoIdentity: 'local:direct-replay',
          meshHost: { role: 'host', hostDaemonId: daemonId },
          nodes,
        }],
      }));
    };
    const server = new SessionHostServer({ appName: `adhdev-direct-replay-${process.pid}` }) as any;
    const seeded = server.registry.createSession({
      sessionId: 'direct-replay-coord',
      providerType: 'claude-cli',
      category: 'cli',
      workspace,
      expectedWorkspaceIdentity: dirKey,
      launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-not-run'] },
      clientId: 'daemon_direct',
      clientType: 'daemon',
      meta: {
        meshCoordinatorFor: meshId,
        managedByAssistant: true,
        bootstrapRequestId: planId,
        bootstrapDirectoryKey: dirKey,
        bootstrapNodeId: nodeId,
      },
    });
    assert.equal(seeded.expectedWorkspaceIdentity, dirKey);

    // Predecessor termination is cleared when markStarted marks the resumed/restarted record running again.
    server.registry.markStopped('direct-replay-coord', 'stopped', {
      exitCode: 0, signal: null, reason: 'stopped', lifecycle: 'stopped', terminatedAt: Date.now(), requestedStop: 'stop',
    });
    assert.ok(server.registry.getSession('direct-replay-coord')?.termination);
    const resumedRecord = server.registry.markStarted('direct-replay-coord', 42424);
    assert.equal(resumedRecord.lifecycle, 'running');
    assert.equal(resumedRecord.termination, undefined);
    server.registry.setLifecycle('direct-replay-coord', 'stopped');

    // 1. Rebound node with intact physical directory -> direct resume_session & restart_session refuse with 0 spawns.
    writeMeshes([{ id: nodeId, workspace: otherWorkspace, repoRoot: otherWorkspace, daemonId }]);
    const directResumeRebound = await server.handleRequest({ type: 'resume_session', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(directResumeRebound.success, false);
    assert.match(String(directResumeRebound.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);

    const directRestartRebound = await server.handleRequest({ type: 'restart_session', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(directRestartRebound.success, false);
    assert.match(String(directRestartRebound.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);

    // 2. Removed node with intact physical directory -> direct resume_session refuses with 0 spawns.
    writeMeshes([]);
    const directResumeRemoved = await server.handleRequest({ type: 'resume_session', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(directResumeRemoved.success, false);
    assert.match(String(directResumeRemoved.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);
    assert.equal(`${fs.lstatSync(workspace).dev}:${fs.lstatSync(workspace).ino}`, dirKey);

    // 3. Explicit guarded capability is advertised in host diagnostics.
    const diagnostics = await server.handleRequest({ type: 'get_host_diagnostics', payload: { includeSessions: false } });
    assert.equal(diagnostics.success, true);
    assert.ok((diagnostics.result as any).supportedRequestTypes.includes('resume_session_if_bootstrap_valid'));

    // 4. Conflicting live meshHost.hostDaemonId with matching journal.daemonId + localMachineId + intact dir/node -> refused with 0 spawns.
    fs.writeFileSync(path.join(root, 'meshes.json'), JSON.stringify({
      meshes: [{
        id: meshId,
        name: 'approved-app',
        repoIdentity: 'local:direct-replay',
        meshHost: { role: 'host', hostDaemonId: 'daemon_mach_other_host' },
        nodes: [{ id: nodeId, workspace, repoRoot: workspace, daemonId }],
      }],
    }));
    const conflictingHostResume = await server.handleRequest({ type: 'resume_session_if_bootstrap_valid', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(conflictingHostResume.success, false);
    assert.match(String(conflictingHostResume.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);

    const conflictingHostRestart = await server.handleRequest({ type: 'restart_session', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(conflictingHostRestart.success, false);
    assert.match(String(conflictingHostRestart.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);

    // 5. Missing local machine identity (config.json removed) with valid meshes.json + intact dir/node -> refused with 0 spawns.
    writeMeshes([{ id: nodeId, workspace, repoRoot: workspace, daemonId }]);
    fs.unlinkSync(path.join(root, 'config.json'));
    const missingIdentityResume = await server.handleRequest({ type: 'resume_session_if_bootstrap_valid', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(missingIdentityResume.success, false);
    assert.match(String(missingIdentityResume.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);

    const missingIdentityRestart = await server.handleRequest({ type: 'restart_session', payload: { sessionId: 'direct-replay-coord' } });
    assert.equal(missingIdentityRestart.success, false);
    assert.match(String(missingIdentityRestart.error), /project_coordinator_changed/);
    assert.equal(server.runtimes.size, 0);
  } finally {
    if (prevConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR;
    else process.env.ADHDEV_CONFIG_DIR = prevConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fresh create_session_if_bootstrap_valid advertises capability and refuses on receiving host when approved node changes after socket write before host dispatch', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { SessionHostClient } = await import('@adhdev/session-host-core');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sh-bc-')));
  const workspace = path.join(root, 'approved-create');
  const otherWorkspace = path.join(root, 'rebound-create');
  fs.mkdirSync(workspace, { mode: 0o700 });
  fs.mkdirSync(otherWorkspace, { mode: 0o700 });
  const stat = fs.lstatSync(workspace);
  const dirKey = `${stat.dev}:${stat.ino}`;
  const planId = `new-${'f'.repeat(64)}`;
  const meshId = `mesh_${'f'.repeat(32)}`;
  const nodeId = 'node_boot_create_1';
  const daemonId = 'daemon_mach_create_host';
  const sockPath = path.join(root, 'c.sock');
  const prevConfigDir = process.env.ADHDEV_CONFIG_DIR;
  process.env.ADHDEV_CONFIG_DIR = root;
  const server = new SessionHostServer({
    appName: `adhdev-create-guard-${process.pid}`,
    endpoint: { kind: 'unix', path: sockPath },
    storageRootDir: path.join(root, 'storage'),
    instanceConfigDir: root,
  }) as any;
  const client = new SessionHostClient({ endpoint: { kind: 'unix', path: sockPath } });
  try {
    const diagnostics = await server.handleRequest({ type: 'get_host_diagnostics', payload: { includeSessions: false } });
    assert.equal(diagnostics.success, true);
    assert.ok((diagnostics.result as any).supportedRequestTypes.includes('create_session_if_bootstrap_valid'));

    const missingPin = await server.handleRequest({
      type: 'create_session_if_bootstrap_valid',
      payload: {
        sessionId: 'boot-create-missing-pin',
        providerType: 'claude-cli',
        category: 'cli',
        workspace,
        expectedWorkspaceIdentity: '',
        launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-never-spawn'] },
        clientId: 'daemon_create_test',
        clientType: 'daemon',
      },
    });
    assert.equal(missingPin.success, false);
    assert.match(String(missingPin.error), /project_path_exists/);

    fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ machineId: 'mach_create_host' }));
    const journalDir = path.join(root, 'assistant', 'project-bootstrap');
    fs.mkdirSync(journalDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(journalDir, `${planId}.json`), JSON.stringify({
      id: planId,
      plan: { name: 'approved-create', path: workspace, machine: 'fixture', daemonId, goal: 'Build.', stack: 'static-web', git: { mode: 'none' } },
      createdAt: Date.now(),
      expiresAt: Date.now() + 3_600_000,
      state: 'running',
      parent: `${fs.lstatSync(root).dev}:${fs.lstatSync(root).ino}`,
      directory: dirKey,
      meshId,
      coordinatorNodeId: nodeId,
    }));
    const writeMeshes = (nodes: Array<Record<string, unknown>>, hostDaemonId = daemonId) => {
      fs.writeFileSync(path.join(root, 'meshes.json'), JSON.stringify({
        meshes: [{
          id: meshId,
          name: 'approved-create',
          repoIdentity: 'local:create-guard',
          meshHost: { role: 'host', hostDaemonId },
          nodes,
        }],
      }));
    };
    writeMeshes([{ id: nodeId, workspace, repoRoot: workspace, daemonId }]);

    // Mutate the approved node binding AFTER the sender's beforeWrite passes and bytes hit the socket,
    // immediately before the receiving host dispatches create_session_if_bootstrap_valid.
    let beforeWriteRan = false;
    let mutatedBeforeDispatch = false;
    const origHandleRequest = server.handleRequest.bind(server);
    server.handleRequest = async (req: any, socket: any) => {
      if (req.type === 'create_session_if_bootstrap_valid' && !mutatedBeforeDispatch) {
        mutatedBeforeDispatch = true;
        writeMeshes([{ id: nodeId, workspace: otherWorkspace, repoRoot: otherWorkspace, daemonId }]);
      }
      return origHandleRequest(req, socket);
    };

    await server.start();
    await client.connect();

    const response = await client.request({
      type: 'create_session_if_bootstrap_valid',
      payload: {
        sessionId: 'boot-create-race-1',
        providerType: 'claude-cli',
        category: 'cli',
        workspace,
        expectedWorkspaceIdentity: dirKey,
        launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-never-spawn'] },
        clientId: 'daemon_create_test',
        clientType: 'daemon',
        meta: {
          meshCoordinatorFor: meshId,
          managedByAssistant: true,
          bootstrapRequestId: planId,
          bootstrapDirectoryKey: dirKey,
          bootstrapNodeId: nodeId,
        },
      },
    }, {
      beforeWrite: () => {
        // Sender-side pre-write check sees the approved binding still valid.
        const raw = JSON.parse(fs.readFileSync(path.join(root, 'meshes.json'), 'utf8'));
        assert.equal(raw.meshes[0].nodes[0].workspace, workspace);
        beforeWriteRan = true;
      },
    });

    assert.equal(beforeWriteRan, true);
    assert.equal(mutatedBeforeDispatch, true);
    assert.equal(response.success, false);
    assert.match(String(response.error), /project_coordinator_changed/);
    assert.equal(server.registry.getSession('boot-create-race-1'), null);
    assert.equal(server.runtimes.size, 0);
    assert.equal(`${fs.lstatSync(workspace).dev}:${fs.lstatSync(workspace).ino}`, dirKey);

    // Receiving-host binding gate is also preserved on create_session_if_workspace_identity.
    const wsOnlyResp = await client.request({
      type: 'create_session_if_workspace_identity',
      payload: {
        sessionId: 'boot-create-race-ws-only',
        providerType: 'claude-cli',
        category: 'cli',
        workspace,
        expectedWorkspaceIdentity: dirKey,
        launchCommand: { command: '/bin/sh', args: ['-c', 'echo should-never-spawn'] },
        clientId: 'daemon_create_test',
        clientType: 'daemon',
        meta: {
          meshCoordinatorFor: meshId,
          managedByAssistant: true,
          bootstrapRequestId: planId,
          bootstrapDirectoryKey: dirKey,
          bootstrapNodeId: nodeId,
        },
      },
    });
    assert.equal(wsOnlyResp.success, false);
    assert.match(String(wsOnlyResp.error), /project_coordinator_changed/);
    assert.equal(server.registry.getSession('boot-create-race-ws-only'), null);
    assert.equal(server.runtimes.size, 0);
  } finally {
    await client.close().catch(() => {});
    await server.stop().catch(() => {});
    if (prevConfigDir === undefined) delete process.env.ADHDEV_CONFIG_DIR;
    else process.env.ADHDEV_CONFIG_DIR = prevConfigDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
