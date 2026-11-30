// Shared bare-remote publication fixture for refine-rc28-publication*.test.ts. The original file ran 13 real-git publication cases serially in one vitest worker (~134s); it was split into two files that run in parallel workers. Helpers moved verbatim; no assertion changed.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runRefineMergeAndFinalizeLocked } from '../../src/commands/router-refine-merge.js';
import { bindPushDestination } from '../helpers/public-push-patterns.js';

export const dirs: string[] = [];
export const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export function commit(repo: string, text: string, name = 'file') {
    writeFileSync(join(repo, name), text); git(repo, 'add', name); git(repo, 'commit', '-qm', 'Fixture change');
    return git(repo, 'rev-parse', 'HEAD');
}
export function fixture(key = 'root') {
    const dir = mkdtempSync(join(tmpdir(), 'refine-rc28-')); dirs.push(dir);
    const repo = join(dir, 'repo'), bare = join(dir, 'remote.git'), workspace = join(dir, 'feature');
    mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main'); git(repo, 'init', '-q', '--bare', '-b', 'main', bare);
    git(repo, 'config', 'user.name', 'vilmire'); git(repo, 'config', 'user.email', 'vilmire@users.noreply.github.com');
    const base = commit(repo, 'base\n'); git(repo, 'remote', 'add', 'origin', bare); git(repo, 'push', '-qu', 'origin', 'main');
    bindPushDestination(repo, bare, key);
    git(repo, 'worktree', 'add', '-qb', 'feature', workspace, 'main');
    const target = commit(workspace, 'candidate\n');
    return { repo, bare, workspace, base, target, key };
}
export async function run(f: ReturnType<typeof fixture>, args: any = {}, beforePush?: () => void) {
    const calls: string[][] = [];
    const ctx: any = {
        meshId: 'fixture', nodeId: 'node', args: { mergeMode: 'ff-only', approvedTargetShas: { node: f.target }, approvedPublishShas: { [f.key]: [f.target] }, ...args },
        repoRoot: f.repo, node: { id: 'node', workspace: f.workspace }, branch: 'feature', baseBranch: 'main', baseHead: f.base, branchHead: f.target,
        mesh: { policy: { requireApprovalForPush: false } }, refineStages: [], validationSummary: {}, patchEquivalence: {},
        execFileAsync: async (file: string, argv: string[], opts: any) => { calls.push(argv); if (argv.includes('push')) beforePush?.(); return { stdout: execFileSync(file, argv, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; },
    };
    const result: any = await runRefineMergeAndFinalizeLocked({ deps: {}, execute: async () => ({ success: true }) } as any, ctx);
    return { result: result.result, calls, ctx };
}
