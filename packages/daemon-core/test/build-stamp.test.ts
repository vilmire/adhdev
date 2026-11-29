// build-stamp.mjs injects __DAEMON_BUILD_* into every shipped daemon bundle, and
// those bytes land in published npm tarballs that the release gate compares
// byte-for-byte between a local freeze and a CI rebuild. These cases pin the
// two inputs that used to make the SAME source and version produce different
// bytes: git's auto-scaled `--short` width (9 chars in a full clone of this
// repo, 7 in a shallow CI checkout) and the wall-clock build time.
//
// git is injected (no real git spawn), so each case states the clone shape it
// models explicitly.
import { describe, expect, it } from 'vitest';
import { COMMIT_SHORT_LENGTH, daemonBuildDefine } from '../build-stamp.mjs';

const COMMIT = '07d4432927acd0d930fc87a4cb922c294e9ec69a';
const COMMIT_TIME = '1795935600'; // 2026-11-29T07:00:00.000Z

/** Fake git: full-clone vs shallow-clone differ ONLY in the auto-scaled `--short` width. */
function fakeGit(shortWidth: number, opts: { commitTime?: string } = {}) {
    return (args: string[]): string => {
        const cmd = args.join(' ');
        if (cmd === 'rev-parse HEAD') return COMMIT;
        if (cmd === 'rev-parse --short HEAD') return COMMIT.slice(0, shortWidth);
        if (cmd === `show -s --format=%ct ${COMMIT}`) return opts.commitTime ?? COMMIT_TIME;
        return '';
    };
}

const at = (iso: string) => () => new Date(iso);

describe('daemonBuildDefine reproducibility', () => {
    it('stamps identical bytes for the same commit across clone depth and build time', () => {
        const fullClone = daemonBuildDefine({ version: '1.0.83-rc.2', gitOut: fakeGit(9), now: at('2026-11-29T07:06:41.158Z') });
        const shallowCi = daemonBuildDefine({ version: '1.0.83-rc.2', gitOut: fakeGit(7), now: at('2026-11-29T07:12:38.912Z') });

        expect(shallowCi).toEqual(fullClone);
        expect(JSON.parse(fullClone.__DAEMON_BUILD_COMMIT__)).toBe(COMMIT);
        expect(JSON.parse(fullClone.__DAEMON_BUILD_COMMIT_SHORT__)).toBe(COMMIT.slice(0, 7));
        expect(COMMIT_SHORT_LENGTH).toBe(7);
    });

    it('builtAt is the commit time in ISO-8601 UTC (still a real time, and still the shape mcp-server scrubs)', () => {
        const define = daemonBuildDefine({ version: '1.0.83-rc.2', gitOut: fakeGit(9), now: at('2030-01-01T00:00:00.000Z') });
        const builtAt = JSON.parse(define.__DAEMON_BUILD_AT__);

        expect(builtAt).toBe(new Date(Number(COMMIT_TIME) * 1000).toISOString());
        // oss/packages/mcp-server/tsup.config.ts neutralizes exactly this literal shape.
        expect(builtAt).toMatch(/^\d{4}-\d{2}-\d{2}T[0-9:.]+Z$/);
    });

    it('a different commit time (a different source) still yields a different builtAt', () => {
        const a = daemonBuildDefine({ gitOut: fakeGit(9), now: at('2026-11-29T00:00:00.000Z') });
        const b = daemonBuildDefine({ gitOut: fakeGit(9, { commitTime: '1795939200' }), now: at('2026-11-29T00:00:00.000Z') });

        expect(b.__DAEMON_BUILD_AT__).not.toBe(a.__DAEMON_BUILD_AT__);
    });

    it('without git keeps the documented unknown commit and a wall-clock build time (never fails the build)', () => {
        const define = daemonBuildDefine({ version: '1.0.83-rc.2', gitOut: () => '', now: at('2026-11-29T07:06:41.158Z') });

        expect(JSON.parse(define.__DAEMON_BUILD_COMMIT__)).toBe('unknown');
        expect(JSON.parse(define.__DAEMON_BUILD_COMMIT_SHORT__)).toBe('unknown');
        expect(JSON.parse(define.__DAEMON_BUILD_AT__)).toBe('2026-11-29T07:06:41.158Z');
        expect(JSON.parse(define.__DAEMON_BUILD_VERSION__)).toBe('1.0.83-rc.2');
    });

    it('a non-hash rev-parse result is not baked in as a commit', () => {
        const define = daemonBuildDefine({ gitOut: (args: string[]) => (args[0] === 'rev-parse' ? 'fatal: not a git repository' : ''), now: at('2026-11-29T07:06:41.158Z') });

        expect(JSON.parse(define.__DAEMON_BUILD_COMMIT__)).toBe('unknown');
        expect(JSON.parse(define.__DAEMON_BUILD_COMMIT_SHORT__)).toBe('unknown');
    });
});
