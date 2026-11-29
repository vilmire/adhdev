/**
 * Standing approval policy store (docs/design/2026-11-29-standing-approval-policy.md §3.2).
 *
 * `<configDir>/approval-policy.json`: `{ version: 1, classes, meshOverrides, updatedAt, updatedBy }`.
 * Only owner sources write it (the command layer enforces `p2p`/`ws`/`standalone`; the assistant
 * verb adds the D6 authorization). An ABSENT file means "everything asks" — exactly today's
 * behavior; defaults are applied only when the owner turns the policy on (preset "fast").
 *
 * Every successful `set` appends an audit line (`approval-policy-audit.jsonl`: time, class, old,
 * new, source, mesh) — the same file also carries the standing approvals that were APPLIED
 * (`standing_answer` / `standing_publish`), which `summarizeStandingApprovals` reads for the digest.
 */
import { existsSync, readFileSync, statSync, renameSync } from 'fs';
import { join } from 'path';
import {
    APPROVAL_CLASSES,
    approvalPresetClasses,
    isApprovalClass,
    isApprovalClassEnableable,
    normalizeApprovalClassMap,
    type ApprovalClass,
    type ApprovalPolicyPreset,
} from '@adhdev/mesh-shared';
import { getConfigDir } from '../config/config.js';
import { appendJsonLine600, writeFileAtomic600 } from '../assistant/store-guards.js';

export const APPROVAL_POLICY_FILE = 'approval-policy.json';
export const APPROVAL_POLICY_AUDIT_FILE = 'approval-policy-audit.jsonl';
const AUDIT_ROTATE_BYTES = 2 * 1024 * 1024;
const MESH_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export type ApprovalPolicySource = 'p2p' | 'ws' | 'standalone' | 'assistant' | 'test';

export interface ApprovalPolicyFile {
    version: 1;
    classes: Partial<Record<ApprovalClass, boolean>>;
    meshOverrides: Record<string, Partial<Record<ApprovalClass, boolean>>>;
    updatedAt?: string;
    updatedBy?: string;
}

let dirOverride: string | null = null;
/** Test seam: redirect the policy + audit files to a scratch directory. */
export function setApprovalPolicyDirForTest(dir: string | null): void {
    dirOverride = dir;
    cache = null;
}

function policyDir(): string {
    return dirOverride ?? getConfigDir();
}
export function approvalPolicyPath(): string { return join(policyDir(), APPROVAL_POLICY_FILE); }
export function approvalPolicyAuditPath(): string { return join(policyDir(), APPROVAL_POLICY_AUDIT_FILE); }

let cache: { path: string; mtimeMs: number; size: number; policy: ApprovalPolicyFile | null } | null = null;

function parsePolicy(raw: unknown): ApprovalPolicyFile | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const overrides: ApprovalPolicyFile['meshOverrides'] = {};
    if (r.meshOverrides && typeof r.meshOverrides === 'object' && !Array.isArray(r.meshOverrides)) {
        for (const [meshId, map] of Object.entries(r.meshOverrides as Record<string, unknown>)) {
            if (!MESH_ID_RE.test(meshId)) continue;
            const m = normalizeApprovalClassMap(map);
            if (Object.keys(m).length) overrides[meshId] = m;
        }
    }
    return {
        version: 1,
        classes: normalizeApprovalClassMap(r.classes),
        meshOverrides: overrides,
        ...(typeof r.updatedAt === 'string' ? { updatedAt: r.updatedAt } : {}),
        ...(typeof r.updatedBy === 'string' ? { updatedBy: r.updatedBy } : {}),
    };
}

