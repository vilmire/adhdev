/**
 * Workspace (checkout) health codes for the assistant — `project_status.machines[].workspaceIssues`
 * and the `workspace_check` tool (live case 2026-12-01: a project's host node pointed at a deleted
 * folder and nothing surfaced it).
 *
 * Everything here is an ENUM over data the daemon already holds (a node's `git_status`): never a
 * file name, file content, error text or remote URL. The registered workspace path is the only
 * free-form value and it is clipped.
 */
import { sanitizeRemoteRepoIdentity } from '@adhdev/mesh-shared';

export const WORKSPACE_ISSUE_CODES = [
    'workspace_missing',
    'not_a_git_repo',
    'git_unavailable',
    'detached_head',
    'unexpected_branch',
    'merge_conflicts',
] as const;
export type WorkspaceIssueCode = typeof WORKSPACE_ISSUE_CODES[number];

const CODE_SET: ReadonlySet<string> = new Set(WORKSPACE_ISSUE_CODES);
export function isWorkspaceIssueCode(v: unknown): v is WorkspaceIssueCode {
    return typeof v === 'string' && CODE_SET.has(v);
}

const WORKSPACE_PATH_MAX = 300;
export function clipWorkspacePath(v: unknown): string {
    const s = typeof v === 'string' ? v.trim() : '';
    return s.length > WORKSPACE_PATH_MAX ? s.slice(0, WORKSPACE_PATH_MAX) : s;
}

function text(v: unknown): string {
    return typeof v === 'string' ? v.trim() : '';
}

/** `git_status` said the folder itself is unusable (git-executor's validateWorkspace refusals). */
function isMissingFolder(git: Record<string, any>): boolean {
    return git.reason === 'invalid_args'
        && /existing directory|non-empty path|absolute path/i.test(text(git.error));
}

/**
 * The issue a node's git status shows, or null when healthy / not knowable. A transient failure
 * (timeout, a git spawn hiccup) is NOT an issue — it says nothing about the checkout.
 */
export function classifyWorkspaceGit(git: unknown, expectedBranch?: string): WorkspaceIssueCode | null {
    if (!git || typeof git !== 'object' || Array.isArray(git)) return null;
    const g = git as Record<string, any>;
    if (g.isGitRepo === false) {
        if (isMissingFolder(g)) return 'workspace_missing';
        if (g.reason === 'git_not_installed') return 'git_unavailable';
        if (g.reason === 'timeout' || g.reason === 'git_command_failed') return null;
        return 'not_a_git_repo';
    }
    if (g.isGitRepo !== true) return null;
    if (g.hasConflicts === true) return 'merge_conflicts';
    const branch = text(g.branch);
    if (!branch) return 'detached_head';
    const expected = text(expectedBranch);
    if (expected && branch !== expected) return 'unexpected_branch';
    return null;
}

/** `github.com/owner/repo` for a GitHub remote; `non_github` for any other host; `none` when unset. Never the raw URL. */
export function originIdentityOf(remoteUrl: unknown): string {
    const raw = text(remoteUrl);
    if (!raw) return 'none';
    const id = sanitizeRemoteRepoIdentity(raw);
    if (!id) return 'non_github';
    return /^github\.com\/[^/]+\/[^/]+$/i.test(id) ? id : 'non_github';
}
