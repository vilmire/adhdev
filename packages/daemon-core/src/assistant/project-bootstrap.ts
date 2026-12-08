import { promisify } from 'node:util';
import { execFile, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { daemonIdsEquivalent, meshNodeIdMatches, readOptionalRecord } from '@adhdev/mesh-shared';
import { hasDurableBootstrapSubmittedReceipt } from './bootstrap-launch-target.js';
import { detectCredential } from './store-guards.js';
import { getConfigDir, getMachineNickname } from '../config/config.js';
import { normalizeRepoIdentity } from '../config/mesh-config-store.js';
import type { AssistantProjectPorts } from './assistant-project-ports.js';
import { withMeshLock } from './coordinator-lifecycle.js';

const runFile = promisify(execFile);
const HOUR = 60 * 60_000;
const ID = /^new-[a-f0-9]{64}$/;
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPO = /^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

type Git =
    | { mode: 'none' | 'local' }
    | { mode: 'github_new' | 'github_existing'; repository: string; visibility: 'private' | 'public' };
interface Plan {
    name: string;
    path: string;
    machine: string;
    daemonId: string;
    goal: string;
    stack: 'node-cli' | 'static-web';
    git: Git;
}
type Result = { success: boolean; [key: string]: unknown };
interface RecordEntry {
    id: string;
    plan: Plan;
    expiresAt: number;
    createdAt: number;
    state: 'pending' | 'approved' | 'discarded' | 'closed' | 'complete';
    parent: string;
    directory?: string;
    gitDirectory?: string;
    gitConfig?: string;
    remoteIntent?: boolean;
    remoteReady?: boolean;
    meshId?: string;
    coordinatorNodeId?: string;
    launchPending?: boolean;
    coordinatorSessionId?: string;
    taskAttempt?: number;
    result?: Result;
}
interface CoordinatorCheckpoint {
    sessionId?: string;
    launchPending: boolean;
    taskAttempt: number;
    starting(): void;
    launched(sessionId: string): void;
    refused(): void;
    advanceTaskAttempt(): number;
}
export interface BootstrapTarget {
    daemonId: string;
    nodeId: string;
    workspace: string;
    directoryKey: string;
}
export interface BootstrapExecution {
    start(meshId: string, goal: string, requestId: string, checkpoint: CoordinatorCheckpoint, target?: BootstrapTarget): Promise<Result>;
    github(git: Extract<Git, { repository: string }>, create: boolean): Promise<void> | void;
}

class BootstrapError extends Error {
    constructor(readonly code: string, message: string) { super(message); }
}
function fail(code: string, error: string): never { throw new BootstrapError(code, error); }
function failure(error: unknown, step: string): Result {
    return error instanceof BootstrapError
        ? { success: false, code: error.code, error: error.message, step }
        : { success: false, code: 'project_setup_failed', error: 'Project setup could not finish. Review the failed step before retrying.', step };
}
function stat(path: string) {
    return lstatSync(path, { throwIfNoEntry: false });
}
function directoryKey(path: string): string {
    const entry = stat(path);
    if (!entry?.isDirectory() || realpathSync(path) !== path) fail('unsafe_path', 'Choose an existing, direct folder on this machine.');
    return `${entry.dev}:${entry.ino}`;
}
function fileKey(path: string): string {
    const entry = stat(path);
    if (!entry?.isFile() || realpathSync(path) !== path) fail('project_git_changed', 'The local Git configuration changed.');
    return `${entry.dev}:${entry.ino}`;
}
function containsFolder(parent: string, child: string): boolean {
    const offset = relative(parent, child);
    return offset === '' || (offset !== '..' && !offset.startsWith(`..${sep}`) && !isAbsolute(offset));
}
function gitPlan(args: Record<string, unknown>): Git {
    const mode = args.git ?? 'none';
    if (mode === 'none' || mode === 'local') {
        if (mode === 'local' && args.gitConsent !== true) fail('git_consent_required', 'Ask whether to initialize local Git.');
        if (args.repository !== undefined || args.visibility !== undefined) fail('invalid_git_plan', 'Choose GitHub to specify a repository and visibility.');
        return { mode };
    }
    if (mode !== 'github_new' && mode !== 'github_existing') fail('invalid_git_plan', 'Choose no Git, local Git, or a GitHub repository.');
    if (args.gitConsent !== true) fail('git_consent_required', 'Ask whether to connect GitHub and initialize local Git.');
    const repository = text(args.repository);
    const visibility = args.visibility;
    if (!REPO.test(repository) || /\/(?:\.|\.\.|.*\.git)$/i.test(repository) || (visibility !== 'private' && visibility !== 'public')) {
        fail('invalid_git_plan', 'Provide the GitHub owner, repository name, and visibility.');
    }
    if (mode === 'github_new' && visibility !== 'private') fail('private_repository_required', 'New GitHub repositories can only be created privately here.');
    return { mode, repository: repository.toLowerCase(), visibility };
}
function files(plan: Plan): Record<string, string> {
    const app = plan.stack === 'node-cli'
        ? "console.log('Ready');\n"
        : "document.querySelector('main').textContent = 'Ready';\n";
    return {
        'README.md': `# ${plan.name}\n\n${plan.stack === 'node-cli' ? 'Run `node app.mjs`.' : 'Serve this folder with a local static server and open index.html.'}\n`,
        'package.json': JSON.stringify({ name: plan.name, private: true, scripts: { build: 'node --check app.mjs' } }, null, 2) + '\n',
        'app.mjs': app,
        ...(plan.stack === 'static-web' ? { 'index.html': '<!doctype html>\n<html lang="en"><meta charset="utf-8"><title>Starter</title><main></main><script type="module" src="./app.mjs"></script></html>\n' } : {}),
    };
}
function preview(plan: Plan) {
    const git = plan.git;
    const gitSummary = 'repository' in git
        ? `${git.mode === 'github_new' ? 'Create private GitHub repository' : 'Connect existing GitHub repository'} ${git.repository} (${git.visibility}). Initialize local Git. No fetch or push.`
        : git.mode === 'local' ? 'Initialize local Git. No remote.' : 'No Git.';
    return [
        `Machine: ${plan.machine}`, `Project: ${plan.name}`, `Folder: ${plan.path}`,
        `Stack: ${plan.stack === 'node-cli' ? 'Node.js CLI' : 'Static HTML and browser JavaScript'} (no dependencies)`,
        `Files: ${Object.keys(files(plan)).join(', ')}`, gitSummary,
        'Register the project and start its coordinator using the configured provider. The provider may write its local setup files. Automatic approvals are off.',
        'Use the approved folder only. Publishing, paid resources, and account changes require separate permission.',
        `First task: ${plan.goal}`,
    ].join('\n');
}
function localGit(path: string, ...args: string[]): string {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
    return execFileSync('git', args, {
        cwd: path, env: { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null' },
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 15_000, windowsHide: true,
    }).trim();
}

export async function runBootstrapGithub(git: Extract<Git, { repository: string }>, create: boolean): Promise<void> {
    // GitHub CLI uses the account already signed in by the owner. No credential
    // provisioning, browser launch, secret output, supervisor escalation or push.
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([key]) => !['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'].includes(key)));
    Object.assign(env, { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_HOST: 'github.com' });
    const run = (...args: string[]) => runFile('gh', args, {
        env, encoding: 'utf8', timeout: 20_000, windowsHide: true, maxBuffer: 64 * 1024,
    });
    try {
        if (create) await run('repo', 'create', git.repository, '--private');
        const response = await run('repo', 'view', `https://github.com/${git.repository}`, '--json', 'nameWithOwner,visibility,viewerPermission');
        const repo = JSON.parse(response.stdout);
        if (text(repo.nameWithOwner).toLowerCase() !== git.repository || text(repo.visibility).toLowerCase() !== git.visibility
            || !['ADMIN', 'MAINTAIN', 'WRITE'].includes(repo.viewerPermission)) throw new Error('repository mismatch');
    } catch {
        fail(create ? 'github_creation_unconfirmed' : 'github_permission_unverified', create
            ? 'GitHub creation could not be confirmed. Check the repository in GitHub before trying again.'
            : 'GitHub could not verify the repository, visibility, and write permission. Sign in or check access yourself in GitHub.');
    }
}

