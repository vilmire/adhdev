/**
 * Owner-chat ingress for assistant-driven approval-policy WIDENING (design 2026-11-29 §3.2b).
 *
 * Reuses the D6 mechanism (assistant-execution.ts): the daemon — never the model — issues a
 * single-use authorization, only when the message arrives from an owner source (p2p/standalone — never the server-relayed `ws`)
 * on the bound assistant session while assistant execution is ON. The authorization is bound to one
 * exact change (`approvalPolicyChangeKey`) and appended to the owner's text as an
 * `[ADHDev owner policy]` line the assistant passes back to the `approval_policy` tool.
 *
 * Recognised owner messages (bounded language, never provider output):
 *   `/approval-policy {"preset":"fast"}` | `{"classes":{"public_publish":true}}` (+ optional "meshId")
 *   "turn on the fast approval preset" / "enable the careful approval preset"
 */
import { assistantExecution } from './assistant-execution.js';
import { assistantExecutionState, type ActionComponents } from './assistant-action-ingress.js';
import { approvalPolicyChangeKey, resolveRequestedClasses, type ApprovalPolicyChange } from '../approval-policy/policy-store.js';

const PRESET_PHRASE = /^(?:please\s+)?(?:turn on|enable|apply|set)\s+(?:the\s+)?(fast|careful)\s+approval\s+preset[.!]?$/i;
/** Korean form the assistant prompt tells the owner to type: "빠르게 승인 프리셋 켜줘" / "조심스럽게 승인 프리셋 적용해줘". Exact, anchored — no fuzzy matching. */
const PRESET_PHRASE_KO = /^(빠르게|조심스럽게)\s*승인\s*프리셋\s*(?:켜줘|켜|적용해줘|적용|설정해줘)[.!]?$/;

function parseChange(text: string): ApprovalPolicyChange | null | 'invalid' {
    const trimmed = text.trim();
    if (trimmed.startsWith('/approval-policy ')) {
        try {
            const raw = JSON.parse(trimmed.slice('/approval-policy '.length));
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'invalid';
            if (Object.keys(raw).some(k => !['preset', 'classes', 'meshId'].includes(k))) return 'invalid';
            return raw as ApprovalPolicyChange;
        } catch { return 'invalid'; }
    }
    const m = PRESET_PHRASE.exec(trimmed);
    if (m) return { preset: m[1]!.toLowerCase() as 'fast' | 'careful' };
    const ko = PRESET_PHRASE_KO.exec(trimmed);
    return ko ? { preset: ko[1] === '빠르게' ? 'fast' : 'careful' } : null;
}

export function prepareOwnerPolicyChat(components: ActionComponents, source: unknown, sessionId: string, text: string):
    | { success: true; text: string }
    | { success: false; code: string; error?: string } {
    const state = assistantExecutionState(components);
    if (sessionId !== state.sessionId || !['p2p', 'standalone'].includes(String(source))) return { success: true, text };
    const change = parseChange(text);
    if (change === null) return { success: true, text };
    if (change === 'invalid') return { success: false, code: 'invalid_approval_policy_change', error: 'Use /approval-policy {"preset":"fast"} or {"classes":{"<class>":true}}.' };
    const resolved = resolveRequestedClasses(change);
    if (!resolved.ok) return { success: false, code: resolved.code, error: resolved.error };
    const issued = assistantExecution.issuePolicy(source, state, approvalPolicyChangeKey(change));
    if (!issued.success) return { success: false, code: issued.code };
    const payload = { ...(change.preset ? { preset: change.preset } : {}), ...(change.classes ? { classes: change.classes } : {}), ...(change.meshId ? { meshId: change.meshId } : {}), authorization: issued.authorization, expiresAt: issued.expiresAt };
    return { success: true, text: `${text}\n[ADHDev owner policy] ${JSON.stringify(payload)}` };
}
