// ---------------------------------------------------------------------------
// worktree-discard-archive — verified git-bundle archive taken BEFORE a stale
// (unmerged / blocked_review) worktree is discarded, plus the staleness gate.
//
// Used by both discard surfaces of mesh_cleanup_worktree_nodes:
//   - discard_stale on a registered node  (worktree-stale-discard.ts)
//   - discard_stale on an unregistered worktree `path`
//     (unregistered-worktree-cleanup.ts)
//
// Contract: nothing destructive happens unless createVerifiedWorktreeArchive()
// returned ok:true — every bundle was written AND `git bundle verify` passed.
// Any failure is reported as `discard_archive_failed`; the caller must refuse.
// ---------------------------------------------------------------------------
import * as fs from 'fs';
import { join } from 'path';
import { gitChildEnv } from '../git/git-locale.js';
import { getConfigDir } from '../config/config.js';
import { assertTestStorageIsolated } from '@adhdev/session-host-core';

/** A branch is "stale" only when its tip commit is at least this old. */
export const DISCARD_STALE_MIN_AGE_DAYS = 14;
export const DISCARD_STALE_MIN_AGE_MS = DISCARD_STALE_MIN_AGE_DAYS * 24 * 60 * 60 * 1000;

export type GitRunner = (args: string[], cwd: string) => Promise<string>;

export async function defaultGitRunner(args: string[], cwd: string): Promise<string> {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const { stdout } = await promisify(execFile)('git', args, {
        cwd, encoding: 'utf8', timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, env: gitChildEnv(),
    });
    return String(stdout || '');
}

/** `<adhdev config dir>/archive/discarded-worktrees/<meshId>/` (created lazily). */
export function getDiscardedWorktreeArchiveDir(meshId: string): string {
    const safeMesh = String(meshId || 'mesh').replace(/[^A-Za-z0-9._-]+/g, '_') || 'mesh';
    const dir = join(getConfigDir(), 'archive', 'discarded-worktrees', safeMesh);
    assertTestStorageIsolated(dir);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
}

export interface TipAge {
    ok: boolean;
    /** Committer date of the tip commit, epoch ms. */
    committedAtMs?: number;
    ageMs?: number;
    ageDays?: number;
    error?: string;
}

/** Committer-date age of a commit-ish (`HEAD` inside a worktree, or a branch in the source repo). */
export async function getTipAge(runGit: GitRunner, cwd: string, rev: string, nowMs: number): Promise<TipAge> {
    try {
        const out = (await runGit(['log', '-1', '--format=%ct', rev], cwd)).trim();
        const seconds = Number(out);
        if (!out || !Number.isFinite(seconds) || seconds <= 0) {
            return { ok: false, error: `could not read committer date of '${rev}'` };
        }
        const committedAtMs = seconds * 1000;
        const ageMs = Math.max(0, nowMs - committedAtMs);
        return { ok: true, committedAtMs, ageMs, ageDays: Math.floor(ageMs / 86_400_000) };
    } catch (e: any) {
        return { ok: false, error: `could not read committer date of '${rev}': ${e?.message || e}` };
    }
}

/** First of origin/<current>, origin/main, origin/master, <current>, main, master that resolves. */
export async function resolveDefaultRef(runGit: GitRunner, repoRoot: string): Promise<string | undefined> {
    let current = '';
    try { current = (await runGit(['branch', '--show-current'], repoRoot)).trim(); } catch { /* fall through */ }
    const candidates = [
        ...(current ? [`origin/${current}`] : []),
        'origin/main', 'origin/master',
        ...(current ? [current] : []),
        'main', 'master',
    ];
    const seen = new Set<string>();
    for (const ref of candidates) {
        if (seen.has(ref)) continue;
        seen.add(ref);
        try {
            await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repoRoot);
            return ref;
        } catch { /* try next */ }
    }
    return undefined;
}

/**
 * May `refs/heads/<branch>` be force-deleted? Only when its CURRENT tip is the commit we archived/proved
 * (`coveredSha`) or is already contained in the default ref. A branch that moved after the worktree's HEAD was
 * read (or that never matched it) would otherwise lose commits no bundle holds.
 */
export async function branchTipCoveredForDelete(
    runGit: GitRunner, repoRoot: string, branch: string, coveredSha: string | undefined, defaultRef: string | undefined,
): Promise<{ ok: true } | { ok: false; reason: string }> {
    let tip = '';
    try { tip = (await runGit(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], repoRoot)).trim(); } catch { return { ok: true }; }
    if (!tip) return { ok: false, reason: 'branch_tip_unresolved_preserved' };
    if (coveredSha && tip === coveredSha.trim()) return { ok: true };
    if (defaultRef) {
        try { await runGit(['merge-base', '--is-ancestor', tip, defaultRef], repoRoot); return { ok: true }; } catch { /* not contained */ }
    }
    return { ok: false, reason: 'branch_tip_not_archived_preserved' };
}

export interface ArchiveBundleRecord {
    kind: 'worktree' | 'submodule';
    /** Submodule path relative to the worktree (kind === 'submodule'). */
    submodulePath?: string;
    file: string;
    range: string;
    verified: true;
}

export interface WorktreeArchiveResult {
    ok: true;
    dir: string;
    manifest: string;
    bundles: ArchiveBundleRecord[];
    commitsAhead: number;
    headSha?: string;
    defaultRef: string;
}

export interface WorktreeArchiveFailure {
    ok: false;
    code: 'discard_archive_failed';
    error: string;
}

