import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectBootstrapStore, runBootstrapGithub, type BootstrapExecution } from '../../src/assistant/project-bootstrap.js';
import type { AssistantProjectPorts } from '../../src/assistant/assistant-project-ports.js';

let fixture: string;
let path: string;
let store: ProjectBootstrapStore;
let ports: AssistantProjectPorts;
let meshes: ReturnType<AssistantProjectPorts['listMeshes']>;
let execution: BootstrapExecution;
let now: number;

const propose = (patch: Record<string, unknown> = {}) => store.propose(ports, 'assistant-one', {
    action: 'propose', requestId: 'fixture-request-1', startRequested: true, name: 'example-app',
    stack: 'node-cli', goal: 'Extend the starter with a help command.', path, ...patch,
});
const decide = (id: unknown, decision: 'apply' | 'discard' | 'retry' = 'apply') =>
    store.resolve(ports, execution, String(id), decision);

beforeEach(() => {
    fixture = realpathSync(mkdtempSync(join(tmpdir(), 'project-bootstrap-')));
    path = join(fixture, 'app');
    now = Date.now();
    store = new ProjectBootstrapStore(fixture, () => now);
    meshes = [];
    ports = {
        selfDaemonId: () => 'daemon_fixture',
        listMeshes: () => meshes,
        execute: vi.fn(async (command, args) => {
            if (command === 'create_mesh') {
                const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] };
                meshes.push(mesh);
                return { success: true, mesh };
            }
            if (command === 'add_mesh_node') {
                meshes[0].nodes.push({ id: 'fixture-node', workspace: String(args.workspace), policy: {} });
                return { success: true };
            }
            throw new Error(`Unexpected command: ${command}`);
        }),
    } as AssistantProjectPorts;
    execution = {
        start: vi.fn(async () => ({ success: true, coordinatorSessionId: 'fixture-coordinator' })),
        github: vi.fn(),
    };
});
afterEach(() => rmSync(fixture, { force: true, recursive: true }));

describe('new project approval workflow', () => {
    it('preserves a replacement parent placed during existing GitHub verification', async () => {
        const parent = join(fixture, 'parent');
        mkdirSync(parent);
        const target = join(parent, 'app');
        const offer = propose({
            path: target, git: 'github_existing', gitConsent: true,
            repository: 'fixture/app', visibility: 'private',
        });
        expect(offer.result).toBe('awaiting_approval');
        execution.github = async () => {
            renameSync(parent, join(fixture, 'original'));
            mkdirSync(parent);
        };
        expect(await decide(offer.id)).toMatchObject({ success: false, code: 'project_target_changed' });
        expect(existsSync(target)).toBe(false);
        expect(ports.execute).not.toHaveBeenCalled();
    });

    it('holds all effects until approval, builds a no-Git project, registers it and starts exactly once', async () => {
        expect(propose({ startRequested: false }).code).toBe('start_confirmation_required');
        expect(propose({ git: 'local' }).code).toBe('git_consent_required');
        const offer = propose();
        expect(offer.result).toBe('awaiting_approval');
        expect(propose()).toEqual(offer);
        expect(store.propose(ports, 'assistant-two', { action: 'status', requestId: 'fixture-request-1' }))
            .toMatchObject({ success: false, code: 'project_plan_not_found' });
        expect(propose({ goal: 'A different first task' }).code).toBe('project_request_conflict');
        expect(existsSync(path)).toBe(false);
        expect(ports.execute).not.toHaveBeenCalled();
        const replacement = new ProjectBootstrapStore(fixture, () => now);
        expect(replacement.list()).toMatchObject([{ id: offer.id }]);
        const mobilePacket = { id: String(offer.id), decision: 'apply' } as const;
        const results = await Promise.all([
            replacement.resolve(ports, execution, mobilePacket.id, mobilePacket.decision),
            decide(offer.id),
        ]);
        expect(results[0]).toMatchObject({
            success: true, result: 'complete', initialized: true, buildVerified: true, registered: true,
            coordinatorSessionId: 'fixture-coordinator',
        });
        expect(results[1]).toEqual(results[0]);
        expect(readdirSync(path).sort()).toEqual(['README.md', 'app.mjs', 'package.json']);
        expect(execFileSync(process.execPath, ['app.mjs'], { cwd: path, encoding: 'utf8' })).toContain('Ready');
        expect(ports.execute).toHaveBeenCalledTimes(2);
        expect(execution.start).toHaveBeenCalledTimes(1);
        expect(execution.github).not.toHaveBeenCalled();
        expect(replacement.list()).toEqual([]);
    });

    it('preserves denial and expiry across reloads', async () => {
        const denied = propose();
        expect(await decide(denied.id, 'discard')).toMatchObject({ result: 'discarded' });
        const expiring = propose({ requestId: 'fixture-request-2' });
        now += 60 * 60_000;
        store = new ProjectBootstrapStore(fixture, () => now);
        expect(await decide(denied.id)).toMatchObject({ result: 'discarded' });
        expect(await decide(expiring.id)).toMatchObject({ success: false, code: 'project_plan_expired' });
        expect(existsSync(path)).toBe(false);
        expect(ports.execute).not.toHaveBeenCalled();
    });

    it('refuses a folder created after review without modifying its files', async () => {
        const offer = propose();
        mkdirSync(path);
        writeFileSync(join(path, 'README.md'), 'keep me');
        expect(await decide(offer.id)).toMatchObject({ success: false, code: 'project_path_exists', step: 'initialize' });
        expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('keep me');
        expect(execution.start).not.toHaveBeenCalled();
    });

    it('stops on existing remote permission failure before writing a folder', async () => {
        vi.mocked(execution.github).mockRejectedValueOnce(new Error('Fixture permission denied'));
        const offer = propose({ git: 'github_existing', gitConsent: true, repository: 'fixture/project', visibility: 'private' });
        expect(await decide(offer.id)).toMatchObject({ success: false, step: 'github' });
        expect(existsSync(path)).toBe(false);
        expect(ports.execute).not.toHaveBeenCalled();
        expect(execution.github).toHaveBeenCalledWith(expect.objectContaining({ repository: 'fixture/project' }), false);
    });

    it.skipIf(process.platform === 'win32')('checks GitHub visibility and write access through the CLI without inherited tokens', async () => {
        writeFileSync(join(fixture, 'gh'), `#!/usr/bin/env node
if (process.env.GH_TOKEN || process.env.GH_PROMPT_DISABLED !== '1') process.exit(7);
const args = process.argv.slice(2);
if (args[0] !== 'repo' || args[1] !== 'view' || args[2] !== 'https://github.com/fixture/project') process.exit(8);
require('node:fs').writeFileSync(${JSON.stringify(join(fixture, 'gh-checked'))}, 'verified argv and environment');
console.log(JSON.stringify({ nameWithOwner: 'Fixture/Project', visibility: 'PRIVATE', viewerPermission: 'READ' }));
`, { mode: 0o700 });
        vi.stubEnv('PATH', fixture + delimiter + process.env.PATH);
        vi.stubEnv('GH_TOKEN', 'disposable-fixture-token');
        try {
            execution.github = runBootstrapGithub;
            const offer = propose({ git: 'github_existing', gitConsent: true, repository: 'fixture/project', visibility: 'private' });
            expect(await decide(offer.id)).toMatchObject({ success: false, code: 'github_permission_unverified', step: 'github' });
            expect(existsSync(path)).toBe(false);
            expect(existsSync(join(fixture, 'gh-checked'))).toBe(true);
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it('does not repeat an ambiguous external creation after a reconnect', async () => {
        vi.mocked(execution.github).mockRejectedValueOnce(new Error('Fixture lost receipt'));
        const offer = propose({ git: 'github_new', gitConsent: true, repository: 'fixture/project', visibility: 'private' });
        expect(await decide(offer.id)).toMatchObject({ success: false, step: 'github' });
        store = new ProjectBootstrapStore(fixture, () => now);
        expect(await decide(offer.id, 'retry')).toMatchObject({ success: false, code: 'github_creation_unconfirmed' });
        expect(execution.github).toHaveBeenCalledTimes(1);
        expect(ports.execute).not.toHaveBeenCalled();
    });

    it('recovers a registered partial failure without another project or local Git repository', async () => {
        const offer = propose({ git: 'local', gitConsent: true });
        vi.mocked(execution.start).mockResolvedValueOnce({ success: false, code: 'fixture_launch_failed' });
        expect(await decide(offer.id)).toMatchObject({ success: false, step: 'coordinator', code: 'fixture_launch_failed' });
        expect(existsSync(join(path, '.git'))).toBe(true);
        expect(execFileSync('git', ['remote'], { cwd: path, encoding: 'utf8' })).toBe('');
        store = new ProjectBootstrapStore(fixture, () => now);
        expect(await decide(offer.id)).toMatchObject({ code: 'fixture_launch_failed' });
        expect(await decide(offer.id, 'retry')).toMatchObject({ result: 'complete' });
        expect(ports.execute).toHaveBeenCalledTimes(2);
    });

    it('resumes a durable approval after a drop before the first effect', async () => {
        const offer = propose();
        const journal = join(fixture, 'assistant', 'project-bootstrap', `${offer.id}.json`);
        const record = JSON.parse(readFileSync(journal, 'utf8'));
        writeFileSync(journal, JSON.stringify({ ...record, state: 'approved' }));
        store = new ProjectBootstrapStore(fixture, () => now);
        await store.resume(ports, execution);
        expect(store.propose(ports, 'assistant-one', { action: 'status', requestId: 'fixture-request-1' }))
            .toMatchObject({ result: 'complete', coordinatorSessionId: 'fixture-coordinator' });
        expect(execution.start).toHaveBeenCalledTimes(1);
    });

    it('refuses remote configuration when the project .git directory, common-dir, or same-path repo identity changes during GitHub wait (BOOT-01)', async () => {
        const outerRepo = join(fixture, 'outer-repo');
        mkdirSync(outerRepo);
        execFileSync('git', ['init', '--initial-branch=main', '--template='], { cwd: outerRepo });
        const target = join(outerRepo, 'nested-app');
        const hiddenGit = join(fixture, 'outer-dot-git');
        renameSync(join(outerRepo, '.git'), hiddenGit);
        const offer = propose({ path: target, git: 'github_new', gitConsent: true, repository: 'fixture/project', visibility: 'private' });
        execution.github = async () => {
            // Case 1: replace target/.git with a commondir redirect to outerRepo/.git
            renameSync(hiddenGit, join(outerRepo, '.git'));
            writeFileSync(join(target, '.git', 'commondir'), '../.git\n');
        };
        expect(await decide(offer.id)).toMatchObject({ success: false, code: 'project_git_changed', step: 'github' });
        expect(execFileSync('git', ['remote'], { cwd: outerRepo, encoding: 'utf8' }).trim()).toBe('');

        // Case 2: replace target/.git at the exact same path with a newly initialized repository during GitHub wait
        const target2 = join(fixture, 'same-path-app');
        const offer2 = propose({ requestId: 'fixture-request-git-swap', path: target2, git: 'github_new', gitConsent: true, repository: 'fixture/project2', visibility: 'private' });
        execution.github = async () => {
            const swappedGit = join(fixture, 'swapped-git');
            mkdirSync(swappedGit);
            execFileSync('git', ['init', '--initial-branch=main', '--template='], { cwd: swappedGit });
            rmSync(join(target2, '.git'), { recursive: true, force: true });
            renameSync(join(swappedGit, '.git'), join(target2, '.git'));
        };
        expect(await decide(offer2.id)).toMatchObject({ success: false, code: 'project_git_changed', step: 'github' });
        expect(execFileSync('git', ['remote'], { cwd: target2, encoding: 'utf8' }).trim()).toBe('');
    });

    it('binds coordinator launch and first task delivery strictly to the approved folder, directory identity, and bootstrap receipt (BOOT-02)', async () => {
        const offer = propose();
        ports.execute = vi.fn(async (command, args) => {
            if (command === 'create_mesh') {
                const mesh = {
                    id: String(args.bootstrapId),
                    name: String(args.name),
                    repoIdentity: String(args.repoIdentity),
                    nodes: [
                        { id: 'other-node', workspace: join(fixture, 'other-folder'), policy: {} },
                        { id: 'approved-node', workspace: path, policy: {} },
                    ],
                };
                meshes.push(mesh);
                return { success: true, mesh };
            }
            throw new Error(`Unexpected command: ${command}`);
        });
        expect(await decide(offer.id)).toMatchObject({ success: false, code: 'project_registration_failed', step: 'registration' });
        expect(execution.start).not.toHaveBeenCalled();

        // Also verify bootstrapProjectPorts refuses an existing assistant-managed coordinator session at the same workspace path that lacks this bootstrap requestId receipt, and refuses mid-launch directory replacement
        const { bootstrapProjectPorts } = await import('../../src/commands/high-family/assistant.js');
        const path2 = join(fixture, 'app-receipt');
        const offer2 = propose({ requestId: 'fixture-request-receipt', path: path2 });
        meshes.length = 0;
        let activeCoordinators = [{ sessionId: 'foreign-assistant-coord', idle: true, modalParked: false, managedByAssistant: true, workspace: path2, bootstrapRequestId: 'new-different' }];
        ports.coordinators = () => activeCoordinators;
        ports.execute = vi.fn(async (command, args) => {
            if (command === 'create_mesh') {
                const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] };
                meshes.push(mesh);
                return { success: true, mesh };
            }
            if (command === 'add_mesh_node') {
                meshes[0].nodes.push({ id: 'approved-node-2', workspace: String(args.workspace), policy: {} });
                return { success: true };
            }
            throw new Error(`Unexpected command: ${command}`);
        });
        const realExec = bootstrapProjectPorts(ports);
        expect(await store.resolve(ports, realExec, String(offer2.id), 'apply')).toMatchObject({
            success: false,
            code: 'project_coordinator_changed',
            step: 'coordinator',
        });

        // When no foreign session exists, mid-launch directory replacement before send_chat fails closed with project_target_changed
        activeCoordinators = [];
        ports.execute = vi.fn(async (command, args) => {
            if (command === 'launch_mesh_coordinator') {
                renameSync(path2, join(fixture, 'app-receipt-moved'));
                mkdirSync(path2, { mode: 0o700 });
                return {
                    success: true,
                    sessionId: 'launched-coord',
                    workspace: path2,
                    directoryKey: String(args.expectedDirectoryKey),
                    bootstrapRequestId: String(args.bootstrapRequestId),
                };
            }
            if (command === 'set_conversation_prefs') return { success: true };
            throw new Error(`Unexpected command: ${command}`);
        });
        expect(await store.resolve(ports, realExec, String(offer2.id), 'retry')).toMatchObject({
            success: false,
            code: 'project_target_changed',
            step: 'coordinator',
        });
    });

    it('completes github_new remote configuration and retries cleanly after remote add replaces .git/config (BOOT-01)', async () => {
        const ghPath = join(fixture, 'gh-happy');
        const offer = propose({
            requestId: 'fixture-request-gh-happy',
            path: ghPath,
            git: 'github_new',
            gitConsent: true,
            repository: 'fixture/happy-app',
            visibility: 'private',
        });
        vi.mocked(execution.start).mockResolvedValueOnce({ success: false, code: 'fixture_launch_failed' });
        expect(await decide(offer.id)).toMatchObject({
            success: false,
            code: 'fixture_launch_failed',
            step: 'coordinator',
            initialized: true,
            buildVerified: true,
            registered: true,
        });
        expect(execFileSync('git', ['config', '--local', '--get', 'remote.origin.url'], { cwd: ghPath, encoding: 'utf8' }).trim())
            .toBe('https://github.com/fixture/happy-app.git');
        store = new ProjectBootstrapStore(fixture, () => now);
        expect(await decide(offer.id, 'retry')).toMatchObject({
            success: true,
            result: 'complete',
            coordinatorSessionId: 'fixture-coordinator',
        });
        expect(execution.github).toHaveBeenCalledTimes(1);

        // Late failure followed by .git removal must fail closed without re-initializing or overwriting original Git pins
        meshes.length = 0;
        const ghRemovedPath = join(fixture, 'gh-removed-git');
        const offerRemoved = propose({
            requestId: 'fixture-request-gh-removed-git',
            path: ghRemovedPath,
            git: 'github_new',
            gitConsent: true,
            repository: 'fixture/removed-git-app',
            visibility: 'private',
        });
        vi.mocked(execution.start).mockResolvedValueOnce({ success: false, code: 'fixture_launch_failed' });
        expect(await decide(offerRemoved.id)).toMatchObject({
            success: false,
            code: 'fixture_launch_failed',
            step: 'coordinator',
            initialized: true,
            registered: true,
        });
        const journalPath = join(fixture, 'assistant', 'project-bootstrap', `${offerRemoved.id}.json`);
        const beforeRemoval = JSON.parse(readFileSync(journalPath, 'utf8')) as { gitDirectory?: string; gitConfig?: string };
        expect(beforeRemoval.gitDirectory).toBeTruthy();
        expect(beforeRemoval.gitConfig).toBeTruthy();
        rmSync(join(ghRemovedPath, '.git'), { recursive: true, force: true });
        store = new ProjectBootstrapStore(fixture, () => now);
        vi.mocked(execution.start).mockClear();
        expect(await decide(offerRemoved.id, 'retry')).toMatchObject({
            success: false,
            code: 'project_git_changed',
            step: 'git',
        });
        expect(existsSync(join(ghRemovedPath, '.git'))).toBe(false);
        const afterRemoval = JSON.parse(readFileSync(journalPath, 'utf8')) as { gitDirectory?: string; gitConfig?: string };
        expect(afterRemoval.gitDirectory).toBe(beforeRemoval.gitDirectory);
        expect(afterRemoval.gitConfig).toBe(beforeRemoval.gitConfig);
        expect(execution.start).not.toHaveBeenCalled();
    });

    it('requires full launch receipt, re-verifies approved node before send_chat, and limits session reuse to the same approval receipt (BOOT-02)', async () => {
        const { bootstrapProjectPorts } = await import('../../src/commands/high-family/assistant.js');
        const realExec = bootstrapProjectPorts(ports);
        ports.relay = {};

        // Case 1: launch_mesh_coordinator omitting directoryKey / bootstrapRequestId fails closed, keeps launch pending, and retry never sends the first task
        const pathMissing = join(fixture, 'app-missing-receipt');
        const offerMissing = propose({ requestId: 'fixture-request-missing-rcpt', path: pathMissing });
        meshes.length = 0;
        let missingCoordinators: ReturnType<AssistantProjectPorts['coordinators']> = [];
        ports.coordinators = () => missingCoordinators;
        const missingSentMessages: Record<string, unknown>[] = [];
        let missingLaunchCount = 0;
        ports.execute = vi.fn(async (command, args) => {
            if (command === 'create_mesh') {
                const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] };
                meshes.push(mesh);
                return { success: true, mesh };
            }
            if (command === 'add_mesh_node') {
                meshes[0].nodes.push({ id: 'approved-node-missing', workspace: String(args.workspace), daemonId: 'daemon_fixture', policy: {} });
                return { success: true };
            }
            if (command === 'launch_mesh_coordinator') {
                missingLaunchCount += 1;
                return { success: true, sessionId: 'coord-missing-fields', workspace: pathMissing };
            }
            if (command === 'send_chat') {
                missingSentMessages.push(args);
                return { success: true, messageId: args.messageId };
            }
            if (command === 'set_conversation_prefs') return { success: true };
            throw new Error(`Unexpected command: ${command}`);
        });
        expect(await store.resolve(ports, realExec, String(offerMissing.id), 'apply')).toMatchObject({
            success: false,
            code: 'project_coordinator_changed',
            step: 'coordinator',
        });
        const missingJournal = JSON.parse(readFileSync(join(fixture, 'assistant', 'project-bootstrap', `${offerMissing.id}.json`), 'utf8')) as {
            launchPending?: boolean;
            coordinatorSessionId?: string;
        };
        expect(missingJournal.launchPending).toBe(true);
        expect(missingJournal.coordinatorSessionId).toBeUndefined();
        // Retry with the unverified session visible (same workspace, no bootstrapRequestId) still refuses and sends nothing
        missingCoordinators = [{
            sessionId: 'coord-missing-fields',
            idle: true,
            modalParked: false,
            managedByAssistant: true,
            workspace: pathMissing,
        }];
        expect(await store.resolve(ports, realExec, String(offerMissing.id), 'retry')).toMatchObject({
            success: false,
            code: 'project_coordinator_changed',
            step: 'coordinator',
        });
        // Retry with no visible session refuses duplicate launch because launchPending stayed set
        missingCoordinators = [];
        expect(await store.resolve(ports, realExec, String(offerMissing.id), 'retry')).toMatchObject({
            success: false,
            code: 'project_coordinator_unconfirmed',
            step: 'coordinator',
        });
        expect(missingLaunchCount).toBe(1);
        expect(missingSentMessages).toHaveLength(0);

        // Case 2: approved mesh node altered during launch fails closed before send_chat
        const pathMutated = join(fixture, 'app-node-mutated');
        const offerMutated = propose({ requestId: 'fixture-request-node-mutated', path: pathMutated });
        meshes.length = 0;
        ports.coordinators = () => [];
        ports.execute = vi.fn(async (command, args) => {
            if (command === 'create_mesh') {
                const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] };
                meshes.push(mesh);
                return { success: true, mesh };
            }
            if (command === 'add_mesh_node') {
                meshes[0].nodes.push({ id: 'approved-node-mutated', workspace: String(args.workspace), daemonId: 'daemon_fixture', policy: {} });
                return { success: true };
            }
            if (command === 'launch_mesh_coordinator') {
                meshes[0].nodes[0] = { id: 'approved-node-mutated', workspace: join(fixture, 'other-dir'), daemonId: 'daemon_fixture', policy: {} };
                return {
                    success: true,
                    sessionId: 'coord-node-mutated',
                    workspace: pathMutated,
                    directoryKey: String(args.expectedDirectoryKey),
                    bootstrapRequestId: String(args.bootstrapRequestId),
                };
            }
            if (command === 'set_conversation_prefs') return { success: true };
            throw new Error(`Unexpected command: ${command}`);
        });
        expect(await store.resolve(ports, realExec, String(offerMutated.id), 'apply')).toMatchObject({
            success: false,
            code: 'project_target_changed',
            step: 'coordinator',
        });

        // Case 3: existing coordinator with matching durable bootstrapRequestId receipt is reused safely
        const pathReuse = join(fixture, 'app-reuse-same');
        const offerReuse = propose({ requestId: 'fixture-request-reuse-same', path: pathReuse });
        meshes.length = 0;
        let liveReceipt = false;
        let directoryKey = '';
        ports.coordinators = () => liveReceipt ? [{
            sessionId: 'same-approval-coord',
            idle: true,
            modalParked: false,
            managedByAssistant: true,
            workspace: pathReuse,
            bootstrapRequestId: String(offerReuse.id),
            bootstrapNodeId: 'approved-node-reuse',
            bootstrapDirectoryKey: directoryKey,
        }] : [];
        const sentMessages: Record<string, unknown>[] = [];
        ports.execute = vi.fn(async (command, args) => {
            if (command === 'create_mesh') {
                const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] };
                meshes.push(mesh);
                return { success: true, mesh };
            }
            if (command === 'add_mesh_node') {
                meshes[0].nodes.push({ id: 'approved-node-reuse', workspace: String(args.workspace), daemonId: 'daemon_fixture', policy: {} });
                return { success: true };
            }
            if (command === 'launch_mesh_coordinator') {
                return { success: true, sessionId: 'same-approval-coord', workspace: pathReuse };
            }
            if (command === 'send_chat') {
                const { normalizeInputEnvelope } = await import('../../src/providers/contracts.js');
                const { outgoingInputDigest } = await import('../../src/seqscribe/outgoing-receipt.js');
                sentMessages.push(args);
                return {
                    success: true,
                    messageId: args.messageId,
                    outgoingReceipt: {
                        version: 1,
                        messageId: String(args.messageId),
                        sessionId: String(args.targetSessionId),
                        attemptId: 'att-reuse',
                        generation: 'gen-reuse',
                        inputDigest: outgoingInputDigest(normalizeInputEnvelope({ text: String(args.text) })),
                        state: 'submitted',
                        revision: 2,
                        proof: 'native_write_ack',
                    },
                };
            }
            throw new Error(`Unexpected command: ${command}`);
        });
        expect(await store.resolve(ports, realExec, String(offerReuse.id), 'apply')).toMatchObject({
            success: false, code: 'project_coordinator_changed',
        });
        store = new ProjectBootstrapStore(fixture, () => now);
        liveReceipt = true;
        expect(await store.resolve(ports, realExec, String(offerReuse.id), 'retry')).toMatchObject({
            success: false, code: 'project_coordinator_changed',
        });
        expect(sentMessages).toHaveLength(0);
        const entry = lstatSync(pathReuse);
        directoryKey = `${entry.dev}:${entry.ino}`;
        expect(await store.resolve(ports, realExec, String(offerReuse.id), 'retry')).toMatchObject({
            success: true,
            result: 'complete',
            coordinatorSessionId: 'same-approval-coord',
        });
        expect(sentMessages).toHaveLength(1);
    });
});

