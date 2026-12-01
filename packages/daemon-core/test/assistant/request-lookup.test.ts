import { beforeEach, describe, expect, it, vi } from 'vitest';

const missions: any[] = [];
vi.mock('../../src/mesh/mesh-runtime-store.js', () => ({
    MeshRuntimeStore: { getInstance: () => ({ getMissions: () => missions }) },
}));

import { lookupRequest, mintRequestId, missionDashboardPath, parseRequestId } from '../../src/assistant/request-lookup.js';
import { stampRouterCommandIngress } from '../../src/commands/command-args.js';
import { assistantWatchSpecs } from '../../src/commands/high-family/assistant-watch.js';

const SENT = 1_800_000_000_000;
const rid = mintRequestId('abc-1', SENT);

function ports(opts: { receipt?: string; status?: string; messages?: any[] }) {
    return {
        execute: vi.fn(async (cmd: string) => cmd === 'outgoing_receipts'
            ? { success: true, receipts: opts.receipt ? [{ messageId: 'assistant:m1:abc-1', state: opts.receipt }] : [] }
            : { success: true, status: opts.status ?? 'idle', messages: opts.messages ?? [] }),
    } as any;
}
const input = { meshId: 'm1', sessionId: 's1', requestId: rid, parsed: parseRequestId(rid)! };

beforeEach(() => { missions.length = 0; });

describe('requestId', () => {
    it('round-trips clientId and send time, and rejects foreign strings', () => {
        expect(parseRequestId(rid)).toEqual({ clientId: 'abc-1', sentAt: SENT });
        expect(parseRequestId('assistant:m1:abc-1')).toBeNull();
        expect(parseRequestId(undefined)).toBeNull();
    });
    it('mission link is the dashboard /mesh deep link', () => {
        expect(missionDashboardPath('m1', 'mi1')).toBe('/mesh?mesh=m1&tab=overview&mission=mi1');
    });
});

describe('lookupRequest', () => {
    const msg = (role: string, text: string, t: number) => ({ role, content: text, timestamp: t });
    it('queued while the receipt is only accepted', async () => {
        const out = await lookupRequest(ports({ receipt: 'accepted', status: 'generating' }), input);
        expect(out).toMatchObject({ requestId: rid, status: 'queued', delivery: 'accepted' });
    });
    it('answered: reply after our bubble + missions touched since the send, with paths', async () => {
        missions.push(
            { id: 'new1', title: 'New', status: 'active', createdAt: new Date(SENT + 5000).toISOString(), updatedAt: new Date(SENT + 6000).toISOString() },
            { id: 'old1', title: 'Old touched', status: 'active', createdAt: new Date(SENT - 99999).toISOString(), updatedAt: new Date(SENT + 7000).toISOString() },
            { id: 'ancient', title: 'Untouched', status: 'done', createdAt: new Date(SENT - 99999).toISOString(), updatedAt: new Date(SENT - 5000).toISOString() },
        );
        const out: any = await lookupRequest(ports({ receipt: 'submitted', messages: [
            msg('user', 'earlier', SENT - 60_000), msg('assistant', 'earlier answer', SENT - 50_000),
            msg('user', '[원격 비서: X]\nhi', SENT + 100), msg('assistant', 'Created a mission.', SENT + 9000),
        ] }), input);
        expect(out.status).toBe('answered');
        expect(out.reply.messages).toEqual([expect.objectContaining({ text: 'Created a mission.' })]);
        expect(out.missions.map((m: any) => [m.id, m.change, m.path])).toEqual([
            ['new1', 'created', '/mesh?mesh=m1&tab=overview&mission=new1'],
            ['old1', 'updated', '/mesh?mesh=m1&tab=overview&mission=old1'],
        ]);
    });
    it('coordinator_working while it is still generating; failed receipt is failed', async () => {
        const out: any = await lookupRequest(ports({ receipt: 'submitted', status: 'generating', messages: [msg('user', 'hi', SENT + 10)] }), input);
        expect(out.status).toBe('coordinator_working');
        expect((await lookupRequest(ports({ receipt: 'failed' }), input) as any).status).toBe('failed');
    });
});

describe('remote project_watch', () => {
    it('is refused with a pointer to project_read request_id', async () => {
        const handler = assistantWatchSpecs.find((x) => x.name === 'assistant_project_watch')!.run as any;
        const args = stampRouterCommandIngress({ project: 'p', action: 'list' }, { source: 'external_agent', inProcess: false });
        const res: any = await handler({} as any, args);
        expect(res).toMatchObject({ success: false, code: 'remote_watch_unsupported' });
        expect(res.error).toMatch(/request_id/);
    });
});
