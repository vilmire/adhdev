/** Physical stage-input retention admission, including unregistered chunks and recovery journals. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { StageDiffBlocked, STAGE_DIFF_MAX_BYTES } from './stage-diff-manifest.js';

// Existing artifact contracts, mirrored here because mesh cannot value-import artifacts.
const METADATA_BUDGET = 64 * 1024 * 1024, ROW_FLOOR = 4096, FREE_RESERVE = 64 * 1024 * 1024;
const MAX_METADATA_ENTRIES = Math.floor(METADATA_BUDGET / ROW_FLOOR);
export const STAGE_DIFF_RETENTION_MAX_BYTES_ENV = 'ADHDEV_STAGE_DIFF_RETENTION_MAX_BYTES';
export const STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES = STAGE_DIFF_MAX_BYTES;
/** Finite local-operator ceiling (4 GiB) when explicitly opted in via config.envOverrides or process.env. */
export const STAGE_DIFF_RETENTION_HARD_MAX_BYTES = 4 * 1024 * 1024 * 1024;

function invalidRetentionBudget(reason: 'invalid_format' | 'below_minimum' | 'exceeds_hard_limit'): never {
    throw new StageDiffBlocked('review_diff_budget_invalid', {
        scope: 'stage_retention',
        envVar: STAGE_DIFF_RETENTION_MAX_BYTES_ENV,
        reason,
        minBytes: STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES,
        maxBytes: STAGE_DIFF_RETENTION_HARD_MAX_BYTES,
    });
}

/**
 * Resolve the physical stage-diff retention byte ceiling from local operator env/config.
 * Default stays 1 GiB; only an explicit strict base-10 byte integer in [1 GiB, 4 GiB] raises it.
 */
export function resolveStageDiffRetentionMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env[STAGE_DIFF_RETENTION_MAX_BYTES_ENV];
    if (raw === undefined) return STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES;
    if (typeof raw !== 'string') invalidRetentionBudget('invalid_format');
    const trimmed = raw.trim();
    if (trimmed === '') return STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES;
    if (!/^[1-9]\d*$/.test(trimmed)) invalidRetentionBudget('invalid_format');
    const parsed = BigInt(trimmed);
    if (parsed < BigInt(STAGE_DIFF_RETENTION_DEFAULT_MAX_BYTES)) invalidRetentionBudget('below_minimum');
    if (parsed > BigInt(STAGE_DIFF_RETENTION_HARD_MAX_BYTES)) invalidRetentionBudget('exceeds_hard_limit');
    return Number(parsed);
}

/** Synchronous check+publish callers cannot interleave on the host event loop. No evidence is pruned. */
export function assertStageDiffRetentionGrowth(root: string, deltaBytes: number, deltaEntries = 1, env: NodeJS.ProcessEnv = process.env): void {
    if (!Number.isSafeInteger(deltaBytes) || deltaBytes < 0 || !Number.isSafeInteger(deltaEntries) || deltaEntries < 0) {
        throw new StageDiffBlocked('review_diff_budget_invalid', { scope: 'stage_retention', deltaBytes, deltaEntries });
    }
    const limitBytes = resolveStageDiffRetentionMaxBytes(env);
    let bytes = 0, entries = 0;
    const pending = [root];
    while (pending.length) {
        const directory = pending.pop()!;
        if (!fs.existsSync(directory)) continue;
        if (fs.realpathSync.native(directory) !== directory || fs.lstatSync(directory).isSymbolicLink()) throw new StageDiffBlocked('review_diff_retention_path', { directory });
        const handle = fs.opendirSync(directory);
        try { for (;;) {
            const entry = handle.readSync();
            if (!entry) break;
            const file = path.join(directory, entry.name), st = fs.lstatSync(file);
            entries++;
            if (entries > MAX_METADATA_ENTRIES) throw new StageDiffBlocked('artifact_storage_budget_exceeded', {
                scope: 'stage_retention_metadata', currentBytes: entries * ROW_FLOOR, deltaBytes: deltaEntries * ROW_FLOOR, limitBytes: METADATA_BUDGET, entries, deltaEntries,
            });
            if (st.isSymbolicLink()) throw new StageDiffBlocked('review_diff_retention_path', { file });
            if (st.isDirectory()) pending.push(file);
            else if (st.isFile() && st.nlink === 1) bytes += st.size;
            else throw new StageDiffBlocked('review_diff_retention_path', { file });
        } } finally { handle.closeSync(); }
    }
    if (bytes > limitBytes || deltaBytes > limitBytes - bytes) throw new StageDiffBlocked('artifact_storage_budget_exceeded', {
        scope: 'stage_retention', currentBytes: bytes, deltaBytes, limitBytes, entries,
    });
    if (entries > MAX_METADATA_ENTRIES || deltaEntries > MAX_METADATA_ENTRIES - entries) throw new StageDiffBlocked('artifact_storage_budget_exceeded', {
        scope: 'stage_retention_metadata', currentBytes: entries * ROW_FLOOR, deltaBytes: deltaEntries * ROW_FLOOR, limitBytes: METADATA_BUDGET, entries, deltaEntries,
    });
    let ancestor = root;
    while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
    if (fs.realpathSync.native(ancestor) !== ancestor) throw new StageDiffBlocked('review_diff_retention_path', { ancestor });
    const disk = fs.statfsSync(ancestor);
    const freeBytes = disk.bavail * disk.bsize;
    if (freeBytes < FREE_RESERVE || deltaBytes > freeBytes - FREE_RESERVE) throw new StageDiffBlocked('artifact_storage_budget_exceeded', {
        scope: 'stage_free_reserve', deltaBytes, freeBytes, reserveBytes: FREE_RESERVE,
    });
}