it('routes authenticated assistant and reconnecting owner packets through the real command registry', { timeout: 20_000 }, async () => {

    const { projectBootstrapFixture } = await import('../helpers/project-bootstrap-fixture.js');
    const mobile = projectBootstrapFixture();
    try {
        expect(await mobile.tool('propose', false)).toMatchObject({ code: 'COMMAND_SOURCE_REJECTED' });
        expect(await mobile.tool('propose', true, { startRequested: false })).toMatchObject({
            code: 'start_confirmation_required',
        });
        expect(mobile.evidence()).toMatchObject({ meshes: [], launches: 0, messages: 0 });
        const pending = await mobile.tool('propose');
        expect(pending).toMatchObject({ result: 'awaiting_approval' });
        const decision = { id: pending.id, decision: 'apply' };
        expect(await mobile.untrusted(decision)).toMatchObject({ code: 'COMMAND_SOURCE_REJECTED' });
        expect(await mobile.untrusted(decision, 'ipc')).toMatchObject({ code: 'COMMAND_SOURCE_REJECTED' });
        expect(await mobile.owner({ action: 'list' })).toMatchObject({ projectBootstraps: [{ id: pending.id }] });
        expect(await mobile.owner({ ...decision, path: join(fixture, 'injected') })).toMatchObject({ success: false });
        // BOOT-03: simulate a first auto_import CLI launch failure after writing .mcp.json, then retry setup
        mobile.failNextCliLaunch();
        const firstAttempt = await mobile.owner(decision);
        expect(firstAttempt).toMatchObject({ success: false, step: 'coordinator' });
        expect(existsSync(join(mobile.workspace, '.mcp.json'))).toBe(true);
        const approval = await mobile.owner({ id: pending.id, decision: 'retry' });
        expect(approval).toMatchObject({ result: 'complete', coordinatorSessionId: 'fixture-coordinator' });
        mobile.reconnect();
        expect(await mobile.owner(decision)).toEqual(approval);
        expect(mobile.evidence()).toMatchObject({
            meshes: [{ name: 'mobile-app', nodes: [{ workspace: mobile.workspace }] }],
            hasPage: true, launches: 1, messages: 1,
        });
        expect(mobile.launches[0]).toMatchObject({
            dir: mobile.workspace,
            settings: { autoApprove: false, managedByAssistant: true },
        });
        expect(String(mobile.launches[0].cliArgs)).not.toContain('--allowedTools');
    } finally {
        mobile.close();
    }
});

it('reloads live mesh node state at launch boundaries and starts zero CLIs if the approved node changes mid-preparation (BOOT-04)', { timeout: 20_000 }, async () => {
    const { projectBootstrapFixture } = await import('../helpers/project-bootstrap-fixture.js');
    const { addNode, listMeshes, removeNode } = await import('../../src/config/mesh-config.js');
    let mutated = false;
    const mobile = projectBootstrapFixture({
        onProviderResolve: () => {
            if (mutated) return;
            const mesh = listMeshes()[0];
            const node = mesh?.nodes?.[0];
            if (mesh && node) {
                mutated = true;
                removeNode(mesh.id, node.id);
            }
        },
    });
    try {
        const pending = await mobile.tool('propose');
        expect(pending).toMatchObject({ result: 'awaiting_approval' });
        const result = await mobile.owner({ id: pending.id, decision: 'apply' });
        expect(mutated).toBe(true);
        expect(result).toMatchObject({ success: false, code: 'project_coordinator_changed', step: 'coordinator' });
        expect(existsSync(mobile.workspace)).toBe(true);
        expect(existsSync(join(mobile.workspace, '.mcp.json'))).toBe(false);
        expect(mobile.launches).toHaveLength(0);
        expect(mobile.messages).toHaveLength(0);
        const mesh = listMeshes()[0];
        addNode(mesh.id, { workspace: mobile.workspace, repoRoot: mobile.workspace, daemonId: mobile.daemonId });
        mobile.restartRouter();
        expect(await mobile.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_registration_failed',
        });
        expect(mobile.launches).toHaveLength(0);
        expect(mobile.messages).toHaveLength(0);
    } finally {
        mobile.close();
    }
});

it('reconciles a lost first-task receipt after restart through the real send path', async () => {
    const { projectBootstrapFixture } = await import('../helpers/project-bootstrap-fixture.js');
    const mobile = projectBootstrapFixture();
    try {
        const pending = await mobile.tool('propose');
        expect(await mobile.tool('propose')).toEqual(pending);
        expect(mobile.evidence()).toMatchObject({ meshes: [], launches: 0, messages: 0 });
        mobile.loseNextSendReceipt();
        expect(await mobile.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, code: 'project_task_unconfirmed',
        });
        mobile.restartRouter();
        mobile.reconnect();
        const retry = { id: pending.id, decision: 'retry' };
        const [first, duplicate] = await Promise.all([mobile.owner(retry), mobile.owner(retry)]);
        expect(first).toMatchObject({ result: 'complete', coordinatorSessionId: 'fixture-coordinator' });
        expect(duplicate).toEqual(first);
        expect(mobile.evidence()).toMatchObject({ meshes: [{ nodes: [{ workspace: mobile.workspace }] }], launches: 1, messages: 1 });
        const messageId = `assistant:${first.meshId}:${pending.id}`;
        // Verified durable native_write_ack reconciles directly with zero duplicate sends.
        expect(mobile.sends).toHaveLength(1);
        expect(mobile.sends[0]).toMatchObject({
            messageId, targetSessionId: first.coordinatorSessionId, text: expect.stringContaining('Add help text.'),
        });
    } finally {
        mobile.close();
    }
});

it('holds a timed-out CLI launch pending until the exact live receipt is visible', async () => {
    const { projectBootstrapFixture } = await import('../helpers/project-bootstrap-fixture.js');
    const mobile = projectBootstrapFixture();
    try {
        const pending = await mobile.tool('propose');
        mobile.loseNextLaunchReceipt();
        mobile.setCoordinatorVisible(false);
        expect(await mobile.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, step: 'coordinator',
        });
        mobile.restartRouter();
        const retry = { id: pending.id, decision: 'retry' };
        expect(await mobile.owner(retry)).toMatchObject({
            success: false, code: 'project_coordinator_unconfirmed',
        });
        expect(mobile.launches).toHaveLength(1);
        expect(mobile.messages).toHaveLength(0);
        mobile.setCoordinatorVisible(true);
        expect(await mobile.owner(retry)).toMatchObject({
            result: 'complete', coordinatorSessionId: 'fixture-coordinator',
        });
        expect(mobile.launches).toHaveLength(1);
        expect(mobile.messages).toHaveLength(1);
    } finally {
        mobile.close();
    }
});

it('preserves the original Git identity after a late launch failure and router restart (BOOT-01)', async () => {
    const { projectBootstrapFixture } = await import('../helpers/project-bootstrap-fixture.js');
    const mobile = projectBootstrapFixture();
    try {
        const pending = await mobile.tool('propose', true, { git: 'local', gitConsent: true });
        expect(pending).toMatchObject({ result: 'awaiting_approval' });
        mobile.failNextCliLaunch();
        expect(await mobile.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, step: 'coordinator',
        });
        const gitDir = join(mobile.workspace, '.git');
        const original = join(mobile.workspace, 'original-git');
        renameSync(gitDir, original);
        mobile.restartRouter();
        expect(await mobile.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_git_changed', step: 'git',
        });
        expect(existsSync(gitDir)).toBe(false);
        expect(existsSync(join(original, 'config'))).toBe(true);
        expect(mobile.evidence()).toMatchObject({ meshes: [{ nodes: [{ workspace: mobile.workspace }] }], launches: 0, messages: 0 });
    } finally {
        mobile.close();
    }
});

