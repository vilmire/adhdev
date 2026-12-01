/**
 * Owner decisions on an agent-requested transfer that do not come from the dashboard (owner-words design
 * 2026-11-30 §3.5, W6):
 *   - `owner_turn`: the owner said it in the assistant chat. The assistant verb (assistant-file-transfer.ts)
 *     already proved the bound assistant session, the owner-opened turn, the quote and its intent.
 *   - `standing_policy`: the owner's standing approval class `file_transfer_routine` is on and the daemon
 *     itself classified the transfer as routine (agent-decision.ts).
 *
 * A transfer runs only when BOTH machines hold an owner approval (engine `approve`, the same call the owner
 * command `project_transfer_approve` makes, with the same digest / expiry / peer checks). The dashboard reaches
 * each machine over its own owner connection; here the daemon that holds the authority carries the decision to
 * the other machine as the `owner_decision` op of the transfer control plane (`project_transfer_peer`: the
 * authenticated mesh relay, transport-stamped sender). The receiver accepts it only from
 *   - the OTHER END of that very transfer (the same rule as every per-transfer peer op), or
 *   - for an owner_turn decision on the source: the daemon that forwarded the agent request
 *     (`requestedBy.viaDaemonId`, stamped by the transport at request time), which then relays to the target.
 * and re-checks the record itself: agent-requested, still waiting, nothing replaced, created before the
 * owner's message; for the standing basis its own routine classification. It does not need its own policy
 * on as well: both ends are the same owner's machines (same-account, non-revoked peer), so the policy that
 * answered on the end holding the decision is the owner's policy (owner 2026-11-30).
 * Chat approval never covers a transfer that replaces files: the owner sees that list in the dashboard.
 */
import { daemonIdsEquivalent } from '@adhdev/mesh-shared';
import { isClassEnabled } from '../approval-policy/policy-store.js';
import { MeshRuntimeStore } from '../mesh/mesh-runtime-store.js';
import { answerMissionDecision } from '../mesh/mesh-mission-decisions.js';
import { notifyDecisionPush } from '../mesh/mesh-mission-decision-push-notifier.js';
import { TRANSFER_OWNER_RELAY_INGRESS } from './agent-decision-key.js';
import { transferDecisionApprovalClass } from './agent-decision.js';
import { isTransferId } from './manifest.js';
import { TERMINAL_STATES, type TransferRecord } from './store.js';
import type { ProjectTransferEngine } from './engine.js';

export const OWNER_DECISION_OP = 'owner_decision';

export type OwnerTransferDecision = 'approve' | 'reject';

export type OwnerDecisionProof =
  | { basis: 'owner_turn'; interpretedFrom: string; messageId: string; openedAt: number }
  | { basis: 'standing_policy'; meshId: string };

type Reply = { ok: boolean; code?: string; [k: string]: unknown };
const fail = (code: string, error?: string): Reply => ({ ok: false, code, ...(error ? { error } : {}) });

/** Clock skew allowed when another machine compares its record time with the owner's message time. */
const PEER_CLOCK_SKEW_MS = 30_000;

/** Agent-requested transfers on this machine that still wait for the owner. */
export function awaitingOwnerTransfers(engine: ProjectTransferEngine): TransferRecord[] {
  return engine.list().filter((r) => !!r.requestedBy && !TERMINAL_STATES.has(r.state) && !r.localApproval);
}

/** The owner's words name this transfer (its id, or the first 6+ characters of it). */
export function quoteNamesTransfer(quote: string, transferId: string): boolean {
  const q = quote.toLowerCase();
  if (q.includes(transferId)) return true;
  return (q.match(/[0-9a-f]{6,32}/g) ?? []).some((tok) => transferId.startsWith(tok));
}

/**
 * When more than one agent transfer waits for the owner here, generic words ("approve the transfer") do
 * not say which: the quote must name it.
 */
export function ambiguityProblem(engine: ProjectTransferEngine, rec: TransferRecord, proof: OwnerDecisionProof): string | null {
  if (proof.basis !== 'owner_turn') return null;
  const waiting = awaitingOwnerTransfers(engine);
  if (waiting.length <= 1 || quoteNamesTransfer(proof.interpretedFrom, rec.id)) return null;
  return 'TRANSFER_AMBIGUOUS';
}

