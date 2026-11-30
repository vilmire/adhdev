// Actual bare-remote full-pipeline fixture adapted from independent rc28 review, shared by refine-rc28-batch-contract*.test.ts. The original single file ran 35 real-git pipeline cases serially in one vitest worker (~207s); it was split into three files (refusals / mixed public-private / divergent+legacy) that run in parallel workers. Helpers moved verbatim; no assertion changed.
import { expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
export function routerFixture(f: ReturnType<typeof fixture>) {
    const node = { id: 'node', workspace: f.workspace, repoRoot: f.workspace, isLocalWorktree: true, worktreeBranch: 'feature', clonedFromNodeId: 'source', policy: {} };
    const mesh = { id: 'fixture', nodes: [{ id: 'source', workspace: f.repo, repoRoot: f.repo, policy: {} }, node], policy: { requireApprovalForPush: false, refineConfig: { version: 1, validation: { required: true, commands: [{ command: 'node check.cjs', category: 'test' }] } } } };
    writeFileSync(join(f.workspace, 'check.cjs'), 'process.exit(0)\n');
    git(f.workspace, 'add', 'check.cjs'); git(f.workspace, 'commit', '-qm', 'Add fixture check');
    f.target = git(f.workspace, 'rev-parse', 'HEAD');
    const self: any = { deps: {}, refineBaseLeases: new Map(), getMeshForCommand: async () => ({ mesh }), execute: async () => ({ success: true }) };
    return { self, mesh, node };
}

export function pending(f: ReturnType<typeof fixture>) { return git(f.workspace, 'rev-list', `${f.base}..${f.target}`).split('\n'); }
export function snapshot(f: ReturnType<typeof fixture>) {
    return { refs: git(f.repo, 'show-ref', '--heads'), parents: git(f.workspace, 'show', '-s', '--format=%P', 'HEAD'),
        commits: git(f.repo, 'cat-file', '--batch-all-objects', '--batch-check=%(objecttype)').split('\n').filter(t => t === 'commit').length,
        remote: git(f.bare, 'rev-parse', 'main') };
}
export function trace(f: ReturnType<typeof fixture>) {
    const path = join(f.repo, '..', 'git-trace'); writeFileSync(path, ''); process.env.GIT_TRACE = path;
    return () => readFileSync(path, 'utf8');
}
export function expectNoMutation(log: string) {
    expect(log).not.toMatch(/built-in: git (?:[^\n]* )?(?:rebase|commit|commit-tree|merge|push)(?: |$)/m);
}
export const invalidMaps = [
    ['missing node', { other: { root: ['a'.repeat(40)] } }], ['empty map', {}], ['undefined map', undefined],
    ['null map', null], ['array map', []], ['string map', 'invalid'], ['undefined node', { node: undefined }],
    ['empty node', { node: {} }], ['invalid SHA', { node: { root: ['invalid'] } }],
    ['malformed list', { node: { root: 'a'.repeat(40) } }],
] as const;