it('persists and restores trusted bootstrap coordinator identity across fresh daemon services (BOOT-02A)', { timeout: 20_000 }, async () => {
    const { mkdirSync, writeFileSync: writeFile } = await import('node:fs');
    const { DaemonCliManager } = await import('../../src/commands/cli-manager.js');
    const { ProviderInstanceManager } = await import('../../src/providers/provider-instance-manager.js');
    const { toHostedCliRuntimeDescriptor } = await import('../../src/commands/low-family/session-host.js');
    const { registerMeshCoordinator } = await import('../../src/mesh/coordinator-registry.js');
    const { createDefaultProjectPorts, preloadAssistantProjectReaders } = await import('../../src/assistant/assistant-project-ports.js');
    const { bootstrapProjectPorts } = await import('../../src/commands/high-family/assistant-project-bootstrap.js');
    const { createMesh, addNode, getMesh } = await import('../../src/config/mesh-config.js');
    const { buildSessionLaunchRecord } = await import('../../src/sessions/launch-record.js');
    const { createAssistantServices, setAssistantServicesForTests } = await import('../../src/assistant/assistant-services.js');
    const { AssistantRegistry, setAssistantRegistryForTests } = await import('../../src/assistant/assistant-registry.js');
    const { normalizeInputEnvelope } = await import('../../src/providers/contracts.js');
    const { outgoingInputDigest } = await import('../../src/seqscribe/outgoing-receipt.js');
    const { withMinimalSpec } = await import('../helpers/minimal-spec.js');
    await preloadAssistantProjectReaders();

    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'project-bootstrap-restore-')));
    const previous = process.env.ADHDEV_CONFIG_DIR;
    process.env.ADHDEV_CONFIG_DIR = dir;
    const workspace = join(dir, 'restored-app');
    const namespace = 'preview-test';
    const owner = { endpoint: join(dir, 'session-host.sock'), managedBy: 'daemon-test', clientId: 'client-test', namespace };
    const provider: any = withMinimalSpec({
        type: 'claude-cli',
        name: 'Fixture CLI',
        displayName: 'Fixture CLI',
        category: 'cli',
        spawn: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 60000)'] },
        parsing: { promptPattern: '^>$' },
    });
    const makeLoader = () => ({
        resolveAlias: (name: string) => name,
        getMeta: () => provider,
        resolve: () => provider,
        getByAlias: () => provider,
        getSettings: () => ({ managedByAssistant: false, bootstrapRequestId: 'forged-default' }),
        isMachineProviderEnabled: () => true,
        getSpawnCommand: () => process.execPath,
    }) as any;

    const services = createAssistantServices({ configDir: dir });
    const registry = new AssistantRegistry({ configDir: dir });
    setAssistantServicesForTests(services);
    setAssistantRegistryForTests(registry);
    try {
        const store = new ProjectBootstrapStore(dir, () => 1_700_000_000_000);
        const offer = store.propose({ selfDaemonId: () => 'daemon_restore' } as any, 'assistant-restore', {
            action: 'propose', requestId: 'req-restore-1', startRequested: true, name: 'restored-app', path: workspace,
            goal: 'Finish setup after restart.', stack: 'static-web',
        });
        expect(offer).toMatchObject({ result: 'awaiting_approval' });
        const planId = String(offer.id);
        const meshId = `mesh_${planId.slice(4, 36)}`;
        mkdirSync(workspace, { recursive: true });
        const wsStat = lstatSync(workspace);
        const dirKey = `${wsStat.dev}:${wsStat.ino}`;
        const mesh = createMesh({
            id: meshId, name: 'restored-app', repoIdentity: `local:restore-${planId}`,
            hostDaemonId: 'daemon_restore', defaultBranch: 'main',
        });
        const added = addNode(mesh.id, { workspace, repoRoot: workspace, daemonId: 'daemon_restore' });
        const nodeId = added.id;

        // 1. First daemon process creates the session and persists initialMeta into session-host runtime storage.
        const runtimeId = '11111111-2222-4333-8444-555555555555';
        const startedAt = 1_700_000_000_100;
        let persistedRecord: Record<string, any> | undefined;
        const runtimeDir = join(dir, 'session-host', namespace, 'runtimes');
        mkdirSync(runtimeDir, { recursive: true });
        const firstInstances = new ProviderInstanceManager();
        const firstCliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => firstInstances,
            getHostedBindingOwner: () => owner,
            hostedRuntimeManagerTag: owner.managedBy,
            createPtyTransportFactory: (params) => {
                persistedRecord = {
                    sessionId: params.runtimeId,
                    runtimeKey: params.runtimeId,
                    category: 'cli',
                    providerType: params.providerType,
                    workspace: params.workspace,
                    lifecycle: 'running',
                    startedAt,
                    lastActivityAt: startedAt,
                    meta: {
                        managedBy: owner.managedBy,
                        cliArgs: params.cliArgs ?? [],
                        ...(params.initialMeta ?? {}),
                    },
                };
                writeFile(join(runtimeDir, `${params.runtimeId}.json`), JSON.stringify({ record: persistedRecord }));
                return {
                    spawn: () => ({
                        pid: 4242,
                        ready: Promise.resolve(),
                        write: () => true,
                        resize: () => {},
                        kill: () => {},
                        onData: () => () => {},
                        onExit: () => () => {},
                        detach: () => {},
                        updateMeta: () => {},
                        getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                    }),
                } as any;
            },
        }, makeLoader());
        const launchRecord = buildSessionLaunchRecord({
            sessionId: runtimeId,
            providerType: 'claude-cli',
            launchedBy: 'mesh',
            launchedAt: startedAt,
            workspace,
            model: {},
            thinkingLevel: {},
            roleLaunch: {
                role: 'coordinator',
                selection: { provider: 'claude-cli' },
                documentRevision: 1,
                applied: {
                    provider: { value: 'claude-cli', source: 'user' },
                    model: { value: null, source: 'provider_default' },
                    thinkingLevel: { value: null, source: 'provider_default' },
                },
            } as any,
        });
        await firstCliManager.registerCliInstance(
            runtimeId,
            'claude-cli',
            'claude-cli',
            workspace,
            [],
            provider,
            {
                meshCoordinatorFor: mesh.id,
                managedByAssistant: true,
                bootstrapRequestId: planId,
                bootstrapDirectoryKey: dirKey,
                bootstrapNodeId: nodeId,
            },
            false,
            { launchRecord },
        );
        expect(persistedRecord?.meta).toMatchObject({
            meshCoordinatorFor: mesh.id,
            managedByAssistant: true,
            bootstrapRequestId: planId,
            bootstrapDirectoryKey: dirKey,
            bootstrapNodeId: nodeId,
        });
        registerMeshCoordinator({
            hostOwner: owner,
            meshId: mesh.id,
            sessionId: runtimeId,
            workspace,
            bootstrapRequestId: planId,
            startedAt,
            cliType: 'claude-cli',
        });

        // 2. Simulate daemon restart: discard all first-daemon objects and build brand-new daemon services.
        const freshInstances = new ProviderInstanceManager();
        const restoredDescriptor = toHostedCliRuntimeDescriptor(persistedRecord)!;
        const freshCliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => freshInstances,
            getHostedBindingOwner: () => owner,
            hostedRuntimeManagerTag: owner.managedBy,
            listHostedCliRuntimes: async () => [restoredDescriptor],
            createPtyTransportFactory: (params) => ({
                spawn: () => ({
                    pid: 4242,
                    ready: Promise.resolve(),
                    write: () => true,
                    resize: () => {},
                    kill: () => {},
                    onData: () => () => {},
                    onExit: () => () => {},
                    detach: () => {},
                    updateMeta: () => {},
                    getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                }),
            }) as any,
        }, makeLoader());
        expect(await freshCliManager.restoreHostedSessions([restoredDescriptor])).toBe(1);
        const restoredState = freshInstances.getInstance(runtimeId)?.getState?.();
        expect(restoredState?.settings).toMatchObject({
            meshCoordinatorFor: mesh.id,
            managedByAssistant: true,
            bootstrapRequestId: planId,
            bootstrapDirectoryKey: dirKey,
            bootstrapNodeId: nodeId,
        });

        // 2b. Also verify missing-row recovery (daemon stopped between session-host create and registerMeshCoordinator):
        const { unregisterMeshCoordinator, getCoordinatorForSession } = await import('../../src/mesh/coordinator-registry.js');
        unregisterMeshCoordinator(runtimeId);
        expect(getCoordinatorForSession(runtimeId)).toBeUndefined();
        const recoveredInstances = new ProviderInstanceManager();
        const recoveredCliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => recoveredInstances,
            getHostedBindingOwner: () => owner,
            hostedRuntimeManagerTag: owner.managedBy,
            listHostedCliRuntimes: async () => [restoredDescriptor],
            createPtyTransportFactory: (params) => ({
                spawn: () => ({
                    pid: 4244,
                    ready: Promise.resolve(),
                    write: () => true,
                    resize: () => {},
                    kill: () => {},
                    onData: () => () => {},
                    onExit: () => () => {},
                    detach: () => {},
                    updateMeta: () => {},
                    getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                }),
            }) as any,
        }, makeLoader());
        expect(await recoveredCliManager.restoreHostedSessions([restoredDescriptor])).toBe(1);
        expect(recoveredInstances.getInstance(runtimeId)?.getState?.()?.settings).toMatchObject({
            meshCoordinatorFor: mesh.id,
            managedByAssistant: true,
            bootstrapRequestId: planId,
            bootstrapDirectoryKey: dirKey,
            bootstrapNodeId: nodeId,
        });
        expect(getCoordinatorForSession(runtimeId)).toMatchObject({ meshId: mesh.id, bootstrapRequestId: planId });

        // 3. Fresh default project ports see the restored coordinator identity and complete first-task delivery with 0 relaunches.
        const sentCalls: Record<string, unknown>[] = [];
        const launchCalls: Record<string, unknown>[] = [];
        const freshPorts = createDefaultProjectPorts({
            components: () => ({ instanceManager: freshInstances }) as any,
            selfDaemonId: 'daemon_restore',
            execute: async (cmd, args) => {
                if (cmd === 'launch_mesh_coordinator') {
                    launchCalls.push(args);
                    return { success: false, error: 'should not relaunch' };
                }
                if (cmd === 'send_chat') {
                    sentCalls.push(args);
                    return {
                        success: true,
                        messageId: args.messageId,
                        outgoingReceipt: {
                            version: 1,
                            messageId: String(args.messageId),
                            sessionId: String(args.targetSessionId),
                            attemptId: 'att-restored',
                            generation: 'gen-restored',
                            inputDigest: outgoingInputDigest(normalizeInputEnvelope({ text: String(args.text) })),
                            state: 'submitted',
                            revision: 2,
                            proof: 'native_write_ack',
                        },
                    };
                }
                return { success: true };
            },
        });
        const realExec = bootstrapProjectPorts(freshPorts);
        const restoredStart = await realExec.start(mesh.id, 'Finish setup after restart.', planId, {
            sessionId: undefined,
            launchPending: true,
            taskAttempt: 0,
            starting: () => {},
            launched: () => {},
            refused: () => {},
            advanceTaskAttempt: () => 1,
        }, { daemonId: 'daemon_restore', nodeId, workspace, directoryKey: dirKey });
        expect(restoredStart).toMatchObject({ success: true, coordinatorSessionId: runtimeId });
        expect(launchCalls).toHaveLength(0);
        expect(sentCalls).toHaveLength(1);

        // 4. Negative check: forged descriptor metadata without matching persisted session-host meta is NOT restored.
        const forgedId = '66666666-7777-4888-8999-000000000000';
        const forgedMesh = createMesh({
            id: 'mesh_forged_restore_check', name: 'forged-app', repoIdentity: 'local:forged-restore',
            hostDaemonId: 'daemon_restore', defaultBranch: 'main',
        });
        addNode(forgedMesh.id, { workspace, repoRoot: workspace, daemonId: 'daemon_restore' });
        const persistedWithoutBootstrap = {
            sessionId: forgedId,
            runtimeKey: forgedId,
            category: 'cli',
            providerType: 'claude-cli',
            workspace,
            lifecycle: 'running',
            startedAt,
            lastActivityAt: startedAt,
            meta: { managedBy: owner.managedBy, meshCoordinatorFor: forgedMesh.id, cliArgs: [] },
        };
        writeFile(join(runtimeDir, `${forgedId}.json`), JSON.stringify({ record: persistedWithoutBootstrap }));
        registerMeshCoordinator({
            hostOwner: owner,
            meshId: forgedMesh.id,
            sessionId: forgedId,
            workspace,
            startedAt,
            cliType: 'claude-cli',
        });
        const forgedInstances = new ProviderInstanceManager();
        const forgedDescriptor = {
            ...toHostedCliRuntimeDescriptor(persistedWithoutBootstrap)!,
            managedByAssistant: true,
            bootstrapRequestId: planId,
            bootstrapDirectoryKey: dirKey,
            bootstrapNodeId: nodeId,
        };
        const forgedCliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => forgedInstances,
            getHostedBindingOwner: () => owner,
            hostedRuntimeManagerTag: owner.managedBy,
            listHostedCliRuntimes: async () => [forgedDescriptor],
            createPtyTransportFactory: (params) => ({
                spawn: () => ({
                    pid: 4243,
                    ready: Promise.resolve(),
                    write: () => true,
                    resize: () => {},
                    kill: () => {},
                    onData: () => () => {},
                    onExit: () => () => {},
                    detach: () => {},
                    updateMeta: () => {},
                    getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                }),
            }) as any,
        }, makeLoader());
        expect(await forgedCliManager.restoreHostedSessions([forgedDescriptor])).toBe(1);
        const forgedSettings = forgedInstances.getInstance(forgedId)?.getState?.()?.settings ?? {};
        expect(forgedSettings.managedByAssistant).toBeUndefined();
        expect(forgedSettings.bootstrapRequestId).toBeUndefined();
        expect(forgedSettings.bootstrapDirectoryKey).toBeUndefined();
        expect(forgedSettings.bootstrapNodeId).toBeUndefined();
        expect(getMesh(mesh.id)?.id).toBe(mesh.id);
    } finally {
        setAssistantServicesForTests(null);
        setAssistantRegistryForTests(null);
        if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
        else process.env.ADHDEV_CONFIG_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }
});

it('keeps persisted acceptance without native delivery pending, reconciles live queued duplicates, and re-delivers only on proven not_written failure (BOOT-02B)', async () => {
    const { projectBootstrapFixture } = await import('../helpers/project-bootstrap-fixture.js');

    // Case 1: Persisted write-ahead acceptance with 0 native writes -> restart -> retry stays pending with 0 deliveries.
    const uncertain = projectBootstrapFixture();
    try {
        const pending = await uncertain.tool('propose');
        uncertain.loseNextLaunchReceipt();
        uncertain.setCoordinatorVisible(false);
        expect(await uncertain.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, step: 'coordinator',
        });
        const meshId = `mesh_${String(pending.id).slice(4, 36)}`;
        uncertain.persistAcceptanceWithoutDelivery(meshId, String(pending.id));
        uncertain.restartRouter();
        uncertain.setCoordinatorVisible(true);
        expect(await uncertain.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        // Repeated retry still refuses false completion and never allocates a second write.
        expect(await uncertain.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        expect(uncertain.evidence()).toMatchObject({ launches: 1, messages: 0 });
    } finally {
        uncertain.close();
    }

    // Case 2 (BOOT-02B-QUEUE): Memory-queued first task stays nonterminal until native write ack;
    // restarting before drain keeps it nonterminal instead of vanishing as falsely complete.
    const queued = projectBootstrapFixture();
    try {
        const pending = await queued.tool('propose');
        queued.parkNextSend();
        expect(await queued.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, code: 'project_task_queued', taskQueued: true, step: 'coordinator',
        });
        // Still parked in memory -> retry stays nonterminal without duplicating writes.
        expect(await queued.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_task_queued', taskQueued: true, step: 'coordinator',
        });
        expect(queued.evidence()).toMatchObject({ launches: 1, messages: 0 });
        // Restart drops the in-memory queue; bootstrap remains nonterminal (approved) and refuses false completion.
        queued.restartRouter();
        expect(await queued.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        expect(queued.evidence()).toMatchObject({ launches: 1, messages: 0 });
        const statusAfterRestart = await queued.tool('status');
        expect(statusAfterRestart).toMatchObject({ success: false, code: 'project_task_unconfirmed' });
    } finally {
        queued.close();
    }

    // Case 2b (BOOT-02B-QUEUE): Once a memory-queued task actually drains to native PTY write,
    // retry (even after daemon restart) reconciles cleanly to complete with 1 total write.
    const drained = projectBootstrapFixture();
    try {
        const pending = await drained.tool('propose');
        drained.parkNextSend();
        expect(await drained.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, code: 'project_task_queued', taskQueued: true, step: 'coordinator',
        });
        drained.drainParkedSends();
        drained.restartRouter();
        expect(await drained.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            result: 'complete', coordinatorSessionId: 'fixture-coordinator', taskQueued: false,
        });
        expect(drained.evidence()).toMatchObject({ launches: 1, messages: 1 });
    } finally {
        drained.close();
    }

    // Case 3: Proven pre-write failure (failed / not_written) allocates a fresh retry messageId and delivers once.
    const failedFirst = projectBootstrapFixture();
    try {
        const pending = await failedFirst.tool('propose');
        failedFirst.setAdapterPaused(true);
        expect(await failedFirst.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        expect(failedFirst.evidence()).toMatchObject({ launches: 1, messages: 0 });
        failedFirst.restartRouter();
        failedFirst.setAdapterPaused(false);
        const recovered = await failedFirst.owner({ id: pending.id, decision: 'retry' });
        expect(recovered).toMatchObject({
            result: 'complete', coordinatorSessionId: 'fixture-coordinator', taskQueued: false,
        });
        expect(failedFirst.evidence()).toMatchObject({ launches: 1, messages: 1 });
        expect(failedFirst.sends.map(s => s.messageId)).toEqual([
            `assistant:${recovered.meshId}:${pending.id}`,
            `assistant:${recovered.meshId}:${pending.id}`,
            `assistant:${recovered.meshId}:${pending.id}:1`,
        ]);
    } finally {
        failedFirst.close();
    }

    // Case 4 (BOOT-02B-RESUME): Submitted first task whose coordinator legitimately modified starter files
    // still reconciles to complete after a lost result + daemon restart, preserving edits with 0 duplicates.
    const editedAfterSubmit = projectBootstrapFixture();
    try {
        const pending = await editedAfterSubmit.tool('propose');
        editedAfterSubmit.loseNextSendReceipt();
        expect(await editedAfterSubmit.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        writeFileSync(join(editedAfterSubmit.workspace, 'app.mjs'), "document.querySelector('main').textContent = 'Help command ready';\n");
        writeFileSync(join(editedAfterSubmit.workspace, 'README.md'), '# mobile-app\n\nUpdated by coordinator.\n');
        editedAfterSubmit.restartRouter();
        expect(await editedAfterSubmit.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            result: 'complete', coordinatorSessionId: 'fixture-coordinator', taskQueued: false,
        });
        expect(editedAfterSubmit.evidence()).toMatchObject({ launches: 1, messages: 1 });
        expect(readFileSync(join(editedAfterSubmit.workspace, 'app.mjs'), 'utf8')).toContain('Help command ready');
        expect(readFileSync(join(editedAfterSubmit.workspace, 'README.md'), 'utf8')).toContain('Updated by coordinator.');
    } finally {
        editedAfterSubmit.close();
    }

    // Negative check for BOOT-02B-RESUME: starter file edited BEFORE coordinator launch still fails closed.
    const editedBeforeLaunch = projectBootstrapFixture();
    try {
        const pending = await editedBeforeLaunch.tool('propose');
        editedBeforeLaunch.failNextCliLaunch();
        expect(await editedBeforeLaunch.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, step: 'coordinator',
        });
        writeFileSync(join(editedBeforeLaunch.workspace, 'README.md'), '# tampered before launch\n');
        expect(await editedBeforeLaunch.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_file_changed', step: 'initialize',
        });
        expect(editedBeforeLaunch.evidence()).toMatchObject({ launches: 0, messages: 0 });
    } finally {
        editedBeforeLaunch.close();
    }

    // Case 4b (BOOT-02B-RESUME): Durable native write ack reconciles even when github_existing is offline
    // AND the coordinator already exited after editing starter files (0 repeated gh calls, 0 relaunches, 0 duplicate writes).
    const exitedAfterSubmit = projectBootstrapFixture();
    try {
        const { bootstrapProjectPorts } = await import('../../src/commands/high-family/assistant.js');
        const { listMeshes } = await import('../../src/config/mesh-config.js');
        const ghStore = new ProjectBootstrapStore(exitedAfterSubmit.dir, () => Date.now());
        let githubChecks = 0;
        let githubOffline = false;
        const ghPath = join(exitedAfterSubmit.dir, 'gh-exited-app');
        let coordinatorLive = false;
        const { OutgoingReceiptStore } = await import('../../src/sessions/outgoing-receipt-store.js');
        const { normalizeInputEnvelope } = await import('../../src/providers/contracts.js');
        const createdMeshes: Array<{ id: string; name: string; repoIdentity: string; nodes: Array<{ id: string; workspace: string; daemonId?: string; policy: Record<string, unknown> }> }> = [];
        let launchCount = 0;
        let sendCount = 0;
        const ghPorts = {
            selfDaemonId: () => exitedAfterSubmit.daemonId,
            listMeshes: () => createdMeshes,
            coordinators: () => coordinatorLive
                ? [{ sessionId: 'exited-coord', idle: true, modalParked: false, managedByAssistant: true, workspace: ghPath, bootstrapRequestId: String(offer.id), bootstrapDirectoryKey: `${lstatSync(ghPath).dev}:${lstatSync(ghPath).ino}`, bootstrapNodeId: 'gh-node-1' }]
                : [],
            relay: {},
            execute: async (cmd: string, args: Record<string, unknown>) => {
                if (cmd === 'create_mesh') {
                    const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] as any[] };
                    createdMeshes.push(mesh);
                    return { success: true, mesh };
                }
                if (cmd === 'add_mesh_node') {
                    createdMeshes[0].nodes.push({ id: 'gh-node-1', workspace: String(args.workspace), daemonId: exitedAfterSubmit.daemonId, policy: {} });
                    return { success: true };
                }
                if (cmd === 'set_conversation_prefs') return { success: true };
                if (cmd === 'launch_mesh_coordinator') {
                    launchCount += 1;
                    coordinatorLive = true;
                    return {
                        success: true,
                        sessionId: 'exited-coord',
                        workspace: ghPath,
                        directoryKey: String(args.expectedDirectoryKey),
                        bootstrapRequestId: String(args.bootstrapRequestId),
                    };
                }
                if (cmd === 'send_chat') {
                    sendCount += 1;
                    const receiptStore = new OutgoingReceiptStore(join(exitedAfterSubmit.dir, 'outgoing-receipts'));
                    const { receipt } = receiptStore.accept(String(args.messageId), String(args.targetSessionId), normalizeInputEnvelope({ text: String(args.text) }));
                    receiptStore.advance(receipt, 'submitted');
                    // Simulate lost RPC response after native PTY write already persisted submitted/native_write_ack.
                    return { success: true, messageId: args.messageId, receiptUnverified: true };
                }
                throw new Error(`Unexpected command: ${cmd}`);
            },
        } as unknown as AssistantProjectPorts;
        const ghExec: BootstrapExecution = {
            ...bootstrapProjectPorts(ghPorts),
            github: async () => {
                githubChecks += 1;
                if (githubOffline) throw new Error('github_permission_unverified');
            },
        };
        const offer = ghStore.propose(ghPorts, 'assistant-gh', {
            action: 'propose', requestId: 'req-gh-exited-1', startRequested: true, name: 'gh-exited-app',
            path: ghPath, goal: 'Add CLI help flag.', stack: 'node-cli',
            git: 'github_existing', gitConsent: true, repository: 'fixture/gh-exited-app', visibility: 'private',
        });
        expect(await ghStore.resolve(ghPorts, ghExec, String(offer.id), 'apply')).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        expect(githubChecks).toBe(1);
        expect(launchCount).toBe(1);
        expect(sendCount).toBe(1);
        // Coordinator legitimately edits app.mjs, updates repo-local git config (atomically replacing .git/config inode via config.lock),
        // finishes, and exits while GitHub CLI goes offline.
        writeFileSync(join(ghPath, 'app.mjs'), "console.log('Help flag implemented');\n");
        const gitConfigPath = join(ghPath, '.git', 'config');
        const gitConfigInodeBefore = lstatSync(gitConfigPath).ino;
        execFileSync('git', ['config', '--local', 'user.name', 'Fixture Author'], { cwd: ghPath, stdio: 'pipe' });
        const gitConfigInodeAfter = lstatSync(gitConfigPath).ino;
        expect(gitConfigInodeAfter).not.toBe(gitConfigInodeBefore);
        const gitConfigContentsAfter = readFileSync(gitConfigPath, 'utf8');
        expect(gitConfigContentsAfter).toContain('Fixture Author');
        coordinatorLive = false;
        githubOffline = true;
        const freshGhStore = new ProjectBootstrapStore(exitedAfterSubmit.dir, () => Date.now());
        expect(await freshGhStore.resolve(ghPorts, ghExec, String(offer.id), 'retry')).toMatchObject({
            success: true, result: 'complete', coordinatorSessionId: 'exited-coord', taskQueued: false,
        });
        expect(githubChecks).toBe(1);
        expect(launchCount).toBe(1);
        expect(sendCount).toBe(1);
        expect(readFileSync(join(ghPath, 'app.mjs'), 'utf8')).toContain('Help flag implemented');
        expect(readFileSync(gitConfigPath, 'utf8')).toBe(gitConfigContentsAfter);
        expect(lstatSync(gitConfigPath).ino).toBe(gitConfigInodeAfter);
        expect(listMeshes()).toHaveLength(0);
    } finally {
        exitedAfterSubmit.close();
    }

    // Case 4c (BOOT-02B-RESUME): Lost reply with changed repo-local git config AND checkpointed coordinator still visible
    // alongside a higher-ranked idle managed coordinator still reconciles directly from the exact durable receipt (0 extra sends/launches).
    const busyWithHigherRanked = projectBootstrapFixture();
    try {
        const { bootstrapProjectPorts } = await import('../../src/commands/high-family/assistant.js');
        const { OutgoingReceiptStore } = await import('../../src/sessions/outgoing-receipt-store.js');
        const { normalizeInputEnvelope } = await import('../../src/providers/contracts.js');
        const store4c = new ProjectBootstrapStore(busyWithHigherRanked.dir, () => Date.now());
        const path4c = join(busyWithHigherRanked.dir, 'gh-competing-coord-app');
        const meshes4c: Array<{ id: string; name: string; repoIdentity: string; nodes: Array<{ id: string; workspace: string; daemonId?: string; policy: Record<string, unknown> }> }> = [];
        let launchCount = 0;
        let sendCount = 0;
        let openThreadCalls = 0;
        let competingVisible = false;
        const ports4c = {
            selfDaemonId: () => busyWithHigherRanked.daemonId,
            listMeshes: () => meshes4c,
            coordinators: () => competingVisible
                ? [
                    // Checkpointed coordinator is busy (lower rank), while another managed coordinator is idle (higher rank).
                    { sessionId: 'busy-checkpoint-coord', idle: false, modalParked: false, managedByAssistant: true, workspace: path4c, bootstrapRequestId: String(offer4c.id), bootstrapDirectoryKey: `${lstatSync(path4c).dev}:${lstatSync(path4c).ino}`, bootstrapNodeId: 'node-4c' },
                    { sessionId: 'higher-ranked-idle-coord', idle: true, modalParked: false, managedByAssistant: true, workspace: path4c },
                ]
                : (launchCount > 0
                    ? [{ sessionId: 'busy-checkpoint-coord', idle: true, modalParked: false, managedByAssistant: true, workspace: path4c, bootstrapRequestId: String(offer4c.id), bootstrapDirectoryKey: `${lstatSync(path4c).dev}:${lstatSync(path4c).ino}`, bootstrapNodeId: 'node-4c' }]
                    : []),
            relay: { openThread: () => { openThreadCalls += 1; } },
            execute: async (cmd: string, args: Record<string, unknown>) => {
                if (cmd === 'create_mesh') {
                    const mesh = { id: String(args.bootstrapId), name: String(args.name), repoIdentity: String(args.repoIdentity), nodes: [] as any[] };
                    meshes4c.push(mesh);
                    return { success: true, mesh };
                }
                if (cmd === 'add_mesh_node') {
                    meshes4c[0].nodes.push({ id: 'node-4c', workspace: String(args.workspace), daemonId: busyWithHigherRanked.daemonId, policy: {} });
                    return { success: true };
                }
                if (cmd === 'set_conversation_prefs') return { success: true };
                if (cmd === 'launch_mesh_coordinator') {
                    launchCount += 1;
                    return {
                        success: true,
                        sessionId: 'busy-checkpoint-coord',
                        workspace: path4c,
                        directoryKey: String(args.expectedDirectoryKey),
                        bootstrapRequestId: String(args.bootstrapRequestId),
                    };
                }
                if (cmd === 'send_chat') {
                    sendCount += 1;
                    const receiptStore = new OutgoingReceiptStore(join(busyWithHigherRanked.dir, 'outgoing-receipts'));
                    const { receipt } = receiptStore.accept(String(args.messageId), String(args.targetSessionId), normalizeInputEnvelope({ text: String(args.text) }));
                    receiptStore.advance(receipt, 'submitted');
                    return { success: true, messageId: args.messageId, receiptUnverified: true };
                }
                throw new Error(`Unexpected command: ${cmd}`);
            },
        } as unknown as AssistantProjectPorts;
        const exec4c: BootstrapExecution = {
            ...bootstrapProjectPorts(ports4c),
            github: async () => {},
        };
        const offer4c = store4c.propose(ports4c, 'assistant-4c', {
            action: 'propose', requestId: 'req-competing-coord-1', startRequested: true, name: 'gh-competing-coord-app',
            path: path4c, goal: 'Implement CLI help.', stack: 'node-cli',
            git: 'local', gitConsent: true,
        });
        expect(await store4c.resolve(ports4c, exec4c, String(offer4c.id), 'apply')).toMatchObject({
            success: false, code: 'project_task_unconfirmed', step: 'coordinator',
        });
        expect(launchCount).toBe(1);
        expect(sendCount).toBe(1);
        const cfgPath = join(path4c, '.git', 'config');
        const inodeBefore = lstatSync(cfgPath).ino;
        execFileSync('git', ['config', '--local', 'user.name', 'Competing Coord Author'], { cwd: path4c, stdio: 'pipe' });
        const inodeAfter = lstatSync(cfgPath).ino;
        expect(inodeAfter).not.toBe(inodeBefore);
        const cfgAfter = readFileSync(cfgPath, 'utf8');
        competingVisible = true;
        const fresh4c = new ProjectBootstrapStore(busyWithHigherRanked.dir, () => Date.now());
        expect(await fresh4c.resolve(ports4c, exec4c, String(offer4c.id), 'retry')).toMatchObject({
            success: true, result: 'complete', coordinatorSessionId: 'busy-checkpoint-coord', taskQueued: false,
        });
        expect(launchCount).toBe(1);
        expect(sendCount).toBe(1);
        expect(openThreadCalls).toBe(1);
        expect(readFileSync(cfgPath, 'utf8')).toBe(cfgAfter);
        expect(lstatSync(cfgPath).ino).toBe(inodeAfter);
    } finally {
        busyWithHigherRanked.close();
    }

    // Negative check for BOOT-02B-RESUME: a repo-local git config inode replacement BEFORE durable delivery still fails closed.
    const gitConfigBeforeSubmit = projectBootstrapFixture();
    try {
        const pending = await gitConfigBeforeSubmit.tool('propose', true, { git: 'local', gitConsent: true });
        gitConfigBeforeSubmit.failNextCliLaunch();
        expect(await gitConfigBeforeSubmit.owner({ id: pending.id, decision: 'apply' })).toMatchObject({
            success: false, step: 'coordinator',
        });
        const configPath = join(gitConfigBeforeSubmit.workspace, '.git', 'config');
        const beforeInode = lstatSync(configPath).ino;
        execFileSync('git', ['config', '--local', 'user.name', 'Pre-Handoff Tamper'], { cwd: gitConfigBeforeSubmit.workspace, stdio: 'pipe' });
        expect(lstatSync(configPath).ino).not.toBe(beforeInode);
        gitConfigBeforeSubmit.restartRouter();
        expect(await gitConfigBeforeSubmit.owner({ id: pending.id, decision: 'retry' })).toMatchObject({
            success: false, code: 'project_git_changed', step: 'git',
        });
        expect(gitConfigBeforeSubmit.evidence()).toMatchObject({ launches: 0, messages: 0 });
    } finally {
        gitConfigBeforeSubmit.close();
    }
});

