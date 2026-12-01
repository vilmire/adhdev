/**
 * Assistant project verbs (commands/high-family/assistant.ts; design
 * 2026-10-07-assistant-layer.md §4.2–§4.4, §4.8) over fake ports: the
 * `{project, meshId, result}` wrapping, remote-hosted projects relayed to their
 * host (owner decision 2026-10-08) or refused as `project_unreachable`, the
 * project_send path (ensure coordinator → compose → send_chat with origin
 * 'assistant' / queue policy / assistant: messageId), project_read compact
 * tail, project_add (exists check, daemonId stamp, rollback), discover_repos,
 * and the review-turn gate.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { assistantProjectHandlers } from '../../src/commands/high-family/assistant.js';
import { createAssistantServices, setAssistantServicesForTests } from '../../src/assistant/assistant-services.js';
import { setAssistantProjectPortsForTests, type AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';
import { ASSISTANT_COORDINATOR_EXTRA_PROMPT, type AssistantCoordinatorView } from '../../src/assistant/coordinator-lifecycle.js';
import type { LocalMeshEntry } from '../../src/repo-mesh-types.js';
import type { RemoteCallOutcome, RemoteHostView } from '../../src/assistant/assistant-remote-host.js';

const SELF = 'daemon_mach_self';
let dir: string;
let meshes: LocalMeshEntry[];
let hosted: Set<string>;
let live: Record<string, AssistantCoordinatorView[]>;
let responses: Record<string, (args: any) => any>;
let execute: ReturnType<typeof vi.fn>;
let relay: { assistantSessionId: () => string | null; recordProjectRead: ReturnType<typeof vi.fn>; openThread: ReturnType<typeof vi.fn>; recordSkillAttaches: ReturnType<typeof vi.fn>; remoteSent: ReturnType<typeof vi.fn>; isThreadOpen: (m: string) => boolean; lastRelayAt: () => number };
let remoteHosts: Record<string, RemoteHostView>;
let callHost: ReturnType<typeof vi.fn>;
let hostAnswers: Record<string, (args: any) => RemoteCallOutcome>;
let routePreviews: Record<string, Record<string, unknown> | null>;
let liveSessionStates: unknown[];

const mesh = (id: string, name: string, repoIdentity: string, nodes: any[] = []): LocalMeshEntry => ({ id, name, repoIdentity, nodes } as unknown as LocalMeshEntry);
const run = (verb: string, args: Record<string, unknown> = {}) => assistantProjectHandlers[verb]({} as any, args);
const calls = (cmd: string) => execute.mock.calls.filter((c) => c[0] === cmd).map((c) => c[1]);

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'adhdev-assistant-projects-'));
    meshes = [
        mesh('mesh_a', 'ADHDev', 'github.com/vilmire/adhdev', [{ id: 'n1', workspace: '/w/adhdev', daemonId: SELF, machineNickname: 'mac' }]),
        mesh('mesh_b', 'Blog', 'github.com/vilmire/blog', [{ id: 'n2', workspace: '/w/blog', daemonId: 'daemon_mach_other', machineNickname: 'win-box', reportedPlatform: 'win32' }]),
        mesh('mesh_s', 'scratch', 'local:scratch'),
    ];
    (meshes[1] as any).meshHost = { role: 'host', hostDaemonId: 'daemon_mach_other' };
    hosted = new Set(['mesh_a', 'mesh_s']);
    live = {};
    responses = {};
    execute = vi.fn(async (cmd: string, args: any) => (responses[cmd] ? responses[cmd](args) : { success: true }));
    relay = { assistantSessionId: () => 'a1', recordProjectRead: vi.fn(), openThread: vi.fn(), recordSkillAttaches: vi.fn(), remoteSent: vi.fn(), isThreadOpen: (m) => m === 'mesh_a', lastRelayAt: () => Date.UTC(2026, 9, 7) };
    remoteHosts = {
        mesh_b: { label: 'win-box', hostDaemonId: 'daemon_mach_other', hostMeshId: 'mesh_b_on_host', reachable: true },
    };
    hostAnswers = {};
    routePreviews = {};
    liveSessionStates = [];
    callHost = vi.fn(async (_target: RemoteHostView, op: string, args: any) => (hostAnswers[op]
        ? hostAnswers[op](args)
        : { ok: false, kind: 'unreachable', code: 'project_unreachable', reason: 'relay_timeout', error: 'no answer' }));
    const ports: AssistantProjectPorts = {
        selfDaemonId: () => SELF,
        listMeshes: () => meshes,
        isHostedHere: (m) => hosted.has(m.id),
        aliases: () => ({ main: 'mesh_a' }),
        coordinators: (meshId) => live[meshId] ?? [],
        lastCoordinatorSessionId: (meshId) => (meshId === 'mesh_a' ? 'coord-old' : null),
        queueCounts: () => ({ pending: 2, assigned: 1, failed: 3 }),
        activeMissionCount: () => 1,
        pendingApprovals: () => 0,
        relay,
        execute: execute as any,
        remoteHost: (m) => remoteHosts[m.id] ?? { label: 'unknown host', hostDaemonId: null, hostMeshId: m.id, reachable: false, reason: 'host_unknown' },
        callHost: callHost as any,
        coordinatorTurns: (sessionId) => ({ open: false, committed: sessionId === 'human' ? [{ attemptId: 'plain:human:1', outcome: 'completed', at: 1 }] : [] }),
        meshStatusLine: () => null,
        routePreview: async (meshId, difficulty) => routePreviews[`${meshId}:${difficulty}`] ?? null,
        liveSessionStates: () => liveSessionStates,
    };
    setAssistantProjectPortsForTests(() => ports);
    const svc = createAssistantServices({ configDir: dir, listMeshes: () => meshes });
    const skillDir = join(dir, 'assistant', 'skills', 'release-steps');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: release-steps\ndescription: How to release\n---\n1. tag\n2. push\n');
    setAssistantServicesForTests(svc);
});
afterEach(() => {
    setAssistantProjectPortsForTests(null);
    setAssistantServicesForTests(null);
    rmSync(dir, { recursive: true, force: true });
});

describe('assistant_projects', () => {
    it('one row per project with its host and reachability, unmanaged apart, plus machines — no host call', async () => {
        live.mesh_a = [{ sessionId: 'c1', idle: false, modalParked: false, managedByAssistant: true }];
        const r: any = await run(ASSISTANT_VERB.projects);
        expect(r.success).toBe(true);
        expect(r.projects).toEqual([
            { slug: 'adhdev', meshId: 'mesh_a', name: 'ADHDev', repo: 'github.com/vilmire/adhdev', hosting: 'here', host: 'this machine', reachability: 'local', coordinator: 'working', threadOpen: true, queue: { pending: 2, assigned: 1, failed: 3 }, activeMissions: 1, pendingApprovals: 0 },
            { slug: 'blog', meshId: 'mesh_b', name: 'Blog', repo: 'github.com/vilmire/blog', hosting: 'remote', host: 'win-box', hostLabel: 'win-box', hostMeshId: 'mesh_b_on_host', reachability: 'relay', threadOpen: false },
        ]);
        expect(callHost).not.toHaveBeenCalled();
        expect(r.unmanaged.map((p: any) => p.meshId)).toEqual(['mesh_s']);
        expect(r.machines).toEqual([
            { label: 'mac', daemonId: SELF, os: process.platform, build: null, online: true, self: true },
            { label: 'win-box', daemonId: 'daemon_mach_other', os: 'win32', build: null, online: null, self: false },
        ]);
    });
});

describe('assistant_project_status', () => {
    it('wraps the compact mesh_status_view projection', async () => {
        responses.mesh_status_view = () => ({
            success: true,
            routes: { n1: { route: 'local' } },
            status: { nodes: [{ id: 'n1', machineNickname: 'mac', reportedPlatform: 'darwin', recentChat: 'SHOULD-NOT-LEAK' }] },
            missions: { list: { missions: [{ id: 'm1', title: 'Ship it', status: 'active', goalPreview: 'long goal' }, { id: 'm0', title: 'Old', status: 'completed' }] } },
        });
        const r: any = await run(ASSISTANT_VERB.projectStatus, { project: 'main' });
        expect(r).toMatchObject({ success: true, project: 'adhdev', meshId: 'mesh_a' });
        expect(r.result).toMatchObject({
            machines: [{ node: 'n1', label: 'mac', os: 'darwin', online: true }],
            machinesOnline: 1,
            queue: { pending: 2, assigned: 1, failed: 3 },
            activeMissions: [{ id: 'm1', title: 'Ship it', status: 'active' }],
            failedTasks: 3,
            coordinator: 'none',
            threadOpen: true,
            lastRelayAt: '2026-10-07T00:00:00.000Z',
        });
        expect(JSON.stringify(r)).not.toContain('SHOULD-NOT-LEAK');
        expect(JSON.stringify(r)).not.toContain('long goal');
        expect(calls('mesh_status_view')).toEqual([{ meshId: 'mesh_a', compact: true }]);
        // No preview available from this daemon → the view says so, it does not guess.
        expect(r.result.routing).toEqual({ strategy: 'unknown', difficulty: 'medium', predictedWinner: null, perNode: [], error: 'route_preview_unavailable' });
    });

    it('carries the routing view, labelled with the machine names project_status already resolved (A7d)', async () => {
        responses.mesh_status_view = () => ({
            success: true,
            routes: { n1: { route: 'local' } },
            status: { nodes: [{ id: 'n1', machineNickname: 'mac', reportedPlatform: 'darwin' }] },
        });
        routePreviews['mesh_a:medium'] = {
            schedulingStrategy: 'fitness',
            predictedWinner: { nodeId: 'n1', providerType: 'claude-cli', model: 'opus', fitnessScore: 7 },
            nodes: [{
                nodeId: 'n1',
                predictedWinner: { providerType: 'claude-cli', model: 'opus', fitnessScore: 7 },
                availabilityAssumption: 'SHOULD-NOT-LEAK-PROSE',
                stages: {
                    difficultyFloor: {
                        required: true,
                        admittedSlots: [{ providerType: 'claude-cli', model: 'opus' }],
                        excludedSlots: [{ providerType: 'codex-cli', reason: 'slot_capacity_exhausted' }],
                    },
                    quota: { reordered: false, note: 'SHOULD-NOT-LEAK-PROSE' },
                },
                quotaDiagnostics: [{ providerType: 'codex-cli', bonus: { value: 0, zeroReason: 'auth-error', snapshotStatus: 'error', failureKind: 'auth_expired' }, gate: { outcome: 'skip', reason: 'provider_quota_weekly_low' } }],
            }],
            limitations: ['SHOULD-NOT-LEAK-PROSE'],
        };
        const r: any = await run(ASSISTANT_VERB.projectStatus, { project: 'main' });
        expect(r.result.routing).toEqual({
            strategy: 'fitness',
            difficulty: 'medium',
            predictedWinner: { nodeId: 'n1', providerType: 'claude-cli', model: 'opus', fitnessScore: 7 },
            perNode: [{
                nodeId: 'n1',
                machineName: 'mac',
                predictedWinner: { providerType: 'claude-cli', model: 'opus', fitnessScore: 7 },
                admitted: [{ providerType: 'claude-cli', model: 'opus' }],
                excluded: [{ providerType: 'codex-cli', reason: 'slot_capacity_exhausted' }],
                quota: [{ providerType: 'codex-cli', snapshotStatus: 'error', failureKind: 'auth_expired', zeroReason: 'auth-error', gateOutcome: 'skip', gateReason: 'provider_quota_weekly_low', bonusValue: 0 }],
                reordered: false,
            }],
        });
        expect(JSON.stringify(r)).not.toContain('SHOULD-NOT-LEAK-PROSE');
    });

    it('carries only positively task-bound project workers, excluding daemon orphans', async () => {
        liveSessionStates = [
            // The orphan: started, never given work (the live 2026-10-10 shape).
            {
                instanceId: 'bbd6c422', type: 'claude-cli', status: 'idle', workspace: '/w/batrp',
                activeChat: { messages: [] }, lastMessagePreview: 'SHOULD-NOT-LEAK-PROSE',
                settings: { meshNodeFor: 'mesh_a', meshNodeId: 'node_1' },
                launch: { launchedBy: 'mesh_launch_session', launchedAt: Date.now() - 60_000 },
            },
            // A worker that does hold a task.
            {
                instanceId: 'a34e7359', type: 'antigravity-cli', status: 'generating', workspace: '/w/batrp',
                activeChat: { messages: [{ role: 'user' }, { role: 'assistant' }] },
                settings: { meshNodeFor: 'mesh_a', meshNodeId: 'node_1', autoLaunchedForQueueTaskId: 'task_33c4' },
                launch: { launchedBy: 'auto_launch', launchedAt: Date.now() - 10_000 },
            },
        ];
        responses.mesh_status_view = () => ({ success: true,
            membership: { mesh: { nodes: [{ id: 'node_1', daemonId: SELF }] } },
            activeWork: { success: true, activeWork: { activeWork: [{ taskId: 'task_33c4', nodeId: 'node_1', sessionId: 'a34e7359' }] } },
        });
        const r: any = await run(ASSISTANT_VERB.projectStatus, { project: 'main' });
        expect(r.result.sessions).toHaveLength(1);
        expect(r.result.sessions.some((s: any) => s.sessionId === 'bbd6c422')).toBe(false);
        expect(r.result.sessions.find((s: any) => s.sessionId === 'a34e7359'))
            .toMatchObject({ messageCount: 2, spawnedForTaskId: 'task_33c4' });
        // The content boundary holds through the verb, not just the projection.
        expect(JSON.stringify(r)).not.toContain('SHOULD-NOT-LEAK-PROSE');
    });

    it('relays a remote-hosted project to its host under the host\'s mesh id; unknown and ambiguous refs refuse', async () => {
        // The host computed `routing` with ITS slots and quota facts; the relay carries it through unchanged.
        const hostRouting = { strategy: 'fitness', difficulty: 'medium', predictedWinner: null, perNode: [{ nodeId: 'n2', machineName: 'win-box', predictedWinner: null, reason: 'provider_priority_unusable', admitted: [], excluded: [], quota: [], reordered: false }] };
        hostAnswers.status = () => ({ ok: true, result: { success: true, result: { machines: [], queue: { pending: 0, assigned: 1, failed: 0 }, coordinator: 'working', threadOpen: null, routing: hostRouting } } });
        const r: any = await run(ASSISTANT_VERB.projectStatus, { project: 'blog' });
        expect(r).toMatchObject({ success: true, project: 'blog', meshId: 'mesh_b' });
        expect(r.result).toMatchObject({ name: 'Blog', host: 'win-box', via: 'relay', coordinator: 'working', queue: { pending: 0, assigned: 1, failed: 0 }, threadOpen: false });
        expect(r.result.routing).toEqual(hostRouting);
        expect(callHost.mock.calls[0]![0]).toMatchObject({ hostDaemonId: 'daemon_mach_other', hostMeshId: 'mesh_b_on_host' });
        expect(callHost.mock.calls[0]![1]).toBe('status');
        expect(execute).not.toHaveBeenCalled();
        expect(await run(ASSISTANT_VERB.projectStatus, { project: 'nope' })).toMatchObject({ success: false, code: 'project_not_found' });
        meshes.push(mesh('mesh_c', 'adhdev', 'github.com/fork/adhdev'));
        expect(await run(ASSISTANT_VERB.projectStatus, { project: 'adhdev' })).toMatchObject({ success: false, code: 'project_ambiguous' });
    });
});

describe('assistant_project_send', () => {
    it('launches a managed coordinator, hides it, and submits the composed text via send_chat', async () => {
        responses.launch_mesh_coordinator = () => {
            live.mesh_a = [{ sessionId: 'coord-1', idle: false, modalParked: false, managedByAssistant: true }];
            return { success: true, sessionId: 'coord-1' };
        };
        responses.send_chat = () => ({ success: true, queued: true });
        const message = '  CHANGELOG 정리해줘  ';
        const r: any = await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message, supplement: 'Keep it short.', skills: ['release-steps'], messageId: 'turn7-1' });
        expect(r).toEqual({
            success: true, project: 'adhdev', meshId: 'mesh_a',
            result: { status: 'queued', launched: true, coordinatorSessionId: 'coord-1', messageId: 'assistant:mesh_a:turn7-1', requestId: expect.stringMatching(/^req_[0-9a-z]+_turn7-1$/), attachedSkills: ['release-steps'] },
        });
        expect(calls('launch_mesh_coordinator')).toEqual([{ meshId: 'mesh_a', extraSystemPrompt: ASSISTANT_COORDINATOR_EXTRA_PROMPT, managedByAssistant: true }]);
        expect(calls('set_conversation_prefs')).toEqual([{ sessionId: 'coord-1', hidden: true }]);
        expect(calls('send_chat')).toEqual([{
            targetSessionId: 'coord-1',
            text: `${message}\n\nAdded by the user's assistant (not the user's words):\nKeep it short.\nAssistant skills referenced (names only): release-steps`,
            origin: 'assistant',
            policy: { mode: 'queue' },
            messageId: 'assistant:mesh_a:turn7-1',
        }]);
        expect(relay.openThread).toHaveBeenCalledWith('mesh_a');
        expect(relay.recordSkillAttaches).toHaveBeenCalledWith('mesh_a', 1);
    });

    it('reuses a live coordinator, reports duplicate, and mints a message id when none is given', async () => {
        live.mesh_a = [{ sessionId: 'human', idle: true, modalParked: false, managedByAssistant: false }];
        responses.send_chat = () => ({ success: true, deduplicated: true });
        const r: any = await run(ASSISTANT_VERB.projectSend, { project: 'mesh_a', message: 'hi' });
        expect(r.result).toMatchObject({ status: 'duplicate', launched: false, coordinatorSessionId: 'human' });
        expect(r.result.messageId).toMatch(/^assistant:mesh_a:.+/);
        expect(calls('launch_mesh_coordinator')).toEqual([]);
        expect(relay.recordSkillAttaches).not.toHaveBeenCalled();
    });

    it('returns launch failures and send refusals with the existing codes', async () => {
        responses.launch_mesh_coordinator = () => ({ success: false, code: 'mesh_host_required', error: 'host required' });
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: 'x' })).toMatchObject({ success: false, code: 'mesh_host_required', project: 'adhdev', meshId: 'mesh_a' });
        live.mesh_a = [{ sessionId: 'c', idle: true, modalParked: false, managedByAssistant: true }];
        responses.send_chat = () => ({ success: false, reason: 'modal_parked', error: 'answer it first' });
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: 'x' })).toMatchObject({ success: false, code: 'modal_parked', coordinatorSessionId: 'c' });
        expect(relay.openThread).not.toHaveBeenCalled();
    });

    it('treats missing and empty attachments as a text send, and still gates a non-empty list', async () => {
        live.mesh_a = [{ sessionId: 'human', idle: true, modalParked: false, managedByAssistant: false }];
        responses.send_chat = () => ({ success: true, queued: true });
        expect((await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: 'hi', attachments: [] })).success).toBe(true);
        expect((await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: 'hi' })).success).toBe(true);
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: 'hi', messageId: 'm1', attachments: ['art_a'] })).toMatchObject({
            success: false,
            code: 'COMMAND_SOURCE_REJECTED',
        });
    });

    it('refuses before touching the mesh: missing skill, empty message', async () => {
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: 'x', skills: ['nope'] })).toMatchObject({ success: false, code: 'skill_not_found' });
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'blog', message: 'x', skills: ['nope'] })).toMatchObject({ success: false, code: 'skill_not_found' });
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'adhdev', message: '' })).toMatchObject({ success: false, code: 'invalid_args' });
        expect(execute).not.toHaveBeenCalled();
        expect(callHost).not.toHaveBeenCalled();
    });
});

describe('remote-hosted project (relay to the host)', () => {
    it('project_send composes HERE, sends the text to the host, opens the thread here and arms the poller', async () => {
        hostAnswers.send = () => ({ ok: true, result: { success: true, result: { status: 'queued', launched: true, coordinatorSessionId: 'host-coord', messageId: 'assistant:mesh_b_on_host:t1', cursor: 'plain:host-coord:9' } } });
        const r: any = await run(ASSISTANT_VERB.projectSend, { project: 'blog', message: 'Fix the RSS feed', supplement: 'Short.', skills: ['release-steps'], messageId: 't1' });
        expect(r).toEqual({
            success: true, project: 'blog', meshId: 'mesh_b',
            result: { status: 'queued', launched: true, coordinatorSessionId: 'host-coord', messageId: 'assistant:mesh_b_on_host:t1', host: 'win-box', via: 'relay', attachedSkills: ['release-steps'] },
        });
        const [target, op, args] = callHost.mock.calls[0]!;
        expect(target).toMatchObject({ hostDaemonId: 'daemon_mach_other', hostMeshId: 'mesh_b_on_host' });
        expect(op).toBe('send');
        expect(args.clientId).toBe('t1');
        expect(args.text).toContain('Fix the RSS feed\n\nAdded by the user\'s assistant (not the user\'s words):\nShort.');
        expect(args.text).toContain('\nAssistant skills referenced (names only): release-steps');
        expect(args.text).not.toContain('1. tag');
        expect(relay.openThread).toHaveBeenCalledWith('mesh_b');
        expect(relay.remoteSent).toHaveBeenCalledWith('mesh_b', 'plain:host-coord:9', 'host-coord');
        expect(relay.recordSkillAttaches).toHaveBeenCalledWith('mesh_b', 1);
        expect(execute).not.toHaveBeenCalled(); // nothing runs on this daemon
    });

    it('project_attach_remote on a project hosted elsewhere refuses with the host machine name, not a bare refusal', async () => {
        const r: any = await run(ASSISTANT_VERB.projectAttachRemote, { project: 'blog', targetDaemonId: 'daemon_mach_target1' });
        expect(r).toMatchObject({ success: false, code: 'project_host_required', project: 'blog', host: 'win-box' });
        expect(r.error).toContain('win-box');
        expect(r.action).toContain('win-box');
    });

    it('an offline host, no transport or a relay timeout answers project_unreachable with the reason; no thread opens', async () => {
        remoteHosts.mesh_b = { label: 'win-box', hostDaemonId: 'daemon_mach_other', hostMeshId: 'mesh_b', reachable: false, reason: 'host_offline' };
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'blog', message: 'x' })).toMatchObject({ success: false, code: 'project_unreachable', reason: 'host_offline', host: 'win-box', project: 'blog' });
        expect(callHost).not.toHaveBeenCalled();
        remoteHosts.mesh_b = { label: 'win-box', hostDaemonId: 'daemon_mach_other', hostMeshId: 'mesh_b', reachable: false, reason: 'no_mesh_transport' };
        expect(await run(ASSISTANT_VERB.projectStatus, { project: 'blog' })).toMatchObject({ success: false, code: 'project_unreachable', reason: 'no_mesh_transport' });
        remoteHosts.mesh_b = { label: 'win-box', hostDaemonId: 'daemon_mach_other', hostMeshId: 'mesh_b', reachable: true };
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'blog', message: 'x' })).toMatchObject({ success: false, code: 'project_unreachable', reason: 'relay_timeout' });
        expect(relay.openThread).not.toHaveBeenCalled();
        expect(relay.remoteSent).not.toHaveBeenCalled();
    });

    it('a host refusal comes back with the host\'s own code (e.g. the mesh-sender gate)', async () => {
        hostAnswers.send = () => ({ ok: false, kind: 'refused', code: 'mesh_sender_not_on_roster', error: 'mesh_sender_not_on_roster', result: { success: false } });
        expect(await run(ASSISTANT_VERB.projectSend, { project: 'blog', message: 'x' })).toMatchObject({ success: false, code: 'mesh_sender_not_on_roster', host: 'win-box' });
        expect(relay.openThread).not.toHaveBeenCalled();
    });

    it('project_read relays the tail request', async () => {
        hostAnswers.read = (a) => ({ ok: true, result: { success: true, result: { coordinatorSessionId: 'host-coord', live: true, messages: [{ role: 'assistant', text: `tail ${a.tail}` }] } } });
        const r: any = await run(ASSISTANT_VERB.projectRead, { project: 'blog', tail: 3, assistantSessionId: 'a1' });
        expect(r).toMatchObject({ success: true, project: 'blog', result: { coordinatorSessionId: 'host-coord', host: 'win-box', via: 'relay', messages: [{ role: 'assistant', text: 'tail 3' }] } });
        expect(relay.recordProjectRead).toHaveBeenCalledWith(expect.objectContaining({ coordinatorSessionId: 'host-coord' }), 'a1');
    });
});

describe('assistant_project_read', () => {
    it('compact tail of the coordinator transcript: user/assistant bubbles only', async () => {
        live.mesh_a = [{ sessionId: 'coord-1', idle: true, modalParked: false, managedByAssistant: true }];
        responses.read_chat = () => ({
            success: true,
            messages: [
                { role: 'user', content: 'first' },
                { role: 'assistant', kind: 'tool_call', content: 'tool noise' },
                { role: 'assistant', content: 'second' },
                { role: 'system', content: 'sys' },
                { role: 'assistant', content: [{ type: 'text', text: 'third' }] },
            ],
        });
        const r: any = await run(ASSISTANT_VERB.projectRead, { project: 'adhdev', tail: 2, assistantSessionId: 'a1' });
        expect(r).toMatchObject({ success: true, project: 'adhdev', meshId: 'mesh_a' });
        expect(r.result).toMatchObject({ coordinatorSessionId: 'coord-1', live: true, visibleCount: 3, omitted: 1 });
        expect(r.result.messages).toMatchObject([{ role: 'assistant', text: 'second', complete: true, nextOffset: null }, { role: 'assistant', text: 'third', complete: true, nextOffset: null }]);
        expect(r.result.messages.every((m: any) => /^[a-f0-9]{64}$/.test(m.messageId))).toBe(true);
        expect(calls('read_chat')).toEqual([{ targetSessionId: 'coord-1', limit: 40 }]);
        expect(relay.recordProjectRead).toHaveBeenCalledWith(r.result, 'a1');
    });

    it.each([undefined, 'other-session'])('does not acknowledge a project read from a non-assistant caller (%s)', async caller => {
        responses.read_chat = () => ({ success: true, messages: [{ role: 'assistant', content: 'Synthetic coordinator reply.' }] });
        expect(await run(ASSISTANT_VERB.projectRead, { project: 'adhdev', assistantSessionId: caller })).toMatchObject({ success: true });
        expect(relay.recordProjectRead).not.toHaveBeenCalled();
    });

    it('does not trust a remote coordinatorSessionId as the caller identity', async () => {
        hostAnswers.read = () => ({ ok: true, result: { success: true, result: { coordinatorSessionId: 'a1', messages: [] } } });
        expect(await run(ASSISTANT_VERB.projectRead, { project: 'blog', assistantSessionId: 'other-session' })).toMatchObject({ success: true });
        expect(relay.recordProjectRead).not.toHaveBeenCalled();
    });

    it('falls back to the last registry coordinator, or reports none', async () => {
        responses.read_chat = () => ({ success: true, messages: [] });
        expect((await run(ASSISTANT_VERB.projectRead, { project: 'adhdev' }) as any).result).toMatchObject({ coordinatorSessionId: 'coord-old', live: false });
        expect((await run(ASSISTANT_VERB.projectRead, { project: 'mesh_s' }) as any).result).toEqual({ coordinator: 'none', messages: [] });
    });
});

describe('assistant_project_add', () => {
    const plan = (identity: string, kind = 'create_mesh_and_onboard') => ({
        success: true,
        discovery: { repoIdentity: identity },
        plan: {
            kind,
            steps: [
                { command: 'create_mesh', args: { name: 'notes-mesh', repoIdentity: identity, defaultBranch: 'main' } },
                { command: 'add_mesh_node', args: { meshId: '<created mesh id>', workspace: dir, repoRoot: dir, isLocalWorktree: false } },
            ],
        },
    });

    it('creates the mesh and its first node stamped with this daemon id', async () => {
        responses.plan_mesh_onboarding = () => plan('github.com/vilmire/notes');
        responses.create_mesh = (a) => {
            meshes.push(mesh('mesh_n', a.name, a.repoIdentity));
            return { success: true, mesh: { id: 'mesh_n' } };
        };
        responses.add_mesh_node = (a) => ({ success: true, node: { id: 'node_1', workspace: a.workspace } });
        const r: any = await run(ASSISTANT_VERB.projectAdd, { path: dir });
        expect(r).toEqual({ success: true, project: 'notes', meshId: 'mesh_n', result: { created: true, name: 'notes', repoIdentity: 'github.com/vilmire/notes', workspace: dir, nodeId: 'node_1' } });
        expect(calls('plan_mesh_onboarding')).toEqual([{ workspace: dir, operation: 'auto' }]);
        expect(calls('create_mesh')[0]).toMatchObject({ name: 'notes', repoIdentity: 'github.com/vilmire/notes', defaultBranch: 'main', workspace: dir });
        expect(calls('add_mesh_node')).toEqual([{ meshId: 'mesh_n', workspace: dir, repoRoot: dir, isLocalWorktree: false, daemonId: SELF }]);
    });

    it('one project per repoIdentity: an existing mesh for the repo → project_exists, nothing created', async () => {
        responses.plan_mesh_onboarding = () => plan('github.com/vilmire/adhdev', 'add_existing_workspace');
        expect(await run(ASSISTANT_VERB.projectAdd, { path: dir })).toMatchObject({ success: false, code: 'project_exists', project: 'adhdev', meshId: 'mesh_a' });
        expect(calls('create_mesh')).toEqual([]);
    });

    it('rolls the new mesh back when the node cannot be added; validates the path', async () => {
        responses.plan_mesh_onboarding = () => plan('github.com/vilmire/notes');
        responses.create_mesh = () => ({ success: true, mesh: { id: 'mesh_n' } });
        responses.add_mesh_node = () => ({ success: false, error: 'limit' });
        expect(await run(ASSISTANT_VERB.projectAdd, { path: dir })).toMatchObject({ success: false, code: 'project_add_node_failed', rolledBack: true });
        expect(calls('delete_mesh')).toEqual([{ meshId: 'mesh_n' }]);
        expect(await run(ASSISTANT_VERB.projectAdd, { path: 'relative/x' })).toMatchObject({ success: false, code: 'invalid_args' });
        expect(await run(ASSISTANT_VERB.projectAdd, { path: join(dir, 'missing') })).toMatchObject({ success: false, code: 'path_not_found' });
    });
});

describe('assistant_discover_repos', () => {
    it('scans the given roots and marks existing projects', async () => {
        mkdirSync(join(dir, 'repos', 'adhdev', '.git'), { recursive: true });
        writeFileSync(join(dir, 'repos', 'adhdev', '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/vilmire/adhdev.git\n');
        const r: any = await run(ASSISTANT_VERB.discoverRepos, { roots: [join(dir, 'repos')] });
        expect(r).toMatchObject({ success: true, roots: [{ path: join(dir, 'repos'), depth: 3, exists: true }] });
        expect(r.repos).toEqual([{ path: join(dir, 'repos', 'adhdev'), repoIdentity: 'github.com/vilmire/adhdev', lastCommitAt: null, alreadyProject: true }]);
        expect(await run(ASSISTANT_VERB.discoverRepos, { roots: ['relative'] })).toMatchObject({ success: false, code: 'invalid_args' });
    });
});

describe('review-turn gate', () => {
    it('every project verb is refused while a review turn is open', async () => {
        const svc = createAssistantServices({ configDir: dir, listMeshes: () => meshes });
        vi.spyOn(svc.inputLog, 'isReviewTurnOpen').mockReturnValue(true);
        setAssistantServicesForTests(svc);
        for (const verb of [ASSISTANT_VERB.projects, ASSISTANT_VERB.projectStatus, ASSISTANT_VERB.projectSend, ASSISTANT_VERB.projectRead, ASSISTANT_VERB.projectAdd, ASSISTANT_VERB.discoverRepos]) {
            expect(await run(verb, { assistantSessionId: 'a1', project: 'adhdev', message: 'x', path: dir })).toMatchObject({ success: false, code: 'review_turn_tool_denied' });
        }
        expect(execute).not.toHaveBeenCalled();
    });
});

describe('fleet environment consumer', () => {
    it('probes authorized roster members, preserves unavailable observations and drops foreign/nested content', async () => {
        const now = Date.now();
        // mesh_a is hosted here: member inventory must still be included, independent of host status.
        meshes[0].nodes!.push({ id: 'member', daemonId: 'daemon_mach_member', workspace: '/w', machineLabel: 'member' } as any);
        callHost.mockImplementation(async (target: RemoteHostView, op: string) => {
            expect(op).toBe('inventory');
            if (target.hostDaemonId?.includes('other')) return { ok: false, kind: 'unreachable', reason: 'host_offline', error: 'offline' };
            return { ok: true, result: { success: true, result: { machines: [
                { daemonId: 'daemon_mach_member', reportedAt: now, freshness: 'current', providers: [{ provider: 'cli', installed: true, quota: { status: 'error', state: 'error', error: 'secret body' }, prompt: 'secret body' }] },
                { daemonId: 'daemon_mach_foreign', reportedAt: now, providers: [{ text: 'foreign secret' }] },
            ] } } };
        });
        const r: any = await run(ASSISTANT_VERB.environment);
        expect(r.success).toBe(true); expect(callHost).toHaveBeenCalledTimes(2);
        expect(r.machines.some((m: any) => m.daemonId.includes('member') && m.providers[0].quota.state === 'error')).toBe(true);
        expect(r.errors).toEqual([expect.objectContaining({ reason: 'host_offline' })]);
        expect(JSON.stringify(r)).not.toMatch(/secret body|foreign secret|daemon_mach_foreign/);
    });
});