export class ProjectBootstrapStore {
    private readonly dir: string;
    private readonly configDir: string;

    constructor(configDir = getConfigDir(), private readonly now = Date.now) {
        this.configDir = configDir;
        this.dir = join(configDir, 'assistant', 'project-bootstrap');
    }

    private read(id: string): RecordEntry | undefined {
        if (!ID.test(id)) return;
        const path = join(this.dir, `${id}.json`);
        if (!stat(path)?.isFile()) return;
        const record = JSON.parse(readFileSync(path, 'utf8')) as RecordEntry;
        if (record.id !== id || !record.plan || !Number.isFinite(record.expiresAt)) fail('project_receipt_invalid', 'The project approval record could not be read.');
        return record;
    }

    private save(record: RecordEntry): void {
        mkdirSync(this.dir, { recursive: true, mode: 0o700 });
        const temporary = join(this.dir, `${record.id}-${randomUUID()}.tmp`);
        writeFileSync(temporary, JSON.stringify(record), { flag: 'wx', mode: 0o600, flush: true });
        renameSync(temporary, join(this.dir, `${record.id}.json`));
        if (process.platform !== 'win32') {
            const folder = openSync(this.dir, 'r');
            try { fsyncSync(folder); } finally { closeSync(folder); }
        }
    }

