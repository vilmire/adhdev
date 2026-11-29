/**
 * Owner-words assistant actions (design 2026-11-30, P2): every owner-gated action needs the owner's own message
 * to have opened the turn AND `interpretedFrom` quoting it. Covers approval_policy widening (+ the W3 risky set),
 * the `staged` tool, `project_send` interrupt / steer, and the `remote_assistant` tool — allowed with an owner turn,
 * refused from a relay turn, from the server-stamped ws source and for external_agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = { dir: '' };
vi.mock('../../src/config/config.js', () => ({
    getConfigDir: () => {
        if (!existsSync(state.dir)) mkdirSync(state.dir, { recursive: true });
        return state.dir;
    },
    getMachineId: () => 'test-machine',
    getMachineNickname: () => null,
}));

import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { approvalPolicyHandlers } from '../../src/commands/high-family/approval-policy.js';
import { assistantOwnerWordsHandlers } from '../../src/commands/high-family/assistant-owner-words.js';
import { assistantProjectHandlers } from '../../src/commands/high-family/assistant.js';
import { assistantStoreHandlers } from '../../src/commands/high-family/assistant-store.js';
import { stampRouterCommandIngress } from '../../src/commands/command-args.js';
import { __resetMcpSessionCredentialsForTest, mintMcpSessionCredential } from '../../src/commands/mcp-command-ingress.js';
import { AssistantRegistry, setAssistantRegistryForTests } from '../../src/assistant/assistant-registry.js';
import { createAssistantServices, setAssistantServicesForTests, type AssistantServices } from '../../src/assistant/assistant-services.js';
import { setAssistantProjectPortsForTests, type AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';
import { clearRemoteAssistantServerPortForTest, registerRemoteAssistantServerPort } from '../../src/assistant/remote-assistant-server-port.js';
import { ownerTurnAuditPath, setOwnerTurnAuditDirForTest } from '../../src/assistant/owner-turn-authority.js';
import { assistantExecution } from '../../src/assistant/assistant-execution.js';
import { prepareOwnerActionChat } from '../../src/assistant/assistant-action-ingress.js';
import { applyApprovalPolicyChange, approvalPolicyPath, isClassEnabled, setApprovalPolicyDirForTest } from '../../src/approval-policy/policy-store.js';
import { setApprovalPolicyPushListener } from '../../src/approval-policy/push.js';
import type { LocalMeshEntry } from '../../src/repo-mesh-types.js';

const SID = 'assistant-1';
const OWNER_TEXT = 'ask me less often about approvals, turn on routine publishing and the staged memory is fine to apply';
let svc: AssistantServices;
let pushed: any[];
let msgSeq = 0;
const executeSpy = vi.fn(async () => ({ success: true }));
/** Remote-hosted project (item: interrupt / steer through the host's `send` op). */
const remote_ = { hosted: true };
const callHostSpy = vi.fn(async (..._a: unknown[]): Promise<any> => ({ ok: true, result: { success: true, result: { status: 'accepted', coordinatorSessionId: 'hc1', messageId: 'm' } } }));
const meshes = [{ id: 'mesh_a', name: 'ADHDev', repoIdentity: 'github.com/vilmire/adhdev', nodes: [{ id: 'n1', workspace: '/w/adhdev', daemonId: 'daemon_mach_self' }] } as unknown as LocalMeshEntry];

