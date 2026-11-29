/**
 * Display labelling for a remote assistant (external agent) client.
 *
 * The client name comes from the OAuth consent screen / the remote caller, so it is
 * attacker-influenced free text that ends up in front of a coordinator LLM. It is
 * reduced to a short plain label: no control characters or brackets (it sits inside
 * `[원격 비서: …]`), no newlines, collapsed whitespace, at most 40 characters.
 */

export const EXTERNAL_AGENT_CLIENT_NAME_MAX = 40;
/** C0/C1 controls, line/paragraph separators and bidi overrides/isolates (built from code points so no raw separator sits in source). */
const CONTROL_AND_BIDI = new RegExp('[' + [
    [0x00, 0x1f], [0x7f, 0x9f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069],
].map(([a, b]) => String.fromCharCode(a!) + '-' + String.fromCharCode(b!)).join('') + ']', 'g');
export const EXTERNAL_AGENT_FALLBACK_NAME = 'external agent';

export function sanitizeExternalClientName(raw: unknown): string {
    const text = typeof raw === 'string' ? raw : '';
    const cleaned = text
        // Control chars, line/paragraph separators and bidi overrides first (they could break out of the label).
        .replace(CONTROL_AND_BIDI, ' ')
        // Brackets/backticks would let a name close the `[원격 비서: …]` label or open markup.
        .replace(/[\[\]{}<>`]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const clipped = Array.from(cleaned).slice(0, EXTERNAL_AGENT_CLIENT_NAME_MAX).join('').trim();
    return clipped || EXTERNAL_AGENT_FALLBACK_NAME;
}

/** The line prepended to coordinator-bound text sent by a remote assistant (`project_send`). */
export function remoteSendPrefix(clientName: string): string {
    return `[원격 비서: ${sanitizeExternalClientName(clientName)}]\n`;
}
