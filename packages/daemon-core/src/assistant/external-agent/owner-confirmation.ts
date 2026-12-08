/**
 * Daemon-side validation and replay defense for server-redeemed owner decision confirmation proofs.
 *
 * The server atomically redeems a 5-minute single-use owner receipt and stamps `ownerConfirmation`
 * onto the top-level `assistant_remote_call` transport frame (never inside agent `arguments`).
 * This module validates the exact transport shape and maintains a bounded in-memory seen-nonce
 * cache as defense-in-depth against transport-level replay.
 */
import type {
    RemoteDecisionConfirmationCandidate,
    VerifiedOwnerDecisionConfirmation,
} from '@adhdev/mesh-shared';

const PROOF_KEYS = new Set([
    'userId',
    'daemonId',
    'clientId',
    'meshId',
    'itemId',
    'optionId',
    'expectedRevision',
    'nonce',
    'confirmedAt',
    'expiresAt',
]);

const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const OPTION_ID_RE = /^[A-Za-z0-9_-]{1,16}$/;
const NONCE_RE = /^[A-Za-z0-9_-]{12,128}$/;
/** Upper bound on confirmation proof lifetime (server issues 5 min; daemon clamps at 10 min). */
export const MAX_OWNER_CONFIRMATION_TTL_MS = 10 * 60 * 1000;
const MAX_SEEN_NONCES = 2000;

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === 'object' && !Array.isArray(v)
        && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
}

export type OwnerConfirmationParseResult =
    | { ok: true; proof: VerifiedOwnerDecisionConfirmation }
    | { ok: false; code: 'invalid_owner_confirmation' | 'owner_confirmation_expired'; error: string };

/** Strictly validate a transport-level `ownerConfirmation` payload against shape, client and lifetime bounds. */
export function parseVerifiedOwnerDecisionConfirmation(
    raw: unknown,
    expectedClientId: string,
    nowMs: number = Date.now(),
): OwnerConfirmationParseResult {
    if (!isPlainObject(raw)) {
        return { ok: false, code: 'invalid_owner_confirmation', error: 'ownerConfirmation must be a plain object' };
    }
    const keys = Object.keys(raw);
    if (keys.length !== PROOF_KEYS.size || keys.some((k) => !PROOF_KEYS.has(k))) {
        return { ok: false, code: 'invalid_owner_confirmation', error: 'ownerConfirmation has missing or unexpected fields' };
    }
    const userId = typeof raw.userId === 'string' ? raw.userId.trim() : '';
    const daemonId = typeof raw.daemonId === 'string' ? raw.daemonId.trim() : '';
    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
    const meshId = typeof raw.meshId === 'string' ? raw.meshId.trim() : '';
    const itemId = typeof raw.itemId === 'string' ? raw.itemId.trim() : '';
    const optionId = typeof raw.optionId === 'string' ? raw.optionId.trim() : '';
    const nonce = typeof raw.nonce === 'string' ? raw.nonce.trim() : '';
    const expectedRevision = raw.expectedRevision;
    const confirmedAt = raw.confirmedAt;
    const expiresAt = raw.expiresAt;

    if (
        !ID_RE.test(userId)
        || !ID_RE.test(daemonId)
        || !ID_RE.test(clientId)
        || !ID_RE.test(meshId)
        || !ID_RE.test(itemId)
        || !OPTION_ID_RE.test(optionId)
        || !NONCE_RE.test(nonce)
    ) {
        return { ok: false, code: 'invalid_owner_confirmation', error: 'ownerConfirmation identifier format is invalid' };
    }
    if (typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
        return { ok: false, code: 'invalid_owner_confirmation', error: 'ownerConfirmation expectedRevision must be a non-negative integer' };
    }
    if (
        typeof confirmedAt !== 'number' || !Number.isFinite(confirmedAt) || confirmedAt <= 0
        || typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= confirmedAt
        || (expiresAt - confirmedAt) > MAX_OWNER_CONFIRMATION_TTL_MS
    ) {
        return { ok: false, code: 'invalid_owner_confirmation', error: 'ownerConfirmation timestamps are invalid' };
    }
    if (clientId !== expectedClientId) {
        return { ok: false, code: 'invalid_owner_confirmation', error: 'ownerConfirmation clientId does not match the remote caller' };
    }
    if (expiresAt <= nowMs) {
        return { ok: false, code: 'owner_confirmation_expired', error: 'owner confirmation has expired' };
    }
    return {
        ok: true,
        proof: Object.freeze({
            userId,
            daemonId,
            clientId,
            meshId,
            itemId,
            optionId,
            expectedRevision,
            nonce,
            confirmedAt,
            expiresAt,
        }),
    };
}

/** Validate/project a daemon-emitted confirmation candidate so only safe identifiers cross the relay. */
export function sanitizeConfirmationCandidate(raw: unknown): RemoteDecisionConfirmationCandidate | undefined {
    if (!isPlainObject(raw)) return undefined;
    const meshId = typeof raw.meshId === 'string' ? raw.meshId.trim() : '';
    const projectSlug = typeof raw.projectSlug === 'string' ? raw.projectSlug.trim() : '';
    const itemId = typeof raw.itemId === 'string' ? raw.itemId.trim() : '';
    const optionId = typeof raw.optionId === 'string' ? raw.optionId.trim() : '';
    const expectedRevision = raw.expectedRevision;
    if (
        !ID_RE.test(meshId)
        || !projectSlug || projectSlug.length > 80
        || !ID_RE.test(itemId)
        || !OPTION_ID_RE.test(optionId)
        || typeof expectedRevision !== 'number' || !Number.isInteger(expectedRevision) || expectedRevision < 0
    ) {
        return undefined;
    }
    return { meshId, projectSlug, itemId, optionId, expectedRevision };
}

// ─── Bounded seen-nonce replay guard (defense-in-depth on daemon side) ──────

const seenNonces = new Map<string, number>();

/**
 * Record `nonce` as consumed. Returns `false` if this nonce was already seen (replay),
 * or `true` on first use. Bounded and pruned by expiration so memory never grows unboundedly.
 */
export function consumeOwnerConfirmationNonce(nonce: string, expiresAt: number, nowMs: number = Date.now()): boolean {
    if (seenNonces.has(nonce)) return false;
    // Prune expired entries first, then evict oldest if still at cap.
    if (seenNonces.size >= MAX_SEEN_NONCES) {
        for (const [k, exp] of seenNonces) {
            if (exp <= nowMs) seenNonces.delete(k);
        }
        while (seenNonces.size >= MAX_SEEN_NONCES) {
            const oldest = seenNonces.keys().next().value;
            if (oldest === undefined) break;
            seenNonces.delete(oldest);
        }
    }
    seenNonces.set(nonce, Math.max(expiresAt, nowMs + MAX_OWNER_CONFIRMATION_TTL_MS));
    return true;
}

/** @internal Test-only reset. */
export function resetOwnerConfirmationNoncesForTests(): void {
    seenNonces.clear();
}