/** Record-level checks every daemon runs before acting on a non-dashboard owner decision. */
export function ownerDecisionProblem(rec: TransferRecord, decision: OwnerTransferDecision, proof: OwnerDecisionProof, skewMs = 0, policyFromOtherEnd = false): string | null {
  if (!rec.requestedBy) return 'NOT_AGENT_REQUEST';
  if (TERMINAL_STATES.has(rec.state)) return 'TRANSFER_FINISHED';
  if (proof.basis === 'owner_turn' && rec.createdAt > proof.openedAt + skewMs) return 'TRANSFER_NEWER_THAN_OWNER_MESSAGE';
  if (decision === 'reject') return proof.basis === 'owner_turn' ? null : 'PROTOCOL_ERROR';
  if (rec.localApproval) return 'ALREADY_APPROVED';
  // A branch handoff brings commits (history), so only the dashboard screen that lists the range and paths can approve it.
  if (rec.selection.kind) return 'HANDOFF_NEEDS_DASHBOARD';
  if ((rec.overwrite?.replaced.length ?? 0) > 0 || (rec.selection.targetMode === 'existing_path' && !rec.overwrite)) return 'OVERWRITE_NEEDS_DASHBOARD';
  if (proof.basis === 'standing_policy') {
    if (transferDecisionApprovalClass(rec) !== 'file_transfer_routine') return 'NOT_ROUTINE';
    // One owner, one policy: the other end is a same-account, non-revoked peer (checked by the caller) whose
    // standing policy answered the decision, so this end does not need the class turned on as well. It still
    // classifies the transfer itself (routine, no overwrite) above and here.
    if (!policyFromOtherEnd && !isClassEnabled(proof.meshId || undefined, 'file_transfer_routine')) return 'STANDING_POLICY_OFF';
  }
  return null;
}

function parseProof(raw: unknown): OwnerDecisionProof | null {
  const p = raw as Record<string, unknown> | null;
  if (!p || typeof p !== 'object') return null;
  if (p.basis === 'owner_turn') {
    const q = typeof p.interpretedFrom === 'string' ? p.interpretedFrom.trim() : '';
    // Clamp a peer-claimed turn start to this daemon's clock: a future-dated openedAt must not let the
    // owner's words cover transfers created after them on this machine.
    const openedAt = Math.min(Number(p.openedAt), Date.now());
    if (!q || q.length > 1000 || !Number.isFinite(openedAt) || openedAt <= 0) return null;
    return { basis: 'owner_turn', interpretedFrom: q, messageId: typeof p.messageId === 'string' ? p.messageId.slice(0, 200) : '', openedAt };
  }
  if (p.basis === 'standing_policy') return { basis: 'standing_policy', meshId: typeof p.meshId === 'string' ? p.meshId.slice(0, 128) : '' };
  return null;
}

function proofPayload(proof: OwnerDecisionProof): Record<string, unknown> {
  return proof.basis === 'owner_turn'
    ? { basis: 'owner_turn', interpretedFrom: proof.interpretedFrom, messageId: proof.messageId, openedAt: proof.openedAt }
    : { basis: 'standing_policy', meshId: proof.meshId };
}

/** On the machine holding the owner decision item: record the owner's answer (`via: assistant`, their words). */
function recordChatAnswer(rec: TransferRecord, decision: OwnerTransferDecision, proof: OwnerDecisionProof): void {
  if (!rec.decision || proof.basis !== 'owner_turn') return;
  try {
    const item = MeshRuntimeStore.getInstance().missionItems().getItem(rec.decision.meshId, rec.decision.itemId);
    const label = decision === 'approve' ? 'approve' : 'reject';
    const opt = item?.decision?.options.find((o) => o.label.trim().toLowerCase() === label);
    if (!opt) return;
    answerMissionDecision(
      { meshId: rec.decision.meshId, itemId: rec.decision.itemId, optionId: opt.id, interpretedFrom: proof.interpretedFrom },
      { by: 'owner', via: 'assistant', ingress: TRANSFER_OWNER_RELAY_INGRESS },
    );
  } catch { /* the decision store is best effort; the approvals already happened */ }
}

/**
 * Act on a decision for a transfer this machine is an END of. `relayTo`: the daemon to carry the decision to
 * first (the other end), or null when the decision came FROM the other end.
 */
