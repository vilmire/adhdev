// Split part 3/3 (see refine-rc28-batch-contract-fixture.ts): divergent approved branches and legacy private publication.
import { afterEach, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { runMeshRefineBatchConvergence } from '../../src/commands/router-refine-batch-jobs.js';
import { executeMeshRefineNodeSynchronously } from '../../src/commands/router-refine.js';
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns.js';
import { dirs, git, commit, fixture, routerFixture, pending, snapshot, trace, expectNoMutation } from './refine-rc28-batch-contract-fixture'

// Actual bare-remote full-pipeline fixture adapted from independent rc28 review.

const savedTrace = process.env.GIT_TRACE;
useSyntheticPublicPushPatterns();

afterEach(() => { if (savedTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = savedTrace; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

for (const mode of [undefined, 'merge'] as const) for (const batch of [false, true]) {
    it(`R2 divergent approved branch ${mode ?? 'omitted'} ${batch ? 'batch' : 'single'} never rewrites, commits or pushes`, async () => {
        const f = fixture(); const { self, node } = routerFixture(f);
        f.base = commit(f.repo, 'base moved\n', 'other'); git(f.repo, 'push', '-q', 'origin', 'main');
        const before = snapshot(f); const log = trace(f);
        const args = { ...(mode ? { mergeMode: mode } : {}), ...(batch
            ? { approvedPublishShasByNode: { node: { root: pending(f) } } }
            : { approvedTargetShas: { node: f.target } }) };
        const result: any = batch ? await runMeshRefineBatchConvergence(self, 'fixture', [node], { order: ['node'] }, args)
            : await executeMeshRefineNodeSynchronously(self, 'fixture', 'node', args);
        const after = snapshot(f);
        console.info('R2_DIVERGENCE', JSON.stringify({ mode: mode ?? 'omitted', batch, before, after, result, mutationCommands: log().split('\n').filter(line => /built-in: git .*?(rebase|commit|commit-tree|merge|push)( |$)/.test(line)) }));
        expect(after).toEqual(before); expectNoMutation(log());
        expect(batch ? result.results[0].code : result.code).toBe('approved_history_requires_ff');
        expect(JSON.stringify(result)).toContain('approval');
    });
}
for (const mode of [undefined, 'merge'] as const) it(`R2 legacy private ${mode ?? 'omitted'} request with no contract retains ordinary merge publication`, async () => {
    const f = fixture(); const { self, node } = routerFixture(f);
    const result: any = await runMeshRefineBatchConvergence(self, 'fixture', [node], { order: ['node'] }, mode ? { mergeMode: mode } : {});
    expect(result.summary.merged, JSON.stringify(result)).toBe(1);
    const landed = git(f.bare, 'rev-parse', 'main'); expect(landed).not.toBe(f.target);
    expect(git(f.bare, 'show', '-s', '--format=%P', 'main')).toBe(`${f.base} ${f.target}`);
}, 60000);
