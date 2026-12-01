/**
 * Request tracking for `project_send` / `project_read request_id` (remote assistant follow-up).
 *
 * A `requestId` is a stateless handle: `req_<sentAt base36>_<messageId>`. It embeds the send time and the
 * caller's dedupe `messageId`, so the lookup needs no store of its own — the delivery state comes from the
 * coordinator's outgoing receipt (`outgoing_receipts`, keyed by the wire messageId), the reply from the
 * coordinator transcript after the send time, and the missions from `mesh_missions` rows touched since then.
 * Content-free except the coordinator's own reply text (the same text `project_read` returns).
 */
import type { AssistantProjectPorts } from './assistant-project-ports.js';
import { isVisible, messageText } from './project-views.js';
import { MeshRuntimeStore } from '../mesh/mesh-runtime-store.js';

const REQUEST_ID_RE = /^req_([0-9a-z]{6,12})_([A-Za-z0-9_.:-]{1,128})$/;
const SCAN_LIMIT = 120;
/** Daemon-injected event bubbles in the coordinator transcript (not a new request). */
const SYSTEM_EVENT_RE = /^\[(MeshNotice|System|ADHDev notice|MeshCommand)\b/;
const MAX_MISSIONS = 10;
const MAX_REPLY_CHARS = 4_000;

export function mintRequestId(clientId: string, sentAt: number): string {
    return `req_${Math.floor(sentAt).toString(36).padStart(6, '0')}_${clientId}`;
}

export function parseRequestId(raw: unknown): { clientId: string; sentAt: number } | null {
    const m = typeof raw === 'string' ? REQUEST_ID_RE.exec(raw) : null;
    if (!m) return null;
    const sentAt = parseInt(m[1], 36);
    return Number.isFinite(sentAt) && sentAt > 0 ? { clientId: m[2], sentAt } : null;
}

/** Relative dashboard path (same shape as web-core `buildMeshDeepLink`); the server adds the frontend origin. */
export function missionDashboardPath(meshId: string, missionId: string): string {
    const p = new URLSearchParams({ mesh: meshId, tab: 'overview', mission: missionId });
    return `/mesh?${p.toString()}`;
}

const timeOf = (m: any): number | null => {
    const t = m?.timestamp ?? m?.receivedAt ?? m?.createdAt;
    if (typeof t === 'number') return t;
    const parsed = typeof t === 'string' ? Date.parse(t) : NaN;
    return Number.isFinite(parsed) ? parsed : null;
};

/** Queue rows still pending/assigned that were created at/after the send (the coordinator's follow-up work). */
function activeWorkSince(meshId: string, sentAt: number): number {
    try {
        return MeshRuntimeStore.getInstance().getQueueEntries(meshId, ['pending', 'assigned'])
            .filter((t: any) => { const c = Date.parse(t?.createdAt ?? ''); return Number.isFinite(c) && c >= sentAt - 1000; })
            .length;
    } catch { return 0; }
}

export type RequestStatus = 'queued' | 'delivered' | 'coordinator_working' | 'answered' | 'failed' | 'uncertain' | 'unknown';

export async function lookupRequest(
    ports: AssistantProjectPorts,
    input: { meshId: string; sessionId: string | null; requestId: string; parsed: { clientId: string; sentAt: number } },
): Promise<Record<string, unknown>> {
    const { meshId, sessionId, requestId, parsed } = input;
    const wireId = `assistant:${meshId}:${parsed.clientId}`;
    let status: RequestStatus = 'unknown';
    let receiptState: string | null = null;
    let chatStatus = '';
    let replies: Array<{ text: string; at?: string }> = [];
    let seen = false;
    if (sessionId) {
        const out = await ports.execute('outgoing_receipts', { targetSessionId: sessionId, messageIds: [wireId] }).catch(() => null);
        const receipt = Array.isArray(out?.receipts) ? (out!.receipts as any[]).find((r) => r?.messageId === wireId) : undefined;
        receiptState = typeof receipt?.state === 'string' ? receipt.state : null;
        const chat: any = await ports.execute('read_chat', { targetSessionId: sessionId, limit: SCAN_LIMIT }).catch(() => null);
        if (chat?.success) {
            chatStatus = typeof chat.status === 'string' ? chat.status : '';
            const msgs = (Array.isArray(chat.messages) ? chat.messages : []).filter(isVisible);
            // Our bubble is the first user bubble at/after the send (a little slack for clock rounding).
            const mine = msgs.findIndex((m: any) => (m.role ?? '').toString().toLowerCase() === 'user' && (timeOf(m) ?? 0) >= parsed.sentAt - 1000);
            if (mine >= 0) {
                seen = true;
                // Stop at the next request bubble: later requests (and their replies) belong to their own
                // requestId. Daemon event bubbles (worker completion notices) are user-role too but are part
                // of this request's follow-through, so they do not end the scope.
                const rest = msgs.slice(mine + 1);
                const nextUser = rest.findIndex((m: any) => (m.role ?? '').toString().toLowerCase() === 'user' && !SYSTEM_EVENT_RE.test(messageText(m).trimStart()));
                replies = (nextUser >= 0 ? rest.slice(0, nextUser) : rest)
                    .filter((m: any) => (m.role ?? '').toString().toLowerCase() !== 'user')
                    .map((m: any) => { const t = timeOf(m); const text = messageText(m); return { text: text.length > MAX_REPLY_CHARS ? `${text.slice(0, MAX_REPLY_CHARS)}…` : text, ...(t ? { at: new Date(t).toISOString() } : {}) }; });
            }
        }
    }
    // An idle coordinator is not a finished one: it ends its turn after dispatching and waits for the
    // worker's completion event. Work it queued or dispatched after this request still being active means
    // the request is still in progress.
    const pendingWork = sessionId ? activeWorkSince(meshId, parsed.sentAt) : 0;
    if (receiptState === 'failed') status = 'failed';
    else if (receiptState === 'uncertain') status = 'uncertain';
    else if (receiptState === 'accepted' && !seen) status = 'queued';
    else if (receiptState === 'submitted' || seen) {
        status = replies.length > 0 && chatStatus === 'idle' && pendingWork === 0 ? 'answered'
            : (chatStatus && chatStatus !== 'idle') || pendingWork > 0 ? 'coordinator_working' : 'delivered';
    }
    const missions = MeshRuntimeStore.getInstance().getMissions(meshId)
        .filter((m) => Date.parse(m.updatedAt) >= parsed.sentAt || Date.parse(m.createdAt) >= parsed.sentAt)
        .slice(0, MAX_MISSIONS)
        .map((m) => ({
            id: m.id, title: m.title, status: m.status,
            change: Date.parse(m.createdAt) >= parsed.sentAt ? 'created' : 'updated',
            updatedAt: m.updatedAt,
            path: missionDashboardPath(meshId, m.id),
        }));
    return {
        requestId, status, sentAt: new Date(parsed.sentAt).toISOString(),
        ...(receiptState ? { delivery: receiptState } : {}),
        ...(pendingWork > 0 ? { activeTasks: pendingWork } : {}),
        reply: { messages: status === 'answered' || replies.length > 0 ? replies : [], scope: 'coordinator messages since the request was sent' },
        missions,
        missionsNote: 'Missions of this project created or updated since the request was sent (they may not all stem from it).',
    };
}
