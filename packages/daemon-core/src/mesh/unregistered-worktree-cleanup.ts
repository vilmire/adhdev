// ---------------------------------------------------------------------------
// unregistered-worktree-cleanup — remove / discover git worktrees of a local
// BASE mesh node that are NOT registered as mesh nodes (created by hand, left
// over). mesh_cleanup_worktree_nodes `path` argument; runs on the machine of the
// daemon that receives the call.
//
// Safety: the path must appear in `git worktree list --porcelain` of a local
// base node's repo, must not be a registered node workspace, the main working
// tree, the process cwd (or contain it), hold a live session, be dirty
// (submodules included) or have stashes. A contained branch (HEAD reachable
// from, or patch-equivalent to, the default ref) is removed outright; anything
// else needs discard_stale + the 14-day staleness rule + a verified archive.
// ---------------------------------------------------------------------------
import * as fs from 'fs';
import { join, resolve as pathResolve, sep as pathSep } from 'path';
import { daemonIdsEquivalent, readText } from '@adhdev/mesh-shared';
import { getMachineId } from '../config/config.js';
import { getSessionHostSurfaceKind } from '../session-host/runtime-surface.js';
import { meshRecord } from './mesh-record.js';
import { checkWorktreeChangesPatchEquivalentInRef } from './mesh-refine-patch-equivalence.js';
import {
    branchTipCoveredForDelete,
    createVerifiedWorktreeArchive,
    defaultGitRunner,
    DISCARD_STALE_MIN_AGE_DAYS,
    DISCARD_STALE_MIN_AGE_MS,
    getTipAge,
    resolveDefaultRef,
    type GitRunner,
} from './worktree-discard-archive.js';

export const UNREGISTERED_DISCOVERY_LIMIT = 50;

export interface UnregisteredWorktreeInfo {
    path: string;
    branch: string | null;
    head: string;
    contained: boolean;
    containedBy?: 'ancestor' | 'patch_equivalent';
    ageDays?: number;
    tipCommittedAt?: string;
    /** Machine label: the base node whose repo owns this worktree (and its daemon). Route path cleanup via this node_id. */
    baseNodeId?: string;
    daemonId?: string;
}

export interface UnregisteredWorktreeOptions {
    mesh: any;
    nowMs: number;
    runGit?: GitRunner;
    /** Live session inventory; undefined = unavailable (refuse fail-closed). */
    sessions?: any[];
    processCwd?: string;
    localDaemonId?: string;
    listWorktrees?: (repoRoot: string) => Promise<Array<{ path: string; head: string; branch: string | null; bare: boolean }>>;
    archiveDir?: string;
    deleteBranch?: (repoRoot: string, branch: string, safeDeleteOnly: boolean) => Promise<{ deleted: boolean; reason: string }>;
}

/** Absolute path with symlinks resolved on the nearest existing ancestor (the path itself may be gone). */
function norm(p: string): string {
    const r = pathResolve(p);
    let head = r;
    const tail: string[] = [];
    for (;;) {
        try { return join(fs.realpathSync(head), ...tail.reverse()); } catch { /* climb */ }
        const parent = pathResolve(head, '..');
        if (parent === head) return r;
        tail.push(head.slice(parent.length).replace(/^[\\/]+/, ''));
        head = parent;
    }
}

interface LocalBaseRepo { repo: string; nodeId?: string; daemonId?: string }

/** Base repos that live on THIS daemon's machine (judged against the receiving daemon's own id, never the sender's). */
function localBaseRepos(mesh: any, localDaemonId: string): LocalBaseRepo[] {
    const out: LocalBaseRepo[] = [];
    const seen = new Set<string>();
    for (const n of Array.isArray(mesh?.nodes) ? mesh.nodes : []) {
        if (n?.isLocalWorktree === true) continue;
        const daemonId = typeof n?.daemonId === 'string' ? n.daemonId.trim() : '';
        if (daemonId && localDaemonId && !daemonIdsEquivalent(daemonId, localDaemonId)) continue;
        const repo = (typeof n?.repoRoot === 'string' && n.repoRoot.trim()) || (typeof n?.workspace === 'string' && n.workspace.trim()) || '';
        if (!repo || !fs.existsSync(repo)) continue;
        const key = norm(repo);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ repo, ...(typeof n?.id === 'string' ? { nodeId: n.id } : {}), ...(daemonId ? { daemonId } : {}) });
    }
    return out;
}

