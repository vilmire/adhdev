/**
 * Owner-words file-transfer approval (owner-words design 2026-11-30 §3.5 follow-up, W6):
 *   - the assistant approves / rejects a waiting agent transfer on BOTH machines, only on the owner's own
 *     message in this turn, quoted, and only when those words ask to approve / reject a TRANSFER;
 *   - the approval reaches the other machine as the `owner_decision` op of the transfer control plane, accepted
 *     only from the other end of that transfer (or, for the source, the daemon that forwarded the request);
 *   - the decision item is recorded as an owner answer `via: assistant` with `interpretedFrom`;
 *   - confused deputy: other words, a quote reused for a second transfer, a transfer created after the owner
 *     spoke, several waiting transfers, a replace-files transfer, relay turns / coordinators / remote assistants;
 *   - W6: with `file_transfer_routine` on, a routine transfer is auto-answered AND approved on both machines.
 */
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const testConfigDir = join(tmpdir(), `adhdev-xfer-owner-${randomUUID().slice(0, 8)}`, '.adhdev');
const cfg = vi.hoisted(() => ({ workspaces: [] as Array<{ id: string; path: string; label?: string }> }));
vi.mock('../../src/config/config.js', () => ({
  getConfigDir: () => { if (!existsSync(testConfigDir)) mkdirSync(testConfigDir, { recursive: true }); return testConfigDir; },
  getMachineId: () => 'test-machine',
  getMachineNickname: () => null,
  loadConfig: () => ({ workspaces: cfg.workspaces }),
}));
const SID = 'assistant-session-1';
vi.mock('../../src/assistant/assistant-registry.js', () => ({
  getAssistantRegistry: () => ({ read: () => ({ sessionId: SID }), reload: () => ({ sessionId: SID }) }),
}));
const coordinatorMesh = vi.hoisted(() => ({ meshId: '' }));
vi.mock('../../src/mesh/coordinator-registry.js', async (orig) => ({
  ...(await orig() as object),
  getCoordinatorForSession: (sid: string) => (sid === 'coord-session-1' ? { meshId: coordinatorMesh.meshId } : undefined),
}));