const authed = (extra: Record<string, unknown> = {}) => ({
    assistantSessionId: SID, mcpSessionCredential: mintMcpSessionCredential({ sessionId: SID, isCoordinator: false }), ...extra,
});
const external = (extra: Record<string, unknown> = {}) => stampRouterCommandIngress({ ...authed(extra) }, { source: 'external_agent', inProcess: false });
const policy = (extra: Record<string, unknown>, a = authed) => approvalPolicyHandlers[ASSISTANT_VERB.approvalPolicy]({ components: () => ({}) } as any, a(extra) as any) as Promise<any>;
const staged = (extra: Record<string, unknown>, a = authed) => assistantOwnerWordsHandlers[ASSISTANT_VERB.staged]({} as any, a(extra) as any) as Promise<any>;
const remote = (extra: Record<string, unknown>, a = authed) => assistantOwnerWordsHandlers[ASSISTANT_VERB.remoteAssistant]({} as any, a(extra) as any) as Promise<any>;
const send = (extra: Record<string, unknown>, a = authed) => assistantProjectHandlers[ASSISTANT_VERB.projectSend]({} as any, a({ project: 'adhdev', ...extra }) as any) as Promise<any>;
const memory = (extra: Record<string, unknown>) => assistantStoreHandlers[ASSISTANT_VERB.memory]({} as any, { assistantSessionId: SID, ...extra }) as Promise<any>;

