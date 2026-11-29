import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
    assertRefineryPublishApproved,
    describeStandingPublish,
    PublicPublishApprovalRequired,
    type StandingPublishApproval,
} from '../../src/mesh/mesh-refine-gitlink-utils';
import { applyApprovalPolicyChange, setApprovalPolicyDirForTest } from '../../src/approval-policy/policy-store';
import { summarizeStandingApprovals } from '../../src/approval-policy/digest';
import { useSyntheticPublicPushPatterns, bindPushDestination } from '../helpers/public-push-patterns';

// L1 of the standing approval policy (design 2026-11-29 §3.4): a public destination with no owner-approved
// SHAs is approved by policy ONLY when every existing guard passes.
useSyntheticPublicPushPatterns();
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function fixture(key: 'oss' | 'root', pendingFile = 'pending\n') {
    const tmp = mkdtempSync(join(tmpdir(), 'standing-publish-'));
    const work = join(tmp, key); const remote = join(tmp, 'remote.git');
    mkdirSync(work); git(work, 'init', '-q', '-b', 'main'); git(work, 'init', '-q', '--bare', '-b', 'main', remote);
    git(work, 'config', 'user.name', 'vilmire'); git(work, 'config', 'user.email', 'vilmire@users.noreply.github.com');
    git(remote, 'config', 'remote.origin.url', `https://github.com/vilmire/${key === 'oss' ? 'adhdev' : 'adhdev-cloud'}.git`);
    git(work, 'remote', 'add', 'origin', remote);
    writeFileSync(join(work, 'file'), 'base\n'); git(work, 'add', 'file'); git(work, 'commit', '-qm', 'base'); git(work, 'push', '-qu', 'origin', 'main');
    writeFileSync(join(work, 'file'), pendingFile); git(work, 'commit', '-qam', 'pending');
    const sha = git(work, 'rev-parse', 'HEAD');
    mkdirSync(join(work, '.adhdev')); writeFileSync(join(work, '.adhdev/public-push-patterns.json'), JSON.stringify({ ownerNames: ['fixture-owner'], knownHosts: ['FixtureHostZ'], blockedText: ['synthetic-private-token'] }));
    writeFileSync(join(work, '.git/info/exclude'), '.adhdev/\n');
    if (key !== 'root') bindPushDestination(work, remote, key);
    return { tmp, work, remote, sha };
}

let policyDir = '';
beforeEach(() => { policyDir = mkdtempSync(join(tmpdir(), 'standing-policy-')); setApprovalPolicyDirForTest(policyDir); });
afterEach(() => { setApprovalPolicyDirForTest(null); rmSync(policyDir, { recursive: true, force: true }); });

const on = (...cls: string[]) => applyApprovalPolicyChange({ classes: Object.fromEntries(cls.map(c => [c, true])) }, { source: 'test', by: 'owner' });

describe('L1 standing publish approval', () => {
    it('policy OFF (no file): a public destination still requires owner-approved SHAs', async () => {
        const f = fixture('oss');
        try {
            const seen: StandingPublishApproval[] = [];
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'public_publish', onApproved: i => seen.push(i) } })).rejects.toBeInstanceOf(PublicPublishApprovalRequired);
            expect(seen).toHaveLength(0);
        } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    }, 60000);

    it('policy ON + guards clean: approved by standing_policy with base→target and commit count', async () => {
        const f = fixture('oss');
        try {
            on('public_publish');
            const seen: StandingPublishApproval[] = [];
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'public_publish', meshId: 'm1', onApproved: i => seen.push(i) } })).resolves.toBeUndefined();
            expect(seen).toHaveLength(1);
            expect(seen[0]).toMatchObject({ approvedBy: 'standing_policy', cls: 'public_publish', target: f.sha, commits: 1, remoteRef: 'refs/heads/main' });
            expect(seen[0].base).toMatch(/^[0-9a-f]{40}$/);
            // Recording is a separate step the pushing call site runs AFTER the push.
            expect(summarizeStandingApprovals(0).total).toBe(0);
            const detail = describeStandingPublish(seen[0], 'm1');
            expect(detail).toMatchObject({ approvedBy: 'standing_policy', class: 'public_publish', commits: 1, target: f.sha });
            expect(summarizeStandingApprovals(0)).toEqual({ total: 1, byClass: { public_publish: 1 } });
        } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    }, 60000);

    it('policy ON but the guard FAILS (blocked text in the pending commit): still requires approval', async () => {
        const f = fixture('oss', 'leak synthetic-private-token here\n');
        try {
            on('public_publish');
            const seen: StandingPublishApproval[] = [];
            const err: any = await assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'public_publish', onApproved: i => seen.push(i) } }).catch(e => e);
            expect(err).toBeInstanceOf(PublicPublishApprovalRequired);
            expect(err.approval.commits[0].guardScan).toBe('blocked');
            expect(seen).toHaveLength(0);
        } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    }, 60000);

    it('the class matters: submodule_publish policy does not approve a public_publish context, and vice versa', async () => {
        const f = fixture('oss');
        try {
            on('submodule_publish');
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'public_publish' } })).rejects.toBeInstanceOf(PublicPublishApprovalRequired);
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'submodule_publish' } })).resolves.toBeUndefined();
        } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    }, 60000);

    it('a mesh override turning the class off wins over the global setting', async () => {
        const f = fixture('oss');
        try {
            on('public_publish');
            applyApprovalPolicyChange({ meshId: 'm_off', classes: { public_publish: false } }, { source: 'test', by: 'owner' });
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'public_publish', meshId: 'm_off' } })).rejects.toBeInstanceOf(PublicPublishApprovalRequired);
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', undefined, 'origin', undefined, 1, { standing: { cls: 'public_publish', meshId: 'm_other' } })).resolves.toBeUndefined();
        } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    }, 60000);

    it('an explicit approved-SHA list stays authoritative: a wrong list is refused even with the policy on', async () => {
        const f = fixture('oss');
        try {
            on('public_publish');
            await expect(assertRefineryPublishApproved(f.work, f.sha, 'main', ['deadbeefdeadbeef'], 'origin', undefined, 1, { standing: { cls: 'public_publish' } })).rejects.toBeInstanceOf(PublicPublishApprovalRequired);
        } finally { rmSync(f.tmp, { recursive: true, force: true }); }
    }, 60000);

    it('force push / destructive git classes are never turned on by the fast preset and stay off', async () => {
        const r = applyApprovalPolicyChange({ preset: 'fast' }, { source: 'test', by: 'owner' });
        expect(r.ok).toBe(true);
        const { isClassEnabled } = await import('../../src/approval-policy/policy-store');
        for (const cls of ['force_push', 'published_history_rewrite', 'prod_release', 'delete_unmerged_work', 'secrets_billing'] as const) expect(isClassEnabled(undefined, cls)).toBe(false);
    });
});