import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { createAssistantServices, setAssistantServicesForTests, type AssistantServices } from '../../src/assistant/assistant-services.js';
import { setAssistantProjectPortsForTests, type AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';
import * as ownerTurn from '../../src/assistant/owner-turn-authority.js';
import { applyApprovalPolicyChange, setApprovalPolicyDirForTest } from '../../src/approval-policy/policy-store.js';
import { COMMAND_SOURCE_ARG, stampRouterCommandIngress } from '../../src/commands/command-args.js';
import { attachIpcMcpAuthority } from '../../src/commands/mcp-authority-attach.js';
import { getDaemonCommandRegistry } from '../../src/commands/router.js';
import { __resetMcpSessionCredentialsForTest, mintMcpSessionCredential } from '../../src/commands/mcp-command-ingress.js';
import { loadMeshConfig, saveMeshConfig } from '../../src/config/mesh-config-store.js';
import { answerMissionDecision, buildOwnerDecisions } from '../../src/mesh/mesh-mission-decisions.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { configureProjectTransfer, resetProjectTransferForTest } from '../../src/transfer/runtime.js';
import { setWorkspaceLookupForTest } from '../../src/transfer/workspace-lookup.js';
import { setMeshScopeResolverForTest } from '../../src/transfer/workspace-scope.js';
import { LinkBroker, makeSide, readTree, waitFor, writeTree, type Side } from './helpers.js';
import type { LocalMeshEntry } from '../../src/repo-mesh-types.js';

const cleanups: Array<() => void> = [];
let meshId = '';
let svc: AssistantServices;
let a: Side; let s: Side; let b: Side; let x: Side;
let peers: Map<string, Side>;
let msgSeq = 0;

const meshEntry = (): LocalMeshEntry => ({
  id: meshId, name: 'Blog', repoIdentity: 'github.com/acme/blog',
  nodes: [
    { id: 'n-a', workspace: a.ws.path, daemonId: 'daemon_mach_a' },
    { id: 'n-s', workspace: s.ws.path, daemonId: 'daemon_mach_s' },
    { id: 'n-b', workspace: b.ws.path, daemonId: 'daemon_mach_b' },
  ],
}) as unknown as LocalMeshEntry;

beforeEach(() => {
  meshId = `owner-xfer-${randomUUID().slice(0, 8)}`;
  coordinatorMesh.meshId = meshId;
  const broker = new LinkBroker();
  peers = new Map<string, Side>();
  a = makeSide('daemon_mach_a', broker, peers);
  s = makeSide('daemon_mach_s', broker, peers);
  b = makeSide('daemon_mach_b', broker, peers);
  x = makeSide('daemon_mach_x', broker, peers); // a same-account machine that is neither end nor forwarder
  a.engine.shutdown();
  a.engine = configureProjectTransfer(a.ports); // the assistant's daemon
  cleanups.push(() => { for (const side of [a, s, b, x]) side.engine.shutdown(); });
  for (const side of [a, s, b, x]) side.engine.setAgentAutoApprove(false); // the asking path
  writeTree(a.ws.path, { 'proj/a.txt': 'local', 'proj2/c.txt': 'two' });
  writeTree(s.ws.path, { 'proj/s.txt': 'remote' });
  writeTree(b.ws.path, { 'existing/proj/a.txt': 'old' });
  cfg.workspaces = [{ id: a.ws.id, path: a.ws.path, label: 'src' }];
  saveMeshConfig({ ...loadMeshConfig(), meshes: [meshEntry()] as any });
  setWorkspaceLookupForTest((q) => (q === 'src' || q === a.ws.id ? { id: a.ws.id, path: a.ws.path, label: 'src' } : q === 'ssrc' ? { id: s.ws.id, path: s.ws.path, label: 'ssrc' } : null));
  setMeshScopeResolverForTest((mesh, machine, via) => {
    if (!mesh || (via && !peers.has(via))) return null;
    const side = peers.get(machine);
    return side ? { workspaces: [{ id: side.ws.id, path: side.ws.path, label: side.id === 'daemon_mach_b' ? 'dst' : side.id === 'daemon_mach_s' ? 'ssrc' : 'src' }] } : null;
  });
  svc = createAssistantServices({ configDir: testConfigDir, listMeshes: () => [meshEntry()] });
  setAssistantServicesForTests(svc);
  svc.inputLog.begin(SID);
  ownerTurn.setOwnerTurnAuditDirForTest(testConfigDir);
  setApprovalPolicyDirForTest(testConfigDir);
  setAssistantProjectPortsForTests(() => ({
    selfDaemonId: () => 'daemon_mach_a',
    listMeshes: () => [meshEntry()],
    isHostedHere: () => true,
    aliases: () => ({}),
    coordinators: () => [],
    lastCoordinatorSessionId: () => null,
    queueCounts: () => ({ pending: 0, assigned: 0, failed: 0 }),
    activeMissionCount: () => 0,
    pendingApprovals: () => 0,
    relay: { openThread: vi.fn(), isThreadOpen: () => false, lastRelayAt: () => 0 },
    execute: vi.fn(async () => ({ success: true })) as any,
    remoteHost: () => ({ label: 'host-box', hostDaemonId: 'daemon_mach_h', hostMeshId: meshId, reachable: true }),
    callHost: vi.fn() as any,
    coordinatorTurns: () => ({ open: false, committed: [] }),
    meshStatusLine: () => null,
  }) as unknown as AssistantProjectPorts);
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  resetProjectTransferForTest();
  setWorkspaceLookupForTest(null);
  setMeshScopeResolverForTest(null);
  setAssistantProjectPortsForTests(null);
  setAssistantServicesForTests(null);
  ownerTurn.setOwnerTurnAuditDirForTest(null);
  setApprovalPolicyDirForTest(null);
  (ownerTurn as { resetOwnerTurnQuoteBindingsForTest?: () => void }).resetOwnerTurnQuoteBindingsForTest?.();
  __resetMcpSessionCredentialsForTest();
  try { MeshRuntimeStore.getInstance().clearMissionsForMesh(meshId); } catch { /* fresh */ }
  MeshRuntimeStore.resetForTests();
  try { rmSync(dirname(testConfigDir), { recursive: true, force: true }); } catch { /* best effort */ }
});

const verb = () => getDaemonCommandRegistry().get(ASSISTANT_VERB.fileTransfer)!;
function call(args: Record<string, unknown>, o: { coordinator?: boolean; external?: boolean; worker?: boolean } = {}): Promise<Record<string, any>> {
  let raw: Record<string, unknown> = { project: 'Blog', assistantSessionId: SID, ...args };
  raw.mcpSessionCredential = mintMcpSessionCredential({ sessionId: SID, isCoordinator: o.coordinator === true });
  if (o.worker) raw.bind = 'worker-bind-token';
  if (o.external) raw = stampRouterCommandIngress(raw, { source: 'external_agent', inProcess: false });
  return (verb().run as any)({}, raw);
}
/** The owner's own chat message opens a new turn. */
function ownerSays(text: string): void {
  svc.inputLog.closeTurn(SID);
  svc.inputLog.append(SID, 'human', { messageId: `m${++msgSeq}`, text });
}
function relayOpens(): void {
  svc.inputLog.closeTurn(SID);
  svc.inputLog.append(SID, 'relay', { messageId: `r${++msgSeq}` });
}
const tick = () => new Promise((r) => setTimeout(r, 5));

const REQ = { action: 'request', from_workspace: 'src', selected: ['proj'], to_daemon_id: 'daemon_mach_b', to_workspace: 'dst', final_name: 'incoming' };
const decisionOf = (id: string) => buildOwnerDecisions(meshId).find((d) => d.transferId === id);
const itemOf = (itemId: string) => MeshRuntimeStore.getInstance().missionItems().getItem(meshId, itemId)!;

describe('assistant approves a waiting transfer on the owner\'s words', () => {
  it('approves on both machines, the transfer completes, and the decision is the owner\'s answer via assistant with their words', async () => {
    const r = await call(REQ);
    expect(r).toMatchObject({ success: true, awaitingOwner: true });
    ownerSays('네, 그 파일 전송 승인해줘');
    const out = await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: '그 파일 전송 승인해줘' });
    expect(out).toMatchObject({ success: true, transferId: r.transferId, decision: 'approve' });
    expect(a.engine.get(r.transferId)!.localApproval).toMatchObject({ via: 'assistant' });
    expect(b.engine.get(r.transferId)!.localApproval).toMatchObject({ via: 'assistant', relayedBy: 'daemon_mach_a' });
    await waitFor(() => a.engine.get(r.transferId)?.state === 'completed' && b.engine.get(r.transferId)?.state === 'completed');
    expect(readTree(b.ws.path)['incoming/proj/a.txt']).toBe('local');
    const item = itemOf(r.decisionItemId);
    expect(item.state).toBe('answered');
    expect(item.decision!.answer).toMatchObject({ by: 'owner', via: 'assistant', interpretedFrom: '그 파일 전송 승인해줘' });
    expect(item.decision!.options.find((o) => o.id === item.decision!.answer!.optionId)!.label).toBe('Approve');
  });

  it('rejects on the owner\'s words: cancelled on both machines, recorded as their "Reject"', async () => {
    const r = await call(REQ);
    ownerSays('cancel that file transfer please');
    const out = await call({ action: 'reject', transfer_id: r.transferId, interpreted_from: 'cancel that file transfer' });
    expect(out).toMatchObject({ success: true, decision: 'reject' });
    expect(a.engine.get(r.transferId)!.state).toBe('cancelled');
    await waitFor(() => b.engine.get(r.transferId)?.state === 'cancelled');
    const item = itemOf(r.decisionItemId);
    expect(item.decision!.answer).toMatchObject({ via: 'assistant', interpretedFrom: 'cancel that file transfer' });
    expect(item.decision!.options.find((o) => o.id === item.decision!.answer!.optionId)!.label).toBe('Reject');
  });

  it('works when the files are on another machine: the forwarding daemon carries it to the source, which relays to the target', async () => {
    const r = await call({ ...REQ, from_daemon_id: 'daemon_mach_s', from_workspace: 'ssrc' });
    expect(r).toMatchObject({ success: true, sourceMachine: 'daemon_mach_s' });
    ownerSays('approve the transfer of the files from s');
    const out = await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'approve the transfer of the files from s' });
    expect(out).toMatchObject({ success: true, sourceMachine: 'daemon_mach_s' });
    expect(s.engine.get(r.transferId)!.localApproval).toMatchObject({ via: 'assistant', relayedBy: 'daemon_mach_a' });
    expect(b.engine.get(r.transferId)!.localApproval).toMatchObject({ via: 'assistant', relayedBy: 'daemon_mach_s' });
    await waitFor(() => b.engine.get(r.transferId)?.state === 'completed');
    expect(readTree(b.ws.path)['incoming/proj/s.txt']).toBe('remote');
    const d = MeshRuntimeStore.getInstance().missionItems().findDecisionByKey(meshId, `k:project-transfer:${r.transferId}`, ['answered']);
    expect(d?.decision?.answer).toMatchObject({ via: 'assistant', interpretedFrom: 'approve the transfer of the files from s' });
  });
});