/** The stored policy, or `null` when the file is absent/unreadable (= everything asks). */
export function readApprovalPolicy(): ApprovalPolicyFile | null {
    const path = approvalPolicyPath();
    try {
        if (!existsSync(path)) { cache = null; return null; }
        const st = statSync(path);
        if (cache && cache.path === path && cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.policy;
        let policy: ApprovalPolicyFile | null = null;
        try { policy = parsePolicy(JSON.parse(readFileSync(path, 'utf-8'))); } catch { policy = null; }
        cache = { path, mtimeMs: st.mtimeMs, size: st.size, policy };
        return policy;
    } catch {
        return null;
    }
}

/**
 * Is this class standing-approved? Mesh override wins over the global map; a class missing from both
 * is OFF; `secrets_billing` is never on. No policy file → false (today's behavior).
 */
export function isClassEnabled(meshId: string | undefined, cls: ApprovalClass): boolean {
    if (!isApprovalClassEnableable(cls)) return false;
    const policy = readApprovalPolicy();
    if (!policy) return false;
    const override = meshId ? policy.meshOverrides[meshId]?.[cls] : undefined;
    if (typeof override === 'boolean') return override;
    return policy.classes[cls] === true;
}

/** Effective on/off of every class for a mesh (or globally when `meshId` is omitted). */
export function effectiveApprovalClasses(meshId?: string): Record<ApprovalClass, boolean> {
    const out = {} as Record<ApprovalClass, boolean>;
    for (const cls of APPROVAL_CLASSES) out[cls] = isClassEnabled(meshId, cls);
    return out;
}

export interface ApprovalPolicyChange {
    /** Replace every class with a preset ("fast" = default-on set, "careful" = all off). */
    preset?: ApprovalPolicyPreset;
    /** Explicit per-class values (applied after the preset). */
    classes?: Record<string, unknown>;
    /** Scope to one mesh's override map instead of the global map. */
    meshId?: string;
}

export interface ApprovalPolicyChangeEntry { cls: ApprovalClass; meshId?: string; from: boolean; to: boolean }

export type ApprovalPolicySetResult =
    | { ok: true; changes: ApprovalPolicyChangeEntry[]; enabled: ApprovalClass[]; disabled: ApprovalClass[]; policy: ApprovalPolicyFile }
    | { ok: false; code: string; error: string };

/** The per-class values a change asks for (preset first, explicit classes win) — validated, no write. */
export function resolveRequestedClasses(change: ApprovalPolicyChange):
    | { ok: true; requested: Partial<Record<ApprovalClass, boolean>> }
    | { ok: false; code: string; error: string } {
    const requested: Partial<Record<ApprovalClass, boolean>> = {};
    if (change.preset !== undefined) {
        if (change.preset !== 'fast' && change.preset !== 'careful') return { ok: false, code: 'invalid_args', error: "preset must be 'fast' or 'careful'" };
        Object.assign(requested, approvalPresetClasses(change.preset));
    }
    if (change.classes !== undefined) {
        if (!change.classes || typeof change.classes !== 'object' || Array.isArray(change.classes)) return { ok: false, code: 'invalid_args', error: 'classes must be an object of { classId: boolean }' };
        for (const [k, v] of Object.entries(change.classes)) {
            if (!isApprovalClass(k)) return { ok: false, code: 'unknown_class', error: `unknown approval class '${k.slice(0, 60)}'` };
            if (typeof v !== 'boolean') return { ok: false, code: 'invalid_args', error: `class '${k}' must be true or false` };
            if (v && !isApprovalClassEnableable(k)) return { ok: false, code: 'class_not_enableable', error: `'${k}' can never be turned on` };
            requested[k] = v;
        }
    }
    if (change.meshId !== undefined && !MESH_ID_RE.test(change.meshId)) return { ok: false, code: 'invalid_args', error: 'invalid meshId' };
    if (!Object.keys(requested).length) return { ok: false, code: 'invalid_args', error: 'give a preset or at least one class' };
    // A preset never turns a never-enableable class on (approvalPresetClasses already leaves it off).
    return { ok: true, requested };
}

function rotateAuditIfLarge(path: string): void {
    try {
        if (existsSync(path) && statSync(path).size > AUDIT_ROTATE_BYTES) renameSync(path, `${path}.1`);
    } catch { /* best-effort */ }
}

/** Append one audit line (best-effort: a full disk must not fail the approval it records). */
export function appendApprovalAudit(record: Record<string, unknown>, nowMs: number = Date.now()): void {
    try {
        const path = approvalPolicyAuditPath();
        rotateAuditIfLarge(path);
        appendJsonLine600(path, { t: new Date(nowMs).toISOString(), ...record });
    } catch { /* best-effort */ }
}

/**
 * Apply an owner-authorized change. Writes the file atomically and appends one audit line per
 * changed class. The CALLER decides who may call this (owner command / assistant verb with D6).
 */
export function applyApprovalPolicyChange(
    change: ApprovalPolicyChange,
    ctx: { source: ApprovalPolicySource; by: 'owner' | 'assistant'; nowMs?: number },
): ApprovalPolicySetResult {
    const resolved = resolveRequestedClasses(change);
    if (!resolved.ok) return resolved;
    const nowMs = ctx.nowMs ?? Date.now();
    const current = readApprovalPolicy() ?? { version: 1 as const, classes: {}, meshOverrides: {} };
    const next: ApprovalPolicyFile = {
        version: 1,
        classes: { ...current.classes },
        meshOverrides: Object.fromEntries(Object.entries(current.meshOverrides).map(([k, v]) => [k, { ...v }])),
    };
    const changes: ApprovalPolicyChangeEntry[] = [];
    for (const cls of APPROVAL_CLASSES) {
        const want = resolved.requested[cls];
        if (want === undefined) continue;
        const from = isClassEnabled(change.meshId, cls);
        if (change.meshId) {
            next.meshOverrides[change.meshId] = { ...(next.meshOverrides[change.meshId] ?? {}), [cls]: want };
        } else {
            next.classes[cls] = want;
        }
        if (from !== want) changes.push({ cls, ...(change.meshId ? { meshId: change.meshId } : {}), from, to: want });
    }
    next.updatedAt = new Date(nowMs).toISOString();
    next.updatedBy = ctx.by === 'assistant' ? 'assistant' : String(ctx.source);
    try {
        writeFileAtomic600(approvalPolicyPath(), `${JSON.stringify(next, null, 2)}\n`);
    } catch (e: any) {
        return { ok: false, code: 'write_failed', error: `could not write the approval policy: ${e?.message || e}` };
    }
    cache = null;
    for (const c of changes) {
        appendApprovalAudit({ kind: 'policy_set', cls: c.cls, from: c.from, to: c.to, source: ctx.source, by: ctx.by, ...(c.meshId ? { meshId: c.meshId } : {}) }, nowMs);
    }
    return {
        ok: true, changes, policy: next,
        enabled: changes.filter(c => c.to).map(c => c.cls),
        disabled: changes.filter(c => !c.to).map(c => c.cls),
    };
}

/** Convenience for the "apply a preset" helper (owner command / dashboard buttons). */
export function applyApprovalPreset(
    preset: ApprovalPolicyPreset,
    ctx: { source: ApprovalPolicySource; by: 'owner' | 'assistant'; meshId?: string; nowMs?: number },
): ApprovalPolicySetResult {
    return applyApprovalPolicyChange({ preset, ...(ctx.meshId ? { meshId: ctx.meshId } : {}) }, ctx);
}

/** Canonical identity of a requested change: what an owner-chat authorization is bound to. */
export function approvalPolicyChangeKey(change: ApprovalPolicyChange): string {
    const classes = change.classes && typeof change.classes === 'object' && !Array.isArray(change.classes)
        ? Object.entries(change.classes).filter(([, v]) => typeof v === 'boolean').sort(([a], [b]) => (a < b ? -1 : 1))
        : [];
    return JSON.stringify({ meshId: change.meshId ?? null, preset: change.preset ?? null, classes });
}

/**
 * Classes this change would WIDEN: it stores an explicit `true` at the target scope (global map or
 * the mesh override) where no explicit `true` is stored yet. Judging only by the current EFFECTIVE
 * value is not enough — a mesh override saved as `true` while the global class happens to be on is
 * a no-op today but stays on after the owner later turns the global class off (a sticky self-widening).
 */
export function wideningOf(change: ApprovalPolicyChange): ApprovalClass[] {
    const resolved = resolveRequestedClasses(change);
    if (!resolved.ok) return [];
    const policy = readApprovalPolicy();
    const storedAtScope = (cls: ApprovalClass): boolean | undefined => change.meshId
        ? policy?.meshOverrides[change.meshId]?.[cls]
        : policy?.classes[cls];
    return APPROVAL_CLASSES.filter(cls => resolved.requested[cls] === true
        && (!isClassEnabled(change.meshId, cls) || storedAtScope(cls) !== true));
}

/**
 * Should the Refinery DEFER the push of a merged branch to owner approval (design §3.4)?
 * An approved runtime that must not publish always defers; otherwise the mesh policy's
 * `requireApprovalForPush` defers unless the standing `private_push` class is on for the mesh.
 * (A public root still passes through the public-publish guard when the push itself runs.)
 */
export function effectiveRequireApprovalForPush(opts: { approvedRuntimeBlocksPublish: boolean; meshPolicyRequires: boolean; meshId: string | undefined }): boolean {
    return opts.approvedRuntimeBlocksPublish || (opts.meshPolicyRequires && !isClassEnabled(opts.meshId, 'private_push'));
}