function registeredWorkspaces(mesh: any): Set<string> {
    const set = new Set<string>();
    for (const n of Array.isArray(mesh?.nodes) ? mesh.nodes : []) {
        if (typeof n?.workspace === 'string' && n.workspace.trim()) set.add(norm(n.workspace));
    }
    return set;
}

async function resolveListWorktrees(opts: UnregisteredWorktreeOptions) {
    if (opts.listWorktrees) return opts.listWorktrees;
    return (await import('../git/git-worktree.js')).listWorktrees;
}

function resolveLocalDaemonId(opts: UnregisteredWorktreeOptions): string {
    if (opts.localDaemonId !== undefined) return opts.localDaemonId;
    try { return readText(getMachineId()) || ''; } catch { return ''; }
}

async function inspectWorktree(
    runGit: GitRunner, repoRoot: string, entry: { path: string; head: string; branch: string | null }, defaultRef: string | undefined, nowMs: number,
): Promise<UnregisteredWorktreeInfo> {
    const info: UnregisteredWorktreeInfo = { path: entry.path, branch: entry.branch, head: entry.head, contained: false };
    if (defaultRef && entry.head) {
        try {
            await runGit(['merge-base', '--is-ancestor', entry.head, defaultRef], repoRoot);
            info.contained = true; info.containedBy = 'ancestor';
        } catch {
            try {
                const commit = (await runGit(['rev-parse', '--verify', `${defaultRef}^{commit}`], repoRoot)).trim();
                const res = await checkWorktreeChangesPatchEquivalentInRef(repoRoot, commit, entry.head);
                if (res.contained) { info.contained = true; info.containedBy = 'patch_equivalent'; }
            } catch { /* stays uncontained (conservative) */ }
        }
    }
    if (entry.head) {
        const age = await getTipAge(runGit, repoRoot, entry.head, nowMs);
        if (age.ok) { info.ageDays = age.ageDays; info.tipCommittedAt = new Date(age.committedAtMs!).toISOString(); }
    }
    return info;
}

/** Unregistered worktrees of local base repos (bounded). Never throws. */
export async function discoverUnregisteredWorktrees(opts: UnregisteredWorktreeOptions): Promise<UnregisteredWorktreeInfo[]> {
    const runGit = opts.runGit ?? defaultGitRunner;
    const result: UnregisteredWorktreeInfo[] = [];
    try {
        const list = await resolveListWorktrees(opts);
        const registered = registeredWorkspaces(opts.mesh);
        for (const base of localBaseRepos(opts.mesh, resolveLocalDaemonId(opts))) {
            const repoRoot = base.repo;
            let entries;
            try { entries = await list(repoRoot); } catch { continue; }
            const defaultRef = await resolveDefaultRef(runGit, repoRoot);
            const mainPath = norm(repoRoot);
            for (const [idx, entry] of entries.entries()) {
                if (result.length >= UNREGISTERED_DISCOVERY_LIMIT) return result;
                if (idx === 0 || entry.bare || norm(entry.path) === mainPath || registered.has(norm(entry.path))) continue;
                if (!fs.existsSync(entry.path)) continue;
                const info = await inspectWorktree(runGit, repoRoot, entry, defaultRef, opts.nowMs);
                if (base.nodeId) info.baseNodeId = base.nodeId;
                if (base.daemonId) info.daemonId = base.daemonId;
                result.push(info);
            }
        }
    } catch { /* discovery is advisory */ }
    return result;
}

export interface UnregisteredCleanupEntry {
    path: string;
    kind: 'unregistered_worktree';
    candidate: boolean;
    reasonCode: string;
    detail?: string;
    branch?: string | null;
    head?: string;
    contained?: boolean;
    containedBy?: 'ancestor' | 'patch_equivalent';
    ageDays?: number;
    tipCommittedAt?: string;
    /** Execution would require discard_stale (HEAD not contained). */
    needsDiscardStale?: boolean;
    discard?: { requested: boolean; discarded?: boolean; archive?: { dir: string; bundles: string[]; manifest: string; commitsAhead: number }; minAgeDays: number };
    execution?: { attempted: true; success: boolean; code?: string; error?: string; removed?: boolean; branchRefDeleted?: boolean; branchRefReason?: string };
}

