/**
 * Owner decision for an agent-requested transfer (owner decision 2026-11-02 section 6).
 * The decision is an ordinary owner-decision item (To-do drawer + decision push) marked by its
 * dedupe key. It carries counts and machine/project labels only: never file names or paths.
 * The dashboard answers it by sending the owner `project_transfer_approve` (or cancel) to BOTH
 * daemons; the assistant does the same on the owner's chat words, and the standing policy for a routine
 * transfer (owner-decision.ts). The recorded answer itself approves nothing.
 */
import type { ApprovalClass } from '@adhdev/mesh-shared';
import { isClassEnabled } from '../approval-policy/policy-store.js';
import { MeshRuntimeStore } from '../mesh/mesh-runtime-store.js';
import { upsertStructuredMission } from '../mesh/mesh-mission-structured.js';
import { TRANSFER_DECISION_KEY_PREFIX } from './agent-decision-key.js';
import type { TransferRecord } from './store.js';

export { TRANSFER_DECISION_KEY_PREFIX, transferIdFromDecisionKey } from './agent-decision-key.js';

function mb(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export interface TransferDecisionLabels { from: string; to: string }

/** Push-safe question (the server clamps it to 80 characters): counts and a target label only. */
export function transferQuestion(rec: TransferRecord, labels: TransferDecisionLabels): string {
  const files = rec.selection.entries.filter((e) => e.kind === 'file').length;
  const replaced = rec.overwrite?.replaced.length ?? 0;
  if (rec.selection.handoff) {
    const commits = rec.selection.handoff.ranges.reduce((n, r) => n + r.commits, 0);
    return clip(`${rec.requestedBy?.role === 'assistant' ? 'Assistant' : 'Coordinator'}: hand off ${commits} commits to ${clip(labels.to, 14)}?`, 120);
  }
  const who = rec.requestedBy?.role === 'assistant' ? 'Assistant' : 'Coordinator';
  const base = `${who}: send ${files} files (${mb(rec.totalBytes)}) to ${clip(labels.to, 14)}`;
  return clip(replaced > 0 ? `${base}, replaces ${replaced}?` : `${base}?`, 120);
}

export function transferContext(rec: TransferRecord, labels: TransferDecisionLabels, relayPossible: boolean): string {
  const files = rec.selection.entries.filter((e) => e.kind === 'file').length;
  const o = rec.overwrite;
  const h = rec.selection.handoff;
  if (h) {
    // Content stays on the owner's screens (the context is never pushed): the range and the touched paths are what is approved.
    const ranges = h.ranges.map((r) => `${r.path === '.' ? 'root' : clip(r.path, 24)} ${r.base ? r.base.slice(0, 8) : 'root'}..${r.tip.slice(0, 8)} (${r.commits})`).join(', ');
    const head = `${labels.from} -> ${labels.to}. Branch handoff ${clip(h.branch, 40)} from ${h.fromNodeId}: ${ranges}. Dashboard approval only. ${h.changedPathsTotal} changed paths: `;
    return clip(head + h.changedPaths.join(', '), 598);
  }
  const parts = [
    `${labels.from} -> ${labels.to}`,
    `${files} files, ${mb(rec.totalBytes)}, ${rec.selection.excluded.length} excluded`,
    o ? `${o.newFiles.length} new, ${o.replaced.length} replaced (originals are backed up for 7 days)` : 'into a new folder',
    relayPossible ? 'may use a relay if no direct connection' : 'direct connection only',
    o && o.replaced.length > 0
      ? 'It replaces files, so only this screen can approve it. Approve here approves it on both machines.'
      : 'Approve here, or tell the assistant in chat. Either way it is approved on both machines.',
  ];
  return clip(parts.join('. '), 580);
}

/**
 * Standing-approval class of an agent transfer decision (owner decision W6, 2026-11-30). `file_transfer_routine`
 * only when EVERY condition is positively known from the record: nothing is replaced (a new folder, or an
 * existing_path preview that lists zero replaced files), no secret-flagged path was part of the selection, and
 * the request was made on this machine (no `viaDaemonId` — a request relayed through another daemon is not
 * known to be the same user's; the engine already refuses unauthorized peers at create). Anything undetermined stays `other`.
 */
export function transferDecisionApprovalClass(rec: TransferRecord): ApprovalClass {
  if (rec.selection.kind) return 'other';
  const mode = rec.selection.targetMode ?? 'new_folder';
  if (mode === 'existing_path' && !rec.overwrite) return 'other';
  if ((rec.overwrite?.replaced.length ?? 0) > 0) return 'other';
  if (rec.selection.excluded.some((e) => typeof e.reason === 'string' && e.reason.startsWith('secret:'))) return 'other';
  if (!rec.peerDaemonId || !rec.requestedBy || rec.requestedBy.viaDaemonId) return 'other';
  return 'file_transfer_routine';
}

/**
 * Raise the owner decision. Only a routine transfer whose class the owner's standing policy has ON carries a
 * recommended option (Approve), so the standing policy answers it at once (`autoAnswered`); the caller then
 * approves on both machines (owner-decision.ts) and puts it back to the owner if that fails. Every other
 * transfer decision has no recommendation: the push relay has nothing to choose.
 */
export function raiseTransferDecision(meshId: string, rec: TransferRecord, labels: TransferDecisionLabels, relayPossible: boolean): { itemId: string; autoAnswered: boolean } | { error: string } {
  const approvalClass = transferDecisionApprovalClass(rec);
  const standing = approvalClass === 'file_transfer_routine' && isClassEnabled(meshId, approvalClass);
  const { result } = upsertStructuredMission(meshId, {
    toCarryOver: true,
    itemsAdd: [{
      kind: 'decision',
      question: transferQuestion(rec, labels),
      context: transferContext(rec, labels, relayPossible),
      options: [{ label: 'Approve' }, { label: 'Reject' }],
      allowFreeText: false,
      urgency: 'normal',
      dueAt: new Date(rec.previewExpiresAt).toISOString(),
      onDue: 'remind',
      dedupe_key: `${TRANSFER_DECISION_KEY_PREFIX}${rec.id}`,
      approvalClass,
      ...(standing ? { recommended: 'Approve' } : {}),
    }],
  }, { actor: 'daemon' });
  const r = result.itemResults[0];
  if (!r || r.error) return { error: r?.error ?? 'the decision was not recorded' };
  if (!r.id) return { error: 'the decision was not recorded' };
  return { itemId: r.id, autoAnswered: r.autoAnswered === true };
}

/** Close the open decision of a transfer that ended without the owner (expired, cancelled, failed). */
export function withdrawTransferDecision(meshId: string, itemId: string, reason: string): void {
  try {
    const items = MeshRuntimeStore.getInstance().missionItems();
    const found = items.getItem(meshId, itemId);
    if (!found || found.state !== 'open') return;
    items.updateItem(meshId, itemId, { state: 'withdrawn' });
    items.appendEvent(meshId, found.missionId, 'item_state_changed', 'daemon', { itemId, from: 'open', to: 'withdrawn', reason });
  } catch { /* the decision store is best effort */ }
}
