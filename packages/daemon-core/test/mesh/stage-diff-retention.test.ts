import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import Database from 'better-sqlite3';

const state = vi.hoisted(() => ({ config: '', parent: undefined as any }));
vi.mock('../../src/config/config.js', () => ({ getConfigDir: () => state.config, loadConfig: () => ({}), getMachineId: () => 'host-test', getMachineNickname: () => null }));
vi.mock('../../src/config/mesh-config.js', () => ({ getMesh: () => undefined, getMeshByRepo: () => undefined, listMeshes: () => [] }));

import { applyDaemonEnvOverrides } from '../../src/config/env-overrides.js';
import { ArtifactStore } from '../../src/artifacts/artifact-store.js';
import { assertArtifactAdmissionAllows } from '../../src/artifacts/artifact-admission.js';
import { ARTIFACT_METADATA_BUDGET_BYTES, ARTIFACT_PAYLOAD_BUDGET_BYTES } from '../../src/artifacts/types.js';
import { MeshRuntimeStore } from '../../src/mesh/mesh-runtime-store.js';
import { diffDigest, stageDiffArgs, StageDiffBlocked, STAGE_DIFF_MAX_BYTES, writeStageDiffManifest, type StageDiffScope } from '../../src/mesh/stage-diff-manifest.js';
import { StagePipelineRuntime } from '../../src/mesh/stage-pipeline-runtime.js';
import {
    assertStageDiffRetentionGrowth,
    resolveStageDiffRetentionMaxBytes,
    STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES,
    STAGE_DIFF_RETENTION_HARD_MAX_BYTES,
    STAGE_DIFF_RETENTION_MAX_BYTES_ENV,
} from '../../src/mesh/stage-diff-retention.js';
import { createProductionStagePorts, setStageArtifactRegistrar } from '../../src/mesh/stage-ports-default.js';
import { verifyAndReadArtifactBuffer } from '../../src/artifacts/artifact-store-read.js';

const TWO_GIB = 2 * 1024 * 1024 * 1024;
const PREVIEW_USED_BYTES = 1_073_677_885; // 1 GiB - 63,939 B

function createSparseFile(filePath: string, bytes: number): void {
    const fd = fs.openSync(filePath, 'wx');
    try { fs.ftruncateSync(fd, bytes); } finally { fs.closeSync(fd); }
}

let db: Database.Database;
let store: ArtifactStore;
const originalLimitEnv = process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV];

beforeEach(() => {
    delete process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV];
    state.config = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'stage-diff-retention-')));
    state.parent = { id: 'parent', meshId: 'mesh-test' };
    db = new Database(join(state.config, 'artifacts.sqlite'));
    store = new ArtifactStore(db);
    vi.spyOn(MeshRuntimeStore, 'getInstance').mockReturnValue({
        get db() { return db; },
        findQueueEntryById: (_mesh: string, id: string) => (id === 'parent' ? state.parent : undefined),
        getQueueEntries: () => [state.parent],
        transaction: (fn: () => unknown) => db.transaction(fn)(),
        updateQueueEntry: (entry: any) => { state.parent = entry; },
    } as any);
    setStageArtifactRegistrar(input => store.register(input).record.artifactId);
});

afterEach(() => {
    if (originalLimitEnv === undefined) delete process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV];
    else process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV] = originalLimitEnv;
    setStageArtifactRegistrar(null);
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(state.config, { recursive: true, force: true });
});

