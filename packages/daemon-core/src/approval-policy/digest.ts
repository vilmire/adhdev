/**
 * Digest data for the scheduled "approvals handled today" summary (design §3.6): how many standing
 * approvals were APPLIED since a time, by class. Reads the audit file written by the L1/L2 paths.
 */
import { existsSync, readFileSync } from 'fs';
import { isApprovalClass } from '@adhdev/mesh-shared';
import { approvalPolicyAuditPath, appendApprovalAudit } from './policy-store.js';

const APPLIED_KINDS = new Set(['standing_answer', 'standing_publish']);

/** Record one applied standing approval (L2 decision answer or L1 publish/push). Best-effort. */
export function recordStandingApproval(rec: { kind: 'standing_answer' | 'standing_publish'; cls: string; meshId?: string; itemId?: string; commits?: number; base?: string; target?: string }): void {
    appendApprovalAudit({ ...rec });
}

export function summarizeStandingApprovals(sinceMs: number): { total: number; byClass: Record<string, number> } {
    const out = { total: 0, byClass: {} as Record<string, number> };
    const path = approvalPolicyAuditPath();
    let text = '';
    try {
        if (!existsSync(path)) return out;
        text = readFileSync(path, 'utf-8');
    } catch { return out; }
    for (const line of text.split('\n')) {
        if (!line) continue;
        let r: any;
        try { r = JSON.parse(line); } catch { continue; }
        if (!r || !APPLIED_KINDS.has(r.kind) || !isApprovalClass(r.cls)) continue;
        const t = Date.parse(r.t);
        if (!Number.isFinite(t) || t < sinceMs) continue;
        out.total++;
        out.byClass[r.cls] = (out.byClass[r.cls] ?? 0) + 1;
    }
    return out;
}