    private entries(): RecordEntry[] {
        if (!stat(this.dir)?.isDirectory()) return [];
        return readdirSync(this.dir).flatMap(name => {
            if (!name.endsWith('.json')) return [];
            try {
                const record = this.read(name.slice(0, -5));
                return record ? [record] : [];
            } catch { return []; }
        });
    }

    private status(record: RecordEntry): Result {
        if (record.state === 'discarded') return { success: true, result: 'discarded' };
        if (record.state === 'closed') return { ...record.result, success: false, result: 'closed' };
        if (record.state === 'pending' && this.now() >= record.expiresAt) return failure(new BootstrapError('project_plan_expired', 'The project plan expired. Request a new plan.'), 'approval');
        return record.result ?? { success: true, result: record.state === 'pending' ? 'awaiting_approval' : 'approved', id: record.id, preview: preview(record.plan) };
    }

    propose(ports: AssistantProjectPorts, sessionId: string, args: Record<string, unknown>): Result {
        try {
            const requestId = text(args.requestId);
            if (!/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) fail('invalid_request_id', 'Use a stable request ID for this project.');
            const daemonId = ports.selfDaemonId();
            const id = `new-${hash(JSON.stringify([sessionId, requestId]))}`;
            const prior = this.read(id);
            if (args.action === 'status') return prior ? this.status(prior) : { success: false, code: 'project_plan_not_found' };
            if (args.action !== 'propose' || args.startRequested !== true) fail('start_confirmation_required', 'Wait for the user to ask to start before proposing a project.');
            const name = text(args.name);
            const goal = text(args.goal);
            const stack = args.stack;
            if (!NAME.test(name) || !goal || goal.length > 1200 || detectCredential(goal) || (stack !== 'node-cli' && stack !== 'static-web')) {
                fail('invalid_project_plan', 'Provide a short project name, first task, and supported starter stack.');
            }
            const requestedPath = args.path === undefined ? join(homedir(), name) : text(args.path);
            const path = resolve(requestedPath);
            const hasControl = Array.from(path).some(character => character < ' ' || character.charCodeAt(0) === 127);
            if (!isAbsolute(requestedPath) || path !== requestedPath || hasControl) fail('unsafe_path', 'Use the absolute path of a new folder.');
            if (!daemonId || (args.targetDaemonId !== undefined && (typeof args.targetDaemonId !== 'string' || !daemonIdsEquivalent(args.targetDaemonId, daemonId)))) fail('machine_unavailable', 'Select the machine this assistant is running on.');
            const plan: Plan = { name, path, machine: getMachineNickname() || hostname(), daemonId, goal, stack, git: gitPlan(args) };
            if (prior) return JSON.stringify({ ...prior.plan, machine: plan.machine }) === JSON.stringify(plan)
                ? this.status(prior)
                : { success: false, code: 'project_request_conflict', error: 'This request already has a different plan.' };
            const pending = this.entries().filter(r => r.state === 'pending' && this.now() < r.expiresAt);
            if (pending.length >= 16) fail('project_plans_full', 'Review the open project plans before adding another.');
            const parent = directoryKey(dirname(path));
            if (stat(path)) fail('project_path_exists', 'That folder already exists. Choose a new folder or add the existing project.');
            const createdAt = this.now();
            const record: RecordEntry = { id, plan, createdAt, expiresAt: createdAt + HOUR, state: 'pending', parent };
            this.save(record);
            return this.status(record);
        } catch (error) {
            return failure(error, 'planning');
        }
    }

    list() {
        return this.entries().filter(r => r.state === 'approved' || (r.state === 'pending' && this.now() < r.expiresAt))
            .map(r => ({ id: r.id, name: r.plan.name, createdAt: new Date(r.createdAt).toISOString(), text: preview(r.plan), approved: r.state === 'approved', working: r.state === 'approved' && !r.result, error: r.result?.error }));
    }

