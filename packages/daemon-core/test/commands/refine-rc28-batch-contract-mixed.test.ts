// Split part 2/3 (see refine-rc28-batch-contract-fixture.ts): mixed public/private batches.
import { afterEach, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { runMeshRefineBatchConvergence } from '../../src/commands/router-refine-batch-jobs.js';
import { useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns.js';
import { dirs, git, fixture, routerFixture, pending, snapshot, trace, expectNoMutation } from './refine-rc28-batch-contract-fixture'

// Actual bare-remote full-pipeline fixture adapted from independent rc28 review.

const savedTrace = process.env.GIT_TRACE;
useSyntheticPublicPushPatterns();

afterEach(() => { if (savedTrace === undefined) delete process.env.GIT_TRACE; else process.env.GIT_TRACE = savedTrace; for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

for (const mode of [undefined, 'merge'] as const) for (const reverse of [false, true]) for (const complete of [false, true]) {
    it(`R2 mixed public/private batch ${mode ?? 'omitted'} ${reverse ? 'private first' : 'public first'} ${complete ? 'exact success' : 'missing private refuses entire batch'}`, async () => {
        const pub = fixture('oss'), priv = fixture('root'); const p = routerFixture(pub), q = routerFixture(priv);
        p.mesh.nodes[0].id = 'source-public'; p.node.id = 'node-public'; p.node.clonedFromNodeId = 'source-public';
        q.mesh.nodes[0].id = 'source-private'; q.node.id = 'node-private'; q.node.clonedFromNodeId = 'source-private';
        const mesh = { ...q.mesh, nodes: [...p.mesh.nodes, ...q.mesh.nodes] }; q.self.getMeshForCommand = async () => ({ mesh });
        const nodes = reverse ? [q.node, p.node] : [p.node, q.node]; const before = [snapshot(pub), snapshot(priv)]; const log = trace(priv);
        const result: any = await runMeshRefineBatchConvergence(q.self, 'fixture', nodes, { order: nodes.map(n => n.id) }, {
            ...(mode ? { mergeMode: mode } : {}), approvedPublishShasByNode: { [p.node.id]: { oss: pending(pub) }, ...(complete ? { [q.node.id]: { root: pending(priv) } } : {}) },
            approvedPublishShas: { root: pending(priv) },
        });
        console.info('R2_MIXED', JSON.stringify({ mode: mode ?? 'omitted', reverse, complete, result, public: { base: pub.base, target: pub.target, final: git(pub.bare, 'rev-parse', 'main') }, private: { base: priv.base, target: priv.target, final: git(priv.bare, 'rev-parse', 'main') } }));
        if (complete) {
            expect(result.summary.merged, JSON.stringify(result)).toBe(2);
            expect(git(pub.bare, 'rev-parse', 'main')).toBe(pub.target); expect(git(priv.bare, 'rev-parse', 'main')).toBe(priv.target);
            expect(snapshot(pub).commits).toBe(before[0].commits); expect(snapshot(priv).commits).toBe(before[1].commits);
        } else { expect([snapshot(pub), snapshot(priv)]).toEqual(before); expectNoMutation(log()); expect(result.success).toBe(false); }
    }, 60000);
}
