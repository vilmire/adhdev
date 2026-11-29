import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatBootstrapFailureReason, parseBootstrapFailureReason } from '../../src/mesh/bootstrap-failure-reason.js';
import { __resetDispatchReadinessForTests, DISPATCH_PREPARATION_MAX_FAILED_ATTEMPTS, prepareDispatchReadiness } from '../../src/mesh/mesh-dispatch-readiness.js';
import { __resetIdleAutoFastForwardForTests } from '../../src/mesh/mesh-auto-fast-forward.js';

const dirs: string[] = [];
// The workspace lease is released a few microtasks after the result resolves.
const flush = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r)); };
const prepare = async (dir: string, runner: any) => { const r = await prepareDispatchReadiness(undefined, dir, { runner }); await flush(); return r; };
function workspace(): string {
    const dir = mkdtempSync(join(tmpdir(), 'adhdev-bootstrap-reason-'));
    dirs.push(dir);
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/feature/x\n');
    writeFileSync(join(dir, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/acme/repo.git\n');
    writeFileSync(join(dir, 'package-lock.json'), '{}');
    mkdirSync(join(dir, '.adhdev'), { recursive: true });
    writeFileSync(join(dir, '.adhdev', 'worktree_bootstrap.json'), JSON.stringify({
        version: 1, enabled: true, runOnClone: true, required: true, staleInputs: ['package-lock.json'],
        readyOutputs: ['packages/core/dist/index.js'],
        commands: [{ command: 'node', args: ['-e', '0'], category: 'custom', timeoutMs: 60000 }],
    }));
    return dir;
}

beforeEach(() => { __resetDispatchReadinessForTests(); __resetIdleAutoFastForwardForTests(); });
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

describe('parseBootstrapFailureReason', () => {
    it('extracts code and detail from the classified stderr line inside an execFile message', () => {
        const text = 'Command failed: node scripts/refine-bootstrap.mjs\n[refine-bootstrap] requires installed Node 22.22.0 (ABI 127)\n[refine-bootstrap] FAILURE_REASON=toolchain_missing requires installed Node 22.22.0 (ABI 127); looked in: PATH\n';
        const reason = parseBootstrapFailureReason(text);
        expect(reason).toEqual({ code: 'toolchain_missing', detail: 'requires installed Node 22.22.0 (ABI 127); looked in: PATH' });
        expect(formatBootstrapFailureReason(reason!)).toBe('toolchain_missing: requires installed Node 22.22.0 (ABI 127); looked in: PATH');
    });
    it('takes the last line, tolerates a missing detail, and returns undefined when absent', () => {
        expect(parseBootstrapFailureReason('[refine-bootstrap] FAILURE_REASON=unknown a\n[refine-bootstrap] FAILURE_REASON=npm_install_failed exit=1')?.code).toBe('npm_install_failed');
        expect(parseBootstrapFailureReason('[refine-bootstrap] FAILURE_REASON=submodule_missing')).toEqual({ code: 'submodule_missing', detail: '' });
        expect(parseBootstrapFailureReason('Command failed: node scripts/refine-bootstrap.mjs', undefined, 42)).toBeUndefined();
    });
});

describe('dispatch preparation retry cap', () => {
    const toolchain = async () => ({ status: 'failed', error: 'Command failed: node scripts/refine-bootstrap.mjs\n[refine-bootstrap] FAILURE_REASON=toolchain_missing requires installed Node 22.22.0 (ABI 127)' });

    it('surfaces the classified reason in the failure detail', async () => {
        const dir = workspace();
        const result = await prepare(dir, toolchain);
        expect(result.outcome).toBe('failed');
        expect(result.reason).toBe('toolchain_missing');
        expect(result.detail).toMatch(/^toolchain_missing: requires installed Node 22\.22\.0/);
        expect(result.detail).not.toMatch(/Command failed/);
    });

    it('stops spawning after the cap for the same workspace state and reason', async () => {
        const dir = workspace();
        let runs = 0;
        const runner = async () => { runs += 1; return toolchain(); };
        for (let i = 0; i < DISPATCH_PREPARATION_MAX_FAILED_ATTEMPTS; i++) await prepare(dir, runner);
        expect(runs).toBe(DISPATCH_PREPARATION_MAX_FAILED_ATTEMPTS);
        const capped = await prepare(dir, runner);
        expect(runs).toBe(DISPATCH_PREPARATION_MAX_FAILED_ATTEMPTS);
        expect(capped).toMatchObject({ outcome: 'failed', reason: 'toolchain_missing' });
        expect(capped.detail).toMatch(/toolchain_missing: .*not retried/);
    });

    it('a changed workspace state restarts the count, including for a different reason', async () => {
        const dir = workspace();
        let runs = 0;
        const submodule = async () => { runs += 1; return { status: 'failed', error: '[refine-bootstrap] FAILURE_REASON=submodule_missing oss/package.json missing' }; };
        await prepare(dir, submodule);
        await prepare(dir, submodule);
        await prepare(dir, submodule);
        expect(runs).toBe(2);
        writeFileSync(join(dir, 'package-lock.json'), '{"changed":true}');
        const later = (Date.now() + 5_000) / 1000;
        utimesSync(join(dir, 'package-lock.json'), later, later);
        const result = await prepare(dir, toolchain);
        expect(result.reason).toBe('toolchain_missing');
        expect(runs).toBe(2);
        await prepare(dir, submodule);
        expect(runs).toBe(3);
    });
});
