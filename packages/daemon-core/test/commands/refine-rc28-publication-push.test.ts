// Split part 2/2 (see refine-rc28-publication-fixture.ts): submodule auto-publication, private/public findings, stale/moving remote base, pinned pre-push hook.
import { afterEach, expect, it } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertRefineryPublishApproved, runMeshRefineSubmoduleReachabilityGate } from '../../src/mesh/mesh-refine-gitlink-utils.js';
import { bindPushDestination, useSyntheticPublicPushPatterns } from '../helpers/public-push-patterns.js';
import { dirs, git, commit, fixture, run } from './refine-rc28-publication-fixture'

useSyntheticPublicPushPatterns();

afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

for (const bad of [false, true]) it(`rc28 actual submodule auto-publication ${bad ? 'blocks advertised intermediate leak removed at tip' : 'records clean full 13-commit range'}`, async () => {
    const f = fixture('oss');
    const pending = [f.target];
    for (let i = 1; i < 13; i++) pending.push(commit(f.workspace, bad && i === 4 ? 'synthetic-private-token\n' : `clean ${i}\n`));
    f.target = pending.at(-1)!;
    git(f.repo, 'push', '-q', 'origin', `${f.target}:refs/heads/feature`);
    // A real superproject gitlink and initialized checkout drive the actual gate.
    const parent = join(f.repo, '..', 'parent'); mkdirSync(parent); git(parent, 'init', '-q', '-b', 'main');
    git(parent, '-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', f.bare, 'oss');
    const child = join(parent, 'oss'); bindPushDestination(child, f.bare, 'oss');
    git(child, 'fetch', '-q', f.workspace, f.target); git(child, 'checkout', '-q', '--detach', f.target);
    git(parent, 'add', 'oss'); const tree = git(parent, 'write-tree');
    const gate = await runMeshRefineSubmoduleReachabilityGate(parent, tree, { allowAutoPublishSubmoduleMainCommits: true, approvedPublishShas: { oss: pending } });
    if (bad) {
        expect(gate.status).toBe('failed');
        expect(gate.entries[0].publishApproval?.commits.find(c => c.sha === pending[4])?.guardScan).toBe('blocked');
        expect(git(f.bare, 'rev-parse', 'main')).toBe(f.base);
    } else {
        expect(gate.status, JSON.stringify(gate)).toBe('passed');
        expect(gate.entries[0].publishStdout).toContain('"checked":13');
        expect(gate.entries[0].publishStdout).toContain(`"base":"${f.base}"`);
        expect(gate.entries[0].publishStdout).toContain(`"target":"${f.target}"`);
        expect(git(f.bare, 'rev-parse', 'main')).toBe(f.target);
    }
});
it('rc28 private root path findings are reported as private policy, while public findings block', async () => {
    const f = fixture(); f.target = commit(f.workspace, 'synthetic-private-token\n');
    const approved = git(f.workspace, 'rev-list', `${f.base}..${f.target}`).split('\n');
    const { result } = await run(f, { approvedPublishShas: { root: approved } });
    expect(result.pushed, JSON.stringify(result)).toBe(true);
    expect(result.refineStages.find((s: any) => s.stage === 'integration_range')).toMatchObject({ policy: 'private', checked: 2, pathFindings: expect.any(Number) });
    expect(result.refineStages.find((s: any) => s.stage === 'integration_range').pathFindings).toBeGreaterThan(0);
});
it('rc28 publication refuses stale remote main and missing required patterns', async () => {
    const f = fixture('oss');
    await expect(assertRefineryPublishApproved(f.repo, f.target, 'main', { oss: [f.target] }, 'origin', undefined, 1, { integrationBase: f.target })).rejects.toThrow();
    const saved = process.env.ADHDEV_PUBLIC_PUSH_PATTERNS_SHA256;
    try {
        process.env.ADHDEV_PUBLIC_PUSH_PATTERNS_SHA256 = '0'.repeat(64);
        await expect(run(f)).resolves.toMatchObject({ result: { pushed: false } });
        expect(git(f.bare, 'rev-parse', 'main')).toBe(f.base);
    } finally { process.env.ADHDEV_PUBLIC_PUSH_PATTERNS_SHA256 = saved; }
});
it('rc28 a remote base moving during the immediate scan refuses publication', async () => {
    const f = fixture('oss');
    await expect(assertRefineryPublishApproved(f.repo, f.target, 'main', { oss: [f.target] }, 'origin', undefined, 1, {
        integrationBase: f.base,
        onScan: () => { git(f.repo, 'push', '-q', 'origin', `${f.target}:refs/heads/main`); },
    })).rejects.toThrow(/integration base moved/);
});
it('rc28 a base moving between the scan and push advertisement refuses even an otherwise valid fast-forward', async () => {
    const f = fixture(); const intermediate = f.target; f.target = commit(f.workspace, 'final\n');
    const { result } = await run(f, { approvedPublishShas: { root: [intermediate, f.target] } }, () => {
        git(f.repo, 'push', '-q', 'origin', `${intermediate}:refs/heads/main`);
    });
    expect(result.pushed).toBe(false);
    expect(git(f.bare, 'rev-parse', 'main')).toBe(intermediate);
});
for (const exit of [0, 1]) it(`rc28 pinned push runs the existing pre-push hook and respects exit ${exit}`, async () => {
    const f = fixture(); const marker = join(f.repo, '..', 'hook-result');
    const hookDir = join(f.repo, '..', "hooks 'with spaces'"); mkdirSync(hookDir);
    git(f.repo, 'config', 'core.hooksPath', hookDir);
    writeFileSync(join(hookDir, 'pre-push'), `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, require('node:fs').readFileSync(0, 'utf8')); process.exit(${exit});\n`, { mode: 0o755 });
    const { result } = await run(f);
    expect(readFileSync(marker, 'utf8')).toContain(`${f.target} refs/heads/main ${f.base}`);
    expect(result.pushed).toBe(exit === 0);
    expect(git(f.bare, 'rev-parse', 'main')).toBe(exit === 0 ? f.target : f.base);
});
