/**
 * `github_status` (high-family/assistant-github.ts): a project's GitHub state through this machine's own
 * `gh` login. Driven through an injected gh runner — no network, no real gh.
 */
import { describe, expect, it } from 'vitest';
import { classifyGhFailure, fetchGithubStatus, githubRepoOf, type GhRunner } from '../../src/commands/high-family/assistant-github.js';

const ok = (body: unknown) => ({ ok: true as const, stdout: JSON.stringify(body) });

function runner(responses: Record<string, unknown>, calls: string[][] = []): GhRunner {
    return async (args) => {
        calls.push(args);
        const path = args[args.length - 1];
        const key = Object.keys(responses).find((k) => path.includes(k));
        if (!key) return { ok: false, code: 'github_request_failed', error: 'no stub' };
        const v = responses[key];
        return v && typeof v === 'object' && 'code' in (v as object) ? v as never : ok(v);
    };
}

describe('githubRepoOf', () => {
    it('accepts github.com identities and remotes, refuses everything else', () => {
        expect(githubRepoOf('github.com/acme/web')).toBe('acme/web');
        expect(githubRepoOf('https://github.com/acme/web.git')).toBe('acme/web');
        expect(githubRepoOf('git@github.com:acme/web.git')).toBe(null); // ssh form is normalized upstream to github.com/o/r
        expect(githubRepoOf('gitlab.com/acme/web')).toBe(null);
        expect(githubRepoOf('github.com/acme/web/extra')).toBe(null);
        expect(githubRepoOf('')).toBe(null);
        expect(githubRepoOf(undefined)).toBe(null);
    });
});

describe('classifyGhFailure — never echoes gh output, says what the owner can do', () => {
    it('missing gh, signed out, unknown repo, forbidden', () => {
        expect(classifyGhFailure({ code: 'ENOENT' }, '').code).toBe('gh_unavailable');
        expect(classifyGhFailure({ code: 1 }, 'To get started with GitHub CLI, please run:  gh auth login').code).toBe('gh_not_authenticated');
        expect(classifyGhFailure({ code: 1 }, 'gh: Not Found (HTTP 404)').code).toBe('github_repo_not_found');
        expect(classifyGhFailure({ code: 1 }, 'API rate limit exceeded (HTTP 403)').code).toBe('github_forbidden');
        const other = classifyGhFailure({ code: 1 }, 'token ghp_SECRET leaked in some message');
        expect(other.code).toBe('github_request_failed');
        expect(other.error).not.toContain('ghp_SECRET');
    });
});

describe('fetchGithubStatus', () => {
    const issues = [
        { number: 7, title: 'Crash on save', user: { login: 'ann' }, labels: [{ name: 'bug' }], comments: 2, assignees: [], updated_at: 't1', html_url: 'u7' },
        { number: 8, title: 'A pull request', pull_request: {}, user: { login: 'bob' } },
    ];
    const pulls = [{ number: 9, title: 'Fix crash', user: { login: 'cy' }, draft: false, head: { ref: 'fix/crash' }, updated_at: 't2', html_url: 'u9' }];
    const runs = {
        workflow_runs: [
            { name: 'CI', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'failure', head_sha: 'abcdef1234567', created_at: 't3', html_url: 'r1' },
            { name: 'CI', head_branch: 'main', event: 'push', status: 'completed', conclusion: 'success', head_sha: '1111111', created_at: 't2', html_url: 'r0' },
            { name: 'Docs', head_branch: 'main', event: 'push', status: 'in_progress', conclusion: null, head_sha: '2222222', created_at: 't4', html_url: 'r2' },
        ],
    };

    it('reads issues (pull requests filtered out), open PRs, CI runs and the newest failing run per workflow/branch', async () => {
        const calls: string[][] = [];
        const r = await fetchGithubStatus('acme/web', 'all', 10, runner({ 'issues?': issues, 'pulls?': pulls, 'actions/runs': runs }, calls));
        expect(r.success).toBe(true);
        const out = (r as any).result;
        expect(out.repo).toBe('acme/web');
        expect(out.issues).toEqual([{ number: 7, title: 'Crash on save', author: 'ann', labels: ['bug'], comments: 2, assigned: false, updatedAt: 't1', url: 'u7' }]);
        expect(out.pulls).toEqual([{ number: 9, title: 'Fix crash', author: 'cy', draft: false, branch: 'fix/crash', updatedAt: 't2', url: 'u9' }]);
        expect(out.ci).toHaveLength(3);
        expect(out.failingCi).toEqual([expect.objectContaining({ workflow: 'CI', branch: 'main', conclusion: 'failure', sha: 'abcdef123' })]);
        // Read-only GETs on this repo only.
        for (const args of calls) expect(args.slice(0, 3)).toEqual(['api', '-X', 'GET']);
        expect(calls.every((a) => a[3].startsWith('repos/acme/web/'))).toBe(true);
    });

    it('reads only what was asked', async () => {
        const calls: string[][] = [];
        const r = await fetchGithubStatus('acme/web', 'ci', 5, runner({ 'actions/runs': runs }, calls));
        expect(r.success).toBe(true);
        expect(calls).toHaveLength(1);
        expect((r as any).result.issues).toBeUndefined();
    });

    it('a recovered workflow (newest run green) is not failing', async () => {
        const recovered = { workflow_runs: [runs.workflow_runs[1], runs.workflow_runs[0]] };
        const r = await fetchGithubStatus('acme/web', 'ci', 10, runner({ 'actions/runs': recovered }));
        expect((r as any).result.failingCi).toEqual([]);
    });

    it('surfaces the gh failure code instead of partial data', async () => {
        const r = await fetchGithubStatus('acme/web', 'all', 10, runner({ 'issues?': { code: 'gh_not_authenticated', error: 'sign in' } }));
        expect(r).toMatchObject({ success: false, code: 'gh_not_authenticated', repo: 'acme/web' });
    });

    it('clips long titles', async () => {
        const long = [{ number: 1, title: 'x'.repeat(500), user: { login: 'a' } }];
        const r = await fetchGithubStatus('acme/web', 'issues', 10, runner({ 'issues?': long }));
        expect((r as any).result.issues[0].title.length).toBeLessThanOrEqual(200);
    });
});
