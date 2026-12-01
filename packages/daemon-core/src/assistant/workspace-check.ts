/**
 * `workspace_check` — a fresh, read-only look at a project's registered checkout on every machine,
 * for an assistant that has no shell (live case 2026-12-01: a host node pointed at a deleted
 * folder and finding that took several worker tasks).
 *
 * It reuses the existing `git_status` / `git_remote_url` commands: in-process for a node this
 * daemon serves, over the existing mesh dispatch for a member daemon. No shell, no write, no
 * upstream fetch. Output is enum codes + counts + the registered path + a sanitized GitHub
 * identity — never file names, file contents, error text or a remote URL.
 *
 * An unreachable or silent machine is `unknown`, never `ok`.
 */
import { daemonIdsEquivalent, withStatusProbeMarker } from '@adhdev/mesh-shared';
import { findMeshRelayAnswer } from '../commands/mesh-relay-result.js';
import type { LocalMeshEntry } from '../repo-mesh-types.js';
import { classifyWorkspaceGit, clipWorkspacePath, originIdentityOf, type WorkspaceIssueCode } from './workspace-health.js';

export interface WorkspaceCheckDeps {
    selfDaemonId: string;
    /** The router's own command, in-process. */
    execute(cmd: string, args: Record<string, unknown>): Promise<Record<string, any>>;
    /** The mesh dispatch to another daemon (absent: member nodes are `unknown`). */
    dispatch?(daemonId: string, cmd: string, args: Record<string, unknown>): Promise<unknown>;
}

/** The dependencies of a daemon's assistant ports (kept structural so this module never imports the verbs). */
export function workspaceCheckDeps(ports: {
    selfDaemonId(): string;
    execute: (cmd: string, args: Record<string, unknown>) => Promise<{ success: boolean; [key: string]: unknown }>;
    dispatchToDaemon?: (daemonId: string, command: string, args: Record<string, unknown>) => Promise<unknown>;
}): WorkspaceCheckDeps {
    return {
        selfDaemonId: ports.selfDaemonId(),
        execute: ports.execute,
        ...(ports.dispatchToDaemon ? { dispatch: ports.dispatchToDaemon } : {}),
    };
}

export type WorkspaceNodeUnknownReason = 'no_workspace' | 'no_mesh_transport' | 'unreachable' | 'timeout' | 'peer_unsupported' | 'git_probe_failed';

export interface WorkspaceCheckRow {
    node: string;
    machine: string | null;
    workspace: string;
    /** `ok` = checked and healthy; `issue` = `issue` says what; `unknown` = could not be checked (never read it as ok). */
    status: 'ok' | 'issue' | 'unknown';
    issue?: WorkspaceIssueCode;
    unknownReason?: WorkspaceNodeUnknownReason;
    exists: boolean | null;
    isGitRepo: boolean | null;
    branch?: string | null;
    expectedBranch?: string;
    upstream?: string | null;
    /** `fresh` = ahead/behind verified against a just-fetched upstream; otherwise it is against the last fetched ref. */
    upstreamStatus?: string;
    ahead?: number;
    behind?: number;
    dirty?: { staged: number; modified: number; untracked: number; deleted: number; renamed: number; conflicts: boolean };
    /** `github.com/owner/repo`, `non_github`, `none` or (peer too old / not asked) absent. */
    origin?: string;
}

export const WORKSPACE_CHECK_NODES_MAX = 40;
export const WORKSPACE_PROBE_TIMEOUT_MS = 20_000;
const CONCURRENCY = 4;

const text = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

class ProbeTimeout extends Error {}