export async function decideOwnedTransfer(
  engine: ProjectTransferEngine,
  rec: TransferRecord,
  decision: OwnerTransferDecision,
  proof: OwnerDecisionProof,
  opts: { relayTo: string | null; relayedBy?: string; skewMs?: number; policyFromOtherEnd?: boolean },
): Promise<Reply> {
  const problem = ownerDecisionProblem(rec, decision, proof, opts.skewMs ?? 0, opts.policyFromOtherEnd === true);
  if (problem) return fail(problem);
  const via = proof.basis === 'owner_turn' ? 'assistant' as const : 'standing_policy' as const;
  if (decision === 'reject') {
    recordChatAnswer(rec, 'reject', proof);
    // The machine holding the decision records the owner's "no" before the cancel reaches it.
    if (opts.relayTo && !rec.decision) {
      await engine.dispatchOwnerDecision(opts.relayTo, { transferId: rec.id, selectionDigest: rec.selectionDigest, decision, proof: proofPayload(proof) }).catch(() => undefined);
    }
    if (!TERMINAL_STATES.has(engine.get(rec.id)?.state ?? 'cancelled')) await engine.cancel(rec.id);
    return { ok: true, transferId: rec.id, decision, state: engine.get(rec.id)?.state ?? 'cancelled' };
  }
  // The other machine first: a refusal there leaves nothing approved here.
  if (opts.relayTo) {
    const reply = await engine.dispatchOwnerDecision(opts.relayTo, {
      transferId: rec.id, selectionDigest: rec.selectionDigest, decision, proof: proofPayload(proof),
    });
    if (!reply.ok) return fail(String(reply.code ?? 'PEER_REFUSED'), typeof reply.error === 'string' ? reply.error : undefined);
  }
  const mine = await engine.approve(rec.id, rec.selectionDigest, rec.overwrite?.digest, { via, ...(opts.relayedBy ? { relayedBy: opts.relayedBy } : {}) });
  if (!mine.ok) {
    // The other machine already approved: end the transfer on both rather than leave a half-approved one.
    if (opts.relayTo && !TERMINAL_STATES.has(engine.get(rec.id)?.state ?? 'cancelled')) await engine.cancel(rec.id).catch(() => undefined);
    return fail(mine.code);
  }
  recordChatAnswer(rec, 'approve', proof);
  return { ok: true, transferId: rec.id, decision, state: mine.record.state };
}

/** Peer side of {@link OWNER_DECISION_OP}. `sender` is the transport-stamped authenticated peer id. */
export async function handleOwnerDecisionPeerOp(engine: ProjectTransferEngine, sender: string, args: Record<string, any>): Promise<Reply> {
  if (!sender || !engine.isPeerAllowed(sender)) return fail('PEER_UNAUTHORIZED');
  if (!engine.peerOpAllowed(sender)) return fail('RATE_LIMITED');
  const id = args?.transferId;
  if (!isTransferId(id)) return fail('PROTOCOL_ERROR');
  const decision = args?.decision;
  if (decision !== 'approve' && decision !== 'reject') return fail('PROTOCOL_ERROR');
  const proof = parseProof(args?.proof);
  if (!proof) return fail('PROTOCOL_ERROR');
  const rec = engine.get(id);
  if (!rec) return fail('NOT_FOUND');
  const fromOtherEnd = daemonIdsEquivalent(rec.peerDaemonId, sender);
  const via = rec.requestedBy?.viaDaemonId;
  const fromForwarder = !fromOtherEnd && proof.basis === 'owner_turn' && rec.role === 'source' && !!via && daemonIdsEquivalent(via, sender);
  if (!fromOtherEnd && !fromForwarder) return fail('PEER_UNAUTHORIZED');
  // The other end knows the exact selection; a forwarder never saw it (the source binds its own digest).
  if (fromOtherEnd && args.selectionDigest !== rec.selectionDigest) return fail('APPROVAL_MISMATCH');
  if (fromForwarder) {
    const ambiguous = ambiguityProblem(engine, rec, proof);
    if (ambiguous) return fail(ambiguous);
  }
  return decideOwnedTransfer(engine, rec, decision, proof, {
    relayTo: fromForwarder ? rec.peerDaemonId : null,
    relayedBy: sender,
    skewMs: PEER_CLOCK_SKEW_MS,
    policyFromOtherEnd: fromOtherEnd && proof.basis === 'standing_policy',
  });
}

/**
 * W6: the source daemon raised a routine transfer decision and the standing policy answered it at once.
 * Approve on both machines; when the target refuses (its own policy is off, it classifies differently, or it
 * is too old), put the decision back to the owner (undo the auto answer, drop the recommendation, push).
 */
export async function applyStandingTransferApproval(engine: ProjectTransferEngine, rec: TransferRecord, meshId: string, itemId: string): Promise<boolean> {
  const r = await decideOwnedTransfer(engine, rec, 'approve', { basis: 'standing_policy', meshId }, { relayTo: rec.peerDaemonId });
  if (r.ok) return true;
  try {
    answerMissionDecision({ meshId, itemId, undo: true }, { by: 'standing_policy', via: 'auto' });
    const items = MeshRuntimeStore.getInstance().missionItems();
    const item = items.getItem(meshId, itemId);
    if (item?.decision) {
      const { recommended: _r, ...rest } = item.decision;
      items.updateItem(meshId, itemId, { decision: rest });
      notifyDecisionPush({ meshId, missionId: item.missionId, itemId, reason: 'new' });
    }
  } catch { /* best effort: the decision stays answered but the transfer was not approved */ }
  return false;
}