it('revalidates live mesh node and physical directory after async detectCLI preparation in production launchCli (BOOT-04)', { timeout: 20_000 }, async () => {
    const { chmodSync, writeFileSync: writeFile } = await import('node:fs');
    const { DaemonCliManager } = await import('../../src/commands/cli-manager.js');
    const { DaemonCommandRouter } = await import('../../src/commands/router.js');
    const { addNode, listMeshes, removeNode } = await import('../../src/config/mesh-config.js');
    const { createAssistantServices, setAssistantServicesForTests } = await import('../../src/assistant/assistant-services.js');
    const { AssistantRegistry, setAssistantRegistryForTests } = await import('../../src/assistant/assistant-registry.js');
    const { mintMcpSessionCredential, revokeMcpSessionCredential } = await import('../../src/commands/mcp-command-ingress.js');
    const { MeshRuntimeStore } = await import('../../src/mesh/mesh-runtime-store.js');

    for (const mode of ['remove_node', 'replace_dir'] as const) {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `project-bootstrap-spawn-${mode}-`)));
        const workspace = join(dir, 'spawn-app');
        const previous = process.env.ADHDEV_CONFIG_DIR;
        const previousMcp = process.env.ADHDEV_MCP_SERVER_PATH;
        process.env.ADHDEV_CONFIG_DIR = dir;
        process.env.ADHDEV_MCP_SERVER_PATH = join(dir, 'fixture-mcp.js');
        writeFile(process.env.ADHDEV_MCP_SERVER_PATH, '#!/usr/bin/env node\n');
        const fakeBin = join(dir, 'fake-cli.sh');
        writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(fakeBin, 0o755);
        writeFile(join(dir, 'launch-defaults.json'), JSON.stringify({
            version: 1, revision: 1, history: [],
            coordinator: { provider: 'claude-cli', revision: 1, setBy: 'owner', setAt: 1 },
        }));
        const provider: any = {
            type: 'claude-cli',
            name: 'Fixture CLI',
            displayName: 'Fixture CLI',
            category: 'cli',
            spawn: { command: fakeBin },
            detect: { versionCommand: `${fakeBin} --version` },
            meshCoordinator: {
                supported: true,
                mcpConfig: { mode: 'auto_import', format: 'claude_mcp_json', path: '.mcp.json', serverName: 'adhdev-mesh' },
                systemPromptInjection: { mode: 'cli_arg', flag: '--append-system-prompt' },
            },
        };
        let mutatedDuringDetect = false;
        const providerLoader: any = {
            resolveAlias: (name: string) => name,
            resolve: () => provider,
            getMeta: () => provider,
            getByAlias: () => provider,
            getSettings: () => ({}),
            isMachineProviderEnabled: () => true,
            getSpawnCommand: () => fakeBin,
            getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            getCliDetectionList: () => {
                if (!mutatedDuringDetect) {
                    const mesh = listMeshes()[0];
                    const node = mesh?.nodes?.[0];
                    if (mesh && node) {
                        mutatedDuringDetect = true;
                        if (mode === 'remove_node') {
                            removeNode(mesh.id, node.id);
                            addNode(mesh.id, { workspace: dir, repoRoot: dir, daemonId: 'daemon_fixture' });
                        } else {
                            const moved = join(dir, 'moved-aside');
                            renameSync(workspace, moved);
                            mkdirSync(workspace, { recursive: true });
                        }
                    }
                }
                return [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: fakeBin, versionCommand: `${fakeBin} --version`, category: 'cli' }];
            },
            getByCategory: (cat: string) => (cat === 'cli' ? [provider] : []),
        };
        const services = createAssistantServices({ configDir: dir });
        const registry = new AssistantRegistry({ configDir: dir });
        setAssistantServicesForTests(services);
        setAssistantRegistryForTests(registry);
        const sessionId = `assistant-spawn-${mode}`;
        registry.bindSession({ sessionId, cliType: 'fixture', workspace: dir });
        services.inputLog.append(sessionId, 'human');
        const credential = mintMcpSessionCredential({ sessionId, isCoordinator: false });
        const instanceManager: any = {
            listInstanceIds: () => [],
            collectAllStates: () => [],
            getByCategory: () => [],
            getInstance: () => undefined,
        };
        const cliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => instanceManager,
        }, providerLoader);
        const registerSpy = vi.spyOn(cliManager, 'registerCliInstance');
        const adapterSpy = vi.spyOn(cliManager, 'createAdapter');
        const router = new DaemonCommandRouter({
            commandHandler: { handleSpec: async () => ({ success: true }) },
            cdpManagers: new Map(),
            cliManager,
            providerLoader,
            instanceManager,
            detectedIdes: { value: [] },
            sessionRegistry: { get: () => undefined },
            sessionHostControl: { listSessions: async () => [] },
            statusInstanceId: 'daemon_fixture',
            bus: { emit: () => {}, on: () => {} },
        } as any);
        router.attachComponents({ ...router.deps, router } as any);
        try {
            const pending = await router.execute('assistant_project_bootstrap', {
                action: 'propose', requestId: `spawn-boundary-${mode}`, assistantSessionId: sessionId,
                startRequested: true, name: 'spawn-app', path: workspace, goal: 'Build app.', stack: 'static-web',
                mcpSessionCredential: credential,
            }, 'ipc');
            expect(pending).toMatchObject({ result: 'awaiting_approval' });
            const res = await router.execute('assistant_staged_resolve', { id: pending.id, decision: 'apply' }, 'p2p', {
                ownerVerified: true, peerId: 'owner-peer',
            });
            expect(mutatedDuringDetect).toBe(true);
            expect(res).toMatchObject({
                success: false,
                code: mode === 'remove_node' ? 'project_coordinator_changed' : 'project_path_exists',
                step: 'coordinator',
            });
            expect(registerSpy).not.toHaveBeenCalled();
            expect(adapterSpy).not.toHaveBeenCalled();
        } finally {
            revokeMcpSessionCredential(sessionId);
            setAssistantServicesForTests(null);
            setAssistantRegistryForTests(null);
            MeshRuntimeStore.resetForTests();
            if (previousMcp === undefined) delete process.env.ADHDEV_MCP_SERVER_PATH;
            else process.env.ADHDEV_MCP_SERVER_PATH = previousMcp;
            if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = previous;
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

it('fences hosted session-host create_session and native NodePty spawn when node or workspace changes during host transport preparation (BOOT-04)', { timeout: 20_000 }, async () => {
    const net = await import('node:net');
    const { chmodSync, writeFileSync: writeFile } = await import('node:fs');
    const { DaemonCliManager } = await import('../../src/commands/cli-manager.js');
    const { DaemonCommandRouter } = await import('../../src/commands/router.js');
    const { ProviderInstanceManager } = await import('../../src/providers/provider-instance-manager.js');
    const { SessionHostPtyTransportFactory } = await import('../../src/cli-adapters/session-host-transport.js');
    const { NodePtyTransportFactory } = await import('../../src/cli-adapters/pty-transport.js');
    const { addNode, listMeshes, removeNode } = await import('../../src/config/mesh-config.js');
    const { createAssistantServices, setAssistantServicesForTests } = await import('../../src/assistant/assistant-services.js');
    const { AssistantRegistry, setAssistantRegistryForTests } = await import('../../src/assistant/assistant-registry.js');
    const { mintMcpSessionCredential, revokeMcpSessionCredential } = await import('../../src/commands/mcp-command-ingress.js');
    const { MeshRuntimeStore } = await import('../../src/mesh/mesh-runtime-store.js');
    const { withMinimalSpec } = await import('../helpers/minimal-spec.js');

    for (const mode of ['remove_node', 'replace_dir'] as const) {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `pb-host-fence-${mode}-`)));
        const workspace = join(dir, 'hosted-app');
        const sockPath = join(dir, 'host.sock');
        const previous = process.env.ADHDEV_CONFIG_DIR;
        const previousMcp = process.env.ADHDEV_MCP_SERVER_PATH;
        process.env.ADHDEV_CONFIG_DIR = dir;
        process.env.ADHDEV_MCP_SERVER_PATH = join(dir, 'fixture-mcp.js');
        writeFile(process.env.ADHDEV_MCP_SERVER_PATH, '#!/usr/bin/env node\n');
        const fakeBin = join(dir, 'fake-cli.sh');
        writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(fakeBin, 0o755);
        writeFile(join(dir, 'launch-defaults.json'), JSON.stringify({
            version: 1, revision: 1, history: [],
            coordinator: { provider: 'claude-cli', revision: 1, setBy: 'owner', setAt: 1 },
        }));
        const provider: any = withMinimalSpec({
            type: 'claude-cli',
            name: 'Fixture CLI',
            displayName: 'Fixture CLI',
            category: 'cli',
            spawn: { command: fakeBin },
            detect: { versionCommand: `${fakeBin} --version` },
            meshCoordinator: {
                supported: true,
                mcpConfig: { mode: 'auto_import', format: 'claude_mcp_json', path: '.mcp.json', serverName: 'adhdev-mesh' },
                systemPromptInjection: { mode: 'cli_arg', flag: '--append-system-prompt' },
            },
        });
        const receivedRequests: Array<{ type?: string }> = [];
        const server = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    try {
                        const parsed = JSON.parse(line) as { request?: { type?: string } };
                        if (parsed.request) receivedRequests.push(parsed.request);
                    } catch { /* ignore */ }
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(sockPath, resolve));
        let mutatedDuringHostPrep = false;
        const providerLoader: any = {
            resolveAlias: (name: string) => name,
            resolve: () => provider,
            getMeta: () => provider,
            getByAlias: () => provider,
            getSettings: () => ({}),
            isMachineProviderEnabled: () => true,
            getSpawnCommand: () => fakeBin,
            getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            getCliDetectionList: () => [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: fakeBin, versionCommand: `${fakeBin} --version`, category: 'cli' }],
            getByCategory: (cat: string) => (cat === 'cli' ? [provider] : []),
        };
        const services = createAssistantServices({ configDir: dir });
        const registry = new AssistantRegistry({ configDir: dir });
        setAssistantServicesForTests(services);
        setAssistantRegistryForTests(registry);
        const sessionId = `assistant-host-fence-${mode}`;
        registry.bindSession({ sessionId, cliType: 'fixture', workspace: dir });
        services.inputLog.append(sessionId, 'human');
        const credential = mintMcpSessionCredential({ sessionId, isCoordinator: false });
        const instanceManager = new ProviderInstanceManager();
        const cliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => instanceManager,
            createPtyTransportFactory: (params) => new SessionHostPtyTransportFactory({
                endpoint: { kind: 'unix', path: sockPath },
                ensureReady: async () => {
                    await new Promise(resolve => setTimeout(resolve, 15));
                    if (!mutatedDuringHostPrep) {
                        const mesh = listMeshes()[0];
                        const node = mesh?.nodes?.[0];
                        if (mesh && node) {
                            mutatedDuringHostPrep = true;
                            if (mode === 'remove_node') {
                                removeNode(mesh.id, node.id);
                                addNode(mesh.id, { workspace: dir, repoRoot: dir, daemonId: 'daemon_fixture' });
                            } else {
                                const moved = join(dir, 'moved-host-aside');
                                renameSync(workspace, moved);
                                mkdirSync(workspace, { recursive: true });
                            }
                        }
                    }
                },
                clientId: 'daemon_fixture',
                runtimeId: params.runtimeId,
                providerType: params.providerType,
                workspace: params.workspace,
                attachExisting: params.attachExisting,
                meta: params.initialMeta,
                beforeCreate: params.beforeCreate,
                expectedWorkspaceIdentity: params.expectedWorkspaceIdentity,
            }),
        }, providerLoader);
        const router = new DaemonCommandRouter({
            commandHandler: { handleSpec: async () => ({ success: true }) },
            cdpManagers: new Map(),
            cliManager,
            providerLoader,
            instanceManager,
            detectedIdes: { value: [] },
            sessionRegistry: { get: () => undefined },
            sessionHostControl: { listSessions: async () => [] },
            statusInstanceId: 'daemon_fixture',
            bus: { emit: () => {}, on: () => {} },
        } as any);
        router.attachComponents({ ...router.deps, router } as any);
        try {
            const pending = await router.execute('assistant_project_bootstrap', {
                action: 'propose', requestId: `host-fence-${mode}`, assistantSessionId: sessionId,
                startRequested: true, name: 'hosted-app', path: workspace, goal: 'Build hosted app.', stack: 'static-web',
                mcpSessionCredential: credential,
            }, 'ipc');
            expect(pending).toMatchObject({ result: 'awaiting_approval' });
            const res = await router.execute('assistant_staged_resolve', { id: pending.id, decision: 'apply' }, 'p2p', {
                ownerVerified: true, peerId: 'owner-peer',
            });
            expect(mutatedDuringHostPrep).toBe(true);
            expect(res).toMatchObject({
                success: false,
                code: mode === 'remove_node' ? 'project_coordinator_changed' : 'project_path_exists',
                step: 'coordinator',
            });
            expect(receivedRequests.filter(r => r.type === 'create_session' || r.type === 'create_session_if_workspace_identity' || r.type === 'create_session_if_bootstrap_valid')).toHaveLength(0);
            expect(instanceManager.listInstanceIds()).toHaveLength(0);
            expect(cliManager.adapters.size).toBe(0);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            revokeMcpSessionCredential(sessionId);
            setAssistantServicesForTests(null);
            setAssistantRegistryForTests(null);
            MeshRuntimeStore.resetForTests();
            if (previousMcp === undefined) delete process.env.ADHDEV_MCP_SERVER_PATH;
            else process.env.ADHDEV_MCP_SERVER_PATH = previousMcp;
            if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = previous;
            rmSync(dir, { recursive: true, force: true });
        }
    }

    // Retained legacy session host that supports only workspace-only create_session_if_workspace_identity
    // (e.g. round-6 host without create_session_if_bootstrap_valid) must fail closed without falling back
    // to create_session_if_workspace_identity or create_session and with zero spawns.
    {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pb-older-host-')));
        const workspace = join(dir, 'older-host-app');
        const sockPath = join(dir, 'older-host.sock');
        const previous = process.env.ADHDEV_CONFIG_DIR;
        const previousMcp = process.env.ADHDEV_MCP_SERVER_PATH;
        process.env.ADHDEV_CONFIG_DIR = dir;
        process.env.ADHDEV_MCP_SERVER_PATH = join(dir, 'fixture-mcp.js');
        writeFile(process.env.ADHDEV_MCP_SERVER_PATH, '#!/usr/bin/env node\n');
        const fakeBin = join(dir, 'fake-cli.sh');
        writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(fakeBin, 0o755);
        writeFile(join(dir, 'launch-defaults.json'), JSON.stringify({
            version: 1, revision: 1, history: [],
            coordinator: { provider: 'claude-cli', revision: 1, setBy: 'owner', setAt: 1 },
        }));
        const provider: any = withMinimalSpec({
            type: 'claude-cli',
            name: 'Fixture CLI',
            displayName: 'Fixture CLI',
            category: 'cli',
            spawn: { command: fakeBin },
            detect: { versionCommand: `${fakeBin} --version` },
            meshCoordinator: {
                supported: true,
                mcpConfig: { mode: 'auto_import', format: 'claude_mcp_json', path: '.mcp.json', serverName: 'adhdev-mesh' },
                systemPromptInjection: { mode: 'cli_arg', flag: '--append-system-prompt' },
            },
        });
        const receivedTypes: string[] = [];
        let legacyHostSpawns = 0;
        const server = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string; payload?: Record<string, any> } };
                    const reqType = parsed.request?.type || '';
                    receivedTypes.push(reqType);
                    if (reqType === 'get_host_diagnostics') {
                        socket.write(`${JSON.stringify({
                            kind: 'response',
                            requestId: parsed.requestId,
                            response: {
                                success: true,
                                result: {
                                    supportedRequestTypes: ['delete_session', 'create_session', 'create_session_if_workspace_identity', 'resume_session'],
                                },
                            },
                        })}\n`);
                        continue;
                    }
                    // Simulate a retained workspace-only host that WOULD accept create_session_if_workspace_identity or create_session.
                    if (reqType === 'create_session' || reqType === 'create_session_if_workspace_identity') {
                        legacyHostSpawns += 1;
                        socket.write(`${JSON.stringify({
                            kind: 'response',
                            requestId: parsed.requestId,
                            response: { success: true, result: { sessionId: parsed.request?.payload?.sessionId, lifecycle: 'running', osPid: 9999 } },
                        })}\n`);
                        continue;
                    }
                    socket.write(`${JSON.stringify({
                        kind: 'response',
                        requestId: parsed.requestId,
                        response: { success: false, error: `Unsupported session host request: ${reqType}` },
                    })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(sockPath, resolve));
        const providerLoader: any = {
            resolveAlias: (name: string) => name,
            resolve: () => provider,
            getMeta: () => provider,
            getByAlias: () => provider,
            getSettings: () => ({}),
            isMachineProviderEnabled: () => true,
            getSpawnCommand: () => fakeBin,
            getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            getCliDetectionList: () => [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: fakeBin, versionCommand: `${fakeBin} --version`, category: 'cli' }],
            getByCategory: (cat: string) => (cat === 'cli' ? [provider] : []),
        };
        const services = createAssistantServices({ configDir: dir });
        const registry = new AssistantRegistry({ configDir: dir });
        setAssistantServicesForTests(services);
        setAssistantRegistryForTests(registry);
        const sessionId = 'assistant-older-host';
        registry.bindSession({ sessionId, cliType: 'fixture', workspace: dir });
        services.inputLog.append(sessionId, 'human');
        const credential = mintMcpSessionCredential({ sessionId, isCoordinator: false });
        const instanceManager = new ProviderInstanceManager();
        const cliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => instanceManager,
            createPtyTransportFactory: (params) => new SessionHostPtyTransportFactory({
                endpoint: { kind: 'unix', path: sockPath },
                ensureReady: async () => {},
                clientId: 'daemon_fixture',
                runtimeId: params.runtimeId,
                providerType: params.providerType,
                workspace: params.workspace,
                attachExisting: params.attachExisting,
                meta: params.initialMeta,
                beforeCreate: params.beforeCreate,
                expectedWorkspaceIdentity: params.expectedWorkspaceIdentity,
            }),
        }, providerLoader);
        const router = new DaemonCommandRouter({
            commandHandler: { handleSpec: async () => ({ success: true }) },
            cdpManagers: new Map(),
            cliManager,
            providerLoader,
            instanceManager,
            detectedIdes: { value: [] },
            sessionRegistry: { get: () => undefined },
            sessionHostControl: { listSessions: async () => [] },
            statusInstanceId: 'daemon_fixture',
            bus: { emit: () => {}, on: () => {} },
        } as any);
        router.attachComponents({ ...router.deps, router } as any);
        try {
            const pending = await router.execute('assistant_project_bootstrap', {
                action: 'propose', requestId: 'older-host-pin-1', assistantSessionId: sessionId,
                startRequested: true, name: 'older-host-app', path: workspace, goal: 'Build app.', stack: 'static-web',
                mcpSessionCredential: credential,
            }, 'ipc');
            expect(pending).toMatchObject({ result: 'awaiting_approval' });
            const res = await router.execute('assistant_staged_resolve', { id: pending.id, decision: 'apply' }, 'p2p', {
                ownerVerified: true, peerId: 'owner-peer',
            });
            expect(res).toMatchObject({ success: false, code: 'project_target_changed', step: 'coordinator' });
            expect(receivedTypes).toContain('create_session_if_bootstrap_valid');
            expect(receivedTypes).not.toContain('create_session_if_workspace_identity');
            expect(receivedTypes).not.toContain('create_session');
            expect(legacyHostSpawns).toBe(0);
            expect(instanceManager.listInstanceIds()).toHaveLength(0);
            expect(cliManager.adapters.size).toBe(0);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            revokeMcpSessionCredential(sessionId);
            setAssistantServicesForTests(null);
            setAssistantRegistryForTests(null);
            MeshRuntimeStore.resetForTests();
            if (previousMcp === undefined) delete process.env.ADHDEV_MCP_SERVER_PATH;
            else process.env.ADHDEV_MCP_SERVER_PATH = previousMcp;
            if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = previous;
            rmSync(dir, { recursive: true, force: true });
        }
    }

    // Native NodePtyTransportFactory fallback must refuse a replaced workspace instead of falling back to homedir.
    const nativeDir = realpathSync(mkdtempSync(join(tmpdir(), 'pb-node-pty-fence-')));
    const nativeWorkspace = join(nativeDir, 'native-app');
    mkdirSync(nativeWorkspace, { mode: 0o700 });
    const origStat = lstatSync(nativeWorkspace);
    const origKey = `${origStat.dev}:${origStat.ino}`;
    renameSync(nativeWorkspace, join(nativeDir, 'native-app-moved'));
    mkdirSync(nativeWorkspace, { mode: 0o700 });
    try {
        const factory = new NodePtyTransportFactory({ expectedWorkspaceIdentity: origKey });
        expect(() => factory.spawn('/bin/sh', ['-c', 'echo nope'], {
            cwd: nativeWorkspace, env: {}, cols: 80, rows: 24,
        })).toThrow(/original project folder was replaced/i);
    } finally {
        rmSync(nativeDir, { recursive: true, force: true });
    }
});

it('revalidates approved mesh and node binding before hosted restart and resume even when the directory is intact (BOOT-04-REPLAY)', { timeout: 20_000 }, async () => {
    const net = await import('node:net');
    const { chmodSync, writeFileSync: writeFile } = await import('node:fs');
    const { DaemonCliManager } = await import('../../src/commands/cli-manager.js');
    const { ProviderInstanceManager } = await import('../../src/providers/provider-instance-manager.js');
    const { restartHostedSession, sessionHostHandlers, toHostedCliRuntimeDescriptor } = await import('../../src/commands/low-family/session-host.js');
    const { SessionHostPtyTransportFactory } = await import('../../src/cli-adapters/session-host-transport.js');
    const { addNode, createMesh, removeNode } = await import('../../src/config/mesh-config.js');
    const { getCoordinatorForSession, loadMeshCoordinatorRegistry, registerMeshCoordinator, unregisterMeshCoordinator } = await import('../../src/mesh/coordinator-registry.js');
    const { buildSessionLaunchRecord } = await import('../../src/sessions/launch-record.js');
    const { withMinimalSpec } = await import('../helpers/minimal-spec.js');

    for (const mode of ['remove_node', 'rebind_node', 'rebind_daemon'] as const) {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `pb-replay-${mode}-`)));
        const workspace = join(dir, 'replay-app');
        const otherWorkspace = join(dir, 'other-app');
        const sockPath = join(dir, 'replay-host.sock');
        mkdirSync(workspace, { mode: 0o700 });
        mkdirSync(otherWorkspace, { mode: 0o700 });
        const wsStat = lstatSync(workspace);
        const dirKey = `${wsStat.dev}:${wsStat.ino}`;
        const previous = process.env.ADHDEV_CONFIG_DIR;
        process.env.ADHDEV_CONFIG_DIR = dir;
        loadMeshCoordinatorRegistry();

        const fakeBin = join(dir, 'fake-cli.sh');
        writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(fakeBin, 0o755);
        const provider: any = withMinimalSpec({
            type: 'claude-cli',
            name: 'Fixture CLI',
            displayName: 'Fixture CLI',
            category: 'cli',
            spawn: { command: fakeBin },
            detect: { versionCommand: `${fakeBin} --version` },
            meshCoordinator: {
                supported: true,
                mcpConfig: { mode: 'auto_import', format: 'claude_mcp_json', path: '.mcp.json', serverName: 'adhdev-mesh' },
                systemPromptInjection: { mode: 'cli_arg', flag: '--append-system-prompt' },
            },
        });
        const providerLoader: any = {
            resolveAlias: (name: string) => name,
            resolve: () => provider,
            getMeta: () => provider,
            getByAlias: () => provider,
            getSettings: () => ({}),
            isMachineProviderEnabled: () => true,
            getSpawnCommand: () => fakeBin,
            getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            getCliDetectionList: () => [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: fakeBin, versionCommand: `${fakeBin} --version`, category: 'cli' }],
            getByCategory: (cat: string) => (cat === 'cli' ? [provider] : []),
        };

        const planId = `new-${'b'.repeat(64)}`;
        const meshId = `mesh_${'b'.repeat(32)}`;
        const sessionId = '99999999-1111-4222-8333-444444444444';
        const daemonId = 'daemon_replay';
        const owner = { namespace: `replay-ns-${mode}`, managedBy: 'adhdev-daemon', clientId: 'client-replay' };
        const mesh = createMesh({
            id: meshId,
            name: 'replay-app',
            repoIdentity: `local:${mode}`,
            hostDaemonId: daemonId,
            defaultBranch: 'main',
        });
        const node = addNode(mesh.id, { workspace, repoRoot: workspace, daemonId });

        // Persist the approved bootstrap journal record and trusted session-host runtime record on disk.
        const journalDir = join(dir, 'assistant', 'project-bootstrap');
        mkdirSync(journalDir, { recursive: true, mode: 0o700 });
        writeFile(join(journalDir, `${planId}.json`), JSON.stringify({
            id: planId,
            plan: { name: 'replay-app', path: workspace, machine: 'fixture', daemonId, goal: 'Build app.', stack: 'static-web', git: { mode: 'none' } },
            createdAt: Date.now(),
            expiresAt: Date.now() + 3_600_000,
            state: 'complete',
            parent: `${lstatSync(dir).dev}:${lstatSync(dir).ino}`,
            directory: dirKey,
            meshId: mesh.id,
            coordinatorNodeId: node.id,
            coordinatorSessionId: sessionId,
        }));

        const launchRecord = buildSessionLaunchRecord({
            sessionId,
            providerType: 'claude-cli',
            workspace,
            launchedAt: Date.now() - 5_000,
            launchedBy: 'mesh',
            roleLaunch: {
                role: 'coordinator',
                documentRevision: 1,
                selection: { provider: 'claude-cli' },
                applied: {
                    provider: { value: 'claude-cli', source: 'user' },
                    model: { value: null, source: 'provider_default' },
                    thinkingLevel: { value: null, source: 'provider_default' },
                },
            },
            model: {},
            thinkingLevel: {},
        });
        const hostRecord: any = {
            sessionId,
            runtimeKey: sessionId,
            category: 'cli',
            providerType: 'claude-cli',
            workspace,
            expectedWorkspaceIdentity: dirKey,
            lifecycle: 'interrupted',
            recoveryState: 'restart_required',
            startedAt: Date.now() - 5_000,
            lastActivityAt: Date.now(),
            meta: {
                managedBy: owner.managedBy,
                meshCoordinatorFor: mesh.id,
                managedByAssistant: true,
                bootstrapRequestId: planId,
                bootstrapDirectoryKey: dirKey,
                bootstrapNodeId: node.id,
                launchRecord,
            },
        };
        const runtimeDir = join(dir, 'session-host', owner.namespace, 'runtimes');
        mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
        writeFile(join(runtimeDir, `${sessionId}.json`), JSON.stringify({ record: hostRecord }));

        const mutateBinding = () => {
            if (mode === 'remove_node') {
                removeNode(mesh.id, node.id);
            } else {
                const meshesPath = join(dir, 'meshes.json');
                const parsed = JSON.parse(readFileSync(meshesPath, 'utf8'));
                const targetMesh = parsed.meshes.find((m: any) => m.id === mesh.id);
                if (mode === 'rebind_node') {
                    targetMesh.nodes[0].workspace = otherWorkspace;
                    targetMesh.nodes[0].repoRoot = otherWorkspace;
                } else {
                    targetMesh.meshHost = { role: 'member', hostDaemonId: 'daemon_other' };
                    targetMesh.nodes[0].daemonId = 'daemon_other';
                }
                writeFile(meshesPath, JSON.stringify(parsed, null, 2));
            }
        };

        const receivedSocketTypes: string[] = [];
        let mutatedOnSocket = false;
        const server = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string } };
                    const reqType = parsed.request?.type || '';
                    receivedSocketTypes.push(reqType);
                    if (reqType === 'get_session') {
                        if (!mutatedOnSocket) {
                            mutatedOnSocket = true;
                            mutateBinding();
                        }
                        socket.write(`${JSON.stringify({
                            kind: 'response',
                            requestId: parsed.requestId,
                            response: { success: true, result: hostRecord },
                        })}\n`);
                        continue;
                    }
                    socket.write(`${JSON.stringify({
                        kind: 'response',
                        requestId: parsed.requestId,
                        response: { success: true, result: hostRecord },
                    })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(sockPath, resolve));

        try {
            // 1. restoreHostedSessions (attachExisting on interrupted session): mutate node during async get_session while directory stays intact.
            const instanceManager = new ProviderInstanceManager();
            const cliManager = new DaemonCliManager({
                getP2p: () => null,
                getInstanceManager: () => instanceManager,
                getHostedBindingOwner: () => owner,
                statusInstanceId: daemonId,
                hostedRuntimeManagerTag: owner.managedBy,
                createPtyTransportFactory: (params) => new SessionHostPtyTransportFactory({
                    endpoint: { kind: 'unix', path: sockPath },
                    ensureReady: async () => {},
                    clientId: owner.clientId,
                    runtimeId: params.runtimeId,
                    providerType: params.providerType,
                    workspace: params.workspace,
                    attachExisting: params.attachExisting,
                    meta: params.initialMeta,
                    beforeCreate: params.beforeCreate,
                    beforeResume: params.beforeResume,
                    expectedWorkspaceIdentity: params.expectedWorkspaceIdentity,
                }),
            }, providerLoader);
            const descriptor = toHostedCliRuntimeDescriptor(hostRecord)!;
            expect(await cliManager.restoreHostedSessions([descriptor])).toBe(0);
            expect(receivedSocketTypes).toContain('get_session');
            expect(receivedSocketTypes).not.toContain('resume_session');
            expect(instanceManager.listInstanceIds()).toHaveLength(0);
            expect(cliManager.adapters.size).toBe(0);

            // Physical directory is still completely intact (exact same dev:ino).
            expect(`${lstatSync(workspace).dev}:${lstatSync(workspace).ino}`).toBe(dirKey);

            // 2. session_host_restart_session and session_host_resume_session must both refuse with 0 spawns while directory is intact.
            let restartCalls = 0;
            let resumeCalls = 0;
            const sessionHostControl: any = {
                listSessions: async () => [hostRecord],
                restartSession: async () => {
                    restartCalls += 1;
                    return hostRecord;
                },
                resumeSession: async () => {
                    resumeCalls += 1;
                    return hostRecord;
                },
            };
            const deps: any = {
                sessionHostControl,
                providerLoader,
                instanceManager,
                cliManager,
                statusInstanceId: daemonId,
            };
            const restartRes = await restartHostedSession(deps, { sessionId });
            expect(restartRes).toMatchObject({ success: false, code: 'project_coordinator_changed' });
            expect(restartCalls).toBe(0);

            const resumeRes = await sessionHostHandlers.session_host_resume_session({ deps } as any, { sessionId });
            expect(resumeRes).toMatchObject({ success: false, code: 'project_coordinator_changed' });
            expect(resumeCalls).toBe(0);

            // 3. Control: ordinary non-bootstrap assistant coordinator (managedByAssistant: true, no bootstrap markers) still restarts/resumes normally.
            const ordinarySessionId = '88888888-1111-4222-8333-444444444444';
            const ordinaryRecord: any = {
                sessionId: ordinarySessionId,
                runtimeKey: ordinarySessionId,
                category: 'cli',
                providerType: 'claude-cli',
                workspace: otherWorkspace,
                lifecycle: 'stopped',
                startedAt: Date.now() - 5_000,
                lastActivityAt: Date.now(),
                meta: {
                    managedBy: owner.managedBy,
                    meshCoordinatorFor: mesh.id,
                    managedByAssistant: true,
                    launchRecord: { ...launchRecord, sessionId: ordinarySessionId, workspace: otherWorkspace },
                },
            };
            registerMeshCoordinator({
                hostOwner: owner,
                meshId: mesh.id,
                sessionId: ordinarySessionId,
                workspace: otherWorkspace,
                startedAt: Date.now() - 5_000,
                cliType: 'claude-cli',
            });
            let ordinaryResumeCalls = 0;
            const ordinaryDeps: any = {
                sessionHostControl: {
                    listSessions: async () => [ordinaryRecord],
                    resumeSession: async () => {
                        ordinaryResumeCalls += 1;
                        return { ...ordinaryRecord, lifecycle: 'running' };
                    },
                },
                providerLoader,
                instanceManager,
                cliManager: {
                    ...cliManager,
                    deps: cliManager.deps,
                    restoreHostedSessions: async () => 1,
                },
                statusInstanceId: daemonId,
            };
            const ordinaryRes = await sessionHostHandlers.session_host_resume_session({ deps: ordinaryDeps } as any, { sessionId: ordinarySessionId });
            expect(ordinaryRes).toMatchObject({ success: true });
            expect(ordinaryResumeCalls).toBe(1);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            unregisterMeshCoordinator(sessionId);
            unregisterMeshCoordinator('88888888-1111-4222-8333-444444444444');
            if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = previous;
            rmSync(dir, { recursive: true, force: true });
        }
    }
});