    async resume(ports: AssistantProjectPorts, execution: BootstrapExecution): Promise<void> {
        for (const item of this.entries()) {
            if (item.state === 'approved' && !item.result) await this.resolve(ports, execution, item.id, 'resume');
        }
    }

    resolve(ports: AssistantProjectPorts, execution: BootstrapExecution, id: string, decision: 'apply' | 'discard' | 'retry' | 'resume'): Promise<Result> {
        return withMeshLock('assistant-project-bootstrap', async () => {
            const record = this.read(id);
            if (!record) return { success: false, code: 'project_plan_not_found' };
            if (record.state === 'complete' || record.state === 'discarded' || record.state === 'closed') return this.status(record);
            if (record.state === 'pending' && this.now() >= record.expiresAt) return this.status(record);
            if (decision === 'discard') {
                const approved = record.state === 'approved';
                record.state = approved ? 'closed' : 'discarded';
                this.save(record);
                return approved ? { success: true, result: 'closed' } : this.status(record);
            }
            if (decision === 'resume' && (record.state !== 'approved' || record.result)) return this.status(record);
            if (decision === 'apply' && record.state === 'approved') return this.status(record);
            if (decision === 'retry' && (record.state !== 'approved' || !record.result || record.result.success)) return this.status(record);
            record.state = 'approved';
            delete record.result;
            this.save(record);
            const result = await this.apply(record, ports, execution);
            if (result.success) record.state = 'complete';
            record.result = result;
            this.save(record);
            return result;
        });
    }