describe('resolveStageDiffRetentionMaxBytes', () => {
    it('defaults to 1 GiB when unset or blank', () => {
        expect(STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES).toBe(STAGE_DIFF_MAX_BYTES);
        expect(resolveStageDiffRetentionMaxBytes({})).toBe(STAGE_DIFF_MAX_BYTES);
        expect(resolveStageDiffRetentionMaxBytes({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: '' })).toBe(STAGE_DIFF_MAX_BYTES);
        expect(resolveStageDiffRetentionMaxBytes({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: '   ' })).toBe(STAGE_DIFF_MAX_BYTES);
    });

    it('accepts explicit finite operator values in [1 GiB, 4 GiB] including via config.envOverrides', () => {
        expect(resolveStageDiffRetentionMaxBytes({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: String(STAGE_DIFF_MAX_BYTES) })).toBe(STAGE_DIFF_MAX_BYTES);
        expect(resolveStageDiffRetentionMaxBytes({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: ` ${TWO_GIB} ` })).toBe(TWO_GIB);
        expect(resolveStageDiffRetentionMaxBytes({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: String(STAGE_DIFF_RETENTION_HARD_MAX_BYTES) })).toBe(STAGE_DIFF_RETENTION_HARD_MAX_BYTES);

        const bootEnv: NodeJS.ProcessEnv = {};
        const logFn = vi.fn();
        const applied = applyDaemonEnvOverrides({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: String(TWO_GIB) }, bootEnv, logFn);
        expect(applied.applied).toEqual({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: String(TWO_GIB) });
        expect(applied.unknownKeys).toEqual([]);
        expect(logFn).not.toHaveBeenCalled();
        expect(resolveStageDiffRetentionMaxBytes(bootEnv)).toBe(TWO_GIB);
    });

    it.each([
        ['zero', '0', 'invalid_format'],
        ['negative', '-1', 'invalid_format'],
        ['plus sign', `+${TWO_GIB}`, 'invalid_format'],
        ['leading zero', `0${STAGE_DIFF_MAX_BYTES}`, 'invalid_format'],
        ['float', '2147483648.5', 'invalid_format'],
        ['unit suffix', '2GiB', 'invalid_format'],
        ['scientific', '2e9', 'invalid_format'],
        ['hex', '0x80000000', 'invalid_format'],
        ['NaN', 'NaN', 'invalid_format'],
        ['Infinity', 'Infinity', 'invalid_format'],
        ['trailing junk', `${TWO_GIB}abc`, 'invalid_format'],
        ['small typo (2 instead of 2 GiB)', '2', 'below_minimum'],
        ['default - 1', String(STAGE_DIFF_MAX_BYTES - 1), 'below_minimum'],
        ['hard max + 1', String(STAGE_DIFF_RETENTION_HARD_MAX_BYTES + 1), 'exceeds_hard_limit'],
        ['huge overflow', '999999999999999999999999999999', 'exceeds_hard_limit'],
    ])('rejects invalid or overflow value (%s)', (_label, raw, reason) => {
        try {
            resolveStageDiffRetentionMaxBytes({ [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: raw });
            expect.unreachable('expected StageDiffBlocked');
        } catch (err: any) {
            expect(err.code).toBe('review_diff_budget_invalid');
            expect(err.details).toMatchObject({
                scope: 'stage_retention',
                envVar: STAGE_DIFF_RETENTION_MAX_BYTES_ENV,
                reason,
                minBytes: STAGE_DIFF_MAX_BYTES,
                maxBytes: STAGE_DIFF_RETENTION_HARD_MAX_BYTES,
            });
        }
    });
});

describe('assertStageDiffRetentionGrowth', () => {
    it('enforces exact limit vs limit+1 at default 1 GiB with accurate scope/usage/delta/limit', () => {
        const root = join(state.config, 'stage-artifacts');
        fs.mkdirSync(root);
        createSparseFile(join(root, 'retained.bin'), PREVIEW_USED_BYTES);
        const headroom = STAGE_DIFF_MAX_BYTES - PREVIEW_USED_BYTES; // 63,939 B

        expect(() => assertStageDiffRetentionGrowth(root, headroom, 1, {})).not.toThrow();

        try {
            assertStageDiffRetentionGrowth(root, headroom + 1, 1, {});
            expect.unreachable('expected artifact_storage_budget_exceeded');
        } catch (err: any) {
            expect(err.code).toBe('artifact_storage_budget_exceeded');
            expect(err.details).toEqual({
                scope: 'stage_retention',
                currentBytes: PREVIEW_USED_BYTES,
                deltaBytes: headroom + 1,
                limitBytes: STAGE_DIFF_MAX_BYTES,
                entries: 1,
            });
        }
    });

    it('enforces exact limit vs limit+1 at explicit 2 GiB operator limit and fails closed on rollback without deleting files', () => {
        const root = join(state.config, 'stage-artifacts');
        fs.mkdirSync(root);
        const retainedPath = join(root, 'retained.bin');
        createSparseFile(retainedPath, TWO_GIB - 1024);
        const raisedEnv = { [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: String(TWO_GIB) };

        expect(() => assertStageDiffRetentionGrowth(root, 1024, 1, raisedEnv)).not.toThrow();
        try {
            assertStageDiffRetentionGrowth(root, 1025, 1, raisedEnv);
            expect.unreachable('expected artifact_storage_budget_exceeded');
        } catch (err: any) {
            expect(err.code).toBe('artifact_storage_budget_exceeded');
            expect(err.details).toEqual({
                scope: 'stage_retention',
                currentBytes: TWO_GIB - 1024,
                deltaBytes: 1025,
                limitBytes: TWO_GIB,
                entries: 1,
            });
        }

        // Rollback to unset (1 GiB default): refuses new writes fail-closed and preserves existing file on disk.
        try {
            assertStageDiffRetentionGrowth(root, 0, 1, {});
            expect.unreachable('expected artifact_storage_budget_exceeded after rollback');
        } catch (err: any) {
            expect(err.code).toBe('artifact_storage_budget_exceeded');
            expect(err.details).toMatchObject({
                scope: 'stage_retention',
                currentBytes: TWO_GIB - 1024,
                deltaBytes: 0,
                limitBytes: STAGE_DIFF_MAX_BYTES,
            });
        }
        expect(fs.lstatSync(retainedPath).size).toBe(TWO_GIB - 1024);
    });

    it('preserves symlink and hardlink path refusal even when operator limit is raised', () => {
        const root = join(state.config, 'stage-artifacts');
        fs.mkdirSync(root);
        const raisedEnv = { [STAGE_DIFF_RETENTION_MAX_BYTES_ENV]: String(TWO_GIB) };
        const outside = join(state.config, 'outside.txt');
        fs.writeFileSync(outside, 'external');

        const sym = join(root, 'link.txt');
        fs.symlinkSync(outside, sym);
        expect(() => assertStageDiffRetentionGrowth(root, 1, 1, raisedEnv)).toThrow('review_diff_retention_path');
        fs.unlinkSync(sym);

        const hard = join(root, 'hard.txt');
        fs.linkSync(outside, hard);
        expect(() => assertStageDiffRetentionGrowth(root, 1, 1, raisedEnv)).toThrow('review_diff_retention_path');
        fs.unlinkSync(hard);

        const symRoot = join(state.config, 'stage-artifacts-alias');
        fs.symlinkSync(root, symRoot);
        expect(() => assertStageDiffRetentionGrowth(symRoot, 1, 1, raisedEnv)).toThrow('review_diff_retention_path');
    });

    it('rejects negative or non-integer delta arguments', () => {
        const root = join(state.config, 'stage-artifacts');
        fs.mkdirSync(root);
        expect(() => assertStageDiffRetentionGrowth(root, -1, 1, {})).toThrow('review_diff_budget_invalid');
        expect(() => assertStageDiffRetentionGrowth(root, Number.NaN, 1, {})).toThrow('review_diff_budget_invalid');
        expect(() => assertStageDiffRetentionGrowth(root, 1, -1, {})).toThrow('review_diff_budget_invalid');
    });
});

describe('production stage ports admission parity and DB budget invariance', () => {
    it('applies identical operator limit across register and writeRecovery, keeps DB budgets unchanged, and preserves existing refs', () => {
        const ports = createProductionStagePorts({ statusInstanceId: 'host-test' });
        const existing = ports.artifacts.register({
            meshId: 'mesh-test', taskId: 'parent', kind: 'diff', title: 'prior diff',
            operationKey: 'diff-prior', ext: '.txt', content: 'preserved diff evidence\n',
        });
        expect(existing.ok).toBe(true);
        if (!existing.ok) return;

        const root = join(state.config, 'stage-artifacts');
        createSparseFile(join(root, 'existing-retained.bin'), STAGE_DIFF_MAX_BYTES);

        // Under default 1 GiB, both official diff write admission paths refuse with scope=stage_retention.
        const regRefused = ports.artifacts.register({
            meshId: 'mesh-test', taskId: 'parent', kind: 'diff', title: 'blocked register',
            operationKey: 'diff-reg-blocked', ext: '.txt', content: 'x',
        });
        expect(regRefused).toMatchObject({
            ok: false,
            code: 'artifact_storage_budget_exceeded',
            details: { scope: 'stage_retention', deltaBytes: 1, limitBytes: STAGE_DIFF_MAX_BYTES },
        });
        const recRefused = ports.artifacts.writeRecovery!({
            taskId: 'parent', operationKey: 'diff-rec-blocked', ext: '.bin', content: Buffer.from('x'),
        });
        expect(recRefused).toMatchObject({
            ok: false,
            code: 'artifact_storage_budget_exceeded',
            details: { scope: 'stage_retention', deltaBytes: 1, limitBytes: STAGE_DIFF_MAX_BYTES },
        });

        // Under explicit invalid env, both paths fail closed with review_diff_budget_invalid.
        process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV] = String(STAGE_DIFF_RETENTION_HARD_MAX_BYTES + 1);
        expect(ports.artifacts.register({
            meshId: 'mesh-test', taskId: 'parent', kind: 'diff', title: 'invalid limit',
            operationKey: 'diff-reg-invalid', ext: '.txt', content: 'x',
        })).toMatchObject({ ok: false, code: 'review_diff_budget_invalid', details: { scope: 'stage_retention', reason: 'exceeds_hard_limit' } });
        expect(ports.artifacts.writeRecovery!({
            taskId: 'parent', operationKey: 'diff-rec-invalid', ext: '.bin', content: Buffer.from('x'),
        })).toMatchObject({ ok: false, code: 'review_diff_budget_invalid', details: { scope: 'stage_retention', reason: 'exceeds_hard_limit' } });

        // Under explicit 2 GiB operator limit, both official paths admit new diff evidence.
        process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV] = String(TWO_GIB);
        const regAllowed = ports.artifacts.register({
            meshId: 'mesh-test', taskId: 'parent', kind: 'diff', title: 'admitted register',
            operationKey: 'diff-reg-ok', ext: '.txt', content: 'admitted under 2 GiB\n',
        });
        expect(regAllowed.ok).toBe(true);
        const recAllowed = ports.artifacts.writeRecovery!({
            taskId: 'parent', operationKey: 'diff-rec-ok', ext: '.bin', content: Buffer.from('recovery admitted\n'),
        });
        expect(recAllowed.ok).toBe(true);

        // Prior registered artifact record and bytes stay intact and readable.
        const priorRecord = store.get(existing.artifactId)!;
        expect(verifyAndReadArtifactBuffer(priorRecord).buffer.toString('utf8')).toBe('preserved diff evidence\n');

        // session_artifacts DB payload and metadata budgets remain completely unchanged at 1 GiB / 64 MiB.
        expect(() => assertArtifactAdmissionAllows(
            { rowCount: 1, metadataBytes: 4096, payloadBytes: ARTIFACT_PAYLOAD_BUDGET_BYTES },
            { metadataBytes: 4096, payloadBytes: 1 },
        )).toThrow(/Artifact payload budget exceeded/);
        expect(() => assertArtifactAdmissionAllows(
            { rowCount: 1, metadataBytes: ARTIFACT_METADATA_BUDGET_BYTES, payloadBytes: 0 },
            { metadataBytes: 1, payloadBytes: 0 },
        )).toThrow(/Artifact metadata budget exceeded/);
    });

    it('propagates scope/usage/delta/limit through writeStageDiffManifest and StagePipelineRuntime stage detail', async () => {
        const ports = createProductionStagePorts({ statusInstanceId: 'host-test' });
        const root = join(state.config, 'stage-artifacts');
        fs.mkdirSync(root);
        createSparseFile(join(root, 'preview-fill.bin'), PREVIEW_USED_BYTES);

        const scope: StageDiffScope = {
            meshId: 'mesh-test', parentTaskId: 'parent', taskId: 'parent', round: 1,
            producerRole: 'pipeline', originDaemonId: 'host-test',
            baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40),
            checkout: { path: '/fixture', identity: '1:2' }, gitlinks: { base: '', head: '' },
        };
        const payload = Buffer.alloc(64 * 1024, 0x61); // 64 KiB > 63,939 B headroom
        const makeSources = () => [{
            repo: 'root' as const, baseSha: scope.baseSha, headSha: scope.headSha,
            gitArgs: stageDiffArgs(scope.baseSha, scope.headSha),
            stream: async function* () { yield payload; },
        }];

        await expect(writeStageDiffManifest({
            artifacts: ports.artifacts, scope, sources: makeSources(), operationKey: 'diff-scope-check',
        })).rejects.toMatchObject({
            code: 'artifact_storage_budget_exceeded',
            details: {
                scope: 'stage_retention',
                currentBytes: expect.any(Number),
                deltaBytes: expect.any(Number),
                limitBytes: STAGE_DIFF_MAX_BYTES,
                bytes: payload.length,
                sha256: diffDigest(payload),
                completeByteCount: true,
            },
        });

        process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV] = '2GiB';
        await expect(writeStageDiffManifest({
            artifacts: ports.artifacts, scope, sources: makeSources(), operationKey: 'diff-invalid-env',
        })).rejects.toMatchObject({
            code: 'review_diff_budget_invalid',
            details: { scope: 'stage_retention', reason: 'invalid_format' },
        });

        process.env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV] = String(TWO_GIB);
        const admitted = await writeStageDiffManifest({
            artifacts: ports.artifacts, scope, sources: makeSources(), operationKey: 'diff-raised-ok',
        });
        expect(admitted.manifest.sha256).toBe(diffDigest(payload));

        // Verify StagePipelineRuntime surfaces scope/usage/delta/limit in review_diff_capture_blocked.
        const runtime = new StagePipelineRuntime({
            ...ports,
            workspaceOf: () => state.config,
            pipelineCeilingMs: () => 60_000,
            queue: {
                ...ports.queue,
                reviewDiffCurrent: () => false,
                reviewWriterSettled: () => true,
                validateReviewCapture: () => {
                    throw new StageDiffBlocked('artifact_storage_budget_exceeded', {
                        scope: 'stage_retention', currentBytes: PREVIEW_USED_BYTES, deltaBytes: 65536, limitBytes: STAGE_DIFF_MAX_BYTES,
                    });
                },
            },
        });
        const parentEntry: any = {
            id: 'parent', meshId: 'mesh-test', revision: 1, status: 'assigned',
            stagePlan: { review: true },
            stageState: {
                phase: 'awaiting_review', round: 1, baseSha: scope.baseSha, startedAt: new Date().toISOString(),
                stageHeads: [{ round: 1, rootSha: scope.headSha }],
                artifacts: { diff: [], selfCheck: [], verdict: [] }, reviewTaskIds: [],
            },
        };
        await expect(runtime['runEffect'](parentEntry, { kind: 'create_review_child', round: 1 })).rejects.toThrow(
            `review_diff_capture_blocked: artifact_storage_budget_exceeded (scope=stage_retention, usage=${PREVIEW_USED_BYTES}, delta=65536, limit=${STAGE_DIFF_MAX_BYTES}).`,
        );
    });
});
