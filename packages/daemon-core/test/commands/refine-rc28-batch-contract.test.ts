// Split part 1/3 (see refine-rc28-batch-contract-fixture.ts): invalid approval maps and FF-only refusals.
import { afterEach, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { runMeshRefineBatchConvergence } from '../../src/commands/router-refine-batch-jobs.js';
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns.js';
import { dirs, fixture, routerFixture, pending, snapshot, trace, expectNoMutation, invalidMaps } from './refine-rc28-batch-contract-fixture'

// Actual bare-remote full-pipeline fixture adapted from independent rc28 review.

const savedTrace = process.env.GIT_TRACE;
useSyntheticPublicPushPatterns();

afterEach(() => { if (savedTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = savedTrace; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

for (const mode of [undefined, 'merge'] as const) for (const [label, mapping] of invalidMaps) {
    it(`R2 ${mode ?? 'omitted'} batch refuses ${label} before any pipeline mutation`, async () => {
        const f = fixture(); const { self, node } = routerFixture(f); const before = snapshot(f); const log = trace(f);
        const result: any = await runMeshRefineBatchConvergence(self, 'fixture', [node], { order: [node.id] }, {
            ...(mode ? { mergeMode: mode } : {}), approvedPublishShasByNode: mapping as any,
            approvedPublishShas: { root: pending(f) },
        });
        expect(snapshot(f)).toEqual(before); expectNoMutation(log());
        expect(result.success).toBe(false); expect(result.code).toBe('publish_approval_required');
    });
}

it('R2 FF-only missing-node batch refuses before any pipeline mutation', async () => {
    const f = fixture(); const { self, node } = routerFixture(f); const before = snapshot(f); const log = trace(f);
    const result: any = await runMeshRefineBatchConvergence(self, 'fixture', [node], { order: ['node'] }, {
        mergeMode: 'ff-only', approvedTargetShas: { node: f.target }, approvedPublishShasByNode: {},
    });
    expect(result.code).toBe('publish_approval_required'); expect(snapshot(f)).toEqual(before); expectNoMutation(log());
});
