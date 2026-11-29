/** Dedupe-key marker of a transfer-approval decision item. */
export const TRANSFER_DECISION_KEY_PREFIX = 'project-transfer:';

/** `k:project-transfer:<id>` (the stored dedupe key) -> transfer id, or null. */
export function transferIdFromDecisionKey(dedupeKey: string | undefined): string | null {
  const key = dedupeKey ?? '';
  const p = `k:${TRANSFER_DECISION_KEY_PREFIX}`;
  if (!key.startsWith(p)) return null;
  const id = key.slice(p.length);
  return /^[0-9a-f]{32}$/.test(id) ? id : null;
}

/**
 * Answer provenance set ONLY by transfer/owner-decision.ts after the real approvals of both machines (or the
 * cancel) went through on the owner's chat words. Any other assistant / push answer of a transfer decision is refused.
 */
export const TRANSFER_OWNER_RELAY_INGRESS = 'transfer_owner_decision';
