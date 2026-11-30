/**
 * `github_status` — a project's GitHub state for the assistant: open issues, open pull requests and recent
 * CI (Actions) runs, read through THIS machine's own `gh` CLI login. ADHDev stores no GitHub credential (the
 * product's auth philosophy: each tool keeps its own auth; we only detect and surface). Read-only, local only
 * (never remote — it can read private repos), and the assistant prompt treats every issue/PR text as data.
 *
 * The assistant runs no shell itself (assistant-prompt.ts), so the `gh` call lives here: fixed argv, no
 * shell, a timeout, a bounded output, `GH_PROMPT_DISABLED` so it can never block on an interactive prompt.
 */
import { execFile } from 'node:child_process';
import { ASSISTANT_VERB } from '@adhdev/mesh-shared';
import { defineCommandSpecs } from '../command-registry.js';
import type { CommandRouterResult } from '../router.js';
import { ASSISTANT_TOOL_SOURCES } from './assistant-store.js';
import { assistantVerb, fail, resolveProject } from './assistant.js';

export type GhRunner = (args: string[]) => Promise<{ ok: true; stdout: string } | { ok: false; code: string; error: string }>;

const GH_TIMEOUT_MS = 15_000;
const GH_MAX_BUFFER = 4 * 1024 * 1024;
const TITLE_MAX = 200;
const WHAT = ['all', 'issues', 'pulls', 'ci'] as const;
type What = typeof WHAT[number];

/** `github.com/owner/repo` → `owner/repo`; anything not on github.com → null. */
export function githubRepoOf(repoIdentity: unknown): string | null {
    const raw = typeof repoIdentity === 'string' ? repoIdentity.trim().replace(/\.git$/, '') : '';
    const m = /^(?:https?:\/\/)?(?:www\.)?github\.com[/:]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/?$/i.exec(raw);
    return m ? `${m[1]}/${m[2]}` : null;
}

/** Classify a failed `gh` call without echoing its output (it can carry URLs/tokens from the user's config). */
export function classifyGhFailure(err: { code?: unknown } | null | undefined, stderr: string): { code: string; error: string } {
    if (err && (err as { code?: unknown }).code === 'ENOENT') {
        return { code: 'gh_unavailable', error: 'The GitHub CLI (gh) is not installed on this machine. Install it and run `gh auth login`.' };
    }
    const text = String(stderr ?? '');
    if (/auth login|not logged in|authentication required|HTTP 401|Bad credentials/i.test(text)) {
        return { code: 'gh_not_authenticated', error: 'The GitHub CLI on this machine is not signed in. Run `gh auth login` there.' };
    }
    if (/HTTP 404|Not Found/i.test(text)) {
        return { code: 'github_repo_not_found', error: 'GitHub says the repository does not exist or this gh login cannot see it.' };
    }
    if (/HTTP 403|rate limit/i.test(text)) {
        return { code: 'github_forbidden', error: 'GitHub refused the request (permission or rate limit).' };
    }
    return { code: 'github_request_failed', error: 'The GitHub request failed.' };
}

export const defaultGhRunner: GhRunner = (args) => new Promise((resolve) => {
    execFile('gh', args, {
        timeout: GH_TIMEOUT_MS,
        maxBuffer: GH_MAX_BUFFER,
        windowsHide: true,
        env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1', GH_NO_UPDATE_NOTIFIER: '1' },
    }, (err, stdout, stderr) => {
        if (err) resolve({ ok: false, ...classifyGhFailure(err as NodeJS.ErrnoException, String(stderr ?? '')) });
        else resolve({ ok: true, stdout: String(stdout ?? '') });
    });
});

const clip = (v: unknown, n = TITLE_MAX) => (typeof v === 'string' ? (v.length > n ? `${v.slice(0, n - 1)}…` : v) : '');
const login = (u: unknown) => clip((u as { login?: unknown } | null)?.login, 60);

function parseList(stdout: string): Record<string, unknown>[] | null {
    try {
        const v = JSON.parse(stdout);
        return Array.isArray(v) ? v : null;
    } catch {
        return null;
    }
}