async function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            p,
            new Promise<never>((_r, reject) => { timer = setTimeout(() => reject(new ProbeTimeout('probe timed out')), ms); (timer as { unref?: () => void }).unref?.(); }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

type Probe = { ok: true; git: Record<string, any>; remoteUrl?: string } | { ok: false; reason: WorkspaceNodeUnknownReason };

/** The git status inside a `git_status` answer, or a failure carrying a git reason → a not-a-repo status. */
function gitOf(answer: Record<string, any> | null): Record<string, any> | null {
    if (!answer) return null;
    if (answer.success === true && answer.status && typeof answer.status === 'object') return answer.status;
    if (answer.success === false && typeof answer.reason === 'string' && /^(not_git_repo|invalid_args|git_not_installed|timeout|git_command_failed)$/.test(answer.reason)) {
        return { isGitRepo: false, reason: answer.reason, error: text(answer.error) };
    }
    return null;
}

/**
 * The handler's own answer inside a relay answer. The relay envelope can itself say `success: true`
 * around a handler failure (`{success:true, result:{success:false, reason, …}}`), so prefer the first
 * level that carries the git payload (or a git failure reason) over the first level with a boolean.
 */
function relayAnswer(raw: unknown): Record<string, any> | null {
    let cursor: unknown = raw;
    for (let depth = 0; depth <= 4 && cursor && typeof cursor === 'object' && !Array.isArray(cursor); depth++) {
        const rec = cursor as Record<string, any>;
        if (gitOf(rec) || (typeof rec.success === 'boolean' && depth > 0 && !rec.result && !rec.payload)) return rec;
        cursor = rec.result && typeof rec.result === 'object' ? rec.result : rec.payload;
    }
    return findMeshRelayAnswer(raw) as Record<string, any> | null;
}

async function probeLocal(deps: WorkspaceCheckDeps, workspace: string): Promise<Probe> {
    let answer: Record<string, any>;
    try { answer = await withDeadline(deps.execute('git_status', { workspace, refreshUpstream: false }), WORKSPACE_PROBE_TIMEOUT_MS); }
    catch (e) { return { ok: false, reason: e instanceof ProbeTimeout ? 'timeout' : 'git_probe_failed' }; }
    const git = gitOf(answer);
    if (!git) return { ok: false, reason: 'git_probe_failed' };
    let remoteUrl: string | undefined;
    if (git.isGitRepo === true) {
        try {
            const r = await withDeadline(deps.execute('git_remote_url', { workspace }), 8_000);
            remoteUrl = r?.success === true ? text(r.remoteUrl) : '';
        } catch { remoteUrl = undefined; }
    }
    return { ok: true, git, ...(remoteUrl !== undefined ? { remoteUrl } : {}) };
}

async function probeMember(deps: WorkspaceCheckDeps, daemonId: string, workspace: string): Promise<Probe> {
    if (!deps.dispatch) return { ok: false, reason: 'no_mesh_transport' };
    const ask = async (cmd: string, args: Record<string, unknown>) => relayAnswer(
        await withDeadline(Promise.resolve(deps.dispatch!(daemonId, cmd, withStatusProbeMarker(args))), WORKSPACE_PROBE_TIMEOUT_MS),
    );
    let answer: Record<string, any> | null;
    try { answer = await ask('git_status', { workspace, refreshUpstream: false }); }
    catch (e) { return { ok: false, reason: e instanceof ProbeTimeout ? 'timeout' : 'unreachable' }; }
    if (!answer) return { ok: false, reason: 'unreachable' };
    const git = gitOf(answer);
    if (!git) return { ok: false, reason: /^unknown command/i.test(text(answer.error)) ? 'peer_unsupported' : 'unreachable' };
    let remoteUrl: string | undefined;
    if (git.isGitRepo === true) {
        try {
            const r = await ask('git_remote_url', { workspace });
            remoteUrl = r?.success === true ? text(r.remoteUrl) : undefined;
        } catch { remoteUrl = undefined; }
    }
    return { ok: true, git, ...(remoteUrl !== undefined ? { remoteUrl } : {}) };
}

function rowOf(node: any, label: string | null, workspace: string, probe: Probe): WorkspaceCheckRow {
    const base = { node: text(node?.id) || text(node?.nodeId), machine: label, workspace: clipWorkspacePath(workspace) };
    if (!probe.ok) return { ...base, status: 'unknown', unknownReason: probe.reason, exists: null, isGitRepo: null };
    const git = probe.git;
    const expected = text(node?.worktreeBranch);
    const issue = classifyWorkspaceGit(git, expected);
    // A transient git failure (timeout / spawn hiccup) says nothing about the checkout.
    if (git.isGitRepo === false && !issue) return { ...base, status: 'unknown', unknownReason: 'git_probe_failed', exists: null, isGitRepo: null };
    const missing = issue === 'workspace_missing';
    const row: WorkspaceCheckRow = {
        ...base,
        status: issue ? 'issue' : 'ok',
        ...(issue ? { issue } : {}),
        exists: missing ? false : issue === 'git_unavailable' ? null : true,
        isGitRepo: git.isGitRepo === true,
    };
    if (git.isGitRepo === true) {
        row.branch = text(git.branch) || null;
        if (expected) row.expectedBranch = expected;
        row.upstream = text(git.upstream) || null;
        row.upstreamStatus = text(git.upstreamStatus) || 'unknown';
        row.ahead = num(git.ahead);
        row.behind = num(git.behind);
        row.dirty = {
            staged: num(git.staged), modified: num(git.modified), untracked: num(git.untracked),
            deleted: num(git.deleted), renamed: num(git.renamed), conflicts: git.hasConflicts === true,
        };
        if (probe.remoteUrl !== undefined) row.origin = originIdentityOf(probe.remoteUrl);
    }
    return row;
}

/** Match a `machine` filter against a node's id, label or daemon id. */
function matchesMachine(filter: string, node: any, label: string | null): boolean {
    const f = filter.toLowerCase();
    return [text(node?.id), text(node?.nodeId), label ?? '', text(node?.daemonId), text(node?.machineNickname)]
        .some((v) => !!v && (v.toLowerCase() === f || daemonIdsEquivalent(v, filter)));
}

export async function checkMeshWorkspaces(
    deps: WorkspaceCheckDeps,
    mesh: Pick<LocalMeshEntry, 'nodes'>,
    opts: { machine?: string } = {},
): Promise<{ nodes: WorkspaceCheckRow[]; omittedNodes?: number; machineFilter?: string }> {
    const all = (mesh.nodes ?? []) as any[];
    const filter = text(opts.machine);
    const labelOf = (n: any): string | null => text(n?.machineNickname) || null;
    const selected = filter ? all.filter((n) => matchesMachine(filter, n, labelOf(n))) : all;
    const picked = selected.slice(0, WORKSPACE_CHECK_NODES_MAX);
    const rows: WorkspaceCheckRow[] = new Array(picked.length);
    let next = 0;
    const worker = async () => {
        for (let i = next++; i < picked.length; i = next++) {
            const node = picked[i]!;
            const workspace = text(node?.workspace);
            const label = labelOf(node);
            if (!workspace) { rows[i] = rowOf(node, label, '', { ok: false, reason: 'no_workspace' }); continue; }
            const daemonId = text(node?.daemonId);
            const local = !daemonId || !deps.selfDaemonId || daemonIdsEquivalent(daemonId, deps.selfDaemonId);
            const probe = local ? await probeLocal(deps, workspace) : await probeMember(deps, daemonId, workspace);
            rows[i] = rowOf(node, label, workspace, probe);
        }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, picked.length) }, worker));
    return {
        nodes: rows,
        ...(selected.length > picked.length ? { omittedNodes: selected.length - picked.length } : {}),
        ...(filter ? { machineFilter: filter.slice(0, 80) } : {}),
    };
}
