import { execFileSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { meshNodeIdMatches } from '@adhdev/mesh-shared';
import { parseConfigText } from '../config/config-text.js';
import { gitChildEnv, GIT_LOCAL_TIMEOUT_MS } from '../git/git-locale.js';
import { normalizeRefineDistList, validateMeshRefineSchedule } from './refine-schedule.js';
import type { MeshRefineSchedulePlan } from './refine-schedule.js';

export const MESH_REFINE_VALIDATION_CATEGORIES = ['typecheck', 'test', 'lint', 'build'] as const;
export type MeshRefineValidationCategory = typeof MESH_REFINE_VALIDATION_CATEGORIES[number];

/**
 * DOCS-ROOT: change-impact scope for a validation command. Mirrors ChangeImpactKind
 * (git-status) so a command can declare WHICH change areas it should run in:
 *   'daemon' — run when a daemon-runtime package changed,
 *   'web'    — run when a web package changed,
 *   'none'   — run when ONLY docs/markers changed (a docs-only branch).
 * A command with NO `scopes` runs in every area (backward-compatible: the full set
 * runs as before). This lets a repo declare a light docs-only profile — e.g. a
 * `docs:verify` command scoped `['none']` — that runs on a docs-only branch while the
 * heavy typecheck/test commands (implicitly all-areas, or scoped ['web','daemon'])
 * are skipped. The scoping is applied only when the branch's changeArea is known;
 * fail-open (unknown change area → every command runs).
 */
export const MESH_REFINE_VALIDATION_SCOPES = ['none', 'web', 'daemon'] as const;
export type MeshRefineValidationScope = typeof MESH_REFINE_VALIDATION_SCOPES[number];

export interface RepoMeshRefineValidationCommandConfig {
    /** Executable name or a whitespace-tokenized command string. Never executed through a shell. */
    command: string;
    /** Optional explicit argv. Prefer this over shell-like command strings. */
    args?: string[];
    category?: MeshRefineValidationCategory;
    cwd?: string;
    timeoutMs?: number;
    outputLimitBytes?: number;
    env?: Record<string, string>;
    /**
     * DOCS-ROOT: change-impact scopes this command runs in ('none' | 'web' | 'daemon').
     * Omitted → runs in every area (backward-compatible). Empty array is treated the
     * same as omitted (runs everywhere) rather than "runs nowhere".
     */
    scopes?: MeshRefineValidationScope[];
    /** REFINE-LANES: stable id referenced by validation.schedule (required when a schedule is set). */
    id?: string;
    /** REFINE-LANES: dist/ trees this command reads (undeclared = reads everything). */
    reads?: string[];
    /** REFINE-LANES: repo paths this command may mutate — rebuilt dist/ trees AND temporarily rewritten sources ([] = none). Required in overlapping phases. */
    writes?: string[];
}

export interface RepoMeshRefineConfig {
    version: 1;
    /**
     * Narrow Refinery opt-in for monorepos with submodule gitlinks.
     * When true, Refinery may non-force publish unreachable submodule gitlink
     * commits to the submodule remote main branch after validation and
     * patch-equivalence pass, then verify remote-main reachability.
     */
    allowAutoPublishSubmoduleMainCommits?: boolean;
    validation?: {
        required?: boolean;
        /**
         * M2-2 (v2): how Refinery sources its bootstrap stage.
         *   'inherit' (default) — consume the worktree_bootstrap config/state:
         *     skip when the node's bootstrap is 'ready' (staleInputs unchanged),
         *     run the worktree_bootstrap definition when stale/never-ran.
         *   'skip' — no bootstrap stage at all (validation commands run as-is).
         */
        bootstrap?: 'inherit' | 'skip';
        /**
         * DEPRECATED (M2-2): define bootstrap once in
         * .adhdev/worktree_bootstrap.json instead. Still honored when no
         * worktree_bootstrap config exists, with a deprecation warning; when
         * both exist the worktree_bootstrap config wins.
         */
        bootstrapCommands?: RepoMeshRefineValidationCommandConfig[];
        commands?: RepoMeshRefineValidationCommandConfig[];
        /**
         * REFINE-LANES: optional parallel-lane schedule (see refine-schedule.ts).
         * Absent → commands run serially in array order, exactly as before.
         */
        schedule?: {
            prepare?: RepoMeshRefineValidationCommandConfig[];
            phases: Array<{ id: string; concurrency?: number; lanes: Array<{ id: string; commands: string[]; env?: Record<string, string> }> }>;
        };
        /**
         * LIGHT-TASK: named validation profiles — each a subset of the configured
         * command ids (no new command definitions). A profile run executes only those
         * commands; every other gate is recorded `skipped_by_profile`.
         */
        profiles?: Record<string, { commands: string[] }>;
        /** Profile applied to worktree refines that name no profile; must be a declared profile. Absent → full set. */
        defaultProfile?: string;
    };
}

export const MESH_REFINE_PROFILE_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export interface MeshRefineValidationCommandPlan {
    command: string;
    args: string[];
    displayCommand: string;
    category: MeshRefineValidationCategory | 'custom';
    source: string;
    cwd?: string;
    timeoutMs?: number;
    outputLimitBytes?: number;
    env?: Record<string, string>;
    /** DOCS-ROOT: normalized change-impact scopes; absent → runs in every area. */
    scopes?: MeshRefineValidationScope[];
    /** REFINE-LANES: see RepoMeshRefineValidationCommandConfig. */
    id?: string;
    reads?: string[];
    writes?: string[];
}

export interface MeshRefineConfigLoadResult {
    config?: RepoMeshRefineConfig;
    source: string;
    sourceType: 'mesh_policy' | 'repo_file' | 'unavailable' | 'invalid';
    path?: string;
    /**
     * BASE-REF-CONFIG-FALLBACK: set when the config was read from the base branch
     * (`git show <baseRef>:<location>`) because the worktree itself has no config
     * file — the branch predates the commit that introduced the config.
     */
    baseRef?: string;
    error?: string;
}

/**
 * BASE-REF-CONFIG-FALLBACK options for {@link loadMeshRefineConfig}.
 *
 * ## The failure this closes (live, 2026-10-01)
 *
 * A coordinator committed `.adhdev/refine.json` to main AFTER its worktree nodes
 * were cut. Every worktree branch predated the config, so the loader — which only
 * looked at the worktree's files — reported `validation_unavailable` for every
 * node, and finished work could not land without a manual rebase per node.
 *
 * ## Trust model
 *
 * The worktree's own config still wins when it has one (unchanged: a branch that
 * registers a new gate in refine.json is how gates are added). The base branch is
 * consulted ONLY when the worktree has no config file at any location. Base-branch
 * content is already landed, so this widens nothing a worker can control — and it
 * also means a branch can no longer switch validation off merely by deleting the
 * config file that main carries.
 */
export interface MeshRefineConfigLoadOptions {
    /** Refs tried in order (e.g. pinned baseHead, `origin/main`, `main`). Missing refs are skipped. */
    baseRefs?: string[];
    /** Directory git runs in for `git show` (defaults to the workspace — a worktree shares the object store). */
    gitCwd?: string;
}

export interface MeshRefineValidationPlan {
    source: string;
    sourceType: MeshRefineConfigLoadResult['sourceType'];
    /** M2-2: how the bootstrap stage is sourced ('inherit' consumes worktree_bootstrap; 'skip' disables it). */
    bootstrapMode: 'inherit' | 'skip';
    bootstrapCommands: MeshRefineValidationCommandPlan[];
    commands: MeshRefineValidationCommandPlan[];
    /** REFINE-LANES: the validated lane schedule; absent → serial in array order. */
    schedule?: MeshRefineSchedulePlan;
    /** LIGHT-TASK: validated named profiles (command-id subsets); absent → none declared. */
    profiles?: Record<string, { commands: string[] }>;
    /** Validated `validation.defaultProfile` (names a declared profile); absent → full set. */
    defaultProfile?: string;
    rejectedCommands: Array<Record<string, unknown>>;
    /** M2-2: deprecation notices (e.g. validation.bootstrapCommands present). */
    deprecationWarnings: string[];
    suggestions: RepoMeshRefineValidationCommandConfig[];
    suggestedConfig?: RepoMeshRefineConfig;
    unavailableReason?: string;
}

export const MESH_REFINE_CONFIG_LOCATIONS = [
    '.adhdev/refine.json',
    '.adhdev/refine.yaml',
    '.adhdev/refine.yml',
    '.adhdev/repo-mesh-refine.json',
    '.adhdev/repo-mesh-refine.yaml',
    '.adhdev/repo-mesh-refine.yml',
    'repo-mesh.refine.json',
    'repo-mesh.refine.yaml',
    'repo-mesh.refine.yml',
];

// NOTE: this schema is documentation only — returned by get_mesh_refine_config_schema
// for humans/tools to read. The real gate is validateMeshRefineConfig() below, a
// hand-written validator that does NOT run this schema through a JSON-schema engine.
// It enforces: version === 1, validation.bootstrap in ('inherit'|'skip'), each command's
// `command` (non-empty after tokenizing), args (string[]), cwd (string), timeoutMs
// (1000-1800000 for validation, 1000-600000 for bootstrap), outputLimitBytes (1024-1048576), env (string map), scopes (enum set).
// It also enforces validation.schedule (refine-schedule.ts): command ids unique, every command placed
// exactly once, and no dist writer able to overlap a reader in another lane — a refused schedule
// makes the whole config invalid.
// It does NOT enforce: array length bounds (commands/bootstrapCommands accept any count,
// including zero), additionalProperties:false (unknown keys pass through silently), or
// the `category` enum (an unrecognized value is coerced to 'custom' rather than rejected).
// Keep this schema's declared constraints truthful to that — don't add a bound here
// (minItems/maxItems/etc.) unless validateMeshRefineConfig is updated to enforce it too.
export const MESH_REFINE_CONFIG_SCHEMA = {
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    title: 'ADHDev Repo Mesh Refinery Config',
    type: 'object',
    additionalProperties: false,
    required: ['version'],
    properties: {
        version: { const: 1 },
        allowAutoPublishSubmoduleMainCommits: {
            type: 'boolean',
            default: false,
            description: 'When true, Refinery may non-force publish submodule gitlink commits referenced by the refined root tree to each submodule\'s configured default branch after validation and patch-equivalence pass, then verify reachability.',
        },
        validation: {
            type: 'object',
            additionalProperties: false,
            properties: {
                required: { type: 'boolean', default: true },
                bootstrap: {
                    enum: ['inherit', 'skip'],
                    default: 'inherit',
                    description: "M2-2 (v2): 'inherit' consumes the worktree_bootstrap config/state (skip when ready, rerun when stale); 'skip' disables the bootstrap stage entirely.",
                },
                commands: {
                    type: 'array',
                    description: 'Not schema-length-limited: validateMeshRefineConfig accepts any number of commands (including zero).',
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['command'],
                        properties: {
                            command: { type: 'string', minLength: 1 },
                            args: { type: 'array', items: { type: 'string' } },
                            category: { enum: [...MESH_REFINE_VALIDATION_CATEGORIES, 'custom'] },
                            cwd: { type: 'string' },
                            timeoutMs: { type: 'number', minimum: 1000, maximum: 1800000 },
                            outputLimitBytes: { type: 'number', minimum: 1024, maximum: 1048576 },
                            env: { type: 'object', additionalProperties: { type: 'string' } },
                            scopes: {
                                type: 'array',
                                items: { enum: [...MESH_REFINE_VALIDATION_SCOPES] },
                                description: "DOCS-ROOT: change-impact scopes this command runs in ('none'=docs-only, 'web', 'daemon'). Omitted/empty → runs in every area.",
                            },
                            id: { type: 'string', description: 'REFINE-LANES: stable id referenced by validation.schedule; required (and unique) when a schedule is set.' },
                            reads: { type: 'array', items: { type: 'string' }, description: "REFINE-LANES: dist/ trees this command reads. Undeclared = reads everything ('*')." },
                            writes: { type: 'array', items: { type: 'string' }, description: 'REFINE-LANES: repo paths this command may mutate (rebuilt dist/ trees and temporarily rewritten sources). Required ([] when none) for commands in a phase whose lanes overlap.' },
                        },
                    },
                },
                profiles: {
                    type: 'object',
                    description: 'LIGHT-TASK: named validation profiles. Each profile lists command ids (a subset of validation.commands, which must carry ids); a profile run executes only those and records every other gate as skipped_by_profile. Profile names match ^[a-z][a-z0-9_-]{0,31}$.',
                    additionalProperties: {
                        type: 'object',
                        required: ['commands'],
                        properties: { commands: { type: 'array', items: { type: 'string' } } },
                    },
                },
                defaultProfile: {
                    type: 'string',
                    description: 'Name of a declared validation.profiles entry applied to worktree refines (mesh_refine_node / mesh_refine_batch) that request no profile. Must name a declared profile. Absent → the full command set. A caller can override with an explicit profile argument.',
                },
                schedule: {
                    type: 'object',
                    description: 'REFINE-LANES: optional parallel schedule. Phases run in order; lanes inside a phase run concurrently (up to concurrency); commands in a lane run in order. Every command id must be placed exactly once, and a schedule that could overlap a dist writer with a reader of that dist in another lane is refused. Absent → serial in array order.',
                    properties: {
                        prepare: { type: 'array', description: 'Commands run serially before phase 0 (shared preconditions such as prebuilding the dists lanes read). Not gate commands.' },
                        phases: {
                            type: 'array',
                            items: {
                                type: 'object',
                                required: ['id', 'lanes'],
                                properties: {
                                    id: { type: 'string' },
                                    concurrency: { type: 'number', minimum: 1 },
                                    lanes: {
                                        type: 'array',
                                        items: {
                                            type: 'object',
                                            required: ['id', 'commands'],
                                            properties: {
                                                id: { type: 'string' },
                                                commands: { type: 'array', items: { type: 'string' } },
                                                env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Env merged into every command of the lane (before the command env) — e.g. a VITEST_MAX_WORKERS cap so lanes do not starve each other.' },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
                bootstrapCommands: {
                    type: 'array',
                    description: 'DEPRECATED: define bootstrap once in .adhdev/worktree_bootstrap.json. Honored only when no worktree_bootstrap config exists (with a deprecation warning); worktree_bootstrap wins when both exist. Not schema-length-limited: validateMeshRefineConfig accepts any number of entries.',
                    items: {
                        type: 'object',
                        additionalProperties: false,
                        required: ['command'],
                        properties: {
                            command: { type: 'string', minLength: 1 },
                            args: { type: 'array', items: { type: 'string' } },
                            category: { enum: [...MESH_REFINE_VALIDATION_CATEGORIES, 'custom'] },
                            cwd: { type: 'string' },
                            timeoutMs: { type: 'number', minimum: 1000, maximum: 600000 },
                            outputLimitBytes: { type: 'number', minimum: 1024, maximum: 1048576 },
                            env: { type: 'object', additionalProperties: { type: 'string' } },
                            scopes: {
                                type: 'array',
                                items: { enum: [...MESH_REFINE_VALIDATION_SCOPES] },
                            },
                        },
                    },
                },
            },
        },
    },
} as const;

export function isMeshConfigRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

// True shell metacharacters — never allowed anywhere in a config command, on
// any platform. Note: backslash is deliberately NOT in this set; it is handled
// separately (allowed only in the win32 executable token).
const SHELL_METACHAR_RE = /[;&|<>`$\n\r'"]/;
// Per-token allowlist for argument tokens and non-win32 executable tokens.
const SAFE_TOKEN_RE = /^[A-Za-z0-9_@./:=+-]+$/;
// Executable token on win32: same as SAFE_TOKEN_RE but also permits backslash so
// an absolute path like C:\Users\me\AppData\Roaming\npm\npm.cmd is accepted.
const SAFE_WIN32_EXEC_TOKEN_RE = /^[A-Za-z0-9_@./:=+\\-]+$/;

export function tokenizeCommandString(command: string): string[] | null {
    const trimmed = command.trim();
    if (!trimmed) return null;
    // Explicit config may name any executable, but the Refinery never invokes a shell.
    // Reject shell syntax, quotes and substitutions so config cannot smuggle a compound command.
    // Backslash is the one exception (handled per-token below): rejecting it here
    // would block legitimate win32 absolute .cmd paths, but it is never a shell
    // metacharacter in the no-shell execFile boundary we run under.
    if (SHELL_METACHAR_RE.test(trimmed)) return null;
    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (!tokens.length) return null;
    const isWin32 = process.platform === 'win32';
    for (let i = 0; i < tokens.length; i++) {
        // Backslash is permitted ONLY in the executable (first) token, ONLY on
        // win32. Every other token (and all tokens off win32) uses the strict
        // allowlist with no backslash.
        const re = (isWin32 && i === 0) ? SAFE_WIN32_EXEC_TOKEN_RE : SAFE_TOKEN_RE;
        if (!re.test(tokens[i])) return null;
    }
    return tokens;
}

function validateCategory(value: unknown): MeshRefineValidationCategory | 'custom' {
    return typeof value === 'string' && ([...MESH_REFINE_VALIDATION_CATEGORIES, 'custom'] as string[]).includes(value)
        ? value as MeshRefineValidationCategory | 'custom'
        : 'custom';
}

export function normalizeMeshCommandConfig(entry: unknown, source: string, context: 'validation' | 'bootstrap' = 'bootstrap'): { command?: MeshRefineValidationCommandPlan; rejected?: Record<string, unknown> } {
    if (!isMeshConfigRecord(entry) || typeof entry.command !== 'string') {
        return { rejected: { source, reason: 'validation command must be an object with a command string' } };
    }

    const commandText = entry.command.trim();
    const explicitArgs = Array.isArray(entry.args) ? entry.args : undefined;
    if (explicitArgs && !explicitArgs.every(arg => typeof arg === 'string')) {
        return { rejected: { source, command: commandText, reason: 'args must be an array of strings' } };
    }

    let command = commandText;
    let args = explicitArgs ? [...explicitArgs] : [];
    if (!explicitArgs) {
        const tokens = tokenizeCommandString(commandText);
        if (!tokens) return { rejected: { source, command: commandText, reason: 'unsafe command string is not allowlisted' } };
        command = tokens[0];
        args = tokens.slice(1);
    } else if (!tokenizeCommandString(command)) {
        return { rejected: { source, command: commandText, reason: 'unsafe executable name is not allowlisted' } };
    }

    if (args.some(arg => /[\n\r\0]/.test(arg))) {
        return { rejected: { source, command: commandText, reason: 'args cannot contain control characters' } };
    }
    if (entry.cwd !== undefined && typeof entry.cwd !== 'string') {
        return { rejected: { source, command: commandText, reason: 'cwd must be a string when provided' } };
    }
    // Shared with worktree bootstrap: only validation commands get the larger suite budget.
    const maxTimeoutMs = context === 'validation' ? 1800000 : 600000;
    if (entry.timeoutMs !== undefined && (typeof entry.timeoutMs !== 'number' || !Number.isFinite(entry.timeoutMs) || entry.timeoutMs < 1000 || entry.timeoutMs > maxTimeoutMs)) {
        return { rejected: { source, command: commandText, reason: `timeoutMs must be between 1000 and ${maxTimeoutMs}` } };
    }
    if (entry.outputLimitBytes !== undefined && (typeof entry.outputLimitBytes !== 'number' || !Number.isFinite(entry.outputLimitBytes) || entry.outputLimitBytes < 1024 || entry.outputLimitBytes > 1048576)) {
        return { rejected: { source, command: commandText, reason: 'outputLimitBytes must be between 1024 and 1048576' } };
    }
    if (entry.env !== undefined && (!isMeshConfigRecord(entry.env) || !Object.values(entry.env).every(value => typeof value === 'string'))) {
        return { rejected: { source, command: commandText, reason: 'env must be an object of string values' } };
    }
    // DOCS-ROOT: validate + normalize the optional change-impact scopes.
    let scopes: MeshRefineValidationScope[] | undefined;
    if (entry.scopes !== undefined) {
        if (!Array.isArray(entry.scopes) || !entry.scopes.every(s => (MESH_REFINE_VALIDATION_SCOPES as readonly string[]).includes(s as string))) {
            return { rejected: { source, command: commandText, reason: `scopes must be an array of ${MESH_REFINE_VALIDATION_SCOPES.join(' | ')}` } };
        }
        // De-dupe; an empty array means "no restriction" (runs everywhere), so drop it.
        const deduped = [...new Set(entry.scopes as MeshRefineValidationScope[])];
        scopes = deduped.length ? deduped : undefined;
    }
    // REFINE-LANES: optional schedule metadata.
    if (entry.id !== undefined && (typeof entry.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(entry.id))) {
        return { rejected: { source, command: commandText, reason: 'id must be 1-80 chars of [A-Za-z0-9_.:-]' } };
    }
    const reads = normalizeRefineDistList(entry.reads);
    if (reads.error) return { rejected: { source, command: commandText, reason: `reads ${reads.error}` } };
    const writes = normalizeRefineDistList(entry.writes);
    if (writes.error) return { rejected: { source, command: commandText, reason: `writes ${writes.error}` } };

    return {
        command: {
            command,
            args,
            displayCommand: [command, ...args].join(' '),
            category: validateCategory(entry.category),
            source,
            ...(typeof entry.cwd === 'string' && entry.cwd.trim() ? { cwd: entry.cwd.trim() } : {}),
            ...(typeof entry.timeoutMs === 'number' ? { timeoutMs: entry.timeoutMs } : {}),
            ...(typeof entry.outputLimitBytes === 'number' ? { outputLimitBytes: entry.outputLimitBytes } : {}),
            ...(isMeshConfigRecord(entry.env) ? { env: entry.env as Record<string, string> } : {}),
            ...(scopes ? { scopes } : {}),
            ...(typeof entry.id === 'string' ? { id: entry.id } : {}),
            ...(reads.list ? { reads: reads.list } : {}),
            ...(writes.list ? { writes: writes.list } : {}),
        },
    };
}

const isRecord = isMeshConfigRecord;

export function validateMeshRefineConfig(config: unknown, source = 'inline'): { valid: boolean; errors: string[]; bootstrapCommands: MeshRefineValidationCommandPlan[]; commands: MeshRefineValidationCommandPlan[]; schedule?: MeshRefineSchedulePlan; profiles?: Record<string, { commands: string[] }>; defaultProfile?: string; rejectedCommands: Array<Record<string, unknown>>; bootstrapMode: 'inherit' | 'skip'; deprecationWarnings: string[] } {
    const errors: string[] = [];
    const bootstrapCommands: MeshRefineValidationCommandPlan[] = [];
    const commands: MeshRefineValidationCommandPlan[] = [];
    const rejectedCommands: Array<Record<string, unknown>> = [];
    const deprecationWarnings: string[] = [];
    let bootstrapMode: 'inherit' | 'skip' = 'inherit';

    if (!isRecord(config)) return { valid: false, errors: ['config must be an object'], bootstrapCommands, commands, rejectedCommands, bootstrapMode, deprecationWarnings };
    if (config.version !== 1) errors.push('version must be 1');
    if (config.allowAutoPublishSubmoduleMainCommits !== undefined && typeof config.allowAutoPublishSubmoduleMainCommits !== 'boolean') {
        errors.push('allowAutoPublishSubmoduleMainCommits must be a boolean when provided');
    }
    const validation = config.validation;
    if (validation !== undefined && !isRecord(validation)) errors.push('validation must be an object');
    const rawBootstrapMode = isRecord(validation) ? validation.bootstrap : undefined;
    if (rawBootstrapMode !== undefined) {
        if (rawBootstrapMode === 'inherit' || rawBootstrapMode === 'skip') {
            bootstrapMode = rawBootstrapMode;
        } else {
            errors.push("validation.bootstrap must be 'inherit' or 'skip' when provided");
        }
    }
    const rawCommands = isRecord(validation) ? validation.commands : undefined;
    const rawBootstrapCommands = isRecord(validation) ? validation.bootstrapCommands : undefined;
    if (rawCommands !== undefined && !Array.isArray(rawCommands)) errors.push('validation.commands must be an array');
    if (rawBootstrapCommands !== undefined && !Array.isArray(rawBootstrapCommands)) errors.push('validation.bootstrapCommands must be an array');
    if (Array.isArray(rawBootstrapCommands) && rawBootstrapCommands.length > 0) {
        deprecationWarnings.push('validation.bootstrapCommands is deprecated: define bootstrap once in .adhdev/worktree_bootstrap.json. It still runs when no worktree_bootstrap config exists; when both exist the worktree_bootstrap config wins.');
    }
    if (Array.isArray(rawBootstrapCommands)) {
        rawBootstrapCommands.forEach((entry, index) => {
            const normalized = normalizeMeshCommandConfig(entry, `${source}:validation.bootstrapCommands[${index}]`);
            if (normalized.command) bootstrapCommands.push(normalized.command);
            if (normalized.rejected) rejectedCommands.push(normalized.rejected);
        });
    }
    if (Array.isArray(rawCommands)) {
        rawCommands.forEach((entry, index) => {
            const normalized = normalizeMeshCommandConfig(entry, `${source}:validation.commands[${index}]`, 'validation');
            if (normalized.command) commands.push(normalized.command);
            if (normalized.rejected) rejectedCommands.push(normalized.rejected);
        });
    }
    if (rejectedCommands.length) errors.push('one or more validation commands are invalid');
    // REFINE-LANES: a schedule is validated against the normalized commands. Any
    // schedule error (dropped/duplicated gate, dist writer/reader overlap)
    // invalidates the whole config — a refused schedule never silently degrades.
    let schedule: MeshRefineSchedulePlan | undefined;
    const rawSchedule = isRecord(validation) ? validation.schedule : undefined;
    if (rawSchedule !== undefined && !rejectedCommands.length) {
        const result = validateMeshRefineSchedule(rawSchedule, commands, (entry, index) =>
            normalizeMeshCommandConfig(entry, `${source}:validation.schedule.prepare[${index}]`, 'validation'));
        errors.push(...result.errors);
        schedule = result.schedule;
    }
    const profiles = isRecord(validation) ? normalizeMeshRefineProfiles(validation.profiles, commands, errors) : undefined;
    let defaultProfile: string | undefined;
    if (isRecord(validation) && validation.defaultProfile !== undefined) {
        const name = validation.defaultProfile;
        if (typeof name !== 'string' || !profiles || !Object.hasOwn(profiles, name)) {
            errors.push(`validation.defaultProfile references unknown profile "${String(name)}"`);
        } else defaultProfile = name;
    }
    return { valid: errors.length === 0, errors, bootstrapCommands, commands, ...(schedule ? { schedule } : {}), ...(profiles ? { profiles } : {}), ...(defaultProfile ? { defaultProfile } : {}), rejectedCommands, bootstrapMode, deprecationWarnings };
}

/**
 * LIGHT-TASK: validate `validation.profiles`. A profile is a list of EXISTING command
 * ids — it never defines commands, so a profile cannot smuggle in a gate the full run
 * does not have. An unknown id, a duplicate id, a bad profile name, or an empty list
 * invalidates the whole config (a profile that silently shrinks is the failure mode).
 */
export function normalizeMeshRefineProfiles(
    raw: unknown,
    commands: MeshRefineValidationCommandPlan[],
    errors: string[],
): Record<string, { commands: string[] }> | undefined {
    if (raw === undefined) return undefined;
    if (!isRecord(raw)) { errors.push('validation.profiles must be an object'); return undefined; }
    const ids = new Set(commands.map(c => c.id).filter((id): id is string => !!id));
    const out: Record<string, { commands: string[] }> = {};
    for (const [name, def] of Object.entries(raw)) {
        const where = `validation.profiles.${name}`;
        if (!MESH_REFINE_PROFILE_NAME_RE.test(name)) { errors.push(`${where}: profile name must match ${MESH_REFINE_PROFILE_NAME_RE}`); continue; }
        if (!isRecord(def) || !Array.isArray(def.commands) || def.commands.length === 0 || !def.commands.every(c => typeof c === 'string')) {
            errors.push(`${where}.commands must be a non-empty array of command ids`);
            continue;
        }
        const list = def.commands as string[];
        if (new Set(list).size !== list.length) errors.push(`${where}.commands lists a command id twice`);
        for (const id of list) if (!ids.has(id)) errors.push(`${where}.commands references unknown command id "${id}" (profiles may only select validation.commands that carry an id)`);
        out[name] = { commands: [...new Set(list)] };
    }
    return Object.keys(out).length ? out : undefined;
}

function readConfigFromBaseRef(gitCwd: string, ref: string, relative: string): string | undefined {
    // `--` is not usable with the `<rev>:<path>` form; refuse refs that could be read
    // as options instead. Refs come from git itself or the mesh record, never a worker.
    if (!ref || ref.startsWith('-')) return undefined;
    try {
        return execFileSync('git', ['show', `${ref}:${relative}`], {
            cwd: gitCwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: GIT_LOCAL_TIMEOUT_MS,
            windowsHide: true,
            env: gitChildEnv(),
        });
    } catch {
        return undefined; // ref or path absent on that ref
    }
}

/**
 * BASE-REF-CONFIG-FALLBACK: the refs a node's refine config falls back to — the
 * base branch the Refinery merges into, as `origin/<base>` (what resolve_refs pins)
 * then the local `<base>` (where a coordinator's unpushed config commit lives).
 * Synchronous and network-free: plan surfaces call it on every dry-run. Returns []
 * when the node or its source repo cannot be resolved (loader then behaves as before).
 */
export function resolveMeshRefineConfigBaseRefs(mesh: any, node: any): string[] {
    try {
        if (!node || !node.isLocalWorktree) return [];
        const nodes: any[] = Array.isArray(mesh?.nodes) ? mesh.nodes : [];
        const sourceNode = node.clonedFromNodeId
            ? nodes.find(n => meshNodeIdMatches(n, node.clonedFromNodeId))
            : nodes.find(n => !n.isLocalWorktree);
        const repoRoot = sourceNode?.repoRoot || sourceNode?.workspace;
        if (typeof repoRoot !== 'string' || !repoRoot || !existsSync(repoRoot)) return [];
        const baseBranch = execFileSync('git', ['branch', '--show-current'], {
            cwd: repoRoot,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout: GIT_LOCAL_TIMEOUT_MS,
            windowsHide: true,
            env: gitChildEnv(),
        }).trim();
        return baseBranch ? [`origin/${baseBranch}`, baseBranch] : [];
    } catch {
        return [];
    }
}

export function loadMeshRefineConfig(mesh: any, workspace: string, options?: MeshRefineConfigLoadOptions): MeshRefineConfigLoadResult {
    const policy = mesh?.policy && typeof mesh.policy === 'object' && !Array.isArray(mesh.policy) ? mesh.policy : {};
    const inline = mesh?.refineConfig || (policy as any).refineConfig || (policy as any).refine;
    if (inline !== undefined) {
        const validation = validateMeshRefineConfig(inline, 'mesh.policy.refineConfig');
        if (!validation.valid) return { source: 'mesh.policy.refineConfig', sourceType: 'invalid', error: String(validation.rejectedCommands[0]?.reason || validation.errors.join('; ')) };
        return { config: inline as RepoMeshRefineConfig, source: 'mesh.policy.refineConfig', sourceType: 'mesh_policy' };
    }

    for (const relative of MESH_REFINE_CONFIG_LOCATIONS) {
        const configPath = join(workspace, relative);
        if (!existsSync(configPath)) continue;
        try {
            const parsed = parseConfigText(configPath, readFileSync(configPath, 'utf-8'));
            const validation = validateMeshRefineConfig(parsed, relative);
            if (!validation.valid) return { source: relative, sourceType: 'invalid', path: configPath, error: String(validation.rejectedCommands[0]?.reason || validation.errors.join('; ')) };
            return { config: parsed as RepoMeshRefineConfig, source: relative, sourceType: 'repo_file', path: configPath };
        } catch (error: any) {
            return { source: relative, sourceType: 'invalid', path: configPath, error: error?.message || String(error) };
        }
    }

    // BASE-REF-CONFIG-FALLBACK: the worktree has no config at all — honor the one the
    // base branch carries (see MeshRefineConfigLoadOptions for the trust model).
    const baseRefs = (options?.baseRefs || []).filter((ref): ref is string => typeof ref === 'string' && ref.trim().length > 0);
    for (const ref of baseRefs) {
        for (const relative of MESH_REFINE_CONFIG_LOCATIONS) {
            const text = readConfigFromBaseRef(options?.gitCwd || workspace, ref.trim(), relative);
            if (text === undefined) continue;
            const source = `${ref.trim()}:${relative}`;
            try {
                const parsed = parseConfigText(relative, text);
                const validation = validateMeshRefineConfig(parsed, source);
                if (!validation.valid) return { source, sourceType: 'invalid', baseRef: ref.trim(), error: String(validation.rejectedCommands[0]?.reason || validation.errors.join('; ')) };
                return { config: parsed as RepoMeshRefineConfig, source, sourceType: 'repo_file', baseRef: ref.trim() };
            } catch (error: any) {
                return { source, sourceType: 'invalid', baseRef: ref.trim(), error: error?.message || String(error) };
            }
        }
    }

    return {
        source: 'unavailable',
        sourceType: 'unavailable',
        error: `No repo mesh/refine config found. Checked: ${MESH_REFINE_CONFIG_LOCATIONS.join(', ')}`,
    };
}

function readPackageScripts(workspace: string): Record<string, string> {
    try {
        const parsed = JSON.parse(readFileSync(join(workspace, 'package.json'), 'utf-8'));
        return isRecord(parsed?.scripts) ? parsed.scripts as Record<string, string> : {};
    } catch {
        return {};
    }
}

function collectProjectContextSuggestions(mesh: any): RepoMeshRefineValidationCommandConfig[] {
    const commands = mesh?.projectContext?.commands;
    if (!isRecord(commands)) return [];
    const suggestions: RepoMeshRefineValidationCommandConfig[] = [];
    for (const category of MESH_REFINE_VALIDATION_CATEGORIES) {
        const entries = Array.isArray(commands[category]) ? commands[category] : [];
        for (const entry of entries) {
            if (isRecord(entry) && typeof entry.command === 'string') suggestions.push({ command: entry.command, category });
        }
    }
    return suggestions;
}

function collectPackageScriptSuggestions(workspace: string): RepoMeshRefineValidationCommandConfig[] {
    const scripts = readPackageScripts(workspace);
    const suggestions: RepoMeshRefineValidationCommandConfig[] = [];
    for (const category of MESH_REFINE_VALIDATION_CATEGORIES) {
        for (const scriptName of Object.keys(scripts)) {
            if (scriptName === category || scriptName.startsWith(`${category}:`)) {
                suggestions.push({ command: 'npm', args: ['run', scriptName], category });
            }
        }
    }
    return suggestions;
}

export function suggestMeshRefineConfig(mesh: any, workspace: string): { suggestions: RepoMeshRefineValidationCommandConfig[]; suggestedConfig?: RepoMeshRefineConfig } {
    const seen = new Set<string>();
    const suggestions: RepoMeshRefineValidationCommandConfig[] = [];
    for (const entry of [...collectProjectContextSuggestions(mesh), ...collectPackageScriptSuggestions(workspace)]) {
        const key = `${entry.command} ${(entry.args || []).join(' ')}`.trim();
        if (seen.has(key)) continue;
        seen.add(key);
        suggestions.push(entry);
    }
    return {
        suggestions,
        suggestedConfig: suggestions.length ? { version: 1, validation: { required: true, commands: suggestions.slice(0, 4) } } : undefined,
    };
}

export function resolveMeshRefineValidationPlan(mesh: any, workspace: string, options?: MeshRefineConfigLoadOptions): MeshRefineValidationPlan {
    const loaded = loadMeshRefineConfig(mesh, workspace, options);
    const suggestion = suggestMeshRefineConfig(mesh, workspace);
    if (!loaded.config) {
        return {
            source: loaded.source,
            sourceType: loaded.sourceType,
            bootstrapMode: 'inherit',
            bootstrapCommands: [],
            commands: [],
            rejectedCommands: loaded.error ? [{ source: loaded.source, reason: loaded.error }] : [],
            deprecationWarnings: [],
            suggestions: suggestion.suggestions,
            suggestedConfig: suggestion.suggestedConfig,
            unavailableReason: loaded.error || 'validation_unavailable: repo mesh/refine config missing',
        };
    }

    const validation = validateMeshRefineConfig(loaded.config, loaded.source);
    return {
        source: loaded.path || loaded.source,
        sourceType: loaded.sourceType,
        bootstrapMode: validation.bootstrapMode,
        bootstrapCommands: validation.bootstrapCommands,
        commands: validation.commands,
        ...(validation.schedule ? { schedule: validation.schedule } : {}),
        ...(validation.profiles ? { profiles: validation.profiles } : {}),
        ...(validation.defaultProfile ? { defaultProfile: validation.defaultProfile } : {}),
        rejectedCommands: validation.rejectedCommands,
        deprecationWarnings: validation.deprecationWarnings,
        suggestions: suggestion.suggestions,
        suggestedConfig: suggestion.suggestedConfig,
        unavailableReason: validation.commands.length ? undefined : 'validation_unavailable: repo mesh/refine config has no validation.commands',
    };
}
