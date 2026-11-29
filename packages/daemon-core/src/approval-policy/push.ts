/**
 * Standing-approval-policy pushes (design 2026-11-29 §3.2b, §3.6).
 *
 * ★ CONTENT BOUNDARY — counts and ids only. No event here may carry free text: no question, option
 * label, mission title or commit subject. `projectApprovalPolicyChangedEvent` and
 * `projectScheduledDigestEvent` are ALLOW-LISTS that build a fresh object field by field (class ids
 * are filtered against the vocabulary, numbers are clamped, strings must match an id pattern). Never
 * rewrite them as spread-plus-delete. The server re-applies the same allow-list
 * (packages/server/src/durable-objects/approval-policy-push.ts) and builds the Web Push title/body
 * itself from these ids/counts.
 *
 * Same module-level single-slot pattern as `mesh-mission-decision-push-notifier.ts`: writers are
 * reached from paths with no router context; the host registers a listener
 * (`createApprovalPolicyPushEmitter`, wired in status/status-event.ts). No listener = no-op
 * (standalone has no server leg, unit tests, CLI).
 */
import { APPROVAL_CLASSES, isApprovalClass, type ApprovalPolicyChangedWire, type RemoteOwnerActionWire, type ScheduledDigestWire } from '@adhdev/mesh-shared';
import { LOG } from '../logging/logger.js';
import type { DaemonStatusEventPayload } from '../shared-types.js';

export type ApprovalPolicyPushPayload =
    | { kind: 'policy_changed'; policy: ApprovalPolicyChangedWire }
    | { kind: 'scheduled_digest'; digest: ScheduledDigestWire }
    | { kind: 'remote_owner_action'; action: RemoteOwnerActionWire };

type Listener = (p: ApprovalPolicyPushPayload) => void;
let listener: Listener | null = null;

export function setApprovalPolicyPushListener(fn: Listener | null): void { listener = fn; }

const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const TEMPLATE_RE = /^[a-z0-9_.-]{1,64}$/;
const KEY_RE = /^[a-z0-9_]{1,40}$/;
const MAX_CLASSES = APPROVAL_CLASSES.length;
const MAX_BY_CLASS = 20;
const MAX_COUNT = 1_000_000;

function count(value: unknown): number {
    return typeof value === 'number' && Number.isFinite(value) ? Math.min(MAX_COUNT, Math.max(0, Math.trunc(value))) : 0;
}

/** Pure allow-list projection → server `status_event`. */
export function projectApprovalPolicyChangedEvent(p: ApprovalPolicyChangedWire, timestamp: number = Date.now()): DaemonStatusEventPayload {
    const ids = (v: unknown) => (Array.isArray(v) ? v : []).filter((x): x is string => typeof x === 'string' && isApprovalClass(x)).slice(0, MAX_CLASSES);
    const policy: ApprovalPolicyChangedWire = {
        ...(typeof p.meshId === 'string' && ID_RE.test(p.meshId) ? { meshId: p.meshId } : {}),
        classesEnabled: [...new Set(ids(p.classesEnabled))],
        classesDisabled: [...new Set(ids(p.classesDisabled))],
        by: p.by === 'assistant' ? 'assistant' : 'owner',
    };
    return { event: 'agent:approval_policy_changed', timestamp, policy };
}

/** Pure allow-list projection → server `status_event`; `undefined` when the template id is unusable. */
export function projectScheduledDigestEvent(p: ScheduledDigestWire, timestamp: number = Date.now()): DaemonStatusEventPayload | undefined {
    if (typeof p.template !== 'string' || !TEMPLATE_RE.test(p.template)) return undefined;
    const digest: ScheduledDigestWire = { template: p.template, total: count(p.total) };
    if (p.byClass && typeof p.byClass === 'object' && !Array.isArray(p.byClass)) {
        const byClass: Record<string, number> = {};
        for (const [k, v] of Object.entries(p.byClass).slice(0, MAX_BY_CLASS)) {
            if (!KEY_RE.test(k)) continue;
            const n = count(v);
            if (n > 0) byClass[k] = n;
        }
        if (Object.keys(byClass).length) digest.byClass = byClass;
    }
    return { event: 'agent:scheduled_digest', timestamp, digest };
}

/**
 * Pure allow-list projection → server `status_event` for a remote assistant's owner-tier call
 * (design 2026-11-29-assistant-external-agent-channel §4.1). Tool name (`[a-z_]`), outcome boolean and
 * two ids only — never an argument, a result, the client's display name or any free text.
 * `undefined` when the tool name is unusable.
 */
export function projectRemoteOwnerActionEvent(p: RemoteOwnerActionWire, timestamp: number = Date.now()): DaemonStatusEventPayload | undefined {
    if (typeof p.tool !== 'string' || !KEY_RE.test(p.tool)) return undefined;
    const remoteOwnerAction: RemoteOwnerActionWire = {
        tool: p.tool,
        ok: p.ok === true,
        ...(typeof p.targetSessionId === 'string' && ID_RE.test(p.targetSessionId) ? { targetSessionId: p.targetSessionId } : {}),
        ...(typeof p.clientId === 'string' && ID_RE.test(p.clientId) ? { clientId: p.clientId } : {}),
    };
    return { event: 'agent:remote_owner_action', timestamp, remoteOwnerAction, ...(remoteOwnerAction.targetSessionId ? { targetSessionId: remoteOwnerAction.targetSessionId } : {}) };
}

/** An owner-tier remote call ran (or was refused). Sent for every one, success or failure; no-op without a listener. */
export function notifyRemoteOwnerAction(action: RemoteOwnerActionWire): void {
    if (!listener) return;
    try { listener({ kind: 'remote_owner_action', action }); } catch { /* a push must never fail the call */ }
}

/** A standing policy was changed. Sent for every change that turned a class on OR off; no-op without a listener. */
export function notifyApprovalPolicyChanged(policy: ApprovalPolicyChangedWire): void {
    if (!listener) return;
    if (!policy.classesEnabled.length && !policy.classesDisabled.length) return;
    try { listener({ kind: 'policy_changed', policy }); } catch { /* a push must never fail a policy write */ }
}

/**
 * Scheduled digest push (called by the scheduled-jobs runner). `total <= 0` sends nothing ("0건이면
 * 보내지 않는다", design §3.6). Counts/ids only; no-op without a listener.
 */
export function notifyScheduledDigest(payload: { template: string; total: number; byClass?: Record<string, number> }): void {
    if (!listener) return;
    if (!(payload.total > 0)) return;
    try { listener({ kind: 'scheduled_digest', digest: { template: payload.template, total: payload.total, ...(payload.byClass ? { byClass: payload.byClass } : {}) } }); } catch { /* never fail the caller */ }
}

export interface ApprovalPolicyPushEmitterDeps {
    sendServer(payload: DaemonStatusEventPayload): void;
}

/** Register the listener; returns the unsubscribe. */
export function createApprovalPolicyPushEmitter(deps: ApprovalPolicyPushEmitterDeps): () => void {
    setApprovalPolicyPushListener((p) => {
        try {
            const ev = p.kind === 'policy_changed'
                ? projectApprovalPolicyChangedEvent(p.policy)
                : p.kind === 'remote_owner_action'
                ? projectRemoteOwnerActionEvent(p.action)
                : projectScheduledDigestEvent(p.digest);
            if (ev) deps.sendServer(ev);
        } catch (error) {
            LOG.warn('ApprovalPolicyPush', `delivery failed: ${(error as Error)?.message ?? error}`);
        }
    });
    return () => setApprovalPolicyPushListener(null);
}