describe('the assistant\'s machine is the TARGET of the transfer', () => {
  async function incoming() {
    const created = await s.engine.create({
      workspaceId: s.ws.id, selected: ['proj'], targetDaemonId: 'daemon_mach_a', targetWorkspaceId: a.ws.id, finalName: 'from-s',
      requestedBy: { role: 'coordinator', sessionId: 'coord-session-1' },
    });
    if (!created.ok) throw new Error(created.code);
    return created.transferId;
  }

  it('approve: the source gets the owner decision first, then this machine approves; the files arrive', async () => {
    const id = await incoming();
    ownerSays('ok, approve the incoming file transfer');
    expect(await call({ action: 'approve', transfer_id: id, interpreted_from: 'approve the incoming file transfer' })).toMatchObject({ success: true });
    expect(s.engine.get(id)!.localApproval).toMatchObject({ via: 'assistant', relayedBy: 'daemon_mach_a' });
    expect(a.engine.get(id)!.localApproval).toMatchObject({ via: 'assistant' });
    await waitFor(() => a.engine.get(id)?.state === 'completed');
    expect(readTree(a.ws.path)['from-s/proj/s.txt']).toBe('remote');
  });

  it('reject: both ends end cancelled', async () => {
    const id = await incoming();
    ownerSays('reject that file transfer');
    expect(await call({ action: 'reject', transfer_id: id, interpreted_from: 'reject that file transfer' })).toMatchObject({ success: true });
    await waitFor(() => TERMINAL.has(String(s.engine.get(id)?.state)) && TERMINAL.has(String(a.engine.get(id)?.state)));
    expect(s.engine.get(id)!.localApproval).toBeUndefined();
  });
});
const TERMINAL = new Set(['cancelled', 'revoked', 'failed', 'expired']);