it('fences production SessionHostController replay across reconnect and old-PTY shutdown, and tolerates normal exit tombstones (BOOT-04-REPLAY, BOOT-04-REPLAY-TOMBSTONE)', { timeout: 20_000 }, async () => {
    const net = await import('node:net');
    const { chmodSync, writeFileSync: writeFile } = await import('node:fs');
    const { DaemonCliManager } = await import('../../src/commands/cli-manager.js');
    const { ProviderInstanceManager } = await import('../../src/providers/provider-instance-manager.js');
    const { SessionHostController } = await import('../../src/session-host/session-host-controller.js');
    const { restartHostedSession, sessionHostHandlers } = await import('../../src/commands/low-family/session-host.js');
    const { addNode, createMesh, removeNode } = await import('../../src/config/mesh-config.js');
    const { getCoordinatorForSession, loadMeshCoordinatorRegistry, registerMeshCoordinator, unregisterMeshCoordinator } = await import('../../src/mesh/coordinator-registry.js');
    const { buildSessionLaunchRecord } = await import('../../src/sessions/launch-record.js');
    const { resolveTrustedBootstrapReplayTarget } = await import('../../src/assistant/bootstrap-launch-target.js');
    const { withMinimalSpec } = await import('../helpers/minimal-spec.js');

    const setupScenario = (tag: string, initialLifecycle: 'running' | 'stopped' = 'running') => {
        const dir = realpathSync(mkdtempSync(join(tmpdir(), `pb-ctrl-${tag}-`)));
        const workspace = join(dir, 'ctrl-app');
        const sockPath = join(dir, 'ctrl-host.sock');
        mkdirSync(workspace, { mode: 0o700 });
        const wsStat = lstatSync(workspace);
        const dirKey = `${wsStat.dev}:${wsStat.ino}`;
        process.env.ADHDEV_CONFIG_DIR = dir;
        loadMeshCoordinatorRegistry();

        const fakeBin = join(dir, 'fake-cli.sh');
        writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(fakeBin, 0o755);
        const provider: any = withMinimalSpec({
            type: 'claude-cli',
            name: 'Fixture CLI',
            displayName: 'Fixture CLI',
            category: 'cli',
            spawn: { command: fakeBin },
            detect: { versionCommand: `${fakeBin} --version` },
            meshCoordinator: {
                supported: true,
                mcpConfig: { mode: 'auto_import', format: 'claude_mcp_json', path: '.mcp.json', serverName: 'adhdev-mesh' },
                systemPromptInjection: { mode: 'cli_arg', flag: '--append-system-prompt' },
            },
        });
        const providerLoader: any = {
            resolveAlias: (name: string) => name,
            resolve: () => provider,
            getMeta: () => provider,
            getByAlias: () => provider,
            getSettings: () => ({}),
            isMachineProviderEnabled: () => true,
            getSpawnCommand: () => fakeBin,
            getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            getCliDetectionList: () => [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: fakeBin, versionCommand: `${fakeBin} --version`, category: 'cli' }],
            getByCategory: (cat: string) => (cat === 'cli' ? [provider] : []),
        };

        const planId = `new-${'c'.repeat(64)}`;
        const meshId = `mesh_${'c'.repeat(32)}`;
        const sessionId = '77777777-2222-4333-8444-555555555555';
        const daemonId = 'daemon_ctrl_replay';
        const owner = { namespace: `ctrl-ns-${tag}`, endpoint: `unix:${sockPath}`, managedBy: 'adhdev-daemon', clientId: 'client-ctrl' };
        const mesh = createMesh({
            id: meshId,
            name: 'ctrl-app',
            repoIdentity: `local:${tag}`,
            hostDaemonId: daemonId,
            defaultBranch: 'main',
        });
        const node = addNode(mesh.id, { workspace, repoRoot: workspace, daemonId });

        const journalDir = join(dir, 'assistant', 'project-bootstrap');
        mkdirSync(journalDir, { recursive: true, mode: 0o700 });
        writeFile(join(journalDir, `${planId}.json`), JSON.stringify({
            id: planId,
            plan: { name: 'ctrl-app', path: workspace, machine: 'fixture', daemonId, goal: 'Build app.', stack: 'static-web', git: { mode: 'none' } },
            createdAt: Date.now(),
            expiresAt: Date.now() + 3_600_000,
            state: 'complete',
            parent: `${lstatSync(dir).dev}:${lstatSync(dir).ino}`,
            directory: dirKey,
            meshId: mesh.id,
            coordinatorNodeId: node.id,
            coordinatorSessionId: sessionId,
        }));

        const launchRecord = buildSessionLaunchRecord({
            sessionId,
            providerType: 'claude-cli',
            workspace,
            launchedAt: Date.now() - 5_000,
            launchedBy: 'mesh',
            roleLaunch: {
                role: 'coordinator',
                documentRevision: 1,
                selection: { provider: 'claude-cli' },
                applied: {
                    provider: { value: 'claude-cli', source: 'user' },
                    model: { value: null, source: 'provider_default' },
                    thinkingLevel: { value: null, source: 'provider_default' },
                },
            },
            model: {},
            thinkingLevel: {},
        });
        const hostRecord: any = {
            sessionId,
            runtimeKey: sessionId,
            category: 'cli',
            providerType: 'claude-cli',
            workspace,
            expectedWorkspaceIdentity: dirKey,
            lifecycle: initialLifecycle,
            startedAt: Date.now() - 5_000,
            lastActivityAt: Date.now(),
            meta: {
                managedBy: owner.managedBy,
                meshCoordinatorFor: mesh.id,
                managedByAssistant: true,
                bootstrapRequestId: planId,
                bootstrapDirectoryKey: dirKey,
                bootstrapNodeId: node.id,
                launchRecord,
            },
        };
        const runtimesDir = join(dir, 'session-host', owner.namespace, 'runtimes');
        const tombstonesDir = join(dir, 'session-host', owner.namespace, 'tombstones');
        mkdirSync(runtimesDir, { recursive: true, mode: 0o700 });
        mkdirSync(tombstonesDir, { recursive: true, mode: 0o700 });
        writeFile(join(runtimesDir, `${sessionId}.json`), JSON.stringify({ record: hostRecord, updatedAt: Date.now() }));
        registerMeshCoordinator({
            hostOwner: owner,
            meshId: mesh.id,
            sessionId,
            workspace,
            startedAt: hostRecord.startedAt,
            cliType: 'claude-cli',
            bootstrapRequestId: planId,
            bootstrapDirectoryKey: dirKey,
            bootstrapNodeId: node.id,
        });
        return { dir, workspace, sockPath, dirKey, planId, mesh, node, sessionId, daemonId, owner, hostRecord, runtimesDir, tombstonesDir, providerLoader };
    };

    const previous = process.env.ADHDEV_CONFIG_DIR;

    // 1. BOOT-04-REPLAY (reconnect window): binding changes during SessionHostController reconnect before resume_session is written.
    {
        const s = setupScenario('reconnect', 'stopped');
        const receivedTypes: string[] = [];
        const openSockets = new Set<import('node:net').Socket>();
        const server = net.createServer((socket) => {
            openSockets.add(socket);
            socket.on('close', () => openSockets.delete(socket));
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string } };
                    const reqType = parsed.request?.type || '';
                    receivedTypes.push(reqType);
                    if (reqType === 'list_sessions') {
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: [s.hostRecord] } })}\n`);
                        // Drop the connection right after list_sessions so the subsequent resume_session must reconnect.
                        socket.end();
                        continue;
                    }
                    socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: { ...s.hostRecord, lifecycle: 'running' } } })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(s.sockPath, resolve));
        let mutatedDuringReconnect = false;
        const controller = new SessionHostController({ kind: 'unix', path: s.sockPath }, undefined, async () => {
            if (!mutatedDuringReconnect) {
                mutatedDuringReconnect = true;
                removeNode(s.mesh.id, s.node.id);
            }
        });
        const origConnect = (controller as any).client.connect.bind((controller as any).client);
        let connectCalls = 0;
        (controller as any).client.connect = async (...connectArgs: unknown[]) => {
            connectCalls += 1;
            if (connectCalls >= 2 && !mutatedDuringReconnect) {
                mutatedDuringReconnect = true;
                // Simulate node removal during async socket reconnect while physical directory stays intact.
                await new Promise((resolve) => setTimeout(resolve, 15));
                removeNode(s.mesh.id, s.node.id);
            }
            return origConnect(...connectArgs);
        };
        const instanceManager = new ProviderInstanceManager();
        const cliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => instanceManager,
            getHostedBindingOwner: () => s.owner,
            statusInstanceId: s.daemonId,
        }, s.providerLoader);
        try {
            const deps: any = {
                sessionHostControl: controller,
                providerLoader: s.providerLoader,
                instanceManager,
                cliManager,
                statusInstanceId: s.daemonId,
            };
            const res = await sessionHostHandlers.session_host_resume_session({ deps } as any, { sessionId: s.sessionId });
            expect(res).toMatchObject({ success: false, code: 'project_coordinator_changed' });
            expect(mutatedDuringReconnect).toBe(true);
            expect(receivedTypes).toContain('list_sessions');
            expect(receivedTypes).not.toContain('resume_session');
            expect(receivedTypes).not.toContain('restart_session');
            expect(`${lstatSync(s.workspace).dev}:${lstatSync(s.workspace).ino}`).toBe(s.dirKey);
        } finally {
            await controller.stop();
            for (const sock of openSockets) sock.destroy();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            unregisterMeshCoordinator(s.sessionId);
            rmSync(s.dir, { recursive: true, force: true });
        }
    }

    // 2. BOOT-04-REPLAY (old-PTY shutdown window): binding changes while waiting for the old PTY to exit during restartHostedSession.
    {
        const s = setupScenario('shutdown-wait', 'running');
        const receivedRequests: Array<{ type: string; payload?: any }> = [];
        const server = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string; payload?: any } };
                    const reqType = parsed.request?.type || '';
                    receivedRequests.push({ type: reqType, payload: parsed.request?.payload });
                    if (reqType === 'list_sessions') {
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: [s.hostRecord] } })}\n`);
                        continue;
                    }
                    if (reqType === 'stop_session') {
                        // Simulate waiting for old PTY exit while approved mesh node is removed (directory stays intact).
                        setTimeout(() => {
                            removeNode(s.mesh.id, s.node.id);
                            s.hostRecord.lifecycle = 'stopped';
                            writeFile(join(s.runtimesDir, `${s.sessionId}.json`), JSON.stringify({ record: s.hostRecord, updatedAt: Date.now() }));
                            writeFile(join(s.tombstonesDir, `${s.sessionId}.json`), JSON.stringify({
                                sessionId: s.sessionId,
                                termination: { exitCode: 0, signal: null, reason: 'stopped', lifecycle: 'stopped', terminatedAt: Date.now(), requestedStop: 'restart' },
                                updatedAt: Date.now(),
                            }));
                            socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: s.hostRecord } })}\n`);
                        }, 30);
                        continue;
                    }
                    socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: { ...s.hostRecord, lifecycle: 'running' } } })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(s.sockPath, resolve));
        const controller = new SessionHostController({ kind: 'unix', path: s.sockPath });
        const instanceManager = new ProviderInstanceManager();
        const cliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => instanceManager,
            getHostedBindingOwner: () => s.owner,
            statusInstanceId: s.daemonId,
        }, s.providerLoader);
        try {
            const deps: any = {
                sessionHostControl: controller,
                providerLoader: s.providerLoader,
                instanceManager,
                cliManager,
                statusInstanceId: s.daemonId,
            };
            const res = await restartHostedSession(deps, { sessionId: s.sessionId });
            expect(res).toMatchObject({ success: false, code: 'project_coordinator_changed' });
            expect(receivedRequests.some(r => r.type === 'stop_session' && r.payload?.waitForExit === true && r.payload?.reason === 'restart')).toBe(true);
            expect(receivedRequests.some(r => r.type === 'resume_session')).toBe(false);
            expect(receivedRequests.some(r => r.type === 'restart_session')).toBe(false);
            expect(`${lstatSync(s.workspace).dev}:${lstatSync(s.workspace).ino}`).toBe(s.dirKey);
        } finally {
            await controller.stop();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            unregisterMeshCoordinator(s.sessionId);
            rmSync(s.dir, { recursive: true, force: true });
        }
    }

    // 3. BOOT-04-REPLAY-TOMBSTONE: valid bootstrap coordinator succeeds stop/resume and two successive restarts
    // even when a compact exit tombstone exists alongside the runtime file, while genuinely competing runtime records still fail closed.
    {
        const s = setupScenario('tombstone-ok', 'stopped');
        // Write a real compact exit tombstone beside the stopped runtime record (5s retention window).
        writeFile(join(s.tombstonesDir, `${s.sessionId}.json`), JSON.stringify({
            sessionId: s.sessionId,
            termination: { exitCode: 0, signal: null, reason: 'stopped', lifecycle: 'stopped', terminatedAt: Date.now(), requestedStop: 'stop' },
            updatedAt: Date.now(),
        }));
        let resumeCount = 0;
        let stopCount = 0;
        const server = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string } };
                    const reqType = parsed.request?.type || '';
                    if (reqType === 'list_sessions') {
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: [s.hostRecord] } })}\n`);
                        continue;
                    }
                    if (reqType === 'stop_session') {
                        stopCount += 1;
                        s.hostRecord.lifecycle = 'stopped';
                        s.hostRecord.termination = { exitCode: 0, signal: null, reason: 'stopped', lifecycle: 'stopped', terminatedAt: Date.now(), requestedStop: 'restart' };
                        writeFile(join(s.runtimesDir, `${s.sessionId}.json`), JSON.stringify({ record: s.hostRecord, updatedAt: Date.now() }));
                        writeFile(join(s.tombstonesDir, `${s.sessionId}.json`), JSON.stringify({
                            sessionId: s.sessionId,
                            termination: s.hostRecord.termination,
                            updatedAt: Date.now(),
                        }));
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: s.hostRecord } })}\n`);
                        continue;
                    }
                    if (reqType === 'resume_session') {
                        resumeCount += 1;
                        s.hostRecord.lifecycle = 'running';
                        // Mirror SessionHostRegistry.markStarted clearing predecessor termination while retaining tombstone.
                        delete s.hostRecord.termination;
                        writeFile(join(s.runtimesDir, `${s.sessionId}.json`), JSON.stringify({ record: s.hostRecord, updatedAt: Date.now() }));
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: s.hostRecord } })}\n`);
                        continue;
                    }
                    socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: s.hostRecord } })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => server.listen(s.sockPath, resolve));
        const controller = new SessionHostController({ kind: 'unix', path: s.sockPath });
        const instanceManager = new ProviderInstanceManager();
        const cliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => instanceManager,
            getHostedBindingOwner: () => s.owner,
            hostedRuntimeManagerTag: s.owner.managedBy,
            statusInstanceId: s.daemonId,
            createPtyTransportFactory: (params) => ({
                attachesExistingRuntime: true,
                spawn: () => ({
                    pid: 4242,
                    ready: Promise.resolve(),
                    initialAttachReady: Promise.resolve(),
                    write: () => true,
                    resize: () => {},
                    kill: () => {},
                    onData: () => () => {},
                    onExit: () => () => {},
                    detach: () => {},
                    updateMeta: () => {},
                    getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                }),
            }) as any,
        }, s.providerLoader);
        const assertBootstrapRoleRestored = () => {
            const restoredInst = instanceManager.getInstance(s.sessionId);
            expect(restoredInst).toBeDefined();
            const restoredSettings = restoredInst?.getState?.()?.settings ?? {};
            expect(restoredSettings.managedByAssistant).toBe(true);
            expect(restoredSettings.meshCoordinatorFor).toBe(s.mesh.id);
            expect(restoredSettings.bootstrapRequestId).toBe(s.planId);
            expect(restoredSettings.bootstrapDirectoryKey).toBe(s.dirKey);
            expect(restoredSettings.bootstrapNodeId).toBe(s.node.id);
            expect(getCoordinatorForSession(s.sessionId)).toMatchObject({
                sessionId: s.sessionId,
                meshId: s.mesh.id,
                bootstrapRequestId: s.planId,
            });
            expect(existsSync(join(s.tombstonesDir, `${s.sessionId}.json`))).toBe(true);
        };
        try {
            const deps: any = {
                sessionHostControl: controller,
                providerLoader: s.providerLoader,
                instanceManager,
                cliManager,
                statusInstanceId: s.daemonId,
            };
            // Stop + resume with real persisted runtime, historical tombstone, and REAL restoreHostedSessions regains full bootstrap role.
            expect(await sessionHostHandlers.session_host_resume_session({ deps } as any, { sessionId: s.sessionId })).toMatchObject({ success: true });
            expect(resumeCount).toBe(1);
            assertBootstrapRoleRestored();
            // Two successive restarts with tombstone retained beside runtime both succeed and regain full bootstrap role.
            expect(await restartHostedSession(deps, { sessionId: s.sessionId })).toMatchObject({ success: true });
            assertBootstrapRoleRestored();
            expect(await restartHostedSession(deps, { sessionId: s.sessionId })).toMatchObject({ success: true });
            assertBootstrapRoleRestored();
            expect(stopCount).toBe(2);
            expect(resumeCount).toBe(3);

            // Negative check: genuinely competing runtime files across namespaces still fail closed.
            const competingDir = join(s.dir, 'session-host', 'other-ns', 'runtimes');
            mkdirSync(competingDir, { recursive: true, mode: 0o700 });
            writeFile(join(competingDir, `${s.sessionId}.json`), JSON.stringify({ record: s.hostRecord, updatedAt: Date.now() }));
            expect(() => resolveTrustedBootstrapReplayTarget({
                sessionId: s.sessionId,
                workspace: s.workspace,
                expectedWorkspaceIdentity: s.dirKey,
                meta: s.hostRecord.meta,
                localDaemonId: s.daemonId,
            })).toThrow(/Ambiguous persisted bootstrap runtime evidence/i);
        } finally {
            cliManager.adapters.get(s.sessionId)?.detach?.();
            await controller.stop();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            unregisterMeshCoordinator(s.sessionId);
            rmSync(s.dir, { recursive: true, force: true });
        }
    }

    if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
    else process.env.ADHDEV_CONFIG_DIR = previous;
});

