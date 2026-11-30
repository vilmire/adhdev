// Split part 1/2 (see refine-rc28-publication-fixture.ts): approved fast-forward, divergence/pin refusals, explicit merge, integration-range scan.
import { afterEach, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { refineSyncBaseStage } from '../../src/commands/router-refine-sync-stages.js';
import { checkPush } from '../../src/git/public-push-guard.mjs';
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns.js';
import { dirs, git, commit, fixture, run } from './refine-rc28-publication-fixture'

useSyntheticPublicPushPatterns();

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

it('rc28 approved fast-forward publishes the exact candidate without creating a commit', async () => {
    const f = fixture(); const before = git(f.repo, 'rev-list', '--all', '--count');
    const { result, calls } = await run(f);
    expect(result.pushed, JSON.stringify(result)).toBe(true);
    expect(git(f.bare, 'rev-parse', 'main')).toBe(f.target);
    expect(git(f.repo, 'rev-list', '--all', '--count')).toBe(before);
    expect(calls.some(a => a[0] === 'merge' && a.includes('--ff-only'))).toBe(true);
    expect(result.refineStages.find((s: any) => s.stage === 'integration_range')).toMatchObject({ target: f.target, checked: 1, policy: 'private' });
});
it('rc28 divergence refuses in sync before rewriting the candidate or creating/pushing a commit', async () => {
    const f = fixture(); f.base = commit(f.repo, 'base moved\n', 'other'); git(f.repo, 'push', '-q', 'origin', 'main');
    const before = git(f.repo, 'rev-list', '--all', '--count');
    const { ctx, result, calls } = await run(f);
    expect(result.code).toBe('ff_only_required');
    expect(calls.some(a => a[0] === 'merge' || a[0] === 'push')).toBe(false);
    const outcome: any = await refineSyncBaseStage({} as any, ctx);
    expect(outcome.kind).toBe('terminal'); expect(outcome.result.code).toBe('ff_only_required');
    expect(git(f.workspace, 'rev-parse', 'HEAD')).toBe(f.target);
    expect(git(f.bare, 'rev-parse', 'main')).toBe(f.base);
    expect(git(f.repo, 'rev-list', '--all', '--count')).toBe(before);
});
it('rc28 changed target pin refuses before merge or push', async () => {
    const f = fixture(); const { result, calls } = await run(f, { approvedTargetShas: { node: f.base } });
    expect(result.code).toBe('approved_target_mismatch');
    expect(calls.some(a => a[0] === 'merge' || a[0] === 'push')).toBe(false);
    expect(git(f.bare, 'rev-parse', 'main')).toBe(f.base);
});
it('R2 explicit merge with approval preserves and publishes only the exact approved history', async () => {
    const f = fixture(); const { result, calls } = await run(f, { mergeMode: 'merge' });
    expect(result.pushed, JSON.stringify(result)).toBe(true);
    expect(git(f.repo, 'rev-parse', 'main')).toBe(f.target);
    expect(git(f.bare, 'rev-parse', 'main')).toBe(f.target);
    expect(calls.some(a => a[0] === 'merge' && a.includes('--ff-only'))).toBe(true);
});
for (const bad of [false, true]) it(`rc28 advertised feature full 13-commit integration range ${bad ? 'blocks removed intermediate path' : 'records every commit'}`, async () => {
    const f = fixture('oss'); const pending = [f.target];
    for (let i = 1; i < 13; i++) pending.push(commit(f.workspace, bad && i === 4 ? 'synthetic-private-token\n' : `clean ${i}\n`));
    f.target = pending.at(-1)!;
    git(f.repo, 'push', '-q', 'origin', `${f.target}:refs/heads/feature`);
    const ordinary = await checkPush([{ localRef: f.target, localSha: f.target, remoteRef: 'refs/heads/main', remoteSha: f.base }], { cwd: f.repo });
    expect(ordinary.checked).toBe(0); // Existing pre-push advertisement exclusion.
    const { result } = await run(f, { approvedPublishShas: { oss: pending } });
    if (bad) {
        expect(result.pushed).not.toBe(true); expect(git(f.bare, 'rev-parse', 'main')).toBe(f.base);
    } else {
        expect(result.pushed, JSON.stringify(result)).toBe(true);
        expect(result.refineStages.find((s: any) => s.stage === 'integration_range')).toMatchObject({ base: f.base, target: f.target, checked: 13, policy: 'public' });
        expect(git(f.bare, 'rev-parse', 'main')).toBe(f.target);
    }
});