export interface WorktreeArchiveInput {
    meshId: string;
    /** Registered node id, or a label for an unregistered path. */
    label: string;
    nodeId?: string;
    path?: string;
    branch?: string | null;
    /** Source (base) repository root. */
    repoRoot: string;
    /** Worktree directory (may be missing for a ghost node). */
    workspace?: string;
    overriddenReason: string;
    nowMs: number;
    runGit?: GitRunner;
    /** Test hook: override the archive directory. */
    archiveDir?: string;
}

function safeName(value: string): string {
    return String(value || 'worktree').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'worktree';
}

/**
 * Bundle `<defaultRef>..<branch|HEAD>` (skipped when empty) plus, for every
 * initialized submodule whose HEAD is not contained in its origin/main|HEAD,
 * a bundle of that submodule's unpublished commits; verify each; write a
 * manifest. Returns ok:false (nothing removed by the caller) on any failure.
 */
export async function createVerifiedWorktreeArchive(input: WorktreeArchiveInput): Promise<WorktreeArchiveResult | WorktreeArchiveFailure> {
    const runGit = input.runGit ?? defaultGitRunner;
    const fail = (error: string): WorktreeArchiveFailure => ({ ok: false, code: 'discard_archive_failed', error });
    try {
        const defaultRef = await resolveDefaultRef(runGit, input.repoRoot);
        if (!defaultRef) return fail('no default ref (origin/main, origin/master, main, master) is available to archive against');

        const workspaceExists = !!input.workspace && fs.existsSync(input.workspace);
        const branch = typeof input.branch === 'string' ? input.branch.trim() : '';

        // Resolve the tip we are about to destroy.
        let headSha = '';
        if (workspaceExists) {
            headSha = (await runGit(['rev-parse', 'HEAD'], input.workspace!)).trim();
        } else if (branch) {
            try { headSha = (await runGit(['rev-parse', '--verify', `${branch}^{commit}`], input.repoRoot)).trim(); } catch { headSha = ''; }
        }

        let commitsAhead = 0;
        if (headSha) {
            commitsAhead = Number((await runGit(['rev-list', '--count', `${defaultRef}..${headSha}`], input.repoRoot)).trim());
            if (!Number.isFinite(commitsAhead)) return fail('could not count commits ahead of the default ref');
        }

        const dir = input.archiveDir ?? getDiscardedWorktreeArchiveDir(input.meshId);
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
        const stem = `${safeName(input.label)}-${input.nowMs}`;
        const bundles: ArchiveBundleRecord[] = [];

        if (commitsAhead > 0) {
            const file = join(dir, `${stem}.bundle`);
            let cwd = input.repoRoot;
            let range = `${defaultRef}..${branch}`;
            let branchTip = '';
            if (branch) {
                try { branchTip = (await runGit(['rev-parse', '--verify', `refs/heads/${branch}^{commit}`], input.repoRoot)).trim(); } catch { branchTip = ''; }
            }
            if (!(branch && branchTip && branchTip === headSha)) {
                if (!workspaceExists) return fail('branch tip is not resolvable in the source repo and the worktree directory is missing');
                cwd = input.workspace!;
                range = `${defaultRef}..HEAD`;
            }
            await runGit(['bundle', 'create', file, range], cwd);
            await runGit(['bundle', 'verify', file], input.repoRoot);
            bundles.push({ kind: 'worktree', file, range, verified: true });
        }

        if (workspaceExists) {
            const status = await runGit(['submodule', 'status', '--recursive'], input.workspace!);
            for (const line of status.split('\n')) {
                const trimmed = line.trimEnd();
                if (!trimmed) continue;
                // '-' = uninitialized: no local commits exist to lose.
                if (trimmed.startsWith('-')) continue;
                const match = /^[ +U]?[0-9a-f]{7,64}\s+(\S.*?)(?:\s+\(.*\))?$/.exec(trimmed);
                if (!match) return fail(`unparseable submodule status line: ${trimmed}`);
                const subPath = match[1];
                const subDir = join(input.workspace!, subPath);
                if (!fs.existsSync(subDir)) continue;
                const subHead = (await runGit(['rev-parse', 'HEAD'], subDir)).trim();
                let baseRef: string | undefined;
                for (const ref of ['origin/main', 'origin/HEAD']) {
                    try { await runGit(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], subDir); baseRef = ref; break; } catch { /* next */ }
                }
                if (baseRef) {
                    let contained = false;
                    try { await runGit(['merge-base', '--is-ancestor', subHead, baseRef], subDir); contained = true; } catch { contained = false; }
                    if (contained) continue;
                }
                const file = join(dir, `${stem}.sub-${safeName(subPath)}.bundle`);
                const range = baseRef ? `${baseRef}..HEAD` : 'HEAD';
                await runGit(['bundle', 'create', file, range], subDir);
                await runGit(['bundle', 'verify', file], subDir);
                bundles.push({ kind: 'submodule', submodulePath: subPath, file, range, verified: true });
            }
        }

        const manifest = join(dir, `${stem}.manifest.json`);
        fs.writeFileSync(manifest, JSON.stringify({
            nodeId: input.nodeId,
            path: input.path,
            branch: branch || null,
            headSha: headSha || null,
            defaultRef,
            commitsAhead,
            submoduleBundles: bundles.filter(b => b.kind === 'submodule').map(b => ({ submodulePath: b.submodulePath, file: b.file, range: b.range })),
            bundles: bundles.map(b => ({ kind: b.kind, file: b.file, range: b.range, submodulePath: b.submodulePath })),
            createdAt: new Date(input.nowMs).toISOString(),
            overriddenReason: input.overriddenReason,
        }, null, 2), { mode: 0o600 });

        return { ok: true, dir, manifest, bundles, commitsAhead, ...(headSha ? { headSha } : {}), defaultRef };
    } catch (e: any) {
        return fail(`archive failed: ${e?.message || e}`);
    }
}