/** The owner's own chat message opens a new turn (the previous one committed). */
function ownerSays(text: string = OWNER_TEXT, opts: { serverStamped?: boolean; unverified?: boolean } = {}): void {
    svc.inputLog.closeTurn(SID);
    msgSeq += 1;
    svc.inputLog.append(SID, opts.unverified ? 'human_unverified' : 'human', { messageId: `m${msgSeq}`, text, ...(opts.serverStamped ? { serverStamped: true } : {}) });
}
/** A relay (project output) opens the turn: no owner behind it. */
function relayOpens(): void {
    svc.inputLog.closeTurn(SID);
    svc.inputLog.append(SID, 'relay', { messageId: `r${++msgSeq}` });
}
const audit = (): Array<Record<string, unknown>> => existsSync(ownerTurnAuditPath())
    ? readFileSync(ownerTurnAuditPath(), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [];

beforeEach(() => {
    state.dir = mkdtempSync(join(tmpdir(), 'adhdev-owner-words-'));
    const registry = new AssistantRegistry({ configDir: state.dir });
    registry.bindSession({ sessionId: SID, cliType: 'claude-cli', workspace: state.dir, at: 1 });
    setAssistantRegistryForTests(registry);
    svc = createAssistantServices({ configDir: state.dir, listMeshes: () => meshes, isMeshHostedHere: () => true });
    setAssistantServicesForTests(svc);
    svc.inputLog.begin(SID);
    setOwnerTurnAuditDirForTest(state.dir);
    setApprovalPolicyDirForTest(state.dir);
    rmSync(approvalPolicyPath(), { force: true });
    pushed = [];
    setApprovalPolicyPushListener((p) => pushed.push(p));
    executeSpy.mockClear();
    callHostSpy.mockClear();
    remote_.hosted = true;
    setAssistantProjectPortsForTests(() => ({
        selfDaemonId: () => 'daemon_mach_self',
        listMeshes: () => meshes,
        isHostedHere: () => remote_.hosted,
        aliases: () => ({}),
        coordinators: () => [{ sessionId: 'c1', idle: true, modalParked: false, managedByAssistant: true }],
        lastCoordinatorSessionId: () => 'c1',
        queueCounts: () => ({ pending: 0, assigned: 0, failed: 0 }),
        activeMissionCount: () => 0,
        pendingApprovals: () => 0,
        relay: { assistantSessionId: () => SID, recordProjectRead: vi.fn(), openThread: vi.fn(), recordSkillAttaches: vi.fn(), isThreadOpen: () => true, lastRelayAt: () => 0 },
        execute: executeSpy,
        remoteHost: () => (remote_.hosted
            ? { label: 'x', hostDaemonId: null, hostMeshId: 'x', reachable: false }
            : { label: 'win-box', hostDaemonId: 'daemon_mach_host', hostMeshId: 'mesh_a', reachable: true }),
        callHost: callHostSpy,
        coordinatorTurns: () => ({ open: false, committed: [] }),
        meshStatusLine: () => null,
        routePreview: async () => null,
        liveSessionStates: () => [],
    } as unknown as AssistantProjectPorts));
});
afterEach(() => {
    setApprovalPolicyPushListener(null);
    setApprovalPolicyDirForTest(null);
    setOwnerTurnAuditDirForTest(null);
    setAssistantProjectPortsForTests(null);
    setAssistantServicesForTests(null);
    setAssistantRegistryForTests(null);
    clearRemoteAssistantServerPortForTest();
    __resetMcpSessionCredentialsForTest();
    rmSync(state.dir, { recursive: true, force: true });
});

describe('approval_policy — the owner\'s words widen it', () => {
    it('applies a widening on the owner\'s message + a quote of it, pushes counts only and audits the use', async () => {
        ownerSays();
        const r = await policy({ action: 'set', classes: { public_publish: true, private_push: true }, interpretedFrom: 'turn on routine publishing' });
        expect(r).toMatchObject({ success: true, changed: [{ class: 'public_publish', from: false, to: true }, { class: 'private_push', from: false, to: true }] });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(true);
        expect(pushed).toEqual([{ kind: 'policy_changed', policy: { classesEnabled: ['public_publish', 'private_push'], classesDisabled: [], by: 'assistant' } }]);
        expect(audit()).toEqual([expect.objectContaining({ action: 'approval_policy.widen', granted: true, messageId: 'm1', interpretedFrom: 'turn on routine publishing', targets: ['public_publish', 'private_push'] })]);
    });

    it('accepts the unverified standalone dashboard owner, like the decision gate', async () => {
        ownerSays(OWNER_TEXT, { unverified: true });
        expect(await policy({ action: 'set', preset: 'fast', interpretedFrom: 'ask me less often about approvals' })).toMatchObject({ success: true });
        expect(isClassEnabled(undefined, 'worktree_lifecycle')).toBe(true);
    });

    it('a fabricated or missing quote is refused and nothing is written', async () => {
        ownerSays();
        expect(await policy({ action: 'set', classes: { public_publish: true }, interpretedFrom: 'the owner said to enable publishing' }))
            .toMatchObject({ success: false, code: 'interpreted_from_not_in_owner_message', wouldEnable: ['public_publish'] });
        expect(await policy({ action: 'set', classes: { public_publish: true } })).toMatchObject({ success: false, code: 'interpreted_from_required' });
        expect(existsSync(approvalPolicyPath())).toBe(false);
        expect(pushed).toHaveLength(0);
    });

    it('a relay-opened turn has no owner behind it, even when the quote is the owner\'s earlier words', async () => {
        ownerSays();
        svc.inputLog.closeTurn(SID);
        relayOpens();
        expect(await policy({ action: 'set', classes: { public_publish: true }, interpretedFrom: 'turn on routine publishing' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        expect(existsSync(approvalPolicyPath())).toBe(false);
    });

    it('the server-stamped ws source never grants', async () => {
        ownerSays(OWNER_TEXT, { serverStamped: true });
        expect(await policy({ action: 'set', classes: { public_publish: true }, interpretedFrom: 'turn on routine publishing' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        expect(existsSync(approvalPolicyPath())).toBe(false);
    });

    it('a remote assistant (external_agent) never gets owner-turn authority, even with the owner\'s turn open', async () => {
        ownerSays();
        const r = await policy({ action: 'set', classes: { public_publish: true }, interpretedFrom: 'turn on routine publishing' }, external);
        expect(r).toMatchObject({ success: false, code: 'owner_turn_required' });
        expect(existsSync(approvalPolicyPath())).toBe(false);
    });

    it.each(['force_push', 'published_history_rewrite', 'prod_release', 'delete_unmerged_work'])('W3: %s is not turned on by the owner\'s chat words', async (cls) => {
        ownerSays(`please allow ${cls} from now on`);
        const r = await policy({ action: 'set', classes: { [cls]: true }, interpretedFrom: `allow ${cls} from now on` });
        expect(r).toMatchObject({ success: false, code: 'risky_class_owner_chat_not_allowed', risky: [cls] });
        expect(isClassEnabled(undefined, cls as any)).toBe(false);
        expect(existsSync(approvalPolicyPath())).toBe(false);
        expect(audit()).toEqual([]); // refused before the owner-turn gate: nothing used
    });

    it('a mixed change (one routine, one risky class) is refused as a whole', async () => {
        ownerSays('turn on publishing and force pushes');
        const r = await policy({ action: 'set', classes: { public_publish: true, force_push: true }, interpretedFrom: 'turn on publishing and force pushes' });
        expect(r).toMatchObject({ success: false, code: 'risky_class_owner_chat_not_allowed' });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(false);
    });

    it('secrets_billing can never be turned on', async () => {
        ownerSays('turn on secrets and billing approvals');
        expect(await policy({ action: 'set', classes: { secrets_billing: true }, interpretedFrom: 'turn on secrets and billing approvals' })).toMatchObject({ success: false, code: 'class_not_enableable' });
        expect(isClassEnabled(undefined, 'secrets_billing')).toBe(false);
    });

    it('the fast preset by owner words leaves the risky classes and file_transfer_routine off; file_transfer_routine itself can be asked for', async () => {
        ownerSays();
        expect(await policy({ action: 'set', preset: 'fast', interpretedFrom: 'ask me less often about approvals' })).toMatchObject({ success: true });
        expect(isClassEnabled(undefined, 'force_push')).toBe(false);
        expect(isClassEnabled(undefined, 'file_transfer_routine')).toBe(false);
        ownerSays('also let routine file transfers through');
        expect(await policy({ action: 'set', classes: { file_transfer_routine: true }, interpretedFrom: 'let routine file transfers through' })).toMatchObject({ success: true });
        expect(isClassEnabled(undefined, 'file_transfer_routine')).toBe(true);
    });

    it('narrowing never needs the owner\'s words (relay turn, no quote)', async () => {
        applyApprovalPolicyChange({ preset: 'fast' }, { source: 'p2p', by: 'owner' });
        relayOpens();
        expect(await policy({ action: 'set', classes: { public_publish: false } })).toMatchObject({ success: true });
        expect(isClassEnabled(undefined, 'public_publish')).toBe(false);
    });

    it('the explicit /approval-policy phrase authorization still works for a risky class (compatibility, W3)', async () => {
        const runtime = { getState: () => ({ type: 'claude-cli', settings: { assistant: true } }) };
        const adapter = {};
        const components = { instanceManager: { getInstance: (id: string) => (id === SID ? runtime : undefined) }, cliManager: { adapters: new Map([[SID, adapter]]) } };
        assistantExecution.attest(SID, runtime as any, adapter as any, 'claude-cli', [], 'prompt_only');
        const out: any = prepareOwnerActionChat(components as any, 'p2p', SID, '/approval-policy {"classes":{"force_push":true}}');
        const authorization = JSON.parse(/\[ADHDev owner policy\] (\{.*\})/.exec(out.text)![1]!).authorization;
        const r = await approvalPolicyHandlers[ASSISTANT_VERB.approvalPolicy]({ components: () => components } as any,
            authed({ action: 'set', classes: { force_push: true }, authorization }) as any) as any;
        expect(r).toMatchObject({ success: true });
        expect(isClassEnabled(undefined, 'force_push')).toBe(true);
    });
});

describe('staged — resolve held writes on the owner\'s words', () => {
    async function stageTwo(): Promise<{ memId: string; noteId: string }> {
        relayOpens();
        const m = await memory({ action: 'add', target: 'memory', text: 'Windows git spawns are slow' });
        expect(m).toMatchObject({ result: 'staged' });
        const n = await (assistantStoreHandlers[ASSISTANT_VERB.projectNote] as any)({} as any, { assistantSessionId: SID, project: 'adhdev', action: 'record', text: 'oss commits in English' });
        expect(n).toMatchObject({ result: 'staged' });
        return { memId: m.stagedId, noteId: n.stagedId };
    }

    it('list shows the held writes with a short summary', async () => {
        const { memId, noteId } = await stageTwo();
        ownerSays('what is waiting?');
        const r = await staged({ action: 'list' });
        expect(r).toMatchObject({ success: true, count: 2 });
        expect(r.staged.map((s: any) => s.id).sort()).toEqual([memId, noteId].sort());
        expect(r.staged.find((s: any) => s.id === memId)).toMatchObject({ kind: 'memory', summary: expect.stringContaining('Windows git spawns are slow') });
    });

    it('end to end: staged in a relay turn, approved in the owner\'s turn → applied; the other rejected → discarded; one turn, two actions', async () => {
        const { memId, noteId } = await stageTwo();
        ownerSays('apply the memory about windows git, but drop the note about commits');
        const ok = await staged({ action: 'resolve', ids: [memId], decision: 'approve', interpretedFrom: 'apply the memory about windows git' });
        expect(ok).toMatchObject({ success: true, resolved: 1, results: [{ id: memId, success: true, result: 'applied' }] });
        expect(svc.memory.readFile('memory').entries).toEqual(['Windows git spawns are slow']);
        const no = await staged({ action: 'resolve', ids: [noteId], decision: 'reject', interpretedFrom: 'drop the note about commits' });
        expect(no).toMatchObject({ success: true, results: [{ id: noteId, success: true, result: 'discarded' }] });
        expect(svc.notes.list()).toEqual([]);
        expect(svc.memory.listStaged()).toEqual([]);
        expect(audit().map((a) => [a.action, a.granted])).toEqual([['staged.approve', true], ['staged.reject', true]]);
    });

    it('refused from a relay turn, with a fabricated quote, and for external_agent; nothing is resolved', async () => {
        const { memId } = await stageTwo();
        expect(await staged({ action: 'resolve', ids: [memId], decision: 'approve', interpretedFrom: 'apply it' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        ownerSays('hello there, how are things?');
        expect(await staged({ action: 'resolve', ids: [memId], decision: 'approve', interpretedFrom: 'apply the memory' })).toMatchObject({ success: false, code: 'interpreted_from_not_in_owner_message' });
        expect(await staged({ action: 'resolve', ids: [memId], decision: 'approve', interpretedFrom: 'how are things' }, external)).toMatchObject({ success: false, code: 'owner_turn_required' });
        expect(svc.memory.listStaged()).toHaveLength(1);
        expect(svc.memory.readFile('memory').entries).toEqual([]);
    });

    it('refused during an idle review turn (not on the review whitelist) and for owner-only card kinds', async () => {
        const { memId } = await stageTwo();
        svc.inputLog.closeTurn(SID);
        svc.inputLog.append(SID, 'review', { messageId: 'review:1' });
        expect(await staged({ action: 'resolve', ids: [memId], decision: 'approve', interpretedFrom: 'apply it' })).toMatchObject({ success: false });
        ownerSays('approve the session control card ctl-1 and ldf-2');
        expect(await staged({ action: 'resolve', ids: ['ctl-1'], decision: 'approve', interpretedFrom: 'approve the session control card' })).toMatchObject({ success: false, code: 'staged_kind_owner_only' });
        expect(await staged({ action: 'resolve', ids: ['ldf-2'], decision: 'approve', interpretedFrom: 'approve the session control card' })).toMatchObject({ success: false, code: 'staged_kind_owner_only' });
        expect(await staged({ action: 'resolve', ids: [memId, memId], decision: 'maybe', interpretedFrom: 'approve the session control card' })).toMatchObject({ success: false, code: 'invalid_args' });
    });

    it('a stale id is reported per id, not as success', async () => {
        ownerSays('apply mem-nope');
        const r = await staged({ action: 'resolve', ids: ['mem-nope'], decision: 'approve', interpretedFrom: 'apply mem-nope' });
        expect(r).toMatchObject({ success: false, code: 'staged_resolve_partial', failed: 1, results: [{ id: 'mem-nope', success: false, code: 'staged_not_found' }] });
    });
});

describe('project_send mode', () => {
    const sentPolicy = () => (executeSpy.mock.calls as unknown as Array<[string, any]>).filter((c) => c[0] === 'send_chat').map((c) => c[1].policy);

    it('queue is the default and needs no owner words', async () => {
        relayOpens();
        expect(await send({ message: 'status please' })).toMatchObject({ success: true });
        expect(await send({ message: 'status again', mode: 'queue' })).toMatchObject({ success: true });
        expect(sentPolicy()).toEqual([{ mode: 'queue' }, { mode: 'queue' }]);
    });

    it('interrupt and steer map onto the SendPolicy the coordinator input path supports', async () => {
        ownerSays('stop what you are doing and do the hotfix first');
        expect(await send({ message: 'do the hotfix first', mode: 'interrupt', interpretedFrom: 'stop what you are doing' })).toMatchObject({ success: true });
        expect(await send({ message: 'use the new branch', mode: 'steer', interpretedFrom: 'do the hotfix first' })).toMatchObject({ success: true });
        expect(sentPolicy()).toEqual([{ mode: 'interrupt' }, { mode: 'send_now' }]);
    });

    it('interrupt / steer are refused (and nothing is sent) from a relay turn, without or with a fabricated quote', async () => {
        relayOpens();
        expect(await send({ message: 'x', mode: 'interrupt', interpretedFrom: 'stop' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        ownerSays('please look at the dashboard');
        expect(await send({ message: 'x', mode: 'steer' })).toMatchObject({ success: false, code: 'interpreted_from_required' });
        expect(await send({ message: 'x', mode: 'steer', interpretedFrom: 'redirect the coordinator now' })).toMatchObject({ success: false, code: 'interpreted_from_not_in_owner_message' });
        expect(await send({ message: 'x', mode: 'warp' })).toMatchObject({ success: false, code: 'invalid_args' });
        expect(sentPolicy()).toEqual([]);
    });

    it('is refused for external_agent even with an owner turn open', async () => {
        ownerSays('stop what you are doing');
        const r = await send({ message: 'x', mode: 'interrupt', interpretedFrom: 'stop what you are doing' }, external);
        expect(r).toMatchObject({ success: false, code: 'owner_turn_required' });
        expect(sentPolicy()).toEqual([]);
    });
});

describe('project_send interrupt / steer for a project hosted on another machine', () => {
    const hostSends = () => (callHostSpy.mock.calls as unknown as Array<[unknown, string, Record<string, unknown>]>).filter((c) => c[1] === 'send').map((c) => c[2]);

    it('carries the mode to the host\'s send op on the owner\'s words and reports what the host honoured', async () => {
        remote_.hosted = false;
        ownerSays('stop what you are doing and do the hotfix first');
        callHostSpy.mockResolvedValueOnce({ ok: true, result: { success: true, result: { status: 'accepted', coordinatorSessionId: 'hc1', messageId: 'm1', mode: 'interrupt' } } });
        const r = await send({ message: 'do the hotfix first', mode: 'interrupt', interpretedFrom: 'stop what you are doing' });
        expect(r).toMatchObject({ success: true, result: { mode: 'interrupt', via: 'relay', host: 'win-box' } });
        callHostSpy.mockResolvedValueOnce({ ok: true, result: { success: true, result: { status: 'accepted', coordinatorSessionId: 'hc1', messageId: 'm2', mode: 'steer' } } });
        expect(await send({ message: 'use the new branch', mode: 'steer', interpretedFrom: 'do the hotfix first' })).toMatchObject({ success: true, result: { mode: 'steer' } });
        expect(hostSends().map((a) => a.mode)).toEqual(['interrupt', 'steer']);
        // queue stays as before: no mode on the wire
        expect(await send({ message: 'status please' })).toMatchObject({ success: true });
        expect(hostSends()[2]).not.toHaveProperty('mode');
        expect(executeSpy.mock.calls.filter((c: any) => c[0] === 'send_chat')).toEqual([]);
    });

    it('an older host that ignored the mode is reported as queued, not as an interrupt', async () => {
        remote_.hosted = false;
        ownerSays('stop what you are doing');
        const r = await send({ message: 'x', mode: 'interrupt', interpretedFrom: 'stop what you are doing' });
        expect(r).toMatchObject({ success: true, result: { mode: 'queue', modeWarning: expect.stringMatching(/^host_queued/) } });
    });

    it('keeps the owner-turn gate: a relay turn, a fabricated quote or a remote assistant never reach the host', async () => {
        remote_.hosted = false;
        relayOpens();
        expect(await send({ message: 'x', mode: 'interrupt', interpretedFrom: 'stop' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        ownerSays('how is the blog doing?');
        expect(await send({ message: 'x', mode: 'steer', interpretedFrom: 'redirect the coordinator now' })).toMatchObject({ success: false, code: 'interpreted_from_not_in_owner_message' });
        expect(await send({ message: 'x', mode: 'steer', interpretedFrom: 'how is the blog doing?' })).toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
        ownerSays('stop what you are doing');
        expect(await send({ message: 'x', mode: 'interrupt', interpretedFrom: 'stop what you are doing' }, external)).toMatchObject({ success: false, code: 'owner_turn_required' });
        expect(hostSends()).toEqual([]);
    });
});

describe('remote_assistant', () => {
    it('get reports the owner-tool toggle list and whether the server setting is reachable', async () => {
        relayOpens();
        const g = await remote({ action: 'get' });
        expect(g).toMatchObject({ success: true, ownerTools: [], serverAccessAvailable: false });
        expect(g.available).toContain('assistant_action');
    });

    it('set_owner_tools: switching ON needs the owner\'s words; OFF never does; pushes the owner-action event', async () => {
        relayOpens();
        expect(await remote({ action: 'set_owner_tools', ownerTools: ['decision_answer'], interpretedFrom: 'let chatgpt answer decisions' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        expect(await remote({ action: 'get' })).toMatchObject({ ownerTools: [] });
        ownerSays('let chatgpt answer decisions for me');
        expect(await remote({ action: 'set_owner_tools', ownerTools: ['decision_answer'] })).toMatchObject({ success: false, code: 'interpreted_from_required' });
        const on = await remote({ action: 'set_owner_tools', ownerTools: ['decision_answer'], interpretedFrom: 'let chatgpt answer decisions' });
        expect(on).toMatchObject({ success: true, ownerTools: ['decision_answer'], enabled: ['decision_answer'], disabled: [] });
        expect(pushed).toEqual([{ kind: 'remote_owner_action', action: { tool: 'remote_assistant', ok: true } }]);
        relayOpens();
        const off = await remote({ action: 'set_owner_tools', ownerTools: [] });
        expect(off).toMatchObject({ success: true, ownerTools: [], disabled: ['decision_answer'] });
        expect(pushed).toHaveLength(1);
    });

    it('set_owner_tools names only owner-tier tools and is refused for external_agent', async () => {
        ownerSays('let chatgpt send things');
        expect(await remote({ action: 'set_owner_tools', ownerTools: ['project_send'], interpretedFrom: 'let chatgpt send things' })).toMatchObject({ success: false, code: 'invalid_args' });
        expect(await remote({ action: 'set_owner_tools', ownerTools: ['decision_answer'], interpretedFrom: 'let chatgpt send things' }, external)).toMatchObject({ success: false, code: 'owner_turn_required' });
        expect(await remote({ action: 'get' }, external)).toMatchObject({ success: false, code: 'tool_not_remote' });
    });

    it('set_server_access without a registered port (standalone) answers not_available_on_this_daemon', async () => {
        ownerSays('turn on remote assistant access');
        expect(await remote({ action: 'set_server_access', enabled: true, interpretedFrom: 'turn on remote assistant access' })).toMatchObject({ success: false, code: 'not_available_on_this_daemon' });
        expect(await remote({ action: 'set_server_access', enabled: false })).toMatchObject({ success: false, code: 'not_available_on_this_daemon' });
    });

    it('set_server_access through the port: enabling needs the owner\'s words, disabling never; port results are passed through', async () => {
        const port = vi.fn(async (req: { enabled: boolean }) => (req.enabled ? { ok: true, mcpUrl: 'https://api.example/mcp' } : { ok: true }));
        const unregister = registerRemoteAssistantServerPort(port);
        relayOpens();
        expect(await remote({ action: 'set_server_access', enabled: true, interpretedFrom: 'turn on remote access' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
        expect(port).not.toHaveBeenCalled();
        ownerSays('turn on remote assistant access please');
        expect(await remote({ action: 'set_server_access', enabled: true, interpretedFrom: 'turn on remote assistant access' })).toEqual({ success: true, enabled: true, mcpUrl: 'https://api.example/mcp' });
        expect(port).toHaveBeenLastCalledWith({ enabled: true });
        relayOpens();
        expect(await remote({ action: 'set_server_access', enabled: false })).toEqual({ success: true, enabled: false });
        expect(port).toHaveBeenLastCalledWith({ enabled: false });
        expect(await remote({ action: 'set_server_access', enabled: 'yes' })).toMatchObject({ success: false, code: 'invalid_args' });
        port.mockResolvedValueOnce({ ok: false, code: 'plan_not_allowed', error: 'your plan has no remote assistant' });
        ownerSays('turn on remote assistant access please');
        expect(await remote({ action: 'set_server_access', enabled: true, interpretedFrom: 'turn on remote assistant access' })).toMatchObject({ success: false, code: 'plan_not_allowed' });
        port.mockRejectedValueOnce(new Error('socket closed'));
        expect(await remote({ action: 'set_server_access', enabled: true, interpretedFrom: 'turn on remote assistant access' })).toMatchObject({ success: false, code: 'server_unreachable' });
        unregister();
        expect(await remote({ action: 'set_server_access', enabled: false })).toMatchObject({ code: 'not_available_on_this_daemon' });
    });
});

describe('confused deputy — the quote must ask for THIS action', () => {
    it('a turn opened by an unrelated request cannot widen the policy, enable remote tools or interrupt, even with a valid quote', async () => {
        ownerSays('how is the blog project doing today');
        expect(await policy({ action: 'set', classes: { public_publish: true }, interpretedFrom: 'how is the blog project doing' }))
            .toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
        expect(await remote({ action: 'set_owner_tools', ownerTools: ['decision_answer'], interpretedFrom: 'how is the blog project doing' }))
            .toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
        expect(await send({ message: 'x', mode: 'interrupt', interpretedFrom: 'how is the blog project doing' }))
            .toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
    });
    it('approving a staged write needs words that ask to apply it; rejecting needs words that ask to drop it', async () => {
        relayOpens();
        const m = await memory({ action: 'add', target: 'memory', text: 'prefer long summaries' });
        ownerSays('drop that memory');
        expect(await staged({ action: 'resolve', ids: [m.stagedId], decision: 'approve', interpretedFrom: 'drop that memory' }))
            .toMatchObject({ success: false, code: 'interpreted_from_not_this_action' });
    });
});

describe('one owner turn, several actions', () => {
    it('widening the policy and resolving a staged write in the same turn both pass; the next turn has no authority', async () => {
        relayOpens();
        const m = await memory({ action: 'add', target: 'memory', text: 'prefer short summaries' });
        ownerSays('turn on routine publishing and apply the staged memory');
        expect(await policy({ action: 'set', classes: { public_publish: true }, interpretedFrom: 'turn on routine publishing' })).toMatchObject({ success: true });
        expect(await staged({ action: 'resolve', ids: [m.stagedId], decision: 'approve', interpretedFrom: 'apply the staged memory' })).toMatchObject({ success: true });
        svc.inputLog.closeTurn(SID);
        expect(await policy({ action: 'set', classes: { private_push: true }, interpretedFrom: 'turn on routine publishing' })).toMatchObject({ success: false, code: 'no_owner_utterance' });
    });
});