export async function runUnregisteredWorktreeCleanup(
    opts: UnregisteredWorktreeOptions & { path: string; execute: boolean; discardStale: boolean },
): Promise<UnregisteredCleanupEntry> {
    const runGit = opts.runGit ?? defaultGitRunner;
    const meshId = String(opts.mesh?.id || opts.mesh?.name || '');
    const target = norm(opts.path);
    const refuse = (reasonCode: string, detail: string, extra: Partial<UnregisteredCleanupEntry> = {}): UnregisteredCleanupEntry =>
        ({ path: opts.path, kind: 'unregistered_worktree', candidate: false, reasonCode, detail, ...extra });

    // Find the owning local base repo + git's own worktree entry.
    const list = await resolveListWorktrees(opts);
    let owner: { repoRoot: string; entry: { path: string; head: string; branch: string | null; bare: boolean }; isMain: boolean } | undefined;
    for (const { repo: repoRoot } of localBaseRepos(opts.mesh, resolveLocalDaemonId(opts))) {
        let entries;
        try { entries = await list(repoRoot); } catch { continue; }
        const idx = entries.findIndex(e => norm(e.path) === target);
        if (idx >= 0) { owner = { repoRoot, entry: entries[idx], isMain: idx === 0 || entries[idx].bare || norm(repoRoot) === target }; break; }
    }
    if (owner?.isMain) {
        return refuse('unregistered_path_main_worktree', 'Path is the main working tree of the repository; it is never removed.');
    }
    if (registeredWorkspaces(opts.mesh).has(target)) {
        return refuse('unregistered_path_registered_node', 'Path is the workspace of a registered mesh node; use node_id instead.');
    }
    if (!owner) {
        return refuse('unregistered_path_not_a_worktree', 'Path is not listed by `git worktree list` of any local base node repository of this mesh.');
    }
    const { repoRoot, entry } = owner;

    const cwd = norm(opts.processCwd ?? process.cwd());
    if (cwd === target || cwd.startsWith(target + pathSep)) {
        return refuse('unregistered_path_cwd_reference', 'Path is (or contains) the current process working directory.');
    }

    if (opts.sessions === undefined) {
        return refuse('unregistered_path_live_session', 'Session inventory unavailable; refusing without a liveness check (fail-closed).');
    }
    const liveSession = opts.sessions.find(rec => {
        const ws = typeof rec?.workspace === 'string' ? rec.workspace.trim() : '';
        if (!ws) return false;
        const w = norm(ws);
        return (w === target || w.startsWith(target + pathSep)) && getSessionHostSurfaceKind(rec) === 'live_runtime';
    });
    if (liveSession) {
        return refuse('unregistered_path_live_session', 'A live session is attached to this worktree path.');
    }

    if (!fs.existsSync(entry.path)) {
        return refuse('unregistered_path_not_a_worktree', 'Worktree directory is missing (stale git registration); run `git worktree prune` in the source repo.');
    }
    try {
        if ((await runGit(['status', '--porcelain'], entry.path)).trim()) {
            return refuse('unregistered_path_dirty', 'Worktree has uncommitted or untracked changes (submodules included).');
        }
        if ((await runGit(['stash', 'list'], entry.path)).trim()) {
            return refuse('unregistered_path_stash_present', 'Worktree has stash entries.');
        }
    } catch (e: any) {
        return refuse('unregistered_path_probe_failed', `Git probe failed (fail-closed): ${e?.message || e}`);
    }

    const defaultRef = await resolveDefaultRef(runGit, repoRoot);
    const info = await inspectWorktree(runGit, repoRoot, entry, defaultRef, opts.nowMs);
    const planned: UnregisteredCleanupEntry = {
        path: opts.path, kind: 'unregistered_worktree', candidate: true, reasonCode: 'candidate',
        branch: info.branch, head: info.head, contained: info.contained,
        ...(info.containedBy ? { containedBy: info.containedBy } : {}),
        ...(info.ageDays !== undefined ? { ageDays: info.ageDays } : {}),
        ...(info.tipCommittedAt ? { tipCommittedAt: info.tipCommittedAt } : {}),
        needsDiscardStale: !info.contained,
        detail: info.contained
            ? `HEAD is contained in ${defaultRef} (${info.containedBy}); removal needs no discard.`
            : 'HEAD is NOT contained in the default ref; removal needs discard_stale (age >= ' + DISCARD_STALE_MIN_AGE_DAYS + 'd) and a verified archive.',
        discard: { requested: opts.discardStale, minAgeDays: DISCARD_STALE_MIN_AGE_DAYS },
    };
    if (!opts.execute) return planned;

    const failExec = (code: string, error: string): UnregisteredCleanupEntry => {
        planned.execution = { attempted: true, success: false, code, error };
        return planned;
    };

    let archiveInfo: { dir: string; bundles: string[]; manifest: string; commitsAhead: number } | undefined;
    if (!info.contained) {
        if (!opts.discardStale) {
            planned.candidate = false;
            planned.reasonCode = 'unregistered_path_uncontained_requires_discard_stale';
            planned.detail = 'HEAD is not contained in the default ref; pass discard_stale:true to archive and discard it.';
            return planned;
        }
        if (info.ageDays === undefined || opts.nowMs - Date.parse(info.tipCommittedAt!) < DISCARD_STALE_MIN_AGE_MS) {
            return failExec('discard_not_stale', info.ageDays === undefined
                ? 'Cannot prove the branch is stale (tip date unreadable).'
                : `Branch tip is ${info.ageDays} day(s) old; discard requires at least ${DISCARD_STALE_MIN_AGE_DAYS}.`);
        }
        const archive = await createVerifiedWorktreeArchive({
            meshId, label: entry.branch || entry.path.split(/[\\/]/).pop() || 'worktree', path: entry.path, branch: entry.branch,
            repoRoot, workspace: entry.path, overriddenReason: 'uncontained_unregistered_worktree', nowMs: opts.nowMs,
            runGit, archiveDir: opts.archiveDir,
        });
        if (archive.ok === false) return failExec(archive.code, archive.error);
        archiveInfo = { dir: archive.dir, bundles: archive.bundles.map(b => b.file), manifest: archive.manifest, commitsAhead: archive.commitsAhead };
        planned.discard = { ...planned.discard!, archive: archiveInfo };
    }

    // git refuses to remove worktrees containing submodules without --force; the
    // tree was just verified clean (submodules included), so --force loses nothing.
    const hasSubmodules = fs.existsSync(join(entry.path, '.gitmodules'));
    try {
        await runGit(['worktree', 'remove', ...(hasSubmodules ? ['--force'] : []), entry.path], repoRoot);
    } catch (e: any) {
        return failExec('unregistered_path_remove_failed', `git worktree remove failed: ${e?.stderr || e?.message || e}`);
    }

    let branchRefDeleted: boolean | undefined;
    let branchRefReason: string | undefined;
    // Containment was proven (ancestor / patch-equivalence) for the worktree HEAD, or the archive holds it.
    // Delete the branch ref only if its current tip is that same commit (or already in the default ref).
    const covered = entry.branch
        ? await branchTipCoveredForDelete(runGit, repoRoot, entry.branch, entry.head, await resolveDefaultRef(runGit, repoRoot))
        : { ok: true as const };
    if (covered.ok === false) {
        branchRefDeleted = false; branchRefReason = covered.reason;
    } else if (entry.branch) {
        const del = opts.deleteBranch
            ? await opts.deleteBranch(repoRoot, entry.branch, false)
            : await (await import('../git/git-worktree.js')).deleteBranchRef(repoRoot, entry.branch, { safeDeleteOnly: false });
        branchRefDeleted = del.deleted; branchRefReason = del.reason;
    }

    try {
        meshRecord(meshId, 'worktree_directory_removed', {
            payload: {
                source: 'unregistered_worktree_cleanup',
                workspace: entry.path,
                worktreeBranch: entry.branch || undefined,
                forced: hasSubmodules ? true : false,
                contained: info.contained,
                ...(archiveInfo ? { discarded: true, archivePath: archiveInfo.dir, overriddenReason: 'uncontained_unregistered_worktree' } : {}),
            },
        }, { local: true });
    } catch { /* best-effort */ }

    if (archiveInfo) planned.discard = { ...planned.discard!, discarded: true };
    planned.execution = {
        attempted: true, success: true, removed: true,
        ...(branchRefDeleted !== undefined ? { branchRefDeleted } : {}),
        ...(branchRefReason ? { branchRefReason } : {}),
    };
    return planned;
}
