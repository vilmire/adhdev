/**
 * L1 standing-approval types for the Refinery publish gate (design 2026-11-29 §3.4). Kept out of
 * mesh-refine-gitlink-utils.ts (file-size gate); that module re-exports them.
 */
import { recordStandingApproval } from './digest.js';

/**
 * L1 of the standing approval policy (design 2026-11-29 §3.4). When set and the class is enabled, a
 * PUBLIC destination with no owner-approved SHAs is treated as approved ONLY after every existing
 * guard in `evaluatePublicPublishApproval` passed (evidence readable, identity + personal-path
 * scans clean, pending range computed). `onApproved` reports what was approved so the pushing call
 * site can record it AFTER a successful push (planning/preflight calls never record).
 */
export type StandingPublishContext = {
    /** `public_publish` for the root/provider repos, `submodule_publish` for submodule gitlink publication. */
    cls: 'public_publish' | 'submodule_publish';
    meshId?: string;
    onApproved?: (info: StandingPublishApproval) => void;
};
export type StandingPublishApproval = { cls: 'public_publish' | 'submodule_publish'; approvedBy: 'standing_policy'; base?: string; target: string; commits: number; remoteRef: string };

/** Record an applied standing publish (stage detail + audit line). Call only after the push succeeded. */
export function describeStandingPublish(info: StandingPublishApproval, meshId?: string): Record<string, unknown> {
    recordStandingApproval({ kind: 'standing_publish', cls: info.cls, ...(meshId ? { meshId } : {}), commits: info.commits, ...(info.base ? { base: info.base } : {}), target: info.target });
    return { approvedBy: info.approvedBy, class: info.cls, base: info.base, target: info.target, commits: info.commits, remoteRef: info.remoteRef };
}