    private async apply(record: RecordEntry, ports: AssistantProjectPorts, execution: BootstrapExecution): Promise<Result> {
        const { plan } = record;
        const git = plan.git;
        const remote = 'repository' in git ? `https://github.com/${git.repository}.git` : undefined;
        const identity = normalizeRepoIdentity(remote ?? `local:${hash(plan.path)}`);
        const expectedMeshId = `mesh_${record.id.slice(4, 36)}`;
        let step = 'initialize';
        const progress = { initialized: false, buildVerified: false, registered: false };
        try {
            if (!daemonIdsEquivalent(ports.selfDaemonId(), plan.daemonId) || directoryKey(dirname(plan.path)) !== record.parent) {
                fail('project_target_changed', 'The approved machine or parent folder changed.');
            }
            for (let folder = dirname(plan.path); ; folder = dirname(folder)) {
                if (stat(join(folder, '.git'))) fail('project_path_inside_repo', 'Choose a folder outside an existing Git checkout.');
                if (dirname(folder) === folder) break;
            }
            const findMesh = () => {
                const matches = ports.listMeshes().filter(m => normalizeRepoIdentity(m.repoIdentity ?? '').toLowerCase() === identity
                    || m.nodes?.some(n => isAbsolute(n.workspace) && (containsFolder(n.workspace, plan.path) || containsFolder(plan.path, n.workspace))));
                if (matches.length > 1 || matches.some(m => m.id !== expectedMeshId || m.name !== plan.name || m.repoIdentity !== identity)) fail('project_exists', 'A project already uses this repository or folder.');
                return matches[0];
            };
            findMesh();
            if ('repository' in git && this.entries().some(other =>
                other.id !== record.id && other.remoteIntent && 'repository' in other.plan.git
                && other.plan.git.repository === git.repository && git.mode === 'github_new')) {
                fail('github_creation_unconfirmed', 'Another request already attempted to create this repository. Check its status in GitHub.');
            }
            if ('repository' in git && git.mode === 'github_existing' && !record.remoteReady) {
                step = 'github';
                await execution.github(git, false);
                record.remoteReady = true;
                this.save(record);
            }
            step = 'initialize';
            if (directoryKey(dirname(plan.path)) !== record.parent) fail('project_target_changed', 'The approved parent folder changed.');
            if (!record.directory) {
                if (stat(plan.path)) fail('project_path_exists', 'The approved folder is already in use.');
                // A crash before persisting ownership fails closed on the occupied folder.
                mkdirSync(plan.path, { mode: 0o700 });
                record.directory = directoryKey(plan.path);
                this.save(record);
            }
            if (directoryKey(plan.path) !== record.directory) fail('project_path_exists', 'The original project folder was replaced.');
            const coordinatorHandedOff = Boolean(record.coordinatorSessionId && record.directory && record.meshId && record.coordinatorNodeId);
            const taskAttempt = typeof record.taskAttempt === 'number' && Number.isSafeInteger(record.taskAttempt) && record.taskAttempt >= 0 ? record.taskAttempt : 0;
            const buildCheckpoint = (): CoordinatorCheckpoint => ({
                sessionId: record.coordinatorSessionId,
                launchPending: record.launchPending === true,
                taskAttempt,
                starting: () => { record.launchPending = true; this.save(record); },
                launched: (sessionId) => {
                    record.coordinatorSessionId = sessionId;
                    delete record.launchPending;
                    this.save(record);
                },
                refused: () => { delete record.launchPending; this.save(record); },
                advanceTaskAttempt: () => {
                    const next = (typeof record.taskAttempt === 'number' && Number.isSafeInteger(record.taskAttempt) && record.taskAttempt >= 0 ? record.taskAttempt : 0) + 1;
                    record.taskAttempt = next;
                    this.save(record);
                    return next;
                },
            });
            if (coordinatorHandedOff) {
                const mesh = findMesh();
                const nodes = mesh?.nodes ?? [];
                const attachedNode = mesh && mesh.id === record.meshId
                    ? nodes.find(n => meshNodeIdMatches({ id: n.id }, record.coordinatorNodeId)
                        && n.workspace === plan.path
                        && (!n.daemonId || daemonIdsEquivalent(n.daemonId, plan.daemonId)))
                    : undefined;
                const bindingIntact = Boolean(
                    attachedNode
                    && !nodes.some(n => n.workspace !== plan.path || (n.daemonId && !daemonIdsEquivalent(n.daemonId, plan.daemonId))),
                );
                if (bindingIntact && hasDurableBootstrapSubmittedReceipt(this.configDir, {
                    meshId: record.meshId!,
                    requestId: record.id,
                    sessionId: record.coordinatorSessionId!,
                    taskAttempt,
                    goal: plan.goal,
                })) {
                    progress.initialized = true;
                    progress.buildVerified = true;
                    progress.registered = true;
                    step = 'coordinator';
                    ports.relay?.openThread?.(record.meshId!);
                    return {
                        success: true,
                        result: 'complete',
                        workspace: plan.path,
                        meshId: record.meshId,
                        coordinatorSessionId: record.coordinatorSessionId,
                        taskQueued: false,
                        ...progress,
                    };
                }
            }
            if (!coordinatorHandedOff) {
                for (const [name, contents] of Object.entries(files(plan))) {
                    const path = join(plan.path, name);
                    const existing = stat(path);
                    if (!existing) writeFileSync(path, contents, { flag: 'wx', mode: 0o600, flush: true });
                    else if (!existing.isFile() || readFileSync(path, 'utf8') !== contents) fail('project_file_changed', 'A starter file changed. Its contents were preserved.');
                }
            }
            progress.initialized = true;
            step = 'build';
            if (!coordinatorHandedOff) {
                const nodeEnv = { ...process.env };
                delete nodeEnv.NODE_OPTIONS;
                execFileSync(process.execPath, ['--check', 'app.mjs'], { cwd: plan.path, env: nodeEnv, stdio: 'pipe', timeout: 15_000, windowsHide: true });
            }
            progress.buildVerified = true;
            if (git.mode !== 'none') {
                step = 'git';
                const dotGit = join(plan.path, '.git');
                const configFile = join(dotGit, 'config');
                if (!record.gitDirectory && !record.gitConfig && !stat(dotGit)) {
                    localGit(plan.path, 'init', '--initial-branch=main', '--template=');
                    record.gitDirectory = directoryKey(dotGit);
                    record.gitConfig = fileKey(configFile);
                    this.save(record);
                }
                const verifyLocalGit = (requireConfigIdentity = true) => {
                    if (directoryKey(plan.path) !== record.directory) fail('project_path_exists', 'The original project folder was replaced.');
                    if (!record.gitDirectory || !record.gitConfig
                        || !stat(dotGit)?.isDirectory() || directoryKey(dotGit) !== record.gitDirectory
                        || Boolean(stat(join(dotGit, 'commondir')))
                        || !stat(configFile)?.isFile() || realpathSync(configFile) !== configFile
                        || (requireConfigIdentity && fileKey(configFile) !== record.gitConfig)
                        || realpathSync(localGit(plan.path, 'rev-parse', '--absolute-git-dir')) !== dotGit
                        || realpathSync(resolve(plan.path, localGit(plan.path, 'rev-parse', '--git-common-dir'))) !== dotGit
                        || realpathSync(localGit(plan.path, 'rev-parse', '--show-toplevel')) !== plan.path) {
                        fail('project_git_changed', 'The local Git directory changed.');
                    }
                };
                verifyLocalGit();
                if ('repository' in git && remote) {
                    step = 'github';
                    if (!record.remoteReady) {
                        if (record.remoteIntent) fail('github_creation_unconfirmed', 'A previous GitHub creation was interrupted. Check the repository in GitHub.');
                        record.remoteIntent = true;
                        this.save(record);
                        await execution.github(git, true);
                        record.remoteReady = true;
                        this.save(record);
                    }
                    verifyLocalGit();
                    const boundGit = (...args: string[]) => localGit(plan.path, `--git-dir=${dotGit}`, `--work-tree=${plan.path}`, ...args);
                    const remotes = boundGit('remote');
                    if (!remotes) {
                        boundGit('remote', 'add', 'origin', remote);
                        // `git remote add` atomically replaces `.git/config` via `config.lock`; re-verify the bound repo and pin the new config inode.
                        verifyLocalGit(false);
                        if (localGit(plan.path, 'config', '--file', configFile, '--get', 'remote.origin.url') !== remote) {
                            fail('project_git_changed', 'The Git remotes changed. Existing remotes were preserved.');
                        }
                        record.gitConfig = fileKey(configFile);
                        this.save(record);
                    } else if (remotes !== 'origin' || localGit(plan.path, 'config', '--file', configFile, '--get', 'remote.origin.url') !== remote) {
                        fail('project_git_changed', 'The Git remotes changed. Existing remotes were preserved.');
                    }
                    verifyLocalGit();
                }
            }
            step = 'registration';
            if (directoryKey(plan.path) !== record.directory) fail('project_path_exists', 'The original project folder was replaced.');
            let mesh = findMesh();
            if (!mesh && record.meshId) fail('project_registration_changed', 'The previous project registration is missing.');
            if (!mesh) {
                const created = await ports.execute('create_mesh', {
                    name: plan.name, workspace: plan.path, repoIdentity: identity, repoRemoteUrl: remote,
                    defaultBranch: 'main', hostDaemonId: plan.daemonId, bootstrapId: expectedMeshId,
                });
                const id = text(readOptionalRecord(created.mesh)?.id);
                if (!created.success || id !== expectedMeshId) fail('project_registration_failed', 'Could not register the project.');
                mesh = findMesh();
            }
            if (!mesh) fail('project_registration_failed', 'Could not verify project registration.');
            record.meshId = mesh.id;
            this.save(record);
            if (!record.coordinatorNodeId && !mesh.nodes?.some(n => n.workspace === plan.path)) {
                const node = await ports.execute('add_mesh_node', {
                    meshId: record.meshId, workspace: plan.path, repoRoot: plan.path, daemonId: plan.daemonId,
                });
                if (!node.success) fail('project_registration_failed', 'Could not attach the folder to the project.');
                mesh = findMesh();
            }
            const nodes = mesh?.nodes ?? [];
            const attachedNode = nodes.find(n => (!record.coordinatorNodeId || n.id === record.coordinatorNodeId)
                && n.workspace === plan.path
                && (!n.daemonId || daemonIdsEquivalent(n.daemonId, plan.daemonId)));
            if (!attachedNode || nodes.some(n => n.workspace !== plan.path || (n.daemonId && !daemonIdsEquivalent(n.daemonId, plan.daemonId)))) {
                fail('project_registration_failed', 'Could not verify the attached folder.');
            }
            record.coordinatorNodeId = attachedNode.id;
            this.save(record);
            progress.registered = true;
            step = 'coordinator';
            if (directoryKey(plan.path) !== record.directory) fail('project_path_exists', 'The original project folder was replaced.');
            const started = await execution.start(
                record.meshId,
                plan.goal,
                record.id,
                buildCheckpoint(),
                { daemonId: plan.daemonId, nodeId: attachedNode.id, workspace: plan.path, directoryKey: record.directory },
            );
            if (!started.success) return { ...started, ...progress, step, meshId: record.meshId };
            return { ...started, result: 'complete', workspace: plan.path, meshId: record.meshId, ...progress };
        } catch (error) {
            return { ...failure(error, step), ...progress, ...(record.meshId ? { meshId: record.meshId } : {}) };
        }
    }
}