it('does not stall later hosted restores or assistant admission when an interrupted runtime defers on transient failure (BOOT-02A-RESTORE-WAIT)', { timeout: 20_000 }, async () => {
    const { chmodSync, writeFileSync: writeFile } = await import('node:fs');
    const { DaemonCliManager } = await import('../../src/commands/cli-manager.js');
    const { ProviderInstanceManager } = await import('../../src/providers/provider-instance-manager.js');
    const { SessionHostPtyTransportFactory } = await import('../../src/cli-adapters/session-host-transport.js');
    const { withMinimalSpec } = await import('../helpers/minimal-spec.js');

    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pb-restore-wait-')));
    const workspace = join(dir, 'restore-app');
    mkdirSync(workspace, { mode: 0o700 });
    const previous = process.env.ADHDEV_CONFIG_DIR;
    process.env.ADHDEV_CONFIG_DIR = dir;

    const fakeBin = join(dir, 'fake-cli.sh');
    writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
    chmodSync(fakeBin, 0o755);
    const provider: any = withMinimalSpec({
        type: 'claude-cli',
        name: 'Fixture CLI',
        displayName: 'Fixture CLI',
        category: 'cli',
        spawn: { command: fakeBin },
        detect: { versionCommand: `${fakeBin} --version` },
    });
    const providerLoader: any = {
        resolveAlias: (name: string) => name,
        resolve: () => provider,
        getMeta: () => provider,
        getByAlias: () => provider,
        getSettings: () => ({}),
        isMachineProviderEnabled: () => true,
        getSpawnCommand: () => fakeBin,
        getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
        getCliDetectionList: () => [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: fakeBin, versionCommand: `${fakeBin} --version`, category: 'cli' }],
        getByCategory: (cat: string) => (cat === 'cli' ? [provider] : []),
    };

    const interruptedId = '11111111-aaaa-4bbb-8ccc-000000000001';
    const healthyId = '11111111-aaaa-4bbb-8ccc-000000000002';
    const unreachableSock = join(dir, 'missing-session-host.sock');
    const instanceManager = new ProviderInstanceManager();
    const cliManager = new DaemonCliManager({
        getP2p: () => null,
        getInstanceManager: () => instanceManager,
        listHostedCliRuntimes: async () => [
            {
                runtimeId: interruptedId,
                runtimeKey: interruptedId,
                cliType: 'claude-cli',
                workspace,
                lifecycle: 'interrupted',
                recoveryState: 'restart_required',
                startedAtMs: Date.now() - 5_000,
            },
            {
                runtimeId: healthyId,
                runtimeKey: healthyId,
                cliType: 'claude-cli',
                workspace,
                lifecycle: 'running',
                startedAtMs: Date.now() - 3_000,
            },
        ],
        createPtyTransportFactory: (params) => {
            if (params.runtimeId === interruptedId) {
                return new SessionHostPtyTransportFactory({
                    endpoint: { kind: 'unix', path: unreachableSock },
                    ensureReady: async () => { throw new Error('ECONNREFUSED transient host outage'); },
                    clientId: 'daemon_restore_wait',
                    runtimeId: params.runtimeId,
                    providerType: params.providerType,
                    workspace: params.workspace,
                    attachExisting: params.attachExisting,
                    beforeResume: params.beforeResume,
                });
            }
            return {
                attachesExistingRuntime: true,
                spawn: () => ({
                    pid: 5151,
                    ready: Promise.resolve(),
                    initialAttachReady: Promise.resolve(),
                    write: () => true,
                    resize: () => {},
                    kill: () => {},
                    onData: () => () => {},
                    onExit: () => () => {},
                    detach: () => {},
                    updateMeta: () => {},
                    getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                }),
            } as any;
        },
    }, providerLoader);
    cliManager.hostedRestoreState = 'pending';

    try {
        const startedAt = Date.now();
        const restoredCount = await cliManager.restoreHostedSessions();
        const elapsedMs = Date.now() - startedAt;
        // Must settle promptly (deferred interrupted attach must not block the healthy record or hang restore).
        expect(elapsedMs).toBeLessThan(2_000);
        expect(restoredCount).toBe(2);
        expect(instanceManager.getInstance(healthyId)).toBeDefined();
        expect(cliManager.hostedRestoreState).toBe('ready');
    } finally {
        cliManager.adapters.get(interruptedId)?.detach?.();
        cliManager.adapters.get(healthyId)?.detach?.();
        if (previous === undefined) delete process.env.ADHDEV_CONFIG_DIR;
        else process.env.ADHDEV_CONFIG_DIR = previous;
        rmSync(dir, { recursive: true, force: true });
    }

    // Delayed bootstrap guard refusal: a slow interrupted bootstrap coordinator must stay unpublished
    // while allowing a healthy peer to restore and hostedRestoreState to become 'ready', and once the
    // delayed get_session triggers beforeResume refusal it must remain unpublished with zero resume_session RPCs.
    {
        const net = await import('node:net');
        const { addNode, createMesh, removeNode } = await import('../../src/config/mesh-config.js');
        const { getCoordinatorForSession, loadMeshCoordinatorRegistry, unregisterMeshCoordinator } = await import('../../src/mesh/coordinator-registry.js');
        const { buildSessionLaunchRecord } = await import('../../src/sessions/launch-record.js');
        const { toHostedCliRuntimeDescriptor } = await import('../../src/commands/low-family/session-host.js');

        const slowDir = realpathSync(mkdtempSync(join(tmpdir(), 'pb-slow-boot-refusal-')));
        const slowWs = join(slowDir, 'slow-boot-app');
        const slowSock = join(slowDir, 'slow-host.sock');
        mkdirSync(slowWs, { mode: 0o700 });
        const wsStat = lstatSync(slowWs);
        const dirKey = `${wsStat.dev}:${wsStat.ino}`;
        const prevCfg = process.env.ADHDEV_CONFIG_DIR;
        process.env.ADHDEV_CONFIG_DIR = slowDir;
        loadMeshCoordinatorRegistry();

        const slowBin = join(slowDir, 'fake-cli.sh');
        writeFile(slowBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(slowBin, 0o755);
        const slowProvider: any = withMinimalSpec({
            type: 'claude-cli',
            name: 'Fixture CLI',
            displayName: 'Fixture CLI',
            category: 'cli',
            spawn: { command: slowBin },
            detect: { versionCommand: `${slowBin} --version` },
        });
        const slowLoader: any = {
            resolveAlias: (name: string) => name,
            resolve: () => slowProvider,
            getMeta: () => slowProvider,
            getByAlias: () => slowProvider,
            getSettings: () => ({}),
            isMachineProviderEnabled: () => true,
            getSpawnCommand: () => slowBin,
            getAvailableProviderInfos: () => [{ type: 'claude-cli', enabled: true, installed: true }],
            getCliDetectionList: () => [{ id: 'claude-cli', displayName: 'Fixture CLI', icon: '', command: slowBin, versionCommand: `${slowBin} --version`, category: 'cli' }],
            getByCategory: (cat: string) => (cat === 'cli' ? [slowProvider] : []),
        };

        const bootId = '22222222-aaaa-4bbb-8ccc-000000000001';
        const peerId = '22222222-aaaa-4bbb-8ccc-000000000002';
        const planId = `new-${'f'.repeat(64)}`;
        const meshId = `mesh_${'f'.repeat(32)}`;
        const daemonId = 'daemon_slow_boot';
        const owner = { namespace: 'slow-boot-ns', endpoint: `unix:${slowSock}`, managedBy: 'adhdev-daemon', clientId: 'client-slow-boot' };
        const mesh = createMesh({ id: meshId, name: 'slow-boot-app', repoIdentity: 'local:slow-boot', hostDaemonId: daemonId, defaultBranch: 'main' });
        const node = addNode(mesh.id, { workspace: slowWs, repoRoot: slowWs, daemonId });

        const journalDir = join(slowDir, 'assistant', 'project-bootstrap');
        mkdirSync(journalDir, { recursive: true, mode: 0o700 });
        writeFile(join(journalDir, `${planId}.json`), JSON.stringify({
            id: planId,
            plan: { name: 'slow-boot-app', path: slowWs, machine: 'fixture', daemonId, goal: 'Build.', stack: 'static-web', git: { mode: 'none' } },
            createdAt: Date.now(),
            expiresAt: Date.now() + 3_600_000,
            state: 'complete',
            parent: `${lstatSync(slowDir).dev}:${lstatSync(slowDir).ino}`,
            directory: dirKey,
            meshId: mesh.id,
            coordinatorNodeId: node.id,
            coordinatorSessionId: bootId,
        }));
        const startedAt = Date.now() - 5_000;
        const bootRecord: any = {
            sessionId: bootId,
            runtimeKey: bootId,
            category: 'cli',
            providerType: 'claude-cli',
            workspace: slowWs,
            expectedWorkspaceIdentity: dirKey,
            lifecycle: 'interrupted',
            recoveryState: 'restart_required',
            startedAt,
            lastActivityAt: Date.now(),
            meta: {
                managedBy: owner.managedBy,
                meshCoordinatorFor: mesh.id,
                managedByAssistant: true,
                bootstrapRequestId: planId,
                bootstrapDirectoryKey: dirKey,
                bootstrapNodeId: node.id,
                launchRecord: buildSessionLaunchRecord({
                    sessionId: bootId,
                    providerType: 'claude-cli',
                    workspace: slowWs,
                    launchedAt: startedAt,
                    launchedBy: 'mesh',
                    roleLaunch: {
                        role: 'coordinator',
                        documentRevision: 1,
                        selection: { provider: 'claude-cli' },
                        applied: {
                            provider: { value: 'claude-cli', source: 'user' },
                            model: { value: null, source: 'provider_default' },
                            thinkingLevel: { value: null, source: 'provider_default' },
                        },
                    },
                    model: {},
                    thinkingLevel: {},
                }),
            },
        };
        const runtimesDir = join(slowDir, 'session-host', owner.namespace, 'runtimes');
        mkdirSync(runtimesDir, { recursive: true, mode: 0o700 });
        writeFile(join(runtimesDir, `${bootId}.json`), JSON.stringify({ record: bootRecord, updatedAt: Date.now() }));

        const receivedTypes: string[] = [];
        let delayedGetSessionSent = false;
        const slowServer = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string } };
                    const reqType = parsed.request?.type || '';
                    receivedTypes.push(reqType);
                    if (reqType === 'get_session') {
                        // Delay get_session past the 300ms deferred-bootstrap handoff while removing the approved node.
                        setTimeout(() => {
                            removeNode(mesh.id, node.id);
                            delayedGetSessionSent = true;
                            if (!socket.destroyed) {
                                socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: bootRecord } })}\n`);
                            }
                        }, 450);
                        continue;
                    }
                    socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: bootRecord } })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => slowServer.listen(slowSock, resolve));

        const slowInstances = new ProviderInstanceManager();
        const bootDescriptor = toHostedCliRuntimeDescriptor(bootRecord)!;
        const peerDescriptor = {
            runtimeId: peerId,
            runtimeKey: peerId,
            cliType: 'claude-cli',
            workspace: slowWs,
            lifecycle: 'running' as const,
            managedBy: owner.managedBy,
            startedAtMs: Date.now() - 2_000,
        };
        const slowCliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => slowInstances,
            getHostedBindingOwner: () => owner,
            hostedRuntimeManagerTag: owner.managedBy,
            statusInstanceId: daemonId,
            listHostedCliRuntimes: async () => [bootDescriptor, peerDescriptor],
            createPtyTransportFactory: (params) => {
                if (params.runtimeId === bootId) {
                    return new SessionHostPtyTransportFactory({
                        endpoint: { kind: 'unix', path: slowSock },
                        ensureReady: async () => {},
                        clientId: owner.clientId,
                        runtimeId: params.runtimeId,
                        providerType: params.providerType,
                        workspace: params.workspace,
                        attachExisting: params.attachExisting,
                        beforeResume: params.beforeResume,
                        onAttachDeferred: params.onAttachDeferred,
                    });
                }
                return {
                    attachesExistingRuntime: true,
                    spawn: () => ({
                        pid: 6161,
                        ready: Promise.resolve(),
                        initialAttachReady: Promise.resolve(),
                        write: () => true,
                        resize: () => {},
                        kill: () => {},
                        onData: () => () => {},
                        onExit: () => () => {},
                        detach: () => {},
                        updateMeta: () => {},
                        getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                    }),
                } as any;
            },
        }, slowLoader);
        slowCliManager.hostedRestoreState = 'pending';

        try {
            const count = await slowCliManager.restoreHostedSessions();
            // Healthy peer restored immediately and hostedRestoreState settled, while slow bootstrap stays UNPUBLISHED.
            expect(count).toBe(1);
            expect(slowInstances.getInstance(peerId)).toBeDefined();
            expect(slowCliManager.hostedRestoreState).toBe('ready');
            expect(slowInstances.getInstance(bootId)).toBeUndefined();
            expect(slowCliManager.adapters.has(bootId)).toBe(false);
            expect(getCoordinatorForSession(bootId)).toBeUndefined();

            // Wait for delayed get_session -> beforeResume terminal refusal to settle.
            await new Promise((resolve) => setTimeout(resolve, 350));
            expect(delayedGetSessionSent).toBe(true);
            expect(receivedTypes).toContain('get_session');
            expect(receivedTypes).not.toContain('resume_session');
            expect(slowInstances.getInstance(bootId)).toBeUndefined();
            expect(slowCliManager.adapters.has(bootId)).toBe(false);
            expect(getCoordinatorForSession(bootId)).toBeUndefined();
        } finally {
            slowCliManager.adapters.get(peerId)?.detach?.();
            await new Promise<void>((resolve) => slowServer.close(() => resolve()));
            unregisterMeshCoordinator(bootId);
            if (prevCfg === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = prevCfg;
            rmSync(slowDir, { recursive: true, force: true });
        }
    }

    // 4. BOOT-02A-RESTORE-WAIT (delayed final census after successful attach):
    // When transport attach SUCCEEDS for a deferred recovered bootstrap coordinator
    // and the final authority census (verifyCoordinatorRecoveryInventory) is delayed
    // past the 300ms deferral and then refuses due to a conflicting coordinator, the
    // coordinator must NEVER become visible in ProviderInstanceManager, adapters,
    // SessionRegistry, or coordinator-registry; overlapping restores must deduplicate
    // without spawning a duplicate attach, and cancellation must tear down cleanly.
    {
        const net = await import('node:net');
        const { addNode, createMesh } = await import('../../src/config/mesh-config.js');
        const { getCoordinatorForSession, loadMeshCoordinatorRegistry, unregisterMeshCoordinator } = await import('../../src/mesh/coordinator-registry.js');
        const { buildSessionLaunchRecord } = await import('../../src/sessions/launch-record.js');
        const { toHostedCliRuntimeDescriptor } = await import('../../src/commands/low-family/session-host.js');

        const censusDir = realpathSync(mkdtempSync(join(tmpdir(), 'pb-delayed-census-')));
        const censusWs = join(censusDir, 'census-app');
        mkdirSync(censusWs, { recursive: true, mode: 0o700 });
        const censusStat = lstatSync(censusWs);
        const censusDirKey = `${censusStat.dev}:${censusStat.ino}`;
        const censusSock = join(censusDir, 'census-host.sock');
        const prevCfg = process.env.ADHDEV_CONFIG_DIR;
        process.env.ADHDEV_CONFIG_DIR = censusDir;
        const daemonId = 'daemon_mach_census_restore';
        writeFile(join(censusDir, 'config.json'), JSON.stringify({ machineId: 'mach_census_restore' }));
        loadMeshCoordinatorRegistry();
        const owner = { namespace: 'adhdev-census', endpoint: `unix:${censusSock}`, managedBy: 'adhdev-daemon', clientId: daemonId };

        const meshId = `mesh_${'d'.repeat(32)}`;
        const mesh = createMesh({ id: meshId, name: 'census-app', repoIdentity: 'local:census-app', hostDaemonId: daemonId, defaultBranch: 'main' });
        const node = addNode(mesh.id, { workspace: censusWs, repoRoot: censusWs, daemonId })!;
        const planId = `new-${'d'.repeat(64)}`;
        const bootId = 'boot-delayed-census-coord';
        const peerId = 'healthy-peer-census';
        const competingId = 'competing-coord-census';
        const bootStartedAt = Date.now() - 4_000;
        const journalDir = join(censusDir, 'assistant', 'project-bootstrap');
        mkdirSync(journalDir, { recursive: true, mode: 0o700 });
        writeFile(join(journalDir, `${planId}.json`), JSON.stringify({
            id: planId,
            plan: { name: 'census-app', path: censusWs, machine: 'fixture', daemonId, goal: 'Build.', stack: 'static-web', git: { mode: 'none' } },
            createdAt: Date.now(), expiresAt: Date.now() + 3_600_000, state: 'complete',
            parent: `${lstatSync(censusDir).dev}:${lstatSync(censusDir).ino}`,
            directory: censusDirKey, meshId: mesh.id, coordinatorNodeId: node.id, coordinatorSessionId: bootId,
        }));

        const fakeBin = join(censusDir, 'fake-cli.sh');
        writeFile(fakeBin, '#!/bin/sh\necho "1.2.3"\n');
        chmodSync(fakeBin, 0o755);
        const provider: any = withMinimalSpec({
            type: 'claude-cli', name: 'Fixture CLI', displayName: 'Fixture CLI', category: 'cli',
            spawn: { command: fakeBin }, detect: { versionCommand: `${fakeBin} --version` },
        });
        const censusLoader: any = {
            resolveAlias: (name: string) => name, resolve: () => provider, getMeta: () => provider,
            getByAlias: () => provider, getSettings: () => ({}),
        };

        const bootRecord: any = {
            sessionId: bootId, runtimeKey: bootId, displayName: 'census-app', workspaceLabel: 'census-app',
            transport: 'pty', providerType: 'claude-cli', category: 'cli', workspace: censusWs,
            expectedWorkspaceIdentity: censusDirKey, launchCommand: { command: fakeBin, args: [] },
            osPid: 52525, createdAt: bootStartedAt, startedAt: bootStartedAt, lastActivityAt: Date.now(),
            lifecycle: 'interrupted', writeOwner: null, attachedClients: [],
            buffer: { scrollbackBytes: 0, snapshotSeq: 0 },
            meta: {
                managedBy: owner.managedBy,
                meshCoordinatorFor: mesh.id,
                managedByAssistant: true,
                bootstrapRequestId: planId,
                bootstrapDirectoryKey: censusDirKey,
                bootstrapNodeId: node.id,
                runtimeRecoveryState: 'host_restart_interrupted',
                launchRecord: buildSessionLaunchRecord({
                    sessionId: bootId, providerType: 'claude-cli', workspace: censusWs,
                    launchedBy: 'mesh', launchedAt: bootStartedAt,
                    roleLaunch: {
                        role: 'coordinator',
                        documentRevision: 1,
                        selection: { provider: 'claude-cli' },
                        applied: {
                            provider: { value: 'claude-cli', source: 'user' },
                            model: { value: null, source: 'provider_default' },
                            thinkingLevel: { value: null, source: 'provider_default' },
                        },
                    },
                    model: {},
                    thinkingLevel: {},
                }),
            },
        };
        const runtimesDir = join(censusDir, 'session-host', owner.namespace, 'runtimes');
        mkdirSync(runtimesDir, { recursive: true, mode: 0o700 });
        writeFile(join(runtimesDir, `${bootId}.json`), JSON.stringify({ record: bootRecord, updatedAt: Date.now() }));

        const receivedTypes: string[] = [];
        let attachSucceededCount = 0;
        const censusServer = net.createServer((socket) => {
            let buffer = '';
            socket.on('data', (chunk) => {
                buffer += chunk.toString('utf8');
                for (let idx = buffer.indexOf('\n'); idx >= 0; idx = buffer.indexOf('\n')) {
                    const line = buffer.slice(0, idx).trim();
                    buffer = buffer.slice(idx + 1);
                    if (!line) continue;
                    const parsed = JSON.parse(line) as { requestId: string; request?: { type?: string } };
                    const reqType = parsed.request?.type || '';
                    receivedTypes.push(reqType);
                    if (reqType === 'resume_session') {
                        bootRecord.lifecycle = 'running';
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: bootRecord } })}\n`);
                        continue;
                    }
                    if (reqType === 'attach_session' || reqType === 'attach_session_if_incarnation') {
                        attachSucceededCount += 1;
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: bootRecord } })}\n`);
                        continue;
                    }
                    if (reqType === 'get_snapshot') {
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: { seq: 1, text: '', truncated: false } } })}\n`);
                        continue;
                    }
                    if (reqType === 'get_input_state') {
                        socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: { inputSeq: 0, inputEpoch: 'ep1' } } })}\n`);
                        continue;
                    }
                    socket.write(`${JSON.stringify({ kind: 'response', requestId: parsed.requestId, response: { success: true, result: bootRecord } })}\n`);
                }
            });
        });
        await new Promise<void>((resolve) => censusServer.listen(censusSock, resolve));

        const { createSessionLifecycleBus } = await import('../../src/sessions/lifecycle-bus.js');
        const { SessionRegistry } = await import('../../src/sessions/registry.js');
        const { createSessionEventPort } = await import('../../src/sessions/session-port.js');
        const { subscribeMeshProviderSignals } = await import('../../src/mesh/mesh-signal-bridge.js');
        const { bindMeshNoticeRuntime } = await import('../../src/mesh/turn-ledger/deliver.js');

        const queuedCoordinatorNotices: any[] = [];
        bindMeshNoticeRuntime({
            notify: (notice) => {
                queuedCoordinatorNotices.push(notice);
                return { queued: true, eventId: `ev_${queuedCoordinatorNotices.length}` };
            },
        } as any);

        const censusInstances = new ProviderInstanceManager();
        const censusBus = createSessionLifecycleBus();
        const censusRegistry = new SessionRegistry(censusBus);
        const emittedBusEvents: Array<{ kind: string; sessionId: string }> = [];
        const unsubscribeBusAudit = censusBus.on('*', (ev: any) => {
            emittedBusEvents.push({ kind: ev.kind, sessionId: ev.sessionId });
        });
        const unsubscribeSignalBridge = subscribeMeshProviderSignals(censusBus);
        const observedTurnEvidence: any[] = [];
        censusInstances.attachBus(censusBus);
        censusInstances.setSessionEventPort(createSessionEventPort(censusBus, censusRegistry));
        censusInstances.setTurnEvidencePort({
            observe: (ev) => { observedTurnEvidence.push(ev); },
            confirmConsumption: async () => 'consumed',
        });

        const capturedProvisionalInstances: any[] = [];
        const origAddInstance = censusInstances.addInstance.bind(censusInstances);
        censusInstances.addInstance = (async (id: string, instance: any, ctx: any, opts?: any) => {
            if (id === bootId) capturedProvisionalInstances.push(instance);
            return origAddInstance(id, instance, ctx, opts);
        }) as any;

        const registeredSessionIds: string[] = [];
        const origRegister = censusRegistry.register.bind(censusRegistry);
        censusRegistry.register = ((entry: any, source?: any) => {
            registeredSessionIds.push(entry.sessionId);
            return origRegister(entry, source);
        }) as any;

        const bootDescriptor = toHostedCliRuntimeDescriptor(bootRecord)!;
        const peerDescriptor = {
            runtimeId: peerId, runtimeKey: peerId, cliType: 'claude-cli', workspace: censusWs,
            lifecycle: 'running' as const, managedBy: owner.managedBy, startedAtMs: Date.now() - 2_000,
        };
        const competingDescriptor = {
            runtimeId: competingId, runtimeKey: competingId, cliType: 'claude-cli', workspace: censusWs,
            lifecycle: 'running' as const, managedBy: owner.managedBy, meshCoordinatorFor: mesh.id,
            startedAtMs: Date.now() - 1_000,
        };

        let listCallCount = 0;
        let releaseFinalCensus!: () => void;
        const finalCensusStarted = new Promise<void>((resolve) => {
            (globalThis as any).__pbResolveCensusStart = resolve;
        });
        const finalCensusGate = new Promise<void>((resolve) => { releaseFinalCensus = resolve; });

        const censusCliManager = new DaemonCliManager({
            getP2p: () => null,
            getInstanceManager: () => censusInstances,
            getSessionRegistry: () => censusRegistry as any,
            getHostedBindingOwner: () => owner,
            hostedRuntimeManagerTag: owner.managedBy,
            statusInstanceId: daemonId,
            listHostedCliRuntimes: async () => {
                listCallCount += 1;
                if (listCallCount === 1) {
                    // Initial boot inventory sees bootId + peerId (registry has no row -> recovered=true).
                    return [bootDescriptor, peerDescriptor];
                }
                if (listCallCount === 2) {
                    // Delayed final census inside verifyCoordinatorRecoveryInventory after attach succeeded!
                    (globalThis as any).__pbResolveCensusStart?.();
                    await finalCensusGate;
                    return [bootDescriptor, peerDescriptor, competingDescriptor];
                }
                return [bootDescriptor, peerDescriptor];
            },
            createPtyTransportFactory: (params) => {
                if (params.runtimeId === bootId) {
                    return new SessionHostPtyTransportFactory({
                        endpoint: { kind: 'unix', path: censusSock },
                        ensureReady: async () => {},
                        clientId: owner.clientId,
                        runtimeId: params.runtimeId,
                        providerType: params.providerType,
                        workspace: params.workspace,
                        attachExisting: params.attachExisting,
                        beforeResume: params.beforeResume,
                        onAttachDeferred: params.onAttachDeferred,
                    });
                }
                return {
                    attachesExistingRuntime: true,
                    spawn: () => ({
                        pid: 6262,
                        ready: Promise.resolve(),
                        initialAttachReady: Promise.resolve(),
                        write: () => true,
                        resize: () => {},
                        kill: () => {},
                        onData: () => () => {},
                        onExit: () => () => {},
                        detach: () => {},
                        updateMeta: () => {},
                        getMetadata: () => ({ runtimeId: params.runtimeId, lifecycle: 'running', surfaceKind: 'live_runtime' }),
                    }),
                } as any;
            },
        }, censusLoader);
        censusCliManager.hostedRestoreState = 'pending';

        try {
            // 1. Restore returns after 300ms deferral while attach has ALREADY succeeded and final census is still pending.
            const count = await censusCliManager.restoreHostedSessions();
            await finalCensusStarted;
            expect(count).toBe(1);
            expect(attachSucceededCount).toBe(1);
            expect(censusCliManager.hostedRestoreState).toBe('ready');
            expect(censusInstances.getInstance(peerId)).toBeDefined();

            // Crucial: even though transport attach succeeded, bootId is STILL completely invisible while final census is pending!
            expect(censusInstances.getInstance(bootId)).toBeUndefined();
            expect(censusInstances.listInstanceIds()).not.toContain(bootId);
            expect(censusCliManager.adapters.has(bootId)).toBe(false);
            expect(registeredSessionIds).not.toContain(bootId);
            expect(getCoordinatorForSession(bootId)).toBeUndefined();

            // 1b. Provisional instance must NOT carry published role settings and must suppress ALL
            // mesh lifecycle/turn-evidence/provider-event emissions before final census succeeds!
            const provisionalInst = capturedProvisionalInstances[0];
            expect(provisionalInst).toBeDefined();
            expect(provisionalInst.settings?.meshCoordinatorFor).toBeUndefined();
            expect(provisionalInst.settings?.managedByAssistant).toBeUndefined();
            expect(provisionalInst.settings?.bootstrapRequestId).toBeUndefined();

            const bootBusEventsBefore = emittedBusEvents.filter(e => e.sessionId === bootId).length;
            const turnEvidenceBefore = observedTurnEvidence.length;
            provisionalInst.lifecyclePort?.signal(bootId, {
                providerType: 'claude-cli',
                workspace: censusWs,
                runtimeSettings: { meshCoordinatorFor: mesh.id, meshNodeId: node.id },
                signal: { ruleId: 'provisional-rule', kind: 'background_hold', params: { marker: 'hold' }, detectedAt: Date.now() },
            });
            provisionalInst.lifecyclePort?.status(bootId, 'idle', 'generating', 'fsm_state', 'claude-cli');
            provisionalInst.lifecyclePort?.exited(bootId, { exitCode: 1, signal: null, reason: 'crashed', lifecycle: 'failed', terminatedAt: Date.now() }, { meshCoordinatorFor: mesh.id });
            provisionalInst.turnEvidencePort?.observe({
                kind: 'turn_end',
                sessionId: bootId,
                observedBy: 'cli_fsm',
                source: 'fsm_edge',
                at: Date.now(),
            } as any);
            provisionalInst.context?.emitProviderEvent?.({ event: 'agent:approval_resolved', timestamp: Date.now() });

            expect(emittedBusEvents.filter(e => e.sessionId === bootId).length).toBe(bootBusEventsBefore);
            expect(observedTurnEvidence.length).toBe(turnEvidenceBefore);
            expect(queuedCoordinatorNotices).toHaveLength(0);

            // 2. Overlapping restore call deduplicates bootId by runtime identity (no second attach).
            const secondCount = await censusCliManager.restoreHostedSessions([bootDescriptor]);
            expect(secondCount).toBe(0);
            expect(attachSucceededCount).toBe(1);

            // 3. Release delayed final census with competing coordinator -> refuses cleanly; bootId was NEVER visible,
            // zero signals/notices leaked, and runtime was NOT stopped.
            const pendingPromise = censusCliManager.pendingProvisionalRestores.get(bootId)?.promise;
            releaseFinalCensus();
            if (pendingPromise) await pendingPromise;

            expect(censusInstances.getInstance(bootId)).toBeUndefined();
            expect(censusInstances.listInstanceIds()).not.toContain(bootId);
            expect(censusCliManager.adapters.has(bootId)).toBe(false);
            expect(registeredSessionIds).not.toContain(bootId);
            expect(getCoordinatorForSession(bootId)).toBeUndefined();
            expect(receivedTypes).not.toContain('stop_session');
            expect(emittedBusEvents.filter(e => e.sessionId === bootId).length).toBe(0);
            expect(observedTurnEvidence.length).toBe(0);
            expect(queuedCoordinatorNotices).toHaveLength(0);

            // 4. Replacing the SAME runtime ID while the original cancelled census is STILL HELD:
            // cancellation must release ONLY its own pending slot and detach ONLY its own provisional instance
            // immediately without waiting for census; replacement attaches cleanly under the same ID; and when the
            // stale census later settles, its continuation must NOT clobber the live replacement.
            bootRecord.lifecycle = 'interrupted';
            let releaseCancelCensus!: () => void;
            const cancelCensusGate = new Promise<void>((resolve) => { releaseCancelCensus = resolve; });
            let cancelCensusStartedResolve!: () => void;
            const cancelCensusStarted = new Promise<void>((resolve) => { cancelCensusStartedResolve = resolve; });
            let cancelCalls = 0;
            let replacementDescriptor: any = null;
            censusCliManager.deps.listHostedCliRuntimes = async () => {
                cancelCalls += 1;
                if (cancelCalls === 1) return [bootDescriptor];
                if (cancelCalls === 2) {
                    cancelCensusStartedResolve();
                    await cancelCensusGate;
                    return [bootDescriptor];
                }
                // Replacement restore's fresh census succeeds immediately while census #1 is still held!
                return [replacementDescriptor ?? bootDescriptor];
            };
            const cancelCount = await censusCliManager.restoreHostedSessions();
            await cancelCensusStarted;
            expect(cancelCount).toBe(0);
            expect(censusCliManager.pendingProvisionalRestores.has(bootId)).toBe(true);
            const cancelPending = censusCliManager.pendingProvisionalRestores.get(bootId)?.promise;
            const cancelledProvisionalInst = capturedProvisionalInstances[capturedProvisionalInstances.length - 1];
            expect(cancelledProvisionalInst).toBeDefined();
            let provisional1DetachCount = 0;
            const origProv1Detach = cancelledProvisionalInst.getAdapter().detach?.bind(cancelledProvisionalInst.getAdapter());
            cancelledProvisionalInst.getAdapter().detach = () => {
                provisional1DetachCount += 1;
                origProv1Detach?.();
            };

            // Release for hosted restart WHILE cancelCensusGate is STILL HELD (do NOT release it yet!).
            censusCliManager.releaseForHostedRestart(bootId);
            expect(censusCliManager.pendingProvisionalRestores.has(bootId)).toBe(false);
            expect(provisional1DetachCount).toBeGreaterThanOrEqual(1);
            expect(cancelledProvisionalInst.disposed).toBe(true);
            // Cancelled provisional promise settles independently without waiting for cancelCensusGate!
            if (cancelPending) expect(await cancelPending).toBe(false);

            // Immediately attach the restarted replacement with the SAME runtimeId while census #1 is STILL HELD.
            const replacementStartedAt = Date.now();
            bootRecord.lifecycle = 'running';
            bootRecord.startedAt = replacementStartedAt;
            delete bootRecord.meta.runtimeRecoveryState;
            writeFile(join(runtimesDir, `${bootId}.json`), JSON.stringify({ record: bootRecord, updatedAt: Date.now() }));
            replacementDescriptor = toHostedCliRuntimeDescriptor(bootRecord)!;

            const replacedCount = await censusCliManager.restoreHostedSessions([replacementDescriptor]);
            expect(replacedCount).toBe(1);
            expect(censusCliManager.isSessionAttached(bootId)).toBe(true);
            const replacementInst = censusInstances.getInstance(bootId) as any;
            const replacementAdapter = censusCliManager.adapters.get(bootId);
            expect(replacementInst).toBeDefined();
            expect(replacementInst).not.toBe(cancelledProvisionalInst);
            expect(replacementInst.settings?.meshCoordinatorFor).toBe(mesh.id);
            expect(replacementInst.settings?.managedByAssistant).toBe(true);
            expect(replacementAdapter).toBeDefined();
            expect(getCoordinatorForSession(bootId)?.sessionId).toBe(bootId);

            let replacementDetachCount = 0;
            const origReplDetach = replacementAdapter!.detach?.bind(replacementAdapter);
            replacementAdapter!.detach = () => {
                replacementDetachCount += 1;
                origReplDetach?.();
            };

            // Now release the held original census #1 and flush microtasks: stale continuation MUST NOT clobber replacement!
            releaseCancelCensus();
            await new Promise((resolve) => setTimeout(resolve, 25));

            expect(censusInstances.getInstance(bootId)).toBe(replacementInst);
            expect(censusCliManager.adapters.get(bootId)).toBe(replacementAdapter);
            expect(replacementInst.disposed).toBeFalsy();
            expect(replacementDetachCount).toBe(0);
            expect(getCoordinatorForSession(bootId)?.sessionId).toBe(bootId);

            // Post-publish emissions on the authoritative replacement DO pass through the opened gate.
            const busBeforePostPublish = emittedBusEvents.filter(e => e.sessionId === bootId && e.kind === 'status').length;
            replacementInst.lifecyclePort?.status(bootId, 'idle', 'generating', 'fsm_state', 'claude-cli');
            expect(emittedBusEvents.filter(e => e.sessionId === bootId && e.kind === 'status').length).toBe(busBeforePostPublish + 1);
            replacementInst.lifecyclePort?.signal(bootId, {
                providerType: 'claude-cli',
                workspace: censusWs,
                runtimeSettings: replacementInst.settings,
                signal: { ruleId: 'post-publish-rule', kind: 'background_hold', params: { marker: 'hold' }, detectedAt: Date.now() },
            });
            expect(queuedCoordinatorNotices).toHaveLength(1);
            const teBeforePostPublish = observedTurnEvidence.length;
            replacementInst.turnEvidencePort?.observe({
                kind: 'turn_end',
                sessionId: bootId,
                observedBy: 'cli_fsm',
                source: 'fsm_edge',
                at: Date.now(),
            } as any);
            expect(observedTurnEvidence.length).toBe(teBeforePostPublish + 1);
        } finally {
            delete (globalThis as any).__pbResolveCensusStart;
            releaseFinalCensus();
            bindMeshNoticeRuntime(null);
            unsubscribeSignalBridge();
            unsubscribeBusAudit();
            censusCliManager.detachAll();
            await new Promise<void>((resolve) => censusServer.close(() => resolve()));
            unregisterMeshCoordinator(bootId);
            unregisterMeshCoordinator(competingId);
            if (prevCfg === undefined) delete process.env.ADHDEV_CONFIG_DIR;
            else process.env.ADHDEV_CONFIG_DIR = prevCfg;
            rmSync(censusDir, { recursive: true, force: true });
        }
    }
});