describe('confused deputy: the owner\'s words must ask for THIS transfer', () => {
  it('owner words about something else, or saying no, do not approve', async () => {
    const r = await call(REQ);
    ownerSays('how is the blog doing? approve the release if it is green');
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'how is the blog doing?' })).toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'approve the release if it is green' })).toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
    ownerSays('파일 보내지 마');
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: '파일 보내지 마' })).toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'send the files, approved' })).toMatchObject({ success: false, code: 'interpreted_from_not_in_owner_message' });
    expect(a.engine.get(r.transferId)!.localApproval).toBeUndefined();
    expect(b.engine.get(r.transferId)!.localApproval).toBeUndefined();
    expect(decisionOf(r.transferId)).toBeDefined(); // still open
  });

  it('one owner turn decides one transfer unless the message names each one', async () => {
    const r1 = await call(REQ);
    const r2 = await call({ ...REQ, selected: ['proj2'], final_name: 'second' });
    // Names only r1. After r1 is approved, r2 is the only one waiting, so the ambiguity check alone would
    // pass; a DIFFERENT fragment of the same message must still not approve r2.
    const msg = `approve file transfer ${r1.transferId.slice(0, 8)}. send the files, approved`;
    ownerSays(msg);
    expect(await call({ action: 'approve', transfer_id: r1.transferId, interpreted_from: `approve file transfer ${r1.transferId.slice(0, 8)}` })).toMatchObject({ success: true });
    expect(await call({ action: 'approve', transfer_id: r2.transferId, interpreted_from: 'send the files, approved' })).toMatchObject({ success: false, code: 'interpreted_from_already_used' });
    expect(a.engine.get(r2.transferId)!.localApproval).toBeUndefined();
    expect(b.engine.get(r2.transferId)!.localApproval).toBeUndefined();
  });

  it('a message that names both transfers may approve both', async () => {
    const r1 = await call(REQ);
    const r2 = await call({ ...REQ, selected: ['proj2'], final_name: 'second' });
    const quote = `approve file transfer ${r1.transferId.slice(0, 8)} and ${r2.transferId.slice(0, 8)}`;
    ownerSays(quote);
    expect(await call({ action: 'approve', transfer_id: r1.transferId, interpreted_from: quote })).toMatchObject({ success: true });
    expect(await call({ action: 'approve', transfer_id: r2.transferId, interpreted_from: quote })).toMatchObject({ success: true });
  });

  it('a message that names two ids but approves one cannot lend its approval to the other', async () => {
    const r1 = await call(REQ);
    const r2 = await call({ ...REQ, selected: ['proj2'], final_name: 'second' });
    const approve = `approve file transfer ${r1.transferId.slice(0, 8)}`;
    ownerSays(`${approve}. what is ${r2.transferId.slice(0, 8)} for?`);
    expect(await call({ action: 'approve', transfer_id: r1.transferId, interpreted_from: approve })).toMatchObject({ success: true });
    expect(await call({ action: 'approve', transfer_id: r2.transferId, interpreted_from: approve })).toMatchObject({ success: false, code: 'interpreted_from_already_used' });
    expect(b.engine.get(r2.transferId)!.localApproval).toBeUndefined();
  });

  it('an approving clause lifted out of a message that also says no is refused', async () => {
    const r = await call(REQ);
    ownerSays('그 파일 보내지 마. 블로그 배포는 승인, 전송 진행 상황만 알려줘');
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: '전송 진행 상황만 알려줘' })).toMatchObject({ success: false });
    ownerSays('do not send it yet. file transfer approved later maybe');
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'file transfer approved' })).toMatchObject({ success: false, code: 'owner_message_mixed_intent' });
    expect(a.engine.get(r.transferId)!.localApproval).toBeUndefined();
    expect(b.engine.get(r.transferId)!.localApproval).toBeUndefined();
  });

  it('a transfer requested after the owner spoke is not covered by their words', async () => {
    ownerSays('approve the file transfer');
    await tick();
    const late = await call(REQ);
    expect(await call({ action: 'approve', transfer_id: late.transferId, interpreted_from: 'approve the file transfer' })).toMatchObject({ success: false, code: 'TRANSFER_NEWER_THAN_OWNER_MESSAGE' });
    expect(a.engine.get(late.transferId)!.localApproval).toBeUndefined();
    expect(b.engine.get(late.transferId)!.localApproval).toBeUndefined();
  });

  it('with several transfers waiting, generic words do not say which; naming the id does', async () => {
    const r1 = await call(REQ);
    const r2 = await call({ ...REQ, selected: ['proj2'], final_name: 'second' });
    ownerSays(`approve the file transfer; I mean ${r2.transferId.slice(0, 6)}`);
    expect(await call({ action: 'approve', transfer_id: r1.transferId, interpreted_from: 'approve the file transfer' })).toMatchObject({ success: false, code: 'TRANSFER_AMBIGUOUS' });
    // the refused attempt released the quote binding; the named one goes through
    expect(await call({ action: 'approve', transfer_id: r2.transferId, interpreted_from: `approve the file transfer; I mean ${r2.transferId.slice(0, 6)}` })).toMatchObject({ success: true });
    expect(a.engine.get(r1.transferId)!.localApproval).toBeUndefined();
  });

  it('a transfer that replaces files stays with the dashboard', async () => {
    const r = await call({ ...REQ, to_workspace: 'dst', target_mode: 'existing_path', target_dir: 'existing', final_name: undefined, selected: ['proj/a.txt'] });
    expect(r).toMatchObject({ success: true, replacedFiles: 1 });
    ownerSays('approve the file transfer');
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'approve the file transfer' })).toMatchObject({ success: false, code: 'OVERWRITE_NEEDS_DASHBOARD' });
    expect(b.engine.get(r.transferId)!.localApproval).toBeUndefined();
  });

  it('non-owner relays never approve: relay turn, coordinator / worker credential, remote assistant', async () => {
    const r = await call(REQ);
    relayOpens();
    expect(await call({ action: 'approve', transfer_id: r.transferId, interpreted_from: 'approve the file transfer' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
    ownerSays('approve the file transfer');
    const q = { action: 'approve', transfer_id: r.transferId, interpreted_from: 'approve the file transfer' };
    expect(await call(q, { coordinator: true })).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    expect(await call(q, { worker: true })).toMatchObject({ success: false, code: 'COMMAND_SOURCE_REJECTED' });
    expect(await call(q, { external: true })).toMatchObject({ success: false, code: 'owner_turn_required' });
    // the coordinator's own transfer verb has no approve action at all
    const raw: Record<string, unknown> = { action: 'approve', transferId: r.transferId };
    attachIpcMcpAuthority(raw, 'project_transfer_agent', { sessionCredential: mintMcpSessionCredential({ sessionId: 'coord-session-1', meshId, isCoordinator: true }) });
    raw[COMMAND_SOURCE_ARG] = 'ipc';
    expect(await (getDaemonCommandRegistry().get('project_transfer_agent')!.run as any)({}, raw)).toMatchObject({ success: false, code: 'INVALID_ARGS' });
    expect(a.engine.get(r.transferId)!.localApproval).toBeUndefined();
    expect(b.engine.get(r.transferId)!.localApproval).toBeUndefined();
  });

  it('decision_answer still cannot stand in for the approval (only the transfer path records it)', async () => {
    const r = await call(REQ);
    const opt = decisionOf(r.transferId)!.options[0]!.id;
    expect(answerMissionDecision({ meshId, itemId: r.decisionItemId, optionId: opt, interpretedFrom: 'yes' }, { by: 'owner', via: 'assistant' })).toMatchObject({ ok: false, code: 'transfer_decision_dashboard_only' });
    expect(answerMissionDecision({ meshId, itemId: r.decisionItemId, optionId: opt }, { by: 'owner', via: 'push', ingress: 'transfer_owner_decision' })).toMatchObject({ ok: false, code: 'transfer_decision_dashboard_only' });
  });
});

describe('owner_decision peer op (transfer control plane)', () => {
  const proof = () => ({ basis: 'owner_turn', interpretedFrom: 'approve the file transfer', messageId: 'm', openedAt: Date.now() + 1000 });

  it('only the other end (or the forwarder, to the source) may carry it', async () => {
    const r = await call(REQ);
    const rec = a.engine.get(r.transferId)!;
    // a same-account machine that is neither end of this transfer nor its forwarder
    expect(await b.engine.handlePeerOp('daemon_mach_x', { op: 'owner_decision', transferId: rec.id, selectionDigest: rec.selectionDigest, decision: 'approve', proof: proof() })).toMatchObject({ ok: false, code: 'PEER_UNAUTHORIZED' });
    expect(await a.engine.handlePeerOp('daemon_mach_x', { op: 'owner_decision', transferId: rec.id, decision: 'approve', proof: proof() })).toMatchObject({ ok: false, code: 'PEER_UNAUTHORIZED' });
    // the other end with a wrong digest
    expect(await b.engine.handlePeerOp('daemon_mach_a', { op: 'owner_decision', transferId: rec.id, selectionDigest: 'f'.repeat(64), decision: 'approve', proof: proof() })).toMatchObject({ ok: false, code: 'APPROVAL_MISMATCH' });
    // an owner-created transfer (no agent request) is never decided this way
    const own = await a.engine.create({ workspaceId: a.ws.id, selected: ['proj'], targetDaemonId: 'daemon_mach_b', targetWorkspaceId: b.ws.id, finalName: 'o' });
    if (!own.ok) throw new Error(own.code);
    expect(await b.engine.handlePeerOp('daemon_mach_a', { op: 'owner_decision', transferId: own.transferId, selectionDigest: own.record.selectionDigest, decision: 'approve', proof: proof() })).toMatchObject({ ok: false, code: 'NOT_AGENT_REQUEST' });
    expect(b.engine.get(rec.id)!.localApproval).toBeUndefined();
  });

  it('the standing basis is taken from the other end (one owner, one policy) and never from a forwarder', async () => {
    const r = await call({ ...REQ, from_daemon_id: 'daemon_mach_s', from_workspace: 'ssrc' });
    const rec = s.engine.get(r.transferId)!;
    expect(await s.engine.handlePeerOp('daemon_mach_a', { op: 'owner_decision', transferId: rec.id, decision: 'approve', proof: { basis: 'standing_policy', meshId } })).toMatchObject({ ok: false, code: 'PEER_UNAUTHORIZED' });
    const local = await call(REQ);
    const lrec = a.engine.get(local.transferId)!;
    expect(await b.engine.handlePeerOp('daemon_mach_a', { op: 'owner_decision', transferId: lrec.id, selectionDigest: lrec.selectionDigest, decision: 'approve', proof: { basis: 'standing_policy', meshId } })).toMatchObject({ ok: true, decision: 'approve' });
    expect(b.engine.get(lrec.id)!.localApproval).toMatchObject({ via: 'standing_policy', relayedBy: 'daemon_mach_a' });
  });
});

describe('W6: the standing class file_transfer_routine answers AND approves a routine transfer', () => {
  it('with the class on, a new-folder request is approved on both machines and its decision auto-answered', async () => {
    applyApprovalPolicyChange({ classes: { file_transfer_routine: true } }, 'test');
    const r = await call(REQ);
    expect(r).toMatchObject({ success: true, autoApproved: true, approvedBy: 'standing_policy' });
    const item = itemOf(r.decisionItemId);
    expect(item.state).toBe('answered');
    expect(item.decision!.answer).toMatchObject({ by: 'standing_policy', via: 'auto' });
    expect(a.engine.get(r.transferId)!.localApproval).toMatchObject({ via: 'standing_policy' });
    expect(b.engine.get(r.transferId)!.localApproval).toMatchObject({ via: 'standing_policy', relayedBy: 'daemon_mach_a' });
    await waitFor(() => b.engine.get(r.transferId)?.state === 'completed');
  });

  it('when the target refuses, the decision goes back to the owner with no recommendation', async () => {
    applyApprovalPolicyChange({ classes: { file_transfer_routine: true } }, 'test');
    const orig = b.engine.handlePeerOp.bind(b.engine);
    vi.spyOn(b.engine, 'handlePeerOp').mockImplementation(async (sender, args) => (args?.op === 'owner_decision' ? { ok: false, code: 'STANDING_POLICY_OFF' } : orig(sender, args)));
    const r = await call(REQ);
    expect(r).toMatchObject({ success: true, autoApproved: false, awaitingOwner: true });
    const item = itemOf(r.decisionItemId);
    expect(item.state).toBe('open');
    expect(item.decision!.recommended).toBeUndefined();
    expect(a.engine.get(r.transferId)!.localApproval).toBeUndefined();
    expect(b.engine.get(r.transferId)!.localApproval).toBeUndefined();
  });

  it('with the class off nothing is recommended and nothing is approved (unchanged)', async () => {
    const r = await call(REQ);
    expect(r).toMatchObject({ success: true, autoApproved: false });
    expect(itemOf(r.decisionItemId).decision!.recommended).toBeUndefined();
    expect(a.engine.get(r.transferId)!.localApproval).toBeUndefined();
  });
});