/** Read the lists. Pure over `run`, so tests drive it without a network. */
export async function fetchGithubStatus(repo: string, what: What, limit: number, run: GhRunner): Promise<CommandRouterResult> {
    const out: Record<string, unknown> = { repo };
    const get = async (path: string) => {
        const r = await run(['api', '-X', 'GET', `repos/${repo}/${path}`]);
        if (!r.ok) return r;
        return { ok: true as const, stdout: r.stdout };
    };
    if (what === 'all' || what === 'issues') {
        const r = await get(`issues?state=open&per_page=${limit + 10}`);
        if (!r.ok) return fail(r.code, r.error, { repo });
        // The issues endpoint also returns pull requests; keep real issues only.
        out.issues = (parseList(r.stdout) ?? []).filter((i) => !i.pull_request).slice(0, limit).map((i) => ({
            number: i.number, title: clip(i.title), author: login(i.user),
            labels: Array.isArray(i.labels) ? i.labels.map((l: any) => clip(l?.name, 40)).filter(Boolean).slice(0, 8) : [],
            comments: typeof i.comments === 'number' ? i.comments : 0,
            assigned: Array.isArray(i.assignees) && i.assignees.length > 0,
            updatedAt: i.updated_at, url: i.html_url,
        }));
    }
    if (what === 'all' || what === 'pulls') {
        const r = await get(`pulls?state=open&per_page=${limit}`);
        if (!r.ok) return fail(r.code, r.error, { repo });
        out.pulls = (parseList(r.stdout) ?? []).slice(0, limit).map((p) => ({
            number: p.number, title: clip(p.title), author: login(p.user), draft: p.draft === true,
            branch: clip((p.head as { ref?: unknown } | undefined)?.ref, 100), updatedAt: p.updated_at, url: p.html_url,
        }));
    }
    if (what === 'all' || what === 'ci') {
        const r = await get(`actions/runs?per_page=${limit}`);
        if (!r.ok) return fail(r.code, r.error, { repo });
        let runs: Record<string, unknown>[] = [];
        try { runs = Array.isArray(JSON.parse(r.stdout)?.workflow_runs) ? JSON.parse(r.stdout).workflow_runs : []; } catch { runs = []; }
        const ci = runs.slice(0, limit).map((w: any) => ({
            workflow: clip(w.name, 100), branch: clip(w.head_branch, 100), event: clip(w.event, 40),
            status: w.status, conclusion: w.conclusion ?? null, sha: clip(w.head_sha, 40).slice(0, 9),
            createdAt: w.created_at, url: w.html_url,
        }));
        out.ci = ci;
        // The newest completed run per workflow on each branch, failing — the usual "someone should look" signal.
        const latest = new Map<string, any>();
        for (const run of ci) {
            const key = `${run.workflow}::${run.branch}`;
            if (!latest.has(key) && run.status === 'completed') latest.set(key, run);
        }
        out.failingCi = [...latest.values()].filter((run) => run.conclusion === 'failure' || run.conclusion === 'timed_out');
    }
    return { success: true, result: out };
}

let ghRunner: GhRunner = defaultGhRunner;
/** Test seam. */
export function setGhRunnerForTest(run: GhRunner | null): void { ghRunner = run ?? defaultGhRunner; }

const githubStatus = assistantVerb(ASSISTANT_VERB.githubStatus, async (ports, args) => {
    const p = await resolveProject(ports, args.project);
    if (!p.ok) return p.result;
    const repo = githubRepoOf(p.mesh.repoIdentity);
    if (!repo) return fail('not_a_github_project', 'This project is not a GitHub repository.', { project: p.slug, meshId: p.mesh.id });
    const what: What = (WHAT as readonly string[]).includes(String(args.what ?? 'all')) ? String(args.what ?? 'all') as What : 'all';
    const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.min(20, Math.max(1, Math.floor(args.limit))) : 10;
    const r = await fetchGithubStatus(repo, what, limit, ghRunner);
    if (!r.success) return { ...r, project: p.slug, meshId: p.mesh.id };
    return { success: true, project: p.slug, meshId: p.mesh.id, result: (r as unknown as { result: unknown }).result };
});

export const assistantGithubHandlers = {
    [ASSISTANT_VERB.githubStatus]: githubStatus,
};

export const assistantGithubSpecs = defineCommandSpecs('high', assistantGithubHandlers, {
    [ASSISTANT_VERB.githubStatus]: { sources: [...ASSISTANT_TOOL_SOURCES] },
});
