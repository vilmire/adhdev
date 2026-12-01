import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { cleanupLocalWorktreeNode, bestEffortRemoveWorktreeDir, getWorktreeForceCleanupConvergence } from '../../src/commands/router-worktree-cleanup.js';

const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'protocol.file.allow=always', '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

describe('worktree cleanup with submodules keeps the shared repo config', () => {
    let root: string; let repo: string; let baseDir: string; let self: any;

    beforeEach(() => {
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-submod-')));
        const subSrc = path.join(root, 'subsrc');
        repo = path.join(root, 'repo');
        baseDir = path.join(root, 'wtbase');
        fs.mkdirSync(subSrc); git(subSrc, 'init', '-q', '-b', 'main'); git(subSrc, 'commit', '-q', '--allow-empty', '-m', 'sub');
        fs.mkdirSync(repo); git(repo, 'init', '-q', '-b', 'main');
        git(repo, 'submodule', 'add', '-q', subSrc, 'libs/sub');
        git(repo, 'commit', '-q', '-m', 'add sub');
        self = { deps: { sessionHostControl: { listSessions: async () => [] } } };
        self.bestEffortRemoveWorktreeDir = (dir: string) => bestEffortRemoveWorktreeDir(self, dir);
        self.getWorktreeForceCleanupConvergence = (a: any) => getWorktreeForceCleanupConvergence(self, a);
    });
    afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

    const addWorktree = (name: string) => {
        const wt = path.join(baseDir, 'm', name);
        fs.mkdirSync(path.dirname(wt), { recursive: true });
        git(repo, 'worktree', 'add', '-q', '-b', name, wt);
        git(wt, 'submodule', 'update', '--init', '-q');
        return wt;
    };
    const mesh = () => ({ id: 'm', name: 'm', policy: { worktreeBaseDir: baseDir }, nodes: [] as any[] });
    const nodeFor = (wt: string, name: string) => ({ id: name, workspace: wt, repoRoot: wt, isLocalWorktree: true, worktreeBranch: name, clonedFromNodeId: 'gone' });

    it('removing one submodule worktree leaves the sibling and the shared [submodule] config intact', async () => {
        const a = addWorktree('feat-a');
        const b = addWorktree('feat-b');
        const before = git(repo, 'config', '--local', '--get-regexp', '^submodule\\.');
        expect(before).toContain('submodule.libs/sub.url');
        // Plain removal is refused by git for a populated submodule - that is what triggers the fallback.
        expect(() => git(repo, 'worktree', 'remove', a)).toThrow(/submodules/i);

        const res: any = await cleanupLocalWorktreeNode(self, { mesh: mesh(), node: nodeFor(a, 'feat-a'), nodeId: 'feat-a', force: true });
        expect(res.success).toBe(true);
        expect(fs.existsSync(a)).toBe(false);

        expect(git(repo, 'config', '--local', '--get-regexp', '^submodule\\.')).toBe(before);
        expect(git(b, 'submodule', 'status')).toMatch(/libs\/sub/);
        expect(fs.existsSync(path.join(b, 'libs', 'sub', '.git'))).toBe(true);
        expect(git(repo, 'worktree', 'list')).not.toContain('feat-a');
    });
});
