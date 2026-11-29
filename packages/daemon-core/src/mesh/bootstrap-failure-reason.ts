/**
 * Parses the classified failure line scripts/refine-bootstrap.mjs prints on stderr:
 *   [refine-bootstrap] FAILURE_REASON=<code> <detail>
 * so worktree bootstrap failures surface their real cause instead of the opaque
 * "Command failed: node scripts/refine-bootstrap.mjs ..." echo.
 */

export interface BootstrapFailureReason { code: string; detail: string }

const REASON_LINE = /\[refine-bootstrap\]\s+FAILURE_REASON=([a-z][a-z0-9_]*)(?:[ \t]+([^\r\n]*))?/g;

/** The LAST classified reason found in any of the given texts, or undefined when none is present. */
export function parseBootstrapFailureReason(...texts: Array<unknown>): BootstrapFailureReason | undefined {
    let found: BootstrapFailureReason | undefined;
    for (const text of texts) {
        if (typeof text !== 'string' || !text) continue;
        for (const match of text.matchAll(REASON_LINE)) found = { code: match[1], detail: (match[2] ?? '').trim() };
    }
    return found;
}

/** `code: detail` (or just `code`) for log lines and persisted failure details. */
export function formatBootstrapFailureReason(reason: BootstrapFailureReason): string {
    return reason.detail ? `${reason.code}: ${reason.detail}` : reason.code;
}
