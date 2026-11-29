// Shared build-time git stamp resolver for tsup `define`.
//
// Returns the `define` map that injects the daemon build commit/version into
// the `__DAEMON_BUILD_*` identifiers read by src/build-info.ts. Used by every
// build config that bundles daemon-core into a shippable daemon (daemon-core
// itself, daemon-cloud, daemon-standalone). If git info is unavailable the
// values are injected as 'unknown' — the build MUST NOT fail over a missing
// commit.
//
// ★ REPRODUCIBILITY: every value below is a function of the SOURCE (the git
// commit being built, the package version, the channel env), never of the
// machine or the moment. These bytes land in published npm tarballs, and the
// release gate compares a locally frozen cohort against a CI rebuild
// byte-for-byte (sha256 + sha512 per tarball). Two inputs used to break that
// for the same source and version:
//
//   - commitShort came from `git rev-parse --short HEAD`, whose width is
//     AUTO-SCALED by git to the object count of the local clone: a full clone
//     of this repo emits 9 characters, a shallow CI checkout (fetch-depth 1)
//     emits 7. It is now the first COMMIT_SHORT_LENGTH characters of the full
//     commit, which is the 7-char form src/build-info.ts already documents and
//     falls back to.
//   - builtAt was `new Date()` (wall clock), so no two builds ever matched. It
//     is now the committer time of the commit being built. That keeps a real,
//     human-meaningful timestamp for diagnostics (when the shipped source was
//     made, in the same ISO-8601 UTC form as before) while giving the same
//     bytes for the same commit on every machine and clone depth.
import { execFileSync } from 'node:child_process';

/** Fixed width of `__DAEMON_BUILD_COMMIT_SHORT__` (see the REPRODUCIBILITY note above). */
export const COMMIT_SHORT_LENGTH = 7;

function defaultGitOut(args, cwd) {
    try {
        return execFileSync('git', args, { cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).trim();
    } catch {
        return '';
    }
}

/**
 * Committer time of `commit` as an ISO-8601 UTC string, or undefined when git
 * cannot report it. `%ct` is a unix timestamp, so the result does not depend on
 * the build machine's time zone.
 */
function commitTimeIso(commit, cwd, gitOut) {
    const raw = gitOut(['show', '-s', '--format=%ct', commit], cwd);
    if (!/^\d+$/.test(raw)) return undefined;
    return new Date(Number(raw) * 1000).toISOString();
}

/**
 * @param {object} [opts]
 * @param {string} [opts.cwd] - dir to run git in (defaults to process.cwd())
 * @param {string} [opts.version] - package version to bake in (defaults to 'unknown')
 * @param {(args: string[], cwd: string) => string} [opts.gitOut] - git runner (tests inject one)
 * @param {() => Date} [opts.now] - clock used ONLY when no commit is available
 * @returns {Record<string, string>} tsup `define` map (values are JSON.stringify'd literals)
 */
export function daemonBuildDefine(opts = {}) {
    const cwd = opts.cwd || process.cwd();
    const gitOut = opts.gitOut || defaultGitOut;
    const now = opts.now || (() => new Date());
    const fullCommit = gitOut(['rev-parse', 'HEAD'], cwd);
    const commit = /^[0-9a-f]{40,64}$/.test(fullCommit) ? fullCommit : 'unknown';
    const commitShort = commit !== 'unknown' ? commit.slice(0, COMMIT_SHORT_LENGTH) : 'unknown';
    const version = opts.version || 'unknown';
    // Without a commit there is no source identity to derive a time from, and
    // such a build cannot be a reproducible release anyway (its commit stamp is
    // 'unknown'), so it keeps the wall-clock build time it always had.
    const builtAt = (commit !== 'unknown' && commitTimeIso(commit, cwd, gitOut)) || now().toISOString();

    return {
        __DAEMON_BUILD_COMMIT__: JSON.stringify(commit),
        __DAEMON_BUILD_COMMIT_SHORT__: JSON.stringify(commitShort),
        __DAEMON_BUILD_VERSION__: JSON.stringify(version),
        __DAEMON_BUILD_AT__: JSON.stringify(builtAt),
        // Build track stamp (stable|preview) read by src/track-identity.ts.
        // Same ADHDEV_BUILD_CHANNEL axis the web build already uses; an unset
        // env stamps '' which track-identity treats as "no stamp" (env
        // fallback, then stable) — never a build failure.
        __ADHDEV_BUILD_CHANNEL__: JSON.stringify(process.env.ADHDEV_BUILD_CHANNEL || ''),
    };
}
